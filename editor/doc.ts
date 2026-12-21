// 编辑器文档模型（EDITOR-PLAN §3A.3）：scene.json 是唯一真相，引擎运行态由它派生。
// P2 起热改（W2-lite）同时写回这里，保存链路（P3）只序列化文档。

import type { EditorLayerProps } from "../renderer/src/api/editor";
import { isContainerObject, isFullscreenPostObject } from "./container";
import { matchLayerKind } from "./layer-kinds";

export type SceneObject = Record<string, unknown>;

export type LayerKind =
  | "image"
  | "model"
  | "particle"
  | "text"
  | "sound"
  | "light"
  | "camera"
  | "group"
  | "other"
  // 容器 / 全屏后期（editor/container.ts 的判定，image 前缀决定）
  | "container"
  | "fullscreen-post"
  // 插件登记的图层类型（layer-kinds.ts）
  | (string & {});

export type LayerNode = {
  /** scene.json 里的 id；缺失时用数组下标兜底（与 scene/parse.js 同口径） */
  id: number | string;
  name: string;
  kind: LayerKind;
  /**
   * 模型形态：mesh = 对象挂 `model: "*.mdl"`（kind 为 model）；puppet = 图片对象引用的 model json 带 `puppet`
   * （kind 仍为 image —— puppet 在 WE 里就是图片对象，效果 / 颜色绑定等图片能力照旧可用）
   */
  modelForm?: "puppet" | "mesh";
  visible: boolean;
  /** 指向 scene.json 原对象（只读使用） */
  obj: SceneObject;
  children: LayerNode[];
};

export type EditorDoc = {
  /** 显示名（库标题 / 文件名 / 目录名） */
  title: string;
  project: Record<string, unknown> | null;
  /** project.type 小写；缺省按 scene */
  type: string;
  scene: Record<string, unknown> | null;
  form: "pkg" | "loose" | null;
  roots: LayerNode[];
  objectCount: number;
  /** 视频壁纸工程（type = video）的视频本体；path = project.json 的 file */
  video?: { path: string; bytes: Uint8Array };
  /** 带 `puppet` 的 model json 路径 → .mdl 路径（打开后由 model.ts 的 scanPuppets 异步填入） */
  puppets?: ReadonlyMap<string, string>;
};

/** `{user, value}` 包装（受用户属性驱动的字段）取作者快照值 */
export function unwrap(v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v) && "value" in (v as object)) {
    return (v as { value: unknown }).value;
  }
  return v;
}

/**
 * 字段是不是「受绑定驱动的包装」。引擎本版本**不要求 value**：
 * `renderer/vendor/we-scene/scene/parse.js:532-546` 认 `typeof v.script === "string" && v.script`，
 * `parse.js:583-598` 认 `v.animation.options`。所以带 script / animation 但没有 value 快照的字段
 * 也算包装 —— 否则编辑一次就把整块换成裸值，把作者的脚本 / 曲线删掉（审计 L2）。
 */
export function isFieldWrapper(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if ("value" in o) return true;
  if (typeof o.script === "string" && o.script) return true;
  const anim = o.animation;
  return !!anim && typeof anim === "object" && !Array.isArray(anim) && "options" in (anim as object);
}

function parseVisible(v: unknown): boolean {
  const raw = unwrap(v);
  if (raw === undefined || raw === null) return true;
  if (typeof raw === "string") return raw !== "0" && raw.toLowerCase() !== "false";
  return !!raw;
}

