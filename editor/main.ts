import { type Action } from "./animate";
import { studio, tr } from "./ui/studio";
import { editorOf, mount, type EditorLayer, type EditorLayerProps, type Fit, type MountOptions, type PropertyValue, type SceneInstance, type Source } from "../renderer/src/api/editor";
import { getLang, onChangeLang, setLang, t, type Lang } from "../bench/i18n";
import { applyPlatformClasses } from "../shared/workbench/platform";
import { initTabs } from "../shared/workbench/tabs";
import { load, save } from "../shared/workbench/storage";
import { libraryKindOf, mountLibraryPanel } from "./ui/library-panel";
import { confirmDialog } from "./ui/confirm";
import { mountWallpaperConfig } from "./ui/wallpaper-config";
import { mountRenderSettings } from "./ui/render-settings";
import { mountPerfPanel } from "./ui/perf-panel";
import { bindThemeButton } from "../shared/workbench/theme";
import { applyEditorStatic, et, hasText } from "./i18n";
import { motionPath } from "./ui/motion-path";
import { canvasTools } from "./ui/canvas-tools";
import { editorPanels, resetEditorLayout } from "./layout";
import { clampPoint, createPointerStudio } from "./pointer-studio";
import { overlayAssets } from "./assets";
import { isImageFile, referencedModels } from "./create";
import { bootEditor, type EditorApp } from "./app";
import { blobImporter } from "./plugins/external";
import { createPluginLog } from "./plugins/log";
import { bundledSource, createPluginManager, dirSource, storeSource } from "./plugins/manager";
import { mountPluginPanel, permissionSummary } from "./ui/plugin-panel";
import { textOf } from "./core";
import { addImageFiles, importModelFiles, inImageEl, inModelEl, inVideoEl, isVideoNode, setProjectVideo, syncModelAccept, videoInfoGroup } from "./page-import";
import { type WarpLayout } from "./warp";
import { BUILTIN_INSPECTOR_TABS, inspectorGroups, inspectorTabs, puppetGenerators, puppetTools, type InspectorGroup, type PuppetTool } from "./inspector";
import { exporters, runExportPipeline, type Exporter } from "./export-pipeline";
import { type DocService } from "./services/types";
import { setScript } from "./scripts";
import { modelImporters } from "./model-import";
import { getTextFields, isBoundText, isScriptedText, referencedFonts, setTextValue, textValue, type TextPreset } from "./text";
import { addParticleLayer, particleLayerFiles, particlePathOf, particleSlug, referencedParticles, particleTemplates, type ParticlePreset } from "./particles";
import { referencedSounds } from "./sound";
import { animFieldsForKind, splitAnimated, type AnimField } from "./keyframes";
import { allowRecover, isContextLost, RECOVER_MAX } from "./recover";
import { bindingOf, type PropView } from "./userprops";
import { boxOf, sceneFrame, snapMove, snapTargets, unionBox, type Box, type SnapTargets } from "./snap";
import { scriptsAllowedByDefault, scriptsOverrideFrom } from "./trust";
import { TRANSPARENT_LAYER_MAX } from "./container";
import { layerKindInfo } from "./layer-kinds";
import { duplicateLayer, findNode, findPath, isLockedObj, moveLayer, rebuildTree, referencedEffects, removeLayer, sceneResolution, topLevelIds, writeObjProps, type EditorDoc, type LayerNode, type SceneObject } from "./doc";
import { LAYER_CLIP_KEY, clipRefPaths, missingPasteResources, parseLayerClip, pasteLayerClip, pasteMissingHint, serializeLayerClip, stringifyLayerClip, type LayerClip } from "./clipboard";
import { boxFromCorners, marqueeHits, marqueeSelect, rectOf, type MarqueeLayer } from "./marquee";
import { DRAG_THRESHOLD, HANDLE, cyclePick, gizmoOf, handleAt, layerAxes, rotateZ, scaleXY, type Gizmo, type Pt } from "./gizmo";
import { batchCommand, fileCommand, isBatch, isFileCmd, isNoopEdit, isSceneCmd, isStruct, isTitleCmd, isVideoCmd, type TitleSnap, mergeLiveEdit, pickProps, restoreObjects as restoreDocObjects, structCommand, type Patch, type PropsCmd, type StructCmd } from "./history";
import { fetchLibrary, openLibraryItem, openLocalFiles, previewSourceFor, sourceFromDoc, type LibraryItem, type Opened } from "./open";
import { writeToDirectory } from "./save";
import { createVirtualProject } from "./vdir";
import { mountVideoStage } from "./video-project";
import { $, ed, edits, host, initEditorDom, note, overlayEl, registerHost, SNAP_COLOR, type DragMode, type FxFileSnap, type FxModule, type ModelModule, type OpenOptions, type RiggingModule, type WarpSession } from "./page-context";
import { clearTlSel, closeRecMenu, openRecMenu, resetTimelineRange, setTlDockH, syncPlayButton, syncTimeline, tickTimeline } from "./page-timeline";
import { adoptProject, applySceneSnap, capturePreview, checkDraftRecovery, checkVirtualResume, closeExportMenu, closeRenderMenu, collectCurrent, currentDraftSlot, flushAutosave, flushDraftSnapshot, releaseProject, renderExportMenu, renderSaveStatus, runExport, saveDocument, scheduleAutosave, syncExportButton } from "./page-workspace";
import { batchTransform, groupSelected, multiGroup, renderTree, setAllCollapsed, setTreeQuery, toggleIsolate, ungroupSelected } from "./page-tree";
import { addContainer, addKindLayer, addParticle, addText, addTransparent, animGroup, bindingsGroup, cameraGroup, canAnimate, editGroup, inSoundEl, keyEdit, lightGroup, nowTime, objPropsGroup, openAlphaDialog, particleGroup, previewProp, propValueControl, refreshScriptIssues, renderInspector, scriptDrafts, scriptsGroup, soundGroup, stopPreview, textEdit, textGroup, writePlayheadKeys } from "./page-inspector";
import type { CommandPalette } from "./ui/command-palette";

type DocKind = "library" | "editor" | "plugins";
const DOC_KINDS: DocKind[] = ["library", "editor", "plugins"];

// 树搜索 / 折叠全部 / 隔离（C2）：放在顶部，renderTree 可能在本文件靠前处就被调用
const filterEl = $<HTMLInputElement>("#ed-filter");
const conBodyEl = $<HTMLPreElement>("#ed-con-body");
const conCountEl = $<HTMLElement>("#ed-con-count");
const aspectEl = $<HTMLSelectElement>("#tb-aspect");
const fitEl = $<HTMLSelectElement>("#tb-fit");
const dprEl = $<HTMLSelectElement>("#tb-dpr");
const tlStartEl = $<HTMLButtonElement>("#tl-start");
const tlPrevEl = $<HTMLButtonElement>("#tl-prev");
const tlNextEl = $<HTMLButtonElement>("#tl-next");
const tlTimeEl = $<HTMLElement>("#tl-time");
const tlRangeEl = $<HTMLInputElement>("#tl-range");
const tlMaxEl = $<HTMLElement>("#tl-max");
const tlKeysEl = $<HTMLElement>("#tl-keys");
const tlTrackEl = $<HTMLElement>("#tl-track");
const tlLanesEl = $<HTMLElement>("#tl-lanes");
const tlRulerEl = $<HTMLElement>("#tl-ruler");
const tlPlayheadEl = $<HTMLElement>("#tl-playhead");
const tlGripEl = $<HTMLElement>("#tl-grip");
const undoEl = $<HTMLButtonElement>("#tb-undo");
const redoEl = $<HTMLButtonElement>("#tb-redo");
const inPkgEl = $<HTMLInputElement>("#in-pkg");
const stDocEl = $<HTMLElement>("#st-doc");
const stFormEl = $<HTMLElement>("#st-form");
const stLayersEl = $<HTMLElement>("#st-layers");
const stResEl = $<HTMLElement>("#st-res");
const stFpsEl = $<HTMLElement>("#st-fps");
// 恢复横幅（#ed-draft）：内置浏览器里刷新 / 重开后找回上次的虚拟工程
const draftBannerEl = $<HTMLElement>("#ed-draft");
const draftTextEl = $<HTMLElement>("#ed-draft-text");
const draftRestoreEl = $<HTMLButtonElement>("#draft-restore");
const draftDiscardEl = $<HTMLButtonElement>("#draft-discard");
// 未保存编辑的草稿横幅（#ed-draft-recover）：与上面那条「重开目录」语义分开（计划 §2 C3）
const draftRecoverEl = $<HTMLElement>("#ed-draft-recover");
const draftRecoverTextEl = $<HTMLElement>("#ed-draft-recover-text");
const draftRecoverRestoreEl = $<HTMLButtonElement>("#draft-recover-restore");
const draftRecoverDiscardEl = $<HTMLButtonElement>("#draft-recover-discard");
// 内置工程列表
const vdirDlgEl = $<HTMLDialogElement>("#vdir-dlg");
const vdirListEl = $<HTMLElement>("#vdir-list");
const vdirNewEl = $<HTMLButtonElement>("#vdir-new");
const vdirLocalEl = $<HTMLButtonElement>("#vdir-local");
const vdirPkgEl = $<HTMLButtonElement>("#vdir-pkg");
const vdirCancelEl = $<HTMLButtonElement>("#vdir-cancel");

// ---------- 控制台 ----------

const CON_MAX = 500;
let conLines = 0;

function log(msg: string, level: "info" | "warn" | "error" = "info") {
  const line = document.createElement("div");
  if (level !== "info") line.className = level;
  const ts = new Date().toTimeString().slice(0, 8);
  line.textContent = `[${ts}] ${msg}`;
  conBodyEl.appendChild(line);
  if (++conLines > CON_MAX) {
    conBodyEl.firstElementChild?.remove();
    conLines--;
  }
  conCountEl.textContent = String(conLines);
  conBodyEl.scrollTop = conBodyEl.scrollHeight;
}

$<HTMLButtonElement>("#ed-con-clear").onclick = () => {
  conBodyEl.textContent = "";
  conLines = 0;
  conCountEl.textContent = "";
};

// ---------- 外壳：平台、主题、语言、面板布局（与测试台共用 shared/workbench） ----------

applyPlatformClasses();
const themeBtn = bindThemeButton($("#theme-toggle"), (mode) => t(`theme.${mode}`));

$<HTMLButtonElement>("#layout-reset").onclick = () => {
  resetEditorLayout();
  viewTools.reset();
  viewTools.mode.value = "base";
  viewTools.mode.dispatchEvent(new Event("change"));
  log(t("log.layoutReset"));
};

const langEl = $<HTMLSelectElement>("#lang");
langEl.value = getLang();
langEl.onchange = () => setLang(langEl.value as Lang);
onChangeLang(() => {
  themeBtn.refresh();
  renderTree();
  renderInspector();
  renderStatus();
  syncPlayButton();
});

// ---------- 视口：按宽高比摆舞台 ----------

const viewTools = canvasTools(ed.viewportEl, ed.stageEl, mode => {
  ed.inspTab = mode === "base" ? "props" : mode;
  editorPanels.right.setCollapsed(false);
  editorPanels.bottom.setCollapsed(mode !== "logic");
  document.querySelector<HTMLElement>('#ed-right [data-tab="inspector"]')?.click();
  host.motion.toggle(mode === "anim");
  setTlDockH(mode === "anim" ? 255 : 145);
  renderInspector();
});

function layoutStage() {
  const style = getComputedStyle(ed.viewportEl);
  const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const availW = Math.max(0, ed.viewportEl.clientWidth - padX);
  const availH = Math.max(0, ed.viewportEl.clientHeight - padY);
  let w = Math.floor(availW);
  let h = Math.floor(availH);
  if (aspectEl.value !== "fill") {
    // 按宽高比的整数倍取尺寸：宽高各自取整会让比例漂离精确值，
    // 画面 ↔ 世界坐标的 x / y 换算就不再一致（手柄拖拽会轻微走样）
    const [aw, ah] = aspectEl.value.split(":").map(Number);
    const k = Math.max(0, Math.floor(Math.min(availW / aw, availH / ah)));
    w = k * aw;
    h = k * ah;
  }
  ed.stageEl.style.width = `${w}px`;
  ed.stageEl.style.height = `${h}px`;
}

new ResizeObserver(layoutStage).observe(ed.viewportEl);
aspectEl.onchange = () => {
  layoutStage();
  renderStatus();
};

// ---------- 当前文档与实例 ----------

/** 视频壁纸工程的预览元素（场景文档时为 null） */
/** 视频壁纸工程的入点 / 出点（页面状态，「应用裁剪」后清空） */
/** 多选：selectedId 是主选（检视器 / 手柄跟它走），extraSel 是追加选中的其余层 */
/** 图层树的无障碍焦点行（C5）：roving tabindex —— 只有这一行 tabindex=0，方向键在行间移动它 */

