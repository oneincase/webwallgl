// A cutout stage for landscape illustrations. The sky and the shoreline have
// separate sampling coordinates; neither borrows the foreground's pixels.
import { encodeTexRgba } from "../renderer/vendor/we-scene/pkg/tex-write.js";

const clamp = (v, hi = 1) => Math.max(0, Math.min(hi, v));
function validate(spec, check) {
  const pair = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
  check(
    spec &&
      typeof spec === "object" &&
      Object.keys(spec).every((k) => ["size", "skyline", "frame", "canopy", "waterline"].includes(k)) &&
      pair(spec.size) &&
      spec.size.every((v) => Number.isInteger(v) && v >= 16 && v <= 8192),
    "INVALID_PLANES",
    "需要原画参考尺寸",
  );
  const [w, h] = spec.size;
  const path = (pts, min) =>
    Array.isArray(pts) &&
    pts.length >= min &&
    pts.length <= 256 &&
    pts.every((p) => pair(p) && p[0] >= 0 && p[0] <= w && p[1] >= 0 && p[1] <= h);
  check(
    path(spec.skyline, 2) &&
      spec.skyline[0][0] === 0 &&
      spec.skyline.at(-1)[0] === w &&
      Array.isArray(spec.frame) &&
      spec.frame.length <= 16 &&
      spec.frame.every((p) => path(p, 3)) &&
      (!spec.canopy || path(spec.canopy, 3)) &&
      Number.isFinite(spec.waterline) &&
      spec.waterline > 0 &&
      spec.waterline < h,
    "INVALID_PLANES",
    "天际线须从画布左边界延伸到右边界，前景使用多边形，水线在画布内",
  );
}

// Scan conversion in design coordinates. Supersample the silhouette vertically
// and use exact horizontal pixel coverage at each crossing.
function paint(out, w, h, points, visit) {
  const crossings = [];
  for (let y = 0; y < h; y++)
    for (let sub = 0; sub < 4; sub++) {
      const v = y + (sub + 0.5) / 4;
      crossings.length = 0;
      for (let j = 0, k = points.length - 1; j < points.length; k = j++) {
        const [x0, y0] = points[k],
          [x1, y1] = points[j];
        if (y0 > v !== y1 > v) crossings.push(x0 + ((x1 - x0) * (v - y0)) / (y1 - y0));
      }
      crossings.sort((a, b) => a - b);
      for (let k = 0; k + 1 < crossings.length; k += 2) {
        const l = clamp(crossings[k], w),
          r = clamp(crossings[k + 1], w);
        for (let x = Math.floor(l); x < r; x++) {
          const i = y * w + x;
          const weight = (Math.min(x + 1, r) - Math.max(x, l)) * 0.25;
          out[i] = Math.min(1, out[i] + (visit ? visit(i) : 1) * weight);
        }
      }
    }
}

// Pull valid colors into a pyramid, then interpolate from coarse to fine.
// Eroding the source first stops antialiased foreground colors from leaving a
// second outline behind when the camera reveals the other side of a cut.
function fill(p, w, h) {
  if (w === 1 && h === 1) return;
  const W = Math.ceil(w / 2),
    H = Math.ceil(h / 2),
    coarse = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let n = 0,
        r = 0,
        g = 0,
        b = 0;
      for (let v = 2 * y; v < Math.min(2 * y + 2, h); v++)
        for (let u = 2 * x; u < Math.min(2 * x + 2, w); u++) {
          const k = 4 * (v * w + u);
          if (!p[k + 3]) continue;
          r += p[k];
          g += p[k + 1];
          b += p[k + 2];
          n++;
        }
      const k = (y * W + x) * 4;
      if (n) {
        coarse[k] = Math.round(r / n);
        coarse[k + 1] = Math.round(g / n);
        coarse[k + 2] = Math.round(b / n);
        coarse[k + 3] = 255;
      }
    }
  fill(coarse, W, H);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (p[i + 3]) continue;
      const u = clamp(x * 0.5 - 0.25, W - 1),
        v = clamp(y * 0.5 - 0.25, H - 1);
      const x0 = Math.floor(u),
        y0 = Math.floor(v),
        f = u - x0,
        g = v - y0;
      const a = (y0 * W + x0) * 4,
        dx = x0 + 1 < W ? 4 : 0,
        dy = y0 + 1 < H ? W * 4 : 0;
      for (let c = 0; c < 3; c++) {
        const k = a + c;
        p[i + c] = Math.round(
          (coarse[k] * (1 - f) + coarse[k + dx] * f) * (1 - g) +
            (coarse[k + dy] * (1 - f) + coarse[k + dx + dy] * f) * g,
        );
      }
    }
}