export function kindOf(o: SceneObject): LayerKind {
  const ext = matchLayerKind(o);
  if (ext) return ext;
  if (typeof o.particle === "string") return "particle";
  if (o.text !== undefined && o.text !== null) return "text";
  if (typeof o.model === "string") return "model";
  // 容器 / 全屏后期也是 image 对象，必须在 image 分支之前判（判定与引擎 parse.js 同口径）
  if (isContainerObject(o)) return "container";
  if (isFullscreenPostObject(o)) return "fullscreen-post";
  if (typeof o.image === "string") return "image";
  if (Array.isArray(o.sound) && o.sound.length) return "sound";
  if (typeof o.light === "string" && o.light) return "light";
  if (typeof o.camera === "string") return "camera";
  // A14：WE 的 `component` 对象（parse.js:539 `isComponent: !!o.component`，字段解析见
  // :494）。**刻意放在最后一行之前**：引擎里 isComponent 唯一的消费点是灯光派发
  // （renderer.js:4613 `if (layer.isLight && … && !layer.isComponent) return`），对象本身
  // 仍按 image / text / … 正常建层 —— 所以带 component 又有 image 的对象继续算 image，
  // 只有**光秃秃的 component 对象**（此前整条掉进 "other"，查不出来历）落到这里。
  // 语料 0 命中（render/text.js:2 记「本机 84 个场景 0 个 component」）⇒ 只修降级 +
  // 只读标注，不做专属编辑：编辑器没有 component 的挂载点，WE 也不渲染它。
  if (o.component) return "component";
  return "other";
}

export function modelFormOf(o: SceneObject, puppets?: ReadonlyMap<string, string>): "puppet" | "mesh" | undefined {
  if (typeof o.model === "string") return "mesh";
  if (typeof o.image === "string" && puppets?.has(o.image)) return "puppet";
  return undefined;
}

export function buildLayerTree(
  scene: Record<string, unknown> | null,
  puppets?: ReadonlyMap<string, string>,
): { roots: LayerNode[]; count: number } {
  const objects = Array.isArray(scene?.objects) ? (scene!.objects as unknown[]) : [];
  const nodes: LayerNode[] = [];
  const byId = new Map<number | string, LayerNode>();
  objects.forEach((raw, i) => {
    if (!raw || typeof raw !== "object") return;
    const o = raw as SceneObject;
    const id = (o.id as number | string | undefined) ?? i;
    const node: LayerNode = {
      id,
      name: typeof o.name === "string" ? o.name : "",
      kind: kindOf(o),
      visible: parseVisible(o.visible),
      modelForm: modelFormOf(o, puppets),
      obj: o,
      children: [],
    };
    nodes.push(node);
    byId.set(id, node);
  });
  const roots: LayerNode[] = [];
  for (const n of nodes) {
    const parentId = n.obj.parent as number | string | undefined | null;
    const parent = parentId !== undefined && parentId !== null ? byId.get(parentId) : undefined;
    if (parent && parent !== n) parent.children.push(n);
    else roots.push(n);
  }
  for (const n of nodes) if (n.kind === "other" && n.children.length) n.kind = "group";
  return { roots, count: nodes.length };
}

export function makeDoc(
  title: string,
  project: Record<string, unknown> | null,
  scene: Record<string, unknown> | null,
  form: EditorDoc["form"],
): EditorDoc {
  const type = typeof project?.type === "string" ? project.type.toLowerCase() : "scene";
  const { roots, count } = buildLayerTree(scene);
  return { title, project, type, scene, form, roots, objectCount: count };
}

const num = (v: number) => {
  const r = Math.round(v * 1e5) / 1e5;
  return (Object.is(r, -0) ? 0 : r).toFixed(5).replace(/\.?0+$/, "") || "0";
};
const vecStr = (v: readonly number[]) => v.map(num).join(" ");