function selectionNodes(): LayerNode[] {
  if (!ed.doc || ed.selectedId === null) return [];
  const out: LayerNode[] = [];
  for (const id of [String(ed.selectedId), ...ed.extraSel]) {
    const n = findPath(ed.doc.roots, id)?.at(-1);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

const isSelected = (id: number | string) => (ed.selectedId !== null && String(ed.selectedId) === String(id)) || ed.extraSel.has(String(id));

/** ⇧ / ⌘ 点：加入或移出选中集合；移出主选时由下一个顶上 */
function toggleSelect(id: number | string) {
  const key = String(id);
  if (ed.selectedId !== null && String(ed.selectedId) === key) {
    const next = [...ed.extraSel][0];
    ed.extraSel.delete(next);
    ed.selectedId = next === undefined ? null : (findPath(ed.doc?.roots ?? [], next)?.at(-1)?.id ?? null);
  } else if (ed.extraSel.has(key)) {
    ed.extraSel.delete(key);
  } else if (ed.selectedId === null) {
    ed.selectedId = findPath(ed.doc?.roots ?? [], key)?.at(-1)?.id ?? null;
  } else {
    ed.extraSel.add(key);
  }
  renderTree();
  renderInspector();
}

const isLocked = (id: number | string | null) => {
  if (id === null || !ed.doc) return false;
  const n = findPath(ed.doc.roots, id)?.at(-1);
  return !!n && isLockedObj(n.obj);
};
/**
 * 发生过结构编辑（增删 / 复制 / 重排）后，引擎改从文档挂载（sourceFromDoc）——
 * 原始来源里没有这些改动。纯属性热改不切：热改已写回文档，原始来源 + 重放即等价，
 * 还能吃库内 pkg 缓存。
 */
const SCRIPTS_OVERRIDE = scriptsOverrideFrom(location.search);
/** 本文档的壁纸脚本是否执行（见 trust.ts）；放行后对本文档的每次重挂都生效 */
/** 当前文档的资源表（原始来源 + 页面新增素材）；非场景 / 取不到场景资源时为 null */
/** 打开来源；null = 还没打开文档。草稿的来源另见 {@link draftOriginFor}（本地文件句柄失效也能从快照恢复） */

function destroyInstance() {
  if (!ed.instance) return;
  try {
    ed.instance.destroy({ releasePkgCache: true });
  } catch {
    /* 销毁失败不阻断换源 */
  }
  ed.instance = null;
  ed.editor = null;
  ed.videoEl = null;
  ed.drag = null;
  ed.stageEl.textContent = "";
  syncTimeline();
}

/** keepTime：结构编辑后的重挂接着原时间点看，而不是从 0 秒重新开场 */
const recoverStamps: number[] = [];

/** 上下文丢失：按当前文档重挂（保持时刻与暂停）；短时间内反复丢就停手，留给用户手动「重新加载」 */
function onContextLost(gen: number) {
  if (gen !== ed.openGen) return;
  if (!allowRecover(recoverStamps, Date.now())) {
    log(et("log.ctxLostGiveUp", { n: RECOVER_MAX }), "error");
    return;
  }
  log(et("log.ctxLostRecover"), "warn");
  void mountCurrent(true);
}

/** 动画层「单独预览」：只改了引擎、文档未动；重挂 / 换选中 / 任一提交都会结束 */
/** 「挂到模型」分组里为某层选中的目标模型 / 附着点（视口标记据此高亮），换选中即失效 */
/**
 * 骨骼面板（W18）的当前选择与未提交的增量（r 用角度，提交时换弧度）。引擎里只有 setBonePose 预览，
 * 换层 / 重挂即失效（重挂后新模型没有预览）
 */
// Rigging state (`bonePick`, `boneHover`, `boneDrag`, `warpSession`, `warpLayout*`, `geomMode`, `skelMode`) lives on `ed` in `./page-context`.
/** 只有用户点了播放才走时钟；打开文档、重挂都停在当前帧 */

async function mountCurrent(keepTime = false) {
  const previewOnly = !ed.current && !!ed.previewItem && !!ed.previewSource;
  if (!ed.current && !previewOnly) return;
  ed.mounting = true;
  ed.animSolo = null;
  const gen = ++ed.openGen;
  if (ed.bonePick) ed.bonePick = { ...ed.bonePick, t: [0, 0, 0], r: [0, 0, 0], s: [1, 1, 1] };
  // 重挂换引擎实例：视口骨骼拖拽会话与悬停高亮一律作废（预览属于旧实例）
  ed.boneDrag = null;
  ed.boneHover = -1;
  // 重挂换实例：操控变形的会话与布局缓存一律作废（钉骨属于旧实例）
  ed.warpSession = null;
  ed.warpLayoutCache.clear();
  ed.warpLoadingPaths.clear();
  ed.warpLayoutTries.clear();
  const resumeAt = keepTime && ed.editor ? ed.editor.time : 0;
  destroyInstance();
  syncPlayButton();
  try {
    if (ed.doc?.video) {
      const vs = await mountVideoStage(ed.stageEl, ed.doc.video.bytes, fitEl.value as Fit);
      if (gen !== ed.openGen) {
        vs.instance.destroy();
        return;
      }
      ed.instance = vs.instance;
      ed.editor = vs.editor;
      ed.videoEl = vs.video;
      ed.editor.setTimeScale(Number(ed.tlSpeedEl.value));
      if (ed.userPlaying) ed.instance.resume();
      await ed.editor.seek(Math.min(resumeAt, vs.video.duration || 0));
      resetTimelineRange();
      renderTree();
      renderInspector();
      log(et("log.videoReady", { w: vs.video.videoWidth, h: vs.video.videoHeight, dur: (vs.video.duration || 0).toFixed(2) }));
      return;
    }
    let source: Source;
    if (previewOnly) {
      source = ed.previewSource!;
    } else if (ed.current) {
      source =
        ed.docDriven && ed.current.assets && ed.doc?.scene
          ? sourceFromDoc(ed.current.source, ed.current.assets, JSON.stringify(ed.doc.scene), ed.doc.project)
          : ed.current.source;
    } else {
      return;
    }
    await renderSettings.whenAssetsReady();
    if (gen !== ed.openGen) return;
    const mountOptions: MountOptions = {
      source,
      fit: fitEl.value as Fit,
      renderDpr: Number(dprEl.value),
      ...renderSettings.mountOptions(),
      properties: ed.libItem ? (wallpaperConfig.overrides() as Record<string, PropertyValue>) : undefined,
      scriptTrust: ed.scriptsAllowed ? "trusted" : "off",
      autoRecover: false,
      onDiagnostic: (msg, level) => log(msg, level),
      onError: (err) => {
        if (isContextLost(err)) onContextLost(gen);
      },
    };
    const inst = await mount(ed.stageEl, mountOptions);
    if (gen !== ed.openGen) {
      inst.destroy({ releasePkgCache: true });
      return;
    }
    ed.instance = inst;
    // 加载期间的超分选择先进入本机偏好，挂载完成后补应用最新请求。
    const upscaling = renderSettings.mountOptions().quality?.upscaling;
    if (upscaling && upscaling !== mountOptions.quality?.upscaling) inst.setQuality({ upscaling });
    if (previewOnly) {
      // 仅预览模式：不取 editorControls、不解析图层、不做画布选区与脚本覆盖
      ed.editor = null;
      if (!ed.userPlaying) inst.pause();
    } else {
      ed.editor = editorOf(inst);
      if (!ed.userPlaying) inst.pause();
      if (ed.editor) {
        ed.editor.setTimeScale(Number(ed.tlSpeedEl.value));
        await replayLiveEdits();
        // 重挂换了引擎实例，指针 uniform 从 0 开始：停帧摆位 / 回放状态在这里补推一次
        pointerStudio.resync();
        // 首帧时文字层的贴图还没上传（第二帧才画出来）；停着不动时要在同一时刻补画一帧
        if (resumeAt > 0 || !ed.userPlaying) await ed.editor.seek(resumeAt > 0 ? resumeAt : ed.editor.time).catch(() => {});
      } else {
        log(et("log.noEditor"), "warn");
      }
      if (ed.doc) {
        const rigNeed = hasModelLayer(ed.doc.roots) || (ed.doc.puppets?.size ?? 0) > 0;
        const fxNeed = hasFxOrParticleLayer(ed.doc.roots);
        if (rigNeed || fxNeed) {
          await Promise.all([
            ...(rigNeed ? [ensureRigging(), ensureModel()] : []),
            ...(fxNeed ? [ensureFx()] : []),
          ]);
          if (gen !== ed.openGen) return;
        }
      }
      resetTimelineRange();
      renderTree();
      renderInspector();
    }
    syncScriptsBanner();
    const info = inst.info;
    if (previewOnly) log(et("log.previewReady", { title: ed.previewItem!.title }));
    else if (info && ed.doc?.type === "scene") log(et("log.ready", { w: info.width, h: info.height, n: info.layerCount }));
    else log(et("log.readyPlain"));
  } catch (e) {
    if (gen !== ed.openGen) return;
    const err = e as Error & { instance?: SceneInstance };
    ed.instance = err.instance ?? null;
    log(et("log.mountFailed", { msg: err.message }), "error");
  } finally {
    if (gen === ed.openGen) {
      syncPlayButton();
      syncTimeline();
      renderStatus();
      ed.mounting = false;
      if (ed.saveTimer) scheduleAutosave();
    }
  }
}

// ---------- 外来脚本（W10 过渡：在线版默认不执行，逐文档放行） ----------

const scriptsBannerEl = $<HTMLElement>("#ed-scripts-off");
const scriptsBannerTextEl = $<HTMLElement>("#ed-scripts-off-text");

function syncScriptsBanner() {
  const skipped = !ed.scriptsAllowed ? ed.editor?.getSkippedScripts() ?? 0 : 0;
  scriptsBannerEl.hidden = skipped === 0;
  if (skipped) scriptsBannerTextEl.textContent = et("scripts.blocked", { n: skipped });
}

$<HTMLButtonElement>("#scripts-allow").onclick = () => {
  ed.scriptsAllowed = true;
  scriptsBannerEl.hidden = true;
  log(et("log.scriptsAllowed"), "warn");
  void mountCurrent(true);
};

/** 资源表的分组引用：图片层的模型 + 图层挂的效果文件 + 工程字体 + 粒子文件 + 音频 */
const referencedGroups = (d: EditorDoc | null) =>
  new Set([
    ...referencedModels(d),
    ...referencedEffects(d),
    ...referencedFonts(d),
    ...referencedParticles(d),
    ...referencedSounds(d),
    ...pluginReferenced(d),
  ]);
/** 插件登记的引用扫描（插件写进覆盖层的文件靠它进保存清单） */
const refScanners = new Set<(d: EditorDoc) => Iterable<string>>();
function addReferenceScanner(fn: (d: EditorDoc) => Iterable<string>) {
  refScanners.add(fn);
  return () => void refScanners.delete(fn);
}
function pluginReferenced(d: EditorDoc | null): string[] {
  if (!d) return [];
  const out: string[] = [];
  for (const fn of refScanners) {
    try {
      out.push(...fn(d));
    } catch (e) {
      console.warn("[wwgl] reference scanner failed", e);
    }
  }
  return out;
}

/** dev 宿主是否在（只用来决定外来脚本默认是否执行，不再用来打开壁纸库条目） */
ed.hostProbe = (async () => {
  try {
    ed.hostUp = !!(await fetchLibrary());
  } catch {
    ed.hostUp = false;
  }
})();


async function openWith(name: string, load: () => Promise<Opened>, opts: OpenOptions = {}) {
  log(et("log.opening", { name }));
  const gen = ++ed.openGen;
  let opened: Opened;
  try {
    opened = await load();
  } catch (e) {
    if (gen !== ed.openGen) return;
    const msg = (e as Error).message;
    log(msg === "no-wallpaper" ? et("log.dropEmpty") : et("log.openFailed", { msg }), "error");
    return;
  }
  await ed.hostProbe;
  if (gen !== ed.openGen) return;
  closeStudio();
  ed.current?.source.dispose?.();
  ed.previewSource?.dispose?.();
  ed.previewItem = null;
  ed.previewSource = null;
  stopPreview();
  ed.overlay =
    opened.assets && opened.doc.scene ? overlayAssets(opened.assets.entry, opened.assets, () => referencedGroups(ed.doc)) : null;
  if (ed.overlay) opened = { ...opened, assets: ed.overlay };
  // 换叠加层 = 上面那句是**唯一**改 overlay 的地方 ⇒ 按路径做键、从叠加层字节派生的解析缓存
  // （参数表 / 结构控件原文 / 粒子模型）必须在这里整体作废，否则新工程会吃到上一个工程同名路径
  // 的解析结果（根因见 forgetDerivedOverlayCaches）。
  forgetDerivedOverlayCaches();
  ed.current = opened;
  ed.doc = opened.doc;
  ed.selectedId = null;
  ed.extraSel.clear();
  ed.collapsed.clear();
  scriptDrafts.clear();
  ed.docDriven = !!opts.docDriven;
  ed.origin = opts.origin ?? null;
  ed.userPlaying = !!opts.play;
  if (opts.library) releaseProject();
  ed.libItem = opts.library ?? null;
  syncLibraryItem();
  ed.scriptsAllowed = scriptsAllowedByDefault(ed.origin?.kind ?? "local", ed.hostUp, SCRIPTS_OVERRIDE);
  scriptsBannerEl.hidden = true;
  resetHistory();
  opts.after?.();
  void detectPuppets();
  reviewPanel?.reset();
  if (ed.doc.type === "scene" && !ed.doc.scene) log(et("log.noScene"), "warn");
  ed.emptyEl.hidden = true;
  syncDocTitle();
  ed.reloadEl.disabled = false;
  renderTree();
  renderInspector();
  renderStatus();
  await mountCurrent();
}

/** 认出 puppet 层（要读 model json，异步）；扫完标进图层树。换了文档就作废 */
async function detectPuppets() {
  const d = ed.doc;
  const assets = ed.current?.assets;
  if (!d?.scene || !assets) return;
  const { scanPuppets } = await import("./model");
  const found = await scanPuppets(d, (name) => assets.read(name));
  if (d !== ed.doc || !found.size) return;
  d.puppets = found;
  rebuildTree(d);
  renderTree();
  renderInspector();
}

fitEl.onchange = () => ed.instance?.setFit(fitEl.value as Fit);
// 改 DPR 走页面级整场景重挂（而非 setRenderDpr 的实例内重挂）：mountCurrent 会把
// 倍速与累计热改一并重放到新的一代引擎上
dprEl.onchange = () => void mountCurrent();
ed.reloadEl.onclick = () => void mountCurrent();
ed.clearEl.onclick = () => void clearWorkspace();


// ---------- 项目文件夹：松散文件自动保存；导出才打 scene.pkg 或 zip ----------

// ---------- 画面点选（W4 拾取） ----------

let lastPick: { key: string; idx: number } | null = null;

ed.stageEl.addEventListener("dblclick", (e) => {
  const n = selectedNode();
  if (!n || n.kind !== "text" || !ed.overlay || isLocked(n.id) || isScriptedText(n.obj) || !ed.editor) return;
  if (isBoundText(n.obj)) {
    document.querySelector<HTMLElement>('[data-tab="config"]')?.click();
    return;
  }
  const target = ed.doc;
  const r = ed.viewportEl.getBoundingClientRect();
  const input = document.createElement("textarea");
  input.className = "ed-inline-text";
  input.value = textValue(n.obj);
  input.title = et("ws.edit");
  input.style.left = Math.max(0, Math.min(r.width - 330, e.clientX - r.left)) + "px";
  input.style.top = Math.max(0, Math.min(r.height - 90, e.clientY - r.top)) + "px";
  ed.viewportEl.append(input);
  input.focus();
  input.select();
  input.onkeydown = (ev) => {
    if (ev.isComposing) return;
    if (ev.key === "Escape") {
      input.value = textValue(n.obj);
      input.blur();
    }
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      input.blur();
    }
  };
  input.onblur = () => {
    input.remove();
    if (target === ed.doc && input.value !== textValue(n.obj))
      void textEdit(n, "tx.content", [getTextFields(n.obj).font], (o) => setTextValue(o, input.value));
  };
});

// Alt-click still cycles overlapping layers. Only a completed drag creates a copy.
ed.stageEl.addEventListener("pointerdown", (e) => {
  if (!e.altKey || e.button || !ed.editor || !ed.doc || ed.selectedId === null || isLocked(ed.selectedId) || geomModal()) return;
  const start = canvasPoint(e);
  const source = ed.selectedId;
  const p = ed.editor.getLayerProps(Number(source));
  if (!start || !p || !overSelected(start.x, start.y)) return;
  const target = ed.doc;
  ed.stageEl.setPointerCapture(e.pointerId);
  const finish = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    ed.stageEl.removeEventListener("pointerup", finish);
    ed.stageEl.removeEventListener("pointercancel", finish);
    if (ev.type === "pointercancel" || ed.doc !== target) return;
    const end = canvasPoint(ev);
    if (!end || Math.hypot(end.x - start.x, end.y - start.y) < DRAG_THRESHOLD) return;
    const d = ed.editor?.screenDeltaToLocal(Number(source), end.x - start.x, end.y - start.y);
    if (!d) return;
    ed.suppressClick = true;
    structEdit(et("log.duplicated", { name: nodeName(source) }), (project) => {
      const id = duplicateLayer(project, source, et("layer.copySuffix"));
      if (id === null) return;
      const copy = findNode(project.roots, id)!;
      writeObjProps(copy.obj, { origin: [p.origin[0] + d[0], p.origin[1] + d[1], p.origin[2]] });
      return id;
    });
  };
  ed.stageEl.addEventListener("pointerup", finish);
  ed.stageEl.addEventListener("pointercancel", finish);
});

ed.stageEl.addEventListener("click", (e) => {
  if (!ed.editor || !ed.doc) return;
  if (ed.suppressClick) {
    ed.suppressClick = false;
    return;
  }
  const canvas = ed.stageEl.querySelector("canvas:not(#ed-overlay)");
  if (!canvas) return;
  // 拾取走正交投影几何；没有 orthogonalprojection 的透视相机场景算不准，直说
  if (!sceneResolution(ed.doc.scene)) {
    log(et("log.pickPerspective"), "warn");
    return;
  }
  const point = canvasPoint(e);
  if (!point) return;
  const hits = ed.editor.hitTestAt(point.x, point.y).filter((h) => !isLocked(h.id));
  if (e.shiftKey && hits.length) {
    toggleSelect(hits[0].id);
    return;
  }
  lastPick = cyclePick(
    hits.map((h) => h.id),
    lastPick,
    e.altKey,
  );
  if (!lastPick) {
    log(et("log.pickNone"));
    selectLayer(null);
    return;
  }
  const hit: EditorLayer = hits[lastPick.idx];
  log(et("log.picked", { name: hit.name || `#${hit.id}`, n: hits.length }));
  selectLayer(hit.id);
});

function selectLayer(id: number | string | null) {
  // 关键帧选中属于某一个图层：换层就取消，免得 Delete 误删上一层的（已拖过的）关键帧
  if (ed.tlSel && String(ed.tlSel.layerId) !== String(id)) clearTlSel();
  // 操控变形预览也只属于一个图层（引擎里的 setBonePose 不进文档）：换层就退出
  if (ed.warpSession && String(ed.warpSession.layer) !== String(id)) warpExit();
  ed.extraSel.clear();
  if (id === null || !ed.doc) {
    ed.selectedId = null;
  } else {
    const path = findPath(ed.doc.roots, id);
    const node = path?.[path.length - 1];
    ed.selectedId = node ? node.id : null;
    for (const p of path?.slice(0, -1) ?? []) ed.collapsed.delete(p.id);
  }
  renderTree();
  renderInspector();
  ed.treeEl.querySelector(".ed-node.selected")?.scrollIntoView({ block: "nearest" });
}

/** 主选 + 追加集合一次性落定（框选 / 全选用）：主选拿列表第一个，其余进 extraSel */
function selectMany(primary: number | string | null, extra: ReadonlyArray<number | string>) {
  if (ed.tlSel && String(ed.tlSel.layerId) !== String(primary)) clearTlSel();
  if (ed.warpSession && String(ed.warpSession.layer) !== String(primary)) warpExit();
  ed.extraSel.clear();
  ed.selectedId = null;
  if (primary !== null && ed.doc) ed.selectedId = findPath(ed.doc.roots, primary)?.at(-1)?.id ?? null;
  for (const id of extra) {
    if (String(id) === String(ed.selectedId) || ed.extraSel.has(String(id))) continue;
    if (ed.doc && findPath(ed.doc.roots, id)) ed.extraSel.add(String(id));
  }
  renderTree();
  renderInspector();
  ed.treeEl.querySelector(".ed-node.selected")?.scrollIntoView({ block: "nearest" });
}

/** 全选（⌘A）：只选当前可见层，锁定的层不入选（与点选口径一致） */
function selectAllLayers() {
  if (!ed.doc || ed.doc.type !== "scene") return;
  const ids: Array<number | string> = [];
  const walk = (nodes: LayerNode[]) => {
    for (const n of nodes) {
      if (n.visible && !isLocked(n.id)) ids.push(n.id);
      if (!ed.collapsed.has(n.id)) walk(n.children);
    }
  };
  walk(ed.doc.roots);
  if (!ids.length) return;
  selectMany(ids[0], ids.slice(1));
  log(et("log.selectAll", { n: ids.length }));
}

// ---------- 编辑：热改 + 写回文档 + 撤销重做（W2-lite） ----------

/**
 * 落在已开动画字段上的改动（检视器输入 / 视口拖拽的中间态）。引擎每帧按曲线重写这些字段，
 * 改动只能在提交时变成「当前帧的关键帧」，不能直接写静态值。
 */
const pendingKeys = new Map<string, Partial<Record<AnimField, number[]>>>();
/** 本文档累计的热改（按层合并）：重挂后原样重放，保证「重挂 ≡ 热改」 */
const liveEdits = new Map<string, Patch>();

function resetHistory() {
  viewTools.reset();
  host.motion.reset();
  host.motion.toggle(!ed.doc?.video && viewTools.mode.value === "anim");
  edits.clear();
  liveEdits.clear();
  pendingKeys.clear();
  ed.dirty = false;
  syncHistoryButtons();
}

function syncHistoryButtons() {
  undoEl.disabled = !edits.canUndo;
  redoEl.disabled = !edits.canRedo;
}

function syncDocTitle() {
  const title = ed.doc ? `${ed.dirty ? "● " : ""}${ed.doc.title}` : ed.previewItem ? ed.previewItem.title : "";
  ed.docTitleEl.textContent = title;
  ed.docTitleEl.title = ed.doc
    ? [ed.dirty ? et("st.dirty") : "", et("proj.renameHint")].filter(Boolean).join(" · ")
    : ed.previewItem
      ? et("st.previewOnlyHint")
      : "";
}

function nodeName(id: number | string): string {
  const n = ed.doc ? findNode(ed.doc.roots, id) : null;
  return n?.name || `#${id}`;
}

/** 写引擎 + 写文档 + 记账，不进撤销栈（拖拽/滑条的中间态也走这里） */
function applyPatch(id: number | string, patch: Patch, record = true): Promise<void> {
  const node = ed.doc ? findNode(ed.doc.roots, id) : null;
  let plain = patch;
  if (node) {
    const split = splitAnimated(node.obj, patch);
    plain = split.plain;
    if (record && host.motion.auto && canAnimate(node) && !isLocked(id) && ed.current?.assets && nowTime() < 600) {
      for (const field of animFieldsForKind(node.kind)) {
        const v = (plain as Record<string, unknown>)[field];
        if (v === undefined || bindingOf(node.obj, field) || (node.obj[field] as { script?: string })?.script) continue;
        if (typeof v === "number" || typeof v === "boolean") split.keyed[field] = [Number(v)];
        else if (Array.isArray(v)) split.keyed[field] = [...v];
        else continue;
        delete (plain as Record<string, unknown>)[field];
      }
    }
    if (Object.keys(split.keyed).length) pendingKeys.set(String(id), { ...pendingKeys.get(String(id)), ...split.keyed });
    writeObjProps(node.obj, plain);
    if (patch.visible !== undefined) node.visible = patch.visible;
  }
  mergeLiveEdit(liveEdits, id, plain);
  markDirty();
  return ed.editor
    ? ed.editor.setLayerProps(Number(id), patch).catch((e) => log(String(e?.message ?? e), "warn"))
    : Promise.resolve();
}

function markDirty() {
  scheduleAutosave();
  reviewPanel?.changed();
  if (ed.dirty) return;
  ed.dirty = true;
  syncDocTitle();
  renderSaveStatus();
}

