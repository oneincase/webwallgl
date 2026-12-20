// Real stdio round-trip against a generated project, independent of the workshop library.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getEntry, writePkg } from "../renderer/vendor/we-scene/pkg/container.js";
import { snapshot } from "../tools/wwl/project.mjs";
import { parseTex, decodeMip0 } from "../renderer/vendor/we-scene/pkg/texture.js";
import { reactTest } from "./lib/wwl-character-test.mjs";
import { coastAssets } from "./lib/wwl-region-fixture.mjs";
import { fixtureAssets } from "./lib/wwl-rig-fixture.mjs";
import { runPipeline } from "../tools/wwl/pipeline.mjs";
import { plan } from "../tools/wwl/draft.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-mcp-"));
const src = path.join(tmp, "original"),
  drafts = path.join(tmp, "drafts");
const client = new Client({ name: "webwallgl-integration-test", version: "1.0" });
const entry = fileURLToPath(new URL("../tools/wwl/mcp.mjs", import.meta.url));
async function call(name, args = {}, expectedError) {
  const result = await client.callTool({ name, arguments: args });
  const data = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), data);
  assert.equal(!!result.isError, !!expectedError, result.content[0].text);
  if (expectedError) assert.equal(data.code, expectedError);
  return data;
}
try {
  fs.mkdirSync(src);
  const properties = {
    glow: { type: "slider", value: 72, min: 0, max: 100, step: 1 },
    embers: { type: "bool", value: true },
  };
  const project = { type: "scene", title: "Test", file: "scene.json", general: { properties } };
  const manifest = path.join(src, "project.json");
  fs.writeFileSync(manifest, JSON.stringify(project));
  const scene = {
    general: { orthogonalprojection: { width: 1920, height: 1080 }, cameraparallax: true },
    objects: [
      {
        id: 1,
        image: "models/a.json",
        effects: [{ file: "effects/first/effect.json", passes: [{ textures: ["masks/a.tex", "masks/a.tex"] }] }],
        alpha: { value: 1, user: "glow" },
      },
      { id: 2, visible: { user: "embers", value: true }, parallaxDepth: "0.2 0.2" },
      { id: 3, name: "Body", image: "models/strip.json", origin: "100 100 0" },
      { id: 4, name: "Head", image: "models/strip.json", origin: "88 156 0" },
      { id: 5, name: "Far ear", image: "models/strip.json", origin: "92 175 0" },
      { id: 6, name: "Near ear", image: "models/strip.json", origin: "109 175 0" },
      { id: 7, name: "Open eyes", image: "models/strip.json", origin: "89 156 0" },
      { id: 9, name: "Coast", image: "models/coast.json", origin: "960 540 0" },
      { id: 8, name: "Closed eyes", image: "models/strip.json", origin: "89 156 0" },
    ],
  };
  fs.writeFileSync(
    path.join(src, "scene.pkg"),
    writePkg([
      ...fixtureAssets(),
      ...coastAssets(1920, 1080),
      { name: "scene.json", data: Buffer.from(JSON.stringify(scene)) },
      { name: "models/a.json", data: Buffer.from(JSON.stringify({ width: 800, height: 600 })) },
      { name: "masks/a.tex", data: Buffer.from("mask fixture") },
    ]),
  );
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry, "--project", src, "--drafts", drafts] }),
  );
  assert.deepEqual(
    (await client.listTools()).tools.map((t) => t.name),
    [
      "wwl_inspect",
      "wwl_propose",
      "wwl_verify",
      "wwl_render",
      "wwl_export",
      "wwl_layout",
      "wwl_effects",
      "wwl_recommend",
      "wwl_pipeline",
    ],
  );
  const { base, parameters } = await call("wwl_inspect", { scope: "bindings" });
  assert.deepEqual(parameters[0].directLayers, [1]);
  const proposal = {
    schema: "wwl.proposal/0.1",
    intent: "Glow",
    base,
    operations: [
      { op: "setParameterDefault", path: parameters[0].path, expected: 72, value: 26 },
      { op: "setParameterDefault", path: parameters[1].path, expected: true, value: false },
    ],
  };
  const { receipt } = plan(snapshot(src), proposal);
  await call("wwl_inspect", { project: "elsewhere" }, "INVALID_ARGS");
  await call("wwl_propose", { proposal, out: "outside" }, "INVALID_ARGS");
  await call("wwl_propose", { proposal: { ...proposal, preserve: ["layers[2]"] } }, "PROTECTED_TARGET");
  assert.deepEqual(fs.readdirSync(drafts), []);
  await assert.rejects(
    runPipeline(snapshot(src), { mode: "analyze" }, () => ({ sha256: {} })),
    { code: "REVISION_CONFLICT" },
  );
  const analysis = await call("wwl_pipeline", { mode: "analyze" });
  assert.equal(analysis.stages[0].layerId, 9);
  assert.equal(analysis.stages.length, 1);
  for (const invalid of [{components:["clock","clock"]},{audio:null},{mode:"bad"},{viewports:[[1,1]]}])
    await call("wwl_pipeline", invalid, "INVALID_ARGS");
  const suggestions = await call("wwl_pipeline", { mode: "recommend" });
  assert(!suggestions.recommended);
  const pipeline = await call("wwl_pipeline");
  const combined = pipeline.recommended.proposal;
  assert.deepEqual(combined.operations[0], suggestions.choices[0].proposal.operations[0]);
  assert.deepEqual(combined.operations.slice(1).map(op => op.preset), ["clock", "date"]);
  assert.deepEqual(pipeline.stages.slice(-2).map(stage => stage.status), ["pending", "pending"]);
  const withMedia = await call("wwl_pipeline", { components: ["cover", "nowPlaying", "spectrum"] });
  assert.deepEqual(withMedia.recommended.proposal.operations.slice(1).map(op => op.op).sort(),
    ["addAlbumArt", "addNowPlaying", "addSpectrum"]);
  const bare = await call("wwl_pipeline", { components: [], audio: false });
  assert.equal(bare.recommended.proposal.operations.length, 1);
  assert.equal(bare.recommended.proposal.operations[0].audio, false);
  assert.deepEqual(fs.readdirSync(drafts), []);
  const created = await call("wwl_propose", { proposal });
  assert.deepEqual(created.diff, receipt.diff);
  assert.deepEqual(created.sha256, receipt.sha256);
  assert.equal(created.draftId, receipt.proposalHash);
  assert.equal(created.reused, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(created.proposalFile)), proposal);
  assert.equal((await call("wwl_propose", { proposal })).reused, true);
  const req = { draftId: created.draftId };
  const verification = await call("wwl_verify", req);
  assert.equal(verification.structure, "pass");
  assert.equal(verification.visual.status, "unverified");
  assert.equal(verification.status, "pass");
  assert.deepEqual(snapshot(src).sha256, base.sha256);
  const review = await call("wwl_inspect", { ...req, scope: "bindings" });
  assert.equal(review.parameters[0].default, 26);
  assert.deepEqual(review.sourceBase, base);
  const out = await call("wwl_export", req);
  assert.deepEqual(snapshot(out.dir).sha256, created.sha256);
  assert.equal((await call("wwl_export", req)).reused, true);
  await call("wwl_export", { ...req, out: "elsewhere" }, "INVALID_ARGS");
  fs.appendFileSync(path.join(out.dir, "project.json"), " ");
  await call("wwl_export", req, "EXPORT_CONFLICT");
  await call("wwl_render", req, "UNSUPPORTED_CHECK");
  await call("wwl_render", { ...req, frameIndex: -1 }, "INVALID_ARGS");
  for (const args of [
    {},
    { viewports: [] },
    { viewports: [[1280, 720]], frameIndex: 0 },
    { viewports: [[1920, 1080]], scripts: true },
    { waitMs: 100, ...req },
    { viewports: [[640, 400]], fit: "invalid" },
    { viewports: [[640, 400]], waitMs: 3001 },
    { viewports: [[4096, 4096]] },
    { viewports: [[1280, -1]] },
    { viewports: [[640, 400]], draftId: "../bad" },
    { viewports: Array(5).fill([640, 400]) },
  ])
    await call("wwl_render", args, "INVALID_ARGS");
  const region = { name: "test", rect: [10, 10, 10, 10], expect: "visible" };
  for (const audit of [
    {},
    null,
    { edges: 1 },
    { edges: true, threshold: -1 },
    { regions: [region, region] },
    { regions: [{ ...region, expect: "fixed" }] },
    { regions: [{ ...region, expect: "changed" }] },
    { regions: [{ ...region, rect: [1919, 0, 100, 1] }] },
    { regions: [{ ...region, expect: "skip" }] },
  ]) {
    await call("wwl_render", { viewports: [[640, 360]], audit }, "INVALID_AUDIT");
  }
  await call("wwl_render", { ...req, audit: { edges: true } }, "INVALID_ARGS");
  const inspection = await call("wwl_inspect", { scope: "masks" });
  assert.equal(inspection.masks[0].shared, true);
  assert.equal(inspection.imageLayers[0].expectedEffects, 1);
  const operation = {
    op: "attachMaskedEffect",
    layerId: 1,
    effect: "wave",
    expectedEffects: 1,
    points: [[0.5, 0.8]],
    radius: 0.2,
    feather: 0.5,
    strength: 0.75,
  };
  const mask = (changes = {}) => ({ ...proposal, operations: [{ ...operation, ...changes }] });
  for (const [patch, code] of [
    [{ expectedEffects: 0 }, "STACK_CONFLICT"],
    [{ points: [[2, 0]] }, "INVALID_MASK"],
    [{ points: Array(49).fill([0.1, 0.3]) }, "INVALID_MASK"],
    [{ layerId: 2 }, "INVALID_LAYER"],
    [{ effect: "tint", color: [1, 0, "bad"] }, "INVALID_EFFECT"],
    [{ shader: "custom" }, "INVALID_EFFECT"],
  ])
    await call("wwl_propose", { proposal: mask(patch) }, code);
  await call("wwl_propose", { proposal: { ...mask(), preserve: ["layers[1]"] } }, "PROTECTED_TARGET");
  for (const p of [
    mask(),
    mask({ effect: "wind" }),
    mask({ effect: "cloud" }),
    mask({ effect: "tint", color: [1, 0, 0.5] }),
  ]) {
    const candidate = await call("wwl_propose", { proposal: p });
    assert.deepEqual(candidate.changedFiles, ["scene.pkg"]);
    const packed = snapshot(path.join(candidate.dir, "project"));
    assert.deepEqual(packed.scene.objects[0].effects[0], scene.objects[0].effects[0]);
    assert.deepEqual(packed.scene.objects[1], scene.objects[1]);
    assert.equal(packed.scene.objects[0].effects.length, 2);
    assert.equal(getEntry(packed.pkg, "masks/a.tex").toString(), "mask fixture");
    assert.equal(candidate.diff[0].added.length, 4);
    for (const file of candidate.diff[0].added) assert(getEntry(packed.pkg, file).length > 0);
    assert.equal((await call("wwl_verify", { draftId: candidate.draftId })).status, "pass");
  }
  assert.deepEqual(snapshot(src).sha256, base.sha256);
  const components = (...operations) => ({ proposal: { ...proposal, operations } });
  const rigs = await call("wwl_inspect", { scope: "rigs" });
  assert.equal(rigs.rigs.find((r) => r.layerId === 3).ready, true);
  const rig = { op: "rigImageLayer", layerId: 3, pin: "bottom" };
  const bound = await call("wwl_propose", components(rig));
  assert.equal(bound.diff[0].rig.anchors.length, 5);
  assert.equal(bound.diff[0].rig.fixedError, 0);
  assert.equal((await call("wwl_verify", { draftId: bound.draftId })).structure, "pass");
  await call("wwl_propose", components({ ...rig, bones: 100 }), "INVALID_RIG");
  await call("wwl_propose", { proposal: { ...components(rig).proposal, preserve: ["layers[3]"] } }, "PROTECTED_TARGET");
  const tuned = {
    ...rig,
    subdivisions: 8,
    offsets: [0, 0.01, 0, 0, 0],
    keyframes: [
      [0, 0],
      [0.25, 1],
      [0.6, -0.8],
      [1, 0],
    ],
    lag: 0.09,
    easing: "smooth",
    brushes: [{ center: [0.5, 0.5], radius: 0.14, strength: 0.12, bone: 2 }],
  };
  const edited = await call("wwl_propose", components(tuned));
  const stats = edited.diff[0].rig;
  assert(stats.motion.brushes[0].hits > 0 && stats.vertices > bound.diff[0].rig.vertices);
  assert.equal(stats.loopError, 0);
  assert.equal(stats.fixedError, 0);
  assert.equal((await call("wwl_verify", { draftId: edited.draftId })).structure, "pass");
  for (const [changes, code] of [
    [
      {
        keyframes: [
          [0, 0],
          [0.6, 1],
          [1, 0.2],
        ],
      },
      "INVALID_CURVE",
    ],
    [{ lag: 0.2 }, "INVALID_CURVE"],
    [{ subdivisions: 60 }, "INVALID_GRID"],
    [{ offsets: [1, 2] }, "INVALID_JOINTS"],
    [{ brushes: [{ center: [0.5, 0.5], radius: 0.1, strength: 0.5, bone: 9 }] }, "INVALID_BRUSH"],
    [{ brushes: [{ center: [0, 0], radius: 0.01, strength: 0.5, bone: 1 }] }, "EMPTY_BRUSH"],
  ])
    await call("wwl_propose", components({ ...rig, ...changes }), code);
  await call("wwl_render", { viewports: [[1280, 720]], times: [0, 1] }, "INVALID_ARGS");
  const actor = rigs.character.proposal;
  assert.deepEqual(actor.parts, { body: 3, head: 4, farEar: 5, nearEar: 6, openEyes: 7, closedEyes: 8 });
  await call("wwl_propose", components({ ...actor, patSeconds: 0 }), "INVALID_CHARACTER");
  const staged = await call("wwl_propose", components(actor));
  assert.equal(staged.diff[0].character.metrics.length, 6);
  const bundle = snapshot(path.join(staged.dir, "project"));
  assert.equal(bundle.project.general.properties.wwlblink4.value, true);
  assert.deepEqual(bundle.scene.objects.slice(0, 2), scene.objects.slice(0, 2));
  assert(staged.diff[0].character.metrics.every((m) => m.minRatio > 0 && m.resetError < 0.001));
  reactTest(bundle.scene.objects.filter((o) => Object.values(actor.parts).includes(o.id)));
  await call("wwl_propose", components(actor, rig), "DUPLICATE_TARGET");
  await call("wwl_propose", components({ ...actor, parts: { body: 3, head: 3 } }), "INVALID_CHARACTER");
  await call("wwl_propose", components({ ...actor, parts: { body: 3, head: 4, openEyes: 7 } }), "INVALID_CHARACTER");
  await call("wwl_propose", components({ ...actor, script: "custom" }), "INVALID_CHARACTER");
  await call(
    "wwl_propose",
    { proposal: { ...components(actor).proposal, preserve: ["layers[5]"] } },
    "PROTECTED_TARGET",
  );
  const paint = {
    op: "refineAlpha",
    layerId: 3,
    strokes: [
      { mode: "erase", center: [0.5, 0.5], radius: 0.075, feather: 0 },
      { mode: "restore", center: [0.5, 0.5], radius: 0.025, feather: 0 },
    ],
  };
  const painted = await call("wwl_propose", components(paint));
  const clean = snapshot(path.join(painted.dir, "project"));
  assert.deepEqual(clean.scene.objects.slice(3), scene.objects.slice(3));
  const read = (file) => decodeMip0(parseTex(clean.asset(file))).rgba;
  const original = read("materials/strip.tex"),
    copy = read("materials/wwgl_alpha_3.tex");
  assert.equal(copy[(48 * 48 + 24) * 4 + 3], 255);
  assert.equal(copy[(48 * 48 + 20) * 4 + 3], 0);
  assert.equal(original[(48 * 48 + 20) * 4 + 3], 255);
  assert(copy.every((v, i) => (i % 4 === 3 ? v <= original[i] : v === original[i])));
  await call("wwl_propose", components(paint, actor), "DUPLICATE_TARGET");
  await call(
    "wwl_propose",
    components({ ...paint, strokes: [{ mode: "erase", center: [-1, 0.5], radius: 0.1 }] }),
    "INVALID_BRUSH",
  );
  const { regions } = await call("wwl_inspect", { scope: "regions" });
  const coast = regions.candidates.find((v) => v.layerId === 9).suggestion;
  assert.deepEqual(Object.keys(coast.strengths), ["water", "clouds", "foliage"]);
  const animated = await call("wwl_propose", components(coast));
  assert.equal((await call("wwl_verify", { draftId: animated.draftId })).status, "pass");
  const background = snapshot(path.join(animated.dir, "project"));
  const pass = background.scene.objects.find((o) => o.id === 9).effects[0].passes[0];
  assert.equal(pass.constantshadervalues.water.user, "wwlwater9");
  const image = decodeMip0(parseTex(background.asset("materials/" + pass.textures[1] + ".tex")));
  assert.deepEqual([...image.rgba.slice(0, 4)], [0, 0, 255, 255]);
  const pin = { ...coast, parallax: { pin: [2], still: [[0.8, 0, 0.2, 1]] } };
  const fixed = await call("wwl_propose", components({ ...coast, disableCamera: [2] }));
  assert.equal(snapshot(path.join(fixed.dir, "project")).scene.general.cameraparallax, false);
  await call("wwl_propose", components({ ...pin, disableCamera: [2] }), "INVALID_PARALLAX");
  const depthDraft = await call("wwl_propose", components(pin));
  const layered = snapshot(path.join(depthDraft.dir, "project"));
  assert.equal(layered.scene.objects.find((o) => o.id === 2).parallaxDepth, "0 0");
  assert.deepEqual(depthDraft.diff[0].directLayers, [9, 2]);
  const planes = {
    size: [96, 54],
    skyline: [
      [0, 28],
      [48, 28],
      [50, 22],
      [52, 28],
      [96, 28],
    ],
    frame: [
      [
        [0, 45],
        [96, 45],
        [96, 54],
        [0, 54],
      ],
    ],
    waterline: 30,
  };
  const stagedCoast = { ...pin, parallax: { ...pin.parallax, planes } };
  const cut = await call("wwl_propose", components(stagedCoast));
  const pkg = snapshot(path.join(cut.dir, "project"));
  const slots = pkg.scene.objects.find((o) => o.id === 9).effects[0].passes[0].textures;
  assert.equal(slots.length, 4);
  const [sky, shore] = slots.slice(2).map((key) => decodeMip0(parseTex(pkg.asset("materials/" + key + ".tex"))));
  const alpha = (plate, x, y) => plate.rgba[4 * (plate.width * y + x) + 3];
  assert.equal(alpha(sky, 20, 47), 255);
  assert.equal(alpha(sky, 40, 16), 0);
  assert.equal(alpha(shore, 30, 24), 0);
  assert.equal(alpha(shore, 50, 25), 255);
  assert.equal((await call("wwl_verify", { draftId: cut.draftId })).status, "pass");
  for (const bad of [
    { waterline: 0 },
    { frame: [[[0, 2]]] },
    { size: [96, 0] },
    {
      skyline: [
        [0, 28],
        [88, 28],
      ],
    },
  ]) {
    await call(
      "wwl_propose",
      components({ ...pin, parallax: { ...pin.parallax, planes: { ...planes, ...bad } } }),
      "INVALID_PLANES",
    );
  }
  assert.equal(
    layered.scene.objects.find((o) => o.id === 9).effects[0].passes[0].constantshadervalues.travel.user,
    "wwldepth",
  );
  await call("wwl_propose", components({ ...pin, parallax: { pin: [] } }), "INVALID_PARALLAX");
  const protectedPin = components(pin);
  protectedPin.proposal.preserve = ["layers[2]"];
  await call("wwl_propose", protectedPin, "PROTECTED_TARGET");
  await call("wwl_propose", components({ ...coast, exclude: [[0, 0, 1, 1]] }), "NO_REGION");
  await call("wwl_propose", components({ ...coast, exclude: [[0, 0.75, 1, 1]] }), "INVALID_EXCLUSION");
  await call("wwl_propose", components({ ...coast, strengths: { water: 3 } }), "INVALID_REGIONS");
  const clock = { op: "addTextLayer", preset: "clock" };
  const textOnly = await call("wwl_propose", components(clock));
  assert.deepEqual(textOnly.changedFiles, ["project.json", "scene.pkg"]);
  assert.equal(snapshot(path.join(textOnly.dir, "project")).scene.objects.length, scene.objects.length + 1);
  const all = await call(
    "wwl_propose",
    components(
      clock,
      { op: "addTextLayer", preset: "date" },
      { op: "addAlbumArt" },
      { op: "addSpectrum" },
      { op: "addNowPlaying" },
      { op: "addPointerTrail" },
      { op: "addParticleLayer", preset: "snow" },
      { op: "addParticleLayer", preset: "dust" },
    ),
  );
  const extended = snapshot(path.join(all.dir, "project"));
  assert.equal(extended.scene.objects.length, scene.objects.length + 10);
  assert.deepEqual(extended.scene.objects.slice(0, scene.objects.length), scene.objects);
  assert.equal(extended.project.general.supportsaudioprocessing, true);
  assert.equal(all.diff.find((d) => d.component.ref === "spectrum").component.enablesAudio, true);
  assert.equal(extended.project.general.properties.showdate.condition, "showclock.value == true");
  assert.equal((await call("wwl_verify", { draftId: all.draftId })).status, "pass");
  await call("wwl_propose", components(clock, clock), "DUPLICATE_TARGET");
  await call("wwl_propose", components({ ...clock, center: [0, 1] }), "UNSAFE_LAYOUT");
  await call("wwl_propose", components({ op: "addSpectrum", bands: 3 }), "INVALID_COMPONENT");
  await call("wwl_propose", components({ op: "addPointerTrail", budget: 801 }), "INVALID_COMPONENT");
  await call("wwl_propose", components({ op: "addAlbumArt", texture: "file:///outside" }), "INVALID_COMPONENT");
  await call("wwl_propose", components({ ...clock, script: "custom" }), "INVALID_COMPONENT");
  await call("wwl_verify", { draftId: "../original" }, "INVALID_ARGS");
  await call("wwl_verify", { ...req, render: true }, "UNSUPPORTED_CHECK");
  const built = await call("wwl_propose", { proposal: combined });
  const wire = pipeline.stages.find(stage => stage.id === "wire");
  assert.deepEqual(built.sha256, wire.sha256);
  assert(wire.bindings.includes("showclock"));
  const pipelineReq = { draftId: built.draftId };
  assert.equal((await call("wwl_verify", pipelineReq)).status, "pass");
  const exported = snapshot((await call("wwl_export", pipelineReq)).dir);
  assert.deepEqual(exported.sha256, built.sha256);
  assert.deepEqual(snapshot(src).sha256, base.sha256);
  fs.appendFileSync(manifest, " ");
  await call("wwl_verify", req, "REVISION_CONFLICT");
  await call("wwl_export", req, "REVISION_CONFLICT");
  fs.writeFileSync(manifest, JSON.stringify(project));
  fs.appendFileSync(created.proposalFile, " ");
  await call("wwl_verify", req, "DRAFT_MISMATCH");
  await call("wwl_inspect", req, "DRAFT_MISMATCH");
  await call("wwl_export", req, "DRAFT_MISMATCH");
  await call("wwl_render", { ...req, viewports: [[1280, 720]] }, "DRAFT_MISMATCH");
  await call("wwl_propose", { proposal }, "DRAFT_MISMATCH");
  console.log("wwl MCP stdio passed (scope, CLI parity, retry, source and draft conflicts)");
} finally {
  await client.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