/**
 * 把热改写回 scene.json 对象。字段若是 `{user, value}` / `{script, value}` 包装，
 * 只改 `.value`（作者快照），绑定本身保留。
 *
 * 键名**大小写不敏感命中原名**（§8.2 的 L1）：作者文件里可能写成 `Origin` / `ALIGNMENT`，
 * 直接 `obj[key]` 会读不到 → 另起一个规范小写键，对象上变成两份、作者的 `{user,value}`
 * 绑定也被绕过。口径与 editor/objprops.ts:102 的 `fieldKeyOf` 一致（只做全等比较，
 * 不模糊匹配）。这里是**第 4 份同口径实现**（objprops.ts / effects.ts / text.ts / sound.ts
 * 各一份）：doc.ts 是 objprops.ts 的下层（后者值级 `import { isFieldWrapper } from "./doc"`），
 * 反向引 `fieldKeyOf` 会形成值级循环，所以就地扫描；后续应把这些收敛到一个共享 helper。
 */
export function writeObjProps(obj: SceneObject, patch: Partial<EditorLayerProps>): void {
  const realKey = (key: string): string => {
    const want = key.toLowerCase();
    for (const k of Object.keys(obj)) if (k.toLowerCase() === want) return k;
    return key;
  };
  const put = (key: string, value: unknown) => {
    const real = realKey(key);
    const cur = obj[real];
    if (isFieldWrapper(cur)) {
      (cur as { value: unknown }).value = value;
    } else {
      obj[real] = value;
    }
  };
  if (patch.origin) put("origin", vecStr(patch.origin));
  if (patch.scale) put("scale", vecStr(patch.scale));
  if (patch.angles) put("angles", vecStr(patch.angles));
  if (patch.pointsize !== undefined && Number.isFinite(patch.pointsize) && patch.pointsize > 0) put("pointsize", Math.max(1, patch.pointsize));
  if (patch.visible !== undefined) put("visible", patch.visible);
  if (patch.alpha !== undefined) put("alpha", Math.round(patch.alpha * 1e5) / 1e5);
  if (patch.color) put("color", vecStr(patch.color));
  // M4 A7：亮度。与上面几个字段同一口径（规范键写回、包装只改 .value）；引擎本来就
  // 消费它（parse.js 的 parseNum(o.brightness, 1) + objectAnimations 白名单含 brightness）。
  if (patch.brightness !== undefined) put("brightness", Math.round(patch.brightness * 1e5) / 1e5);
}

// ---------- 结构编辑（增删 / 复制 / 重排）：只改文档，引擎侧整场景重挂 ----------

const sameId = (a: unknown, b: unknown) => a !== undefined && a !== null && String(a) === String(b);

function objectsOf(doc: EditorDoc): SceneObject[] | null {
  const objs = doc.scene?.objects;
  return Array.isArray(objs) ? (objs as SceneObject[]) : null;
}

/** 文档对象数组变了之后重建图层树（节点 obj 引用随之换新） */
export function rebuildTree(doc: EditorDoc): void {
  const { roots, count } = buildLayerTree(doc.scene, doc.puppets);
  doc.roots = roots;
  doc.objectCount = count;
}

/** 对象数组下标集合：id 及其全部后代。缺 id 的对象（下标兜底）不参与结构编辑 */
function subtreeIndices(objs: SceneObject[], id: number | string): number[] {
  const ids = new Set<string>([String(id)]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const o of objs) {
      if (o.id === undefined || ids.has(String(o.id))) continue;
      if (o.parent !== undefined && o.parent !== null && ids.has(String(o.parent))) {
        ids.add(String(o.id));
        grew = true;
      }
    }
  }
  const out: number[] = [];
  objs.forEach((o, i) => {
    if (o.id !== undefined && ids.has(String(o.id))) out.push(i);
  });
  return out;
}

export function removeLayer(doc: EditorDoc, id: number | string): boolean {
  const objs = objectsOf(doc);
  if (!objs) return false;
  const idx = subtreeIndices(objs, id);
  if (!idx.length) return false;
  for (const i of idx.reverse()) objs.splice(i, 1);
  rebuildTree(doc);
  return true;
}

/** 新对象可用的 id：现有最大数值 id + 1（字符串 / 缺失 id 不参与） */
export function nextObjectId(objs: readonly SceneObject[]): number {
  return objs.reduce((m, o) => Math.max(m, Number.isFinite(Number(o.id)) ? Number(o.id) : 0), 0) + 1;
}