/** 几层一起改：带关键帧的层各自落关键帧，其余合成一步撤销 */
function commitMany(label: string, cmds: PropsCmd[]) {
  if (cmds.length <= 1) {
    if (cmds[0]) commit(cmds[0]);
    return;
  }
  if (ed.doc && cmds.some((c) => pendingKeys.has(String(c.id)))) {
    // Restore the plain portion before the history snapshot. Write all keys
    // against one playhead time and remount only after the last track.
    const t = nowTime();
    const entries = cmds.flatMap((c) => {
      const n = findNode(ed.doc!.roots, c.id);
      const keyed = pendingKeys.get(String(c.id)) ?? {};
      pendingKeys.delete(String(c.id));
      if (!n) return [];
      const keys = Object.keys(c.after).filter((k) => !(k in keyed)) as (keyof EditorLayerProps)[];
      writeObjProps(n.obj, pickProps(c.before as EditorLayerProps, keys));
      return [{ n, keyed, after: pickProps(c.after as EditorLayerProps, keys) }];
    });
    structEdit(label, () => {
      for (const { n, keyed, after } of entries) {
        writeObjProps(n.obj, after);
        writePlayheadKeys(n.obj, keyed, t);
      }
      return ed.selectedId;
    });
    return;
  }
  const cmd = batchCommand(label, cmds);
  if (!cmd) return;
  edits.push(cmd);
  syncHistoryButtons();
  log(label);
}

function commit(cmd: PropsCmd) {
  const keyed = pendingKeys.get(String(cmd.id));
  pendingKeys.delete(String(cmd.id));
  const node = ed.doc ? findNode(ed.doc.roots, cmd.id) : null;
  if (keyed && node) {
    keyEdit(node, keyed);
    const plainKeys = Object.keys(cmd.after).filter((k) => !(k in keyed)) as Array<keyof EditorLayerProps>;
    cmd = {
      ...cmd,
      before: pickProps(cmd.before as EditorLayerProps, plainKeys),
      after: pickProps(cmd.after as EditorLayerProps, plainKeys),
    };
    if (!plainKeys.length) return;
  }
  if (isNoopEdit(cmd)) return;
  edits.push(cmd);
  syncHistoryButtons();
  log(et("log.edited", { name: cmd.name, fields: Object.keys(cmd.after).join(", ") }));
}

/** 文档对象数组整体换成某个快照，然后整场景重挂（结构编辑 / 其撤销重做共用） */
function restoreObjects(json: string, sel: number | string | null, props?: string) {
  if (!ed.doc?.scene) return;
  restoreDocObjects(ed.doc, json, props);
  // 文档已含全部改动，旧的按层热改账作废（被删的层也不该再重放）
  liveEdits.clear();
  ed.docDriven = true;
  markDirty();
  ed.selectedId = sel !== null && findNode(ed.doc.roots, sel) ? sel : null;
  ed.extraSel.clear();
  renderTree();
  renderInspector();
  renderStatus();
  void mountCurrent(true);
}

/** 结构编辑同时改掉的文件字节快照（效果 effect.json）；撤销 / 重做要把它换回去 */
/**
 * 结构命令 → 它改过的文件字节。键就是 HistoryStack 里那个命令对象。
 * 为什么不用 history 的 FileCmd 单列一条：一次「加 pass」文档（objects 快照）与文件
 *（effect.json 字节）都得回滚，拆成两条命令就是两步撤销 —— 用户按一次 ⌘Z 只能回一半。
 * 命令对象离开撤销栈后被回收，WeakMap 跟着释放，不会攒住字节。
 */
const fxFileJournal = new WeakMap<object, FxFileSnap[]>();

/**
 * 对象数组没变、只有文件变了时用的结构命令（换 material / 改 bind / 改 target）：
 * before === after，撤销 / 重做只回滚文件字节（restoreObjects 原样换回快照，顺带完成重挂 ——
 * 结构变化本来就必须重挂）。对象数组真变了时 structCommand 给出的是带快照的命令，走不到这里。
 */
function noopStructCmd(label: string): StructCmd | null {
  if (!ed.doc?.scene) return null;
  const json = JSON.stringify(ed.doc.scene.objects ?? []);
  return { kind: "struct", label, before: json, after: json, selBefore: ed.selectedId, selAfter: ed.selectedId };
}

/** 把效果文件字节换进叠加层并作废解析缓存（结构编辑的落地 / 撤销 / 重做共用） */
function applyFxBytes(path: string, bytes: Uint8Array): void {
  if (!ed.overlay) return;
  ed.overlay.put(path, bytes, path);
  forgetFxFile(path);
}

/**
 * 一次结构编辑：快照 → 改文档 → 入栈 → 重挂。mutate 返回新的选中 id（undefined = 没改成）。
 * hot：只动了属性表、对象数组没变时改走热更（引擎已与文档一致，不必重挂）；撤销重做仍重挂。
 * hotAlways：对象变了也走 hot（调用方保证 hot 能把引擎带到与文档一致，如动画层整表替换）。
 * files：同一次动作里还改掉的文件字节（效果 effect.json）。文件字节与文档快照一起记在
 * 同一条命令上（撤销时两者必须同时回滚），所以调用方**不要**再补一条 history 的 FileCmd。
 */
function structEdit(
  label: string,
  mutate: (d: EditorDoc) => number | string | null | undefined,
  hot?: () => void,
  hotAlways = false,
  files?: readonly FxFileSnap[],
) {
  if (!ed.doc?.scene || !ed.current?.assets) {
    log(et("log.structUnavailable"), "warn");
    return;
  }
  const cmd = structCommand(ed.doc, label, ed.selectedId, mutate) ?? (files?.length ? noopStructCmd(label) : null);
  if (!cmd) return;
  // 字节先落进叠加层：下面的重挂是从资源表读 effect.json 的，晚写这一帧还是旧结构
  if (files?.length && ed.overlay) {
    for (const f of files) {
      ed.overlay.put(f.path, f.after, f.path);
      forgetFxFile(f.path);
    }
    fxFileJournal.set(cmd, [...files]);
  }
  edits.push(cmd);
  syncHistoryButtons();
  markDirty();
  log(label);
  if (hot && ed.editor && (hotAlways || cmd.after === cmd.before)) {
    ed.docDriven = true;
    hot();
    renderInspector();
    renderStatus();
    return;
  }
  restoreObjects(cmd.after, cmd.selAfter, cmd.propsAfter);
}

function selectedNode(): LayerNode | null {
  return ed.doc && ed.selectedId !== null ? findNode(ed.doc.roots, ed.selectedId) : null;
}

function deleteSelected() {
  const n = selectedNode();
  if (!n) return;
  if (ed.extraSel.size && ed.doc) {
    const ids = topLevelIds(ed.doc, selectionNodes().map((x) => x.id));
    structEdit(et("log.multiDeleted", { n: ids.length }), (d) => (ids.every((id) => removeLayer(d, id)) ? null : undefined));
    return;
  }
  const parent = n.obj.parent;
  structEdit(et("log.deleted", { name: nodeName(n.id) }), (d) =>
    removeLayer(d, n.id) ? ((parent as number | string | undefined) ?? null) : undefined,
  );
}

function duplicateSelected() {
  const n = selectedNode();
  if (!n) return;
  if (ed.extraSel.size && ed.doc) {
    const ids = topLevelIds(ed.doc, selectionNodes().map((x) => x.id));
    structEdit(et("log.multiDuplicated", { n: ids.length }), (d) => {
      const made = ids.map((id) => duplicateLayer(d, id, et("layer.copySuffix")));
      return made.every((m) => m !== null) ? made[0]! : undefined;
    });
    return;
  }
  structEdit(et("log.duplicated", { name: nodeName(n.id) }), (d) => duplicateLayer(d, n.id, et("layer.copySuffix")) ?? undefined);
}

function moveSelected(dir: -1 | 1) {
  const n = selectedNode();
  if (!n) return;
  structEdit(et(dir < 0 ? "log.movedUp" : "log.movedDown", { name: nodeName(n.id) }), (d) =>
    moveLayer(d, n.id, dir) ? n.id : undefined,
  );
}

/** 改图层名：可撤销；走结构编辑重挂，场景脚本里按名字取图层（getLayer）随之生效。返回是否改成 */
function renameLayer(id: number | string, raw: string): boolean {
  const n = ed.doc ? findNode(ed.doc.roots, id) : null;
  if (!n) return false;
  const name = raw.trim();
  if (name === n.name) return false;
  if (!name) {
    log(et("log.renameEmpty"), "warn");
    return false;
  }
  if (isLocked(id)) {
    log(et("log.renameLocked", { name: nodeName(id) }), "warn");
    return false;
  }
  return objEditOk(et("log.renamed", { from: nodeName(id), to: name }), id, (o) => {
    o.name = name;
    return true;
  });
}

const canRename = (id: number | string) => !!ed.editor && !!ed.current?.assets && ed.doc?.type === "scene" && !isLocked(id);

