import { decode } from "fast-png";
// Test the atmosphere planner through the stdio transport.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { snapshot } from "../tools/wwl/project.mjs";
const local = (p) => fileURLToPath(new URL(p, import.meta.url));
const client = new Client({ name: "effects-test", version: "1" });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-fx-"));
const out = process.env.WWL_FX_DEMO;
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
        local("../wallpaper-design/agent-layout/project"),
        "--drafts",
        temp,
      ],
    }),
  );
  const { base } = await call("wwl_inspect");
  const args = { audio: true, avoid: [[560, 344, 230, 154]] };
  await call("wwl_effects", { layerId: 8 }, "SELECT_BACKGROUND");
  await call("wwl_effects", { profile: "fast" }, "INVALID_ATMOSPHERE");
  await call("wwl_effects", { avoid: [[0, 0, 1672, 941]] }, "NO_REGION");
  await call("wwl_effects", { avoid: [[0, -1, 20, 20]] }, "INVALID_EXCLUSION");
  const { images, ...plan } = await call("wwl_effects", args);
  assert.deepEqual(fs.readdirSync(temp), []);
  assert.deepEqual(plan.proposal, (await call("wwl_effects", args)).proposal);
  assert(plan.protectedLayers.includes(8));
  assert.deepEqual(Object.keys(plan.regions.constants), ["shine", "dust", "blur", "beat"]);
  const { draftId, sha256 } = await call("wwl_propose", { proposal: plan.proposal });
  const audit = {
    regions: [
      { name: "猫头", rect: [805, 353, 295, 195], expect: "unchanged", pixels: 4 },
      { name: "水光", rect: [90, 514, 76, 135], expect: "changed", pixels: 12 },
      { name: "云层", rect: [815, 152, 300, 141], expect: "changed", pixels: 12 },
    ],
  };
  const { images: shots, ...result } = await call("wwl_render", { draftId, ...plan.preview, audit });
  console.log(
    result.visual.audit.results.map((r) => [r.name, r.frame, r.count, r.code]),
    result.visual.frames[0].issues,
  );
  assert.equal(result.status, "pass");
  await call("wwl_render", { draftId, viewports: [[1280, 720]], audioInputs: [] }, "INVALID_ARGS");
  const sounds = await call("wwl_render", {
    draftId,
    viewports: Array(3).fill([1280, 720]),
    times: [0, 0, 0],
    audioInputs: ["quiet", "low", "high"],
  });
  const [quiet, low, high] = sounds.images.map((p) => decode(p));
  function changed(pic) {
    let count = 0;
    for (let y = 396; y < 493; y++)
      for (let x = 75; x < 120; x++) {
        const i = (y * 1280 + x) * quiet.channels;
        if (Math.abs(pic.data[i] - quiet.data[i]) > 3) count++;
      }
    return count;
  }
  const response = { low: changed(low), high: changed(high) };
  console.log("Audio response", response);
  assert(response.low > 20 && response.high === 0);
  const exported = await call("wwl_export", { draftId });
  const saved = snapshot(exported.dir);
  assert.deepEqual(saved.sha256, sha256);
  assert.equal(saved.scene.objects[0].effects.length, 2);
  assert.equal(saved.project.general.properties.wwlwater1.value, 0.62);
  assert(!saved.scene.general.cameraparallax);
  assert.deepEqual((await call("wwl_inspect")).base, base);
  if (out) {
    fs.mkdirSync(out);
    fs.cpSync(exported.dir, path.join(out, "project"), { recursive: true });
    fs.writeFileSync(path.join(out, "proposal.json"), JSON.stringify(plan.proposal, null, 2) + "\n");
    fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({ args, plan, result, response }, null, 2) + "\n");
    shots.forEach((s, i) => fs.writeFileSync(path.join(out, "frame-" + i + ".png"), s));
  }
  console.log("Atmosphere verified", sha256);
} finally {
  await client.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
