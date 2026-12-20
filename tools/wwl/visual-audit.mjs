// Assertions on named design-space rectangles. Never infer semantic labels from pixels.
import { decode } from "fast-png";
import { getEntry, writePkg } from "../../renderer/vendor/we-scene/pkg/container.js";
import { requireThat as check, encode } from "./project.mjs";
const types = ["visible", "fixed", "motion", "loop", "unchanged", "changed"];
const comparisons = ["unchanged", "changed"];
const temporal = ["fixed", "motion", "loop"];
export const auditField = {
  type: "object",
  additionalProperties: false,
  properties: {
    edges: { type: "boolean", description: "Probe the inner 4 pixels of each content edge for exposed clear color." },
    threshold: { type: "integer", minimum: 0, maximum: 254, default: 5 },
    regions: {
      type: "array",
      maxItems: 16,
      items: {
        type: "object",
        required: ["name", "rect", "expect"],
        additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 64 },
          rect: {
            type: "array",
            items: { type: "number", minimum: 0 },
            minItems: 4,
            maxItems: 4,
            description: "Left, top, width, height in original design pixels.",
          },
          expect: {
            enum: types,
            description:
              "visible checks framing. fixed/motion/loop compare times per resolution. unchanged/changed compare draft to source at the same time.",
          },
          pixels: {
            type: "integer",
            minimum: 0,
            maximum: 12000000,
            description:
              "Maximum changed pixels for fixed/loop/unchanged (default 0), minimum for motion/changed (default 1).",
          },
        },
      },
    },
  },
};
function only(obj, keys) {
  return obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).every((k) => keys.includes(k));
}
export function prepareAudit(audit, options, geometry, baseline) {
  check(geometry, "UNSUPPORTED_CHECK", "需要明确的正交画布尺寸");
  check(only(audit, ["regions", "edges", "threshold"]), "INVALID_AUDIT", "未知验收选项");
  const { regions = [], edges = false, threshold = 5 } = audit;
  check(
    typeof edges === "boolean" &&
      Number.isInteger(threshold) &&
      threshold >= 0 &&
      threshold < 255 &&
      Array.isArray(regions) &&
      regions.length <= 16 &&
      (edges || regions.length),
    "INVALID_AUDIT",
    "需要至少一项检查，最多 16 个区域",
  );
  const [w, h] = geometry.canvas;
  const names = new Set();
  for (const r of regions) {
    check(
      only(r, ["name", "rect", "expect", "pixels"]) &&
        typeof r.name === "string" &&
        r.name.trim() &&
        r.name.length <= 64 &&
        !names.has(r.name) &&
        types.includes(r.expect) &&
        Array.isArray(r.rect) &&
        r.rect.length === 4 &&
        r.rect.every((n) => Number.isFinite(n) && n >= 0),
      "INVALID_AUDIT",
      "需要唯一名称、有效检查类型和画布矩形",
    );
    names.add(r.name);
    const [x, y, a, b] = r.rect;
    check(
      a > 0 &&
        b > 0 &&
        x + a <= w &&
        y + b <= h &&
        (r.pixels === undefined ||
          (r.expect !== "visible" &&
            Number.isInteger(r.pixels) &&
            r.pixels >= Number(["motion", "changed"].includes(r.expect)) &&
            r.pixels <= 12000000)),
      "INVALID_AUDIT",
      "矩形越界或像素阈值无效",
      { name: r.name },
    );
  }
  const compare = regions.some((r) => comparisons.includes(r.expect));
  check(!compare || baseline, "INVALID_AUDIT", "检查修改前后差异需要 draftId");
  const groups = new Map();
  options.viewports.forEach(([w, h], i) => {
    const key = w + "x" + h;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  if (regions.some((r) => temporal.includes(r.expect)))
    for (const indices of groups.values()) {
      check(
        options.times &&
          indices.length >= 2 &&
          indices.every((id, i) => !i || options.times[id] > options.times[indices[i - 1]]),
        "INVALID_AUDIT",
        "每种分辨率需提供至少两个严格递增的时间点",
      );
    }
  return { regions, edges, threshold, groups: [...groups.values()], compare };
}

// Only the in-memory copy changes. A dark or solid-colored image must still pass.
export function colorProbe(input, color) {
  return previewBytes(input, { ...input.scene, general: { ...input.scene.general, clearcolor: color } });
}
export function previewBytes(input, scene) {
  const key = (input.project.file || "scene.json").toLowerCase();
  const data = Buffer.from(encode(scene));
  const entries = input.pkg.entries;
  check(entries.filter((e) => e.name.toLowerCase() === key).length === 1, "AMBIGUOUS_PKG", "找不到唯一的场景入口");
  return Buffer.from(
    writePkg(
      entries.map(({ name }) => ({ name, data: name.toLowerCase() === key ? data : getEntry(input.pkg, name) })),
    ),
  );
}

function project(rect, win, img, inner = false) {
  const [x, y, w, h] = rect;
  const left = ((x - win.offX) * img.width) / win.viewW,
    top = ((y - win.offY) * img.height) / win.viewH;
  const right = left + (w * img.width) / win.viewW,
    bottom = top + (h * img.height) / win.viewH;
  const clipped = [-left, -top, right - img.width, bottom - img.height].map((v) => Math.max(0, Math.round(v)));
  // A fractional boundary in contain mode can straddle the letterbox.
  // Probe only pixels wholly inside the projected canvas.
  const start = inner ? (v) => Math.ceil(v - 1e-6) : Math.round;
  const end = inner ? (v) => Math.floor(v + 1e-6) : Math.round;
  const l = Math.max(0, start(left)),
    t = Math.max(0, start(top));
  return {
    clipped,
    box: [l, t, Math.max(0, Math.min(img.width, end(right)) - l), Math.max(0, Math.min(img.height, end(bottom)) - t)],
  };
}
function measure(a, b, [x, y, w, h], threshold, probe = false) {
  let count = 0,
    l = Infinity,
    t = Infinity,
    r = -1,
    d = -1;
  for (let v = y; v < y + h; v++)
    for (let u = x; u < x + w; u++) {
      const k = v * a.width + u,
        i = k * a.channels,
        j = k * b.channels;
      const dr = a.data[i] - b.data[j],
        dg = a.data[i + 1] - b.data[j + 1],
        db = a.data[i + 2] - b.data[j + 2];
      if (probe ? Math.min(dr, -dg, db) < 200 : Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db)) <= threshold)
        continue;
      count++;
      l = Math.min(l, u);
      r = Math.max(r, u);
      t = Math.min(t, v);
      d = Math.max(d, v);
    }
  return { count, bounds: count ? [l, t, r - l + 1, d - t + 1] : null };
}