/** 图层树里就地改名；行不在树上（父级折叠等）时改去聚焦检视器的名称框 */
function beginRename(id: number | string) {
  if (!canRename(id)) return;
  const row = ed.treeEl.querySelector<HTMLElement>(`.ed-node[data-id="${CSS.escape(String(id))}"]`);
  const label = row?.querySelector<HTMLElement>(".ed-node-name");
  if (!row || !label) {
    const inp = ed.inspectorEl.querySelector<HTMLInputElement>("input[data-field='name']");
    inp?.focus();
    inp?.select();
    return;
  }
  const n = ed.doc ? findNode(ed.doc.roots, id) : null;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "ed-node-rename";
  input.value = n?.name ?? "";
  input.setAttribute("aria-label", et("f.name"));
  let settled = false;
  const finish = (save: boolean) => {
    if (settled) return;
    settled = true;
    if (!(save && renameLayer(id, input.value))) renderTree();
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    else if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
  for (const ev of ["click", "dblclick", "pointerdown"]) input.addEventListener(ev, (e) => e.stopPropagation());
  label.replaceWith(input);
  input.focus();
  input.select();
}

// ---------- 工程名：标题栏就地改名 + 检视器工程卡入口 ----------

/** 工程名快照：doc.title（显示名）与 project.json 里的 title（落盘 / 库条目的真正来源） */
function titleSnap(): TitleSnap {
  const p = ed.doc?.project as { title?: unknown } | undefined;
  return { title: ed.doc?.title ?? "", projectTitle: typeof p?.title === "string" ? p.title : null };
}

/** 写回工程名：project.json 的 title 一改，保存与壁纸库条目名才会跟着变 */
function applyTitleSnap(s: TitleSnap) {
  if (!ed.doc) return;
  ed.doc.title = s.title;
  const p = ed.doc.project as Record<string, unknown> | undefined;
  if (p) {
    if (s.projectTitle === null) delete p.title;
    else p.title = s.projectTitle;
  }
  syncDocTitle();
  renderSaveStatus();
  renderInspector();
  markDirty();
}

/** 改工程名：可撤销（结构命令的快照只装 objects，所以工程名单独一种命令） */
function renameProject(raw: string): boolean {
  if (!ed.doc) return false;
  const name = raw.trim();
  if (!name) {
    log(et("log.renameProjectEmpty"), "warn");
    return false;
  }
  if (name === ed.doc.title) return false;
  const from = ed.doc.title;
  const before = titleSnap();
  applyTitleSnap({ title: name, projectTitle: name });
  const after = titleSnap();
  edits.push({ kind: "title", label: et("log.renamedProject", { from, to: name }), before, after });
  syncHistoryButtons();
  log(et("log.renamedProject", { from, to: name }));
  // 壁纸库条目的名字由宿主扫盘 project.json 得出，没有改名端点：改名后要另存为项目才落盘
  if (ed.libItem && !ed.projectDir) log(et("log.renameProjectLib"), "warn");
  return true;
}

/** 标题栏就地改名：双击标题（或检视器工程卡按钮）触发 */
function beginRenameProject() {
  if (!ed.doc) return;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "ed-doc-rename";
  input.value = ed.doc.title;
  input.setAttribute("aria-label", et("proj.rename"));
  let settled = false;
  const finish = (save: boolean) => {
    if (settled) return;
    settled = true;
    const v = input.value;
    input.remove();
    syncDocTitle();
    if (save) renameProject(v);
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") finish(true);
    else if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
  for (const ev of ["click", "dblclick", "pointerdown"]) input.addEventListener(ev, (e) => e.stopPropagation());
  ed.docTitleEl.textContent = "";
  ed.docTitleEl.appendChild(input);
  input.focus();
  input.select();
}

ed.docTitleEl.addEventListener("dblclick", () => beginRenameProject());

/** 一次完整的编辑（检视器 change / 眼睛开关）：读 before → 改 → 入栈 */
function edit(id: number | string, patch: Patch) {
  const cur = ed.editor?.getLayerProps(Number(id));
  if (!cur) return;
  const keys = Object.keys(patch) as Array<keyof EditorLayerProps>;
  const before = pickProps(cur, keys);
  void applyPatch(id, patch);
  commit({ id, name: nodeName(id), before, after: structuredClone(patch) });
}

function undoRedo(dir: "undo" | "redo") {
  const cmd = edits.take(dir);
  if (!cmd) return;
  syncHistoryButtons();
  if (isVideoCmd(cmd)) {
    log(et(dir === "undo" ? "log.undo" : "log.redo", { name: cmd.label }));
    setProjectVideo(dir === "undo" ? cmd.before : cmd.after);
    return;
  }
  if (isFileCmd(cmd)) {
    log(et(dir === "undo" ? "log.undo" : "log.redo", { name: cmd.label }));
    const snap = dir === "undo" ? cmd.before : cmd.after;
    applyParticleBytes(snap.path, snap.bytes);
    markDirty();
    renderInspector();
    renderStatus();
    return;
  }
  if (isBatch(cmd)) {
    for (const c of cmd.cmds) void applyPatch(c.id, dir === "undo" ? c.before : c.after, false);
    renderTree();
    renderInspector();
    log(et(dir === "undo" ? "log.undo" : "log.redo", { name: cmd.label }));
    return;
  }
  if (isStruct(cmd)) {
    log(et(dir === "undo" ? "log.undo" : "log.redo", { name: cmd.label }));
    // 结构编辑可能同时改过文件（效果 effect.json）：先把字节换回叠加层，再 restoreObjects 重挂。
    // 顺序要紧 —— 重挂才会拿换回去的字节重新解析 pass 链（effects-parse.js:163-264），
    // 反过来则是「先按新结构挂上、再改字节」，这一帧的引擎状态与文档不符。
    const snaps = fxFileJournal.get(cmd);
    if (cmd.audio && ed.doc?.project) {
      const general = (ed.doc.project.general ??= {}) as Record<string, unknown>;
      const value = dir === "undo" ? cmd.audio.before : cmd.audio.after;
      if (value === undefined) delete general.supportsaudioprocessing;
      else general.supportsaudioprocessing = value;
    }
    if (snaps) for (const f of snaps) applyFxBytes(f.path, dir === "undo" ? f.before : f.after);
    restoreObjects(
      dir === "undo" ? cmd.before : cmd.after,
      dir === "undo" ? cmd.selBefore : cmd.selAfter,
      dir === "undo" ? cmd.propsBefore : cmd.propsAfter,
    );
    return;
  }
  if (isTitleCmd(cmd)) {
    log(et(dir === "undo" ? "log.undo" : "log.redo", { name: cmd.label }));
    applyTitleSnap(dir === "undo" ? cmd.before : cmd.after);
    return;
  }
  if (isSceneCmd(cmd)) {
    log(et(dir === "undo" ? "log.undo" : "log.redo", { name: cmd.label }));
    applySceneSnap(dir === "undo" ? cmd.before : cmd.after);
    return;
  }
  void applyPatch(cmd.id, dir === "undo" ? cmd.before : cmd.after, false);
  pendingKeys.delete(String(cmd.id));
  renderTree();
  renderInspector();
  log(et(dir === "undo" ? "log.undo" : "log.redo", { name: cmd.name }));
}

undoEl.onclick = () => undoRedo("undo");
redoEl.onclick = () => undoRedo("redo");

window.addEventListener("keydown", (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
  // 命令面板（M9/C4）：面板是查看命令注册表的入口，不是一条文档命令（注册表保持 7 条内置），
  // 所以开关直接在这里处理；面板内的输入框在面板自己的 keydown 里开合，不会走到这里。
  if ((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === "k" || (e.shiftKey && e.key.toLowerCase() === "p"))) {
    e.preventDefault();
    ensurePalette()?.toggle();
    return;
  }
  // 命令服务优先（插件可登记 / 覆盖快捷键）；内核起来之前走下面的内置链
  if (!e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.altKey && !ed.tlSel && ed.selectedId !== null &&
      /^Arrow(Up|Down|Left|Right)$/.test(e.key) && !document.querySelector("dialog[open]") &&
      !(e.target as HTMLElement).closest("#ed-left, #ed-right, [contenteditable], [role=separator], #tl-dock")) {
    const step = e.shiftKey ? 10 : 1;
    e.preventDefault();
    batchTransform(e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0,
      e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0);
    return;
  }
  if (app?.commands.handleKey(e)) {
    e.preventDefault();
    return;
  }
  // task-28 A：视口骨骼拖拽中按 Esc = 取消（不提交、不产生空撤销步、预览清回 null）
  if (e.key === "Escape" && boneCancelDrag()) {
    e.preventDefault();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
    e.preventDefault();
    undoRedo(e.shiftKey ? "redo" : "undo");
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "y") {
    e.preventDefault();
    undoRedo("redo");
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    void flushAutosave();
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
    e.preventDefault();
    duplicateSelected();
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
    e.preventDefault();
    selectAllLayers();
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
    if (!copySelected()) return;
    e.preventDefault();
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "x") {
    if (!cutSelected()) return;
    e.preventDefault();
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") {
    if (!pasteClipboard()) return;
    e.preventDefault();
  } else if ((e.key === "Delete" || e.key === "Backspace") && ed.selectedId !== null) {
    e.preventDefault();
    deleteSelected();
  }
});

/** 重挂（重新加载 / 改 DPR）后把累计热改重放到新的一代引擎上 */
async function replayLiveEdits() {
  if (!ed.editor) return;
  for (const [id, patch] of liveEdits) {
    await ed.editor.setLayerProps(Number(id), patch).catch(() => {});
  }
}

// ---------- 选中框叠加层（W5 过渡方案：视口上叠 2D canvas） ----------


let riggingPromise: Promise<RiggingModule> | null = null;
async function ensureRigging(rerender = false): Promise<RiggingModule> {
  if (host.rigging) return host.rigging;
  if (!riggingPromise) {
    riggingPromise = import("./page-rigging").then((m) => {
      host.rigging = m.riggingApi;
      return m.riggingApi;
    });
  }
  const mod = await riggingPromise;
  if (rerender) {
    renderInspector();
    drawOverlay();
  }
  return mod;
}
let modelPromise: Promise<ModelModule> | null = null;
async function ensureModel(rerender = false): Promise<ModelModule> {
  if (host.modelMod) return host.modelMod;
  if (!modelPromise) {
    modelPromise = import("./page-model").then((m) => {
      host.modelMod = m.modelApi;
      return m.modelApi;
    });
  }
  const mod = await modelPromise;
  if (rerender) renderInspector();
  return mod;
}
let fxPromise: Promise<FxModule> | null = null;
async function ensureFx(rerender = false): Promise<FxModule> {
  if (host.fxMod) return host.fxMod;
  if (!fxPromise) {
    fxPromise = import("./page-fx").then((m) => {
      host.fxMod = m.fxApi;
      return m.fxApi;
    });
  }
  const mod = await fxPromise;
  if (rerender) renderInspector();
  return mod;
}
function hasModelLayer(roots: readonly LayerNode[]): boolean {
  for (const n of roots) {
    if (n.kind === "model" || n.modelForm || hasModelLayer(n.children)) return true;
  }
  return false;
}
function hasFxOrParticleLayer(roots: readonly LayerNode[]): boolean {
  for (const n of roots) {
    if (
      n.kind === "particle" ||
      n.kind === "container" ||
      n.kind === "fullscreen-post" ||
      (Array.isArray(n.obj.effects) && n.obj.effects.length > 0) ||
      !!n.obj.solid ||
      hasFxOrParticleLayer(n.children)
    ) {
      return true;
    }
  }
  return false;
}
const canHaveEffects = (n: LayerNode) => layerKindInfo(n.kind)?.canHaveEffects === true;
function objEdit(label: string, id: number | string, mutate: (o: LayerNode["obj"]) => boolean) {
  structEdit(label, (d) => {
    const n = findNode(d.roots, id);
    return n && mutate(n.obj) ? n.id : undefined;
  });
}
function objEditOk(label: string, id: number | string, mutate: (o: LayerNode["obj"]) => boolean): boolean {
  let ok = false;
  objEdit(label, id, (o) => (ok = mutate(o)));
  return ok;
}
function modelGroup(node: LayerNode): HTMLElement {
  if (host.modelMod) return host.modelMod.modelGroup(node);
  void ensureModel(true);
  return note(et("model.notLoaded"));
}
function animLayersGroup(node: LayerNode): HTMLElement {
  if (host.modelMod) return host.modelMod.animLayersGroup(node);
  void ensureModel(true);
  return note(et("model.notLoaded"));
}
const clipsGroup = (node: LayerNode) => (host.modelMod ? host.modelMod.clipsGroup(node) : (node.modelForm ? void ensureModel(true) : undefined, null));
const modelTexGroup = (node: LayerNode) => (host.modelMod ? host.modelMod.modelTexGroup(node) : (node.modelForm ? void ensureModel(true) : undefined, null));
const boneGroup = (node: LayerNode) => (host.modelMod ? host.modelMod.boneGroup(node) : (node.modelForm ? void ensureModel(true) : undefined, null));
function attachGroup(node: LayerNode): HTMLElement | null {
  if (host.modelMod) return host.modelMod.attachGroup(node);
  if ((ed.doc && hasModelLayer(ed.doc.roots)) || node.obj.attachment) void ensureModel(true);
  return null;
}
function effectsGroup(node: LayerNode): HTMLElement {
  if (host.fxMod) return host.fxMod.effectsGroup(node);
  void ensureFx(true);
  return note(et("fx.inlineLoading"));
}
function containerGroup(node: LayerNode): HTMLElement {
  if (host.fxMod) return host.fxMod.containerGroup(node);
  void ensureFx(true);
  return note(et("fx.inlineLoading"));
}
const forgetDerivedOverlayCaches = () => {
  const fn = host.fxMod?.forgetDerivedOverlayCaches;
  fn?.();
};
const forgetFxFile = (name: string) => host.fxMod?.forgetFxFile(name);
const applyParticleBytes = (path: string, bytes: Uint8Array) => {
  if (host.fxMod) host.fxMod.applyParticleBytes(path, bytes);
  else void ensureFx().then((m) => m.applyParticleBytes(path, bytes));
};

// Lazy rigging UI/viewport delegates (declared before pointer listeners register on stageEl).
const drawWarpPins = () => host.rigging?.drawWarpPins();
const drawGeomOverlay = (session: WarpSession) => host.rigging?.drawGeomOverlay(session);
const drawSkelOverlay = (session: WarpSession) => host.rigging?.drawSkelOverlay(session);
const geomModal = () => host.rigging?.geomModal() ?? false;
const geomBusy = () => host.rigging?.geomBusy() ?? false;
const warpGrab = (e: PointerEvent, x: number, y: number) => host.rigging?.warpGrab(e, x, y) ?? false;
const boneGrab = (e: PointerEvent, x: number, y: number) => host.rigging?.boneGrab(e, x, y) ?? false;
const warpDragMove = (e: PointerEvent, x: number, y: number) => host.rigging?.warpDragMove(e, x, y) ?? false;
const boneDragMove = (e: PointerEvent, x: number, y: number) => host.rigging?.boneDragMove(e, x, y) ?? false;
const boneHoverAt = (x: number, y: number) => host.rigging?.boneHoverAt(x, y) ?? -1;
const warpDrop = (e: PointerEvent) => host.rigging?.warpDrop(e);
const boneDrop = (e: PointerEvent) => host.rigging?.boneDrop(e);
const boneCancelDrag = () => host.rigging?.boneCancelDrag() ?? false;
const warpExit = () => host.rigging?.warpExit();
const warpPanelOpen = (node: LayerNode) => host.rigging?.warpPanelOpen(node) ?? false;
const warpLayoutOf = (modelPath: string): WarpLayout | null => {
  if (!host.rigging) { if (modelPath) void ensureRigging(true); return null; }
  return host.rigging.warpLayoutOf(modelPath);
};
function warpGroup(node: LayerNode): HTMLElement | null {
  if (host.rigging) return host.rigging.warpGroup(node);
  void ensureRigging(true);
  return null;
}
const geometryGroup = (node: LayerNode) => host.rigging?.geometryGroup(node) ?? null;
const sheetGroup = (node: LayerNode) => host.rigging?.sheetGroup(node) ?? null;
const skeletonGroup = (node: LayerNode) => host.rigging?.skeletonGroup(node) ?? null;
const weightsGroup = (node: LayerNode) => host.rigging?.weightsGroup(node) ?? null;


/** 当前选中层的手柄几何（画布 CSS 坐标），drawOverlay 每帧刷新，pointerdown 据此判命中 */
let gizmo: Gizmo | null = null;

function drawOverlay() {
  if (overlayEl.parentElement !== ed.stageEl) ed.stageEl.appendChild(overlayEl);
  gizmo = null;
  const dpr = window.devicePixelRatio || 1;
  const w = ed.stageEl.clientWidth;
  const h = ed.stageEl.clientHeight;
  if (overlayEl.width !== Math.round(w * dpr) || overlayEl.height !== Math.round(h * dpr)) {
    overlayEl.width = Math.round(w * dpr);
    overlayEl.height = Math.round(h * dpr);
  }
  ed.overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
  ed.overlayCtx.clearRect(0, 0, overlayEl.width, overlayEl.height);
  const canvas = ed.stageEl.querySelector<HTMLCanvasElement>("canvas:not(#ed-overlay)");
  const cr = canvas?.getBoundingClientRect() ?? null;
  if (!cr) return;
  const sr = ed.stageEl.getBoundingClientRect();
  ed.overlayCtx.setTransform(dpr, 0, 0, dpr, (cr.left - sr.left) * dpr / viewTools.scale, (cr.top - sr.top) * dpr / viewTools.scale);
  viewTools.guides(ed.overlayCtx,w,h,dpr);
  if (marquee) drawMarquee();
  ed.overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
  if (!ed.editor || ed.selectedId === null) return;
  if (ed.extraSel.size) drawExtraOutlines();
  const outline = ed.editor.getLayerOutline(Number(ed.selectedId));
  if (!outline) return;
  ed.overlayCtx.setTransform(dpr, 0, 0, dpr, (cr.left - sr.left) * dpr / viewTools.scale, (cr.top - sr.top) * dpr / viewTools.scale);
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#0078d4";
  if (host.motion.path) { const n = selectedNode(); if (n) motionPath(ed.overlayCtx,ed.editor,n,outline.anchor); }
  const lockedSel = isLocked(ed.selectedId);
  gizmo = lockedSel ? null : gizmoOf(outline.anchor, outline.corners);
  ed.overlayCtx.lineWidth = 1.5;
  const strokePoly = (pts: Array<[number, number]>, dash: number[], width: number) => {
    ed.overlayCtx.setLineDash(dash);
    ed.overlayCtx.beginPath();
    pts.forEach(([x, y], i) => (i ? ed.overlayCtx.lineTo(x, y) : ed.overlayCtx.moveTo(x, y)));
    ed.overlayCtx.closePath();
    ed.overlayCtx.strokeStyle = "rgba(0,0,0,0.6)";
    ed.overlayCtx.lineWidth = width + 1.5;
    ed.overlayCtx.stroke();
    ed.overlayCtx.strokeStyle = accent;
    ed.overlayCtx.lineWidth = width;
    ed.overlayCtx.stroke();
    ed.overlayCtx.setLineDash([]);
    ed.overlayCtx.lineWidth = 1.5;
  };
  // 模型层：网格凸包是主轮廓（拾取区就是网格），图层矩形退成细虚线只给手柄定位
  if (outline.hull) strokePoly(outline.hull, lockedSel ? [4, 3] : [], 1.5);
  if (outline.corners) strokePoly(outline.corners, outline.hull ? [3, 3] : lockedSel ? [4, 3] : [], outline.hull ? 1 : 1.5);
  if (gizmo?.rotate) {
    const [c0, c1] = gizmo.corners;
    const [rx, ry] = gizmo.rotate;
    ed.overlayCtx.strokeStyle = accent;
    ed.overlayCtx.beginPath();
    ed.overlayCtx.moveTo((c0[0] + c1[0]) / 2, (c0[1] + c1[1]) / 2);
    ed.overlayCtx.lineTo(rx, ry);
    ed.overlayCtx.stroke();
    ed.overlayCtx.beginPath();
    ed.overlayCtx.arc(rx, ry, HANDLE / 2 + 1, 0, Math.PI * 2);
    ed.overlayCtx.fillStyle = "#fff";
    ed.overlayCtx.fill();
    ed.overlayCtx.stroke();
  }
  if (gizmo?.corners.length) {
    ed.overlayCtx.fillStyle = "#fff";
    ed.overlayCtx.strokeStyle = accent;
    for (const [x, y] of gizmo.corners) {
      ed.overlayCtx.fillRect(x - HANDLE / 2, y - HANDLE / 2, HANDLE, HANDLE);
      ed.overlayCtx.strokeRect(x - HANDLE / 2, y - HANDLE / 2, HANDLE, HANDLE);
    }
  }
  if (snapGuides) {
    ed.overlayCtx.strokeStyle = SNAP_COLOR;
    ed.overlayCtx.lineWidth = 1;
    ed.overlayCtx.beginPath();
    for (const x of snapGuides.gx) {
      ed.overlayCtx.moveTo(x, -1e4);
      ed.overlayCtx.lineTo(x, 1e4);
    }
    for (const y of snapGuides.gy) {
      ed.overlayCtx.moveTo(-1e4, y);
      ed.overlayCtx.lineTo(1e4, y);
    }
    ed.overlayCtx.stroke();
    ed.overlayCtx.lineWidth = 1.5;
  }
  const [ax, ay] = outline.anchor;
  ed.overlayCtx.strokeStyle = accent;
  ed.overlayCtx.beginPath();
  ed.overlayCtx.moveTo(ax - 6, ay);
  ed.overlayCtx.lineTo(ax + 6, ay);
  ed.overlayCtx.moveTo(ax, ay - 6);
  ed.overlayCtx.lineTo(ax, ay + 6);
  ed.overlayCtx.stroke();
  drawAttachMarkers();
  // 操控变形开着就画钉子（钉子就是钉骨 i+1）：骨骼面板的圆点会让位，免得两套标记重叠
  if (ed.warpSession) {
    drawWarpPins();
    // P1：几何线框 / 角色表视图叠在钉子之上（指针事件优先给几何与角色表，见文件末尾的监听）
    if (ed.geomMode) drawGeomOverlay(ed.warpSession);
    // P2：骨架 / 权重叠加层（骨点与父子连线、顶点按主骨着色、笔刷圈）
    if (ed.skelMode) drawSkelOverlay(ed.warpSession);
  } else drawBoneMarkers();
}

/** 骨骼面板展开时（W18）：关节点 + 父子连线，选中的骨高亮 */
const drawBoneMarkers = () => host.rigging?.drawBoneMarkers();

/** 附着点十字标记：选中模型层时画它自己的；选中普通层时画「挂到模型」里选的那个模型的（选中的附着点高亮） */
function drawAttachMarkers() {
  if (!ed.editor || !ed.doc || ed.selectedId === null) return;
  const node = findNode(ed.doc.roots, ed.selectedId);
  const pick = ed.attachPick && ed.attachPick.layer === ed.selectedId ? ed.attachPick : null;
  const modelId = node?.modelForm && !pick ? node.id : pick?.model;
  if (modelId === undefined || modelId === null) return;
  const pts = ed.editor.getAttachmentPoints(Number(modelId));
  if (!pts?.length) return;
  ed.overlayCtx.font = "11px system-ui, sans-serif";
  ed.overlayCtx.lineWidth = 1.5;
  for (const p of pts) {
    if (!p.screen) continue;
    const [x, y] = p.screen;
    const on = pick?.name === p.name;
    ed.overlayCtx.strokeStyle = "rgba(0,0,0,0.6)";
    ed.overlayCtx.lineWidth = 3;
    ed.overlayCtx.beginPath();
    ed.overlayCtx.moveTo(x - 5, y - 5);
    ed.overlayCtx.lineTo(x + 5, y + 5);
    ed.overlayCtx.moveTo(x + 5, y - 5);
    ed.overlayCtx.lineTo(x - 5, y + 5);
    ed.overlayCtx.stroke();
    ed.overlayCtx.strokeStyle = on ? SNAP_COLOR : "#ffd166";
    ed.overlayCtx.lineWidth = on ? 2 : 1.5;
    ed.overlayCtx.stroke();
    if (on || node?.modelForm) {
      ed.overlayCtx.fillStyle = "rgba(0,0,0,0.6)";
      ed.overlayCtx.fillText(p.name, x + 8, y - 5);
      ed.overlayCtx.fillStyle = on ? SNAP_COLOR : "#ffd166";
      ed.overlayCtx.fillText(p.name, x + 7, y - 6);
    }
  }
}

function drawExtraOutlines() {
  const canvas = ed.stageEl.querySelector<HTMLCanvasElement>("canvas:not(#ed-overlay)");
  if (!ed.editor || !canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const sr = ed.stageEl.getBoundingClientRect();
  const cr = canvas.getBoundingClientRect();
  ed.overlayCtx.setTransform(dpr, 0, 0, dpr, (cr.left - sr.left) * dpr / viewTools.scale, (cr.top - sr.top) * dpr / viewTools.scale);
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#0078d4";
  for (const id of ed.extraSel) {
    const o = ed.editor.getLayerOutline(Number(id));
    const c = o?.hull ?? o?.corners;
    if (!c) continue;
    ed.overlayCtx.beginPath();
    c.forEach(([x, y], i) => (i ? ed.overlayCtx.lineTo(x, y) : ed.overlayCtx.moveTo(x, y)));
    ed.overlayCtx.closePath();
    ed.overlayCtx.setLineDash([6, 3]);
    ed.overlayCtx.strokeStyle = accent;
    ed.overlayCtx.lineWidth = 1.5;
    ed.overlayCtx.stroke();
    ed.overlayCtx.setLineDash([]);
  }
  ed.overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
}

// ---------- 视口拖拽移动选中层 ----------

let snapGuides: { gx: number[]; gy: number[] } | null = null;

function snapSetup(
  ids: ReadonlyArray<number | string>,
  corners: ReadonlyArray<readonly number[]> | null,
): { box: Box | null; snap: SnapTargets | null } {
  const own = ids.map((id) => ed.editor?.getLayerOutline(Number(id))?.corners).map((c) => (c ? boxOf(c) : null));
  const box = corners && own.every(Boolean) ? unionBox(own as Box[]) : null;
  const canvas = ed.stageEl.querySelector<HTMLCanvasElement>("canvas:not(#ed-overlay)");
  const res = sceneResolution(ed.doc?.scene ?? null);
  if (!ed.editor || !box || !canvas || !res) return { box: null, snap: null };
  const layers = ed.editor.getLayers();
  const byId = new Map(layers.map((l) => [l.id, l]));
  const insideSelf = (l: (typeof layers)[number]) => {
    for (let cur: (typeof layers)[number] | undefined = l, n = 0; cur && n < 64; cur = byId.get(cur.parentId ?? NaN), n++) {
      if (ids.some((id) => String(cur!.id) === String(id))) return true;
    }
    return false;
  };
  const others: Box[] = [];
  for (const l of layers) {
    if (!l.visible || insideSelf(l)) continue;
    const c = ed.editor.getLayerOutline(l.id)?.corners;
    const b = c ? boxOf(c) : null;
    if (b) others.push(b);
  }
  const r = canvas.getBoundingClientRect();
  return { box, snap: snapTargets(sceneFrame(fitEl.value, r.width / viewTools.scale, r.height / viewTools.scale, res.w, res.h), others) };
}

const DRAG_FIELD: Record<DragMode, keyof EditorLayerProps> = { move: "origin", scale: "scale", rotate: "angles" };

function canvasPoint(e: PointerEvent | MouseEvent): { x: number; y: number } | null {
  const canvas = ed.stageEl.querySelector<HTMLCanvasElement>("canvas:not(#ed-overlay)");
  if (!canvas) return null;
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) / viewTools.scale, y: (e.clientY - r.top) / viewTools.scale };
}

function overSelected(x: number, y: number): boolean {
  if (!ed.editor || ed.selectedId === null) return false;
  return ed.editor.hitTestAt(x, y, { includeHidden: true }).some((h) => isSelected(h.id));
}

ed.stageEl.addEventListener("pointerdown", (e) => {
  // P1：几何 / 角色表模式下指针事件归它们（切片 / 拓扑 / 顶点偏移 / 涂抹），别把层一起拖走
  if (geomModal()) return;
  if (!ed.editor || ed.selectedId === null || isLocked(ed.selectedId) || e.button !== 0 || e.altKey) return;
  const p = canvasPoint(e);
  if (!p) return;
  // 操控变形：钉子比手柄优先（钉子常常就压在手柄 / 角点附近）
  if (warpGrab(e, p.x, p.y)) return;
  // task-28 A：骨骼面板开着时，骨点比手柄优先；半径外一律不吞（负控判据咬这条）
  if (boneGrab(e, p.x, p.y)) return;
  const handle = handleAt(gizmo, p.x, p.y);
  if (!handle && !overSelected(p.x, p.y)) return;
  const props = ed.editor.getLayerProps(Number(ed.selectedId));
  if (!props) return;
  const dragOthers: Array<{ id: number | string; props0: EditorLayerProps }> = [];
  if (!handle && ed.doc && ed.extraSel.size) {
    for (const id of topLevelIds(ed.doc, selectionNodes().map((n) => n.id))) {
      if (String(id) === String(ed.selectedId) || isLocked(id)) continue;
      const p0 = ed.editor.getLayerProps(Number(id));
      if (p0) dragOthers.push({ id, props0: structuredClone(p0) });
    }
  }
  const dragIds = [ed.selectedId, ...dragOthers.map((o) => o.id)];
  ed.drag = {
    mode: handle?.kind ?? "move",
    id: ed.selectedId,
    pointerId: e.pointerId,
    x0: p.x,
    y0: p.y,
    props0: structuredClone(props),
    anchor: gizmo?.anchor ?? [p.x, p.y],
    ...layerAxes(gizmo?.corners ?? []),
    moved: false,
    ...(handle ? { box: null, snap: null } : snapSetup(dragIds, gizmo?.corners ?? null)),
    others: handle ? [] : dragOthers,
  };
  ed.stageEl.setPointerCapture(e.pointerId);
});

ed.stageEl.addEventListener("pointermove", (e) => {
  const p = canvasPoint(e);
  if (!p) return;
  if (warpDragMove(e, p.x, p.y)) return;
  if (boneDragMove(e, p.x, p.y)) return;
  if (!ed.drag || e.pointerId !== ed.drag.pointerId || !ed.editor) {
    if (e.buttons) return;
    const h = !isLocked(ed.selectedId) ? handleAt(gizmo, p.x, p.y) : null;
    // task-28 A：手柄优先，其次可拖的骨点（光标给 move），再次整体层
    const cursor = h ? h.kind : ed.boneHover >= 0 ? "move" : !isLocked(ed.selectedId) && overSelected(p.x, p.y) ? "move" : "";
    if ((ed.stageEl.dataset.cursor ?? "") !== cursor) ed.stageEl.dataset.cursor = cursor;
    return;
  }
  const dx = p.x - ed.drag.x0;
  const dy = p.y - ed.drag.y0;
  if (!ed.drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
  ed.drag.moved = true;
  const p0 = ed.drag.props0;
  if (ed.drag.mode === "move") {
    let mx = dx;
    let my = dy;
    snapGuides = null;
    if (viewTools.snap && ed.drag.box && ed.drag.snap && !(e.metaKey || e.ctrlKey)) {
      const r = snapMove(ed.drag.box, dx, dy, ed.drag.snap, 6 / viewTools.scale);
      mx = r.dx;
      my = r.dy;
      if (r.gx.length || r.gy.length) snapGuides = { gx: r.gx, gy: r.gy };
    }
    const d = ed.editor.screenDeltaToLocal(Number(ed.drag.id), mx, my);
    if (!d) return;
    void applyPatch(ed.drag.id, { origin: [p0.origin[0] + d[0], p0.origin[1] + d[1], p0.origin[2]] });
    for (const o of ed.drag.others) {
      const od = ed.editor.screenDeltaToLocal(Number(o.id), mx, my);
      if (od) void applyPatch(o.id, { origin: [o.props0.origin[0] + od[0], o.props0.origin[1] + od[1], o.props0.origin[2]] });
    }
    return;
  }
  const from: Pt = [ed.drag.x0, ed.drag.y0];
  const to: Pt = [p.x, p.y];
  if (ed.drag.mode === "rotate") {
    const z = rotateZ(p0.angles[2], ed.drag.anchor, from, to, e.shiftKey ? 15 : 0);
    void applyPatch(ed.drag.id, { angles: [p0.angles[0], p0.angles[1], z] });
    return;
  }
  void applyPatch(ed.drag.id, { scale: scaleXY(p0.scale, ed.drag.anchor, from, to, ed.drag, e.shiftKey) });
});

function endDrag(e: PointerEvent) {
  if (!ed.drag || e.pointerId !== ed.drag.pointerId) return;
  const d = ed.drag;
  ed.drag = null;
  snapGuides = null;
  if (!d.moved || !ed.editor) return;
  ed.suppressClick = true;
  const key = DRAG_FIELD[d.mode];
  const cmds: PropsCmd[] = [];
  for (const o of [{ id: d.id, props0: d.props0 }, ...d.others]) {
    const after = ed.editor.getLayerProps(Number(o.id));
    if (after) cmds.push({ id: o.id, name: nodeName(o.id), before: pickProps(o.props0, [key]), after: pickProps(after, [key]) });
  }
  commitMany(et("log.multiMoved", { n: cmds.length }), cmds);
  renderInspector();
}
ed.stageEl.addEventListener("pointerup", endDrag);
ed.stageEl.addEventListener("pointercancel", endDrag);
// 操控变形的钉子拖动是另一条通道（不进 drag / 不进 undo）：引擎预览 + 悬停高亮
ed.stageEl.addEventListener("pointerup", warpDrop);
ed.stageEl.addEventListener("pointercancel", warpDrop);
// task-28 A：视口骨骼拖拽同理（预览不进 undo；松手那一下才提交一次）
ed.stageEl.addEventListener("pointerup", boneDrop);
ed.stageEl.addEventListener("pointercancel", boneDrop);

// ---------- 指针工作室（B5 / M11：停帧摆位 → 轨迹录制 → 回放） ----------
// 引擎指针通道（pointer.js → pushPointer）本来就在；这里补的是「编辑器主动驱动」。
// 指针对场景是纯运行时状态（scene.json 没有指针字段，计划 §6 决策 3），所以这一整段
// 不碰 doc / undo / 导出：只经 pointerStudio.push 驱动 uniform。

const ptrMenuEl = $<HTMLElement>("#pointer-menu");
const ptrBtnEl = $<HTMLButtonElement>("#tb-pointer");
const ptrXEl = $<HTMLInputElement>("#ptr-x");
const ptrYEl = $<HTMLInputElement>("#ptr-y");
const ptrParkEl = $<HTMLButtonElement>("#ptr-park");
const ptrCenterEl = $<HTMLButtonElement>("#ptr-center");
const ptrNameEl = $<HTMLInputElement>("#ptr-name");
const ptrRecEl = $<HTMLButtonElement>("#ptr-rec");
const ptrTracksEl = $<HTMLSelectElement>("#ptr-tracks");
const ptrPlayEl = $<HTMLButtonElement>("#ptr-play");
const ptrDelEl = $<HTMLButtonElement>("#ptr-del");
const ptrStateEl = $<HTMLElement>("#ptr-state");

/** localStorage 只作兜底：隐私模式下取用会抛，拿不到就当没有 */
function pointerStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** 视口归一化坐标：与 pointer.js 同口径（原点左上、Y 朝下），按渲染画布算而不是叠加层 */
function pointerUV(e: PointerEvent): { u: number; v: number } | null {
  const canvas = ed.stageEl.querySelector<HTMLCanvasElement>("canvas:not(#ed-overlay)");
  if (!canvas) return null;
  const r = canvas.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const p = clampPoint((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  return p ? { u: p.x, v: p.y } : null;
}

const pointerStudio = createPointerStudio({
  push: (u, v, buttons) => ed.instance?.pushPointer(u, v, buttons),
  leave: () => ed.instance?.pointerLeave(),
  isPaused: () => !ed.userPlaying,
  clock: () => (ed.editor ? ed.editor.time * 1000 : 0),
  now: () => performance.now(),
  log: (msg, level) => log(msg, level),
  t: (key, params) => et(key, params),
  storage: pointerStorage(),
});

/** 摆位模式：叠加层临时接管鼠标（pointer-events:auto），与既有的图层拖拽互斥 */
let ptrParking = false;

/** 叠加层要不要接管鼠标：摆位或录制中；接管期间 engine 自己的鼠标通道收不到事件，由这边主动驱动 */
const pointerCaptureOn = () => ptrParking || pointerStudio.recording();

function syncPointerCapture() {
  const on = pointerCaptureOn();
  overlayEl.style.pointerEvents = on ? "auto" : "none";
  overlayEl.style.cursor = ptrParking ? "crosshair" : "";
}

/** 轨迹下拉：列表变了才重建（每帧刷新会把用户正在看的项顶掉） */
function syncPointerTracks() {
  const tracks = pointerStudio.list();
  if (!tracks.length) {
    ptrTracksEl.disabled = true;
    if (ptrTracksEl.dataset.names !== "empty") {
      ptrTracksEl.innerHTML = "";
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = et("ptr.empty");
      ptrTracksEl.append(opt);
      ptrTracksEl.dataset.names = "empty";
    }
    return;
  }
  ptrTracksEl.disabled = false;
  const names = tracks.map((t) => t.name).join("\n");
  if (ptrTracksEl.dataset.names !== names) {
    ptrTracksEl.innerHTML = "";
    for (const t of tracks) {
      const opt = document.createElement("option");
      opt.value = t.name;
      opt.textContent = `${t.name} · ${(t.duration / 1000).toFixed(2)}s`;
      ptrTracksEl.append(opt);
    }
    ptrTracksEl.dataset.names = names;
  }
  const active = pointerStudio.activeName();
  if (active && ptrTracksEl.value !== active) ptrTracksEl.value = active;
}

const setText = (el: HTMLElement, text: string) => {
  if (el.textContent !== text) el.textContent = text;
};

function syncPointerState() {
  if (pointerStudio.recording()) {
    setText(ptrStateEl, et("ptr.recording", { n: pointerStudio.recordingPoints() }));
  } else if (pointerStudio.replaying()) {
    const at = pointerStudio.replayAt();
    setText(ptrStateEl, et("ptr.replayAt", { name: pointerStudio.replayName() ?? "", t: ((at ? at.t : 0) / 1000).toFixed(2) }));
  } else {
    const p = pointerStudio.parkedPoint();
    setText(ptrStateEl, p ? et("ptr.parkedAt", { x: p.x.toFixed(3), y: p.y.toFixed(3) }) : et("ptr.parkedNone"));
  }
  setText(ptrRecEl, et(pointerStudio.recording() ? "ptr.recStop" : "ptr.rec"));
  setText(ptrPlayEl, et(pointerStudio.replaying() ? "ptr.playStop" : "ptr.play"));
  syncPointerTracks();
}

function setPointerParking(on: boolean) {
  ptrParking = on;
  syncPointerCapture();
  ptrParkEl.textContent = et(on ? "ptr.parkEnd" : "ptr.park");
  syncPointerState();
}

/** 从数值框摆位；未暂停时 place 会拒绝并提示（停帧语义） */
function parkFromInputs(force = false) {
  const p = pointerStudio.place(ptrXEl.value, ptrYEl.value, { force });
  if (!p) return null;
  ptrXEl.value = String(p.x);
  ptrYEl.value = String(p.y);
  syncPointerState();
  log(et("log.ptrParked", { x: p.x.toFixed(3), y: p.y.toFixed(3) }));
  return p;
}

function pointerDragTo(e: PointerEvent) {
  const uv = pointerUV(e);
  if (!uv) return null;
  ptrXEl.value = uv.u.toFixed(3);
  ptrYEl.value = uv.v.toFixed(3);
  // 录制中除了驱动 uniform（接管期间引擎自己收不到鼠标），还采一个带时间戳的点
  if (pointerStudio.recording()) pointerStudio.record(uv.u, uv.v);
  const p = pointerStudio.place(uv.u, uv.v, { force: true, buttons: e.buttons });
  syncPointerState();
  return p;
}

overlayEl.addEventListener("pointerdown", (e) => {
  if (!pointerCaptureOn()) return;
  e.stopPropagation();
  e.preventDefault();
  // 录制中允许在播放态描轨迹（时间戳来自录制时钟）；摆位仍然要求停帧
  if (ptrParking && ed.userPlaying) {
    log(et("log.ptrNeedPause"), "warn");
    return;
  }
  overlayEl.setPointerCapture(e.pointerId);
  pointerDragTo(e);
});
overlayEl.addEventListener("pointermove", (e) => {
  if (!pointerCaptureOn() || !overlayEl.hasPointerCapture(e.pointerId)) return;
  e.stopPropagation();
  pointerDragTo(e);
});
const pointerDragEnd = (e: PointerEvent) => {
  if (!pointerCaptureOn() || !overlayEl.hasPointerCapture(e.pointerId)) return;
  e.stopPropagation();
  overlayEl.releasePointerCapture(e.pointerId);
};
overlayEl.addEventListener("pointerup", pointerDragEnd);
overlayEl.addEventListener("pointercancel", pointerDragEnd);

ptrParkEl.onclick = () => setPointerParking(!ptrParking);
ptrCenterEl.onclick = () => {
  ptrXEl.value = "0.5";
  ptrYEl.value = "0.5";
  parkFromInputs();
};
ptrXEl.oninput = () => parkFromInputs();
ptrYEl.oninput = () => parkFromInputs();

/** 录制开关：开 = 叠加层接管鼠标开始采点，关 = 成一条命名轨迹（内存 + localStorage 兜底） */
function togglePointerRecord() {
  if (!ed.instance) return;
  if (pointerStudio.recording()) {
    const track = pointerStudio.stopRecord();
    if (track) ptrNameEl.value = "";
  } else {
    if (ptrParking) setPointerParking(false);
    pointerStudio.startRecord(ptrNameEl.value);
    log(et("log.ptrRecordStart"));
  }
  syncPointerCapture();
  syncPointerState();
}
ptrRecEl.onclick = () => togglePointerRecord();

// 回放：按时间轴播放头取样驱动 uniform（停帧下拖时间轴也能看指针走到哪）
ptrPlayEl.onclick = () => {
  if (pointerStudio.replaying()) pointerStudio.stopReplay();
  else if (!pointerStudio.startReplay(ptrTracksEl.value)) log(et("ptr.empty"), "warn");
  syncPointerState();
};
ptrDelEl.onclick = () => {
  if (!pointerStudio.remove(ptrTracksEl.value)) return;
  syncPointerState();
};
ptrTracksEl.onchange = () => {
  pointerStudio.select(ptrTracksEl.value);
  syncPointerState();
};

function closePtrMenu() {
  if (pointerStudio.recording()) togglePointerRecord();
  ptrMenuEl.hidden = true;
  if (ptrParking) setPointerParking(false);
}

ptrBtnEl.onclick = (e) => {
  e.stopPropagation();
  if (!ptrMenuEl.hidden) {
    closePtrMenu();
    return;
  }
  closeExportMenu();
  closeRenderMenu();
  closeRecMenu();
  const r = ptrBtnEl.getBoundingClientRect();
  ptrMenuEl.style.left = `${r.left}px`;
  ptrMenuEl.style.top = `${r.bottom + 2}px`;
  ptrMenuEl.hidden = false;
  // 视口工具条在视口上方，往下放不下就翻到按钮上方；左侧越界也夹回窗口内
  const box = ptrMenuEl.getBoundingClientRect();
  if (r.bottom + 2 + box.height > window.innerHeight - 6) {
    ptrMenuEl.style.top = `${Math.max(6, r.top - box.height - 2)}px`;
  }
  if (r.left + box.width > window.innerWidth - 6) {
    ptrMenuEl.style.left = `${Math.max(6, window.innerWidth - box.width - 6)}px`;
  }
  syncPointerState();
};
document.addEventListener("click", (e) => {
  if (!ptrMenuEl.hidden && !ptrMenuEl.contains(e.target as Node)) closePtrMenu();
});

// ---------- 框选（C1）：拖空白处拉矩形，松手把相交的层并进选区 ----------

/** 起拖时的层包围盒快照（画布 CSS 像素）：拖拽期间手柄不变，不必每帧重量 */
let marqueeLayers: MarqueeLayer[] = [];
let marquee: {
  pointerId: number;
  /** 起拖点 / 当前点，画布 CSS 像素 */
  ax: number;
  ay: number;
  bx: number;
  by: number;
  /** ⇧ / ⌘ 起拖 = 追加选（再框已选层即剔除） */
  add: boolean;
  moved: boolean;
} | null = null;
const MARQUEE_THRESHOLD = 3;

/** 量一遍当前层的包围盒；模型层取凸包的外接矩形 */
function marqueeSnapshot(): MarqueeLayer[] {
  if (!ed.editor) return [];
  return ed.editor.getLayers().map((l) => {
    const o = ed.editor!.getLayerOutline(Number(l.id));
    const c = o?.hull ?? o?.corners;
    return { id: l.id, visible: l.visible, box: boxFromCorners(c) };
  });
}

function marqueeRect(): Box | null {
  return marquee ? rectOf(marquee.ax, marquee.ay, marquee.bx, marquee.by) : null;
}

/** 叠加层里画框选矩形（drawOverlay 每帧调） */
function drawMarquee() {
  const r = marqueeRect();
  if (!marquee || !marquee.moved || !r) return;
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#0078d4";
  ed.overlayCtx.setLineDash([4, 3]);
  ed.overlayCtx.fillStyle = "rgba(0, 120, 212, 0.12)";
  ed.overlayCtx.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
  ed.overlayCtx.strokeStyle = accent;
  ed.overlayCtx.lineWidth = 1;
  ed.overlayCtx.strokeRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
  ed.overlayCtx.setLineDash([]);
}

ed.stageEl.addEventListener("pointerdown", (e) => {
  if (marquee || !ed.editor || !ed.doc || ed.doc.type !== "scene" || e.button !== 0 || e.altKey) return;
  // P1：几何 / 角色表模式下不框选（点在图上是要涂抹 / 切片 / 翻格子）
  if (geomModal()) return;
  const p = canvasPoint(e);
  if (!p) return;
  // 命中手柄 / 已选中层的交给上面的拖拽；点在别的层上是点选，也不框选
  if (handleAt(gizmo, p.x, p.y) || overSelected(p.x, p.y)) return;
  if (ed.editor.hitTestAt(p.x, p.y).some((h) => !isLocked(h.id))) return;
  marqueeLayers = marqueeSnapshot();
  marquee = { pointerId: e.pointerId, ax: p.x, ay: p.y, bx: p.x, by: p.y, add: e.shiftKey || e.metaKey || e.ctrlKey, moved: false };
  ed.stageEl.setPointerCapture(e.pointerId);
});

ed.stageEl.addEventListener("pointermove", (e) => {
  if (!marquee || e.pointerId !== marquee.pointerId) return;
  const p = canvasPoint(e);
  if (!p) return;
  marquee.bx = p.x;
  marquee.by = p.y;
  if (!marquee.moved && Math.hypot(marquee.bx - marquee.ax, marquee.by - marquee.ay) >= MARQUEE_THRESHOLD) marquee.moved = true;
});

ed.stageEl.addEventListener("pointerup", (e) => {
  if (!marquee || e.pointerId !== marquee.pointerId) return;
  const m = marquee;
  marquee = null;
  if (!m.moved) return;
  ed.suppressClick = true;
  const r = rectOf(m.ax, m.ay, m.bx, m.by);
  const hits = marqueeHits(marqueeLayers, r);
  const ids = marqueeSelect(
    selectionNodes().map((n) => n.id),
    hits,
    m.add,
  );
  if (!ids.length) {
    selectMany(null, []);
    log(et("log.marqueeNone"));
    return;
  }
  selectMany(ids[0], ids.slice(1));
  log(et("log.marqueePick", { n: ids.length, hit: hits.length }));
});

ed.stageEl.addEventListener("pointercancel", (e) => {
  if (marquee && e.pointerId === marquee.pointerId) marquee = null;
});

// ---------- 图层剪贴板（A10）：⌘C / ⌘X / ⌘V，跨文档靠内存 + localStorage ----------

/** 粘贴偏移（画布局部单位）：错开一点，免得贴在同一处看不出来 */
const PASTE_OFFSET = 16;
/** 页内剪贴板；跨页 / 刷新后由 localStorage 兜底恢复 */
let layerClip: LayerClip | null = null;

function clipboardSource(): { objs: SceneObject[]; nodes: LayerNode[] } | null {
  if (!ed.doc || ed.doc.type !== "scene" || !ed.editor) return null;
  const objs = ed.doc.scene?.objects;
  if (!Array.isArray(objs)) return null;
  const nodes = selectionNodes();
  if (!nodes.length) return null;
  return { objs: objs as SceneObject[], nodes };
}

function writeClipboard(clip: LayerClip) {
  layerClip = clip;
  save(LAYER_CLIP_KEY, stringifyLayerClip(clip));
}

function readClipboard(): LayerClip | null {
  if (layerClip) return layerClip;
  const raw = load(LAYER_CLIP_KEY);
  layerClip = raw ? parseLayerClip(raw) : null;
  return layerClip;
}

/** 复制选中的整棵子树；返回是否吃掉了这次按键 */
function copySelected(): boolean {
  const src = clipboardSource();
  if (!src) return false;
  const clip = serializeLayerClip(
    src.objs,
    src.nodes.map((n) => n.id),
  );
  if (!clip) return false;
  writeClipboard(clip);
  const n = src.nodes.length;
  log(et("log.layerCopied", { n, name: nodeName(src.nodes[0].id) }));
  return true;
}

/** 剪切 = 复制 + 删掉（删除本身进撤销栈） */
function cutSelected(): boolean {
  if (!copySelected()) return false;
  const n = selectionNodes().length;
  deleteSelected();
  log(et("log.layerCut", { n }));
  return true;
}

/** 粘贴：重新分配 id，父级尽量指回原层级；落进撤销栈 */
function pasteClipboard(): boolean {
  const clip = readClipboard();
  if (!clip || !ed.doc || ed.doc.type !== "scene") return false;
  let added: number[] = [];
  // structEdit 的 mutate 返回值只用来决定粘贴后选谁；返回 [] 表示没改成功
  structEdit(et("log.layerPasted", { n: clip.objs.length }), (d) => {
    added = pasteLayerClip(d, clip, [PASTE_OFFSET, -PASTE_OFFSET]);
    // 返回值只用于「粘贴后主选谁」；多选由下面的 selectMany 补齐
    return added.length ? added[0] : undefined;
  });
  if (!added.length) return false;
  selectMany(added[0], added.slice(1));
  // task-28 B（§8.2 L5「跨文档粘贴不搬资源」）：检测子树引用、而本工程资源表里没有的文件。
  // 只提示一次：**不阻断粘贴**（上面已经粘完了）、**不自动拷贝资源**（把文件搬进目标工程是另一件事）。
  const missing = missingPasteResources(clipRefPaths(clip), ed.overlay?.list() ?? []);
  if (missing.length) {
    const { shown, rest } = pasteMissingHint(missing);
    log(
      et("log.pasteMissing", {
        n: missing.length,
        list: shown.join("、"),
        more: rest ? et("log.pasteMissingMore", { m: rest }) : "",
      }),
      "warn",
    );
  }
  return true;
}

// ---------- 状态栏 ----------

function renderStatus() {
  syncExportButton();
  renderSaveStatus();
  const title = ed.doc ? ed.doc.title : ed.previewItem ? ed.previewItem.title : et("st.none");
  stDocEl.textContent = title;
  stDocEl.title = title;
  stFormEl.textContent = ed.doc
    ? ed.doc.form
      ? et(`form.${ed.doc.form}`)
      : ed.doc.type
    : ed.previewItem
      ? `${et("st.previewOnly")} · ${libraryKindOf(ed.previewItem) ?? ed.previewItem.type}`
      : "";
  const n = ed.doc ? (ed.instance?.info?.layerCount ?? ed.doc.objectCount) : undefined;
  stLayersEl.textContent = ed.doc && n !== undefined ? et("st.layers", { n }) : "";
  const docRes = sceneResolution(ed.doc?.scene ?? null);
  const infoRes = ed.instance?.info && ed.instance.info.width > 0 ? { w: ed.instance.info.width, h: ed.instance.info.height } : null;
  const res = docRes ?? (ed.previewItem ? infoRes : null);
  stResEl.textContent = [res ? `${res.w}×${res.h}` : "", aspectEl.value === "fill" ? et("aspect.fill") : aspectEl.value]
    .filter(Boolean)
    .join(" · ");
  if (!ed.instance?.stats.running) {
    stFpsEl.textContent = "— FPS";
    stFpsEl.classList.add("idle");
  }
}

setInterval(() => {
  const s = ed.instance?.stats;
  if (!s || !s.running) {
    stFpsEl.textContent = "— FPS";
    stFpsEl.classList.add("idle");
    return;
  }
  stFpsEl.textContent = et("st.fps", { n: Math.round(s.fps) });
  stFpsEl.classList.remove("idle");
  refreshScriptIssues();
  syncScriptsBanner();
}, 500);

// ---------- 壁纸库 / 壁纸配置 / 渲染 / 性能 / 使用说明：播放与编辑同一个页面 ----------

const MEDIA_BASE = `${location.origin}/media/dev`;
const WEB_BASE = `${location.origin}/web/dev`;
ed.mediaBase = MEDIA_BASE;
ed.webBase = WEB_BASE;
/** 播放侧部件的文案：编辑器词典优先，其余沿用 bench 词典 */
const pt = (key: string, params?: Record<string, string | number>) => (hasText(key) ? et(key, params) : t(key, params));

function syncPanelTools(panel: HTMLElement, id: string) {
  for (const el of panel.querySelectorAll<HTMLElement>(":scope > .wb-panel-head > [data-tools]")) el.hidden = el.dataset.tools !== id;
}

type AgentReviewHandle = ReturnType<typeof import("./ui/agent-review").agentReview>;
let reviewPanel: AgentReviewHandle | null = null;
let reviewLoading = false;
const panelTabs = {
  left: initTabs($("#ed-layers"), { storageKey: "we-editor-tab-left", onChange: (id) => syncPanelTools($("#ed-layers"), id) }),
  center: initTabs($("#ed-center"), {
    storageKey: "we-editor-tab-center",
    onChange: (id) => {
      if (id === "viewport") requestAnimationFrame(layoutStage);
    },
  }),
  bottom: initTabs($("#ed-console"), {
    storageKey: "we-editor-tab-bottom",
    onChange: (id) => {
      syncPanelTools($("#ed-console"), id);
      if (id === "perf") requestAnimationFrame(() => perfPanel.render());
    },
  }),
  right: initTabs($("#ed-right"), {
    storageKey: "we-editor-tab-right",
    onChange: (id) => {
      if (id === "agent") ensureReviewPanel();
    },
  }),
};
function ensureReviewPanel() {
  if (reviewPanel || reviewLoading) return;
  reviewLoading = true;
  void import("./ui/agent-review").then(({ agentReview }) => {
    reviewLoading = false;
    reviewPanel = agentReview($("#ed-agent"), {
      current: () => ed.current,
      hasAssetEdits: () => {
        if (!ed.overlay?.added().length) return false;
        const active = new Set(ed.overlay.list());
        return ed.overlay.added().some((f) => active.has(f.name));
      },
      locked: isLocked,
      hasDirectory: () => !!ed.projectDir,
      async openCopy(files) {
        if (ed.current) return;
        const opened = await openLocalFiles(files);
        if (!opened.reviewBase || opened.doc.type !== "scene") throw new Error(et("agent.needProject"));
        if (ed.current) return;
        await openWith(opened.doc.title, async () => opened, {
          origin: { kind: "local" },
          after: () => {
            releaseProject();
            ed.scriptsAllowed = false;
          },
        });
      },
      apply({ project, scene, sceneChanged, files, diff }) {
        structEdit(et("agent.history", { n: diff.length }), (d) => {
          d.project = project;
          if (sceneChanged && d.scene) {
            for (const f of files) ed.overlay!.put(f.name, f.data, f.group);
            d.scene.objects = scene.objects;
          }
          return ed.selectedId;
        });
      },
    });
    reviewPanel?.changed();
  });
}

// initTabs 的首次 select 不触发 onChange，这里补一次，面板工具条才不会错档显示
syncPanelTools($("#ed-layers"), panelTabs.left.current());

const renderSettings = mountRenderSettings({
  fps: $("#fps"),
  volume: $("#volume"),
  volumeVal: $("#volume-val"),
  aa: $("#aa"),
  pq: $("#pq"),
  pp: $("#pp"),
  fsr: $("#fsr"),
  fadeIn: $("#fadein"),
  // 渐显是挂载期效果，热更无通道：勾选变化重挂预览（保留时间轴位置），让开关立刻可见
  onFadeChange: () => {
    void mountCurrent(true);
  },
  weAssetsMode: $<HTMLSelectElement>("#we-assets-mode"),
  weAssetsDir: $<HTMLInputElement>("#we-assets-dir"),
  weAssetsPick: $<HTMLButtonElement>("#we-assets-pick"),
  weAssetsClear: $<HTMLButtonElement>("#we-assets-clear"),
  weAssetsStatus: $<HTMLElement>("#we-assets-status"),
  onAssetsChange: () => {
    renderInspector();
    if (ed.doc || ed.previewItem) void mountCurrent(true);
  },
  assetsLog: log,
  sysAudio: $("#audio-sys"),
  audioStatus: $("#audio-state"),
  audioMeter: $("#audio-meter"),
  instance: () => ed.instance,
});

const perfPanel = mountPerfPanel({
  summary: $("#perf-summary"),
  canvas: $("#perf-canvas"),
  t: pt,
  stats: () => ed.instance?.stats ?? null,
  fpsCap: () => renderSettings.fpsCap(),
  visible: () => panelTabs.bottom.current() === "perf",
});

const wallpaperConfig = mountWallpaperConfig({
  body: $("#props-body"),
  state: $("#props-state"),
  filter: $("#props-filter"),
  showAll: $("#props-all"),
  reset: $("#props-reset"),
  mediaBase: MEDIA_BASE,
  t: pt,
  log,
  apply: (values) => {
    // 只有场景能就地热更（编辑态与仅预览态共用 SceneInstance）；网页 / 视频壁纸保存后重挂
    const kind = ed.doc?.type ?? (ed.previewItem ? libraryKindOf(ed.previewItem) : null);
    if (!ed.instance || kind !== "scene" || (!ed.doc && !ed.previewItem)) return false;
    ed.instance.setProperties(values as Record<string, PropertyValue>);
    return true;
  },
  reload: () => void mountCurrent(true),
});

/** 新窗口全屏播放（渲染器页），参数口径同桌面宿主 */
function playerUrl(it: LibraryItem): string {
  const kind = libraryKindOf(it);
  const p = new URLSearchParams();
  p.set("type", kind ?? it.type.toLowerCase());
  if (kind === "scene") p.set("src", it.itemId);
  else if (kind === "web") p.set("src", `${WEB_BASE}/${it.itemId}/${it.file ?? "index.html"}`);
  else if (it.file) p.set("src", `${MEDIA_BASE}/${it.itemId}/${it.file}`);
  const r = renderSettings.mountOptions();
  p.set("sceneFps", String(r.fps));
  p.set("aa", r.quality?.antiAliasing ?? "off");
  p.set("pq", r.quality?.particles ?? "high");
  p.set("pp", r.quality?.postProcessing ?? "high");
  p.set("fsr", r.quality?.upscaling?.replace(/^fsr31-/, "") ?? "off");
  p.set("muted", String(!(r.volume! > 0)));
  p.set("loop", "true");
  p.set("mediaBase", MEDIA_BASE);
  p.set("localAssets", renderSettings.localAssetsMode());
  p.set("scriptTrust", ed.scriptsAllowed ? "trusted" : "off");
  return `${import.meta.env.BASE_URL}renderer/index.html?${p}`;
}

async function confirmDiscardOrFlush(): Promise<boolean> {
  if (!ed.doc || !ed.dirty) return true;
  if (ed.projectDir) {
    await flushAutosave();
    return true;
  }
  return confirmDialog({
    title: et("dlg.discardTitle"),
    body: et("lib.discardConfirm", { title: ed.doc.title }),
    ok: et("dlg.discardOk"),
    danger: true,
  });
}

function clearWorkspaceState() {
  closeStudio();
  host.endAnimSolo();
  host.dropBonePick();
  if (ed.warpSession) warpExit();
  ed.boneDrag = null;
  ed.boneHover = -1;
  ed.warpLayoutCache.clear();
  ed.warpLoadingPaths.clear();
  ed.warpLayoutTries.clear();
  destroyInstance();
  ed.current?.source.dispose?.();
  ed.previewSource?.dispose?.();
  stopPreview();
  releaseProject();
  ed.current = null;
  ed.overlay = null;
  ed.doc = null;
  ed.selectedId = null;
  ed.extraSel.clear();
  ed.collapsed.clear();
  ed.docDriven = false;
  ed.origin = null;
  ed.libItem = null;
  ed.previewItem = null;
  ed.previewSource = null;
  scriptDrafts.clear();
  resetHistory();
  scriptsBannerEl.hidden = true;
  reviewPanel?.reset();
}

async function clearWorkspace() {
  if (!(ed.doc || ed.current || ed.previewItem || ed.instance)) return;
  if (!(await confirmDiscardOrFlush())) return;
  ++ed.openGen;
  ed.mounting = false;
  ed.userPlaying = false;
  clearWorkspaceState();
  ed.emptyEl.hidden = false;
  syncDocTitle();
  syncLibraryItem();
  renderTree();
  renderInspector();
  renderStatus();
  syncPlayButton();
  syncTimeline();
  drawOverlay();
  log(et("log.cleared"));
}

async function previewLibrary(it: LibraryItem) {
  if (!libraryKindOf(it)) {
    log(et("log.libUnsupported", { title: it.title, type: it.type }), "warn");
    return;
  }
  if (!ed.doc && ed.previewItem?.itemId === it.itemId && ed.instance) return;
  if (!(await confirmDiscardOrFlush())) return;
  const gen = ++ed.openGen;
  await ed.hostProbe;
  if (gen !== ed.openGen) return;
  clearWorkspaceState();
  ed.origin = { kind: "library" };
  ed.userPlaying = true;
  ed.libItem = it;
  ed.previewItem = it;
  ed.previewSource = previewSourceFor(it, MEDIA_BASE, WEB_BASE);
  ed.scriptsAllowed = scriptsAllowedByDefault("library", ed.hostUp, SCRIPTS_OVERRIDE);
  ed.emptyEl.hidden = true;
  syncDocTitle();
  syncLibraryItem();
  renderTree();
  renderInspector();
  renderStatus();
  syncPlayButton();
  syncTimeline();
  drawOverlay();
  await mountCurrent();
}

async function openLibrary(it: LibraryItem, opts: { forceEdit?: boolean } = {}) {
  if (!opts.forceEdit && libraryPanel.previewOnly) {
    await previewLibrary(it);
    return;
  }
  if (ed.doc && ed.libItem?.itemId === it.itemId) return;
  if (!(await confirmDiscardOrFlush())) return;
  if (!libraryKindOf(it)) {
    log(et("log.libUnsupported", { title: it.title, type: it.type }), "warn");
    return;
  }
  await openWith(it.title, () => openLibraryItem(it, MEDIA_BASE, WEB_BASE), { origin: { kind: "library" }, library: it, play: true });
  // 打开作品后左栏落回图层树：接下来要做的是编辑，不是继续挑壁纸
  panelTabs.left.select("layers");
}

const libraryPanel = mountLibraryPanel({
  list: $("#lib-list"),
  filter: $("#lib-filter"),
  typeFilter: $("#type-filter"),
  path: $("#libpath"),
  count: $("#lib-count"),
  refresh: $("#lib-refresh"),
  pickDir: $("#lib-pick"),
  previewToggle: $<HTMLButtonElement>("#lib-preview-only"),
  mediaBase: MEDIA_BASE,
  t: pt,
  log,
  open: (it) => void openLibrary(it),
  openEdit: (it) => void openLibrary(it, { forceEdit: true }),
  onPreviewChange: (on) => log(et(on ? "log.previewOnlyOn" : "log.previewOnlyOff")),
  play: (it) => void window.open(playerUrl(it), "_blank", "noopener"),
});

/** 当前文档与壁纸库的关联变了：高亮库条目、切换「壁纸配置」、重置帧率曲线 */
function syncLibraryItem() {
  libraryPanel.setActive(ed.libItem?.itemId ?? null, !ed.doc && !!ed.previewItem);
  wallpaperConfig.setItem(ed.libItem?.itemId ?? null);
  perfPanel.reset();
  renderSaveStatus();
}

// 使用说明：中栏标签；帮助按钮 / 赞赏按钮 / 插件弹窗 / #docs=editor|plugins|library 直达
const DOC_KIND_KEY = "we-editor-docs-kind";
const asDocKind = (v: string | null | undefined): DocKind | null => (DOC_KINDS.includes(v as DocKind) ? (v as DocKind) : null);
let docKind: DocKind = asDocKind(localStorage.getItem(DOC_KIND_KEY)) ?? "editor";
const docsViewEl = $<HTMLElement>("#docs-view");
const docsSwitchBtns = [...document.querySelectorAll<HTMLButtonElement>("#docs-switch [data-doc]")];

let docsRenderGen = 0;
function renderDocsView() {
  for (const b of docsSwitchBtns) {
    const on = b.dataset.doc === docKind;
    b.classList.toggle("active", on);
    b.setAttribute("aria-checked", String(on));
  }
  const gen = ++docsRenderGen;
  const kind = docKind;
  const lang = getLang();
  void import("../bench/docs").then(({ renderDocs }) => {
    if (gen !== docsRenderGen) return;
    renderDocs($("#docs-body"), kind, lang);
  });
}

function showDocs(kind: DocKind = docKind) {
  if (kind !== docKind) {
    docKind = kind;
    try {
      localStorage.setItem(DOC_KIND_KEY, kind);
    } catch {
      /* 只是不记住 */
    }
    renderDocsView();
    docsViewEl.scrollTop = 0;
  }
  panelTabs.center.select("docs");
}

/** 仓库地址（标题栏 GitHub 图标）：与 package.json 的 repository 保持一致 */
const GH_URL = "https://github.com/oneincase/webwallgl";

for (const b of docsSwitchBtns) b.onclick = () => showDocs(asDocKind(b.dataset.doc) ?? docKind);
$<HTMLButtonElement>("#ed-help").onclick = () => showDocs("editor");
$<HTMLButtonElement>("#gh-btn").onclick = () => {
  // 标题栏右上角的 GitHub 图标：新窗口打开仓库（noopener：别把本页交给对方脚本）
  window.open(GH_URL, "_blank", "noopener");
};

function docsFromHash() {
  const m = /^#docs(?:=(\w+))?$/.exec(location.hash);
  if (m) showDocs(asDocKind(m[1]) ?? docKind);
}
window.addEventListener("hashchange", docsFromHash);

onChangeLang(() => {
  renderDocsView();
  libraryPanel.render();
  wallpaperConfig.refresh();
  renderSettings.refreshAssetLabels();
  perfPanel.render();
});


// ---------- 新建（模板）/ 图片成层 ----------

// Import pipeline delegates registered from `./page-import`.


// ---------- 图层树（P0 只读：来自 scene.json） ----------

const LOCK_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M5 7V5a3 3 0 0 1 6 0v2h1.5v7h-9V7zm1.2 0h3.6V5a1.8 1.8 0 0 0-3.6 0z"/></svg>';
const UNLOCK_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M5 7V5a3 3 0 0 1 5.9-.8l-1.15.35A1.8 1.8 0 0 0 6.2 5v2h6.3v7h-9V7zm-.3 1.2v4.6h6.6V8.2z"/></svg>';

ed.lyAddEl.onclick = () => {
  ed.imagePickFor = "layer";
  inImageEl.click();
};
const textMenuEl = $<HTMLElement>("#text-menu");
const particleMenuEl = $<HTMLElement>("#particle-menu");
const modelMenuEl = $<HTMLElement>("#model-menu");
function presetMenu(btn: HTMLButtonElement, menu: HTMLElement, pick: (preset: string) => void) {
  btn.onclick = (e) => {
    e.stopPropagation();
    for (const m of [textMenuEl, particleMenuEl, modelMenuEl]) if (m !== menu) m.hidden = true;
    if (!menu.hidden) {
      menu.hidden = true;
      return;
    }
    const r = btn.getBoundingClientRect();
    menu.style.left = `${r.left}px`;
    menu.style.top = `${r.bottom + 2}px`;
    menu.hidden = false;
  };
  document.addEventListener("click", (e) => {
    if (!menu.hidden && !menu.contains(e.target as Node)) menu.hidden = true;
  });
  // 委托：菜单项会随注册表重建（粒子模板 / 木偶生成器）
  menu.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-preset]");
    if (!b || !menu.contains(b)) return;
    menu.hidden = true;
    pick(b.dataset.preset!);
  });
}
presetMenu(ed.lyAddTextEl, textMenuEl, (p) => addText(p as TextPreset));
presetMenu(ed.lyAddParticleEl, particleMenuEl, (p) => addParticle(p as ParticlePreset));

/** 菜单项与注册表对齐：已有的静态按钮（带 data-et 词条）原样复用，新增的按 title 出文案 */
function syncMenuItems(menu: HTMLElement, attr: "preset" | "generator", items: ReadonlyArray<{ id: string; label: string; et?: string }>) {
  const sel = `button[data-${attr}]`;
  const existing = new Map([...menu.querySelectorAll<HTMLButtonElement>(sel)].map((b) => [b.dataset[attr]!, b]));
  for (const it of items) {
    let b = existing.get(it.id);
    existing.delete(it.id);
    if (!b) {
      b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.dataset[attr] = it.id;
      if (it.et) b.dataset.et = it.et;
    }
    b.textContent = it.label;
    menu.appendChild(b);
  }
  for (const b of existing.values()) b.remove();
}

function renderParticleMenu() {
  syncMenuItems(
    particleMenuEl,
    "preset",
    particleTemplates.list().map((t) => {
      const key = `pt.${t.id}`;
      return { id: t.id, label: t.title !== undefined ? textOf(t.title, getLang(), t.id) : hasText(key) ? et(key) : t.id, et: t.title === undefined && hasText(key) ? key : undefined };
    }),
  );
}

/** 木偶生成器挂在「导入模型」菜单末尾（按钮 data-generator，与形态预设分开） */
function renderGeneratorMenu() {
  syncMenuItems(
    modelMenuEl,
    "generator",
    puppetGenerators.list().map((g) => ({ id: g.id, label: textOf(g.title, getLang(), g.id) })),
  );
}
const inGenEl = document.createElement("input");
inGenEl.type = "file";
inGenEl.hidden = true;
document.body.appendChild(inGenEl);
let genPick: string | null = null;
modelMenuEl.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-generator]");
  const g = b && puppetGenerators.get(b.dataset.generator!);
  if (!g) return;
  modelMenuEl.hidden = true;
  genPick = g.id;
  inGenEl.accept = g.accept;
  inGenEl.multiple = true;
  inGenEl.click();
});
inGenEl.onchange = () => {
  const files = Array.from(inGenEl.files ?? []);
  inGenEl.value = "";
  const g = genPick ? puppetGenerators.get(genPick) : undefined;
  if (files.length && g) void importModelFiles(files, "puppet", g);
};
ed.lyAddVideoEl.onclick = () => {
  ed.videoPickFor = "layer";
  inVideoEl.click();
};
presetMenu(ed.lyAddModelEl, modelMenuEl, (p) => {
  ed.modelFormPick = p === "puppet" || p === "mesh" ? p : null;
  inModelEl.click();
});
ed.lyAddSoundEl.onclick = () => {
  ed.soundPickFor = null;
  inSoundEl.click();
};
// 容器层 / 全屏后期层：预置参数的结构编辑（可撤销），新层进树后由检视器改旗标
ed.lyAddContainerEl.onclick = () => addContainer();
ed.lyAddPostEl.onclick = () => addContainer("post");
// 透明层（M5 补 A12b）：自定义尺寸的空效果画布 —— 尺寸在加层时就问，别让用户先加一个看不见的层再去找尺寸
ed.lyAddAlphaEl.onclick = () => openAlphaDialog();

