// Reference generation and scoring live outside the predictor. Its only input is RGB.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { encode, decode } from "fast-png";
import { snapshot, destination } from "../tools/wwl/project.mjs";
import { parseTex, decodeMip0 } from "../renderer/vendor/we-scene/pkg/texture.js";

assert(process.argv[2] && process.argv[3], "Usage: pnpm verify:wwl:auto <library> <new-output-directory>");
const library = fs.realpathSync(process.argv[2]);
const out = destination(process.argv[3], library);
fs.mkdirSync(out);
const root = fileURLToPath(new URL("../", import.meta.url));
const python = process.env.WWL_PYTHON || path.join(root, "local-assets/wwl-auto/venv/bin/python");
const heldOut = process.argv.includes("--holdout");
const unseen = process.argv.includes("--unseen");
const nested = process.argv.includes("--nested");
const blind = process.argv.includes("--hair-blind");
const netBlind = process.argv.includes("--net-blind");
const cases = netBlind
  ? [
      ["3163060610", [425, 399, 435, 358, 367]],
      ["3219908811", [512, 469, 477, 481, 492]],
    ]
  : blind
    ? [
        ["2704773569", [44, 36, 64, 56, 67, 28, 52, 18, 24, 32, 40, 48]],
        ["2828926240", [27, 289, 23, 265, 269, 281, 224, 192, 188, 111, 184, 228, 285, 209]],
      ]
    : nested
      ? [
          ["3396722575", [2248, 2265, 2286, 2308, 2319, 2326, 2337, 2350, 2357, 2366, 2370, 2379, 2402]],
          ["3463520581", [70, 82, 74, 78, 134, 54, 62, 58, 42, 38, 50, 46, 66, 106, 16, 22, 90, 94, 110, 114]],
        ]
      : unseen
        ? [
            ["1522352870", [20, 24, 28, 32]],
            ["1637712891", [19, 36, 1652, 1936, 2040]],
          ]
        : heldOut
          ? [
              ["2816220722", [162, 130, 158, 32, 261, 303, 384, 513, 517, 507, 36, 420, 364, 380, 44]],
              ["3233141951", [52, 26, 21, 45, 482, 119]],
            ]
          : [
              ["3195212886", [143, 147, 125, 129, 139, 135, 50, 39, 46]],
              ["3655429099", 398],
              ["3243449890", 2662],
              ["2583870234", [86, 58, 30, 46, 26, 54, 34, 66, 70, 82, 78, 74, 90, 24, 94, 38]],
            ];
if (!netBlind && !blind && !nested && !unseen && !heldOut && process.argv.includes("--painted"))
  cases.push([...cases.at(-1), true]);