/** 连同子树原位复制（插在原子树之后），返回副本根的 id */
export function duplicateLayer(doc: EditorDoc, id: number | string, suffix: string): number | null {
  const objs = objectsOf(doc);
  if (!objs) return null;
  const idx = subtreeIndices(objs, id);
  if (!idx.length) return null;
  let next = nextObjectId(objs);
  const remap = new Map<string, number>();
  for (const i of idx) remap.set(String(objs[i].id), next++);
  const clones = idx.map((i) => {
    const c = structuredClone(objs[i]);
    c.id = remap.get(String(objs[i].id))!;
    if (c.parent !== undefined && c.parent !== null && remap.has(String(c.parent))) c.parent = remap.get(String(c.parent))!;
    if (sameId(objs[i].id, id) && typeof c.name === "string") c.name = `${c.name}${suffix}`;
    return c;
  });
  objs.splice(idx[idx.length - 1] + 1, 0, ...clones);
  rebuildTree(doc);
  return remap.get(String(id)) ?? null;
}

/**
 * 在同级兄弟间前移（-1）/ 后移（+1）一位。整棵子树作为一块搬动，落在相邻兄弟
 * 子树块之前 / 之后 —— 对象数组顺序即绘制顺序，块内相对次序保持不变。
 */
export function moveLayer(doc: EditorDoc, id: number | string, dir: -1 | 1): boolean {
  const objs = objectsOf(doc);
  if (!objs) return false;
  const self = objs.find((o) => sameId(o.id, id));
  if (!self) return false;
  // 父级指向不存在的对象时 buildLayerTree 把它当根，这里同口径
  const parentKey = (o: SceneObject) => {
    const p = o.parent === undefined || o.parent === null ? "" : String(o.parent);
    return p && objs.some((x) => sameId(x.id, p)) ? p : "";
  };
  const key = parentKey(self);
  const siblings = objs.filter((o) => o.id !== undefined && parentKey(o) === key);
  const at = siblings.indexOf(self);
  const other = siblings[at + dir];
  if (!other) return false;
  const block = subtreeIndices(objs, id);
  const blockObjs = block.map((i) => objs[i]);
  for (const i of [...block].reverse()) objs.splice(i, 1);
  const otherIdx = subtreeIndices(objs, other.id as number | string);
  const insertAt = dir < 0 ? otherIdx[0] : otherIdx[otherIdx.length - 1] + 1;
  objs.splice(insertAt, 0, ...blockObjs);
  rebuildTree(doc);
  return true;
}

// ---------- 父子关系：拖拽改父级 / 成组（世界变换不变）、锁定 ----------

type V3 = [number, number, number];
export type Xform = { origin: V3; scale: V3; angles: V3 };

const vec3 = (v: unknown, dflt: V3): V3 => {
  const raw = unwrap(v);
  const a = typeof raw === "string" ? raw.trim().split(/\s+/).map(Number) : Array.isArray(raw) ? raw.map(Number) : [];
  return dflt.map((d, i) => (Number.isFinite(a[i]) ? a[i] : d)) as V3;
};

export function localXform(o: SceneObject): Xform {
  return { origin: vec3(o.origin, [0, 0, 0]), scale: vec3(o.scale, [1, 1, 1]), angles: vec3(o.angles, [0, 0, 0]) };
}

/** 与引擎 parse.js composeChildTransform（父 scale 传播）同式 */
export function composeXform(p: Xform, c: Xform): Xform {
  const cos = Math.cos(p.angles[2]);
  const sin = Math.sin(p.angles[2]);
  const ox = c.origin[0] * p.scale[0];
  const oy = c.origin[1] * p.scale[1];
  return {
    origin: [p.origin[0] + ox * cos - oy * sin, p.origin[1] + ox * sin + oy * cos, p.origin[2] + c.origin[2]],
    scale: [p.scale[0] * c.scale[0], p.scale[1] * c.scale[1], p.scale[2] * c.scale[2]],
    angles: [c.angles[0], c.angles[1], p.angles[2] + c.angles[2]],
  };
}