// 透明层尺寸对话框（M5 补 A12b）：加完是个看不见的层，所以尺寸必须在加层前问清楚。
// 非法尺寸（空 / 0 / NaN）直接禁用「添加」，不让 NaN 流进 scene.json；窗口级快捷键在
// INPUT 上会提前 return（main.ts:2960），所以数字框里敲键、回车都不会误触编辑器命令。
// M4 A6：light / camera 直接建层（无模板菜单），走 addKindLayer → LayerKindDef.create
ed.lyAddLightEl.onclick = () => addKindLayer("light");
ed.lyAddCameraEl.onclick = () => addKindLayer("camera");
ed.lyUpEl.onclick = () => moveSelected(-1);
ed.lyDownEl.onclick = () => moveSelected(1);
ed.lyDupEl.onclick = () => duplicateSelected();
ed.lyDelEl.onclick = () => deleteSelected();
ed.lyGroupEl.onclick = () => groupSelected();
ed.lyUngroupEl.onclick = () => ungroupSelected();
// 树搜索 / 折叠全部 / 隔离（C2）的事件绑定（元素引用在文件顶部）
filterEl.addEventListener("input", () => setTreeQuery(filterEl.value));
filterEl.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  filterEl.value = "";
  setTreeQuery("");
});
ed.filterClearEl.onclick = () => {
  filterEl.value = "";
  setTreeQuery("");
  filterEl.focus();
};
ed.treeCollapseEl.onclick = () => setAllCollapsed(true);
ed.treeExpandEl.onclick = () => setAllCollapsed(false);
ed.treeIsolateEl.onclick = () => toggleIsolate();

