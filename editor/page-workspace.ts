/**
 * editor/page-workspace —— 工作区与持久化（项目目录 / 虚拟工程 / 草稿恢复 / 导出 / 场景设置）。
 */

import { getLang, onChangeLang } from "../bench/i18n";
import { confirmDialog } from "./ui/confirm";
import { mountSceneSettings } from "./scene-settings";
import { et, hasText } from "./i18n";
import { isImageFile, newProject } from "./create";
import { textOf } from "./core";
import { exporterAccepts, exporters, runExportPipeline } from "./export-pipeline";
import { isAudioFile } from "./sound";
import { isVideoFile } from "./video";
import { ensureSceneGeneral, generalSnapshot, restoreGeneral, sceneResolution, writeGeneralField, type EditorDoc } from "./doc";
import { collectDropped, fetchLibrary, filesFromInput, openLibraryItem, openLocalFiles, type LibraryItem } from "./open";
import { canPickDirectory, collectProject, collectVideoProject, collectWebProject, filesFromDirectory, pickDirectory, probeWritable, removeProjectFile, writeToDirectory, type DirHandle, type SaveFile } from "./save";
import { fileSig, sigFor } from "./write-sig";
import { createVirtualProject, deleteVirtualProject, lastVirtualProjectId, listVirtualProjects, openVirtualProject, renameVirtualDir, setLastVirtualProjectId, virtualIdOf, type VdirRecord } from "./vdir";
import { DRAFT_THROTTLE_MS, applyDraft, autosaveTargetFor, draftSlotFor, makeDraft, snapshotDue, vdirDraftStore, type AutosaveTarget, type Draft, type DraftOrigin, type DraftSlotInfo } from "./draft";
import { $, ed, edits, host, note, registerHost, type DirPurpose } from "./page-context";
import { closeNewMenu, createNew, dropImages, dropVideos, importModelFiles, isModelFile, newOpened } from "./page-import";

const packEl = $<HTMLButtonElement>("#tb-pack");
const inPkgEl = $<HTMLInputElement>("#in-pkg");
const draftBannerEl = $<HTMLElement>("#ed-draft");
const draftTextEl = $<HTMLElement>("#ed-draft-text");
const draftRestoreEl = $<HTMLButtonElement>("#draft-restore");
const draftDiscardEl = $<HTMLButtonElement>("#draft-discard");
const draftRecoverEl = $<HTMLElement>("#ed-draft-recover");
const draftRecoverTextEl = $<HTMLElement>("#ed-draft-recover-text");
const draftRecoverRestoreEl = $<HTMLButtonElement>("#draft-recover-restore");
const draftRecoverDiscardEl = $<HTMLButtonElement>("#draft-recover-discard");
const vdirDlgEl = $<HTMLDialogElement>("#vdir-dlg");
const vdirListEl = $<HTMLElement>("#vdir-list");
const vdirNewEl = $<HTMLButtonElement>("#vdir-new");
const vdirLocalEl = $<HTMLButtonElement>("#vdir-local");
const vdirPkgEl = $<HTMLButtonElement>("#vdir-pkg");
const vdirCancelEl = $<HTMLButtonElement>("#vdir-cancel");


const exportMenuEl = $<HTMLElement>("#export-menu");
const renderOptsEl = $<HTMLButtonElement>("#tb-render-opts");
const renderMenuEl = $<HTMLElement>("#render-menu");
/** 当前文档来自壁纸库时的条目（不绑项目文件夹）；另存为项目后清空 */
const AUTOSAVE_MS = 400;
/** 未保存编辑的快照（计划 §2 C3）：与虚拟工程共用同一存储域，槽按工程标识分 */
const draftStore = vdirDraftStore();
/** 上次快照时间（{@link DRAFT_THROTTLE_MS} 节流）；0 = 本次会话还没存过 */
let draftWrittenAt = 0;
/** 本次会话自己写过的槽；只有它才允许被自动清掉（上一次会话留下的快照不碰，可能只有那一份） */
let lastDraftSlot: string | null = null;
/**
 * 会话文档（没有工程目录也没有库条目）的槽后缀：每个文档一个随机标识。
 * 槽名带上它，两个未命名文档才不会共用 `session` 槽互相覆盖 / 误清快照（审计 H1）。
 * 用时间戳 + 随机而不是自增计数器：刷新后计数器从头开始，新一轮会话的第一个文档
 * 会和上一轮留在 `session:1` 的快照撞名。
 */
const sessionSlotKeys = new WeakMap<EditorDoc, string>();

function sessionSlotKey(d: EditorDoc): string {
  let k = sessionSlotKeys.get(d);
  if (!k) {
    k = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    sessionSlotKeys.set(d, k);
  }
  return k;
}

/** 启动时发现、等用户点「恢复」的快照 */
let pendingDraft: { slot: string; draft: Draft } | null = null;
/** 工程文件夹可写性：null = 还没探测，false = 不可写（自动保存退到草稿槽，见 autosaveTargetFor） */
let dirWritable: boolean | null = null;
/** 已经为哪个文档提示过「没有可保存内容」，同一次打开只提示一次 */
let warnedNoSaveFor: EditorDoc | null = null;
/** 本次会话写出过的路径；不再引用时从项目文件夹删掉 */
const ownedPaths = new Set<string>();

function adoptProject(dir: DirHandle) {
  ed.projectDir = dir;
  // 内置浏览器工程记一笔：刷新 / 重开后靠它找回（真目录会置空，免得恢复横幅指向陈旧的虚拟工程）
  setLastVirtualProjectId(virtualIdOf(dir));
  // 只清这个目录那一份：别的目录（比如上一轮还在飞的 flush 所属的旧目录）不受影响（task-22）
  sigFor(dir).clear();
  ownedPaths.clear();
  ed.saveAgain = false;
  clearTimeout(ed.saveTimer ?? undefined);
  ed.saveTimer = 0;
  probeDirWritable(dir);
}

/** 库条目不落盘：解绑上一个文档的项目文件夹，免得自动保存把它写进别的工程 */
function releaseProject() {
  const prev = ed.projectDir;
  ed.projectDir = null;
  dirWritable = null;
  if (prev) sigFor(prev).clear();
  ownedPaths.clear();
  ed.saveAgain = false;
  clearTimeout(ed.saveTimer ?? undefined);
  ed.saveTimer = 0;
}

