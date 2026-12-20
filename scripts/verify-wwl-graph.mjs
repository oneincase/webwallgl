import { isolateNodes } from "./lib/wwl-graph-proof.mjs";
import { previewScene } from "../tools/wwl/render.mjs";
import { decode } from "fast-png";
// Test the effect chain through the stdio transport.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { snapshot } from "../tools/wwl/project.mjs";
const local = (p) => fileURLToPath(new URL(p, import.meta.url));
const client = new Client({ name: "graph-test", version: "1" });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-fx-"));
const out = process.env.WWL_GRAPH_DEMO;
async function call(name, args = {}, error) {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 150000 });
  if (error) assert.equal(r.structuredContent.code, error);
  else if (r.isError && !r.structuredContent.visual) throw Error(r.content[0].text);
  return { ...r.structuredContent, images: r.content.slice(1).map((c) => Buffer.from(c.data, "base64")) };
}
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        local("../tools/wwl/mcp.mjs"),
        "--project",
        local("../wallpaper-design/agent-graph/original"),
        "--drafts",
        temp,
      ],
    }),
  );
  const { base } = await call("wwl_inspect");
  const args = {
    audio: true,
    avoid: [[882, 302, 156, 88]],
    nodes: [
      { kind: "rays", area: [0.12, 0, 0.76, 0.73], strength: 0.54 },
      { kind: "smoke", area: [0, 0.47, 1, 0.25], mask: "shadows", strength: 0.24 },
      { kind: "fire", area: [0.12, 0.54, 0.12, 0.12], strength: 0.51 },
      { kind: "energy", area: [0, 0.625, 1, 0.375], strength: 0.82 },
      { kind: "rain", strength: 0.58 },
      { kind: "bloom", strength: 0.51, mask: "shadows" },
    ],
  };
  for (const [nodes, code] of [
    [[], "INVALID_GRAPH"],
    [Array(7).fill({ kind: "rain" }), "INVALID_GRAPH"],
    [[{ kind: "raw" }], "INVALID_NODE"],
    [[{ kind: "fire", area: [0, 0, 1, 2] }], "INVALID_NODE"],
    [[{ kind: "bloom", script: "x" }], "INVALID_NODE"],
    [[{ kind: "fire", area: [0.47, 0.3, 0.05, 0.04] }], "EMPTY_NODE"],
  ])
    await call("wwl_effects", { ...args, nodes }, code);
  const { images, ...plan } = await call("wwl_effects", args);
  assert.deepEqual(fs.readdirSync(temp), []);
  assert.deepEqual(
    plan.regions.passes.map((n) => n.channel),
    [..."rgbarg"],
  );
  assert.deepEqual((await call("wwl_effects", args)).proposal, plan.proposal);
  const { draftId, sha256 } = await call("wwl_propose", { proposal: plan.proposal });
  const audit = {
    regions: [
      { name: "太阳中央", rect: [882, 302, 156, 88], expect: "unchanged", pixels: 10 },
      { name: "光轨", rect: [480, 740, 960, 272], expect: "motion", pixels: 120 },
      { name: "楼顶", rect: [248, 572, 190, 110], expect: "motion", pixels: 20 },
      { name: "光束", rect: [620, 110, 580, 170], expect: "changed", pixels: 60 },
    ],
  };
  const { images: shots, ...result } = await call("wwl_render", { draftId, ...plan.preview, audit });
  console.log(
    result.visual.frames[0].issues,
    result.visual.audit.results.map((r) => [r.name, r.frame, r.count, r.code]),
  );
  assert.equal(result.status, "pass");
  const sound = await call("wwl_render", {
    draftId,
    viewports: Array(3).fill([960, 540]),
    times: [0, 0, 0],
    audioInputs: ["quiet", "low", "high"],
  });
  const [quiet, low, high] = sound.images.map((p) => decode(p));
  const diff = (p) => p.data.reduce((n, v, i) => n + (Math.abs(v - quiet.data[i]) > 5), 0);
  const response = { low: diff(low), high: diff(high) };
  console.log(response);
  assert(response.low > 100 && response.high === 0);
  const exported = await call("wwl_export", { draftId });
  const saved = snapshot(exported.dir);
  assert.deepEqual(saved.sha256, sha256);
  assert.equal(saved.scene.objects[0].effects.length, 6);
  assert.equal(saved.pkg.entries.filter((f) => f.name.includes("_mask") && f.name.endsWith(".tex")).length, 2);
  assert(!saved.scene.general.cameraparallax);
  assert.deepEqual((await call("wwl_inspect")).base, base);
  // Match the complete rendering path to distinguish FBO resampling from a pass leaking into a protected region.
  const off = structuredClone(saved.project);
  for (const p of Object.values(off.general.properties)) p.value = 0;
  const control = await previewScene({ ...saved, project: off }, { ...plan.preview, waitMs: 400, fit: "cover" });
  const protectedPixels = shots.map((shot, i) => {
    const on = decode(shot),
      idle = decode(control.images[i]);
    const [x, y, w, h] = result.visual.audit.results.find((r) => r.frame === i && r.name === "太阳中央").box;
    let count = 0;
    for (let j = y; j < y + h; j++)
      for (let k = x; k < x + w; k++) {
        const l = (j * on.width + k) * on.channels;
        if ([0, 1, 2].some((c) => on.data[l + c] !== idle.data[l + c])) count++;
      }
    return count;
  });
  console.log("Matched path changes", protectedPixels);
  assert.deepEqual(protectedPixels, [0, 0, 0, 0]);
  const singles = new Map();
  const isolated = await isolateNodes(
    saved,
    control.images[0],
    out ? (key, image) => singles.set(key, image) : undefined,
  );
  if (out) {
    fs.mkdirSync(out);
    for (const [key, image] of singles) fs.writeFileSync(path.join(out, key + ".png"), image);
    fs.writeFileSync(path.join(out, "off.png"), control.images[0]);
    fs.cpSync(exported.dir, path.join(out, "project"), { recursive: true });
    fs.writeFileSync(path.join(out, "proposal.json"), JSON.stringify(plan.proposal, null, 2) + "\n");
    fs.writeFileSync(
      path.join(out, "report.json"),
      JSON.stringify({ args, plan, result, response, protectedPixels, isolated }, null, 2) + "\n",
    );
    shots.forEach((s, i) => fs.writeFileSync(path.join(out, "frame-" + i + ".png"), s));
  }
  console.log("Shader chain passed", sha256);
} finally {
  await client.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
