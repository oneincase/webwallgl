/**
 * editor/page-model —— 模型与骨骼面板（动画层 / 子网格贴图与原图尺寸 / 骨骼调节 / 动画片段与帧事件 / 附着点）。
 */

import { type MdlBoneDelta, type MdlClipInit, CLIP_MODES, addMdlClip, applyBoneDelta, removeMdlClip, setMdlClipEvents, setMdlClipMeta, mdlRestPose, moveMdlClip, setMdlRestPose, texImageSize, texPreviewPixels } from "../renderer/src/api/editor";
import { FIF, decodeMipLevel, parseTex } from "../renderer/src/api/core";
import { et } from "./i18n";
import { imageSlug, isImageFile, modelPathOf, type ImageInput } from "./create";
import { findNode, type LayerNode } from "./doc";
import { addAnimLayer, animLayersHot, attachmentOf, attachToModel, detachFromModel, type AttachOffsetOf, type AttachResult, getAnimLayers, editorMaterialOf, editorMdlOf, meshMaterialPath, meshRetexture, modelInfoRows, modelTextureSlots, parseJsonBytes, puppetRetexture, type RetextureResult, moveAnimLayer, removeAnimLayer, setAnimLayerField, soloAnimLayers, type AnimLayerView, BONE_RADII, boneDepths, clipFrameAt, defaultClipId, dropAnimLayersOfClip, formatEventsText, isZeroDelta, mdlCopyFiles, nextClipName, parseEventsText, type BoneEdit } from "./model";
import { $, RAD, ed, fmtNum, host, kvGroup, note, registerHost, same, type BoneVec, type ModelModule } from "./page-context";
import { readImages } from "./page-import";

function modelGroup(node: LayerNode): HTMLElement {
  const id = Number(node.id);
  const info = ed.editor && Number.isFinite(id) ? ed.editor.getModelInfo(id) : null;
  if (!info) {
    const g = kvGroup(et("insp.model"), [["model.form", et(`model.form.${node.modelForm}`)]]);
    g.appendChild(note(et("model.notLoaded")));
    return g;
  }
  const g = kvGroup(
    et("insp.model"),
    modelInfoRows(info).map(([k, v]) => [k, k === "model.form" ? et(`model.form.${v}`) : v]),
  );
  g.classList.add("ed-model-group");
  return g;
}

/** 把引擎里该层的动画层表推回文档原样（结束单独预览 / 拖动预览后复位） */
function pushAnimLayers(id: number | string, list: unknown) {
  const n = Number(id);
  if (!ed.editor || !Number.isFinite(n)) return;
  ed.editor
    .setAnimationLayers(n, Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [])
    .catch((e) => host.log(et("log.animLayerFailed", { msg: (e as Error).message }), "warn"));
}

function endAnimSolo() {
  if (!ed.animSolo) return;
  const n = ed.doc && findNode(ed.doc.roots, ed.animSolo.id);
  ed.animSolo = null;
  if (n) pushAnimLayers(n.id, n.obj.animationlayers);
}

/** 动画层的一次可撤销编辑：表里没有包装时整表热替换，否则重挂（包装的脚本 / 曲线 / 绑定按下标挂在装配期） */
function animLayerEdit(label: string, node: LayerNode, mutate: (o: LayerNode["obj"]) => boolean) {
  ed.animSolo = null;
  const id = Number(node.id);
  const hot = !!ed.editor && Number.isFinite(id) && !!ed.editor.getModelInfo(id) && animLayersHot(node.obj);
  host.structEdit(
    label,
    (d) => {
      const n = findNode(d.roots, node.id);
      return n && mutate(n.obj) ? n.id : undefined;
    },
    hot ? () => pushAnimLayers(node.id, findNode(ed.doc!.roots, node.id)?.obj.animationlayers) : undefined,
    hot,
  );
}

/** 动画层（W13）：片段 / 速率 / 混合 / 可见 / 叠加 / 名称、排序、增删、单独预览 */
function animLayersGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-fx ed-animlayers";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.animLayers");
  group.appendChild(h);
  const id = Number(node.id);
  const info = ed.editor && Number.isFinite(id) ? ed.editor.getModelInfo(id) : null;
  const clips = info?.animations ?? [];
  const views = getAnimLayers(node.obj);
  const editable = !!ed.overlay && !!ed.editor && !host.isLocked(node.id);
  const hot = animLayersHot(node.obj);
  if (!clips.length) {
    group.appendChild(note(et(info ? "al.noClips" : "model.notLoaded")));
    if (!views.length) return group;
  }
  if (!views.length) group.appendChild(note(et("al.none")));
  if (views.length && !hot) group.appendChild(note(et("al.remount")));
  const iconBtn = (cls: string, text: string, title: string, onClick: () => void, disabled = false) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `ed-icon ${cls}`;
    b.textContent = text;
    b.title = title;
    b.disabled = !editable || disabled;
    b.onclick = onClick;
    return b;
  };
  const clipLabel = (c: (typeof clips)[number]) => `${c.name || `#${c.id}`} · ${fmtNum(c.duration)}s`;
  for (const v of views) {
    const label = v.name || `#${v.index + 1}`;
    const edit = (field: string, mutate: (o: LayerNode["obj"]) => boolean) =>
      animLayerEdit(et("log.animLayerEdited", { layer: host.nodeName(node.id), name: label, field: et(field) }), node, mutate);
    const item = document.createElement("div");
    item.className = "ed-fx-item";
    item.dataset.alIndex = String(v.index);
    if (!v.visible) item.classList.add("hidden-layer");
    // task-12 ①：「新建片段」挂上来的动画层是 visible:false（口径见 editor/model.ts:476 addClipWithLayer）。
    // 这里必须显式标「未启用」+ 一键启用；启用会顶掉该片段当前覆盖的骨骼姿势，代价写进 title（不许静默）。
    const offTag = document.createElement("span");
    offTag.className = "ed-tag ed-tag-dim ed-al-off";
    offTag.textContent = et("al.off");
    offTag.title = et("al.enable");
    offTag.hidden = v.visible;
    const enableBtn = iconBtn(
      "ed-al-on",
      "▷",
      et("al.enable"),
      () => edit("al.visible", (o) => setAnimLayerField(o, v.index, "visible", true)),
      v.visible,
    );
    enableBtn.hidden = v.visible;
    const head = document.createElement("div");
    head.className = "ed-fx-head";
    const name = document.createElement("input");
    name.type = "text";
    name.className = "ed-fx-name ed-al-name";
    name.value = v.name;
    name.disabled = !editable;
    name.addEventListener("change", () => edit("al.name", (o) => setAnimLayerField(o, v.index, "name", name.value)));
    const solo = ed.animSolo?.id === node.id && ed.animSolo.index === v.index;
    const soloBtn = iconBtn("ed-al-solo", solo ? "◎" : "◌", et("al.solo"), () => {
      if (solo) return void (endAnimSolo(), host.renderInspector());
      ed.animSolo = { id: node.id, index: v.index };
      pushAnimLayers(node.id, soloAnimLayers(node.obj, v.index));
      host.renderInspector();
    }, !hot || !info);
    if (solo) soloBtn.classList.add("on");
    head.append(
      name,
      soloBtn,
      offTag,
      enableBtn,
      iconBtn("ed-al-up", "↑", et("fx.up"), () => animLayerEdit(et("log.animLayerMoved", { name: label }), node, (o) => moveAnimLayer(o, v.index, -1)), v.index === 0),
      iconBtn("ed-al-down", "↓", et("fx.down"), () => animLayerEdit(et("log.animLayerMoved", { name: label }), node, (o) => moveAnimLayer(o, v.index, 1)), v.index === views.length - 1),
      iconBtn("ed-al-del", "✕", et("fx.del"), () => animLayerEdit(et("log.animLayerRemoved", { name: label }), node, (o) => removeAnimLayer(o, v.index))),
    );
    item.appendChild(head);
    const form = document.createElement("div");
    form.className = "ed-fx-params";
    const row = (key: string, el: HTMLElement) => {
      const l = document.createElement("label");
      l.textContent = et(key);
      const box = document.createElement("div");
      box.className = "ed-fx-param";
      box.appendChild(el);
      form.append(l, box);
      return box;
    };
    const wrapNote = (f: keyof AnimLayerView["wrapped"], el: HTMLInputElement) => {
      const w = v.wrapped[f];
      if (!w) return;
      el.disabled = true;
      el.title = et(`al.wrap.${w}`);
    };
    const clipSel = document.createElement("select");
    clipSel.className = "ed-al-clip";
    clipSel.disabled = !editable || !clips.length;
    for (const c of clips) {
      const o = document.createElement("option");
      o.value = String(c.id);
      o.textContent = clipLabel(c);
      clipSel.appendChild(o);
    }
    if (!clips.some((c) => c.id === v.animation)) {
      const o = document.createElement("option");
      o.value = String(v.animation);
      o.textContent = et("al.missingClip", { id: v.animation });
      clipSel.appendChild(o);
    }
    clipSel.value = String(v.animation);
    clipSel.addEventListener("change", () => edit("al.clip", (o) => setAnimLayerField(o, v.index, "animation", Number(clipSel.value))));
    row("al.clip", clipSel);
    /** 拖动中只推引擎预览（文档不动），松手才入栈；有包装时不预览（热替换会丢绑定） */
    const preview = (field: "blend" | "rate", value: number) => {
      if (!hot || !info || ed.animSolo) return;
      const list = structuredClone(node.obj.animationlayers) as Array<Record<string, unknown>>;
      if (list[v.index]) list[v.index][field] = value;
      pushAnimLayers(node.id, list);
    };
    const rate = document.createElement("input");
    rate.type = "number";
    rate.className = "ed-al-rate";
    rate.min = "0";
    rate.step = "0.1";
    rate.value = fmtNum(v.rate);
    rate.disabled = !editable;
    wrapNote("rate", rate);
    rate.addEventListener("change", () => {
      if (!host.objEditOkAnim(node, "al.rate", label, (o) => setAnimLayerField(o, v.index, "rate", Number(rate.value)))) rate.value = fmtNum(v.rate);
    });
    row("al.rate", rate);
    const blend = document.createElement("input");
    blend.type = "range";
    blend.className = "ed-al-blend";
    blend.min = "0";
    blend.max = "1";
    blend.step = "0.01";
    blend.value = String(v.blend);
    blend.disabled = !editable;
    wrapNote("blend", blend);
    const out = document.createElement("span");
    out.className = "ed-val";
    out.textContent = fmtNum(v.blend);
    blend.addEventListener("input", () => {
      out.textContent = fmtNum(Number(blend.value));
      preview("blend", Number(blend.value));
    });
    blend.addEventListener("change", () => edit("al.blend", (o) => setAnimLayerField(o, v.index, "blend", Number(blend.value))));
    row("al.blend", blend).appendChild(out);
    for (const f of ["visible", "additive"] as const) {
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = `ed-al-${f}`;
      cb.checked = v[f];
      cb.disabled = !editable;
      if (f === "visible") wrapNote("visible", cb);
      cb.addEventListener("change", () => edit(`al.${f}`, (o) => setAnimLayerField(o, v.index, f, cb.checked)));
      row(`al.${f}`, cb);
    }
    item.appendChild(form);
    group.appendChild(item);
  }
  if (clips.length) {
    const add = document.createElement("button");
    add.type = "button";
    add.className = "ed-btn ed-al-add";
    add.textContent = et("al.add");
    add.disabled = !editable;
    add.onclick = () => {
      const used = new Set(views.map((v) => v.animation));
      const clip = clips.find((c) => !used.has(c.id)) ?? clips[0];
      const name = et("al.defaultName", { n: views.length + 1 });
      animLayerEdit(et("log.animLayerAdded", { name, layer: host.nodeName(node.id) }), node, (o) => ed.doc !== null && addAnimLayer(ed.doc, o, clip.id, name) !== null);
    };
    group.appendChild(add);
  }
  return group;
}

