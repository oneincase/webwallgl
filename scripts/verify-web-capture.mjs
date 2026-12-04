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
check(/w\.setTimeout\(function \(\) \{\s*(\r?\n\s*)?captureRequest\(req\);/.test(shim), "shim：不跑 rAF 的页面有兜底取像");
check(/reason: "no-canvas"/.test(shim) && /reason: "tainted"/.test(shim), "shim：无画布 / 跨源污染要回可判定原因");
check(/getBoundingClientRect\(\)/.test(shim) && /bestArea/.test(shim), "shim：按可见面积取主画布");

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
