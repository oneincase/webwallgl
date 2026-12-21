/**
 * editor/page-tree —— 图层树与多选排版（拖拽排序 / 成组与拆组 / 搜索折叠隔离 / 批量变换对齐）。
 */

import { type EditorLayerProps } from "../renderer/src/api/editor";
import { et } from "./i18n";
import { canCreateLayerOfKind } from "./layer-kinds";
import { firstFocusable, treeNav, type TreeNavRow } from "./tree-nav";
import { ALIGN_MODES, alignDeltas, boxOf, type AlignMode, type Box } from "./snap";
import { findNode, findPath, groupLayer, groupLayers, isLockedObj, placeLayer, setLocked, topLevelIds, type LayerNode, type PlaceResult, type PlaceWhere, ungroupAll } from "./doc";
import { treeIsolateView, treePattern, treeSearchHits, treeVisible, type TreeEntry } from "./tree-query";
import { DRAG_THRESHOLD } from "./gizmo";
import { pickProps, type Patch, type PropsCmd } from "./history";
import { $, RAD, ed, host, note, registerHost } from "./page-context";
import { isVideoNode } from "./page-import";

const LOCK_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M5 7V5a3 3 0 0 1 6 0v2h1.5v7h-9V7zm1.2 0h3.6V5a1.8 1.8 0 0 0-3.6 0z"/></svg>';
const UNLOCK_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M5 7V5a3 3 0 0 1 5.9-.8l-1.15.35A1.8 1.8 0 0 0 6.2 5v2h6.3v7h-9V7zm-.3 1.2v4.6h6.6V8.2z"/></svg>';
const filterEl = $<HTMLInputElement>("#ed-filter");

let treeDragged = false;
const DROP_CLASSES = ["drop-before", "drop-after", "drop-inside"];

function startTreeDrag(e: PointerEvent, n: LayerNode, row: HTMLElement) {
  if (e.button !== 0 || (e.target as HTMLElement).closest("button, input, .ed-twisty")) return;
  const x0 = e.clientX;
  const y0 = e.clientY;
  let active = false;
  let drop: { id: string; where: PlaceWhere } | null = null;
  const clear = () => ed.treeEl.querySelectorAll(".ed-node").forEach((el) => el.classList.remove(...DROP_CLASSES));
  const move = (ev: PointerEvent) => {
    if (!active) {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_THRESHOLD) return;
      active = true;
      row.classList.add("is-dragging");
    }
    clear();
    drop = null;
    const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>("#ed-tree .ed-node");
    if (!el || el === row || !el.dataset.id) return;
    const r = el.getBoundingClientRect();
    const f = (ev.clientY - r.top) / r.height;
    const where: PlaceWhere = f < 0.3 ? "before" : f > 0.7 ? "after" : "inside";
    drop = { id: el.dataset.id, where };
    el.classList.add(`drop-${where}`);
  };
  const end = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    row.classList.remove("is-dragging");
    clear();
    if (!active) return;
    treeDragged = true;
    setTimeout(() => (treeDragged = false));
    if (drop) dropLayer(n, drop.id, drop.where);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
}

const PLACE_BAD: Record<Exclude<PlaceResult, "ok" | "noop">, string> = {
  cycle: "log.placeCycle",
  animated: "log.placeAnimated",
  degenerate: "log.placeDegenerate",
  missing: "log.placeMissing",
};

function dropLayer(n: LayerNode, targetId: string, where: PlaceWhere) {
  const target = ed.doc ? findPath(ed.doc.roots, targetId)?.at(-1) : null;
  if (!target) return;
  let res = "noop" as PlaceResult;
  const label = et(where === "inside" ? "log.placedInside" : "log.placed", { name: host.nodeName(n.id), target: host.nodeName(target.id) });
  if (where === "inside") ed.collapsed.delete(target.id);
  host.structEdit(label, (d) => ((res = placeLayer(d, n.id, target.id, where)) === "ok" ? n.id : undefined));
  if (res !== "ok" && res !== "noop") host.log(et(PLACE_BAD[res], { name: host.nodeName(n.id) }), "warn");
}

