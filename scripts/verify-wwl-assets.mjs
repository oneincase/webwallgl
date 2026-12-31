// Exercise actual stdio calls; --coast also runs Vision and a WebGL preview.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { encode } from "fast-png";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { coastPixels } from "./lib/wwl-region-fixture.mjs";
import { snapshot } from "../tools/wwl/project.mjs";

const demo = process.argv.includes("--coast");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-assets-"));
const assets = path.join(temp, "inputs"),
  drafts = path.join(temp, "drafts");
const client = new Client({ name: "wwl-assets-test", version: "1" });
const local = (p) => fileURLToPath(new URL(p, import.meta.url));
async function call(name, args = {}, error) {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 150000 });
  assert.equal(!!r.isError, !!error, r.content[0].text.slice(0, 500));
  if (error) assert.equal(r.structuredContent.code, error);
  return { ...r.structuredContent, images: r.content.slice(1).map((x) => Buffer.from(x.data, "base64")) };
}
try {
  fs.mkdirSync(assets);
  const art = path.join(assets, "art.png");
  if (demo) fs.copyFileSync(local("../wallpaper-design/agent-p4/flat/art/input.png"), art);
  else {
    const { width, height, rgba } = coastPixels();
    fs.writeFileSync(art, encode({ width, height, data: rgba, channels: 4, depth: 8 }));
    const data = new Uint8Array(width * height);
    for (let y = 19; y < 30; y++) for (let x = 14; x < 77; x++) if (x < 29 || x > 63) data[y * width + x] = 255;
    fs.writeFileSync(path.join(assets, "mask.png"), encode({ width, height, data, channels: 1, depth: 8 }));
    fs.writeFileSync(
      path.join(assets, "layout.json"),
      JSON.stringify({ schema: "wwl.art/1", layers: [{ file: "art.png" }] }),
    );
    fs.symlinkSync(art, path.join(assets, "link.png"));
  }
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [local("../tools/wwl/mcp.mjs"), "--assets", assets, "--drafts", drafts],
    }),
  );
  assert.equal((await client.listTools()).tools.length, 12);
  const list = await call("wwl_assets");
  assert(list.files.includes("art.png") && !list.files.includes("link.png"));
  await call("wwl_inspect", {}, "UNKNOWN_PROJECT");
  await call("wwl_init", { input: "../art.png" }, "INVALID_ASSET");
  await call("wwl_init", { input: "link.png" }, "INVALID_ASSET");
  await call("wwl_decompose", { input: "art.png", mask: "../mask.png" }, "INVALID_ASSET");
  await call("wwl_decompose", { input: "art.png", psd: 1 }, "INVALID_ARGS");
  await call("wwl_decompose", { input: "art.png", out: "elsewhere" }, "INVALID_ARGS");
  assert.deepEqual(fs.readdirSync(drafts), []);
  for (const bad of [
    { hairNet: true },
    { hairNet: true, hybrid: true, hairInstances: true },
    { hairNet: {}, hybrid: true },
  ])
    await call("wwl_decompose", { input: "art.png", ...bad }, "INVALID_PARTS");
  await call("wwl_decompose", { input: "art.png", hairInstances: true }, "INVALID_PARTS");
  for (const conflict of [
    { autoParts: true },
    { seeThrough: true },
    { parallax: true },
    { mask: "mask.png" },
    { hybrid: { checkpoint: "." } },
  ])
    await call("wwl_decompose", { input: "art.png", hybrid: true, ...conflict }, "INVALID_PARTS");
  await call("wwl_decompose", { input: "art.png", seeThrough: true, autoParts: true }, "INVALID_PARTS");
  await call("wwl_decompose", { input: "art.png", seeThrough: true, parallax: true }, "INVALID_PARTS");
  await call("wwl_decompose", { input: "art.png", seeThrough: true, mask: "mask.png" }, "INVALID_PARTS");
  const split = await call("wwl_decompose", {
    input: "art.png",
    title: "海风打了个盹",
    ...(demo ? {} : { mask: "mask.png", plate: "art.png", separate: true }),
  });
  assert.equal(split.analysis.depth.method, "static");
  assert.equal(split.analysis.mask, demo ? "vision-all-instances" : "supplied");
  assert(split.analysis.maxError <= 1);
  assert.equal(fs.readFileSync(split.artifacts.psd).toString("ascii", 0, 4), "8BPS");
  assert.deepEqual(split.images[0], fs.readFileSync(split.artifacts.mask));
  assert.equal(split.artifacts.layers.length, demo ? 2 : 3);
  const { projectId, draftId } = split;
  assert(draftId);
  const request = { projectId, draftId };
  const inspect = await call("wwl_inspect", { projectId });
  assert.deepEqual(inspect.base, split.base);
  const original = await call("wwl_export", { projectId });
  assert.deepEqual(original.sha256, split.base.sha256);
  const proposal = JSON.parse(fs.readFileSync(split.proposalFile));
  assert.equal((await call("wwl_propose", { projectId, proposal })).reused, true);
  assert.equal((await call("wwl_verify", request)).structure, "pass");
  assert.deepEqual((await call("wwl_inspect", request)).base.sha256, split.draftSha256);
  const exp = await call("wwl_export", request);
  assert.deepEqual(snapshot(exp.dir).sha256, split.draftSha256);
  assert(!snapshot(exp.dir).project.general.properties.wwldepth);
  if (demo) {
    const result = await call("wwl_render", {
      ...request,
      viewports: [
        [1280, 720],
        [1280, 800],
      ],
    });
    assert.equal(result.images.length, 2);
    console.log(
      "Vision and preview",
      split.analysis.mask,
      split.analysis.maxError,
      split.analysis.coverage,
      result.visual.frames,
    );
    const dest = process.env.WWL_ART_DEMO;
    if (dest) {
      fs.mkdirSync(dest);
      fs.cpSync(path.dirname(split.artifacts.layout), path.join(dest, "art"), { recursive: true });
      fs.cpSync(exp.dir, path.join(dest, "project"), { recursive: true });
      fs.copyFileSync(path.join(split.analysis.root, "analysis.json"), path.join(dest, "analysis.json"));
      for (const [i, data] of result.images.entries())
        fs.writeFileSync(path.join(dest, "preview-" + (i ? 800 : 720) + ".png"), data);
    }
  } else {
    const { width, height } = coastPixels();
    const parts = ["body", "head", "left", "right"].map((name, i) => {
      const data = new Uint8Array(width * height);
      for (let y = 12 + i * 3; y < 32 + i * 3; y++)
        for (let x = 15 + i * 5; x < 40 + i * 5; x++) data[y * width + x] = x === 15 + i * 5 ? 96 : 255;
      const mask = name + ".png";
      fs.writeFileSync(path.join(assets, mask), encode({ width, height, channels: 1, depth: 8, data }));
      return { name, mask, under: "art.png", travel: 3 };
    });
    const splitParts = await call("wwl_decompose", { input: "art.png", parts });
    fs.copyFileSync(splitParts.artifacts.psd, path.join(assets, "parts.psd"));
    const imported = await call("wwl_init", { input: "parts.psd" });
    assert.deepEqual(
      imported.analysis.layers.map((l) => l.name),
      ["背景", "body", "head", "left", "right"],
    );
    const partJob = { projectId: splitParts.projectId };
    assert.equal(splitParts.analysis.maxError, 0);
    assert.equal(splitParts.analysis.parts.length, 4);
    assert(splitParts.analysis.parts.every((p) => p.exposedPixels > 0 && p.exposedPixels < 500));
    const partOp = {
      op: "rigCharacter",
      parts: { body: 2, head: 3 },
      follow: [
        { layerId: 4, parentId: 3, anchor: [0.3, 0.2], swing: 5 },
        { layerId: 5, parentId: 4, anchor: [0.7, 0.2], lag: 0.1, swing: -2 },
      ],
    };
    const proposal = { schema: "wwl.proposal/0.1", base: splitParts.base, operations: [partOp] };
    const bound = await call("wwl_propose", { ...partJob, proposal });
    const boundJob = { ...partJob, draftId: bound.draftId };
    const structure = await call("wwl_inspect", { ...boundJob, scope: "parts" });
    assert.equal(structure.parts.models.length, 4);
    for (const m of structure.parts.models) assert.equal(m.bones[4].parent, 3);
    assert.equal((await call("wwl_verify", boundJob)).structure, "pass");
    await call(
      "wwl_propose",
      { ...partJob, proposal: { ...proposal, operations: [{ ...partOp, follow: partOp.follow.toReversed() }] } },
      "INVALID_CHARACTER",
    );
    await call(
      "wwl_decompose",
      { input: "art.png", parts: [{ name: "x", mask: "mask.png", under: "../art.png" }] },
      "INVALID_ASSET",
    );
    const locked = await call("wwl_decompose", { input: "art.png", parts: parts.map(({ under, ...p }) => p) });
    assert(locked.analysis.parts.every((p) => p.motion === "blocked"));
    await call(
      "wwl_propose",
      { projectId: locked.projectId, proposal: { ...proposal, base: locked.base } },
      "PROTECTED_TARGET",
    );
    const manual = await call("wwl_decompose", { input: "art.png", mask: "mask.png", psd: false, parallax: true });
    assert.equal(manual.artifacts.psd, undefined);
    assert.equal(manual.analysis.depth.method, "background-travel");
    assert(!fs.existsSync(path.join(manual.analysis.root, "art", "layers.psd")));
    fs.writeFileSync(
      path.join(assets, "invalid.json"),
      JSON.stringify({ schema: "wwl.art/1", layers: [{ file: "../art.png" }] }),
    );
    await call("wwl_init", { input: "invalid.json" }, "INVALID_ASSET");
    for (const input of ["art.png", "layout.json"]) {
      const fresh = await call("wwl_init", { input });
      assert.notEqual(fresh.projectId, projectId);
      const analysis = await call("wwl_pipeline", { projectId: fresh.projectId, mode: "analyze" });
      assert.deepEqual(analysis.sourceBase, fresh.base.sha256);
      assert.equal((await call("wwl_export", { projectId: fresh.projectId })).structure, "pass");
      const edited = await call("wwl_propose", {
        projectId: fresh.projectId,
        proposal: {
          schema: "wwl.proposal/0.1",
          base: fresh.base,
          operations: [{ op: "addTextLayer", preset: "clock" }],
        },
      });
      assert.equal(
        (await call("wwl_verify", { projectId: fresh.projectId, draftId: edited.draftId })).structure,
        "pass",
      );
    }
    await call("wwl_inspect", { projectId: "../../file" }, "UNKNOWN_PROJECT");
    fs.appendFileSync(path.join(split.root, "project.json"), " ");
    await call("wwl_export", request, "REVISION_CONFLICT");
  }
  console.log("MCP assets passed");
} finally {
  await client.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
