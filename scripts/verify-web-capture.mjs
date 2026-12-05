#!/usr/bin/env node
/**
 * verify-web-capture —— 网页壁纸抓帧（captureAsync）的**接线判据**。
 *
 * 为什么是源码判据：真行为在浏览器里（sandbox iframe + shim 在 rAF 交付末尾取像），
 * 离线跑不起来；但接线错一根（op 名 / 回复名 / 分档表 / flush 调用点 / 兜底定时器）
 * 就会静默退化成一个恒 null 的 API —— 与「壁纸没有画布」完全同一个出口，正是本仓
 * 最怕的静默失效。真行为（真的从 sandbox iframe 里取到非空 JPEG）要在浏览器里
 * 跑：见 scripts/headless-gpu.mjs 的无头会话契约，PR 正文给出实测环境与结果。
 *
 * 用法：node scripts/verify-web-capture.mjs
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

const shim = read("renderer/src/web-shim.js");
const web = read("renderer/src/web.ts");
const main = read("renderer/src/main.ts");
const mountApi = read("renderer/src/api/mount.ts");
const libTypes = read("renderer/src/api/types.ts");

let pass = 0;
const fails = [];
function check(ok, name) {
  if (ok) pass++;
  else fails.push(name);
}

// ── shim 侧：收到 capture → 排队 → 在作者画完的那一拍取像 → 回 we-capture ──
check(/case "capture":\s*(\r?\n\s*)?enqueueCapture\(d, ev\);/.test(shim), "shim：capture op 接到 enqueueCapture");
check(/op: "we-capture"/.test(shim), "shim：回包 op 必须是 we-capture（与 web.ts 的应答分支同名）");
check(/function flushCaptures\(\)/.test(shim), "shim：存在 flushCaptures");
const flushSites = (shim.match(/postFrameMsg\(now\);\s*(\r?\n\s*)?flushCaptures\(\);/g) || []).length;
check(flushSites >= 2, "shim：两条 rAF 交付路径（原生 / 节流）末尾都 flush（WebGL drawing buffer 只在那一拍有内容）");
check(/if \(!req\.flushed\) captureRequest\(req, true\)/.test(shim), "shim：兜底取像只归零交付请求管（交付拍的空白重试只能等下一拍，兜底只会读到同一块清空缓冲）");
check(/reason: "no-canvas"/.test(shim) && /reason: "tainted"/.test(shim), "shim：无画布 / 跨源污染要回可判定原因");
check(/getBoundingClientRect\(\)/.test(shim) && /bestArea/.test(shim), "shim：按可见面积取主画布");

// 舞台验证与重试（本机语料实测的三种「取到坏图」形态：多 rAF 链交付拍交替黑/内容、
// DOM 排版页的闲置黑画布、CSS 背景 + 粒子叠加层画布）——不验证就交黑/近黑帧，
// 宿主会把它当真帧缓存，而不是回落作者预览图。
check(/function canvasStageVerdict\(/.test(shim), "shim：取像前先小样判舞台（canvasStageVerdict）");
check(/getImageData\(0, 0, 32, 32\)/.test(shim), "shim：舞台判定用 32×32 小样（不整帧读像素）");
check(/d\[i \+ 3\] >= 128/.test(shim) && />= 512/.test(shim), "shim：叠加层像素判据 = alpha 覆盖率（不透明像素不足一半 → 画面主体不在画布上）");
check(/op \*= parseFloat\(w\.getComputedStyle\(el\)\.opacity/.test(shim) && /op < 0\.99/.test(shim), "shim：叠加层结构判据 = 画布链有效 CSS 透明度 <1（画布内部画了不透明粉底也代表不了真帧，845587216）");
check(/backgroundImage !== "none"/.test(shim), "shim：叠加层结构判据 = body/html 挂背景图（画布后面还有画面，827982449）");
check(/verdict = canvasStageVerdict\(c\)/.test(shim) && /req\.reply\(\{ dataUrl: null, reason: verdict \}\)/.test(shim), "shim：空白 / 叠加层终局回 null + 可判定原因，绝不交黑帧");
check(/req\.attempts\+\+/.test(shim) && /CAPTURE_MAX_ATTEMPTS/.test(shim), "shim：空白重试有次数上限（防纯黑画面页无限重试）");
check(/filter\(function \(r\) \{\s*(\r?\n\s*)?return !r\.done;/.test(shim), "shim：flush 后空白待重试请求留在队列（下一交付拍继续）");

// ── web.ts：请求下发 + 应答解析 + 拆帧清理 ──
check(/export function captureWebFrame\(/.test(web), "web.ts：导出 captureWebFrame");
check(/postToShim\(rt, "capture", \{ id, maxWidth/.test(web), "web.ts：以 capture op 下发请求（带 id）");
check(/data\.op === "we-capture"/.test(web), "web.ts：解析 we-capture 应答");
check(/webCapturePending/.test(web) && /p\.resolve\(null\)/.test(web), "web.ts：超时 / 拆帧时把挂起请求了结成 null");
check(/captureDocCanvas\(doc, maxWidth\)/.test(web), "web.ts：legacy 同源档直读，不多绕一跳");

// ── main.ts：公共面接线 + 档位表 ──
check(/captureAsync\(maxWidth\?: number\): Promise<string \| null>/.test(main), "main.ts：__wp 类型面声明 captureAsync");
check(/rt\.cfg\?\.type === "web"\).*captureWebFrame\(rt, maxWidth/.test(main) || /captureWebFrame\(rt, maxWidth/.test(main), "main.ts：网页类型走 captureWebFrame");
check(/HOST_ONLY_WP = \["setWallpaper", "capture", "captureAsync", "setAudioBridge"\]/.test(main), "main.ts：captureAsync 必须进 HOST_ONLY_WP（strict 形态下摘除）");
check(/captureSceneFrame\(maxWidth\)/.test(main), "main.ts：同步 capture 与异步共用同一实现（不复制像素代码）");

// ── 公共库面（mount() 的 SceneInstance）也要有，否则集成方只能摸 __wp ──
check(/export function captureCanvasDataUrl\(/.test(web), "web.ts：像素缩放抽成 captureCanvasDataUrl（场景/库/shine 共用一份）");
check(/captureAsync\(maxWidth\?: number\): Promise<string \| null>;/.test(libTypes), "types.ts：SceneInstance 声明 captureAsync");
check(/captureAsync\(maxWidth\?: number\) \{/.test(mountApi), "api/mount.ts：库实例实现 captureAsync");
check(/captureWebFrame\(rt, maxWidth/.test(mountApi), "api/mount.ts：网页类型走 captureWebFrame");

if (fails.length) {
  console.error("WEB-CAPTURE CHECKS FAILED (" + fails.length + ")");
  for (const f of fails) console.error("  ✗ " + f);
  process.exit(1);
}
console.log("WEB-CAPTURE CHECKS PASSED (" + pass + ")");
