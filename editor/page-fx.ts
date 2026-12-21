/**
 * editor/page-fx —— 效果与粒子参数（效果库 / 内联效果结构编辑 / 粒子参数表单 / 容器与滤镜组）。
 */

import { tr } from "./ui/studio";
import { getLang } from "../bench/i18n";
import { et, hasText } from "./i18n";
import { addEffect, addEffectRef, clearPassCombo, effectById, effectCatalog, effectFileOf, effectFiles, effectNote, effectParamBinding, effectViews, encodeValue, externalValues, groupEffectsByCategory, inlinePassViews, inspectEffectPasses, mergedCombos, moveEffect, referencedEffects, removeEffect, setEffectParam, setInlineParam, setEffectVisible, setPassCombo, unbindEffectParam, type EffectDef, type EffectParam, type EffectPassSeed, type EffectValue, type EffectView, type InlinePassParams, type InlinePassView, type PassCombos } from "./effects";
import { applyDocSync, bindsOf, fboNamesOf, isStructEditable, materialCandidates, materialOfPass, parseEffectDoc, passesOf, planBind, planMaterial, planPassAdd, planPassMove, planPassRemove, planTarget, type FxIo, type FxOutcome, type FxPlan } from "./effects-struct";
import { textOf } from "./core";
import { layerKindInfo } from "./layer-kinds";
import { schemaForm } from "./ui/schema-form";
import { parseParticleFile, particleComponentViews, particleFormParam, particleFormValue, particleTextValue, particleTopExtraKeys, particleTopViews, serializeParticleFile, setParticleField, type ParticleBox, type ParticleFieldView } from "./particle-params";
import { hasPassthrough, isContainerObject, isFullscreenPostObject, layerSizeOf, setLayerSize, setPassthrough, solidRenders, TRANSPARENT_LAYER_MAX } from "./container";
import { findNode, type LayerNode } from "./doc";
import { fileCommand } from "./history";
import { ed, edits, host, note, registerHost, type FxModule } from "./page-context";

const canHaveEffects = (n: LayerNode) => layerKindInfo(n.kind)?.canHaveEffects === true;

/** 效果名：内置走词典 fx.<id>，插件效果用自带 title */
const fxTitle = (d: EffectDef) => (d.title !== undefined ? textOf(d.title, getLang(), d.id) : hasText(`fx.${d.id}`) ? et(`fx.${d.id}`) : d.id);
const fxLabel = (v: Pick<EffectView, "def" | "name">) => (v.def ? fxTitle(v.def) : v.name);
const fxParamLabel = (p: EffectParam) => (p.label !== undefined ? textOf(p.label, getLang(), p.key) : hasText(`fxp.${p.key}`) ? et(`fxp.${p.key}`) : p.key);

// ---------- 效果库浏览器（M6 A11）：宿主**只读**枚举本机壁纸库的效果目录 ----------
//
// 合规边界（计划 §6 决策 5 = (a)）：库内效果文件**留在库里**，工程只写
// `objects[i].effects[]` 里的一条引用（`file: "effects/<目录名>/effect.json"`）；
// 参数值与 `combos` 内联进 scene.json。**不复制** effect.json / 材质 / 贴图进工程，
// 也不写回库。已知代价：引用库内效果的工程换机打开会缺效果（界面里明说）。
// 打包进 `scene.pkg` 的效果宿主不解包，只在统计里报数。

/** 宿主 `GET /api/fx-library` 的返回形状（见 host/wallpaper-host.ts 的 scanEffectLibrary） */
type FxLibraryEffect = {
  id: string;
  dir: string;
  file: string;
  itemId: string;
  items: string[];
  meta: {
    name?: string | null;
    group?: string | null;
    description?: string | null;
    preview?: string | null;
    editable?: unknown;
    fbos?: unknown[];
  };
  passes: Array<{
    index: number;
    material: string | null;
    target: string | null;
    bind: unknown[];
    shader: string | null;
    combos: PassCombos | null;
    textures: unknown[];
    uniforms: string[];
  }>;
  files: Record<string, string>;
  missing: string[];
  notes: string[];
};
type FxLibraryReport = {
  dir: string;
  readOnly: boolean;
  copy: boolean;
  note: string;
  effects: FxLibraryEffect[];
  errors: string[];
  stats: { items: number; effectDirs: number; packagedSkipped: number; files: number };
};

/** null = 还没问过；"loading"/"error" 是过程态；对象是宿主给的枚举结果 */
let fxLibrary: FxLibraryReport | "loading" | "error" | null = null;
let fxLibraryError = "";
/** 库内文件相对路径 → 文本（只读缓存，供 M1 参数面板解析 uniform 注释）；**不进叠加层** */
const fxLibraryFiles = new Map<string, string>();
/** 浏览器里展开的效果目录名（会话状态，不落盘） */
const fxLibraryOpen = new Set<string>();

/** 按需拉一次枚举（结果常驻；失败给出明确报错，不静默） */
function loadFxLibrary(): void {
  if (fxLibrary !== null) return;
  fxLibrary = "loading";
  const target = ed.doc;
  void fetch("/api/fx-library")
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((data: FxLibraryReport) => {
      fxLibrary = data;
      for (const e of data.effects ?? []) {
        for (const [name, text] of Object.entries(e.files ?? {})) if (!fxLibraryFiles.has(name)) fxLibraryFiles.set(name, text);
      }
    })
    .catch((e: unknown) => {
      fxLibrary = "error";
      fxLibraryError = e instanceof Error ? e.message : String(e);
    })
    .then(() => {
      if (ed.doc === target) host.renderInspector();
    });
}

/**
 * 把库内效果加进当前图层：只写 scene.json 的引用（`addEffectRef`），参数取 shader
 * 注释声明的缺省值，`combos` 取材质声明的默认档 —— 全程不碰 `overlay`。
 */
function addLibraryEffectTo(n: LayerNode, e: FxLibraryEffect): void {
  const ps = inlinePassesOf(e.file);
  const passCount = Math.max(1, e.passes.length);
  const seeds: EffectPassSeed[] = Array.from({ length: passCount }, (_, i) => {
    const decl = ps?.[i];
    const values: Record<string, unknown> = {};
    for (const p of decl?.params ?? []) values[p.key] = encodeValue(p, p.default as EffectValue);
    const combos = mergedCombos(e.passes[i]?.combos ?? decl?.combos, null);
    return { constantshadervalues: values, combos };
  });
  const label = e.meta.name ?? e.dir;
  const ok = objEditOk(et("log.fxLibAdded", { name: label, layer: host.nodeName(n.id) }), n.id, (o) => addEffectRef(o, e.file, e.dir, seeds) !== null);
  if (!ok) host.log(et("log.fxFailed", { name: label, msg: et("fx.libBadFile") }), "error");
}

/** 提交一条 pass 的 combos（编译期分支）：文档侧就地改值进撤销栈，引擎侧复用热更通道补画一帧 */
function commitInlineCombo(
  layerId: string | number,
  view: { effect: number; pass: number; effectName: string },
  key: string,
  next: number | null,
): void {
  host.structEdit(
    et("log.fxCombo", { name: view.effectName, param: key }),
    (d) => {
      const n = findNode(d.roots, layerId);
      if (!n) return undefined;
      const ok = next === null ? clearPassCombo(n.obj, view.effect, view.pass, key) : setPassCombo(n.obj, view.effect, view.pass, key, next);
      return ok ? n.id : undefined;
    },
    undefined,
    true,
  );
}

/**
 * `fx` 分组里的「效果库（本机壁纸库）」分区：枚举 + 只读预览（参数 / 贴图槽 / combos）+ 写引用。
 * 来源标注：`data-fx-source` = `project`（当前工程已有这个效果文件）或 `library`（只在库里）。
 */
