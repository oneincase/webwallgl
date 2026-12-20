import { encodeTexRgba } from "../renderer/vendor/we-scene/pkg/tex-write.js";
import { readLayer } from "./agent-rig.mjs";
import { appendEffect, effectTarget } from "./agent-mask.mjs";
import { backgroundTravel, pinForeground } from "./agent-depth.mjs";
import { compilePlanes, stageShader } from "./agent-planes.mjs";

const names = ["water", "clouds", "foliage"];
const labels = ["海浪", "云层漂移", "枝叶微风"];
const defaults = [0.62, 0.58, 0.5];
const unit = (n) => Number.isFinite(n) && n >= 0 && n <= 1;

// Fixed sampling and integer weights keep CLI, MCP and editor masks identical.
// This detector targets daylight coastal illustrations. Prefer missing a
// candidate over animating a whole band of the image.
export function analyzeRegions(img, exclude = []) {
  const scale = Math.min(1, 480 / Math.max(img.width, img.height));
  const width = Math.max(1, Math.round(img.width * scale)),
    height = Math.max(1, Math.round(img.height * scale));
  const rgba = new Uint8Array(width * height * 4),
    raw = new Uint8Array(width * height);
  let sky = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width,
        v = (y + 0.5) / height;
      const k = (Math.floor(v * img.height) * img.width + Math.floor(u * img.width)) * img.channels;
      const r = img.data[k],
        g = img.data[k + 1],
        b = img.data[k + 2];
      if (v < 0.44 && b > 170 && b - r > 50 && b - g > 18) sky++;
      const sea = v > 0.49 && r < 155 && g > 100 && g - r > 56 && b - r > 55 && b - g < 83 && g - b < 30;
      const cloud = v < 0.47 && r > 175 && g > 180 && b > 198 && b >= r - 22 && b >= g - 14;
      const leaf = g > 70 && g >= r * 0.94 && g > b + 24 && (v < 0.32 || g > r + 12);
      raw[y * width + x] = sea ? 1 : cloud ? 2 : leaf ? 3 : 0;
    }
  const count = [0, 0, 0];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      rgba[index * 4 + 3] = 255;
      const u = (x + 0.5) / width,
        v = (y + 0.5) / height;
      if (exclude.some(([a, b, w, h]) => u >= a && u < a + w && v >= b && v < b + h)) continue;
      const votes = [0, 0, 0, 0];
      for (let j = -2; j <= 2; j++)
        for (let i = -2; i <= 2; i++) {
          const a = Math.max(0, Math.min(width - 1, x + i)),
            b = Math.max(0, Math.min(height - 1, y + j));
          votes[raw[b * width + a]]++;
        }
      const id = raw[index] || (votes[1] >= 13 ? 1 : votes[2] >= 15 ? 2 : 0);
      if (!id || (id === 2 && sky < raw.length * 0.035)) continue;
      const weight = Math.min(255, Math.max(0, (votes[id] - (id === 3 ? 4 : 6)) * 16));
      rgba[index * 4 + id - 1] = weight;
      if (weight >= 64) count[id - 1]++;
    }
  const strengths = {},
    coverage = {};
  names.forEach((name, i) => {
    const ratio = count[i] / raw.length;
    if (count[i] >= 12 && ratio >= [0.02, 0.01, 0.002][i] && ratio < 0.46) {
      strengths[name] = defaults[i];
      coverage[name] = Number(ratio.toFixed(5));
    } else for (let j = i; j < rgba.length; j += 4) rgba[j] = 0;
  });
  return { width, height, rgba, coverage, strengths };
}

export function regionImage(source, layer, check) {
  const canvas = source.scene.general?.orthogonalprojection;
  const model = source.json(layer.image);
  check(
    model && canvas && model.width === canvas.width && model.height === canvas.height,
    "NOT_CANVAS",
    "需选择与画布等大的静态背景",
  );
  check(!layer.instance?.textures?.some(Boolean), "UNSUPPORTED_MATERIAL", "当前图层使用了替换贴图");
  const { img } = readLayer(source, layer, check, true);
  if (img.channels === 4)
    for (let i = 3; i < img.data.length; i += 4) check(img.data[i] === 255, "TRANSPARENT_ART", "仅支持不透明背景");
  return img;
}