function groupSelected() {
  const n = host.selectedNode();
  if (!n) return;
  if (ed.extraSel.size && ed.doc) {
    const ids = host.selectionNodes().map((x) => x.id);
    let bad: { reason: PlaceResult; at?: number | string } | null = null;
    host.structEdit(et("log.multiGrouped", { n: topLevelIds(ed.doc, ids).length }), (d) => {
      const r = groupLayers(d, ids, et("layer.groupName"));
      if (r.ok) return r.id;
      bad = r;
      return undefined;
    });
    const b = bad as { reason: PlaceResult; at?: number | string } | null;
    if (b && b.reason !== "ok" && b.reason !== "noop") host.log(et(PLACE_BAD[b.reason], { name: host.nodeName(b.at ?? n.id) }), "warn");
    return;
  }
  host.structEdit(et("log.grouped", { name: host.nodeName(n.id) }), (d) => groupLayer(d, n.id, et("layer.groupName")) ?? undefined);
}

/** 选中的层里有没有「带子层的组」——取消成组按钮的可用条件 */
function ungroupable(): boolean {
  if (!ed.doc || ed.doc.type !== "scene") return false;
  return host.selectionNodes().some((n) => n.children.length > 0 && !host.isLocked(n.id));
}

function ungroupSelected() {
  const nodes = host.selectionNodes();
  if (!nodes.length || !ed.doc) return;
  const ids = nodes.map((n) => n.id);
  let bad: { reason: Exclude<PlaceResult, "ok" | "noop">; at?: number | string } | null = null;
  host.structEdit(et("log.multiUngrouped", { n: ids.length }), (d) => {
    const r = ungroupAll(d, ids);
    if (r.ok) return r.ids[0] ?? undefined;
    if (r.reason !== "ok" && r.reason !== "noop") bad = { reason: r.reason, at: r.at };
    return undefined;
  });
  if (bad) {
    const b: { reason: Exclude<PlaceResult, "ok" | "noop">; at?: number | string } = bad;
    host.log(et(PLACE_BAD[b.reason], { name: host.nodeName(b.at ?? ids[0]) }), "warn");
  }
}

function syncLayerTools() {
  const off = !host.selectedNode() || !ed.current?.assets || ed.doc?.type !== "scene";
  for (const b of [ed.lyUpEl, ed.lyDownEl, ed.lyGroupEl, ed.lyUngroupEl, ed.lyDupEl, ed.lyDelEl]) b.disabled = off;
  ed.lyUngroupEl.disabled = off || !ungroupable();
  ed.lyAddEl.disabled = !ed.overlay || ed.doc?.type !== "scene";
  ed.lyAddTextEl.disabled = ed.lyAddEl.disabled;
  ed.lyAddParticleEl.disabled = ed.lyAddEl.disabled;
  ed.lyAddSoundEl.disabled = ed.lyAddEl.disabled;
  ed.lyAddContainerEl.disabled = ed.lyAddEl.disabled;
  ed.lyAddPostEl.disabled = ed.lyAddEl.disabled;
  ed.lyAddAlphaEl.disabled = ed.lyAddEl.disabled;
  ed.lyAddVideoEl.disabled = ed.lyAddEl.disabled;
  ed.lyAddModelEl.disabled = ed.lyAddEl.disabled;
  // 树工具：折叠/展开只在场景可用；隔离只在有选中层时可用
  const treeOff = !ed.doc || ed.doc.type !== "scene";
  ed.treeCollapseEl.disabled = treeOff;
  ed.treeExpandEl.disabled = treeOff;
  ed.treeIsolateEl.disabled = treeOff || !host.selectionNodes().length;
  ed.treeIsolateEl.classList.toggle("is-on", isolateIds.size > 0);
  // M4 A6：按钮可用性也由注册表的能力位决定 —— 没有 create 的种类按钮就是灰的
  ed.lyAddLightEl.disabled = ed.lyAddEl.disabled || !canCreateLayerOfKind("light");
  ed.lyAddCameraEl.disabled = ed.lyAddEl.disabled || !canCreateLayerOfKind("camera");
}

