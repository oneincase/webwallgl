import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const args = process.argv.slice(2);
const neural = args.length === 5;
const [main, other, blind, out, extra] = args;
assert(main && other && blind && out);
const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "comparison.json")));
const regression = neural ? [main, other, extra] : [main, other];
const runs = [...regression, blind].map(read);
const ids = new Set(runs.flatMap((d) => d.cases.map((c) => c.id)));
assert.equal(ids.size, neural ? 8 : 6);
const link = (dir) => path.relative(path.dirname(out), dir).split(path.sep).map(encodeURIComponent).join("/");
const names = {
  3163060610: "星野",
  3219908811: "初音未来 · 胧月",
  2583870234: "雷电将军",
  3195212886: "芙莉莲",
  3655429099: "洛天依",
  3243449890: "流萤",
  2704773569: "CITRUS",
  2828926240: "初音未来",
};
function aggregate(group) {
  const cases = group.flatMap((d) => d.cases);
  const info = group.flatMap((d) => Object.values(d.details));
  const sum = (list, fn) => list.reduce((s, r) => s + fn(r), 0);
  return [0, 1].map((i) => {
    const scores = cases.map((c) => (i ? c.b : c.a));
    const rows = scores.flatMap((r) => r.rows);
    const ratio = (n, d) => (d ? n / d : null);
    const rate = (key) =>
      ratio(
        sum(info, (r) => r.affinity?.[key].correct[i] ?? 0),
        sum(info, (r) => r.affinity?.[key].total ?? 0),
      );
    return [
      rate("different"),
      rate("same"),
      ratio(
        sum(info, (r) => r.thin.correct[i]),
        sum(info, (r) => r.thin.total),
      ),
      ratio(
        sum(rows, (r) => r.iou * r.visible),
        sum(rows, (r) => r.visible),
      ),
      ratio(
        sum(info, (r) => r.deep[i]),
        sum(info, (r) => r.total),
      ),
      sum(info, (r) => r.depthEstimates[i].extra),
      sum(info, (r) => r.cross?.hits[i] ?? 0),
      ratio(
        sum(scores, (r) => r.hits),
        sum(scores, (r) => r.fill),
      ),
      ratio(
        sum(scores, (r) => r.hits * r.mae),
        sum(scores, (r) => r.hits),
      ),
    ];
  });
}
const labels = [
  "同色异束分开",
  "同色同束连续",
  "细发归属",
  "全部可见层加权 IoU",
  "深层发束召回",
  "深层误补像素 ↓",
  "发束交叉命中像素",
  "补绘精确率",
  "命中区色差 MAE ↓",
];
const format = (v, i) =>
  v === null
    ? "—"
    : [5, 6].includes(i)
      ? v.toLocaleString("en-US")
      : i === 8
        ? v.toFixed(2)
        : (v * 100).toFixed(2) + "%";
