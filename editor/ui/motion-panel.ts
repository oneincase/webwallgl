import { et } from "../i18n";
import {
  tracksOf,
  copyFrames,
  editFrames,
  frames,
  keyId,
  type Track,
  type Fragment,
  type KeyRef,
  type Preset,
  type Change,
} from "../motion";
import type { LayerNode } from "../doc";
import type { AnimField } from "../keyframes";
import { curveEditor } from "./curve-editor";

type Host = {
  roots: () => LayerNode[];
  locked: (n: LayerNode) => boolean;
  time: () => number;
  seek: (t: number) => void;
  edit: (fn: () => boolean) => void;
  label: (field: AnimField) => string;
  warn: () => void;
  activate: () => void;
};

export function motionPanel(dock: HTMLElement, host: Host) {
  const open = document.createElement("button");
  open.type = "button";
  open.id = "mt-open";
  open.className = "ed-btn";
  open.dataset.et = "mt.open";
  open.textContent = et("mt.open");
  document.getElementById("ed-timeline")!.append(open);
  const panel = document.createElement("div");
  panel.id = "mt-panel";
  panel.tabIndex = 0;
  panel.hidden = true;
  dock.append(panel);
  let selected: KeyRef[] = [],
    clip: Fragment[] = [],
    tracks: Track[] = [];
  let active = "",
    channel = 0,
    curve = false,
    zoom = 1,
    loop = false,
    auto = false,
    path = false;
  let start = 0,
    end = 3,
    span = 3;
  let head: HTMLElement | null = null;
  let dragging = false;
  let pendingRender = false;
  const startDrag = (
    el: HTMLElement,
    e: PointerEvent,
    move: (x: number, y: number) => void,
    end: (x: number, y: number) => void,
  ) => {
    dragging = true;
    drag(el, e, move, end, () => {
      dragging = false;
      if (pendingRender) {
        pendingRender = false;
        render();
      }
    });
  };
  const button = (key: string) => panel.querySelector<HTMLButtonElement>(`[data-tool="${key}"]`)!;
  const tool = (key: string, label: string, tip: string, pressed?: boolean) =>
    `<button type="button" data-tool="${key}" title="${et(tip)}" aria-label="${et(tip)}" ${pressed === undefined ? "" : `aria-pressed="${pressed}"`}>${label}</button>`;
  function highlight() {
    const ids = new Set(selected.map(keyId));
    for (const dot of panel.querySelectorAll<HTMLElement>(".mt-key"))
      dot.classList.toggle("picked", ids.has(dot.dataset.key!));
    const count = panel.querySelector("output");
    if (count) count.textContent = et("mt.keys", { n: selected.length });
    for (const key of ["copy", "delete"]) button(key).disabled = !selected.length;
    button("paste").disabled = !clip.length;
    for (const el of panel.querySelectorAll<HTMLSelectElement>("[data-set]")) {
      el.disabled = !selected.length;
      if (el.disabled) el.title = et("mt.needKeys");
      else el.title = et("mt." + el.dataset.set);
    }
  }
  function apply(change: Change, refs = selected) {
    if (change.type !== "paste" && !refs.length) return;
    host.edit(() => {
      const result = editFrames(tracks, refs, change);
      if (!result) {
        host.warn();
        render();
        return false;
      }
      selected = result;
      return true;
    });
  }
  function copy() {
    clip = copyFrames(tracks, selected);
    highlight();
  }
  function paste() {
    if (clip.length) apply({ type: "paste", clip, seconds: host.time() });
  }
  function toggle(show: boolean) {
    panel.hidden = !show;
    open.setAttribute("aria-pressed", String(show));
    dock.classList.toggle("mt-active", show);
    if (show) host.activate();
    else {
      auto = false;
      loop = false;
      path = false;
      head = null;
      dragging = false;
      pendingRender = false;
      selected = [];
      tracks = [];
      panel.replaceChildren();
    }
    render();
  }
  open.setAttribute("aria-pressed", "false");
  open.onclick = () => toggle(panel.hidden);
  function render() {
    if (panel.hidden) return;
    if (dragging) {
      pendingRender = true;
      return;
    }
    pendingRender = false;
    const scroll = panel.querySelector(".mt-scroll");
    const sx = scroll?.scrollLeft ?? 0,
      sy = scroll?.scrollTop ?? 0;
    const focus = panel.contains(document.activeElement);
    tracks = tracksOf(host.roots(), host.locked);
    const current = tracks.find((t) => t.id === active) ?? tracks[0];
    active = current?.id ?? "";
    if (!current?.channels[channel]) channel = 0;
    const valid = new Set(tracks.flatMap((t) => frames(t).map((f) => keyId({ track: t.id, frame: f }))));
    selected = selected.filter((k) => valid.has(keyId(k)));
    head = null;
    panel.innerHTML = `<div class="ed-track-tools">
      ${tool("curve", et("mt.graph"), "mt.graph", curve)}
      ${tool("auto", et("mt.auto"), "mt.auto", auto)}
      ${tool("path", "⌁", "mt.path", path)}
      ${tool("loop", "↻", "mt.loop", loop)}
      <input data-at="start" type="number" min="0" step=".1" value="${start}" title="${et("mt.start")}">–
      <input data-at="end" type="number" min="0" step=".1" value="${end}" title="${et("mt.end")}">s
      ${tool("copy", "⧉", "mt.copy")}${tool("paste", "⇥", "mt.paste")}${tool("delete", "×", "mt.delete")}
      <select data-set="preset" title="${et("mt.preset")}"><option value="">${et("mt.preset")}</option>${["linear", "in", "out", "smooth"].map((k) => `<option value="${k}">${et("mt." + k)}</option>`).join("")}</select>
      <select data-set="scale" title="${et("mt.scale")}"><option value="">↔ %</option>${[50, 75, 125, 150, 200].map((n) => `<option value="${n}">${n}%</option>`).join("")}</select>
      ${tool("out", "−", "mt.zoom")}${tool("in", "+", "mt.zoom")}<output></output></div>`;
    for (const key of ["in", "out"]) button(key).disabled = curve;
    button("curve").onclick = () => {
      curve = !curve;
      render();
    };
    button("auto").onclick = () => {
      auto = !auto;
      render();
    };
    button("path").onclick = () => {
      path = !path;
      render();
    };
    button("loop").onclick = () => {
      loop = !loop;
      render();
    };
    button("copy").onclick = copy;
    button("paste").onclick = paste;
    button("delete").onclick = () => apply({ type: "delete" });
    button("in").onclick = () => {
      zoom = Math.min(16, zoom * 1.5);
      render();
    };
    button("out").onclick = () => {
      zoom = Math.max(1, zoom / 1.5);
      render();
    };
    for (const input of panel.querySelectorAll<HTMLInputElement>("[data-at]")) {
      input.onchange = () => {
        const n = input.valueAsNumber;
        if (Number.isFinite(n) && n >= 0) {
          if (input.dataset.at === "start" && n < end) start = n;
          if (input.dataset.at === "end" && n > start) end = n;
        }
        render();
      };
    }
    for (const sel of panel.querySelectorAll<HTMLSelectElement>("[data-set]"))
      sel.onchange = () => {
        const v = sel.value;
        sel.value = "";
        if (!v || !selected.length) return;
        if (sel.dataset.set === "scale") apply({ type: "move", seconds: 0, scale: Number(v) / 100 });
        else apply({ type: "preset", preset: v as Preset });
      };
    if (!tracks.length) {
      const hint = document.createElement("p");
      hint.textContent = et("tl.noLanes");
      panel.append(hint);
    } else if (curve) {
      const picker = document.createElement("select");
      picker.title = et("mt.track");
      for (const [i, t] of tracks.entries())
        t.channels.forEach((_, j) => {
          const opt = new Option(
            `${t.node.name} · ${host.label(t.field)}${t.channels.length > 1 ? " · " + ("XYZW"[j] ?? j) : ""}`,
            i + ":" + j,
          );
          opt.selected = t.id === active && channel === j;
          picker.add(opt);
        });
      picker.onchange = () => {
        const [i, j] = picker.value.split(":").map(Number);
        active = tracks[i].id;
        channel = j;
        render();
      };
      const graph = document.createElement("div");
      graph.className = "mt-graph";
      panel.append(picker, graph);
      curveEditor(graph, current, channel, (ref, change) => apply(change, [ref]));
    } else {
      const scroller = document.createElement("div");
      scroller.className = "mt-scroll";
      const sheet = document.createElement("div");
      sheet.className = "mt-sheet";
      sheet.style.width = zoom * 100 + "%";
      scroller.append(sheet);
      panel.append(scroller);
      span = Math.max(1, end, ...tracks.map((t) => t.length / t.fps));
      const ruler = document.createElement("div");
      ruler.className = "mt-ruler";
      sheet.append(ruler);
      const step = Math.max(0.1, Math.ceil(((span * 70) / Math.max(100, sheet.clientWidth - 140)) * 10) / 10);
      for (let i = 0; i < span / step; i++) {
        const tick = document.createElement("span");
        tick.style.left = ((i * step) / span) * 100 + "%";
        tick.textContent = +(i * step).toFixed(2) + "s";
        ruler.append(tick);
      }
      ruler.onclick = (e) => host.seek(((e.clientX - ruler.getBoundingClientRect().left) / ruler.clientWidth) * span);
      if (loop) {
        const range = document.createElement("div");
        range.className = "mt-range";
        range.style.left = (start / span) * 100 + "%";
        range.style.width = ((end - start) / span) * 100 + "%";
        ruler.append(range);
      }
      const refs = new Map<HTMLElement, KeyRef>();
      for (const t of tracks) {
        const row = document.createElement("div");
        row.className = "mt-track";
        const name = document.createElement("button");
        name.textContent = (t.locked ? "🔒 " : "") + (t.node.name || "#" + t.node.id) + " · " + host.label(t.field);
        name.title = name.textContent;
        name.onclick = () => {
          active = t.id;
          curve = true;
          render();
        };
        const lane = document.createElement("div");
        lane.className = "mt-lane";
        lane.style.setProperty("--end", (t.length / t.fps / span) * 100 + "%");
        for (const frame of frames(t)) {
          const ref = { track: t.id, frame };
          const dot = document.createElement("button");
          dot.className = "mt-key";
          dot.dataset.key = keyId(ref);
          dot.title = name.textContent + " · " + frame + "f";
          dot.style.left = (frame / t.fps / span) * 100 + "%";
          refs.set(dot, ref);
          dot.onpointerdown = (e) => {
            if (e.button) return;
            e.stopPropagation();
            e.preventDefault();
            panel.focus({ preventScroll: true });
            active = t.id;
            const picked = selected.some((k) => keyId(k) === keyId(ref));
            if (e.shiftKey || e.metaKey || e.ctrlKey) {
              selected = picked ? selected.filter((k) => keyId(k) !== keyId(ref)) : [...selected, ref];
              highlight();
              return;
            }
            if (!picked) selected = [ref];
            highlight();
            const dots = Array.from(panel.querySelectorAll<HTMLElement>(".mt-key.picked"));
            startDrag(
              dot,
              e,
              (dx) => {
                for (const el of dots) el.style.translate = dx + "px 0";
              },
              (dx) => {
                for (const el of dots) el.style.translate = "";
                if (Math.abs(dx) < 3) {
                  selected = [ref];
                  highlight();
                  host.seek(frame / t.fps);
                } else apply({ type: "move", scale: 1, seconds: (dx / lane.clientWidth) * span });
              },
            );
          };
          dot.onkeydown = (e) => {
            if (e.key === "Enter") {
              selected = [ref];
              highlight();
              host.seek(frame / t.fps);
            }
          };
          lane.append(dot);
        }
        row.append(name, lane);
        sheet.append(row);
      }
      sheet.onpointerdown = (e) => {
        if (e.button || !(e.target as HTMLElement).classList.contains("mt-lane")) return;
        e.preventDefault();
        panel.focus({ preventScroll: true });
        const box = document.createElement("div");
        box.className = "mt-marquee";
        sheet.append(box);
        const sr = sheet.getBoundingClientRect();
        const old = e.shiftKey ? selected : [];
        startDrag(
          sheet,
          e,
          (dx, dy) => {
            const left = e.clientX + Math.min(dx, 0),
              top = e.clientY + Math.min(dy, 0);
            Object.assign(box.style, {
              left: left - sr.left + "px",
              top: top - sr.top + "px",
              width: Math.abs(dx) + "px",
              height: Math.abs(dy) + "px",
            });
            const next = new Map(old.map((k) => [keyId(k), k]));
            for (const [el, k] of refs) {
              const r = el.getBoundingClientRect();
              if (r.right >= left && r.left <= left + Math.abs(dx) && r.bottom >= top && r.top <= top + Math.abs(dy))
                next.set(keyId(k), k);
            }
            selected = [...next.values()];
            highlight();
          },
          (dx, dy) => {
            box.remove();
            if (!dx && !dy) {
              selected = [];
              highlight();
            }
          },
        );
      };
      head = document.createElement("div");
      head.className = "mt-head";
      sheet.append(head);
      scroller.scrollLeft = sx;
      scroller.scrollTop = sy;
      scroller.title = et("mt.hint");
    }
    highlight();
    if (focus) panel.focus({ preventScroll: true });
  }
  panel.onkeydown = (e) => {
    if ((e.target as HTMLElement).matches("input,select")) return;
    if (["ArrowUp", "ArrowDown"].includes(e.key)) {
      e.stopPropagation();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "c") copy();
    else if (mod && e.key.toLowerCase() === "v") paste();
    else if (e.key === "Delete" || e.key === "Backspace") apply({ type: "delete" });
    else if (e.key === "Escape") {
      selected = [];
      highlight();
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && selected.length) {
      const t = tracks.find((t) => t.id === selected[0].track);
      if (t) apply({ type: "move", seconds: ((e.shiftKey ? 10 : 1) * (e.key === "ArrowRight" ? 1 : -1)) / t.fps, scale: 1 });
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return {
    toggle,
    render,
    reset() {
      selected = [];
      clip = [];
      active = "";
      channel = 0;
      curve = loop = path = auto = false;
      start = 0;
      end = 3;
      zoom = 1;
    },
    get auto() {
      return auto && !panel.hidden;
    },
    get path() {
      return path && !panel.hidden;
    },
    tick(time: number, playing: boolean) {
      if (head) head.style.left = `calc(128px + (100% - 144px) * ${Math.min(1, time / span)})`;
      if (loop && playing && !panel.hidden && (time >= end || time < start)) return start;
      return null;
    },
  };
}

function drag(
  el: HTMLElement,
  e: PointerEvent,
  move: (x: number, y: number) => void,
  end: (x: number, y: number) => void,
  onDone?: () => void,
) {
  el.setPointerCapture(e.pointerId);
  el.onpointermove = (p) => move(p.clientX - e.clientX, p.clientY - e.clientY);
  el.onpointerup = (p) => {
    el.onpointermove = null;
    el.onpointerup = null;
    el.onpointercancel = null;
    try {
      end(p.clientX - e.clientX, p.clientY - e.clientY);
    } finally {
      onDone?.();
    }
  };
  el.onpointercancel = () => {
    el.onpointermove = null;
    el.onpointerup = null;
    el.onpointercancel = null;
    try {
      move(0, 0);
      el.querySelector(".mt-marquee")?.remove();
    } finally {
      onDone?.();
    }
  };
}