/**
 * 探一次工程文件夹能不能写（计划 §2 C6「不可写就不写并明确提示」）。
 * 刚挂上的工程先按可写算，探到不可写才退到草稿槽 —— 只提示一次，不每 400ms 撞同一堵墙。
 */
function probeDirWritable(dir: DirHandle) {
  dirWritable = null;
  void probeWritable(dir).then(
    () => {
      if (ed.projectDir === dir) dirWritable = true;
    },
    (e: unknown) => {
      if (ed.projectDir !== dir) return;
      dirWritable = false;
      host.log(et("log.dirNotWritable", { name: dir.name, msg: (e as Error).name || (e as Error).message }), "warn");
      scheduleAutosave();
    },
  );
}

/** ⌘S：已有项目文件夹就写回；库条目等没绑文件夹的文档先选文件夹另存为项目 */
async function saveDocument() {
  if (ed.projectDir) {
    await flushAutosave();
    return;
  }
  if (!ed.doc) return;
  if (!canSave()) {
    host.log(et("log.cannotSaveKind", { kind: ed.doc.type }), "warn");
    return;
  }
  // 另存为项目后文件夹就是权威副本，原来那条草稿（库条目 / 会话）不再需要
  const prevSlot = currentDraftSlot();
  const dir = await requireProjectDir();
  if (!dir || !ed.doc) return;
  adoptProject(dir);
  ed.libItem = null;
  host.syncLibraryItem();
  host.log(et("log.savedAsProject", { name: dir.name }));
  // 只有真的写进文件夹才清：写盘失败（磁盘满 / 权限被撤 / IDB 配额）时这份草稿是唯一副本
  if (await flushAutosave()) clearOwnDraftSlot(prevSlot);
}

/**
 * 有东西可写：场景文档 + 资源表，或视频壁纸工程，或网页壁纸工程的资源表
 * （网页工程没有场景文档 —— 工程本体就是那堆站点文件，保存时原样搬）
 */
const canSave = () => !!ed.doc?.video || (!!ed.doc?.scene && !!ed.current?.assets) || (ed.doc?.type === "web" && !!ed.current?.assets);

/** 当前文档的草稿槽：虚拟工程按 id、库条目按 itemId、本地文件夹按名字，都没有就是带文档标识的会话槽 */
function currentDraftSlot(): string {
  const vdirId = ed.projectDir ? virtualIdOf(ed.projectDir) : null;
  const localName = ed.projectDir && !vdirId ? ed.projectDir.name : null;
  const libraryItemId = ed.libItem?.itemId ?? null;
  return draftSlotFor({
    vdirId,
    libraryItemId,
    localName,
    sessionKey: !vdirId && !localName && !libraryItemId && ed.doc ? sessionSlotKey(ed.doc) : null,
  });
}

/** 自动保存该往哪写：文件夹 / 草稿槽 / 不写（计划 §2 C6；判定本身在 editor/draft.ts） */
const autosaveTarget = (): AutosaveTarget =>
  autosaveTargetFor({
    savable: canSave(),
    hasDir: !!ed.projectDir && dirWritable !== false,
    // 快照只装得下场景文档（视频 / 网页的原始文件不在快照里），装不下就别假装存了
    draftable: !!ed.doc?.scene,
    slot: currentDraftSlot(),
  });

/** 草稿的来源：决定重开时按哪条路把原始资源找回来 */
function draftOriginFor(): DraftOrigin {
  const vdirId = ed.projectDir ? virtualIdOf(ed.projectDir) : null;
  if (vdirId) return { kind: "virtual", id: vdirId };
  if (ed.libItem) return { kind: "library", itemId: ed.libItem.itemId };
  if (ed.projectDir) return { kind: "local", name: ed.projectDir.name };
  return { kind: "new" };
}

/** 没有可保存内容时明确提示一次（不写，也不静默） */
function warnNoAutosaveTarget() {
  if (!ed.doc || warnedNoSaveFor === ed.doc) return;
  warnedNoSaveFor = ed.doc;
  host.log(et("log.cannotSaveKind", { kind: ed.doc.type }), "warn");
}

/**
 * 内容已经落到工程文件夹后，把本次会话写过的草稿副本清掉。
 * 只清 {@link lastDraftSlot} —— 上一次会话留下的快照不动：同名的两个文件夹会撞同一个槽，
 * 那份快照可能是它唯一的副本（要清让用户自己点横幅上的「丢弃」）。
 */
function clearOwnDraftSlot(slot: string = currentDraftSlot()) {
  if (!slot || lastDraftSlot !== slot) return;
  lastDraftSlot = null;
  void draftStore.clear(slot).catch((e: unknown) => host.log(et("log.draftFailed", { msg: (e as Error).message }), "warn"));
}

/**
 * 把当前工程整份写进用户选的本机文件夹，之后的自动保存改到那里。
 * 工程卡上的「存到本机文件夹…」：浏览器存储里的工程这样就能拿到松散文件。
 */
async function saveProjectToLocalDir() {
  if (!ed.doc || !ed.projectDir) return;
  if (!canSave()) {
    host.log(et("log.cannotSaveKind", { kind: ed.doc.type }), "warn");
    return;
  }
  const dir = await requireLocalDir();
  if (!dir) return;
  // 落到本机文件夹后，虚拟工程 / 库条目那条草稿就作废了
  const prevSlot = currentDraftSlot();
  adoptProject(dir);
  ed.libItem = null;
  host.syncLibraryItem();
  host.log(et("log.savedToDir", { name: dir.name }));
  // 同上：写盘失败时草稿留着
  if (await flushAutosave()) clearOwnDraftSlot(prevSlot);
}

async function collectCurrent(preview: Blob | null, unreadable?: Set<string>): Promise<SaveFile[] | null> {
  if (ed.doc?.video) return collectVideoProject(ed.doc, preview);
  if (ed.doc?.type === "web" && ed.current?.assets) return collectWebProject(ed.doc, ed.current.assets, preview);
  if (ed.doc?.scene && ed.current?.assets) return collectProject(ed.doc, ed.current.assets, preview, undefined, unreadable);
  return null;
}

