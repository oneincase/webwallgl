import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { snapshot } from "../tools/wwl/project.mjs";
import { measureTreatment, recommend } from "../tools/wwl/recommend.mjs";
const local = (p) => fileURLToPath(new URL(p, import.meta.url));
const out = process.env.WWL_RECOMMEND_DEMO;
if (out) fs.mkdirSync(out);
const pixel = (n) => ({ channels: 3, data: [n, 0, 0] });
const m = measureTreatment([pixel(55), pixel(85)], [pixel(5), pixel(35)], [1], 1, true);
assert.equal(m.motion, 0);
assert(m.issues.includes("PROTECTED_CHANGE"));
assert.equal(m.score, null);
for (const [style, folder, avoid] of [
  ["neon", "agent-graph/original", [[882, 302, 156, 88]]],
  ["coast", "agent-layout/project", [[560, 344, 230, 154]]],
]) {
  const root = local("../wallpaper-design/" + folder);
  const client = new Client({ name: "recommend-test", version: "1" });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-rank-"));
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
        args: [local("../tools/wwl/mcp.mjs"), "--project", root, "--drafts", temp],
      }),
    );
    const args = { audio: true, avoid };
    await call("wwl_recommend", { maxPasses: 0 }, "INVALID_ARGS");
    await call("wwl_recommend", { render: 1 }, "INVALID_ARGS");
    await call("wwl_recommend", { avoid: [[0, 0, -1, 6]] }, "INVALID_EXCLUSION");
    const light = await call("wwl_recommend", { ...args, maxPasses: 1 });
    assert.equal(light.recommended, null);
    assert(light.choices.every((c) => c.passes === 1 && !c.metrics));
    await call("wwl_recommend", { includeControls: true }, "INVALID_ARGS");
    const src = snapshot(root);
    await assert.rejects(
      recommend(src, args, () => ({ ...src, sha256: {} })),
      { code: "REVISION_CONFLICT" },
    );
    const planned = await call("wwl_recommend", args);
    assert.equal(planned.analysis.style, style);
    assert.equal(planned.choices.length, 3);
    const { images, ...r } = await call("wwl_recommend", { ...args, render: true, includeControls: true });
    assert.deepEqual(fs.readdirSync(temp), []);
    assert.deepEqual(
      planned.choices.map((c) => c.proposal),
      r.choices.map((c) => c.proposal),
    );
    console.log(
      style,
      r.recommended,
      r.choices.map((c) => [c.id, c.metrics]),
    );
    assert.equal(images.length, 6);
    assert(r.choices.every((c) => c.controlIndex === c.imageIndex + 1 && c.metrics.leaks === 0));
    assert(r.test.protectedPixels > 0);
    assert(r.recommended && r.recommended === r.ranking[0]);
    const winner = r.choices.find((c) => c.id === r.recommended);
    assert.equal(winner.metrics.leaks, 0);
    assert.equal(winner.metrics.score, Math.max(...r.choices.map((c) => c.metrics.score ?? -1)));
    const { draftId, sha256 } = await call("wwl_propose", { proposal: winner.proposal });
    const exported = await call("wwl_export", { draftId });
    assert.deepEqual(snapshot(exported.dir).sha256, sha256);
    assert.deepEqual((await call("wwl_inspect")).base, r.base);
    if (out) {
      const dir = path.join(out, style);
      fs.mkdirSync(dir);
      fs.cpSync(exported.dir, path.join(dir, "project"), { recursive: true });
      fs.writeFileSync(path.join(dir, "proposal.json"), JSON.stringify(winner.proposal, null, 2) + "\n");
      fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(r, null, 2) + "\n");
      for (const c of r.choices) {
        fs.writeFileSync(path.join(dir, c.id + ".png"), images[c.imageIndex]);
        fs.writeFileSync(path.join(dir, c.id + "-off.png"), images[c.controlIndex]);
      }
    }
  } finally {
    await client.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
