#!/usr/bin/env node
/**
 * 效果 shader 转译的离线校验：不依赖浏览器、不依赖 WebGL。
 *
 * 为什么需要它：WE 的公共 shader 头（common_blending.h / common_perspective.h …）
 * **一个都不在 pkg 里**（全库 6872 个条目，.h/.inc/.glsl/.hlsl 数量为 0）。
 * 缺头时 hlsl2glsl 只插一行 `// [include 缺失]` 继续，产出的 GLSL 编不过，
 * renderLayer 又只是 console.warn 跳过**整个效果** —— 画面照常出，
 * 只是水波/色调/模糊全都没了，肉眼极难发现是哪一层丢了。
 * 所以判据必须是「转译产物里没有未定义符号」，而不是「渲染没报错」。
 *
 * 校验三项（都是纯文本/数值，可进 CI）：
 *   1. include 全部可解析（无 `[include 缺失]` 残留）；
 *   2. 无未定义符号残留 —— 被调用但既非 GLSL ES 内建、又非本文件定义、
 *      也不在我们提供的公共头里的标识符；
 *   3. 无未改写的 HLSL 方言残留（mul( / CAST* / atan2 / fmod / ddx / ddy …）
 *      与结构性检查（括号配对、#if 栈平衡）。
 *
 * 用法：
 *   node scripts/verify-shaders.mjs              全部
 *   node scripts/verify-shaders.mjs --undefined   只列未定义符号汇总
 *   node scripts/verify-shaders.mjs --item 3299228616
 *   WE_LIBRARY=/path/to/wallpapers node scripts/verify-shaders.mjs
 *
 * 退出码非 0 表示发现问题。
 */
import { parsePkg, getEntry } from "../renderer/vendor/we-scene/pkg/container.js";
import fs from "node:fs";
import { stripComments as stripCommentsShared } from "./lib/source-scan.mjs";
import { join } from "node:path";

import { CORE_MODE, LIB, ROOT, imp, hasLibrary, skipCorpus, readSceneSources, readRendererSources } from "./lib/verify-kit.mjs";
const { hlsl2glsl } = await imp("renderer/vendor/we-scene/render/hlsl2glsl.js");
const { WE_SHADER_HEADERS } = await imp("renderer/vendor/we-scene/headers.ts");
const { WE_BUILTIN_SHADERS } = await imp("renderer/vendor/we-scene/shaders-builtin.ts");

const argv = process.argv.slice(2);
const onlyItem = (() => {
  const i = argv.indexOf("--item");
  return i >= 0 ? argv[i + 1] : null;
})();
const listUndefined = argv.includes("--undefined");

// ---------- scene.pkg 读取（container.js 的最小子集，与 verify-text.mjs 同源） ----------

const readText = (b) => new TextDecoder().decode(b).replace(/^\uFEFF/, "");

// 与 scene-mount 的 shaderResolver 同语义：pkg 内嵌优先 → 重建公共头 →
// **引擎内置 shader 的本仓实现**（`shaders-builtin.ts`，eagleflag 的 `flag`）。
// 最后那档只在开发机上才有的 local-assets 不在这里复刻：判据必须离线可复现，
// 而内置实现是仓内资产、任何机器都拿得到。
function makeResolver(pkg) {
  return (rel) => {
    const inner = rel.startsWith("shaders/") ? rel : "shaders/" + rel;
    const file = rel.startsWith("shaders/") ? rel.slice("shaders/".length) : rel;
    const e = getEntry(pkg, inner);
    if (e) return readText(e);
    return WE_SHADER_HEADERS[file] ?? WE_BUILTIN_SHADERS[file] ?? null;
  };
}

// ---------- GLSL ES 3.0 内建 ----------

const GLSL_BUILTINS = new Set([
  // 数学
  "radians","degrees","sin","cos","tan","asin","acos","atan","sinh","cosh","tanh",
  "asinh","acosh","atanh","pow","exp","log","exp2","log2","sqrt","inversesqrt",
  "abs","sign","floor","trunc","round","roundEven","ceil","fract","mod","modf",
  "min","max","clamp","mix","step","smoothstep","isnan","isinf",
  "floatBitsToInt","floatBitsToUint","intBitsToFloat","uintBitsToFloat",
  "fma","frexp","ldexp",
  // 几何
  "length","distance","dot","cross","normalize","faceforward","reflect","refract",
  // 矩阵
  "matrixCompMult","outerProduct","transpose","determinant","inverse",
  // 向量关系
  "lessThan","lessThanEqual","greaterThan","greaterThanEqual","equal","notEqual",
  "any","all","not",
  // 纹理
  "texture","textureProj","textureLod","textureOffset","texelFetch","texelFetchOffset",
  "textureProjOffset","textureLodOffset","textureProjLod","textureProjLodOffset",
  "textureGrad","textureGradOffset","textureProjGrad","textureProjGradOffset",
  "textureSize","textureQueryLod",
  // 导数（片元）
  "dFdx","dFdy","fwidth",
  // 打包
  "packSnorm2x16","unpackSnorm2x16","packUnorm2x16","unpackUnorm2x16",
  "packHalf2x16","unpackHalf2x16",
  // 构造/类型（作为「调用」出现）
  "vec2","vec3","vec4","ivec2","ivec3","ivec4","uvec2","uvec3","uvec4",
  "bvec2","bvec3","bvec4","mat2","mat3","mat4",
  "mat2x2","mat2x3","mat2x4","mat3x2","mat3x3","mat3x4","mat4x2","mat4x3","mat4x4",
  "float","int","uint","bool",
  // 控制流关键字（`if (`/`for (` 会被朴素扫描当成调用）
  "if","for","while","switch","return","do","else",
]);

// ---------- 未定义符号扫描 ----------

function stripComments(src) {
  // 保留换行，便于报行号。
  // 实现换成 scripts/lib/source-scan.mjs 的**字符串感知**版：朴素正则会把字符串里的
  // `/*` 当成块注释开头，一路吃到后面某个 `*/`，反而删掉真代码（本轮实测踩到 —— 见
  // 该文件头注）。行号保留的语义不变。
  const stripped = stripCommentsShared(src);
  const rawLines = src.split("\n").length;
  const outLines = stripped.split("\n");
  // 行数一致时原样返回；不一致说明有多行块注释被压掉，补足换行以维持行号
  if (outLines.length === rawLines) return stripped;
  return outLines.join("\n") + "\n".repeat(Math.max(0, rawLines - outLines.length));
}

// 本文件内定义的函数名：`TYPE NAME(` 后跟 { 或 ;（含 struct 返回类型），以及函数宏
function localDefinitions(code) {
  const defined = new Set();
  // 函数定义/前置声明：<返回类型> <名字>(...) 之后是 { 或 ;
  const re = /\b([A-Za-z_]\w*)\s+([A-Za-z_]\w*)\s*\(([^;{)]*)\)\s*([;{])/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    // 排除控制流误命中（如 `else if (x) {`）
    if (GLSL_BUILTINS.has(m[2])) continue;
    if (["return", "else", "case", "default"].includes(m[1])) continue;
    defined.add(m[2]);
  }
  // struct 名（当构造函数用）
  const sre = /\bstruct\s+([A-Za-z_]\w*)/g;
  while ((m = sre.exec(code)) !== null) defined.add(m[1]);
  // 函数宏
  const dre = /^[ \t]*#define[ \t]+([A-Za-z_]\w*)\s*\(/gm;
  while ((m = dre.exec(code)) !== null) defined.add(m[1]);
  return defined;
}

// 局部变量名（避免把 `float foo` 后的 `foo(` 误判——实际极少，但也避免把
// 形如 `myVar (a + b)` 的表达式当调用）
function calledNames(code) {
  const out = new Map(); // name -> 首次出现行号
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*#/.test(line)) continue; // 预处理行单独处理
    const re = /\b([A-Za-z_]\w*)\s*\(/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      const name = m[1];
      // 排除「声明」形式：类型名紧跟其前（`float foo(` 是定义不是调用）
      const before = line.slice(0, m.index).trimEnd();
      if (/\b(float|int|uint|bool|void|vec[234]|ivec[234]|uvec[234]|bvec[234]|mat[234](x[234])?|struct)\s*$/.test(before)) continue;
      if (!out.has(name)) out.set(name, i + 1);
    }
  }
  return out;
}

// 宏（非函数）也可能未定义：`#if X`、以及代码里裸用的常量宏（M_PI 等）
function undefinedMacros(code, providedMacros) {
  const missing = new Map();
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*#/.test(line)) continue;
    const re = /\b(M_PI|M_PI_2|M_PI_F|FORMAT_R8|FORMAT_RG88|logOf10)\b/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      if (providedMacros.has(m[1])) continue;
      if (!missing.has(m[1])) missing.set(m[1], i + 1);
    }
  }
  return missing;
}

function providedMacroNames() {
  const names = new Set();
  for (const src of Object.values(WE_SHADER_HEADERS)) {
    const re = /^[ \t]*#define[ \t]+([A-Za-z_]\w*)/gm;
    let m;
    while ((m = re.exec(src)) !== null) names.add(m[1]);
  }
  return names;
}

