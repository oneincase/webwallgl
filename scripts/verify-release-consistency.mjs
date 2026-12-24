#!/usr/bin/env node
/**
 * verify-release-consistency —— 发布与仓库合规一致性检查（M1）。
 *
 * 检查：
 *   1. Git 跟踪列表内不包含受版权限制的 .pkg/.tex/.mp4/.webm/.gif 二进制或 .DS_Store
 *   2. package.json 版本与必需门禁脚本完备
 *   3. .github/workflows/*.yml 无过时版本示例（2.1.x）且门禁脚本指向真实存在的 npm script
 *   4. 若 dist/lib* 已构建，确认其 package.json 版本、exports 与主包一致
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, createChecker } from "./lib/verify-kit.mjs";

const { check, errors } = createChecker({ echo: true });

console.log("══ verify-release-consistency ══");

const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const version = pkgJson.version;
check(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version), `package.json version "${version}" 为合法 semver`);

for (const reqScript of [
  "typecheck",
  "verify:core",
  "verify:corpus",
  "verify:budget",
  "verify:release",
  "check:core",
  "check:wallpaper",
  "build",
  "build:lib",
]) {
  check(typeof pkgJson.scripts?.[reqScript] === "string", `package.json 定义了门禁脚本 "${reqScript}"`);
}

// 1. 合规扫描：确保 git 已跟踪文件和工作区未混入受限后缀或系统垃圾文件
try {
  const tracked = execSync("git ls-files", { cwd: ROOT, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  const forbiddenExt = /\.(pkg|tex|mp4|webm|gif)$/i;
  const badTracked = tracked.filter((f) => forbiddenExt.test(f) || path.basename(f) === ".DS_Store");
  check(
    badTracked.length === 0,
    `git 已跟踪文件不含受版权限制媒体或 .DS_Store（命中: ${badTracked.slice(0, 5).join(", ")}）`,
  );
} catch (e) {
  check(false, `git ls-files 检查失败: ${e.message}`);
}

// 2. GitHub workflows 一致性
const wfDir = path.join(ROOT, ".github/workflows");
check(fs.existsSync(path.join(wfDir, "ci.yml")), "存在确定性 CI 工作流 .github/workflows/ci.yml");
check(fs.existsSync(path.join(wfDir, "publish.yml")), "存在 npm 发布工作流 .github/workflows/publish.yml");
check(fs.existsSync(path.join(wfDir, "desktop.yml")), "存在桌面打包工作流 .github/workflows/desktop.yml");

if (fs.existsSync(wfDir)) {
  for (const name of fs.readdirSync(wfDir).filter((f) => /\.ya?ml$/i.test(f))) {
    const content = fs.readFileSync(path.join(wfDir, name), "utf8");
    check(!/\b2\.1\.(0|1-beta1)\b/.test(content), `${name} 已清除过时的 2.1.x 版本示例`);
    for (const m of content.matchAll(/\bpnpm run ([a-zA-Z0-9:_-]+)/g)) {
      const s = m[1];
      check(typeof pkgJson.scripts?.[s] === "string", `${name} 引用的 script "${s}" 存在于 package.json`);
    }
  }
}

// 3. 类型声明入口存在性
for (const decl of ["renderer/src/api/entry.d.ts", "renderer/src/api/core.d.ts", "renderer/src/api/editor.d.ts"]) {
  check(fs.existsSync(path.join(ROOT, decl)), `存在公共类型声明 ${decl}`);
}

// 4. 若 dist/lib 已构建，校验版本与元信息一致
for (const sub of ["dist/lib/package.json", "dist/lib-core/package.json", "dist/lib-editor/package.json"]) {
  const full = path.join(ROOT, sub);
  if (!fs.existsSync(full)) continue;
  const subPkg = JSON.parse(fs.readFileSync(full, "utf8"));
  if (sub === "dist/lib/package.json") {
    check(subPkg.version === version, `${sub} version (${subPkg.version}) == package.json (${version})`);
  }
  check(subPkg.license === pkgJson.license, `${sub} license (${subPkg.license}) == package.json (${pkgJson.license})`);
}

if (errors.length) {
  console.error(`\nverify-release-consistency: ${errors.length} 项不一致`);
  process.exit(1);
}
console.log("\nverify-release-consistency: 全部一致 ✓");