// ---------- 图层树拖拽：落在行上 1/3 = 之前、下 1/3 = 之后、中间 = 放进去 ----------

/** 模型层只读信息（W12）：全部经引擎 getModelInfo 取，模型没装上时只给一句说明 */

// ---------- task-28 A：W18a 视口骨骼 gizmo（拖拽平移 / 旋转） ----------
// 视口已经在画骨点与父子连线（drawBoneMarkers）；这里补的是「直接拖骨点」：
//   默认拖 = 平移该骨（bonePick.t），按住 ⌘/Ctrl 拖 = 旋转该骨（bonePick.r[2]，i18n 键 bn.dragHint 里写明）
//   拖动中只走 setBonePose 预览（引擎未提交姿势，不进文档）；松手才经 applyBoneEdit 提交一次 = 一步 ⌘Z。
//   屏幕 → 局部复用既有的 editor.screenDeltaToLocal（和图层拖动 / 操控变形同一套换算，不新写矩阵），
//   它本身就是「透视族返回 null」，与 W15「透视层不能视口拖动」同口径 —— 透视场景一律不进拖拽，
//   由骨骼面板里的 bn.persp 注说明原因（不许静默无反应）。
//   旋转角 = 指针绕骨点的局部角度差（r[2]）：2D 场景的 rx/ry 恒 0，见 mdl-math.js 的 [t,r,s] 9 分量。

