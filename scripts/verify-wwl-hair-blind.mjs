// Score both versions only after pinning the predictors, data split and pixels.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { decompose } from "../tools/wwl/decompose.mjs";
const [src, cache, out] = process.argv.slice(2);
assert(src && cache && out, "Expected --compose-only --hair-blind output, semantic cache and NEW output root");
const ids = ["2704773569", "2828926240"];
const hash = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const training = JSON.parse(fs.readFileSync("local-assets/wwl-auto/hair-data/sources.json"));
const development = ["2583870234", "3195212886", "3655429099", "3243449890"];
const known = [
  ...training,
  ...development.map((project) => ({ project, sha256: hash("docs/auto-parts-release-v5/" + project + "/input.png") })),
];
const files = [
  "tools/wwl/hair-affinity.json",
  "tools/wwl/hair-flow.py",
  "tools/wwl/auto-parts.py",
  "tools/wwl/hybrid.py",
  "tools/wwl/auto-parts.mjs",
  "tools/wwl/see-through.py",
  "scripts/lib/wwl-hair-train.py",
  "scripts/lib/wwl-auto-score.py",
  "scripts/lib/wwl-auto-detail.py",
  "scripts/compare-wwl-auto.mjs",
  "scripts/verify-wwl-hair-blind.mjs",
];
assert.equal(hash(files[0]), hash("local-assets/wwl-auto/hair-data/affinity.json"));
const inputs = ids.map((id) => {
  const rgb = hash(path.join(src, id, "input.png"));
  assert(!known.some((k) => k.project === id || k.sha256 === rgb));
  const raw = path.join(cache, id, "source");
  return {
    id,
    rgb,
    outputs: Object.fromEntries(
      fs
        .readdirSync(raw)
        .filter((f) => f.endsWith(".png"))
        .sort()
        .map((f) => [f, hash(path.join(raw, f))]),
    ),
  };
});
assert.equal(new Set(inputs.map((i) => i.rgb)).size, ids.length);
const fingerprint = () => Object.fromEntries(files.map((f) => [f, hash(f)]));
const frozen = fingerprint();
fs.mkdirSync(out);
fs.writeFileSync(
  path.join(out, "freeze.json"),
  JSON.stringify({ created: new Date(), training, development, inputs, frozen }, null, 2),
);
for (const version of ["baseline", "flow"]) {
  for (const id of ids) {
    const dest = path.resolve(out, version, id);
    fs.mkdirSync(dest, { recursive: true });
    for (const f of ["input.png", "small.png"]) fs.copyFileSync(path.resolve(src, id, f), path.join(dest, f));
    await decompose(path.join(dest, "input.png"), {
      out: path.join(dest, "prediction"),
      psd: true,
      hybrid: { checkpoint: path.resolve(cache, id), legacy: version === "baseline" },
    });
    const a = JSON.parse(fs.readFileSync(path.join(dest, "prediction/analysis.json")));
    assert.equal(a.maxError, 0);
    assert.equal(Boolean(a.automatic.fusion.hairFlow), version === "flow");
    assert.equal(a.inputSha256, inputs.find((v) => v.id === id).rgb);
  }
}
assert.deepEqual(frozen, fingerprint());
const score = (...args) =>
  execFileSync("local-assets/wwl-auto/venv/bin/python", ["scripts/lib/wwl-auto-score.py", ...args]);
for (const version of ["baseline", "flow"]) {
  for (const id of ids) {
    const dest = path.join(out, version, id);
    fs.cpSync(path.join(src, id, "reference"), path.join(dest, "reference"), { recursive: true });
    score("score", dest);
  }
  score("report", path.join(out, version), ...ids);
}
execFileSync(process.execPath, ["scripts/compare-wwl-auto.mjs", path.join(out, "baseline"), path.join(out, "flow")]);
assert.deepEqual(frozen, fingerprint());
console.log("Blind comparison complete", out);
