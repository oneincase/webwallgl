/**
 * editor/page-timeline —— 时间轴（帧标尺 / 轨道 / 关键帧拖动 / 选帧微调 / 场景录制）。
 */

import { et } from "./i18n";
import { motionPanel } from "./ui/motion-panel";
import { editorPanels } from "./layout";
import { ANIM_FIELDS, animSummary, getAnim, isAnimated, keyTimes, moveKeyTime, moveKeyTimeIn, removeKey, setSmooth, type AnimField } from "./keyframes";
import { isCanceled, recordVideo } from "./video";
import { sceneResolution, type LayerNode } from "./doc";
import { $, ed, host, registerHost } from "./page-context";
import { mb } from "./page-import";
import { ANIM_LABEL } from "./page-inspector";

const tlStartEl = $<HTMLButtonElement>("#tl-start");
const tlPrevEl = $<HTMLButtonElement>("#tl-prev");
const tlNextEl = $<HTMLButtonElement>("#tl-next");
const tlTimeEl = $<HTMLElement>("#tl-time");
const tlRangeEl = $<HTMLInputElement>("#tl-range");
const tlMaxEl = $<HTMLSelectElement>("#tl-max");
const tlKeysEl = $<HTMLElement>("#tl-keys");
const tlTrackEl = $<HTMLElement>("#tl-track");
const tlLanesEl = $<HTMLElement>("#tl-lanes");
const tlRulerEl = $<HTMLElement>("#tl-ruler");
const tlPlayheadEl = $<HTMLElement>("#tl-playhead");
const tlGripEl = $<HTMLElement>("#tl-grip");

function syncPlayButton() {
  const hasContent = !!(ed.doc || ed.current || ed.previewItem || ed.instance);
  ed.playEl.disabled = !ed.instance;
  ed.reloadEl.disabled = !hasContent;
  ed.clearEl.disabled = !hasContent;
  const paused = !!ed.instance?.paused;
  ed.playEl.title = et(paused ? "tb.play" : "tb.pause");
  ed.playEl.querySelector(".ic-play")?.toggleAttribute("hidden", !paused);
  ed.playEl.querySelector(".ic-pause")?.toggleAttribute("hidden", paused);
}

ed.playEl.onclick = () => {
  if (!ed.instance) return;
  ed.userPlaying = ed.instance.paused;
  if (ed.userPlaying) ed.instance.resume();
  else ed.instance.pause();
  syncPlayButton();
};

// ---------- 时间轴（W1 可控时钟） ----------

const TL_WINDOW = 30;
/** 时间轴刻度 / 动画条 / 播放头共用的横向坐标（renderLanes 时量一次） */
let tlBox = { left: 0, width: 0 };
let tlMax = TL_WINDOW;
let scrubbing = false;
const FRAME = 1 / 60;

/**
 * 时间轴上选中的关键帧（编辑目标）：图层 + 字段（null = 该层全部字段，即层行的「时刻」）+ 时刻（秒）。
 * 选中状态只是为了拖动 / 删除 / 微调时有明确对象，不写进文档。
 */
let tlSel: { layerId: string; field: AnimField | null; t: number } | null = null;
/** 拖动关键帧时播放头跟着手指走（对齐画面用）；null = 用引擎当前时间 */
let tlGhostT: number | null = null;

const motion = motionPanel(ed.tlDockEl, {
  roots: () => ed.doc?.roots ?? [],
  locked: (n) => host.isLocked(n.id) || !ed.current?.assets || !ed.editor,
  time: () => ed.editor?.time ?? 0,
  seek: (t) => void host.seekToKey(t),
  edit: (fn) => host.structEdit(et("mt.edit"), () => (fn() ? ed.selectedId : undefined)),
  label: (field) => et(ANIM_LABEL[field]),
  warn: () => {
    editorPanels.bottom.setCollapsed(false);
    host.log(et("mt.error"), "warn");
  },
  activate: () => {
    clearTlSel();
    setTlDockH(Math.max(224, tlDockH));
  },
});

function fmtTime(s: number): string {
  return `${s.toFixed(2)}s`;
}

function setTimelineMax(max: number) {
  tlMax = max;
  tlRangeEl.max = String(max);
  tlMaxEl.textContent = `${max}s`;
  renderKeyMarks();
}

