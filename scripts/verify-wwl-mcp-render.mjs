// Optional GPU integration test using the pinned character fixture.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const local = (p) => fileURLToPath(new URL(p, import.meta.url));
const drafts = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-render-"));
for (const [base, proposalPath, index] of [
  ["agent-p32/original", "agent-p32/character", 3],
  ["agent-p32/character/project", "agent-p4/character", 1],
  ["agent-p4/flat/original", "agent-p4/flat/draft", 0],
]) {
  const client = new Client({ name: "render-test", version: "1" });
  async function invoke(name, args) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180000 });
    assert(!result.isError, result.content[0].text.slice(0, 500));
    return result;
  }
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [local("../tools/wwl/mcp.mjs"), "--project", local("../wallpaper-design/" + base), "--drafts", drafts],
      }),
    );
    const proposal = JSON.parse(fs.readFileSync(local("../wallpaper-design/" + proposalPath + "/proposal.json")));
    const { draftId } = (await invoke("wwl_propose", { proposal })).structuredContent;
    const { structuredContent: result, content } = await invoke("wwl_render", { draftId, frameIndex: index });
    if (index !== 3) {
      assert.equal(result.status, "unverified");
      const data = Buffer.from(content[1].data, "base64");
      assert.equal(data.readUInt32BE(16), 1280);
      assert.equal(data.readUInt32BE(20), index ? 800 : 720);
      assert(data.length > 100000);
      const exp = (await invoke("wwl_export", { draftId })).structuredContent;
      assert.equal(exp.structure, "pass");
      console.log("P4 preview and export passed", proposalPath, result.frame);
      continue;
    }
    assert.equal(result.status, "pass");
    assert.equal(content[1].mimeType, "image/png");
    assert.deepEqual(result.frame, result.visual.frames[3]);
    assert.deepEqual(
      Buffer.from(content[1].data, "base64"),
      fs.readFileSync(path.join(result.visual.dir, result.frame.file)),
    );
    console.log("MCP PNG round trip passed", result.frame.file, result.visual.frames.length);
  } finally {
    await client.close();
  }
}
fs.rmSync(drafts, { recursive: true, force: true });