/** 页面给 attachToModel / detachFromModel 的偏移来源：引擎此刻的附着点状态 */
const attachOffsetOf: AttachOffsetOf = (mid, name) =>
  ed.editor?.getAttachmentPoints(Number(mid))?.find((p) => p.name === name)?.offset ?? null;

/** 子网格贴图（W16）：每个子网格一行「贴图名 + 替换」；换图走写时复制 + 结构编辑（重挂） */
function modelTexGroup(node: LayerNode): HTMLElement | null {
  const id = Number(node.id);
  const info = ed.editor && Number.isFinite(id) ? ed.editor.getModelInfo(id) : null;
  if (!info) return null;
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-model-tex";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.modelTex");
  group.appendChild(h);
  group.appendChild(note(et("mt.note")));
  const editable = !!ed.overlay && !host.isLocked(node.id);
  const form = document.createElement("div");
  form.className = "ed-fx-params";
  for (const s of modelTextureSlots(info)) {
    const l = document.createElement("label");
    l.textContent = `#${s.index}`;
    if (s.materialPath) l.title = s.materialPath;
    const box = document.createElement("div");
    box.className = "ed-fx-param ed-mt-row";
    box.dataset.mesh = String(s.index);
    const name = document.createElement("span");
    name.className = "ed-mt-name";
    name.textContent = s.texture ?? et("mt.noTexture");
    // task-27 ①（W16 保留项「贴图缩略图」）：32×32 画布，解出来才亮（`.on`）。解不出保持
    // 隐藏 —— 旧口径「只显示贴图名」是**正确**的回落，不是待修的空白。
    const thumb = document.createElement("canvas");
    thumb.className = "ed-mt-thumb";
    thumb.width = TEX_THUMB_MAX;
    thumb.height = TEX_THUMB_MAX;
    thumb.title = et("mt.thumbTitle");
    void fillTexThumb(thumb, node, s.index);
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ed-btn ed-mt-replace";
    b.textContent = et("mt.replace");
    b.disabled = !editable;
    b.onclick = () => {
      modelTexPick = { layer: node.id, mesh: s.index };
      inModelTexEl.click();
    };
    // task-12 ④：显示原图尺寸（异步探测，读不到写「未知」）；换图时尺寸不同另发提示文案。
    // 变量名刻意叫 sizeTag 而不是 size：main.ts 里已有两处 `const size`（文字面板 tx.size 行等），
    // 同名局部变量会让按 first-occurrence 切片的离线判据误切到这一段（见 scripts/verify-editor.mjs A13）。
    const sizeTag = document.createElement("span");
    sizeTag.className = "ed-mt-size";
    sizeTag.textContent = et("mt.origProbing");
    const key = `${node.id}:${s.index}`;
    modelTexOrig.set(key, null);
    void originalTexSize(node, s.index).then((dims) => {
      modelTexOrig.set(key, dims);
      sizeTag.textContent = dims ? et("mt.origSize", { w: dims[0], h: dims[1] }) : et("mt.origNone");
    });
    box.append(thumb, name, sizeTag, b);
    form.append(l, box);
  }
  group.appendChild(form);
  return group;
}

const inModelTexEl = $<HTMLInputElement>("#in-model-tex");
let modelTexPick: { layer: number | string; mesh: number } | null = null;
/** task-12 ④：每个槽「原图尺寸」探测结果（`层:槽` → [宽,高] 或 null=读不到）。只用于文案。 */
const modelTexOrig = new Map<string, [number, number] | null>();
inModelTexEl.onchange = async () => {
  const file = inModelTexEl.files?.[0];
  inModelTexEl.value = "";
  const pick = modelTexPick;
  modelTexPick = null;
  if (!file || !pick || !isImageFile(file)) return;
  const [img] = await readImages([file]);
  if (!img) return;
  // task-12 ④：只是文案，不改采样、不拦换图。引擎事实（renderer/src/scene-mount.ts:3259-3277）：模型 json
  // `autosize:true` 且**图层 size 有 0 分量**（世界尺寸没写死）时，引擎把 layer.size 改成该模型**单帧**尺寸
  // （geomFrame / frames[0] / .tex 声明尺寸）；素材库 387/387 个 puppet model json 都是 autosize:true。
  // 所以尺寸不同的新图会让「没写死尺寸」的图层整体变大/变小 —— 提示按这个真实后果写，不写「材质 UV 拉伸」。
  const orig = modelTexOrig.get(`${pick.layer}:${pick.mesh}`) ?? null;
  if (texSizeDiffers(orig, img.width, img.height)) {
    host.log(et("mt.sizeDiffers", { nw: img.width, nh: img.height, w: orig![0], h: orig![1] }), "warn");
  }
  await replaceModelTexture(pick.layer, pick.mesh, img);
};