function renderTree() {
  syncLayerTools();
  ed.treeEl.setAttribute("aria-label", et("tree.aria"));
  ed.treeEl.textContent = "";
  ed.layerCountEl.textContent = "";
  if (!ed.doc) {
    ed.treeEl.appendChild(treeNote(et("layers.none")));
    if (ed.previewItem && ed.treeEl.firstElementChild) ed.treeEl.firstElementChild.textContent = et("layers.previewOnly");
    syncTreeFocus();
    return;
  }
  if (ed.doc.type === "web") {
    // 网页壁纸工程没有图层树：工程本体是入口 html + 那堆站点文件，这里报个文件数
    const n = ed.current?.assets ? ed.current.assets.list().length + 1 : 0;
    ed.treeEl.appendChild(treeNote(n ? et("layers.webProject", { n }) : et("layers.notScene", { type: ed.doc.type })));
    syncTreeFocus();
    return;
  }
  if (ed.doc.type !== "scene") {
    ed.treeEl.appendChild(treeNote(ed.doc.video ? et("vp.layers") : et("layers.notScene", { type: ed.doc.type })));
    syncTreeFocus();
    return;
  }
  ed.layerCountEl.textContent = et("layers.count", { n: ed.doc.objectCount });
  const entries = treeEntries();
  const view = treeView(entries);
  if (view.stats) ed.layerCountEl.textContent = et("tree.count", { n: view.visible.size, total: ed.doc.objectCount });
  if (!view.visible.size && view.filtering) {
    ed.treeEl.appendChild(treeNote(et("tree.searchNone")));
    syncTreeFocus();
    return;
  }
  const frag = document.createDocumentFragment();
  const walk = (nodes: LayerNode[], depth: number) => {
    for (const n of nodes) {
      if (!view.visible.has(String(n.id))) continue;
      // 过滤中忽略折叠（否则命中项会被折叠的祖先挡掉）；平时尊重折叠状态
      const expanded = !n.children.length || (view.filtering || !ed.collapsed.has(n.id));
      frag.appendChild(treeRow(n, depth, view.matched.has(String(n.id)), expanded));
      if (n.children.length && expanded) walk(n.children, depth + 1);
    }
  };
  walk(ed.doc.roots, 0);
  ed.treeEl.appendChild(frag);
  syncTreeFocus();
}

// ---------- 图层树无障碍（C5 / M9）：roving tabindex + 方向键导航 ----------
// 行本身仍是平铺的 div[role=treeitem]（层级靠 aria-level 表达，与 paddingLeft 的视觉缩进一致），
// 容器是 #ed-tree[role=tree][aria-multiselectable]。多选依旧走 ⇧/⌘ 点击，这里只动焦点与主选。

/** 当前视图里按顺序排好的树行 */
function treeRows(): HTMLElement[] {
  return [...ed.treeEl.querySelectorAll<HTMLElement>(".ed-node")];
}

/** dataset 里的 id 是字符串、文档里的 id 可能是数字：两种都试（findNode 是 === 比较） */
function treeNodeOf(id: string): LayerNode | null {
  if (!ed.doc) return null;
  const direct = findNode(ed.doc.roots, id);
  if (direct) return direct;
  const num = Number(id);
  return Number.isFinite(num) ? findNode(ed.doc.roots, num) : null;
}

/** roving tabindex：焦点行 tabindex=0、其余 -1；焦点行不在视图里就退回第一行（空树给 null） */
function syncTreeFocus() {
  const rows = treeRows();
  ed.treeFocusId = firstFocusable(treeNavRows(rows), ed.treeFocusId);
  for (const row of rows) row.tabIndex = row.dataset.id === ed.treeFocusId ? 0 : -1;
}

/** 焦点落到某一行上（行已被 renderTree 重建时重新取一次） */
function focusTreeRow(id: string) {
  const row = treeRows().find((r) => r.dataset.id === id);
  if (!row) return;
  ed.treeFocusId = id;
  for (const r of treeRows()) r.tabIndex = r.dataset.id === id ? 0 : -1;
  row.focus({ preventScroll: false });
}

/** 行的层级（aria-level 从 1 起，与深度 +1 对应） */
function treeLevel(row: HTMLElement): number {
  return Number(row.getAttribute("aria-level") ?? "1");
}

