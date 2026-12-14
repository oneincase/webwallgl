import { et } from "../i18n";
import { onChangeLang } from "../../bench/i18n";

/** Navigation is a view transform only. The WebGL surface and exported frames retain their original resolution. */
export function canvasTools(viewport: HTMLElement, stage: HTMLElement, modeChanged: (mode: string) => void) {
  const bar = document.createElement("div");
  bar.className = "ed-canvas-tools";
  bar.innerHTML = `
    <select id="ws-mode" data-et-title="ws.mode">
      <option value="base" data-et="ws.base"></option><option value="anim" data-et="ws.anim"></option>
      <option value="fx" data-et="ws.fx"></option><option value="logic" data-et="ws.logic"></option>
    </select>
    <button data-action="pan" data-et-title="ws.pan" aria-pressed="false">✥</button>
    <button data-action="out" data-et-title="ws.zoom">−</button>
    <button data-action="fit" data-et-title="ws.fit">100%</button>
    <button data-action="in" data-et-title="ws.zoom">+</button>
    <button data-action="grid" data-et-title="ws.grid" aria-pressed="false">▦</button>
    <button data-action="rulers" data-et-title="ws.rulers" aria-pressed="false">⌗</button>
    <button data-action="safe" data-et-title="ws.safe" aria-pressed="false">⊡</button>
    <select id="ws-crop" data-et-title="ws.screen">
      <option value="" data-et="ws.screen"></option><option value="9:16">9:16</option>
      <option value="21:9">21:9</option><option value="32:9">32:9</option><option value="split" data-et="ws.split"></option>
    </select>
    <button data-action="snap" data-et-title="ws.snap" aria-pressed="true">⊞</button>`;
  document.querySelector("#ed-center .wb-panel-head")!.append(bar);
  const mode = bar.querySelector("select")!;
  const crop = bar.querySelector<HTMLSelectElement>("#ws-crop")!;
  const button = (key: string) => bar.querySelector<HTMLButtonElement>(`[data-action="${key}"]`)!;
  const enabled = (key: string) => button(key).getAttribute("aria-pressed") === "true";
  const translate = () => {
    for (const opt of bar.querySelectorAll<HTMLOptionElement>("option[data-et]")) opt.textContent = et(opt.dataset.et!);
    for (const el of bar.querySelectorAll<HTMLElement>("[data-et-title]")) {
      el.title = et(el.dataset.etTitle!);
      el.setAttribute("aria-label", el.title);
    }
  };
  translate();
  onChangeLang(translate);
  const store = (key: string, value: string) => {
    try {
      localStorage.setItem("wwgl.view." + key, value);
    } catch {
      /* private browsing */
    }
  };
  try {
    for (const key of ["grid", "rulers", "safe", "snap"]) {
      const v = localStorage.getItem("wwgl.view." + key);
      if (v !== null) button(key).setAttribute("aria-pressed", v);
    }
    const saved = localStorage.getItem("wwgl.view.mode");
    if (saved && Array.from(mode.options).some((o) => o.value === saved)) mode.value = saved;
  } catch {
    /* use defaults */
  }
  mode.onchange = () => {
    store("mode", mode.value);
    modeChanged(mode.value);
  };
  let scale = 1,
    x = 0,
    y = 0,
    space = false;
  let pan: { id: number; x: number; y: number } | null = null;
  function paint() {
    stage.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
    button("fit").textContent = Math.round(scale * 100) + "%";
    viewport.classList.toggle("ed-panning", space || !!pan || enabled("pan"));
  }
  function zoom(factor: number, cx = 0, cy = 0) {
    const next = Math.max(0.2, Math.min(8, scale * factor));
    x = cx + ((x - cx) * next) / scale;
    y = cy + ((y - cy) * next) / scale;
    scale = next;
    paint();
  }
  function reset() {
    scale = 1;
    x = y = 0;
    paint();
  }
  bar.addEventListener("click", (e) => {
    const key = (e.target as HTMLElement).dataset.action;
    if (!key) return;
    if (key === "fit") return reset();
    if (key === "in" || key === "out") return zoom(key === "in" ? 1.25 : 0.8);
    button(key).setAttribute("aria-pressed", String(!enabled(key)));
    if (key !== "pan") store(key, String(enabled(key)));
    paint();
  });
  viewport.addEventListener(
    "wheel",
    (e) => {
      if (e.altKey || !e.deltaY || e.target instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      const r = viewport.getBoundingClientRect();
      zoom(Math.exp(-Math.sign(e.deltaY) * 0.14), e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
    },
    { passive: false },
  );
  window.addEventListener(
    "keydown",
    (e) => {
      if (
        e.code !== "Space" ||
        document.querySelector("dialog[open]") ||
        (e.target as HTMLElement).closest("input,select,textarea,button,[contenteditable]")
      )
        return;
      // Only consume Space while hovering the canvas. Keep the global transport shortcut elsewhere.
      if (space || viewport.matches(":hover")) {
        e.stopImmediatePropagation();
        e.preventDefault();
        space = true;
        paint();
      }
    },
    true,
  );
  window.addEventListener("keyup", (e) => {
    if (e.code === "Space") {
      space = false;
      paint();
    }
  });
  window.addEventListener("blur", () => {
    space = false;
    pan = null;
    paint();
  });
  viewport.addEventListener(
    "pointerdown",
    (e) => {
      if (e.button !== 1 && !(e.button === 0 && (space || enabled("pan")))) return;
      e.stopPropagation();
      e.preventDefault();
      pan = { id: e.pointerId, x: e.clientX - x, y: e.clientY - y };
      viewport.setPointerCapture(e.pointerId);
      paint();
    },
    true,
  );
  viewport.addEventListener("pointermove", (e) => {
    if (pan?.id !== e.pointerId) return;
    x = e.clientX - pan.x;
    y = e.clientY - pan.y;
    paint();
  });
  viewport.addEventListener("lostpointercapture", (e) => {
    if (pan?.id === e.pointerId) {
      pan = null;
      paint();
    }
  });
  function guides(ctx: CanvasRenderingContext2D, w: number, h: number, dpr: number) {
    if (!crop.value && !enabled("grid") && !enabled("safe") && !enabled("rulers")) return;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.strokeStyle = "rgba(190,215,255,.38)";
    ctx.lineWidth = 1 / scale;
    if (crop.value === "split") {
      ctx.fillStyle = "#ffcb67";
      ctx.fillRect(w / 2, 0, 1 / scale, h);
    } else if (crop.value) {
      const [a, b] = crop.value.split(":").map(Number);
      const cw = Math.min(w, (h * a) / b),
        ch = Math.min(h, (w * b) / a);
      ctx.fillStyle = "rgba(0,0,0,.55)";
      ctx.beginPath();
      ctx.rect(0, 0, w, h);
      ctx.rect((w - cw) / 2, (h - ch) / 2, cw, ch);
      ctx.fill("evenodd");
      ctx.strokeRect((w - cw) / 2, (h - ch) / 2, cw, ch);
    }
    if (enabled("grid")) {
      ctx.beginPath();
      for (let i = 1; i < 12; i++) {
        ctx.moveTo((w * i) / 12, 0);
        ctx.lineTo((w * i) / 12, h);
        ctx.moveTo(0, (h * i) / 12);
        ctx.lineTo(w, (h * i) / 12);
      }
      ctx.stroke();
    }
    if (enabled("safe")) {
      ctx.setLineDash([5 / scale, 4 / scale]);
      ctx.strokeStyle = "#ffcb67";
      for (const p of [0.05, 0.1]) ctx.strokeRect(w * p, h * p, w * (1 - 2 * p), h * (1 - 2 * p));
    }
    if (enabled("rulers")) {
      ctx.font = 10 / scale + "px monospace";
      ctx.fillStyle = "#fff";
      ctx.shadowColor = "#000";
      ctx.shadowBlur = 3;
      for (let i = 0; i < 10; i++) {
        ctx.fillText(i * 10 + "%", (w * i) / 10 + 2 / scale, 12 / scale);
        if (i) ctx.fillText(i * 10 + "%", 2 / scale, (h * i) / 10);
      }
    }
    ctx.restore();
  }
  return {
    reset,
    guides,
    get scale() {
      return scale;
    },
    get snap() {
      return enabled("snap");
    },
    mode,
  };
}
