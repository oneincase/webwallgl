// Compare a chosen subset with the existing RGB-only autoParts benchmark.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const hybrid = args[0] === "--hybrid";
if (hybrid) args.shift();
const hairNet = hybrid && args[0] === "--hair-net";
if (hairNet) args.shift();
const hairInstances = hybrid && args[0] === "--hair-instances";
if (hairInstances) args.shift();
const cache = hybrid && args[0] === "--cache" ? args.splice(0, 2)[1] : null;
const [before, out, ...ids] = args;
assert(
  before && out && ids.length && ids.every((id) => /^\d+(-painted)?$/.test(id)) && new Set(ids).size === ids.length,
  "Usage: node scripts/verify-wwl-see-through.mjs [--hybrid [--hair-instances | --hair-net] [--cache DIR]] BASELINE NEW_DIR CASE_ID ...",
);
assert(ids.some((id) => !id.endsWith("-painted")));
const python = path.join(root, "local-assets/wwl-auto/venv/bin/python");
const score = path.join(root, "scripts/lib/wwl-auto-score.py");
fs.mkdirSync(out);
const complete = [];
for (const id of ids) {
  const src = path.resolve(before, id),
    dst = path.resolve(out, id);
  fs.mkdirSync(dst);
  const input = path.join(dst, "input.png"),
    pred = path.join(dst, "prediction");
  fs.copyFileSync(path.join(src, "input.png"), input);
  console.log(hybrid ? "Hybrid" : "See-through", id);
  if (cache) {
    const { decompose } = await import("../tools/wwl/decompose.mjs");
    await decompose(input, {
      out: pred,
      psd: true,
      hairNet,
      hairInstances,
      hybrid: { checkpoint: path.resolve(cache, id) },
    });
  } else
    execFileSync(
      process.execPath,
      [
        path.join(root, "tools/wwl/cli.mjs"),
        "decompose",
        input,
        hybrid ? "--hybrid" : "--see-through",
        ...(hairNet ? ["--hair-net"] : []),
        ...(hairInstances ? ["--hair-instances"] : []),
        "--psd",
        "--out",
        pred,
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
  fs.cpSync(path.join(src, "reference"), path.join(dst, "reference"), { recursive: true });
  fs.copyFileSync(path.join(src, "small.png"), path.join(dst, "small.png"));
  execFileSync(python, [score, "score", dst], { stdio: "inherit" });
  const analysis = JSON.parse(fs.readFileSync(path.join(pred, "analysis.json")));
  assert(analysis.automatic.model === (hybrid ? "hybrid-v1" : "see-through-v3") && analysis.maxError === 0);
  assert(fs.statSync(path.join(pred, "art/layers.psd")).size > 0);
  assert(fs.statSync(path.join(pred, "original/scene.pkg")).size > 0);
  if (hybrid) {
    assert.equal(!!analysis.automatic.fusion.hairFlow, hairInstances || hairNet);
    assert.equal(!!analysis.automatic.fusion.hairFlow?.net, hairNet);
    for (const key of ["rejected", "extended", "generated"]) {
      assert.equal(
        analysis.automatic.fusion[key],
        analysis.parts.reduce((n, p) => n + (p.fusion?.[key] ?? 0), 0),
      );
    }
    for (const hand of analysis.automatic.hands) {
      if (hand.contactLayerId != null) {
        const part = analysis.parts[hand.contactLayerId - 2];
        assert.equal(part.semantic, "finger");
        assert.equal(part.visible, hand.contactStrip);
        assert(hand.objectLayerId < part.layerId && part.layerId < part.parentLayerId);
        assert.equal(analysis.parts[hand.objectLayerId - 2].semantic, "held");
      }
    }
    assert.equal(
      analysis.automatic.fusion.bridged ?? 0,
      analysis.parts.reduce((n, p) => n + (p.fillConfidence?.bridged ?? 0), 0),
    );
    for (const part of analysis.parts) {
      assert((part.fusion?.generated ?? 0) <= part.inferred);
      if (["joint", "finger", "held"].includes(part.semantic)) assert(!part.fusion);
    }
  }
  complete.push(id);
}
execFileSync(python, [score, "report", out, ...complete], { stdio: "inherit" });
execFileSync(process.execPath, [path.join(root, "scripts/compare-wwl-auto.mjs"), before, out, "--subset"], {
  stdio: "inherit",
});
