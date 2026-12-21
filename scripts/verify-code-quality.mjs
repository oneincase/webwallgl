#!/usr/bin/env node
/**
 * verify-code-quality —— 代码卫生与类型契约门禁（Stage 1 A3）：
 *
 *   1. TS 类型安全：renderer/src / editor / shared 零 @ts-ignore、零 @ts-nocheck；
 *      as any 配额（editor == 0、shared == 0、renderer/src <= 45，当前基线 0）。
 *   2. 重复对象键：用 esbuild AST 扫描 renderer / editor / scripts / shared 全部
 *      .js/.mjs/.ts/.tsx 源码，零 duplicate-object-key 警告（修 text.js 双键同类回归）。
 *   3. 自检红测（变异注入）：确认注入 as any / @ts-ignore / 重复对象键会被检测函数拦截。
 *
 * 退出码非 0 表示门禁失败。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");

const SKIP_DIRS = new Set(["node_modules", "dist", "dist-lib", ".git", ".tmp-loose-ab"]);

function listFiles(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, exts));
    else if (exts.some((ext) => e.name.endsWith(ext))) out.push(p);
  }
  return out;
}

/** 剥除块注释与行注释（保留换行符以保持行号），避免注释里的规则说明误报 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

export function auditTsHygiene(sourceText) {
  const tsIgnores = [];
  const tsNochecks = [];
  const asAny = [];
  const rawLines = sourceText.split("\n");
  const codeLines = stripComments(sourceText).split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    if (/@ts-ignore\b/.test(rawLines[i])) tsIgnores.push(i + 1);
    if (/@ts-nocheck\b/.test(rawLines[i])) tsNochecks.push(i + 1);
    if (/\bas\s+any\b/.test(codeLines[i] || "")) asAny.push(i + 1);
  }
  return { tsIgnores, tsNochecks, asAny };
}

export function auditDuplicateKeys(sourceText, filename) {
  const loader = filename.endsWith(".tsx")
    ? "tsx"
    : filename.endsWith(".ts")
      ? "ts"
      : filename.endsWith(".jsx")
        ? "jsx"
        : "js";
  const res = esbuild.transformSync(sourceText, {
    loader,
    logLevel: "silent",
    sourcefile: filename,
  });
  return (res.warnings || [])
    .filter((w) => w.id === "duplicate-object-key")
    .map((w) => ({ line: w.location?.line ?? 0, text: w.text }));
}

let passed = 0;
let failed = 0;
const check = (cond, msg) => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${msg}`);
  } else {
    failed++;
    console.log(`  ✗ ${msg}`);
  }
};

console.log("【1】TypeScript 卫生与 as any 配额");
const buckets = [
  { name: "renderer/src", maxAsAny: 45 },
  { name: "editor", maxAsAny: 0 },
  { name: "shared", maxAsAny: 0 },
];

for (const b of buckets) {
  const files = listFiles(path.join(ROOT, b.name), [".ts", ".tsx"]);
  let totalAsAny = 0;
  const ignoreHits = [];
  const nocheckHits = [];
  const asAnyHits = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    const src = fs.readFileSync(f, "utf8");
    const r = auditTsHygiene(src);
    totalAsAny += r.asAny.length;
    for (const ln of r.tsIgnores) ignoreHits.push(`${rel}:${ln}`);
    for (const ln of r.tsNochecks) nocheckHits.push(`${rel}:${ln}`);
    for (const ln of r.asAny) asAnyHits.push(`${rel}:${ln}`);
  }
  check(ignoreHits.length === 0, `${b.name}: 零 @ts-ignore（实得 ${ignoreHits.length}${ignoreHits.length ? `: ${ignoreHits.slice(0, 5).join(", ")}` : ""}）`);
  check(nocheckHits.length === 0, `${b.name}: 零 @ts-nocheck（实得 ${nocheckHits.length}${nocheckHits.length ? `: ${nocheckHits.slice(0, 5).join(", ")}` : ""}）`);
  check(
    totalAsAny <= b.maxAsAny,
    `${b.name}: as any <= ${b.maxAsAny}（实得 ${totalAsAny} across ${files.length} files${asAnyHits.length ? `；例: ${asAnyHits.slice(0, 5).join(", ")}` : ""}）`,
  );
}

console.log("\n【2】esbuild duplicate-object-key AST 全仓扫描");
const dupHits = [];
let scanned = 0;
for (const dir of ["renderer", "editor", "scripts", "shared"]) {
  for (const f of listFiles(path.join(ROOT, dir), [".js", ".mjs", ".ts", ".tsx"])) {
    scanned++;
    const rel = path.relative(ROOT, f);
    const src = fs.readFileSync(f, "utf8");
    for (const d of auditDuplicateKeys(src, rel)) {
      dupHits.push(`${rel}:${d.line} (${d.text})`);
    }
  }
}
check(
  dupHits.length === 0,
  `全仓零重复对象键（已扫 ${scanned} 个文件，命中 ${dupHits.length}${dupHits.length ? `：${dupHits.slice(0, 5).join("; ")}` : ""}）`,
);

console.log("\n【3】变异注入红测（确认门禁不会空转）");
const mutIgn = auditTsHygiene("// @ts-ignore\nconst x = 1;\n");
check(mutIgn.tsIgnores.length === 1, "红测：@ts-ignore 被捕获");
const mutAny = auditTsHygiene("const x = (a as any).foo;\n");
check(mutAny.asAny.length === 1, "红测：as any 被捕获（而注释 // as any 被忽略）");
const commentOnly = auditTsHygiene("// foo as any\nconst x = 1;\n");
check(commentOnly.asAny.length === 0, "红测：纯注释中的 as any 不误报");
const mutDup = auditDuplicateKeys("const o = { a: 1, b: 2, a: 3 };\n", "mut.js");
check(mutDup.length === 1, "红测：duplicate-object-key 被 esbuild AST 捕获");

if (failed > 0) {
  console.log(`\n✗ verify-code-quality 失败（${failed} 项未通过 / ${passed} 项通过）`);
  process.exit(1);
}
console.log(`\n✓ 全部通过（${passed} 项）`);
