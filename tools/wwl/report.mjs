// The report contains only numbers, fixed labels and locally generated file names.
export function comparisonPage({ comparisons, frames, status }) {
  const escape = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const panels = comparisons
    .map(({ width, height, original, draft, pass }, i) => {
      const photos = frames
        .filter((f) => f.height === height)
        .map(
          (f) =>
            `<figure class="${f.input}"><img alt="日冕对照截图" src="${escape(f.file)}"><figcaption>${f.variant === "draft" ? "草稿" : "原版"} · ${f.input === "quiet" ? "静音" : "低频"}<b>${f.mean.toFixed(2)}</b></figcaption></figure>`,
        )
        .join("");
      const metric = (label, key) =>
        `<div>${label}<strong>${original[key].toFixed(2)} → ${draft[key].toFixed(2)}</strong></div>`;
      return `<section data-size="${i}" ${i ? "hidden" : ""}><div class="pair">${photos}</div>
    <div class="stats">${metric("静音亮度", "quiet")}${metric("低频亮度", "low12")}${metric("低频增量", "delta")}</div>
    <p>${width} × ${height}　${pass ? "通过" : "未通过"}　·　判据为静音亮度下降，低频增量为正且大于原版。低频峰值${draft.low12 < original.low12 ? "低于" : draft.low12 > original.low12 ? "高于" : "等于"}原版。</p></section>`;
    })
    .join("");
  return `<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>蚀日星轨 · 画面对照</title><style>
  *{box-sizing:border-box}body{margin:auto;padding:4vw 3vw;max-width:1500px;background:#0e1117;color:#eef2fa;font:15px/1.6 system-ui;font-variant-numeric:tabular-nums}
  header,nav,.stats,figcaption,.row{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
  header{padding-bottom:16px;border-bottom:1px solid #2c3441}h1{font-size:clamp(24px,3vw,38px)}b,a{color:#94f1d1}
  button{background:#161b23;color:inherit;padding:8px 14px;border:1px solid #3e495a;border-radius:8px;cursor:pointer;font:inherit}
  button[aria-pressed=true]{border-color:#94f1d1;color:#94f1d1;background:#17312b}
  .pair{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin:18px 0}
  figure{margin:0;border-radius:10px;overflow:hidden;background:#191e27}img{display:block;width:100%}figcaption{padding:12px 18px}
  body[data-input=quiet] .low12,body[data-input=low12] .quiet{display:none}
  .stats{justify-content:start;gap:5vw;padding:14px 0}.stats div,p{color:#b3bccc}strong{display:block;color:#fff;font-size:clamp(18px,2vw,26px)}
  @media(max-width:680px){.pair{grid-template-columns:1fr}nav{gap:6px}button{padding:6px 9px}}
  </style><body data-input="quiet"><header><b>WebWallGL　/　画面验证</b><span>${status === "pass" ? "双画幅通过" : "存在未通过的画幅"}　·　<a href="metrics.json">查看数据</a></span></header>
  <div class="row"><h1>蚀日星轨</h1><nav aria-label="画幅与音频">
  <button data-size="0" aria-pressed="true">16∶9</button><button data-size="1" aria-pressed="false">16∶10</button>　
  <button data-input="quiet" aria-pressed="true">静音</button><button data-input="low12" aria-pressed="false">低频</button></nav></div>
  ${panels}<p>每组重新加载 WE 清单。临时冻结流速、关闭粒子与视差。亮度取日冕环带像素的加权均值，低频增量等于低频亮度减去静音亮度。此测试不验证粒子可见性或官方客户端效果。</p>
  <script>
  for(const b of document.querySelectorAll('button'))b.onclick=()=>{
    const k=Object.keys(b.dataset)[0];
    for(const other of document.querySelectorAll('button[data-'+k+']'))other.setAttribute('aria-pressed',String(b===other));
    if(k==='input')document.body.dataset.input=b.dataset.input;
    else for(const section of document.querySelectorAll('section'))section.hidden=section.dataset.size!==b.dataset.size;
  };
  </script></body></html>`;
}