/** 时间轴上画选中层的关键帧（首个周期内的时刻）；可编辑时拖动标记改关键帧时刻 */
function renderKeyMarks() {
  tlKeysEl.textContent = "";
  renderLanes();
  if (ed.doc?.video) {
    for (const [t, which] of [
      [ed.trimIn, "in"],
      [ed.trimOut, "out"],
    ] as const) {
      if (t === null) continue;
      const m = document.createElement("i");
      m.className = "tl-key tl-trim";
      m.dataset.trim = which;
      m.title = `${et(which === "in" ? "vp.in" : "vp.out")} ${fmtTime(t)}`;
      m.style.left = `${(Math.min(t, tlMax) / tlMax) * 100}%`;
      tlKeysEl.appendChild(m);
    }
    return;
  }
  const n = host.selectedNode();
  if (!n) return;
  const editable = !!ed.editor && !!ed.doc?.scene && !!ed.current?.assets && !host.isLocked(n.id);
  for (const t of keyTimes(n.obj)) {
    if (t > tlMax) continue;
    const m = document.createElement("i");
    m.className = "tl-key";
    m.dataset.t = String(t);
    m.title = `${fmtTime(t)}${editable ? ` · ${et("anim.dragMark")}` : ""}`;
    m.style.left = `${(t / tlMax) * 100}%`;
    bindKeyMark(m, n, null, t, tlKeysEl, editable);
    tlKeysEl.appendChild(m);
  }
}

/** 刻度尺 / 动画条 / 播放头共用的横向坐标系（与 #tl-keys 的 inset 0 7px 一致） */
function tlTrackBox(): { left: number; width: number } {
  // 基准取 #tl-dock（它总在布局里）；#tl-lanes 在没有动画层时是 hidden 的，量不到几何
  const host = ed.tlDockEl.getBoundingClientRect();
  const track = tlTrackEl.getBoundingClientRect();
  const left = Math.max(0, track.left - host.left);
  const width = track.width > 0 ? track.width : Math.max(0, host.width - left);
  return { left, width };
}

/** 时间轴刻度尺：秒刻度按窗口自适应（≤12s 每秒、≤60s 每 5s、更宽每 15s） */
function renderRuler(box: { left: number; width: number }, on: boolean) {
  tlRulerEl.textContent = "";
  tlRulerEl.hidden = !on;
  if (!on) return;
  const ticks = document.createElement("div");
  ticks.id = "tl-ruler-ticks";
  // 与 #tl-keys / 播放头同一坐标系：#tl-keys 的 CSS inset 是 0 7px（滑条两端各留半个滑块）
  ticks.style.left = `${box.left + 7}px`;
  ticks.style.width = `${Math.max(0, box.width - 14)}px`;
  const step = tlMax <= 12 ? 1 : tlMax <= 60 ? 5 : 15;
  for (let t = 0; t <= tlMax + 1e-6; t += step) {
    const pct = `${(Math.min(t, tlMax) / tlMax) * 100}%`;
    const tick = document.createElement("i");
    tick.className = `tl-tick${t === 0 ? " major" : ""}`;
    tick.style.left = pct;
    const lab = document.createElement("span");
    lab.className = "tl-tick-label";
    lab.textContent = `${Math.round(t)}s`;
    lab.style.left = pct;
    ticks.append(tick, lab);
  }
  tlRulerEl.appendChild(ticks);
}

/** 播放头竖线：横跨刻度尺与全部动画条，位置与 #tl-keys 的滑块中心一致 */
function renderPlayhead(box: { left: number; width: number }, on: boolean) {
  tlPlayheadEl.hidden = !on;
  if (!on) return;
  tlBox = box;
  paintPlayhead();
}

/** 每帧只改一次 left，不再量布局（tickTimeline 会高频调用） */
function paintPlayhead() {
  const inner = Math.max(0, tlBox.width - 14);
  // 拖动关键帧时跟着手指走（tlGhostT），否则跟引擎时间
  const src = ed.tlGhostT ?? (ed.editor ? ed.editor.time : 0);
  const t = Math.min(tlMax, Math.max(0, src));
  tlPlayheadEl.style.left = `${tlBox.left + 7 + (t / tlMax) * inner}px`;
}

/** 选中层的「按属性分行」：每个开了动画的字段一行，一眼看出是哪条曲线在动 */
function appendPropertyRows(node: LayerNode, left: number, width: number) {
  const editable = !!ed.editor && !!ed.doc?.scene && !!ed.current?.assets && !host.isLocked(node.id);
  for (const f of ANIM_FIELDS) {
    const view = getAnim(node.obj, f);
    if (!view) continue;
    const len = Math.round((view.length / view.fps) * 1000) / 1000;
    const row = document.createElement("div");
    // 注意：子行**不叫** .tl-lane —— 判据里的 `#tl-lanes .tl-lane` 指的是「每层一行」
    row.className = "tl-subrow";
    row.dataset.field = f;
    const name = document.createElement("span");
    name.className = "tl-lane-name";
    name.textContent = et(ANIM_LABEL[f]);
    name.style.width = `${left}px`;
    const bars = document.createElement("div");
    bars.className = "tl-lane-bars";
    bars.style.left = `${left + 7}px`;
    bars.style.width = `${Math.max(0, width - 14)}px`;
    const pct = (t: number) => `${(Math.min(t, tlMax) / tlMax) * 100}%`;
    const bar = document.createElement("i");
    bar.className = "tl-lane-bar";
    bar.style.width = pct(len);
    bars.appendChild(bar);
    if (view.mode !== "single" && len < tlMax) {
      const rep = document.createElement("i");
      rep.className = "tl-lane-bar is-repeat";
      rep.style.left = pct(len);
      rep.style.width = `${((tlMax - len) / tlMax) * 100}%`;
      bars.appendChild(rep);
    }
    for (const k of view.keys) {
      const t = Math.round((k.frame / view.fps) * 1000) / 1000;
      if (t > tlMax) continue;
      const mark = document.createElement("i");
      mark.className = "tl-lane-key";
      mark.dataset.t = String(t);
      mark.title = `${fmtTime(t)} · ${et(ANIM_LABEL[f])}`;
      mark.style.left = pct(t);
      bindKeyMark(mark, node, f, t, bars, editable);
      bars.appendChild(mark);
    }
    row.title = `${et(ANIM_LABEL[f])} · ${fmtTime(len)} · ${et(`anim.mode.${view.mode}`)}`;
    row.append(name, bars);
    tlLanesEl.appendChild(row);
  }
}