/** composeXform 的逆：已知父世界与子世界求子局部；父 scale 有 0 分量时无解 */
export function relativeXform(p: Xform, w: Xform): Xform | null {
  if (p.scale.some((s) => s === 0)) return null;
  const cos = Math.cos(-p.angles[2]);
  const sin = Math.sin(-p.angles[2]);
  const dx = w.origin[0] - p.origin[0];
  const dy = w.origin[1] - p.origin[1];
  return {
    origin: [(dx * cos - dy * sin) / p.scale[0], (dx * sin + dy * cos) / p.scale[1], w.origin[2] - p.origin[2]],
    scale: [w.scale[0] / p.scale[0], w.scale[1] / p.scale[1], w.scale[2] / p.scale[2]],
    angles: [w.angles[0], w.angles[1], w.angles[2] - p.angles[2]],
  };
}

const IDENTITY: Xform = { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] };

/** 父级指向不存在的对象时 buildLayerTree 把它当根，这里同口径 */
function parentOf(objs: SceneObject[], o: SceneObject): SceneObject | null {
  if (o.parent === undefined || o.parent === null) return null;
  return objs.find((x) => sameId(x.id, o.parent)) ?? null;
}

/** 静态值（作者快照）合成的世界变换；动画 / 脚本是运行期叠加，不计 */
export function worldXform(objs: SceneObject[], o: SceneObject | null): Xform {
  const chain: SceneObject[] = [];
  for (let cur = o; cur && chain.length < 64 && !chain.includes(cur); cur = parentOf(objs, cur)) chain.unshift(cur);
  return chain.reduce<Xform>((w, c) => composeXform(w, localXform(c)), IDENTITY);
}

const TRANSFORM_FIELDS = ["origin", "scale", "angles"] as const;

const hasAnimation = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v) && "animation" in (v as object);

export type PlaceWhere = "before" | "after" | "inside";

export type PlaceResult = "ok" | "noop" | "cycle" | "animated" | "degenerate" | "missing";

/**
 * 把 id 的整棵子树挪到 target 之前 / 之后（同级）或里面（成为最后一个子层）。
 * 对象数组顺序即绘制顺序，「之前」= 数组里更靠前。父级变了时改写局部变换使
 * 世界变换不变（子层跟着父走，不用动）；位置 / 缩放 / 旋转有动画时关键帧是旧父
 * 空间的值，换父会整段错位 —— 拒绝。校验全部在改动之前，失败时文档原样。
 */
export function placeLayer(doc: EditorDoc, id: number | string, targetId: number | string, where: PlaceWhere): PlaceResult {
  const objs = objectsOf(doc);
  if (!objs) return "missing";
  const self = objs.find((o) => sameId(o.id, id));
  const target = objs.find((o) => sameId(o.id, targetId));
  if (!self || !target) return "missing";
  const block = subtreeIndices(objs, id);
  if (block.some((i) => objs[i] === target)) return "cycle";
  const newParent = where === "inside" ? target : parentOf(objs, target);
  const oldParent = parentOf(objs, self);
  let local: Xform | null = null;
  if (newParent !== oldParent) {
    if (TRANSFORM_FIELDS.some((f) => hasAnimation(self[f]))) return "animated";
    local = relativeXform(worldXform(objs, newParent), worldXform(objs, self));
    if (!local) return "degenerate";
  }
  const before = objs.slice();
  const blockObjs = block.map((i) => objs[i]);
  for (const i of [...block].reverse()) objs.splice(i, 1);
  const tIdx = subtreeIndices(objs, target.id as number | string);
  const insertAt = where === "before" ? tIdx[0] : tIdx[tIdx.length - 1] + 1;
  objs.splice(insertAt, 0, ...blockObjs);
  if (!local && objs.every((o, i) => o === before[i])) return "noop";
  if (local) {
    writeObjProps(self, local);
    if (newParent) self.parent = newParent.id;
    else delete self.parent;
  }
  rebuildTree(doc);
  return "ok";
}

