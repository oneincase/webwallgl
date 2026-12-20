// An ordered chain: each pass reads its predecessor and one immutable mask channel.
// Only trusted templates and validated numbers enter the shader.
import { encodeTexRgba } from "../renderer/vendor/we-scene/pkg/tex-write.js";
import { appendEffect } from "./agent-mask.mjs";
export const kinds = ["rays", "energy", "rain", "fire", "smoke", "bloom", "pointer", "particles"];
const labels = ["光束", "能量流", "雨滴折射", "火焰", "烟雾", "辉光", "鼠标拖尾", "粒子"];
const defaults = [0.6, 0.68, 0.62, 0.63, 0.44, 0.56, 0.72, 0.5];
const number = (n) => n.toFixed(7);
const noise = `
float hash21(vec2 a){
 vec3 p=fract(vec3(a.xyx)*vec3(.1031,.1030,.0973));
 p+=dot(p,p.yzx+33.33);
 return fract((p.x+p.y)*p.z);
}
float softNoise(vec2 p){
 vec2 i=floor(p),f=fract(p);
 f=f*f*(3.-2.*f);
 return mix(mix(hash21(i),hash21(i+vec2(1.,0.)),f.x),mix(hash21(i+vec2(0.,1.)),hash21(i+1.),f.x),f.y);
}
float fbm(vec2 p){
 float s=0.;
 for(int i=0;i<4;i++){s+=softNoise(p)*(.53/exp2(float(i)));p=vec2(p.x*1.66-p.y*1.22,p.y*1.66+p.x*1.22)+4.5;}
 return s;
}`;
const bodies = {
  rays: `
 vec2 delta=vec2(.5,.43)-local;
 vec3 light=vec3(0.);
 for(int i=1;i<=12;i++){
  float f=float(i)/12.;
  vec3 tex=texSample2D(g_Texture0,uv+delta*size*f*.85).rgb;
  light+=max(tex-.44,vec3(0.))*(1.-f*.45);
 }
 float angle=atan(delta.y,delta.x+.000001);
 float spokes=(.52+.24*sin(angle*39.+.42*sin(t*.45))+.2*sin(angle*23.+t*.32))*smoothstep(.11,.245,length(delta*vec2(1.55,1.)));
 outColor+=light*.16*spokes*(1.-src.rgb);`,
  energy: `
 float phase=fract(length((local-vec2(.5,0.))*vec2(.84,1.))*2.4-t*.45);
 float pulse=exp(-abs(phase-.54)*13.);
 vec3 neon=mix(vec3(1.,.028,.49),vec3(.08,.72,1.),smoothstep(.42,.58,local.x));
 float rail=abs(abs(local.x-.5)-(.012+.275*local.y));
 float road=exp(-rail*75.)+.6*exp(-rail*320.);
 outColor+=(neon+.44*pulse)*(.32+1.1*pulse)*(.24+road)*(1.-src.rgb);`,
  rain: `
 vec2 p=uv*vec2(aspect,1.)*32.;
 p.x+=p.y*.14;
 float column=floor(p.x);
 p.y=p.y*.46-t*(.78+hash21(vec2(column,3.))*.84)+hash21(vec2(column,9.))*12.;
 float seed=hash21(floor(p));
 vec2 d=fract(p)-vec2(.18+.64*seed,.62);
 float radius=.052+seed*.082;
 float r=length(d*vec2(1.,1.67))/radius;
 float drop=1.-smoothstep(.64,1.,r);
 float trail=(1.-smoothstep(.003,.027,abs(d.x)))*smoothstep(-.6,-.1,d.y)*(1.-step(0.,d.y));
 vec2 offset=vec2(d.x,d.y*1.6)*.086*drop;
 vec3 through=texSample2D(g_Texture0,clamp(uv+offset,vec2(0.),vec2(1.))).rgb;
 float gleam=(1.-smoothstep(.012,.045,length(d+vec2(.03,.018))))*drop;
 outColor=mix(src.rgb,through,drop)+vec3(.6,.8,1.)*(gleam*.88+trail*.26+drop*.16)*smoothstep(.23,.67,seed);`,
  fire: `
 vec2 p=vec2(local.x*7.,local.y*3.+t*1.65);
 float f=fbm(p+vec2(1.6*softNoise(p*.67),0.));
 float heat=smoothstep(.78,1.37,local.y+f*.82-abs(local.x-.5)*.42);
 outColor+=vec3(1.65*heat,.89*heat*heat,.28*pow(heat,4.))*(1.-src.rgb);`,
  smoke: `
 vec2 p=vec2(local.x*4.-t*.18,local.y*3.+t*.45);
 float fog=fbm(p+vec2(fbm(p+4.),fbm(p+9.))*1.8);
 outColor=mix(src.rgb,vec3(.67,.57,.87),smoothstep(.32,.84,fog)*.68);`,
  pointer: `
 vec2 trail=uv-g_PointerPosition;
 vec2 travel=g_PointerPosition-g_PointerPositionLast;
 float dist=length(trail-travel*.5*fract(t*1.6));
 float line=exp(-dist*90.)*(.45+.55*sin(t*7.));
 float halo=exp(-length(trail)*24.);
 outColor+=vec3(.14,.86,1.)*(line*.85+halo*.22)*(1.-src.rgb);
 `,
  particles: `
 vec2 p=uv*vec2(aspect,1.)*28.+vec2(t*.08,-t*.18);
 vec2 cell=floor(p),q=fract(p)-.5;
 float seed=hash21(cell);
 float bubble=(1.-smoothstep(.035,.08,length(q+vec2(0.,sin(t+seed*8.)*.12))))*step(.64,seed);
 outColor+=vec3(.15,.75,1.)*bubble*.38*(1.-src.rgb);
 `,
  bloom: `
 vec3 halo=vec3(0.);
 for(int i=0;i<16;i++){
  float a=float(i)*2.39996;
  vec2 d=vec2(cos(a)/aspect,sin(a))*(.002+.0011*float(i));
  vec3 tap=texSample2D(g_Texture0,clamp(uv+d,vec2(0.),vec2(1.))).rgb;
  halo+=tap*smoothstep(.48,.95,max(max(tap.r,tap.g),tap.b));
 }
 outColor+=halo*.146*(1.-src.rgb);`,
};
function shader(node, aspect, audio) {
  const [x, y, w, h] = node.area.map(number);
  return `varying vec2 v_TexCoord;
uniform sampler2D g_Texture0; // {"hidden":true}
uniform sampler2D g_Texture1; // {"hidden":true}
uniform float g_Time;
${node.kind === "pointer" ? "uniform vec2 g_PointerPosition;\nuniform vec2 g_PointerPositionLast;" : ""}
uniform float g_Strength; // {"material":"strength","default":${node.value},"range":[0,1]}
${audio ? "uniform float g_AudioSpectrum16Left[16];\nuniform float g_AudioSpectrum16Right[16];" : ""}
${["rain", "fire", "smoke", "particles"].includes(node.kind) ? noise : ""}
void main(){
 vec2 uv=v_TexCoord;
 vec4 src=texSample2D(g_Texture0,uv);
 float m=texSample2D(g_Texture1,uv).${node.channel};
 float t=g_Time;
 float aspect=${number(aspect)};
 vec2 size=vec2(${w},${h});
 vec2 local=(uv-vec2(${x},${y}))/size;
 vec3 outColor=src.rgb;
 ${bodies[node.kind]}
 float gain=${audio ? "1.+.52*clamp(g_AudioSpectrum16Left[0]+g_AudioSpectrum16Right[0],0.,1.)" : "1."};
 gl_FragColor=vec4(mix(src.rgb,clamp(outColor,vec3(0.),vec3(1.)),min(1.,g_Strength*m*gain)),src.a);
}`;
}
const rect = (r) =>
  Array.isArray(r) &&
  r.length === 4 &&
  r.every((v) => Number.isFinite(v) && v >= 0) &&
  r[2] >= 0.01 &&
  r[3] >= 0.01 &&
  r[0] + r[2] <= 1.00000001 &&
  r[1] + r[3] <= 1.00000001;
