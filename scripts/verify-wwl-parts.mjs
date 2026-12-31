// Optional local corpus test. No project scripts run. Only --report persists local preview frames.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { encode, decode } from "fast-png";
import { destination, snapshot } from "../tools/wwl/project.mjs";
import { inspect } from "../tools/wwl/inspect.mjs";
import { decompose } from "../tools/wwl/decompose.mjs";
import { propose, verify, plan } from "../tools/wwl/draft.mjs";
import { parseTex, decodeMip0 } from "../renderer/vendor/we-scene/pkg/texture.js";
import { partView, reviewParts } from "../tools/wwl/parts.mjs";

const library = process.argv[2];
assert(library, "Usage: node scripts/verify-wwl-parts.mjs <library> [--render] [--report=<new-directory>]");
const reportDir = process.argv
  .slice(3)
  .find((a) => a.startsWith("--report="))
  ?.slice(9);
if (reportDir) {
  assert(process.argv.includes("--render"));
  destination(reportDir, fs.realpathSync(library));
  fs.mkdirSync(reportDir);
}
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-parts-"));
const file = (name) => path.join(temp, name);
const width = 1440,
  height = 1260;
const write = (name, data, channels) => {
  fs.writeFileSync(file(name), encode({ width, height, data, channels, depth: 8 }));
  return file(name);
};

function scan() {
  let scenes = 0,
    layers = 0,
    instances = 0,
    issues = 0;
  for (const dir of fs.readdirSync(library)) {
    const root = path.join(library, dir);
    if (!fs.existsSync(path.join(root, "scene.pkg"))) continue;
    const source = snapshot(root);
    const parts = inspect(source, "parts").parts;
    assert.equal(parts.layers.length, source.scene.objects.length);
    const model = (id) => parts.models.find((m) => m.instances.includes(id));
    const row = (id) => parts.layers.find((o) => o.id === id);
    if (dir === "3655429099") {
      const group = parts.layers.filter((o) => o.parent === 398 && o.image);
      assert.equal(group.length, 29);
      const mask = reviewParts(source, { layerId: 27, mode: "masks" });
      assert.equal(decode(mask.images[0]).width, 496);
      assert.deepEqual(reviewParts(source, { layerId: 27, mode: "solo" }).ids, [27]);
      assert(!reviewParts(source, { layerId: 27, mode: "omit" }).ids.includes(27));
      assert.equal(group.filter((o) => o.masks.length).length, 23);
    }
    if (dir === "3396722575") {
      assert.equal(model(2265).attachments.length, 13);
      assert.equal(model(2286).bones.length, 18);
      assert.equal(row(2286).parent, 2265);
    }
    if (dir === "3463520581") assert.deepEqual(partView(source.scene.objects, 54, "chain"), [30, 70, 134, 54]);
    if (dir === "3852863814") assert.deepEqual(model(6229).instances, [6229, 6213]);
    if (dir === "3448290956")
      assert.deepEqual(
        parts.layers.filter((o) => o.name === "左眼皮").map((o) => o.id),
        [603, 243],
      );
    if (dir === "3226487183") assert.equal(Math.max(...parts.models.map((m) => m.bones.length)), 125);
    scenes++;
    layers += parts.layers.length;
    instances += parts.models.reduce((n, m) => n + m.instances.length, 0);
    issues += parts.issues.length;
    assert.deepEqual(snapshot(root).sha256, source.sha256);
  }
  console.log({ scenes, layers, instances, issues });
  assert(scenes > 0);
  assert.equal(issues, 0, "Check unresolved part hierarchies or unreadable MDL files");
  return { scenes, layers, instances, issues };
}

