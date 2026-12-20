import { attachChain } from "./agent-graph.mjs";
import { encodeTexRgba } from "../renderer/vendor/we-scene/pkg/tex-write.js";
import { analyzeRegions, regionImage, regionShader } from "./agent-regions.mjs";
import { appendEffect, effectTarget } from "./agent-mask.mjs";

const labels = {
  water: "水面波动",
  clouds: "云层漂移",
  foliage: "枝叶微风",
  shine: "流光",
  dust: "漂浮光点",
  blur: "远景柔焦",
  beat: "低频光强",
};
const profiles = { subtle: 0.55, balanced: 1, cinematic: 1.42 };
const vec = (s) => (typeof s === "string" ? s.trim().split(/\s+/).map(Number) : []);

// Alpha carries isolated lights on dark plates. Do not interpret blue neon as an ocean.
export function atmosphereMask(img, exclude) {
  const mask = analyzeRegions(img, exclude);
  const { width: w, height: h, rgba } = mask;
  let sum = 0,
    hits = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w,
        v = (y + 0.5) / h;
      const i = (Math.floor(v * img.height) * img.width + Math.floor(u * img.width)) * img.channels;
      const [r, g, b] = img.data.subarray(i, i + 3);
      const l = 0.21 * r + 0.72 * g + 0.07 * b;
      sum += l;
      const k = (y * w + x) * 4;
      const protectedPixel = exclude.some(
        ([a, b, c, d]) => u >= a - 2 / w && u <= a + c + 2 / w && v >= b - 2 / h && v <= b + d + 2 / h,
      );
      if (protectedPixel) rgba.fill(0, k, k + 4);
      else rgba[k + 3] = Math.min(255, Math.max(0, (Math.max(l, 0.78 * Math.max(r, g, b)) - 154) * 4));
      if (rgba[k + 3] >= 64) hits++;
    }
  const night = sum / (w * h) < 95;
  const coverage = {};
  for (const [i, name] of ["water", "clouds", "foliage", "highlights"].entries()) {
    let n = 0;
    for (let k = i; k < rgba.length; k += 4) if (rgba[k] >= 64) n++;
    if ((i === 3 ? night && hits >= 16 && hits < w * h * 0.32 : !night) && n >= 12)
      coverage[name] = +(n / (w * h)).toFixed(5);
    else for (let k = i; k < rgba.length; k += 4) rgba[k] = 0;
  }
  return { width: w, height: h, rgba, coverage, night };
}

function finish(values, night, aspect) {
  const header = ["shine", "dust", "blur", "beat"]
    .map((k) =>
      values[k]
        ? `uniform float g_${k}; // {"material":"${k}","default":${values[k]},"range":[0,1]}`
        : `const float g_${k}=0.0;`,
    )
    .join("\n");
  return {
    declarations: `
${header}
${values.beat ? "uniform float g_AudioSpectrum16Left[16];\nuniform float g_AudioSpectrum16Right[16];" : ""}
float wwlRnd(vec2 p){
 vec3 a=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
 a+=dot(a,a.yzx+33.33);
 return fract((a.x+a.y)*a.z);
}`,
    body: `
 float lights=${night ? "texSample2D(g_Texture1,uv).a" : "m.r"};
 float air=${night ? "lights" : "max(m.g,max(m.b,m.r))"};
 float power=${values.beat ? "1.+g_beat*clamp((g_AudioSpectrum16Left[0]+g_AudioSpectrum16Right[0]+g_AudioSpectrum16Left[1]+g_AudioSpectrum16Right[1])*.6,0.,1.)" : "1."};
 ${
   values.blur
     ? `
 vec2 stepUV=vec2(${(0.00155 / aspect).toFixed(7)},.00155);
 vec3 blurred=(texSample2D(g_Texture0,uv+stepUV).rgb+texSample2D(g_Texture0,uv-stepUV).rgb+
 texSample2D(g_Texture0,uv+vec2(stepUV.x,-stepUV.y)).rgb+texSample2D(g_Texture0,uv+vec2(-stepUV.x,stepUV.y)).rgb)*.25;
 gl_FragColor.rgb=mix(gl_FragColor.rgb,blurred,g_blur*m.g);`
     : ""
 }
 vec2 p=uv*vec2(${aspect.toFixed(6)},1.);
 float streak=${night ? "pow(.5+.5*sin(p.x*11.+p.y*4.-g_Time*1.4),4.)" : "smoothstep(1.28,1.94,sin(p.y*510.+sin(p.x*31.+g_Time)*2.+g_Time*2.)+sin(p.x*63.+p.y*165.-g_Time*1.36))"};
 vec2 field=(p+vec2(.011*sin(g_Time*.44+p.y*8.),g_Time*.018))*14.;
 vec2 cell=floor(field);
 float seed=wwlRnd(cell);
 vec2 q=fract(field)-.25-.5*vec2(seed,wwlRnd(cell+7.));
 float dust=(1.-smoothstep(.004,.055,length(q)))*smoothstep(.45,.97,seed)*(.55+.45*sin(g_Time*1.7+seed*60.));
 vec3 radiance=${night ? "mix(gl_FragColor.rgb,vec3(1.),.28)" : "vec3(1.,.91,.63)"}*(lights*streak*g_shine+air*dust*g_dust*1.65);
 gl_FragColor.rgb+=radiance*power*(1.-gl_FragColor.rgb);`,
  };
}

