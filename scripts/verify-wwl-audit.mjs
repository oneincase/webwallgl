// Exercise the public MCP protocol with actual animation and layout regressions.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const local = (p) => fileURLToPath(new URL(p, import.meta.url));
const client = new Client({ name: "wwl-audit-test", version: "1" });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-audit-"));
const output = process.env.WWL_AUDIT_DEMO;
const records = [];
async function render(id, args) {
  const response = await client.callTool({ name: "wwl_render", arguments: args }, undefined, { timeout: 180000 });
  const result = response.structuredContent;
  assert(result.visual?.audit, JSON.stringify(result).slice(0, 400));
  assert.equal(result.visual.sceneScripts, false);
  assert.equal(!!response.isError, result.status === "fail");
  assert.equal(response.content.length, args.viewports.length + 1);
  const { results } = result.visual.audit;
  console.log(
    id,
    result.status,
    results
      .filter((r) => r.status === "fail" || r.count > 0)
      .map((r) => [r.frame, r.name ?? r.edge, r.code ?? r.expect, r.count ?? r.clipped]),
  );
  if (output) {
    const files = response.content.slice(1).map((item, i) => {
      const file = id + "-" + i + ".png";
      fs.writeFileSync(path.join(temp, file), Buffer.from(item.data, "base64"));
      return file;
    });
    records.push({ id, args, result, files });
  }
  return result;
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
        path.join(temp, "drafts"),
      ],
    }),
  );
  const tail = [1300, 720, 180, 183];
  const layout = {
    viewports: [
      [1280, 720],
      [1280, 800],
      [1920, 810],
    ],
    waitMs: 100,
    audit: { edges: true, regions: [{ name: "猫尾", rect: tail, expect: "visible" }] },
  };
  const before = await render("layout", layout);
  const failures = before.visual.audit.results.filter((r) => r.status === "fail");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].frame, 2);
  assert.equal(failures[0].code, "REGION_CLIPPED");
  assert(failures[0].clipped[3] > 50);
  const retry = await render("retry", {
    ...layout,
    viewports: failures.map((f) => layout.viewports[f.frame]),
    fit: "contain",
  });
  assert.equal(retry.status, "pass");
  const sequence = {
    viewports: Array(4).fill([1280, 720]),
    times: [0, 2, 3.6, 6],
    waitMs: 100,
    audit: {
      threshold: 5,
      regions: [
        { name: "猫尾摆动", rect: tail, expect: "motion", pixels: 500 },
        { name: "猫尾复位", rect: tail, expect: "loop", pixels: 10 },
        { name: "木廊", rect: [790, 730, 360, 65], expect: "fixed" },
        { name: "风铃纸签", rect: [1100, 185, 225, 150], expect: "motion", pixels: 100 },
      ],
    },
  };
  const motion = await render("motion", sequence);
  assert.equal(motion.status, "pass");
  const negative = await render("negative", {
    ...sequence,
    viewports: sequence.viewports.slice(0, 2),
    times: [0, 2],
    audit: {
      regions: [
        { name: "反例：猫尾静止", rect: tail, expect: "fixed" },
        { name: "反例：木廊移动", rect: [790, 730, 360, 65], expect: "motion" },
        { name: "反例：两秒复位", rect: tail, expect: "loop" },
      ],
    },
  });
  assert.deepEqual(
    negative.visual.audit.results.map((r) => r.code),
    ["REGION_DRIFT", "NO_VISIBLE_CHANGE", "LOOP_MISMATCH"],
  );
  if (output) {
    fs.mkdirSync(output);
    for (const f of records.flatMap((r) => r.files)) fs.copyFileSync(path.join(temp, f), path.join(output, f));
    fs.writeFileSync(path.join(output, "checks.json"), JSON.stringify(records, null, 2) + "\n");
  }
} finally {
  await client.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