function syncExportButton() {
  packEl.disabled = !canSave();
  for (const e of exporters.list()) {
    const b = exportMenuEl.querySelector<HTMLButtonElement>(`#export-${e.id}`);
    if (b) b.disabled = !exporterAccepts(e, ed.doc) || (e.enabled ? !e.enabled() : false);
  }
}

/** 导出菜单按 exporters 注册表重建：按钮 id = export-<id>，页面里已有的静态按钮原样复用 */
function renderExportMenu() {
  const keep = new Set<HTMLElement>();
  for (const e of exporters.list()) {
    let b = exportMenuEl.querySelector<HTMLButtonElement>(`#export-${e.id}`);
    if (!b) {
      b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.id = `export-${e.id}`;
      if (typeof e.title === "string" && hasText(e.title)) b.dataset.et = e.title;
    }
    b.textContent = typeof e.title === "string" && hasText(e.title) ? et(e.title) : textOf(e.title, getLang(), e.id);
    exportMenuEl.appendChild(b);
    keep.add(b);
  }
  // 只清扫**自家直接子按钮**（`:scope >`）：插件贡献的 menu.export 项在 `#ed-plugin-export` 里，
  // 后代查询会把它们一并删掉（槽位注册表仍在，贡献却没了，且切语言/新增导出器时会复现）
  for (const b of exportMenuEl.querySelectorAll<HTMLButtonElement>(":scope > button")) if (!keep.has(b)) b.remove();
  syncExportButton();
}

exportMenuEl.addEventListener("click", (ev) => {
  const target = ev.target as HTMLElement;
  // 插件贡献的菜单项：动作由插件自己的监听处理，宿主只补「点完关菜单」
  if (target.closest("#ed-plugin-export")) {
    closeExportMenu();
    return;
  }
  const b = target.closest<HTMLButtonElement>("button[id^='export-']");
  const e = b && exporters.get(b.id.slice("export-".length));
  if (!e || b.disabled) return;
  ev.stopPropagation();
  closeExportMenu();
  void runExport(e.id);
});

function renderSaveStatus() {
  if (!ed.projectDir || !ed.doc) {
    if (!ed.doc && ed.previewItem) {
      ed.stSaveEl.textContent = et("st.previewOnly");
      ed.stSaveEl.title = et("st.previewOnlyHint");
      ed.stSaveEl.classList.remove("is-clickable");
      return;
    }
    const hint = ed.doc && ed.libItem && canSave();
    ed.stSaveEl.textContent = hint ? et(ed.dirty ? "st.libDirty" : "st.library") : "";
    ed.stSaveEl.title = hint ? et("st.saveAsTitle") : "";
    ed.stSaveEl.classList.remove("is-clickable");
    return;
  }
  ed.stSaveEl.textContent = ed.saving ? et("st.saving") : ed.dirty ? et("st.unsaved") : et("st.saved");
  // 浏览器存储里的工程：状态栏这一格点一下就能整份落到本机文件夹（和工程卡上那颗按钮同一条路）
  const toLocal = !!virtualIdOf(ed.projectDir) && canPickDirectory();
  ed.stSaveEl.title = virtualIdOf(ed.projectDir)
    ? toLocal
      ? et("st.saveLocalTip", { name: ed.projectDir.name })
      : et("vdir.saveHint", { name: ed.projectDir.name })
    : ed.projectDir.name;
  ed.stSaveEl.classList.toggle("is-clickable", toLocal);
}

ed.stSaveEl.addEventListener("click", () => {
  if (ed.projectDir && virtualIdOf(ed.projectDir) && canPickDirectory()) void saveProjectToLocalDir();
});

function closeExportMenu() {
  exportMenuEl.hidden = true;
}

packEl.onclick = (e) => {
  e.stopPropagation();
  if (!exportMenuEl.hidden) {
    closeExportMenu();
    return;
  }
  closeNewMenu();
  const r = packEl.getBoundingClientRect();
  exportMenuEl.style.left = `${r.left}px`;
  exportMenuEl.style.top = `${r.bottom + 2}px`;
  exportMenuEl.hidden = false;
};
document.addEventListener("click", (e) => {
  if (!exportMenuEl.hidden && !exportMenuEl.contains(e.target as Node)) closeExportMenu();
});

// 「渲染选项」菜单（在视口工具条渲染 DPR 之后）：内容就是原来右侧「渲染」标签的两组全局偏好
function closeRenderMenu() {
  renderMenuEl.hidden = true;
}

renderOptsEl.onclick = (e) => {
  e.stopPropagation();
  if (!renderMenuEl.hidden) {
    closeRenderMenu();
    return;
  }
  closeExportMenu();
  const r = renderOptsEl.getBoundingClientRect();
  renderMenuEl.style.left = `${r.left}px`;
  renderMenuEl.style.top = `${r.bottom + 2}px`;
  renderMenuEl.hidden = false;
  // 工具条在视口下方，往下放不下就翻到按钮上方；左侧越界也夹回窗口内
  const box = renderMenuEl.getBoundingClientRect();
  if (r.bottom + 2 + box.height > window.innerHeight - 6) {
    renderMenuEl.style.top = `${Math.max(6, r.top - box.height - 2)}px`;
  }
  if (r.left + box.width > window.innerWidth - 6) {
    renderMenuEl.style.left = `${Math.max(6, window.innerWidth - box.width - 6)}px`;
  }
};
document.addEventListener("click", (e) => {
  if (!renderMenuEl.hidden && !renderMenuEl.contains(e.target as Node)) closeRenderMenu();
});

// ---------- 场景设置（计划 A4）：scene.json 的 general 段 ----------
//
// 和上面的「渲染选项」是两回事：那是本机 UI 偏好（localStorage、不进工程），
// 这里是这份壁纸自己的参数 —— 写进 doc.scene.general、进撤销栈、跟着文档保存。
// 面板本体在 editor/scene-settings.ts，这里只管记账、重挂与菜单开合。

const sceneOptsEl = $<HTMLButtonElement>("#tb-scene-opts");
const sceneMenuEl = $<HTMLElement>("#scene-menu");

/** general 段快照（"null" = 这份文档本来没有 general 键） */
function sceneSnap(): string {
  return generalSnapshot(ed.doc?.scene ?? null);
}

