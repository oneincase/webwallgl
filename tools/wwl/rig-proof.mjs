// Pinned, script-free coastal demo. All coordinates are in the 1672 x 941 source canvas.
export const coast = {
  "project.json": "d87998b4cbb23659062274a496c5cc3bb2aeee9479ee92767d7a4d0e9b069f47",
  "scene.pkg": "ca73c8b9cd054707469967b387af751df361693b49447dad121f4c1f96e3a781",
};
async function measure(shots, w, h) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true }),
    pixels = {};
  for (const [name, png] of Object.entries(shots)) {
    const image = new Image();
    image.src = "data:image/png;base64," + png;
    await image.decode();
    if (image.width !== w || image.height !== h) throw Error("帧尺寸错误");
    ctx.drawImage(image, 0, 0);
    pixels[name] = ctx.getImageData(0, 0, w, h).data;
  }
  const scale = Math.max(w / 1672, h / 941);
  const regions = {
    tail: [1250, 557, 1540, 938],
    paper: [1120, 245, 1350, 397],
    sky: [30, 80, 740, 458],
    body: [875, 420, 1220, 675],
    bell: [1200, 105, 1350, 232],
  };
  function delta(a, b) {
    const result = { total: 0 };
    for (const k in regions) result[k] = 0;
    const A = pixels[a],
      B = pixels[b];
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = 4 * (w * y + x);
        if (Math.max(Math.abs(A[i] - B[i]), Math.abs(A[i + 1] - B[i + 1]), Math.abs(A[i + 2] - B[i + 2])) <= 10)
          continue;
        result.total++;
        const u = (x - w / 2) / scale + 836,
          v = (y - h / 2) / scale + 470.5;
        for (const k in regions) {
          const [l, t, r, d] = regions[k];
          if (u >= l && u < r && v >= t && v < d) result[k]++;
        }
      }
    return result;
  }
  const rest = delta("original", "off"),
    motion = delta("motion", "later"),
    reset = delta("off", "reset"),
    parallax = delta("left", "right"),
    locked = delta("lockLeft", "lockRight");
  const pass =
    rest.total < w * h * 0.001 &&
    motion.tail > 100 &&
    motion.paper > 40 &&
    motion.body + motion.sky + motion.bell === 0 &&
    reset.total < 15 &&
    parallax.body > 100 &&
    parallax.bell > 50 &&
    parallax.sky === 0 &&
    locked.total < 15;
  return { rest, motion, reset, parallax, locked, pass };
}

export async function captureRig(session, call, mountFrame, source, draft, frames, width, height) {
  const shots = {};
  const move = (x) =>
    session.pageCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: Math.round(height / 2) });
  const props = async (weight, depth) =>
    call((v, d) => player.setProperties({ wwlrig3: v, wwlrig4: v, wwlrig13: v, wwldepth: d }), weight, depth);
  async function capture(variant, waitMs = 710) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const png = (shots[variant] = await session.screenshot({ format: "png" }));
    frames.push({ file: width + "x" + height + "-" + variant + ".png", width, height, variant, png, waitMs });
  }
  for (const src of [source, draft]) {
    await session.evaluate("window.packed=" + JSON.stringify(src.bytes.toString("base64")) + ";void 0");
    await call(mountFrame, src.project, false);
    await move(width / 2);
    await props(0, 0);
    await capture(src === source ? "original" : "off", 1050);
  }
  await props(1, 0);
  await capture("motion");
  await capture("later", 1070);
  await props(0, 0);
  await capture("reset");
  await move(45);
  await capture("lockLeft");
  await move(width - 45);
  await capture("lockRight");
  await props(0, 0.36);
  await move(45);
  await capture("left", 1150);
  await move(width - 45);
  await capture("right", 1150);
  return { width, height, ...(await call(measure, shots, width, height)) };
}
export function rigPage(result) {
  const labels = {
    original: "静态分层",
    off: "绑定后 · 摆幅归零",
    motion: "待机动作",
    later: "约 1 秒后",
    reset: "动作复位",
    lockLeft: "视差关闭 · 左",
    lockRight: "视差关闭 · 右",
    left: "视差开启 · 左",
    right: "视差开启 · 右",
  };
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>海风打了个盹 · 渲染检查</title>
 <style>body{max-width:1300px;margin:auto;padding:4vw;background:#f3f7f5;color:#163d49;font:16px/1.6 system-ui}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,400px),1fr));gap:20px}figure{margin:0}img{width:100%}a{color:#136576}</style>
 <h1>海风打了个盹 · 渲染检查</h1><p>WebWallGL · 关闭场景脚本。任一 RGB 通道差值超过 10 计为变化。<a href="metrics.json">详细指标</a></p>
 ${result.comparisons
   .map(
     (c) =>
       `<h2>${c.width} × ${c.height}　${c.pass ? "通过" : "需检查"}</h2><p>动作帧之间，尾部区域变化 ${c.motion.tail} 像素，纸签区域变化 ${c.motion.paper} 像素。摆幅归零后与初始关闭帧相差 ${c.reset.total} 像素。视差关闭时，左右指针位置相差 ${c.locked.total} 像素。</p><section>${result.frames
         .filter((f) => f.height === c.height)
         .map(
           (f) =>
             `<figure><a href="${f.file}"><img src="${f.file}"></a><figcaption>${labels[f.variant]}</figcaption></figure>`,
         )
         .join("")}</section>`,
   )
   .join("")}</html>`;
}
