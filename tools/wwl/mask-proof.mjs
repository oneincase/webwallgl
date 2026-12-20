// Runs in the verification tab. The trusted demo layer fills a center-cropped viewport.
// Exclude the feather band and a two-pixel resampling margin on the outer edge.
export async function measureBrush(pngs, width, height, mask) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const buffers = [];
  for (const png of pngs) {
    const image = new Image();
    image.src = "data:image/png;base64," + png;
    await image.decode();
    if (image.width !== width || image.height !== height) throw Error("帧尺寸不符");
    ctx.drawImage(image, 0, 0);
    buffers.push(ctx.getImageData(0, 0, width, height).data);
  }
  const [original, a, b] = buffers;
  const region = { inside: 0, outside: 0, changed: 0, moving: 0, spill: 0 };
  const radius = mask.radius * height;
  const points = mask.points.map(([x, y]) => [width / 2 + ((x - 0.5) * height * mask.width) / mask.height, y * height]);
  const changed = (a, b, i) =>
    Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > 3;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      let d = Infinity;
      for (const [u, v] of points) d = Math.min(d, (x + 0.5 - u) ** 2 + (y + 0.5 - v) ** 2);
      const hit = changed(original, a, i) || changed(original, b, i);
      if (d <= (radius * (1 - mask.feather * 0.85)) ** 2) {
        region.inside++;
        if (hit) region.changed++;
        if (changed(a, b, i)) region.moving++;
      } else if (d > (radius + 2) ** 2) {
        region.outside++;
        if (hit) region.spill++;
      }
    }
  return region;
}

export function maskPage({ comparisons, status, mask }) {
  const panels = comparisons
    .map(({ width, height, pass, inside, outside, changed, spill, moving }) => {
      const name = width + "x" + height;
      const pic = (v, label) =>
        '<figure><img src="' +
        name +
        "-" +
        v +
        '.png" alt="' +
        label +
        '"><figcaption>' +
        label +
        "</figcaption></figure>";
      return `<section><h2>${width} × ${height}　<span>${pass ? "通过" : "需检查"}</span></h2>
 <div class="photos">${pic("original", "原版")}${pic("draft", "草稿 · 第 1 帧")}${pic("later", "草稿 · 第 2 帧")}</div>
 <div class="stats"><div>选区内发生变化<b>${changed} / ${inside}</b></div>
 <div>两张草稿帧之间变化<b>${moving} 像素</b></div><div>保护区内发生变化<b>${spill} / ${outside}</b></div></div></section>`;
    })
    .join("");
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <title>局部效果验证 · 蚀日星轨</title><style>
 body{background:#0e1117;color:#f1f3f9;font:15px/1.6 system-ui;margin:3vw auto;width:min(94%,1500px)}
 header,.photos,.stats{display:flex;justify-content:space-between;gap:12px}header{border-bottom:1px solid #343b48;padding-bottom:12px}
 header,span,a{color:#93efd1}figure{margin:0;overflow:hidden;border-radius:9px;background:#1c222e}img{width:100%;display:block}
 figcaption{padding:10px 15px}.stats{padding:12px 0 20px}.stats div{flex:1}p,.stats{color:#b2bcd0}b{display:block;font-size:22px;color:#fff}
 @media(max-width:720px){.photos,.stats{flex-direction:column}}
 </style><header>WebWallGL　/　局部效果验证<a href="metrics.json">查看数据</a></header>
 <h1>蚀日星轨 · ${{ wave: "局部波动", wind: "微风拂动", cloud: "云层漂移", tint: "局部着色" }[mask.effect]}</h1>
 <p>${status === "pass" ? "双画幅通过" : "需要检查"}　·　原版与草稿均以静音输入加载，关闭原场景脚本、粒子和视差，避免脚本初始相位干扰。草稿只追加独立着色器。</p>
 ${panels}<p>任一 RGB 通道相差超过 3 计为变化。选区采样半径为笔刷半径 × (1 − 0.85 × 羽化比例)，保护区从外缘 2 像素以外开始。选区内至少 1% 像素变化，动态效果还须有至少 1% 像素随时间变化。保护区变化比例最多 0.01%。</p></html>`;
}
