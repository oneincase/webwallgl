// Offline P0 regression using a generated PKG. No library, browser or personal assets needed.
import { encode as png, decode } from "fast-png";
import { planEffects } from "../tools/wwl/effects.mjs";
import { atmosphereMask } from "../shared/agent-atmosphere.mjs";
import { coastPixels } from "./lib/wwl-region-fixture.mjs";
import { shape } from "./lib/wwl-rig-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { writePkg } from "../renderer/vendor/we-scene/pkg/container.js";
import { comparison, plan, propose, verify } from "../tools/wwl/draft.mjs";
import { snapshot } from "../tools/wwl/project.mjs";
import { inspect } from "../tools/wwl/inspect.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-test-"));
const root = path.join(tmp, "123"),
  out = path.join(tmp, "candidate");
const cli = fileURLToPath(new URL("../tools/wwl/cli.mjs", import.meta.url));
function command(exit, ...args) {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  assert.equal(r.status, exit, r.stderr);
  return JSON.parse(exit === 1 ? r.stderr : r.stdout);
}
try {
  {
    const { rgba, width, height } = coastPixels();
    const flat = path.join(tmp, "flat.png"),
      mask = path.join(tmp, "mask.png"),
      dir = path.join(tmp, "split");
    const matte = new Uint8Array(width * height);
    for (let y = 22; y < 42; y++) for (let x = 32; x < 56; x++) matte[y * width + x] = x === 32 ? 100 : 255;
    fs.writeFileSync(flat, png({ width, height, data: rgba, depth: 8, channels: 4 }));
    fs.writeFileSync(mask, png({ width, height, data: matte, depth: 8, channels: 1 }));
    const run = (code, target, ...args) => command(code, "decompose", flat, "--mask", mask, "--out", target, ...args);
    const split = run(0, dir, "--title", "海岸", "--psd");
    assert.equal(split.psd, "art/layers.psd");
    assert.equal(fs.readFileSync(path.join(dir, split.psd)).toString("ascii", 0, 4), "8BPS");
    assert.equal(run(1, dir + "bad", "--title", " ").code, "INVALID_NAME");
    assert.equal(split.maxError, 0);
    assert.equal(split.depth.subject, 0);
    assert.equal(split.depth.map, "art/depth.png");
    assert.equal(run(1, dir + "bad", "--still", "0,0,1,2").code, "INVALID_EXCLUSION");
    assert.equal(run(0, dir + "fixed", "--still", "0,0,1,1").depth.method, "static");
    assert.equal(split.mask, "supplied");
    assert.equal(run(1, dir).code, "OUTPUT_EXISTS");
    const draft = snapshot(path.join(dir, "draft/project"));
    const base = snapshot(path.join(dir, "original"));
    assert.equal(base.project.title, "海岸");
    const fx = planEffects(base, { profile: "subtle" });
    assert(fx.regions.constants.water && fx.regions.constants.clouds && fx.regions.constants.foliage);
    assert(!fx.regions.constants.beat && !fx.regions.constants.blur);
    assert.equal(fx.proposal.operations[0].expectedEffects, 0);
    assert.throws(() => planEffects(base, {avoid:[[0,0,width,height]]}), {code:"NO_REGION"});
    const dark = {width,height,channels:4,data:new Uint8Array(width*height*4)};
    for(let y=31;y<40;y++) for(let x=0;x<42;x++) dark.data.set([32,178,228,255],(y*width+x)*4);
    const lights=atmosphereMask(dark,[]);
    assert(lights.night && lights.coverage.highlights && !lights.coverage.water);
    assert.deepEqual(atmosphereMask(dark,[[0,.5,.5,.5]]).coverage,{});
    assert(draft.scene.objects.every((o) => o.parallaxDepth === "0 0"));
    assert.equal(draft.scene.objects[0].effects[0].passes[0].constantshadervalues.travel.user, "wwldepth");
    assert.deepEqual(draft.scene.objects[1], base.scene.objects[1]);
    assert.equal(draft.project.general.properties.wwlwater1.type, "slider");
    const recipe = JSON.parse(fs.readFileSync(path.join(dir, "draft/proposal.json")));
    assert.equal((await verify(base, recipe, path.join(dir, "draft"))).structure, "pass");
    assert.throws(() => plan(base, { ...recipe, preserve: ["layers[1]"] }), { code: "PROTECTED_TARGET" });
    assert.equal(run(0, dir + "plate", "--plate", flat).plate, "supplied-inside-mask");
    // An isolated soft fleck must survive, without creating its own layer.
    for (let y = 6; y < 15; y++) for (let x = 70; x < 80; x++) matte[y * width + x] = 255;
    matte[7 * width + 67] = 64;
    fs.writeFileSync(mask, png({ width, height, data: matte, depth: 8, channels: 1 }));
    const multiple = dir + "-multiple";
    const pieces = run(0, multiple, "--separate", "--psd");
    assert.equal(pieces.subjects.length, 2);
    const multiProposal = JSON.parse(fs.readFileSync(path.join(multiple, "draft/proposal.json")));
    assert.deepEqual(multiProposal.preserve, ["layers[2]", "layers[3]"]);
    assert.equal(multiProposal.operations[0].exclude.length, 2);
    const frozenScene = snapshot(path.join(multiple, "draft/project")).scene;
    assert.equal(frozenScene.objects.length, 3);
    const combined = decode(fs.readFileSync(path.join(multiple, "art/plate.png"))).data;
    const occupied = new Set();
    for (const {
      file,
      rect: [x, y, w, h],
    } of pieces.subjects) {
      const layer = decode(fs.readFileSync(path.join(multiple, "art", file)));
      for (let k = 0; k < w * h; k++) {
        const alpha = layer.data[k * 4 + 3] / 255;
        if (!alpha) continue;
        const target = (y + Math.floor(k / w)) * width + x + (k % w);
        assert(!occupied.has(target));
        occupied.add(target);
        for (let c = 0; c < 3; c++) {
          const j = target * 3 + c;
          combined[j] = Math.round(combined[j] * (1 - alpha) + layer.data[k * 4 + c] * alpha);
        }
      }
    }
    assert.equal(occupied.size, matte.filter((n) => n > 0).length);
    assert.deepEqual(
      combined,
      rgba.filter((_, i) => i % 4 !== 3),
    );
    fs.writeFileSync(mask, png({ width, height, data: matte.fill(0), depth: 8, channels: 1 }));
    assert.equal(run(1, dir + "bad").code, "INVALID_MASK");
    fs.writeFileSync(mask, png({ width: 1, height: 1, data: new Uint8Array(1), depth: 8, channels: 1 }));
    assert.equal(run(1, dir + "bad").code, "SIZE_MISMATCH");
    assert(!fs.existsSync(dir + "bad"));
  }
  fs.mkdirSync(root);
  const props = {
    glow: { type: "slider", min: 0, max: 1, step: 0.1, value: 0.4 },
    active: { type: "bool", value: true },
    slot: { type: "combo", value: 2, options: [{ value: "1" }, { value: "2" }] },
    heading: { type: "text", value: "Title" },
  };
  const project = {
    type: "scene",
    file: "scene.json",
    preview: "image.jpg",
    general: { properties: props },
    custom: { keep: true },
  };
  const objects = [
    { id: 8, name: "Group", visible: { user: { name: "slot", condition: "2" }, value: false } },
    {
      id: 9,
      parent: 8,
      visible: { user: "active", value: false },
      alpha: { user: "glow", value: 0 },
      effects: [
        { file: "effects/wave/effect.json", passes: [{ textures: ["masks/a.tex", { value: "masks/a.tex" }] }] },
      ],
    },
    {
      id: 10,
      parent: 9,
      visible: { script: 'throw Error("never execute glow")', value: true },
      alpha: { user: "missing" },
    },
    { id: 11, visible: { user: { name: "slot", condition: "1" }, value: true }, alpha: { user: "glow" } },
    { id: 12, parent: 11, visible: true },
  ];
  fs.writeFileSync(path.join(root, "image.jpg"), "preview");
  const manifest = path.join(root, "project.json");
  fs.writeFileSync(manifest, JSON.stringify(project));
  fs.writeFileSync(
    path.join(root, "scene.pkg"),
    writePkg([{ name: "scene.json", data: Buffer.from(JSON.stringify({ objects })) }]),
  );
  const source = snapshot(root);
  const result = command(0, "inspect", root, "--scope", "all");
  assert.equal(result.summary.maxFanout, 2);
  assert.deepEqual(
    result.variants.map((x) => x.defaultVisible),
    [true, true, null, false, false],
  );
  assert.equal(result.unresolved[0].key, "missing");
  assert.equal(result.masks[0].slots.length, 2);
  assert.equal(result.masks[0].shared, true);
  assert.deepEqual(result.parameters[0].directLayers, [9, 11]);
  assert.deepEqual(result.parameters[0].scriptCandidates, [10]);
  assert(!JSON.stringify(result).includes("never execute"));
  assert.equal(inspect(source).parameters.length, 2);
  assert.equal(command(0, "inspect", tmp, "--library").rows.length, 1);
  fs.mkdirSync(path.join(tmp, "456"));
  assert.equal(command(2, "inspect", tmp, "--library").skipped.length, 1);
  const op = { op: "setParameterDefault", path: "parameters[glow].default", expected: 0.4, value: 0.7 };
  const toggle = { op: "setParameterDefault", path: "parameters[active].default", expected: true, value: false };
  const proposal = {
    schema: "wwl.proposal/0.1",
    base: result.base,
    operations: [op, toggle],
    preserve: ["layers[12]"],
  };
  const bad = (patch, code) => assert.throws(() => propose(source, { ...proposal, ...patch }, out), { code });
  for (const [field, value, code] of [
    ["value", "false", "INVALID_TYPE"],
    ["value", 2, "OUT_OF_RANGE"],
    ["value", 0.75, "INVALID_STEP"],
    ["value", 0.4, "NO_CHANGE"],
    ["expected", 0.3, "VALUE_CONFLICT"],
    ["op", "other", "UNSUPPORTED_OPERATION"],
    ["path", "parameters[slot].default", "READ_ONLY"],
    ["path", "parameters[__proto__].default", "READ_ONLY"],
  ])
    bad({ operations: [toggle, { ...op, [field]: value }] }, code);
  bad({ operations: [op, op] }, "DUPLICATE_TARGET");
  bad({ preserve: ["layers[9]"] }, "PROTECTED_TARGET");
  bad({ preserve: [op.path] }, "PROTECTED_TARGET");
  bad({ checks: [{ kind: "verifyUnchanged", path: toggle.path }] }, "PROTECTED_TARGET");
  bad({ preserve: ["layers[99]"] }, "INVALID_PROTECTION");
  bad({ checks: [{ kind: "unexpected" }] }, "UNSUPPORTED_CHECK");
  bad({ base: { sha256: {} } }, "REVISION_CONFLICT");
  assert(!fs.existsSync(out));
  assert.throws(() => propose(source, proposal, path.join(root, "nested")), { code: "PROTECTED_PATH" });
  const file = path.join(tmp, "proposal.json");
  fs.writeFileSync(file, JSON.stringify(proposal));
  assert.equal(command(0, "propose", root, file, "--out", out).reused, false);
  assert.equal(command(0, "propose", root, file, "--out", out).reused, true);
  const verified = command(0, "verify", root, file, "--draft", out);
  assert.equal(verified.schema, "wwl.verify/1");
  assert.equal(verified.visual.status, "unverified");
  assert.equal(verified.structure, "pass");
  assert.equal(verified.diff.length, 2);
  const copy = snapshot(path.join(out, "project"));
  assert.deepEqual(copy.project.custom, project.custom);
  assert.equal(copy.project.general.properties.glow.value, 0.7);
  assert.equal(copy.project.general.properties.active.value, false);
  assert.deepEqual(copy.bytes, source.bytes);
  assert.deepEqual(source.sha256, snapshot(root).sha256);
  assert.throws(() => propose(source, { ...proposal, operations: [op] }, out), { code: "REQUEST_CONFLICT" });
  const test = { ...proposal, checks: [comparison] },
    other = path.join(tmp, "other");
  propose(source, test, other);
  assert.equal((await verify(source, test, other)).status, "unverified");
  await assert.rejects(verify(source, test, other, path.join(tmp, "frames")), { code: "UNTRUSTED_FIXTURE" });
  assert(!fs.existsSync(path.join(tmp, "frames")));
  fs.appendFileSync(path.join(copy.root, "project.json"), " ");
  assert.equal(command(1, "verify", root, file, "--draft", out).code, "DRAFT_MISMATCH");
  fs.appendFileSync(manifest, " ");
  assert.throws(() => plan(snapshot(root), proposal), { code: "REVISION_CONFLICT" });
  fs.writeFileSync(manifest, JSON.stringify({ ...project, preview: "../other.jpg" }));
  assert.throws(() => snapshot(root), { code: "UNSAFE_PREVIEW" });
  if (process.platform !== "win32") {
    fs.writeFileSync(manifest, JSON.stringify(project));
    fs.unlinkSync(path.join(root, "image.jpg"));
    fs.symlinkSync(file, path.join(root, "image.jpg"));
    assert.throws(() => snapshot(root), { code: "UNSAFE_FILE" });
  }
  const art = path.join(tmp, "art.png"),
    artRoot = path.join(tmp, "art"),
    layout = path.join(tmp, "layout.json");
  const rgba = shape(255);
  fs.writeFileSync(art, png({ width: 48, height: 96, data: rgba, channels: 4, depth: 8 }));
  const start = command(0, "init", art, "--out", artRoot, "--remove-border", "0");
  const scan = command(0, "inspect", artRoot, "--scope", "rigs");
  assert.equal(scan.rigs[0].ready, true);
  assert.equal(scan.rigs[0].pixels + start.layers[0].removed, 48 * 96);
  assert.equal(
    scan.rigs[0].pixels,
    rgba.filter((v, i) => i % 4 === 0 && v === 243).length + 1,
    "retain enclosed highlight",
  );
  assert.equal(command(1, "init", art, "--out", artRoot).code, "OUTPUT_EXISTS");
  const artSource = snapshot(artRoot);
  for (const pin of ["top", "bottom", "left", "right"]) {
    const doc = {
      schema: "wwl.proposal/0.1",
      base: scan.base,
      operations: [{ op: "rigImageLayer", pin, layerId: 1, bones: 3, seconds: 2, degrees: 4 }],
    };
    const result = plan(artSource, doc);
    const r = result.receipt.diff[0].rig;
    assert.equal(r.samples, 49);
    assert(r.minRatio > 0 && r.loopError === 0 && r.maxTravel > 0);
    assert.equal(artSource.scene.objects[0].animationlayers, undefined);
  }
  fs.writeFileSync(layout, JSON.stringify({ schema: "wwl.art/1", layers: [{ file: "../art.png" }] }));
  assert.equal(command(1, "init", layout, "--out", path.join(tmp, "bad")).code, "INVALID_ART");
  fs.writeFileSync(
    layout,
    JSON.stringify({ schema: "wwl.art/1", layers: [{ file: "art.png", crop: [0, 0, 99, 99] }] }),
  );
  assert.equal(command(1, "init", layout, "--out", path.join(tmp, "bad")).code, "INVALID_CROP");
  assert(!fs.existsSync(path.join(tmp, "bad")));
  console.log("wwl init / inspect / propose / verify passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