/** 时间轴下方按层动画条：每个有动画的图层一行（首周期实条 + 循环 / 往返的后续周期虚条 + 关键帧），点行选中该层 */
function renderLanes() {
  motion.render();
  tlLanesEl.textContent = "";
  ed.tlDockEl.querySelector("#tl-empty")?.remove();
  const rows: Array<{ node: LayerNode; sum: NonNullable<ReturnType<typeof animSummary>> }> = [];
  const walk = (nodes: LayerNode[]) => {
    for (const n of nodes) {
      const sum = host.canAnimate(n) ? animSummary(n.obj) : null;
      if (sum) rows.push({ node: n, sum });
      walk(n.children);
    }
  };
  if (ed.doc) walk(ed.doc.roots);
  const on = !!ed.doc && !!ed.editor;
  ed.tlDockEl.hidden = !on;
  // 没有动画层时整条轨道区收起：留下「标尺 + 一句说明」，不占一整块空白（也别把说明塞进隐藏的 #tl-lanes 里）
  ed.tlDockEl.classList.toggle("is-empty", rows.length === 0);
  tlLanesEl.hidden = rows.length === 0;
  if (!on) {
    renderRuler({ left: 0, width: 0 }, false);
    renderPlayhead({ left: 0, width: 0 }, false);
    renderSelBar();
    return;
  }
  const box = tlTrackBox();
  renderRuler(box, true);
  renderPlayhead(box, true);
  if (!rows.length) {
    const hint = document.createElement("div");
    hint.id = "tl-empty";
    hint.textContent = et("tl.noLanes");
    ed.tlDockEl.appendChild(hint);
    renderSelBar();
    return;
  }
  const { left, width } = box;
  for (const { node, sum } of rows) {
    const row = document.createElement("div");
    row.className = "tl-lane";
    row.dataset.id = String(node.id);
    if (host.isSelected(node.id)) row.classList.add("selected");
    const name = document.createElement("span");
    name.className = "tl-lane-name";
    name.textContent = host.nodeName(node.id);
    name.style.width = `${left}px`;
    const bars = document.createElement("div");
    bars.className = "tl-lane-bars";
    bars.style.left = `${left + 7}px`;
    bars.style.width = `${Math.max(0, width - 14)}px`;
    const pct = (t: number) => `${(Math.min(t, tlMax) / tlMax) * 100}%`;
    const bar = document.createElement("i");
    bar.className = "tl-lane-bar";
    bar.style.width = pct(sum.length);
    bars.appendChild(bar);
    if (sum.mode !== "single" && sum.length < tlMax) {
      const rep = document.createElement("i");
      rep.className = "tl-lane-bar is-repeat";
      rep.style.left = pct(sum.length);
      rep.style.width = `${((tlMax - sum.length) / tlMax) * 100}%`;
      bars.appendChild(rep);
    }
    for (const t of sum.keys) {
      if (t > tlMax) continue;
      const k = document.createElement("i");
      k.className = "tl-lane-key";
      k.dataset.t = String(t);
      k.title = `${fmtTime(t)} · ${et("tl.allFields")}`;
      k.style.left = pct(t);
      bindKeyMark(k, node, null, t, bars, !!ed.editor && !!ed.doc?.scene && !!ed.current?.assets && !host.isLocked(node.id));
      bars.appendChild(k);
    }
    row.title = `${host.nodeName(node.id)} · ${fmtTime(sum.length)} · ${et(`anim.mode.${sum.mode}`)}`;
    row.append(name, bars);
    row.addEventListener("click", () => host.selectLayer(node.id));
    tlLanesEl.appendChild(row);
    if (host.isSelected(node.id)) appendPropertyRows(node, left, width);
  }
  renderSelBar();
}

new ResizeObserver(() => renderLanes()).observe(tlTrackEl);