/** 把 general 段换回快照并重挂：撤销 / 重做共用（与结构编辑同一条路，改完必须整场景重挂才生效） */
function applySceneSnap(json: string) {
  if (!ed.doc?.scene) return;
  restoreGeneral(ed.doc.scene, json);
  ed.docDriven = true;
  host.markDirty();
  host.renderInspector();
  void host.mountCurrent(true);
  sceneSettings.refresh();
}

/**
 * 改一个场景设置字段：改一次进一次撤销栈（范式同工程改名 TitleCmd —— 结构命令的快照装不下 general）。
 * 值没变（点一下没动 / 改回原值）不入栈；改完置 docDriven 再重挂，引擎拿到的才是文档里的 general。
 */
function sceneEdit(label: string, key: string, value: unknown): boolean {
  if (!ed.doc?.scene) {
    host.log(et("log.sceneNoDoc"), "warn");
    return false;
  }
  const before = sceneSnap();
  writeGeneralField(ensureSceneGeneral(ed.doc.scene), key, value);
  const after = sceneSnap();
  if (after === before) return false;
  edits.push({ kind: "scene", label, before, after });
  host.syncHistoryButtons();
  ed.docDriven = true;
  host.markDirty();
  host.log(label);
  void host.mountCurrent(true);
  return true;
}

const sceneSettings = mountSceneSettings({
  root: $<HTMLElement>("#scene-menu-body"),
  scene: () => ed.doc?.scene ?? null,
  edit: sceneEdit,
  bad: (msg) => host.log(msg, "warn"),
});
onChangeLang(() => sceneSettings.refresh());

function closeSceneMenu() {
  sceneMenuEl.hidden = true;
}

sceneOptsEl.onclick = (e) => {
  e.stopPropagation();
  if (!sceneMenuEl.hidden) {
    closeSceneMenu();
    return;
  }
  closeExportMenu();
  closeRenderMenu();
  sceneSettings.refresh();
  const r = sceneOptsEl.getBoundingClientRect();
  sceneMenuEl.style.left = `${r.left}px`;
  sceneMenuEl.style.top = `${r.bottom + 2}px`;
  sceneMenuEl.hidden = false;
  // 工具条在视口下方，往下放不下就翻到按钮上方；左侧越界也夹回窗口内（同渲染选项菜单）
  const box = sceneMenuEl.getBoundingClientRect();
  if (r.bottom + 2 + box.height > window.innerHeight - 6) {
    sceneMenuEl.style.top = `${Math.max(6, r.top - box.height - 2)}px`;
  }
  if (r.left + box.width > window.innerWidth - 6) {
    sceneMenuEl.style.left = `${Math.max(6, window.innerWidth - box.width - 6)}px`;
  }
};
document.addEventListener("click", (e) => {
  if (!sceneMenuEl.hidden && !sceneMenuEl.contains(e.target as Node)) closeSceneMenu();
});

async function capturePreview(): Promise<Blob | null> {
  if (!ed.editor || !ed.doc) return null;
  const res = sceneResolution(ed.doc.scene);
  const w = 640;
  const h = ed.doc.video ? undefined : res ? Math.max(1, Math.round((w * res.h) / res.w)) : 360;
  try {
    return await ed.editor.capture({ width: w, height: h, type: "image/jpeg", quality: 0.85 });
  } catch (e) {
    host.log(et("log.previewFailed", { msg: (e as Error).message }), "warn");
    return null;
  }
}

/**
 * 编辑防抖（400ms）后的自动保存。目标是算出来的，不是「有文件夹才存」：
 * 有可写工程文件夹就写文件夹，没有就写草稿槽（计划 §2 C6 放宽），
 * 连内容都没有才不写 —— 此时明确提示一次。
 */
function scheduleAutosave() {
  const target = autosaveTarget();
  if (target === "none") {
    warnNoAutosaveTarget();
    return;
  }
  clearTimeout(ed.saveTimer ?? undefined);
  ed.saveTimer = window.setTimeout(() => {
    if (ed.mounting) {
      scheduleAutosave();
      return;
    }
    if (target === "draft") void flushDraftSnapshot();
    else void flushAutosave();
  }, AUTOSAVE_MS);
}

/**
 * 未保存编辑的快照（计划 §2 C3）：写进与虚拟工程同一存储域的草稿槽。
 * 除编辑防抖外再按 DRAFT_THROTTLE_MS 节流，拖拽长按时不做无谓的整份序列化。
 */
async function flushDraftSnapshot(force = false) {
  clearTimeout(ed.saveTimer ?? undefined);
  ed.saveTimer = 0;
  const snap = ed.doc;
  if (!snap || !canSave()) return;
  const now = Date.now();
  if (!force && !snapshotDue(draftWrittenAt, now)) {
    // 节流窗口内还有编辑：等窗口过了再写一次（不丢最后一次改动）
    ed.saveTimer = window.setTimeout(() => void flushDraftSnapshot(), draftWrittenAt + DRAFT_THROTTLE_MS - now);
    return;
  }
  const slot = currentDraftSlot();
  if (!slot) return;
  const d = makeDraft(snap, draftOriginFor(), ed.overlay?.entry ?? "scene.json", ed.overlay?.added() ?? [], now);
  if (!d) return;
  draftWrittenAt = now;
  try {
    await draftStore.save(d, slot);
    lastDraftSlot = slot;
  } catch (e) {
    host.log(et("log.draftFailed", { msg: (e as Error).message }), "warn");
  }
}

/**
 * 内置工程改名后把浏览器存储里的记录名与句柄名一起对齐（真目录不动）。
 * 只在保存成功后调用：名字来源是 doc.title，autosave 已经把它写进 project.json。
 */
async function syncVirtualDirName(dir: DirHandle) {
  if (!virtualIdOf(dir) || !ed.doc || dir.name === ed.doc.title) return;
  try {
    await renameVirtualDir(dir, ed.doc.title);
  } catch (e) {
    host.log(et("log.vdirFailed", { msg: (e as Error).message }), "warn");
  }
}