export function inspectRegions(source, check) {
  const candidates = [];
  for (const layer of source.scene.objects) {
    if (!Number.isSafeInteger(layer.id) || layer.id < 0) continue;
    if (typeof layer.image !== "string") continue;
    try {
      const op = { op: "animateRegions", layerId: layer.id, expectedEffects: layer.effects?.length ?? 0 };
      effectTarget(source.scene, op, new Set(), check);
      const result = analyzeRegions(regionImage(source, layer, check));
      const entry = { layerId: layer.id, name: layer.name, coverage: result.coverage };
      if (Object.keys(result.strengths).length && !op.expectedEffects)
        entry.suggestion = { ...op, strengths: result.strengths };
      candidates.push(entry);
    } catch (error) {
      if (error.code !== "NOT_CANVAS")
        candidates.push({ layerId: layer.id, skipped: error.code ?? "UNSUPPORTED_TEXTURE" });
    }
  }
  const result = { method: "daylight-color-position", requiresReview: true, candidates };
  if (source.scene.general?.cameraparallax === true) {
    result.parallax = {
      requiresReview: true,
      movingLayers: source.scene.objects
        .filter((o) => o.parallaxDepth != null && o.parallaxDepth !== "0 0")
        .map((o) => ({ id: o.id, name: o.name, depth: typeof o.parallaxDepth === "string" ? o.parallaxDepth : null })),
    };
  }
  return result;
}

