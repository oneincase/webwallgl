/**
 * editor/page-import —— 新建工程与图片 / 视频 / 3D 模型导入管线（含懒加载 `./gltf`）。
 *
 * 将重型的 glTF 转换器与模型导入确认框从首屏包中解耦：仅当实际导入或预览
 * .glb/.gltf 模型时才按需加载 `./gltf`，保持普通工程启动轻量。
 */

import { mediaSource } from "../renderer/src/api/editor";
import {
  addImageLayer,
  blankScene,
  hexToRgb,
  imageLayerFiles,
  imageSlug,
  layerNameOf,
  modelPathOf,
  newProject,
  readImageFile,
  referencedModels,
  RESOLUTIONS,
  type ImageInput,
} from "./create";
import type { EditorDoc, LayerNode } from "./doc";
import { makeDoc } from "./doc";
import type { Gltf, GltfTarget } from "./gltf";
import type { VideoClip } from "./history";
import { et } from "./i18n";
import type { PuppetGenerator } from "./inspector";
import { isModelMain, loadModelFile, modelExts, modelSideExts, type LoadedModel } from "./model-import";
import type { ModelIR } from "./model-ir";
import type { Opened, SceneAssets } from "./open";
import { $, ed, edits, host, kvGroup, note } from "./page-context";
import type { DirHandle } from "./save";
import {
  isCanceled,
  isEditorVideoModel,
  normalizeVideo,
  probeVideo,
  VIDEO_SLUG_PREFIX,
  videoLayerFiles,
  videoMaterialPathOf,
  type VideoInput,
} from "./video";
import { videoProjectJson } from "./video-project";

type GltfModule = typeof import("./gltf");
let gltfPromise: Promise<GltfModule> | null = null;
const loadGltf = () => (gltfPromise ??= import("./gltf"));

const newEl = $<HTMLButtonElement>("#tb-new");
const newMenuEl = $<HTMLElement>("#new-menu");
const newResEl = $<HTMLSelectElement>("#new-res");
const newColorEl = $<HTMLInputElement>("#new-color");
export const inImageEl = $<HTMLInputElement>("#in-image");
/** 图片选择框的用途：给当前文档加层，或作为新建工程的背景 */

export function closeNewMenu() {
  newMenuEl.hidden = true;
}

/** 打开「新建」菜单（锚在工具条按钮下方）；重复调用只重新摆位，不切换（空态按钮要用） */
export function openNewMenu() {
  host.closeExportMenu();
  const r = newEl.getBoundingClientRect();
  newMenuEl.style.left = `${r.left}px`;
  newMenuEl.style.top = `${r.bottom + 2}px`;
  newMenuEl.hidden = false;
}

newEl.onclick = (e) => {
  e.stopPropagation();
  if (!newMenuEl.hidden) {
    closeNewMenu();
    return;
  }
  openNewMenu();
};
document.addEventListener("click", (e) => {
  if (!newMenuEl.hidden && !newMenuEl.contains(e.target as Node)) closeNewMenu();
});

function selectedResolution() {
  const [w, h] = newResEl.value.split("x").map(Number);
  return RESOLUTIONS.find((r) => r.w === w && r.h === h) ?? RESOLUTIONS[0];
}

$<HTMLButtonElement>("#new-blank").onclick = () =>
  void (async () => {
    closeNewMenu();
    const dir = await host.requireProjectDir();
    if (!dir) return;
    await createNew([], dir);
  })();
$<HTMLButtonElement>("#new-image").onclick = () => {
  ed.imagePickFor = "template";
  inImageEl.click();
};

// 空态的两个出口：打开壁纸库 / 新建项目
// [2026-11 修复] 这里必须 stopPropagation + openNewMenu：原来写的是 `() => newEl.click()`，
// 合成 click 被 newEl 自己的 stopPropagation 挡住没问题，但**用户这次真实点击**还会继续冒泡到
// 下面的 document 监听（「点到菜单外就关」），而 #empty-new 显然不在 #new-menu 里 ——
// 菜单刚打开就被关上，用户看到的就是「点新建项目没反应」。空态按钮是「打开」语义，不做开/关切换。
$<HTMLButtonElement>("#empty-library").onclick = () => host.selectLeftTab("library");
$<HTMLButtonElement>("#empty-new").onclick = (e) => {
  e.stopPropagation();
  openNewMenu();
};
inImageEl.onchange = () => {
  const files = Array.from(inImageEl.files ?? []);
  inImageEl.value = "";
  if (!files.length) return;
  if (ed.imagePickFor !== "template") {
    void addImageFiles(files);
    return;
  }
  void (async () => {
    const dir = await host.requireProjectDir();
    if (!dir) return;
    await createNew(files, dir);
  })();
};

