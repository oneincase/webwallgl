// Native Scene templates. No user-supplied script, shader, file name or URL is evaluated.
import { encodeTexRgba } from "../renderer/vendor/we-scene/pkg/tex-write.js";
import { vertex } from "./agent-mask.mjs";

export const layerOps = [
  "addParticleLayer",
  "addPointerTrail",
  "addTextLayer",
  "addSpectrum",
  "addNowPlaying",
  "addAlbumArt",
  "bindAudioResponse",
];
export const particleCheck = { kind: "particles", inputs: ["dust", "snow", "trail", "off"] };
export const mediaChecks = [
  {
    kind: "layout",
    viewports: [
      [1280, 720],
      [1280, 800],
    ],
    clockSamples: ["00:00", "11:59:59 PM"],
  },
  { kind: "audio", inputs: ["low", "high", "zero"] },
  { kind: "media", inputs: ["trackA", "paused", "trackB", "noArtwork", "noMedia"] },
  { kind: "independence", inputs: ["audioOnly", "metadataOnly"] },
];
const labels = {
  showclock: "显示时钟",
  showdate: "显示日期",
  seconds: "显示秒数",
  use24h: "24 小时制",
  showbars: "显示频谱",
  showmedia: "正在播放",
  showart: "专辑封面",
  showtrail: "鼠标拖尾",
  showdust: "漂浮光尘",
  showsnow: "飘雪",
};
const refs = {
  clock: "time",
  date: "calendar",
  addSpectrum: "spectrum",
  addNowPlaying: "track",
  addAlbumArt: "cover",
  addPointerTrail: "trail",
};
const init = "const p={}; export function applyUserProperties(d){for(const k in d)p[k]=d[k];} ";
const pad = 'function two(n){return ("0"+n).slice(-2);} ';
const media = `let active=false,track="",by="",record="",pos=0,dur=0,state=0;
export function mediaStatusChanged(e){active=e.enabled;}
export function mediaPropertiesChanged(e){track=e.title||"";by=e.artist||"";record=e.album||"";}
export function mediaPlaybackChanged(e){state=e.state;}
export function mediaTimelineChanged(e){pos=e.position;dur=e.duration;}`;
const encoder = new TextEncoder();
const vec = (x, y) => [+x.toFixed(3), +y.toFixed(3), 0].join(" ");
function particle(preset, w, h, rate, count, life, material) {
  const trail = preset === "trail",
    snow = preset === "snow",
    s = h / 1080;
  return {
    material,
    flags: 0,
    maxcount: count,
    starttime: trail ? 0 : Math.min(life, 8),
    ...(trail ? { controlpoint: [{ id: 0, flags: 1, locktopointer: true, offset: "0 0 0" }] } : {}),
    emitter: [
      {
        id: 1,
        name: "boxrandom",
        controlpoint: 0,
        rate,
        origin: vec(0, snow ? h * 0.52 : 0),
        distancemax: trail ? vec(3 * s, 3 * s) : vec(w * 0.55, snow ? 5 : h * 0.55),
      },
    ],
    initializer: [
      { id: 2, name: "lifetimerandom", min: life * 0.65, max: life },
      { id: 3, name: "sizerandom", min: (trail ? 9 : 5) * s, max: (trail ? 24 : 17) * s },
      {
        id: 4,
        name: "velocityrandom",
        min: vec(-15 * s, (snow ? -164 : trail ? -18 : 8) * s),
        max: vec(20 * s, (snow ? -92 : trail ? 10 : 34) * s),
      },
      {
        id: 5,
        name: "colorrandom",
        min: snow ? "166 209 250" : trail ? "100 207 255" : "255 118 37",
        max: snow ? "255 255 255" : trail ? "226 255 255" : "255 221 124",
      },
      { id: 6, name: "alpharandom", min: 0.44, max: 0.98 },
    ],
    operator: [
      { id: 7, name: "movement", gravity: "0 0 0", drag: 0 },
      { id: 8, name: "alphafade", fadeintime: trail ? 0.02 : 0.16, fadeouttime: trail ? 0.14 : 0.67 },
    ],
    renderer: [{ id: 9, name: "sprite" }],
  };
}

