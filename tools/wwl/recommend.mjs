import { decode } from "fast-png";
import { isDeepStrictEqual } from "node:util";
import { regionImage } from "../../shared/agent-regions.mjs";
import { atmosphereMask } from "../../shared/agent-atmosphere.mjs";
import { effectsTool, effectTargetInfo } from "./effects.mjs";
import { plan } from "./draft.mjs";
import { framing } from "./preview.mjs";
import { requireThat as check } from "./project.mjs";

const { layerId, avoid, audio, protectLayers } = effectsTool.inputSchema.properties;
export const recommendTool = {
  name: "wwl_recommend",
  description:
    "Analyze a background and propose up to three effect treatments. Set render:true to compare with matched controls at two times, rank and return PNGs. No files or drafts are written. Inspect exclusions and skipped layers before sending the selected proposal to wwl_propose.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [],
    properties: {
      layerId,
      avoid,
      audio,
      protectLayers,
      render: { type: "boolean", default: false },
      includeControls: {
        type: "boolean",
        default: false,
        description: "Also return each matched off frame when rendering.",
      },
      maxPasses: {
        type: "integer",
        minimum: 1,
        maximum: 4,
        default: 3,
        description: "Maximum number of new shader passes per treatment.",
      },
    },
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};
const round = (x) => Math.round(x * 1e5) / 1e5;
const clamp = (x) => Math.max(0, Math.min(x, 1));
const pct = (x) => +(100 * x).toFixed(2) + "%";