// 时间轴高度：拖动拉手调整（本次会话内记住），双击回到默认
const TL_DOCK_H = 168;
const TL_DOCK_MIN = 96;
const TL_DOCK_MAX = 420;
let tlDockH = TL_DOCK_H;
try {
  const stored = Number(localStorage.getItem("wwgl.timeline.height"));
  if (stored >= TL_DOCK_MIN && stored <= TL_DOCK_MAX) {
    tlDockH = stored;
    ed.tlDockEl.style.setProperty("--tl-dock-h", stored + "px");
  }
} catch { /* use defaults */ }

function setTlDockH(h: number) {
  tlDockH = Math.round(Math.max(TL_DOCK_MIN, Math.min(TL_DOCK_MAX, h)));
  try { localStorage.setItem("wwgl.timeline.height",String(tlDockH)); } catch { /* private browsing */ }
  ed.tlDockEl.style.setProperty("--tl-dock-h", `${tlDockH}px`);
  renderLanes();
}

tlGripEl.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  // 没有动画层时这条轨道是收起的（is-empty），拖高度没有意义
  if (ed.tlDockEl.classList.contains("is-empty") && !ed.tlDockEl.classList.contains("mt-active")) return;
  e.preventDefault();
  tlGripEl.setPointerCapture(e.pointerId);
  const from = ed.tlDockEl.getBoundingClientRect().bottom;
  const base = tlDockH;
  const move = (ev: PointerEvent) => setTlDockH(base + (from - ev.clientY));
  const end = () => {
    tlGripEl.removeEventListener("pointermove", move);
    tlGripEl.removeEventListener("pointerup", end);
    tlGripEl.removeEventListener("pointercancel", end);
  };
  tlGripEl.addEventListener("pointermove", move);
  tlGripEl.addEventListener("pointerup", end);
  tlGripEl.addEventListener("pointercancel", end);
});

tlGripEl.addEventListener("dblclick", () => setTlDockH(TL_DOCK_H));

tlGripEl.addEventListener("keydown", (e) => {
  const step = e.shiftKey ? 40 : 12;
  if (e.key === "ArrowUp") setTlDockH(tlDockH + step);
  else if (e.key === "ArrowDown") setTlDockH(tlDockH - step);
  else return;
  e.preventDefault();
});

/**
 * 关键帧时刻吸附：播放头 → 整秒 → 帧。
 * 顺序不能按「谁近取谁」：帧网格永远在 ±½帧（1/60s）内，整秒就永远抢不到，
 * 所以特殊目标（播放头 / 整秒）只要落进容差就直接吸附，否则退回帧网格。
 */
function snapKeyTime(t: number, fps: number): { t: number; snap: "sec" | "playhead" | null } {
  const TOL = 0.12;
  const ph = ed.editor ? ed.editor.time : 0;
  if (Math.abs(t - ph) <= TOL) return { t: ph, snap: "playhead" };
  const sec = Math.round(t);
  if (Math.abs(t - sec) <= TOL) return { t: sec, snap: "sec" };
  return { t: Math.round(t * fps) / fps, snap: null };
}

/** 拖动吸附的颗粒度用这条动画自己的 fps（文档默认 30） */
function fpsAt(n: LayerNode, field: AnimField | null): number {
  for (const f of field ? [field] : ANIM_FIELDS) {
    const view = getAnim(n.obj, f);
    if (view) return view.fps || 30;
  }
  return 30;
}

function setTlSel(layerId: number | string, field: AnimField | null, t: number, rerender = true) {
  ed.tlSel = { layerId: String(layerId), field, t };
  if (rerender) renderKeyMarks();
  else for (const el of ed.tlDockEl.querySelectorAll(".tl-key.is-selected, .tl-lane-key.is-selected")) el.classList.remove("is-selected");
  renderSelBar();
}

function clearTlSel() {
  if (!ed.tlSel) return;
  ed.tlSel = null;
  for (const el of ed.tlDockEl.querySelectorAll(".tl-key.is-selected, .tl-lane-key.is-selected")) el.classList.remove("is-selected");
  renderSelBar();
}

/** 选中关键帧的操作条（面板内固定一行，不遮动画条）：字段 + 时刻 / 平滑切换 / 删除 */
function ensureSelBar(): HTMLElement {
  const found = ed.tlDockEl.querySelector<HTMLElement>("#tl-selbar");
  if (found) return found;
  const bar = document.createElement("div");
  bar.id = "tl-selbar";
  bar.hidden = true;
  const label = document.createElement("span");
  label.className = "tl-sel-label";
  const smooth = document.createElement("button");
  smooth.type = "button";
  smooth.className = "tl-sel-btn";
  smooth.dataset.act = "smooth";
  const del = document.createElement("button");
  del.type = "button";
  del.className = "tl-sel-btn is-danger";
  del.dataset.act = "delete";
  const hint = document.createElement("span");
  hint.className = "tl-sel-hint";
  hint.textContent = et("tl.keyHint");
  bar.append(label, smooth, del, hint);
  bar.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).dataset?.act;
    if (act === "smooth") toggleSelSmooth();
    else if (act === "delete") deleteSelKey();
  });
  ed.tlDockEl.appendChild(bar);
  return bar;
}

