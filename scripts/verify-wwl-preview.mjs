// A fresh, unregistered Scene with a script that would hide its only layer.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode } from "fast-png";
import { writePkg } from "../renderer/vendor/we-scene/pkg/container.js";
import { coastAssets } from "./lib/wwl-region-fixture.mjs";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-generic-"));
const client = new Client({ name: "generic-preview", version: "1" });
const project = path.join(root, "source");
const invoke = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
  assert(!r.isError, r.content[0].text.slice(0, 500));
  assert.deepEqual(r.structuredContent, JSON.parse(r.content[0].text));
  return r;
};
try {
  fs.mkdirSync(project);
  fs.writeFileSync(
    path.join(project, "project.json"),
    JSON.stringify({
      type: "scene",
      file: "scene.json",
      title: "Coast",
      general: { properties: { show: { type: "bool", value: true } } },
    }),
  );
  const scene = {
    general: { orthogonalprojection: { width: 960, height: 540 }, clearcolor: "0 0 0" },
    objects: [
      {
        id: 1,
        name: "Coast",
        image: "models/coast.json",
        origin: "480 270 0",
        visible: { user: "show", value: true },
        alpha: { value: 1, script: "export function update(){ return 0; }" },
      },
    ],
  };
  fs.writeFileSync(
    path.join(project, "scene.pkg"),
    writePkg([...coastAssets(960, 540), { name: "scene.json", data: Buffer.from(JSON.stringify(scene)) }]),
  );
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(new URL("../tools/wwl/mcp.mjs", import.meta.url)),
        "--project",
        project,
        "--drafts",
        path.join(root, "drafts"),
      ],
    }),
  );
  const { base } = (await invoke("wwl_inspect")).structuredContent;
  const viewports = [
    [1280, 720],
    [1280, 800],
    [480, 720],
  ];
  const { structuredContent: r, content } = await invoke("wwl_render", { viewports, fit: "contain", waitMs: 200 });
  assert.equal(r.visual.sceneScripts, false);
  assert.deepEqual(r.framing.commonRect, [0, 0, 960, 540]);
  assert(r.framing.windows[2].offY < 0);
  assert.equal(r.status, "unverified");
  assert.deepEqual(r.sha256, base.sha256);
  assert.equal(content.length, 4);
  for (const [i, [w, h]] of viewports.entries()) {
    const frame = r.visual.frames[i];
    assert.equal(frame.skippedScripts, 1, JSON.stringify(frame));
    assert.equal(content[i + 1].mimeType, "image/png");
    const img = decode(Buffer.from(content[i + 1].data, "base64"));
    assert.deepEqual([img.width, img.height], [w, h]);
    const blue = (y) => img.data[(y * w + w / 2) * img.channels + 2];
    assert(blue(h / 2) > 160);
    assert.equal(blue(4) > 150, i === 0);
  }
  const proposal = {
    schema: "wwl.proposal/0.1",
    base,
    operations: [{ op: "setParameterDefault", path: "parameters[show].default", expected: true, value: false }],
  };
  const draft = (await invoke("wwl_propose", { proposal })).structuredContent;
  const result = await invoke("wwl_render", { draftId: draft.draftId, viewports: [[640, 400]], waitMs: 150 });
  assert.deepEqual(result.structuredContent.sha256, draft.sha256);
  assert.deepEqual(result.structuredContent.framing.commonRect.map(Math.round), [48, 0, 864, 540]);
  const img = decode(Buffer.from(result.content[1].data, "base64"));
  assert(img.data[(180 * 640 + 320) * img.channels + 2] < 10);
  assert.deepEqual((await invoke("wwl_inspect")).structuredContent.base, base);
  const region = { name: "shore", rect: [200, 100, 400, 300] };
  const targets = { viewports: [[640, 400]], waitMs: 80 };
  const audit = {
    edges: true,
    regions: [
      { ...region, expect: "unchanged" },
      { ...region, name: "missing", expect: "changed", pixels: 100 },
      { name: "corner", rect: [0, 0, 60, 60], expect: "visible" },
    ],
  };
  const bad = await client.callTool(
    { name: "wwl_render", arguments: { ...targets, draftId: draft.draftId, audit } },
    undefined,
    { timeout: 120000 },
  );
  const report = bad.structuredContent.visual?.audit;
  assert(report, JSON.stringify(bad.structuredContent));
  assert(bad.isError && report.status === "fail");
  assert.equal(report.results.filter((x) => x.code === "CLEAR_EDGE").length, 4);
  assert(report.results.some((x) => x.code === "PROTECTED_CHANGE" && x.bounds.length === 4));
  assert(report.results.some((x) => x.name === "missing" && x.status === "pass"));
  assert(report.results.some((x) => x.code === "REGION_CLIPPED" && x.clipped[0] === 36));
  const good = await invoke("wwl_render", {
    ...targets,
    fit: "contain",
    audit: { edges: true, regions: [{ ...region, expect: "visible" }] },
  });
  assert.equal(good.structuredContent.visual.audit.status, "pass");
  // Re-submit a misplaced tint using the intended region centre, keeping the same source.
  const target = [670, 170, 150, 160];
  const checks = {
    regions: [
      { ...region, expect: "unchanged" },
      { name: "tint", rect: target, expect: "changed", pixels: 200 },
    ],
  };
  const paint = async (point) => {
    const op = {
      op: "attachMaskedEffect",
      layerId: 1,
      expectedEffects: 0,
      effect: "tint",
      strength: 0.9,
      color: [1, 0, 0],
      radius: 0.1,
      feather: 0.45,
      points: [point],
    };
    const { draftId } = (await invoke("wwl_propose", { proposal: { ...proposal, operations: [op] } }))
      .structuredContent;
    const response = await client.callTool(
      { name: "wwl_render", arguments: { ...targets, draftId, audit: checks } },
      undefined,
      { timeout: 120000 },
    );
    assert(response.structuredContent.visual?.audit, response.content[0].text.slice(0, 400));
    return response.structuredContent.visual.audit;
  };
  const first = await paint([0.43, 0.5]);
  assert.deepEqual(
    first.results.map((r) => r.code),
    ["PROTECTED_CHANGE", "NO_VISIBLE_CHANGE"],
  );
  const [x, y, w, h] = first.results.find((r) => r.code === "NO_VISIBLE_CHANGE").rect;
  const corrected = await paint([(x + w / 2) / 960, (y + h / 2) / 540]);
  assert.equal(corrected.status, "pass", JSON.stringify(corrected));
  assert.deepEqual((await invoke("wwl_inspect")).structuredContent.base, base);
  console.log(
    "Tint moved from protected region to target and rechecked",
    corrected.results.map((r) => r.count),
  );
  console.log("Generic previews passed: source, three viewport crops, disabled script, draft, source unchanged");
} finally {
  await client.close();
  fs.rmSync(root, { recursive: true, force: true });
}