// ↓ task-27 ①：W16 贴图缩略图 / 尺寸的纯逻辑（离线判据真跑这一段；DOM 接线在 modelTexGroup / fillTexThumb）
/** 缩略图长边（像素）：面板画布 32×32；`.tex` 挑 mip 级与重采样都按它走。 */
const TEX_THUMB_MAX = 32;
/**
 * 贴图名 → 真实文件。**引擎读点** `renderer/src/scene-mount.ts:2218`
 * （`readAsset(`materials/${name}.tex`)`）与 `:2239` 的源码工程源图回落
 * （`materials/${name}.png|jpg|jpeg`，官方工程里 `.png` 是源图、`.tex` 是编译产物、编译产物可能缺席）。
 *
 * 两条实测事实（本机 364 个可解析的 scene.pkg / 571 个 `materials/models/**` 材质槽）：
 *   1. 材质里 `passes[0].textures[0]` 写的是**相对 `materials/` 的贴图名、不带扩展名**，
 *      不是 `assets.list()` 里的完整路径 —— 旧口径 `p === name || p.startsWith(name + ".")`
 *      **只命中 5 个**（task-12 ④「原图尺寸」几乎恒显示「未知」的真正原因）；
 *   2. 按这条阶梯命中 **304 个**；其余 267 个**不是文件**：256 个 `util/white` 这类着色器工具贴图
 *      + 11 个 `_rt_imageLayerComposite_*` 运行时渲染目标 —— 这两类返回 null 才是对的。
 *
 * 扩展名**不猜**：只在 `assets.list()` 的实有名单里找（`util/*` 着色器工具贴图与 `_rt_*`
 * 运行时目标同样不是文件，见 `scene-mount.ts:1655` 对这两类前缀的排除）。
 */
export function texFileOf(name: string, list: readonly string[]): string | null {
  const n = String(name ?? "").trim();
  if (!n || n.startsWith("_rt_") || n.startsWith("util/")) return null;
  const have = new Set(list);
  if (have.has(n)) return n; // 材质里已经写全路径（编辑器换图后的形态之一）
  for (const ext of ["tex", "png", "jpg", "jpeg"] as const) {
    const p = `materials/${n}.${ext}`;
    if (have.has(p)) return p;
  }
  return null;
}

/** 贴图缩略图的解码路线：`tex` = 先 CPU 直出像素、内嵌 PNG/JPEG 再回落内嵌图；`image` = 普通图。 */
export type TexThumbRoute = "none" | "tex" | "image";

/** 文件 + 字节 → 走哪条解码路（纯判定，不解码；`none` = 不画，保持「只显示贴图名」）。 */
export function texThumbRoute(file: string | null, bytes: Uint8Array | null | undefined): TexThumbRoute {
  if (!file || !bytes || bytes.length === 0) return "none";
  const ext = file.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "tex") return "tex";
  return ext === "png" || ext === "jpg" || ext === "jpeg" ? "image" : "none";
}

/** `.tex` 的**声明尺寸**（TEXI 内容尺寸，已排除 POT 填充）——「原图尺寸」的 `.tex` 分支。 */
export function texDeclaredSize(bytes: Uint8Array | null | undefined): [number, number] | null {
  if (!bytes || bytes.length === 0) return null;
  const s = texImageSize(bytes);
  return s ? [s.width, s.height] : null;
}

/**
 * task-27 ②：`originalTexSize` 的**分派表**（纯函数）。`tex` → TEXI 声明尺寸（内嵌 PNG/JPEG 的
 * `.tex` 也照样有 TEXI，本机 311 张一张不缺）；`image` → `"bitmap"` 表示交浏览器解码；
 * 其余（`_rt_*`、`util/*`、tga/dds、坏字节、无文件）→ null（面板显示「原图尺寸未知」）。
 * 判据真跑这一段：**`.tex` 分支一旦被删/被改**，`.tex` 就会退化成 `"bitmap"`，尺寸判据当场变红。
 */
export function texSizeBranch(file: string | null, bytes: Uint8Array | null | undefined): [number, number] | null | "bitmap" {
  const route = texThumbRoute(file, bytes);
  if (route === "none") return null;
  if (route === "tex") return texDeclaredSize(bytes);
  return "bitmap";
}

/** `.tex` 缩略图像素（CPU 直出）；null = 内嵌 PNG/JPEG 或视频贴图，交给 `texEmbeddedImage`。 */
export function texThumbRgba(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } | null {
  return texPreviewPixels(bytes, TEX_THUMB_MAX);
}

/**
 * `.tex` 内嵌图的原始字节 + MIME（引擎 `decodeMipLevel` 同源，`tex-codecs.js:26` 的 FIF）：
 * PNG（fif=13）与 JPEG（fif=2）给浏览器解；GIF/WEBP/视频不抓（缩略图不值得，返回 null 不撒谎）。
 */
export function texEmbeddedImage(bytes: Uint8Array): { data: Uint8Array; mime: string } | null {
  try {
    const tex = parseTex(bytes);
    if (tex.isVideo) return null;
    const d = decodeMipLevel(tex, 0);
    if (d && "png" in d && d.png) return { data: d.png as Uint8Array, mime: "image/png" };
    if (d && "image" in d && d.image && d.fif === FIF.JPEG) return { data: d.image as Uint8Array, mime: "image/jpeg" };
    return null;
  } catch {
    return null;
  }
}
// ↑ task-27 ①：W16 贴图缩略图 / 尺寸的纯逻辑结束

/**
 * 某槽当前贴图在材质里的名字（`passes[0].textures[0]`）。路径解析与 replaceModelTexture 同源
 * （editor/main.ts:6132）：puppet → model json 的 `material`；mesh → `meshMaterialPath`。
 */
async function modelTexName(node: LayerNode, mesh: number): Promise<string> {
  const assets = ed.overlay;
  if (!assets) return "";
  const o = node.obj;
  let matPath = "";
  if (node.modelForm === "puppet") {
    const modelJson = parseJsonBytes(await assets.read(String(o.image)));
    matPath = String(modelJson?.material ?? "");
  } else {
    const bytes = await assets.read(String(o.model));
    matPath = bytes ? meshMaterialPath(bytes, mesh) ?? "" : "";
  }
  if (!matPath) return "";
  const material = parseJsonBytes(await assets.read(matPath));
  const passes = material?.passes;
  const p0 = Array.isArray(passes) && passes[0] && typeof passes[0] === "object" ? (passes[0] as Record<string, unknown>) : null;
  const tex = p0 && Array.isArray(p0.textures) ? (p0.textures as unknown[]) : [];
  return typeof tex[0] === "string" ? tex[0] : "";
}

/** 某槽当前贴图的真实文件（`texFileOf` + `assets.list()`）；null = 解析不出 / 不是文件。 */
async function modelTexFile(node: LayerNode, mesh: number): Promise<string | null> {
  const assets = ed.overlay;
  if (!assets) return null;
  const name = await modelTexName(node, mesh);
  return name ? texFileOf(name, assets.list()) : null;
}

/**
 * task-12 ④ + task-27 ②：读某槽当前贴图的真实像素尺寸（「原图尺寸」）。`.tex` 走 `texDeclaredSize`
 * （TEXI 声明尺寸，不解像素、不吃 POT 填充）；png/jpg 走 `createImageBitmap`（原路径不动）。
 * 读不到（无资源表 / 名字解析不出 / 坏字节）返回 null —— 调用方显示「原图尺寸未知」。
 */
async function originalTexSize(node: LayerNode, mesh: number): Promise<[number, number] | null> {
  const assets = ed.overlay;
  if (!assets) return null;
  const file = await modelTexFile(node, mesh);
  const b = file ? await assets.read(file) : null;
  // 分派走纯函数 texSizeBranch（`.tex` → 声明尺寸；png/jpg → "bitmap" 交浏览器解）；判据真跑它
  const br = texSizeBranch(file, b);
  if (br !== "bitmap") return br;
  if (!b) return null;
  const type = (file ?? "").split(".").pop()?.toLowerCase() === "png" ? "image/png" : "image/jpeg";
  try {
    const bmp = await createImageBitmap(new Blob([b.slice()], { type }));
    const dims: [number, number] = [bmp.width, bmp.height];
    bmp.close?.();
    return dims;
  } catch {
    return null;
  }
}

