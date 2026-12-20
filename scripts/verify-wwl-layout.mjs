// Actual stdio proposal, image-based rejection, re-layout, re-render and export.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { snapshot } from "../tools/wwl/project.mjs";
const local = (p) => fileURLToPath(new URL(p, import.meta.url));
const client = new Client({ name: "layout-test", version: "1" });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-layout-"));
const out = process.env.WWL_LAYOUT_DEMO;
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
        local("../wallpaper-design/agent-motion/project"),
        "--drafts",
        temp,
      ],
    }),
  );
  const { base } = await call("wwl_inspect");
  const viewports = [
    [1280, 720],
    [1280, 800],
    [1920, 810],
  ];
  const guard = { name: "猫头", rect: [805, 353, 295, 195], expect: "unchanged", pixels: 4 };
  const operations = [
    { op: "addTextLayer", preset: "clock", center: [950, 444] },
    { op: "addTextLayer", preset: "date", center: [950, 514] },
    { op: "addAlbumArt" },
    { op: "addNowPlaying" },
    { op: "addSpectrum", bands: 32 },
  ];
  const args = { operations, viewports, avoid: [[560, 344, 230, 154]] };
  for (const [params, code] of [
    [{ ...args, avoid: [[0, 0, 1672, 941]] }, "NO_LAYOUT"],
    [{ ...args, operations: [{ op: "addPointerTrail" }] }, "INVALID_LAYOUT"],
    [{ ...args, avoid: [[0, 0, -1, 10]] }, "INVALID_LAYOUT"],
    [{ ...args, operations: [operations[0], operations[0]] }, "DUPLICATE_TARGET"],
  ])
    await call("wwl_layout", params, code);
  assert.deepEqual(fs.readdirSync(temp), []);
  const original = await call("wwl_propose", { proposal: { schema: "wwl.proposal/0.1", base, operations } });
  const bad = await call("wwl_render", {
    draftId: original.draftId,
    viewports: [viewports[0]],
    sampleComponents: true,
    audit: { regions: [guard] },
  });
  console.log("Before", bad.visual.audit.results);
  assert.equal(bad.visual.audit.results[0].code, "PROTECTED_CHANGE");
  const filesBefore = fs.readdirSync(temp);
  args.avoid.push(...bad.visual.audit.results.filter((r) => r.code === "PROTECTED_CHANGE").map((r) => r.rect));
  const { images, ...layout } = await call("wwl_layout", args);
  assert.deepEqual(fs.readdirSync(temp), filesBefore);
  const [l, t, w, h] = layout.safe;
  const blocked = [...args.avoid, ...layout.obstacles.map((o) => o.rect)];
  for (const { rect } of layout.placed) {
    const [x, y, a, b] = rect;
    assert(x >= l - 0.001 && y >= t - 0.001 && x + a <= l + w + 0.001 && y + b <= t + h + 0.001);
    for (const [u, v, c, d] of blocked)
      assert(Math.max(x - u - c, u - x - a, y - v - d, v - y - b) >= layout.gap - 0.002);
    blocked.push(rect);
  }
  assert.equal(layout.placed.length, 5);
  assert(layout.obstacles.some((o) => o.layerId === 8));
  assert.deepEqual((await call("wwl_layout", args)).proposal, layout.proposal);
  const { draftId, sha256 } = await call("wwl_propose", { proposal: layout.proposal });
  const audit = { regions: [...layout.preview.audit.regions, guard] };
  const { images: shots, ...result } = await call("wwl_render", { draftId, ...layout.preview, audit });
  console.log(
    "After",
    result.visual.audit.results.map((r) => [r.name, r.frame, r.count, r.code]),
  );
  if (out) {
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, "before.png"), bad.images[0]);
    shots.forEach((s, i) => fs.writeFileSync(path.join(out, "after-" + i + ".png"), s));
    fs.writeFileSync(
      path.join(out, "report.json"),
      JSON.stringify({ args, layout, before: bad.visual.audit, after: result }, null, 2) + "\n",
    );
  }
  assert.equal(result.status, "pass");
  assert.equal(result.visual.sceneScripts, false);
  assert.equal(result.visual.simulatedLayers.length, 7);
  assert.equal(shots.length, viewports.length);
  const exported = await call("wwl_export", { draftId });
  const saved = snapshot(exported.dir);
  assert.deepEqual(saved.sha256, sha256);
  assert(saved.scene.objects.find((o) => o.name === "Local time").text.script.includes("Date"));
  assert(!JSON.stringify(saved.scene).includes("Tidepool"));
  assert(!saved.scene.general.cameraparallax);
  assert.deepEqual((await call("wwl_inspect")).base, base);
  if (out) {
    fs.cpSync(exported.dir, path.join(out, "project"), { recursive: true });
    fs.writeFileSync(path.join(out, "proposal.json"), JSON.stringify(layout.proposal, null, 2) + "\n");
  }
  console.log("MCP layout and native export passed", sha256);
} finally {
  await client.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
