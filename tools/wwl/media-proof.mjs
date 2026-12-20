// Browser fixtures only. No playback state or simulated audio is baked into the draft.
function mediaState(input) {
  const late = input === "paused";
  window.clockSample = new window.RealDate(2026, 11, 19, late ? 23 : 0, late ? 59 : 0, late ? 59 : 0).getTime();
  const enabled = input !== "hidden";
  player.setProperties({
    fxreact: 0,
    showdust: false,
    showsnow: false,
    showtrail: false,
    showclock: enabled,
    seconds: late,
    use24h: !late,
    showart: enabled,
    showmedia: enabled,
    showbars: enabled,
  });
  spectrum.fill(0);
  if (["trackA", "audioOnly", "hidden"].includes(input)) spectrum.fill(0.82, 0, 12);
  if (input === "trackB") spectrum.fill(0.9, 48);
  const b = input === "trackB" || input === "noArtwork";
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  const ctx = canvas.getContext("2d");
  const gradient = ctx.createLinearGradient(0, 0, 0, 256);
  gradient.addColorStop(0, b ? "#144364" : "#51184b");
  gradient.addColorStop(1, b ? "#2cfbff" : "#ff702c");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 256, 256);
  ctx.fillStyle = "#fff6d6";
  ctx.beginPath();
  ctx.arc(128, 108, 54, 0, Math.PI * 2);
  ctx.fill();
  for (let i = 0; i < 8; i++) {
    ctx.fillStyle = b ? "#102d46" : "#521b39";
    ctx.fillRect(0, 136 + i * 16, 256, 2 + i * 1.5);
  }
  const noMedia = input === "noMedia" || input === "audioOnly";
  player.setMedia(
    WebWallGL.createMediaSource(
      noMedia
        ? { hasMedia: false }
        : {
            title: b ? "Blue Hour" : "Afterglow",
            artist: b ? "Mira" : "Sol",
            album: b ? "Tides" : "Last Light",
            position: b ? 85 : 36,
            duration: 218,
            state: late ? 2 : 1,
            thumbnail: input === "noArtwork" ? "" : canvas.toDataURL(),
          },
    ),
  );
}