/** 选中的关键帧还有效吗？（图层还在、字段还开着、那一帧还真的有关键帧） */
function selKeyView(): { node: LayerNode; field: AnimField | null; view: ReturnType<typeof getAnim>; smooth: boolean } | null {
  if (!ed.tlSel || !ed.doc) return null;
  // 图层 id 可能是数字也可能是字符串（dataset 里永远是字符串）→ 用既有的双查
  const node = host.treeNodeOf(ed.tlSel.layerId);
  if (!node) return null;
  if (!ed.tlSel.field) return { node, field: null, view: null, smooth: false };
  const view = getAnim(node.obj, ed.tlSel.field);
  if (!view) return null;
  const frame = Math.round(ed.tlSel.t * view.fps);
  if (!view.keys.some((x) => Number(x.frame) === frame)) return null;
  // setSmooth 是整条动画两侧手柄的开关，所以这里显示的也是整条动画的平滑态
  return { node, field: ed.tlSel.field, view, smooth: view.smooth };
}

function renderSelBar() {
  const bar = ensureSelBar();
  const s = selKeyView();
  if (!s || !ed.tlSel) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const fieldTxt = s.field ? et(ANIM_LABEL[s.field]) : et("tl.allFields");
  bar.querySelector(".tl-sel-label")!.textContent = `${host.nodeName(s.node.id)} · ${fieldTxt} · ${fmtTime(ed.tlSel.t)}`;
  const smooth = bar.querySelector<HTMLButtonElement>('[data-act="smooth"]')!;
  smooth.hidden = !s.field;
  smooth.textContent = et(s.smooth ? "tl.keyLinear" : "tl.keySmooth");
  smooth.title = et("tl.keySmoothTip");
  bar.querySelector<HTMLButtonElement>('[data-act="delete"]')!.textContent = et("tl.keyDelete");
}

function toggleSelSmooth() {
  const s = selKeyView();
  if (!s || !s.field || !ed.tlSel) return;
  const next = !s.smooth;
  const label = et(next ? "log.keySmoothOn" : "log.keySmoothOff", { layer: host.nodeName(s.node.id), field: et(ANIM_LABEL[s.field]) });
  const ok = host.objEditOk(label, s.node.id, (o) => setSmooth(o, s.field as AnimField, next));
  if (!ok) host.log(et("log.keyMoveBad", { to: fmtTime(ed.tlSel.t) }), "warn");
  renderKeyMarks();
  renderSelBar();
}

function deleteSelKey() {
  const s = selKeyView();
  if (!s || !ed.tlSel) return;
  const at = ed.tlSel.t;
  const ok = host.objEditOk(et("log.keyDeleted", { layer: host.nodeName(s.node.id), at: fmtTime(at) }), s.node.id, (o) => {
    let hit = false;
    for (const f of ANIM_FIELDS) {
      if (s.field && f !== s.field) continue;
      const view = getAnim(o, f);
      if (!view) continue;
      const frame = Math.round(at * view.fps);
      if (!view.keys.some((k) => Number(k.frame) === frame)) continue;
      if (removeKey(o, f, frame)) hit = true;
    }
    return hit;
  });
  if (ok) {
    ed.tlSel = null;
    renderKeyMarks();
  } else {
    host.log(et("log.keyDelBad", { at: fmtTime(at) }), "warn");
  }
  renderSelBar();
}

/** ←/→ 微调选中关键帧（帧为单位；层行 = 该层该时刻的全部动画一起挪） */
function nudgeSelKey(frames: number) {
  const s = selKeyView();
  if (!s || !ed.tlSel) return;
  const from = ed.tlSel.t;
  const fps = fpsAt(s.node, s.field);
  const to = Math.max(0, Math.round((from + frames / fps) * 1000) / 1000);
  if (Math.abs(to - from) < 1e-6) return;
  const ok = host.objEditOk(
    et("log.keyNudged", { layer: host.nodeName(s.node.id), from: fmtTime(from), to: fmtTime(to) }),
    s.node.id,
    (o) => (s.field ? moveKeyTimeIn(o, s.field, from, to) : moveKeyTime(o, from, to)),
  );
  if (ok) ed.tlSel = { ...ed.tlSel, t: to };
  else host.log(et("log.keyMoveBad", { to: fmtTime(to) }), "warn");
  renderKeyMarks();
  renderSelBar();
}