/** DOM 行 → 纯函数的视图：与行上的 aria-* 同源（有 aria-expanded 就是有子层） */
function treeNavRows(rows: HTMLElement[] = treeRows()): TreeNavRow[] {
  return rows.map((row) => {
    const expanded = row.getAttribute("aria-expanded");
    return { id: row.dataset.id ?? "", level: treeLevel(row), hasChildren: expanded !== null, expanded: expanded === "true" };
  });
}

/** 焦点 + 主选一起移动（与点选口径一致：清掉追加选中） */
function moveTreeFocus(row: HTMLElement | undefined) {
  if (!row?.dataset.id) return;
  const node = treeNodeOf(row.dataset.id);
  if (!node) return;
  host.selectLayer(node.id);
  focusTreeRow(row.dataset.id);
}

/** 展开/折叠一行：折叠集合是渲染状态的唯一来源，改完重绘并保住焦点 */
function setTreeExpanded(row: HTMLElement, expanded: boolean) {
  const id = row.dataset.id;
  const node = id === undefined ? null : treeNodeOf(id);
  if (!node || id === undefined) return;
  if (expanded) ed.collapsed.delete(node.id);
  else ed.collapsed.add(node.id);
  renderTree();
  focusTreeRow(id);
}

// 方向键的语义全在 editor/tree-nav.ts（纯函数，离线判据直接喂 fixture），这里只把动作落到 DOM。
ed.treeEl.addEventListener("keydown", (e) => {
  const row = (e.target as HTMLElement | null)?.closest?.(".ed-node") as HTMLElement | null;
  if (!row || !ed.doc || ed.doc.type !== "scene") return;
  const rows = treeRows();
  const action = treeNav(treeNavRows(rows), rows.indexOf(row), e.key);
  if (!action) return;
  const target = rows[action.index];
  if (!target) return;
  e.preventDefault();
  if (action.kind === "expand") return void setTreeExpanded(target, true);
  if (action.kind === "collapse") return void setTreeExpanded(target, false);
  moveTreeFocus(target);
});

// ---------- 图层树搜索 / 隔离（C2）：视图过滤，不动文档与选中 ----------

let treeQuery = "";
const isolateIds = new Set<string>();

/** 把当前文档摊平成 tree-query 的条目表（id / parent / name） */
function treeEntries(): TreeEntry[] {
  const out: TreeEntry[] = [];
  const walk = (nodes: LayerNode[], parent: number | string | null) => {
    for (const n of nodes) {
      out.push({ id: n.id, parent, name: n.name || `#${n.id}` });
      walk(n.children, n.id);
    }
  };
  if (ed.doc) walk(ed.doc.roots, null);
  return out;
}

/** 计算本次渲染的可见 / 命中集合；搜索与隔离二选一（隔离优先） */
function treeView(entries: TreeEntry[]): { visible: Set<string>; matched: Set<string>; stats: boolean; filtering: boolean } {
  if (isolateIds.size) {
    const v = treeIsolateView(entries, [...isolateIds]);
    return { visible: v.visible, matched: v.matched, stats: true, filtering: true };
  }
  if (treePattern(treeQuery)) {
    const hits = treeSearchHits(entries, treeQuery);
    const v = treeVisible(entries, hits);
    return { visible: v.visible, matched: v.matched, stats: true, filtering: true };
  }
  return { visible: new Set(entries.map((e) => String(e.id))), matched: new Set(), stats: false, filtering: false };
}

function setTreeQuery(q: string) {
  treeQuery = q;
  ed.filterClearEl.hidden = !q;
  renderTree();
}

/** 隔离：只显示选中层及其子树；再点一次取消。选中层链上的折叠一并展开，免得看不见 */
function toggleIsolate() {
  if (isolateIds.size) {
    isolateIds.clear();
  } else {
    const nodes = host.selectionNodes();
    if (!nodes.length) return;
    for (const n of nodes) {
      isolateIds.add(String(n.id));
      for (const p of findPath(ed.doc?.roots ?? [], n.id)?.slice(0, -1) ?? []) ed.collapsed.delete(p.id);
    }
  }
  syncLayerTools();
  renderTree();
}