const names = [];
const failures = [];
for (const [id, select, painted] of cases) {
  const label = painted ? id + "-painted" : id;
  const src = snapshot(path.join(library, id));
  const layers = Array.isArray(select)
    ? select.map((i) => src.scene.objects.find((o) => o.id === i))
    : src.scene.objects.filter((o) => o.image && o.parent === select);
  const folder = path.join(out, label),
    ref = path.join(folder, "reference");
  fs.mkdirSync(ref, { recursive: true });
  if (painted) {
    const bg = src.scene.objects.find((o) => o.id === 14);
    const key = src.json(src.json(bg.image).material).passes[0].textures[0];
    const mip = decodeMip0(parseTex(src.asset("materials/" + key + ".tex")));
    fs.writeFileSync(
      path.join(ref, "background.png"),
      mip.png ??
        encode({
          width: mip.width,
          height: mip.height,
          channels: 4,
          depth: 8,
          data: mip.rgba,
        }),
    );
  }
  const records = [];
  for (const layer of layers) {
    const key = src.json(src.json(layer.image).material).passes[0].textures[0];
    const mip = decodeMip0(parseTex(src.asset("materials/" + key + ".tex")));
    const img = mip.png ? decode(mip.png) : { ...mip, data: mip.rgba, channels: 4 };
    assert.equal(img.channels, 4);
    let [x, y] = (layer.origin?.value ?? layer.origin ?? "0 0 0").split(" ").map(Number);
    // Compose translated, unrotated child sprites in the common parent frame.
    if (nested || netBlind) {
      let node = layer;
      const seen = new Set();
      while (select.includes(node.parent)) {
        assert(!seen.has(node.id));
        seen.add(node.id);
        assert.equal(node.scale ?? "1 1 1", "1 1 1");
        node = layers.find((o) => o.id === node.parent);
        const [px, py] = (node.origin?.value ?? node.origin ?? "0 0 0").split(" ").map(Number);
        x += px / Number((node.scale ?? "1").split(" ")[0]);
        y += py / Number((node.scale ?? "1").split(" ")[0]);
      }
      assert.equal(node.parent, layers[0].parent);
      assert.equal(node.scale, layers[0].scale);
      assert((layer.angles ?? "0").split(" ").every((v) => Number(v) === 0));
      if (node === layer) {
        const factor = Number((node.scale ?? "1").split(" ")[0]);
        x /= factor;
        y /= factor;
      }
    }
    const file = layer.id + ".png";
    fs.writeFileSync(
      path.join(ref, file),
      encode({
        width: img.width,
        height: img.height,
        data: img.data,
        depth: 8,
        channels: 4,
      }),
    );
    // New cases use root layers sharing one uniform scale. Normalize
    // coordinates to original texture space before the common downsample.
    if (heldOut || unseen)
      assert(
        !layer.parent &&
          (layer.scale ?? "1 1 1").split(" ").every((v) => Number(v) === (id === "2816220722" ? 0.77 : 1)),
      );
    const scale = blind ? (id === "2704773569" ? 0.7 : 0.74) : heldOut && id === "2816220722" ? 0.77 : 1;
    if (blind) {
      assert(
        !layer.parent &&
          layer.scale
            .split(" ")
            .slice(0, 2)
            .every((v) => Number(v) === scale),
      );
      assert(layer.angles.split(" ").every((v) => Number(v) === 0));
    }
    records.push({
      id: layer.id,
      name: layer.name,
      file,
      x: Math.round(x / scale - img.width / 2),
      y: Math.round(-y / scale - img.height / 2),
    });
  }
  fs.writeFileSync(path.join(ref, "layers.json"), JSON.stringify(records));
  const run = (exe, args) => {
    const r = spawnSync(exe, args, {
      stdio: exe === process.execPath ? ["ignore", "ignore", "inherit"] : "inherit",
    });
    if (r.error) throw r.error;
    assert.equal(r.status, 0);
  };
  const test = path.join(root, "scripts/lib/wwl-auto-score.py");
  run(python, [test, "compose", folder]);
  if (!process.argv.includes("--compose-only")) {
    run(process.execPath, [
      path.join(root, "tools/wwl/cli.mjs"),
      "decompose",
      path.join(folder, "input.png"),
      "--auto-parts",
      "--psd",
      "--out",
      path.join(folder, "prediction"),
    ]);
    run(python, [test, "score", folder]);
    const score = JSON.parse(fs.readFileSync(path.join(folder, "score.json")));
    assert(score.maxError <= 1);
    if (score.fgIoU <= 0.9 || score.above50 < 1 || score.hits < 1) failures.push(label);
    assert(fs.statSync(path.join(folder, "prediction/art/layers.psd")).size > 0);
  }
  assert.deepEqual(snapshot(src.root).sha256, src.sha256);
  names.push(label);
}
if (!process.argv.includes("--compose-only")) {
  const r = spawnSync(python, [path.join(root, "scripts/lib/wwl-auto-score.py"), "report", out, ...names], {
    stdio: "inherit",
  });
  assert.equal(r.status, 0);
}

assert.deepEqual(failures, [], "Below match or occlusion threshold: " + failures.join(", "));