/** 新建空组（单位变换）插在 id 原位，把 id 的子树放进去：世界变换天然不变。返回组 id */
export function groupLayer(doc: EditorDoc, id: number | string, name: string): number | null {
  const objs = objectsOf(doc);
  if (!objs) return null;
  const self = objs.find((o) => sameId(o.id, id));
  if (!self) return null;
  const block = subtreeIndices(objs, id);
  const gid = nextObjectId(objs);
  const group: SceneObject = { id: gid, name, origin: "0 0 0", scale: "1 1 1", angles: "0 0 0", visible: true };
  if (self.parent !== undefined && self.parent !== null && parentOf(objs, self)) group.parent = self.parent;
  objs.splice(block[0], 0, group);
  self.parent = gid;
  rebuildTree(doc);
  return gid;
}

/** 选中集合里去掉「祖先也被选中」的层（整棵子树跟着祖先走），按对象数组顺序 */
export function topLevelIds(doc: EditorDoc, ids: ReadonlyArray<number | string>): Array<number | string> {
  const objs = objectsOf(doc);
  if (!objs) return [];
  const want = new Set(ids.map(String));
  const out: Array<number | string> = [];
  for (const o of objs) {
    if (o.id === undefined || !want.has(String(o.id))) continue;
    let covered = false;
    for (let p = parentOf(objs, o), n = 0; p && n < 64; p = parentOf(objs, p), n++) {
      if (want.has(String(p.id))) {
        covered = true;
        break;
      }
    }
    if (!covered) out.push(o.id as number | string);
  }
  return out;
}

/**
 * 多层成组：组建在最靠前那层的位置与父级下，其余层按原绘制顺序放进组（世界变换不变）。
 * 在副本上做完再整体换入 —— 任何一层被拒（动画 / 零缩放）文档原样。
 */
export function groupLayers(
  doc: EditorDoc,
  ids: ReadonlyArray<number | string>,
  name: string,
): { ok: true; id: number } | { ok: false; reason: PlaceResult; at?: number | string } {
  const objs = objectsOf(doc);
  const top = topLevelIds(doc, ids);
  if (!objs || !top.length) return { ok: false, reason: "missing" };
  const tmp: EditorDoc = { ...doc, scene: { ...doc.scene, objects: structuredClone(objs) } };
  const gid = groupLayer(tmp, top[0], name);
  if (gid === null) return { ok: false, reason: "missing" };
  for (const id of top.slice(1)) {
    const r = placeLayer(tmp, id, gid, "inside");
    if (r !== "ok" && r !== "noop") return { ok: false, reason: r, at: id };
  }
  doc.scene!.objects = tmp.scene!.objects;
  rebuildTree(doc);
  return { ok: true, id: gid };
}

/**
 * 取消成组：把组里直接子层的局部变换改写成相对组父级的值（世界变换不变），
 * 再删掉组对象 —— 子层按原顺序排进组的原位置（数组顺序即绘制顺序）。
 * 组本身有动画（变换字段关键帧）时拒绝：静态化会丢动画，而子层补偿也救不回来。
 * 校验全部在改动之前，失败时文档原样。
 */
