// Build a local overview from completed comparisons. No network resources.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const folders = process.argv.slice(2).map((p) => path.resolve(p));
const version = folders.length === 4 ? "V4 → V5" : "V3 → V4";
assert([3, 4].includes(folders.length), "Expected original, validation and unseen comparison directories");
const titles = {
  3396722575: "黄泉",
  3463520581: "亚丝娜",
  3195212886: "芙莉莲",
  3655429099: "洛天依",
  3243449890: "流萤",
  2583870234: "雷电将军",
  "2583870234-painted": "雷电将军 · 原背景",
  2816220722: "明日香",
  3233141951: "红鸾樱落",
  1522352870: "NARUTO",
  1637712891: "Project Fiora",
};
const reports = folders.map((dir) => JSON.parse(fs.readFileSync(path.join(dir, "comparison.json"))));
const mae = (n) => (n == null ? "—" : n.toFixed(1));
const pct = (n) => (100 * n).toFixed(1) + "%";
const pair = (a, b) => pct(a) + " → " + pct(b);
const rows = reports
  .map(({ cases }, i) => {
    const href = path.relative(folders[0], folders[i]).split(path.sep).map(encodeURIComponent).join("/");
    const head = [
      "原四个工程和原背景复测",
      "历史留出工程",
      ...(folders.length === 4 ? ["上轮未通过工程"] : []),
      "本轮新增工程",
    ][i];
    const detail = cases.filter((c) => !c.id.endsWith("painted")).map((c) => reports[i].details[c.id]);
    const both = (f) => [0, 1].map(f).join(" → ");
    const sum = (f) => detail.reduce((s, r) => s + f(r), 0);
    const deep = detail.every((r) => r.depthEstimates)
      ? `<p>深层发束误补 ${both((t) => sum((r) => r.depthEstimates[t].extra).toLocaleString())} 像素，深层召回 ${both(
          (t) =>
            pct(
              sum((r) => r.deep[t]) /
                Math.max(
                  1,
                  sum((r) => r.total),
                ),
            ),
        )}。${detail
          .flatMap((r) => r.probes)
          .filter((p) => p.name === "glove")
          .map((p) => "手套交叠指段匹配 " + both((t) => p.values[t].above50 + "/4") + "。")
          .join("")}</p>`
      : "";
    const content = cases
      .map(({ id, a, b }) => {
        assert(titles[id]);
        const ok = b.fgIoU > 0.9 && b.maxError <= 1 && b.above50 > 0 && b.hits > 0;
        return `<tr><td>${titles[id]}</td><td>${pair(a.weightedIoU, b.weightedIoU)}</td><td>${pair(a.recall, b.recall)}</td><td>${pair(a.precision, b.precision)}</td><td>${mae(a.mae)} → ${mae(b.mae)}</td><td>${a.above50} → ${b.above50}</td><td class="${ok ? "yes" : "no"}">${ok ? "通过" : "未通过"}</td></tr>`;
      })
      .join("");
    return `<section><h2>${head}　<a href="${href ? href + "/" : ""}comparison.html">逐层查看 ↗</a></h2><div><table><thead><tr><th>工程</th><th>加权 IoU</th><th>遮挡召回</th><th>补绘精确率</th><th>命中区 MAE ↓</th><th>IoU ≥ 0.5 层数</th><th>新版验收</th></tr></thead><tbody>${content}</tbody></table></div>${deep}</section>`;
  })
  .join("");
const first = reports[0];
const base = first.cases.filter((c) => !c.id.endsWith("painted")).map((c) => first.details[c.id]);
const probes = base.flatMap((r) => r.probes);
const num = probes.reduce((s, r) => s + r.values[0].iou.length, 0);
const count = [0, 1].map((i) => probes.reduce((s, r) => s + r.values[i].above50, 0));
const hits = [0, 1].map((i) => base.reduce((s, r) => s + (r.cross?.hits[i] || 0), 0));
const total = base.reduce((s, r) => s + (r.cross?.total || 0), 0);
const cards = [
  ["发束加权 IoU", pair(...first.summary["发束"].map((r) => r.weighted))],
  ["发束相互遮挡召回", pair(...hits.map((h) => h / total))],
  ["弯指和握持匹配", count.map((c) => c + "/" + num).join(" → ")],
];
fs.writeFileSync(
  path.join(folders[0], "overview.html"),
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>人物分层对照 · ${version}</title><style>
body{max-width:1060px;margin:4vw auto;padding:0 4vw;font:16px/1.65 system-ui;color:#e4edf3;background:#101820;font-variant-numeric:tabular-nums}small,a,.yes{color:#83dcbb}h1{font-size:clamp(24px,5vw,46px);margin:6px 0}h2{margin:30px 0 8px;font-size:20px}h2 a{font-size:15px}p{color:#b6c2ce}article{flex:1;background:#1b2c36;padding:18px;border-radius:10px}b{display:block;font-size:26px;white-space:nowrap}main{display:flex;gap:12px;flex-wrap:wrap}div{overflow:auto}table{width:100%;border-collapse:collapse;white-space:nowrap}td,th{padding:10px;text-align:right;border-bottom:1px solid #2d404c}td:first-child,th:first-child{text-align:left}.no{color:#ffb27a}th{color:#a9bac5}</style>
<small>WEBWALLGL　 /　 ${version}</small><h1>人物精拆与遮挡补绘</h1>
<main>${cards.map(([s, n]) => `<article>${s}<b>${n}</b></article>`).join("")}</main>
<p>深层指距可见区至少画布短边的 1.5%。误补按预测层统计，未配对按误补计。召回按原始层统计。顶部统计覆盖原四个灰底工程。手指采用三只手的 15 段人工粗标，匹配要求可见 IoU ≥ 0.5。原背景复测单列。各轮补绘命中区可能不同，逐层页另列共同区域的色差。发束相互遮挡按参考层重叠且前层可见的像素统计。</p>
${rows}
<p>验收要求前景 IoU 超过 0.9，至少一个部件 IoU 达到 0.5，存在正确补绘像素且原位复合最大误差不超过 1。两轮均使用同一组静态贴图。原始层数较少时，一对一匹配会惩罚额外拆分。新增工程未参与参数调整。</p>
<a href="index.html">查看原工程分层、补绘和 PSD ↗</a></html>`,
);