function spectrum(bands) {
  return `varying vec2 v_TexCoord;
uniform sampler2D g_Texture0; // {"hidden":true}
uniform float g_AudioSpectrum${bands}Left[${bands}];
uniform float g_AudioSpectrum${bands}Right[${bands}];
void main(){
 float x=clamp(v_TexCoord.x,0.0,0.99999)*${bands}.0;
 float a=0.0;
 for(int i=0;i<${bands};i++){
  if(abs(floor(x)-float(i))<0.4)a=0.5*(g_AudioSpectrum${bands}Left[i]+g_AudioSpectrum${bands}Right[i]);
 }
 float level=clamp(a,0.,1.);
 float bar=step(.001,level)*(1.-smoothstep(max(0.,.48*level-.012),.48*level+.004,abs(v_TexCoord.y-.5)));
 float alpha=bar*(1.-smoothstep(.27,.38,abs(fract(x)-.5)));
 gl_FragColor=vec4(mix(vec3(1.,.52,.22),vec3(1.,.95,.83),level),alpha);
}`;
}

// Coordinates use top-left design pixels. A centered crop is assumed on both desktop ratios.
export function addComponents(source, scene, project, proposal, check, measure) {
  const ops = proposal.operations.filter((o) => layerOps.includes(o?.op));
  const { width: w, height: h } = scene.general?.orthogonalprojection ?? {};
  check(
    [w, h].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 32768),
    "INVALID_CANVAS",
    "组件需要有效的正交场景尺寸",
  );
  const canvas = proposal.canvas;
  if (canvas !== undefined)
    check(
      Array.isArray(canvas?.size) &&
        canvas.size.length === 2 &&
        canvas?.origin === "top-left" &&
        canvas.anchor === "center" &&
        canvas.size?.[0] === w &&
        canvas.size?.[1] === h,
      "INVALID_CANVAS",
      "提案画布与场景不符",
    );
  const general = (project.general ??= {});
  const props = (general.properties ??= {});
  const ids = new Set(scene.objects.map((o) => String(o.id)));
  let last = scene.objects.reduce((m, o) => (Number.isSafeInteger(+o.id) ? Math.max(m, +o.id) : m), 0);
  const files = [],
    diff = [],
    used = new Set(),
    names = new Set(source.pkg.entries.map((e) => e.name.toLowerCase()));
  const propKeys = new Set(Object.keys(props).map((k) => k.toLowerCase()));
  const exposures = new Map();
  const hasClock = ops.some((o) => o.op === "addTextLayer" && o.preset === "clock");
  const hasTrack = ops.some((o) => o.op === "addNowPlaying");
  let order = Math.max(0, ...Object.values(props).map((p) => (Number.isFinite(p?.order) ? p.order : 0)));
  const factor = Math.min(w / 1920, h / 1080);
  for (const op of ops) {
    const type = op.op,
      particleOp = type === "addParticleLayer" || type === "addPointerTrail";
    const allowed = {
      addTextLayer:
        op.preset === "clock" ? ["preset", "use24h", "seconds", "ink"] : ["preset", "weekday", "locale", "ink"],
      addNowPlaying: ["fields", "missing", "ink"],
      addAlbumArt: ["size", "missing", "texture"],
      addSpectrum: ["bands", "mirror"],
      addPointerTrail: ["rate", "budget", "lifetime"],
      addParticleLayer: ["preset", "rate", "budget", "lifetime"],
      bindAudioResponse: ["mode", "target", "strength", "signal"],
    };
    const bad = () => check(false, "INVALID_COMPONENT", "组件参数或预设无效", { op: type });
    const common = type === "bindAudioResponse" ? ["op"] : ["op", "ref", "visible", ...(particleOp ? [] : ["center"])];
    if (!Object.keys(op).every((k) => common.includes(k) || allowed[type].includes(k))) bad();
    if (type === "bindAudioResponse") {
      check(
        op.mode === "reuse" &&
          op.target === "parameters[fxreact].default" &&
          op.signal === "low" &&
          Number.isFinite(op.strength) &&
          op.strength === props.fxreact?.value &&
          general.supportsaudioprocessing === true &&
          !used.has("reuse") &&
          scene.objects.some(
            (o) =>
              typeof o.alpha?.script === "string" &&
              o.alpha.script.includes("registerAudioBuffers") &&
              o.alpha.script.includes("fxreact"),
          ),
        "MISSING_DRIVER",
        "仅允许复用已存在且值一致的低频驱动",
      );
      used.add("reuse");
      continue;
    }
    if (type === "addTextLayer" && !["clock", "date"].includes(op.preset)) bad();
    if (type === "addParticleLayer" && !["dust", "snow"].includes(op.preset)) bad();
    const ref = type === "addParticleLayer" ? op.preset : refs[op.preset ?? type];
    if (
      !ref ||
      (op.ref !== undefined && op.ref !== ref) ||
      (op.visible !== undefined && typeof op.visible !== "boolean")
    )
      bad();
    check(!used.has(ref), "DUPLICATE_TARGET", "同一组件只能新增一次", { ref });
    used.add(ref);
    if (op.ink !== undefined && !["light", "dark"].includes(op.ink)) bad();
    const visible = op.visible ?? true;
    const enablesAudio = ref === "spectrum" && general.supportsaudioprocessing !== true;
    const slug = "wwgl_agent_" + ref;
    let particleBudget;
    const layers = [],
      keys = [],
      added = [];
    function expose(key, value, field = "visible", parent) {
      check(!propKeys.has(key), "PROPERTY_CONFLICT", "保留已存在的 WE 属性", { key });
      propKeys.add(key);
      keys.push(key);
      exposures.set(key, ref + "." + field);
      props[key] = {
        type: "bool",
        value,
        text: labels[key],
        order: ++order,
        ...(parent ? { condition: parent + ".value == true" } : {}),
      };
    }
    function put(name, data, group) {
      check(!names.has(name.toLowerCase()), "RESOURCE_CONFLICT", "同名资源已存在", { name });
      names.add(name.toLowerCase());
      added.push(name);
      files.push({
        name,
        group,
        data:
          data instanceof Uint8Array ? data : encoder.encode(typeof data === "string" ? data : JSON.stringify(data)),
      });
    }
    const defaults = {
      time: [416, 158],
      calendar: [416, 230],
      track: [603, 918],
      cover: [227, 915],
      spectrum: [1434, 916],
    };
    const coord = defaults[ref];
    const center =
      op.center ?? (coord ? [w / 2 + (coord[0] - 960) * factor, h / 2 + (coord[1] - 540) * factor] : [w / 2, h / 2]);
    if (!Array.isArray(center) || center.length !== 2 || !center.every(Number.isFinite)) bad();
    const [x, y] = center;
    function layer(name, body, offset = 0) {
      const id = ++last;
      check(Number.isSafeInteger(id) && !ids.has(String(id)), "ID_CONFLICT", "无可用图层 ID");
      ids.add(String(id));
      layers.push(id);
      check(!scene.objects.some((o) => o.name === name), "NAME_CONFLICT", "已有同名图层，保留现有脚本的名称引用", {
        name,
      });
      scene.objects.push({
        id,
        name,
        origin: vec(x, h - y - offset * factor),
        angles: "0 0 0",
        scale: "1 1 1",
        anchor: "none",
        ...body,
      });
    }
    function safe(width, height) {
      if (measure) return measure(ref, width, height, center);
      const halfW = Math.min(w, h * 1.6) / 2,
        halfH = Math.min(h, (w * 9) / 16) / 2;
      check(
        Math.abs(x - w / 2) + width / 2 <= halfW + 0.001 && Math.abs(y - h / 2) + height / 2 <= halfH + 0.001,
        "UNSAFE_LAYOUT",
        "组件超出 16∶9 与 16∶10 共同可见区域",
        { ref, center, width, height },
      );
    }
    function text(name, size, width, script, extra = {}, offset = 0) {
      layer(
        name,
        {
          color: "1 .969 .914",
          font: "systemfont_microsoftyahei",
          pointsize: size * factor,
          alpha: 1,
          opaquebackground: false,
          horizontalalign: "center",
          verticalalign: "center",
          padding: Math.round(16 * factor),
          size: Math.ceil(width * factor) + " " + Math.ceil(size * 5.8 * factor),
          text: { value: "", script: init + script },
          ...extra,
          ...(op.ink === "dark"
            ? { color: ".045 .15 .24", alpha: 1 }
            : op.ink === "light"
              ? { castshadow: true, color: "1 .98 .94", alpha: 1 }
              : {}),
        },
        offset,
      );
    }
    if (particleOp) {
      const trail = ref === "trail",
        snow = ref === "snow";
      const rate = op.rate ?? (trail ? 92 : snow ? 20 : 12),
        budget = op.budget ?? (trail ? 72 : snow ? 260 : 108),
        lifetime = op.lifetime ?? (trail ? 0.58 : snow ? 12 : 8);
      if (
        !Number.isInteger(rate) ||
        rate < 1 ||
        rate > 240 ||
        !Number.isInteger(budget) ||
        budget < 1 ||
        budget > 800 ||
        !Number.isFinite(lifetime) ||
        lifetime < 0.1 ||
        lifetime > (trail ? 2 : 20)
      )
        bad();
      particleBudget = budget;
      const key = "show" + ref;
      expose(key, visible);
      const owner = "particles/" + slug + ".json",
        mat = "materials/particles/" + slug + ".json";
      put(owner, particle(ref, w, h, rate, budget, lifetime, mat), owner);
      put(
        mat,
        {
          passes: [
            {
              cullmode: "nocull",
              depthtest: "disabled",
              depthwrite: "disabled",
              shader: "genericparticle",
              blending: snow ? "translucent" : "additive",
              textures: ["particle/halo"],
            },
          ],
        },
        owner,
      );
      layer(labels[key], {
        particle: owner,
        visible: { value: visible, user: key },
        instanceoverride: { alpha: 1, count: 1, lifetime: 1, rate: 1, size: 1, speed: 1 },
      });
    } else if (ref === "time") {
      if ([op.seconds, op.use24h].some((v) => v !== undefined && typeof v !== "boolean")) bad();
      safe(605 * factor, 116 * factor);
      expose("showclock", visible);
      expose("seconds", op.seconds ?? false, "seconds", "showclock");
      expose("use24h", op.use24h ?? true, "use24h", "showclock");
      text(
        "Local time",
        20,
        605,
        pad +
          'export function update(){if(!p.showclock)return "";const d=new Date(),h=d.getHours();return (p.use24h?two(h):String(h%12||12))+":"+two(d.getMinutes())+(p.seconds?":"+two(d.getSeconds()):"")+(p.use24h?"":h<12?" AM":" PM");}',
        { font: "systemfont_georgia" },
      );
    } else if (ref === "calendar") {
      if (
        (op.weekday !== undefined && typeof op.weekday !== "boolean") ||
        (op.locale !== undefined && op.locale !== "zh-CN")
      )
        bad();
      safe(540 * factor, 48 * factor);
      expose("showdate", visible, "visible", hasClock ? "showclock" : null);
      text(
        "Calendar",
        7.9,
        540,
        pad +
          "export function update(){if(" +
          (hasClock ? "!p.showclock||" : "") +
          '!p.showdate)return "";const d=new Date();return two(d.getMonth()+1)+" 月 "+two(d.getDate())+" 日"' +
          (op.weekday === false ? "" : '+ "     ·     星期"+"日一二三四五六".charAt(d.getDay())') +
          ";}",
      );
    } else if (ref === "track") {
      if (
        (op.missing !== undefined && op.missing !== "hide") ||
        (op.fields !== undefined && JSON.stringify(op.fields) !== '["title","artist","album","position","duration"]')
      )
        bad();
      safe(590 * factor, 170 * factor);
      expose("showmedia", visible);
      const limited = {
        limitwidth: true,
        limitrows: true,
        maxrows: 1,
        maxwidth: Math.floor(560 * factor),
        limituseellipsis: true,
      };
      text("Track", 10.6, 590, media + 'export function update(){return active&&p.showmedia?track:"";}', limited, -52);
      text(
        "Artist",
        7.4,
        590,
        media + 'export function update(){return active&&p.showmedia?by+(by&&record?"   /   ":"")+record:"";}',
        { ...limited, alpha: 0.84 },
        5,
      );
      text(
        "Progress",
        6.6,
        590,
        pad +
          media +
          'function fmt(s){return two(Math.floor(s/60))+":"+two(Math.floor(s%60));} export function update(){return active&&p.showmedia?(state===2?"PAUSED":"ON AIR")+"      "+fmt(pos)+(dur>0?"  /  "+fmt(dur):""):"";}',
        { color: "1 .75 .54" },
        54,
      );
    } else {
      const bars = ref === "spectrum";
      if (bars && (![16, 32, 64].includes(op.bands ?? 32) || (op.mirror !== undefined && op.mirror !== "vertical")))
        bad();
      if (
        !bars &&
        ((op.texture !== undefined && op.texture !== "$mediaThumbnail") ||
          (op.missing !== undefined && op.missing !== "hide"))
      )
        bad();
      const size = op.size ?? (bars ? [604, 148] : [152, 152]).map((n) => Math.max(1, Math.round(n * factor)));
      if (
        !Array.isArray(size) ||
        size.length !== 2 ||
        !size.every((n) => Number.isInteger(n) && n > 0 && n <= 4096) ||
        (!bars && size[0] !== size[1])
      )
        bad();
      const [width, height] = size;
      safe(width, height);
      const model = "models/" + slug + ".json",
        mat = "materials/" + slug + ".json";
      put(model, { material: mat, width, height }, model);
      put(
        mat,
        {
          passes: [
            {
              shader: "genericimage2",
              combos: { VERSION: 2 },
              blending: "translucent",
              cullmode: "nocull",
              depthtest: "disabled",
              depthwrite: "disabled",
              textures: [slug],
            },
          ],
        },
        model,
      );
      put(
        "materials/" + slug + ".tex",
        encodeTexRgba({ width: 1, height: 1, rgba: new Uint8Array(4), mips: false, lz4: false }),
        model,
      );
      if (!bars) {
        expose("showart", visible, "visible", hasTrack ? "showmedia" : null);
        layer("Cover", {
          image: model,
          instance: { usertextures: [{ name: "$mediaThumbnail" }] },
          alpha: {
            value: 0,
            script:
              init +
              "let art=false,active=false;export function mediaStatusChanged(e){active=e.enabled;}export function mediaThumbnailChanged(e){art=e.hasThumbnail;}export function update(){return active&&art&&p.showart" +
              (hasTrack ? "&&p.showmedia" : "") +
              "?1:0;}",
          },
        });
      } else {
        expose("showbars", visible);
        general.supportsaudioprocessing = true;
        const shader = "effects/" + slug,
          owner = shader + "/effect.json",
          material = "materials/" + shader + ".json",
          frag = "shaders/" + shader + ".frag",
          vert = "shaders/" + shader + ".vert";
        put(
          owner,
          { version: 1, name: slug, group: "webwallgl", passes: [{ material }], dependencies: [material, frag, vert] },
          owner,
        );
        put(
          material,
          {
            passes: [
              {
                shader,
                blending: "normal",
                cullmode: "nocull",
                depthtest: "disabled",
                depthwrite: "disabled",
                alphawriting: "enabled",
              },
            ],
          },
          owner,
        );
        put(frag, spectrum(op.bands ?? 32), owner);
        put(vert, vertex, owner);
        layer("Spectrum", {
          image: model,
          visible: { value: visible, user: "showbars" },
          effects: [{ file: owner, name: slug, visible: true, passes: [{ constantshadervalues: {} }] }],
        });
      }
    }
    diff.push({
      path: "components[" + ref + "]",
      component: {
        ref,
        center,
        layers,
        properties: keys,
        ...(enablesAudio ? { enablesAudio: true } : {}),
        ...(particleOp ? { budget: particleBudget } : {}),
      },
      added,
      directLayers: [],
      scriptCandidates: [],
    });
  }
  if (proposal.expose !== undefined)
    check(
      proposal.expose &&
        typeof proposal.expose === "object" &&
        !Array.isArray(proposal.expose) &&
        Object.entries(proposal.expose).every(([k, v]) => exposures.get(k) === v),
      "INVALID_EXPOSURE",
      "提案属性与组件不匹配",
    );
  return { files, diff };
}