function fxLibrarySection(node: LayerNode, editable: boolean): HTMLElement {
  const box = document.createElement("div");
  box.className = "ed-fx-lib";
  box.dataset.fxLib = String(node.id);
  const title = document.createElement("div");
  title.className = "ed-insp-title ed-fx-lib-title";
  title.textContent = et("fx.libTitle");
  box.appendChild(title);
  box.appendChild(note(et("fx.libHint")));
  loadFxLibrary();
  if (fxLibrary === null || fxLibrary === "loading") {
    box.appendChild(note(et("fx.libLoading")));
    return box;
  }
  if (fxLibrary === "error") {
    box.appendChild(note(et("fx.libError", { msg: fxLibraryError })));
    return box;
  }
  const list = fxLibrary.effects ?? [];
  // 枚举失败（库目录不存在 / effect.json 坏掉）时明确报错；部分坏掉时既报错也列出好的那些
  if (fxLibrary.errors?.length) box.appendChild(note(et("fx.libError", { msg: fxLibrary.errors.join("；") })));
  if (!list.length) {
    box.appendChild(note(et("fx.libEmpty", { dir: fxLibrary.dir })));
    return box;
  }
  const inProject = referencedEffects(ed.doc);
  const stats = document.createElement("div");
  stats.className = "ed-note ed-fx-lib-stats";
  stats.dataset.fxLibStats = String(list.length);
  stats.textContent =
    et("fx.libStats", { n: String(list.length), items: String(fxLibrary.stats?.items ?? 0) }) +
    (fxLibrary.stats?.packagedSkipped ? ` ${et("fx.libPackaged", { n: String(fxLibrary.stats.packagedSkipped) })}` : "");
  box.appendChild(stats);
  for (const e of list) {
    const det = document.createElement("details");
    det.className = "ed-fx-lib-item";
    det.dataset.fxLibDir = e.dir;
    det.dataset.fxSource = inProject.has(e.file) ? "project" : "library";
    det.open = fxLibraryOpen.has(e.dir);
    det.addEventListener("toggle", () => {
      if (det.open) fxLibraryOpen.add(e.dir);
      else fxLibraryOpen.delete(e.dir);
    });
    const sum = document.createElement("summary");
    sum.className = "ed-fx-lib-head";
    const nm = document.createElement("span");
    nm.className = "ed-fx-lib-name";
    nm.textContent = `${e.meta.name ?? e.dir}（${e.items.join(" / ")}）`;
    nm.title = e.file;
    const badge = document.createElement("span");
    badge.className = "ed-fx-lib-badge";
    badge.dataset.fxLibBadge = inProject.has(e.file) ? "project" : "library";
    badge.textContent = inProject.has(e.file) ? et("fx.libInProject") : et("fx.libLibraryOnly");
    sum.append(nm, badge);
    det.appendChild(sum);
    const body = document.createElement("div");
    body.className = "ed-fx-lib-body";
    if (e.meta.description) {
      const d = document.createElement("div");
      d.className = "ed-note ed-fx-lib-desc";
      d.textContent = String(e.meta.description).split("\n")[0];
      body.appendChild(d);
    }
    // 只读预览：pass → shader / 编译期分支 / 贴图槽；参数表由 M1 的 inspect 路径解析后列出
    loadExternalParams(e.file);
    const decl = inlinePassesOf(e.file);
    const perPass = Math.max(1, e.passes.length);
    for (let i = 0; i < perPass; i++) {
      const p = e.passes[i];
      const row = document.createElement("div");
      row.className = "ed-fx-lib-pass";
      row.dataset.fxLibPass = String(i);
      const head = document.createElement("div");
      head.className = "ed-fx-lib-pass-head";
      head.textContent = `${et("fx.inlinePass")} ${i}：${p?.shader ?? "—"}`;
      row.appendChild(head);
      const declared = { ...(p?.combos ?? decl?.[i]?.combos ?? {}) };
      if (Object.keys(declared).length) {
        const cb = document.createElement("div");
        cb.className = "ed-fx-lib-combos";
        cb.dataset.fxLibCombos = String(i);
        cb.textContent = `${et("fx.libCombos")}：${comboSummary(declared)}`;
        row.appendChild(cb);
      }
      const params = decl?.[i]?.params ?? [];
      if (params.length) {
        const pl = document.createElement("div");
        pl.className = "ed-fx-lib-params";
        pl.textContent = `${et("fx.libParams")}：${params.map((q) => `${q.key}=${JSON.stringify(q.default)}`).join("、")}`;
        row.appendChild(pl);
      } else {
        row.appendChild(note(decl ? et("fx.inlineNoParams") : et("fx.inlineLoading")));
      }
      if (p?.textures?.length) {
        const tx = document.createElement("div");
        tx.className = "ed-fx-lib-textures";
        tx.textContent = `${et("fx.inlineTextures")}：${p.textures.filter((t) => typeof t === "string" && t).join("、") || "—"}`;
        row.appendChild(tx);
      }
      body.appendChild(row);
    }
    if (e.missing?.length) {
      const m = document.createElement("div");
      m.className = "ed-note ed-fx-lib-missing";
      m.textContent = `${et("fx.libMissing")}：${e.missing.join("、")}`;
      body.appendChild(m);
    }
    for (const nt of e.notes ?? []) body.appendChild(note(nt));
    const add = document.createElement("button");
    add.type = "button";
    add.className = "ed-btn ed-fx-lib-add";
    add.dataset.fxLibAdd = e.dir;
    add.textContent = et("fx.libAdd");
    add.disabled = !editable;
    add.onclick = () => addLibraryEffectTo(node, e);
    body.appendChild(add);
    det.appendChild(body);
    box.appendChild(det);
  }
  return box;
}

/** combos 显示成 `KEY=档 （默认 档）` 一行 */
function comboSummary(declared: PassCombos): string {
  return Object.entries(declared)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join("、");
}

/** 外来效果（不在注册表里的 WE 效果）从 shader 的 uniform 注释还原出的参数表；按文件缓存，读完重画检视器 */
const externalParams = new Map<string, EffectParam[] | "loading">();
/**
 * 同一份解析结果的**按 pass 形状**（作品自带效果的折叠面板要用）。
 * 只解析一次：两个缓存由同一次 `inspectEffectPasses` 填。
 */
const externalPasses = new Map<string, InlinePassParams[] | "loading">();

/**
 * 「按工程内相对路径做键、内容从叠加层字节派生」的缓存代次 + 整体作废。
 *
 * 为什么换工程必须整体作废：这些 Map 的键是**工程内相对路径**（`effects/<dir>/effect.json`、
 * `materials/...`、`particles/**.json`），换了叠加层以后同一路径指向的是**另一个文件**；而每只
 * 缓存都是「命中就不再重读」（`loadExternalParams` 第一句 `if (externalPasses.has(file)) return;`、
 * `loadParticleFile` 的 `particleFiles.has(path)`、`loadFxText` 的 `fxTextWait.get(name)`），
 * 且 `particleFiles.set(path, null)` / `fxTexts.set(name, null)` 还把「读不到」记成终态。
 * 编辑器自造效果又用**确定性目录名**（`effects/wwgl_tint/effect.json`）⇒ 先在工程 A 里把该路径
 * 读成 1 个 pass、再开工程 B（同一内置效果）⇒ B 的面板声明表仍来自 A，而且永不自愈：B 点「加 pass」
 * 之后新 pass 的参数格永远不出现（真机终轮 AR 段就是这么中断的：DOM 现场
 * `{"passes":["0:0[params:2,struct:5]","0:1[params:0,struct:5]"],"locked":0,"insp":null}`，
 * 等了 30000ms 仍没有「pass 1 的参数行 color」）。
 *
 * 为什么只在**工程切换的唯一边界**（`openWith` 换 overlay/doc 那处）清、不在渲染路径清：
 * 这些 Map 是面板渲染时**同步**问的（`inlinePassesOf` / `externalParamsOf` / `particleFiles` /
 * `fxTexts`），渲染路径里清会让参数表与结构控件每帧回到「读取中」而闪烁；而这里的调用者
 * `forgetFxFile()` 只在真的换了某个文件字节时按文件作废（结构编辑 / 撤销）。
 */
