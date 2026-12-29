// [issue #42] renderSize 固定渲染档单测：shell.syncCanvasSize / normalizeRenderSize
// 覆盖：缺省行为不变、固定档不量 CSS 不乘 DPR、超 4096 等比回收、非法值回落自动档、
// 运行时切档下一帧收敛、null 回自动档。加载方式与 verify-textures 相同
// （esbuild 打包 renderer 源码 + mock 浏览器全局）。
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
let failed = 0;
const check = (ok, msg) => {
  console.log((ok ? "  ✓ " : "  ✗ ") + msg);
  if (!ok) failed++;
};

// shell.ts 顶层与 effectiveDpr/syncCanvasSize 都读写 window/document —— mock 在
// 整个测试期常驻（模块加载与用例执行同一个全局环境，进程退出即回收）。
globalThis.window = {
  innerWidth: 1280,
  innerHeight: 720,
  devicePixelRatio: 1,
  location: { search: "" },
  addEventListener() {},
  removeEventListener() {},
  setInterval: () => 0,
  clearInterval() {},
};
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  createElement: () => ({ getContext: () => null, style: {} }),
  body: { appendChild() {} },
  hidden: false,
};

async function loadShellModule() {
  const src = fs.readFileSync(path.join(ROOT, "renderer/src/shell.ts"), "utf8");
  const out = await build({
    stdin: { contents: src, resolveDir: path.join(ROOT, "renderer/src"), loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  });
  const tmp = path.join(ROOT, "scripts", `.tmp-shell-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(tmp, out.outputFiles[0].text);
  try {
    return await import(pathToFileURL(tmp).href);
  } finally {
    fs.unlinkSync(tmp);
  }
}

const mod = await loadShellModule();
const { syncCanvasSize, normalizeRenderSize } = mod;

const mkCanvas = (cw, ch) => {
  const c = { clientWidth: cw, clientHeight: ch, width: 0, height: 0 };
  return c;
};
const mkRt = (cfg = {}) => ({ cfg, softwareRenderer: false });

console.log("\n[1] normalizeRenderSize 规范化");
check(normalizeRenderSize(null) === null && normalizeRenderSize(undefined) === null, "null/undefined → null（自动跟随档）");
check(normalizeRenderSize({ width: 1280.4, height: 719.6 }).width === 1280 && normalizeRenderSize({ width: 1280.4, height: 719.6 }).height === 720, "小数取整到整数像素");
check(normalizeRenderSize({ width: 0, height: 720 }) === null && normalizeRenderSize({ width: NaN, height: 720 }) === null, "非正数/非有限 → null（回落自动档）");
check(
  JSON.stringify(normalizeRenderSize({ width: 8192, height: 4320 })) === JSON.stringify({ width: 4096, height: 2160 }),
  "长边超 4096 等比回收（8192×4320 → 4096×2160）",
);
check(
  normalizeRenderSize({ width: 300, height: 8192 }).height === 4096 && normalizeRenderSize({ width: 300, height: 8192 }).width === 150,
  "竖版超限按长边等比（300×8192 → 150×4096）",
);

console.log("\n[2] 缺省行为逐字节不变（自动跟随档）");
{
  const rt = mkRt({});
  const c = mkCanvas(1280, 720);
  check(syncCanvasSize(rt, c, rt.cfg) === true && c.width === 1280 && c.height === 720, "CSS 1280×720 × dpr1 → 1280×720");
  globalThis.window.devicePixelRatio = 2;
  check(syncCanvasSize(rt, c, rt.cfg) === true && c.width === 2560 && c.height === 1440, "dpr2 → 2560×1440（Retina 超采样）");
  globalThis.window.devicePixelRatio = 1;
  check(syncCanvasSize(rt, c, rt.cfg) === true && c.width === 1280 && c.height === 720, "回到 dpr1 再收敛");
  const same = syncCanvasSize(rt, c, rt.cfg);
  check(same === false, "尺寸未变返回 false（不重复写 canvas.width）");
}

console.log("\n[3] 固定档：不量 CSS、不乘 DPR");
{
  globalThis.window.devicePixelRatio = 2; // 固定档下 DPR 不参与
  const rt = mkRt({ renderSize: { width: 1280, height: 720 } });
  const c = mkCanvas(500, 300); // 宿主卡片远小于渲染档
  check(syncCanvasSize(rt, c, rt.cfg) === true && c.width === 1280 && c.height === 720, "renderSize 1280×720 + CSS 500×300 → 恒 1280×720");
  c.clientWidth = 999; c.clientHeight = 111; // 宿主拖拽改卡片尺寸
  const again = syncCanvasSize(rt, c, rt.cfg);
  check(again === false && c.width === 1280 && c.height === 720, "拖拽期间 backing store 恒定（不再每帧重分配）");
  globalThis.window.devicePixelRatio = 1;
}

console.log("\n[4] cfg 优先与 rt.cfg 回退、运行时切档就地收敛");
{
  const rt = mkRt({ renderSize: { width: 640, height: 360 } });
  const c = mkCanvas(1280, 720);
  check(syncCanvasSize(rt, c, rt.cfg) === true && c.width === 640 && c.height === 360, "rt.cfg.renderSize 生效（640×360）");
  rt.cfg.renderSize = { width: 1920, height: 1080 }; // 运行时切 1080p 档
  check(syncCanvasSize(rt, c, rt.cfg) === true && c.width === 1920 && c.height === 1080, "切档下一帧就地收敛到 1920×1080（无重挂）");
  rt.cfg.renderSize = null; // 回自动跟随
  check(syncCanvasSize(rt, c, rt.cfg) === true && c.width === 1280 && c.height === 720, "null 回自动档（CSS 1280×720 × dpr1）");
  const cfgArg = { renderSize: { width: 100, height: 100 } };
  check(syncCanvasSize(rt, mkCanvas(500, 500), cfgArg) === true, "显式 cfg 参数优先于 rt.cfg");
}

console.log("\n[5] 非法 renderSize 安全回落自动档");
{
  const rt = mkRt({ renderSize: { width: -5, height: 720 } });
  const c = mkCanvas(800, 600);
  check(syncCanvasSize(rt, c, rt.cfg) === true && c.width === 800 && c.height === 600, "负数档 → 忽略并走自动档 800×600");
}

console.log(failed === 0 ? "\nverify-render-size: 全部通过 ✓" : `\nverify-render-size: ${failed} 项失败 ✗`);
process.exit(failed === 0 ? 0 : 1);