/**
 * task-27 ①（DOM 端）：把某槽的贴图画进 32×32 画布。三条路都从引擎读点出发（见 `texFileOf` 注释）：
 * `.tex` 先 CPU 直出像素（`texPreviewPixels`，本机 311 张里 276 张走得通）；走不通的是内嵌
 * PNG/JPEG（35 张，`texEmbeddedImage` 取内嵌图原始字节交给浏览器解）；`.png/.jpg/.jpeg` 直接解。
 * 解不出（`_rt_*` 运行时目标、`util/*`、视频贴图、坏字节）就**保持隐藏**，不画占位方块 ——
 * 与 `originalTexSize` 同源同判：解不出就是解不出，不撒谎。
 */
async function fillTexThumb(cv: HTMLCanvasElement, node: LayerNode, mesh: number): Promise<void> {
  const assets = ed.overlay;
  if (!assets) return;
  const file = await modelTexFile(node, mesh);
  const bytes = file ? await assets.read(file) : null;
  const route = texThumbRoute(file, bytes);
  if (route === "none" || !bytes) return;
  const ctx = cv.getContext("2d");
  if (!ctx) return;
  let ok = false;
  if (route === "tex") {
    const px = texThumbRgba(bytes);
    if (px) {
      // CPU 直出：1:1 像素、不重采样（`.tex` 源图多为 32×32，缩放只会糊）
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, cv.width, cv.height);
      ctx.putImageData(new ImageData(new Uint8ClampedArray(px.rgba), px.width, px.height), (cv.width - px.width) >> 1, (cv.height - px.height) >> 1);
      ok = true;
    } else {
      const emb = texEmbeddedImage(bytes);
      if (emb) ok = await drawTexBitmap(ctx, cv, emb.data, emb.mime);
    }
  } else {
    const ext = (file ?? "").split(".").pop()?.toLowerCase() ?? "";
    ok = await drawTexBitmap(ctx, cv, bytes, ext === "png" ? "image/png" : "image/jpeg");
  }
  if (ok) {
    cv.classList.add("on");
    // 悬停显示**实有文件**（`texFileOf` 选中的那一个）—— 名字→文件的映射是本轮的事实，可直接被看到
    cv.title = `${et("mt.thumbTitle")} · ${file ?? ""}`;
  }
}

/** Blob/字节 → ImageBitmap → 等比 contain 居中画进画布；解码失败返回 false（调用方保持隐藏）。 */
async function drawTexBitmap(ctx: CanvasRenderingContext2D, cv: HTMLCanvasElement, data: Uint8Array | Blob, mime: string): Promise<boolean> {
  try {
    const blob = data instanceof Blob ? data : new Blob([data.slice()], { type: mime });
    const bmp = await createImageBitmap(blob);
    const k = Math.min(cv.width / bmp.width, cv.height / bmp.height);
    const dw = Math.max(1, Math.round(bmp.width * k));
    const dh = Math.max(1, Math.round(bmp.height * k));
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.drawImage(bmp, Math.round((cv.width - dw) / 2), Math.round((cv.height - dh) / 2), dw, dh);
    bmp.close?.();
    return true;
  } catch {
    return false;
  }
}

async function replaceModelTexture(layerId: number | string, mesh: number, img: ImageInput) {
  const d = ed.doc;
  const node = d && findNode(d.roots, layerId);
  const assets = ed.overlay;
  if (!d || !node || !assets || !node.modelForm) return;
  const o = node.obj;
  const listed = new Set(assets.list());
  const slug = imageSlug(img.name, (s) =>
    [modelPathOf(s), editorMdlOf(s), editorMaterialOf(s)].some((p) => assets.has(p) || listed.has(p)),
  );
  const fail = (key: string, path: string) => void host.log(et(key, { path }), "warn");
  let r: RetextureResult | null;
  let from: string;
  let puppet: string | null = null;
  if (node.modelForm === "puppet") {
    from = String(o.image);
    const modelJson = parseJsonBytes(await assets.read(from));
    if (!modelJson) return fail("mt.fail.read", from);
    const matPath = String(modelJson.material ?? "");
    const material = parseJsonBytes(matPath ? await assets.read(matPath) : null);
    if (!material) return fail("mt.fail.read", matPath || from);
    r = puppetRetexture(modelJson, material, slug, img);
    if (!r) return fail("mt.fail.material", matPath);
    puppet = String(modelJson.puppet);
  } else {
    from = String(o.model);
    const bytes = await assets.read(from);
    if (!bytes) return fail("mt.fail.read", from);
    const matPath = meshMaterialPath(bytes, mesh);
    if (!matPath) return fail("mt.fail.mdl", from);
    const material = parseJsonBytes(await assets.read(matPath));
    if (!material) return fail("mt.fail.read", matPath);
    r = meshRetexture(bytes, mesh, material, slug, img);
    if (!r) return fail("mt.fail.material", matPath);
  }
  if (d !== ed.doc) return;
  const res = r;
  for (const f of res.files) assets.put(f.name, f.data, res.path);
  assets.share(from, res.path);
  if (puppet) d.puppets = new Map([...(d.puppets ?? []), [res.path, puppet]]);
  host.structEdit(et("log.modelTexReplaced", { layer: host.nodeName(layerId), index: mesh, name: img.name }), (dd) => {
    const n = findNode(dd.roots, layerId);
    if (!n) return undefined;
    if (puppet) n.obj.image = res.path;
    else n.obj.model = res.path;
    return n.id;
  });
}

function dropBonePick() {
  if (!ed.bonePick) return;
  void ed.editor?.setBonePose(Number(ed.bonePick.layer), ed.bonePick.bone, null).catch(() => {});
  ed.bonePick = null;
  // task-28 A：面板关了就不再命中 / 拖拽骨点
  ed.boneHover = -1;
  ed.boneDrag = null;
}

const boneDeltaOf = (p: NonNullable<typeof ed.bonePick>): MdlBoneDelta => ({
  t: [...p.t],
  r: p.r.map((v) => v * RAD) as BoneVec,
  s: [...p.s],
});

/**
 * 骨骼（W18a）：片段 + 骨 + 帧 → 增量（平移 / 角度 / 缩放）。输入即推引擎预览，「应用」写时复制 .mdl
 * 改该片段该骨的轨道（按衰减半径淡出）并重挂；「复位」撤掉预览
 */
