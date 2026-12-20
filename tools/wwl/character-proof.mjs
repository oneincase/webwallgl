// Only the reviewed templates on the pinned coastal source are allowed to execute.
export const sleepingCat = {
  "project.json": "8f38560234847be78ccbc8aa33adecdc370a96da362315d1a9b8248ce2be28ba",
  "scene.pkg": "cde742b6d199c68e6327af765c8ff955ecebd9f100dd3efb9177b3325df0f729",
};
const labels = {
  rest: "关闭动作",
  breath: "呼吸",
  doze: "摇头与动耳",
  miss: "点击天空",
  pat: "点击头部",
  reset: "回到待机",
  disabled: "关闭点击回应",
  mixed: "呼吸、待机与抬头叠加",
  cancel: "动作中关闭",
};
export const frozen = { wwldepth: 0, wwlrig3: 0, wwlrig4: 0, wwlrig13: 0, wwlbreath8: 0, wwldoze8: 0, wwlpat8: true };
async function measure(shots, w, h) {
  const pixels = {},
    canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  for (const [name, png] of Object.entries(shots)) {
    const img = new Image();
    img.src = "data:image/png;base64," + png;
    await img.decode();
    if (img.width !== w || img.height !== h) throw Error("截图尺寸错误");
    ctx.drawImage(img, 0, 0);
    pixels[name] = ctx.getImageData(0, 0, w, h).data;
  }
  const scale = Math.max(w / 1672, h / 941),
    changes = {};
  for (const [name, data] of Object.entries(pixels)) {
    const ref = pixels.rest,
      out = (changes[name] = { total: 0, head: 0, ears: 0, body: 0, feet: 0, background: 0 });
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (
          Math.max(
            Math.abs(data[i] - ref[i]),
            Math.abs(data[i + 1] - ref[i + 1]),
            Math.abs(data[i + 2] - ref[i + 2]),
          ) <= 10
        )
          continue;
        const u = (x - w / 2) / scale + 836,
          v = (y - h / 2) / scale + 470.5;
        out.total++;
        if (u > 810 && u < 1110 && v >= 370 && v < 549) out.head++;
        if (u > 880 && u < 1120 && v >= 270 && v < 370) out.ears++;
        if (u > 1120 && u < 1310 && v > 415 && v < 597) out.body++;
        if (u > 905 && u < 1080 && v >= 661 && v < 692) out.feet++;
        if (u < 740 || u > 1440 || v < 240 || v > 710) out.background++;
      }
  }
  const tests = {
    breath: changes.breath.body > 60,
    doze: changes.doze.head > 150 && changes.doze.ears > 80,
    pat: changes.pat.head > 1500 && changes.pat.ears > 300 && changes.pat.body > 100,
    mixed: changes.mixed.head > 1500 && changes.mixed.ears > 2000,
    static: Object.values(changes).every((v) => v.feet < 10 && v.background === 0),
    reset: ["miss", "reset", "disabled", "cancel"].every((k) => changes[k].total < 15),
  };
  return { changes, tests, pass: Object.values(tests).every(Boolean) };
}
export async function captureCharacter(session, call, mountFrame, draft, frames, width, height) {
  const shots = {};
  const props = (values) => call((p) => player.setProperties(p), values);
  async function click(u, v) {
    const scale = Math.max(width / 1672, height / 941),
      x = width / 2 + (u - 836) * scale,
      y = height / 2 + (v - 470.5) * scale;
    // The host samples leftDown once per frame. Keep the press across two frame boundaries.
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await session.pageCdp.send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: type === "mouseMoved" ? "none" : "left",
        buttons: type === "mousePressed" ? 1 : 0,
        clickCount: 1,
      });
      if (type === "mousePressed")
        await call(
          () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
        );
    }
  }
  async function capture(variant, waitMs) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const png = (shots[variant] = await session.screenshot({ format: "png" }));
    frames.push({ file: width + "x" + height + "-" + variant + ".png", width, height, variant, png, waitMs });
  }
  await call(mountFrame, draft.project, true);
  await props(frozen);
  await capture("rest", 1080);
  await props({ wwlbreath8: 1 });
  await capture("breath", 850);
  await props({ wwlbreath8: 0, wwldoze8: 0.5 });
  await capture("doze", 420);
  await props(frozen);
  await click(430, 213);
  await capture("miss", 460);
  await click(988, 437);
  await capture("pat", 450);
  await capture("reset", 1280);
  await props({ wwlpat8: false });
  await click(988, 437);
  await capture("disabled", 460);
  await props({ wwlpat8: true, wwlbreath8: 1, wwldoze8: 0.5 });
  await click(988, 437);
  await capture("mixed", 410);
  await props({ ...frozen, wwlpat8: false });
  await capture("cancel", 280);
  return { width, height, ...(await call(measure, shots, width, height)) };
}
export function characterPage(result) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>海风打了个盹 · 交互检查</title>
 <style>body{max-width:1300px;margin:auto;padding:4vw;background:#f5f7ef;color:#173c47;font:16px/1.7 system-ui}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,385px),1fr));gap:20px}figure{margin:0}img{width:100%}a{color:#16616a}</style>
 <h1>呼吸、待机与点击回应</h1><p>WebWallGL 实测。临时关闭视差、猫尾、投影和纸签。任一 RGB 通道差值超过 10 计作像素变化。<a href="metrics.json">详细数据</a></p>
 ${result.comparisons
   .map(
     (c) => `<h2>${c.width} × ${c.height}　${c.pass ? "通过" : "需检查"}</h2>
 <p>点击后头部区域变化 ${c.changes.pat.head} 像素，耳部区域变化 ${c.changes.pat.ears} 像素。复位后相差 ${c.changes.reset.total} 像素。</p>
 <section>${result.frames
   .filter((f) => f.height === c.height)
   .map(
     (f) =>
       `<figure><a href="${f.file}"><img src="${f.file}" alt="${labels[f.variant]}"></a><figcaption>${labels[f.variant]}</figcaption></figure>`,
   )
   .join("")}</section>`,
   )
   .join("")}</html>`;
}