// Use the source texture, never scene labels or a screenshot with widgets.
export function analyzePlate(img, exclude) {
  const { night, coverage } = atmosphereMask(img, exclude);
  const w = 128,
    h = 72,
    tiles = new Float64Array(16 * 9),
    rows = new Float64Array(h);
  let sum = 0,
    squares = 0,
    warm = 0,
    cool = 0,
    vivid = 0,
    bright = 0;
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const u = (i + 0.5) / w,
        v = (j + 0.5) / h;
      const k = (Math.floor(v * img.height) * img.width + Math.floor(u * img.width)) * img.channels;
      const r = img.data[k] / 255,
        g = img.data[k + 1] / 255,
        b = img.data[k + 2] / 255;
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sum += l;
      squares += l * l;
      if (r - b > 0.13) warm++;
      if (b - r > 0.13) cool++;
      if (Math.max(r, g, b) - Math.min(r, g, b) > 0.35) vivid++;
      if (l > 0.65) bright++;
      tiles[(j >> 3) * 16 + (i >> 3)] += l * l;
      rows[j] += Math.max(r, g, b) / w;
    }
  const n = w * h,
    mean = sum / n;
  const peak = tiles.indexOf(Math.max(...tiles));
  const x = ((peak % 16) + 0.5) / 16,
    y = (Math.floor(peak / 16) + 0.5) / 9;
  let line = -1;
  for (let j = 34; j < 59; j++)
    if (rows[j] > 0.56 && (line < 0 || rows[j] > rows[line]) && rows[j] - rows[j + 6] > 0.18) line = j;
  const contrast = Math.sqrt(Math.max(0, squares / n - mean * mean));
  return {
    night,
    coverage,
    mean: round(mean),
    contrast: round(contrast),
    bright: round(bright / n),
    warm: round(warm / n),
    cool: round(cool / n),
    vivid: round(vivid / n),
    focus: contrast > 0.035 ? [round(x), round(y)] : null,
    brightBand: line >= 0 ? round((line + 0.5) / h) : null,
    style: night
      ? vivid / n > 0.08
        ? "neon"
        : "low-light"
      : coverage.water
        ? "coast"
        : coverage.foliage
          ? "greenery"
          : "daylight",
  };
}
function recipes(a, limit) {
  const opts = [];
  const add = (id, title, reason, nodes, profile = "balanced") => {
    const chain = nodes?.slice(0, limit);
    if (chain && opts.some((o) => JSON.stringify(o.nodes) === JSON.stringify(chain))) return;
    opts.push({ id, title, reason, profile, ...(chain ? { nodes: chain } : {}) });
  };
  if (Object.keys(a.coverage).length) {
    const cues = [
      ["water", "水面"],
      ["clouds", "云"],
      ["foliage", "枝叶"],
      ["highlights", "暗景亮点"],
    ]
      .filter(([k]) => a.coverage[k])
      .map(([k, label]) => label + " " + pct(a.coverage[k]))
      .join("、");
    add("ambient", "局部微光", "识别到" + cues + "，将动态限制在这些候选区域。", null, "subtle");
    if (!a.night)
      add(
        "drift",
        "风与光",
        "在相同环境遮罩内增强动态" + (a.coverage.clouds ? "，并加入云区柔焦。" : "。"),
        null,
        "cinematic",
      );
  }
  if (a.contrast > 0.035) {
    const [x, y] = a.focus;
    const area = [
      round(Math.max(0, Math.min(0.28, x - 0.36))),
      round(Math.max(0, Math.min(0.31, y - 0.2967))),
      0.72,
      0.69,
    ];
    const bloom = { kind: "bloom", mask: "shadows", strength: a.night ? 0.46 : 0.18 };
    const rays = { kind: "rays", area, strength: a.night ? 0.35 : 0.21 };
    if (a.night && a.style === "neon" && a.brightBand) {
      const v = round(a.brightBand - 0.025);
      add("pulse", "霓虹光轨", "下方有高饱和横向亮带，尝试让光轨从亮带向近处延伸。", [
        { kind: "energy", area: [0, v, 1, round(1 - v)], strength: 0.68 },
        bloom,
        { kind: "rain", strength: 0.38 },
      ]);
    }
    if (a.bright > 0.001) add("beams", "光源散射", "围绕最亮网格附近采样，让光束随时间轻微变化。", [rays, bloom]);
    if (a.night)
      add("mist", "薄雾雨幕", "暗部较多，使用低强度烟雾和雨滴。", [
        { kind: "smoke", mask: "shadows", strength: 0.27 },
        { kind: "rain", strength: 0.4 },
        bloom,
      ]);
    if (!a.night)
      add("soft", "柔光", "以阴影区为主，减少高亮区域的叠加。", [
        bloom,
        { kind: "smoke", mask: "shadows", strength: 0.12 },
      ]);
  }
  return opts;
}
function protectedMap(exclude, geometry, width, height) {
  const [w, h] = geometry.canvas,
    { offX, offY, viewW, viewH } = geometry.windows[0];
  const map = new Uint8Array(width * height);
  for (const [x, y, a, b] of exclude) {
    const l = Math.max(0, Math.ceil(((x * w - offX) * width) / viewW)),
      r = Math.min(width, Math.floor((((x + a) * w - offX) * width) / viewW));
    const t = Math.max(0, Math.ceil(((y * h - offY) * height) / viewH)),
      bottom = Math.min(height, Math.floor((((y + b) * h - offY) * height) / viewH));
    if (r > l) for (let j = t; j < bottom; j++) map.fill(1, j * width + l, j * width + r);
  }
  return map;
}
// Temporal difference of the added effect, not motion already in the source.
export function measureTreatment(on, off, guard, passes, night) {
  const size = guard.length;
  let changed = 0,
    motion = 0,
    activeMotion = 0,
    clipped = 0,
    leaks = 0,
    energy = 0;
  for (let i = 0; i < size; i++) {
    let d0 = 0,
      d1 = 0,
      dt = 0,
      saturated = false;
    for (let c = 0; c < 3; c++) {
      const read = (f) => f.data[i * f.channels + c];
      const v = read(on[0]),
        w = read(on[1]),
        a = read(off[0]),
        b = read(off[1]);
      const u = v - a,
        t = w - b;
      d0 = Math.max(d0, Math.abs(u));
      d1 = Math.max(d1, Math.abs(t));
      dt = Math.max(dt, Math.abs(u - t));
      if ((v >= 253 && a < 245) || (w >= 253 && b < 245)) saturated = true;
    }
    const difference = Math.max(d0, d1);
    if (guard[i] && difference > 5) leaks++;
    if (difference > 5) changed++;
    if (dt > 5) {
      motion++;
      if (difference > 5) activeMotion++;
    }
    if (saturated) clipped++;
    energy += (d0 + d1) / 2;
  }
  const target = night ? 0.18 : 0.035;
  const activity = changed / size,
    temporal = motion / size,
    clip = clipped / size,
    mean = energy / size;
  const issues = [];
  if (leaks) issues.push("PROTECTED_CHANGE");
  if (changed < 24) issues.push("NO_VISIBLE_CHANGE");
  const scores = {
    visibility: round(20 * clamp(activity / target)),
    movement: round(
      20 * clamp(temporal / (target * 0.6)) + ((15 * activeMotion) / Math.max(changed, 1)) * clamp(activeMotion / 240),
    ),
    restraint: round(25 * clamp(1 - Math.max(0, mean - (night ? 9 : 3)) / 18 - clip * 4)),
    cost: 20 - 4 * (passes - 1),
  };
  return {
    changed,
    motion,
    activeMotion,
    clipped,
    leaks,
    meanDelta: round(mean),
    pixels: size,
    scores,
    issues,
    score: issues.length ? null : round(Object.values(scores).reduce((a, b) => a + b, 0)),
  };
}
export async function recommend(source, args, read) {
  const { render = false, includeControls = false, maxPasses = 3, audio = false } = args;
  check(
    typeof includeControls === "boolean" &&
      (!includeControls || render) &&
      typeof render === "boolean" &&
      typeof audio === "boolean" &&
      Number.isInteger(maxPasses) &&
      maxPasses >= 1 &&
      maxPasses <= 4,
    "INVALID_ARGS",
    "渲染、音频或通道预算无效",
  );
  const { layer, exclude, obstacles, skipped } = effectTargetInfo(source, args);
  const analysis = analyzePlate(regionImage(source, layer, check), exclude);
  const choices = [],
    rejected = [];
  const base = { sha256: source.sha256 };
  for (const recipe of recipes(analysis, maxPasses)) {
    const { nodes, profile, id, title, reason } = recipe;
    const op = {
      op: "addAtmosphere",
      layerId: layer.id,
      expectedEffects: layer.effects?.length ?? 0,
      exclude,
      profile,
      audio,
      ...(nodes ? { nodes } : {}),
    };
    const proposal = { schema: "wwl.proposal/0.1", base, operations: [op] };
    try {
      const { receipt } = plan(source, proposal);
      const regions = receipt.diff[0].regions;
      choices.push({ id, title, reason, passes: nodes?.length ?? 1, settings: regions.constants, proposal });
    } catch (e) {
      if (!["NO_REGION", "EMPTY_NODE", "PROPERTY_CONFLICT"].includes(e.code)) throw e;
      rejected.push({ id, code: e.code });
      continue;
    }
    if (choices.length === 3) break;
  }
  check(choices.length, "NO_RECIPE", "没有可用选区，请核对保护区或手动指定节点", { analysis, rejected });
  const result = {
    schema: "wwl.recommend/1",
    base,
    analysis,
    protectedLayers: obstacles.map((o) => o.layerId),
    skipped: skipped.filter((id) => id !== layer.id),
    choices,
    rejected,
    mode: "plan",
    recommended: null,
    requiresReview: true,
  };
  if (render) {
    const { comparePreviews } = await import("./render.mjs");
    const width = 960,
      height = 540;
    const options = {
      viewports: [
        [width, height],
        [width, height],
      ],
      fit: "cover",
      times: [0, 1.4],
      waitMs: 330,
    };
    const guard = protectedMap(exclude, framing(source.scene, options), width, height);
    const images = [];
    await comparePreviews(options, async (renderSet, renderer) => {
      result.test = { ...options, renderer, sceneScripts: false, protectedPixels: guard.reduce((a, b) => a + b, 0) };
      for (const choice of choices) {
        const { pkg, manifest } = plan(source, choice.proposal);
        const project = JSON.parse(manifest),
          idle = structuredClone(project);
        for (const { user } of Object.values(choice.settings)) idle.general.properties[user].value = 0;
        const off = await renderSet({ bytes: pkg, project: idle });
        const on = await renderSet({ bytes: pkg, project });
        if ([...on.frames, ...off.frames].some((f) => f.truncated || f.issues.some((i) => i.level === "error"))) {
          choice.metrics = { score: null, issues: ["RENDER_ERROR"] };
          continue;
        }
        choice.metrics = measureTreatment(
          on.images.map((p) => decode(p)),
          off.images.map((p) => decode(p)),
          guard,
          choice.passes,
          analysis.night,
        );
        choice.imageIndex = images.length;
        images.push(on.images[0]);
        if (includeControls) {
          choice.controlIndex = images.length;
          images.push(off.images[0]);
        }
      }
    });
    const ranked = choices.filter((c) => c.metrics.score !== null).sort((a, b) => b.metrics.score - a.metrics.score);
    result.mode = "rendered";
    result.ranking = ranked.map((c) => c.id);
    result.recommended = ranked[0]?.id ?? null;
    result.images = images;
    const top = ranked[0];
    if (top) {
      const m = top.metrics;
      result.explanation =
        top.reason +
        " 两帧共有 " +
        m.changed +
        " 个像素受新增效果影响，其中 " +
        pct(m.activeMotion / m.changed) +
        " 随时间变化。可见保护区内 " +
        m.leaks +
        " 个像素超出阈值。新增 " +
        top.passes +
        " 次渲染。";
    } else result.explanation = "所有方案都未通过验证，请检查各方案 issues 和保护区。";
  }
  const current = read();
  check(
    !current.extra.length && isDeepStrictEqual(current.sha256, source.sha256),
    "REVISION_CONFLICT",
    "推荐期间源工程改变",
  );
  return result;
}