async function measureMedia(shots, w, h) {
  const pixels = {};
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  for (const [key, png] of Object.entries(shots)) {
    const im = new Image();
    im.src = "data:image/png;base64," + png;
    await im.decode();
    if (im.width !== w || im.height !== h) throw Error("截图尺寸不匹配");
    ctx.drawImage(im, 0, 0);
    pixels[key] = ctx.getImageData(0, 0, w, h).data;
  }
  function delta(a, b, left, top, right, bottom) {
    let count = 0;
    for (let y = Math.round((top * h) / 1080); y < (bottom * h) / 1080; y++)
      for (let x = Math.round(w / 2 + ((left - 960) * h) / 1080); x < w / 2 + ((right - 960) * h) / 1080; x++) {
        const i = (y * w + x) * 4;
        if (Math.max(...[0, 1, 2].map((c) => Math.abs(pixels[a][i + c] - pixels[b][i + c]))) > 32) count++;
      }
    return count;
  }
  const areas = {
    time: [115, 94, 717, 205],
    date: [147, 209, 686, 259],
    art: [152, 840, 302, 990],
    title: [310, 830, 895, 895],
    progress: [310, 948, 895, 999],
    low: [1134, 845, 1370, 987],
    high: [1498, 845, 1734, 987],
  };
  const changes = {};
  for (const name of Object.keys(pixels))
    changes[name] = Object.fromEntries(Object.entries(areas).map(([key, box]) => [key, delta(name, "hidden", ...box)]));
  const { trackA: a, paused: p, trackB: b, noArtwork: n, noMedia: q, audioOnly: s, metadataOnly: m } = changes;
  const tests = {
    clock: q.time > 100 && q.date > 50 && p.time > q.time && delta("trackA", "paused", ...areas.time) > 150,
    playback:
      a.title > 60 &&
      a.progress > 25 &&
      delta("trackA", "paused", ...areas.progress) > 10 &&
      delta("trackA", "trackB", ...areas.title) > 50,
    cover: a.art > 3000 && b.art > 3000 && delta("trackA", "trackB", ...areas.art) > 3000 && n.art < 20 && n.title > 60,
    audio: a.low > 200 && a.high < 20 && b.high > 200 && b.low < 20 && q.high + q.low < 20,
    noMedia: q.title + q.progress + q.art < 20,
    independence: s.low > 200 && s.title + s.art < 20 && m.title > 60 && m.art > 3000 && m.low + m.high < 20,
  };
  const motion = {};
  if (pixels.trail) {
    for (const v of ["dust", "snow", "trail", "off"]) {
      let total = 0,
        path = 0,
        behind = 0;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          if (Math.max(...[0, 1, 2].map((c) => Math.abs(pixels.hidden[i + c] - pixels[v][i + c]))) <= 12) continue;
          total++;
          if (x >= 290 && x <= 885 && Math.abs(y - h * 0.65) < 36) {
            path++;
            if (x < 802) behind++;
          }
        }
      motion[v] = { total, path, behind };
    }
    tests.dust = motion.dust.total > 50;
    tests.snow = motion.snow.total > 50;
    tests.trail = motion.trail.path > 30 && motion.trail.behind > 10 && motion.trail.path >= motion.trail.total * 0.9;
    tests.off = motion.off.total < 10;
  }
  return { changes, tests, motion, pass: Object.values(tests).every(Boolean) };
}
export async function captureMedia(session, call, mountFrame, draft, frames, width, height, particles) {
  await call(() => {
    window.RealDate ??= Date;
    window.clockSample = new RealDate(2026, 11, 19).getTime();
    window.Date = class extends RealDate {
      constructor(...args) {
        super(...(args.length ? args : [window.clockSample]));
      }
    };
  });
  await call(mountFrame, draft.project);
  const shots = {};
  const variants = ["hidden", "trackA", "paused", "trackB", "noArtwork", "noMedia", "audioOnly", "metadataOnly"];
  if (particles) variants.push("dust", "snow", "trail", "off");
  for (const variant of variants) {
    if (["dust", "snow", "trail", "off"].includes(variant)) {
      await call(mediaState, "hidden");
      await call(
        (v) => player.setProperties({ showdust: v === "dust", showsnow: v === "snow", showtrail: v === "trail" }),
        variant,
      );
    } else await call(mediaState, variant);
    await new Promise((resolve) => setTimeout(resolve, variant === "hidden" ? 1250 : 650));
    if (variant === "trail")
      for (let i = 0; i <= 24; i++) {
        await session.pageCdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: 320 + i * 22,
          y: Math.round(height * 0.65),
        });
        await new Promise((resolve) => setTimeout(resolve, 17));
      }
    const png = (shots[variant] = await session.screenshot({ format: "png" }));
    frames.push({ file: width + "x" + height + "-" + variant + ".png", width, height, variant, png });
  }
  return { width, height, ...(await call(measureMedia, shots, width, height)) };
}
export function mediaPage(result) {
  const names = {
    trackA: "低频 · 播放",
    paused: "暂停 · 12 小时制",
    trackB: "高频 · 换歌",
    noArtwork: "无封面",
    noMedia: "无媒体 · 静音",
    audioOnly: "仅音频",
    metadataOnly: "仅媒体信息",
    hidden: "关闭组件",
  };
  if (result.frames.some((f) => f.variant === "trail"))
    Object.assign(names, { dust: "光尘", snow: "飘雪", trail: "鼠标水平移动", off: "关闭粒子" });
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>蚀日星轨 · 媒体对照</title>
 <style>body{background:#0d1017;color:#eee;font:16px/1.6 system-ui;max-width:1360px;margin:auto;padding:4vw}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,470px),1fr));gap:24px}figure{margin:0}img{width:100%}a{color:#ffc17c}h2{margin-top:2em}</style>
 <h1>蚀日星轨 · 媒体对照</h1><p>WebWallGL 实际渲染 · 使用模拟时钟、曲目、封面与频谱输入。点击截图查看全尺寸。 <a href="metrics.json">查看像素变化数据</a></p>
 ${result.comparisons
   .map(
     (c) =>
       `<h2>${c.width} × ${c.height}　${c.pass ? "通过" : "需检查"}</h2><section>${Object.entries(names)
         .map(([v, label]) => {
           const f = result.frames.find((f) => f.height === c.height && f.variant === v);
           return `<figure><a href="${f.file}"><img src="${f.file}" alt="${label}"></a><figcaption>${label}</figcaption></figure>`;
         })
         .join("")}</section>`,
   )
   .join("")}</html>`;
}
