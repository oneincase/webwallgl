import fs from "node:fs";
import { join } from "node:path";
import { LIB } from "./verify-kit.mjs";

// File presence only. Semantic and exact-count checks stay in the individual suites.
export const PUPPET_FIXTURES = ["3444535389", "3465215190", "3463520581", "3238423642", "2952574984"];
export const MESH_FIXTURES = ["3509243656", "3477054430"];
export const LIGHT_FIXTURES = [
  "2645592994",
  "2890473419",
  "2894296965",
  "2952574984",
  "3047405322",
  "3281559867",
  "3285446145",
  "3351179520",
  "3416122407",
  "3471294034",
  "3509243656",
  "3589454154",
  "3662790108",
  "3737267090",
];

export function corpusReport(root = LIB) {
  const entries = fs.existsSync(root) ? fs.readdirSync(root) : [];
  const packed = new Set(entries.filter((id) => fs.existsSync(join(root, id, "scene.pkg"))));
  const numeric = [...packed].filter((id) => /^\d+$/.test(id)).length;
  const named = packed.size - numeric;
  const groups = {
    model: [...PUPPET_FIXTURES, ...MESH_FIXTURES],
    attachments: [
      "3790987854",
      "3436945972",
      "3786330502",
      "3790371777",
      "3791001607",
      "3463520581",
      "3479521040",
      "3810943704",
      "3226487183",
      "3186328539",
    ],
    groups: ["3264246690", "3798926489", "3238423642", "3243449890", "3486806915"],
    sprites: ["1444077782", "2623473016"],
    blink: ["3808922316"],
    lighting: LIGHT_FIXTURES,
    animation: ["2477602742"],
    media: ["3151551777"],
  };
  const missing = Object.entries(groups)
    .map(([group, ids]) => [group, ids.filter((id) => !packed.has(id))])
    .filter(([, ids]) => ids.length);
  const missingCount = missing.reduce((sum, [, ids]) => sum + ids.length, 0);
  const incomplete = numeric < 300 || named < 10 || missing.length > 0;
  return {
    status: incomplete ? "skipped" : "ok",
    root,
    libraryPresent: fs.existsSync(root),
    packed: packed.size,
    numeric,
    named,
    missingCount,
    missing: Object.fromEntries(missing),
    incomplete,
  };
}