function boneGroup(node: LayerNode): HTMLElement | null {
  const id = Number(node.id);
  const info = ed.editor && Number.isFinite(id) ? ed.editor.getModelInfo(id) : null;
  if (!info || !info.bones.length) return null;
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-bones";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.bones");
  group.appendChild(h);
  const clips = info.animations.filter((c) => c.frames > 0);
  if (!clips.length) {
    group.appendChild(note(et("bn.noClips")));
    return group;
  }
  if (ed.bonePick && !same(ed.bonePick.layer, node.id)) {
    void ed.editor!.setBonePose(Number(ed.bonePick.layer), ed.bonePick.bone, null).catch(() => {});
    ed.bonePick = null;
  }
  const layers = getAnimLayers(node.obj);
  if (!ed.bonePick || !clips.some((c) => c.id === ed.bonePick!.clip) || ed.bonePick.bone >= info.bones.length) {
    ed.bonePick = {
      layer: node.id,
      clip: defaultClipId(clips, layers) ?? clips[0].id,
      bone: ed.bonePick && ed.bonePick.bone < info.bones.length ? ed.bonePick.bone : 0,
      frame: null,
      radius: 0,
      t: [0, 0, 0],
      r: [0, 0, 0],
      s: [1, 1, 1],
    };
  }
  const pick = ed.bonePick;
  const clip = clips.find((c) => c.id === pick.clip)!;
  const rate = layers.find((l) => l.animation === clip.id)?.rate ?? 1;
  const frame = Math.min(clip.frames - 1, pick.frame ?? clipFrameAt(clip, ed.editor!.time * rate));
  const editable = !!ed.overlay && !host.isLocked(node.id);
  group.appendChild(note(et("bn.note")));
  // task-28 A：视口拖拽提示（修饰键写在 i18n 里）；透视族不给视口拖拽 —— 显式说明原因，不许静默无反应
  group.appendChild(note(et(boneViewportCorners(node.id) ? "bn.dragHint" : "bn.persp")));
  const form = document.createElement("div");
  form.className = "ed-fx-params";
  const row = (key: string, el: HTMLElement) => {
    const l = document.createElement("label");
    l.textContent = et(key);
    const box = document.createElement("div");
    box.className = "ed-fx-param";
    box.appendChild(el);
    form.append(l, box);
    return box;
  };
  const select = (cls: string, opts: Array<[string, string]>, value: string, onChange: (v: string) => void) => {
    const s = document.createElement("select");
    s.className = cls;
    for (const [v, text] of opts) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = text;
      s.appendChild(o);
    }
    s.value = value;
    s.addEventListener("change", () => onChange(s.value));
    return s;
  };
  const dirty = () => !isZeroDelta(boneDeltaOf(pick));
  const clearPreview = () => ed.editor!.setBonePose(id, pick.bone, null).catch(() => {});
  const preview = () =>
    void ed.editor!
      .setBonePose(id, pick.bone, dirty() ? boneDeltaOf(pick) : null)
      .then(() => host.drawOverlay())
      .catch(() => {});
  const reselect = (patch: Partial<typeof pick>) => {
    void clearPreview();
    ed.bonePick = { ...pick, ...patch, t: [0, 0, 0], r: [0, 0, 0], s: [1, 1, 1] };
    host.renderInspector();
    host.drawOverlay();
  };
  row(
    "bn.clip",
    select("ed-bn-clip", clips.map((c) => [String(c.id), `${c.name || `#${c.id}`} · ${c.mode} · ${c.frames}f`]), String(clip.id), (v) =>
      reselect({ clip: Number(v), frame: null }),
    ),
  );
  const depth = boneDepths(info.bones);
  row(
    "bn.bone",
    select(
      "ed-bn-bone",
      info.bones.map((b, i) => [String(i), `${"\u00a0\u00a0".repeat(Math.min(depth[i], 12))}${b.name || `#${i}`}`]),
      String(pick.bone),
      (v) => reselect({ bone: Number(v) }),
    ),
  );
  const fr = document.createElement("input");
  fr.type = "number";
  fr.className = "ed-bn-frame";
  fr.min = "0";
  fr.max = String(clip.frames - 1);
  fr.step = "1";
  fr.value = String(frame);
  fr.addEventListener("change", () => {
    const v = Math.round(Number(fr.value));
    pick.frame = Number.isFinite(v) ? Math.min(Math.max(v, 0), clip.frames - 1) : null;
    fr.value = String(pick.frame ?? frame);
  });
  const now = document.createElement("button");
  now.type = "button";
  now.className = "ed-icon ed-bn-now";
  now.textContent = "⟲";
  now.title = et("bn.frameNow");
  now.onclick = () => {
    pick.frame = null;
    host.renderInspector();
  };
  row("bn.frame", fr).appendChild(now);
  const vec = (key: string, cls: string, v: BoneVec, step: string) => {
    const box = row(key, document.createElement("span"));
    box.replaceChildren();
    box.classList.add("ed-bn-vec");
    v.forEach((x, k) => {
      const inp = document.createElement("input");
      inp.type = "number";
      inp.className = `${cls} ${cls}-${"xyz"[k]}`;
      inp.step = step;
      inp.value = fmtNum(x);
      inp.disabled = !editable;
      inp.addEventListener("input", () => {
        const n = Number(inp.value);
        if (!Number.isFinite(n)) return;
        v[k] = n;
        preview();
      });
      box.appendChild(inp);
    });
  };
  vec("bn.t", "ed-bn-t", pick.t, "1");
  vec("bn.r", "ed-bn-r", pick.r, "1");
  vec("bn.s", "ed-bn-s", pick.s, "0.05");
  row(
    "bn.radius",
    select(
      "ed-bn-radius",
      BONE_RADII.map((r) => [String(r), r < 0 ? et("bn.radius.all") : r === 0 ? et("bn.radius.one") : et("bn.radius.n", { n: r })]),
      String(pick.radius),
      (v) => (pick.radius = Number(v)),
    ),
  );
  group.appendChild(form);
  const actions = document.createElement("div");
  actions.className = "ed-insp-actions";
  const apply = document.createElement("button");
  apply.type = "button";
  apply.className = "ed-btn ed-bn-apply";
  apply.textContent = et("bn.apply");
  apply.disabled = !editable;
  apply.onclick = () => {
    if (!dirty()) return;
    const edit: BoneEdit = { animId: clip.id, bone: pick.bone, frame: pick.frame ?? frame, delta: boneDeltaOf(pick), radius: pick.radius };
    void applyBoneEdit(node.id, edit, info.bones[pick.bone]?.name || `#${pick.bone}`, clip.name || `#${clip.id}`);
  };
  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "ed-btn ed-bn-reset";
  reset.textContent = et("bn.reset");
  reset.onclick = () => reselect({});
  // task-12 ③：把当前骨骼写成静止姿势（读回 renderer/src/editor/mdl-edit.ts:917 mdlRestPose，
  // 写 renderer/src/editor/mdl-edit.ts:931 setMdlRestPose）。该模型只要有动画（或有尾表姿势）就读不出
  // 静止姿势 ⇒ mdlRestPose 返回 null，此时按钮禁用 + 原因文案，不静默。
  const rest = document.createElement("button");
  rest.type = "button";
  rest.className = "ed-btn ed-bn-rest";
  rest.textContent = et("bn.restPose");
  rest.disabled = true;
  rest.title = et("bn.restProbing");
  rest.onclick = () => {
    const boneName = info.bones[pick.bone]?.name || `#${pick.bone}`;
    void commitMdlEdit(node.id, et("log.boneRestPose", { layer: host.nodeName(node.id), bone: boneName }), "pose", "bn", (b) => {
      const m = mdlRestPose(b, pick.bone);
      if (!m) return void host.log(et("bn.restOff"), "warn"), null;
      return setMdlRestPose(b, pick.bone, m);
    });
  };
  const restNote = note(et("bn.restProbing"));
  void modelMdlBytes(node).then((b) => {
    const ok = restPoseWritable(b, pick.bone);
    rest.disabled = !editable || !ok;
    rest.title = ok ? et("bn.restPose") : et("bn.restOff");
    restNote.textContent = ok ? "" : et("bn.restOff");
    restNote.hidden = ok;
  });
  actions.append(apply, reset, rest);
  group.appendChild(actions);
  group.appendChild(restNote);
  return group;
}

/**
 * task-12 ③：对象当前的 .mdl 字节（puppet 先读 model json 的 `puppet`，与 editor/main.ts:6370 commitMdlEdit
 * 的读法同源）。只用于「能不能写静止姿势」的预检，不写文档。
 */
async function modelMdlBytes(node: LayerNode): Promise<Uint8Array | null> {
  const assets = ed.overlay;
  if (!assets) return null;
  const o = node.obj;
  const json = parseJsonBytes(await assets.read(String(o.model)));
  const p = json && typeof json.puppet === "string" ? json.puppet : "";
  return assets.read(p || String(o.model));
}

/**
 * task-12 ②：片段能否从 from 位挪到 to 位。口径与数据层 renderer/src/editor/mdl-edit.ts:333 moveMdlClip
 * 的拒绝条件一致：跨 0 号位（0 号是引擎的姿势参考）、原地、越界、片段数 < 2 都拒绝。
 * 纯函数，离线判据直接真跑它（见 scripts/verify-editor.mjs 的 MODEL-UI 段）。
 */
export function clipDragAllowed(clipCount: number, from: number, to: number): boolean {
  return clipCount >= 3 && from > 0 && to > 0 && from !== to && from < clipCount && to < clipCount;
}

/**
 * task-12 ③：这个模型能不能写静止姿势 —— 真读数据层 mdlRestPose（renderer/src/editor/mdl-edit.ts:917，
 * 返回 null = 该模型有动画 / 无尾表姿势 / 字节读不成结构）。界面据此禁用按钮并给原因，不许静默。
 */
export function restPoseWritable(bytes: Uint8Array | null, bone: number): boolean {
  return !!bytes && mdlRestPose(bytes, bone) !== null;
}

/** task-12 ④：新图与原图尺寸是否不同（只决定提示文案，不拦换图、不改采样）。 */
export function texSizeDiffers(orig: [number, number] | null, w: number, h: number): boolean {
  return !!orig && (orig[0] !== w || orig[1] !== h);
}

// ↓ task-13 ①：片段事件时间轴的纯逻辑（离线判据真跑这几条；DOM 接线在 clipsGroup 里）
/** frameCount 的规范化上限（非有限 / ≤0 → 0） */
function clipEventFrameMax(frameCount: number): number {
  return Number.isFinite(frameCount) && frameCount > 0 ? Math.round(frameCount) : 0;
}

/** 帧号夹取：四舍五入成整数 + 夹到 0..frameCount（frameCount≤0 → 0）。拖动 / 点击 / 新增共用它。 */
export function clipEventFrame(frame: number, frameCount: number): number {
  const max = clipEventFrameMax(frameCount);
  const f = Math.round(Number(frame));
  if (!Number.isFinite(f)) return 0;
  return f < 0 ? 0 : f > max ? max : f;
}

/** 帧号 → 轨道内位置（0..1，线性）：pos = 夹取后的帧号 / frameCount。② 的标尺按同一条关系画。 */
export function clipEventPos(frame: number, frameCount: number): number {
  const max = clipEventFrameMax(frameCount);
  if (max <= 0) return 0;
  return clipEventFrame(frame, max) / max;
}

/** 轨道内位置（0..1）→ 帧号（夹取；非有限输入 → 0）。拖动与点击共用同一口径。 */
export function clipEventFrameAt(pos: number, frameCount: number): number {
  const max = clipEventFrameMax(frameCount);
  if (!Number.isFinite(pos)) return 0;
  return clipEventFrame(pos * max, max);
}

/**
 * 拖动一个事件后的新事件表：**只改被拖那一条的 frame**，数组序一个字节都不动。
 * 为什么不动序：引擎保数组序，同帧多事件的派发顺序**就是**数组序 ——
 * `render/animation.js:322-331`「帧事件表（保数组序；同帧多事件的预期派发顺序即数组序，
 * 语料 7 组全在 frame 0）」+ `:328-331` 的 filter/map 只做字段规整、不排序。
 * 因此重复帧允许存在（同帧顺序仍是数组序），重排等于改脚本看到的事件顺序。
 * 夹取后与当前值相同 / 下标越界 → null（不谎报变更、不产生空撤销步，与 A13 同口径）。
 */
export function clipEventDrag(
  events: readonly { frame: number; name: string }[],
  index: number,
  frame: number,
  frameCount: number,
): { frame: number; name: string }[] | null {
  if (!Array.isArray(events) || !Number.isInteger(index) || index < 0 || index >= events.length) return null;
  const next = clipEventFrame(frame, frameCount);
  if (next === clipEventFrame(events[index].frame, frameCount)) return null;
  return events.map((e, i) => (i === index ? { frame: next, name: e.name } : { frame: e.frame, name: e.name }));
}

/** 点击空白新增：插到**末尾**（既有事件的数组序不动，同帧顺序仍是数组序），帧号同样夹取。 */
export function clipEventAdd(
  events: readonly { frame: number; name: string }[],
  frame: number,
  name: string,
  frameCount: number,
): { frame: number; name: string }[] {
  return [...events.map((e) => ({ frame: e.frame, name: e.name })), { frame: clipEventFrame(frame, frameCount), name }];
}

/** 标尺刻度帧号：升序、去重、最多 count 条，必含 0 与 frameCount（frameCount≤0 → [0]）。 */
export function clipEventTicks(frameCount: number, count = 9): number[] {
  const max = clipEventFrameMax(frameCount);
  if (max <= 0) return [0];
  const n = Math.max(2, Math.min(Math.round(count), max + 1));
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(Math.round((max * i) / (n - 1)));
  return [...new Set(out)];
}
// ↑ task-13 ①：片段事件时间轴的纯逻辑结束

/**
 * 改模型 .mdl 的一次可撤销编辑（W18）：读对象当前的 .mdl → edit → 写时复制（puppet 连 model json 一起）→
 * 结构编辑改指向（重挂）。mutate 在同一步里顺带改对象（删片段时删掉指向它的动画层）。fail = 文案前缀（bn / cl / wp）
 */
async function commitMdlEdit(
  layerId: number | string,
  label: string,
  slugTag: string,
  fail: "bn" | "cl" | "wp",
  edit: (bytes: Uint8Array) => Uint8Array | null,
  mutate?: (o: LayerNode["obj"]) => void,
  jsonEdit?: (json: Record<string, unknown>) => void,
): Promise<boolean> {
  const d = ed.doc;
  const node = d && findNode(d.roots, layerId);
  const assets = ed.overlay;
  if (!d || !node || !assets || !node.modelForm) return false;
  const o = node.obj;
  const warn = (key: string, path: string) => (host.log(et(`${fail}.${key}`, { path }), "warn"), false);
  let modelJson: Record<string, unknown> | null = null;
  let from: string;
  let mdlPath: string;
  if (node.modelForm === "puppet") {
    from = String(o.image);
    modelJson = parseJsonBytes(await assets.read(from));
    if (!modelJson || typeof modelJson.puppet !== "string") return warn("fail.read", from);
    mdlPath = modelJson.puppet;
  } else {
    from = mdlPath = String(o.model);
  }
  // P2：jsonEdit 在拷副本之前改原对象（mdlCopyFiles 内部 structuredClone）⇒ P2 状态跟着新 json 落盘
  if (modelJson && jsonEdit) jsonEdit(modelJson);
  const bytes = await assets.read(mdlPath);
  if (!bytes) return warn("fail.read", mdlPath);
  const out = edit(bytes);
  const listed = new Set(assets.list());
  const slug = imageSlug(`${String(o.name || "model").replace(/\./g, "-")}-${slugTag}`, (s) => [modelPathOf(s), editorMdlOf(s)].some((p) => assets.has(p) || listed.has(p)));
  const r = out && mdlCopyFiles(modelJson, out, slug);
  if (!r) return warn("fail.mdl", mdlPath);
  if (d !== ed.doc) return false;
  for (const f of r.files) assets.put(f.name, f.data, r.path);
  assets.share(from, r.path);
  const puppetMdl = modelJson ? editorMdlOf(slug) : null;
  if (puppetMdl) d.puppets = new Map([...(d.puppets ?? []), [r.path, puppetMdl]]);
  host.structEdit(label, (dd) => {
    const n = findNode(dd.roots, layerId);
    if (!n) return undefined;
    if (puppetMdl) n.obj.image = r.path;
    else n.obj.model = r.path;
    mutate?.(n.obj);
    return n.id;
  });
  return true;
}

function applyBoneEdit(layerId: number | string, e: BoneEdit, boneName: string, clipName: string) {
  if (ed.bonePick && same(ed.bonePick.layer, layerId)) ed.bonePick = { ...ed.bonePick, frame: e.frame, t: [0, 0, 0], r: [0, 0, 0], s: [1, 1, 1] };
  return commitMdlEdit(layerId, et("log.boneEdited", { layer: host.nodeName(layerId), bone: boneName, clip: clipName, frame: e.frame }), "pose", "bn", (bytes) =>
    applyBoneDelta(bytes, e.animId, e.bone, e.frame, e.delta, e.radius),
  );
}


let clipDrag: { layer: number | string; index: number } | null = null;

/**
 * 动画片段（W18b）：每个片段一项（名字 / 模式 / fps / 帧数 / 帧事件，复制 / 删除），底部「新建片段」（静止姿势）。
 * 每次修改都是写时复制 .mdl + 结构编辑；删片段同一步删掉指向它的动画层
 */
function clipsGroup(node: LayerNode): HTMLElement | null {
  const id = Number(node.id);
  const info = ed.editor && Number.isFinite(id) ? ed.editor.getModelInfo(id) : null;
  if (!info || !info.animations.length) return null;
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-fx ed-clips";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.clips");
  group.appendChild(h);
  group.appendChild(note(et("cl.note")));
  const editable = !!ed.overlay && !host.isLocked(node.id);
  const clips = info.animations;
  const layerName = host.nodeName(node.id);
  const metaEdit = (c: (typeof clips)[number], field: string, meta: Partial<MdlClipInit>) =>
    void commitMdlEdit(node.id, et("log.clipEdited", { layer: layerName, clip: c.name || `#${c.id}`, field: et(field) }), "clip", "cl", (b) =>
      setMdlClipMeta(b, c.id, meta),
    );
  clips.forEach((c, ci) => {
    const label = c.name || `#${c.id}`;
    const item = document.createElement("div");
    item.className = "ed-fx-item";
    item.dataset.clipId = String(c.id);
    // task-12 ②：片段拖拽排序（数据层 renderer/src/editor/mdl-edit.ts:333 moveMdlClip）。
    // 数据层拒绝「跨 0 号位」（0 号是引擎的姿势参考）与 from === to，所以只有 ≥3 个片段才存在合法拖动：
    // 2 个片段时唯一可能的移动必然涉及 0 号 ⇒ 整体禁用拖拽并把原因写在行 title 与分组 note 里（不许静默）。
    const rowDraggable = clips.some((_, j) => clipDragAllowed(clips.length, ci, j));
    item.draggable = editable && rowDraggable;
    item.title = rowDraggable ? et("cl.drag") : et("cl.moveSingle");
    item.addEventListener("dragstart", (e) => {
      clipDrag = { layer: node.id, index: ci };
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(ci));
      }
      item.style.opacity = "0.5";
    });
    item.addEventListener("dragend", () => {
      item.style.opacity = "";
      clipDrag = null;
    });
    item.addEventListener("dragover", (e) => {
      if (!clipDrag || clipDrag.layer !== node.id || clipDrag.index === ci) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    });
    item.addEventListener("drop", (e) => {
      e.preventDefault();
      const from = clipDrag && clipDrag.layer === node.id ? clipDrag.index : -1;
      clipDrag = null;
      if (from < 0 || from === ci) return;
      // 跨 0 号位（把别人挪成姿势参考）/ 2 个片段的模型：数据层会拒绝，这里先给原因再不动文档（不许静默）。
      if (!clipDragAllowed(clips.length, from, ci)) return void host.log(et(ci === 0 ? "cl.moveFirst" : "cl.moveSingle"), "warn");
      const moved = `${c.name || `#${c.id}`} → ${ci + 1}`;
      void commitMdlEdit(node.id, et("log.clipMoved", { layer: layerName, clip: moved }), "clip", "cl", (b) => moveMdlClip(b, from, ci));
    });
    const head = document.createElement("div");
    head.className = "ed-fx-head";
    const name = document.createElement("input");
    name.type = "text";
    name.className = "ed-fx-name ed-cl-name";
    name.value = c.name;
    name.maxLength = 64;
    name.disabled = !editable;
    name.addEventListener("change", () => {
      const v = name.value.trim();
      if (!v || v === c.name) return void (name.value = c.name);
      metaEdit(c, "cl.name", { name: v });
    });
    const icon = (cls: string, text: string, title: string, onClick: () => void, disabled = false) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `ed-icon ${cls}`;
      b.textContent = text;
      b.title = title;
      b.disabled = !editable || disabled;
      b.onclick = onClick;
      return b;
    };
    head.append(
      name,
      icon("ed-cl-dup", "⧉", et("cl.dup"), () => {
        const init = { name: nextClipName(clips, `${c.name || "clip"} copy`.slice(0, 64)), mode: c.mode, fps: c.fps, frameCount: c.frameCount };
        void commitMdlEdit(node.id, et("log.clipAdded", { layer: layerName, clip: init.name }), "clip", "cl", (b) => addMdlClip(b, init, "copy", c.id)?.bytes ?? null);
      }),
      icon("ed-cl-del", "✕", ci === 0 ? et("cl.delFirst") : et("fx.del"), () => {
        void commitMdlEdit(node.id, et("log.clipRemoved", { layer: layerName, clip: label }), "clip", "cl", (b) => removeMdlClip(b, c.id), (o) => {
          dropAnimLayersOfClip(o, c.id);
        });
      }, ci === 0),
    );
    item.appendChild(head);
    const form = document.createElement("div");
    form.className = "ed-fx-params";
    const row = (key: string, el: HTMLElement) => {
      const l = document.createElement("label");
      l.textContent = et(key);
      const box = document.createElement("div");
      box.className = "ed-fx-param";
      box.appendChild(el);
      form.append(l, box);
    };
    const mode = document.createElement("select");
    mode.className = "ed-cl-mode";
    for (const m of CLIP_MODES) {
      const o = document.createElement("option");
      o.value = m;
      o.textContent = et(`cl.mode.${m}`);
      mode.appendChild(o);
    }
    if (!(CLIP_MODES as readonly string[]).includes(c.mode)) {
      const o = document.createElement("option");
      o.value = c.mode;
      o.textContent = c.mode;
      mode.appendChild(o);
    }
    mode.value = c.mode;
    mode.disabled = !editable;
    mode.addEventListener("change", () => metaEdit(c, "cl.mode", { mode: mode.value }));
    row("cl.mode", mode);
    const num = (cls: string, value: number, step: string, min: string, onChange: (v: number) => void) => {
      const inp = document.createElement("input");
      inp.type = "number";
      inp.className = cls;
      inp.step = step;
      inp.min = min;
      inp.value = fmtNum(value);
      inp.disabled = !editable;
      inp.addEventListener("change", () => {
        const v = Number(inp.value);
        if (!Number.isFinite(v) || v === value) return void (inp.value = fmtNum(value));
        onChange(v);
      });
      return inp;
    };
    row("cl.fps", num("ed-cl-fps", c.fps, "1", "1", (v) => metaEdit(c, "cl.fps", { fps: v })));
    row("cl.frames", num("ed-cl-frames", c.frameCount, "1", "1", (v) => metaEdit(c, "cl.frames", { frameCount: Math.round(v) })));
    // ↓ task-13 ①：事件时间轴（W18b）—— 与下面 textarea 同一条数据通道（setMdlClipEvents）
    const track = document.createElement("div");
    track.className = "ed-cl-track";
    track.setAttribute("data-clip-events", String(c.id));
    const cap = document.createElement("div");
    cap.className = "ed-cl-track-cap";
    cap.textContent = et("cl.eventsTrack", { n: c.frameCount });
    const rail = document.createElement("div");
    rail.className = "ed-cl-rail";
    /** 轨道内像素 x → 帧号（宽度 0（面板隐藏）时退回 0，不产生 NaN） */
    const frameAtX = (x: number): number => {
      const rect = rail.getBoundingClientRect();
      return clipEventFrameAt(rect.width > 0 ? (x - rect.left) / rect.width : 0, c.frameCount);
    };
    for (const t of clipEventTicks(c.frameCount)) {
      const tick = document.createElement("i");
      tick.className = "ed-cl-tick";
      tick.style.left = `${(clipEventPos(t, c.frameCount) * 100).toFixed(4)}%`;
      tick.title = String(t);
      rail.appendChild(tick);
    }
    if (!c.events.length) {
      const empty = document.createElement("span");
      empty.className = "ed-cl-empty";
      empty.textContent = et("cl.eventsEmpty");
      rail.appendChild(empty);
    }
    c.events.forEach((e, ei) => {
      const mk = document.createElement("span");
      mk.className = "ed-cl-ev";
      mk.setAttribute("data-ev-index", String(ei));
      mk.style.left = `${(clipEventPos(e.frame, c.frameCount) * 100).toFixed(4)}%`;
      mk.textContent = String(e.frame);
      mk.title = `${e.frame} ${e.name}`;
      mk.tabIndex = editable ? 0 : -1;
      /** 松手才算一次编辑：pointermove 只挪视觉，pointerup 才走 commitMdlEdit（一条动作 = 一步 ⌘Z） */
      const settle = (uv: PointerEvent): void => {
        mk.onpointermove = null;
        mk.onpointerup = null;
        track.classList.remove("is-dragging");
        const next = clipEventDrag(c.events, ei, frameAtX(uv.clientX), c.frameCount);
        if (!next) {
          mk.style.left = `${(clipEventPos(e.frame, c.frameCount) * 100).toFixed(4)}%`;
          mk.textContent = String(e.frame);
          return;
        }
        void commitMdlEdit(node.id, et("log.clipEdited", { layer: layerName, clip: label, field: et("cl.events") }), "clip", "cl", (b) => setMdlClipEvents(b, c.id, next));
      };
      mk.onpointerdown = (pe) => {
        if (!editable) return;
        pe.preventDefault();
        mk.setPointerCapture(pe.pointerId);
        track.classList.add("is-dragging");
        mk.onpointermove = (mv) => {
          const f = frameAtX(mv.clientX);
          mk.style.left = `${(clipEventPos(f, c.frameCount) * 100).toFixed(4)}%`;
          mk.textContent = String(f);
        };
        mk.onpointerup = settle;
      };
      rail.appendChild(mk);
    });
    rail.onpointerdown = (pe) => {
      if (!editable) return;
      if (pe.target !== rail) return; // 标记自己的按下不当作「新增事件」
      const f = frameAtX(pe.clientX);
      const next = clipEventAdd(c.events, f, et("cl.eventDefault"), c.frameCount);
      void commitMdlEdit(node.id, et("log.clipEventAdded", { layer: layerName, clip: label, frame: f }), "clip", "cl", (b) => setMdlClipEvents(b, c.id, next));
    };
    if (!editable) {
      track.classList.add("is-locked");
      track.title = et("cl.eventsLocked");
    }
    track.append(cap, rail);
    form.appendChild(track);
    // ↑ task-13 ①：事件时间轴结束
    const ev = document.createElement("textarea");
    ev.className = "ed-cl-events";
    ev.rows = Math.min(6, Math.max(2, c.events.length + 1));
    ev.placeholder = et("cl.eventsHint");
    ev.value = formatEventsText(c.events);
    ev.disabled = !editable;
    ev.addEventListener("change", () => {
      const list = parseEventsText(ev.value);
      if (!list) {
        host.log(et("cl.fail.events"), "warn");
        ev.value = formatEventsText(c.events);
        return;
      }
      if (formatEventsText(list) === formatEventsText(c.events)) return;
      void commitMdlEdit(node.id, et("log.clipEdited", { layer: layerName, clip: label, field: et("cl.events") }), "clip", "cl", (b) => setMdlClipEvents(b, c.id, list));
    });
    row("cl.events", ev);
    item.appendChild(form);
    group.appendChild(item);
  });
  if (clips.length < 3) group.appendChild(note(et("cl.moveSingle")));
  const add = document.createElement("button");
  add.type = "button";
  add.className = "ed-btn ed-cl-add";
  add.textContent = et("cl.add");
  add.disabled = !editable;
  add.onclick = () => {
    const c0 = clips[0];
    const init = { name: nextClipName(clips, et("cl.defaultName")), mode: "loop", fps: c0.fps, frameCount: c0.frameCount };
    // task-12 ①：新建片段同时挂一条动画层。时序事实（editor/main.ts:6400/6410）：commitMdlEdit 的
    // edit()（产出新 .mdl 字节）先跑、mutate() 后跑且只在新文档副本上生效 ⇒ 新片段 id 只能在 edit 里拿到，
    // 再经闭包交给 mutate。层表判定与 editor/model.ts:476 addClipWithLayer 一致（`!listOf(o)?.length`
    // 等价 getAnimLayers(o).length === 0）；挂上的层 visible:false =「未启用」，见 al.off 标注 + 一键启用。
    // 没有层表就不能挂：引擎 render/mdl-skin.js:293 `hadExplicitLayers = Array.isArray(animLayers) && animLayers.length > 0`
    // 与 :314 `if (layers.length === 0 && !hadExplicitLayers)` 的 animations[0] 回退 —— 一旦写了层表，回退就没了。
    let addedClipId: number | null = null;
    void commitMdlEdit(node.id, et("log.clipAdded", { layer: layerName, clip: init.name }), "clip", "cl", (b) => {
      const r = addMdlClip(b, init, "rest", c0.id);
      addedClipId = r?.id ?? null;
      return r?.bytes ?? null;
    }, (o) => {
      if (addedClipId === null) return;
      if (!getAnimLayers(o).length) return void host.log(et("cl.noLayerTable", { clip: init.name }), "warn");
      if (!ed.doc) return;
      const idx = addAnimLayer(ed.doc, o, addedClipId, init.name);
      if (idx !== null) setAnimLayerField(o, idx, "visible", false);
    });
  };
  group.appendChild(add);
  return group;
}