/** 拖动关键帧：box 取标记所在容器（整层标记用 #tl-keys，属性行标记用它的 .tl-lane-bars） */
function startKeyDrag(
  e: PointerEvent,
  m: HTMLElement,
  n: LayerNode,
  from: number,
  field: AnimField | null = null,
  hostEl: HTMLElement = tlKeysEl,
) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  m.setPointerCapture(e.pointerId);
  m.classList.add("is-dragging");
  scrubbing = true;
  const box = hostEl.getBoundingClientRect();
  const fps = fpsAt(n, field);
  let to = from;
  const move = (ev: PointerEvent) => {
    const raw = Math.max(0, Math.min(tlMax, ((ev.clientX - box.left) / box.width) * tlMax));
    const s = snapKeyTime(raw, fps);
    to = s.t;
    m.style.left = `${(to / tlMax) * 100}%`;
    tlTimeEl.textContent = fmtTime(to);
    // 播放头跟着手指走：判断「要不要这一帧」得看画面
    ed.tlGhostT = to;
    paintPlayhead();
    tlPlayheadEl.classList.toggle("is-snap", !!s.snap);
  };
  const end = () => {
    m.removeEventListener("pointermove", move);
    m.removeEventListener("pointerup", end);
    m.removeEventListener("pointercancel", end);
    m.classList.remove("is-dragging");
    scrubbing = false;
    ed.tlGhostT = null;
    tlPlayheadEl.classList.remove("is-snap");
    paintPlayhead();
    // 落回原帧（含只点了一下没拖）：不写文档，只当作选中。
    // 这里**不能**重画标记 —— 重画会把这个节点换掉，双击就再也到不了 dblclick。
    if (Math.round(to * fps) === Math.round(from * fps)) {
      renderSelBar();
      return;
    }
    const ok = host.objEditOk(
      et("log.keyMoved", { layer: host.nodeName(n.id), from: fmtTime(from), to: fmtTime(to) }),
      n.id,
      (o) => (field ? moveKeyTimeIn(o, field, from, to) : moveKeyTime(o, from, to)),
    );
    if (!ok) {
      host.log(et("log.keyMoveBad", { to: fmtTime(to) }), "warn");
      renderKeyMarks();
      return;
    }
    ed.tlSel = { layerId: String(n.id), field, t: to };
    renderKeyMarks();
    renderSelBar();
  };
  m.addEventListener("pointermove", move);
  m.addEventListener("pointerup", end);
  m.addEventListener("pointercancel", end);
}

/** 时间轴上的关键帧标记：可选中、可拖、双击切平滑/线性（editable = 有文档且该层没锁） */
function bindKeyMark(mark: HTMLElement, n: LayerNode, field: AnimField | null, t: number, hostEl: HTMLElement, editable: boolean) {
  if (field) mark.dataset.field = field;
  if (ed.tlSel && ed.tlSel.layerId === String(n.id) && ed.tlSel.field === field && Math.abs(ed.tlSel.t - t) < 1e-6) mark.classList.add("is-selected");
  if (!editable) return;
  mark.classList.add("is-draggable");
  mark.addEventListener("pointerdown", (ev) => {
    // 先记选中态但**不要整块重绘**：重绘会把正在拖的这个标记换掉，指针捕获就断了
    setTlSel(n.id, field, t, false);
    mark.classList.add("is-selected");
    startKeyDrag(ev, mark, n, t, field, hostEl);
  });
  mark.addEventListener("click", (ev) => ev.stopPropagation());
  mark.addEventListener("dblclick", (ev) => {
    ev.stopPropagation();
    if (field) toggleSelSmooth();
  });
}

function resetTimelineRange() {
  const d = ed.videoEl?.duration;
  setTimelineMax(ed.videoEl && d && Number.isFinite(d) ? Math.round(d * 100) / 100 : TL_WINDOW);
}

function syncTimeline() {
  const on = !!ed.editor;
  document.getElementById("mt-open")!.hidden = !ed.editor || !!ed.videoEl;
  for (const el of [tlStartEl, tlPrevEl, tlNextEl, tlRangeEl, ed.tlSpeedEl, ed.exportEl]) el.disabled = !on;
  if (!on) {
    tlRangeEl.value = "0";
    tlTimeEl.textContent = fmtTime(0);
  }
}

function tickTimeline() {
  requestAnimationFrame(tickTimeline);
  host.drawOverlay();
  // 指针回放跟着播放头走：取样成功（= 正在回放）才刷状态栏那行字
  if (host.pointerStudioTick()) host.syncPointerState();
  if (!ed.editor || scrubbing) return;
  const t = ed.editor.time;
  const loopTo = motion.tick(t,ed.userPlaying && !ed.instance?.paused);
  if (loopTo !== null) void seekLogged(ed.editor.seek(loopTo));
  // 场景壁纸没有时长概念（循环播放），滑条窗口按 30s 一档向后扩
  if (t > tlMax) setTimelineMax(Math.ceil(t / TL_WINDOW) * TL_WINDOW);
  tlRangeEl.value = String(t);
  tlTimeEl.textContent = fmtTime(t);
  if (!tlPlayheadEl.hidden) paintPlayhead();
}

