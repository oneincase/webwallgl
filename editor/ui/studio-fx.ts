import { button, el, row, tr, type Page } from "./studio";
import { effectById, effectFiles, addEffect, effectDirOf } from "../effects";
import { parseParticleFile, particleFieldViews, parseVec, setParticleField, serializeParticleFile } from "../particle-params";
import { sceneSize } from "../particles";
import type { LayerNode, SceneObject } from "../doc";
import { getLang } from "../../bench/i18n";
type Point = [number, number];
type Host = {
  locked: (id: LayerNode["id"]) => boolean;
  title: (id: string) => string;
  apply: (node: LayerNode, mutate: (obj: SceneObject) => boolean, files: ReturnType<typeof effectFiles>, owner: string) => void;
  add: (preset: string) => void;
  write: (path: string, before: Uint8Array, after: Uint8Array) => void;
  texture: (node: LayerNode) => Promise<string | null>;
};
function canvas() {
  const c = el("canvas");
  c.width = 640;
  c.height = 360;
  return c;
}
function point(e: PointerEvent, c: HTMLCanvasElement): Point {
  const b = c.getBoundingClientRect();
  return [(e.clientX - b.x) / b.width, (e.clientY - b.y) / b.height].map((v) => Math.max(0, Math.min(1, v))) as Point;
}
function slider(low: number, high: number, val: number) {
  const r = el("input");
  r.type = "range";
  r.min = String(low);
  r.max = String(high);
  r.value = String(val);
  return r;
}
const options = ["tint", "wave", "pulse", "blur"];
// Bake a bounded UV brush into a separate single-pass shader. Source assets stay unchanged.
export function maskedEffect(id: string, points: Point[], radius: number) {
  const d = effectById(id);
  if (
    !options.includes(id) ||
    !d ||
    !d.frag ||
    d.passes?.length ||
    !points.length ||
    points.length > 48 ||
    !Number.isFinite(radius) ||
    radius <= 0 ||
    radius > 1
  )
    throw Error("Invalid mask");
  const brush = points
    .map(([x, y]) => {
      if (![x, y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) throw Error("Invalid UV");
      return (
        "wwDistance = min(wwDistance, length((v_TexCoord - vec2(" +
        x.toFixed(5) +
        ", " +
        y.toFixed(5) +
        ")) * vec2(1.77778, 1.0)));"
      );
    })
    .join("\n");
  const frag = d.frag.replace(
    /}\s*$/,
    `
 float wwDistance = 3.0;
 ${brush}
 gl_FragColor = mix(gl_FragColor, texSample2D(g_Texture0,v_TexCoord), smoothstep(${(radius * 0.8).toFixed(5)},${radius.toFixed(5)},wwDistance));
 }`,
  );
  return { ...d, id: "brush_" + id + "_" + crypto.randomUUID().replaceAll("-", ""), frag };
}
export async function fxPage(p: Page, h: Host) {
  const { body, node, signal } = p;
  body.append(
    row(
      el("span", tr("新增粒子", "Add particles")),
      ...["snow", "rain", "embers", "bokeh"].map((id, i) =>
        button([tr("雪", "Snow"), tr("雨", "Rain"), tr("火星", "Embers"), tr("光斑", "Bokeh")][i], () => {
          h.add(id);
          p.refresh();
        }),
      ),
    ),
  );
  if (!node || h.locked(node.id)) {
    body.append(el("p", tr("请选择未锁定的图层", "Select an unlocked layer")));
    return;
  }
  const n = node;
  if (typeof n.obj.particle === "string") return emitter(p, h, n.obj.particle);
  if (!["image", "text", "model"].includes(n.kind)) {
    body.append(el("p", tr("请选择图片、文字或粒子", "Select an image, text or particles")));
    return;
  }
  const c = canvas(),
    src = canvas(),
    ctx = c.getContext("2d")!,
    source = src.getContext("2d")!;
  let id = "wave",
    compare = false;
  const pts: Point[] = [],
    radius = slider(2, 35, 12),
    status = el("small"),
    bar = row();
  function menu() {
    bar.replaceChildren(
      ...options.map((v) =>
        button(
          h.title(v),
          () => {
            id = v;
            menu();
          },
          id === v,
        ),
      ),
    );
  }
  menu();
  const store = "wwgl.studio.masks.v1";
  const saved = JSON.parse(localStorage.getItem(store) ?? "[]") as { name: string; id: string; points: Point[]; radius: string }[];
  const presets = el("select");
  presets.append(new Option(tr("画笔预设", "Brush presets"), ""));
  for (const [i, v] of saved.entries()) presets.append(new Option(v.name, String(i)));
  presets.onchange = () => {
    if (!presets.value) return;
    const item = saved[+presets.value];
    if (!options.includes(item.id)) return;
    id = item.id;
    radius.value = item.radius;
    pts.splice(0, pts.length, ...item.points.slice(0, 48));
    menu();
  };

  const fill = source.createLinearGradient(0, 0, 640, 360);
  fill.addColorStop(0, "#09455e");
  fill.addColorStop(1, "#e8a079");
  source.fillStyle = fill;
  source.fillRect(0, 0, 640, 360);
  source.font = "bold 52px system-ui";
  source.fillStyle = "#fff";
  source.fillText(n.name.slice(0, 15), 48, 186);
  body.append(
    el("h4", n.name),
    bar,
    row(
      presets,
      button(tr("保存预设", "Save preset"), () => {
        const name = prompt(tr("预设名", "Preset name"), h.title(id));
        if (!name) return;
        const i = saved.length;
        saved.push({ name, id, points: structuredClone(pts), radius: radius.value });
        localStorage.setItem(store, JSON.stringify(saved));
        presets.append(new Option(name, String(i)));
        presets.value = String(i);
      }),
      button(tr("删除预设", "Delete preset"), () => {
        if (presets.value && confirm(tr("删除预设？", "Delete preset?"))) {
          saved.splice(+presets.value, 1);
          localStorage.setItem(store, JSON.stringify(saved));
          p.refresh();
        }
      }),
    ),
    el(
      "p",
      tr(
        "效果示意 · 拖动画笔限定作用区域，留空应用到整层",
        "Approximate preview · paint a region or leave blank for the whole layer",
      ),
    ),
    c,
    row(
      el("label", tr("半径", "Radius")),
      radius,
      status,
      button(tr("清空", "Clear"), () => (pts.length = 0)),
      button(tr("对比", "Compare"), () => (compare = !compare)),
      button(
        tr("添加效果", "Add effect"),
        () => {
          const d = pts.length ? maskedEffect(id, pts, +radius.value / 100) : effectById(id)!;
          const path = "effects/" + effectDirOf(d) + "/effect.json";
          h.apply(
            n,
            (o) => {
              const index = addEffect(o, id);
              if (index === null) return false;
              (o.effects as { file: string }[])[index].file = path;
              return true;
            },
            effectFiles(d, getLang()),
            path,
          );
          p.close();
        },
        true,
      ),
    ),
  );
  function dot(e: PointerEvent) {
    const q = point(e, c),
      last = pts.at(-1);
    if (pts.length < 48 && (!last || Math.hypot(last[0] - q[0], last[1] - q[1]) > 0.02)) pts.push(q);
  }
  c.onpointerdown = (e) => {
    c.setPointerCapture(e.pointerId);
    dot(e);
  };
  c.onpointermove = (e) => {
    if (c.hasPointerCapture(e.pointerId)) dot(e);
  };
  function draw(t: number) {
    if (signal.aborted) return;
    ctx.drawImage(src, 0, 0);
    ctx.save();
    status.textContent = pts.length + " / 48";
    if (pts.length) {
      ctx.beginPath();
      for (const [x, y] of pts) {
        ctx.moveTo(x * 640 + 3.6 * +radius.value, y * 360);
        ctx.arc(x * 640, y * 360, 3.6 * +radius.value, 0, Math.PI * 2);
      }
      ctx.clip();
    }
    if (!compare) {
      if (id === "wave") {
        for (let i = 0; i < 360; i += 2)
          ctx.drawImage(src, 0, i, 640, 2, -13 * Math.sin((i * Math.PI) / 45 + t * 0.00628), i, 640, 2);
      } else if (id === "blur") {
        ctx.filter = "blur(2px)";
        ctx.drawImage(src, 0, 0);
      } else {
        ctx.fillStyle = id === "tint" ? "#ff733380" : "rgba(0,0,0," + (0.25 + 0.25 * Math.sin(t * 0.00314)) + ")";
        ctx.fillRect(0, 0, 640, 360);
      }
    }
    ctx.restore();
    requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
  const path = await h.texture(n).catch(() => null);
  if (path && !signal.aborted) {
    const data = await p.assets.read(path);
    if (data) {
      const img = await createImageBitmap(new Blob([data.slice()])).catch(() => null);
      if (img) {
        source.clearRect(0, 0, 640, 360);
        source.drawImage(img, 0, 0, 640, 360);
        img.close();
      }
    }
  }
}
async function emitter(p: Page, h: Host, path: string) {
  const data = await p.assets.read(path);
  if (!data || p.signal.aborted) return;
  const file = parseParticleFile(new TextDecoder().decode(data));
  if (!file) return;
  const views = particleFieldViews(file),
    field = (k: string) => views.find((v) => v.key === "emitter[0]." + k);
  const origin = field("origin"),
    spread = field("distancemax"),
    rate = field("rate");
  if (!origin || !spread || !rate || origin.component.toLowerCase() !== "boxrandom") {
    p.body.append(el("p", tr("可视化需要盒形发射器", "Requires a box emitter")));
    return;
  }
  const [w, ht] = sceneSize(p.doc),
    pos = parseVec(origin.raw),
    dist = parseVec(spread.raw);
  const c = canvas(),
    ctx = c.getContext("2d")!,
    output = el("span");
  const max = Number(file.maxcount),
    speed = slider(0, Math.max(500, Number(rate.raw)), Number(rate.raw)),
    width = slider(0, Math.max(w, dist[0]), dist[0]);
  const life = Number(views.find((v) => v.component === "lifetimerandom" && v.field.key === "max")?.raw) || 0;
  // Keep changes local until Apply. Only edit fields already present in the source.
  const tuning = el("section"),
    pending = new Map<string, number | number[]>();
  const by = (component: string, key: string) => views.find((v) => v.component.toLowerCase() === component && v.field.key === key);
  const vector = (component: string, key: string) => {
    const f = by(component, key);
    return f ? parseVec(pending.get(f.key) ?? f.raw) : [];
  };
  const scalar = (component: string, key: string, dflt: number) => {
    const f = by(component, key);
    return f ? Number(pending.get(f.key) ?? f.raw) : dflt;
  };
  for (const [component, label, keys] of [
    ["colorrandom", tr("初始颜色范围", "Initial colors"), ["min", "max"]],
    ["colorchange", tr("生命周期渐变", "Lifetime gradient"), ["startvalue", "endvalue"]],
    ["alphafade", tr("淡入 / 淡出", "Fade in / out"), ["fadeintime", "fadeouttime"]],
    ["sizechange", tr("起始 / 结束尺寸", "Start / end size"), ["startvalue", "endvalue"]],
    ["velocityrandom", tr("初始速度范围 X / Y", "Velocity range X / Y"), ["min", "max"]],
    ["movement", tr("重力 X / Y", "Gravity X / Y"), ["gravity"]],
  ] as const) {
    const line = row(el("span", label));
    for (const key of keys) {
      const field = by(component, key);
      if (!field) continue;
      const v = vector(component, key);
      if (component.startsWith("color")) {
        const c = el("input");
        c.type = "color";
        c.value =
          "#" +
          v
            .slice(0, 3)
            .map((x) => Math.round(x).toString(16).padStart(2, "0"))
            .join("");
        c.oninput = () =>
          pending.set(
            field.key,
            [1, 3, 5].map((i) => parseInt(c.value.slice(i, i + 2), 16)),
          );
        line.append(c);
      } else {
        const pair = field.field.type === "vec3";
        for (let i = 0; i < (pair ? 2 : 1); i++) {
          const c = el("input");
          c.type = "number";
          c.step = "any";
          c.style.width = "76px";
          c.title = field.key;
          c.value = String(pair ? v[i] : field.raw);
          if (component === "alphafade") {
            c.min = "0";
            c.max = "1";
            c.step = "0.01";
          }
          c.oninput = () => {
            if (!c.checkValidity() || !Number.isFinite(c.valueAsNumber)) return;
            v[i] = c.valueAsNumber;
            pending.set(field.key, pair ? v : c.valueAsNumber);
          };
          line.append(c);
        }
      }
    }
    if (line.children.length > 1) tuning.append(line);
  }
  function preview(x: number, y: number, a: number, b: number) {
    const now = performance.now() / 1000,
      low = vector("velocityrandom", "min"),
      high = vector("velocityrandom", "max"),
      gravity = vector("movement", "gravity");
    const start = vector("colorchange", "startvalue"),
      end = vector("colorchange", "endvalue"),
      min = vector("colorrandom", "min"),
      maxColor = vector("colorrandom", "max");
    const fadeIn = scalar("alphafade", "fadeintime", 0),
      fadeOut = scalar("alphafade", "fadeouttime", 1);
    const total = Math.min(220, max || 220, Math.ceil(+speed.value * life));
    ctx.save();
    for (let i = 0; i < total; i++) {
      const phase = (now / life + i * 0.618034) % 1,
        t = life * phase,
        r = (i * 0.754878) % 1;
      const travel = (k: number) => ((low[k] || 0) * (1 - r) + (high[k] || 0) * r) * t + ((gravity[k] || 0) * t * t) / 2;
      const rgb = [0, 1, 2].map((k) =>
        Math.round(
          start.length && end.length
            ? start[k] * (1 - phase) + end[k] * phase
            : (min[k] ?? 255) * (1 - r) + (maxColor[k] ?? 255) * r,
        ),
      );
      ctx.fillStyle = "rgb(" + rgb.join(",") + ")";
      ctx.globalAlpha = Math.min(1, phase / Math.max(0.001, fadeIn), (1 - phase) / Math.max(0.001, 1 - fadeOut));
      const size = Math.max(
        1,
        Math.min(
          36,
          ((scalar("sizechange", "startvalue", 8) * (1 - phase) + scalar("sizechange", "endvalue", 8) * phase) * 270) / ht,
        ),
      );
      ctx.beginPath();
      ctx.arc(x + a * (2 * r - 1) + (travel(0) * 480) / w, y + b * Math.sin(i * 7) - (travel(1) * 270) / ht, size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  function draw() {
    const x = 320 + (pos[0] * 480) / w,
      y = 180 - (pos[1] * 270) / ht,
      a = (+width.value * 480) / w,
      b = Math.max(3, (dist[1] * 270) / ht);
    ctx.fillStyle = "#111822";
    ctx.fillRect(0, 0, 640, 360);
    ctx.strokeStyle = "#72849c";
    ctx.strokeRect(80, 45, 480, 270);
    ctx.fillStyle = "#4ca8ff77";
    ctx.fillRect(x - a, y - b, a * 2, b * 2);
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fill();
    preview(x, y, a, b);
    const peak = Math.ceil(+speed.value * life);
    output.textContent =
      speed.value +
      "/s · " +
      (life ? peak : "?") +
      " / " +
      (max || "∞") +
      (max && peak > max ? tr(" ⚠ 超出上限", " ⚠ Over budget") : "");
  }
  const timer = setInterval(draw, 50);
  p.signal.addEventListener("abort", () => clearInterval(timer));
  draw();
  function move(e: PointerEvent) {
    const [x, y] = point(e, c);
    pos[0] = Math.round(((x - 0.5) * w * 4) / 3);
    pos[1] = Math.round(((0.5 - y) * ht * 4) / 3);
    draw();
  }
  c.onpointerdown = (e) => {
    c.setPointerCapture(e.pointerId);
    move(e);
  };
  c.onpointermove = (e) => {
    if (c.hasPointerCapture(e.pointerId)) move(e);
  };
  p.body.append(
    el(
      "p",
      tr("拖动发射区 · 图层局部坐标，修改共享粒子文件", "Drag emitter · layer-local coordinates, edits shared particle file"),
    ),
    c,
    tuning,
    row(
      el("label", tr("半宽", "Half width")),
      width,
      el("label", tr("速率", "Rate")),
      speed,
      output,
      button(
        tr("应用", "Apply"),
        () => {
          if (!h.locked(p.node!.id)) {
            dist[0] = +width.value;
            for (const input of tuning.querySelectorAll("input")) if (!input.reportValidity()) return;
            let changed = false;
            for (const [key, value] of pending) if (setParticleField(file, key, value)) changed = true;
            for (const [v, value] of [
              [origin, pos],
              [spread, dist],
              [rate, +speed.value],
            ] as const) {
              const old = Array.isArray(value) ? parseVec(v.raw) : Number(v.raw);
              if (String(value) === String(old)) continue;
              if (!setParticleField(file, v.key, value)) throw Error(v.key);
              changed = true;
            }
            if (!changed) {
              p.close();
              return;
            }
            h.write(path, data, serializeParticleFile(file));
            p.close();
          }
        },
        true,
      ),
    ),
  );
}