export function regionShader(strengths, parallax, finish) {
  const uniforms = names
    .map((name) =>
      Object.hasOwn(strengths, name)
        ? `uniform float g_${name}; // {"material":"${name}","default":${strengths[name]},"range":[0,1]}`
        : `const float g_${name} = 0.0;`,
    )
    .join("\n");
  if (parallax?.planes) return stageShader(parallax.planes, uniforms);
  return `varying vec2 v_TexCoord;
uniform sampler2D g_Texture0; // {"hidden":true}
uniform sampler2D g_Texture1; // {"hidden":true}
uniform float g_Time;
${
  parallax
    ? `uniform vec2 g_ParallaxPosition;
uniform float g_Travel; // {"material":"travel","default":0.36,"range":[0,1]}`
    : ""
}
${uniforms}${finish?.declarations ?? ""}
void main() {
 vec2 uv=v_TexCoord;
 ${
   parallax
     ? `vec2 look=clamp(g_ParallaxPosition*2.-1.,vec2(-1.),vec2(1.));
 float travel=texSample2D(g_Texture1,uv).a*g_Travel;
 uv-=look*vec2(.021,.016)*travel;`
     : ""
 }
 vec3 m=texSample2D(g_Texture1,uv).rgb;
 float wave=uv.y*156.+g_Time*1.9;
 vec2 water=vec2(.006*sin(wave)+.002*sin(wave*1.7+uv.x*26.),.0016*cos(wave*.72+uv.x*39.));
 vec2 clouds=vec2(.012*sin(g_Time*.21+uv.y*3.),.0015*sin(g_Time*.29+uv.x*6.));
 float wind=g_Time*1.65+uv.x*22.+uv.y*8.;
 vec2 leaves=vec2(.0036*sin(wind)+.001*sin(wind*2.35),.0018*cos(wind));
 vec2 d=water*m.r*g_water+clouds*m.g*g_clouds+leaves*m.b*g_foliage;
 gl_FragColor=texSample2D(g_Texture0,clamp(uv+d,vec2(0.),vec2(1.)));${finish?.body ?? ""}
}`;
}
export function attachRegions(source, scene, project, op, protectedPaths, check) {
  const { layerId, expectedEffects, strengths, exclude = [], parallax } = op;
  check(
    Object.keys(op).every((k) =>
      ["op", "layerId", "expectedEffects", "strengths", "exclude", "parallax", "disableCamera"].includes(k),
    ) &&
      Number.isSafeInteger(layerId) &&
      layerId >= 0 &&
      expectedEffects === 0 &&
      strengths &&
      typeof strengths === "object" &&
      Object.keys(strengths).length &&
      Object.entries(strengths).every(([k, v]) => names.includes(k) && unit(v) && v > 0),
    "INVALID_REGIONS",
    "需空效果栈并指定区域和 0 到 1 之间的正强度",
  );
  const validRects = (rects) =>
    Array.isArray(rects) &&
    rects.length <= 32 &&
    rects.every(
      (a) =>
        Array.isArray(a) &&
        a.length === 4 &&
        a.every(unit) &&
        a[2] > 0 &&
        a[3] > 0 &&
        a[0] + a[2] <= 1 + Number.EPSILON &&
        a[1] + a[3] <= 1 + Number.EPSILON,
    );
  check(validRects(exclude), "INVALID_EXCLUSION", "排除框为归一化的左、上、宽、高，最多 32 个");
  const { layer, stack } = effectTarget(scene, op, protectedPaths, check);
  const img = regionImage(source, layer, check);
  const { width, height, rgba, coverage } = analyzeRegions(img, exclude);
  project.general ??= {};
  const props = (project.general.properties ??= {}),
    constants = {};
  const enabled = {};
  let pinned = [];
  if (op.disableCamera !== undefined) {
    check(parallax === undefined, "INVALID_PARALLAX", "固定镜头与背景视差不能同时启用");
    pinned = pinForeground(scene, op.disableCamera, protectedPaths, check);
    const camera = scene.general;
    if (camera.cameraparallaxamount?.user === "wwldepth") {
      check(!protectedPaths.has("parameters[wwldepth].default"), "PROTECTED_TARGET", "视差属性受保护");
      check(
        props.wwldepth?.type === "slider" && !JSON.stringify(scene.objects).includes("wwldepth"),
        "PROPERTY_CONFLICT",
        "视差属性仍有其他绑定",
      );
      delete props.wwldepth;
      delete camera.cameraparallaxamount;
      check(!JSON.stringify([project, scene]).includes("wwldepth"), "PROPERTY_CONFLICT", "视差属性仍有其他引用");
    } else {
      check(
        camera.cameraparallaxamount == null || Number.isFinite(camera.cameraparallaxamount),
        "INVALID_PARALLAX",
        "不支持自定义相机绑定",
      );
    }
    camera.cameraparallax = false;
    delete camera.cameraparallaxamount;
    delete camera.cameraparallaxdelay;
    delete camera.cameraparallaxmouseinfluence;
  }
  if (parallax !== undefined) {
    check(
      parallax &&
        typeof parallax === "object" &&
        Object.keys(parallax).every((k) => ["pin", "still", "planes"].includes(k)) &&
        validRects(parallax.still ?? []),
      "INVALID_PARALLAX",
      "需指定固定图层与有效静止区",
    );
    pinned = pinForeground(scene, parallax.pin, protectedPaths, check);
    const existing = props.wwldepth;
    check(
      !existing ||
        (existing.type === "slider" &&
          existing.min === 0 &&
          existing.max === 1 &&
          unit(existing.value) &&
          scene.general.cameraparallaxamount?.user === "wwldepth"),
      "PROPERTY_CONFLICT",
      "已有视差属性与背景动效不兼容",
    );
    props.wwldepth ??= {
      type: "slider",
      text: "背景视差",
      min: 0,
      max: 1,
      step: 0.01,
      value: 0.36,
      order: Object.keys(props).length,
    };
    if (parallax.planes !== undefined) {
      check(parallax.planes && !exclude.length, "INVALID_PLANES", "分层模式使用前景多边形，请将固定区域写入 frame");
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          for (const [u, v, w, h] of parallax.still ?? []) {
            const dx = Math.max(0, u * width - x, x - (u + w) * width),
              dy = Math.max(0, v * height - y, y - (v + h) * height);
            const f = Math.min(1, Math.hypot(dx, dy) / (0.07 * width));
            const k = (y * width + x) * 4 + 3;
            rgba[k] = Math.min(rgba[k], Math.round(255 * f * f * (3 - 2 * f)));
          }
        }
    } else {
      const depth = backgroundTravel(img, width, height, [...exclude, ...(parallax.still ?? [])]);
      check(
        depth.some((n) => n > 0),
        "NO_DEPTH",
        "没有可移动的背景区域",
      );
      for (let i = 0; i < depth.length; i++) rgba[i * 4 + 3] = depth[i];
    }
    constants.travel = { value: props.wwldepth.value, user: "wwldepth" };
  }
  for (const [i, name] of names.entries()) {
    if (!Object.hasOwn(strengths, name)) {
      for (let k = i; k < rgba.length; k += 4) rgba[k] = 0;
      continue;
    }
    check(coverage[name], "NO_REGION", "候选区域不够明确，请调整范围或使用手绘遮罩", { name });
    const user = "wwl" + name + layerId,
      value = strengths[name];
    check(!Object.hasOwn(props, user), "PROPERTY_CONFLICT", "属性已存在", { user });
    props[user] = {
      type: "slider",
      text: labels[i],
      min: 0,
      max: 1,
      step: 0.01,
      value,
      order: Object.keys(props).length,
    };
    constants[name] = { value, user };
    enabled[name] = coverage[name];
  }
  const rows = [];
  const stride = Math.max(1, Math.ceil(Math.max(width, height) / 96));
  for (let y = 0; y < height; y += stride) {
    let row = "";
    for (let x = 0; x < width; x += stride) {
      const k = (y * width + x) * 4;
      row += rgba[k] > 48 ? "w" : rgba[k + 1] > 48 ? "c" : rgba[k + 2] > 48 ? "f" : ".";
    }
    rows.push(row);
  }
  const id = "wwgl_regions_" + layerId,
    key = "effects/" + id + "_mask";
  const texture = { key, name: "materials/" + key + ".tex", data: encodeTexRgba({ width, height, rgba, mips: false }) };
  const extraTextures = parallax?.planes ? compilePlanes(img, parallax.planes, key, check) : [];
  const result = appendEffect(source, scene, layer, stack, check, {
    id,
    code: regionShader(strengths, parallax),
    constants,
    texture,
    extraTextures,
    detail: {
      regions: {
        layerId,
        coverage: enabled,
        constants,
        exclude,
        rows,
        ...(op.disableCamera ? { disableCamera: pinned } : {}),
        ...(parallax ? { parallax } : {}),
      },
    },
  });
  result.change.directLayers.push(...pinned.filter((id) => id !== layerId));
  return result;
}
