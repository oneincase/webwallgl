#!/usr/bin/env node
/**
 * verify-arch —— 把 docs/ARCHITECTURE.md 里的边界规则变成会失败的断言。
 *
 * 查的都是**结构事实**（import 语句、模块能否被 Node 加载、契约文件存在），
 * 不是拿源码文本猜行为，也不是「改断言迁就现状」那类脆弱守卫。
 *
 * 覆盖：
 *   1. 分层依赖：引擎（renderer/vendor/we-scene）不得 import renderer/src、host、bench；
 *      host/ 不得 import 引擎与 renderer/src（宿主模拟只复刻端点，不消费引擎）。
 *   2. 引擎内相对 import 必须带显式 .js —— 这是 Node 侧离线校验能直接加载的前提。
 *   3. 引擎全部 .js 模块都能在 Node 里动态 import 成功 —— 这是 9+ 个离线 verifier
 *      存在的根基（DOM 依赖只允许藏在函数体内，不允许出现在模块顶层求值路径上）。
 *   4. 契约面存在：renderer/index.html 引用 /renderer/src/main.ts；
 *      window.__wp 的十个控制方法在 main.ts 里全部有定义（见 docs/INTEGRATION.md）。
 *
 * 退出码非 0 表示边界被破坏。
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import { readSceneSources } from "./lib/verify-kit.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");
const VENDOR = path.join(ROOT, "renderer/vendor/we-scene");

const errors = [];
const check = (cond, msg) => {
  if (!cond) errors.push(msg);
};

const listFiles = (dir, ext) => {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, ext));
    else if (e.name.endsWith(ext)) out.push(p);
  }
  return out;
};

// ---------- 1 & 2. import 边界与显式 .js ----------
const jsFiles = listFiles(VENDOR, ".js");
for (const f of jsFiles) {
  const src = fs.readFileSync(f, "utf8");
  const rel = path.relative(VENDOR, f);
  const re = /(?:^|[^\w$])import\s+(?:[^'"]+?\s+from\s+)?['"]([^'"]+)['"]|export\s+[^'"]*?\sfrom\s+['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(src))) {
    const spec = m[1] || m[2];
    if (!spec || !spec.startsWith(".")) continue; // 引擎当前零外部依赖，裸包名即违约
    check(
      spec.endsWith(".js"),
      `${rel}：相对 import 必须带显式 .js（Node 直载前提）—— "${spec}"`,
    );
    const resolved = path.resolve(path.dirname(f), spec);
    check(
      resolved.startsWith(VENDOR),
      `${rel}：引擎不得 import 引擎外模块 —— "${spec}"`,
    );
  }
}

// host/ 不得 import 引擎与 renderer/src（bench 允许：测试台是引擎的只读消费方）—— .ts 与 .mjs 同查
for (const f of listFiles(path.join(ROOT, "host"), ".ts").concat(listFiles(path.join(ROOT, "host"), ".mjs"))) {
  const src = fs.readFileSync(f, "utf8");
  const bad = /from\s+['"][^'"]*renderer\/(vendor|src)/.exec(src);
  check(!bad, `host/${path.basename(f)}：宿主模拟不得 import 引擎或渲染器源码`);
}

// shared/（测试台与编辑器共用的工作台外壳）是纯 UI 层：不碰引擎，也不反向依赖页面
const SHARED_DIR = path.join(ROOT, "shared");
if (fs.existsSync(SHARED_DIR)) {
  for (const f of listFiles(SHARED_DIR, ".ts")) {
    const src = fs.readFileSync(f, "utf8");
    const bad = /from\s+['"][^'"]*(renderer|bench|editor)\//.exec(src);
    check(!bad, `${path.relative(ROOT, f)}：工作台外壳不得 import renderer / bench / editor`);
  }
}

// editor/（测试台编辑器页，docs/EDITOR-PLAN.md §3A）只经公开出口驱动引擎：
// renderer/ 下只准 import api/editor 与 api/core；不得读调试探针 —— 页面缺能力就补公开 API。
const EDITOR_DIR = path.join(ROOT, "editor");
if (fs.existsSync(EDITOR_DIR)) {
  const PROBES = /\b(__wp|__wpStats|__sceneLayers|__textWidgets|__objScripts)\b/;
  for (const f of listFiles(EDITOR_DIR, ".ts")) {
    const rel = path.relative(ROOT, f);
    const src = fs.readFileSync(f, "utf8");
    const importRe = /from\s+['"]([^'"]*renderer\/[^'"]*)['"]/g;
    let m;
    while ((m = importRe.exec(src))) {
      check(
        /renderer\/src\/api\/(editor|core)$/.test(m[1]),
        `${rel}：编辑器页只准 import renderer/src/api/editor 或 api/core —— "${m[1]}"`,
      );
    }
    const probe = PROBES.exec(src);
    check(!probe, `${rel}：编辑器页不得使用调试探针 ${probe?.[1]}（缺能力请在 api/editor 补公开 API）`);
  }

  // 插件分层（docs/PLUGIN-ARCHITECTURE.md §7）
  const specsOf = (src) => [...src.matchAll(/(?:^|\n)\s*(import|export)\s+(type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]/g)].map((m) => ({ spec: m[3], typeOnly: !!m[2] }));
  const relTo = (from, spec) => path.relative(ROOT, path.resolve(path.dirname(from), spec)).split(path.sep).join("/");
  // 内核零依赖：editor/core 只准 import 自己
  for (const f of listFiles(path.join(EDITOR_DIR, "core"), ".ts")) {
    for (const { spec } of specsOf(fs.readFileSync(f, "utf8"))) {
      check(spec.startsWith("./"), `${path.relative(ROOT, f)}：插件内核不得 import 内核外模块 —— "${spec}"`);
    }
  }
  // 插件 / 服务 / SDK / UI 部件不得反向依赖页面装配（main.ts）
  for (const sub of ["plugins", "services", "sdk", "ui"]) {
    for (const f of listFiles(path.join(EDITOR_DIR, sub), ".ts")) {
      for (const { spec } of specsOf(fs.readFileSync(f, "utf8"))) {
        if (!spec.startsWith(".")) continue;
        check(!/^editor\/main(\.ts)?$/.test(relTo(f, spec)), `${path.relative(ROOT, f)}：插件层不得 import editor/main.ts —— "${spec}"`);
      }
    }
  }
  // SDK 只转出类型（运行时只有恒等函数），外部插件打包时才不会把编辑器真源带进去
  for (const f of listFiles(path.join(EDITOR_DIR, "sdk"), ".ts")) {
    for (const { spec, typeOnly } of specsOf(fs.readFileSync(f, "utf8"))) {
      check(typeOnly, `${path.relative(ROOT, f)}：SDK 只准 import type / export type —— "${spec}"`);
    }
  }
}

// 示例插件只从 editor/sdk 取东西（与 build-plugin-sdk 的构建守卫同一条线）
const EXAMPLES_DIR = path.join(ROOT, "examples/plugins");
if (fs.existsSync(EXAMPLES_DIR)) {
  for (const f of listFiles(EXAMPLES_DIR, ".ts")) {
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s+[^'"]*?from\s+['"]([^'"]+)['"]/g)) {
      const rel = path.relative(ROOT, path.resolve(path.dirname(f), m[1])).split(path.sep).join("/");
      const ok = !m[1].startsWith(".") ? false : rel.startsWith("examples/") || /^editor\/sdk(\/index(\.ts)?)?$/.test(rel);
      check(ok, `${path.relative(ROOT, f)}：示例插件只准 import editor/sdk 或自己目录里的文件 —— "${m[1]}"`);
    }
  }
}

// ---------- 3. 全部引擎模块 Node 可加载 ----------
for (const f of jsFiles) {
  const rel = path.relative(ROOT, f);
  try {
    await import(pathToFileURL(f).href);
  } catch (e) {
    check(false, `${rel}：Node 动态 import 失败 —— ${String(e && e.message).slice(0, 120)}`);
  }
}

// ---------- 4. 契约面 ----------
const entryHtml = path.join(ROOT, "renderer/index.html");
check(fs.existsSync(entryHtml), "契约面：renderer/index.html 必须存在（主项目 rollup 入口）");
if (fs.existsSync(entryHtml)) {
  const html = fs.readFileSync(entryHtml, "utf8");
  check(html.includes("/renderer/src/main.ts"), "契约面：renderer/index.html 必须引用 /renderer/src/main.ts");
}

// `window.__wp = { … }` 的**直接成员**扫描器（契约面用）。
// 按花括号深度取键（只有深度 1 的键才是 __wp 的方法），扫描时跳过字符串 / 模板串 / 注释，
// 因此既不受缩进影响，也不会把方法体或实参里的名字当成成员。
// 为什么不用 `^  (\w+)\s*\(` 这类缩进正则：它只覆盖方法简写，`sneakyProp: () => 1,`
// 这种属性语法会被**静默漏分档**（task-14 验收 §3① 实测：漏掉后没有任何断言会红）。
// 返回 { name, kind, line }[]，kind ∈ shorthand（方法简写）/ fnprop（属性持函数）/
// valueprop（属性持非函数）/ bare（简写属性）/ spread（展开）/ quoted（字符串键）/
// computed（计算键）/ generator（生成器方法）/ syntax（其它形态）。
function scanWpMembers(block, lineBase) {
  const out = [];
  const len = block.length;
  const isWs = (c) => c === " " || c === "\t" || c === "\n" || c === "\r";
  // 跳过空白与注释：成员起始处可能先遇到注释行（`},` → `// 注释` → `release() {`）
  const skipTrivia = (i) => {
    for (;;) {
      while (i < len && isWs(block[i])) i++;
      if (block[i] === "/" && block[i + 1] === "/") {
        const nl = block.indexOf("\n", i);
        i = nl < 0 ? len : nl + 1;
        continue;
      }
      if (block[i] === "/" && block[i + 1] === "*") {
        const close = block.indexOf("*/", i + 2);
        i = close < 0 ? len : close + 2;
        continue;
      }
      return i;
    }
  };
  const lineOf = (idx) => lineBase + block.slice(0, idx).split("\n").length - 1;
  let i = block.indexOf("{"); // 字面量自身的 `{`
  let depth = 0;
  let paren = 0;
  let bracket = 0;
  let expectKey = false;
  while (i < len) {
    // 成员起始优先于通用字符扫描：expectKey 只在 depth 1 的 `,` 或字面量 `{` 之后为真，
    // 此时下一个 token 一定是键（键前可能还隔着换行与注释），必须先解析键。
    if (expectKey) {
      let j = skipTrivia(i);
      const mem = { name: null, kind: "syntax(?)", line: lineOf(j) };
      if (block.startsWith("...", j)) {
        mem.kind = "spread";
        out.push(mem);
        expectKey = false;
        i = Math.max(j + 3, i + 1);
        continue;
      }
      let generator = false;
      if (block[j] === "*") { generator = true; j = skipTrivia(j + 1); }
      if (block[j] === '"' || block[j] === "'") {
        const q = block[j];
        const s = j + 1;
        j = s;
        while (j < len && block[j] !== q) j++;
        mem.name = block.slice(s, j);
        mem.kind = "quoted";
        j++;
      } else if (block[j] === "[") {
        const s = j;
        let d = 0;
        while (j < len) {
          if (block[j] === "[") d++;
          else if (block[j] === "]") { d--; if (d === 0) { j++; break; } }
          j++;
        }
        mem.name = block.slice(s, j);
        mem.kind = "computed";
      } else {
        const km = /^[A-Za-z_$][\w$]*/.exec(block.slice(j, len));
        if (!km) { expectKey = false; i = Math.max(j + 1, i + 1); continue; }
        mem.name = km[0];
        j += mem.name.length;
        if (mem.name === "async") {
          const km2 = /^\s*([A-Za-z_$][\w$]*)/.exec(block.slice(j, len));
          if (km2) { mem.name = km2[1]; j += km2[0].length; }
        }
        if (generator) mem.kind = "generator";
      }
      const k = skipTrivia(j);
      if (mem.kind === "syntax(?)") {
        if (block[k] === "(") mem.kind = "shorthand";
        else if (block[k] === ":") {
          const v = skipTrivia(k + 1);
          mem.kind = /^(?:async\s+)?(?:function\b|\()/.test(block.slice(v, v + 16)) ? "fnprop" : "valueprop";
        } else if (block[k] === "," || block[k] === "}") mem.kind = "bare";
        else mem.kind = "syntax(" + String(block[k]) + ")";
      }
      out.push(mem);
      expectKey = false;
      i = Math.max(j, k, i + 1);
      continue;
    }

    const ch = block[i];
    if (ch === "/" && block[i + 1] === "/") {
      const nl = block.indexOf("\n", i);
      i = nl < 0 ? len : nl + 1;
      continue;
    }
    if (ch === "/" && block[i + 1] === "*") {
      const close = block.indexOf("*/", i + 2);
      i = close < 0 ? len : close + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i++;
      while (i < len) {
        if (block[i] === "\\") { i += 2; continue; }
        if (block[i] === q) { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === "{") { depth++; i++; expectKey = depth === 1; continue; }
    if (ch === "}") {
      depth--;
      i++;
      // 成员体结束：括号/方括号计数归零。正则字面量或畸形文本里的 `(` / `[` 可能让计数
      // 一直偏高，若不带自愈，后续成员分隔逗号会被全部跳过（静默漏成员）。
      if (depth === 1) { paren = 0; bracket = 0; }
      expectKey = false;
      continue;
    }
    if (ch === "(") { paren++; i++; continue; }
    if (ch === ")") { if (paren > 0) paren--; i++; continue; }
    if (ch === "[") { bracket++; i++; continue; }
    if (ch === "]") { if (bracket > 0) bracket--; i++; continue; }
    // 成员分隔逗号：必须同时不在圆括号/方括号里（`foo: (a, b),` 的逗号不是成员分隔）
    if (ch === "," && depth === 1 && paren === 0 && bracket === 0) { i++; expectKey = true; continue; }
    i++;
  }
  return out;
}

const mainTs = fs.readFileSync(path.join(ROOT, "renderer/src/main.ts"), "utf8");
// window.__wp = { setWallpaper(cfg) {...}, ... } —— 取赋值开始到配对右花括号之间的块，
// 用 scanWpMembers 按花括号深度收集**直接成员**（缩进无关；方法简写与属性语法都算成员）。
const wpStart = mainTs.indexOf("window.__wp = {");
check(wpStart >= 0, "契约面：main.ts 缺少 window.__wp 赋值");
const defined = new Set();
if (wpStart >= 0) {
  let depth = 0;
  let end = -1;
  for (let i = wpStart + "window.__wp = ".length; i < mainTs.length; i++) {
    if (mainTs[i] === "{") depth++;
    else if (mainTs[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  check(end > 0, "契约面：window.__wp 赋值块无法解析（括号配对失败）");
  if (end > 0) {
    const block = mainTs.slice(wpStart, end);
    const lineBase = mainTs.slice(0, wpStart).split("\n").length;
    const wpMembers = scanWpMembers(block, lineBase);
    for (const mem of wpMembers) if (mem.name) defined.add(mem.name);
    // 形态断言：__wp 的成员必须是「标识符键 + 方法简写 / 函数属性」。字符串键、计算键、
    // 展开、生成器、非函数值都会让分档比对失去意义或悄悄多挂一个入口（宿主按名调用）。
    const wpBadShape = wpMembers.filter((mem) => mem.kind !== "shorthand" && mem.kind !== "fnprop");
    check(
      wpBadShape.length === 0,
      `契约面：window.__wp 成员必须是方法简写或函数属性 —— 违规 ${wpBadShape
        .map((mem) => `${mem.name ?? "…"}@L${mem.line}(${mem.kind})`)
        .join(" / ")}`,
    );
  }
}
// __wp 表面的分档表（main.ts 导出，见 main.ts 表注释与 docs/COMPLIANCE.md §四）：
//   RENDER_PAGE_WP  渲染页档（壁纸窗口 / 测试台 / 编辑器预览都要的完整控制面）
//   HOST_ONLY_WP    宿主能力档（setWallpaper / capture / setAudioBridge，显式 strict 嵌入形态下摘掉）
// 两表必须**恰好覆盖** `window.__wp` 的全部方法：新加一个方法忘了分档就红。
// 下面这些名字是「静默失效类契约」——宿主按名调用，缺失只表现为壁纸不响应、没有任何报错，
// 所以必须机器守卫（pushPointer / pointerLeave / pushWheel / setMedia / setMediaControl 等，
// 逐条理由见 docs/INTEGRATION.md 与 main.ts 里 RENDER_PAGE_WP 的分组注释）。
const readWpTable = (name) => {
  const m = new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const`).exec(mainTs);
  check(Boolean(m), `契约面：main.ts 缺少 ${name} 表（__wp 分档依据，见 docs/COMPLIANCE.md §四）`);
  if (!m) return [];
  const names = [];
  const re = /"(\w+)"/g;
  let mm;
  while ((mm = re.exec(m[1]))) names.push(mm[1]);
  return names;
};
const RENDER_PAGE_WP = readWpTable("RENDER_PAGE_WP");
const HOST_ONLY_WP = readWpTable("HOST_ONLY_WP");
check(RENDER_PAGE_WP.length > 0 && HOST_ONLY_WP.length > 0, "契约面：__wp 分档表不得为空");
for (const name of RENDER_PAGE_WP) {
  check(defined.has(name), `契约面：window.__wp.${name} 在 main.ts 里缺失（见 docs/INTEGRATION.md）`);
}
for (const name of ["setWallpaper", "capture", "setAudioBridge"]) {
  check(HOST_ONLY_WP.includes(name), `契约面：HOST_ONLY_WP 必须包含 ${name}（宿主能力档）`);
}
const wpUntiered = [...defined].filter((n) => !RENDER_PAGE_WP.includes(n) && !HOST_ONLY_WP.includes(n));
const wpStale = [...RENDER_PAGE_WP, ...HOST_ONLY_WP].filter((n) => !defined.has(n));
check(
  wpUntiered.length === 0,
  `契约面：__wp.${wpUntiered.join(" / ")} 未分档（RENDER_PAGE_WP ∪ HOST_ONLY_WP 必须覆盖全部方法）`,
);
check(
  wpStale.length === 0,
  `契约面：分档表里的 ${wpStale.join(" / ")} 在 __wp 字面量里不存在（改名/删除后忘了同步表）`,
);
// 最小权限的落点：strict 形态必须真的摘掉宿主档。文本判据 —— 只证摘除点在源码里存在，
// 不证运行时行为（运行时由 main.ts 的 if + delete 决定，不在这里模拟 DOM）。
check(
  /if \(initialCfg\.webSandbox === "strict" && window\.__wp\)[\s\S]{0,200}for \(const k of HOST_ONLY_WP\) delete/.test(mainTs),
  "契约面：strict 形态下 HOST_ONLY_WP 必须被摘除（最小权限 / 方案 B）",
);
// 三态档位：缺省 undefined（= 收紧档）/ 显式 strict / 显式 legacy 逃生门。
check(
  /webSandbox: \(\(\) => \{[\s\S]{0,200}"legacy"[\s\S]{0,200}\}\)\(\)/.test(mainTs),
  '契约面：main.ts 的 webSandbox 必须三态解析（缺省 = 收紧档；显式 "legacy" 是嵌入方逃生门）',
);

// 发布类型的契约面：api/index.ts 是运行时导出清单，api/entry.d.ts 是手写的
// 类型声明（build:lib 原样拷成 dist/lib/webwallgl.d.ts）。两边必须一一对应 ——
// 只在 index.ts 里加导出会让消费方 `import { X } from "webwallgl"` 报 TS2305，
// 而库自己的 typecheck 全绿（entry.d.ts 不参与主项目编译），所以必须机器比对。
// 1.3.6 之前 createMediaSource / mediaColor / mediaSource / sniffMediaType
// 四个运行时导出全都漏在 entry.d.ts 外，实测就是 TS2305。
{
  const indexTs = fs.readFileSync(path.join(ROOT, "renderer/src/api/index.ts"), "utf8");
  const entryDts = fs.readFileSync(path.join(ROOT, "renderer/src/api/entry.d.ts"), "utf8");
  // 值导出：`export { a, b } from "./x"`（跳过 `export type { ... }`）
  const runtime = new Set();
  const reExportRe = /export\s+\{([^}]*)\}\s+from/g;
  let m;
  while ((m = reExportRe.exec(indexTs))) {
    const before = indexTs.slice(Math.max(0, m.index - 20), m.index + m[0].length);
    if (/export\s+type\s*\{/.test(before)) continue;
    for (const raw of m[1].split(",")) {
      const name = raw.trim().split(/\s+as\s+/).pop()?.trim();
      if (name && !name.startsWith("type ")) runtime.add(name);
    }
  }
  check(runtime.size > 0, "契约面：无法从 api/index.ts 解析出运行时导出清单");
  for (const name of runtime) {
    check(
      new RegExp(`export declare function ${name}\\b`).test(entryDts),
      `契约面：api/index.ts 导出了 ${name}()，但 api/entry.d.ts 未声明 —— 消费方 import 会 TS2305`,
    );
  }
  // 反向：entry.d.ts 声明了运行时并不导出的函数（改名后残留），同样是坏契约
  const declaredRe = /export declare function (\w+)/g;
  while ((m = declaredRe.exec(entryDts))) {
    check(
      runtime.has(m[1]),
      `契约面：api/entry.d.ts 声明了 ${m[1]}()，但 api/index.ts 并未导出它`,
    );
  }
  // 类型本体只能定义在 types.ts：tsconfig.lib-types.json 只编译那一个文件，
  // entry.d.ts 从别处 import 类型会在发布包里解析失败
  check(
    /from "\.\/types"/.test(entryDts) && !/from "\.\/(?!types")/.test(entryDts),
    "契约面：api/entry.d.ts 只能从 ./types 导入类型（别处的类型不进发布的 types.d.ts）",
  );
}

// README 约定 GET scene.pkg 再回退 scenes/scene.pkg。WKWebView 对缺失路径抛
// Failed to fetch，若源码仍先打 scenes/，本机 178 张根目录 pkg 会整场失败。
// 2026-09-03 库化改造：这段逻辑从 scene-mount 搬到 api/source.ts 的 httpSource
// （docs/LIBRARY-PLAN.md §7.4），守卫随逻辑搬家，判据本身不改弱。
{
  const source = fs.readFileSync(path.join(ROOT, "renderer/src/api/source.ts"), "utf8");
  const rootIdx = source.indexOf('"scene.pkg"');
  const nestedIdx = source.indexOf('"scenes/scene.pkg"');
  check(rootIdx >= 0 && nestedIdx > rootIdx, "httpSource 必须先拉根目录 scene.pkg，再试 scenes/scene.pkg");
  check(/catch\s*\([^)]*\)\s*\{[\s\S]{0,160}lastThrow/.test(source), "httpSource 每次 fetch scene.pkg 必须单独 catch（否则 WKWebView 一抛就没回退）");
  check(
    source.includes("读取 scene.pkg 体失败"),
    "httpSource 必须单独接住 arrayBuffer 失败（HTTP 200 后 Failed to fetch 是 body 被掐，不是缺路径）",
  );
  // 松散目录形态（源码工程）：判定只看 project.json 的 file 后缀，且**入口取不到必须
  // 回退 pkg**。全库实测 0 个条目声明 .pkg、351 个声明 scene.json（其中 350 个盘上只有
  // scene.pkg）—— 少了这条回退，那 350 个条目会整场挂掉。判据同源真跑见 verify-loose。
  check(
    /sceneFormOf\(project\) !== "loose"\) return null/.test(source),
    "httpSource.sceneDir 必须在「入口 json 取不到」时返回 null（回退 scene.pkg 的唯一开关）",
  );
  check(
    /function normalizeRelPath/.test(source) && /seg === "\.\."/.test(source),
    "松散读取器必须拒绝 `..` 目录穿越（宿主侧也会拦，这里拦是为了不发注定失败的请求）",
  );
  check(
    /if \(sceneFormOf\(project\) !== "loose"\) return null/.test(source) && /sceneFormOf\(project\)/.test(source),
    "形态判定必须走唯一的纯函数 sceneFormOf（判据与实现同源）",
  );
}

// 松散形态的装配接线：装配期只有 readAsset 一个取资源入口 —— 任何一处退回
// `pkg.getEntry(parsedPkg, …)` 都会让那张贴图/模型在松散形态下静默缺席
// （包形态毫发无损，所以只有拿松散条目 A/B 才看得出）。数值面见 verify-loose。
{
  const mount = fs.readFileSync(path.join(ROOT, "renderer/src/scene/assets.ts"), "utf8");
  const direct = [...mount.matchAll(/pkg\.getEntry\(parsedPkg/g)].length;
  check(direct <= 2, `scene/assets.ts 只剩 readAsset 与 assetExists 两处直接 getEntry（实得 ${direct} 处）`);
  check(
    /sceneDir \? await sceneDir\.read\(name, pkgAbort\.signal\) : pkg\.getEntry\(parsedPkg, name\)/.test(mount),
    "readAsset 必须按形态分流（松散=按名 HTTP、包=零拷贝视图）",
  );
  check(/sceneEntry = await sceneDir\.read\(sceneDir\.entry/.test(mount), "松散形态必须直接用 file 声明的入口，不再猜候选表");
  const types = fs.readFileSync(path.join(ROOT, "renderer/src/api/types.ts"), "utf8");
  check(/export type SceneDirAssets/.test(types) && /sceneDir\?\(signal\?: AbortSignal\)/.test(types), "Source 契约必须暴露可选 sceneDir（可选=不破坏既有宿主实现）");
}

// 超宽场景（3264246690 的 5120×1440）靠 cover 按窗口宽高比裁切。画布 backing
// store 若只在挂载时量一次，窗口改比例后相机仍按旧宽高比算，CSS 再把旧
// framebuffer 拉伸 → 看起来像没适配。渲染循环必须每帧 syncCanvasSize。
{
  const shell = fs.readFileSync(path.join(ROOT, "renderer/src/shell.ts"), "utf8");
  const loopSrc = fs.readFileSync(path.join(ROOT, "renderer/src/scene/loop.ts"), "utf8");
  const media = fs.readFileSync(path.join(ROOT, "renderer/src/media.ts"), "utf8");
  check(/export function syncCanvasSize/.test(shell), "shell.ts 必须导出 syncCanvasSize（画布 backing store 对齐窗口）");
  // 2026-09-03 库化第 2 步：state 单例 → Runtime 实例（rt 首参），守卫模式随之更新
  check(
    /^[ \t]*syncCanvasSize\s*\(\s*rt\s*,\s*c\s*,\s*rt\.cfg\s*\)/m.test(loopSrc),
    "scene/loop.ts 渲染循环必须每帧 syncCanvasSize（窗口改比例后 cover 才跟着裁，否则 CSS 把旧 framebuffer 拉伸）",
  );
  check(
    /^[ \t]*syncCanvasSize\s*\(\s*rt\s*,\s*c\s*,\s*rt\.cfg\s*\)/m.test(media),
    "media.ts 渲染循环必须每帧 syncCanvasSize（媒体壁纸与场景同一条 cover 路径）",
  );
}

// 库形态重挂（setRenderDpr / restore）不得复用已 loseContext 的画布。
//
// clear() 里 renderer.dispose() 调的是 WEBGL_lose_context.loseContext()，
// 按规范同一 canvas 之后 getContext("webgl2") 拿回的还是那个 lost 对象
// （实测 sameObj=true / isContextLost()=true），只有换新 canvas 才能拿到
// 可用上下文。整页渲染器 clear() 时 wrap.innerHTML="" 删掉画布所以不踩；
// 库形态没有 wrap，画布被留下复用 —— 于是「切清晰度后壁纸黑屏且零报错」。
{
  const apiMount = fs.readFileSync(path.join(ROOT, "renderer/src/api/mount.ts"), "utf8");
  const sceneAssets = fs.readFileSync(path.join(ROOT, "renderer/src/scene/assets.ts"), "utf8");
  const media = fs.readFileSync(path.join(ROOT, "renderer/src/media.ts"), "utf8");
  // [2026-10 契约变更] 这条规则从「调用方传 reuse=false」升级为「**函数内部建过就换**」：
  // loseContext 异步生效，任何调用方都可能拿着死画布来（不只是 remountCurrent），
  // 把判断收进 ensureSceneCanvas 才是唯一可靠的位置。守卫跟着契约搬家（不变量 6）。
  check(
    /function ensureSceneCanvas\(el: HTMLElement\): HTMLCanvasElement/.test(apiMount),
    "ensureSceneCanvas 不得再有 reuse 捷径参数（换不换画布由函数自己按 data-webwallgl-gl 判定）",
  );
  check(
    /if \(existing\.getAttribute\("data-webwallgl-gl"\) !== "1"\) return existing;\n\s*existing\.remove\(\);/m.test(apiMount),
    "ensureSceneCanvas 必须「建过 GL 上下文就换画布」（loseContext 后同一 canvas 拿不回可用上下文）",
  );
  check(
    /const remountCurrent\s*=/.test(apiMount),
    "api/mount.ts 必须有 remountCurrent（setRenderDpr / restore 共用的重挂入口）",
  );
  // setRenderDpr / restore 直接 mountWallpaper(rt, rt.cfg) 就会带上死画布
  for (const m of ["setRenderDpr", "restore"]) {
    const body = (apiMount.match(new RegExp(`${m}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n    \\}`)) || [""])[0];
    check(
      body.length > 0 && !/mountWallpaper\(\s*rt\s*,\s*rt\.cfg\s*\)/.test(body),
      `api/mount.ts 的 ${m} 不得直接 mountWallpaper(rt, rt.cfg)（rt.cfg.canvas 的 GL 上下文已被 loseContext 弄死，须走 remountCurrent 换新画布）`,
    );
  }
  // loseContext() 异步生效：clear() 之后同步查 isContextLost() 仍是 false，
  // 靠它判断就会复用一块马上要死的画布（实测症状：场景重挂报
  // shaderSource must be an instance of WebGLShader）。只能按
  // 「建过 GL 上下文就换」这个确定性事实决策。
  {
    const body = (apiMount.match(/const remountCurrent = \(\) => \{[\s\S]*?\n  \};/) || [""])[0];
    check(body.length > 0, "verify-arch 无法定位 remountCurrent 函数体（重构后请同步本检查）");
    const code = body.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    check(
      /ensureSceneCanvas\(\s*el\s*\)/.test(code),
      "remountCurrent 必须走 ensureSceneCanvas 取画布（换新由该函数内部按 GL 标记决定 —— 契约 2026-10 变更）",
    );
    check(
      !/isContextLost\(\)/.test(code),
      "remountCurrent 不得用 isContextLost() 决策：loseContext 异步生效，clear 后同步查恒为 false，会复用马上要死的画布",
    );
    const iClear = code.indexOf("clear(rt)");
    const iEnsure = code.indexOf("ensureSceneCanvas");
    check(
      iClear >= 0 && iEnsure >= 0 && iClear < iEnsure,
      "remountCurrent 必须先 clear(rt) 再换画布：clear 要读 rt.canvas 等旧引用做回收，换早了就漏回收",
    );
  }
  // 两条 WebGL 装配路径都要打标记，否则 isCanvasContextLost 无从判断
  for (const [name, src] of [["scene/assets.ts", sceneAssets], ["media.ts", media]]) {
    check(
      /setAttribute\(\s*["']data-webwallgl-gl["']\s*,\s*["']1["']\s*\)/.test(src),
      `${name} 创建 WebGL2 上下文后必须打 data-webwallgl-gl 标记（供重挂前检测上下文丢失）`,
    );
  }
}

// 视频壁纸走 DOM 直显，不进场景引擎（GL 纹理上传有尺寸上限，4K 源会被降采样
// 后再放大 → 发糊），且必须用 A/B 双元素无缝循环（WebKit 原生 loop 在循环点
// 重置解码管线，实测 3840×2160@60fps 素材最坏帧间隔 84ms；双元素降到 33ms，
// 而进程 RSS 峰值只从 128MB 升到 130MB —— 备用元素平时不赋 src）。
{
  const media = fs.readFileSync(path.join(ROOT, "renderer/src/media.ts"), "utf8");
  const apiMount = fs.readFileSync(path.join(ROOT, "renderer/src/api/mount.ts"), "utf8");
  const rendererJs = fs.readFileSync(path.join(VENDOR, "render/renderer.js"), "utf8");

  // mountMedia 必须在读取 canvas / 建 GL 上下文之前就把 video 分流走
  const mm = (media.match(/export function mountMedia[\s\S]*?\n}/) || [""])[0];
  check(mm.length > 0, "verify-arch 无法定位 mountMedia（重构后请同步本检查）");
  const iVideoBranch = mm.indexOf("mountVideoDom(rt, cfg)");
  const iGetCtx = mm.indexOf('getContext("webgl2"');
  check(
    iVideoBranch >= 0 && iGetCtx >= 0 && iVideoBranch < iGetCtx,
    "mountMedia 必须在建 WebGL2 上下文**之前**把 video 分流到 mountVideoDom（否则白占一个 GL 上下文，且 4K 帧仍走纹理上传被降采样）",
  );
  check(
    /createLoopingVideo\(/.test(media),
    "mountVideoDom 必须用 createLoopingVideo 做 A/B 无缝循环（原生 loop 在循环点冻结 0.1~0.5s）",
  );
  // 库形态没有 rt.wrap，只 appendChild 到它等于元素永远看不见
  check(
    /function resolveVideoContainer/.test(media),
    "mountVideoDom 必须经 resolveVideoContainer 定位挂载点（库形态没有 rt.wrap，直接 rt.wrap?.appendChild 是 no-op）",
  );
  // DOM 路径没有渲染循环：不显式上报首帧，库入口的 mount() 会永久挂起
  check(
    /const signalFirstFrame/.test(media) && /rt\.onFirstFrame = undefined/.test(media),
    "mountVideoDom 必须显式触发 onFirstFrame（DOM 路径无渲染循环，不报首帧则 mount() 的 Promise 永久挂起）",
  );
  // frameStats 按 frameMeter.last 的新鲜度判活，不打点会一直报 fps=0/running=false
  check(
    /const pumpFrames/.test(media) && /markFrame\(rt, performance\.now\(\)\)/.test(media),
    "mountVideoDom 必须持续 markFrame 打点（否则 instance.stats 恒报 running=false，宿主健康检查误判）",
  );
  // 实测 WKWebView 里 rvfc 存在却从不回调，判活不能**只**依赖它。
  // rVFC 作为按真实呈现帧打点的增强路径可以存在，但 rAF 兜底必须并存：
  // WKWebView（rVFC 0 回调）就靠 rAF 维持判活。
  {
    const pump = (media.match(/const pumpFrames = [\s\S]*?\n  \};/) || [""])[0];
    const code = pump.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const hasRafFallback = /requestAnimationFrame\(step\)/.test(code) && /mark\(el\)/.test(code);
    check(
      hasRafFallback,
      "pumpFrames 必须有 rAF 兜底打点（实测 WKWebView 里 requestVideoFrameCallback 存在却从不回调，单靠它判活会永远失败）",
    );
  }
  // 四个实时控制 API 都得覆盖 videoPairs，否则对视频壁纸静默失效
  for (const [m, why] of [
    ["pause", "暂停"],
    ["resume", "恢复（还要重启预热调度的 rAF，否则第一圈退回原生 loop）"],
    ["setVolume", "音量（pair 自己管备用侧静音防双声）"],
    ["setFit", "显示模式（双元素时两个 <video> 都要改，否则交接后 fit 变回旧值）"],
  ]) {
    const body = (apiMount.match(new RegExp(`${m}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n    \\}`)) || [""])[0];
    check(
      body.length > 0 && /videoPairs/.test(body),
      `api/mount.ts 的 ${m} 必须处理 rt.videoPairs（${why}）`,
    );
  }
  // 视频不用 GL：重挂时不该去换画布
  {
    const rc = (apiMount.match(/const remountCurrent = \(\) => \{[\s\S]*?\n  \};/) || [""])[0];
    check(
      /"video"/.test(rc),
      "remountCurrent 必须把 video 与 web 一并排除在换画布之外（DOM 直显不碰 GL 上下文）",
    );
  }
  // 视频纹理上限不得写死成小于典型渲染目标的值
  check(
    !/const MAX_DIM = 2048/.test(rendererJs),
    "renderer.js 不得用固定 MAX_DIM=2048 限制视频纹理（比 Retina 渲染目标还小，4K 源被降到 2048 再放大 → 发糊）",
  );
  check(
    /VIDEO_TEX_HARD_CAP/.test(rendererJs) && /MAX_TEXTURE_SIZE/.test(rendererJs),
    "renderer.js 视频纹理上限必须取 min(硬件 MAX_TEXTURE_SIZE, 渲染目标长边, VIDEO_TEX_HARD_CAP)",
  );
}

// Vite async middleware 在 Promise resolve 时若 body 还在传，html-fallback
// 会掐掉大 scene.pkg。必须等可读流结束，禁止 createReadStream().pipe(res) 立刻返回。
{
  const host = fs.readFileSync(path.join(ROOT, "host/wallpaper-host.ts"), "utf8");
  check(/function pipeFile/.test(host), "wallpaper-host 必须以 pipeFile 等流结束后再结束 middleware");
  check(
    !/createReadStream\([^)]*\)\.pipe\(\s*res\s*\)/.test(host),
    "wallpaper-host 不得 createReadStream().pipe(res) 后立刻返回（8MB+ scene.pkg 会被 Vite 掐掉）",
  );
}

// 互动声音/视频：startsilent 不得一律 play；getVideoTexture 不得恒 null。
// 2887099508 一加载就 video play fail AbortError、点耳朵没声音，就是这两处 stub。
{
  const mount = readSceneSources({ includeEditorControls: false });
  const textSrc = fs.readFileSync(path.join(VENDOR, "render/text.js"), "utf8");
  check(
    /soundprops\?\.startsilent/.test(mount),
    "scene-mount 声音层必须按 startsilent 决定是否自动 play",
  );
  check(
    /soundCtl/.test(mount) && /videoCtl/.test(mount) && /soundCtl/.test(textSrc) && /getVideoTexture/.test(textSrc),
    "声音/视频控制必须接到图层 soundCtl/videoCtl（脚本 thisLayer.play / getVideoTexture）",
  );
  check(
    !/getVideoTexture:\s*\(\)\s*=>\s*null/.test(textSrc),
    "getVideoTexture 不得恒返回 null（语料 init 里 video.stop() 不判空）",
  );
}

// pause/resume/改自定义配置不得整包重挂；大 pkg 不得每入口再拷一份。
{
  const main = fs.readFileSync(path.join(ROOT, "renderer/src/main.ts"), "utf8");
  const mount = readSceneSources({ includeEditorControls: false });
  const container = fs.readFileSync(path.join(VENDOR, "pkg/container.js"), "utf8");
  const host = fs.readFileSync(path.join(ROOT, "host/wallpaper-host.ts"), "utf8");
  const resume = (main.match(/  resume\(\) \{[\s\S]*?\n  \w+\(/) || [""])[0];
  check(
    resume.length > 0 && !/mount(Wallpaper)?\(\s*rt,?\s*rt\.cfg\s*\)/.test(resume),
    "resume 不得整包重挂（应重启 rAF / 恢复当时在播的媒体）",
  );
  check(
    !/if \(rt\.cfg\.type === "scene"\) mountWallpaper\(rt, rt\.cfg\)/.test(main),
    "updateWebProps 不得对场景壁纸整包重挂（应就地改效果链与 applyUserProperties）",
  );
  check(
    /rt\.sceneCtl/.test(main) && /applyUserProperties/.test(main) && /sceneCtl/.test(mount),
    "pause/resume/updateWebProps 必须接到 sceneCtl（渲染循环闭包在 scene-mount 里）",
  );
  check(
    /scene cache hit/.test(mount) && /sceneCache/.test(mount),
    "scene-mount 必须缓存已读完的场景来源（同壁纸暂停/重挂不要再拉 100MB+；松散形态同理，缓存读取器）",
  );
  check(
    !/\.subarray\(\s*start\s*,\s*end\s*\)\.slice\(\s*\)/.test(container),
    "getEntry 不得 .slice() 复制整段入口（大 pkg 峰值内存会翻倍）",
  );
  check(
    /ETag/.test(host) && /max-age/.test(host),
    "wallpaper-host 静态资源必须带 ETag / max-age（刷新时大 pkg 走 304 或磁盘缓存）",
  );
  check(
    /applyLiveProps/.test(mount) && /resolveUserProps/.test(mount) && /mergeUserPropertyValues/.test(mount),
    "scene-mount 必须就地 resolveUserProps + applyUserProperties 热更属性",
  );
}

// 公共包 / 编辑器包的契约面（docs/EDITOR-PLAN.md §0.5）：规则与 api/index.ts ↔
// entry.d.ts 相同 —— 导出清单机器比对 + 类型本体只能来自 ./types，外加一条分层
// 断言：公共包只准依赖引擎与 ./types，触碰装配层即分层倒置（底座反依赖编排）。
{
  const coreTs = fs.readFileSync(path.join(ROOT, "renderer/src/api/core.ts"), "utf8");
  const coreDts = fs.readFileSync(path.join(ROOT, "renderer/src/api/core.d.ts"), "utf8");
  const runtime = new Set();
  const reExportRe = /export\s+\{([^}]*)\}\s+from/g;
  let m;
  while ((m = reExportRe.exec(coreTs))) {
    if (/export\s+type\s*\{/.test(coreTs.slice(Math.max(0, m.index - 20), m.index + m[0].length))) continue;
    for (const raw of m[1].split(",")) {
      const name = raw.trim().split(/\s+as\s+/).pop()?.trim();
      if (name && !name.startsWith("type ")) runtime.add(name);
    }
  }
  check(runtime.size > 0, "契约面：无法从 api/core.ts 解析出运行时导出清单");
  for (const name of runtime) {
    check(
      new RegExp(`export declare (?:function|const) ${name}\\b`).test(coreDts),
      `契约面：api/core.ts 导出了 ${name}，但 api/core.d.ts 未声明 —— 消费方 import 会 TS2305`,
    );
  }
  for (const d of coreDts.matchAll(/export declare (?:function|const) (\w+)/g)) {
    check(runtime.has(d[1]), `契约面：api/core.d.ts 声明了 ${d[1]}，但 api/core.ts 并未导出它`);
  }
  check(
    /from "\.\/types"/.test(coreDts) && !/from "\.\/(?!types")/.test(coreDts),
    "契约面：api/core.d.ts 只能从 ./types 导入类型（别处的类型不进发布的 types.d.ts）",
  );
  for (const spec of [...coreTs.matchAll(/from\s+["']([^"']+)["']/g)].map((x) => x[1])) {
    check(
      /^(\.\.\/)+vendor\//.test(spec) || spec === "./types",
      `api/core.ts 不得 import 引擎与 ./types 之外的模块 —— "${spec}"（公共包反依赖装配层 = 分层倒置）`,
    );
  }
  const editorTs = fs.readFileSync(path.join(ROOT, "renderer/src/api/editor.ts"), "utf8");
  check(
    /export\s+\*\s+from\s+["']\.\/index["']/.test(editorTs),
    "api/editor.ts 必须 export * from ./index（编辑器包 = 播放包超集，见 EDITOR-PLAN §0.5）",
  );
  const editorDts = fs.readFileSync(path.join(ROOT, "renderer/src/api/editor.d.ts"), "utf8");
  check(
    /export\s+\*\s+from\s+["']\.\/webwallgl["']/.test(editorDts),
    "api/editor.d.ts 必须 re-export 播放包类型（./webwallgl），编辑器包与播放包类型不许分叉",
  );
  // 编辑器专属运行时导出：editor.ts 的 `export { … } from` ↔ editor.d.ts 的 declare 双向比对
  const edRuntime = new Set();
  for (const em of editorTs.matchAll(/export\s+\{([^}]*)\}\s+from/g)) {
    for (const raw of em[1].split(",")) {
      // 剥整行注释与拖尾逗号。注意不能只对单条 item 做 `//` 到行尾的截断：
      // 一条 item 可能是「整行注释 + 下一行名字」的融合体（名字自己不带行注释），
      // `//.*$` 会把融合体里的名字一起吃掉 ⇒ 该导出永远进不了 edRuntime，
      // d.ts 侧被误报「未导出」（task-33 轮在 mdlClipTrack 上实际触发）。
      const name = raw
        .split("\n")
        .filter((line) => !line.trim().startsWith("//"))
        .join("\n")
        .trim()
        .split(/\s+as\s+/)
        .pop()
        ?.trim()
        .replace(/,+$/, "")
        .trim();
      if (name) edRuntime.add(name);
    }
  }
  for (const name of edRuntime) {
    check(
      new RegExp(`export declare (?:function|const) ${name}\\b`).test(editorDts),
      `契约面：api/editor.ts 导出了 ${name}，但 api/editor.d.ts 未声明 —— 消费方 import 会 TS2305`,
    );
  }
  for (const d of editorDts.matchAll(/export declare (?:function|const) (\w+)/g)) {
    check(edRuntime.has(d[1]), `契约面：api/editor.d.ts 声明了 ${d[1]}，但 api/editor.ts 并未导出它`);
  }
  check(
    !/from "\.\/(?!types"|webwallgl")/.test(editorDts),
    "契约面：api/editor.d.ts 只能从 ./types 导入类型、从 ./webwallgl re-export",
  );
}

// ---------- 壁纸库分类：规则只有一份，且与原生 library.rs 对齐 ----------
// host/wallpaper-host.ts 与 scripts/perf-bench.mjs 各写一份判据时两份都比原生弱
// （不认 gifscene.pkg、不做内容推断）⇒ 843532366（GIF 导入模板场景，包名 gifscene.pkg）
// 与 4_15488492008902（无 project.json 的单文件 mp4）在测试台的**任何标签里都不显示**：
// 原生 app.db 是 321 场景 / 11 视频 / 26 网页，测试台列表只有 320 / 10 / 26。
// 规则已抽进 host/we-library-scan.mjs，两个调用方共用（纯函数，可直接跑夹具）。
{
  const scan = await import(pathToFileURL(path.join(ROOT, "host/we-library-scan.mjs")).href);
  const cases = [
    ["声明的类型优先于内容探测（含大写 Scene）", scan.classifyWallpaper({ declared: "Scene", hasScene: true }), "scene"],
    ["场景包布局 gifscene.pkg 也要算 scene（843532366）", scan.classifyWallpaper({ hasScene: true, names: ["gifscene.pkg", "preview.jpg"] }), "scene"],
    ["无 project.json 的单文件视频按扩展名判 video", scan.classifyWallpaper({ names: ["4_15488492008902.mp4", "preview.png"] }), "video"],
    ["preview.* 是封面，不参与类型推断", scan.classifyWallpaper({ names: ["preview.gif"] }), "image"],
    ["index.html 与场景包同时存在时按原生顺序取 web", scan.classifyWallpaper({ hasWebEntry: true, hasScene: true, names: ["index.html"] }), "web"],
    ["视频/图片混合目录取 video（原生 rank）", scan.classifyWallpaper({ names: ["a.png", "b.gif", "c.mp4"] }), "video"],
    ["什么都没有时兜底 image（原生 best.unwrap_or(image)）", scan.classifyWallpaper({ names: [] }), "image"],
    ["白名单外的 type 值要落到内容推断", scan.classifyWallpaper({ declared: "weird", names: ["a.png"] }), "image"],
    ["入口文件：无声明时按名排序取第一个视频", scan.pickEntryFile({ type: "video", names: ["b.mp4", "A.mp4", "preview.png"] }), "A.mp4"],
    ["入口文件：project.json 声明的优先", scan.pickEntryFile({ declared: "own.mp4", type: "video", names: ["a.mp4"] }), "own.mp4"],
    ["封面按 PREVIEW_EXTS 优先级且大小写不敏感", scan.pickPreviewFile(["x.png", "PREVIEW.PNG"]), "PREVIEW.PNG"],
  ];
  for (const [what, got, want] of cases) check(got === want, `${what}：期望 ${want}，实得 ${got}`);
  check(
    scan.SCENE_PKG_PATHS.includes("gifscene.pkg"),
    "SCENE_PKG_PATHS 必须含 gifscene.pkg（WE 的 GIF 导入模板场景，渲染器 PKG_PATHS 也认）",
  );
  const hostScanSrc = fs.readFileSync(path.join(ROOT, "host/wallpaper-host.ts"), "utf8");
  check(
    /we-library-scan/.test(hostScanSrc) && /classifyWallpaper/.test(hostScanSrc),
    "wallpaper-host 扫库必须用共用分类模块（别在端点里另写一份判据）",
  );
  const benchScanSrc = fs.readFileSync(path.join(ROOT, "scripts/perf-bench.mjs"), "utf8");
  check(
    /we-library-scan/.test(benchScanSrc) && /classifyWallpaper/.test(benchScanSrc),
    "perf-bench 扫库必须用共用分类模块（否则与测试台 / 原生三份判据发散）",
  );
}

// ---------- M12 / B1 B2 B3：增量装配 + overlay 通道（引擎写测） ----------
// 为什么值得一条结构断言：M12 新增的两个纯模块（数组手术 / overlay 几何）是**离线
// 判据的唯一驱动面** —— 它们一旦 import 了引擎 vendor 或 DOM，verify-editor 的
// 离线段就再也跑不起来（会连带把 1154 项里的一大片判据拖成「必须在浏览器里跑」）。
// 同时确认公开面确实挂在 api/editor.ts 上：页面侧只准 import renderer/src/api/*.
{
  const { pathToFileURL: toUrl } = await import("node:url");
  const pureMods = [
    ["renderer/src/editor/layer-order.ts", ["insertLayerAt", "detachLayer", "moveLayerTo", "moveLayerToIndex", "shiftLayer", "collectSubtreeIds", "layerIndexOf"]],
    ["renderer/src/editor/overlay.ts", ["normalizeOverlayMode", "overlaySegments", "outlineSegments", "gizmoSegments", "segmentCount"]],
  ];
  for (const [rel, need] of pureMods) {
    const abs = path.join(ROOT, rel);
    let mod = null;
    try {
      mod = await import(toUrl(abs).href);
    } catch (e) {
      check(false, `M12 纯模块必须能被 Node 直接加载（离线判据的驱动面）：${rel} —— ${String(e && e.message)}`);
      continue;
    }
    for (const name of need) check(typeof mod[name] === "function", `M12 ${rel} 必须导出 ${name}`);
    const src = fs.readFileSync(abs, "utf8");
    check(
      !/from\s+"[^"]*we-scene/.test(src) && !/\b(window|document)\s*\./.test(src),
      `M12 ${rel} 必须是纯模块（不得 import 引擎 vendor、不得碰 window/document）`,
    );
  }
  // overlay-gl 允许用 WebGL 类型，但**不得在模块顶层**求值 DOM / 建上下文
  const glSrc = fs.readFileSync(path.join(ROOT, "renderer/src/editor/overlay-gl.ts"), "utf8");
  check(
    !/^\s*(?:const|let|var)\s+\w+\s*=\s*(?:window|document)\b/m.test(glSrc),
    "M12 overlay-gl.ts 不得在顶层求值 window/document（GL 上下文只能由 createOverlayPass 收进来）",
  );
  // 公开面：四个新类型 + 九个新成员必须出现在编辑器包出口
  const editorApi = fs.readFileSync(path.join(ROOT, "renderer/src/api/editor.ts"), "utf8");
  for (const t of ["EditorOverlayMode", "EditorOverlayStats", "EditorLayerAddSpec", "EditorHotAddCheck"]) {
    check(editorApi.includes(t), `M12 新类型 ${t} 必须从 renderer/src/api/editor.ts 出口导出（页面不许 import 深层实现）`);
  }
  const baseSceneFiles = [
    "renderer/src/scene-mount.ts",
    "renderer/src/scene/stage-types.ts",
    "renderer/src/scene/assets.ts",
    "renderer/src/scene/audio.ts",
    "renderer/src/scene/textures.ts",
    "renderer/src/scene/particles.ts",
    "renderer/src/scene/puppets.ts",
    "renderer/src/scene/scripts.ts",
    "renderer/src/scene/loop.ts",
  ];
  const editorControlsSrc = fs.readFileSync(path.join(ROOT, "renderer/src/scene/editor-controls.ts"), "utf8");
  for (const rel of baseSceneFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const badImport =
      /from\s+["'][^"']*\/editor\//.test(src) ||
      /from\s+["'][^"']*editor-controls["']/.test(src) ||
      /^\s*import\s+[^;]*\b(fsr31|video-webcodecs|tex-write)\b/m.test(src);
    check(
      !badImport,
      `M4 隔离：基础场景模块 ${rel} 不得静态导入 editor/* / editor-controls / fsr31 / video-webcodecs / tex-write`,
    );
  }
  for (const m of ["setOverlayMode", "getOverlayStats", "canHotAddLayer", "addLayer", "removeLayer", "reorderLayer", "setLayerScript"]) {
    check(editorControlsSrc.includes(m), `M12 引擎控制面必须实现 ${m}（renderer/src/scene/editor-controls.ts）`);
  }

  // B7（相机路径）：新增的编辑器侧读写面同样必须离线可加载、不碰 DOM；并且**必须复用引擎
  // 那份已对齐 SceneCameraPath::TickQueue 的时钟**，自建第二套 tick / 选段会让「面板里看到的
  // 运镜」和「运行时播出来的运镜」悄悄分叉。公开面落在 api/editor.ts 上（与 api/types.ts 同批改，
  // 对应计划 §4 交汇纪律 2）。
  {
    const rel = "renderer/src/editor/camera-path.ts";
    const abs = path.join(ROOT, rel);
    let mod = null;
    try {
      mod = await import(toUrl(abs).href);
    } catch (e) {
      check(false, `M12/B7 读写面必须能被 Node 直接加载（离线判据的驱动面）：${rel} —— ${String(e && e.message)}`);
    }
    if (mod) {
      const need = [
        "normalizeQueueMode",
        "kindOfCameraPathDoc",
        "describeCameraPath",
        "sampleCameraPath",
        "resolveCameraFovZoom",
        "readQueueMode",
        "writeQueueMode",
        "moveCameraPathClip",
        "removeCameraPathClip",
      ];
      for (const name of need) check(typeof mod[name] === "function", `M12/B7 ${rel} 必须导出 ${name}`);
      const src = fs.readFileSync(abs, "utf8");
      check(!/\b(window|document)\s*\./.test(src), `M12/B7 ${rel} 不得碰 window/document（离线判据与引擎侧都要能直接跑）`);
      check(
        /from\s+"\.\.\/\.\.\/vendor\/we-scene\/render\/camera-path\.js"/.test(src),
        `M12/B7 ${rel} 必须复用引擎 render/camera-path.js 的时钟（不得自建第二套 tick / 选段）`,
      );
    }
    for (const n of ["CameraQueueMode", "CameraPathKind", "CameraPathClipInfo", "CameraPathReport", "CameraPathPose", "CameraFovZoom"]) {
      check(editorApi.includes(n), `M12/B7 新类型 ${n} 必须从 renderer/src/api/editor.ts 出口导出（页面不许 import 深层实现）`);
    }
  }
}

// ---------- 门禁 20：GLSL 独立成 .glsl 文件（issue #14） ----------
{
  // JS/TS 里不再内联 GLSL 模板串：着色器统一走 editor/shaders/ 与 renderer/src/editor/shaders/ 的 .glsl；
  // 打包时由 scripts/lib/glsl-plugin.mjs 剥掉 GLSL 注释/空行（WE 契约注释 `// {"material":…}` 除外）。
  const glslRoots = ["editor", "renderer/src", "host", "shared"];
  const badInline = [];
  const scanGlsl = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) scanGlsl(p);
      else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) {
        const s = fs.readFileSync(p, "utf8");
        // 内联 GLSL 判据：模板串里同时有 uniform 声明与 GLSL 主输出/引擎内建
        for (const m of s.matchAll(/`([^`]*\buniform\s+\w+\s+\w+[^`]*)`/g)) {
          if (/gl_FragColor|gl_Position|texSample2D|texture2D|g_ModelViewProjectionMatrix|g_Texture0\b/.test(m[1])) {
            badInline.push(`${p} : ${m[1].slice(0, 60).replace(/\s+/g, " ")}…`);
            break;
          }
        }
      }
    }
  };
  for (const root of glslRoots) if (fs.existsSync(root)) scanGlsl(root);
  check(
    badInline.length === 0,
    "GLSL 全部独立成 .glsl 文件（issue #14）：JS/TS 里不再内联着色器模板串",
    badInline.length ? `违规 ${badInline.length} 处：${badInline.slice(0, 3).join(" ; ")}` : "",
  );

  // 门禁 20.1：构建产物剥掉 GLSL 注释/空行（契约注释保留，署名注释随工程自包含）
  const libDirs = ["dist/lib", "dist/lib-core", "dist/lib-editor"].filter((d) => fs.existsSync(d));
  if (libDirs.length) {
    const distHits = [];
    for (const dir of libDirs) {
      for (const f of fs.readdirSync(dir)) {
        if (!/\.(?:mjs|js)$/.test(f)) continue;
        const txt = fs.readFileSync(path.join(dir, f), "utf8");
        if (/\/\/[ \t]*原作作者|\/\/[ \t]*版权与出处/.test(txt)) distHits.push(`${dir}/${f}（署名注释残留）`);
      }
    }
    check(distHits.length === 0, "构建产物剥掉 GLSL 注释/空行（契约注释保留）", distHits.join(","));
  }
}