function pauseForStepping() {
  ed.userPlaying = false;
  if (ed.instance && !ed.instance.paused) {
    ed.instance.pause();
    syncPlayButton();
  }
}

const seekLogged = (p: Promise<void>) => p.catch((e) => host.log(String((e as Error)?.message ?? e), "warn"));

/** 停在某时刻后，动画层的检视器（数值框 / 当前帧 / 关键帧高亮）要跟着刷新 */
function afterSeek(p: Promise<void>) {
  void seekLogged(p).then(() => {
    const n = host.selectedNode();
    if (n && ANIM_FIELDS.some((f) => isAnimated(n.obj, f))) host.renderInspector();
  });
}

tlRangeEl.addEventListener("pointerdown", () => (scrubbing = true));
tlRangeEl.addEventListener("pointerup", () => (scrubbing = false));
tlRangeEl.addEventListener("change", () => {
  scrubbing = false;
  if (ed.editor) afterSeek(ed.editor.seek(Number(tlRangeEl.value)));
});
tlRangeEl.addEventListener("input", () => {
  if (!ed.editor) return;
  const t = Number(tlRangeEl.value);
  tlTimeEl.textContent = fmtTime(t);
  void seekLogged(ed.editor.seek(t));
});
tlStartEl.onclick = () => {
  if (ed.editor) afterSeek(ed.editor.seek(0));
};
tlPrevEl.onclick = () => {
  if (!ed.editor) return;
  pauseForStepping();
  afterSeek(ed.editor.seek(Math.max(0, ed.editor.time - FRAME)));
};
tlNextEl.onclick = () => {
  if (!ed.editor) return;
  pauseForStepping();
  afterSeek(ed.editor.step(1, 60));
};
ed.tlSpeedEl.onchange = () => ed.editor?.setTimeScale(Number(ed.tlSpeedEl.value));

// ---------- 刻度尺定位 + 关键帧编辑（S5） ----------

/** 刻度尺上按下 / 拖动 = 定位当前时刻（与滑条、播放头同一坐标系） */
function rulerTimeAt(clientX: number): number {
  const box = tlTrackBox();
  const inner = Math.max(1, box.width - 14);
  const x = clientX - ed.tlDockEl.getBoundingClientRect().left - box.left - 7;
  return Math.max(0, Math.min(tlMax, (x / inner) * tlMax));
}

tlRulerEl.addEventListener("pointerdown", (e) => {
  if (!ed.editor || e.button !== 0) return;
  e.preventDefault();
  tlRulerEl.setPointerCapture(e.pointerId);
  scrubbing = true;
  let last = ed.editor.time;
  const seek = (ev: PointerEvent) => {
    last = rulerTimeAt(ev.clientX);
    tlTimeEl.textContent = fmtTime(last);
    void seekLogged(ed.editor!.seek(last));
  };
  seek(e);
  const move = (ev: PointerEvent) => seek(ev);
  const end = () => {
    tlRulerEl.removeEventListener("pointermove", move);
    tlRulerEl.removeEventListener("pointerup", end);
    tlRulerEl.removeEventListener("pointercancel", end);
    scrubbing = false;
    void seekLogged(ed.editor!.seek(last)).then(() => {
      const n = host.selectedNode();
      if (n && ANIM_FIELDS.some((f) => isAnimated(n.obj, f))) host.renderInspector();
    });
  };
  tlRulerEl.addEventListener("pointermove", move);
  tlRulerEl.addEventListener("pointerup", end);
  tlRulerEl.addEventListener("pointercancel", end);
});

// 选中关键帧后的键盘操作：Delete/Backspace 删除、←/→ ±1 帧（⇧ ±10）、Esc 取消选中。
// 必须注册在「Delete 删图层」那个全局监听（editor/main.ts 后段的 window keydown）之前，
// 并用捕获阶段 + stopImmediatePropagation 抢下，否则删关键帧会把整个图层一起删掉。
window.addEventListener(
  "keydown",
  (e) => {
    if (!ed.tlSel || !ed.editor || (e.target as HTMLElement)?.closest("#mt-panel")) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.key === "Delete" || e.key === "Backspace") deleteSelKey();
    else if (e.key === "ArrowLeft" || e.key === "ArrowRight") nudgeSelKey((e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 10 : 1));
    else if (e.key === "Escape") {
      clearTlSel();
      renderKeyMarks();
    } else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  },
  true,
);

// ---------- 导出 PNG（W3） ----------