// ── Rigging stage pointer listeners (preserving listener registration order after gizmo & marquee) ──
ed.stageEl.addEventListener("pointerdown", (e) => {
  if (!host.rigging?.geomPointerDown(e)) return;
  e.stopImmediatePropagation();
  e.preventDefault();
});
ed.stageEl.addEventListener("pointermove", (e) => {
  if (!host.rigging?.geomPointerMove(e)) return;
  e.stopImmediatePropagation();
});
ed.stageEl.addEventListener("pointerup", (e) => {
  if (!geomBusy()) return;
  host.rigging?.geomPointerUp(e);
  e.stopImmediatePropagation();
});
ed.stageEl.addEventListener("pointercancel", (e) => {
  if (!geomBusy()) return;
  host.rigging?.geomPointerUp(e);
  e.stopImmediatePropagation();
});
ed.stageEl.addEventListener("pointerdown", (e) => {
  if (!host.rigging?.skelPointerDown(e)) return;
  e.stopImmediatePropagation();
  e.preventDefault();
});
ed.stageEl.addEventListener("pointermove", (e) => {
  if (!host.rigging?.skelPointerMove(e)) return;
  e.stopImmediatePropagation();
});
ed.stageEl.addEventListener("pointerup", (e) => {
  if (!host.rigging?.skelPointerUp(e)) return;
  e.stopImmediatePropagation();
});
ed.stageEl.addEventListener("pointercancel", (e) => {
  if (!host.rigging?.skelPointerUp(e)) return;
  e.stopImmediatePropagation();
});


/** task-12 ②：片段拖拽的当前来源（行每次 renderInspector 都会重建，所以状态放在模块级） */
/** 速率这类会校验失败的字段：返回是否改成，失败时调用方把控件复原 */

// ---------- 效果（W7 基础集）：增删 / 开关 / 排序 / 参数，全走结构编辑 ----------


// ---------- 文字层：新建（普通 / 时钟 / 日期）、内容 / 字体 / 字号 / 对齐 / 背景，全走结构编辑 ----------

/** 页面量字用的 FontFace（与引擎各自注册，族名互不相干）；键 = 路径 + 字节指纹 */

// ---------- 插件宿主（PLUGIN-ARCHITECTURE §2）：main.ts 的闭包包成服务，内置分组 / 命令 / 导出目标登记成插件 ----------

/** 内置检视器分组（顺序 = 旧版硬编码顺序；占 100 的整数倍，插件分组可插在中间） */
const BUILTIN_INSPECTOR: InspectorGroup[] = [
  { id: "multi", order: 100, when: () => ed.extraSel.size > 0, render: () => multiGroup(), tab: "props" },
  { id: "edit", order: 200, when: () => true, render: editGroup, tab: "props" },
  // M4 A5：对象属性直通层（十六个对象级字段）
  { id: "objprops", order: 250, when: () => true, render: objPropsGroup, tab: "props" },
  { id: "anim", order: 300, when: canAnimate, render: animGroup, tab: "anim" },
  { id: "text", order: 400, when: (n) => n.kind === "text", render: textGroup, tab: "props" },
  // M4 A6：light / camera
  { id: "light", order: 450, when: (n) => n.kind === "light", render: lightGroup, tab: "props" },
  { id: "camera", order: 460, when: (n) => n.kind === "camera", render: cameraGroup, tab: "props" },
  { id: "particle", order: 500, when: (n) => n.kind === "particle", render: particleGroup, tab: "props" },
  { id: "sound", order: 600, when: (n) => n.kind === "sound", render: soundGroup, tab: "props" },
  // 操控变形（伪 Live2D）：普通图片层就能转木偶，所以是普通分组而不是木偶工具
  // （木偶工具只在 node.modelForm 存在时才出现，图片层拿不到）
  {
    id: "warp",
    order: 1150,
    when: (n) =>
      (n.kind === "image" && !n.modelForm) ||
      (n.modelForm === "puppet" && warpLayoutOf(String(n.obj.image ?? "")) !== null),
    render: warpGroup,
    tab: "model",
  },
  // P1 几何与角色表：几何（格数 / 细分 / 切片 / Padding / Lock / Edit Topology）与
  // 角色表（limb 部件表 → parts 绘制序）；都挂在操控变形会话上，所以同 tab = model
  { id: "geometry", order: 1160, when: warpPanelOpen, render: geometryGroup, tab: "model" },
  { id: "sheet", order: 1170, when: warpPanelOpen, render: sheetGroup, tab: "model" },
  // P2 骨架与权重：WE 的 Weights 窗口（骨列表 / 打点建骨 / 涂抹权重 / 4 影响上限）
  { id: "skeleton", order: 1180, when: warpPanelOpen, render: skeletonGroup, tab: "model" },
  { id: "weights", order: 1190, when: warpPanelOpen, render: weightsGroup, tab: "model" },
  // 容器 / 全屏后期：三种旗标（直通 / 实心 / 后期）。实心层虽不是容器，也在这里给旗标
  // （引擎的 solid 判定还认 solidlayer，见 container.ts 的 solidRenders）
  { id: "attach", order: 1200, when: () => true, render: attachGroup, tab: "props" },
  {
    id: "container",
    order: 1250,
    when: (n) => n.kind === "container" || n.kind === "fullscreen-post" || !!n.obj.solid,
    render: containerGroup,
    tab: "props",
  },
  { id: "video", order: 1300, when: isVideoNode, render: videoInfoGroup, tab: "props" },
  { id: "effects", order: 1400, when: canHaveEffects, render: effectsGroup, tab: "fx" },
  { id: "bindings", order: 1500, when: () => true, render: bindingsGroup, tab: "logic" },
  { id: "scripts", order: 1600, when: () => true, render: scriptsGroup, tab: "logic" },
];

/** 模型层专属分组（木偶工具） */
const BUILTIN_PUPPET_TOOLS: PuppetTool[] = [
  { id: "model", order: 700, when: () => true, render: modelGroup, tab: "model" },
  { id: "anim-layers", order: 800, when: () => true, render: animLayersGroup, tab: "anim" },
  { id: "clips", order: 900, when: () => true, render: clipsGroup, tab: "anim" },
  { id: "model-tex", order: 1000, when: () => true, render: modelTexGroup, tab: "model" },
  { id: "bones", order: 1100, when: () => true, render: boneGroup, tab: "model" },
];

const VIDEO_EXPORTER: Exporter = {
  id: "video",
  title: "export.video",
  order: 40,
  accepts: "scene",
  enabled: () => !!ed.editor,
  action: () => openRecMenu(),
};

let app: EditorApp | null = null;

/** 插件运行日志（管理面板的「插件日志」区读它；与 console 无关，纯内存环形缓冲） */
const pluginLog = createPluginLog();

function reportPluginError(name: string, e: unknown, where = "callback", pluginId = name) {
  const msg = (e as Error)?.message ?? String(e);
  pluginLog.push(pluginId, "error", `${where}: ${msg}`);
  log(et("log.pluginError", { name, where, msg }), "error");
}

/** 日志记账用的插件 id：外部插件的代码子插件挂载时带了清单 meta，没有就退回 Scope 名 */
function manifestIdOf(s: { name: string; meta: Record<string, unknown> }): string {
  const m = s.meta.manifest as { id?: string } | undefined;
  return typeof m?.id === "string" ? m.id : s.name;
}

/** 工程用到的外部插件（导出时写进 project.json 的 editor.plugins） */
function usedPlugins(): Array<{ id: string; version?: string }> {
  const out = new Map<string, { id: string; version?: string }>();
  for (const s of app?.scopes() ?? []) {
    const m = s.meta.manifest as { id?: string; version?: string } | undefined;
    if (s.status === "active" && m?.id) out.set(m.id, m.version ? { id: m.id, version: m.version } : { id: m.id });
  }
  return [...out.values()];
}

const docService: DocService = {
  current: () => ed.doc,
  selectedId: () => ed.selectedId,
  selection: () => selectedNode(),
  find: (id) => (ed.doc ? findNode(ed.doc.roots, id) : null),
  select: (id) => selectLayer(id),
  isLocked: (id) => isLocked(id),
  editObject(label, id, mutate) {
    return objEditOk(label, id, mutate);
  },
  editStructure(label, mutate) {
    structEdit(label, (d) => mutate(d) ?? undefined);
  },
  refresh() {
    renderTree();
    renderInspector();
  },
  log: (msg, level) => log(msg, level),
};

// ── 命令面板 + 动态快捷键总览（M9/C4）──
// 面板条目、输入过滤、快捷键总览三处都只从 commands 注册表（editor/services/commands.ts）枚举，
// 没有第二份手写命令表：标题 / 分类由 id 按约定推出（`cmd.<id>` / `cmd.cat.<id 首段>`，词条在
// editor/i18n.ts），需要自定义文案的命令在 CommandDef.title / .category 上覆盖。
let commandPalette: CommandPalette | null = null;
let palettePending: "open" | "toggle" | null = null;
let paletteLoading = false;
const paletteFacade = {
  open() { if (commandPalette) commandPalette.open(); else palettePending = "open"; },
  toggle() { if (commandPalette) commandPalette.toggle(); else palettePending = "toggle"; },
};

/** 懒建命令面板（打开前不碰这几个 DOM 且按需加载 UIChunk；宿主缺失时返回 null 而不是抛） */
function ensurePalette(): { open(): void; toggle(): void } | null {
  if (commandPalette) return commandPalette;
  const cmds = app?.commands;
  const dialog = $<HTMLDialogElement>("#ed-palette");
  if (!cmds || !dialog) return null;
  if (!paletteLoading) {
    paletteLoading = true;
    void import("./ui/command-palette").then(({ createCommandPalette }) => {
      paletteLoading = false;
      if (commandPalette) return;
      commandPalette = createCommandPalette({
        dialog,
        input: $<HTMLInputElement>("#ed-palette-input"),
        list: $<HTMLElement>("#ed-palette-list"),
        shortcuts: $<HTMLElement>("#ed-palette-shortcuts"),
        keysButton: $<HTMLButtonElement>("#ed-palette-keys"),
        closeButton: $<HTMLButtonElement>("#ed-palette-close"),
        commands: cmds,
        t: (key, params) => et(key, params),
        has: hasText,
        text: (v, fallback) => textOf(v, getLang(), fallback),
        log: (msg) => log(msg, "warn"),
      });
      onChangeLang(() => commandPalette?.refresh());
      const act = palettePending;
      palettePending = null;
      if (act === "open") commandPalette.open();
      else if (act === "toggle") commandPalette.toggle();
    });
  }
  return paletteFacade;
}

$<HTMLButtonElement>("#ed-palette-btn").onclick = () => ensurePalette()?.open();