let derivedCacheGen = 0;
function forgetDerivedOverlayCaches(): void {
  derivedCacheGen++;
  externalParams.clear();
  externalPasses.clear();
  fxTexts.clear();
  fxTextWait.clear();
  particleFiles.clear();
  particleFileText.clear();
  particlePending.clear();
}
/** effect.json 路径 → 参数表（loading / 空数组都是「已问过」） */
const externalParamsOfCached = (file: string): EffectParam[] | null => {
  const hit = externalParams.get(file);
  return hit === "loading" || hit === undefined ? null : hit;
};
/** 作品自带效果：effect.json 路径 → 每个 pass 的参数表（未读完时 null，读完重画检视器） */
const inlinePassesOf = (file: string): InlinePassParams[] | null => {
  const hit = externalPasses.get(file);
  return hit === "loading" || hit === undefined ? null : hit;
};
/** 按需读一次 effect.json（材质 → shader 注释），结果同时喂给两条展示路径 */
function loadExternalParams(file: string): void {
  if (externalPasses.has(file)) return;
  const assets = ed.overlay;
  // 库内效果（M6）：文件在壁纸库里，用宿主只读枚举时一并带回的文本；
  // 叠加层里没有它、也**绝不**往叠加层写（写进去 = 把库文件复制进工程）。
  const fromLib = fxLibraryFiles.has(file);
  if (!assets && !fromLib) return;
  externalPasses.set(file, "loading");
  const dec = new TextDecoder();
  const target = ed.doc;
  const gen = derivedCacheGen;
  void inspectEffectPasses(file, async (name) => {
    // **工程自己的字节优先**：叠加层里有这个文件就用它。库文本只是**回落**（文件不在工程里的
    // 库引用效果，M6）——因为「本机壁纸库」是按同一个「工程内相对路径」做键的
    // （宿主 scanEffectLibrary ⇒ `effects/<dir>/effect.json`），库优先时库里的旧文本会顶掉
    // 工程自己的新字节：先在别的工程里把 `effects/wwgl_tint/effect.json` 读成 1 个 pass，再往
    // 本工程加 pass，面板的声明表仍是那份 1 pass 的库文本 ⇒ 新 pass 的参数格永远不出现
    // （真机终轮 AR 段中断现场：`{"passes":["0:0[params:2,struct:5]","0:1[params:0,struct:5]"],…}`）。
    if (assets) {
      const b = await assets.read(name).catch(() => null);
      if (b) return dec.decode(b);
    }
    const lib = fxLibraryFiles.get(name);
    return lib !== undefined ? lib : null;
  })
    .catch(() => [] as InlinePassParams[])
    .then((ps) => {
      // 读的是**上一个工程**的字节（这中间换过叠加层）：丢弃，别把旧工程写进新工程的缓存
      if (gen !== derivedCacheGen) return;
      externalPasses.set(file, ps);
      externalParams.set(file, ps.flatMap((x) => x.params));
      if (ed.doc === target) host.renderInspector();
    });
}
/** 兼容旧调用点：内置效果不在这里，外来效果读完前返回 null（面板显示「读取中」） */
function externalParamsOf(file: string): EffectParam[] | null {
  loadExternalParams(file);
  return externalParamsOfCached(file);
}

// ---------- 粒子文件（M2）：直接读写 particles/**.json ----------
//
// 与上面效果常量的热更同款理由：引擎在挂载时自己 JSON.parse 了一份粒子模型
// （scene-mount 的 `const model = JSON.parse(readText(modelEntry))`），改文档结构到不了它，
// 所以这里把**同一份对象**交给引擎（`editor.setParticleModel`），之后就地改值即当帧生效。
// 粒子文件不在 doc 里，撤销按「文件 + 字节」记账（与视频本体同款，见 history 的 fileCommand）。

/** 粒子文件路径 → 已解析的模型（null = 读不出来 / 不是对象） */
const particleFiles = new Map<string, ParticleBox | null>();
/** 粒子文件路径 → 上次落盘的原文（撤销快照的 before 用它，保证字节口径一致） */
const particleFileText = new Map<string, string>();
/** 正在读的粒子文件（避免同一帧里反复发起读取） */
const particlePending = new Set<string>();
/** 折叠面板的展开态（键 = 分区标识） */
const particleOpen = new Set<string>();

/** 图层对象引用的粒子文件路径 */
function particlePathIn(obj: LayerNode["obj"]): string | null {
  const p = (obj as { particle?: unknown }).particle;
  return typeof p === "string" && p ? p : null;
}

/** 按需读一次粒子文件（读完重画检视器；期间换了文档就丢弃结果） */
function loadParticleFile(path: string): void {
  if (particleFiles.has(path) || particlePending.has(path)) return;
  const assets = ed.overlay;
  if (!assets) return;
  particlePending.add(path);
  const dec = new TextDecoder();
  const target = ed.doc;
  const gen = derivedCacheGen;
  void assets
    .read(path)
    .catch(() => null)
    .then((b) => {
      particlePending.delete(path);
      // 上一个工程的字节：丢弃（换叠加层时已整体作废，这里防的是**读回来的晚了一拍**）
      if (gen !== derivedCacheGen) return;
      if (!b) {
        particleFiles.set(path, null);
      } else {
        const text = dec.decode(b);
        particleFileText.set(path, text);
        particleFiles.set(path, parseParticleFile(text));
      }
      if (ed.doc === target) host.renderInspector();
    });
}

/** 把一份粒子文件字节装回 overlay、刷新内存缓存，并热更引擎（提交 / 撤销 / 重做共用） */
function applyParticleBytes(path: string, bytes: Uint8Array): void {
  ed.overlay?.put(path, bytes, path);
  const text = new TextDecoder().decode(bytes);
  particleFileText.set(path, text);
  const parsed = parseParticleFile(text);
  particleFiles.set(path, parsed);
  // 交给引擎的必须是「我们之后还会就地改的那一份」，否则下一次滑条改的是另一份对象
  if (parsed) void ed.editor?.setParticleModel(path, parsed).catch(() => {});
}

/** 粒子字段标签：字段表带的 label 优先，其次 ptp.<字段>，最后用作者原本的字段名 */
const ptFieldLabel = (v: ParticleFieldView) =>
  v.field.label !== undefined ? et(v.field.label) : hasText(`ptp.${v.field.key}`) ? et(`ptp.${v.field.key}`) : v.field.key;

/** 改粒子文件里的一个字段：落盘 + 热更 + 一步撤销（认不出的键 / 值没变时什么都不做） */
function commitParticleField(node: LayerNode, path: string, view: ParticleFieldView, value: EffectValue | string): void {
  const file = particleFiles.get(path);
  const before = particleFileText.get(path);
  if (!file || before === undefined) return;
  if (!setParticleField(file, view.key, value)) return;
  const bytes = serializeParticleFile(file);
  const after = new TextDecoder().decode(bytes);
  if (after === before) return;
  const enc = new TextEncoder();
  const cmd = fileCommand(et("pt.fileEdited", { layer: host.nodeName(node.id), field: ptFieldLabel(view) }), { path, bytes: enc.encode(before) }, { path, bytes });
  if (cmd) edits.push(cmd);
  host.markDirty();
  applyParticleBytes(path, bytes);
  host.renderInspector();
  host.renderStatus();
}

/** 折叠面板（复用作品自带效果那套 .ed-inline-pass 样式，不新增 CSS） */
function particleDetails(title: string, key: string): { el: HTMLDetailsElement; body: HTMLElement } {
  const det = document.createElement("details");
  det.className = "ed-inline-pass";
  det.open = particleOpen.has(key);
  const sum = document.createElement("summary");
  sum.className = "ed-inline-pass-head";
  sum.textContent = title;
  det.appendChild(sum);
  const body = document.createElement("div");
  body.className = "ed-inline-pass-body";
  det.appendChild(body);
  det.addEventListener("toggle", () => {
    if (det.open) particleOpen.add(key);
    else particleOpen.delete(key);
  });
  return { el: det, body };
}

