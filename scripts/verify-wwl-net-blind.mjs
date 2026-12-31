// Hold back both projects until the inference and scoring code is pinned.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { decompose } from "../tools/wwl/decompose.mjs";
const [src, cache, out] = process.argv.slice(2);
assert(src && cache && out, "Expected --net-blind --compose-only output, semantic cache, new root");
const ids = ["3163060610", "3219908811"];
const hash = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const model = "local-assets/wwl-auto/hair-net/";
const training = JSON.parse(fs.readFileSync(model + "manifest.json"));
const development = ["2583870234", "3195212886", "3655429099", "3243449890", "2704773569", "2828926240"];
const known = training.sources.map((r) => r.sha);
for (const id of development) {
  assert(!training.sources.some((s) => s.project === id));
  known.push(
    hash(
      (development.indexOf(id) < 4 ? "docs/auto-parts-release-v5/" : "docs/auto-parts-flow-blind/flow/") +
        id +
        "/input.png",
    ),
  );
}
const files = [
  model + "manifest.json",
  model + "model.safetensors",
  model + "loss.json",
  ...[
    "strand-net.py",
    "strand-instances.py",
    "auto-parts.py",
    "auto-parts.mjs",
    "decompose.mjs",
    "hybrid.py",
    "hair-flow.py",
    "hair-affinity.json",
    "see-through.py",
    "see-through-parts.py",
  ].map((f) => "tools/wwl/" + f),
  ...[
    "lib/wwl-net-data.py",
    "lib/wwl-net-score.py",
    "lib/wwl-auto-score.py",
    "lib/wwl-auto-detail.py",
    "compare-wwl-auto.mjs",
    "verify-wwl-net-blind.mjs",
  ].map((f) => "scripts/" + f),
];
for (const id of ids) {
  const file = path.join(src, id, "input.png");
  assert(!training.sources.some((r) => r.project === id) && !development.includes(id) && !known.includes(hash(file)));
  known.push(hash(file));
  files.push(file, path.join(cache, id, "source.png"));
  const raw = path.join(cache, id, "source");
  for (const f of fs.readdirSync(raw).filter((f) => f.endsWith(".png"))) files.push(path.join(raw, f));
}
const fingerprint = () => Object.fromEntries(files.map((f) => [f, hash(f)]));
const frozen = fingerprint();
fs.mkdirSync(out);
fs.writeFileSync(
  path.join(out, "freeze.json"),
  JSON.stringify({ created: new Date(), ids, training, development, frozen }, null, 2),
);
for (const version of ["flow", "net"]) {
  for (const id of ids) {
    const dest = path.resolve(out, version, id);
    fs.mkdirSync(dest, { recursive: true });
    for (const f of ["input.png", "small.png"]) fs.copyFileSync(path.resolve(src, id, f), path.join(dest, f));
    await decompose(path.join(dest, "input.png"), {
      out: path.join(dest, "prediction"),
      psd: true,
      hairInstances: version === "flow",
      hairNet: version === "net",
      hybrid: { checkpoint: path.resolve(cache, id) },
    });
    const a = JSON.parse(fs.readFileSync(path.join(dest, "prediction/analysis.json")));
    assert.equal(a.maxError, 0);
    assert.equal(Boolean(a.automatic.fusion.hairFlow.net), version === "net");
    assert.equal(a.inputSha256, hash(path.join(src, id, "input.png")));
  }
}
assert.deepEqual(frozen, fingerprint());
const score = (...args) =>
  execFileSync("local-assets/wwl-auto/venv/bin/python", ["scripts/lib/wwl-auto-score.py", ...args]);
for (const version of ["flow", "net"]) {
  for (const id of ids) {
    const dest = path.join(out, version, id);
    fs.cpSync(path.join(src, id, "reference"), path.join(dest, "reference"), { recursive: true });
    score("score", dest);
  }
  score("report", path.join(out, version), ...ids);
}
execFileSync(process.execPath, ["scripts/compare-wwl-auto.mjs", path.join(out, "flow"), path.join(out, "net")]);
assert.deepEqual(frozen, fingerprint());
console.log("Blind comparison complete", out);