let html = `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>发束实例评测</title><style>body{margin:auto;max-width:1100px;padding:4vw;color:#1b3342;background:#f5f8fa;font:16px/1.65 system-ui}a{color:#08655e}table{border-collapse:collapse;width:100%;background:white}th,td{text-align:left;padding:9px 15px;border-bottom:1px solid #dae5ea;font-variant-numeric:tabular-nums}section{overflow:auto}td{white-space:nowrap}article{margin:2em 0;background:white;padding:1rem}img{width:49%;vertical-align:top}summary{cursor:pointer}small{color:#4a6273}</style><h1>单张原画 · 发束实例评测</h1><p>${neural ? "方向场基线 → 多任务发束网络。训练使用 11 个历史工程的 44 个发层，204 个原图裁块和 540 个合成裁块。" : "混合基线 → 方向场与骨架追踪。训练使用 4 个历史工程的 36 个图层。"}回归工程参与调参，独立盲测在参数冻结后评分。<a href="${link(path.dirname(blind))}/freeze.json">查看冻结记录</a></p>`;
for (const [name, dirs, group] of [
  [neural ? "六工程回归" : "四工程回归", regression, runs.slice(0, -1)],
  ["双工程盲测", [blind], runs.slice(-1)],
]) {
  const [a, b] = aggregate(group);
  console.log(name, labels.map((l, i) => l + " " + format(a[i], i) + " → " + format(b[i], i)).join(" · "));
  html += `<h2>${name}</h2><section><table><tr><th>指标</th><th>${neural ? "方向场" : "混合基线"}</th><th>${neural ? "发束网络" : "发束实例"}</th></tr>${labels.map((label, i) => `<tr><td>${label}</td><td>${format(a[i], i)}</td><td>${format(b[i], i)}</td></tr>`).join("")}</table></section>`;
  if (neural) {
    const reports = dirs.flatMap((dir) => Object.values(JSON.parse(fs.readFileSync(path.join(dir, "heads.json")))));
    const sum = (k, i) => reports.reduce((s, r) => s + r[k][i], 0);
    const pct = (n, d) => (d ? ((100 * n) / d).toFixed(2) + "%" : "—");
    const keys = [
      ["hair", "可见发区"],
      ["boundary", "实例边界"],
      ["occlusion", "存在被遮发层"],
      ["root", "发根"],
      ["tip", "发梢"],
    ];
    const angle = sum("direction", 1) ? (sum("direction", 0) / sum("direction", 1)).toFixed(2) + "°" : "—";
    html += `<details><summary>网络各输出的独立评估 · 发丝轴向平均误差 ${angle}</summary>
    <p>方向覆盖率 ${pct(sum("direction", 1), sum("direction", 2))}。方向与端点由工程遮罩骨架推断，不能等同于人工标注。方向不分正反，端点按预测图上 12 像素内一对一匹配。遮挡仅判断下方是否有头发。原工程未单独拆出的头发可能被计作误报。</p>
    <section><table><tr><th>输出</th><th>精确率</th><th>召回率</th><th>F1</th></tr>${keys
      .map(([k, label]) => {
        const [tp, p, t] = [0, 1, 2].map((i) => sum(k, i));
        return `<tr><td>${label}</td><td>${pct(tp, p)}</td><td>${pct(tp, t)}</td><td>${pct(2 * tp, p + t)}</td></tr>`;
      })
      .join("")}</table></section></details>`;
  }
  for (const [k, run] of group.entries()) {
    const dir = link(dirs[k]);
    html += `<article><a href="${dir}/comparison.html">逐层对比 · ${run.cases.map((c) => names[c.id]).join(" / ")}</a>　<a href="${dir}/index.html">拆分结果</a>`;
    for (const c of run.cases) {
      const base = dir + "/" + c.id + "/prediction/art/see-through/";
      const f = c.fusion.hairFlow;
      if (neural) {
        html += `<details><summary>${names[c.id]} · 网络新增 ${f.net.splits} 层，延伸 ${f.net.extended} 像素，过滤 ${f.net.rejected} 像素</summary><p>左为原图，右为分层候选。下方依次为方向、根梢、边界和遮挡。绿色代表根部，紫色代表发梢。训练端点来自遮罩推断。</p><img alt="原图" src="${dir}/${c.id}/input.png"> <img alt="分层" src="${dir}/${c.id}/prediction/art/overview.png"><br>${["orientation", "endpoints", "edges", "occlusion"].map((k) => `<img alt="${k}" src="${base}strand_${k}.png">`).join(" ")}</details>`;
        continue;
      }
      html += `<details><summary>${names[c.id]} · 新增 ${f.splits} 层，曲线 ${f.curves} 条，延伸 ${f.extended} 像素</summary><img alt="方向场" src="${base}orientation.png"> <img alt="曲线骨架" src="${base}flow.png"><br><small>左图色相代表发丝方向，亮度代表一致性。右图黄色为骨架，蓝色为新增分层轮廓，红色为跨遮挡曲线。</small></details>`;
    }
    html += "</article>";
  }
}
html +=
  "<h2>如何解读</h2><p>同色指 RGB 各通道差值均不超过 18。对原发层可见像素采样近邻点，分别检查不同层是否分开、同层是否连续。两项需同时看。细发由原发层可见区形态学开运算近似，包含部分边缘。深层以距可见区至少短边 1.5% 为界。交叉命中按原工程发层之间的重叠计算。全部指标按对应像素或采样点汇总，不能把像素当作独立工程。— 表示没有可评分样本。</p></html>";
fs.writeFileSync(out, html);