const builtinUiPlugin = {
  name: "builtin-ui",
  inject: ["inspector", "inspector.tabs", "puppet.tools", "exporters", "commands"],
  apply(ctx: import("./core").Context) {
    for (const t of BUILTIN_INSPECTOR_TABS) ctx.contribute("inspector.tabs", t);
    for (const g of BUILTIN_INSPECTOR) ctx.contribute("inspector", g);
    for (const t of BUILTIN_PUPPET_TOOLS) ctx.contribute("puppet.tools", t);
    ctx.contribute("exporters", VIDEO_EXPORTER);
    const cmds = ctx.get("commands");
    const cmd = (c: Parameters<typeof cmds.register>[0]) => ctx.effect(() => cmds.register(c, ctx.name));
    // 内置命令：展示信息（标题 / 分类）由 id 按约定推出（`cmd.<id>` / `cmd.cat.<id 首段>`，见
    // editor/ui/command-palette.ts），词条补在 editor/i18n.ts —— 命令面板与动态快捷键总览
    // 只枚举这份注册表，没有第二份手写命令表；需要自定义文案的命令在 CommandDef 上写 title/category。
    cmd({ id: "edit.undo", keys: "Mod+Z", run: () => undoRedo("undo") });
    cmd({ id: "edit.redo", keys: ["Mod+Shift+Z", "Mod+Y"], run: () => undoRedo("redo") });
    cmd({ id: "file.save", keys: "Mod+S", run: () => void saveDocument() });
    cmd({ id: "layer.duplicate", keys: "Mod+D", run: () => duplicateSelected() });
    cmd({ id: "layer.rename", keys: "F2", when: () => ed.selectedId !== null, run: (name) => (typeof name === "string" ? renameLayer(ed.selectedId!, name) : beginRename(ed.selectedId!)) });
    cmd({ id: "layer.delete", keys: ["Delete", "Backspace"], when: () => ed.selectedId !== null, run: () => deleteSelected() });
    cmd({ id: "export.run", needsArg: true, run: (id) => void runExport(String(id)) });
  },
};

async function bootPlugins() {
  app = await bootEditor(
    {
      doc: docService,
      history: { stack: () => edits, undo: () => undoRedo("undo"), redo: () => undoRedo("redo") },
      assets: {
        overlay: () => ed.overlay,
        put: (name, data, group) => {
          if (!ed.overlay) return false;
          ed.overlay.put(name, data, group ?? name);
          return true;
        },
        read: async (name) => (ed.overlay ? ed.overlay.read(name) : null),
        has: (name) => !!ed.overlay?.has(name),
        list: () => ed.overlay?.list() ?? [],
        unique: (p) => {
          const taken = (x: string) => !!ed.overlay?.has(x) || (ed.overlay?.list() ?? []).includes(x);
          if (!taken(p)) return p;
          const dot = p.lastIndexOf(".");
          const [stem, ext] = dot > p.lastIndexOf("/") ? [p.slice(0, dot), p.slice(dot)] : [p, ""];
          for (let i = 2; ; i++) if (!taken(`${stem}-${i}${ext}`)) return `${stem}-${i}${ext}`;
        },
        addReferenceScanner: (fn) => addReferenceScanner(fn),
        referenced: (d) => referencedGroups(d),
      },
      engine: { controls: () => ed.editor, remount: () => void mountCurrent(true) },
    },
    {
      // 内置 UI 插件（检视器分组 / 木偶工具 / 视频导出 / 快捷键命令）也走 catalog + profile：
      // 与其它内置插件同一条装配路径，profile 里可按名字 disable 或替换实现
      catalog: { "builtin-ui": builtinUiPlugin },
      profile: { plugins: [{ name: "builtin-ui" }] },
      onError: (s, e, where) => reportPluginError(s.name, e, where, manifestIdOf(s)),
    },
  );
  const ui = app.ui;
  const pluginToolsEl = $<HTMLElement>("#ed-plugin-tools");
  const syncPluginTools = () => (pluginToolsEl.hidden = !ui.items("toolbar").length);
  let unmountTools = ui.mount("toolbar", pluginToolsEl);
  ui.onChange("toolbar", syncPluginTools);
  onChangeLang(() => {
    unmountTools();
    unmountTools = ui.mount("toolbar", pluginToolsEl);
  });
  syncPluginTools();
  // ── 插件槽位接线（M10/D1）──
  // 除主工具条外的槽位：每个槽位一个宿主容器（editor/index.html），沿用同一条纪律——
  // 没有贡献就隐藏、切语言时重建（item.render 里可能用了 t()）。
  const pluginSlotHosts: Array<[string, string]> = [
    ["menu.export", "#ed-plugin-export"],
    ["menu.add", "#ed-plugin-add"],
    ["panel.right", "#ed-plugin-right"],
    ["inspector.project", "#ed-plugin-project"],
    ["statusbar", "#ed-plugin-status"],
    ["viewport.overlay", "#ed-plugin-overlay"],
  ];
  const unmountPluginSlots: Array<() => void> = [];
  const mountPluginSlots = () => {
    for (const [slot, sel] of pluginSlotHosts) {
      const host = $<HTMLElement>(sel);
      const sync = () => (host.hidden = !ui.items(slot).length);
      unmountPluginSlots.push(ui.mount(slot, host), ui.onChange(slot, sync));
      sync();
    }
  };
  mountPluginSlots();
  onChangeLang(() => {
    for (const off of unmountPluginSlots.splice(0)) off();
    mountPluginSlots();
  });
  await app.root.kernel.settle();
  for (const u of app.load.unresolved) log(et("log.pluginError", { name: u.name, where: "inject", msg: u.missing.join(", ") }), "warn");
  inspectorGroups.onChange(() => renderInspector());
  inspectorTabs.onChange(() => renderInspector());
  puppetTools.onChange(() => renderInspector());
  particleTemplates.onChange(renderParticleMenu);
  puppetGenerators.onChange(renderGeneratorMenu);
  modelImporters.onChange(syncModelAccept);
  exporters.onChange(renderExportMenu);
  onChangeLang(() => {
    renderParticleMenu();
    renderGeneratorMenu();
    renderExportMenu();
  });
  renderParticleMenu();
  renderGeneratorMenu();
  syncModelAccept();
  renderExportMenu();
  renderInspector();
  await startExternalPlugins(app);
}

const EXAMPLE_PLUGIN_FILES = import.meta.glob<string>(["../examples/plugins/*/**", "!../examples/plugins/*/src/**"], { query: "?raw", import: "default" });

/** 外部插件：内置示例 + 已安装（IndexedDB）+ 插件目录（dev 宿主在时），目录来源轮询热重载 */
async function startExternalPlugins(a: EditorApp) {
  await ed.hostProbe;
  const sources = [bundledSource(EXAMPLE_PLUGIN_FILES, "../examples/plugins"), storeSource(a.storage), ...(ed.hostUp ? [dirSource()] : [])];
  const m = createPluginManager({
    root: a.root,
    sources,
    settings: a.settings,
    deps: { importModule: blobImporter, settings: a.settings, storage: a.storage },
  });
  const text = (v: string | Record<string, string> | undefined, fb: string) => textOf(v, getLang(), fb);
  const panel = mountPluginPanel({
    dialog: $<HTMLDialogElement>("#plugins-dlg"),
    list: $("#plugins-list"),
    manager: m,
    settings: a.settings,
    logs: pluginLog,
    t: et,
    text,
    log,
    confirmInstall: async (man) => {
      const { low, high } = permissionSummary(man);
      const perms = !low.length && !high.length
        ? et("pl.installNoPerms")
        : et("pl.installPerms", { list: [...high, ...low].join(", ") });
      return confirmDialog({
        title: et("dlg.installTitle"),
        body: `${text(man.name, man.id)} v${man.version}\n${perms}`,
        note: high.length ? et("pl.installHigh", { list: high.join(", ") }) : undefined,
        ok: et("dlg.installOk"),
      });
    },
  });
  // 插件出错/装完/权限开关都往日志里记，面板开着时立刻刷新那一行
  pluginLog.onChange(() => {
    const dlg = $<HTMLDialogElement>("#plugins-dlg");
    if (dlg.open) panel.render();
  });
  const inPluginEl = $<HTMLInputElement>("#in-plugin");
  $("#tb-plugins").onclick = () => panel.open();
  $("#plugins-close").onclick = () => $<HTMLDialogElement>("#plugins-dlg").close();
  $("#plugins-docs").onclick = () => {
    $<HTMLDialogElement>("#plugins-dlg").close();
    showDocs("plugins");
  };
  $("#plugins-refresh").onclick = () => void m.refresh().then(panel.render);
  $("#plugins-install").onclick = () => inPluginEl.click();
  inPluginEl.onchange = () => {
    const files = Array.from(inPluginEl.files ?? []);
    inPluginEl.value = "";
    if (files.length) void panel.installFiles(files);
  };
  const desktop = (window as { webwallglDesktop?: { openPluginsDir?: () => Promise<unknown> } }).webwallglDesktop;
  const openDirEl = $<HTMLButtonElement>("#plugins-open-dir");
  if (desktop?.openPluginsDir) {
    openDirEl.hidden = false;
    openDirEl.onclick = () => void desktop.openPluginsDir!();
  }
  onChangeLang(() => panel.render());
  await m.refresh();
  if (ed.hostUp) m.watch();
}

// ---------- 启动 ----------

registerHost({
  log, markDirty, commit, commitMany, applyPatch, structEdit, edit,
  restoreObjects, applyFxBytes, mountCurrent, openWith, openLibrary, previewLibrary, clearWorkspace,
  destroyInstance, drawOverlay, layoutStage, selectLayer, selectMany,
  toggleSelect, selectionNodes, selectedNode, nodeName, isSelected,
  isLocked, canRename, renameLayer, beginRename, beginRenameProject,
  duplicateSelected, deleteSelected, undoRedo, syncHistoryButtons,
  syncDocTitle, syncLibraryItem, syncPanelTools, canvasPoint, overSelected,
  showDocs, usedPlugins, reportPluginError, ensureRigging,
  renderParticleMenu, renderGeneratorMenu, addReferenceScanner, referencedGroups,
  syncPointerState, renderStatus, canHaveEffects, objEdit, objEditOk, ensureModel, ensureFx,
  forgetDerivedOverlayCaches, forgetFxFile, applyParticleBytes,
  particleFileSection: (node, editable) =>
    host.fxMod ? host.fxMod.particleFileSection(node, editable) : (void ensureFx(true), note(et("fx.inlineLoading"))),
  selectLeftTab: (id) => panelTabs.left.select(id),
  libraryPanel,
  renderSettings,
  stockFonts: () => renderSettings.stockFonts(),
  pointerStudioTick: () => !!pointerStudio.tick(),
  modeIsPro: () => viewTools.mode.value !== "base",
  isPointerStudioRecording: () => pointerStudio.recording(),
});

applyEditorStatic();
layoutStage();
renderTree();
renderInspector();
renderStatus();
syncPlayButton();
syncTimeline();
requestAnimationFrame(tickTimeline);
void bootPlugins().catch((e) => log(et("log.pluginError", { name: "kernel", where: "boot", msg: (e as Error).message }), "error"));
renderDocsView();
docsFromHash();
void (async () => {
  await libraryPanel.load();
  const item = new URL(location.href).searchParams.get("item");
  if (!item) return;
  const it = libraryPanel.find(item);
  if (!it) {
    log(et("log.libItemMissing", { id: item }), "warn");
    return;
  }
  panelTabs.left.select("layers");
  await openLibrary(it, { forceEdit: true });
})();
// 内置浏览器里刷新 / 重开后，提示上次的工程还在（有 ?item= 时按库条目走，不提示）
void checkVirtualResume();
// 再看有没有未保存编辑的快照（计划 §2 C3）：两条横幅各有各的 DOM 与文案，互不顶替
void checkDraftRecovery();

// Studio adapters reuse the same document commands and asset overlays as the inspector.

const designer = {
  edit: (fn: (d: EditorDoc) => boolean) => structEdit(tr("设计配置", "Design settings"), (d) => (fn(d) ? ed.selectedId : undefined)),
  selection: selectionNodes,
  locked: isLocked,
  preview: previewProp,
  control: (v: PropView, fn: (value: unknown) => void) => propValueControl(v, true, fn),
  paste: (clip: LayerClip) => structEdit(tr("插入组件", "Insert component"), (d) => pasteLayerClip(d, clip, [24, -24])[0]),
  add: addText,
};
const diagnostics = {
  issues: () => ed.editor?.getScriptIssues() ?? [],
  watch: (n: LayerNode) => ed.editor?.getLayerProps(Number(n.id)),
  fps: () => ed.instance?.stats.fps ?? 0,
  drafts: scriptDrafts,
  locked: isLocked,
  update: (n: LayerNode, key: string, code: string) => objEdit(tr("编辑脚本", "Edit script"), n.id, (o) => setScript(o, key, code)),
  check: async () => {
    const target = ed.doc!,
      missing = new Set<string>();
    const image = await capturePreview();
    if (target !== ed.doc) throw Error(tr("工程已切换", "Project changed"));
    const result = await runExportPipeline("pkg", target, () => collectCurrent(image, missing), {
      dryRun: true,
      meta: { plugins: usedPlugins() },
    });
    for (const path of missing)
      result.diags.push({ level: "error", source: "assets", code: "missing", path, message: tr("无法读取", "Unreadable") });
    return result;
  },
  publish: () => void runExport("pkg"),
};
async function applyAnimationPlan(n: LayerNode, plan: Action[], strength: number, seconds: number) {
  const { animateObject, available, motionField } = await import("./animate");
  const assets = ed.overlay;
  if (!assets || !ed.doc || isLocked(n.id) || plan.some((id) => !available(n, id))) return;
  const obj = structuredClone(n.obj);
  const staged: Array<{ name: string; data: Uint8Array; owner: string }> = [];
  let particle: { id: string; slug: string } | undefined;
  const needWaveFx = plan.includes("wave");
  const fxLib = needWaveFx ? await import("./effects") : null;
  for (const id of plan) {
    if (motionField(id)) {
      if (!animateObject(obj, id, strength, seconds)) throw Error(id);
    } else if (id === "wave" && fxLib) {
      const d = fxLib.effectById(id)!;
      if (fxLib.addEffect(obj, id) === null) throw Error(id);
      for (const f of fxLib.effectFiles(d, getLang())) staged.push({ ...f, owner: fxLib.effectFileOf(id) });
    } else {
      const used = new Set([...assets.list(), ...referencedParticles(ed.doc)]);
      const slug = particleSlug(id, (p) => used.has(p) || assets.has(p));
      for (const f of particleLayerFiles(ed.doc, id, slug)) staged.push({ ...f, owner: particlePathOf(slug) });
      particle = { id, slug };
    }
  }
  structEdit(tr("一键动态化", "Quick animation"), (d) => {
    for (const f of staged) assets.put(f.name, f.data, f.owner);
    Object.assign(n.obj, obj);
    if (particle) addParticleLayer(d, particle.id, et("pt." + particle.id), particle.slug);
    return n.id;
  });
}
const closeStudio = studio({
  current: () =>
    ed.doc?.scene && ed.overlay
      ? { doc: ed.doc, node: selectedNode(), assets: ed.overlay, location: ed.projectDir?.name ?? ed.libItem?.itemId ?? ed.doc.title }
      : null,
  images: (files) => void addImageFiles(files.filter(isImageFile)),
  relink: (n, key, path) => {
    if (!isLocked(n.id))
      objEdit(tr("重新关联资源", "Relink asset"), n.id, (o) => {
        o[key] = path;
        return true;
      });
  },
  history: () => edits.labels(),
  undo: undoRedo,
  select: (n) => selectLayer(n.id),
  async save() {
    const target = ed.doc;
    if (!target?.scene) return;
    const missing = new Set<string>(),
      image = await capturePreview();
    if (target !== ed.doc) return;
    const files = await collectCurrent(image, missing);
    if (!files || target !== ed.doc || missing.size)
      throw Error(tr("工程不完整", "Incomplete project") + " " + [...missing].join(", "));
    const { saveVersion } = await import("./versions");
    await saveVersion(currentDraftSlot(), target.title, files, image);
  },
  async restore(id) {
    const { readVersion } = await import("./versions");
    const files = await readVersion(id);
    if (!files) throw Error(tr("版本已过期", "Version expired"));
    const opened = await openLocalFiles(
      files.map((f) => ({ path: f.path, file: new File([f.data.slice()], f.path.split("/").pop()!) })),
    );
    if (!opened.doc.scene) throw Error(tr("无法读取场景", "Cannot read scene"));
    if (ed.dirty || ed.saving) {
      await flushDraftSnapshot(true);
      if (!confirm(tr("当前工程尚未保存完毕，仍要切换？", "Unsaved changes. Switch anyway?"))) return;
    }
    const title = opened.doc.title + tr(" 副本", " copy");
    opened.doc.title = title;
    if (opened.doc.project) opened.doc.project.title = title;
    const dir = await createVirtualProject(title);
    await writeToDirectory(dir, files);
    await openWith(title, async () => opened, { origin: { kind: "local" }, docDriven: true, after: () => adoptProject(dir) });
    await flushAutosave();
  },
  tabs: [
    [
      "效果与粒子",
      "Effects",
      async (p) => {
        const [{ fxPage }, fxMod, { effectById }, mdlMod] = await Promise.all([
          import("./ui/studio-fx"),
          ensureFx(),
          import("./effects"),
          ensureModel(),
        ]);
        if (p.signal.aborted) return;
        fxPage(p, {
          locked: isLocked,
          title: (id) => fxMod.fxTitle(effectById(id)!),
          texture: (n) => mdlMod.modelTexFile(n, 0),
          add: addParticle,
          apply(n, mutate, files, path) {
            if (isLocked(n.id) || !ed.overlay) return;
            for (const f of files) ed.overlay.put(f.name, f.data, path);
            objEdit(tr("添加效果", "Add effect"), n.id, mutate);
          },
          write(path, before, after) {
            const cmd = fileCommand(tr("编辑发射器", "Edit emitter"), { path, bytes: before }, { path, bytes: after });
            if (!cmd) return;
            edits.push(cmd);
            syncHistoryButtons();
            markDirty();
            applyParticleBytes(path, after);
            renderInspector();
            renderStatus();
          },
        });
      },
    ],
    [
      "配置",
      "Design",
      async (p) => {
        const { designPage } = await import("./ui/studio-design");
        if (!p.signal.aborted) designPage(p, designer);
      },
    ],
    [
      "组件",
      "Components",
      async (p) => {
        const { componentPage } = await import("./ui/studio-design");
        if (!p.signal.aborted) componentPage(p, designer);
      },
    ],
    [
      "动态化",
      "Animate",
      async (p) => {
        const { animatePage } = await import("./ui/studio-animate");
        if (!p.signal.aborted) {
          animatePage(p, isLocked(p.node?.id ?? null), (plan, strength, seconds) =>
            void applyAnimationPlan(p.node!, plan, strength, seconds),
          );
        }
      },
    ],
    [
      "调试",
      "Debug",
      async (p) => {
        const m = await import("./ui/studio-debug");
        if (!p.signal.aborted) m.debug(p, diagnostics);
      },
    ],
    [
      "发布检查",
      "Publish",
      async (p) => {
        const m = await import("./ui/studio-debug");
        if (!p.signal.aborted) await m.publish(p, diagnostics);
      },
    ],
  ],
});