/** 把当前文档写成项目文件夹里的松散文件。⌘S 与编辑防抖都走这里。返回是否真的写出去了 */
async function flushAutosave(): Promise<boolean> {
  clearTimeout(ed.saveTimer ?? undefined);
  ed.saveTimer = 0;
  if (!ed.projectDir || !canSave()) return false;
  if (ed.saving) {
    ed.saveAgain = true;
    return false;
  }
  const dir = ed.projectDir;
  const snap = ed.doc;
  ed.saving = true;
  renderSaveStatus();
  const t0 = performance.now();
  let ok = false;
  try {
    const preview = await capturePreview();
    if (dir !== ed.projectDir || ed.doc !== snap) return ok;
    const unreadable = new Set<string>();
    const files = await collectCurrent(preview, unreadable);
    if (!files) return ok;
    const changed = files.filter((f) => fileSig(f.data) !== sigFor(dir).get(f.path));
    if (changed.length) await writeToDirectory(dir, changed);
    // 起跑（上面那次检查）之后又换过目录 / 换过文档：这一轮已经是「旧目录的一轮」，
    // 尾巴（记账、ownedPaths 修剪、dirty、已保存日志）一律作废，否则它会把新目录的
    // 首次写盘算成「没变」——真机 AJ 段「切到新文件夹后只剩 .webwallgl-editor」就是这么来的（task-22）。
    if (dir !== ed.projectDir || ed.doc !== snap) return ok;
    for (const f of changed) sigFor(dir).set(f.path, fileSig(f.data));
    const keep = new Set(files.map((f) => f.path));
    for (const p of [...ownedPaths]) {
      if (keep.has(p)) continue;
      // 这一轮还挂在资源表里、只是读不到字节的文件不删：源暂时取不到（缓存缺 / owner 组
      // 不再被引用）时删掉，就是用户工程文件夹里的资源无声消失（审计 M2）
      if (unreadable.has(p)) continue;
      await removeProjectFile(dir, p);
      ownedPaths.delete(p);
      sigFor(dir).delete(p);
    }
    for (const f of files) ownedPaths.add(f.path);
    if (ed.doc === snap) {
      if (snap?.scene && changed.length && !unreadable.size) {
        void import("./versions")
          .then(({ saveVersion }) => saveVersion(currentDraftSlot(), snap.title, files, preview, true))
          .catch((e) => host.log(String(e), "warn"));
      }
      ed.dirty = false;
      host.syncDocTitle();
      host.log(et("log.autosaved", { name: dir.name }));
      host.log(et("log.saveTook", { s: ((performance.now() - t0) / 1000).toFixed(1) }));
      await syncVirtualDirName(dir);
      // 内容已经落到文件夹里，这个文档的草稿副本就没有意义了
      clearOwnDraftSlot();
      ok = true;
    }
  } catch (e) {
    host.log(et("log.saveFailed", { msg: (e as Error).message }), "error");
  } finally {
    ed.saving = false;
    renderSaveStatus();
    if (ed.saveAgain) {
      ed.saveAgain = false;
      scheduleAutosave();
    }
  }
  return ok;
}

/** 立刻落盘（页面隐藏 / 卸载前）：有可写文件夹写文件夹，否则按草稿槽来（草稿不吃节流） */
function flushPendingSave() {
  if (autosaveTarget() === "draft") void flushDraftSnapshot(true);
  else void flushAutosave();
}

/**
 * 导出 = 跑一遍导出管线（editor/export-pipeline.ts）：收集 → 钩子 → 校验 → 打包 → WE 兼容回读 → 落地。
 * 回读出 error 时先问一句再决定是否照样导出；诊断逐条进控制台。
 */
async function runExport(id: string) {
  closeExportMenu();
  const exporter = exporters.get(id);
  if (!ed.doc || !exporter || !exporterAccepts(exporter, ed.doc)) return;
  if (!exporter.action && !canSave()) return;
  const target = ed.doc;
  packEl.disabled = true;
  try {
    const preview = exporter.action ? null : await capturePreview();
    const run = (force: boolean) =>
      runExportPipeline(id, target, () => collectCurrent(preview), {
        force,
        meta: { plugins: host.usedPlugins() },
        onPluginError: (who, e) => host.reportPluginError(who, e, "export"),
      });
    let r = await run(false);
    for (const d of r.diags) host.log(`[${d.source}] ${d.message}${d.path ? `（${d.path}）` : ""}`, d.level);
    if (r.blocked) {
      const n = r.diags.filter((d) => d.level === "error").length;
      const yes = await confirmDialog({
        title: et("dlg.exportTitle"),
        body: et("export.blocked", { n }),
        ok: et("dlg.exportOk"),
      });
      if (!yes) {
        host.log(et("log.exportBlocked", { n }), "warn");
        return;
      }
      r = await run(true);
    }
    const packed = r.meta.packed as { entries: number; converted: number; bytes: number } | undefined;
    if (packed) host.log(et("log.packedPkg", { n: packed.entries, tex: packed.converted, mb: (packed.bytes / 1e6).toFixed(1) }));
    if (typeof r.meta.size === "number") host.log(et("log.savedZip", { n: r.files.length, mb: (r.meta.size / 1e6).toFixed(1) }));
    else if (r.message) host.log(r.message);
  } catch (e) {
    host.log(et("log.saveFailed", { msg: (e as Error).message }), "error");
  } finally {
    syncExportButton();
  }
}


// ---------- 打开项目文件夹 / 导入 .pkg ----------

const pickDirDlg = $<HTMLDialogElement>("#pick-dir-dlg");

/**
 * 文件夹选择器要求「正在处理用户手势」：从文件框 change、拖放、异步链里调用会被拒（SecurityError）。
 * 被拒时弹确认框，在用户这一次点击里重新调用。
 */
async function pickDirectoryWithGesture(): Promise<DirHandle | null> {
  try {
    return await pickDirectory();
  } catch (e) {
    if ((e as Error).name !== "SecurityError") throw e;
  }
  return new Promise<DirHandle | null>((resolve, reject) => {
    let picking = false;
    $<HTMLButtonElement>("#pick-dir-ok").onclick = () => {
      picking = true;
      const p = pickDirectory();
      pickDirDlg.close();
      p.then(resolve, reject);
    };
    $<HTMLButtonElement>("#pick-dir-cancel").onclick = () => pickDirDlg.close();
    pickDirDlg.onclose = () => {
      if (!picking) resolve(null);
    };
    pickDirDlg.showModal();
  });
}

