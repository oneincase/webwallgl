// Read-only layout planning. Return ordinary component operations so the
// editor, draft verifier and exporter all replay the exact same positions.
import { readLayer } from "../../shared/agent-rig.mjs";
import { addComponents } from "../../shared/agent-layers.mjs";
import { reviewProposal } from "../../shared/authoring.mjs";
import { framing, previewFields, previewOptions } from "./preview.mjs";
import { requireThat as check } from "./project.mjs";

const allowed = ["addTextLayer", "addNowPlaying", "addAlbumArt", "addSpectrum"];
export function layoutTool(operationSchemas) {
  return {
    name: "wwl_layout",
    description:
      "Plan clock, date, cover, track and spectrum without writing files. Treat supplied centers as preferences. Avoid foreground layer bounds and avoid rectangles across centered cover viewports. Review skipped layers, then send the returned proposal to wwl_propose and render with preview.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["operations"],
      properties: {
        operations: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: { oneOf: operationSchemas.filter((s) => allowed.includes(s.properties.op.const)) },
        },
        viewports: previewFields.viewports,
        avoid: {
          type: "array",
          maxItems: 32,
          description: "Additional protected [left,top,width,height] rectangles in top-left design pixels.",
          items: { type: "array", minItems: 4, maxItems: 4, items: { type: "number", minimum: 0 } },
        },
        gap: {
          type: "number",
          minimum: 0,
          maximum: 512,
          description: "Minimum spacing in design pixels. Default 16 at 1080p.",
        },
        protectLayers: {
          type: "boolean",
          default: true,
          description: "Avoid static bounds of non-background image and text layers.",
        },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  };
}
const vec = (v) => (typeof v === "string" ? v.trim().split(/\s+/).map(Number) : []);
const valid = (p, n) => p.length >= n && p.every(Number.isFinite);
const round = (x) => Math.round(x * 1000) / 1000;
const overlap = ([x, y, w, h], [a, b, c, d], g) =>
  x < a + c + g - 0.0001 && a < x + w + g - 0.0001 && y < b + d + g - 0.0001 && b < y + h + g - 0.0001;
export function subjects(source, W, H) {
  const obstacles = [],
    skipped = [];
  for (const o of source.scene.objects) {
    if (o.visible === false) continue;
    const origin = vec(o.origin),
      scale = vec(o.scale ?? "1 1 1"),
      angles = vec(o.angles ?? "0 0 0");
    const model = typeof o.image === "string" ? source.json(o.image) : null;
    const size = model ? [model.width, model.height] : vec(o.size);
    if (
      !valid(origin, 2) ||
      !valid(scale, 2) ||
      !valid(size, 2) ||
      !valid(angles, 3) ||
      angles.some(Boolean) ||
      o.parent != null ||
      (o.anchor && o.anchor !== "none")
    ) {
      skipped.push(o.id);
      continue;
    }
    const w = Math.abs(size[0] * scale[0]),
      h = Math.abs(size[1] * scale[1]);
    const x = origin[0] - w / 2,
      y = H - origin[1] - h / 2;
    if (!w || !h || x >= W || y >= H || x + w <= 0 || y + h <= 0) continue;
    if (x <= 0.01 && y <= 0.01 && x + w >= W - 0.01 && y + h >= H - 0.01) {
      skipped.push(o.id);
      continue;
    }
    obstacles.push({ layerId: o.id, rect: [x, y, w, h] });
  }
  return { obstacles, skipped };
}

// Sample a low-resolution brightness map only for a known full-canvas plate.
// High variation makes small text difficult to read even on a dark picture.
function background(source, W, H) {
  for (const o of source.scene.objects) {
    const [x, y] = vec(o.origin);
    if (
      !o.image ||
      o.visible === false ||
      x !== W / 2 ||
      y !== H / 2 ||
      o.parent != null ||
      vec(o.angles).some(Boolean) ||
      vec(o.scale)
        .slice(0, 2)
        .some((s) => s !== 1)
    )
      continue;
    try {
      const { model, img } = readLayer(source, o, check, true);
      if (model.width !== W || model.height !== H) continue;
      const map = new Float32Array(128 * 80);
      let opaque = true;
      for (let j = 0; j < 80; j++)
        for (let i = 0; i < 128; i++) {
          const k =
            (Math.floor(((j + 0.5) * img.height) / 80) * img.width + Math.floor(((i + 0.5) * img.width) / 128)) *
            img.channels;
          if (img.channels === 4 && img.data[k + 3] < 240) opaque = false;
          map[j * 128 + i] = (0.2126 * img.data[k] + 0.7152 * img.data[k + 1] + 0.0722 * img.data[k + 2]) / 255;
        }
      if (!opaque) continue;
      return {
        id: o.id,
        sample: ([x, y, w, h]) => {
          let sum = 0,
            sum2 = 0;
          for (let j = 0; j < 6; j++)
            for (let i = 0; i < 12; i++) {
              const v =
                map[
                  Math.floor(((x + (w * (i + 0.5)) / 12) * 128) / W) +
                    128 * Math.floor(((y + (h * (j + 0.5)) / 6) * 80) / H)
                ];
              sum += v;
              sum2 += v * v;
            }
          const mean = sum / 72;
          return { mean, variation: Math.sqrt(Math.max(0, sum2 / 72 - mean * mean)) };
        },
      };
    } catch {
      continue;
    }
  }
  return null;
}