export function evaluateAudit(plan, geometry, images, probes) {
  const frames = images.map((p) => decode(p)),
    results = [];
  const record = (ok, code, details) =>
    results.push({ status: ok ? "pass" : "fail", ...(ok ? {} : { code }), ...details });
  const { threshold, regions, groups } = plan;
  if (plan.edges)
    frames.forEach((img, i) => {
      const [x, y, w, h] = project([0, 0, ...geometry.canvas], geometry.windows[i], img, true).box;
      check(w > 0 && h > 0, "UNSUPPORTED_CHECK", "画布可见区域不足一个完整像素");
      const a = decode(probes.magenta[i]),
        b = decode(probes.green[i]);
      const dx = Math.min(4, w),
        dy = Math.min(4, h);
      for (const [edge, box] of Object.entries({
        left: [x, y, dx, h],
        right: [x + w - dx, y, dx, h],
        top: [x, y, w, dy],
        bottom: [x, y + h - dy, w, dy],
      })) {
        const m = measure(a, b, box, 0, true);
        record(!m.count, "CLEAR_EDGE", { frame: i, edge, box, ...m });
      }
    });
  const original = plan.compare ? probes.original.map((p) => decode(p)) : null;
  for (const region of regions) {
    const { name, expect, rect } = region;
    const positive = expect === "motion" || expect === "changed";
    const limit = region.pixels ?? Number(positive);
    for (const ids of groups) {
      const first = ids[0];
      const { clipped, box } = project(rect, geometry.windows[first], frames[first]);
      const info = { name, expect, rect, box };
      if (clipped.some(Boolean) || !box[2] || !box[3]) {
        record(false, "REGION_CLIPPED", { ...info, frame: first, clipped });
        continue;
      }
      if (expect === "visible") {
        record(true, null, { ...info, frame: first });
        continue;
      }
      const compare = original && comparisons.includes(expect);
      const targets = compare ? ids : expect === "loop" ? ids.slice(-1) : ids.slice(1);
      const deltas = targets.map((frame) => ({
        frame,
        ...measure(compare ? original[frame] : frames[first], frames[frame], box, threshold),
      }));
      const selected = expect === "motion" ? [deltas.reduce((best, m) => (best.count >= m.count ? best : m))] : deltas;
      for (const m of selected)
        record(
          positive ? m.count >= limit : m.count <= limit,
          positive
            ? "NO_VISIBLE_CHANGE"
            : expect === "loop"
              ? "LOOP_MISMATCH"
              : expect === "fixed"
                ? "REGION_DRIFT"
                : "PROTECTED_CHANGE",
          { ...info, reference: compare ? "source" : first, limit, ...m },
        );
    }
  }
  return {
    schema: "wwl.audit/1",
    threshold,
    status: results.some((r) => r.status === "fail") ? "fail" : "pass",
    results,
  };
}
