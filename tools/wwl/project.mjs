import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { parsePkg, getEntry, verifyLayout } from "../../renderer/vendor/we-scene/pkg/container.js";

import { requireThat } from "../../shared/authoring.mjs";
export { requireThat };
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const encode = (data) => JSON.stringify(data, null, 2) + "\n";
const parse = (bytes) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
export function regularFile(file) {
  requireThat(fs.lstatSync(file).isFile(), "UNSAFE_FILE", "需要常规文件", { file });
  return fs.readFileSync(file);
}
export function openScene(dir) {
  const root = fs.realpathSync(dir);
  const manifest = regularFile(path.join(root, "project.json"));
  const project = parse(manifest);
  requireThat(project.type?.toLowerCase() === "scene", "NOT_SCENE", "仅支持 Scene 工程");
  const bytes = regularFile(path.join(root, "scene.pkg"));
  const pkg = parsePkg(bytes);
  requireThat(verifyLayout(pkg).ok, "INVALID_PKG", "包条目越界");
  const lookup = new Map(pkg.entries.map((e) => [e.name.toLowerCase(), e.name]));
  const cache = new Map();
  function json(key) {
    if (typeof key !== "string") return null;
    const name = lookup.get(key.toLowerCase());
    if (!name) return null;
    if (!cache.has(name)) cache.set(name, parse(getEntry(pkg, name)));
    return cache.get(name);
  }
  const scene = json(project.file || "scene.json");
  requireThat(Array.isArray(scene?.objects), "INVALID_SCENE", "找不到场景对象列表");
  function asset(key) {
    const name = lookup.get(key.toLowerCase());
    return name ? getEntry(pkg, name) : null;
  }
  return { root, project, manifest, bytes, pkg, scene, json, asset };
}

// P0 snapshots include only the packed project, its manifest and one local preview.
export function snapshot(dir) {
  const source = openScene(dir);
  const { root, project, manifest, bytes } = source;
  const files = new Map([
    ["project.json", manifest],
    ["scene.pkg", bytes],
  ]);
  const preview = project.preview;
  if (preview) {
    requireThat(
      typeof preview === "string" && !/[\\/:\0]/.test(preview) && /\.(png|webp|jpe?g|gif)$/i.test(preview),
      "UNSAFE_PREVIEW",
      "仅支持工程根目录的图片预览",
    );
    files.set(preview, regularFile(path.join(root, preview)));
  }
  const sha256 = Object.fromEntries(Array.from(files, ([file, data]) => [file, digest(data)]));
  const extra = fs.readdirSync(root).filter((name) => !files.has(name) && name !== ".DS_Store");
  return { ...source, files, sha256, extra };
}

// Resolve the parent first so an alias cannot redirect a draft into the source.
export function destination(out, ...protectedDirs) {
  const target = path.resolve(out);
  const full = path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
  for (const root of protectedDirs) {
    const rel = path.relative(root, full);
    requireThat(
      rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel),
      "PROTECTED_PATH",
      "输出目录不能位于原工程或草稿内",
    );
  }
  return full;
}
export function writeNew(dir, name, data) {
  fs.writeFileSync(path.join(dir, name), data, { flag: "wx" });
}