export function attachChain(source, scene, project, layer, stack, img, op, check, gain) {
  const { nodes, exclude = [], audio = false, layerId } = op;
  check(Array.isArray(nodes) && nodes.length > 0 && nodes.length <= 6, "INVALID_GRAPH", "需要 1 至 6 个有序节点");
  const scale = Math.min(1, 512 / Math.max(img.width, img.height));
  const width = Math.max(1, Math.round(img.width * scale)),
    height = Math.max(1, Math.round(img.height * scale));
  const masks = [],
    files = [],
    passes = [],
    constants = {},
    coverage = {};
  const general = (project.general ??= {}),
    props = (general.properties ??= {});
  if (audio) general.supportsaudioprocessing = true;
  const prefix = "wwgl_chain_" + layerId + "_";
  for (const [index, n] of nodes.entries()) {
    check(
      n &&
        kinds.includes(n.kind) &&
        Object.keys(n).every((k) => ["kind", "mask", "area", "strength"].includes(k)) &&
        (n.area === undefined || rect(n.area)) &&
        (n.mask === undefined || ["all", "lights", "shadows"].includes(n.mask)) &&
        (n.strength === undefined || (Number.isFinite(n.strength) && n.strength > 0 && n.strength <= 1)),
      "INVALID_NODE",
      "节点类型、遮罩、选区或强度无效",
      { index },
    );
    const { kind, area = [0, 0, 1, 1], mask = "all" } = n;
    const id = kinds.indexOf(kind),
      value = n.strength ?? +(defaults[id] * gain).toFixed(2),
      user = "wwlchain" + layerId + "n" + index;
    check(!Object.hasOwn(props, user), "PROPERTY_CONFLICT", "节点属性已存在", { user });
    const pack = Math.floor(index / 4),
      c = index % 4,
      rgba = (masks[pack] ??= new Uint8Array(width * height * 4));
    const [a, b, w, h] = area;
    let count = 0;
    const rows = [],
      stride = Math.max(1, Math.ceil(Math.max(width, height) / 96));
    for (let j = 0; j < height; j++) {
      let row = "";
      for (let i = 0; i < width; i++) {
        const u = (i + 0.5) / width,
          v = (j + 0.5) / height;
        let weight = Math.min(
          1,
          (u - a) / (0.08 * w),
          (a + w - u) / (0.08 * w),
          (v - b) / (0.08 * h),
          (b + h - v) / (0.08 * h),
        );
        if (!n.area) weight = 1;
        for (const [x, y, r, s] of exclude) {
          const dist = Math.hypot(Math.max(0, x - u, u - x - r) * width, Math.max(0, y - v, v - y - s) * height);
          const f = Math.max(0, Math.min(1, (dist - 2) / (0.08 * Math.min(width, height))));
          weight = Math.min(weight, f * f * (3 - 2 * f));
        }
        const k = (Math.floor(v * img.height) * img.width + Math.floor(u * img.width)) * img.channels;
        const light = Math.max(img.data[k], img.data[k + 1], img.data[k + 2]) / 255;
        if (mask === "lights") weight *= Math.min(1, Math.max(0, (light - 0.12) * 2.4));
        if (mask === "shadows") weight *= 1 - light;
        const z = (rgba[(j * width + i) * 4 + c] = Math.round(Math.max(0, weight) * 255));
        if (z > 24) count++;
        if (j % stride === 0 && i % stride === 0) row += z > 24 ? "h" : ".";
      }
      if (row) rows.push(row);
    }
    check(count > 0, "EMPTY_NODE", "保护区或亮度条件清空了节点", { index });
    const ref = kind + index;
    constants[ref] = { value, user };
    coverage[ref] = +(count / (width * height)).toFixed(6);
    props[user] = {
      type: "slider",
      text: index + 1 + " · " + labels[id],
      min: 0,
      max: 1,
      step: 0.01,
      value,
      order: Object.keys(props).length,
    };
    passes.push({ kind, ref, area, mask, channel: "rgba"[c], pack, value, rows });
  }
  const textures = masks.map((rgba, i) => {
    const key = "effects/" + prefix + "mask" + i;
    return { key, name: "materials/" + key + ".tex", data: encodeTexRgba({ width, height, rgba, mips: false }) };
  });
  for (const [i, node] of passes.entries()) {
    const texture = textures[node.pack];
    const result = appendEffect(source, scene, layer, layer.effects ?? [], check, {
      id: prefix + i + "_" + node.kind,
      code: shader(node, img.width / img.height, audio),
      texture,
      constants: { strength: constants[node.ref] },
    });
    files.push(...result.files.filter((f) => i % 4 === 0 || f.name !== texture.name));
  }
  for (const [pack, tex] of textures.entries()) {
    const owners = passes.flatMap((node, i) =>
      node.pack === pack ? ["effects/" + prefix + i + "_" + node.kind + "/effect.json"] : [],
    );
    if (owners.length > 1) files.find((f) => f.name === tex.name).group = owners;
  }
  return {
    files,
    change: {
      path: "layers[" + layerId + "].effects",
      before: stack.length,
      after: layer.effects.length,
      directLayers: [layerId],
      scriptCandidates: [],
      added: files.map((f) => f.name),
      regions: { layerId, rows: passes[0].rows, passes, constants, coverage, exclude, audio },
    },
  };
}