// 结构性检查：括号配对、#if 栈平衡
function structuralIssues(code) {
  const issues = [];
  let depth = 0;
  for (const ch of code) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (depth < 0) break;
  }
  if (depth !== 0) issues.push(`圆括号不配对（净 ${depth}）`);
  let brace = 0;
  for (const ch of code) {
    if (ch === "{") brace++;
    else if (ch === "}") brace--;
  }
  if (brace !== 0) issues.push(`花括号不配对（净 ${brace}）`);
  let ifDepth = 0;
  for (const line of code.split("\n")) {
    const t = line.trim();
    if (/^#if(def|ndef)?\b/.test(t)) ifDepth++;
    else if (/^#endif\b/.test(t)) ifDepth--;
  }
  if (ifDepth !== 0) issues.push(`#if/#endif 不平衡（净 ${ifDepth}）`);

  // [we-scene patch] 整型循环边界被赋成 float。
  // HLSL 允许 `for (int i = someFloat; i < someFloat; ...)` 隐式收窄，
  // GLSL ES 3.00 **不允许** —— 整个 pass 编译失败，被「编译失败跳过该 pass」的
  // 兜底整趟丢掉：效果完全不出现，控制台还什么都不报
  // （2872267921 人物头部的音乐发光圆环即如此整个消失）。
  // 转译器现在会给这类裸 float 标识符套上 int()，这里守住它别退回去。
  {
    const floats = new Set();
    for (const m of code.matchAll(/\b(?:uniform[ \t]+)?(?:highp|mediump|lowp)?[ \t]*float[ \t]+([A-Za-z_]\w*)[ \t]*[;=]/g)) {
      floats.add(m[1]);
    }
    if (floats.size) {
      const re = /for\s*\(\s*(?:int|uint)\s+(\w+)\s*=\s*([^;]+);\s*\1\s*[<>]=?\s*([^;]+);/g;
      let m;
      while ((m = re.exec(code)) !== null) {
        for (const side of [m[2], m[3]]) {
          const name = side.trim().replace(/^-\s*/, "");
          if (/^[A-Za-z_]\w*$/.test(name) && floats.has(name)) {
            issues.push(`整型循环边界是 float 标识符 '${name}'（GLSL ES 3.00 无隐式收窄，整个 pass 会编译失败）`);
          }
        }
      }
    }
  }

  // [we-scene patch] float 一维数组残留二维下标。
  // WE 的 g_AudioSpectrum64* 在引擎侧是 float4[N/4]，作者写成 float[N] 再用
  // arr[i/4][i%4]；GLSL 的 float[N] 上这是编译错误，整个音频环 pass 被跳过，
  // solid 白底按 Add 合成 = 白矩形（3784370784）。
  {
    const arrs = new Set();
    for (const m of code.matchAll(/\bfloat\s+([A-Za-z_]\w*)\s*\[/g)) arrs.add(m[1]);
    for (const name of arrs) {
      const re = new RegExp("\\b" + name + "\\s*\\[[^\\]]+\\]\\s*\\[");
      if (re.test(code)) {
        issues.push(`float 数组 ${name} 残留二维下标（GLSL 无法编译，效果 pass 会被跳过）`);
      }
    }
  }
  return issues;
}

// 未改写的 HLSL 方言残留。
// 只列「转译器必须消灭、且不可能由公共头补上」的构造：
// atan2 / fmod / ddx / ddy 不在此列 —— 它们既可由公共头定义成函数（common.h 现在就
// 提供了 atan2），也可由转译器改写，两条路都合法。它们若真的没被解决，
// 会由「未定义符号」一项抓到，重复列会产生假报警。
const HLSL_LEFTOVERS = [
  ["mul(", /\bmul\s*\(/],
  ["CAST2/3/4", /\bCAST[234]\s*\(/],
  ["saturate", /\bsaturate\s*\(/],
  ["lerp", /\blerp\s*\(/],
  ["frac", /\bfrac\s*\(/],
  ["texSample2D", /\btexSample2D\b/],
  ["float2/3/4", /\bfloat[234]\b/],
  ["half", /\bhalf[234]?\b/],
  ["include 缺失", /\[include 缺失/],
  // [we-scene patch] 类型不一致：GLSL ES 没有 float↔int/bool 隐式转换，
  // 这类残留会让**整个 pass 编译失败**，而 renderLayer 只 console.warn 后跳过
  // → 图层渲染成白屏/纯色，不报错。此前本脚本只查「未定义符号」，
  // 完全漏掉类型错误，2134765860 的音频条白屏就是这样溜过去两轮的。
  ["int = float 函数", /\bint\s+\w+\s*=\s*(?:step|smoothstep|saturate|clamp|mix|lerp|frac|fract|floor|ceil|pow|sqrt|length|dot|distance)\s*\(/],
  // [we-scene patch] clamp(0, 1, x) 是工坊音频环把 saturate 写成了 min,max,x。
  // 转译器必须改成 clamp(x, 0, 1)，否则频谱高度未定义、环塌掉。
  ["clamp(0,1,x) 顺序", /\bclamp\(\s*0(?:\.0*)?\s*,\s*1(?:\.0*)?\s*,/],
];

// ---------- 主流程 ----------

/**
 * 找出「复合赋值右侧顶层是布尔表达式」的语句：`x += a < b;` / `x *= a && b;`。
 *
 * HLSL 把 bool 隐式提升成 0/1，GLSL ES 报
 * `'assign' : cannot convert from 'bool' to 'highp float'`；renderLayer 对编译失败
 * 只 console.warn 后跳过**整个效果** —— 症状是「效果静默消失、画面没有任何报错」。
 * Simple_Audio_Bars 靠这两行裁掉圆形可视化的多余半边，2067939514（ICUE）的
 * 12 个 Bar 层曾整片空掉（页面上完全看不到音频条）。
 *
 * 判定与转译器**互不共享代码**：它检查的是「产物必须是合法 GLSL」，而不是把转译
 * 公式再算一遍（后者等于没有断言）。已由真实 WebGL 编译交叉验证：
 * /bench/shader-compile.html 上 2067939514 由 13/16 → 16/16，全库 1168/1193 → 1171/1193。
 */
function boolTailSites(glsl) {
  const topLevelBool = (expr) => {
    let d = 0;
    for (let i = 0; i < expr.length; i++) {
      const c = expr[i];
      if (c === "(" || c === "[") { d++; continue; }
      if (c === ")" || c === "]") { d--; continue; }
      if (d !== 0) continue;
      if (c === "?" || c === "#") return false; // 顶层三元：类型来自两个分支
      if ((c === "&" || c === "|") && expr[i + 1] === c) return true;
      if (c === "<" || c === ">") {
        if (expr[i + 1] === c) { i++; continue; } // << / >> 是位移，不是比较
        return true;
      }
      if (c === "=" && expr[i + 1] === "=") return true;
      if (c === "!" && expr[i + 1] === "=") return true;
    }
    return false;
  };
  const stmts = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < glsl.length; i++) {
    const c = glsl[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === ";" && depth === 0) { stmts.push(glsl.slice(start, i)); start = i + 1; }
  }
  stmts.push(glsl.slice(start));
  const sites = [];
  for (const st of stmts) {
    if (/[{}]/.test(st)) continue;
    const m = /^\s*([A-Za-z_]\w*(?:\.\s*[A-Za-z_]\w*)*)\s*([-+*/]=)([\s\S]+)$/.exec(st);
    if (!m) continue;
    const rhs = m[3].trim();
    if (topLevelBool(rhs)) sites.push(`${m[1]} ${m[2]} ${rhs.slice(0, 70)}`);
  }
  return sites;
}

function collectShaderJobs(pkg) {
  // effect → material → shader（+ 每 pass 的 combos），与 effects-parse.js 同路径
  const jobs = [];
  const sceneRaw = getEntry(pkg, "scene.json") || getEntry(pkg, "gifscene.json");
  if (!sceneRaw) return jobs;
  let sj;
  try {
    sj = JSON.parse(readText(sceneRaw));
  } catch {
    return jobs;
  }
  const seen = new Set();
  const visit = (obj) => {
    if (!obj || typeof obj !== "object") return;
    if (Array.isArray(obj)) {
      for (const v of obj) visit(v);
      return;
    }
    for (const eff of obj.effects || []) {
      if (!eff || typeof eff.file !== "string") continue;
      const ee = getEntry(pkg, eff.file);
      if (!ee) continue;
      let ej;
      try {
        ej = JSON.parse(readText(ee));
      } catch {
        continue;
      }
      const scenePasses = eff.passes || [];
      (ej.passes || []).forEach((p, i) => {
        if (!p.material) return;
        const me = getEntry(pkg, p.material);
        if (!me) return;
        let mj;
        try {
          mj = JSON.parse(readText(me));
        } catch {
          return;
        }
        const mp = (mj.passes && mj.passes[0]) || {};
        if (!mp.shader) return;
        // combos：material 声明 + scene 覆盖（scene 优先，与 renderer 一致）
        const combos = { ...(mp.combos || {}), ...((scenePasses[i] || {}).combos || {}) };
        const key = mp.shader + "|" + JSON.stringify(combos);
        if (seen.has(key)) return;
        seen.add(key);
        jobs.push({ shader: mp.shader, combos, effect: eff.file });
      });
    }
    for (const v of Object.values(obj)) visit(v);
  };
  visit(sj.objects || []);
  // 图层材质 shader（不在 effects 里）：flowimage 等写在 materials/*.json。
  // 漏收则 833227004 这类「底图会动」的 shader 永远不进转译扫描。
  for (const o of sj.objects || []) {
    if (!o || typeof o.image !== "string") continue;
    const modelEntry = getEntry(pkg, o.image);
    if (!modelEntry) continue;
    let model;
    try { model = JSON.parse(readText(modelEntry)); } catch { continue; }
    if (!model || typeof model.material !== "string") continue;
    const matEntry = getEntry(pkg, model.material);
    if (!matEntry) continue;
    let mj;
    try { mj = JSON.parse(readText(matEntry)); } catch { continue; }
    const mp = (mj.passes && mj.passes[0]) || {};
    // 与 scene-mount 的挂载门同语义（F42）：包内没有 `shaders/<名>.frag` 时，
    // **引擎内置 shader 仍然要收**（eagleflag 的 `flag` 就是这样），否则这条壁纸的
    // 唯一 shader 永远不进转译扫描 —— 判据空转、回归也测不出来。
    if (!mp.shader || (!getEntry(pkg, `shaders/${mp.shader}.frag`) && !WE_BUILTIN_SHADERS[`${mp.shader}.frag`])) continue;
    const key = mp.shader + "|" + JSON.stringify(mp.combos || {});
    if (seen.has(key)) continue;
    seen.add(key);
    jobs.push({ shader: mp.shader, combos: mp.combos || {}, effect: model.material });
  }
  // 粒子材质的 shader（F44）：`objects[].particle → 粒子 JSON → material → passes[0].shader`。
  // 作者的粒子 shader（官方内置 shimmering_particles 的 `particle`）此前完全不进扫描 ——
  // 它的 `common_particles.h` 里 `mul(mat3,mat3)` 会被转译器**原样漏进 GLSL**
  // （转译器只改写 mul(vec, mat)），而本文件就是唯一能逮住这类残留的判据。
  for (const o of sj.objects || []) {
    if (!o || typeof o.particle !== "string") continue;
    const pj = getEntry(pkg, o.particle) ? JSON.parse(readText(getEntry(pkg, o.particle))) : null;
    if (!pj || typeof pj.material !== "string") continue;
    const matEntry = getEntry(pkg, pj.material);
    if (!matEntry) continue;
    let mj;
    try { mj = JSON.parse(readText(matEntry)); } catch { continue; }
    const mp = (mj.passes && mj.passes[0]) || {};
    // 引擎族（genericparticle 等）由 render/particle-shaders.js 原生实现，不进转译扫描
    if (
      !mp.shader ||
      /^generic/i.test(mp.shader) ||
      (!getEntry(pkg, `shaders/${mp.shader}.frag`) && !WE_BUILTIN_SHADERS[`${mp.shader}.frag`])
    ) continue;
    const key = "particle:" + mp.shader + "|" + JSON.stringify(mp.combos || {});
    if (seen.has(key)) continue;
    seen.add(key);
    jobs.push({ shader: mp.shader, combos: mp.combos || {}, effect: pj.material });
  }
  return jobs;
}

const providedMacros = providedMacroNames();
// 注意：**不能**把公共头里的函数名当成「全局可用」。
// 头文件只有在该 shader 真的 #include 了它、且解析成功时才生效 ——
// 而 hlsl2glsl 会把解析成功的 include **内联进输出**，
// 所以对转译产物跑 localDefinitions 已经天然包含了头里的定义。
// 若额外维护一张「头提供的符号」白名单，就会把
// 「用了 atan2 但没 include common.h」这类真实缺陷判成通过（假阴性）。

const items = onlyItem
  ? [onlyItem]
  : hasLibrary()
    ? fs.readdirSync(LIB).filter((d) => {
        try {
          return fs.statSync(join(LIB, d)).isDirectory();
        } catch {
          return false;
        }
      })
    : [];
if (!items.length && !onlyItem) skipCorpus("verify-shaders 全库 shader 转译扫描");

let totalShaders = 0;
let okShaders = 0;
const undefAgg = new Map(); // symbol -> { files:Set, wallpapers:Set }
const macroAgg = new Map();
const leftoverAgg = new Map();
const structAgg = [];
// 复合赋值右侧的布尔表达式（转译产物里的非法 GLSL）：key = 语句形态，value = 出现处
const boolTailAgg = new Map();
const includeMissing = new Map();
const failedWallpapers = new Set();
const scannedWallpapers = new Set();

for (const item of items) {
  const dir = join(LIB, item);
  let pkgFile = null;
  for (const cand of ["scene.pkg", "gifscene.pkg", join("scenes", "scene.pkg")]) {
    const p = join(dir, cand);
    if (fs.existsSync(p)) {
      pkgFile = p;
      break;
    }
  }
  if (!pkgFile) continue;
  let pkg;
  try {
    pkg = parsePkg(fs.readFileSync(pkgFile));
  } catch {
    continue;
  }
  scannedWallpapers.add(item);
  const resolver = makeResolver(pkg);
  const jobs = collectShaderJobs(pkg);

  for (const job of jobs) {
    // 配对 stage 的源码：combo 默认值必须两个 stage 合并看（与 renderer.js 一致）
    const pair = {
      frag: resolver('shaders/' + job.shader + '.frag') || '',
      vert: resolver('shaders/' + job.shader + '.vert') || '',
    }
    for (const stage of ["frag", "vert"]) {
      const src = pair[stage];
      if (!src) continue;
      const sibling = stage === 'frag' ? pair.vert : pair.frag;
      totalShaders++;
      let out;
      try {
        out = hlsl2glsl(src, stage, job.combos, resolver, sibling);
      } catch (e) {
        structAgg.push(`${item} ${job.shader}.${stage}: 转译抛错 ${e.message}`);
        failedWallpapers.add(item);
        continue;
      }
      const code = stripComments(out);
      const label = `${job.shader}.${stage}`;
      let clean = true;

      // include 缺失
      const im = out.match(/\[include 缺失: ([^\]]+)\]/g);
      if (im) {
        clean = false;
        for (const one of im) {
          const name = /\[include 缺失: ([^\]]+)\]/.exec(one)[1];
          if (!includeMissing.has(name)) includeMissing.set(name, { files: new Set(), wallpapers: new Set() });
          includeMissing.get(name).files.add(label);
          includeMissing.get(name).wallpapers.add(item);
        }
      }

      // 未定义符号
      const defined = localDefinitions(code);
      for (const [name, line] of calledNames(code)) {
        if (GLSL_BUILTINS.has(name)) continue;
        if (defined.has(name)) continue;
        clean = false;
        if (!undefAgg.has(name)) undefAgg.set(name, { files: new Set(), wallpapers: new Set(), sample: `${item} ${label}:${line}` });
        undefAgg.get(name).files.add(label);
        undefAgg.get(name).wallpapers.add(item);
      }

      // 未定义宏
      for (const [name] of undefinedMacros(code, providedMacros)) {
        clean = false;
        if (!macroAgg.has(name)) macroAgg.set(name, { files: new Set(), wallpapers: new Set() });
        macroAgg.get(name).files.add(label);
        macroAgg.get(name).wallpapers.add(item);
      }

      // HLSL 残留
      for (const [name, re] of HLSL_LEFTOVERS) {
        if (re.test(code)) {
          clean = false;
          if (!leftoverAgg.has(name)) leftoverAgg.set(name, { files: new Set(), wallpapers: new Set() });
          leftoverAgg.get(name).files.add(label);
          leftoverAgg.get(name).wallpapers.add(item);
        }
      }

      // 结构性（在**去注释**的代码上做括号计数：
      // 注释里的中文半角括号、区间写法 [0,1) 等会造成假报警）
      for (const iss of structuralIssues(code)) {
        clean = false;
        structAgg.push(`${item} ${label}: ${iss}`);
      }

      // 语法合法性：复合赋值右侧不得是布尔表达式（bool→float 隐式转换，GLSL ES 非法）
      for (const site of boolTailSites(code)) {
        clean = false;
        if (!boolTailAgg.has(site)) boolTailAgg.set(site, new Set());
        boolTailAgg.get(site).add(`${item} ${label}`);
      }

      if (clean) okShaders++;
      else failedWallpapers.add(item);
    }
  }
}

// ---------- 报告 ----------

const pct = (a, b) => (b === 0 ? "0.0" : ((a / b) * 100).toFixed(1));
const fmt = (m) =>
  [...m.entries()]
    .sort((a, b) => b[1].files.size - a[1].files.size)
    .map(([k, v]) => `    ${String(v.files.size).padStart(4)} 文件 / ${String(v.wallpapers.size).padStart(3)} 壁纸  ${k}${v.sample ? `   例: ${v.sample}` : ""}`)
    .join("\n");

console.log(`壁纸库: ${LIB}`);
console.log(`扫描壁纸 ${scannedWallpapers.size} 个，shader 编译单元 ${totalShaders} 个`);
console.log(`转译洁净: ${okShaders}/${totalShaders} (${pct(okShaders, totalShaders)}%)`);
console.log(`受影响壁纸: ${failedWallpapers.size}/${scannedWallpapers.size}`);

if (includeMissing.size) {
  console.log(`\n[include 缺失] ${includeMissing.size} 个头`);
  console.log(fmt(includeMissing));
}
if (undefAgg.size) {
  console.log(`\n[未定义符号] ${undefAgg.size} 个`);
  console.log(fmt(undefAgg));
}
if (macroAgg.size) {
  console.log(`\n[未定义宏] ${macroAgg.size} 个`);
  console.log(fmt(macroAgg));
}
if (leftoverAgg.size) {
  console.log(`\n[HLSL 方言残留] ${leftoverAgg.size} 类`);
  console.log(fmt(leftoverAgg));
}
if (structAgg.length) {
  console.log(`\n[结构性问题] ${structAgg.length} 处`);
  for (const s of structAgg.slice(0, 20)) console.log("    " + s);
  if (structAgg.length > 20) console.log(`    …另有 ${structAgg.length - 20} 处`);
}
if (boolTailAgg.size) {
  console.log(`\n[布尔尾随赋值] ${boolTailAgg.size} 种形态（GLSL ES 非法，整条效果会被跳过）`);
  for (const [site, where] of [...boolTailAgg.entries()].slice(0, 20)) {
    console.log(`    ${where.size} 处${site}`);
  }
}

const wireErrors = [];
{
  const { attachLayerMaterialEffect, isBuiltinAlbedoShader } = await imp(
    "renderer/vendor/we-scene/scene/effects-parse.js",
  );
  if (isBuiltinAlbedoShader("genericimage2") !== true) {
    wireErrors.push("genericimage2 必须判为内置反照率直通（不得挂进效果链）");
  }
  if (isBuiltinAlbedoShader("flowimage") !== false) {
    wireErrors.push("flowimage 不得判为内置直通");
  }
  const dummy = { effects: [] };
  const attached = attachLayerMaterialEffect(dummy, {
    shader: "flowimage",
    textures: ["background", "flowmask"],
    constantshadervalues: { Speed: 0.07, Amount: 1, Bright: 1 },
  });
  if (!attached) wireErrors.push("attachLayerMaterialEffect(flowimage) 必须成功");
  const mp = dummy.effects[0] && dummy.effects[0].materialPasses && dummy.effects[0].materialPasses[0];
  if (!mp || mp.shader !== "flowimage") wireErrors.push("图层材质必须变成效果链第一趟，shader=flowimage");
  if (!mp || !(mp.textures || []).includes("flowmask")) wireErrors.push("flowmask 必须进 materialPasses.textures（g_Texture1）");
  if (!mp || mp.constants.Speed !== 0.07) wireErrors.push("Speed 常量必须带到 materialPasses.constants");
  if (attachLayerMaterialEffect({ effects: [] }, { shader: "genericimage4", textures: ["x"] })) {
    wireErrors.push("genericimage4 不得被挂进效果链");
  }
  const mountSrc = readSceneSources({ includeEditorControls: false });
  if (!/attachLayerMaterialEffect/.test(mountSrc)) {
    wireErrors.push("scene-mount.ts 未调用 attachLayerMaterialEffect（图层材质 shader 没接线）");
  }
  if (!/texSlots/.test(mountSrc) && !/textures \|\| \[\]/.test(mountSrc)) {
    wireErrors.push("scene-mount.ts 必须遍历 material 全部纹理槽（不能只 load textures[0]）");
  }
  // ---- F42：引擎内置 shader（WE 自带、不进 pkg）----
  // ① 表里必须有成对的 flag.frag/.vert（少一半 → getEffectProgram 直接判缺 stage，
  //    整个 pass 跳过，画面退回「贴图直出」＝荧光通道图）；
  // ② scene-mount 的挂载门必须**同时**认 pkg 与内置表 —— 只看 pkg 就是本次缺陷的成因；
  // ③ 判据非空转：本机库里的 eagleflag 必须真的收到 `flag` 这个 shader 作业。
  for (const ext of ["frag", "vert"]) {
    if (typeof WE_BUILTIN_SHADERS[`flag.${ext}`] !== "string" || !WE_BUILTIN_SHADERS[`flag.${ext}`].trim()) {
      wireErrors.push(`WE_BUILTIN_SHADERS 缺 flag.${ext}（内置 shader 表不完整）`);
    }
  }
  if (!/WE_BUILTIN_SHADERS/.test(mountSrc)) {
    wireErrors.push("scene-mount.ts 的图层材质挂载门未接入 WE_BUILTIN_SHADERS（内置 shader 会被「包内没有」挡掉）");
  }
  {
    const p = join(LIB, "eagleflag", "scene.pkg");
    if (fs.existsSync(p)) {
      let pkg = null;
      try { pkg = parsePkg(fs.readFileSync(p)); } catch { pkg = null; }
      const jobs = pkg ? collectShaderJobs(pkg) : [];
      if (!jobs.some((j) => j.shader === "flag")) {
        wireErrors.push("eagleflag 的 flag shader 必须进入 shader 扫描（内置 shader 漏收 → 判据空转）");
      }
    }
  }
  // ---- F47：`generic`（官方内置**模型**着色器）的仓内实现 ----
  // 为什么与 F42 分开列：`generic` 的消费面不是图层材质而是**模型材质**（arsenal 的 6 个），
  // 此前只在「本机装了 WE 素材」时靠 local-assets 拿到官方源 —— 产品形态没有那一档，
  // 整个模型于是回落通用网格程序（观感 = 素模：光池/法线细节/高光/地板倒影全丢，
  // 实测同一机位 mean 24.1 → 37.8、桌面从木纹光池变成一片平铺条纹）。
  // 判据两条：① 表里成对且非空；② 复刻件**真的实现了官方语义**（关键锚点逐个钉住：
  // 四盏点光的 w 分量重组、ComputeLightSpecular、光照图/法线图/反射三条分支、
  // 切线空间构造、天空色-环境色混合）。非空转门在 verify-defprojects（判据 9）。
  for (const ext of ["frag", "vert"]) {
    if (typeof WE_BUILTIN_SHADERS[`generic.${ext}`] !== "string" || !WE_BUILTIN_SHADERS[`generic.${ext}`].trim()) {
      wireErrors.push(`WE_BUILTIN_SHADERS 缺 generic.${ext}（arsenal 的模型材质在无原版素材的机器上会整体回落素模）`);
    }
  }
  {
    const gf = WE_BUILTIN_SHADERS["generic.frag"] || "";
    const gv = WE_BUILTIN_SHADERS["generic.vert"] || "";
    const pins = [
      [/ComputeLightSpecular\s*\(\s*normal\s*,\s*v_Light0DirectionL3X\.xyz/.test(gf), "frag 未按官方语义对第 0 盏点光调 ComputeLightSpecular"],
      [/ComputeMaterialSpecularPower\s*\(\s*g_Roughness\s*,\s*g_Metallic\s*\)/.test(gf), "frag 未用 Rough/Metal 求高光指数（物性名是材质契约）"],
      [/vec3\s*\(\s*v_Light0DirectionL3X\.w\s*,\s*v_Light1DirectionL3Y\.w\s*,\s*v_Light2DirectionL3Z\.w\s*\)/.test(gf), "frag 未重组第 3 盏点光（官方把它的方向拆进 3 个 varying 的 w）"],
      [/#if\s+LIGHTMAP/.test(gf) && /g_LightmapMapSampler/.test(gf), "frag 缺 LIGHTMAP 分支（arsenal 全部材质都开它）"],
      [/#if\s+NORMALMAP/.test(gf) && /DecompressNormal\s*\(\s*texSample2D\s*\(\s*g_NormalMapSampler/.test(gf), "frag 缺 NORMALMAP 分支/法线解码"],
      [/#if\s+REFLECTION/.test(gf) && /g_ReflectionSampler/.test(gf), "frag 缺 REFLECTION 分支（arsenal 的桌面 planks 用它）"],
      [/BuildTangentSpace\s*\(\s*CAST3X3\s*\(\s*g_ModelMatrix\s*\)\s*,\s*a_Normal\s*,\s*a_Tangent4\s*\)/.test(gv), "vert 未按官方语义构造切线空间（NORMALMAP 下光照与视线方向要换到切线空间）"],
      [/v_Light0DirectionL3X\.w\s*=\s*l3\.x/.test(gv) && /v_Light1DirectionL3Y\.w\s*=\s*l3\.y/.test(gv), "vert 未把第 3 盏点光的方向拆进 w 分量"],
      [/mix\s*\(\s*g_LightSkylightColor\s*,\s*g_LightAmbientColor\s*,\s*dot\s*\(\s*normal\s*,\s*vec3\s*\(\s*0\s*,\s*1\s*,\s*0\s*\)\s*\)\s*\*\s*0\.5\s*\+\s*0\.5\s*\)/.test(gv), "vert 缺「按法线朝天程度混合天空色/环境色」"],
    ];
    for (const [ok, why] of pins) if (!ok) wireErrors.push(`generic 复刻与官方语义不符：${why}（F47）`);
  }
  // ---- F44：粒子材质自带 shader（作者写的 `shaders/particle.*`）----
  // ① 宿主必须把粒子材质的 shader 接上（不接 = 作者的颜色/形变逻辑整条丢掉，
  //    shimmering_particles 的「每颗颜色 = mix(color1,color2,随机)」就是这么丢的）；
  // ② 渲染侧必须有那条材质路径与内置路径的回落；
  // ③ 非空转：本机库里的 shimmering_particles 必须真的收到 `particle` 这个作业。
  {
    const pSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
    if (!/ps\.setMaterialShader\(/.test(mountSrc)) {
      wireErrors.push("scene-mount.ts 未把粒子材质的 shader 接线（setMaterialShader 缺失，F44）");
    }
    if (!/_renderMaterialShader\(/.test(pSrc) || !/_pollMaterialShader\(/.test(pSrc)) {
      wireErrors.push("particles.js 缺粒子材质 shader 的渲染/编译路径（F44）");
    }
    const p = join(LIB, "shimmering_particles", "scene.pkg");
    if (fs.existsSync(p)) {
      let pkg = null;
      try { pkg = parsePkg(fs.readFileSync(p)); } catch { pkg = null; }
      const jobs = pkg ? collectShaderJobs(pkg) : [];
      if (!jobs.some((j) => j.shader === "particle")) {
        wireErrors.push("shimmering_particles 的粒子材质 shader 必须进入 shader 扫描（未收 → 判据空转）");
      }
    }
  }
  // 真实语料：两张 flowimage 壁纸的 shader 必须被 collectShaderJobs 收到
  for (const id of ["833227004", "820654165"]) {
    const p = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(p)) continue;
    let pkg;
    try { pkg = parsePkg(fs.readFileSync(p)); } catch { continue; }
    const jobs = collectShaderJobs(pkg);
    if (!jobs.some((j) => j.shader === "flowimage")) {
      wireErrors.push(`${id} 的 flowimage 必须进入 shader 扫描（图层材质漏收）`);
    }
  }
  // [we-scene patch] 工坊音频环：float[64] 二维下标 + mix(vec3,vec4) + return 截断。
  // 转译失败 → 效果被跳过 → solid 白底 Add 合成白块（3784370784）。
  {
    const ringSrc = [
      "uniform float g_AudioSpectrum64Left[64];",
      "uniform vec3 u_userNewColor;",
      "vec3 drawSence(vec2 uv) {",
      "  vec4 col = vec4(0.,0.,0.,0.);",
      "  float barID = 1.;",
      "  float v = clamp(0. , 1., g_AudioSpectrum64Left[barID / 4][barID % 4]);",
      "  col = vec4(mix(u_userNewColor, col, step(0., 1.)), 1.);",
      "  return col;",
      "}",
      "varying vec2 v_TexCoord;",
      "void main() { gl_FragColor = vec4(drawSence(v_TexCoord), 1.); }",
    ].join("\n");
    const glsl = hlsl2glsl(ringSrc, "frag", {}, () => null);
    if (/g_AudioSpectrum64Left\s*\[[^\]]+\]\s*\[/.test(glsl)) {
      wireErrors.push("float[64] 二维下标必须展平为 int(a)*4+int(b)");
    }
    if (!/int\(\(/.test(glsl)) {
      wireErrors.push("packed 频谱下标必须套 int()");
    }
    if (!/mix\(\s*u_userNewColor\s*,\s*col\.xyz/.test(glsl)) {
      wireErrors.push("mix(vec3, vec4) 必须把 vec4 截成 .xyz");
    }
    if (!/return col\.xyz/.test(glsl)) {
      wireErrors.push("vec3 函数 return vec4 必须截断");
    }
    if (/\bclamp\(\s*0/.test(glsl)) {
      wireErrors.push("clamp(0, 1, x) 必须改成 clamp(x, 0, 1)");
    }
    const hlslSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/hlsl2glsl.js"), "utf8");
    if (!/float 一维数组的二维下标/.test(hlslSrc)) {
      wireErrors.push("hlsl2glsl.js 必须包含 float 数组二维下标展平");
    }
  }
  // ---------- 容器 alpha 语义判定（chainAlphaMeaningful 真实现 + 真语料） ----------
  // WRITEALPHA=1：alpha 由波形成形且 rgb 自带背景，误判加法 → 整屏泛白（3395777145）。
  // WRITEALPHA=0（默认）：alpha 仍 = scene.a，形状只在 rgb，必须判「无信息」；
  // 否则空画布/组 FBO 下波形消失，再叠主画布 passthrough 整块带不透明底（3078285611）。
  {
    const { chainAlphaMeaningful } = await imp("renderer/vendor/we-scene/render/renderer.js");
    // 1) oscilloscope WRITEALPHA 分流（3078285611 语料；同 shader 2799421411）
    const oscPkgPath = join(LIB, "3078285611", "scene.pkg");
    if (!fs.existsSync(oscPkgPath)) {
      console.log("  （跳过 3078285611 语料：本机无此壁纸）");
    } else {
      const pkg = parsePkg(fs.readFileSync(oscPkgPath));
      const frag = getEntry(pkg, "shaders/workshop/2799421411/effects/audio_responsive_oscilloscope.frag");
      const glsl0 = hlsl2glsl(readText(frag), "frag", { RESOLUTION: 64 }, makeResolver(pkg), "");
      if (chainAlphaMeaningful([glsl0]) !== false) {
        wireErrors.push("oscilloscope WRITEALPHA=0 必须判「无信息 → 加法」（3078285611 示波器不透明底）");
      }
      const glsl1 = hlsl2glsl(readText(frag), "frag", { RESOLUTION: 64, WRITEALPHA: 1 }, makeResolver(pkg), "");
      if (chainAlphaMeaningful([glsl1]) !== true) {
        wireErrors.push("oscilloscope WRITEALPHA=1 必须判「携带形状 → SRC_ALPHA」（3395777145 白屏）");
      }
    }
    // 2) audio_ring（加法族，2134765860 的 2504730727）：仍必须判「无信息 → 加法」
    const ringPkgPath = join(LIB, "2134765860", "scene.pkg");
    if (fs.existsSync(ringPkgPath)) {
      const pkg = parsePkg(fs.readFileSync(ringPkgPath));
      const frag = getEntry(pkg, "shaders/workshop/2504730727/effects/audio_ring.frag");
      const glsl = hlsl2glsl(readText(frag), "frag", {}, makeResolver(pkg), "");
      if (chainAlphaMeaningful([glsl]) !== false) {
        wireErrors.push("audio_ring 的 alpha=scene.a 必须仍判「无信息 → 加法」（加法族回归面）");
      }
    }
    // 3) Simple_Audio_Bars（2134765860 同包 2084198056）：float alpha=bar 族 → true
    if (fs.existsSync(ringPkgPath)) {
      const pkg = parsePkg(fs.readFileSync(ringPkgPath));
      const frag = pkg.entries.find((e) => e.name.endsWith("Simple_Audio_Bars.frag"));
      if (frag) {
        const glsl = hlsl2glsl(readText(getEntry(pkg, frag.name)), "frag", {}, makeResolver(pkg), "");
        if (chainAlphaMeaningful([glsl]) !== true) {
          wireErrors.push("Simple_Audio_Bars 的 float alpha=bar 必须判「携带形状」");
        }
      }
    }
    // 4) 接线：renderer.js 的合成判定必须走共享纯函数
    const rndSrc = readRendererSources();
    if (!/containerAlphaMeaningful = chainAlphaMeaningful\(chainFragGlsl\)/.test(rndSrc)) {
      wireErrors.push("renderer.js 容器 alpha 判定必须调用 chainAlphaMeaningful(chainFragGlsl)");
    }
    // 4b) 组内回读不得吃主画布；嵌套空 composelayer 不得走主画布 passthrough
    if (!/if\s*\(\s*groupTarget\s*\)\s*\{[\s\S]*?groupTarget\.fbo\.tex/.test(rndSrc)) {
      wireErrors.push("captureBackdrop 在 groupTarget 下必须返回组 FBO 纹理（3078285611 嵌套 composelayer）");
    }
    if (!/!groupTarget/.test(rndSrc) || !/usePassthrough =[\s\S]{0,400}!groupTarget/.test(rndSrc)) {
      wireErrors.push("组渲染目标内 usePassthrough 必须为 false（3078285611 嵌套示波器不透明底）");
    }
    // 4c) oscilloscope 未显式 combo 时抬 WRITEALPHA/TRANSPARENCY（3078285611）
    if (!/audio_responsive_oscilloscope[\s\S]{0,400}WRITEALPHA\s*=\s*1/.test(rndSrc) ||
        !/audio_responsive_oscilloscope[\s\S]{0,500}TRANSPARENCY\s*=\s*1/.test(rndSrc)) {
      wireErrors.push("audio_responsive_oscilloscope 未显式 combo 时必须抬 WRITEALPHA=1 与 TRANSPARENCY=1（3078285611 示波器透明）");
    }
    // 5) _rt_FullFrameBuffer 懒捕获（3395777145 白屏根因之一：背景纹理落空成白纹理）
    if (!/name === '_rt_FullFrameBuffer'/.test(rndSrc) || !/ffbEntry[\s\S]{0,200}captureBackdrop/.test(rndSrc)) {
      wireErrors.push("resolveTextureName 必须对 _rt_FullFrameBuffer 懒捕获画布（背景纹理不能落白纹理）");
    }
    // 5b) 懒捕获在 pass 纹理绑定循环里被调，必须保存/恢复 GL 状态——
    // captureBackdrop 会把帧缓冲绑回默认画布、把 backdropTex 绑到当前活动纹理单元：
    // 不恢复则本次 pass 画进画布、且先前几槽已绑的贴图（combine 的 'previous'=层输入）
    // 被覆盖成 backdropTex（2921280230 整屏 clearcolor 灰）。
    if (!/TEXTURE_BINDING_2D\)[\s\S]{0,400}gl\.bindTexture\(gl\.TEXTURE_2D, prevTex\)/.test(rndSrc)) {
      wireErrors.push("_rt_FullFrameBuffer 懒捕获必须保存/恢复纹理单元绑定（防覆盖 'previous' 槽）");
    }
    if (!/FRAMEBUFFER_BINDING\)[\s\S]{0,400}gl\.bindFramebuffer\(gl\.FRAMEBUFFER, prevFbo\)/.test(rndSrc)) {
      wireErrors.push("_rt_FullFrameBuffer 懒捕获必须保存/恢复帧缓冲绑定（防 pass 画进画布）");
    }
    // 6) g_EffectModelViewProjectionMatrix 必须按 quad 空间计算并绑定
    if (!/g_EffectModelViewProjectionMatrix/.test(rndSrc) || !/effectScreenMVP/.test(rndSrc)) {
      wireErrors.push("g_EffectModelViewProjectionMatrix 未接线（v_ViewCoord 会是零矩阵/NaN）");
    }
  }

  const ringPkg = join(LIB, "3784370784", "scene.pkg");
  if (fs.existsSync(ringPkg)) {
    let pkg;
    try { pkg = parsePkg(fs.readFileSync(ringPkg)); } catch { pkg = null; }
    const frag = pkg && getEntry(pkg, "shaders/workshop/3605510527/effects/video.frag");
    const vert = pkg && getEntry(pkg, "shaders/workshop/3605510527/effects/video.vert");
    if (!frag) {
      wireErrors.push("3784370784 必须含 workshop/3605510527/video.frag");
    } else {
      const glsl = hlsl2glsl(readText(frag), "frag", {}, makeResolver(pkg), vert ? readText(vert) : "");
      if (/g_AudioSpectrum64Left\s*\[[^\]]+\]\s*\[/.test(glsl)) {
        wireErrors.push("3784370784 video.frag 二维频谱下标必须展平");
      }
      if (!/mix\(\s*u_userNewColor\s*,\s*col\.xyz/.test(glsl)) {
        wireErrors.push("3784370784 video.frag mix(vec3, vec4) 必须截断");
      }
      if (!/return col\.xyz/.test(glsl)) {
        wireErrors.push("3784370784 video.frag return 必须截断 vec4");
      }
    }
  }
}

// [we-scene patch] **int→float 隐式转换**（godrays_cast / shine_cast 体积光）。
// WE 官方效果模板写 `const float sampleDrop = sampleCount - 1;`（int 表达式赋给
// float）与 `i / sampleDrop`（int / float）。HLSL 两者都隐式转换，GLSL ES 全拒：
//   ERROR: '=' : cannot convert from 'const mediump int' to 'const highp float'
//   ERROR: '/' : wrong operand types - no operation '/' exists that takes ...
// 整个 cast pass 被跳过 → 体积光/光晕整条效果消失（1315534440 首现）。
// 全库 46 处 / 38 张壁纸，两类数量完全相同（同一模板语句的上下游）。
{
  const castSrc = [
    "varying vec2 v_TexCoord;",
    "uniform sampler2D g_Texture0;",
    "uniform float g_Length;",
    "void main() {",
    "  vec2 texCoords = v_TexCoord;",
    "  vec4 albedo = vec4(0.0);",
    "  vec2 direction = vec2(0.5) - texCoords;",
    "  float dist = length(direction);",
    "  const int sampleCount = 30;",
    "  const float sampleDrop = sampleCount - 1;",
    "  direction = direction * dist / sampleDrop;",
    "  for (int i = 0; i < sampleCount; ++i) {",
    "    vec4 smp = texSample2D(g_Texture0, texCoords);",
    "    albedo += smp * (i / sampleDrop);",
    "  }",
    "  gl_FragColor = albedo;",
    "}",
  ].join("\n");
  const glsl = hlsl2glsl(castSrc, "frag", {}, () => null);
  // 1) float 声明 = 纯整型表达式 → float(...) 包裹
  if (/\bfloat\s+sampleDrop\s*=\s*sampleCount\s*-\s*1\s*;/.test(glsl)) {
    wireErrors.push(
      "float 声明的纯整型右值必须包 float()：`const float sampleDrop = sampleCount - 1;` " +
        "在 GLSL ES 报 cannot convert from int to float，整个 godrays/shine cast pass 被跳过",
    );
  }
  if (!/\bfloat\s+sampleDrop\s*=\s*float\(sampleCount\s*-\s*1\)/.test(glsl)) {
    wireErrors.push("sampleDrop 应改写为 float(sampleCount - 1)");
  }
  // 2) int 循环变量与 float 混合运算 → float(i)
  if (/\(\s*i\s*\/\s*sampleDrop\s*\)/.test(glsl)) {
    wireErrors.push(
      "int 与 float 的混合二元运算必须包 float()：`i / sampleDrop` 在 GLSL ES 报 " +
        "wrong operand types（GLSL 无任何混合类型运算符重载）",
    );
  }
  if (!/float\(i\)\s*\/\s*sampleDrop/.test(glsl)) {
    wireErrors.push("循环变量 i 与 float 相除应改写为 float(i) / sampleDrop");
  }
  // 3) 不得误伤：右值含小数点的 float 声明本来合法，不该被包。
  //    `n * 0.5` 含小数点、无函数调用 → 只触发小数点那道检查，可独立证伪。
  //
  //    注：函数调用（`float bar = max(barLeft, barRight);`，2134765860 的形态）
  //    也不会被改写，但那是 `ids.every(intNames.has)` 的**天然结果** —— 函数名
  //    本身也进 ids 且不在 intNames 里，判定必然失败。所以 10b-2 里那道显式的
  //    函数调用检查是冗余的（保留是为了让意图直白、不依赖这层间接推理），
  //    删掉它行为不变，因此不为它写断言 —— 那会是一条永远不会红的假绿。
  const okSrc = [
    "void main() {",
    "  const int n = 4;",
    "  float a = n * 0.5;",
    "  gl_FragColor = vec4(a);",
    "}",
  ].join("\n");
  const okGlsl = hlsl2glsl(okSrc, "frag", {}, () => null);
  if (/float\s+a\s*=\s*float\(/.test(okGlsl)) {
    wireErrors.push("右值已含小数点的 float 声明不得被包 float()（n * 0.5 已是 float 表达式）");
  }
  // 4) 顺序守卫：10b 把 `int x = step(...)` 改成 float 之后，x 不再是 int，
  //    混合运算改写不得再给它套 float()（2134765860 Simple_Audio_Bars 的 bar）。
  //    收集 int 名字若跑在 10b 之前就会多包一层，掩盖真实类型。
  const barSrc = [
    "uniform float u_BarOpacity;",
    "void main() {",
    "  float barHeight = 0.5;",
    "  int bar = step(0.25, barHeight);",
    "  float alpha = bar * u_BarOpacity;",
    "  gl_FragColor = vec4(alpha);",
    "}",
  ].join("\n");
  const barGlsl = hlsl2glsl(barSrc, "frag", {}, () => null);
  if (!/\bfloat\s+bar\s*=\s*step\(/.test(barGlsl)) {
    wireErrors.push("`int bar = step(...)` 应由 10b 改成 float 声明");
  }
  if (/float\(bar\)\s*\*\s*u_BarOpacity/.test(barGlsl)) {
    wireErrors.push(
      "已被 10b 转成 float 的变量不得再套 float()：说明 int 名字收集跑在 10b 之前（顺序错）",
    );
  }
  // 5) 源码守卫：两段共用同一个 collectIntNames，且必须在 10b 之后
  const hlslSrc2 = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/hlsl2glsl.js"), "utf8");
  if (!/function collectIntNames\s*\(/.test(hlslSrc2)) {
    wireErrors.push("hlsl2glsl.js 必须有共用的 collectIntNames（两段各写一份会漂移成半修状态）");
  }
  // 两段都必须真的调用它 —— 只要有一段自己内联收集，就会出现「声明改对了、
  // 运算没改」的半修状态：pass 依旧编译失败，但症状与完全没修一模一样。
  if ((hlslSrc2.match(/collectIntNames\(code\)/g) || []).length < 2) {
    wireErrors.push("10b-2 与 10b-3 都必须调用 collectIntNames（少一处即半修）");
  }
  const idx10b = hlslSrc2.indexOf("const FLOAT_FNS");
  const idxB2 = hlslSrc2.indexOf("10b-2)");
  const idxB3 = hlslSrc2.indexOf("10b-3)");
  if (idx10b < 0 || idxB2 < 0 || idxB3 < 0) {
    wireErrors.push("hlsl2glsl.js 缺少 10b-2 / 10b-3 段（int→float 隐式转换）");
  } else if (!(idx10b < idxB2 && idxB2 < idxB3)) {
    wireErrors.push("10b-2 / 10b-3 必须排在 10b（int x = step(...) → float）之后");
  }
}

// [we-scene patch] **整数字面量补 .0 必须迭代到不动点**。
// 这些都是单趟正则，而 HLSL 链式表达式要多趟收敛：`#define kernel 2` 展开出的
// `2 + 2 + 2.0`（gaussian.frag，7 张）第一趟只改紧邻浮点的那个，留下 `2 + 2.0 + 2.0`，
// 最左的 2 右边仍是整数、规则不认 → int + float 编不过，整个 pass 被跳过。
// 另外三个缺口：`1 / (1.0 - t)`（perspective.vert，3 张，字面量后紧跟括号）、
// `(xScale - 1) * 0.5`（rounded_mask.vert，5 张，float 变量在左、裸整数在右）、
// `(1 + (abs(u)+abs(u)) * 2.0)`（shadow.vert，3 张，浮点特征在紧邻括号之后）。
{
  const cases = [
    // [标签, 源码, 期望出现, 不得出现]
    [
      "宏展开的整数链",
      "#define kernel 2\nvoid main(){ vec4 a=vec4(1.0); a.rgb /= kernel + kernel + 2.0; gl_FragColor=a; }",
      /a\.rgb \/= 2\.0 \+ 2\.0 \+ 2\.0/,
      /a\.rgb \/= 2 \+/,
    ],
    [
      "整数字面量后紧跟括号",
      "void main(){ float t=0.5; float q0 = 1 / (1 - t); gl_FragColor=vec4(q0); }",
      /q0 = 1\.0 \/ \(1\.0 - t\)/,
      /q0 = 1 \//,
    ],
    [
      "float 变量在左、裸整数在右",
      "void main(){ float xScale = max(1.0, 2.0); float v = 0.0; v -= (xScale - 1) * 0.5; gl_FragColor=vec4(v); }",
      /\(xScale - 1\.0\) \* 0\.5/,
      /\(xScale - 1\) \*/,
    ],
    [
      "浮点特征在紧邻括号之后",
      "void main(){ float u=0.3; float a = (1 + (abs(u) + abs(u)) * 2.0) * max(1.0, abs(u)); gl_FragColor=vec4(a); }",
      /\(1\.0 \+ \(abs\(u\)/,
      /\(1 \+ \(abs/,
    ],
  ];
  for (const [label, src, want, bad] of cases) {
    const glsl = hlsl2glsl(src, "frag", {}, () => null);
    if (bad.test(glsl)) wireErrors.push(`整浮混合未修（${label}）：GLSL ES 无 int/float 混合运算，整个 pass 被跳过`);
    else if (!want.test(glsl)) wireErrors.push(`整浮混合改写形态不符预期（${label}）`);
  }
  // 不得误伤纯整数上下文：`int m = 3 * (k + 1)` 被补成 3.0 会反过来报
  // cannot convert float to int（把一类失败换成另一类）。
  const intCtx = hlsl2glsl(
    "void main(){ int k=7; int m = 3 * (k + 1); gl_FragColor=vec4(float(m)); }",
    "frag",
    {},
    () => null,
  );
  if (/3\.0 \* \(k \+ 1\)/.test(intCtx)) {
    wireErrors.push("纯整数括号表达式不得补 .0（int m = 3 * (k + 1) 会变成 float→int 错误）");
  }
  // 源码守卫：这一段必须在循环里，且 floatNames 块也在循环内 ——
  // perspective 的 `1 / (1 - t)` 需要先由 floatNames 块把 `1 - t` 改成 `1.0 - t`，
  // 括号扫描下一轮才看得到小数点。floatNames 留在循环外时第二轮因 code 未变而 break。
  const hs = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/hlsl2glsl.js"), "utf8");
  const loopStart = hs.indexOf("for (let pass = 0; pass < 8; pass++)");
  const loopEnd = hs.indexOf("if (code === before) break");
  if (loopStart < 0 || loopEnd < 0) {
    wireErrors.push("hlsl2glsl.js 的整浮混合改写必须包在迭代到不动点的循环里");
  } else {
    const body = hs.slice(loopStart, loopEnd);
    if (!/floatNames/.test(body)) {
      wireErrors.push("floatNames 块必须在不动点循环内（否则 1 / (1 - t) 这类两趟依赖修不到）");
    }
  }
}

// [we-scene patch] **同名 float 声明优先于 width 表**（9b 标量广播的闸门）。
// width 表用 `vecN <名字>` 全文扫，会把函数签名形参一起收进来：common_blending.h
// 有 24 个 `vec3 BlendXxx(vec3 base, vec3 blend)`，于是 blend 被登记成 vec3。
// blendgradient.frag 的 main() 里却是 `float blend = 1.0;`，广播成
// `blend = vec3(smoothstep(…))` 后报 dimension mismatch —— 24 张壁纸的混合渐变全灭，
// 而作者原式完全合法。
{
  const src = [
    "vec3 BlendLinearDodge(vec3 base, vec3 blend) { return min(base + blend, vec3(1.0)); }",
    "uniform float g_Multiply;",
    "void main() {",
    "  float gradient = 0.5;",
    "  float blend = 1.0;",
    "  blend = smoothstep(saturate(gradient - 0.1), saturate(gradient + 0.1), g_Multiply);",
    "  gl_FragColor = vec4(blend);",
    "}",
  ].join("\n");
  const glsl = hlsl2glsl(src, "frag", {}, () => null);
  if (/blend = vec3\s*\(/.test(glsl)) {
    wireErrors.push(
      "局部 `float blend` 不得被 9b 广播成 vec3：width 表收了 common_blending.h 的函数形参，" +
        "同名 float 声明必须优先（24 张壁纸的混合渐变 pass）",
    );
  }
  // 反向：真正的 vecN 变量仍要能被标量广播（否则 sine_wave 一类会回归）
  const vecSrc = [
    "uniform float u_Amp;",
    "void main() {",
    "  vec2 waveCoord = vec2(0.0);",
    "  waveCoord = pow(saturate(u_Amp), 2.0);",
    "  gl_FragColor = vec4(waveCoord, 0.0, 1.0);",
    "}",
  ].join("\n");
  const vecGlsl = hlsl2glsl(vecSrc, "frag", {}, () => null);
  if (!/waveCoord = vec2\s*\(/.test(vecGlsl)) {
    wireErrors.push("真正的 vecN 变量仍须被标量广播（闸门收得过紧会让 sine_wave 一类回归）");
  }
}

// [we-scene patch] **内联比较表达式参与算术**：`depth *= (depth < 0.6) * 6.0;`
// （gaussian.frag 的 PRECISE 分支，16 pass / 6 壁纸）。HLSL 把 bool 当 0/1 提升，
// GLSL ES 报 `'*' : … 'bool' and … 'float'`，整个高斯模糊 pass 被跳过。
// 既有的 10c 只认已声明的 bool 变量名，内联比较没有变量可收集。
{
  const hit = hlsl2glsl(
    "void main(){ float depth=0.5; depth *= (depth < 0.6) * 6.0; gl_FragColor=vec4(depth); }",
    "frag",
    {},
    () => null,
  );
  if (!/float\(depth < 0\.6\)/.test(hit)) {
    wireErrors.push("内联比较参与算术必须包 float()：(depth < 0.6) * 6.0 在 GLSL ES 编不过");
  }
  // 不得误伤条件语句：if / 三元 / for / while 里的比较必须原样保留
  const guards = [
    ["if", "void main(){ float d=0.5; float o=0.0; if (d < 0.6) { o=1.0; } gl_FragColor=vec4(o); }", /if \(d < 0\.6\)/],
    ["三元", "void main(){ float d=0.5; float o = (d < 0.6) ? 1.0 : 0.0; gl_FragColor=vec4(o); }", /\(d < 0\.6\) \?/],
    ["while", "void main(){ float s=0.0; int i=0; while ((i < 3)) { s+=1.0; i++; } gl_FragColor=vec4(s); }", /while \(\(i < 3\)\)/],
    ["逻辑与", "void main(){ float a=1.0,b=2.0; float o=0.0; if ((a < b && b < 3.0)) o=1.0; gl_FragColor=vec4(o); }", /a < b && b < 3\.0/],
  ];
  for (const [label, src, want] of guards) {
    const g = hlsl2glsl(src, "frag", {}, () => null);
    if (!want.test(g)) wireErrors.push(`条件语句里的比较不得被包 float()（${label}）`);
  }
}

// ---------- audioValue varying 钳制（3737267090 条动画缺失） ----------
// 示波器把频谱塞进 varying vec4 audioValue[N]；Android 路径 RES=32 → N=28，
// 加上 v_TexCoord/Persp/View 共 31 槽，桌面 ANGLE MAX_VARYING_VECTORS=30 链接失败
// →「跳过效果」→ 属性「条」开着画面上没有波形。转译器必须把 N 与 bufferRes 钳到 ≤24。
{
  const hlslSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/hlsl2glsl.js"), "utf8");
  if (!/AUDIO_VARYING_CAP\s*=\s*24/.test(hlslSrc) || !/audioValue/.test(hlslSrc)) {
    wireErrors.push("hlsl2glsl 必须钳制 audioValue varying 数组（AUDIO_VARYING_CAP=24）");
  }
  const oscPkgPath = join(LIB, "3737267090", "scene.pkg");
  if (!fs.existsSync(oscPkgPath)) {
    console.log("  （跳过 3737267090 语料：本机无此壁纸）");
  } else {
    const pkg = parsePkg(fs.readFileSync(oscPkgPath));
    const vert = getEntry(pkg, "shaders/workshop/2799421411/effects/audio_responsive_oscilloscope.vert");
    const frag = getEntry(pkg, "shaders/workshop/2799421411/effects/audio_responsive_oscilloscope.frag");
    const resolver = makeResolver(pkg);
    const combos = { GLOW: 1, SUPPRESS: 1 }; // 本墙默认 RESOLUTION=32
    const vGlsl = hlsl2glsl(readText(vert), "vert", combos, resolver, readText(frag));
    const fGlsl = hlsl2glsl(readText(frag), "frag", combos, resolver, readText(vert));
    const sizes = [...`${vGlsl}\n${fGlsl}`.matchAll(/audioValue\s*\[\s*(\d+)\s*\]/g)].map((m) => Number(m[1]));
    if (!sizes.length) {
      wireErrors.push("3737267090 oscilloscope 转译后应保留 audioValue 数组");
    }
    for (const n of sizes) {
      if (!(n <= 24)) {
        wireErrors.push(`audioValue[${n}] 必须 ≤24（否则 ANGLE 装不下 varying，条动画被跳过）`);
      }
    }
    if (/audioValue\s*\[\s*(?:28|60|32)\s*\]/.test(vGlsl + fGlsl)) {
      wireErrors.push("audioValue 不得残留未钳制的 28/32/60（改坏钳制即红）");
    }
    // RES=64 作者写 60，同样必须钳住
    const v64 = hlsl2glsl(readText(vert), "vert", { RESOLUTION: 64 }, resolver, readText(frag));
    const n64 = [...v64.matchAll(/audioValue\s*\[\s*(\d+)\s*\]/g)].map((m) => Number(m[1]));
    if (n64.some((n) => n > 24)) {
      wireErrors.push(`RESOLUTION=64 的 audioValue 必须 ≤24，实得 [${n64}]`);
    }
    console.log(`  oscilloscope varying 钳制：默认 ${sizes.join("/")}，RES64 ${n64.join("/") || "—"}`);
  }
}

// ---------- 复合赋值右侧的布尔表达式（2067939514 音频条整条效果被跳过） ----------
// 三条互补规则里的第三条：10c 认「已声明的 bool 变量名」、10c-2 认「括号里的比较」，
// 本条认「比较/逻辑直接写在复合赋值右侧、没有括号」。转译器不补这条时产物是非法
// GLSL，renderLayer 只 warn 后跳过**整个效果**。
{
  // ① 真实语料：2067939514 的 Simple_Audio_Bars（SHAPE=4）两处都必须被包 float()
  const barsPkg = join(LIB, "2067939514", "scene.pkg");
  if (!fs.existsSync(barsPkg)) {
    console.log("  （跳过 2067939514 语料：本机无此壁纸）");
  } else {
    const pkg = parsePkg(fs.readFileSync(barsPkg));
    const sj = JSON.parse(readText(getEntry(pkg, "scene.json")));
    const combosList = [];
    for (const o of sj.objects || []) {
      for (const e of o.effects || []) {
        if (!String(e.file || "").includes("Simple_Audio_Bars")) continue;
        for (const p of e.passes || []) combosList.push(p.combos || {});
      }
    }
    if (!combosList.length) {
      wireErrors.push("2067939514 应挂 Simple_Audio_Bars 效果（语料前提）");
    }
    const frag = getEntry(pkg, "shaders/workshop/2084198056/effects/Simple_Audio_Bars.frag");
    if (!frag) {
      wireErrors.push("2067939514 包内应含 Simple_Audio_Bars.frag");
    } else {
      const resolver = makeResolver(pkg);
      let minWrapped = Infinity;
      for (const cb of combosList) {
        const out = hlsl2glsl(readText(frag), "frag", cb, resolver);
        const wrapped = (out.match(/[-+*/]= float\(/g) || []).length;
        minWrapped = Math.min(minWrapped, wrapped);
        for (const site of boolTailSites(out)) {
          wireErrors.push(`2067939514 ${JSON.stringify(cb)} 残留布尔尾随赋值：${site}`);
        }
      }
      if (!(minWrapped >= 2)) {
        wireErrors.push(`2067939514 Simple_Audio_Bars 每组 combos 至少 2 处需包 float()，实得 ${minWrapped}`);
      }
    }
  }
  // ② 反例：bool 目标、以及右侧带顶层三元的写法不得被改写
  //（3577990983/3573886911 frame_builder 的 notchEnabled / notch 就是这两种形态，
  //  包成 float() 反而会把本来能编过的 shader 写坏）
  const neg = hlsl2glsl(
    [
      "uniform float u_Notch3;",
      "uniform vec2 v_TexCoord;",
      "uniform vec2 quadrant;",
      "void main() {",
      "  bool notchEnabled = false;",
      "  float notch = 1.0;",
      "  notchEnabled = v_TexCoord.x > 0.0 && v_TexCoord.y > 0.0 ? u_Notch3 : notchEnabled;",
      "  notch = v_TexCoord.x == quadrant.x && v_TexCoord.y == quadrant.y ? notch : -1e5;",
      "  gl_FragColor = vec4(notch, notchEnabled ? 1.0 : 0.0, 0.0, 1.0);",
      "}",
    ].join("\n"),
    "frag",
    {},
    () => null,
  );
  if (/notchEnabled = float\(/.test(neg)) {
    wireErrors.push("bool 目标的赋值不得被包 float()（frame_builder 的 notchEnabled）");
  }
  if (/notch = float\(/.test(neg)) {
    wireErrors.push("右侧带顶层三元的赋值不得被包 float()（类型来自分支，不是条件）");
  }
  if (!/notchEnabled = v_TexCoord\.x > 0\.0/.test(neg)) {
    wireErrors.push("反例语句必须原样保留（改坏了说明规则过宽）");
  }
  // ③ 全库：转译产物里不得残留该形态（boolTailAgg 在主循环里收集）
  if (boolTailAgg.size) {
    wireErrors.push(`全库仍有 ${boolTailAgg.size} 种布尔尾随赋值形态（GLSL 编不过，整条效果被跳过）`);
  }
}

// [we-scene patch] **科学计数法字面量整体挖洞**（在补 .0 的全部规则之前）。
// `1e-6` 指数部分的数字前面是 `-`，逃不过那些「整数字面量」正则的负向后顾，
// 被改成 `1.0e-6.0` → ANGLE 报 `'.0' : syntax error`，整个 pass 被跳过
// （procedural_noise / lens_distortion / frame_builder / oscilloscope，8 pass / 7 壁纸）。
// 作者写的是防除零下限 max(1e-6, x)，本来完全合法。
{
  const one = hlsl2glsl(
    "uniform float u_fps;\nvoid main(){ float v = max(1e-6, u_fps); gl_Position=vec4(v); }",
    "vert",
    {},
    () => null,
  );
  if (/1\.0e-6\.0|e-6\.0/.test(one)) {
    wireErrors.push("科学计数法字面量被补 .0（1e-6 → 1.0e-6.0），必须在补 .0 之前整体挖洞保护");
  }
  if (!/max\(1e-6,/.test(one)) {
    wireErrors.push(`科学计数法字面量未原样保留：${(one.match(/max\([^)]*\)/) || ["?"])[0]}`);
  }
  // 多个字面量共存时回填索引不能错位 —— 占位符里若含十进制数字，序号本身会被
  // 补 .0 规则改写（\u00010\u0001 → \u00010.0\u0001），回填后 1e-6 会变成 0.0：
  // 静默算错，比原缺陷更糟（不报编译错）。故占位符用一元记数。
  const multi = hlsl2glsl(
    "uniform float a;\nvoid main(){ float x = max(1e-6, a) + max(2.5e-3, a) * 1e10; gl_Position=vec4(x); }",
    "vert",
    {},
    () => null,
  );
  for (const lit of ["1e-6", "2.5e-3", "1e10"]) {
    if (!multi.includes(lit)) {
      wireErrors.push(`多个科学计数法共存时 ${lit} 回填错位（占位符不得含十进制数字）`);
    }
  }
}

// [we-scene patch] **写 varying 的副本机制不得撞上作者的同名局部量**。
// HLSL 允许局部量遮蔽 varying：chromatic_aberration.frag 顶部 `varying vec4 timer;`，
// main() 里又写 `vec4 timer = texSample2D(...)`。无条件造副本会插入
// `vec4 timer_rw = timer;`，而作者那句也被整词替换成同名声明 → `redefinition`，
// 整个色散 pass 被跳过（timer/rValue/gValue/bValue 四名同时中招，7 pass / 7 壁纸）。
{
  const shadowed = [
    "varying vec4 timer;",
    "uniform sampler2D g_Texture0;",
    "varying vec2 v_TexCoord;",
    "void main() {",
    "  vec4 timer = texSample2D(g_Texture0, v_TexCoord);",
    "  timer.x += 0.1;",
    "  gl_FragColor = timer;",
    "}",
  ].join("\n");
  const g1 = hlsl2glsl(shadowed, "frag", {}, () => null);
  if ((g1.match(/\btimer_rw\s*=/g) || []).length > 1) {
    wireErrors.push("作者已声明同名局部量时不得再造 _rw 副本（会 redefinition，整个 pass 被跳过）");
  }
  // 反向：真正需要副本的场景（写 varying 但无局部声明）必须照旧工作
  const needsCopy = [
    "varying vec2 v_TexCoord;",
    "uniform sampler2D g_Texture0;",
    "void main() {",
    "  v_TexCoord.y += 0.1;",
    "  gl_FragColor = texSample2D(g_Texture0, v_TexCoord);",
    "}",
  ].join("\n");
  const g2 = hlsl2glsl(needsCopy, "frag", {}, () => null);
  if (!/vec2 v_TexCoord_rw = v_TexCoord;/.test(g2)) {
    wireErrors.push("写入 varying 但无同名局部量时仍须造 _rw 副本（GLSL ES 的 in 是只读的）");
  }
}

// [we-scene patch] **声明式初始化的向量→标量截断**：
// `float mask = texSample2D(...)`（sharpen_filter）/
// `float pointer = g_PointerPosition.yx * u_speed`（chromatic_aberration）。
// 第 9 段只处理「已声明变量之间的赋值」，不看声明式初始化。
{
  const t1 = hlsl2glsl(
    "uniform sampler2D g_Texture1;\nvarying vec2 v_TexCoord;\nvoid main(){ float mask = texSample2D(g_Texture1, v_TexCoord); gl_FragColor=vec4(mask); }",
    "frag",
    {},
    () => null,
  );
  if (!/float mask = \(texture\([^)]*\)\)\.x;/.test(t1)) {
    wireErrors.push("float x = texture(...) 必须截断成 .x（GLSL ES 无 vec4→float 隐式转换）");
  }
  const t2 = hlsl2glsl(
    "uniform vec2 g_PointerPosition;\nuniform float u_s;\nvoid main(){ float p = g_PointerPosition.yx * u_s; gl_FragColor=vec4(p); }",
    "frag",
    {},
    () => null,
  );
  if (!/float p = \(g_PointerPosition\.yx \* u_s\)\.x;/.test(t2)) {
    wireErrors.push("float x = <向量 op 标量> 必须截断成 .x");
  }
  // 不得误伤本来就是标量的右值：两侧都是 float / length / dot / vec.x
  const safe = [
    ["float*float", "uniform float a, b;\nvoid main(){ float v = a * b; gl_FragColor=vec4(v); }"],
    ["length(vec)", "uniform vec3 c;\nvoid main(){ float v = length(c); gl_FragColor=vec4(v); }"],
    ["dot(a,b)", "uniform vec3 a,b;\nvoid main(){ float v = dot(a, b); gl_FragColor=vec4(v); }"],
    ["vec.x*float", "uniform vec3 c;\nuniform float k;\nvoid main(){ float v = c.x * k; gl_FragColor=vec4(v); }"],
  ];
  for (const [label, src] of safe) {
    const g = hlsl2glsl(src, "frag", {}, () => null);
    if (/float v = \(.*\)\.x;/.test(g)) {
      wireErrors.push(`标量右值不得被截断（${label}）：会报 field selection requires vector`);
    }
  }
  // common_blending.h 的形参污染同样要挡住（与 9b 闸门同源）：
  // `float blendAlpha = blend * g_Multiply;` 两侧都是 float，blend 却在 width 表里。
  const blendSrc = [
    "vec3 BlendLinearDodge(vec3 base, vec3 blend) { return min(base + blend, vec3(1.0)); }",
    "uniform float g_Multiply;",
    "void main() {",
    "  float blend = 0.5;",
    "  float blendAlpha = blend * g_Multiply;",
    "  gl_FragColor = vec4(blendAlpha);",
    "}",
  ].join("\n");
  const bg = hlsl2glsl(blendSrc, "frag", {}, () => null);
  if (/float blendAlpha = \(.*\)\.x;/.test(bg)) {
    wireErrors.push("同名 float 声明优先于 width 表（否则 blend * g_Multiply 被误截断）");
  }
}

// [we-scene patch] **`for (int …)` 循环头必须在补 .0 之前挖洞保护**。
// common.h 有 `float atan2(float y, float x)`，其形参 y/x 被 floatNames 收进来，
// 于是「float 变量 ± 整数」把 `for (int y = -1; ...)` 的 -1 补成 -1.0，
// ANGLE 报 `cannot convert from 'const float' to 'mediump int'`（7 pass / 3 壁纸）。
{
  const loopSrc = [
    "float atan2(float y, float x) { return atan(y, x); }",
    "void main() {",
    "  float s = 0.0;",
    "  for (int y = -1; y <= 1; y++) { for (int x = -1; x <= 1; x++) { s += 1.0; } }",
    "  gl_FragColor = vec4(s);",
    "}",
  ].join("\n");
  const g = hlsl2glsl(loopSrc, "frag", {}, () => null);
  if (/for \(int [xy] = -1\.0/.test(g)) {
    wireErrors.push("for (int …) 循环头里的整数不得补 .0（float→int 转换失败，整个 pass 被跳过）");
  }
  // 回填点的取值范围很窄，两边都撞过墙 —— 这两条守住它：
  // 1) 挖洞必须仍让 collectIntNames 认出循环变量（否则 godrays 的 float(i) 丢失）
  const godrays = hlsl2glsl(
    "void main(){ vec4 a=vec4(0.0); const int n=30; const float d = n - 1; for (int i=0;i<n;++i){ a += vec4(1.0) * (i / d); } gl_FragColor=a; }",
    "frag",
    {},
    () => null,
  );
  if (!/float\(i\) \/ d/.test(godrays)) {
    wireErrors.push("for 头挖洞后 collectIntNames 仍须认出循环变量（否则 i / float 不被改写）");
  }
  // 2) 回填必须早于「整型循环边界 float→int」那条规则
  const bound = hlsl2glsl(
    "uniform float u_It;\nvoid main(){ float s=0.0; for (int i = 0; i < u_It; i++) s+=1.0; gl_FragColor=vec4(s); }",
    "frag",
    {},
    () => null,
  );
  if (!/i < int\(u_It\)/.test(bound)) {
    wireErrors.push("for 头回填必须早于循环边界 float→int 规则（否则 i < u_Iterations 不再包 int()）");
  }
}

// [we-scene patch] **一维数组下标是 float 时包 int()**：
// `float index = floor(v_TexCoord.x * 64.0); … arr[index]` —— HLSL 隐式取整，
// GLSL ES 报 `'[]' : integer expression required`（7 pass / 4 壁纸）。
{
  const g = hlsl2glsl(
    "uniform float arr[64];\nvarying vec2 v_TexCoord;\nvoid main(){ float index = floor(v_TexCoord.x * 64.0); float a = arr[index]; gl_FragColor=vec4(a); }",
    "frag",
    {},
    () => null,
  );
  if (!/arr\[int\(index\)\]/.test(g)) {
    wireErrors.push("float 变量作数组下标必须包 int()（GLSL ES 要求整型下标）");
  }
  // 不得误伤：整数字面量下标 / 循环变量 / 已写 int() / 二维展平
  const safe = [
    ["整数字面量", "uniform float arr[8];\nvoid main(){ float v = arr[2]; gl_FragColor=vec4(v); }", /arr\[2\]/],
    ["循环变量", "uniform float arr[8];\nvoid main(){ float s=0.0; for(int i=0;i<8;i++) s += arr[i]; gl_FragColor=vec4(s); }", /arr\[i\]/],
    ["已写 int()", "uniform float arr[8];\nuniform float u_k;\nvoid main(){ float v = arr[int(u_k)]; gl_FragColor=vec4(v); }", /arr\[int\(u_k\)\]/],
  ];
  for (const [label, src, want] of safe) {
    const s = hlsl2glsl(src, "frag", {}, () => null);
    if (!want.test(s)) wireErrors.push(`数组下标不得被重复包裹（${label}）`);
  }
  // 二维 packed 下标展平仍须工作（10d 的既有能力）
  const two = hlsl2glsl(
    "uniform float g_AudioSpectrum64Left[64];\nvoid main(){ float b=1.0; float v = g_AudioSpectrum64Left[b/4][b%4]; gl_FragColor=vec4(v); }",
    "frag",
    {},
    () => null,
  );
  if (!/\* 4 \+ int\(/.test(two)) {
    wireErrors.push("float[64] 的二维 packed 下标展平不得被一维规则截断");
  }
}

// [we-scene patch] **宏展开产生的相邻符号**：`-SHADOWMASK_HORIZGAPWIDTH` 而
// `#define SHADOWMASK_HORIZGAPWIDTH -1.3` → `--1.3`。HLSL 按数值折叠（= +1.3）；
// GLSL 把 `--` 当自减，报 `l-value required (can't modify a const)`（6 pass / 4 壁纸）。
//
// 两层行为（数值等效、都 = +1.3，下面两种文本形态都收，但**不得**放宽成任意文本）：
//   ① 主路径（G10）：`hlsl2glsl.js` 的 `parenthesizeSignedMacroBodies` 在**宏定义期**
//      就把以一元 ± 开头的宏体括号化 ⇒ `-W` 展开成 `-(-1.3)`，**根本不产生 `--`**；
//   ② 兜底：同文件里的事后折叠补丁只覆盖「符号前是空格/逗号/左括号」的形态，那条路径给出 `+1.3`。
{
  /** 取 main 体里**真正那次** `G(0.5, …)` 调用（括号配平；函数原型 `G(float x, float o)` 不算）。 */
  const callText = (src) => {
    const i = src.indexOf("G(0.5,");
    if (i < 0) return "?";
    let depth = 0;
    for (let k = i + 1; k < src.length; k++) {
      if (src[k] === "(") depth++;
      else if (src[k] === ")" && --depth === 0) return src.slice(i, k + 1);
    }
    return src.slice(i);
  };
  const g = hlsl2glsl(
    "#define W -1.3\nfloat G(float x, float o){ return x+o; }\nvoid main(){ float v = G(0.5, -W); gl_FragColor=vec4(v); }",
    "frag",
    {},
    () => null,
  );
  if (/--1\.3/.test(g)) {
    wireErrors.push("宏展开出的 `--<数字>` 必须折叠成 +（GLSL 会当自减运算符）");
  }
  // 新不变量：实参必须是定义期括号化 `-(-1.3)`（主路径）或事后折叠 `+1.3`（兜底）之一。
  if (!/G\(0\.5, (?:\+1\.3|-\(-1\.3\))\)/.test(g)) {
    wireErrors.push(`宏展开的负宏体须括号化 -(-1.3) 或折叠成 +1.3，实得 ${callText(g)}`);
  }
  // 与文本形态无关的守护：无论将来走哪条路径，都不得残留非法相邻符号（`--`/`+-` 紧跟数字）。
  const illegal = g.match(/[+-][+-][ \t]*(?=[\d.])/g);
  if (illegal) {
    wireErrors.push(`宏展开后残留非法相邻符号 ${JSON.stringify(illegal)}`);
  }
  // 真自增/自减与「减负号变量」不得被碰
  const keep = [
    ["自减 i--", "void main(){ float s=0.0; for(int i=8;i>0;i--) s+=1.0; gl_FragColor=vec4(s); }", /i--/],
    ["自增 i++", "void main(){ float s=0.0; for(int i=0;i<8;i++) s+=1.0; gl_FragColor=vec4(s); }", /i\+\+/],
    ["a - -b", "uniform float a,b;\nvoid main(){ float v = a - -b; gl_FragColor=vec4(v); }", /a - -b/],
  ];
  for (const [label, src, want] of keep) {
    const s = hlsl2glsl(src, "frag", {}, () => null);
    if (!want.test(s)) wireErrors.push(`真自增/自减与变量取负不得被折叠（${label}）`);
  }
}

// [we-scene patch] **窄向量声明接更宽右值需截断** + **float x = int(...)**。
// `vec3 albedo = texSample2D(...)`（cutout_vignette / shimmer，4 pass / 4 壁纸）；
// `float iterations = int(u_iterations)`（blur_gaussian，4 pass / 2 壁纸，
// 作者想取整，所以外面包 float() 而不是删掉 int()——删掉会改变数值与循环边界）。
{
  const g1 = hlsl2glsl(
    "uniform sampler2D g_Texture0;\nvarying vec4 v_TexCoord;\nvoid main(){ vec3 albedo = texSample2D(g_Texture0, v_TexCoord.xy); gl_FragColor=vec4(albedo,1.0); }",
    "frag",
    {},
    () => null,
  );
  if (!/vec3 albedo = \(texture\([^;]*\)\)\.xyz;/.test(g1)) {
    wireErrors.push("vec3 x = texture(...) 必须截成 .xyz（GLSL ES 无 vec4→vec3 隐式转换）");
  }
  const g2 = hlsl2glsl(
    "uniform float u_it;\nvoid main(){ float iterations = int(u_it); gl_FragColor=vec4(iterations); }",
    "frag",
    {},
    () => null,
  );
  if (!/float iterations = float\(int\(u_it\)\);/.test(g2)) {
    wireErrors.push("float x = int(...) 必须包 float() 保留取整语义（不能删掉 int()）");
  }
  // vec4 = texture 本来合法，不得多包
  const g3 = hlsl2glsl(
    "uniform sampler2D g_T;\nvarying vec2 uv;\nvoid main(){ vec4 a = texSample2D(g_T, uv); gl_FragColor=a; }",
    "frag",
    {},
    () => null,
  );
  if (/vec4 a = \(texture/.test(g3)) {
    wireErrors.push("vec4 = texture(...) 同宽，不得被截断包裹");
  }
}

// [we-scene patch] **宏只对它自己的 #define 行之后生效**（C 预处理器语义）。
// light_map.frag 的 `#else` 分支有 `#define emitters 1.0`，而它**上方**的
// `vec3 lightMap = CAST3(0.0), emitters;` 是变量声明。全文替换会把声明也换成
// `…, 1.0` → `'1.0' : syntax error`，整个 light_map pass 被跳过（5 pass / 5 壁纸）。
{
  const src = [
    "vec3 lightMap = vec3(0.0), emitters;",
    "#define emitters 1.0",
    "void main() {",
    "  lightMap = lightMap * emitters;",
    "  gl_FragColor = vec4(lightMap, 1.0);",
    "}",
  ].join("\n");
  const g = hlsl2glsl(src, "frag", {}, () => null);
  if (!/vec3 lightMap = vec3\(0\.0\), emitters;/.test(g)) {
    wireErrors.push("#define 之前的同名标识符不得被宏替换（C 预处理器语义：宏只向后生效）");
  }
  if (!/lightMap \* 1\.0/.test(g)) {
    wireErrors.push("#define 之后的引用仍须正常展开（不能因位置检查而整体失效）");
  }
}

// [we-scene patch] **varying 类型跨 stage 不一致的两个方向都要处理**。
// 既有逻辑只做「顶点更宽 → 加宽片元」；constellation 是反过来（vert vec2 /
// frag vec4），audio_buffer_accumulation 的 v_AccumulationRate 同理（vec2 / vec3）。
// 链接期报 `Types of varying 'x' differ between VERTEX and FRAGMENT shaders`，
// 整个 pass 被跳过（6 壁纸）。收窄安全：顶点没写的分量本来就是未定义值。
{
  const vert = "varying vec2 v_TexCoord;\nvoid main(){ v_TexCoord = vec2(0.0); gl_Position = vec4(0.0); }";
  const frag = [
    "varying vec4 v_TexCoord;",
    "uniform sampler2D g_Texture0;",
    "void main(){ gl_FragColor = texSample2D(g_Texture0, v_TexCoord.xy); }",
  ].join("\n");
  const g = hlsl2glsl(frag, "frag", {}, () => null, vert);
  if (!/^in vec2 v_TexCoord;/m.test(g)) {
    wireErrors.push("片元 varying 比顶点宽时必须收窄到顶点类型（否则链接期 varying types differ）");
  }
  // 片元真的读了超出顶点宽度的分量时不得收窄（作者语义如此，留给真实编译暴露）
  const frag2 = [
    "varying vec4 v_TexCoord;",
    "void main(){ gl_FragColor = vec4(v_TexCoord.zw, 0.0, 1.0); }",
  ].join("\n");
  const g2 = hlsl2glsl(frag2, "frag", {}, () => null, vert);
  if (/^in vec2 v_TexCoord;/m.test(g2)) {
    wireErrors.push("片元读了超出顶点宽度的分量时不得收窄（会把编译错误变成静默算错）");
  }
  // 反方向（顶点更宽 → 加宽片元）必须照旧工作
  const vertWide = "varying vec4 v_T;\nvoid main(){ v_T = vec4(0.0); gl_Position = vec4(0.0); }";
  const fragNarrow = "varying vec2 v_T;\nvoid main(){ gl_FragColor = vec4(v_T, 0.0, 1.0); }";
  const g3 = hlsl2glsl(fragNarrow, "frag", {}, () => null, vertWide);
  if (!/^in vec4 v_T;/m.test(g3)) {
    wireErrors.push("顶点 varying 更宽时仍须加宽片元声明（既有能力不得回归）");
  }
}

// [we-scene patch] **max/min 标量广播：第二参含运算时也要补**。
// `v_Transforms.zw = max(1e-6, u_scale * g_Texture0Resolution.xy / 3.0);`
// （procedural_noise / lens_distortion / frame_builder，5 pass / 4 壁纸）。
// 既有那条要求第二参是纯 swizzle 标识符，含运算就漏掉 → `dimension mismatch`。
// 宽度从赋值左侧的 swizzle 读（.zw → 2），比推断右侧表达式宽度可靠。
{
  const g = hlsl2glsl(
    "uniform float u_scale;\nuniform vec4 g_Texture0Resolution;\nvarying vec4 v_Transforms;\nvoid main(){ v_Transforms.zw = max(1e-6, u_scale * g_Texture0Resolution.xy / 3.0); gl_Position=vec4(0.0); }",
    "vert",
    {},
    () => null,
  );
  if (!/max\(vec2\(1e-6\),/.test(g)) {
    wireErrors.push("max/min 的标量首参必须按左侧 swizzle 宽度广播（含运算的第二参也要覆盖）");
  }
  // 同宽 / 标量赋值不得被包
  const safe = [
    ["同宽 vec2", "uniform vec2 a,b;\nvarying vec4 v;\nvoid main(){ v.zw = max(a, b); gl_Position=vec4(0.0); }", /max\(a, b\)/],
    ["标量赋标量", "uniform float a;\nvarying vec4 v;\nvoid main(){ v.z = max(0.5, a); gl_Position=vec4(0.0); }", /max\(0\.5, a\)/],
  ];
  for (const [label, src, want] of safe) {
    const s2 = hlsl2glsl(src, "vert", {}, () => null);
    if (!want.test(s2)) wireErrors.push(`max/min 同宽或标量场景不得被广播包裹（${label}）`);
  }
}

// [we-scene patch] **宏名撞上作者的同名变量声明**：只保护声明那一行。
// 内置 common_blending.h 有 `#define LUMINANCE_FACTOR vec3(0.11, 0.59, 0.3)`，
// tone_mapping.frag 自己写 `const vec3 LUMINANCE_FACTOR = vec3(0.2126, …);`。
// 不保护声明行 → `const vec3 vec3(0.11, …) = …` → `'vec3' : syntax error`，
// 整个色调映射 pass 被跳过（5 pass / 5 壁纸）。
// 也不能让宏整体失效：公共头里那些引用在作者声明**之前**，会变成
// `undeclared identifier`（GLSL 要求先声明后使用）。
{
  const src = [
    "#define LUMA vec3(0.11, 0.59, 0.3)",
    "float greyscale(vec3 c) { return dot(LUMA, c); }",
    "const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);",
    "void main() { gl_FragColor = vec4(greyscale(vec3(1.0))); }",
  ].join("\n");
  const g = hlsl2glsl(src, "frag", {}, () => null);
  if (!/const vec3 LUMA = vec3\(0\.2126/.test(g)) {
    wireErrors.push("宏名撞同名变量声明时，声明那一行不得被宏替换（会变成 vec3 vec3(...) 语法错误）");
  }
  // 声明之前的引用仍须展开成宏值，否则 undeclared identifier
  if (!/dot\(vec3\(0\.11/.test(g)) {
    wireErrors.push("作者声明之前的引用仍须展开宏值（宏整体失效会导致 undeclared identifier）");
  }
}

// [we-scene patch] **显式 vecN(...) 构造赋给更窄的向量声明**：
// `vec3 finalColor = vec4(rValue.r, gValue.g, bValue.b, 0.1);`
// （chromatic_aberration，5 壁纸）—— HLSL 隐式丢掉第 4 个分量，
// GLSL ES 报 `'=' : dimension mismatch`，整个色散 pass 被跳过。
{
  const g = hlsl2glsl(
    "uniform vec4 rV,gV,bV;\nvoid main(){ vec3 finalColor = vec4(rV.r, gV.g, bV.b, 0.1); gl_FragColor=vec4(finalColor,1.0); }",
    "frag",
    {},
    () => null,
  );
  if (!/vec3 finalColor = \(vec4\([^;]*\)\)\.xyz;/.test(g)) {
    wireErrors.push("vec3 x = vec4(...) 必须截成 .xyz（GLSL ES 无隐式丢分量）");
  }
  // 同宽构造不得被包
  for (const [label, src, want] of [
    ["vec3=vec3", "void main(){ vec3 a = vec3(0.5); gl_FragColor=vec4(a,1.0); }", /vec3 a = vec3\(0\.5\);/],
    ["vec2=vec2", "void main(){ vec2 a = vec2(0.5, 0.3); gl_FragColor=vec4(a,0,1); }", /vec2 a = vec2\(0\.5, 0\.3\);/],
  ]) {
    const s2 = hlsl2glsl(src, "frag", {}, () => null);
    if (!want.test(s2)) wireErrors.push(`同宽 vecN 构造不得被截断包裹（${label}）`);
  }
}

// [we-scene patch] vec4 v_TexCoord 喂给 texture：GLSL 只要 vec2，必须 .xy。
// 2902406982 clipping_mask 两侧都是 vec4 时「加宽」路径不触发，编不过 →
// 效果跳过 → 白三角直出（「窗口 Box」白块）。
{
  const clipSrc = [
    "varying vec4 v_TexCoord;",
    "uniform sampler2D g_Texture0;",
    "uniform sampler2D g_Texture1;",
    "uniform vec2 u_textureScale;",
    "void main() {",
    "  vec4 albedo = texSample2D(g_Texture0, v_TexCoord);",
    "  vec2 uvTex = ((v_TexCoord * 2.0 - 1.0) / u_textureScale);",
    "  vec4 clip = texSample2D(g_Texture1, v_TexCoord + uvTex);",
    "  gl_FragColor = albedo;",
    "}",
  ].join("\n");
  const clipVert = [
    "attribute vec2 a_TexCoord;",
    "varying vec4 v_TexCoord;",
    "void main() { v_TexCoord.xy = a_TexCoord; gl_Position = vec4(0.); }",
  ].join("\n");
  const glsl = hlsl2glsl(clipSrc, "frag", {}, () => null, clipVert);
  if (/texture\s*\(\s*g_Texture0\s*,\s*v_TexCoord\s*\)/.test(glsl)) {
    wireErrors.push("texture(sampler, vec4 v_TexCoord) 必须截成 .xy");
  }
  if (!/texture\s*\(\s*g_Texture0\s*,\s*v_TexCoord\.xy\s*\)/.test(glsl)) {
    wireErrors.push("texture 的 vec4 UV 应改写为 v_TexCoord.xy");
  }
  if (/vec2\s+uvTex\s*=\s*\(\(\s*v_TexCoord\s*\*/.test(glsl)) {
    wireErrors.push("vec2 赋值里的裸 vec4 v_TexCoord 必须 .xy");
  }
  if (!/texture\s*\(\s*g_Texture1\s*,\s*\(\s*v_TexCoord\.xy\s*\+/.test(glsl)) {
    wireErrors.push("texture(s, v_TexCoord + offset) 必须把左侧截成 .xy");
  }
  const hlslSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/hlsl2glsl.js"), "utf8");
  if (!/vec4\/vec3 当 UV 用/.test(hlslSrc)) {
    wireErrors.push("hlsl2glsl.js 必须包含 vec4/vec3 UV 截断");
  }
  const clipPkg = join(LIB, "2902406982", "scene.pkg");
  if (fs.existsSync(clipPkg)) {
    let pkg;
    try { pkg = parsePkg(fs.readFileSync(clipPkg)); } catch { pkg = null; }
    const frag = pkg && getEntry(pkg, "shaders/workshop/2800594362/effects/clipping_mask.frag");
    const vert = pkg && getEntry(pkg, "shaders/workshop/2800594362/effects/clipping_mask.vert");
    if (!frag) {
      wireErrors.push("2902406982 必须含 clipping_mask.frag");
    } else {
      const glsl2 = hlsl2glsl(
        readText(frag),
        "frag",
        { BLENDMODE: 5, CLIPCOLOR: 0, INVERT: 0, PARALLAX: 0, ALIGNMENT: 0, MASK: 1 },
        makeResolver(pkg),
        vert ? readText(vert) : "",
      );
      if (/texture\s*\(\s*g_Texture0\s*,\s*v_TexCoord\s*\)/.test(glsl2)) {
        wireErrors.push("2902406982 clipping_mask 的 texture UV 必须 .xy");
      }
      if (/vec2\s+uvTex\s*=\s*\(\(\s*v_TexCoord\s*\*/.test(glsl2)) {
        wireErrors.push("2902406982 clipping_mask 的 uvTex 必须用 v_TexCoord.xy");
      }
    }
  }
}

// [we-scene patch] 已声明 float 赋裸整数 + 标量→向量广播。
// 3789816832 Sound：Simple_Audio_Bars.vert `i_DCorrectingFactor = 1`、sine_wave
// `waveCoord = pow(...); ApplyBlending(..., opacity * waveCoord)` —— GLSL ES 无
// int→float / float→vec2 隐式转换，整段音谱 pass 被跳过，诊断「alpha 无信息」。
{
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/hlsl2glsl.js"), "utf8");
  if (!/已声明的 float 标识符/.test(src)) {
    wireErrors.push("hlsl2glsl.js 必须改写「已声明 float = 裸整数」");
  }
  if (!/标量 → 向量广播/.test(src)) {
    wireErrors.push("hlsl2glsl.js 必须包含标量→向量广播");
  }
  const vertOut = hlsl2glsl(
    "varying float i_DCorrectingFactor;\nvoid main() { i_DCorrectingFactor = 1; }",
    "vert",
    {},
    () => null,
    "",
  );
  if (!/i_DCorrectingFactor\s*=\s*1\.0\s*;/.test(vertOut)) {
    wireErrors.push("out/varying float = 1 必须写成 1.0");
  }
  if (/\bi_DCorrectingFactor\s*=\s*1\s*;/.test(vertOut)) {
    wireErrors.push("故意保留 int 赋值会让 Simple_Audio_Bars 整 pass 编不过");
  }
  const sineOut = hlsl2glsl(
    [
      "varying vec2 v_TexCoord;",
      "uniform float u_WaveOpacity;",
      "uniform vec3 u_WaveColor;",
      "vec3 ApplyBlending(int mode, vec3 A, vec3 B, float opacity) { return mix(A, B, opacity); }",
      "void main() {",
      "  vec2 waveCoord = v_TexCoord;",
      "  waveCoord = pow(0.5, 2.0);",
      "  vec3 finalColor = ApplyBlending(0, vec3(1.0), u_WaveColor, u_WaveOpacity * waveCoord);",
      "  gl_FragColor = vec4(finalColor, 1.0);",
      "}",
    ].join("\n"),
    "frag",
    {},
    () => null,
    "",
  );
  if (!/waveCoord\s*=\s*vec2\s*\(/.test(sineOut)) {
    wireErrors.push("vec2 = pow(...) 必须广播为 vec2(pow(...))");
  }
  if (!/u_WaveOpacity\s*\*\s*waveCoord\.x/.test(sineOut)) {
    wireErrors.push("float * 标量填充的 vec 必须取 .x 才能喂 ApplyBlending");
  }
  const barsPkg = join(LIB, "3789816832", "scene.pkg");
  if (fs.existsSync(barsPkg)) {
    let pkg;
    try { pkg = parsePkg(fs.readFileSync(barsPkg)); } catch { pkg = null; }
    const frag = pkg && getEntry(pkg, "shaders/workshop/3577773857/effects/Simple_Audio_Bars.frag");
    const vert = pkg && getEntry(pkg, "shaders/workshop/3577773857/effects/Simple_Audio_Bars.vert");
    if (!frag || !vert) {
      wireErrors.push("3789816832 必须含 workshop/3577773857 Simple_Audio_Bars");
    } else {
      const vGlsl = hlsl2glsl(readText(vert), "vert", { ANTIALIAS: 0, RESOLUTION: 16, SHAPE: 7 }, makeResolver(pkg), readText(frag));
      if (/\bi_DCorrectingFactor\s*=\s*1\s*;/.test(vGlsl)) {
        wireErrors.push("3789816832 Simple_Audio_Bars.vert 不得残留 int 赋值");
      }
      if (!/\bi_DCorrectingFactor\s*=\s*1\.0\s*;/.test(vGlsl)) {
        wireErrors.push("3789816832 Simple_Audio_Bars.vert 必须把 = 1 写成 = 1.0");
      }
      const sineFrag = getEntry(pkg, "shaders/workshop/3577773857/effects/sine_wave.frag");
      const sineVert = getEntry(pkg, "shaders/workshop/3577773857/effects/sine_wave.vert");
      if (sineFrag) {
        const sGlsl = hlsl2glsl(
          readText(sineFrag),
          "frag",
          {},
          makeResolver(pkg),
          sineVert ? readText(sineVert) : "",
        );
        if (/u_WaveOpacity\s*\*\s*waveCoord\b(?!\s*\.)/.test(sGlsl)) {
          wireErrors.push("3789816832 sine_wave 的 opacity*waveCoord 必须是 *waveCoord.x");
        }
      }
      // 2902406982 的 vec2 赋值 .xy 改写若扫到公共头 `vec3 r;`，会把 Bars 的
      // `float r; vec2 delta = … + r` 改成 `r.xy` → 音谱回归消失。
      const fGlsl = hlsl2glsl(readText(frag), "frag", {}, makeResolver(pkg), readText(vert));
      if (/vec2\s+delta\s*=[^;]*\br\.xy\b/.test(fGlsl)) {
        wireErrors.push("3789816832 Simple_Audio_Bars 不得把 float r 改成 r.xy（公共头 vec3 r 误伤）");
      }
      if (!/vec2\s+delta\s*=[^;]*\+\s*r\s*;/.test(fGlsl)) {
        wireErrors.push("3789816832 Simple_Audio_Bars 的 delta 必须保留标量 r");
      }
    }
  }
  // 迷你语料：公共头风格的 vec3 r 不得污染其它函数里的 float r
  {
    const mini = hlsl2glsl(
      [
        "varying vec2 v_TexCoord;",
        "vec3 ApplyBlending(int mode, vec3 A, vec3 B, float opacity) { vec3 r; r = A; return r; }",
        "float roundedHollowBoxSDF(vec2 CurPosition, vec3 Size) {",
        "  float r = min(Size.x, Size.y);",
        "  vec2 delta = abs(CurPosition) - (Size.xy) + r;",
        "  return length(max(delta, 0.0)) - r;",
        "}",
        "void main() { gl_FragColor = vec4(roundedHollowBoxSDF(v_TexCoord, vec3(1.0))); }",
      ].join("\n"),
      "frag",
      {},
      () => null,
      "",
    );
    if (/\br\.xy\b/.test(mini)) {
      wireErrors.push("vec2 赋值 .xy 改写不得误伤 float r（ApplyBlending 的 vec3 r）");
    }
  }
  // 3264246690 scroll.vert：`scroll = sign(scroll) * pow(vec2(...), …)` 以 sign( 开头
  // 但整式是 vec2。9b 若只看前缀会误标 scalarFilled，把 `scroll * g_Time` 改成
  // `scroll.x * g_Time` → 胶带静止。迷你语料 + 真包双断言。
  const scrollMini = hlsl2glsl(
    [
      "uniform float g_Time;",
      "uniform float g_ScrollX;",
      "uniform float g_ScrollY;",
      "varying vec2 v_Scroll;",
      "void main() {",
      "  vec2 scroll = vec2(g_ScrollX, g_ScrollY);",
      "  scroll = sign(scroll) * pow(vec2(g_ScrollX, g_ScrollY), vec2(2.0));",
      "  v_Scroll = scroll * g_Time;",
      "}",
    ].join("\n"),
    "vert",
    {},
    () => null,
    "",
  );
  if (/scroll\.x\s*\*\s*g_Time/.test(scrollMini)) {
    wireErrors.push("scroll = sign(scroll)*pow(vec2…) 不得被标成 scalarFilled（会变成 scroll.x*g_Time）");
  }
  if (!/v_Scroll(?:_rw)?\s*=\s*scroll\s*\*\s*g_Time/.test(scrollMini)) {
    wireErrors.push("scroll * g_Time 必须保持 vec2*float（DANGER 胶带滚动）");
  }
  const tapePkg = join(LIB, "3264246690", "scene.pkg");
  if (fs.existsSync(tapePkg)) {
    let pkg;
    try { pkg = parsePkg(fs.readFileSync(tapePkg)); } catch { pkg = null; }
    const sVert = pkg && getEntry(pkg, "shaders/effects/scroll.vert");
    const sFrag = pkg && getEntry(pkg, "shaders/effects/scroll.frag");
    if (!sVert) {
      wireErrors.push("3264246690 必须含 shaders/effects/scroll.vert");
    } else {
      const g = hlsl2glsl(readText(sVert), "vert", {}, makeResolver(pkg), sFrag ? readText(sFrag) : "");
      if (/scroll\.x\s*\*\s*g_Time/.test(g)) {
        wireErrors.push("3264246690 scroll.vert 不得把 scroll*g_Time 收成 scroll.x");
      }
    }
  }
}
// ---------- 作者手写 GLSL 风格代码的五条规则（3448845950 效果链整条消失） ----------
//
// 3448845950 有 5 个效果 pass 在浏览器里**全部编译失败**、renderLayer 逐条 warn 后跳过，
// 而离线扫描当时报「32/32 全过」—— 因为离线夹具的 uniform 顺序与真实整包不同，
// 掩盖了其中一条规则的判据 bug（见下 ② 的 `uniform` 陷阱）。
// 教训：这一节必须同时钉「真实整包语料」和「会掩盖 bug 的最小夹具」，
// 并且每条规则都要有反例（改宽了会把本来能编过的 shader 写坏）。
{
  const noRes = () => null;

  // ① `int(expr)` 参与浮点运算/比较 → 包成 float(int(x))（HLSL 的隐式 int→float）
  //    陷阱：判据里找 `for` 关键字时若用 lastIndexOf('for')，`uniform` 里就含 "for"
  //    （uni-for-m）——任何出现在第一条 uniform 之后的 cast 都会被误判成 for 头里的
  //    cast 而跳过。所以夹具**必须**把 uniform 放在 cast 前面。
  const castFix = hlsl2glsl(
    [
      "uniform sampler2D g_Texture1;",
      "uniform float audioResolution;",
      "float barFreq1;",
      "void main(){",
      "  vec4 d = texSample2D(g_Texture1, vec2((int(barFreq1) + 0.5) / audioResolution, 0.5));",
      "  float b = 0.0 == int(1) ? 1.0 : 0.0;",
      "  gl_FragColor = d + vec4(b);",
      "}",
    ].join("\n"),
    "frag",
    {},
    noRes,
  );
  if (!/float\(int\(barFreq1\)\)/.test(castFix)) {
    wireErrors.push("`(int(x) + 0.5)` 未包 float()（uniform 含 'for' 子串的判据 bug 回归：找 for 必须用 \\bfor\\s*\\(）");
  }
  if (!/==\s*float\(int\(1\)\)/.test(castFix)) {
    wireErrors.push("`0.0 == int(1)` 未包 float()（clipping_mask 的 ALIGNMENT == int(1)）");
  }
  // 反例：整型变量与 int 字面量比较不得被包（包了语义不变但会掩盖规则过宽）
  const castNeg = hlsl2glsl(
    "uniform float a;\nvoid main(){ int i = 3; float c = (i == int(1)) ? 2.0 : a; gl_Position = vec4(c); }",
    "vert",
    {},
    noRes,
  );
  if (/float\(int\(1\)\)/.test(castNeg)) {
    wireErrors.push("整型对整型比较（i == int(1)）不得被包 float()（规则过宽）");
  }

  // ② 浮点 `%=` → mod()（dot_matrix_mobile_fix 的 `fragLV %= 2;`）
  const modFix = hlsl2glsl(
    "uniform float a;\nfloat fragLV;\nvoid main(){ fragLV = a; fragLV %= 2; gl_Position = vec4(fragLV); }",
    "vert",
    {},
    noRes,
  );
  if (/%/.test(modFix.replace(/\/\/.*/g, ""))) {
    wireErrors.push("浮点 %= 未改写成 mod()（GLSL ES 的 % 只对整数成立）");
  }

  // ③ 局部 const 引用非常量 → 去 const；**全局 const 必须保留**
  //    （全局那条是 2799421411 audio_responsive_oscilloscope 的回归：去掉 const 后
  //     全局变量初始化式不再是常量表达式，本来能编过的 pass 反而编不过）
  const constFix = hlsl2glsl(
    [
      "uniform vec4 g_Texture1Resolution;",
      "uniform float u_fontGridSize;",
      "const float resolution = float(32);",
      "const float fMultiplier = 32.0 / resolution;",
      "void main(){",
      "  const vec2 fontRatio = vec2(g_Texture1Resolution.z/u_fontGridSize);",
      "  gl_FragColor = vec4(fontRatio, resolution, fMultiplier);",
      "}",
    ].join("\n"),
    "frag",
    {},
    noRes,
  );
  if (/const\s+vec2\s+fontRatio/.test(constFix)) {
    wireErrors.push("函数体内 `const vec2 x = vec2(uniform…)` 未去 const（ascii_art_converter 整条效果被跳过）");
  }
  if (!/const\s+float\s+fMultiplier/.test(constFix)) {
    wireErrors.push("全局 const 初始化式是常量表达式时不得去 const（2799421411 全局变量初始化式报错的回归）");
  }

  // ④ 比较式直接赋给浮点变量 → 包 float()（ascii_art_converter 的 `float mask = (... > 0.5);`）
  const boolFix = hlsl2glsl(
    "uniform vec4 c;\nvoid main(){ float mask = ((c.r + c.g + c.b) / 3. > 0.5); gl_FragColor = vec4(mask); }",
    "frag",
    {},
    noRes,
  );
  if (!/float mask = float\(\(/.test(boolFix)) {
    wireErrors.push("bool 表达式赋给 float 未包 float()（GLSL ES 不做隐式 bool→float）");
  }

  // ⑤ 作者自定义函数与 GLSL 内建同名 → 定义与调用一起改名（halftone 的 `float mod(…)`）
  const shadow = hlsl2glsl(
    [
      "uniform float a;",
      "float mod(float x, float y){ return x - y * floor(x / y); }",
      "void main(){ gl_FragColor = vec4(mod(a, 2.0), clamp(a, 0.0, 1.0), length(vec2(a)), 1.0); }",
    ].join("\n"),
    "frag",
    {},
    noRes,
  );
  if (!/float we_fn_mod\s*\(/.test(shadow)) {
    wireErrors.push("作者自定义 mod() 未改名（GLSL ES 禁止重定义内建函数，halftone 整条效果被跳过）");
  }
  if (/\bmod\s*\(a, 2\.0\)/.test(shadow)) {
    wireErrors.push("改名的同时必须改掉本文件内的调用点，否则调用的是内建 float mod(float,float)");
  }
  // 反例：只有调用、没有定义的文件不得改名（曾经把 return clamp(…) 当成定义，
  // 改坏 4 个 pass）
  const shadowNeg = hlsl2glsl(
    "uniform float a;\nvoid main(){ gl_FragColor = vec4(mod(a, 2.0), clamp(a, 0.0, 1.0), length(vec2(a)), 1.0); }",
    "frag",
    {},
    noRes,
  );
  if (/we_fn_/.test(shadowNeg)) {
    wireErrors.push("无定义只有调用时不得改名内建函数（return clamp(…) 曾被当成定义）");
  }

  // ⑥ 真实整包语料（3448845950 的两个 pass；combos 必须让出错行真的参与编译，
  //    否则 #if 把整段剪掉、测试变成空转 —— 这也是第一版离线检查漏掉 bug 的原因）
  const wp = join(LIB, "3448845950", "scene.pkg");
  if (!fs.existsSync(wp)) {
    console.log("  （跳过 3448845950 语料：本机无此壁纸）");
  } else {
    const pkg = parsePkg(fs.readFileSync(wp));
    const cmVert = getEntry(pkg, "shaders/workshop/2800594362/effects/clipping_mask.vert");
    const cmFrag = getEntry(pkg, "shaders/workshop/2800594362/effects/clipping_mask.frag");
    if (!cmVert) {
      wireErrors.push("3448845950 包内应含 clipping_mask.vert");
    } else {
      // TEX=1 才能进 `#if TEX` 里那行 ratio/mix
      const g = hlsl2glsl(readText(cmVert), "vert", { ALIGNMENT: 0, TEX: 1 }, makeResolver(pkg), cmFrag ? readText(cmFrag) : "");
      if (!/float\(int\(1\.0\)\)/.test(g)) {
        wireErrors.push("3448845950 clipping_mask.vert：ALIGNMENT == int(1) 未产出 float(int(1.0))");
      }
      if (/==\s*int\(1\.0\)/.test(g)) {
        wireErrors.push("3448845950 clipping_mask.vert 仍残留 `== int(1.0)`（'const float' vs 'const int' 编不过）");
      }
    }
    const sabFrag = getEntry(pkg, "shaders/workshop/3082978660/effects/Simple_Audio_Bars.frag");
    const sabVert = getEntry(pkg, "shaders/workshop/3082978660/effects/Simple_Audio_Bars.vert");
    if (!sabFrag) {
      wireErrors.push("3448845950 包内应含 Simple_Audio_Bars.frag");
    } else {
      // SOURCE=0 + HasExternalAudioBuffer=1 才会走 `int(barFreq1) + 0.5` 那行
      const g = hlsl2glsl(readText(sabFrag), "frag", { SOURCE: 0, HasExternalAudioBuffer: 1 }, makeResolver(pkg), sabVert ? readText(sabVert) : "");
      if (!/float\(int\(barFreq1\)\)/.test(g)) {
        wireErrors.push("3448845950 Simple_Audio_Bars.frag：外部音频缓冲的 int(barFreq1) 未包 float()");
      }
    }
  }
}

// ---------- constantshadervalues 键的大小写不敏感匹配（issue#3） ----------
// WE 编辑器保存的键是首字母大写（官方 shake 预览 scene.json：{"Strength":0.3,...}），
// shader 注释 material 名是小写 "strength"。精确匹配落空 ⇒ 作者设置被静默丢弃、
// 回落注释 default（strength=0.1 / speed=1 / bounds="0 1" 全窗）⇒ 作者用 bounds
// 窗口与低速调好的轻微晃动被放大成全窗快速晃动 —— issue #3「晃动效果阈值/幅度
// 参数映射不当，出现剧烈晃动」的直接成因。官方预览场景就是「大写键在 WE 能生效」
// 的活证：编辑器是键的唯一写入方，WE 运行时必然大小写不敏感。
{
  const cErr = [];
  const rendererPath = join(ROOT, "renderer/vendor/we-scene/render/renderer.js");
  const { indexMatMetaLower, lookupMatMeta } = await import(rendererPath);

  // 单元：精确命中优先；大小写变体命中；ui_editor_properties_ 前缀归一；
  // 真缺失返回 undefined；null 安全
  {
    const meta = { strength: { uniform: "g_Amp" }, speed: { uniform: "g_Speed" } };
    const idx = indexMatMetaLower(meta);
    if (lookupMatMeta(meta, idx, "strength") !== meta.strength) cErr.push("精确键未命中 strength");
    if (lookupMatMeta(meta, idx, "Strength") !== meta.strength) cErr.push("大写变体未命中：Strength→strength");
    if (lookupMatMeta(meta, idx, "SPEED") !== meta.speed) cErr.push("大写变体未命中：SPEED→speed");
    if (lookupMatMeta(meta, idx, "ui_editor_properties_strength") !== meta.strength) {
      cErr.push("前缀键未命中：ui_editor_properties_strength→strength（本机库 23 处）");
    }
    if (lookupMatMeta(meta, idx, "ui_editor_properties_SPEED") !== meta.speed) {
      cErr.push("前缀键 + 大写变体未命中：ui_editor_properties_SPEED→speed");
    }
    if (lookupMatMeta(meta, idx, "power") !== undefined) cErr.push("真缺失键不应命中 power");
    if (lookupMatMeta(meta, idx, "ui_editor_properties_power") !== undefined) cErr.push("前缀归一后真缺失键不应命中 power");
    if (lookupMatMeta(null, null, "strength") !== undefined) cErr.push("null matMeta 必须安全返回 undefined");
    if (indexMatMetaLower(null).size !== 0) cErr.push("indexMatMetaLower(null) 必须返回空索引");
  }
  // 语料事实（本仓库自带官方效果预览 = 编辑器原生输出）：键确实是大写
  {
    const previewScene = join(ROOT, "local-assets/effects/shake/preview/scene.json");
    if (fs.existsSync(previewScene)) {
      const sceneText = fs.readFileSync(previewScene, "utf8");
      if (!/"Strength"\s*:/.test(sceneText)) {
        cErr.push("官方 shake 预览应含大写键 Strength（证据文件被改动，此判据失效）");
      }
    } else if (!CORE_MODE) {
      cErr.push("找不到 local-assets/effects/shake/preview/scene.json（请传 --core 跳过本地语料）");
    }
  }
  // 源码守卫：bindConstants 必须走小写索引 + 小写「已提供」集合（两条缺一条，
  // 大写键的值要么查不到、要么设完又被 default 二次覆盖）
  {
    const src = readRendererSources();
    if (!/function bindConstants\(uni, constants, matMeta\) \{\s*\n\s*const lowerIndex = indexMatMetaLower\(matMeta\)/.test(src)) {
      cErr.push("bindConstants 必须先建小写索引（indexMatMetaLower）");
    }
    if (!/const entry = lookupMatMeta\(matMeta, lowerIndex, matKey\)/.test(src)) {
      cErr.push("bindConstants 的条目查找必须走 lookupMatMeta（大小写不敏感）");
    }
    if (!/providedLower\.has\(matKey\.toLowerCase\(\)\)/.test(src)) {
      cErr.push("default 兜底必须按小写集合判断「已提供」（否则大写键的值会被 default 二次覆盖）");
    }
  }
  wireErrors.push(...cErr);
}

// ---------- 未绑 sampler 槽的 paintdefaultcolor（编辑器专用元数据） ----------
// paintdefaultcolor 只在 WE 编辑器视口里给未绑槽绘制一张默认色；运行时不生成该纹理、
// 纹理关联 combo 只随**真实绑定**开启（ShaderUnit.cpp 按槽位有无纹理决定）。
// 曾把空槽按 painted 视为已提供并开 combo：tint（1888636115）作者没绑 mask 槽，
// MASK 被误开后落到白遮罩（mask=1），整张壁纸被 tint 色全屏刷成纯色。
{
  const pErr = [];
  const rendererPath = join(ROOT, "renderer/vendor/we-scene/render/renderer.js");
  const { parseSamplerPaintDefaultColor } = await import(rendererPath);

  // 单元：命中 paintdefaultcolor 槽；无声明槽不入表；非 sampler 行不被误认
  {
    const src = [
      'uniform sampler2D g_Texture0; // {"hidden":true}',
      'uniform sampler2D g_Texture2; // {"label":"mask","paintdefaultcolor":"0 0 0 1"}',
      'uniform vec4 g_Foo; // {"paintdefaultcolor":"1 1 1 1"}',
    ].join("\n");
    const map = parseSamplerPaintDefaultColor(src);
    if (map.size !== 1) pErr.push(`应只解析出 1 个 paintdefaultcolor 槽，实得 ${map.size}`);
    if (map.get(2) !== "0 0 0 1") pErr.push("slot 2 应为 0 0 0 1");
    if (map.has(0)) pErr.push("hidden 槽无 paintdefaultcolor，不应入表");
  }
  // 真实语料：blur_precise 的 mask 槽声明黑默认色（仓库内置效果 = 官方编辑器导出）
  {
    const fragPath = join(ROOT, "local-assets/effects/blurprecise/shaders/effects/blur_precise_gaussian.frag");
    if (fs.existsSync(fragPath)) {
      const frag = fs.readFileSync(fragPath, "utf8");
      const map = parseSamplerPaintDefaultColor(frag);
      if (map.get(2) !== "0 0 0 1") {
        pErr.push("blur_precise_gaussian 的 mask 槽（slot2）paintdefaultcolor 应为 0 0 0 1（证据文件被改动）");
      }
    }
  }
  // 源码守卫：空槽不得开启纹理关联 combo（paintdefaultcolor 是编辑器行为）
  {
    const src = fs.readFileSync(rendererPath, "utf8");
    if (/paintDefaultSlots|src\.paintDefaultSlots\.has\(tc\.slot\)/.test(src)) {
      pErr.push("纹理关联 combo 不得把声明 paintdefaultcolor 的空槽视为已提供（tint 未绑 mask 被刷成纯色）");
    }
  }
  wireErrors.push(...pErr);
}


// ---------- 混合宽度二元运算 / 整型实参喂浮点形参（3640755971 部分图层白屏） ----------
//
// 两个工坊效果的 pass 在真实 WebGL 里编译失败后被静默跳过，而症状不是「少个效果」：
// 3224559305 texture_override 失败的 solid 层退回**白底兜底**，可调整组合层的出场
// 动画（opacity alpha，90 帧 @45fps ≈ 2s）一放完，组画布上的白底就整屏显出来
// （实测占屏 81.9%，与作者 preview.gif 的暗色调完全相反）。同一张壁纸里
// 3235948233 auto_sway 也编不过（翅膀不摆动），3221939295 波纹的强度算式同样编不过。
// 成因见 docs/CASEBOOK.md「3640755971 白屏」。这里钉两条不变量，判定都在**转译产物**
// 上独立复算（不共享转译器的公式），语料取自本机壁纸库：
//   ① 二元运算两侧宽度不等（`vec2 / vec4`）—— GLSL ES 的二元运算符没有任何尺寸
//      转换，ANGLE 报 `'/' : wrong operand types`；HLSL 按较窄的一侧算（DXBC 写掩码）。
//   ② 浮点形参收到**可确证整型**的实参 —— HLSL 在调用点提升 int→float，GLSL ES
//      不提升，报 `no matching overloaded function found`。
// 库里没有 3640755971 时跳过（其他机器 / CI 无本地素材）。
{
  const wErr = [];

  // 宽度可确证的「简单操作数」：裸标识符（宽度取行首 uniform/varying/attribute 声明）、
  // vecN(...) 构造、带分量 swizzle 的引用；数值字面量与函数调用宽度未知。
  const operands = (glsl) => {
    const width = new Map();
    {
      const re = /^[ \t]*(?:uniform|varying|attribute|in|out)\s+vec([234])\s+([A-Za-z_]\w*)/gm;
      let m;
      while ((m = re.exec(glsl)) !== null) width.set(m[2], Number(m[1]));
    }
    const wOf = (t) => {
      const sw = /\.([xyzwrgba]{1,4})$/.exec(t);
      if (sw) return sw[1].length;
      const ctor = /^vec([234])\s*\(/.exec(t);
      if (ctor) return Number(ctor[1]);
      if (/^[0-9]/.test(t)) return 0;
      return width.get(t) || 0;
    };
    return { wOf, width };
  };
  // ① 宽度不等的二元运算（乘除）：返回命中列表
  const widthMismatches = (glsl) => {
    const { wOf } = operands(glsl);
    const OP = "([A-Za-z_]\\w*(?:\\.[xyzwrgba]{1,4})?|vec[234]\\s*\\([^()]*\\)|\\d+(?:\\.\\d+)?)";
    const re = new RegExp(OP + "\\s*([*/])\\s*" + OP, "g");
    const hits = [];
    let m;
    while ((m = re.exec(glsl)) !== null) {
      const before = m.index > 0 ? glsl[m.index - 1] : "";
      const after = glsl[m.index + m[0].length] || "";
      if (/[A-Za-z0-9_.]/.test(before) || /[A-Za-z0-9_.]/.test(after)) continue;
      const wa = wOf(m[1]);
      const wb = wOf(m[3]);
      if (wa >= 2 && wb >= 2 && wa !== wb) hits.push(`${m[1]} ${m[2]} ${m[3]}`);
    }
    return hits;
  };
  // ② 浮点形参收到整型实参：返回命中列表
  const intArgsToFloatParams = (glsl) => {
    const intNames = new Set();
    {
      const re = /\b(?:const\s+)?int\s+([A-Za-z_]\w*)\s*[=;,)]/g;
      let m;
      while ((m = re.exec(glsl)) !== null) intNames.add(m[1]);
    }
    const isIntArg = (a) => {
      const t = a.trim();
      if (!t || /\./.test(t)) return false;
      if (/^[+-]?\d+$/.test(t)) return true;
      if (/[A-Za-z_]\w*\s*\(/.test(t)) return false;
      const ids = t.match(/[A-Za-z_]\w*/g) || [];
      return ids.length > 0 && ids.every((x) => intNames.has(x));
    };
    const hits = [];
    // 用户自定义函数：形参为 float 的位置（同一名字的所有重载都必须在该位置是 float）
    const sigs = new Map();
    {
      const re = /\b([A-Za-z_]\w*)\s*\(([^()]*)\)\s*\{/g;
      let m;
      while ((m = re.exec(glsl)) !== null) {
        if (/^(for|if|while|switch|do|else|return|main)$/.test(m[1])) continue;
        const kinds = m[2].split(",").map((p) => (/^\s*(?:in|out|inout)?\s*(?:const\s+)?float\b/.test(p) ? "float" : "other"));
        if (!sigs.has(m[1])) sigs.set(m[1], []);
        sigs.get(m[1]).push(kinds);
      }
    }
    for (const [fn, list] of sigs) {
      const pos = [];
      for (let i = 0; i < list[0].length; i++) if (list.every((k) => k[i] === "float")) pos.push(i);
      if (!pos.length) continue;
      const callRe = new RegExp("\\b" + fn + "\\s*\\(([^()]*)\\)", "g");
      let m;
      while ((m = callRe.exec(glsl)) !== null) {
        // 定义行本身跳过（形参声明里没有可确证整型实参，但保持语义清晰）
        const args = m[1].split(",");
        for (const i of pos) {
          if (i < args.length && isIntArg(args[i])) hits.push(`${fn}(${args.map((a) => a.trim()).join(", ")})`);
        }
      }
    }
    return hits;
  };
  // 判定器自检（防「永远不报」的空判据）：夹具必须报，干净样本必须不报
  {
    const bad = "uniform vec4 g_R;\nuniform vec2 g_O;\nvoid main() { vec2 o = g_O / g_R; }";
    const good = "uniform vec4 g_R;\nuniform vec2 g_O;\nvoid main() { vec2 o = g_O / g_R.xy; }";
    if (widthMismatches(bad).length !== 1) wErr.push("宽度不匹配判定器自检失败（该报未报）");
    if (widthMismatches(good).length !== 0) wErr.push("宽度不匹配判定器自检失败（干净样本被误报）");
    const badInt = "float f(in float x, in float y) { return x + y; }\nvoid main() { float r = f(2, 3); }";
    if (intArgsToFloatParams(badInt).length !== 2) wErr.push("整型实参判定器自检失败（该报未报）");
    if (intArgsToFloatParams("float f(in float x) { return x; }\nvoid main() { float r = f(2.0); }").length !== 0) {
      wErr.push("整型实参判定器自检失败（干净样本被误报）");
    }
  }

  // 真实语料：3640755971 的三个效果 pass（每条都实测过编译失败）
  const item = join(LIB, "3640755971");
  const pkgPath = join(item, "scene.pkg");
  if (fs.existsSync(pkgPath)) {
    const pkg = parsePkg(new Uint8Array(fs.readFileSync(pkgPath)));
    const resolver = makeResolver(pkg);
    const cases = [
      { shader: "workshop/3224559305/effects/texture_override", combos: { NORMAL_OFFSET: 0, POS: 0, SCALE: 0, RETAIN_ORIG: 0, ENABLE: 1 } },
      { shader: "workshop/3221939295/effects/____________________", combos: { PERSPECTIVE: 0, DUALWAVES: 0, MASK: 1, TIMEOFFSET: 0, STD_TIME: 1 } },
      { shader: "workshop/3235948233/effects/auto_sway", combos: { DEBUG: 0, NODE_COUNT: 5 } },
    ];
    for (const c of cases) {
      const frag = resolver("shaders/" + c.shader + ".frag");
      const vert = resolver("shaders/" + c.shader + ".vert");
      if (!frag || !vert) {
        wErr.push(`语料缺失：${c.shader}（3640755971 的证据 shader 被改动）`);
        continue;
      }
      const gv = hlsl2glsl(vert, "vert", c.combos, resolver, frag);
      const gf = hlsl2glsl(frag, "frag", c.combos, resolver, vert);
      for (const [stage, g] of [["vert", gv], ["frag", gf]]) {
        const mm = widthMismatches(g);
        if (mm.length) wErr.push(`${c.shader}.${stage} 仍有宽度不等的二元运算：${mm.slice(0, 3).join(" | ")}`);
        const ia = intArgsToFloatParams(g);
        if (ia.length) wErr.push(`${c.shader}.${stage} 仍把整型实参喂给浮点形参：${ia.slice(0, 3).join(" | ")}`);
      }
    }
    // 源码守卫：两条规则不得被静默删掉
    const tsrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/hlsl2glsl.js"), "utf8");
    if (!/9c\) \[we-scene patch 3640755971\]/.test(tsrc)) wErr.push("转译器缺少 9c（混合宽度二元运算截断）");
    if (!/10b-4\) \[we-scene patch 3640755971\]/.test(tsrc)) wErr.push("转译器缺少 10b-4（整型实参→浮点形参）");
  }
  wireErrors.push(...wErr);
}

// [GL 资源登记] 登记表的守卫（docs/ENGINE-REVIEW-2026-10.md §3.1）
//
// 登记表刻意**不**对 gl 做 Proxy 包装（每帧数千次 GL 调用不该多一层属性查找），
// 代价是「新增创建点必须记得登记」。这条把代价变成会失败的断言 —— 漏登记的直接后果
// 就是 dispose 漏释放（正是这轮修掉的那个洞）。
//
// 注意：源码级守卫必须**先剥注释**再匹配。第一版没剥，结果被我自己那段
// 「这里原来是 msaaTarget = null」的解释性注释判红（同源坑：模板字面量里的 `\/`）。
{
  const src = stripComments(readRendererSources());
  const bare = [];
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/(^|[^.\w])gl\.create([A-Za-z]+)\(/.test(lines[i])) continue;
    // 合法形态是 `glReg.xxx(gl.createYyy(...))`：同一行必须出现 glReg 调用
    if (!/glReg\.\w+\(/.test(lines[i])) bare.push(`createXxx 未走 glReg：${lines[i].trim().slice(0, 88)}`);
  }
  if (bare.length) wireErrors.push(`GL 资源登记：${bare.length} 处创建点漏登记`, ...bare);

  // 卸载必须「先全量释放、再丢上下文」：上下文丢失之后所有 delete 都是 no-op
  if (!/dispose: function[\s\S]{0,1500}?glReg\.destroyAll\(\)[\s\S]{0,500}?loseContext\(\)/.test(src)) {
    wireErrors.push("GL 资源登记：dispose 必须先 glReg.destroyAll() 再 loseContext()");
  }
  // 「丢引用不删对象」的写法不得回来（HDR 分支的 msaaTarget = null 曾是活上下文里的真泄漏）
  if (/ensureHdrTarget\(width, height\)[\s\S]{0,300}?msaaTarget = null/.test(src)) {
    wireErrors.push("GL 资源登记：HDR 分支不得直接 msaaTarget = null（应走 destroyMsaaTarget()）");
  }
  // 编译/链接失败路径要自收尾（throw 前删掉已创建的对象）
  const util = stripComments(fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/gl-util.js"), "utf8"));
  if (!/getProgramParameter\(p, gl\.LINK_STATUS\)\) \{[\s\S]{0,400}?gl\.deleteProgram\(p\)/.test(util)) {
    wireErrors.push("GL 资源登记：linkProgram 失败路径必须先 deleteProgram/deleteShader 再抛");
  }
}

// ---------- 两处「转译器语义」缺陷（F34 / F37，2026-10-03） ----------
//
// 两处都是官方内置 3D 工程的模型材质踩到、工坊语料从未覆盖的语义差异：
//   ① **combo 名与 shader 里的变量同名**时，标识符替换把变量一起改掉：官方
//      `generic.frag` 有局部变量 `lightmap`，而材质 combo 键也叫 `lightmap` ⇒
//      `vec3 lightmap = …` 被改写成 `vec3 1 = …`（`ERROR: 0:123: '1' : syntax error`），
//      整个 `generic` 材质编译失败、arsenal 整车回落通用程序（贴图/材质/光照全丢）。
//   ② **HLSL `mat3(a,b,c)` 填行、GLSL 填列**，转译器对构造子原样透传 ⇒ 重建头里的
//      `BuildTangentSpace`（官方语义是「三行 = t/b/n」）在 GLSL 里成了转置矩阵 ⇒
//      切线空间的法线轴落到别的分量上（实测 `v_Light0DirectionL3X.z ≈ -1` 而世界方向
//      y ≈ +0.9）⇒ 法线贴图光照整片取反（arsenal 桌面 N·L ≤ 0，一点动态光都不吃）。
// 判据都在转译产物 / 重建头文本上复算，并带控制组防「一律不替换」的假通过。
{
  const tErr = [];
  const src = [
    "uniform sampler2D g_Texture1;",
    "void main() {",
    "  vec3 lightmap = texSample2D(g_Texture1, vec2(0.5)).rgb;",
    "  float light = 1.0;",
    "  light *= lightmap;",
    "  float mode = BLENDMODE;",
    "  gl_FragColor = vec4(light, mode, 0.0, 1.0);",
    "}",
  ].join("\n");
  const out = hlsl2glsl(src, "frag", { lightmap: 1, blendmode: 2 }, () => null, "");
  if (!/vec3\s+lightmap\s*=/.test(out)) {
    tErr.push("combo 键与局部变量同名时变量被改掉（官方 generic.frag 的 lightmap ⇒ 整条材质编译失败）");
  }
  if (!/float\s+mode\s*=\s*2\.?0?\b/.test(out)) {
    tErr.push("combo 作为值使用时未被替换（控制组：BLENDMODE 应换成 2）");
  }
  // 匹配前剥注释：F37 的说明文字里就写着 `return mat3(tangent, bitangent, normal);`，
  // 不剥会把注释算进定义计数（第一版判据正是这样误报的）。
  const hdr = (WE_SHADER_HEADERS["common_vertex.h"] || "").replace(/\/\/[^\n]*/g, "");
  const vectorReturns = hdr.match(/return\s+[^;]*mat3\(/g) || [];
  const transposed = hdr.match(/return\s+transpose\(mat3\(/g) || [];
  if (vectorReturns.length < 2) tErr.push("common_vertex.h 的 BuildTangentSpace 定义数异常（应有两个返回 mat3 的重载）");
  if (transposed.length !== vectorReturns.length) {
    tErr.push("BuildTangentSpace 未按 HLSL 行语义构造矩阵（GLSL mat3(a,b,c) 填列 ⇒ 切线空间转置）");
  }
  for (const e of tErr) wireErrors.push(e);
}

// ─────────── [issue #22] 效果 pass 顶点空间：y 向上 quad + 成对 MVP ───────────
// WE 顶点位移效果（skew MODE=1）在 +left 时把图层左半边**上抬**（y 向上的像素空间）。
// 旧实现效果 pass 复用 layerQuadVerts（a_Position.y 向下）⇒ 方向镜像（2684578755
// 时钟/日期基线上翘 vs 官方下斜）。修复 = 三处**成对**改动，拆开任意一处都会坏：
//   a) passQuadVertsYUp（新 quad，恒等直通不变，只有 y 轴翻转）；
//   b) passMVP 换 ortho(0,w,h,0)（top=h：y=0 → NDC +1）；
//   c) effectScreenMVP 的像素归一化翻 y（shine/godrays 的 v_ScreenCoord 屏幕对齐）。
// 判据：真数值验证（导入 renderer-glsl/math 真模块算矩阵），不是正则看形状。
{
  const glslMod = await imp("renderer/vendor/we-scene/render/renderer-glsl.js");
  const math = await imp("renderer/vendor/we-scene/render/math.js");
  const { passQuadVertsYUp, layerQuadVerts } = glslMod;
  const { mat4Ortho, mat4Identity, mat4Translate, mat4Scale } = math;
  if (typeof passQuadVertsYUp !== "function") {
    wireErrors.push("renderer-glsl.js 必须导出 passQuadVertsYUp（issue #22 的 y 向上 pass quad）");
  } else {
    // 管线约定：宿主 uniform U，shader 算 transpose(U)*v；宿主传 U=transpose(O)
    // ⇒ 实际生效 O*v（列向量）。apply 按 O*v 建模（列主序数组）。
    const apply = (M, x, y) => {
      const v = [x, y, 0, 1]; const o = [];
      for (let r = 0; r < 4; r++) o[r] = M[0 * 4 + r] * v[0] + M[1 * 4 + r] * v[1] + M[2 * 4 + r] * v[2] + M[3 * 4 + r] * v[3];
      return o;
    };
    const W = 204, H = 84, DY = H * 0.27;
    // ① 恒等直通：新 quad + ortho(0,w,h,0) 下每个顶点的 FBO 行 == 携带 v
    //    （pass 不动 UV 时必须逐像素直通，非位移类效果零影响的前提）
    const O = mat4Ortho(0, W, H, 0, -10000, 10000);
    const q = passQuadVertsYUp(W, H);
    for (let i = 0; i < 6; i++) {
      const [x, y,,, v] = [q[i * 5], q[i * 5 + 1], q[i * 5 + 2], q[i * 5 + 3], q[i * 5 + 4]];
      const p = apply(O, x, y);
      const fboV = (p[1] / p[3] + 1) / 2;
      if (Math.abs(fboV - v) > 1e-6) { wireErrors.push(`passQuadVertsYUp 顶点${i} 恒等直通破坏：FBO v=${fboV.toFixed(4)} != 携带 v=${v}`); break; }
    }
    // ② 方向：+left（顶点 y+Δ）必须减小 FBO v（FBO 底=屏幕顶 ⇒ 内容上移，与 WE 一致）
    const a = apply(O, 0, 0), b = apply(O, 0, DY);
    if (!(((b[1] / b[3] + 1) / 2) < ((a[1] / a[3] + 1) / 2))) {
      wireErrors.push("passQuadVertsYUp + ortho(0,w,h,0) 下 +y 位移必须移向屏幕上方（否则 #22 镜像回归）");
    }
    // ③ 老对照锁死：layerQuadVerts + ortho(0,w,0,h) 同样恒等（证明 copy pass 语义
    //    未动、只有位移方向差异），且 +y 在老空间是屏幕**下**移（#22 的病灶本身）
    const Oold = mat4Ortho(0, W, 0, H, -10000, 10000);
    const qo = layerQuadVerts(W, H);
    let oldIdentity = true;
    for (let i = 0; i < 6; i++) {
      const [x, y,,, v] = [qo[i * 5], qo[i * 5 + 1], qo[i * 5 + 2], qo[i * 5 + 3], qo[i * 5 + 4]];
      const p = apply(Oold, x, y);
      if (Math.abs((p[1] / p[3] + 1) / 2 - v) > 1e-6) { oldIdentity = false; break; }
    }
    const c = apply(Oold, 0, 0), d = apply(Oold, 0, DY);
    if (!oldIdentity) wireErrors.push("layerQuadVerts + ortho(0,w,0,h) 的恒等直通被破坏（copy pass / FBO 存储约定被误动）");
    if (!(((d[1] / d[3] + 1) / 2) > ((c[1] / c[3] + 1) / 2))) {
      wireErrors.push("layerQuadVerts 空间里 +y 应是屏幕下移（对照面失效，#22 的方向论证前提变了）");
    }
    // ④ effectScreenMVP 像素归一化必须翻 y：pass (0,0)→局部(−0.5,+0.5)（屏幕左下）、
    //    (w,h)→(+0.5, −0.5)（屏幕右上）。写反会让 shine/godrays 的 v_ScreenCoord 上下颠倒。
    const em = mat4Scale(mat4Translate(mat4Identity(), -0.5, 0.5, 0), 1 / W, -1 / H, 1);
    const pt = (x, y) => { const p = apply(em, x, y); return [p[0] / p[3], p[1] / p[3]]; };
    const [lx0, ly0] = pt(0, 0), [lxW, lyH] = pt(W, H);
    if (Math.abs(lx0 + 0.5) > 1e-6 || Math.abs(ly0 - 0.5) > 1e-6 || Math.abs(lxW - 0.5) > 1e-6 || Math.abs(lyH + 0.5) > 1e-6) {
      wireErrors.push(`effectScreenMVP 像素归一化映射错误（期望 (0,0)→(−0.5,+0.5)、(w,h)→(+0.5,−0.5)，实得 (${lx0.toFixed(3)},${ly0.toFixed(3)})/(${lxW.toFixed(3)},${lyH.toFixed(3)})）`);
    }
  }
  // ⑤ 接线（文本判据，锁三处成对改动不散架）：
  const rndSrc22 = readRendererSources();
  if (!/passQuadYUp\(outFBO\.width, outFBO\.height\)/.test(rndSrc22)) {
    wireErrors.push("效果 pass 的像素 quad 必须用 passQuadYUp（y 向上，issue #22）");
  }
  if (!/mat4Ortho\(0, outFBO\.width, outFBO\.height, 0, -10000, 10000\)/.test(rndSrc22)) {
    wireErrors.push("passMVP 必须与 passQuadYUp 成对：ortho(0,w,h,0)（top=h ⇒ y=0 → NDC +1）");
  }
  if (!/mat4Translate\(mat4Identity\(\), -0\.5 - padPx \/ fboW, 0\.5 \+ padPx \/ fboH, 0\)/.test(rndSrc22) ||
      !/1 \/ fboW, -1 \/ fboH, 1/.test(rndSrc22)) {
    wireErrors.push("effectScreenMVP 的像素归一化必须翻 y（translate(−0.5,+0.5) × scale(1/w,−1/h)），外扩链再减内区起点 P（issue #22/#23）");
  }
  // copy pass 保持 layerQuad（FBO 内容倒置约定是合成/命中/分组判据的地基，不能跟着翻）
  if (!/uploadQuad\('layer' \+ fboW \+ 'x' \+ fboH, layerQuad\(fboW, fboH\)\)/.test(rndSrc22)) {
    wireErrors.push("copy pass 必须仍用 layerQuad（FBO 倒置存储约定不能被 #22 波及）");
  }
  // uploadQuad 键必须区分两套 quad（同尺寸数值不同，共键会互串顶点缓冲）
  if (!/uploadQuad\('passYUp' \+ outFBO\.width/.test(rndSrc22)) {
    wireErrors.push("效果 pass quad 的 uploadQuad 键必须是 'passYUp…'（与 layer 键空间隔离）");
  }
}

// ─────────── [issue #23] 顶点位移越界的一次性诊断 ───────────
// 效果链 FBO = 图层纹理尺寸；位移（skew 的 inset×画布）超出内容留白的部分被静默裁掉
// （2684578755 文字层首字形/年份顶部被吃，无任何诊断）。修复 = getEffectProgram 检测
// vert 的 position 位移 + pass 循环按常量 inset 估算位移量、one-shot info。
{
  // ① 检测正则必须命中官方位移家族、放过纯 UV/直通 shader（真文件判据）
  const detectVtx = (src) => /position\s*\.\s*x[y]?\s*(\+=|-=|=)/.test(src) || /position\s*\.\s*y\s*(\+=|-=)/.test(src);
  const mustHit = [
    "local-assets/effects/skew/shaders/effects/skew.vert",
    "local-assets/effects/transform/shaders/effects/transform.vert",
    "local-assets/effects/foliagesway/shaders/effects/foliagesway.vert",
  ];
  const mustMiss = [
    "local-assets/effects/scroll/shaders/effects/scroll.vert",
    "local-assets/effects/pulse/shaders/effects/pulse.vert",
    "local-assets/effects/spin/shaders/effects/spin.vert",
    "local-assets/effects/perspective/shaders/effects/perspective.vert",
    "local-assets/effects/shake/shaders/effects/shake.vert",
  ];
  const synthHit = "varying vec2 v_TexCoord;\nvoid main() {\n  vec4 position = vec4(a_Position, 1.0);\n  position.xy += offset;\n  gl_Position = u_ViewProj * position;\n}";
  const synthMiss = "varying vec4 v_TexCoord;\nvoid main() {\n  vec3 position = a_Position;\n  gl_Position = mul(vec4(position, 1.0), g_ModelViewProjectionMatrix);\n}";
  if (!detectVtx(synthHit)) wireErrors.push("vertexDisplace 正则未命中合成位移 shader");
  if (detectVtx(synthMiss)) wireErrors.push("vertexDisplace 正则误报合成直通 shader");
  for (const f of mustHit) {
    const p = join(ROOT, f);
    if (!fs.existsSync(p)) continue;
    if (!detectVtx(readText(fs.readFileSync(p)))) {
      wireErrors.push(`vertexDisplace 检测漏报 ${f}（位移家族必须被识别，否则 #23 诊断失明）`);
    }
  }
  for (const f of mustMiss) {
    const p = join(ROOT, f);
    if (!fs.existsSync(p)) continue;
    if (detectVtx(readText(fs.readFileSync(p)))) {
      wireErrors.push(`vertexDisplace 检测误报 ${f}（声明行/纯 UV 不得命中，否则每层刷诊断）`);
    }
  }
  // ② 接线：src 缓存带 vertexDisplace；pass 循环有 one-shot 裁切诊断（层+shader 去重）
  const rndSrc23 = readRendererSources();
  if (!/vertexDisplace:/.test(rndSrc23)) {
    wireErrors.push("getEffectProgram 的 src 缓存必须带 vertexDisplace 标志（#23 检测点）");
  }
  if (!/顶点位移效果可能裁切/.test(rndSrc23) || !/oneShotDiag\.add\(clipKey\)/.test(rndSrc23)) {
    wireErrors.push("pass 循环必须发「顶点位移效果可能裁切」的 one-shot 诊断（clipKey = 层+shader 去重）");
  }
}

// ─────────── [issue #23 P1] 文字层顶点位移外扩（padding）───────────
// 2684578755 实证：官方 WE 日期「2026」完整、我们被裁（效果链 FBO = 图层纹理
// 尺寸，位移 = inset × 内容高超出文字画布留白）。修法 = 文字层外扩 P、copy 画进
// 内区（FBO 倒置存储约定不变）、pass quad 铺满外扩域、effectScreenMVP 按**内容**
// 归一（减内区起点 P）、resolutions 槽 0 上报内容尺寸（位移量不随 padding 膨胀）、
// 合成等比放回（chainScale，对称外扩 ⇒ 内区恰好落回原层矩形）。
// **只对文字层**：2748169441/3470764447 的音频条「塌出画布」剪切造型是用户对照
// WE 确认过的（forbidden.md），非文字层不动。预算 P ≤ 0.5×min(fboW,fboH)。
{
  // ① 数值判据：真矩阵验证外扩链的四段映射（2684578755 Date 层实测参数 422×105, P=42）
  const glslModP1 = await imp("renderer/vendor/we-scene/render/renderer-glsl.js");
  const mathP1 = await imp("renderer/vendor/we-scene/render/math.js");
  const { passQuadVertsYUp } = glslModP1;
  const { mat4Ortho: oP1, mat4Identity: iP1, mat4Translate: tP1, mat4Scale: sP1 } = mathP1;
  const applyP1 = (M, x, y) => {
    const v = [x, y, 0, 1]; const o = [];
    for (let r = 0; r < 4; r++) o[r] = M[0 * 4 + r] * v[0] + M[1 * 4 + r] * v[1] + M[2 * 4 + r] * v[2] + M[3 * 4 + r] * v[3];
    return o;
  };
  const nearP1 = (a, b) => Math.abs(a - b) < 1e-5;
  const w1 = 422, h1 = 105, P1 = 42, cw1 = w1 + 2 * P1, ch1 = h1 + 2 * P1;
  // a) padded copy：内容四角必须落进内区四角（FBO 像素），倒置约定不破坏
  const copyO = oP1(-P1, w1 + P1, -P1, h1 + P1, -10000, 10000);
  for (const [x, y] of [[0, 0], [w1, 0], [0, h1], [w1, h1]]) {
    const p = applyP1(copyO, x, y);
    const px = (p[0] / p[3] + 1) / 2 * cw1, py = (p[1] / p[3] + 1) / 2 * ch1;
    if (!nearP1(px, x + P1) || !nearP1(py, y + P1)) {
      wireErrors.push(`外扩 copy 的 ortho(-P,w+P,-P,h+P) 映射错误：内容 (${x},${y}) → FBO (${px.toFixed(2)},${py.toFixed(2)})，期望内区 (${x + P1},${y + P1})`);
      break;
    }
  }
  // b) padded pass quad 恒等直通（外扩域上仍逐像素直通）
  {
    const passO = oP1(0, cw1, ch1, 0, -10000, 10000);
    const q = passQuadVertsYUp(cw1, ch1);
    for (let i = 0; i < 6; i++) {
      const [x, y,,, v] = [q[i * 5], q[i * 5 + 1], q[i * 5 + 2], q[i * 5 + 3], q[i * 5 + 4]];
      const p = applyP1(passO, x, y);
      if (Math.abs((p[1] / p[3] + 1) / 2 - v) > 1e-6) {
        wireErrors.push("外扩域上的 passQuadVertsYUp 恒等直通破坏（#23 padding 改坏了 #22 的不变量）");
        break;
      }
    }
  }
  // c) effectScreenMVP 内区映射：内区角 ↔ 局部 ±0.5（位移参考系以内容为准）
  {
    const em = sP1(tP1(iP1(), -0.5 - P1 / w1, 0.5 + P1 / h1, 0), 1 / w1, -1 / h1, 1);
    const pt = (x, y) => { const p = applyP1(em, x, y); return [p[0] / p[3], p[1] / p[3]]; };
    const [a1, b1] = pt(P1, P1), [a2, b2] = pt(P1 + w1, P1 + h1);
    if (!nearP1(a1, -0.5) || !nearP1(b1, 0.5) || !nearP1(a2, 0.5) || !nearP1(b2, -0.5)) {
      wireErrors.push(`外扩链 effectScreenMVP 内区映射错误：内区角映到 (${a1.toFixed(3)},${b1.toFixed(3)})/(${a2.toFixed(3)},${b2.toFixed(3)})，期望 (−0.5,+0.5)/(+0.5,−0.5)`);
    }
  }
  // d) chainScale 合成：内区四角必须落回原层矩形（±base/2），外缘 = 层矩形 + P
  //    （复刻 compositeLayer 的 chainScale 公式；base 局部 = 层中心像素空间）
  {
    const kx = cw1 / w1, ky = ch1 / h1;
    const toLocal = (px, pyFromBottom) => [(px / cw1 - 0.5) * w1 * kx, (pyFromBottom / ch1 - 0.5) * h1 * ky];
    for (const [px, py, ex, ey] of [
      [P1, P1, -w1 / 2, -h1 / 2], [P1 + w1, P1, w1 / 2, -h1 / 2],
      [P1, P1 + h1, -w1 / 2, h1 / 2], [P1 + w1, P1 + h1, w1 / 2, h1 / 2],
    ]) {
      const [lx, ly] = toLocal(px, py);
      if (!nearP1(lx, ex) || !nearP1(ly, ey)) {
        wireErrors.push(`外扩合成 chainScale 内区角 (${px},${py}) 映到 (${lx.toFixed(2)},${ly.toFixed(2)})，期望原层矩形角 (${ex},${ey})`);
        break;
      }
    }
    const [ox] = toLocal(0, 0);
    if (!nearP1(ox, -w1 / 2 - P1)) {
      wireErrors.push(`外扩合成外缘应超出层矩形 P（实得 ${ox.toFixed(2)}，期望 ${-w1 / 2 - P1}）`);
    }
  }
  // ② 接线（文本判据，锁六处联动不散架）
  const rndSrcP1 = readRendererSources();
  if (!/if \(layer\.isText && effects\.length\)/.test(rndSrcP1)) {
    wireErrors.push("外扩 padding 必须只对文字层启用（2748169441/3470764447 的剪切造型是用户确认的，非文字层不得动）");
  }
  if (!/Math\.min\(padPx, Math\.floor\(0\.5 \* Math\.min\(fboW, fboH\)\)\)/.test(rndSrcP1)) {
    wireErrors.push("外扩预算 P ≤ 0.5×min(fboW,fboH) 必须存在（防极端 inset 撑爆显存/改变造型）");
  }
  if (!/(?:fboSys\.)?getFBO\(chainW, chainH, 'ping'\)/.test(rndSrcP1) || !/mat4Ortho\(-padPx, fboW \+ padPx, -padPx, fboH \+ padPx, -10000, 10000\)/.test(rndSrcP1)) {
    wireErrors.push("外扩链 FBO 尺寸与 copy 内区 MVP 必须成对（ortho(-P,w+P,-P,h+P)）");
  }
  if (!/if \(padPx > 0 && entry === passInput\) t = \{ tex: t\.tex, width: fboW, height: fboH \}/.test(rndSrcP1) ||
      !/resolutions\.set\(ti, \[t\.width, t\.height, t\.width, t\.height\]\)/.test(rndSrcP1)) {
    wireErrors.push("外扩链槽 0 的 g_Texture0Resolution 必须按内容尺寸上报（换 t 本体，位移量不得随 padding 膨胀；且保持 M1.7 判据的字面形状）");
  }
  if (!/padPx > 0 \? \[chainW \/ fboW, chainH \/ fboH\] : null/.test(rndSrcP1)) {
    wireErrors.push("外扩链合成必须走 chainScale 等比放回（内区落回原层矩形）");
  }
  if (!/disp <= padPx \+ 0\.5/.test(rndSrcP1)) {
    wireErrors.push("裁切诊断必须跳过已被外扩吸收的位移（disp ≤ padPx 不再报）");
  }
}


// ─────────── [3815761795] 自引用合成 RT + 反转 alpha 盒填充：跳过效果、色转文字 ───────────
// 时间组件 hollow_out 采样 `_rt_imageLayerComposite_<自己的id>`（自引用）做
// `1.0 - alpha` 反转填充。WE 里该引用不可独立解析、盒不渲染（用户实证：字黑、
// 盒透明）；我们的旧解析回退 inputFBO ⇒ 非字形区被填 Hole Color 成黑块。
// 修：收窄到「反转 alpha 填充」家族才跳过（链输出=层自身内容），并把该效果的
// 颜色常量应用到文字色。**不能扩到所有自引用**：shine/godrays/localcontrast 的
// combine 也自引用（拿自己当底图），跳过会让光效消失（2408936835 等 5 张)。
{
  const invertPred = (src) => /1\.0\s*-\s*[a-z_.]*alpha/i.test(src) || /invertedalpha/i.test(src);
  // ① 正例：hollow_out 家族的语义片段（1.0 - textAlpha 反转）
  const positive = 'float textAlpha = texSample2D(g_Texture0, uv).a; float invertedAlpha = 1.0 - textAlpha; gl_FragColor = vec4(u_HoleColor, smoothstep(0.0, 1.0, invertedAlpha));';
  if (!invertPred(positive)) wireErrors.push("自引用反转 alpha 检测漏报 hollow_out 家族片段（3815761795）");
  // ② 反例：官方 combine shader（真实文件）必须不命中 —— 它们是「拿自己当底图」，
  //    跳过会让光效整个消失（2408936835/2648798210/2789335656/2808378924/2823687015）
  for (const f of [
    "local-assets/effects/shine/shaders/effects/shine_combine.frag",
    "local-assets/effects/godrays/shaders/effects/godrays_combine.frag",
    "local-assets/effects/localcontrast/shaders/effects/localcontrast_combine.frag",
  ]) {
    if (!fs.existsSync(join(ROOT, f))) continue;
    if (invertPred(readText(fs.readFileSync(join(ROOT, f))))) {
      wireErrors.push(`${f} 被误判为反转 alpha 盒填充 —— 自引用跳过收窄条件失效（光效会消失）`);
    }
  }
  // ③ 接线：自引用检测 + 反转闸门 + 颜色转写 + one-shot 诊断
  const rndSrcSR = readRendererSources();
  if (!/compositeObjectId\(nm\) !== layer\.id/.test(rndSrcSR)) {
    wireErrors.push("pass 循环必须检测「贴图 = 自己的合成 RT」的自引用（3815761795）");
  }
  if (!/const invertMaskFill = /.test(rndSrcSR) || !/if \(!invertMaskFill\) continue/.test(rndSrcSR)) {
    wireErrors.push("自引用跳过必须收窄到反转 alpha 盒填充（invertMaskFill），不得扩到全部自引用");
  }
  if (!/layer\.textColor = layer\.color\.slice\(\)/.test(rndSrcSR)) {
    wireErrors.push("跳过自引用反转填充时，必须把效果颜色常量应用到文字色（字黑、盒透明，3815761795）");
  }
  if (!/效果采样自身的合成结果做反转 alpha 填充/.test(rndSrcSR)) {
    wireErrors.push("自引用跳过必须留一条 one-shot 诊断（可观测，不静默）");
  }
}

if (wireErrors.length) {
  console.log(`\n[图层材质/音谱转译] ${wireErrors.length} 处`);
  for (const e of wireErrors) console.log("    " + e);
}

const bad = includeMissing.size + undefAgg.size + macroAgg.size + leftoverAgg.size + structAgg.length + boolTailAgg.size + wireErrors.length;
if (listUndefined) process.exit(0);
if (bad === 0) {
  console.log("\n全部通过");
  process.exit(0);
}
console.log(`\n发现 ${bad} 类问题`);
process.exit(1);
