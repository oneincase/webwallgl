import { getEntry, writePkg } from "../../renderer/vendor/we-scene/pkg/container.js";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { comparison, reviewProposal } from "../../shared/authoring.mjs";
import { snapshot, destination, digest, encode, regularFile, requireThat as check, writeNew } from "./project.mjs";

export { comparison };
export function plan(source, proposal) {
  check(!source.extra.length, "EXTRA_FILES", "存在快照范围以外的文件，无法保证完整复制", { files: source.extra });
  const { project, scene, sceneChanged, files, diff, preserve, compare, fixture } = reviewProposal(source, proposal);
  let pkg = source.bytes;
  if (sceneChanged) {
    const entry = (source.project.file || "scene.json").toLowerCase();
    const names = source.pkg.entries.map((e) => e.name.toLowerCase());
    check(
      new Set(names).size === names.length && names.includes(entry),
      "AMBIGUOUS_PKG",
      "场景入口缺失或包内有重名文件",
    );
    const payload = Buffer.from(encode(scene));
    check(equal(JSON.parse(payload), scene), "LOSSY_SCENE", "场景无法无损序列化");
    const original = source.pkg.entries.map(({ name }) => ({
      name,
      data: name.toLowerCase() === entry ? payload : getEntry(source.pkg, name),
    }));
    pkg = Buffer.from(writePkg([...original, ...files]));
  }
  const manifest = equal(project, source.project) ? source.manifest : Buffer.from(encode(project));
  // Reject non-round-trippable values rather than silently normalizing unknown fields.
  check(manifest === source.manifest || equal(JSON.parse(manifest), project), "LOSSY_MANIFEST", "无法无损序列化清单");
  const receipt = {
    schema: "wwl.draft/1",
    proposalHash: digest(encode(proposal)),
    base: source.sha256,
    sha256: {
      ...source.sha256,
      "project.json": digest(manifest),
      "scene.pkg": sceneChanged ? digest(pkg) : source.sha256["scene.pkg"],
    },
    diff,
    preserve,
    changedFiles: [...(manifest !== source.manifest ? ["project.json"] : []), ...(sceneChanged ? ["scene.pkg"] : [])],
  };
  return { manifest, pkg, receipt, compare, fixture };
}

function readBack(dir, source, receipt) {
  const root = path.join(dir, "project");
  check(fs.lstatSync(dir).isDirectory() && fs.lstatSync(root).isDirectory(), "UNSAFE_FILE", "草稿目录不能是符号链接");
  check(
    regularFile(path.join(dir, "receipt.json")).equals(Buffer.from(encode(receipt))),
    "REQUEST_CONFLICT",
    "草稿回执与当前提案不一致",
  );
  const attached = path.join(dir, "proposal.json");
  // Older CLI drafts only contain a receipt and project.
  if (fs.lstatSync(attached, { throwIfNoEntry: false }))
    check(digest(regularFile(attached)) === receipt.proposalHash, "DRAFT_MISMATCH", "随附提案已变更");
  const draft = snapshot(root);
  check(!draft.extra.length && equal(draft.sha256, receipt.sha256), "DRAFT_MISMATCH", "草稿内容与预期不符");
  check(equal(snapshot(source.root).sha256, source.sha256), "REVISION_CONFLICT", "检查期间原工程发生了变化");
  return draft;
}
export function propose(source, proposal, out) {
  const { manifest, pkg, receipt } = plan(source, proposal);
  const dir = destination(out, source.root);
  // Exclusive reservation. Retrying a request may only reuse an exact, verified result.
  if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
    readBack(dir, source, receipt);
    return { dir, reused: true, ...receipt };
  }
  fs.mkdirSync(dir);
  try {
    const root = path.join(dir, "project");
    fs.mkdirSync(root);
    for (const [name, data] of source.files)
      writeNew(root, name, name === "project.json" ? manifest : name === "scene.pkg" ? pkg : data);
    writeNew(dir, "proposal.json", encode(proposal));
    writeNew(dir, "receipt.json", encode(receipt));
    readBack(dir, source, receipt);
    return { dir, reused: false, ...receipt };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}
export async function verify(source, proposal, out, frames) {
  const { receipt, compare, fixture } = plan(source, proposal);
  const dir = destination(out, source.root);
  const draft = readBack(dir, source, receipt);
  const report = {
    ...receipt,
    schema: "wwl.verify/1",
    structure: "pass",
    sourceUnchanged: true,
    visual: { status: "unverified", reason: compare ? "需要 --frames 新目录执行渲染" : "提案没有画面验收用例" },
  };
  if (frames) {
    check(compare, "UNSUPPORTED_CHECK", "提案没有画面验收用例");
    const { render } = await import("./render.mjs");
    report.visual = await render(source, draft, destination(frames, source.root, dir), fixture, receipt.diff);
    readBack(dir, source, receipt);
  }
  report.status = compare ? report.visual.status : "pass";
  return report;
}

// Read the exact bytes validated against the current source and proposal.
export function checkedDraft(source, proposal, dir) {
  const { receipt } = plan(source, proposal);
  return readBack(dir, source, receipt);
}

export function exportPacked(draft, out) {
  const reused = !!fs.lstatSync(out, { throwIfNoEntry: false });
  if (reused) check(fs.lstatSync(out).isDirectory(), "UNSAFE_FILE", "导出路径必须为独立目录");
  else fs.mkdirSync(out);
  try {
    if (!reused) for (const [name, data] of draft.files) writeNew(out, name, data);
    const copy = snapshot(out);
    check(
      !copy.extra.length && equal(copy.sha256, draft.sha256),
      "EXPORT_CONFLICT",
      "导出内容与草稿不同，已保留原文件",
    );
    return {
      schema: "wwl.export/1",
      format: "packed",
      dir: out,
      sha256: copy.sha256,
      reused,
      structure: "pass",
      visual: { status: "unverified" },
    };
  } catch (error) {
    if (!reused) fs.rmSync(out, { recursive: true, force: true });
    throw error;
  }
}