/** 新建工程还是打开已有工程：只有内置浏览器分这两种（文件夹选择器不分） */

/**
 * 真实文件夹：**只有用户明确选择才走这条路**（「打开项目」对话框里的「打开本地文件夹…」、
 * 工程卡里的「存到本机文件夹…」）。探测可写后返回，之后写盘链路与虚拟目录完全一样。
 */
async function requireLocalDir(): Promise<DirHandle | null> {
  let dir: DirHandle | null;
  try {
    dir = await pickDirectoryWithGesture();
  } catch (e) {
    host.log(et("log.pickFailed", { msg: `${(e as Error).name}: ${(e as Error).message}` }), "error");
    return null;
  }
  if (!dir) {
    host.log(et("log.pickCancelled"), "warn");
    return null;
  }
  try {
    await probeWritable(dir);
  } catch (e) {
    host.log(et("log.dirNotWritable", { name: dir.name, msg: `${(e as Error).name}: ${(e as Error).message}` }), "error");
    return null;
  }
  host.log(et("log.projectDir", { name: dir.name }));
  return dir;
}

/**
 * 拿一个项目目录：**默认走浏览器存储里的工程**（新建也一样，不弹文件夹选择器），
 * 之后的改动自动保存进 IndexedDB。真实目录只由 requireLocalDir 那条显式选择提供。
 */
async function requireProjectDir(purpose: DirPurpose = "new"): Promise<DirHandle | null> {
  return virtualProjectDir(purpose);
}

/**
 * 浏览器存储里的项目目录。#vdir-dlg 列出这台机器上存过的工程；
 * 「新建空白工程」= 直接开一个新的虚拟工程。写盘链路一行不用改 —— 虚拟目录实现的就是 DirHandle。
 * 「打开本地文件夹…」是对话框里唯一的真实目录口子，那条路返回的句柄没有 vdirId，直接放行。
 */
async function virtualProjectDir(purpose: DirPurpose): Promise<DirHandle | null> {
  let dir: DirHandle | null = null;
  try {
    dir = purpose === "open" ? await pickVirtualProject() : await createVirtualProject(et("new.untitled"));
  } catch (e) {
    host.log(et("log.vdirFailed", { msg: (e as Error).message }), "error");
    return null;
  }
  if (!dir) return null;
  const vid = virtualIdOf(dir);
  if (!vid) {
    // 用户在本机文件夹里打开 / 新建（requireLocalDir 已经探测过可写）
    host.log(et("log.projectDir", { name: dir.name }));
    return dir;
  }
  try {
    await probeWritable(dir);
  } catch (e) {
    host.log(et("log.dirNotWritable", { name: dir.name, msg: `${(e as Error).name}: ${(e as Error).message}` }), "error");
    return null;
  }
  setLastVirtualProjectId(vid);
  host.log(purpose === "open" ? et("log.vdirOpen", { name: dir.name }) : et("log.vdirNew", { name: dir.name }));
  return dir;
}

/** 工程列表对话框：点一行打开，右侧删除；新建 = 新建空白工程；只有明确点「打开本地文件夹…」才用真实目录 */
function pickVirtualProject(): Promise<DirHandle | null> {
  return new Promise<DirHandle | null>((resolve) => {
    let settled = false;
    const done = (dir: DirHandle | null) => {
      if (settled) return;
      settled = true;
      vdirNewEl.onclick = null;
      vdirLocalEl.onclick = null;
      vdirCancelEl.onclick = null;
      vdirDlgEl.onclose = null;
      resolve(dir);
    };
    const render = async () => {
      vdirListEl.textContent = "";
      let rows: VdirRecord[] = [];
      try {
        rows = await listVirtualProjects();
      } catch (e) {
        host.log(et("log.vdirFailed", { msg: (e as Error).message }), "error");
      }
      if (!rows.length) {
        vdirListEl.appendChild(note(et("vdir.empty")));
        return;
      }
      for (const rec of rows) {
        const row = document.createElement("div");
        row.className = "ed-vdir-row";
        const open = document.createElement("button");
        open.type = "button";
        open.className = "ed-vdir-open";
        const name = document.createElement("span");
        name.className = "ed-vdir-name";
        name.textContent = rec.name;
        const time = document.createElement("span");
        time.className = "ed-vdir-time";
        time.textContent = new Date(rec.updatedAt).toLocaleString();
        open.append(name, time);
        open.addEventListener("click", () => {
          void (async () => {
            const dir = await openVirtualProject(rec.id).catch((e) => {
              host.log(et("log.vdirFailed", { msg: (e as Error).message }), "error");
              return null;
            });
            if (!dir) {
              host.log(et("log.vdirMissing", { name: rec.name }), "warn");
              return;
            }
            vdirDlgEl.close();
            done(dir);
          })();
        });
        const del = document.createElement("button");
        del.type = "button";
        del.className = "ed-btn";
        del.textContent = et("vdir.del");
        del.addEventListener("click", () => {
          void (async () => {
            if (ed.projectDir && virtualIdOf(ed.projectDir) === rec.id) {
              host.log(et("vdir.delBusy", { name: rec.name }), "warn");
              return;
            }
            const yes = await confirmDialog({
              title: et("dlg.vdirDelTitle"),
              body: et("vdir.delConfirm", { name: rec.name }),
              ok: et("dlg.vdirDelOk"),
              danger: true,
            });
            if (!yes) return;
            try {
              await deleteVirtualProject(rec.id);
            } catch (e) {
              host.log(et("log.vdirFailed", { msg: (e as Error).message }), "error");
              return;
            }
            host.log(et("log.vdirDeleted", { name: rec.name }));
            await render();
          })();
        });
        row.append(open, del);
        vdirListEl.appendChild(row);
      }
    };
    vdirNewEl.onclick = () => {
      void (async () => {
        const dir = await createVirtualProject(et("new.untitled")).catch((e) => {
          host.log(et("log.vdirFailed", { msg: (e as Error).message }), "error");
          return null;
        });
        if (!dir) return;
        vdirDlgEl.close();
        done(dir);
      })();
    };
    vdirLocalEl.hidden = !canPickDirectory();
    vdirLocalEl.onclick = () => {
      void (async () => {
        const dir = await requireLocalDir();
        // 取消选择就留在对话框里，用户可以接着挑浏览器存储里的工程
        if (!dir) return;
        vdirDlgEl.close();
        done(dir);
      })();
    };
    // 「打开 .pkg」也收进这个对话框：它自带新建流程（自己找项目目录），这里只负责把文件选择器叫起来
    vdirPkgEl.onclick = () => {
      vdirDlgEl.close();
      inPkgEl.click();
    };
    vdirCancelEl.onclick = () => vdirDlgEl.close();
    vdirDlgEl.onclose = () => done(null);
    void render();
    vdirDlgEl.showModal();
  });
}