// Adjacent labels move together. Reserve their union, including the gap.
function group(parts, horizontal, gap) {
  let w = 0,
    h = 0;
  for (const p of parts) {
    p.offset = horizontal ? [w + p.w / 2, 0] : [0, h + p.h / 2];
    w = horizontal ? w + p.w + gap : Math.max(w, p.w);
    h = horizontal ? Math.max(h, p.h) : h + p.h + gap;
  }
  if (horizontal) w -= gap;
  else h -= gap;
  for (const p of parts) p.offset[horizontal ? 1 : 0] = (horizontal ? h : w) / 2;
  const preferred = parts.filter((p) => p.requested);
  const targets = preferred.length ? preferred : parts;
  const ideal = [0, 1].map((k) => targets.reduce((s, p) => s + p.center[k] - p.offset[k], 0) / targets.length);
  return { parts, w, h, ideal, priority: preferred.length > 0 };
}

function candidates(group, safe, blocks, gap, plate, factor) {
  const { w, h, ideal } = group;
  const [l, t, W, H] = safe;
  const xs = [l, l + W - w, l + (W - w) / 2, ideal[0]],
    ys = [t, t + H - h, t + (H - h) / 2, ideal[1]];
  for (const [x, y, a, b] of blocks) {
    xs.push(x - w - gap, x + a + gap);
    ys.push(y - h - gap, y + b + gap);
  }
  for (let i = 1; i < 6; i++) {
    xs.push(l + ((W - w) * i) / 6);
    ys.push(t + ((H - h) * i) / 6);
  }
  const coordinates = (list, min, max) => [...new Set(list.map((x) => Math.min(max, Math.max(min, x))))];
  if (w > W || h > H) return [];
  const rows = coordinates(ys, t, t + H - h),
    result = [];
  for (const x of coordinates(xs, l, l + W - w))
    for (const y of rows) {
      const box = [x, y, w, h];
      if (blocks.some((b) => overlap(box, b, gap))) continue;
      let cost = Math.hypot(x - ideal[0], y - ideal[1]) * (group.priority ? 2 : 1);
      if (plate) {
        const { mean, variation } = plate.sample(box);
        cost += factor * (variation * 1500 + 180 * (1 - Math.abs(2 * mean - 1)));
      }
      result.push({ box, cost });
    }
  return result.sort((a, b) => a.cost - b.cost).slice(0, 18);
}
export function planLayout(
  source,
  {
    operations,
    viewports = [
      [1280, 720],
      [1280, 800],
    ],
    avoid = [],
    protectLayers = true,
    gap,
  },
) {
  const geometry = framing(source.scene, previewOptions({ viewports }));
  check(geometry, "INVALID_CANVAS", "需要正交设计画布");
  const [W, H] = geometry.canvas;
  const factor = Math.min(W / 1920, H / 1080);
  if (gap === undefined) gap = round(16 * factor);
  check(
    typeof protectLayers === "boolean" &&
      Number.isFinite(gap) &&
      gap >= 0 &&
      gap <= 512 &&
      Array.isArray(avoid) &&
      avoid.length <= 32 &&
      avoid.every(
        (b) =>
          Array.isArray(b) &&
          b.length === 4 &&
          b.every((v) => Number.isFinite(v) && v >= 0) &&
          b[2] > 0 &&
          b[3] > 0 &&
          b[0] + b[2] <= W &&
          b[1] + b[3] <= H,
      ),
    "INVALID_LAYOUT",
    "保护矩形或间距无效",
  );
  check(
    Array.isArray(operations) &&
      operations.length &&
      operations.length <= 5 &&
      operations.every(
        (o) =>
          allowed.includes(o?.op) &&
          (o.center === undefined ||
            (Array.isArray(o.center) &&
              o.center.length === 2 &&
              o.center.every((n) => Number.isFinite(n) && Math.abs(n) <= 32768))),
      ),
    "INVALID_LAYOUT",
    "需要 1 到 5 个可排版组件和有效中心坐标",
  );
  const { obstacles, skipped } = protectLayers ? subjects(source, W, H) : { obstacles: [], skipped: [] };
  check(obstacles.length <= 64, "LAYOUT_LIMIT", "前景过多，请显式指定保护区并关闭自动避让");
  const blocks = obstacles.map((b) => b.rect).concat(avoid);
  const [a, b, c, d] = geometry.commonRect;
  const x = Math.max(a, (W - H * 1.6) / 2) + gap,
    y = Math.max(b, (H - (W * 9) / 16) / 2) + gap;
  const safe = [x, y, Math.min(a + c, (W + H * 1.6) / 2) - gap - x, Math.min(b + d, (H + (W * 9) / 16) / 2) - gap - y];
  const proposal = {
    schema: "wwl.proposal/0.1",
    base: { sha256: source.sha256 },
    operations: structuredClone(operations),
  };
  const plate = background(source, W, H);
  const parts = [];
  // Measure with the native template's safety bounds, including custom artwork sizes.
  addComponents(
    source,
    structuredClone(source.scene),
    structuredClone(source.project),
    proposal,
    check,
    (ref, w, h, center) => {
      const i = parts.length;
      const wanted = [center[0] - w / 2, center[1] - h / 2, w, h];
      const blocked = blocks.some((b) => overlap(wanted, b, gap));
      const home = {
        time: [0.23, 0.2],
        calendar: [0.23, 0.28],
        cover: [0.12, 0.84],
        track: [0.32, 0.84],
        spectrum: [0.26, 0.65],
      }[ref];
      parts.push({
        ref,
        w: Math.ceil(w),
        h: Math.ceil(h),
        preferred: center,
        center: blocked ? [home[0] * W, home[1] * H] : center,
        requested: !blocked && operations[i].center !== undefined,
        i,
      });
    },
  );
  const groups = [
    [["time", "calendar"], false],
    [["cover", "track"], true],
    [["spectrum"], false],
  ]
    .flatMap(([refs, horizontal]) => {
      const members = refs.map((r) => parts.find((p) => p.ref === r)).filter(Boolean);
      return members.length ? [group(members, horizontal, gap)] : [];
    })
    .sort((a, b) => b.w * b.h - a.w * a.h);
  let states = [{ cost: 0, boxes: [] }];
  for (const g of groups) {
    const next = [];
    for (const state of states) {
      for (const option of candidates(g, safe, blocks.concat(state.boxes), gap, plate, factor))
        next.push({ cost: state.cost + option.cost, boxes: [...state.boxes, option.box] });
    }
    states = next.sort((a, b) => a.cost - b.cost).slice(0, 24);
    check(states.length, "NO_LAYOUT", "未找到同时避开保护区和画幅边缘的位置，可减少组件或缩小间距", {
      safe,
      refs: g.parts.map((p) => p.ref),
      skipped,
    });
  }
  const placed = [];
  groups.forEach((g, i) => {
    const [l, t] = states[0].boxes[i];
    for (const p of g.parts) {
      const center = [round(l + p.offset[0]), round(t + p.offset[1])];
      const rect = [center[0] - p.w / 2, center[1] - p.h / 2, p.w, p.h];
      proposal.operations[p.i].center = center;
      const op = proposal.operations[p.i];
      const light = plate?.sample(rect);
      if (["time", "calendar", "track"].includes(p.ref))
        op.ink ??= light && light.mean > 0.58 && light.variation < 0.14 ? "dark" : "light";
      placed.push({
        ref: p.ref,
        preferred: p.preferred,
        center,
        rect,
        ...(light ? { brightness: round(light.mean), variation: round(light.variation) } : {}),
      });
    }
  });
  reviewProposal(source, proposal);
  return {
    schema: "wwl.layout/1",
    backgroundLayer: plate?.id ?? null,
    proposal,
    safe,
    gap,
    placed,
    obstacles,
    skipped,
    preview: {
      viewports,
      fit: "cover",
      sampleComponents: true,
      audit: { regions: placed.map((p) => ({ name: p.ref, rect: p.rect, expect: "changed", pixels: 12 })) },
    },
  };
}

// Substitute only newly generated components in an in-memory preview. The
// original package and all executable SceneScript remain untouched on disk.
export function sampleLayout(input, baseline) {
  const scene = structuredClone(input.scene);
  const props = input.project.general.properties;
  const text = {
    "Local time": props.seconds?.value ? "08:42:16" : "08:42",
    Calendar: "12 月 20 日　·　星期日",
    Track: "Tidepool",
    Artist: "June Park   /   Sun Porch",
    Progress: "00:36   /   03:38     ·     ON AIR",
  };
  const sample = [];
  for (const o of scene.objects.slice(baseline.scene.objects.length)) {
    if (o.text && Object.hasOwn(text, o.name)) o.text = text[o.name];
    else if (o.name === "Cover") o.alpha = 1;
    else if (o.name !== "Spectrum") continue;
    sample.push(o.id);
  }
  check(sample.length, "INVALID_LAYOUT", "草稿没有可模拟的桌面组件");
  return { scene, sample };
}
