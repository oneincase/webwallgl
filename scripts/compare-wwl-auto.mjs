// Compare saved runs without giving the predictor access to the reference.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
const [before, after] = process.argv.slice(2);
assert(
  before && after && path.resolve(before) !== path.resolve(after),
  "Usage: node scripts/compare-wwl-auto.mjs BEFORE AFTER",
);
const read = (p) => JSON.parse(fs.readFileSync(p));
const hash = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const cases = [];
const categories = [
  ["发束", /发(?!饰)|呆毛|鬓角|马尾|刘海|芙莉莲头|Hair|^fa/i],
  ["服饰", /裙|围巾|衣|结|领带|飘带|Clothing/],
  ["手与手臂", /手部组合|胳膊|^手$|^Arm (Left|Right)/],
];
const ids = (dir) =>
  fs
    .readdirSync(dir)
    .filter((x) => /^\d+(-painted)?$/.test(x))
    .sort();
if (process.argv[4] === "--subset")
  assert(
    ids(after).every((id) => ids(before).includes(id)),
    "Unknown case",
  );
else assert.deepEqual(ids(before), ids(after), "Benchmark case mismatch");
for (const id of ids(after)) {
  const roots = [before, after].map((dir) => path.join(dir, id));
  const [a, b] = roots.map((dir) => read(path.join(dir, "score.json")));
  const [old, now] = roots.map((dir) => read(path.join(dir, "prediction/analysis.json")));
  for (const file of ["input.png", "reference/layout.json", ...a.rows.map((_, i) => "reference/part-" + i + ".png")]) {
    const hashes = roots.map((dir) => hash(path.join(dir, file)));
    assert.equal(...hashes, id + " changed " + file);
    if (file === "input.png") for (const run of [old, now]) assert.equal(run.inputSha256, hashes[0]);
  }
  assert.deepEqual(
    a.rows.map((r) => r.id),
    b.rows.map((r) => r.id),
  );
  for (const part of now.parts) {
    assert(part.semantic && part.fillMethod);
    if (part.jointChain) {
      const [hand, digit] = part.jointChain;
      assert(now.automatic.hands[hand].points.length === 21 && digit >= 0 && digit < 5);
    }
    if (part.parentLayerId != null) {
      assert(part.parentLayerId !== part.layerId && now.parts[part.parentLayerId - 2]);
      if (part.semantic === "finger") {
        assert.equal(now.parts[part.parentLayerId - 2].semantic, "hand");
        assert(part.coveredBy.every((c) => c.layerId === part.parentLayerId));
      }
    }
    assert(part.coveredBy.every((c) => c.layerId > part.layerId && c.layerId <= now.parts.length + 1));
    assert.equal(
      part.coveredBy.reduce((s, c) => s + c.pixels, 0),
      part.inferred,
    );
  }
  cases.push({
    id,
    a,
    b,
    sha256: now.inputSha256,
    parts: now.parts,
    model: now.automatic?.model,
    fusion: now.automatic?.fusion,
    previousFusion: old.automatic?.fusion,
    rawForegroundMAE: now.automatic?.rawForegroundMAE,
    uncovered: now.automatic?.uncovered,
    granularity: now.automatic?.granularity,
    hands: now.automatic?.hands ?? [],
    old: old.parts,
    gt: read(path.join(roots[1], "reference/layout.json")),
    base: path.relative(after, roots[0]).split(path.sep).map(encodeURIComponent).join("/"),
  });
}
assert(cases.length);
const summary = {};
for (const [label, re] of [["全部", /.+/], ...categories]) {
  summary[label] = ["a", "b"].map((key) => {
    const runs = cases.filter((c) => !c.id.endsWith("painted")).map((c) => c[key]);
    const rows = runs.flatMap((r) => r.rows).filter((r) => re.test(r.name));
    const sum = (f) => rows.reduce((t, r) => t + f(r), 0);
    const hits = sum((r) => r.hit);
    if (!rows.length) return null;
    return {
      visibleLayers: sum((r) => Number(r.visible > 0)),
      weighted: sum((r) => r.iou * r.visible) / sum((r) => r.visible),
      macro: sum((r) => r.iou) / sum((r) => Number(r.visible > 0)),
      above50: sum((r) => Number(r.iou >= 0.5)),
      recall: hits / sum((r) => r.hidden),
      mae: hits ? sum((r) => r.mae * r.hit) / hits : null,
      ...(label === "全部" ? { precision: hits / runs.reduce((t, r) => t + r.fill, 0) } : {}),
    };
  });
  if (!summary[label][0]) delete summary[label];
}
const python =
  process.env.WWL_PYTHON || fileURLToPath(new URL("../local-assets/wwl-auto/venv/bin/python", import.meta.url));
const common = JSON.parse(
  execFileSync(python, [fileURLToPath(new URL("lib/wwl-auto-common.py", import.meta.url)), before, after], {
    encoding: "utf8",
  }),
);
const control = path.join(after, "ablation.json");
const ablation = fs.existsSync(control) ? read(control) : {};
const details = JSON.parse(
  execFileSync(python, [fileURLToPath(new URL("lib/wwl-auto-detail.py", import.meta.url)), before, after], {
    encoding: "utf8",
  }),
);
const data = { cases, summary, common, ablation, details };
console.log(summary);
fs.writeFileSync(path.join(after, "comparison.json"), JSON.stringify(data, null, 2));
let template = fs.readFileSync(new URL("lib/wwl-auto-compare.html", import.meta.url), "utf8");
if (cases.every((c) => c.fusion?.hairFlow?.net && c.previousFusion?.hairFlow))
  template = template
    .replaceAll("优化前", "方向场基线")
    .replaceAll("优化后", "发束网络")
    .replaceAll("原精拆 → 混合精拆", "方向场基线 → 发束网络");
else if (cases.every((c) => c.fusion?.hairFlow && c.previousFusion && !c.previousFusion.hairFlow))
  template = template
    .replaceAll("优化前", "混合基线")
    .replaceAll("优化后", "发束实例")
    .replaceAll("原精拆 → 混合精拆", "混合基线 → 发束实例");
else if (cases.every((c) => c.previousFusion && c.fusion))
  template = template
    .replaceAll("优化前", "混合基线")
    .replaceAll("优化后", "本轮混合")
    .replaceAll("原精拆 → 混合精拆", "混合基线 → 本轮混合");
else if (cases.every((c) => c.model === "hybrid-v1"))
  template = template.replaceAll("优化前", "原精拆").replaceAll("优化后", "混合精拆");
if (cases.every((c) => c.model === "see-through-v3"))
  template = template.replaceAll("优化前", "自动精拆").replaceAll("优化后", "See-through");
fs.writeFileSync(
  path.join(after, "comparison.html"),
  template.replace("__DATA__", () => JSON.stringify(data).replaceAll("<", "\\u003c")),
);
console.log(pathToFileURL(path.resolve(after, "comparison.html")).href);