/** 展开 / 折叠全部（整棵树，与当前过滤无关） */
function setAllCollapsed(all: boolean) {
  if (!ed.doc) return;
  const walk = (nodes: LayerNode[]) => {
    for (const n of nodes) {
      if (!n.children.length) continue;
      if (all) ed.collapsed.add(n.id);
      else ed.collapsed.delete(n.id);
      walk(n.children);
    }
  };
  walk(ed.doc.roots);
  renderTree();
}

// ---------- 锁定 / 解锁（A9）：写进文档的 locktransforms，并进撤销栈 ----------

/**
 * 反转锁定状态。期望值在点击时就固定下来（on = !当前），mutate 里不再重新开关：
 * 撤销 / 重做会带着快照重跑一次 mutate，这里必须幂等，否则第二次就翻回去了。
 */
function setLockedEdit(node: LayerNode, on: boolean) {
  const verb = et(on ? "log.locked" : "log.unlocked", { name: host.nodeName(node.id) });
  host.objEdit(verb, node.id, (o) => {
    if (isLockedObj(o) === on) return false;
    setLocked(o, on);
    return true;
  });
  renderTree();
  if (node.id === ed.selectedId) host.renderInspector();
}

function treeNote(text: string): HTMLElement {
  const p = document.createElement("p");
  p.className = "ed-note";
  p.textContent = text;
  return p;
}

function treeRow(n: LayerNode, depth: number, match = false, expanded = !ed.collapsed.has(n.id)): HTMLElement {
  const row = document.createElement("div");
  row.className = "ed-node";
  row.setAttribute("role", "treeitem");
  // 无障碍状态（C5）：层级用 aria-level 表达（行是平铺的兄弟节点，靠它告诉读屏器缩进关系），
  // 展开态只给有子层的行；选中态与 .selected 类同源（主选 + ⇧/⌘ 追加的 extraSel）
  row.setAttribute("aria-level", String(depth + 1));
  row.setAttribute("aria-selected", String(n.id === ed.selectedId || ed.extraSel.has(String(n.id))));
  if (n.children.length) row.setAttribute("aria-expanded", String(expanded));
  if (n.id === ed.selectedId) row.classList.add("selected");
  else if (ed.extraSel.has(String(n.id))) row.classList.add("selected", "extra-selected");
  if (match) row.classList.add("match");
  if (!n.visible) row.classList.add("hidden-layer");
  row.style.paddingLeft = `${6 + depth * 14}px`;

  const twisty = document.createElement("span");
  twisty.className = "ed-twisty";
  if (n.children.length) {
    twisty.textContent = ed.collapsed.has(n.id) ? "▸" : "▾";
    twisty.onclick = (e) => {
      e.stopPropagation();
      if (ed.collapsed.has(n.id)) ed.collapsed.delete(n.id);
      else ed.collapsed.add(n.id);
      renderTree();
    };
  }
  const kind = document.createElement("span");
  kind.className = "ed-kind";
  kind.dataset.kind = n.modelForm ? "model" : n.kind;
  if (isVideoNode(n)) kind.dataset.kind = "video";
  kind.textContent = et(isVideoNode(n) ? "kind.video" : n.modelForm ? "kind.model" : `kind.${n.kind}`);
  if (n.modelForm) kind.title = et(`model.form.${n.modelForm}`);
  const name = document.createElement("span");
  name.className = "ed-node-name";
  name.textContent = n.name || `#${n.id}`;
  if (host.canRename(n.id)) {
    name.title = et("layer.renameHint");
    name.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      host.beginRename(n.id);
    });
  }
  const id = document.createElement("span");
  id.className = "ed-node-id";
  id.textContent = n.name ? `#${n.id}` : "";
  row.append(twisty, kind, name, id);
  if (host.isLocked(n.id)) row.classList.add("locked-layer");
  if (ed.editor) {
    const actions = document.createElement("span");
    actions.className = "ed-node-actions";
    const lock = document.createElement("button");
    lock.type = "button";
    lock.className = "ed-lock";
    lock.title = et("lock.toggle");
    lock.innerHTML = host.isLocked(n.id) ? LOCK_SVG : UNLOCK_SVG;
    lock.onclick = (e) => {
      e.stopPropagation();
      setLockedEdit(n, !host.isLocked(n.id));
    };
    const eye = document.createElement("button");
    eye.type = "button";
    eye.className = "ed-eye";
    eye.title = et("eye.toggle");
    eye.textContent = n.visible ? "◉" : "○";
    eye.onclick = (e) => {
      e.stopPropagation();
      host.edit(n.id, { visible: !n.visible });
      renderTree();
      if (n.id === ed.selectedId) host.renderInspector();
    };
    actions.append(lock, eye);
    row.appendChild(actions);
  }
  row.dataset.id = String(n.id);
  if (ed.editor && ed.current?.assets && !host.isLocked(n.id)) row.addEventListener("pointerdown", (e) => startTreeDrag(e, n, row));
  row.onclick = (e) => {
    if (treeDragged) return;
    if (e.shiftKey || e.metaKey || e.ctrlKey) return host.toggleSelect(n.id);
    ed.selectedId = n.id;
    ed.extraSel.clear();
    renderTree();
    host.renderInspector();
  };
  return row;
}