/** 只读列出未识别的键（原样保留，不给控件） */
function particleUnknownLine(label: string, keys: readonly string[]): HTMLElement {
  const el = document.createElement("div");
  el.className = "ed-inline-unknown";
  el.textContent = `${label}：${keys.join("、")}`;
  return el;
}

/** 一组粒子字段的表单：数值 / 向量 / 布尔走 schema-form，枚举与文本自己搓控件 */
function particleFieldForm(
  views: readonly ParticleFieldView[],
  editable: boolean,
  commit: (v: ParticleFieldView, value: EffectValue | string) => void,
): HTMLElement {
  const simple = views.filter((v) => v.field.type !== "enum" && v.field.type !== "string");
  const byKey = new Map(views.map((v) => [v.key, v]));
  const params: EffectParam[] = [];
  const values: Record<string, EffectValue | undefined> = {};
  for (const v of simple) {
    const p = particleFormParam(v);
    if (!p) continue;
    params.push(p);
    values[v.key] = particleFormValue(v);
  }
  const form = schemaForm({
    params,
    values,
    label: (p) => {
      const v = byKey.get(p.key);
      return v ? ptFieldLabel(v) : p.key;
    },
    disabled: !editable,
    commit: (k, next) => {
      const v = byKey.get(k);
      if (v) commit(v, next);
    },
  });
  for (const v of views) {
    if (v.field.type !== "enum" && v.field.type !== "string") continue;
    const row = document.createElement("label");
    row.className = "ed-fx-param";
    row.dataset.ptField = v.key;
    const name = document.createElement("span");
    name.textContent = ptFieldLabel(v);
    row.appendChild(name);
    if (v.field.type === "enum") {
      const sel = document.createElement("select");
      sel.className = "ed-val";
      for (const opt of v.field.options ?? []) {
        const o = document.createElement("option");
        o.value = opt;
        o.textContent = opt === "" ? "—" : opt;
        sel.appendChild(o);
      }
      sel.value = particleTextValue(v);
      sel.disabled = !editable;
      sel.addEventListener("change", () => commit(v, sel.value));
      row.appendChild(sel);
    } else {
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "ed-val";
      inp.value = particleTextValue(v);
      inp.disabled = !editable;
      inp.addEventListener("change", () => commit(v, inp.value));
      row.appendChild(inp);
    }
    form.appendChild(row);
  }
  return form;
}

/** 粒子文件的参数分区：文件级字段 + 五族组件 + 未识别键（只读） */
function particleFileSection(node: LayerNode, editable: boolean): HTMLElement {
  const box = document.createElement("div");
  box.className = "ed-inline-fx";
  box.dataset.particleFile = String(node.id);
  const head = document.createElement("div");
  head.className = "ed-insp-title";
  head.textContent = et("pt.fileTitle");
  box.appendChild(head);

  const path = particlePathIn(node.obj);
  if (!path) {
    box.appendChild(note(et("pt.fileMissing")));
    return box;
  }
  loadParticleFile(path);
  const file = particleFiles.get(path);
  if (file === undefined) {
    box.appendChild(note(et("pt.fileLoading")));
    return box;
  }
  if (file === null) {
    box.appendChild(note(et("pt.fileMissing")));
    return box;
  }
  box.appendChild(note(et("pt.fileHint")));
  const commit = (v: ParticleFieldView, value: EffectValue | string) => commitParticleField(node, path, v, value);

  const top = particleTopViews(file);
  const comps = particleComponentViews(file);
  if (!top.length && !comps.length) {
    box.appendChild(note(et("pt.fileEmpty")));
    return box;
  }
  if (top.length) {
    const det = particleDetails(et("pt.fileTop"), `${path}#top`);
    det.body.appendChild(particleFieldForm(top, editable, commit));
    box.appendChild(det.el);
  }
  for (const c of comps) {
    const groupLabel = hasText(`ptg.${c.group}`) ? et(`ptg.${c.group}`) : c.group;
    const det = particleDetails(`${groupLabel} · ${c.name || et("ptg.controlpoint")}`, `${path}#${c.group}[${c.index}]`);
    if (c.status === "unsupported") det.body.appendChild(note(`${et("pt.statusUnsupported")} —— ${et("pt.unsupportedHint")}`));
    else if (c.status === "unknown") det.body.appendChild(note(et("pt.statusUnknown")));
    else if (c.status === "noPanel") det.body.appendChild(note(et("pt.statusNoPanel")));
    if (c.views.length) det.body.appendChild(particleFieldForm(c.views, editable && c.status === "ok", commit));
    if (c.extraKeys.length) det.body.appendChild(particleUnknownLine(et("pt.fileUnknownKeys"), c.extraKeys));
    box.appendChild(det.el);
  }
  const topExtra = particleTopExtraKeys(file);
  if (topExtra.length) box.appendChild(particleUnknownLine(et("pt.fileUnknownTop"), topExtra));
  return box;
}

/** 对一个图层对象做一次可撤销的结构编辑（效果 / 脚本）；mutate 返回 false = 没改成 */
function objEdit(label: string, id: number | string, mutate: (o: LayerNode["obj"]) => boolean) {
  host.structEdit(label, (d) => {
    const n = findNode(d.roots, id);
    return n && mutate(n.obj) ? n.id : undefined;
  });
}

/** 同 objEdit，返回是否改成（校验不过时调用方要把控件复原） */
function objEditOk(label: string, id: number | string, mutate: (o: LayerNode["obj"]) => boolean): boolean {
  let ok = false;
  objEdit(label, id, (o) => (ok = mutate(o)));
  return ok;
}

function addEffectTo(n: LayerNode, fxId: string) {
  const d = effectById(fxId);
  if (!d || !ed.overlay) return;
  let files: ReturnType<typeof effectFiles>;
  try {
    files = effectFiles(d, getLang());
  } catch (e) {
    host.log(et("log.fxFailed", { name: fxTitle(d), msg: (e as Error).message }), "error");
    return;
  }
  for (const f of files) ed.overlay.put(f.name, f.data, effectFileOf(fxId));
  objEdit(et("log.fxAdded", { name: fxTitle(d), layer: host.nodeName(n.id) }), n.id, (o) => addEffect(o, fxId) !== null);
}

function effectsGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-fx";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.effects");
  group.appendChild(h);
  const editable = !!ed.overlay && !!ed.editor && !host.isLocked(node.id);
  const views = effectViews(node.obj);
  if (!views.length) group.appendChild(note(et("fx.none")));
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
  for (const v of views) {
    const item = document.createElement("div");
    item.className = "ed-fx-item";
    item.dataset.fxIndex = String(v.index);
    item.dataset.fxId = v.def?.id ?? "";
    // 来源标注：工程里已有的效果条目（区别于「只在库内」的效果浏览器条目，见 fxLibrarySection）
    item.dataset.fxSource = "project";
    if (!v.visible) item.classList.add("hidden-layer");
    const head = document.createElement("div");
    head.className = "ed-fx-head";
    const name = document.createElement("span");
    name.className = "ed-fx-name";
    name.textContent = fxLabel(v);
    name.title = v.file;
    const label = fxLabel(v);
    head.append(
      name,
      iconBtn("ed-fx-eye", v.visible ? "◉" : "○", et("fx.eye"), () =>
        objEdit(et("log.fxToggled", { name: label }), node.id, (o) => setEffectVisible(o, v.index, !v.visible)),
      ),
      iconBtn("ed-fx-up", "↑", et("fx.up"), () => objEdit(et("log.fxMoved", { name: label }), node.id, (o) => moveEffect(o, v.index, -1)), v.index === 0),
      iconBtn("ed-fx-down", "↓", et("fx.down"), () => objEdit(et("log.fxMoved", { name: label }), node.id, (o) => moveEffect(o, v.index, 1)), v.index === views.length - 1),
      iconBtn("ed-fx-copy", "⧉", tr("复制效果","Duplicate effect"), () =>
        objEdit(tr("复制效果","Duplicate effect"), node.id, o => {
          if (!Array.isArray(o.effects) || !o.effects[v.index]) return false;
          o.effects.splice(v.index+1,0,structuredClone(o.effects[v.index]));
          return true;
        })),
      iconBtn("ed-fx-del", "✕", et("fx.del"), () => objEdit(et("log.fxRemoved", { name: label }), node.id, (o) => removeEffect(o, v.index))),
    );
    item.appendChild(head);
    const params = v.def ? v.def.params : externalParamsOf(v.file);
    if (!params?.length) {
      item.appendChild(note(et("fx.external")));
    } else {
      const values = v.def ? v.values : externalValues(node.obj, v.index, params);
      const commit = (key: string, next: EffectValue) => {
        const p = params.find((x) => x.key === key)!;
        const passIdx = p.pass ?? 0;
        const raw = encodeValue(p, next) as unknown;
        const wasBound = effectParamBinding(node.obj, v.index, passIdx, key) !== null;
        const fxEntry = Array.isArray(node.obj.effects) ? (node.obj.effects as Array<{ passes?: unknown[] }>)[v.index] : undefined;
        const passObj = Array.isArray(fxEntry?.passes) ? (fxEntry.passes[passIdx] as { constantshadervalues?: Record<string, unknown> } | undefined) : undefined;
        const csv = passObj?.constantshadervalues;
        const hasConst = !!csv && Object.keys(csv).some((k) => k.toLowerCase() === key.toLowerCase());
        const canHot = hasConst && !wasBound;
        host.structEdit(
          et("log.fxParam", { name: label, param: fxParamLabel(p) }),
          (d) => {
            const n = findNode(d.roots, node.id);
            if (!n) return undefined;
            if (!setEffectParam(n.obj, v.index, key, next, v.def ? undefined : params)) return undefined;
            unbindEffectParam(n.obj, v.index, passIdx, key);
            return n.id;
          },
          canHot
            ? () => {
                void ed.editor?.setEffectConstants(Number(node.id), v.index, passIdx, { [key]: raw }).catch(() => {});
              }
            : undefined,
          canHot,
        );
      };
      const unbind = (key: string) => {
        const p = params.find((x) => x.key === key)!;
        objEdit(et("att.unbind"), node.id, (o) => unbindEffectParam(o, v.index, p.pass ?? 0, key));
      };
      item.appendChild(
        schemaForm({
          params,
          values,
          label: fxParamLabel,
          commit,
          binding: (p) => effectParamBinding(node.obj, v.index, p.pass ?? 0, p.key),
          unbind,
          disabled: !editable,
        }),
      );
      if (!v.def) item.appendChild(note(et("fx.externalTunable")));
    }
    // 署名行：改写 / 移植自他人作品的效果（如 cuiliuti）显示「作者：…」+ 出处说明
    if (v.def?.author || v.def?.note) {
      const credit = document.createElement("div");
      credit.className = "ed-fx-credit";
      credit.dataset.fxCredit = v.def.id;
      if (v.def.author) {
        const by = document.createElement("p");
        by.className = "ed-note ed-fx-author";
        by.textContent = `${et("fx.author")}${textOf(v.def.author, getLang(), "")}`;
        credit.appendChild(by);
      }
      const nd = effectNote(v.def, getLang());
      if (nd) {
        const p = document.createElement("p");
        p.className = "ed-note";
        p.textContent = nd;
        credit.appendChild(p);
      }
      item.appendChild(credit);
    }
    group.appendChild(item);
  }
  const add = document.createElement("select");
  add.id = "fx-add";
  add.disabled = !editable;
  const first = document.createElement("option");
  first.value = "";
  first.textContent = et("fx.add");
  add.appendChild(first);
  // 分组顺序：`groupEffectsByCategory` 定死内置分类次序（颜色 / 模糊 / 变形 / 风格化 / 动态 /
  // 转场 / 模拟 / 音频 / 互动），插件自带分类（靠插件词条 fxcat.<category> 起名，如 fx-glow 的
  // fxcat.light）排在内置分类之后、按注册顺序；没写 category 的落兜底分类。
  for (const [key, items] of groupEffectsByCategory(effectCatalog.list())) {
    const g = document.createElement("optgroup");
    g.label = hasText(`fxcat.${key}`) ? et(`fxcat.${key}`) : key;
    for (const d of items) {
      const o = document.createElement("option");
      o.value = d.id;
      o.textContent = fxTitle(d);
      g.appendChild(o);
    }
    add.appendChild(g);
  }
  add.addEventListener("change", () => {
    if (add.value) addEffectTo(node, add.value);
  });
  group.appendChild(add);
  group.appendChild(fxLibrarySection(node, editable));
  group.appendChild(inlineFxSection(node, editable));
  return group;
}

// ---------- 作品自带效果（M1 A1/A2）：按 effect / pass 折叠的内联参数编辑 ----------

/**
 * 折叠面板的展开状态。检视器每次重画都会重建 DOM，不记下来就会「改一个值面板自己收起来」。
 * 键 = 图层 id + effect 下标 + pass 下标；不落盘（与选中态同类，属会话状态）。
 */
const inlineFxOpen = new Set<string>();
const inlineFxKey = (id: number | string, effect: number, pass: number) => `${id}:${effect}:${pass}`;

/**
 * 提交一个作品自带效果参数：文档侧就地改值（进撤销栈），引擎侧走**热更**。
 *
 * `hotAlways = true` 是关键：`structEdit` 只在 `cmd.after === cmd.before` 时才默认走热路径，
 * 而这里改的是 `objects` 数组内的值，序列化必然变 —— 不传 `hotAlways` 就会掉进
 * `restoreObjects` 的整场景重挂（数秒）。引擎侧只需要改那份 `constantshadervalues`：
 * 它是以**引用**进到绘制侧的（见 `renderer/vendor/we-scene/render/renderer.js` 的常量绑定段
 * 与 `setEffectConstantsImpl` 的注释），每帧现读，改完补画一帧即可。
 */
function commitInlineParam(
  layerId: string | number,
  view: { effect: number; pass: number; file: string; effectName: string; params: readonly EffectParam[] },
  param: EffectParam,
  next: EffectValue,
): void {
  const logLabel = et("log.fxParam", { name: view.effectName, param: fxParamLabel(param) });
  // 文档与引擎用同一份编码值（`setInlineParam` 内部也走 `encodeValue`，这里复用同一函数保证一致）
  const raw = encodeValue(param, next) as unknown;
  host.structEdit(
    logLabel,
    (d) => {
      const n = findNode(d.roots, layerId);
      if (!n) return undefined;
      if (!setInlineParam(n.obj, view.effect, view.pass, param.key, next, view.params)) return undefined;
      unbindEffectParam(n.obj, view.effect, view.pass, param.key);
      return n.id;
    },
    () => {
      // 引擎侧改的通常就是文档里那份常量对象（同一引用），这里再写一次是为了补画一帧，
      // 顺带对「挂载时做过拷贝」的实现保持正确。
      void ed.editor?.setEffectConstants(Number(layerId), view.effect, view.pass, { [param.key]: raw }).catch(() => {});
    },
    true,
  );
}

/**
 * 容器 / 全屏后期层的「容器」分组（M5 A12）：passthrough 开关、实心旗标、后期旗标。
 *
 * 三个旗标都写在对象自己身上，全部经 objEdit → 结构编辑（可撤销、整场景重挂）：
 *   · 直通   → config.passthrough（**不是**顶层字段；引擎也从 o.config.passthrough 读）
 *   · 实心   → 顶层 solid（引擎判定见 editor/container.ts 的 solidRenders）
 *   · 全屏后期 → 只读指示（image 前缀 projectlayer / fullscreenlayer 就是资源引用本身，
 *                改前缀等于换资源，不在检视器里改）
 *
 * 未知字段与未知 config 键一律不动：结构编辑记的是整份对象数组的 JSON 快照，
 * 这里只碰上面这三个键，其余键（含 config 里我们不认识的键）原样留在对象里。
 */
function containerGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-container";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.container");
  group.appendChild(h);
  const editable = !!ed.doc?.scene && !!ed.overlay && !host.isLocked(node.id);
  const o = node.obj;
  const layer = host.nodeName(node.id);
  const form = document.createElement("div");
  form.className = "ed-fx-params";

  const checkbox = (field: string, key: string, checked: boolean, onChange: (on: boolean) => void) => {
    const label = document.createElement("label");
    label.textContent = et(key);
    const box = document.createElement("div");
    box.className = "ed-fx-param";
    const inp = document.createElement("input");
    inp.type = "checkbox";
    inp.checked = checked;
    inp.disabled = !editable;
    inp.dataset.container = field;
    inp.addEventListener("change", () => onChange(inp.checked));
    box.appendChild(inp);
    form.append(label, box);
    return inp;
  };

  const isCtr = isContainerObject(o);
  const isPost = isFullscreenPostObject(o);

  if (isCtr) {
    // 效果画布尺寸（M5 补 A12b）：透明层自己不画东西，看得见的就是这块 W×H ——
    // 生成之后还得能改回来（删掉重建会连效果链一起丢），所以给两个数字框。
    // 空白输入框 = 对象上没有 size（引擎按 0 0 处理，画不出东西），填上即可修好历史对象。
    const sizeLabel = document.createElement("label");
    sizeLabel.textContent = et("insp.size");
    const sizeBox = document.createElement("div");
    sizeBox.className = "ed-fx-param";
    const cur = layerSizeOf(o);
    const sizeInput = (field: string, value: number | null) => {
      const inp = document.createElement("input");
      inp.type = "number";
      inp.min = "1";
      inp.max = String(TRANSPARENT_LAYER_MAX);
      inp.step = "1";
      inp.placeholder = "0";
      if (value !== null) inp.value = String(value);
      inp.disabled = !editable;
      inp.dataset.container = field;
      inp.addEventListener("change", () => commitSize());
      sizeBox.appendChild(inp);
      return inp;
    };
    const wInp = sizeInput("size-w", cur ? cur[0] : null);
    const x = document.createElement("span");
    x.className = "ed-dim-x";
    x.textContent = "×";
    sizeBox.appendChild(x);
    const hInp = sizeInput("size-h", cur ? cur[1] : null);
    const commitSize = () => {
      const w = Number(wInp.value);
      const hh = Number(hInp.value);
      if (!Number.isFinite(w) || !Number.isFinite(hh) || w < 1 || hh < 1) return;
      const nw = Math.min(TRANSPARENT_LAYER_MAX, Math.round(w));
      const nh = Math.min(TRANSPARENT_LAYER_MAX, Math.round(hh));
      objEdit(et("log.sizeChanged", { layer, w: nw, h: nh }), node.id, (ob) => setLayerSize(ob, nw, nh));
    };
    form.append(sizeLabel, sizeBox);
    group.appendChild(note(et("insp.sizeNote")));
  }

  if (isCtr || isPost) {
    checkbox("passthrough", "ctr.passthrough", hasPassthrough(o), (on) =>
      objEdit(et(on ? "log.passthroughOn" : "log.passthroughOff", { layer }), node.id, (ob) => {
        if (on === hasPassthrough(ob)) return false;
        setPassthrough(ob, on);
        return true;
      }),
    );
  }
  if (isCtr) {
    checkbox("solid", "ctr.solid", !!o.solid, (on) =>
      objEdit(et(on ? "log.solidOn" : "log.solidOff", { layer }), node.id, (ob) => {
        if (!!ob.solid === on) return false;
        if (on) ob.solid = true;
        else delete ob.solid;
        return true;
      }),
    );
    group.appendChild(note(et(solidRenders(o) ? "ctr.solidYes" : "ctr.solidNo")));
  }
  if (isPost) {
    // 只读指示：全屏后期层就是 image 前缀，改前缀等于换掉资源引用，不在检视器里改
    const post = checkbox("post", "ctr.fullscreen", true, () => {});
    post.disabled = true;
    group.appendChild(note(et("ctr.postNote")));
  }
  group.appendChild(form);
  return group;
}

// ---------- 效果结构编辑（M1 A1 扩展）：pass 增删移 / 换 material / 改 bind·target ----------
//
// 为什么不做热更：`setEffectConstants` 只写 scene.json `constantshadervalues` 的**值**；pass 的
// 条数 / 顺序 / material / target / bind 都是**挂载时**解析成 materialPasses 的（引擎读点见
// editor/effects-struct.ts 文件头逐行列出），改它们必须重挂 —— 所以统一走 structEdit 的默认路径
//（restoreObjects → mountCurrent(true)），与所有既有结构编辑同一条重载，不新增第二套。
// 六种编辑都是纯函数（新 effect.json 文本 + scene.json 位置同步），离线判据见
// scripts/verify-editor.mjs 的 FX-STRUCT 段。

/**
 * effect.json / 材质 json 的原文缓存（结构编辑按**文本**改；参数面板看的是解析后的形状）。
 * 只走工程资源表（overlay.read：叠加层优先、回落工程目录）⇒ 库引用效果读不到，于是自动
 * 拿不到结构控件（COMPLIANCE：素材库不入库、不改）。null = 读过但读不到（不再重试）。
 */
const fxTexts = new Map<string, string | null>();
const fxTextWait = new Map<string, Promise<string | null>>();

/** 发起一次读（幂等）；读完重画检视器 */
function loadFxText(name: string): Promise<string | null> {
  const pending = fxTextWait.get(name);
  if (pending) return pending;
  const assets = ed.overlay;
  const target = ed.doc;
  const gen = derivedCacheGen;
  const p = (assets ? assets.read(name) : Promise.resolve(null))
    .then((b) => (b ? new TextDecoder().decode(b) : null))
    .catch(() => null)
    .then((text) => {
      // 上一个工程的字节：不写进新工程那代缓存（换了工程就重新读；调用方拿到 null 会再发一次）
      if (gen !== derivedCacheGen) return null;
      fxTexts.set(name, text);
      if (ed.doc === target) host.renderInspector();
      return text;
    });
  fxTextWait.set(name, p);
  return p;
}

/** 已读到的原文；没读过就顺手发起读取并先返回 null（读完重画） */
function fxTextOf(name: string): string | null {
  void loadFxText(name);
  return fxTexts.get(name) ?? null;
}

/** 作废按文件的全部解析缓存（结构编辑 / 撤销后必须重读：material 换了参数表也就换了） */
function forgetFxFile(name: string): void {
  fxTexts.delete(name);
  fxTextWait.delete(name);
  externalPasses.delete(name);
  externalParams.delete(name);
}

/** 一次结构编辑的落地：新文件字节与文档位置同步记成**同一条**撤销步（两者必须一起回滚） */
function commitFxStruct(label: string, layerId: number | string, plan: FxPlan): void {
  const cur = fxTexts.get(plan.file) ?? null;
  if (cur === null) {
    host.log(et("fx.structUnreadable"), "warn");
    return;
  }
  const enc = new TextEncoder();
  host.structEdit(
    label,
    (d) => {
      // doc 侧位置同步：**所有**引用这条效果文件的对象都要跟着改 —— 同一份 effect.json 可以被多个
      // 图层引用，只同步当前图层会让另一个图层按位置的覆盖错位到别的 pass 上（引擎读点
      // renderer.js:5007：同一个 pi 既取 `mp` 又取 `ov`）。没得同步（纯文件编辑）时返回选中 id，
      // structCommand 会因对象数组没变返回 null，再由 noopStructCmd 用文件快照入栈。
      let touched = 0;
      const sync = plan.doc;
      const scene = d.scene;
      if (sync && scene) {
        const objects = Array.isArray(scene.objects) ? (scene.objects as Record<string, unknown>[]) : [];
        for (const o of objects) if (applyDocSync(o, plan.file, sync) > 0) touched++;
        if (!touched) return undefined;
      }
      return findNode(d.roots, layerId) ? layerId : null;
    },
    undefined,
    false,
    [{ path: plan.file, before: enc.encode(cur), after: enc.encode(plan.text) }],
  );
}

/**
 * 一个 pass 的结构编辑控件行：加 / 删 / 上下移 pass、换 material、改 target / bind。
 * 纯函数产出的 plan 在这里落地；不合法只写日志 + 重画（控件回到当前文本的状态），不动工程。
 */