export function ungroup(doc: EditorDoc, id: number | string): PlaceResult {
  const objs = objectsOf(doc);
  if (!objs) return "missing";
  const self = objs.find((o) => sameId(o.id, id));
  if (!self) return "missing";
  const block = subtreeIndices(objs, id);
  if (!block.length) return "missing";
  const kids = objs.filter((o) => sameId(o.parent, id));
  if (!kids.length) return "noop";
  // 只拒绝「组自身」的变换动画：子层各自的关键帧在换父级后依然相对自己，不丢
  if (TRANSFORM_FIELDS.some((f) => hasAnimation(self[f]))) return "animated";
  const parent = parentOf(objs, self);
  const pw = worldXform(objs, parent);
  // 先全部校验再落地：任一子层算不出相对变换就整批不动（文档原样）
  const plans: Array<{ k: SceneObject; local: ReturnType<typeof relativeXform> }> = [];
  for (const k of kids) {
    const local = relativeXform(pw, worldXform(objs, k));
    if (!local) return "degenerate";
    plans.push({ k, local });
  }
  for (const { k, local } of plans) {
    writeObjProps(k, local!);
    if (parent) k.parent = parent.id;
    else delete k.parent;
  }
  // 删掉的只是组自身：直接子层已挂到组的父级上，后代仍跟着各自的父级
  for (const i of [...block].sort((a, b) => b - a)) {
    if (sameId(objs[i]?.id, id)) objs.splice(i, 1);
  }
  rebuildTree(doc);
  return "ok";
}

/**
 * 批量取消成组（选中集合口径）：先整批校验再动手 —— 任一层不能拆就整批返回，
 * 文档原样（与 groupLayers 的「全成或全不成」一致）。返回实际拆掉的组 id。
 */
export function ungroupAll(
  doc: EditorDoc,
  ids: ReadonlyArray<number | string>,
): { ok: true; ids: Array<number | string> } | { ok: false; reason: PlaceResult; at?: number | string } {
  const objs = objectsOf(doc);
  if (!objs) return { ok: false, reason: "missing" };
  const groups: Array<number | string> = [];
  for (const id of ids) {
    const o = objs.find((x) => sameId(x.id, id));
    if (!o) return { ok: false, reason: "missing", at: id };
    if (!objs.some((x) => sameId(x.parent, id))) continue; // 没有子层 = 不是组
    if (TRANSFORM_FIELDS.some((f) => hasAnimation(o[f]))) return { ok: false, reason: "animated", at: id };
    const up = parentOf(objs, o);
    if (up && localXform(up).scale.some((s) => s === 0)) return { ok: false, reason: "degenerate", at: id };
    groups.push(id);
  }
  if (!groups.length) return { ok: false, reason: "noop" };
  for (const id of groups) {
    const r = ungroup(doc, id);
    if (r !== "ok") return { ok: false, reason: r, at: id };
  }
  return { ok: true, ids: groups };
}

/** WE 原生字段 locktransforms：锁定的层不能在视口里拖动 / 改变换 */
export function isLockedObj(o: SceneObject): boolean {
  const v = unwrap(o.locktransforms);
  return v === true || v === 1 || v === "true" || v === "1";
}

export function setLocked(o: SceneObject, on: boolean): void {
  o.locktransforms = on;
}

/** 根到目标节点的路径（含目标）。引擎活层 id 是数值，文档 id 可能是字符串，按字符串比 */
export function findPath(nodes: LayerNode[], id: number | string): LayerNode[] | null {
  for (const n of nodes) {
    if (String(n.id) === String(id)) return [n];
    const sub = findPath(n.children, id);
    if (sub) return [n, ...sub];
  }
  return null;
}

export function findNode(nodes: LayerNode[], id: number | string): LayerNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const hit = findNode(n.children, id);
    if (hit) return hit;
  }
  return null;
}

/** scene.json 场景逻辑分辨率（general.orthogonalprojection） */
export function sceneResolution(scene: Record<string, unknown> | null): { w: number; h: number } | null {
  const general = scene?.general as Record<string, unknown> | undefined;
  const ortho = general?.orthogonalprojection as Record<string, unknown> | undefined;
  const w = Number(ortho?.width);
  const h = Number(ortho?.height);
  return w > 0 && h > 0 ? { w, h } : null;
}