// ---------- 多选：对齐 / 等距分布 ----------

const ALIGN_ICON: Record<AlignMode, string> = {
  left: "M2.5 2v12 M4.5 4.5h8v2.5h-8z M4.5 9h5v2.5h-5z",
  hcenter: "M8 2v12 M4 4.5h8v2.5H4z M5.5 9h5v2.5h-5z",
  right: "M13.5 2v12 M3.5 4.5h8v2.5h-8z M6.5 9h5v2.5h-5z",
  top: "M2 2.5h12 M4.5 4.5v8h2.5v-8z M9 4.5v5h2.5v-5z",
  vmiddle: "M2 8h12 M4.5 4v8h2.5V4z M9 5.5v5h2.5v-5z",
  bottom: "M2 13.5h12 M4.5 3.5v8h2.5v-8z M9 6.5v5h2.5v-5z",
  hdist: "M2 2v12 M14 2v12 M6.5 5h3v6h-3z",
  vdist: "M2 2h12 M2 14h12 M5 6.5h6v3H5z",
};

function batchTransform(dx: number, dy: number, factor = 1, degrees = 0, pivot = "middle", alpha?: number) {
  if (!ed.editor || !ed.doc || ![dx, dy, factor, degrees].every(Number.isFinite) || factor <= 0) return;
  const ids = topLevelIds(
    ed.doc,
    host.selectionNodes().map((n) => n.id),
  ).filter((id) => !host.isLocked(id));
  const items = ids.flatMap((id) => {
    const outline = ed.editor!.getLayerOutline(Number(id));
    const p = ed.editor!.getLayerProps(Number(id));
    return outline && p ? [{ id, p: structuredClone(p), anchor: outline.anchor }] : [];
  });
  if (!items.length) return;
  const box = boxOf(items.flatMap((it) => ed.editor!.getLayerOutline(Number(it.id))?.corners ?? [it.anchor]));
  if (!box) return;
  const center = pivot === "first" ? items[0].anchor : [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2];
  const a = degrees * RAD;
  const cmds: PropsCmd[] = [];
  for (const { id, p, anchor } of items) {
    const x = pivot === "personal" ? 0 : anchor[0] - center[0];
    const y = pivot === "personal" ? 0 : anchor[1] - center[1];
    const delta = ed.editor.screenDeltaToLocal(
      Number(id),
      dx + factor * (x * Math.cos(a) + y * Math.sin(a)) - x,
      dy + factor * (y * Math.cos(a) - x * Math.sin(a)) - y,
    );
    const after: Patch = {};
    if (delta && Math.hypot(...delta) > 1e-6) after.origin = [p.origin[0] + delta[0], p.origin[1] + delta[1], p.origin[2]];
    if (factor !== 1) after.scale = [p.scale[0] * factor, p.scale[1] * factor, p.scale[2]];
    if (degrees) after.angles = [p.angles[0], p.angles[1], p.angles[2] + a];
    if (alpha !== undefined && Number.isFinite(alpha)) after.alpha = Math.min(1, Math.max(0, alpha));
    if (!Object.keys(after).length) continue;
    cmds.push({ id, name: host.nodeName(id), before: pickProps(p, Object.keys(after) as (keyof EditorLayerProps)[]), after });
  }
  for (const c of cmds) void host.applyPatch(c.id, c.after);
  host.commitMany(et("ws.batch"), cmds);
  host.renderInspector();
}