async function run() {
  const census = scan();
  const source = snapshot(path.join(library, "3195212886"));
  const rgb = new Uint8Array(width * height * 3).fill(176),
    parts = [];
  // Use the original local artwork as a controlled reconstruction fixture.
  // Round to pixel boundaries and omit live scripts, effects and camera.
  const ids = [143, 147, 125, 129, 139, 135, 50, 39, 46];
  for (const id of ids) {
    const o = source.scene.objects.find((o) => o.id === id);
    const key = source.json(source.json(o.image).material).passes[0].textures[0];
    const tex = decodeMip0(parseTex(source.asset("materials/" + key + ".tex")));
    const img = tex.png ? decode(tex.png) : { ...tex, data: tex.rgba, channels: 4 };
    assert.equal(img.channels, 4);
    const [x, y] = (o.origin.value ?? o.origin).split(" ").map(Number);
    const left = Math.round(x - 660 - img.width / 2),
      top = Math.round(1220 - y - img.height / 2);
    assert(left >= 0 && top >= 0 && left + img.width <= width && top + img.height <= height);
    const mask = new Uint8Array(width * height),
      under = write(id + "-under.png", rgb, 3);
    for (let i = 0; i < img.width * img.height; i++) {
      const p = (top + Math.floor(i / img.width)) * width + left + (i % img.width);
      const a = (mask[p] = img.data[i * 4 + 3]);
      for (let c = 0; c < 3; c++)
        rgb[3 * p + c] = Math.round(rgb[3 * p + c] + (a * (img.data[4 * i + c] - rgb[3 * p + c])) / 255);
    }
    parts.push({ name: o.name, mask: write(id + "-mask.png", mask, 1), under });
  }
  const input = write("input.png", rgb, 3);
  const splitAnalysis = await decompose(input, { out: file("split"), parts, psd: true });
  assert(splitAnalysis.maxError <= 1);
  assert(splitAnalysis.parts.every((p) => p.motion === "review"));
  console.log("PSD round trip", splitAnalysis.parts.length, "parts", splitAnalysis.maxError, "max error");
  const original = snapshot(file("split/original"));
  const op = {
    op: "rigCharacter",
    parts: { body: 9, head: 10 },
    follow: [
      { layerId: 2, parentId: 10, anchor: [0.65, 0.08], swing: 2, pin: "top", lag: 0.18 },
      { layerId: 3, parentId: 10, anchor: [0.35, 0.08], swing: 2, pin: "top", lag: 0.23 },
      { layerId: 4, parentId: 10, anchor: [0.2, 0.5] },
      { layerId: 5, parentId: 10, anchor: [0.8, 0.5] },
      { layerId: 6, parentId: 9, anchor: [0.5, 0.75] },
      { layerId: 7, parentId: 10, anchor: [0.5, 0.5] },
      { layerId: 8, parentId: 7, anchor: [0.5, 0.5] },
    ],
  };
  const proposal = { schema: "wwl.proposal/0.1", base: { sha256: original.sha256 }, operations: [op] };
  const out = file("draft");
  propose(original, proposal, out);
  const report = await verify(original, proposal, out);
  assert.equal(report.structure, "pass");
  const draft = snapshot(file("draft/project"));
  const metrics = report.diff[0].character.metrics;
  assert.equal(metrics.length, 9);
  assert(metrics.every((m) => m.minRatio > 0.08 && m.resetError < 0.001));
  console.log(
    "Rig samples",
    metrics.reduce((n, m) => n + m.samples, 0),
    "min area ratio",
    Math.min(...metrics.map((m) => m.minRatio)),
  );
  assert.deepEqual(snapshot(source.root).sha256, source.sha256);
  assert.throws(() => plan(original, { ...proposal, preserve: ["layers[2]"] }), { code: "PROTECTED_TARGET" });
  if (process.argv.includes("--render")) {
    const { previewScene } = await import("../tools/wwl/render.mjs");
    const { previewOptions } = await import("../tools/wwl/preview.mjs");
    const viewports = [
      [640, 360],
      [640, 360],
      [640, 400],
      [840, 360],
    ];
    const result = await previewScene(draft, previewOptions({ viewports, times: [0, 1.5, 1.5, 1.5], fit: "contain" }));
    assert.equal(result.images.length, 4);
    for (const frame of result.visual.frames)
      assert.deepEqual(
        frame.issues.filter((i) => i.level === "error"),
        [],
      );

    const [a, b] = result.images.map((bytes) => decode(bytes).data);
    const changed = a.reduce((n, v, i) => n + (Math.abs(v - b[i]) > 8), 0);
    assert(changed > 100);
    assert.deepEqual(snapshot(source.root).sha256, source.sha256);
    if (reportDir) {
      for (const [i, image] of result.images.entries())
        fs.writeFileSync(path.join(reportDir, "frame-" + i + ".png"), image, { flag: "wx" });
      const record = {
        census,
        sourceId: 3195212886,
        sourceLayers: ids,
        sourceUnchanged: true,
        split: parts.map((p, i) => ({ name: p.name, rect: splitAnalysis.parts[i].rect })),
        maxError: splitAnalysis.maxError,
        rig: report.diff[0].character,
        frames: result.visual.frames,
        changedChannels: changed,
      };
      fs.writeFileSync(path.join(reportDir, "report.json"), JSON.stringify(record, null, 2), { flag: "wx" });
    }
    console.log("Rendered", result.images.length, "frames,", changed, "changed channels");
  }
}
try {
  await run();
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