/**
 * 刷新 / 重开后找回浏览器存储里的工程（不是 ?item=<库条目>）。
 * 复用现成的草稿横幅 DOM（#ed-draft），不自动打开 —— 由用户点一下。
 */
async function checkVirtualResume() {
  if (new URL(location.href).searchParams.get("item")) return;
  const id = lastVirtualProjectId();
  if (!id) return;
  let recs: VdirRecord[] = [];
  try {
    recs = await listVirtualProjects();
  } catch (e) {
    host.log(et("log.vdirFailed", { msg: (e as Error).message }), "warn");
    return;
  }
  const rec = recs.find((r) => r.id === id);
  if (!rec) {
    setLastVirtualProjectId(null);
    return;
  }
  draftTextEl.textContent = et("vdir.found", { name: rec.name, time: new Date(rec.updatedAt).toLocaleString() });
  draftRestoreEl.onclick = () => {
    draftBannerEl.hidden = true;
    void resumeVirtualProject(rec);
  };
  draftDiscardEl.onclick = () => {
    draftBannerEl.hidden = true;
  };
  draftBannerEl.hidden = false;
}

/** 打开一个内置工程接着编辑（空工程按新建流程初始化），之后的改动自动保存回浏览器存储 */
async function resumeVirtualProject(rec: VdirRecord) {
  const dir = await openVirtualProject(rec.id).catch((e) => {
    host.log(et("log.vdirFailed", { msg: (e as Error).message }), "error");
    return null;
  });
  if (!dir) {
    host.log(et("log.vdirMissing", { name: rec.name }), "warn");
    return;
  }
  setLastVirtualProjectId(rec.id);
  try {
    const files = await filesFromDirectory(dir);
    if (!files.some((f) => !/(^|\/)(\.[^/]*|Thumbs\.db|desktop\.ini)$/i.test(f.path))) {
      await createNew([], dir);
      host.log(et("log.vdirResumed", { name: dir.name }));
      return;
    }
    adoptProject(dir);
    await host.openWith(dir.name, () => openLocalFiles(files), { origin: { kind: "local" } });
    host.log(et("log.vdirResumed", { name: dir.name }));
  } catch (e) {
    host.log(et("log.openFailed", { msg: (e as Error).message }), "error");
  }
}

// ---------- 未保存编辑的找回（计划 §2 C3） ----------

/** 关掉未保存草稿横幅 */
function hideDraftRecover() {
  draftRecoverEl.hidden = true;
  pendingDraft = null;
}

/**
 * 把快照套回当前文档：草稿 → 重开 → 逐字段一致（判据见 scripts/verify-editor.mjs 的 DRAFT-2）。
 * 调用点都在 openWith 的 after 里（首次挂载之前），所以这里不再自己 mount。
 */
function applyDraftSnapshot(d: Draft) {
  const target = ed.doc;
  if (!target) return;
  applyDraft(target, d);
  // 快照里的叠加层文件：第一个用 put，其余 share 到同一组（和旧的还原路径口径一致）
  const groups = new Map<string, string>();
  for (const f of d.files) {
    const g = Array.isArray(f.group) ? f.group[0] : f.group;
    if (!g) {
      ed.overlay?.put(f.name, f.data);
      continue;
    }
    const owner = groups.get(g);
    if (!owner) {
      ed.overlay?.put(f.name, f.data, g);
      groups.set(g, f.name);
    } else ed.overlay?.share(owner, f.name);
  }
  ed.docDriven = true;
  host.markDirty();
  host.log(et("log.draftRestored", { title: d.title }));
}

/**
 * 启动时查草稿：最新的那槽能用就用它；带 ?item=<库条目> 时只认这一条的草稿。
 * 与「重开上次的目录」那条横幅互不顶替（同一个内置工程也可能有未保存编辑，两条都提示，
 * 尺寸见 editor.css：同时出现时上下排开），所以这里不看另一条横幅的 DOM 状态。
 */
async function checkDraftRecovery() {
  let slots: DraftSlotInfo[] = [];
  try {
    slots = await draftStore.list();
  } catch (e) {
    host.log(et("log.draftFailed", { msg: (e as Error).message }), "warn");
    return;
  }
  if (!slots.length) return;
  const item = new URL(location.href).searchParams.get("item");
  for (const info of slots) {
    const d = await draftStore.load(info.slot);
    if (!d) continue;
    if (item && (d.origin.kind !== "library" || d.origin.itemId !== item)) continue;
    pendingDraft = { slot: info.slot, draft: d };
    draftRecoverTextEl.textContent = et("draft.unsavedFound", {
      title: d.title,
      time: new Date(d.savedAt).toLocaleString(),
    });
    draftRecoverEl.hidden = false;
    return;
  }
}