const EMPTY_ASSETS: SceneAssets = { entry: "scene.json", read: async () => null, list: () => [] };

/** 新建工程的「来源」：没有任何原始资源，全部在资源表叠加层里 */
export function newOpened(title: string, project: Record<string, unknown>, scene: Record<string, unknown>): Opened {
  const d = makeDoc(title, project, scene, "loose");
  return {
    doc: d,
    source: {
      async scenePkg() {
        throw new Error("新建工程只有松散形态");
      },
      async sceneDir() {
        return EMPTY_ASSETS;
      },
      project: async () => d.project,
    },
    assets: EMPTY_ASSETS,
  };
}

export async function readImages(files: File[]): Promise<ImageInput[]> {
  const out: ImageInput[] = [];
  for (const f of files) {
    try {
      out.push(await readImageFile(f));
    } catch (e) {
      host.log(et("log.imageFailed", { name: f.name, msg: (e as Error).message }), "warn");
    }
  }
  return out;
}

/** 把图片写进资源表并在文档末尾追加图层；第一张可铺满（背景），其余按 fit。返回最后一个新层 id */
function placeImages(d: EditorDoc, imgs: ImageInput[], firstCover: boolean): number | undefined {
  if (!ed.overlay) return undefined;
  let last: number | undefined;
  imgs.forEach((img, i) => {
    const refs = referencedModels(d);
    const slug = imageSlug(img.name, (s) => ed.overlay!.has(modelPathOf(s)) || refs.has(modelPathOf(s)));
    for (const f of imageLayerFiles(slug, img)) ed.overlay!.put(f.name, f.data, modelPathOf(slug));
    last = addImageLayer(d, slug, img, firstCover && i === 0 ? "cover" : "fit") ?? last;
  });
  return last;
}

/** 新建：所选分辨率 + 背景色；images 非空时第一张铺满做背景、其余作为普通图层 */
export async function createNew(
  images: File[],
  dir: DirHandle,
  videos: File[] = [],
  title0?: string,
  res0?: { w: number; h: number },
) {
  closeNewMenu();
  const imgs = images.length ? await readImages(images) : [];
  if (images.length && !imgs.length) return;
  const vids = videos.length ? await readVideos(videos) : [];
  if (videos.length && !vids.length) return;
  const res = res0 ?? selectedResolution();
  const title = title0 || et("new.untitled");
  host.adoptProject(dir);
  await host.openWith(title, async () => newOpened(title, newProject(title), blankScene(res.w, res.h, hexToRgb(newColorEl.value))), {
    origin: { kind: "new" },
    docDriven: true,
    after: () => {
      host.log(et("log.newDoc", { w: res.w, h: res.h }));
      if ((!imgs.length && !vids.length) || !ed.doc) return;
      const lastVideo = vids.length ? placeVideos(ed.doc, vids, true) : undefined;
      const lastImage = imgs.length ? placeImages(ed.doc, imgs, !vids.length) : undefined;
      ed.selectedId = lastImage ?? lastVideo ?? null;
      ed.extraSel.clear();
      host.markDirty();
    },
  });
  host.scheduleAutosave();
}