function transformForm() {
  const form = document.createElement("form");
  form.className = "ed-batch";
  form.innerHTML = `<select aria-label="${et("ws.pivot")}">
    <option value="middle">${et("ws.middle")}</option><option value="first">${et("ws.first")}</option>
    <option value="personal">${et("ws.personal")}</option></select>
    <input type="number" step="any" min="0" max="100" placeholder="${et("f.alpha")} %" />
    <input type="number" min=".01" step="any" placeholder="${et("f.scale")} %" />
    <input type="number" step="any" placeholder="${et("f.angles")} °" />
    <button class="ed-btn" type="submit">${et("ws.apply")}</button>`;
  form.onsubmit = (e) => {
    e.preventDefault();
    const [alpha, percent, angle] = form.querySelectorAll("input");
    batchTransform(
      0,
      0,
      Number(percent.value || 100) / 100,
      Number(angle.value),
      form.querySelector("select")!.value,
      alpha.value ? Number(alpha.value) / 100 : undefined,
    );
  };
  return form;
}

function multiGroup(): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-multi";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  const nodes = host.selectionNodes();
  h.textContent = et("multi.title", { n: nodes.length });
  group.appendChild(h);
  const bar = document.createElement("div");
  bar.className = "ed-align-bar";
  const movable = ed.doc ? topLevelIds(ed.doc, nodes.map((n) => n.id)).filter((id) => !host.isLocked(id)) : [];
  for (const mode of ALIGN_MODES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ed-icon";
    b.dataset.align = mode;
    b.title = et(`align.${mode}`);
    b.innerHTML = `<svg class="i i-sm" viewBox="0 0 16 16"><path d="${ALIGN_ICON[mode]}" /></svg>`;
    b.disabled = !ed.editor || movable.length < (mode.endsWith("dist") ? 3 : 2);
    b.onclick = () => alignSelection(mode);
    bar.appendChild(b);
  }
  group.appendChild(bar);
  group.appendChild(transformForm());
  group.appendChild(note(et("multi.hint")));
  return group;
}

function alignSelection(mode: AlignMode) {
  if (!ed.editor || !ed.doc) return;
  const items: Array<{ id: number | string; box: Box; props0: EditorLayerProps }> = [];
  for (const id of topLevelIds(ed.doc, host.selectionNodes().map((n) => n.id))) {
    if (host.isLocked(id)) continue;
    const c = ed.editor.getLayerOutline(Number(id))?.corners;
    const box = c ? boxOf(c) : null;
    const props0 = ed.editor.getLayerProps(Number(id));
    if (box && props0) items.push({ id, box, props0: structuredClone(props0) });
  }
  const deltas = alignDeltas(items.map((i) => i.box), mode);
  const cmds: PropsCmd[] = [];
  items.forEach((it, i) => {
    const [dx, dy] = deltas[i];
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return;
    const d = ed.editor!.screenDeltaToLocal(Number(it.id), dx, dy);
    if (!d) return;
    const origin: [number, number, number] = [it.props0.origin[0] + d[0], it.props0.origin[1] + d[1], it.props0.origin[2]];
    void host.applyPatch(it.id, { origin });
    cmds.push({ id: it.id, name: host.nodeName(it.id), before: { origin: it.props0.origin }, after: { origin } });
  });
  host.commitMany(et("log.aligned", { mode: et(`align.${mode}`), n: items.length }), cmds);
  host.renderInspector();
}

export { renderTree, syncLayerTools, treeNodeOf, groupSelected, ungroupSelected, setTreeQuery, setAllCollapsed, toggleIsolate, batchTransform, multiGroup };
registerHost({
  renderTree, syncLayerTools, treeNodeOf, groupSelected, ungroupSelected,
  setTreeQuery, setAllCollapsed, toggleIsolate, batchTransform, multiGroup,
});