// ---------- 场景设置：scene.json 的 general 段 ----------
//
// 「场景设置」是壁纸自己的参数：写进这个工程的 scene.json、进撤销栈、跟着文档走。
// 别把它和 editor/ui/render-settings.ts 的「渲染选项」混一起 —— 那是本机 UI 偏好
// （帧率 / 画质 / 音量），存 localStorage、所有文档共用、不进工程文件。
//
// 两条底线：
//   1. 只动被点名的那一个键，其它键（面板不认识的未知键、orthogonalprojection、camerapreview…）一字不改；
//   2. 带脚本 / 动画包装的字段（`{script, value, scriptproperties}` / `{animation, value}`）只改 .value，
//      包装本身必须原样留着 —— 见 renderer/vendor/we-scene/scene/parse.js 的 generalScripts / generalAnimations。

/** general 段视图；缺省 / 类型不对时给空对象（只读语义，写路径走 ensureSceneGeneral） */
export function sceneGeneral(scene: Record<string, unknown> | null): Record<string, unknown> {
  const g = scene?.general;
  return g && typeof g === "object" && !Array.isArray(g) ? (g as Record<string, unknown>) : {};
}

/** 写入口：没有 general 就建一个空对象；已有的一字不动 */
export function ensureSceneGeneral(scene: Record<string, unknown>): Record<string, unknown> {
  const cur = scene.general;
  if (cur && typeof cur === "object" && !Array.isArray(cur)) return cur as Record<string, unknown>;
  const g: Record<string, unknown> = {};
  scene.general = g;
  return g;
}

/**
 * 字段是否被脚本 / 动画包着。判据对齐 parse.js 的抽取条件：
 * script 是「非空字符串」，animation 是「带 options 的对象」—— 其余形态当普通值。
 */
function isGeneralWrap(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const box = raw as Record<string, unknown>;
  if (typeof box.script === "string" && box.script) return true;
  const anim = box.animation;
  return !!anim && typeof anim === "object" && !!(anim as Record<string, unknown>).options;
}

/** 读一个 general 字段：被包装的取 .value（面板要的是作者当初设的那个值） */
export function readGeneralField(general: Record<string, unknown>, key: string): unknown {
  const raw = general[key];
  return isGeneralWrap(raw) ? raw.value : raw;
}

/** 写一个 general 字段：包装只改 .value（script / scriptproperties / animation 原样），其余键不动 */
export function writeGeneralField(general: Record<string, unknown>, key: string, value: unknown): void {
  const raw = general[key];
  if (isGeneralWrap(raw)) raw.value = value;
  else general[key] = value;
}

/** general 段整体快照（记账用）；"null" = 这份文档本来就没有 general 键 */
export function generalSnapshot(scene: Record<string, unknown> | null): string {
  return JSON.stringify(scene && "general" in scene ? scene.general : null);
}

/** 把 general 段换回快照（撤销 / 重做）：快照为空则删掉 general 键，不留空壳 */
export function restoreGeneral(scene: Record<string, unknown> | null, json: string): void {
  if (!scene) return;
  const g = JSON.parse(json) as Record<string, unknown> | null;
  if (g && typeof g === "object" && !Array.isArray(g)) scene.general = g;
  else delete scene.general;
}

/** 文档当前引用的效果文件（资源表据此决定写进来的效果三件套是否进保存清单） */
export function referencedEffects(doc: EditorDoc | null): Set<string> {
  const out = new Set<string>();
  const objs = doc?.scene?.objects;
  if (!Array.isArray(objs)) return out;
  for (const o of objs as SceneObject[]) {
    if (!Array.isArray(o.effects)) continue;
    for (const e of o.effects) {
      if (e && typeof e === "object" && typeof (e as { file?: unknown }).file === "string") {
        out.add((e as { file: string }).file);
      }
    }
  }
  return out;
}