export async function addImageFiles(files: File[]) {
  if (!ed.doc?.scene || !ed.overlay || ed.doc.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  const target = ed.doc;
  const imgs = await readImages(files);
  if (!imgs.length || ed.doc !== target) return;
  host.structEdit(et("log.imagesAdded", { names: imgs.map((i) => i.name).join(", ") }), (d) => placeImages(d, imgs, false));
}

/** 拖进来的全是图片：有打开的场景就加层，否则以它们新建（文件夹已在 drop 里选好） */
export function dropImages(files: File[], dir: DirHandle | null) {
  if (ed.doc?.scene && ed.overlay && ed.doc.type === "scene") return addImageFiles(files);
  if (!dir) {
    host.log(et("log.needDir"), "warn");
    return;
  }
  return createNew(files, dir);
}

// ---------- 导入模型（W19：glTF / FBX / OBJ / DAE / STL / PLY / 3DS） ----------

export const inModelEl = $<HTMLInputElement>("#in-model");
/** 模型主文件 = 某个已登记导入器认的扩展名（插件导入器加了新格式，这里自动认） */
export const isModelFile = (f: { name: string }) => isModelMain(f.name);
/** 文件框 accept 跟着导入器注册表走 */
export function syncModelAccept() {
  inModelEl.accept = [...modelExts(), ...modelSideExts()].map((x) => `.${x}`).join(",");
}
/** 「导入模型」菜单选的形态；null = 按场景相机自动 */
inModelEl.onchange = () => {
  const files = Array.from(inModelEl.files ?? []);
  inModelEl.value = "";
  if (files.length) openGltfImportDialog(files, null);
};

/**
 * 每个模型主文件（.glb / .gltf / .fbx / .obj / .dae / .stl / .ply / .3ds）转成一个模型层：
 * 形态缺省按场景定（正交 puppet = 图片层 + model json，透视 = 网格，model 指 .mdl），菜单可强制；
 * 同批的其余文件（.bin / .mtl / 贴图）供主文件按文件名引用（不分大小写、去目录）。产物写进资源表，加层 + 首个片段的动画层是一步结构编辑
 */
/** 导入确认条（W19 ②）给出的采样参数：缩放是叠加在缺省 fit 之上的倍率 */
type ImportOpts = { fps: number; scaleMul: number };

// ↓ task-17 ②：纯逻辑（判据真跑这三条；DOM 接线在下面）
/**
 * 确认条的输入校验：空 = 原口径（fps 30 / 缩放 ×1）；非法给原因键，UI 必须据此禁用「导入」。
 * 上限不是随口定的：240 = 常见最高采样率；×100 = fit 之上的合理上限（防手滑 1e9 把模型撑到看不见）。
 */
export function gltfImportCheck(fpsText: string, mulText: string): { ok: boolean; fps: number; scaleMul: number; reason: string | null } {
  const fps = Number(fpsText.trim() === "" ? "30" : fpsText);
  const mul = Number(mulText.trim() === "" ? "1" : mulText);
  if (!Number.isFinite(fps) || fps <= 0 || fps > 240) return { ok: false, fps: 30, scaleMul: 1, reason: "gl.check.fps" };
  if (!Number.isFinite(mul) || mul <= 0 || mul > 100) return { ok: false, fps, scaleMul: 1, reason: "gl.check.scale" };
  return { ok: true, fps, scaleMul: mul, reason: null };
}

/** 片段预览的一行：名字 + 帧数（引擎 ModelIR.clips[].frameCount，与 log.modelImported 同款字段） */
export function gltfClipLines(clips: readonly { name: string; frameCount: number }[]): string[] {
  return clips.map((c) => `${c.name} · ${c.frameCount} 帧`);
}

/** 取景来源行：把 meshView 的结论翻成 i18n 键 + 编号（有实体给实体 id，否则给计数） */
export function gltfImportCamLine(view: { source: string; entityCount: number; entityId: number | null }): { key: string; n: number } {
  return { key: `gl.cam.${view.source}`, n: view.source === "entity" ? (view.entityId ?? view.entityCount) : view.entityCount };
}
// ↑ task-17 ②：纯逻辑结束

/** 同批旁路资源（.bin / .mtl / 贴图）：主文件按 URI 或文件名（不分大小写、去目录）引用 —— 导入与预览共用同一口径 */
function sideResolver(side: Map<string, Uint8Array>): (uri: string) => Uint8Array | null {
  return (uri: string) => {
    let u = uri;
    try {
      u = decodeURIComponent(uri);
    } catch {
      /* 保留原样 */
    }
    const base = u.replace(/\\/g, "/").split("/").pop()!.toLowerCase();
    return side.get(u.toLowerCase()) ?? side.get(base) ?? null;
  };
}

export async function importModelFiles(files: File[], forceForm: GltfTarget | null = null, gen: PuppetGenerator | null = null, opts: ImportOpts | null = null) {
  if (!ed.doc?.scene || !ed.overlay || ed.doc.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  const target = ed.doc;
  // 木偶生成器：每个所选文件各生成一个模型（产物是 ModelIR / glTF，后半段与导入完全相同）
  const mains = gen ? files : files.filter(isModelFile);
  if (!mains.length) {
    host.log(et("gl.fail.noModel"), "warn");
    return;
  }
  const { GltfError, addModelLayer, bakePuppetAtlas, defaultTarget, editorMdlPathOf, fitMeshScale, fitPuppetScale, gltfImportFiles, gltfToModel, isOrthoDoc, meshView } = await loadGltf();
  const side = new Map<string, Uint8Array>();
  for (const f of files) if (!gen && !isModelFile(f)) side.set(f.name.toLowerCase(), new Uint8Array(await f.arrayBuffer()));
  const generate = async (g: PuppetGenerator, name: string, bytes: Uint8Array): Promise<LoadedModel> => {
    const out: ModelIR | Gltf = await g.generate({ name, bytes });
    if ("json" in out && "resolve" in out) return { gltf: out, warnings: [] };
    const { irToGltf } = await import("./model-ir");
    return { gltf: irToGltf(out as ModelIR), warnings: (out as ModelIR).warnings ?? [] };
  };
  const resolve = sideResolver(side);
  for (const f of mains) {
    const name = f.name.replace(/\.[^.]+$/, "");
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const loaded = gen ? await generate(gen, f.name, bytes) : await loadModelFile(f.name, bytes, resolve);
      const g = loaded.gltf;
      const assets = ed.overlay;
      if (ed.doc !== target || !assets) return;
      const form = forceForm ?? defaultTarget(target);
      for (const w of loaded.warnings) host.log(et(`gl.warn.${w.code}`, { name, detail: w.detail ?? "" }), "warn");
      const listed = new Set(assets.list());
      const refs = referencedModels(target);
      const slug = imageSlug(name, (s) => [modelPathOf(s), editorMdlPathOf(s)].some((p) => assets.has(p) || listed.has(p) || refs.has(p)));
      // [2026-10-08 修复] 2D 正交场景里**两种形态都按像素量几何**：场景投影是 ortho 的像素空间，
      // fitMeshScale 给的是相机世界单位（≈几像素），mesh 形态会小到看不见（addModelLayer 里
      // 对应地也走 2D 摆放口径）。
      const pixelUnits = form === "puppet" || isOrthoDoc(target);
      // [task-17 W19 ②] 形态 / 缩放 / fps 由导入确认条给出，缺省 = 原口径（按场景自动判形态、
      // 缺省 fit 缩放 ×1、fps 30）。缩放是**叠加在缺省 fit 之上的倍率**，fit 口径本身不变。
      const fitScale = pixelUnits ? fitPuppetScale(target) : fitMeshScale(target);
      const mul = opts?.scaleMul ?? 1;
      const scale = mul === 1 ? fitScale : (b: Float64Array) => fitScale(b) * mul;
      // [task-17 W19 ①] 取景来源不许静默：有相机实体就按运行时相机（parse.js:957-969 取最后一个
      // 可见相机实体）摆，没有实体才回落编辑器视口快照 scene.camera —— 回落是近似，必须给原因。
      if (!pixelUnits) {
        const camView = meshView(target);
        if (camView.source !== "entity") host.log(et(`gl.cam.${camView.source}`, { n: camView.entityCount }), "warn");
      }
      const m = gltfToModel(g, { target: form, slug, fps: opts?.fps ?? 30, scale });
      await bakePuppetAtlas(m);
      const r = gltfImportFiles(m, slug);
      for (const x of r.files) assets.put(x.name, x.data, r.path);
      if (form === "puppet") target.puppets = new Map([...(target.puppets ?? []), [r.path, r.mdlPath]]);
      host.structEdit(et("log.modelImported", { name, form: et(`gl.form.${form}`), bones: m.bones, vertices: m.vertices, clips: m.clips.map((c: { name: string }) => c.name).join(", ") }), (d) =>
        addModelLayer(d, m, r.path, layerNameOf(f.name)),
      );
      for (const w of m.warnings) host.log(et(`gl.warn.${w.code}`, { name, detail: w.detail ?? "" }), "warn");
    } catch (e) {
      const ge = e instanceof GltfError ? e : null;
      host.log(et(`gl.fail.${ge?.code ?? "format"}`, { name: f.name, detail: ge ? ge.detail : (e as Error).message }), "error");
    }
  }
}

// ↓ task-17 ②：导入确认对话框（形态 / 缩放 / fps / 片段预览 / 取景来源；确认 = 一步结构编辑）
/**
 * W19 ②：文件选择器选完模型后先开确认条 —— 形态 / 缩放倍率 / 采样帧率 / 片段预览 / 取景来源。
 * 确认后**仍只走** importModelFiles 那一条通道：其中的 structEdit(addModelLayer) 是唯一撤销步，
 * 所以一次导入 = 一步撤销；确认条自己绝不编辑文档（判据锁死这一点）。
 * 每次打开重建 DOM：语言切换后文案跟着变，也不留上一次的解析状态。
 * 拖入文件的快速通道（drop → importModelFiles(files.map(f => f.file))）不弹窗，保持原口径；
 * 木偶生成器那条路径（importModelFiles(files, "puppet", g)）同样绕过确认条。
 */
export function openGltfImportDialog(files: File[], gen: PuppetGenerator | null): void {
  const target = ed.doc;
  if (!target || !ed.overlay || target.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  let probeSeq = 0;
  let probeTimer = 0;
  const gltfDlgEl = document.createElement("dialog");
  gltfDlgEl.className = "ed-dialog ed-gltf-import";
  const dlgTitle = document.createElement("div");
  dlgTitle.className = "ed-dialog-title";
  dlgTitle.textContent = et("gl.dlg.title");
  const dlgHint = document.createElement("p");
  dlgHint.className = "ed-dialog-body";
  dlgHint.textContent = et("gl.dlg.hint");
  const grid = document.createElement("div");
  grid.className = "ed-fx-params";
  const dlgRow = (labelKey: string, el: HTMLElement): void => {
    const l = document.createElement("label");
    l.textContent = et(labelKey);
    const box = document.createElement("div");
    box.className = "ed-fx-param";
    box.append(el);
    grid.append(l, box);
  };
  const formEl = document.createElement("select");
  formEl.setAttribute("data-gltf-form", "");
  for (const [value, label] of [["auto", et("md.auto")], ["puppet", et("md.puppet")], ["mesh", et("md.mesh")]] as const) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    formEl.append(o);
  }
  formEl.value = ed.modelFormPick ?? "auto";
  dlgRow("gl.dlg.form", formEl);
  const scaleEl = document.createElement("input");
  scaleEl.type = "number";
  scaleEl.step = "0.01";
  scaleEl.min = "0.01";
  scaleEl.max = "100";
  scaleEl.value = "1";
  scaleEl.setAttribute("data-gltf-scale", "");
  dlgRow("gl.dlg.scale", scaleEl);
  const fpsEl = document.createElement("input");
  fpsEl.type = "number";
  fpsEl.step = "1";
  fpsEl.min = "1";
  fpsEl.max = "240";
  fpsEl.value = "30";
  fpsEl.setAttribute("data-gltf-fps", "");
  dlgRow("gl.dlg.fps", fpsEl);
  const camP = document.createElement("p");
  camP.className = "ed-dialog-body";
  const camEl = document.createElement("span");
  camEl.setAttribute("data-gltf-cam", "");
  const cam = { key: "gl.cam.none", n: 0 };
  camEl.textContent = et(cam.key, { n: cam.n });
  void loadGltf().then((gm) => {
    const c = gltfImportCamLine(gm.meshView(target));
    camEl.textContent = et(c.key, { n: c.n });
  });
  camP.append(`${et("gl.dlg.cam")}：`, camEl);
  const clipsHead = document.createElement("p");
  clipsHead.className = "ed-dialog-body";
  clipsHead.textContent = `${et("gl.dlg.clips")}：`;
  const clipsEl = document.createElement("div");
  clipsEl.className = "ed-dlg-clips";
  clipsEl.setAttribute("data-gltf-clips", "");
  const reasonEl = document.createElement("p");
  reasonEl.className = "ed-note";
  const actions = document.createElement("div");
  actions.className = "ed-dialog-actions";
  const cancelEl = document.createElement("button");
  cancelEl.type = "button";
  cancelEl.className = "ed-btn";
  cancelEl.textContent = et("gl.dlg.cancel");
  const okEl = document.createElement("button");
  okEl.type = "button";
  okEl.className = "ed-btn is-primary";
  okEl.textContent = et("gl.dlg.ok");
  actions.append(cancelEl, okEl);
  gltfDlgEl.append(dlgTitle, dlgHint, grid, camP, clipsHead, clipsEl, reasonEl, actions);

  /** 形态：下拉选 auto 就回到既有自动判据（菜单选过的 modelFormPick 优先） */
  let cachedGltfMod: GltfModule | null = null;
  const pickForm = (gm: GltfModule): GltfTarget => (formEl.value === "auto" ? (ed.modelFormPick ?? gm.defaultTarget(target)) : (formEl.value as GltfTarget));
  const syncDlg = (): void => {
    const ok = gltfImportCheck(fpsEl.value, scaleEl.value);
    okEl.disabled = !ok.ok;
    reasonEl.textContent = ok.reason ? et(ok.reason) : "";
  };
  /** 片段预览：真解析一遍（与导入同一条 loadModelFile → gltfToModel），只取 clips 展示 */
  const probeClips = async (): Promise<void> => {
    const seq = ++probeSeq;
    clipsEl.textContent = et("gl.dlg.probing");
    const first = files.find((f) => isModelFile(f));
    if (!first) {
      clipsEl.textContent = et("gl.dlg.noClips");
      return;
    }
    try {
      const gm = (cachedGltfMod ??= await loadGltf());
      const side = new Map<string, Uint8Array>();
      for (const f of files) if (!isModelFile(f)) side.set(f.name.toLowerCase(), new Uint8Array(await f.arrayBuffer()));
      const c = gltfImportCheck(fpsEl.value, scaleEl.value);
      const loaded = await loadModelFile(first.name, new Uint8Array(await first.arrayBuffer()), sideResolver(side));
      const m = gm.gltfToModel(loaded.gltf, { target: pickForm(gm), slug: "preview", fps: c.ok ? c.fps : 30, scale: 1 });
      if (seq !== probeSeq) return; // 更晚的一次探测已经开始，丢弃这次的结果
      const lines = gltfClipLines(m.clips);
      if (!lines.length) {
        clipsEl.textContent = et("gl.dlg.noClips");
        return;
      }
      clipsEl.replaceChildren(...lines.map((text) => {
        const d = document.createElement("div");
        d.textContent = text;
        return d;
      }));
    } catch (e) {
      if (seq !== probeSeq) return;
      const ge = cachedGltfMod && e instanceof cachedGltfMod.GltfError ? e : null;
      clipsEl.textContent = et(`gl.fail.${ge?.code ?? "format"}`, { name: first.name, detail: ge ? ge.detail : (e as Error).message });
    }
  };
  const debounceProbe = (): void => {
    window.clearTimeout(probeTimer);
    probeTimer = window.setTimeout(() => void probeClips(), 250);
  };
  formEl.onchange = () => debounceProbe();
  scaleEl.oninput = () => syncDlg();
  fpsEl.oninput = () => {
    syncDlg();
    debounceProbe();
  };
  cancelEl.onclick = () => gltfDlgEl.close();
  okEl.onclick = async () => {
    const c = gltfImportCheck(fpsEl.value, scaleEl.value);
    if (!c.ok) return;
    const gm = (cachedGltfMod ??= await loadGltf());
    const form = pickForm(gm);
    gltfDlgEl.close();
    void importModelFiles(files, form, gen, { fps: c.fps, scaleMul: c.scaleMul });
  };
  gltfDlgEl.addEventListener("close", () => gltfDlgEl.remove());
  syncDlg();
  document.body.append(gltfDlgEl);
  gltfDlgEl.showModal();
  void probeClips();
}
// ↑ task-17 ②：导入确认对话框结束

// ---------- 视频成层 ----------

export const inVideoEl = $<HTMLInputElement>("#in-video");
/** 视频选择框的用途：加层 / 新建场景的背景 / 新建视频壁纸工程 / 替换视频工程的视频 */
/** 视频层元数据缓存（按 slug）：检视器显示时长 / 尺寸，重开工程时懒探测补齐 */
const videoMeta = new Map<string, { width: number; height: number; duration: number; size: number }>();
let videoBusy: AbortController | null = null;

export const mb = (n: number) => (n / 1048576).toFixed(1);
const videoSlugOf = (model: unknown) =>
  isEditorVideoModel(model) ? String(model).replace(/^models\/editor\/|\.json$/g, "") : null;
export const isVideoNode = (n: LayerNode) => n.kind === "image" && isEditorVideoModel(n.obj.image);

/** 逐个归一成 mp4 / H.264（已是则原字节），转码时把进度打到控制台 */
async function readVideos(
  files: File[],
  keepAudio = false,
  trim?: { start: number; end: number },
): Promise<VideoInput[]> {
  const out: VideoInput[] = [];
  videoBusy?.abort();
  const ctl = new AbortController();
  videoBusy = ctl;
  try {
    for (const f of files) {
      if (ctl.signal.aborted) break;
      let lastPct = -1;
      try {
        const v = await normalizeVideo(f, f.name, {
          keepAudio,
          trim,
          signal: ctl.signal,
          onProgress: (p) => {
            const pct = Math.floor(p * 10) * 10;
            if (pct === lastPct || pct >= 100) return;
            lastPct = pct;
            host.log(et("log.videoConverting", { name: f.name, pct }));
          },
        });
        if (v.converted) host.log(et("log.videoConverted", { name: f.name, mb: mb(v.bytes.length) }));
        out.push(v);
      } catch (e) {
        if (isCanceled(e)) host.log(et("log.videoCanceled", { name: f.name }), "warn");
        else host.log(et("log.videoFailed", { name: f.name, msg: (e as Error).message }), "warn");
      }
    }
  } finally {
    if (videoBusy === ctl) videoBusy = null;
  }
  return out;
}

/** 视频写进资源表并追加图层（与图片层同一形态，只是贴图源是 mp4）；返回最后一个新层 id */
function placeVideos(d: EditorDoc, vids: VideoInput[], firstCover: boolean): number | undefined {
  if (!ed.overlay) return undefined;
  let last: number | undefined;
  vids.forEach((v, i) => {
    const refs = referencedModels(d);
    const taken = (s: string) => ed.overlay!.has(modelPathOf(VIDEO_SLUG_PREFIX + s)) || refs.has(modelPathOf(VIDEO_SLUG_PREFIX + s));
    const slug = VIDEO_SLUG_PREFIX + imageSlug(v.name, taken);
    for (const f of videoLayerFiles(slug, v)) ed.overlay!.put(f.name, f.data, modelPathOf(slug));
    videoMeta.set(slug, { width: v.width, height: v.height, duration: v.duration, size: v.bytes.length });
    last = addImageLayer(d, slug, v, firstCover && i === 0 ? "cover" : "fit") ?? last;
  });
  return last;
}

export async function addVideoFiles(files: File[]) {
  if (!ed.doc?.scene || !ed.overlay || ed.doc.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  const target = ed.doc;
  const vids = await readVideos(files);
  if (!vids.length || ed.doc !== target) return;
  host.structEdit(et("log.videosAdded", { names: vids.map((v) => v.name).join(", ") }), (d) => placeVideos(d, vids, false));
}

/** 拖进来的全是视频：有场景就加层；没有时第一个视频当背景新建场景 */
export function dropVideos(files: File[], dir: DirHandle | null) {
  if (ed.doc?.scene && ed.overlay && ed.doc.type === "scene") return addVideoFiles(files);
  if (!dir) {
    host.log(et("log.needDir"), "warn");
    return;
  }
  return createNew([], dir, files);
}

$<HTMLButtonElement>("#new-video").onclick = () => {
  ed.videoPickFor = "template";
  inVideoEl.multiple = false;
  inVideoEl.click();
};
$<HTMLButtonElement>("#new-video-wp").onclick = () => {
  ed.videoPickFor = "wallpaper";
  inVideoEl.multiple = false;
  inVideoEl.click();
};
inVideoEl.onchange = () => {
  const files = Array.from(inVideoEl.files ?? []);
  inVideoEl.value = "";
  inVideoEl.multiple = true;
  if (!files.length) return;
  const purpose = ed.videoPickFor;
  ed.videoPickFor = "layer";
  if (purpose === "layer") {
    void addVideoFiles(files);
    return;
  }
  if (purpose === "replace") {
    void replaceProjectVideo(files[0]);
    return;
  }
  closeNewMenu();
  void (async () => {
    const dir = await host.requireProjectDir();
    if (!dir) return;
    if (purpose === "wallpaper") await createVideoProject(files[0], dir);
    else await createNew([], dir, files.slice(0, 1));
  })();
};

// ---------- 视频壁纸工程（project.type = video） ----------

const videoPathOf = (fileName: string) => `${imageSlug(fileName, () => false).replace(/^image$/, "video")}.mp4`;

function videoOpened(title: string, path: string, bytes: Uint8Array): Opened {
  const d = makeDoc(title, videoProjectJson(title, path), null, null);
  d.video = { path, bytes };
  return { doc: d, source: mediaSource(new File([bytes as BlobPart], path, { type: "video/mp4" })) };
}

/** 新建视频壁纸工程：视频归一成 mp4 / H.264（保留音轨）后作为工程本体 */
async function createVideoProject(file: File, dir: DirHandle) {
  const [v] = await readVideos([file], true);
  if (!v) return;
  const title = layerNameOf(file.name);
  const path = videoPathOf(file.name);
  host.adoptProject(dir);
  await host.openWith(title, async () => videoOpened(title, path, v.bytes), { origin: { kind: "new" } });
  host.log(et("log.videoProject", { name: title, w: v.width, h: v.height, dur: v.duration.toFixed(2) }));
  host.markDirty();
}

/** 换视频本体（裁剪 / 替换 / 撤销重做共用）：清掉入出点、整段重挂预览 */
export function setProjectVideo(clip: VideoClip) {
  if (!ed.doc?.video) return;
  ed.doc.video = { path: clip.path, bytes: clip.bytes };
  if (ed.doc.project) ed.doc.project.file = clip.path;
  ed.trimIn = ed.trimOut = null;
  host.markDirty();
  void host.mountCurrent();
}

function videoEdit(label: string, after: VideoClip) {
  if (!ed.doc?.video) return;
  edits.push({ kind: "video", label, before: { ...ed.doc.video }, after });
  host.syncHistoryButtons();
  host.log(label);
  setProjectVideo(after);
}

async function applyTrim() {
  if (!ed.doc?.video || !ed.videoEl) return;
  const target = ed.doc;
  const dur = ed.videoEl.duration || 0;
  const start = ed.trimIn ?? 0;
  const end = ed.trimOut ?? dur;
  if (!(end - start > 0.05)) {
    host.log(et("log.trimInvalid"), "warn");
    return;
  }
  const src = new File([ed.doc.video.bytes as BlobPart], ed.doc.video.path, { type: "video/mp4" });
  const [v] = await readVideos([src], true, { start, end });
  if (!v || ed.doc !== target || !ed.doc.video) return;
  const path = ed.doc.video.path.replace(/\.[^./]+$/, "") + ".mp4";
  videoEdit(et("log.trimmed", { start: start.toFixed(2), end: end.toFixed(2), dur: v.duration.toFixed(2) }), { path, bytes: v.bytes });
}

async function replaceProjectVideo(file: File) {
  if (!ed.doc?.video) return;
  const target = ed.doc;
  const [v] = await readVideos([file], true);
  if (!v || ed.doc !== target) return;
  videoEdit(et("log.videoReplaced", { name: file.name }), { path: videoPathOf(file.name), bytes: v.bytes });
}

/** 视频壁纸 → 场景：另选文件夹新建场景，视频作为铺满的底层，分辨率取视频本身（长边不超过 4K） */
async function videoToScene() {
  if (!ed.doc?.video || !ed.videoEl) return;
  const title = ed.doc.title;
  const file = new File([ed.doc.video.bytes as BlobPart], ed.doc.video.path, { type: "video/mp4" });
  const k = Math.min(1, 3840 / Math.max(ed.videoEl.videoWidth || 1920, ed.videoEl.videoHeight || 1080));
  const res = { w: Math.round((ed.videoEl.videoWidth || 1920) * k), h: Math.round((ed.videoEl.videoHeight || 1080) * k) };
  const dir = await host.requireProjectDir();
  if (!dir) return;
  await createNew([], dir, [file], title, res);
  host.log(et("log.toScene", { name: title }));
}

export function videoProjectGroup(): HTMLElement {
  const v = ed.videoEl;
  const g = kvGroup(et("vp.title"), [
    ["f.videoFile", ed.doc?.video?.path ?? "—"],
    ["f.resolution", v ? `${v.videoWidth} × ${v.videoHeight}` : "…"],
    ["f.duration", v ? `${(v.duration || 0).toFixed(2)}s` : "…"],
    ["f.bytes", ed.doc?.video ? `${mb(ed.doc.video.bytes.length)} MB` : "—"],
    ["vp.in", ed.trimIn === null ? "—" : `${ed.trimIn.toFixed(2)}s`],
    ["vp.out", ed.trimOut === null ? "—" : `${ed.trimOut.toFixed(2)}s`],
  ]);
  g.classList.add("ed-video-project");
  const bar = document.createElement("div");
  bar.className = "ed-fx-param ed-vp-actions";
  const btn = (key: string, act: string, onclick: () => void, disabled = false) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ed-btn";
    b.dataset.vp = act;
    b.textContent = et(key);
    b.disabled = disabled || !ed.editor;
    b.onclick = onclick;
    bar.appendChild(b);
  };
  btn("vp.setIn", "in", () => {
    ed.trimIn = ed.editor?.time ?? 0;
    host.renderKeyMarks();
    host.renderInspector();
  });
  btn("vp.setOut", "out", () => {
    ed.trimOut = ed.editor?.time ?? 0;
    host.renderKeyMarks();
    host.renderInspector();
  });
  btn("vp.clearTrim", "clear", () => {
    ed.trimIn = ed.trimOut = null;
    host.renderKeyMarks();
    host.renderInspector();
  }, ed.trimIn === null && ed.trimOut === null);
  btn("vp.applyTrim", "apply", () => void applyTrim(), ed.trimIn === null && ed.trimOut === null);
  btn("vp.replace", "replace", () => {
    ed.videoPickFor = "replace";
    inVideoEl.multiple = false;
    inVideoEl.click();
  });
  btn("vp.toScene", "to-scene", () => void videoToScene());
  g.append(bar, note(et("vp.trimHint")));
  return g;
}

/** 检视器里的视频信息；重开的工程没有缓存时探测一次再重画 */
export function videoInfoGroup(node: LayerNode): HTMLElement {
  const slug = videoSlugOf(node.obj.image)!;
  const meta = videoMeta.get(slug);
  if (!meta && ed.overlay) {
    void (async () => {
      const bytes = await ed.overlay!.read(videoMaterialPathOf(slug));
      if (!bytes) return;
      const p = await probeVideo(new Blob([bytes as BlobPart], { type: "video/mp4" })).catch(() => null);
      if (!p) return;
      videoMeta.set(slug, { width: p.width, height: p.height, duration: p.duration, size: bytes.length });
      if (ed.selectedId === node.id) host.renderInspector();
    })();
  }
  const g = kvGroup(et("insp.video"), [
    ["f.videoFile", videoMaterialPathOf(slug)],
    ["f.resolution", meta ? `${meta.width} × ${meta.height}` : "…"],
    ["f.duration", meta ? `${meta.duration.toFixed(2)}s` : "…"],
    ["f.bytes", meta ? `${mb(meta.size)} MB` : "…"],
  ]);
  g.classList.add("ed-video");
  g.appendChild(note(et("insp.videoSync")));
  return g;
}