ed.exportEl.onclick = async () => {
  if (!ed.editor || !ed.doc) return;
  ed.exportEl.disabled = true;
  try {
    const res = sceneResolution(ed.doc.scene);
    const blob = await ed.editor.capture(res ? { width: res.w, height: res.h } : {});
    const bmp = await createImageBitmap(blob);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${ed.doc.title.replace(/[\\/:*?"<>|]+/g, "_")}-${ed.editor.time.toFixed(2)}s.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    host.log(et("log.exported", { w: bmp.width, h: bmp.height, kb: Math.round(blob.size / 1024) }));
    bmp.close();
  } catch (e) {
    host.log(et("log.exportFailed", { msg: (e as Error).message }), "error");
  } finally {
    ed.exportEl.disabled = !ed.editor;
  }
};

// ---------- 录制为视频：逐帧 seek → 出图 → 编码（不丢帧，比实时慢） ----------

const recMenuEl = $<HTMLElement>("#rec-menu");
const recDurEl = $<HTMLInputElement>("#rec-duration");
const recFpsEl = $<HTMLSelectElement>("#rec-fps");
const recResEl = $<HTMLSelectElement>("#rec-res");
const recBarEl = $<HTMLProgressElement>("#rec-bar");
const recStartEl = $<HTMLButtonElement>("#rec-start");
let recording: AbortController | null = null;

/** 默认时长：最长那条动画的一个周期（没有动画时 10 秒），封顶 60 秒 */
function defaultRecordDuration(): number {
  let longest = 0;
  const walk = (nodes: LayerNode[]) => {
    for (const n of nodes) {
      const s = host.canAnimate(n) ? animSummary(n.obj) : null;
      if (s) longest = Math.max(longest, s.length);
      walk(n.children);
    }
  };
  if (ed.doc) walk(ed.doc.roots);
  return longest > 0 ? Math.min(60, Math.round(longest * 100) / 100) : 10;
}

function recordSize(): { w: number; h: number } {
  const res = (ed.doc?.scene && sceneResolution(ed.doc.scene)) || { w: 1920, h: 1080 };
  const long = Number(recResEl.value);
  if (!long) return res;
  const k = long / Math.max(res.w, res.h);
  return { w: Math.round(res.w * k), h: Math.round(res.h * k) };
}

function closeRecMenu() {
  if (recording) return;
  recMenuEl.hidden = true;
}

function openRecMenu() {
  if (!ed.doc?.scene || !ed.editor) return;
  recDurEl.value = String(defaultRecordDuration());
  recBarEl.hidden = true;
  recStartEl.disabled = false;
  const r = ed.packEl.getBoundingClientRect();
  recMenuEl.style.left = `${r.left}px`;
  recMenuEl.style.top = `${r.bottom + 2}px`;
  recMenuEl.hidden = false;
}
document.addEventListener("click", (e) => {
  if (!recMenuEl.hidden && !recMenuEl.contains(e.target as Node)) closeRecMenu();
});
$<HTMLButtonElement>("#rec-cancel").onclick = () => {
  if (recording) recording.abort();
  else closeRecMenu();
};
recStartEl.onclick = () => void recordScene();

async function recordScene() {
  if (!ed.doc?.scene || !ed.editor || recording) return;
  const recEd = ed.editor;
  const title = ed.doc.title;
  const duration = Math.min(600, Math.max(0.5, Number(recDurEl.value) || 10));
  const fps = Number(recFpsEl.value) || 30;
  const { w, h } = recordSize();
  pauseForStepping();
  const t0 = recEd.time;
  const ctl = new AbortController();
  recording = ctl;
  recStartEl.disabled = true;
  recBarEl.hidden = false;
  recBarEl.value = 0;
  let lastPct = -1;
  try {
    const out = await recordVideo({
      width: w,
      height: h,
      fps,
      duration,
      signal: ctl.signal,
      frameAt: (t) => recEd.captureFrame({ time: t, width: w, height: h, keepSize: true }),
      onProgress: (p) => {
        recBarEl.value = p;
        const pct = Math.floor(p * 10) * 10;
        if (pct === lastPct || pct >= 100) return;
        lastPct = pct;
        host.log(et("log.recording", { pct }));
      },
    });
    if (out.ext === "webm") host.log(et("log.recordWebm"), "warn");
    const url = URL.createObjectURL(out.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${title.replace(/[\\/:*?"<>|]+/g, "_")}.${out.ext}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    host.log(et("log.recorded", { frames: out.frames, mb: mb(out.blob.size), ext: out.ext }));
  } catch (e) {
    if (isCanceled(e) || ctl.signal.aborted) host.log(et("log.recordCanceled"), "warn");
    else host.log(et("log.recordFailed", { msg: (e as Error).message }), "error");
  } finally {
    recording = null;
    recMenuEl.hidden = true;
    if (ed.editor === recEd) await seekLogged(recEd.seek(t0));
  }
}

export { syncPlayButton, syncTimeline, resetTimelineRange, renderKeyMarks, tickTimeline, setTlDockH, clearTlSel, closeRecMenu, openRecMenu, pauseForStepping, afterSeek };
registerHost({
  syncPlayButton, syncTimeline, resetTimelineRange, renderKeyMarks, tickTimeline,
  setTlDockH, clearTlSel, closeRecMenu, openRecMenu, pauseForStepping, afterSeek,
  motion,
  seekLogged,
});
