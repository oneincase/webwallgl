import { et } from "../i18n";
import type { Track, Change, KeyRef, Tangent } from "../motion";

// WE uses multiples of one third of the time span for X and absolute
// value offsets for Y. Keep the handles on the same half-span as the sampler.
export function curveEditor(
  host: HTMLElement,
  track: Track,
  channel: number,
  commit: (ref: KeyRef, change: Change) => void,
) {
  host.replaceChildren();
  const keys = track.channels[channel];
  if (!keys || keys.length < 2) {
    host.textContent = et("mt.segment");
    return;
  }
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const width = Math.max(280, host.clientWidth),
    height = Math.max(110, host.clientHeight);
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("preserveAspectRatio", "none");
  host.append(svg);
  const values = keys.flatMap((k) => [
    Number(k.value),
    ...[k.front, k.back].map((h) => Number(k.value) + (h?.enabled ? Number(h.y) || 0 : 0)),
  ]);
  const min = Math.min(...values),
    max = Math.max(...values);
  const span = Math.max(1e-6, max - min) || 1;
  const dy = (height - 44) / (max === min ? 2 : span);
  const x = (frame: number) =>
    42 + ((width - 64) * (frame - keys[0].frame)) / (keys[keys.length - 1].frame - keys[0].frame || 1);
  const y = (value: number) => height / 2 + ((max + min) / 2 - value) * dy;
  function shape(tag: string, attrs: Record<string, number | string>) {
    const el = document.createElementNS(svg.namespaceURI!, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.append(el);
    return el;
  }
  for (const v of new Set([min, max])) {
    shape("line", { x1: 40, x2: width, y1: y(v), y2: y(v), stroke: "var(--wb-line)" });
    shape("text", { x: 2, y: y(v) + 4, fill: "currentColor", "font-size": 10 }).textContent = String(+v.toFixed(3));
  }
  for (let j = 1; j < keys.length; j++) {
    const a = keys[j - 1],
      b = keys[j];
    const left = x(a.frame),
      right = x(b.frame),
      third = (right - left) / 3;
    if (!(third > 0)) continue;
    const path = shape("path", { stroke: "var(--wb-accent)", fill: "none", "stroke-width": 2 });
    const render = () =>
      path.setAttribute("d", `M${left} ${y(a.value)} C${front.x} ${front.y} ${back.x} ${back.y} ${right} ${y(b.value)}`);
    function handle(side: "front" | "back") {
      const first = side === "front",
        k = first ? a : b,
        h = k[side];
      const x0 = first ? left : right,
        y0 = y(k.value),
        sign = first ? 1 : -1;
      const pt = {
        x: x0 + sign * third * (h?.enabled ? Math.min(1.5, Math.abs(h.x) || 0) : 1),
        y: h?.enabled ? y(Number(k.value) + (Number(h.y) || 0)) : y0 + (sign * (y(b.value) - y(a.value))) / 3,
      };
      const line = shape("line", { x1: x0, y1: y0, stroke: "currentColor", opacity: 0.45 });
      const knob = shape("circle", {
        r: 4.5,
        fill: "var(--wb-bg-1)",
        stroke: "#f5ae52",
        "stroke-width": 2,
        "data-side": side,
      });
      const paint = () => {
        knob.setAttribute("cx", String(pt.x));
        knob.setAttribute("cy", String(pt.y));
        line.setAttribute("x2", String(pt.x));
        line.setAttribute("y2", String(pt.y));
      };
      paint();
      knob.addEventListener("pointerdown", (event) => {
        const e = event as PointerEvent;
        if (track.locked || e.button) return;
        e.preventDefault();
        knob.setPointerCapture(e.pointerId);
        const r = svg.getBoundingClientRect();
        let draft: Tangent | null = null;
        const move = (ev: Event) => {
          const p = ev as PointerEvent;
          const ratio = Math.max(0, Math.min(1.5, (sign * (((p.clientX - r.left) * width) / r.width - x0)) / third));
          pt.x = x0 + sign * third * ratio;
          pt.y = Math.max(4, Math.min(height - 4, ((p.clientY - r.top) * height) / r.height));
          draft = { x: sign * ratio, y: (y0 - pt.y) / dy, enabled: true };
          paint();
          render();
        };
        const end = (ev: Event) => {
          knob.removeEventListener("pointermove", move);
          knob.removeEventListener("pointerup", end);
          knob.removeEventListener("pointercancel", end);
          if (draft && ev.type === "pointerup")
            commit({ track: track.id, frame: k.frame }, { type: "handle", side, channel, handle: draft });
          else curveEditor(host, track, channel, commit);
        };
        knob.addEventListener("pointermove", move);
        knob.addEventListener("pointerup", end);
        knob.addEventListener("pointercancel", end);
      });
      return pt;
    }
    const front = handle("front"),
      back = handle("back");
    render();
  }
  for (const k of keys) {
    const px = x(k.frame),
      py = y(k.value);
    shape("rect", { x: px - 3, y: py - 3, width: 6, height: 6, fill: "var(--wb-accent)", "pointer-events": "none" });
    shape("text", { x: px, y: height - 4, "text-anchor": "middle", fill: "currentColor", "font-size": 10 }).textContent =
      k.frame + "f";
  }
}