function fxStructControls(node: LayerNode, v: InlinePassView, text: string, editable: boolean): HTMLElement {
  const row = document.createElement("div");
  row.className = "ed-inline-struct";
  row.dataset.fxStructPass = String(v.pass);
  const fxDoc = parseEffectDoc(text);
  const io: FxIo = { read: fxTextOf, projectFiles: new Set(ed.overlay?.list() ?? []) };
  const chain = passesOf(fxDoc);
  const passCount = chain?.length ?? 0;
  const cur = chain?.[v.pass];
  /** 提交一条 plan：失败就报原因（失败原因键都有中英词条，界面上不出现裸键） */
  const run = (label: string, out: FxOutcome<FxPlan>) => {
    if (!out.ok) {
      host.log(et(out.reason), "warn");
      host.renderInspector();
      return;
    }
    commitFxStruct(label, node.id, out.value);
  };
  const mkBtn = (key: string, action: string, on: () => void, off = false) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ed-btn ed-inline-struct-btn";
    b.dataset.fxStructAction = action;
    b.textContent = et(key);
    b.disabled = !editable || off;
    b.onclick = on;
    return b;
  };
  // pass 序：执行序 = effect.json 的 passes 顺序（renderer.js:5005-5008 拉平成 flatPasses）
  const bar = document.createElement("div");
  bar.className = "ed-inline-struct-bar";
  bar.append(
    mkBtn(
      "fx.structPassAdd",
      "add",
      () => run(et("log.fxPassAdded", { name: v.effectName, pass: v.pass + 2 }), planPassAdd(v.file, text, v.pass)),
    ),
    mkBtn(
      "fx.structPassUp",
      "up",
      () => run(et("log.fxPassMoved", { name: v.effectName }), planPassMove(v.file, text, v.pass, -1)),
      v.pass <= 0,
    ),
    mkBtn(
      "fx.structPassDown",
      "down",
      () => run(et("log.fxPassMoved", { name: v.effectName }), planPassMove(v.file, text, v.pass, 1)),
      v.pass >= passCount - 1,
    ),
    // 最后一个 pass 不给删（删空 = 整条链什么都不画，见 effects-struct.ts:198-202 的理由）
    mkBtn(
      "fx.structPassDel",
      "del",
      () => run(et("log.fxPassRemoved", { name: v.effectName, pass: v.pass + 1 }), planPassRemove(v.file, text, v.pass)),
      passCount <= 1,
    ),
  );
  row.appendChild(bar);

  // 换 material：候选 = 工程内 materials/**.json（引擎按 p.material 取名各自读，:220）
  const curMat = materialOfPass(cur);
  const matRow = document.createElement("div");
  matRow.className = "ed-inline-struct-mat";
  const matLbl = document.createElement("span");
  matLbl.textContent = `${et("fx.structMaterial")}：`;
  const mat = document.createElement("select");
  mat.className = "ed-inline-struct-select";
  mat.dataset.fxStructMaterial = String(v.pass);
  for (const m of materialCandidates(io, curMat)) {
    const o = document.createElement("option");
    o.value = m;
    o.textContent = m;
    mat.appendChild(o);
  }
  mat.value = curMat ?? "";
  mat.disabled = !editable;
  mat.onchange = () => {
    const pick = mat.value;
    // 校验要同步读材质内容（是否真有 passes[0].shader，:243-252）：先读一次再交纯函数判
    void loadFxText(pick).then((t) => {
      if (t === null) {
        host.log(et("fx.structBadMaterial"), "warn");
        host.renderInspector();
        return;
      }
      run(et("log.fxMaterialChanged", { name: v.effectName }), planMaterial(v.file, text, v.pass, pick, io));
    });
  };
  matRow.append(matLbl, mat);
  row.appendChild(matRow);

  // 改 target：名字不在 fbos 里会被自动补声明（renderer.js:4995 声明、:5149 查表回落 curInput）
  const tgtRow = document.createElement("div");
  tgtRow.className = "ed-inline-struct-target";
  const tgtLbl = document.createElement("span");
  tgtLbl.textContent = `${et("fx.structTarget")}：`;
  const listId = `ed-fx-fbo-${String(node.id)}-${v.effect}`;
  const dl = document.createElement("datalist");
  dl.id = listId;
  for (const n of fboNamesOf(fxDoc)) {
    const o = document.createElement("option");
    o.value = n;
    dl.appendChild(o);
  }
  const tgt = document.createElement("input");
  tgt.type = "text";
  tgt.className = "ed-inline-struct-input";
  tgt.dataset.fxStructTarget = String(v.pass);
  tgt.setAttribute("list", listId);
  tgt.placeholder = "—";
  tgt.value = typeof cur?.target === "string" ? cur.target : "";
  tgt.disabled = !editable;
  tgt.onchange = () => run(et("log.fxTargetChanged", { name: v.effectName }), planTarget(v.file, text, v.pass, tgt.value));
  tgtRow.append(tgtLbl, tgt, dl);
  row.appendChild(tgtRow);

  // 改 bind：槽下标严格相等匹配（renderer.js:5201-5203），'previous' = 上一 pass 的输入（:5227）
  const binds = bindsOf(cur);
  const bindBox = document.createElement("div");
  bindBox.className = "ed-inline-struct-binds";
  bindBox.dataset.fxStructBinds = String(v.pass);
  const bindHead = document.createElement("div");
  bindHead.className = "ed-inline-struct-binds-head";
  bindHead.textContent = et("fx.structBind");
  bindBox.appendChild(bindHead);
  /** 空串按 NaN 走（NaN 不是整数 → planBind 拒绝；Number("") === 0 会悄悄写成槽 0） */
  const submitBind = (at: number, name: string, slot: string) => {
    const s = slot.trim();
    run(et("log.fxBindChanged", { name: v.effectName }), planBind(v.file, text, v.pass, at, { name: name.trim(), index: s === "" ? NaN : Number(s) }));
  };
  binds.forEach((b, i) => {
    const line = document.createElement("div");
    line.className = "ed-inline-struct-bind";
    line.dataset.fxBindRow = String(i);
    const slot = document.createElement("input");
    slot.type = "number";
    slot.className = "ed-inline-struct-slot";
    slot.dataset.fxBindSlot = String(i);
    slot.title = et("fx.structBindSlot");
    slot.value = String(b.index);
    slot.disabled = !editable;
    const name = document.createElement("input");
    name.type = "text";
    name.className = "ed-inline-struct-input";
    name.dataset.fxBindName = String(i);
    name.title = et("fx.structBindName");
    name.value = b.name;
    name.disabled = !editable;
    slot.onchange = () => submitBind(i, name.value, slot.value);
    name.onchange = () => submitBind(i, name.value, slot.value);
    const del = mkBtn("fx.structBindDel", `del:${i}`, () =>
      run(et("log.fxBindChanged", { name: v.effectName }), planBind(v.file, text, v.pass, i, null)),
    );
    line.append(slot, name, del);
    bindBox.appendChild(line);
  });
  if (editable) {
    // 新绑定的默认值：最小空槽 + 第一条已声明 FBO（没有 FBO 就用引擎认的 'previous'）
    const add = mkBtn("fx.structBindAdd", "addbind", () => {
      let slot = 0;
      while (binds.some((b) => b.index === slot)) slot++;
      run(
        et("log.fxBindChanged", { name: v.effectName }),
        planBind(v.file, text, v.pass, -1, { name: fboNamesOf(fxDoc)[0] ?? "previous", index: slot }),
      );
    });
    bindBox.appendChild(add);
  }
  row.appendChild(bindBox);
  return row;
}

/**
 * `fx` 分组末尾的「作品自带效果」分区：列出 `obj.effects[i].passes[j]`，
 * 把 effect.json 参数表（uniform 注释）渲染成可编辑表单。
 *
 * 数据源与写回都在 `editor/effects.ts`（`inlinePassViews` / `setInlineParam`），
 * 这里只负责 DOM 与提交时机：`change` 提交（拖动中不反复写），值走 A2 的热更通道。
 */
