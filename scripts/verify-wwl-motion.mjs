import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { decode } from "fast-png";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot } from "../tools/wwl/project.mjs";
const local = (file) => fileURLToPath(new URL(file, import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-motion-"));
const client = new Client({ name: "verify-motion", version: "1" });
async function invoke(name, args) {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
  assert(!r.isError, r.content[0].text.slice(0, 300));
  return { ...r.structuredContent, images: r.content.slice(1).map((e) => Buffer.from(e.data, "base64")) };
}
const proposal = (name) => JSON.parse(fs.readFileSync(local("../wallpaper-design/" + name + "/proposal.json")));
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        local("../tools/wwl/mcp.mjs"),
        "--project",
        local("../wallpaper-design/agent-p3/original"),
        "--drafts",
        tmp,
      ],
    }),
  );
  const { base } = await invoke("wwl_inspect", { scope: "rigs" });
  const ops = proposal("agent-p3/rig").operations;
  for (const op of ops.slice(0, 2))
    Object.assign(op, {
      seconds: 6,
      degrees: 17,
      subdivisions: 8,
      offsets: [0, 0, -0.012, 0, 0.01, 0],
      brushes: [{ bone: 2, center: [0.56, 0.48], radius: 0.12, strength: 0.15 }],
      keyframes: [
        [0, 0],
        [0.12, 0],
        [0.3, 1],
        [0.55, -0.69],
        [0.73, 0.2],
        [0.9, 0],
        [1, 0],
      ],
      lag: 0.09,
    });
  Object.assign(ops[2], {
    degrees: 13,
    seconds: 3,
    keyframes: [
      [0, 0],
      [0.18, 0.85],
      [0.47, -1],
      [0.7, 0.42],
      [0.86, -0.21],
      [1, 0],
    ],
    lag: 0.11,
  });
  const basic = { schema: "wwl.proposal/0.1", base, operations: ops };
  const rig = await invoke("wwl_propose", { proposal: basic });
  const times = [0, 2, 3.6, 6];
  const capture = async (draftId) =>
    invoke("wwl_render", { draftId, viewports: times.map(() => [1280, 720]), waitMs: 150, times });
  const sequence = await capture(rig.draftId);
  assert.deepEqual(
    sequence.visual.frames.map((f) => f.time),
    times,
  );
  const frames = sequence.images.map((data) => decode(data));
  function delta(frame) {
    let tail = 0,
      bell = 0,
      total = 0;
    for (let i = 0; i < 1280 * 720; i++) {
      const j = i * frame.channels;
      if (Math.max(...[0, 1, 2].map((c) => Math.abs(frames[0].data[j + c] - frame.data[j + c]))) <= 5) continue;
      total++;
      const x = i % 1280,
        y = Math.floor(i / 1280);
      if (x > 920 && y > 452) tail++;
      if (x > 810 && y < 280) bell++;
    }
    return { tail, bell, total };
  }
  const changes = frames.map(delta);
  console.log("Motion at", times, changes);
  assert(changes[1].tail > 500 && changes[2].tail > 500 && changes[1].bell > 60 && changes[3].total < 10);
  const full = {
    ...basic,
    intent: "固定镜头。尾巴与投影先停顿再轻摆回落，纸签独立随风起伏。",
    operations: [
      ...ops,
      { ...proposal("agent-p32/character").operations[0], patSeconds: 1.75 },
      ...proposal("agent-p4/character").operations,
    ],
  };
  const draft = await invoke("wwl_propose", { proposal: full });
  const { draftId } = draft;
  const review = await invoke("wwl_inspect", { draftId, scope: "rigs" });
  assert.deepEqual(review.motionProposal, full);
  const verify = await invoke("wwl_verify", { draftId });
  assert.equal(verify.structure, "pass");
  const result = await invoke("wwl_export", { draftId });
  const scene = snapshot(result.dir);
  assert.equal(scene.scene.general.cameraparallax, false);
  assert(!scene.project.general.properties.wwldepth);
  const stats = draft.diff.filter((d) => d.rig).map((d) => d.rig);
  assert(stats.every((s) => s.minRatio > 0.05 && s.fixedError < 0.001 && s.loopError < 0.001));
  const out = process.env.WWL_MOTION_DEMO;
  if (out) {
    const preview = await capture(draftId);
    fs.mkdirSync(out);
    fs.cpSync(result.dir, path.join(out, "project"), { recursive: true });
    fs.copyFileSync(draft.proposalFile, path.join(out, "proposal.json"));
    fs.writeFileSync(
      path.join(out, "metrics.json"),
      JSON.stringify({ times, changes, stats, sha256: result.sha256 }, null, 2) + "\n",
    );
    preview.images.forEach((png, i) => fs.writeFileSync(path.join(out, "pose-" + i + ".png"), png));
  }
  console.log("Fixed camera and native animation export passed");
} finally {
  await client.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