// ---------- 门禁 21：GL_MAX_TEXTURE_SIZE 直查白名单（perf P0，docs/PERF-PLAN-2026-11.md §2） ----------
{
  // 稳态热路径（视频/动图逐帧上传、合成源钳制）只读 createRenderer 的 maxTextureSize
  // 缓存；全文件直查 GL 的白名单只有两处：创建时初始化 + 合成源惰性兜底。
  // 新增直查（尤其 renderLayer 的逐帧上传路径）会让多视频层壁纸稳态 CPU 回升 ——
  // 请改读缓存；确需新位点时更新这里的上限并注释写明。
  const rendererSrc = fs.readFileSync(path.join(VENDOR, "render/renderer.js"), "utf8");
  const direct = rendererSrc.split("getParameter(gl.MAX_TEXTURE_SIZE)").length - 1;
  check(
    direct <= 2,
    `GL_MAX_TEXTURE_SIZE 直查白名单（perf P0）：render/renderer.js 直查 ${direct} 处（上限 2：创建时初始化 + 合成源惰性兜底）—— 逐帧路径读 maxTextureSize 缓存`,
  );
}

// ---------- 汇总 ----------
if (errors.length) {
  console.error(`verify-arch：${errors.length} 处边界破坏`);
  for (const e of errors) console.error("  ✗ " + e);
  process.exit(1);
}
console.log(`verify-arch：边界完好（${jsFiles.length} 个引擎模块全部 Node 可加载，依赖方向与契约面无违规）`);