function inlineFxSection(node: LayerNode, editable: boolean): HTMLElement {
  const box = document.createElement("div");
  box.className = "ed-inline-fx";
  box.dataset.fxInline = String(node.id);
  const title = document.createElement("div");
  title.className = "ed-insp-title ed-inline-fx-title";
  title.textContent = et("fx.inlineTitle");
  box.appendChild(title);

  const files: string[] = [...new Set(effectViews(node.obj).map((v) => v.file).filter(Boolean))];
  if (!files.length) return box;
  for (const f of files) loadExternalParams(f);
  const decls = new Map<string, readonly EffectParam[]>();
  // combos 的**声明档**：材质 json 的 `passes[i].combos`（库内效果作者选的档）；
  // 面板显示「实际生效 = 声明 ← scene.json 覆盖」，并让能开关的档写进工程。
  const comboDecls = new Map<string, readonly PassCombos[]>();
  for (const f of files) {
    const ps = inlinePassesOf(f);
    if (ps) {
      decls.set(f, ps.flatMap((x) => x.params));
      comboDecls.set(f, ps.map((x) => x.combos ?? {}));
    }
  }
  const views = inlinePassViews(node.obj, decls, comboDecls);
  if (!views.length) return box;
  if (!decls.size) {
    box.appendChild(note(et("fx.inlineLoading")));
    return box;
  }
  box.appendChild(note(et("fx.inlineHint")));
  // 结构编辑的准入：只有**工程资源表里**的 `effects/wwgl_*/effect.json` 可改（见 effects-struct.ts
  // 的 isStructEditable）。库引用效果（M6）文件在素材库里，改它就是改素材库 —— COMPLIANCE 红线，
  // 所以按文件列出禁用原因，而不是悄悄不显示（用户得知道为什么没有控件）。
  const structTitle = document.createElement("div");
  structTitle.className = "ed-inline-struct-title";
  structTitle.dataset.fxStructTitle = "1";
  structTitle.textContent = et("fx.structTitle");
  box.appendChild(structTitle);
  const projectFiles = new Set(ed.overlay?.list() ?? []);
  const structFiles = new Set<string>();
  const lockedFiles = new Map<string, string>();
  for (const f of files) {
    if (isStructEditable(f, projectFiles)) {
      structFiles.add(f);
      void loadFxText(f);
    } else {
      lockedFiles.set(f, et("fx.structLibReason"));
    }
  }
  for (const v of views) {
    const key = inlineFxKey(node.id, v.effect, v.pass);
    const det = document.createElement("details");
    det.className = "ed-inline-pass";
    det.dataset.fxInlineEffect = String(v.effect);
    det.dataset.fxInlinePass = String(v.pass);
    det.open = inlineFxOpen.has(key);
    det.addEventListener("toggle", () => {
      if (det.open) inlineFxOpen.add(key);
      else inlineFxOpen.delete(key);
    });
    const sum = document.createElement("summary");
    sum.className = "ed-inline-pass-head";
    sum.textContent = `${v.effectName} · ${et("fx.inlinePass")} ${v.pass}`;
    sum.title = v.file;
    det.appendChild(sum);
    const body = document.createElement("div");
    body.className = "ed-inline-pass-body";
    if (v.params.length) {
      body.appendChild(
        schemaForm({
          params: v.params,
          values: v.values,
          label: fxParamLabel,
          disabled: !editable,
          binding: (p) => effectParamBinding(node.obj, v.effect, v.pass, p.key),
          unbind: (k) => objEdit(et("att.unbind"), node.id, (o) => unbindEffectParam(o, v.effect, v.pass, k)),
          commit: (k, next) => {
            const p = v.params.find((x) => x.key === k)!;
            commitInlineParam(node.id, v, p, next);
          },
        }),
      );
    } else {
      body.appendChild(note(et("fx.inlineNoParams")));
    }
    // 已有常量键里本库认不出的（作者手写 / 别的效果留下的）：只读列出，绝不删
    const known = new Set(v.params.map((p) => p.key.toLowerCase()));
    const unknown = v.keys.filter((k) => !known.has(k.toLowerCase()));
    if (unknown.length) {
      const ro = document.createElement("div");
      ro.className = "ed-inline-unknown";
      ro.textContent = `${et("fx.inlineUnknown")}：${unknown.join("、")}`;
      body.appendChild(ro);
    }
    if (v.textures.length) {
      const tx = document.createElement("div");
      tx.className = "ed-inline-textures";
      tx.textContent = `${et("fx.inlineTextures")}：${v.textures.filter((t) => typeof t === "string" && t).join("、") || "—"}`;
      body.appendChild(tx);
    }
    // pass 级 combos（编译期分支）：能开关的档写成 0/1 复选框，进工程并往返保留
    const comboKeys = [...new Set([...Object.keys(v.combosDeclared), ...Object.keys(v.combos)])].sort();
    if (comboKeys.length) {
      const row = document.createElement("div");
      row.className = "ed-inline-combos";
      row.dataset.fxInlineCombos = String(v.pass);
      row.title = et("fx.libComboHint");
      const lbl = document.createElement("span");
      lbl.className = "ed-inline-combos-label";
      lbl.textContent = `${et("fx.libCombos")}：`;
      row.appendChild(lbl);
      const merged = mergedCombos(v.combosDeclared, v.combos);
      for (const k of comboKeys) {
        const val = merged[k];
        const wrap = document.createElement("label");
        wrap.className = "ed-inline-combo";
        wrap.dataset.comboKey = k;
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = val !== 0 && val !== "0";
        cb.disabled = !editable;
        cb.title = et("fx.libComboHint");
        cb.onchange = () => commitInlineCombo(node.id, v, k, cb.checked ? 1 : 0);
        const txt = document.createElement("span");
        txt.textContent = `${k}=${String(val)}`;
        wrap.append(cb, txt);
        if (editable && Object.prototype.hasOwnProperty.call(v.combos, k)) {
          // 已经有工程覆盖：给一个「复位」，删掉覆盖即回到材质声明的默认档
          const reset = document.createElement("button");
          reset.type = "button";
          reset.className = "ed-btn ed-inline-combo-reset";
          reset.dataset.comboReset = k;
          reset.textContent = et("fx.libComboReset");
          reset.onclick = () => commitInlineCombo(node.id, v, k, null);
          wrap.appendChild(reset);
        }
        row.appendChild(wrap);
      }
      body.appendChild(row);
    }
    // 结构编辑控件（M1 A1 扩展）：effect.json 原文读到之后才能列出 pass / material / bind
    const structText = structFiles.has(v.file) ? fxTexts.get(v.file) : undefined;
    if (typeof structText === "string") body.appendChild(fxStructControls(node, v, structText, editable));
    else if (structFiles.has(v.file) && structText === null) body.appendChild(note(et("fx.structUnreadable")));
    det.appendChild(body);
    box.appendChild(det);
  }
  // 库引用效果：控件一律不生成，只留一条原因（判据查 data-fxStructLocked 存在 + 无控件）
  for (const [file, reason] of lockedFiles) {
    const lk = note(reason);
    lk.classList.add("ed-inline-struct-locked");
    lk.dataset.fxStructLocked = file;
    box.appendChild(lk);
  }
  return box;
}

export const fxApi: FxModule = {
  fxTitle,
  effectsGroup,
  containerGroup,
  particleFileSection,
  applyParticleBytes,
  forgetDerivedOverlayCaches,
  forgetFxFile,
};

effectCatalog.onChange(() => host.renderInspector());

export { fxTitle, canHaveEffects, objEdit, objEditOk, effectsGroup, containerGroup, particleFileSection, applyParticleBytes, forgetDerivedOverlayCaches, forgetFxFile };
registerHost({
  fxTitle, canHaveEffects, objEdit, objEditOk, effectsGroup, containerGroup,
  particleFileSection, applyParticleBytes, forgetDerivedOverlayCaches, forgetFxFile,
});