function distanceFromCut(w, h, visible) {
  const d = new Uint16Array(w * h);
  for (let i = 0; i < d.length; i++)
    if (visible(i)) {
      d[i] = 1 + Math.min(i % w ? d[i - 1] : 10000, i >= w ? d[i - w] : 10000);
    }
  for (let i = d.length - 1; i >= 0; i--)
    if (d[i]) {
      d[i] = Math.min(d[i], 1 + (i % w < w - 1 ? d[i + 1] : 10000), 1 + (i < d.length - w ? d[i + w] : 10000));
    }
  return d;
}
function plate(img, visible, alpha, frame, sky, check) {
  const { width: w, height: h, data, channels } = img,
    n = w * h;
  const pixels = new Uint8Array(n * 4);
  const distance = distanceFromCut(w, h, sky ? visible : (i) => frame[i] < 0.01);
  const inset = Math.max(1, Math.round(w * 0.005));
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!visible(i) || distance[i] <= inset) continue;
    const k = i * 4;
    pixels[k + 3] = 255;
    count++;
    for (let c = 0; c < 3; c++) pixels[k + c] = data[i * channels + c];
  }
  check(count > 0, "INVALID_PLANES", "视差图层过窄，无法补齐遮挡区");
  fill(pixels, w, h);
  for (let i = 0; i < n; i++) {
    const k = i * 4;
    if (!pixels[k + 3] && visible(i)) {
      const f = clamp((distance[i] - 1) / inset);
      for (let c = 0; c < 3; c++) pixels[k + c] = Math.round(pixels[k + c] * (1 - f) + data[i * channels + c] * f);
    }
    pixels[k + 3] = Math.round(alpha[i] * 255);
  }
  return pixels;
}
export function compilePlanes(img, spec, key, check) {
  validate(spec, check);
  const { width: w, height: h, channels, data } = img;
  check(w * h <= 8388608 && w >= 16 && h >= 16, "INVALID_PLANES", "分层视差支持最高 8388608 像素，最短边至少 16 像素");
  const [W, H] = spec.size;
  const scale = (points) => points.map(([x, y]) => [(x * w) / W, (y * h) / H]);
  const frame = new Float32Array(w * h),
    shore = new Float32Array(w * h);
  if (spec.canopy)
    paint(frame, w, h, scale(spec.canopy), (i) => {
      const k = i * channels;
      return clamp((Math.max(data[k], data[k + 1]) - data[k + 2] + 27) / 35);
    });
  for (const polygon of spec.frame) paint(frame, w, h, scale(polygon));
  paint(shore, w, h, scale([...spec.skyline, [W, H], [0, H]]));
  const skyPixel = (i) => frame[i] < 0.01 && shore[i] < 0.01;
  const coastPixel = (i) => frame[i] < 0.01 && shore[i] > 0.99;
  check(
    frame.some((_, i) => skyPixel(i)) && frame.some((_, i) => coastPixel(i)),
    "INVALID_PLANES",
    "必须保留可见天空和地景",
  );
  function texture(name, pixels) {
    const id = key + "_" + name;
    return {
      key: id,
      name: "materials/" + id + ".tex",
      data: encodeTexRgba({ width: w, height: h, rgba: pixels, mips: false }),
    };
  }
  return [
    texture("sky", plate(img, skyPixel, frame, frame, true, check)),
    texture("coast", plate(img, coastPixel, shore, frame, false, check)),
  ];
}

export function stageShader(spec, uniforms) {
  const waterline = (spec.waterline / spec.size[1]).toFixed(6);
  return `varying vec2 v_TexCoord;
uniform sampler2D g_Texture0; // {"hidden":true}
uniform sampler2D g_Texture1; // {"hidden":true}
uniform sampler2D g_Texture2; // {"hidden":true}
uniform sampler2D g_Texture3; // {"hidden":true}
uniform vec2 g_ParallaxPosition;
uniform float g_Travel; // {"material":"travel","default":0.36,"range":[0,1]}
uniform float g_Time;
${uniforms}
// Ease only the component that could cross the outside of the canvas.
// A horizontal pan therefore keeps the entire horizon level.
vec2 guardUV(vec2 uv, vec2 shift){
 vec2 available=mix(1.-uv,uv,step(vec2(0.),shift));
 vec2 edge=clamp(available/vec2(.115,.085),vec2(0.),vec2(1.));
 return uv-shift*(edge*(2.-edge));
}
void main(){
 vec2 uv=v_TexCoord;
 vec2 eye=clamp(g_ParallaxPosition*2.-1.,vec2(-1.),vec2(1.));
 eye*=1.15-.15*eye*eye;
 float freeTravel=texSample2D(g_Texture1,uv).a;
 float strength=g_Travel*(1.65-.65*g_Travel)*freeTravel;
 vec2 view=eye*strength;
 vec2 drift=g_clouds*freeTravel*vec2(.008*sin(g_Time*.135),.0021*sin(g_Time*.19));
 vec2 skyUV=guardUV(uv,view*vec2(.042,.028)+drift);
 vec3 sky=texSample2D(g_Texture2,skyUV).rgb;
 // At the horizon water has the same displacement as the headland.
 // On the water plane inverse distance increases towards the viewer.
 float nearWater=smoothstep(${waterline},.89,uv.y);
 vec2 coastUV=guardUV(uv,view*vec2(.023,.014)*(1.-.89*nearWater));
 float wave=coastUV.y*156.+g_Time*1.9;
 float sea=texSample2D(g_Texture1,coastUV).r*g_water;
 vec2 ripple=vec2(.0038*sin(wave)+.0017*sin(wave*1.7+coastUV.x*26.),.0014*cos(wave*.72+coastUV.x*39.));
 vec4 coast=texSample2D(g_Texture3,clamp(coastUV+ripple*sea,vec2(0.),vec2(1.)));
 float wind=g_Time*1.65+uv.x*22.+uv.y*8.;
 vec2 sway=vec2(.0036*sin(wind)+.001*sin(wind*2.35),.0018*cos(wind));
 vec2 frontUV=clamp(uv+sway*texSample2D(g_Texture1,uv).b*g_foliage,vec2(0.),vec2(1.));
 float cover=texSample2D(g_Texture2,frontUV).a;
 vec3 fixedColor=texSample2D(g_Texture0,frontUV).rgb;
 vec3 stage=mix(mix(sky,coast.rgb,coast.a),fixedColor,cover);
 float amount=smoothstep(0.,.055,length(view)+g_clouds*freeTravel+sea);
 gl_FragColor=vec4(mix(fixedColor,stage,amount),1.);
}`;
}