export function attachAtmosphere(source, scene, project, op, protectedPaths, check) {
  const { layerId, expectedEffects, exclude = [], profile = "balanced", audio = false } = op;
  check(
    Object.keys(op).every((k) => ["op", "layerId", "expectedEffects", "exclude", "profile", "audio", "nodes"].includes(k)) &&
      Number.isSafeInteger(layerId) &&
      layerId >= 0 &&
      [0, 1].includes(expectedEffects) &&
      typeof profile === "string" &&
      Object.hasOwn(profiles, profile) &&
      typeof audio === "boolean",
    "INVALID_ATMOSPHERE",
    "特效档位或参数无效",
  );
  check(
    Array.isArray(exclude) &&
      exclude.length <= 32 &&
      exclude.every(
        (r) =>
          Array.isArray(r) &&
          r.length === 4 &&
          r.every((n) => Number.isFinite(n) && n >= 0) &&
          r[2] > 0 &&
          r[3] > 0 &&
          r[0] + r[2] <= 1.000000001 &&
          r[1] + r[3] <= 1.000000001,
      ),
    "INVALID_EXCLUSION",
    "需要归一化保护区",
  );
  const { layer, stack } = effectTarget(scene, op, protectedPaths, check);
  const canvas = scene.general?.orthogonalprojection;
  const [x, y] = vec(layer.origin);
  check(
    canvas &&
      layer.visible !== false &&
      x === canvas.width / 2 &&
      y === canvas.height / 2 &&
      layer.parent == null &&
      (!layer.anchor || layer.anchor === "none") &&
      vec(layer.scale ?? "1 1 1")
        .slice(0, 2)
        .join(" ") === "1 1" &&
      vec(layer.angles ?? "0 0 0").join(" ") === "0 0 0",
    "INVALID_BACKGROUND",
    "需居中、无旋转的可见背景",
  );
  check(
    !stack.length ||
      (stack[0]?.file === "effects/wwgl_regions_" + layerId + "/effect.json" &&
        !stack[0].passes?.[0]?.constantshadervalues?.travel),
    "UNSUPPORTED_STACK",
    "请先检查已有背景效果，避免叠加位移",
  );
  const img = regionImage(source, layer, check);
  if(op.nodes!==undefined)return attachChain(source,scene,project,layer,stack,img,op,check,profiles[profile]);
  const { width, height, rgba, coverage: c, night } = atmosphereMask(img, exclude);
  check(Object.keys(c).length, "NO_REGION", "没有可信的环境区域，请指定其他背景或手绘遮罩");
  const general = (project.general ??= {}),
    props = (general.properties ??= {}),
    constants = {},
    values = {},
    coverage = {};
  const add = (k, v, area) => {
    if (!area) return;
    const user = "wwl" + k + layerId,
      value = +(v * profiles[profile]).toFixed(2);
    check(!Object.hasOwn(props, user), "PROPERTY_CONFLICT", "已有同名属性", { user });
    props[user] = {
      type: "slider",
      text: labels[k],
      min: 0,
      max: 1,
      step: 0.01,
      value,
      order: Object.keys(props).length,
    };
    constants[k] = { value, user };
    values[k] = value;
    coverage[k] = area;
  };
  if (!stack.length) {
    add("water", 0.57, c.water);
    add("clouds", 0.48, c.clouds);
    add("foliage", 0.43, c.foliage);
  }
  add("shine", 0.59, c.water || c.highlights);
  const air = Object.values(c).reduce((a, b) => a + b, 0);
  add("dust", 0.53, air);
  if (profile !== "subtle") add("blur", 0.37, c.clouds);
  if (audio) {
    add("beat", 0.65, air);
    general.supportsaudioprocessing = true;
  }
  const rows = [];
  for (let j = 0; j < height; j += 5) {
    let row = "";
    for (let i = 0; i < width; i += 5) {
      const k = (j * width + i) * 4;
      row += rgba[k] > 48 ? "w" : rgba[k + 1] > 48 ? "c" : rgba[k + 2] > 48 ? "f" : rgba[k + 3] > 48 ? "h" : ".";
    }
    rows.push(row);
  }
  const id = "wwgl_atmosphere_" + layerId,
    key = "effects/" + id + "_mask";
  return appendEffect(source, scene, layer, stack, check, {
    id,
    constants,
    code: regionShader(values, null, finish(values, night, canvas.width / canvas.height)),
    texture: { key, name: "materials/" + key + ".tex", data: encodeTexRgba({ width, height, rgba, mips: false }) },
    detail: { regions: { layerId, coverage, constants, exclude, rows, profile, detected: c, night } },
  });
}