/** 点「恢复」：按来源把原始资源重开回来，再把快照套上去 */
async function restoreDraft(pending: { slot: string; draft: Draft }) {
  hideDraftRecover();
  const d = pending.draft;
  const from = d.origin;
  const apply = () => applyDraftSnapshot(d);
  if (from.kind === "library") {
    const id = from.itemId;
    const fetched = await fetchLibrary().catch(() => null);
    const it = host.libraryPanel.find(id) ?? fetched?.items.find((x) => x.itemId === id);
    if (!it) {
      host.log(et("log.draftMissing", { id }), "error");
      return;
    }
    await host.openWith(d.title, () => openLibraryItem(it, ed.mediaBase, ed.webBase), {
      origin: { kind: "library" },
      library: it,
      after: apply,
    });
    return;
  }
  if (from.kind === "virtual") {
    const dir = await openVirtualProject(from.id).catch(() => null);
    if (!dir) {
      host.log(et("log.vdirMissing", { name: d.title }), "warn");
      return;
    }
    const files = await filesFromDirectory(dir).catch(() => []);
    adoptProject(dir);
    // 目录还在就按目录重开；目录空了（存储被清过）快照就是唯一副本，按它重建，
    // adopt 回原目录后自动保存会把这份工程重新写回去。
    await host.openWith(
      d.title,
      async () => (files.length ? openLocalFiles(files) : newOpened(d.title, d.project ?? newProject(d.title), d.scene)),
      { origin: { kind: "local" }, docDriven: !files.length, after: apply },
    );
    host.log(et("log.vdirResumed", { name: dir.name }));
    return;
  }
  // 会话内 / 本地文件夹：来源文件已经不可及（句柄失效），按快照在内存里重建；
  // origin 照旧，脚本放行策略不因为「恢复草稿」被放宽
  releaseProject();
  await host.openWith(d.title, async () => newOpened(d.title, d.project ?? newProject(d.title), d.scene), {
    origin: { kind: from.kind === "local" ? "local" : "new" },
    docDriven: true,
    after: apply,
  });
  // 重建后这个文档没有文件夹 / 库条目了，槽会从 local: / 原来那槽挪到会话槽：
  // 先把快照落到新槽、再清旧槽（顺序反了会有一次「清完还没写」的窗口），
  // 否则旧槽留着下次启动还会再冒出来一条。
  const nowSlot = currentDraftSlot();
  if (nowSlot !== pending.slot) {
    try {
      await draftStore.save(d, nowSlot);
      draftWrittenAt = Date.now();
      lastDraftSlot = nowSlot;
      await draftStore.clear(pending.slot);
    } catch (e) {
      host.log(et("log.draftFailed", { msg: (e as Error).message }), "warn");
    }
  }
}

draftRecoverRestoreEl.onclick = () => {
  const p = pendingDraft;
  hideDraftRecover();
  if (p) void restoreDraft(p);
};
draftRecoverDiscardEl.onclick = () => {
  const p = pendingDraft;
  hideDraftRecover();
  if (!p) return;
  if (lastDraftSlot === p.slot) lastDraftSlot = null;
  void draftStore.clear(p.slot).catch((e: unknown) => host.log(et("log.draftFailed", { msg: (e as Error).message }), "warn"));
};

// 「打开 .pkg」已收进「打开」对话框（见 pickVirtualProject），这里不再有独立的工具条按钮
$<HTMLButtonElement>("#tb-open-dir").onclick = () =>
  void (async () => {
    const dir = await requireProjectDir("open");
    if (!dir) return;
    try {
      const files = await filesFromDirectory(dir);
      // .DS_Store / Thumbs.db 这类系统文件不算内容
      if (!files.some((f) => !/(^|\/)(\.[^/]*|Thumbs\.db|desktop\.ini)$/i.test(f.path))) {
        host.log(et("log.emptyDirNew", { name: dir.name }));
        await createNew([], dir);
        return;
      }
      adoptProject(dir);
      await host.openWith(dir.name, () => openLocalFiles(files), { origin: { kind: "local" } });
    } catch (e) {
      host.log(et("log.openFailed", { msg: (e as Error).message }), "error");
    }
  })();

inPkgEl.onchange = () => {
  const files = filesFromInput(inPkgEl.files);
  inPkgEl.value = "";
  if (!files.length) return;
  void (async () => {
    const dir = await requireProjectDir();
    if (!dir) return;
    const name = files[0].path.split("/")[0] || files[0].file.name;
    adoptProject(dir);
    await host.openWith(name, () => openLocalFiles(files), { origin: { kind: "local" } });
    await flushAutosave();
  })();
};

let dragDepth = 0;
const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
window.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  ed.dropEl.hidden = false;
});
window.addEventListener("dragleave", (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) ed.dropEl.hidden = true;
});
window.addEventListener("dragover", (e) => {
  if (hasFiles(e)) e.preventDefault();
});
window.addEventListener("drop", (e) => {
  if (!hasFiles(e) || !e.dataTransfer) return;
  e.preventDefault();
  dragDepth = 0;
  ed.dropEl.hidden = true;
  const dt = e.dataTransfer;
  const needsFolder = !ed.doc?.scene;
  const dirPick = needsFolder ? requireProjectDir() : Promise.resolve(null);
  void collectDropped(dt).then(async (files) => {
    const dir = await dirPick;
    if (!files.length) {
      host.log(et("log.dropEmpty"), "warn");
      return;
    }
    if (files.some((f) => isModelFile(f.file)) && ed.doc?.scene) {
      void importModelFiles(files.map((f) => f.file));
      return;
    }
    if (files.every((f) => isImageFile(f.file))) {
      void dropImages(files.map((f) => f.file), dir);
      return;
    }
    if (files.every((f) => isAudioFile(f.file))) {
      void host.addSoundFiles(files.map((f) => f.file));
      return;
    }
    if (files.every((f) => isVideoFile(f.file))) {
      void dropVideos(files.map((f) => f.file), dir);
      return;
    }
    if (!dir) {
      host.log(et("log.needDir"), "warn");
      return;
    }
    const name = files[0].path.split("/")[0] || files[0].file.name;
    adoptProject(dir);
    await host.openWith(name, () => openLocalFiles(files), { origin: { kind: "local" } });
    await flushAutosave();
  });
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushPendingSave();
});

export { adoptProject, releaseProject, probeDirWritable, saveDocument, saveProjectToLocalDir, scheduleAutosave, flushAutosave, flushDraftSnapshot, renderSaveStatus, syncExportButton, renderExportMenu, closeExportMenu, closeRenderMenu, closeSceneMenu, applySceneSnap, runExport, capturePreview, collectCurrent, currentDraftSlot, requireProjectDir, checkVirtualResume, checkDraftRecovery };
registerHost({
  adoptProject, releaseProject, probeDirWritable, saveDocument, saveProjectToLocalDir,
  scheduleAutosave, flushAutosave, flushDraftSnapshot, renderSaveStatus, syncExportButton,
  renderExportMenu, closeExportMenu, closeRenderMenu, closeSceneMenu, applySceneSnap,
  runExport, capturePreview, collectCurrent, currentDraftSlot, requireProjectDir,
  checkVirtualResume, checkDraftRecovery,
});