const flatNodes = (roots: LayerNode[]): LayerNode[] => roots.flatMap((n) => [n, ...flatNodes(n.children)]);

/** 「挂到模型」（W14）：选模型层 + 附着点 → 绑定；已挂时可解绑。都是结构编辑（重挂），当前时刻画面不变 */
function attachGroup(node: LayerNode): HTMLElement | null {
  if (!ed.doc || !ed.editor) return null;
  const subtree = new Set(flatNodes([node]).map((n) => String(n.id)));
  const models = flatNodes(ed.doc.roots)
    .filter((n) => n.modelForm && !subtree.has(String(n.id)))
    .map((n) => ({ node: n, points: ed.editor!.getAttachmentPoints(Number(n.id)) ?? [] }))
    .filter((m) => m.points.length);
  const cur = attachmentOf(node.obj);
  if (!models.length && !cur) return null;
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-attach";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.attach");
  group.appendChild(h);
  const editable = !!ed.overlay && !host.isLocked(node.id);
  const parentId = node.obj.parent;
  if (cur) group.appendChild(note(et("att.current", { model: host.nodeName(parentId as number | string), name: cur })));
  if (!ed.attachPick || ed.attachPick.layer !== node.id || !models.some((m) => same(m.node.id, ed.attachPick!.model))) {
    const m0 = models.find((m) => same(m.node.id, parentId)) ?? models[0];
    ed.attachPick = m0 ? { layer: node.id, model: m0.node.id, name: cur && same(m0.node.id, parentId) ? cur : m0.points[0].name } : null;
  }
  const pick = ed.attachPick;
  const form = document.createElement("div");
  form.className = "ed-fx-params";
  const row = (key: string, el: HTMLElement) => {
    const l = document.createElement("label");
    l.textContent = et(key);
    form.append(l, el);
  };
  if (pick) {
    const modelSel = document.createElement("select");
    modelSel.className = "ed-att-model";
    modelSel.disabled = !editable;
    for (const m of models) {
      const o = document.createElement("option");
      o.value = String(m.node.id);
      o.textContent = `${m.node.name || `#${m.node.id}`} (${m.points.length})`;
      modelSel.appendChild(o);
    }
    modelSel.value = String(pick.model);
    modelSel.addEventListener("change", () => {
      const m = models.find((x) => String(x.node.id) === modelSel.value);
      if (m) ed.attachPick = { layer: node.id, model: m.node.id, name: m.points[0].name };
      host.renderInspector();
    });
    row("att.model", modelSel);
    const ptSel = document.createElement("select");
    ptSel.className = "ed-att-point";
    ptSel.disabled = !editable;
    for (const p of models.find((m) => same(m.node.id, pick.model))?.points ?? []) {
      const o = document.createElement("option");
      o.value = p.name;
      o.textContent = p.name;
      ptSel.appendChild(o);
    }
    ptSel.value = pick.name;
    ptSel.addEventListener("change", () => {
      ed.attachPick = { ...pick, name: ptSel.value };
    });
    row("att.point", ptSel);
  }
  group.appendChild(form);
  const btns = document.createElement("div");
  btns.className = "ed-att-btns";
  const mk = (cls: string, key: string, onClick: () => void, disabled: boolean) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `ed-btn ${cls}`;
    b.textContent = et(key);
    b.disabled = !editable || disabled;
    b.onclick = onClick;
    btns.appendChild(b);
  };
  const report = (r: AttachResult) => {
    if (r !== "ok" && r !== "noop") host.log(et(`att.fail.${r}`), "warn");
    return r === "ok";
  };
  mk("ed-att-bind", "att.bind", () => {
    const p = ed.attachPick;
    if (!p) return;
    host.structEdit(et("log.attached", { layer: host.nodeName(node.id), model: host.nodeName(p.model), name: p.name }), (d) =>
      report(attachToModel(d, node.id, p.model, p.name, attachOffsetOf)) ? node.id : undefined,
    );
  }, !pick);
  mk("ed-att-unbind", "att.unbind", () => {
    host.structEdit(et("log.detached", { layer: host.nodeName(node.id) }), (d) => (report(detachFromModel(d, node.id, attachOffsetOf)) ? node.id : undefined));
  }, !cur);
  group.appendChild(btns);
  return group;
}

function boneViewportCorners(layer: number | string): boolean {
  const o = ed.editor?.getLayerOutline(Number(layer));
  return !!o?.corners && o.corners.length === 4;
}

export const modelApi: ModelModule = {
  modelGroup, animLayersGroup, animLayerEdit, endAnimSolo, modelTexGroup, modelTexFile,
  boneGroup, dropBonePick, clipsGroup, attachGroup, boneViewportCorners, commitMdlEdit, applyBoneEdit,
};

export { modelGroup, animLayersGroup, animLayerEdit, endAnimSolo, modelTexGroup, modelTexFile, boneGroup, dropBonePick, clipsGroup, attachGroup, boneViewportCorners, commitMdlEdit, applyBoneEdit };
registerHost({
  modelGroup, animLayersGroup, animLayerEdit, endAnimSolo, modelTexGroup, modelTexFile,
  boneGroup, dropBonePick, clipsGroup, attachGroup, boneViewportCorners, commitMdlEdit, applyBoneEdit,
});
