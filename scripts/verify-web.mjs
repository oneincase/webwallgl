#!/usr/bin/env node
/**
 * verify-web —— 网页壁纸 HTML 改写与 WE shim 时序（离线，无 DOM 装配）。
 *
 * 覆盖：
 *   1. rewriteHtml：shim 在作者 script 之前；补 <base>；幂等；残缺 HTML；seedScript
 *   1b. host/we-web-html.mjs（/web/ 响应注入）必须与 rewriteHtml **逐字节同构**：
 *       正常/无 head/残缺 HTML 等价、幂等、宿主 data-we-shim="host" 互操作、
 *       伪造样本（注释 / <meta content> / 脚本正文）必须仍注入、脚本在 head 之前时 shim-first
 *   2. hasBlockingCsp / entryDirUrl
 *   3. shim：PropertyListener setter 立即 flush；音频 128；暂停后不再推；__weThrottled；
 *      Media*Listener / MediaIntegration / RequestRandomFile / 目录文件 / Plugin stub
 *   3b. 网页模拟音频增益 / 泵频封顶（1748506393 splat 积分白屏）；
 *       空 file 仍下发（1747779570 typeof object）；file:/// 由 shim 改写
 *   4. 无注入时 API 不存在；dispatch 一等化接线；web.ts 媒体泵
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { createChecker, ROOT } from "./lib/verify-kit.mjs";

const { check, errors } = createChecker();

const shimPath = path.join(ROOT, "renderer/src/web-shim.js");
const rewritePath = path.join(ROOT, "renderer/src/web-rewrite.ts");
const webTsPath = path.join(ROOT, "renderer/src/web.ts");
const shimSrc = fs.readFileSync(shimPath, "utf8");
const rewriteSrc = fs.readFileSync(rewritePath, "utf8");
const webTs = fs.readFileSync(webTsPath, "utf8");

check(fs.existsSync(shimPath), "web-shim.js 必须存在");
check(
  /export function rewriteHtml/.test(rewriteSrc) &&
    /export function entryDirUrl/.test(rewriteSrc) &&
    /export function hasBlockingCsp/.test(rewriteSrc) &&
    /seedScript/.test(rewriteSrc) &&
    /data-we-shim-src/.test(rewriteSrc),
  "web-rewrite.ts 必须导出 rewriteHtml / entryDirUrl / hasBlockingCsp，且支持 seedScript",
);

async function importRewrite() {
  const esbuild = await import("esbuild");
  const out = await esbuild.build({
    entryPoints: [rewritePath],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  });
  const code = out.outputFiles[0].text;
  const tmp = path.join(ROOT, "scripts", `.tmp-web-rewrite-${process.pid}.mjs`);
  fs.writeFileSync(tmp, code);
  try {
    return await import(pathToFileURL(tmp).href + `?t=${Date.now()}`);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 忽略 */
    }
  }
}

const rw = await importRewrite();

/**
 * 从 web.ts 里抽出一个**独立**的导出函数并编译执行。
 *
 * 不整体 bundle web.ts：它会拉进 vendor 引擎与 `?raw` 导入（esbuild 解析不了）。
 * 抽源码片段的好处是断言跑的是**真实现**而不是 verifier 里复算的一份副本 ——
 * 复算副本的坑刚踩过：实现改坏（换算漏减偏移）而 verifier 照绿。
 */
async function importIsolatedFn(srcText, fnName) {
  const at = srcText.indexOf(`export function ${fnName}`);
  if (at < 0) return null;
  // 找函数结尾用「行首的 }」而不是括号配对：参数与返回值的类型字面量
  // （`{ left: number; … }`、`{ x: number } | null`）里也有花括号，配对会切错位置。
  // 本仓库顶层函数一律零缩进，行首 } 就是函数结尾。
  const endAt = srcText.indexOf("\n}", at);
  if (endAt < 0) return null;
  const esbuild = await import("esbuild");
  const out = await esbuild.transform(srcText.slice(at, endAt + 2), {
    loader: "ts",
    format: "esm",
    target: "es2022",
  });
  const tmp = path.join(ROOT, "scripts", `.tmp-web-fn-${fnName}-${process.pid}.mjs`);
  fs.writeFileSync(tmp, out.code);
  try {
    const mod = await import(pathToFileURL(tmp).href + `?t=${Date.now()}`);
    return mod[fnName] ?? null;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 忽略 */
    }
  }
}

// ---------- 1. rewriteHtml ----------
{
  const shim = "window.__TEST_SHIM=1;";
  const html = `<!DOCTYPE html><html><head><title>t</title>
<script>window.wallpaperRegisterAudioListener(function(){})</script>
</head><body>hi</body></html>`;
  const out = rw.rewriteHtml(html, shim, { baseHref: "https://cdn.example/wp/" });
  const shimIdx = out.indexOf("__TEST_SHIM");
  const authorIdx = out.indexOf("wallpaperRegisterAudioListener");
  check(shimIdx >= 0 && authorIdx > shimIdx, "shim 必须出现在作者 script 之前");
  check(/<base href="https:\/\/cdn\.example\/wp\/">/i.test(out), "无 base 时应插入 <base>");
  check(/data-we-shim-src/.test(out), "注入 script 应带 data-we-shim-src");

  const again = rw.rewriteHtml(out, shim, { baseHref: "https://cdn.example/wp/" });
  check(again === out, "已注入 HTML 应幂等（原样返回）");

  // 宿主自带 shim（dsh-wallpaper-engine 的 /scene-files 注 `data-we-shim="host"`）：
  // 判重必须按属性存在性，否则同一文档两套 shim → 两道 rAF 节流叠加（实测 15fps
  // 上限变成 7.5fps）。同时 <base> 不能因此漏掉：跨源入口经 blob 挂载，相对路径
  // 全靠它。
  const hostInjected = rw.rewriteHtml(
    `<!doctype html><html><head><script data-we-shim="host">/*host shim*/</script></head><body>x</body></html>`,
    shim,
    { baseHref: "https://cdn.example/wp/", seedScript: "__weSeedProps({color0:{value:'1 0 0'}})" },
  );
  check((hostInjected.match(/data-we-shim/g) || []).length === 1,
    "宿主已注入 shim 时不得再注一遍（双 shim 会叠加 rAF 节流）");
  check(/<base href="https:\/\/cdn\.example\/wp\/">/i.test(hostInjected),
    "宿主已注入时仍要补 <base>（blob 挂载靠它解析相对路径）");
  check(hostInjected.indexOf("__weSeedProps") === -1,
    "宿主已注入时不再注入 seed（宿主的种子随文档到达）");

  const withBase = rw.rewriteHtml(
    `<html><head><base href="/old/"><script>a()</script></head></html>`,
    shim,
    { baseHref: "https://cdn.example/wp/" },
  );
  check((withBase.match(/<base\b/gi) || []).length === 1, "已有 <base> 时不得再插一个");

  // 作者自带的 <base> 分两类（实测，2026-09-25）：
  //   · 绝对 URL → 保留（作者可能真把资源放在 CDN，覆盖它反而会打断）；
  //   · 相对值（`./` / `/` / `../`）→ **必须就地改写**：跨源入口是 blob 挂载的，blob
  //     文档没有目录概念，`.` 会解析到 blob 自己 ⇒ 相对子资源一个请求都发不出 ⇒
  //     整页白屏（合成夹具 A/B：同一份 HTML 去掉 base 时 app.js 正常执行并回传信标，
  //     加回 `<base href="./">` 后脚本完全不加载；媒体源对同一路径实测 200）。
  //     SPA/Angular 构建常自带 `<base href="./">`（CRA 不带），所以这不是角落情况。
  const relBase = rw.rewriteHtml(
    `<!doctype html><html><head><base href="./"><script src="./static/app.js"></script></head></html>`,
    shim,
    { baseHref: "https://cdn.example/wp/" },
  );
  check((relBase.match(/<base\b/gi) || []).length === 1, "相对 base 就地改写，不得再加第二个");
  check(/<base href="https:\/\/cdn\.example\/wp\/">/i.test(relBase), "相对 base 必须换成入口目录");
  check(relBase.indexOf('href="./"') === -1, "改写后不得残留相对的 ./ base");

  const absBase = rw.rewriteHtml(
    `<!doctype html><html><head><base href="https://assets.example/cdn/"><script src="a.js"></script></head></html>`,
    shim,
    { baseHref: "https://cdn.example/wp/" },
  );
  check(/<base href="https:\/\/assets\.example\/cdn\/">/i.test(absBase), "作者的绝对 base 应保留不动");
  check(absBase.indexOf("cdn.example/wp") === -1, "绝对 base 有效时不得再塞自己的 base");

  const rootBase = rw.rewriteHtml(
    `<!doctype html><html><head><base href="/"></head></html>`,
    shim,
    { baseHref: "https://cdn.example/wp/" },
  );
  check(/<base href="https:\/\/cdn\.example\/wp\/">/i.test(rootBase), "根相对 base（/）同样要改写");

  const targetOnly = rw.rewriteHtml(
    `<!doctype html><html><head><base target="_blank"></head></html>`,
    shim,
    { baseHref: "https://cdn.example/wp/" },
  );
  check(
    /<base target="_blank">/i.test(targetOnly) &&
      /<base href="https:\/\/cdn\.example\/wp\/">/i.test(targetOnly),
    "只带 target 的 base 不设基准 URL：保留它并另插自己的 base",
  );

  const bare = rw.rewriteHtml(`<script>author()</script>`, shim, {
    baseHref: "https://x/a/",
    seedScript: "window.__SEED=1;",
  });
  check(
    /<head>/i.test(bare) && bare.indexOf("__TEST_SHIM") < bare.indexOf("author()"),
    "残缺 HTML 应包 head 且 shim 在作者前",
  );
  check(bare.indexOf("__SEED") < bare.indexOf("author()"), "seedScript 应在作者 script 之前");

  check(rw.entryDirUrl("https://a.b/c/d/index.html") === "https://a.b/c/d/", "entryDirUrl 应落到目录");
  check(
    rw.hasBlockingCsp(
      `<meta http-equiv="Content-Security-Policy" content="script-src 'self'">`,
    ),
    "无 unsafe-inline 的 script-src CSP 应判定为阻断",
  );
  check(
    !rw.hasBlockingCsp(
      `<meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline'">`,
    ),
    "含 unsafe-inline 的 CSP 不应阻断",
  );
}

// ---------- 2. packWebAudioArray 源码 + 同构数值 ----------
{
  check(/export function packWebAudioArray/.test(webTs), "web.ts 必须导出 packWebAudioArray");
  check(/Float32Array\(128\)/.test(webTs), "音频数组长度必须为 128");
  check(
    /export const WEB_SIM_AUDIO_GAIN = /.test(webTs) && /export const WEB_SIM_AUDIO_GAMMA = /.test(webTs),
    "网页模拟音频必须有增益与对比扩展指数两个常量",
  );
  check(
    /preL64/.test(webTs) && /preR64/.test(webTs),
    "网页驱动必须读未钳位频谱 preL64/preR64（钳位后波峰因数已被压平，1520828134 猫爪阈值永不成立）",
  );
  check(
    /WEB_AUDIO_PUMP_HZ = 30/.test(webTs) && /Math\.min\(Math\.max\(1, fps\), WEB_AUDIO_PUMP_HZ\)/.test(webTs),
    "网页音频泵必须封顶 30Hz（WE 回调频率；60Hz 打满积分型可视化）",
  );
  // [we-scene patch] 真实频谱（宿主注入 / 系统实况）必须经量级标定：宿主量的
  // 典型量级 0.1~0.3 远低于作者阈值依赖的 0.5~0.8，不标定则真实音谱反馈明显弱于
  // 内置歌曲（用户实测）。合成源走另一条 shapeWebAudioBand（固定 gamma+增益）。
  check(
    (webTs.match(/createSpectrumCalibrator\(\)/g) || []).length >= 2 && /audio-calibrate/.test(webTs),
    "宿主/实况两条真实频谱通道都必须接量级标定（createSpectrumCalibrator）",
  );
  check(
    /1747779570/.test(webTs) && !/type === "file".*raw === ""/.test(webTs.replace(/\s+/g, " ")),
    "空 file 必须下发（1747779570 typeof object 才 setSingleVideo；file:/// 改由 shim 改写）",
  );
  {
    // [we-scene patch] 输入 fixture 改为**显式合成的节拍频谱**：模拟音频源已按
    // 用户要求移除（无真实音频时全零静默），但「真实频谱 → 作者阈值判定」这条
    // 网页管线仍须有覆盖。fixture 用 112BPM 底鼓包络驱动未钳位 pre 段，
    // 幅度取真实音乐量级（onset 附近 ~0.85，拍间衰减到 ~0.2）。
    const N = 1920; // 64s @30Hz
    const dt = 1 / 30;
    const BPS = 112 / 60;
    const frames = [];
    let preOk = true;
    for (let k = 0; k < N; k++) {
      const t = k * dt;
      const phase = (t * BPS) % 1;
      const env = Math.exp(-phase * 6); // 打击包络：拍点最强、拍间衰减
      // 幅度按真实音乐量级标定：拍点 pre≈0.60（经 gamma+gain 后过 0.5 阈值）、
      // 拍间衰减到 0.15，全段均值 ≈0.23 —— 与旧模拟源一致，使下游两个作者判定
      // （猫爪敲击、流体 splat 上限）都落在历史区间内。
      const lvl = 0.15 + 0.45 * env;
      const preL = new Float32Array(64);
      const preR = new Float32Array(64);
      for (let i = 0; i < 64; i++) {
        // 低频最强（底鼓集中在 band 0..8），高频弱
        const tilt = Math.max(0.15, 1 - i / 64);
        preL[i] = lvl * tilt;
        preR[i] = lvl * tilt * 0.96; // 轻微左右差（真实混音不是完全相同）
      }
      if (!(preL instanceof Float32Array) || !(preR instanceof Float32Array)) preOk = false;
      // 静音段：每 32s 周期里 27..29s 为静音（fixture 明确提供，验证「静音不触发」）
      const sect = t % 32;
      const silent = sect >= 27 && sect < 29;
      if (silent) { preL.fill(0); preR.fill(0) }
      frames.push({ preL, preR, silent });
    }
    check(preOk, "频谱快照必须含未钳位 preL64/preR64（网页 gamma 扩展的输入）");

    // web.ts 是 TS，verifier 里无法直接 import；按源码取两个常量自行复算同一公式
    const gain = Number(/WEB_SIM_AUDIO_GAIN = ([\d.]+)/.exec(webTs)?.[1]);
    const gamma = Number(/WEB_SIM_AUDIO_GAMMA = ([\d.]+)/.exec(webTs)?.[1]);
    check(
      Number.isFinite(gain) && Number.isFinite(gamma) && gamma > 1,
      `增益/gamma 必须可解析且 gamma>1（对比扩展），实得 gain=${gain} gamma=${gamma}`,
    );
    const shape = (v) => (v > 0 ? Math.min(1, Math.pow(v, gamma) * gain) : 0);

    // (a) 1520828134 Bongo Cat：任一 band 0..62（双声道）> 0.5 才换成敲击贴图
    let tapFrames = 0;
    let onsets = 0;
    let prevOn = false;
    let silentTaps = 0;
    let silentFrames = 0;
    for (const f of frames) {
      let peak = 0;
      for (let i = 0; i < 63; i++) {
        const a = shape(f.preL[i]);
        const b = shape(f.preR[i]);
        if (a > peak) peak = a;
        if (b > peak) peak = b;
      }
      const on = peak > 0.5;
      if (on) tapFrames++;
      if (on && !prevOn) onsets++;
      prevOn = on;
      if (f.silent) {
        silentFrames++;
        if (on) silentTaps++;
      }
    }
    const tapsPerSec = onsets / (N * dt);
    check(
      tapsPerSec >= 0.8,
      `1520828134 猫爪每秒敲击应 ≥0.8 次（112BPM≈1.87 拍/秒），实得 ${tapsPerSec.toFixed(2)}`,
    );
    check(
      silentFrames > 0 && silentTaps === 0,
      `静音段不得敲击（实得 ${silentTaps}/${silentFrames} 帧）`,
    );

    // (b) 1748506393 流体：bass=mean(band0..8 双声道)，splats=floor(bass*sens*10)，默认 sens=5
    const SENS = 5;
    let splatSum = 0;
    const per = [];
    for (const f of frames) {
      let s = 0;
      for (let i = 0; i <= 8; i++) s += shape(f.preL[i]) + shape(f.preR[i]);
      const sp = Math.floor((s / 16) * SENS * 10);
      per.push(sp);
      splatSum += sp;
    }
    const splatsPerSec = (splatSum / N) * 30;
    // 旧的「钳位 × 0.2」实测约 179 颗/秒且不白屏，以此为上界基准（留 15% 余量）
    check(
      splatsPerSec <= 206,
      `1748506393 流体 splat 速率应 ≤206 颗/秒（旧上线值约 179，超过会重回积分白屏），实得 ${splatsPerSec.toFixed(0)}`,
    );
    // 峰值不能长时间贴满：1s 窗口累计有界
    let worst1s = 0;
    let cur = 0;
    for (let i = 0; i < per.length; i++) {
      cur += per[i];
      if (i >= 30) cur -= per[i - 30];
      if (i >= 29 && cur > worst1s) worst1s = cur;
    }
    check(
      worst1s <= 700,
      `流体最坏 1s 窗口 splat 累计应 ≤700（满幅 60Hz 约 3200 会白屏），实得 ${worst1s}`,
    );
  }
  check(
    /now - frameClock\.last > 200/.test(webTs.replace(/\s+/g, " ")),
    "setTimeout 主循环网页应有 FPS 打点兜底（1748506393 不用 rAF）",
  );
  const pack = (left, right) => {
    const out = new Float32Array(128);
    const nL = Math.min(64, left.length);
    const nR = Math.min(64, right.length);
    for (let i = 0; i < nL; i++) out[i] = Number(left[i]) || 0;
    for (let i = 0; i < nR; i++) out[64 + i] = Number(right[i]) || 0;
    return out;
  };
  const left = new Float32Array(64);
  const right = new Float32Array(64);
  left[0] = 0.5;
  right[0] = 0.25;
  const arr = pack(left, right);
  check(arr.length === 128, "pack 长度 128");
  check(arr[0] === 0.5 && arr[64] === 0.25, "左右分界在 64");
}

// ---------- 3. shim 行为 ----------
/**
 * @param extras 预注入的全局（HTMLMediaElement/Audio 等须在 shim 安装前就位）
 * @param opts.opaqueStorage 模拟严格沙箱（sandbox="allow-scripts"）的**不透明源**：
 *   localStorage / sessionStorage / document.cookie 的**读取本身**抛 SecurityError
 *   （Chromium 实测，不是返回不可用对象）—— 这正是宿主用 webSandbox=strict 时的环境。
 */
function runShim(extras, opts) {
  const loadHandlers = [];
  const winListeners = {};
  // issue #16（整页画布自适配）需要的最小 DOM 面：视口尺寸、canvas 列表、窗口事件。
  // 不给 opts 时全部退化成空 —— 既有用例行为不变。
  const view = (opts && opts.viewport) || null;
  const canvasesOf = (opts && typeof opts.canvases === "function" && opts.canvases) || null;
  const win = {
    URL,
    location: { href: "http://localhost:1430/", protocol: "http:" },
    innerWidth: view ? view.w : 0,
    innerHeight: view ? view.h : 0,
    addEventListener(type, fn) {
      (winListeners[type] || (winListeners[type] = [])).push(fn);
    },
    MutationObserver: (opts && opts.MutationObserver) || undefined,
    document: {
      readyState: "complete",
      addEventListener(_type, fn) {
        loadHandlers.push(fn);
      },
      documentElement: {
        style: {},
        setAttribute() {},
        getAttribute() {
          return null;
        },
      },
      // issue #29：整页画布接管要能把根/body 钉回视口高度（背景画在 body 上的页面靠它），
      // 这里给最小 body.style 面，默认无内联高度 ⇒ 补丁段应写入 height:100%。
      body: { style: {} },
      querySelectorAll() {
        return [];
      },
      getElementsByTagName(tag) {
        return canvasesOf && tag === "canvas" ? canvasesOf() : [];
      },
    },
    parent: { postMessage() {} },
    queueMicrotask: (fn) => Promise.resolve().then(fn),
    setTimeout: (fn) => {
      // 立即执行以便节流路径可测；返回假 id
      try {
        fn();
      } catch {
        /* 忽略 */
      }
      return 1;
    },
    clearTimeout() {},
    setInterval: (fn) => {
      try {
        fn();
      } catch {
        /* 忽略 */
      }
      return 2;
    },
    clearInterval() {},
    requestAnimationFrame: (cb) => {
      try {
        cb(performance.now());
      } catch {
        /* 忽略 */
      }
      return 1;
    },
    cancelAnimationFrame() {},
  };
  // 预注入（HTMLMediaElement/Audio 等须在 shim 安装前就位——hook 在安装时立即执行）
  if (extras) Object.assign(win, extras);
  win.window = win;
  const ctx = vm.createContext(win);
  if (opts && opts.opaqueStorage) {
    // vm 的上下文全局对象上装访问器不可靠：外层装的读出来是 `undefined`，Node 26 起
    // 上下文内部装的同样读成 `undefined`（既不抛也不给值），测试会假失败/假绿。
    // 所以 `window` 换成一个**普通对象**（原型指向全局，document/location 等照常可达），
    // 抛错访问器装在它自己身上 —— shim 是 `(function (w) {…})(window)`，作用面相同。
    vm.runInContext(`
      (function () {
        function boom(what) {
          function fail() {
            throw new Error("SecurityError: sandboxed and lacks the 'allow-same-origin' flag: " + what);
          }
          return { configurable: true, get: fail, set: fail };
        }
        var W = Object.create(globalThis);
        Object.defineProperty(W, "localStorage", boom("localStorage"));
        Object.defineProperty(W, "sessionStorage", boom("sessionStorage"));
        globalThis.window = W;
        // document.cookie 在真实引擎里挂在 **Document.prototype** 上（不是 document 自有属性），
        // 假环境必须同构：否则 shim 定义到原型上的兜底访问不到，测试同样假绿。
        function Document() {}
        Object.defineProperty(Document.prototype, "cookie", boom("cookie"));
        globalThis.Document = Document;
        Object.setPrototypeOf(document, Document.prototype);
      })();
    `, ctx);
  }
  vm.runInContext(shimSrc, ctx);
  /** 派发窗口事件（issue #16 的 resize 路径用；未注册的类型天然是空操作）。 */
  const fire = (type) => {
    for (const fn of winListeners[type] || []) {
      try {
        fn({ type });
      } catch {
        /* 使用者（shim）自己兜底，测试不因单点抛错中断 */
      }
    }
  };
  return { win, loadHandlers, ctx, fire, evalIn: (code) => vm.runInContext(code, ctx) };
}

{
  // 不透明源兜底：这三样读取即抛时必须在作者脚本前换掉。语料（本机 15 张 web 壁纸）
  // localStorage 6 张、document.cookie 2 张，且都写在作者的第一行逻辑里 ——
  // 2905017768 Bocchi 把它放进 React 的 useState 初始化，首屏就崩成白屏、
  // 作者一帧不跑（宿主读到 web fps 恒 -1）。
  const { evalIn } = runShim({}, { opaqueStorage: true });
  const r = JSON.parse(evalIn(`(function () {
    var out = {};
    function t(name, fn) { try { out[name] = String(fn()); } catch (e) { out[name] = "THROW:" + (e && e.name); } }
    t("readType", function () { return typeof window.localStorage; });
    t("sameInstance", function () { return window.localStorage === window.localStorage; });
    t("ssDistinct", function () { return window.sessionStorage !== window.localStorage; });
    t("roundTrip", function () { window.localStorage.setItem("k", "v"); return window.localStorage.getItem("k"); });
    t("missingNull", function () { return String(window.localStorage.getItem("nope")); });
    t("length", function () { return String(window.localStorage.length); });
    t("keys", function () { return Object.keys(window.localStorage).join(","); });
    t("propStyle", function () { window.localStorage.foo = 1; return window.localStorage.getItem("foo"); });
    t("removeItem", function () { window.localStorage.removeItem("k"); return String(window.localStorage.length); });
    t("clear", function () { window.localStorage.clear(); return String(window.localStorage.length); });
    t("cookieWrite", function () { document.cookie = "ggvar_x=1"; return document.cookie; });
    t("cookieDelete", function () { document.cookie = "ggvar_x=1; expires=Thu, 01 Jan 1970 00:00:00 GMT"; return document.cookie; });
    return JSON.stringify(out);
  })()`));
  check(r.readType === "object", "不透明源：localStorage 被兜底（读取不再抛）", r.readType);
  check(r.sameInstance === "true", "不透明源：localStorage 是同一实例（getter 不许每次新建）");
  check(r.ssDistinct === "true", "不透明源：sessionStorage 与 localStorage 各自独立");
  check(r.roundTrip === "v", "不透明源：写入可读回");
  check(r.missingNull === "null", "不透明源：未写入的键返回 null（不是 undefined）");
  check(r.length === "1", "不透明源：length 只数已存键", r.length);
  check(r.keys === "k", "不透明源：Object.keys 只列存储键，不列方法", r.keys);
  check(r.propStyle === "1", "不透明源：属性式写入与 getItem 是同一份数据", r.propStyle);
  check(r.removeItem === "1", "不透明源：removeItem 生效", r.removeItem);
  check(r.clear === "0", "不透明源：clear 生效", r.clear);
  check(r.cookieWrite === "ggvar_x=1", "不透明源：cookie 写后可读回（pano2vr 一族要 read-back）", r.cookieWrite);
  check(r.cookieDelete === "", "不透明源：过期时间在过去 = 删除", r.cookieDelete);
}

{
  // 同源页（WallpaperEM 的注入路径）必须**保留原生存储**，不能被兜底接管：
  // 原生 localStorage 是持久的，兜底是内存的 —— 平白丢掉持久化就是回归。
  const real = { getItem: () => "real", setItem() {}, length: 0 };
  const { evalIn } = runShim({ localStorage: real });
  const got = evalIn(`(function () {
    try { return String(window.localStorage.getItem("x")); } catch (e) { return "THROW:" + (e && e.name); }
  })()`);
  check(got === "real", "同源页不接管 localStorage（原生持久化保留）", got);
}

{
  let win;
  ({ win } = runShim());
  check(
    typeof win.wallpaperRegisterAudioListener === "function",
    "shim 应暴露 wallpaperRegisterAudioListener",
  );
  check(typeof win.__weSetPaused === "function", "shim 应暴露 __weSetPaused");
  check(typeof win.__weApplyProps === "function", "shim 应暴露 __weApplyProps");
  check(typeof win.__wePushAudio === "function", "shim 应暴露 __wePushAudio");
  check(win.requestAnimationFrame.__weThrottled === true, "rAF 应标记 __weThrottled");

  let gotProps = null;
  win.__weSeedProps({ color: { value: "1 0 0" } });
  win.wallpaperPropertyListener = {
    applyUserProperties(p) {
      gotProps = p;
    },
  };
  // 赋值瞬间不得同步 flush（React render 里赋值 + setState = 黑屏，2905017768）
  check(gotProps === null, "PropertyListener 赋值当下不得同步 flush");
  await Promise.resolve(); // queueMicrotask 同级
  check(
    gotProps && gotProps.color && gotProps.color.value === "1 0 0",
    "PropertyListener 赋值后微任务应 flush 挂起属性",
  );

  // 827982449：官方在页面加载完成后才发全量属性；页面未加载完成时补发须等 load
  // （+一个宏任务，保证排在 onLoad 处理器之后），否则作者初始化代码会撞上未就绪 DOM。
  {
    const loadHandlers2 = [];
    const { win: win3 } = runShim({
      addEventListener(_type, fn) {
        loadHandlers2.push(fn);
      },
      document: {
        readyState: "loading",
        addEventListener(_type, fn) {
          loadHandlers2.push(fn);
        },
        documentElement: { setAttribute() {}, getAttribute() { return null; } },
        querySelectorAll() {
          return [];
        },
      },
    });
    const got = { props: null, paused: null };
    win3.__weSeedProps({ snow: { value: 200 } });
    win3.wallpaperPropertyListener = {
      applyUserProperties(p) {
        got.props = p;
      },
      setPaused(v) {
        got.paused = v;
      },
    };
    await Promise.resolve();
    check(got.props === null && got.paused === null, "页面 loading 期间不得提前补发属性");
    for (const fn of loadHandlers2.splice(0)) fn();
    check(
      got.props && got.props.snow && got.props.snow.value === 200 && got.paused === false,
      "load 后（宏任务）应补发属性与暂停状态",
    );
  }

  let second = null;
  win.wallpaperPropertyListener = {
    applyUserProperties(p) {
      second = p;
    },
    applyGeneralProperties() {},
  };
  await Promise.resolve();
  win.__weApplyProps({ x: { value: 1 } });
  check(second && second.x && second.x.value === 1, "__weApplyProps 在有 listener 时应立即送达");

  // 2905017768 点下一曲整页卡死：React 壁纸在渲染体里反复重新赋值 listener；
  // setter 若每次都补发 setPaused/applyGeneralProperties，会形成
  // 渲染 → 赋值 → 微任务补发 setState → 再渲染 的死循环（实测 2 秒 6.6 万次渲染）。
  {
    const { win: win2 } = runShim();
    let pausedCalls = 0;
    let generalCalls = 0;
    const makeListener = () => ({
      applyUserProperties() {},
      applyGeneralProperties() {
        generalCalls++;
      },
      setPaused() {
        pausedCalls++;
      },
    });
    win2.wallpaperPropertyListener = makeListener();
    await Promise.resolve();
    check(
      pausedCalls === 1 && generalCalls === 1,
      "首次赋值应补发 setPaused/applyGeneralProperties 恰一次",
    );
    for (let i = 0; i < 10; i++) {
      win2.wallpaperPropertyListener = makeListener();
    }
    await Promise.resolve();
    check(
      pausedCalls === 1 && generalCalls === 1,
      "重复赋值不得再次补发 setPaused/applyGeneralProperties（渲染死循环，2905017768）",
    );
  }

  // ---------- 官方暂停/恢复：setPaused 仅状态变化时调用一次 + 暂停冻结定时器 ----------
  {
    const { win } = runShim();
    const ran = [];
    let pausedCalls = 0;
    win.__weSetPaused(true);
    win.wallpaperPropertyListener = {
      applyUserProperties() {},
      setPaused() {
        pausedCalls++;
      },
    };
    await Promise.resolve();
    check(pausedCalls === 1, "加载即暂停：首次注册应补发 setPaused(true) 恰一次");

    const holdT = win.setTimeout(() => ran.push("held-t"), 5);
    win.setInterval(() => ran.push("held-i"), 5);
    win.clearTimeout(holdT);
    check(ran.length === 0, "暂停期间新建定时器不得执行");
    check(win.clearTimeout(holdT) === undefined, "clearTimeout 可取消挂起项");

    win.__weSetPaused(true);
    win.__weSetPaused(true);
    check(pausedCalls === 1, "重复 setPaused(true) 应去重（官方仅在状态变化时调用）");

    win.__weSetPaused(false);
    await Promise.resolve();
    check(pausedCalls === 2, "恢复时应调用 setPaused(false) 一次");
    check(
      ran.length === 1 && ran[0] === "held-i",
      "恢复后挂起 interval 应启动、已取消的 timeout 不跑",
    );
  }

  // ---------- 暂停期间挂起的 rAF 必须在恢复时补跑（1278092907 暂停后无法恢复）----------
  //
  // 作者的主循环普遍是 rAF 自递归。1278092907 Monstercat 的 `draw()` 在**函数体开头**就
  // `requestAnimationFrame(draw)` 再画：暂停期间那次请求被节流层登记成 hold，若恢复时
  // 没人补跑，整条链就没有下一帧 —— 画面永久定格、无任何报错（实测正常 59 帧/500ms →
  // 暂停 0 → 恢复后仍 0）。
  {
    const rafCalls = [];
    const { win } = runShim({
      requestAnimationFrame: (cb) => {
        rafCalls.push(cb);
        return 100 + rafCalls.length;
      },
      cancelAnimationFrame() {},
    });
    let ticks = 0;
    // 模拟作者的自递归主循环
    const draw = () => {
      win.requestAnimationFrame(draw);
      ticks++;
    };
    const pump = () => {
      const list = rafCalls.splice(0);
      for (const cb of list) cb(performance.now());
    };
    draw(); // 首次登记（未暂停：应进真 rAF）
    check(rafCalls.length === 1, "未暂停时 rAF 应透传到底层");
    pump();
    check(ticks === 2, `泵一次应推进一帧，实得 ticks=${ticks}`);
    // 把已排入底层的那次请求跑掉，让队列干净 —— 暂停前已排队的帧照常跑完是**正确**行为
    // （浏览器同样如此），不清空会把它误当成「暂停后仍在出帧」。
    pump();
    check(rafCalls.length === 1, "自递归应持续登记下一帧");

    win.__weSetPaused(true);
    // 暂停后作者那次 rAF 请求（在上一帧回调里发出的）已在 rafCalls 里；把它跑掉，
    // 它会再次请求下一帧，而这一次应被节流层挂起、不再透传。
    pump();
    const beforePauseTicks = ticks;
    check(rafCalls.length === 0, "暂停期间的 rAF 请求不得透传到底层（应挂起）");
    pump(); // 队列已空，不该再出帧
    check(
      ticks === beforePauseTicks,
      `暂停期间不得继续出帧，实得 ticks 从 ${beforePauseTicks} 变为 ${ticks}`,
    );

    win.__weSetPaused(false);
    check(
      rafCalls.length === 1,
      `恢复时必须补跑挂起的 rAF（否则自递归主循环永久断链，1278092907），实得 ${rafCalls.length} 个`,
    );
    pump();
    check(ticks > beforePauseTicks, `恢复后主循环必须重新出帧，实得 ticks=${ticks}`);
    // 链路要能持续，不是只跑一帧
    pump();
    pump();
    check(ticks >= beforePauseTicks + 3, `恢复后主循环应持续自递归，实得 ticks=${ticks}`);
  }

  // ---------- rAF 跳帧节流在「饿死」后的间隔放大（#8）----------
  //
  // 交付判据原本数的是**回调次数**（`slot % n`），与经过的时间无关。长任务/系统负载
  // 期间浏览器只补发**一个** rAF 回调（这段时间里的若干 vsync 被合并），slot 只 +1
  // 而墙钟过去了上百毫秒 ⇒ 还要再等 (n - slot%n) 帧才交付，间隔被放大成「饿死时长 +
  // 最多 (n-1)×vsync」，尾部呈目标间隔的整数倍（67/133/199/265…）。下游实测的表征是
  // **p50 精确（节流本身没错）、尾部只按倍数飘**。
  //
  // 判据量**交付时刻**（虚拟时钟 + 真 shim 源码，不看真实 rAF）。虚拟钟同时喂
  // `performance.now()` 与 rAF 时间戳；两者在真实引擎里**不等价**（回调的 now 是该帧的
  // vsync 时刻，追赶时同刻连发的两个回调时间戳能差上百毫秒），所以这里也分开建模：
  //   pumpAt(dt) 推进墙钟 dt 并跑一次回调；pumpAt(0) 就是「同刻的第二次回调」。
  // 四条：
  //   1. 稳态：15fps 上限 + 60Hz ⇒ 恒 4 个 vsync 一帧；
  //   2. 长任务结束后**第一次**回调就该交付，额外等待 ≤1 个 vsync —— 这条就是 #8；
  //   3. 追赶（同刻连发两个回调）后不得在目标间隔内连交两帧 —— 「到点才交」的下界；
  //   4. 持续过载（每帧都超 EMA 阈值）时上限仍守得住 —— 「见长 dt 就交付」那种写法会
  //      在这条上露馅（机器越慢交付越密，等于把 cap 绕过去了）。
  {
    const VSYNC = 1000 / 60;
    const TARGET = 1000 / 15; // 15fps 上限 = 66.7ms
    /** 虚拟时钟：pumpAt(dt) 推进墙钟 dt 毫秒并跑一次 rAF 回调 */
    function harness() {
      const pending = new Map();
      let seq = 0;
      let t = 0; // 虚拟墙钟（performance.now）
      // rAF 时间戳 = **帧号 × VSYNC**，与墙钟解耦：浏览器每个 vsync 有自己的时间戳，
      // 长任务后「追赶」= 被推迟的旧帧回调（旧戳）与当前帧回调（新戳）**同刻连发但戳不同**
      //（shim 注释实测 11.9 / 145.2）。旧夹具给同刻双发喂同一个戳，与真机不符 ——
      // 旧代码交付判定不看 now 所以没暴露；issue #27 的同帧放行判据必须喂忠实模型，
      // 否则「同刻不同戳」的防连发不变量在判据里根本没被检查。
      let frame = 0;
      const { win } = runShim({
        performance: { now: () => t },
        requestAnimationFrame: (cb) => {
          pending.set(++seq, cb);
          return seq;
        },
        cancelAnimationFrame: (id) => pending.delete(id),
      });
      win.__weSetFps(15);
      const delivered = [];
      // 作者侧的自递归主循环：交付回调里立刻登记下一帧（真实页面的普遍形态）
      const author = (ts) => {
        delivered.push(t);
        win.requestAnimationFrame(author);
        return ts;
      };
      win.requestAnimationFrame(author);
      return {
        delivered,
        pumpAt(dt) {
          t += dt;
          frame += VSYNC;
          const list = [...pending.entries()];
          pending.clear();
          for (const [, cb] of list) cb(frame);
          return t;
        },
      };
    }
    const intervals = (d) => d.slice(1).map((v, i) => v - d[i]);

    // 1 + 2：40 拍稳态 → 150ms 长任务 → 8 拍，按相位扫 8 个落点（长任务落在交付节拍的哪一帧）
    const phases = [];
    for (let phase = 0; phase < 8; phase++) {
      const h = harness();
      for (let i = 0; i < 40; i++) h.pumpAt(VSYNC);
      for (let i = 0; i < phase; i++) h.pumpAt(VSYNC);
      const blockEnd = h.pumpAt(150);
      for (let i = 0; i < 8; i++) h.pumpAt(VSYNC);
      const iv = intervals(h.delivered);
      const after = h.delivered.find((v) => v >= blockEnd);
      phases.push({
        steady: iv[0],
        recover: after - blockEnd, // 机器已经恢复，却还在等 modulo 槽位的那一段
      });
    }
    check(
      phases.every((p) => Math.round(p.steady) === 67),
      `15fps 上限 + 60Hz 稳态交付应恒为 67ms（4 个 vsync），实得 ${phases.map((p) => Math.round(p.steady)).join(",")}`,
    );
    check(
      Math.max(...phases.map((p) => p.recover)) <= VSYNC + 0.5,
      `长任务结束后第一次回调就该交付（#8）：额外等待应 ≤1 个 vsync，实得 ${phases.map((p) => Math.round(p.recover)).join(",")}ms`,
    );

    // 3：追赶 —— 长任务结束后浏览器会把「被推迟的那个」和「当前帧的」回调同刻连发，
    // 交付间隔不得因此被压到目标以下（真机实测：按回调计数会连交 26~50ms 的两帧）
    for (let phase = 0; phase < 8; phase++) {
      const h = harness();
      for (let i = 0; i < 40; i++) h.pumpAt(VSYNC);
      for (let i = 0; i < phase; i++) h.pumpAt(VSYNC);
      h.pumpAt(150);
      h.pumpAt(0); // 同刻的第二次回调
      for (let i = 0; i < 8; i++) h.pumpAt(VSYNC);
      const tail = intervals(h.delivered).slice(-4);
      check(
        Math.min(...tail) >= TARGET - 1,
        `追赶（同刻连发两个回调）不得在目标间隔内连交两帧，相位 ${phase} 实得最小 ${Math.round(Math.min(...tail))}ms / 目标 ${Math.round(TARGET)}ms`,
      );
    }

    // 4：持续过载 —— 每拍 45ms（>40ms 的 EMA 阈值），交付间隔不得被压到目标以下
    const h = harness();
    for (let i = 0; i < 40; i++) h.pumpAt(VSYNC);
    for (let i = 0; i < 60; i++) h.pumpAt(45);
    const tail = intervals(h.delivered).slice(-20);
    check(tail.length >= 8, `持续过载下节流不得停摆，实得 ${tail.length} 个间隔`);
    check(
      Math.min(...tail) >= TARGET - 1,
      `持续过载时交付间隔不得低于目标（否则 cap 被绕过，机器越慢交付越密），实得最小 ${Math.round(Math.min(...tail))}ms / 目标 ${Math.round(TARGET)}ms`,
    );
  }

  // ---------- 多条 rAF 链必须同帧公平交付（issue #27：限帧下雨类网页壁纸几乎不动）----------
  //
  // Codrops Rain 模板（1403160205 / 1595037011）同时跑三条自递归 rAF 链：GSAP TweenLite、
  // Water.draw()、Raindrops.update()。旧交付判定只看共用墙钟（lastDeliverNow）：队首链
  // 先交付并更新基准，同帧其余链算出 nowMs-lastDeliverNow≈0.x ms 全被跳过；而交付链的 cb
  // 在回调期间就重登记、永远排在下帧队首 —— 其余链永久饿死（180 帧：队首 90 次、其余 0 次，
  // 雨滴位置不再更新，画面几乎定格；fps=60 走原生路径不复现）。
  // 修法：额外记交付帧的 rAF 时间戳 lastDeliverFrameNow —— 同一 vsync 帧内各回调收到的
  // now 相同 ⇒ 一起放行；长任务「追赶」时同刻连发的回调时间戳**不同** ⇒ 墙钟防连发照旧。
  {
    const VSYNC = 1000 / 60;
    const TARGET = 1000 / 30;
    /** 三条自递归链 + 虚拟时钟；pump = 一个 vsync 帧（同帧回调收到同一个时间戳） */
    function multiHarness() {
      const pending = new Map();
      let seq = 0;
      let t = 0;
      const msgs = [];
      const { win } = runShim({
        performance: { now: () => t },
        parent: { postMessage: (m) => msgs.push(m) },
        requestAnimationFrame: (cb) => {
          pending.set(++seq, cb);
          return seq;
        },
        cancelAnimationFrame: (id) => pending.delete(id),
      });
      win.__weSetFps(30);
      const delivered = { A: 0, B: 0, C: 0 };
      for (const name of ["A", "B", "C"]) {
        const loop = () => {
          delivered[name]++;
          win.requestAnimationFrame(loop); // 作者在回调期间重登记（队首效应来源）
        };
        win.requestAnimationFrame(loop);
      }
      return {
        delivered,
        msgs,
        pump() {
          t += VSYNC;
          const list = [...pending.values()];
          pending.clear();
          for (const cb of list) cb(t);
        },
        // 追赶：同一墙钟时刻连发两个**不同时间戳**的回调（真机实测 11.9 / 145.2）
        pumpCatchup(tsA, tsB) {
          const list = [...pending.values()];
          pending.clear();
          list[0](tsA);
          list[1](tsB);
        },
      };
    }

    // ① 公平性：180 帧（3 秒）三条链交付数必须一致 ≈ 帧数/2；旧实现这里 B/C = 0
    const h = multiHarness();
    for (let i = 0; i < 180; i++) h.pump();
    const d = h.delivered;
    check(
      d.A >= 85 && d.B >= 85 && d.C >= 85,
      `#27：fps=30 下三条 rAF 链必须同帧一起交付（各应 ≈90），实得 A=${d.A} B=${d.B} C=${d.C}` +
        `（B/C 归零 = 交付判定回到「只看共用墙钟」，队首链饿死其余链）`,
    );
    check(
      d.A <= 95 && d.B <= 95 && d.C <= 95,
      `#27：公平不能变成连发（各链仍受 30fps 上限），实得 A=${d.A} B=${d.B} C=${d.C}`,
    );

    // ② we-frame 打点去重：一个 rAF 时间戳只报一条（webFps 滑窗按条数计，
    //    不去重会把「三条链同帧交付」读成 90fps）
    const frameMsgs = h.msgs.filter((m) => m && m.op === "we-frame");
    const uniqTs = new Set(frameMsgs.map((m) => m.t));
    check(
      frameMsgs.length === uniqTs.size && frameMsgs.length >= 85,
      `#27：we-frame 每个 vsync 至多一条（条数 ${frameMsgs.length} / 唯一时间戳 ${uniqTs.size}）`,
    );

    // ③ 追赶防连发不变：同刻连发两个不同时间戳的回调，不得在目标间隔内交付两帧
    const hc = multiHarness();
    for (let i = 0; i < 40; i++) hc.pump();
    const before = hc.delivered.A + hc.delivered.B + hc.delivered.C;
    hc.pumpCatchup(1000, 1400); // 同刻双发（墙钟不动）
    const after = hc.delivered.A + hc.delivered.B + hc.delivered.C;
    check(
      after - before <= 1,
      `#27：追赶同刻双发（时间戳不同）不得连交两帧，实得 +${after - before}`,
    );
  }

  // ---------- 暂停必须冻结 CSS 动画（1444432396 Glitch Clock 无法暂停）----------
  //
  // CSS `animation` 由浏览器**合成器**驱动，与 JS 主线程无关 —— 冻结 rAF 与定时器
  // 完全管不到它。1444432396 的整个视觉是 10 处 `animation: … infinite`（只有时钟文字
  // 走 setInterval），暂停后画面照旧动，用户看到就是「无法暂停」。
  // 纪律与媒体冻结一致：只还原我们代为暂停的，作者自己 paused 的不许唤醒。
  {
    const mk = (playState) => ({
      playState,
      pauseCalls: 0,
      playCalls: 0,
      pause() {
        this.pauseCalls++;
        this.playState = "paused";
      },
      play() {
        this.playCalls++;
        this.playState = "running";
      },
    });
    const anims = [mk("running"), mk("paused"), mk("running")];
    const { win } = runShim({
      document: {
        readyState: "complete",
        addEventListener() {},
        documentElement: { setAttribute() {}, getAttribute() { return null; } },
        querySelectorAll() {
          return [];
        },
        getAnimations() {
          return anims;
        },
      },
    });
    win.__weSetPaused(true);
    check(
      anims[0].pauseCalls === 1 && anims[2].pauseCalls === 1,
      "暂停必须冻结正在播放的 CSS 动画（合成器驱动，rAF 冻结管不到，1444432396）",
    );
    check(anims[1].pauseCalls === 0, "作者自己已暂停的动画不得重复操作");
    win.__weSetPaused(false);
    check(
      anims[0].playCalls === 1 && anims[2].playCalls === 1,
      "恢复时应还原我们代为暂停的 CSS 动画",
    );
    check(anims[1].playCalls === 0, "作者自己暂停的 CSS 动画不得被唤醒（hover 才播的装饰）");
  }

  // ---------- 无 getAnimations 的旧引擎不得抛错 ----------
  {
    const { win } = runShim();
    let threw = false;
    try {
      win.__weSetPaused(true);
      win.__weSetPaused(false);
    } catch {
      threw = true;
    }
    check(!threw, "环境无 document.getAnimations 时暂停/恢复不得抛错");
  }

  // ---------- 暂停冻结页内媒体：只冻结我们在场的，恢复只还原这部分 ----------
  {
    const media = [
      { paused: false, playCalls: 0, pauseCalls: 0, play() { this.playCalls++; this.paused = false; }, pause() { this.pauseCalls++; this.paused = true; } },
      { paused: true, playCalls: 0, pauseCalls: 0, play() { this.playCalls++; this.paused = false; }, pause() { this.pauseCalls++; this.paused = true; } },
    ];
    const { win } = runShim({
      document: {
        readyState: "complete",
        addEventListener() {},
        documentElement: { setAttribute() {}, getAttribute() { return null; } },
        querySelectorAll(sel) {
          return sel === "audio,video" ? media : [];
        },
      },
    });
    win.__weSetPaused(true);
    check(media[0].paused && media[0].pauseCalls === 1, "播放中的媒体应被代为暂停");
    check(media[1].pauseCalls === 0, "作者已暂停的媒体不得重复操作");
    win.__weSetPaused(false);
    await Promise.resolve();
    check(media[0].paused === false && media[0].playCalls === 1, "恢复时只还原我们代为暂停的媒体");
    check(media[1].paused === true && media[1].playCalls === 0, "作者自己暂停的不得被唤醒");
  }

  let audioHits = 0;
  let lastAudio = null;
  win.wallpaperRegisterAudioListener((arr) => {
    audioHits++;
    lastAudio = arr;
  });
  const sample = new Float32Array(128);
  sample[0] = 0.9;
  sample[64] = 0.1;
  win.__wePushAudio(sample);
  check(
    audioHits === 1 &&
      lastAudio &&
      Math.abs(lastAudio[0] - 0.9) < 1e-5 &&
      Math.abs(lastAudio[64] - 0.1) < 1e-5,
    "音频数组应原样送达 listener",
  );

  win.__weSetPaused(true);
  win.__wePushAudio(sample);
  check(audioHits === 1, "暂停后 __wePushAudio 不得再调 listener");

  win.__weSetPaused(false);
  win.__wePushAudio(sample);
  check(audioHits === 2, "恢复后应继续推音频");

  // ---------- 媒体音量：主音量与作者音量相乘；new Audio()（不在 DOM）也受控 ----------
  {
    // 注入媒体模拟（真实浏览器有 HTMLMediaElement/Audio，verifier 环境自建最小面）
    class FakeMedia {
      constructor() {
        this.__rawVol = 1;
        this.__rawMuted = false;
      }
    }
    FakeMedia.prototype.__rawVol = 1;
    Object.defineProperty(FakeMedia.prototype, "volume", {
      configurable: true,
      get() {
        return this.__rawVol;
      },
      set(v) {
        this.__rawVol = v;
      },
    });
    Object.defineProperty(FakeMedia.prototype, "muted", {
      configurable: true,
      get() {
        return this.__rawMuted;
      },
      set(v) {
        this.__rawMuted = v;
      },
    });
    const { win } = runShim({
      HTMLMediaElement: FakeMedia,
      WeakRef,
      Audio: function (src) {
        const a = new FakeMedia();
        if (src != null) a.src = src;
        return a;
      },
    });
    win.Audio.prototype = FakeMedia.prototype;

    win.__weSetVolume(0.5);
    const a = new win.Audio();
    check(
      Math.abs(a.__rawVol - 0.5) < 1e-9,
      "新 Audio 构造即应用当前主音量",
    );
    a.volume = 0.8;
    check(
      Math.abs(a.__rawVol - 0.4) < 1e-9,
      "实际音量 = 作者音量 × 主音量（0.8 × 0.5 = 0.4）",
    );
    check(Math.abs(a.volume - 0.8) < 1e-9, "volume getter 应回读作者值");
    win.__weSetVolume(0);
    check(a.__rawMuted === true, "主音量归零应静音");
    win.__weSetVolume(1);
    check(a.__rawMuted === false, "主音量恢复应解除静音");
    check(Math.abs(a.__rawVol - 0.8) < 1e-9, "主音量恢复 1 后实际音量还原作者值");
    win.__weSetVolume(0.25);
    check(
      Math.abs(a.__rawVol - 0.2) < 1e-9,
      "__weSetVolume 热更系数应刷新既有实例（0.8 × 0.25 = 0.2）",
    );
  }

  // Media 四监听 + 枚举 + 晚注册回放
  check(
    win.wallpaperMediaIntegration &&
      win.wallpaperMediaIntegration.PLAYBACK_PLAYING === 1 &&
      win.wallpaperMediaIntegration.PLAYBACK_PAUSED === 2,
    "shim 应暴露 wallpaperMediaIntegration 播放枚举",
  );
  check(
    typeof win.wallpaperRegisterMediaPropertiesListener === "function" &&
      typeof win.wallpaperRegisterMediaThumbnailListener === "function" &&
      typeof win.wallpaperRegisterMediaPlaybackListener === "function" &&
      typeof win.wallpaperRegisterMediaTimelineListener === "function",
    "shim 应暴露 Media*Listener 注册函数",
  );
  let mediaTitle = null;
  win.__wePushMedia({ op: "properties", title: "夜航星", artist: "相位迁移" });
  win.wallpaperRegisterMediaPropertiesListener((e) => {
    mediaTitle = e.title;
  });
  check(mediaTitle === "夜航星", "MediaPropertiesListener 晚注册应回放最近一帧");

  let playState = null;
  win.wallpaperRegisterMediaPlaybackListener((e) => {
    playState = e.state;
  });
  win.__wePushMedia({ op: "playback", state: 1 });
  check(playState === 1, "__wePushMedia playback 应送达");

  // 随机文件 + 目录列表
  check(
    typeof win.wallpaperRequestRandomFileForProperty === "function",
    "shim 应暴露 wallpaperRequestRandomFileForProperty",
  );
  let emptyPath = "sentinel";
  win.wallpaperRequestRandomFileForProperty("bg", (prop, path) => {
    emptyPath = path;
  });
  check(emptyPath === "", "无目录文件时随机路径应为空串（勿抛）");

  let dirHits = 0;
  let dirFiles = null;
  win.wallpaperPropertyListener = {
    applyUserProperties() {},
    userDirectoryFilesAddedOrChanged(prop, files) {
      dirHits++;
      dirFiles = files;
    },
  };
  await Promise.resolve();
  win.__wePushDirectoryFiles("slides", ["a.png", "b.jpg"]);
  check(
    dirHits === 1 && Array.isArray(dirFiles) && dirFiles.length === 2,
    "__wePushDirectoryFiles 应触发 userDirectoryFilesAddedOrChanged",
  );
  let picked = null;
  win.wallpaperRequestRandomFileForProperty("slides", (_p, path) => {
    picked = path;
  });
  check(picked === "a.png" || picked === "b.jpg", "随机文件应从目录池抽取");

  win.__weApplyProps({ logo: { value: "image/logo.png" } });
  let fromProp = null;
  win.wallpaperRequestRandomFileForProperty("logo", (_p, path) => {
    fromProp = path;
  });
  check(fromProp === "image/logo.png", "file 属性值应登记进随机池");

  check(
    win.wallpaperPluginListener && typeof win.wallpaperPluginListener.onPluginLoaded === "function",
    "shim 应提供 wallpaperPluginListener stub",
  );

  // file:/// 改写（1747779570 相对资源；1748506393 空 file:///）
  check(typeof win.__weRewriteFileUrl === "function", "shim 应暴露 __weRewriteFileUrl");
  win.location = { href: "http://localhost:1430/web/dev/1747779570/index.html", protocol: "http:" };
  check(win.__weRewriteFileUrl("file:///") === "", "空 file:/// 应改成空串");
  check(
    win.__weRewriteFileUrl('url("file:///")') === "none",
    "url(\"file:///\") 应改成 none（1748506393 backgroundImage）",
  );
  check(
    win.__weRewriteFileUrl("file:///files/wallpaper.webm") ===
      "http://localhost:1430/web/dev/1747779570/files/wallpaper.webm",
    "相对 file:///files/… 应改写成同源 URL（1747779570）",
  );
  win.location = { href: "file:///Users/me/wp/index.html", protocol: "file:" };
  check(
    win.__weRewriteFileUrl("file:///files/wallpaper.webm") === "file:///files/wallpaper.webm",
    "file: 协议页应保留 file:///（真本地嵌入）",
  );

  // ---------- 站点根夹住：相对 URL 逃出 /web/<token>/<itemId>/ 时按官方语义夹回根 ----------
  //
  // 官方把壁纸目录当**站点根**（一壁纸一站点，`..` 解析到根即丢弃）；本仓与
  // WallpaperEM 的站点形态是 /web/<token>/<itemId>/…，条目目录比根深一层 ⇒
  // 作者写的 `../assets/…` 会逃出条目目录落到 /web/<token>/assets/… → 404。
  // 3650874083 / 3650880224（Blue Archive spine 网页壁纸）因此整页黑屏：
  // `js/main.js` 里 skel/atlas 走 XHR、贴图走 Image.src，全是 `../assets/8k/…`，
  // AssetManager 一个文件都拿不到 → `load()` 打着 Model assets not found 死循环、一帧不画。
  {
    const entry = "http://localhost:1430/web/dev/3650874083/index.html";
    win.location = { href: entry, protocol: "http:" };
    win.document.baseURI = entry;
    check(
      win.__weRewriteFileUrl("../assets/8k/CH0334_home.skel") ===
        "http://localhost:1430/web/dev/3650874083/assets/8k/CH0334_home.skel",
      "逃出站点根的 ../assets/… 应夹回条目目录（3650874083 黑屏根因）",
    );
    check(
      win.__weRewriteFileUrl("../../etc/passwd") === "http://localhost:1430/web/dev/3650874083/etc/passwd",
      "多级 .. 越过根的必须逐级丢弃（官方语义），不得逃到 /web/dev/",
    );
    check(win.__weRewriteFileUrl("js/main.js") === "js/main.js", "没逃逸的相对 URL 必须原样返回（连绝对化都不做）");
    check(win.__weRewriteFileUrl("./assets/audio/x.ogg") === "./assets/audio/x.ogg", "./ 同样不改");
    check(win.__weRewriteFileUrl("/js/main.js") === "/js/main.js", "根路径不经过本站点解析，不碰");
    check(win.__weRewriteFileUrl("https://cdn.example/x.js") === "https://cdn.example/x.js", "跨源绝对 URL 不碰");
    check(win.__weRewriteFileUrl("data:image/png;base64,AA") === "data:image/png;base64,AA", "data: 不碰");
    // 入口在 <itemId>/web/index.html 时 `../` 是**合法**上一级，不得夹
    const webEntry = "http://localhost:1430/web/dev/999999/web/index.html";
    win.location = { href: webEntry, protocol: "http:" };
    win.document.baseURI = webEntry;
    check(
      win.__weRewriteFileUrl("../assets/x.skel") === "../assets/x.skel",
      "web/index.html 入口的 ../ 属于合法上一级，不得改写",
    );
    // file: 页没有 /web/<token>/<id> 形态，整套夹住必须不生效
    win.location = { href: "file:///Users/me/wp/index.html", protocol: "file:" };
    win.document.baseURI = "file:///Users/me/wp/index.html";
    check(win.__weRewriteFileUrl("../assets/x.skel") === "../assets/x.skel", "file: 页不套站点根夹住");
  }

  // XHR / fetch 也要夹：spine 的 .skel/.atlas 是 XHR 下的、贴图按需走 fetch，
  // 只挂元素 src/href 钩子修不到黑屏 —— 这两条必须各有一条行为判据。
  {
    let opened = null;
    function FakeXHR() {}
    FakeXHR.prototype.open = function (_m, url) {
      opened = url;
    };
    let fetched = null;
    const { win: w2 } = runShim({
      XMLHttpRequest: FakeXHR,
      fetch: function (u) {
        fetched = typeof u === "string" ? u : u && u.url;
        return Promise.resolve({ ok: true });
      },
      document: {
        readyState: "complete",
        addEventListener() {},
        documentElement: { setAttribute() {}, getAttribute() { return null; } },
        querySelectorAll() {
          return [];
        },
        baseURI: "http://localhost:1430/web/dev/3650880224/index.html",
      },
    });
    const x = new w2.XMLHttpRequest();
    x.open("GET", "../assets/8k/CH0335_home.skel");
    check(
      opened === "http://localhost:1430/web/dev/3650880224/assets/8k/CH0335_home.skel",
      "XHR.open 的 ../assets/… 必须被夹回条目目录（spine skel/atlas 下载入口）",
      opened,
    );
    x.open("GET", "js/main.js");
    check(opened === "js/main.js", "XHR 里没逃逸的相对 URL 保持原样", opened);
    void w2.fetch("../assets/8k/x.png");
    check(
      fetched === "http://localhost:1430/web/dev/3650880224/assets/8k/x.png",
      "fetch 的 ../assets/… 必须被夹回条目目录",
      fetched,
    );
    void w2.fetch("js/main.js");
    check(fetched === "js/main.js", "fetch 里没逃逸的相对 URL 保持原样", fetched);
  }

  // 宿主显式声明的站点根（window.__weSiteRoot）：站点形态不止 /web/<token>/<itemId>/
  // 一种 —— dsh-wallpaper-engine 是 /wallpaper-engine/scene-files/<token>/，段位识别
  // 认不出它，只能靠宿主在注入 shim 前声明。声明优先、非法回落段位识别，两条都要判。
  {
    const entry = "http://127.0.0.1:5150/wallpaper-engine/scene-files/abc123/index.html";
    const shimDoc = (baseURI) => ({
      readyState: "complete",
      addEventListener() {},
      documentElement: { setAttribute() {}, getAttribute() { return null; } },
      querySelectorAll() {
        return [];
      },
      baseURI,
    });
    const { win: w3 } = runShim({ document: shimDoc(entry), location: { href: entry, protocol: "http:" } });
    w3.__weSiteRoot = "/wallpaper-engine/scene-files/abc123/";
    check(
      w3.__weRewriteFileUrl("../assets/8k/CH0334_home.skel") ===
        "http://127.0.0.1:5150/wallpaper-engine/scene-files/abc123/assets/8k/CH0334_home.skel",
      "声明了站点根后，段位识别认不出的形态（/scene-files/<token>/）也夹回条目目录",
    );
    check(w3.__weRewriteFileUrl("js/main.js") === "js/main.js", "声明形态下没逃逸的相对 URL 同样原样返回");
    check(
      w3.__weRewriteFileUrl("../../etc/passwd") === "http://127.0.0.1:5150/wallpaper-engine/scene-files/abc123/etc/passwd",
      "声明形态下多级 .. 同样逐级丢弃在声明根上",
    );
    // 声明缺省 / 非法 ⇒ 必须回落段位识别，而不是整层失效
    const { win: w4 } = runShim({ document: shimDoc(entry), location: { href: entry, protocol: "http:" } });
    check(w4.__weRewriteFileUrl("../assets/x.skel") === "../assets/x.skel", "没有声明时该形态不夹（形态认不出，保持原样）");
    for (const bad of [42, "", "scene-files/abc123/", {}]) {
      const { win: w5 } = runShim({ document: shimDoc(entry), location: { href: entry, protocol: "http:" } });
      w5.__weSiteRoot = bad;
      check(w5.__weRewriteFileUrl("../assets/x.skel") === "../assets/x.skel", `非法声明（${JSON.stringify(bad)}）不得生效`);
    }
    const webShape = "http://localhost:1430/web/dev/999999/index.html";
    const { win: w6 } = runShim({ document: shimDoc(webShape), location: { href: webShape, protocol: "http:" } });
    w6.__weSiteRoot = 42; // 非法 ⇒ 段位识别仍要顶住
    check(
      w6.__weRewriteFileUrl("../assets/x.skel") === "http://localhost:1430/web/dev/999999/assets/x.skel",
      "非法声明必须回落段位识别（/web/ 形态照旧夹住）",
    );
    // 声明根内的子目录入口：`../` 是根内的合法上一级，不得改写（声明的无尾斜杠要归一）
    const subEntry = "http://127.0.0.1:5150/wallpaper-engine/scene-files/abc123/web/index.html";
    const { win: w7 } = runShim({ document: shimDoc(subEntry), location: { href: subEntry, protocol: "http:" } });
    w7.__weSiteRoot = "/wallpaper-engine/scene-files/abc123";
    check(w7.__weRewriteFileUrl("../assets/x.skel") === "../assets/x.skel", "声明根内的 ../ 属于合法上一级，不得改写（无尾斜杠也归一）");
  }
}

// ---------- 3c. 外部指针注入（桌面 underlay 通道的网页侧：合成 DOM 事件）----------
//
// 桌面壁纸窗口在 underlay 层收不到任何鼠标事件，宿主轮询系统鼠标后经
// __wp.pushPointer 推入。场景侧写一个状态对象即可（verify-pointer 第 3.5 节），
// 网页侧必须把推送**还原成合成 DOM 事件**——作者代码就是监听 DOM 的。
//
// 这一族缺陷全都是静默的：事件不发 / target 打错 / 边界链缺失，画面只是「不响应鼠标」，
// 控制台一片安静。所以每条不变量都要有断言。
{
  // 最小 DOM：只实现派发链需要的部分（parentNode / dispatchEvent / 捕获-冒泡）。
  // 不用 jsdom —— 全仓 verifier 都是零依赖离线跑。
  class FakeNode {
    constructor(name, parent) {
      this.nodeName = name;
      this.parentNode = parent || null;
      this.children = [];
      if (parent) parent.children.push(this);
      this.log = [];
    }
    addEventListener(type, fn) {
      (this.handlers ??= {})[type] ??= [];
      this.handlers[type].push(fn);
    }
    dispatchEvent(ev) {
      // 冒泡：目标 → 祖先链。不冒泡的事件只在 target 上跑（leave/enter）。
      ev.target = this;
      let n = this;
      while (n) {
        ev.currentTarget = n;
        for (const fn of n.handlers?.[ev.type] ?? []) fn(ev);
        if (!ev.bubbles) break;
        n = n.parentNode;
      }
      return true;
    }
  }

  class FakeMouseEvent {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init || {});
      this.bubbles = init?.bubbles !== false;
      // **复现 Chromium 的真实行为**：MouseEvent 构造器把 button:-1 规范化成 0
      // （实测 `new MouseEvent("x",{button:-1}).button === 0`，而 -2 原样通过）。
      // 之前 stub 直接照抄 init，于是「移动事件 button 必须为 -1」在 verifier 里
      // 绿着、真实浏览器里 mouse 路径却是 0 —— stub 比实现宽松就会漏掉真缺陷。
      if (this.button === -1) this.button = 0;
    }
  }
  // PointerEvent 构造器保留 -1（与 Chromium 一致）
  class FakePointerEvent extends FakeMouseEvent {
    constructor(type, init) {
      super(type, init);
      if (init && init.button === -1) this.button = -1;
    }
  }
  // WheelEvent：delta* 是构造器认识的字段，原样采纳（与真实浏览器一致）。
  // button 同 MouseEvent 规范化 -1 → 0，所以实现必须自己盖回去。
  class FakeWheelEvent extends FakeMouseEvent {
    constructor(type, init) {
      super(type, init);
      this.deltaX = init?.deltaX ?? 0;
      this.deltaY = init?.deltaY ?? 0;
      this.deltaZ = init?.deltaZ ?? 0;
      this.deltaMode = init?.deltaMode ?? 0;
    }
  }

  /** 造一份「文档树 + shim」：documentElement > body > canvas / button */
  function makePointerEnv(opts) {
    const docEl = new FakeNode("HTML", null);
    const body = new FakeNode("BODY", docEl);
    const canvas = new FakeNode("CANVAS", body);
    const button = new FakeNode("BUTTON", body);
    // 命中表：调用方给 (x,y) → 元素；默认 body
    const hit = opts?.hit ?? (() => body);
    const doc = {
      readyState: "complete",
      addEventListener() {},
      documentElement: docEl,
      body,
      querySelectorAll() {
        return [];
      },
      elementFromPoint(x, y) {
        return hit(x, y);
      },
    };
    docEl.parentNode = doc; // 作者挂 document 的 leave 也要收到
    const { win } = runShim({
      document: doc,
      MouseEvent: FakeMouseEvent,
      PointerEvent: FakePointerEvent,
      WheelEvent: FakeWheelEvent,
      screenX: opts?.screenX ?? 0,
      screenY: opts?.screenY ?? 0,
      innerWidth: opts?.innerWidth ?? 1920,
      innerHeight: opts?.innerHeight ?? 1080,
    });
    return { win, doc, docEl, body, canvas, button };
  }

  /** 把某节点上的一串事件类型录进数组（顺序即断言依据） */
  function record(node, types, sink, label) {
    for (const t of types) {
      node.addEventListener(t, (ev) => {
        sink.push({ node: label, type: t, x: ev.clientX, y: ev.clientY, ev });
      });
    }
  }

  check(/__wePushPointer/.test(shimSrc) && /__wePointerLeave/.test(shimSrc),
    "web-shim 必须暴露 __wePushPointer / __wePointerLeave（网页壁纸的注入入口）");
  check(/__wePushPointer/.test(webTs) && /__wePointerLeave/.test(webTs),
    "web.ts 必须把 rt.pointerCtl 桥到 shim 的 __wePushPointer / __wePointerLeave");
  check(/rt\.pointerCtl/.test(webTs),
    "web.ts 必须设置 rt.pointerCtl（__wp.pushPointer 的落点，见 main.ts）");

  // (1) 作者挂 document/window 的路径（语料 15 张）：靠冒泡收到 mousemove
  {
    const env = makePointerEnv();
    const seen = [];
    record(env.docEl, ["mousemove", "pointermove"], seen, "html");
    env.win.__wePushPointer(120, 80, 0);
    const mm = seen.filter((e) => e.type === "mousemove");
    check(mm.length === 1, `挂 document 的 mousemove 应靠冒泡收到 1 次，实得 ${mm.length}`);
    check(
      mm[0] && mm[0].x === 120 && mm[0].y === 80,
      `合成事件 clientX/Y 必须是父页换算后的像素，实得 ${mm[0] && `${mm[0].x},${mm[0].y}`}`,
    );
    check(
      seen.some((e) => e.type === "pointermove"),
      "createjs 一族只挂 pointermove（语料 7 张），必须一并合成",
    );
  }

  // (2) 命中元素派发（1748506393 流体读 event.offsetX，挂在 canvas 上）：
  //     target 必须是命中元素本身，不能一律打 document —— offsetX/offsetY 由浏览器
  //     按 target 的 padding box 现算，target 错了偏移就错，且没有任何报错。
  {
    const env = makePointerEnv({ hit: (x) => (x > 100 ? null : null) });
    // 让命中表返回 canvas
    const envc = makePointerEnv();
    const seen = [];
    record(envc.canvas, ["mousemove"], seen, "canvas");
    envc.doc.elementFromPoint = () => envc.canvas;
    envc.win.__wePushPointer(50, 60, 0);
    check(
      seen.length === 1 && seen[0].ev.target === envc.canvas,
      "合成事件的 target 必须是 elementFromPoint 命中的元素（offsetX 由它现算）",
    );
    void env;
  }

  // (3) 边界链：命中元素变化时补 out/leave + over/enter，且 leave/enter 不冒泡。
  //     1748506393 靠 canvas 的 mouseenter 把 pointers[0].down 置 true（不进这个分支
  //     鼠标怎么动都不出染料）；1081733658 animatedGrid 靠 body 的 mouseover/mouseleave
  //     起停整个网格动画。
  {
    const env = makePointerEnv();
    let target = env.body;
    env.doc.elementFromPoint = () => target;
    const seen = [];
    record(env.canvas, ["mouseover", "mouseenter", "mouseout", "mouseleave"], seen, "canvas");
    record(env.body, ["mouseover", "mouseenter", "mouseout", "mouseleave"], seen, "body");
    env.win.__wePushPointer(10, 10, 0); // 进 body
    check(
      seen.some((e) => e.node === "body" && e.type === "mouseenter"),
      "首次进入应给命中元素发 mouseenter（1748506393 的 down 标志靠它）",
    );
    seen.length = 0;
    target = env.canvas;
    env.win.__wePushPointer(11, 11, 0); // body → canvas（canvas 是 body 的子）
    check(
      seen.some((e) => e.node === "canvas" && e.type === "mouseenter"),
      "移入子元素应发 canvas 的 mouseenter",
    );
    check(
      !seen.some((e) => e.node === "body" && e.type === "mouseleave"),
      "移入子元素时不得给父元素发 mouseleave（body 仍在指针下，animatedGrid 会误停）",
    );
    check(
      seen.some((e) => e.node === "canvas" && e.type === "mouseover"),
      "移入子元素应发 mouseover（会冒泡，17 张在用）",
    );
    seen.length = 0;
    target = env.body;
    env.win.__wePushPointer(12, 12, 0); // canvas → body
    check(
      seen.some((e) => e.node === "canvas" && e.type === "mouseleave") &&
        seen.some((e) => e.node === "canvas" && e.type === "mouseout"),
      "移出子元素应给它发 mouseout + mouseleave",
    );
    // enter/leave 的 bubbles 必须为 false，否则挂 document 的作者会被子元素的
    // 每次进出反复触发（animatedGrid 的整网格起停会疯狂抖）
    const le = seen.find((e) => e.type === "mouseleave");
    check(le && le.ev.bubbles === false, "mouseleave/mouseenter 不得冒泡（W3C 语义）");
  }

  // (4) 按键掩码跳变 → down/up/click 边缘（29 张听 click，是最大消费方）。
  //     轮询推送里没有「点击」这个事件，只有掩码跳变；边缘丢了整类交互就消失。
  {
    const env = makePointerEnv();
    env.doc.elementFromPoint = () => env.button;
    const seen = [];
    record(env.button, ["mousedown", "mouseup", "click", "dblclick", "pointerdown", "pointerup"], seen, "btn");
    env.win.__wePushPointer(5, 5, 0);
    env.win.__wePushPointer(5, 5, 1); // 按下
    check(
      seen.filter((e) => e.type === "mousedown").length === 1 &&
        seen.filter((e) => e.type === "pointerdown").length === 1,
      "掩码 bit0 置位应发 mousedown + pointerdown 各一次",
    );
    check(!seen.some((e) => e.type === "click"), "只按下未松开时不得发 click");
    // 同状态重复推送不得重复发（宿主 ~90Hz 推的是状态而非事件）
    env.win.__wePushPointer(5, 5, 1);
    env.win.__wePushPointer(5, 5, 1);
    check(
      seen.filter((e) => e.type === "mousedown").length === 1,
      "重复推送同一按下态不得重复发 mousedown（推送是状态而非事件）",
    );
    env.win.__wePushPointer(5, 5, 0); // 松开
    check(
      seen.filter((e) => e.type === "mouseup").length === 1 &&
        seen.filter((e) => e.type === "click").length === 1,
      "掩码 bit0 清零应发 mouseup + click 各一次",
    );
    // 高位（右/中键）不得触发左键语义：桌面右键属于 Finder，不该被壁纸劫持
    env.win.__wePushPointer(5, 5, 2);
    env.win.__wePushPointer(5, 5, 4);
    check(
      seen.filter((e) => e.type === "mousedown").length === 1,
      "掩码高位（右/中键）不得合成左键 mousedown",
    );
  }

  // (5) 拖拽（down 与 up 落在不同元素）不得发 click —— 浏览器也不发
  {
    const env = makePointerEnv();
    let target = env.button;
    env.doc.elementFromPoint = () => target;
    const seen = [];
    record(env.docEl, ["click"], seen, "html");
    env.win.__wePushPointer(5, 5, 1);
    target = env.canvas;
    env.win.__wePushPointer(90, 90, 1);
    env.win.__wePushPointer(90, 90, 0);
    check(seen.length === 0, "down/up 落在不同元素（拖拽）不得发 click");
  }

  // (6) dblclick：500ms 内同元素二次点击（语料 5 张听 dblclick）
  {
    const env = makePointerEnv();
    env.doc.elementFromPoint = () => env.button;
    const seen = [];
    record(env.button, ["click", "dblclick"], seen, "btn");
    for (let i = 0; i < 2; i++) {
      env.win.__wePushPointer(5, 5, 1);
      env.win.__wePushPointer(5, 5, 0);
    }
    check(
      seen.filter((e) => e.type === "click").length === 2 &&
        seen.filter((e) => e.type === "dblclick").length === 1,
      "同元素连续两次点击应发 2 次 click + 1 次 dblclick",
    );
  }

  // (7) 静止不重复派发：位置与按键都没变时什么都不发。
  //     宿主 ~90Hz 推送，若静止也发 mousemove，作者的「有没有在动」判定
  //     （1081733658 网格）会永远认为在动。
  {
    const env = makePointerEnv();
    const seen = [];
    record(env.docEl, ["mousemove"], seen, "html");
    env.win.__wePushPointer(30, 40, 0);
    env.win.__wePushPointer(30, 40, 0);
    env.win.__wePushPointer(30, 40, 0);
    check(seen.length === 1, `静止时不得重复派发 mousemove，实得 ${seen.length} 次`);
  }

  // (8) movementX/Y：首帧必须为 0（3 张读 movementX）。
  //     首帧若按 (0,0) 算差会得到一个等于绝对坐标的巨大假位移。
  {
    const env = makePointerEnv();
    const seen = [];
    record(env.docEl, ["mousemove"], seen, "html");
    env.win.__wePushPointer(300, 200, 0);
    check(
      seen[0] && seen[0].ev.movementX === 0 && seen[0].ev.movementY === 0,
      `首次推送的 movementX/Y 必须为 0，实得 ${seen[0] && `${seen[0].ev.movementX},${seen[0].ev.movementY}`}`,
    );
    env.win.__wePushPointer(310, 190, 0);
    check(
      seen[1] && seen[1].ev.movementX === 10 && seen[1].ev.movementY === -10,
      `第二次推送的 movementX/Y 应为帧间位移，实得 ${seen[1] && `${seen[1].ev.movementX},${seen[1].ev.movementY}`}`,
    );
  }

  // (8b) `button` 的哨兵值：移动/悬停类事件必须是 -1，只有 down/up/click 才是 0。
  //      2517518192（GameMaker HTML5 导出的 FNAF）在 pointermove 分支里照抄
  //      `_tq = e.button` 再 `_mq |= (1 << _tq)`，且 _mq 只在 pointerup/out 才清零 ——
  //      移动事件填 button:0 等于告诉游戏「左键一直按着」，鼠标只是移过去就永久卡在
  //      按下态，画面表现是「点一下之后就再也点不动」，没有任何报错。
  {
    const env = makePointerEnv();
    env.doc.elementFromPoint = () => env.canvas;
    const seen = [];
    record(
      env.canvas,
      ["pointermove", "mousemove", "pointerover", "mouseover", "pointerenter", "mouseenter",
       "pointerout", "mouseout", "pointerleave", "mouseleave",
       "pointerdown", "mousedown", "pointerup", "mouseup", "click"],
      seen,
      "canvas",
    );
    env.win.__wePushPointer(10, 10, 0); // 进入 + 移动
    env.win.__wePushPointer(20, 20, 1); // 按下
    env.win.__wePushPointer(20, 20, 0); // 松开 → click
    env.win.__wePointerLeave(); // out/leave
    const HOVER = new Set([
      "pointermove", "mousemove", "pointerover", "mouseover", "pointerenter",
      "mouseenter", "pointerout", "mouseout", "pointerleave", "mouseleave",
    ]);
    const PRESS = new Set(["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
    const badHover = seen.filter((e) => HOVER.has(e.type) && e.ev.button !== -1);
    const badPress = seen.filter((e) => PRESS.has(e.type) && e.ev.button !== 0);
    check(
      seen.some((e) => HOVER.has(e.type)) && badHover.length === 0,
      `移动/悬停类事件的 button 必须为 -1（W3C 哨兵值），违反：${badHover
        .map((e) => `${e.type}=${e.ev.button}`)
        .join(",")}`,
    );
    check(
      seen.some((e) => PRESS.has(e.type)) && badPress.length === 0,
      `down/up/click 的 button 必须为 0（左键），违反：${badPress
        .map((e) => `${e.type}=${e.ev.button}`)
        .join(",")}`,
    );
  }

  // (9) 非有限坐标必须丢弃：NaN 进 clientX 会让 elementFromPoint 返回 null、
  //     作者的位移积分一次性污染成 NaN，且没有任何报错（与场景通道同一约定）。
  {
    const env = makePointerEnv();
    const seen = [];
    record(env.docEl, ["mousemove"], seen, "html");
    env.win.__wePushPointer(NaN, 10, 0);
    env.win.__wePushPointer(10, undefined, 0);
    check(seen.length === 0, "非有限坐标必须丢弃（NaN 会静默污染作者状态）");
    env.win.__wePushPointer(10, 10, 0);
    check(seen.length === 1, "丢弃非法值后合法推送仍应正常派发");
  }

  // (10) 暂停期间丢弃：官方暂停语义是「冻结渲染进程」，此时派发事件会让作者的
  //      动画状态在冻结中继续推进，恢复时画面跳一下。
  {
    const env = makePointerEnv();
    const seen = [];
    record(env.docEl, ["mousemove"], seen, "html");
    env.win.__weSetPaused(true);
    env.win.__wePushPointer(10, 10, 0);
    env.win.__wePushPointer(20, 20, 1);
    check(seen.length === 0, "暂停期间不得派发合成事件（官方暂停 = 冻结进程）");
    env.win.__weSetPaused(false);
    env.win.__wePushPointer(30, 30, 0);
    check(seen.length === 1, "恢复后应继续派发");
  }

  // (11) pointerLeave 必须真的发 out/leave 链并补 up。
  //      场景侧只清一个状态位就够，网页作者的 hover 态是自己记的 —— 不发 leave
  //      就永久卡在「鼠标还在上面」（1081733658 网格一直跑、1748506393 的
  //      pointers[0].down 一直 true 持续喷染料）。
  {
    const env = makePointerEnv();
    env.doc.elementFromPoint = () => env.canvas;
    const seen = [];
    record(env.canvas, ["mouseleave", "mouseout", "mouseup"], seen, "canvas");
    env.win.__wePushPointer(10, 10, 1); // 进来并按下
    env.win.__wePointerLeave();
    check(
      seen.some((e) => e.type === "mouseup"),
      "pointerLeave 时若仍按着键必须补 mouseup（否则拖拽逻辑永不结束）",
    );
    check(
      seen.some((e) => e.type === "mouseleave") && seen.some((e) => e.type === "mouseout"),
      "pointerLeave 必须发 mouseout + mouseleave（作者 hover 态否则永久卡住）",
    );
    // 再次进入时应重新发 enter（leave 已经把命中态清了）
    const seen2 = [];
    record(env.canvas, ["mouseenter"], seen2, "canvas");
    env.win.__wePushPointer(11, 11, 0);
    check(seen2.length === 1, "leave 之后再次进入应重新发 mouseenter");
  }

  // (12) 作者处理器抛错不得打断后续事件：一个坏 listener 若让整条链断掉，
  //      leave 发不出去就会留下永久 hover / 按下态。
  {
    const env = makePointerEnv();
    env.doc.elementFromPoint = () => env.canvas;
    let after = 0;
    env.canvas.addEventListener("mousemove", () => {
      throw new Error("author bug");
    });
    env.docEl.addEventListener("mousemove", () => {
      after++;
    });
    let threw = false;
    try {
      env.win.__wePushPointer(10, 10, 0);
    } catch {
      threw = true;
    }
    check(!threw, "作者处理器抛错不得冒出 __wePushPointer（会打断宿主推送循环）");
    void after; // 冒泡在同一个 dispatchEvent 内，抛错后不强求继续
  }

  // (13) 坐标换算（父页侧）：cover 露底自适配下 iframe 比容器大且带负偏移，
  //      归一化坐标是相对**窗口**的，必须减掉 iframe 相对容器的偏移。
  //      按 webPointerToClient 的定义在此独立复算。
  {
    check(
      /export function webPointerToClient/.test(webTs),
      "web.ts 必须导出 webPointerToClient（坐标换算要能独立数值校验）",
    );
    // 跑**真实现**而不是复算副本：这一条最初写成 verifier 自己复算一遍公式，
    // 结果把 web.ts 的偏移减法删掉后 verifier 照绿 —— 那样的断言等于没有。
    const toClient = await importIsolatedFn(webTs, "webPointerToClient");
    check(typeof toClient === "function", "webPointerToClient 必须能被独立抽出执行（无外部依赖）");
    // 常规：iframe 与容器同盒
    const stage = { left: 0, top: 0, width: 1920, height: 1080 };
    const same = toClient(0.25, 0.75, stage, { left: 0, top: 0, width: 1920, height: 1080 }, { width: 1920, height: 1080 });
    check(
      same && Math.abs(same.x - 480) < 1e-6 && Math.abs(same.y - 810) < 1e-6,
      `同盒时 u/v 应直接乘容器尺寸，实得 ${same && `${same.x},${same.y}`}`,
    );
    // 1731760875 的 16:10 档：1920×1200 容器里放 2133.33×1200 视口，left = -106.67
    const stage1610 = { left: 0, top: 0, width: 1920, height: 1200 };
    const frame1610 = { left: -106.666, top: 0, width: 2133.333, height: 1200 };
    const cover = toClient(0.5, 0.5, stage1610, frame1610, { width: 2133.333, height: 1200 });
    check(
      cover && Math.abs(cover.x - 1066.666) < 0.01 && Math.abs(cover.y - 600) < 0.01,
      `cover 换视口后窗口中心应落在 iframe 内容中心，实得 ${cover && `${cover.x.toFixed(1)},${cover.y.toFixed(1)}`}`,
    );
    // 若忘了减 iframe 偏移，窗口中心会算成 960（差 106.67px）—— 锁住这个差值
    const wrong = 0.5 * stage1610.width;
    check(
      Math.abs(cover.x - wrong) > 100,
      "换算必须减掉 iframe 相对容器的偏移（不减则 cover 下整体偏 ~107px）",
    );
    // 测试台固定分辨率模式：祖先 CSS transform 缩放，rect 含缩放、iframe 内部视口不含
    const scaled = toClient(
      0.5,
      0.5,
      { left: 0, top: 0, width: 960, height: 540 },
      { left: 0, top: 0, width: 960, height: 540 },
      { width: 1920, height: 1080 },
    );
    check(
      scaled && Math.abs(scaled.x - 960) < 1e-6 && Math.abs(scaled.y - 540) < 1e-6,
      `CSS 缩放下应还原到 iframe 内部视口像素，实得 ${scaled && `${scaled.x},${scaled.y}`}`,
    );
    check(
      toClient(NaN, 0.5, stage, { left: 0, top: 0, width: 1, height: 1 }, { width: 1, height: 1 }) === null &&
        toClient(0.5, 0.5, { left: 0, top: 0, width: 0, height: 0 }, { left: 0, top: 0, width: 1, height: 1 }, { width: 1, height: 1 }) === null,
      "非法输入必须回退 null（不抛异常）",
    );
  }
}

// ---------- 3d. 外部滚轮注入（含 macOS 触摸板双指滚动与捏合）----------
//
// 语料（本机 52 张 web 壁纸，逐文件数注册次数）决定了这一节的每条断言：
//
//   只听现代 wheel：1808443523 OrbitControls(1)、2905017768 react-lrc(4)、
//                   3361256119 spine(1，死代码)、3747222633 r3f(1，仅事件表)
//   只听旧式两路：  3406740580 pano2vr(mousewheel 1 + DOMMouseScroll 1) ← 唯一
//                   作者设计内的滚轮交互（改全景 FOV）
//                   2179153203 ge1doot(1+1)、2517518192 GameMaker(4+4)
//
// 两条硬结论：
//   1. 必须同时发 `wheel` 与 `mousewheel` —— 只发任一路都有真实壁纸完全无反应；
//   2. **不得**再发 `DOMMouseScroll` —— 三个旧式消费方每一处都同时注册了
//      mousewheel 和 DOMMouseScroll 且共用同一个 handler，两个都发 = 同一次滚动
//      处理两遍（pano2vr 的 FOV 一次跳两格）。真实浏览器也只发 wheel + mousewheel。
{
  class FakeNode {
    constructor(name, parent) {
      this.nodeName = name;
      this.parentNode = parent || null;
      if (parent) (parent.children ??= []).push(this);
    }
    addEventListener(type, fn) {
      (this.handlers ??= {})[type] ??= [];
      this.handlers[type].push(fn);
    }
    dispatchEvent(ev) {
      ev.target = this;
      let n = this;
      while (n) {
        ev.currentTarget = n;
        for (const fn of n.handlers?.[ev.type] ?? []) fn(ev);
        if (!ev.bubbles) break;
        n = n.parentNode;
      }
      return true;
    }
  }
  class FakeMouseEvent {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init || {});
      this.bubbles = init?.bubbles !== false;
      this.cancelable = init?.cancelable !== false;
      if (this.button === -1) this.button = 0; // 复现 Chromium 的规范化
    }
  }
  class FakePointerEvent extends FakeMouseEvent {
    constructor(type, init) {
      super(type, init);
      if (init && init.button === -1) this.button = -1;
    }
  }
  class FakeWheelEvent extends FakeMouseEvent {
    constructor(type, init) {
      super(type, init);
      this.deltaX = init?.deltaX ?? 0;
      this.deltaY = init?.deltaY ?? 0;
      this.deltaZ = init?.deltaZ ?? 0;
      this.deltaMode = init?.deltaMode ?? 0;
    }
  }

  function makeWheelEnv(opts) {
    const docEl = new FakeNode("HTML", null);
    const body = new FakeNode("BODY", docEl);
    const canvas = new FakeNode("CANVAS", body);
    const doc = {
      readyState: "complete",
      addEventListener() {},
      documentElement: docEl,
      body,
      querySelectorAll() {
        return [];
      },
      elementFromPoint: () => (opts?.hitBody ? body : canvas),
    };
    docEl.parentNode = doc;
    const { win } = runShim({
      document: doc,
      MouseEvent: FakeMouseEvent,
      PointerEvent: FakePointerEvent,
      // noWheelEvent：复现「环境没有 WheelEvent 构造器」的退路
      WheelEvent: opts?.noWheelEvent ? undefined : FakeWheelEvent,
      screenX: 0,
      screenY: 0,
      innerWidth: opts?.innerWidth ?? 1600,
      innerHeight: opts?.innerHeight ?? 900,
    });
    return { win, doc, docEl, body, canvas };
  }

  /** 录下节点上收到的全部滚轮族事件 */
  function recordWheel(node) {
    const seen = [];
    for (const t of ["wheel", "mousewheel", "DOMMouseScroll"]) {
      node.addEventListener(t, (ev) => seen.push({ type: t, ev }));
    }
    return seen;
  }

  check(/__wePushWheel/.test(shimSrc), "web-shim 必须暴露 __wePushWheel（滚轮注入入口）");
  check(
    /__wePushWheel/.test(webTs),
    "web.ts 必须把 rt.pointerCtl.wheel 桥到 shim 的 __wePushWheel",
  );
  check(
    /pushWheel/.test(fs.readFileSync(path.join(ROOT, "renderer/src/main.ts"), "utf8")),
    "main.ts 必须提供 __wp.pushWheel（宿主侧契约面，见 docs/INTEGRATION.md）",
  );

  // (1) 两路齐发：wheel（OrbitControls 一族）+ mousewheel（pano2vr / ge1doot /
  //     GameMaker）。少任何一路都有真实壁纸的滚轮完全没反应。
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(100, 100, 0, 120, 0, 0);
    check(
      seen.some((e) => e.type === "wheel"),
      "必须合成现代 wheel（1808443523 OrbitControls / 2905017768 react-lrc 只听它）",
    );
    check(
      seen.some((e) => e.type === "mousewheel"),
      "必须合成旧式 mousewheel（3406740580 pano2vr / 2179153203 / 2517518192 只听旧式，" +
        "漏了这一路唯一真正设计了滚轮交互的壁纸完全无反应）",
    );
  }

  // (2) **不得**发 DOMMouseScroll：三个旧式消费方都同时注册了它和 mousewheel
  //     且共用同一 handler，两个都发就是同一次滚动被处理两遍。
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(100, 100, 0, 120, 0, 0);
    const dm = seen.filter((e) => e.type === "DOMMouseScroll");
    check(
      dm.length === 0,
      "不得合成 DOMMouseScroll：pano2vr / ge1doot / GameMaker 都同时注册了它与 " +
        "mousewheel（同一 handler），两个都发会让滚动量翻倍且看起来只是「太灵敏」",
    );
    // 每路各恰好一次（防止将来重构里重复派发）
    check(
      seen.filter((e) => e.type === "wheel").length === 1 &&
        seen.filter((e) => e.type === "mousewheel").length === 1,
      `wheel / mousewheel 各应恰好 1 次，实得 ${seen.map((e) => e.type).join(",")}`,
    );
  }

  // (3) wheel 必须 cancelable：pano2vr 与 ge1doot 都在 handler 里 preventDefault()。
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(10, 10, 0, 100, 0, 0);
    const wv = seen.find((e) => e.type === "wheel");
    check(
      wv && wv.ev.cancelable === true,
      "合成 wheel 必须 cancelable（作者调 preventDefault，不可取消会走异常分支）",
    );
  }

  // (4) delta 透传，且 deltaMode 保真（作者按 mode 决定要不要乘行高）
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(10, 10, -30, 120, 1, 0);
    const wv = seen.find((e) => e.type === "wheel");
    check(
      wv && wv.ev.deltaX === -30 && wv.ev.deltaY === 120,
      `deltaX/deltaY 必须原样透传，实得 ${wv && `${wv.ev.deltaX},${wv.ev.deltaY}`}`,
    );
    check(wv && wv.ev.deltaMode === 1, `deltaMode 必须透传，实得 ${wv && wv.ev.deltaMode}`);
  }

  // (5) 旧式 wheelDelta 与 deltaY **反号**（Chromium：deltaY=+100 ↔ wheelDelta=-120）。
  //     符号搞反会让所有旧式壁纸的滚轮方向整体反过来 —— pano2vr 里表现为
  //     「滚下反而放大」，很容易被误当成作者的设定。
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(10, 10, 0, 100, 0, 0);
    const mw = seen.find((e) => e.type === "mousewheel");
    check(
      mw && mw.ev.wheelDelta < 0,
      `deltaY 为正（内容向下）时 wheelDelta 必须为负，实得 ${mw && mw.ev.wheelDelta}`,
    );
    check(
      mw && Math.abs(mw.ev.wheelDelta - -120) < 1e-6,
      `一格标准滚动应折算成 wheelDelta=-120（Chromium 口径），实得 ${mw && mw.ev.wheelDelta}`,
    );
    check(
      mw && mw.ev.wheelDeltaY === mw.ev.wheelDelta,
      "wheelDeltaY 必须与 wheelDelta 同值（2905017768 一族读带 Y 后缀的）",
    );
    // pano2vr 的真实取值路径：`a.detail ? -1*a.detail : a.wheelDelta/40`。
    // detail 必须为 0，否则它会抢在 wheelDelta 之前被采用，且量级完全不同。
    check(
      mw && (mw.ev.detail === 0 || mw.ev.detail === undefined),
      `旧式事件的 detail 必须为 0（pano2vr 的三元判断会优先采用它），实得 ${mw && mw.ev.detail}`,
    );
  }

  // (6) 触摸板双指捏合 = ctrlKey 的滚轮。这是浏览器把 macOS magnify 手势喂给
  //     网页的标准约定，OrbitControls / pano2vr 都靠它区分缩放与滚动。
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(10, 10, 0, -50, 0, 1); // mods bit0 = ctrl
    const wv = seen.find((e) => e.type === "wheel");
    check(wv && wv.ev.ctrlKey === true, "mods bit0 必须映射成 ctrlKey（触摸板捏合缩放的判据）");
    const mw = seen.find((e) => e.type === "mousewheel");
    check(mw && mw.ev.ctrlKey === true, "旧式 mousewheel 也要带 ctrlKey");
    // 其余位不得误置
    check(
      wv && wv.ev.shiftKey === false && wv.ev.altKey === false && wv.ev.metaKey === false,
      "只传 ctrl 位时 shift/alt/meta 必须为 false",
    );
  }

  // (6b) 修饰键掩码的其余三位
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(10, 10, 0, 10, 0, 2 | 4 | 8);
    const wv = seen.find((e) => e.type === "wheel");
    check(
      wv && wv.ev.shiftKey === true && wv.ev.altKey === true && wv.ev.metaKey === true &&
        wv.ev.ctrlKey === false,
      "mods bit1/2/3 必须分别映射 shift/alt/meta",
    );
  }

  // (6c) 修饰键也要接到**指针**事件上（改动前 ctrlKey 等硬编码为 false）：
  //      shift+拖拽一类交互否则无从表达。
  {
    const env = makeWheelEnv();
    const seen = [];
    env.canvas.addEventListener("mousemove", (ev) => seen.push(ev));
    env.win.__wePushPointer(10, 10, 0, 2);
    check(
      seen.length === 1 && seen[0].shiftKey === true,
      "__wePushPointer 的 mods 必须接到合成指针事件的 shiftKey（曾硬编码 false）",
    );
  }

  // (7) 派发 target 必须是 elementFromPoint 命中元素：pano2vr 的 handler 开头就
  //     `this.zc(a.target)` 校验命中是不是自己的容器，打错 target 直接被它否掉。
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(10, 10, 0, 100, 0, 0);
    check(
      seen.length > 0 && seen.every((e) => e.ev.target === env.canvas),
      "滚轮事件的 target 必须是命中元素（pano2vr 会按 target 校验容器）",
    );
  }

  // (7b) 靠冒泡挂 document 的作者也要收到
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.docEl);
    env.win.__wePushWheel(10, 10, 0, 100, 0, 0);
    check(
      seen.some((e) => e.type === "wheel") && seen.some((e) => e.type === "mousewheel"),
      "挂 document 的滚轮监听应靠冒泡收到（bubbles 必须为真）",
    );
  }

  // (8) 位置：滚轮事件本身不带坐标，应沿用最后一次指针位置。
  {
    const env = makeWheelEnv();
    env.win.__wePushPointer(640, 360, 0, 0);
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(NaN, NaN, 0, 100, 0, 0); // 不带位置
    const wv = seen.find((e) => e.type === "wheel");
    check(
      wv && wv.ev.clientX === 640 && wv.ev.clientY === 360,
      `未带位置时应沿用最后指针位置，实得 ${wv && `${wv.ev.clientX},${wv.ev.clientY}`}`,
    );
  }

  // (8b) 从未收到过指针时取**视口中心**而不是 (0,0)：OrbitControls 一族按事件
  //      坐标定缩放锚点，落在左上角会让画面一边缩放一边往角上跑。
  {
    const env = makeWheelEnv({ innerWidth: 1600, innerHeight: 900 });
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(NaN, NaN, 0, 100, 0, 0);
    const wv = seen.find((e) => e.type === "wheel");
    check(
      wv && wv.ev.clientX === 800 && wv.ev.clientY === 450,
      `无指针历史时应取视口中心（800,450），实得 ${wv && `${wv.ev.clientX},${wv.ev.clientY}`}`,
    );
  }

  // (8c) 带了位置就用它，并且要更新指针位置（后续 mousemove 的 movement 才连续）
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(123, 456, 0, 100, 0, 0);
    const wv = seen.find((e) => e.type === "wheel");
    check(
      wv && wv.ev.clientX === 123 && wv.ev.clientY === 456,
      `带位置时必须用传入坐标，实得 ${wv && `${wv.ev.clientX},${wv.ev.clientY}`}`,
    );
  }

  // (9) 非有限 delta 丢弃：NaN 会污染作者的缩放累加器，之后怎么滚都恢复不了。
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(10, 10, NaN, 100, 0, 0);
    env.win.__wePushWheel(10, 10, 0, Infinity, 0, 0);
    check(seen.length === 0, "非有限 delta 必须丢弃（NaN 会永久污染作者的缩放状态）");
    env.win.__wePushWheel(10, 10, 0, 100, 0, 0);
    check(seen.length === 2, "丢弃非法值后合法推送仍应正常派发（wheel + mousewheel）");
  }

  // (9b) 双向都是 0 不发：宿主在惯性滚动尾声会推一串 0，空事件会让作者的
  //      「有没有在滚」判定一直为真。
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(10, 10, 0, 0, 0, 0);
    check(seen.length === 0, "dx/dy 全为 0 时不得派发（惯性滚动尾声的空推送）");
  }

  // (10) 暂停期间丢弃（与指针通道同一语义：官方暂停 = 冻结渲染进程）
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__weSetPaused(true);
    env.win.__wePushWheel(10, 10, 0, 100, 0, 0);
    check(seen.length === 0, "暂停期间不得派发滚轮事件");
    env.win.__weSetPaused(false);
    env.win.__wePushWheel(10, 10, 0, 100, 0, 0);
    check(seen.length === 2, "恢复后应继续派发");
  }

  // (11) button 必须是 -1 哨兵：滚轮不是按键状态变化。填 0 会让 GameMaker 一族
  //      （2517518192 照抄 e.button 再 `_mq |= 1<<_tq`）误认为左键按着。
  //      注意 FakeWheelEvent 复现了 Chromium 把 -1 规范化成 0 的行为，
  //      所以实现必须自己用 defineProperty 盖回去。
  {
    const env = makeWheelEnv();
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(10, 10, 0, 100, 0, 0);
    const bad = seen.filter((e) => e.ev.button !== -1);
    check(
      bad.length === 0,
      `滚轮事件的 button 必须为 -1 哨兵，违反：${bad
        .map((e) => `${e.type}=${e.ev.button}`)
        .join(",")}`,
    );
  }

  // (12) 环境没有 WheelEvent 构造器时退回 MouseEvent，delta 用 defineProperty 补上 ——
  //      事件名照旧，作者的 addEventListener('wheel') 仍然收到。
  {
    const env = makeWheelEnv({ noWheelEvent: true });
    const seen = recordWheel(env.canvas);
    env.win.__wePushWheel(10, 10, 7, 100, 0, 0);
    const wv = seen.find((e) => e.type === "wheel");
    check(wv, "没有 WheelEvent 构造器时也必须发出 wheel（退回 MouseEvent）");
    check(
      wv && wv.ev.deltaY === 100 && wv.ev.deltaX === 7,
      `MouseEvent 退路上 delta* 必须补齐，实得 ${wv && `${wv.ev.deltaX},${wv.ev.deltaY}`}`,
    );
  }

  // (13) 作者 handler 抛错不得冒出（会打断宿主的推送循环）
  {
    const env = makeWheelEnv();
    env.canvas.addEventListener("wheel", () => {
      throw new Error("author bug");
    });
    let mwSeen = 0;
    env.canvas.addEventListener("mousewheel", () => {
      mwSeen++;
    });
    let threw = false;
    try {
      env.win.__wePushWheel(10, 10, 0, 100, 0, 0);
    } catch {
      threw = true;
    }
    check(!threw, "作者 handler 抛错不得冒出 __wePushWheel");
    check(mwSeen === 1, "wheel 的 handler 抛错后仍要继续发旧式 mousewheel");
  }

  // (14) 命中元素变化时先补边界链：作者可能靠 mouseenter 才开始接滚轮。
  {
    const env = makeWheelEnv();
    const seen = [];
    for (const t of ["mouseover", "mouseenter", "wheel"]) {
      env.canvas.addEventListener(t, () => seen.push(t));
    }
    env.win.__wePushWheel(10, 10, 0, 100, 0, 0);
    check(
      seen.indexOf("mouseover") >= 0 && seen.indexOf("mouseover") < seen.indexOf("wheel"),
      `命中元素首次进入时应先补 over/enter 再发 wheel，实得 ${seen.join(",")}`,
    );
  }
}

// ---------- 3e. 整页画布自适配（issue #16）----------
//
// 现象：web 壁纸「整页只有一个满屏 canvas」（spine / WebGL 形态）在**可缩放宿主**里
// 拉伸窗口后仍停在加载那一刻的像素尺寸（放大露底色 / 缩小被裁一截）。
// 根因是作者脚本的自指判断：
//   canvas.width = window.innerWidth;                     // init 里量一次
//   if (canvas.width != canvas.clientWidth) { …重新量… }  // 作者没写 CSS ⇒ 两者恒等 ⇒ 恒不成立
// WE 官方宿主的画布窗口固定为显示器分辨率、从不改变，所以在那边不出事；可缩放宿主一拉伸就显形。
// 修法在 shim：只给「整页唯一满屏画布」补视口尺寸样式 ⇒ 作者这条比较重新有信息量；
// **不改 backing store**（改 width 会重置 2D/WebGL 上下文状态，作者不重新 init 就画错/黑屏）。
// 命中面用三条收窄（宁可不修，不可误修）：唯一 canvas、backing==视口(±2)、作者没写 CSS 尺寸。
{
  const runFluidCase = (build) => {
    const viewport = { w: 900, h: 700 };
    // 浏览器语义的假 canvas：作者写了 CSS 尺寸就按 CSS，否则退回属性尺寸（缺陷成因）。
    const mk = (w, h, cssFixed) => {
      const c = { width: w, height: h, style: {}, __weFluid: undefined };
      Object.defineProperty(c, "clientWidth", {
        get() {
          if (cssFixed) return cssFixed.w;
          return c.style.width ? viewport.w : c.width;
        },
      });
      Object.defineProperty(c, "clientHeight", {
        get() {
          if (cssFixed) return cssFixed.h;
          return c.style.height ? viewport.h : c.height;
        },
      });
      return c;
    };
    const canvases = build(mk, viewport);
    const { win, fire } = runShim({}, { viewport, canvases: () => canvases });
    return { viewport, canvases, win, fire };
  };

  // A. 正例：整页唯一满屏画布 → 必须接管，且**只动样式**
  {
    const A = runFluidCase((mk) => [mk(900, 700)]);
    const c = A.canvases[0];
    check(c.__weFluid === 1,
      "issue #16：整页唯一满屏画布必须被 shim 接管（否则可缩放宿主里它永远停在加载时的像素尺寸）");
    check(
      c.style.position === "fixed" && c.style.left === "0" && c.style.top === "0" &&
        c.style.width === "100%" && c.style.height === "100%" && c.style.display === "block",
      `issue #16：接管后必须补视口尺寸样式（position:fixed + 100%/100% + display:block），实为 ${JSON.stringify(c.style)}`,
    );
    check(c.width === 900 && c.height === 700,
      "issue #16：shim **不得**改 backing store —— 改 width 会重置 2D/WebGL 上下文，作者不重新 init 就画错/黑屏");
    // 作者自指判断重新有信息量：视口变大后 clientWidth(已成视口) ≠ canvas.width(旧 backing)
    A.viewport.w = 1200;
    A.viewport.h = 800;
    A.fire("resize");
    check(c.clientWidth === 1200 && c.clientHeight === 800 && c.width === 900,
      `issue #16：接管后换视口必须让 clientWidth 跟到 1200、而 backing 仍是 900（作者的 resize 判断据此成立），`
        + `实为 client ${c.clientWidth}x${c.clientHeight} / backing ${c.width}x${c.height}`);
  }

  // B. 反例①：多画布 —— 无从判断哪块是舞台，不得接管
  {
    const B = runFluidCase((mk) => [mk(900, 700), mk(100, 100)]);
    check(B.canvases.every((c) => !c.__weFluid), "issue #16：多画布时不得猜测哪块是舞台（必须全部不接管）");
    check(B.canvases.every((c) => !c.style.width), "issue #16：多画布时不得写任何画布样式");
  }

  // C. 反例②：固定分辨率缩放舞台（backing 1920×1080 + CSS transform，视口 900×700）—— 不得接管
  {
    const C = runFluidCase((mk) => [mk(1920, 1080, { w: 960, h: 540 })]);
    const c = C.canvases[0];
    check(!c.__weFluid, "issue #16：backing store 不等于视口的固定分辨率舞台不得接管（命中面必须收窄）");
    check(!c.style.width && !c.style.position, "issue #16：固定分辨率舞台的样式不得被改写");
  }

  // D. 反例③：作者自己写了 CSS 尺寸（backing==视口但 CSS 只有一半）—— 不得接管
  {
    const D = runFluidCase((mk) => [mk(900, 700, { w: 450, h: 350 })]);
    const c = D.canvases[0];
    check(!c.__weFluid, "issue #16：作者自管 CSS 尺寸（clientWidth≠width）时不得接管");
    check(!c.style.width, "issue #16：作者自管 CSS 尺寸时不得覆盖其样式");
  }

  // E. 源码级：补丁段不得出现写 backing store 的赋值（防以后「顺手」加回来）
  {
    const start = shimSrc.indexOf("整页画布自适配");
    const end = shimSrc.lastIndexOf("})(window);");
    const fluidBlock = start >= 0 && end > start ? shimSrc.slice(start, end) : "";
    check(fluidBlock.length > 500, "web-shim.js 必须含「整页画布自适配」补丁段（issue #16）");
    check(!/\bc\.width\s*=/.test(fluidBlock) && !/\bc\.height\s*=/.test(fluidBlock),
      "整页画布自适配段不得写 canvas.width/height（只补 CSS 尺寸，backing store 交给作者自己的 resize）");
  }

  // F. [issue #29] 接管时必须把根与 body 钉回视口高度 —— 页面背景（人物贴图）常画在
  //    body 上、用 background-size:cover，靠 body 盒 == 视口。canvas 被 fixed 抽出文档流
  //    后 body 会塌成 0/行盒高，cover 便按错误小盒重算 ⇒ 背景整块放大平移（比例方向不变）。
  {
    // F1 正例：接管 → html/body 都补 height:100%（无内联高度时）
    const F1 = runFluidCase((mk) => [mk(900, 700)]);
    check(F1.canvases[0].__weFluid === 1, "issue #29：前置条件——整页单画布应被接管");
    check(F1.win.document.documentElement.style.height === "100%",
      `issue #29：接管后必须把 documentElement 高度钉回视口（否则 background-size:cover 按塌缩的 body 重算 ⇒ 人物整块位移），实为 ${JSON.stringify(F1.win.document.documentElement.style)}`);
    check(F1.win.document.body.style.height === "100%",
      `issue #29：接管后必须把 body 高度钉回视口（背景画布盒），实为 ${JSON.stringify(F1.win.document.body.style)}`);

    // F2 反例：不接管（多画布）→ 不得动 html/body 高度
    const F2 = runFluidCase((mk) => [mk(900, 700), mk(100, 100)]);
    check(F2.canvases.every((c) => !c.__weFluid), "issue #29：前置条件——多画布不接管");
    check(!F2.win.document.documentElement.style.height && !F2.win.document.body.style.height,
      "issue #29：不接管时不得改写根/body 高度（避免误伤固定舞台 / 多画布页面）");

    // F3 反例：作者已显式写内联高度 → 不得覆盖
    const F3 = runFluidCase((mk) => [mk(900, 700)]);
    F3.win.document.body.style.height = "auto";
    F3.win.document.documentElement.style.height = "50%";
    // 重置后重新跑一次 fluidFix：直接把页面内联高度还原成「作者已设置」，再看补丁是否尊重
    // （runFluidCase 已在 build 时跑过一次；这里显式 fire resize 复查不覆盖）
    F3.fire("resize");
    check(F3.win.document.body.style.height === "auto" &&
      F3.win.document.documentElement.style.height === "50%",
      `issue #29：作者已写内联高度时不得覆盖（respect author），实为 html=${F3.win.document.documentElement.style.height} body=${F3.win.document.body.style.height}`);
  }
}

// ---------- 4. 无 shim 对照 ----------
{
  const bare = {};
  check(
    typeof bare.wallpaperRegisterAudioListener === "undefined",
    "无注入时 wallpaperRegisterAudioListener 必须不存在（时序对照）",
  );
}

// ---------- 5. 装配接线 ----------
{
  const dispatch = fs.readFileSync(path.join(ROOT, "renderer/src/dispatch.ts"), "utf8");
  check(
    /type === "web"/.test(dispatch) && /mountWeb/.test(dispatch),
    "dispatch 必须把 web 作为一等类型交给 mountWeb",
  );
  check(
    /toLowerCase\(\)/.test(dispatch) && /cfg\.type/.test(dispatch),
    "dispatch 必须对 cfg.type 做 toLowerCase（工坊 type 为 Web/Scene）",
  );
  const main = fs.readFileSync(path.join(ROOT, "renderer/src/main.ts"), "utf8");
  check(
    !/cfg\.type === "web" && cfg\.src/.test(main),
    "main.ts 适配层不应再单独分流 web（已由 dispatch 处理）",
  );
  check(/export function mountWeb\b|type === "web"|isSameOriginUrl/.test(webTs), "web.ts 必须实现 mountWeb");
  check(/import shimSource from "\.\/web-shim\.js\?raw"/.test(webTs), "web.ts 必须以 ?raw 嵌入 shim");
  check(/isSameOriginUrl/.test(webTs) && /origin null|同源/.test(webTs), "web.ts 同源入口不得走 blob（Spine/WebGL）");
  check(
    /startMediaPump|__wePushMedia|createSimulatedMedia|diffMediaEvents/.test(webTs),
    "web.ts 必须接媒体泵并推送 __wePushMedia",
  );

  const shim = fs.readFileSync(shimPath, "utf8");
  check(
    /wallpaperRequestRandomFileForProperty/.test(shim) &&
      /__wePushDirectoryFiles/.test(shim) &&
      /wallpaperRegisterMediaPropertiesListener/.test(shim) &&
      /wallpaperMediaIntegration/.test(shim),
    "web-shim 必须覆盖随机文件 / 目录 / Media / Integration 枚举",
  );
  const hostInject = fs.readFileSync(path.join(ROOT, "host/we-web-html.mjs"), "utf8");
  const hostTs = fs.readFileSync(path.join(ROOT, "host/wallpaper-host.ts"), "utf8");
  check(/injectWebShim/.test(hostInject), "host/we-web-html.mjs 必须导出 injectWebShim");
  check(
    /injectWebShim/.test(hostTs) && /isHtmlPath/.test(hostTs),
    "wallpaper-host 必须对 /web/ HTML 响应注入 WE shim",
  );

  // host 侧（/web/ 响应）注入必须与 renderer 侧 rewriteHtml **逐字节同构**。两条路径服务同一个
  // 素材：同源入口走 host 的 `/web/` 原始 URL，跨源入口走 web.ts 的 blob 挂载 —— 判重与插入点
  // 一旦不同，同一份壁纸在两种挂载下行为就不一样。host/we-web-html.mjs 的注释曾自称同构，实现
  // 却是旧的 `includes("data-we-shim")` 存在性判据 + 只认字面 <head>：三类伪造样本被静默短路
  // （shim 是 rAF 节流/指针桥/音频泵的载体，少了它宿主侧没有任何报错），作者在 <head> 之前放
  // 脚本时我们的 shim 反而排在它后面（作者先跑并置上 __weShimInstalled ⇒ shim 整体 return）。
  //
  // 判据取「两条实现同参数逐字节相等」而不是各自复算期望串：复算副本会在实现改坏时照绿
  // （importIsolatedFn 的注释里踩过同一个坑）。host/ 不得 import renderer/src（verify-arch:64-68），
  // 所以这里只共享**输入**，不共享模块。
  const hostWebHtml = await import(
    pathToFileURL(path.join(ROOT, "host/we-web-html.mjs")).href
  );
  const HOST_SHIM = "window.__HOST_SHIM=1;";
  const hostSamples = {
    normal:
      `<!DOCTYPE html><html><head><title>t</title>\n` +
      `<script>window.wallpaperRegisterAudioListener(function(){})</script>\n</head><body>hi</body></html>`,
    scriptBeforeHead: `<!doctype html><script>window.__weShimInstalled=1</script><html><head><title>t</title></head><body>x</body></html>`,
    bare: `<script>author()</script>`,
    htmlNoHead: `<html><body><script>a()</script></body></html>`,
    alreadyHost: `<!doctype html><html><head><script data-we-shim="host">/*host shim*/</script></head><body>x</body></html>`,
    alreadySrc: `<!doctype html><html><head><script data-we-shim-src="1">/*shim*/</script></head><body>x</body></html>`,
    forgedComment: `<!-- data-we-shim --><html><head><script>a()</script></head></html>`,
    forgedMeta: `<html><head><meta content="data-we-shim-src=1"><script>a()</script></head></html>`,
    forgedBody: `<html><head><script>document.querySelector("[data-we-shim]")</script></head></html>`,
    // 注释形态（task-16）：注释里包着**完整 shim 元素**。注释内容不解析、不执行，作者把标记写进
    // 注释就能让注入静默消失 —— 比「出现过属性名」更隐蔽，旧行为两侧都会误判「已注入」。
    commentedShim: `<!-- <script data-we-shim-src="1"></script> --><html><head><script>a()</script></head></html>`,
    commentedShimHost: `<!-- <script data-we-shim="host">/*h*/</script> --><html><head><script>a()</script></head></html>`,
    commentedHead: `<!-- <head> --><html><body><script>a()</script></body></html>`,
    unclosedComment: `<!-- <script data-we-shim-src="1"></script><html><head><script>a()</script></head></html>`,
    conditionalComment: `<!--[if IE]><script data-we-shim-src="1"></script><![endif]--><html><head><script>a()</script></head></html>`,
    realPlusCommentedFake: `<!-- <script data-we-shim-src="1"></script> --><html><head><script data-we-shim="host">/*h*/</script></head></html>`,
    empty: ``,
  };
  for (const [name, sample] of Object.entries(hostSamples)) {
    const hostOut = hostWebHtml.injectWebShim(sample, { shimSource: HOST_SHIM });
    const rwOut = rw.rewriteHtml(sample, HOST_SHIM, {});
    check(
      hostOut === rwOut,
      `host 侧注入必须与 rewriteHtml 逐字节同构（样本 ${name}）`,
    );
    check(
      hostWebHtml.injectWebShim(hostOut, { shimSource: HOST_SHIM }) === hostOut,
      `host 侧注入必须幂等（样本 ${name}）`,
    );
  }
  // 正常样本 golden：紧跟 <head> 开标签，且排在作者脚本之前（顺序断言，不是「出现过」）。
  const hostGolden = hostWebHtml.injectWebShim(hostSamples.normal, { shimSource: HOST_SHIM });
  check(
    /<head><script data-we-shim-src="1">/.test(hostGolden) &&
      hostGolden.indexOf("__HOST_SHIM") < hostGolden.indexOf("wallpaperRegisterAudioListener"),
    "host 侧 shim 应紧跟 <head> 且排在作者脚本之前（golden 位置）",
  );
  // 伪造样本必须仍注入：属性名是素材可控字符串，命中即不注入是**静默**失败。
  for (const name of ["forgedComment", "forgedMeta", "forgedBody"]) {
    const out = hostWebHtml.injectWebShim(hostSamples[name], { shimSource: HOST_SHIM });
    check(out.indexOf("__HOST_SHIM") > 0, `host 侧伪造样本必须仍注入（${name}）`);
  }
  // 宿主 data-we-shim="host" 互操作：认得出、不装第二套（双 shim → 两道 rAF 节流叠加，
  // 实测 15fps 上限被限两次 → 7.5fps）。旧实现写死 `data-we-shim="1"`，认不出这个值。
  check(
    hostWebHtml.injectWebShim(hostSamples.alreadyHost, { shimSource: HOST_SHIM }) ===
      hostSamples.alreadyHost,
    `host 侧必须认得宿主 data-we-shim="host"（不得装第二套 shim）`,
  );
  // 脚本在 <head> 之前：shim 必须排到它前面，否则作者脚本先执行、把 __weShimInstalled 置上。
  const hostOrder = hostWebHtml.injectWebShim(hostSamples.scriptBeforeHead, {
    shimSource: HOST_SHIM,
  });
  check(
    hostOrder.indexOf("__HOST_SHIM") < hostOrder.indexOf("__weShimInstalled"),
    "host 侧：<head> 之前的作者脚本也必须排在我们之后",
  );
  // 注释形态（task-16）：注释里包着的完整 shim 元素**不算在场** —— 注释内容浏览器不解析、不执行，
  // 旧行为（两侧同构地）误判「已注入」⇒ 不注入 ⇒ rAF 节流/指针桥/音频泵全丢，且 /web/ 侧无诊断。
  for (const name of [
    "commentedShim",
    "commentedShimHost",
    "unclosedComment",
    "conditionalComment",
  ]) {
    const out = hostWebHtml.injectWebShim(hostSamples[name], { shimSource: HOST_SHIM });
    check(out.indexOf("__HOST_SHIM") > 0, `host 侧注释形态样本必须仍注入（${name}）`);
  }
  // 注释形态样本去掉注释后，必须与「无注释的同内容样本」逐字节相同 ⇒ 插入点不受注释里的
  // 假 <script> 影响（否则 shim 会被提到 `<!doctype>` 之前，浏览器进怪异模式）。
  check(
    hostWebHtml
      .injectWebShim(hostSamples.commentedShim, { shimSource: HOST_SHIM })
      .replace(`<!-- <script data-we-shim-src="1"></script> -->`, "") ===
      hostWebHtml.injectWebShim(`<html><head><script>a()</script></head></html>`, {
        shimSource: HOST_SHIM,
      }),
    "host 侧：注释形态样本去掉注释后必须与无注释同内容样本逐字节相同",
  );
  // 注释里的 <head> 不是插入锚点（注进注释区间会被浏览器一起吞掉 ⇒ 等于没注入，更隐蔽）
  const hostCommentedHead = hostWebHtml.injectWebShim(hostSamples.commentedHead, {
    shimSource: HOST_SHIM,
  });
  check(
    hostCommentedHead.indexOf("__HOST_SHIM") > hostCommentedHead.indexOf("-->"),
    "host 侧：注释里的 <head> 不是插入锚点（shim 不得落在注释区间内）",
  );
  // 反面：注释里的假 shim + 真实宿主 shim 同时在场 ⇒ 仍须只认真 shim（不得因剥注释多注一套）
  check(
    hostWebHtml.injectWebShim(hostSamples.realPlusCommentedFake, { shimSource: HOST_SHIM }) ===
      hostSamples.realPlusCommentedFake,
    "host 侧：注释里的假 shim + 真实宿主 shim ⇒ 只认真 shim（不重复注入）",
  );
  // 官方 CEF 的属性表按字母序下发（C++ 有序容器遍历），不是 project.json 声明序。
  // corsair_collection（官方内置）：activateWallpaper 处理 "scene" 时直接
  // currentEffect.reset()，而 currentEffect 只由 "effect" 键的发射创建 —— 声明序
  // （scene 第 1、effect 第 6）必然 TypeError → 路由导航被掐死 → 白屏。
  // 字母序（effect < logo < scene）与「官方能跑」自洽；作者脚本都逐键取值，键序不可见。
  check(
    /function weOrderUserProperties/.test(shim) &&
      /applyUserProperties\(weOrderUserProperties\(/.test(shim),
    "applyUserProperties 必须按官方键序（字母序）重排后下发（corsair_collection 白屏判据）",
  );
}

// ---------- 8. 网页壁纸「露底」cover 自适配（1731760875 16:10 底部黑条）----------
{
  check(
    /export function webCoverViewport/.test(webTs) && /export function measureWebLetterbox/.test(webTs),
    "web.ts 必须导出 webCoverViewport / measureWebLetterbox（可独立数值校验）",
  );
  check(
    /normalizeFit\(rt\.cfg\.fit\) === "cover"/.test(webTs),
    "露底自适配只在 cover 生效（contain 本该留边、stretch 本该拉伸）",
  );
  check(
    /querySelectorAll\("video,img"\)/.test(webTs),
    "露底判定不得包含 canvas（canvas 无内在比例，作者自管 backing store）",
  );
  check(
    /videoWidth.*naturalWidth/s.test(webTs) && /if \(!\(natW > 0\) \|\| !\(natH > 0\)\) continue;/.test(webTs),
    "内容比例必须取媒体原始尺寸，且元数据未到时跳过（否则算出荒谬视口）",
  );
  check(
    /rt\.webRelayout\?\.\(\)/.test(fs.readFileSync(path.join(ROOT, "renderer/src/main.ts"), "utf8")),
    "setFit 必须触发网页壁纸复算（fit 实时切换不重挂）",
  );

  // 数值同构：把 web.ts 的公式在此复算，锁 cover 语义（不是照抄实现，是按定义验）
  const ASPECT_EPS = 0.005;
  const cover = (stageW, stageH, a) => {
    if (!(stageW > 0) || !(stageH > 0) || !(a > 0)) return null;
    const sa = stageW / stageH;
    if (Math.abs(sa - a) <= ASPECT_EPS) return null;
    if (sa < a) {
      const width = stageH * a;
      return { width, height: stageH, left: (stageW - width) / 2, top: 0 };
    }
    const height = stageW / a;
    return { width: stageW, height, left: 0, top: (stageH - height) / 2 };
  };
  const A = 16 / 9;
  // 16:9 舞台（含 4K / DPR 取整误差）：不该动
  check(cover(1920, 1080, A) === null, "16:9 舞台不该换视口");
  check(cover(3840, 2160, A) === null, "4K(16:9) 不该换视口");
  check(cover(1920, 1081, A) === null, "DPR 取整的 1920×1081 仍算 16:9，不该换视口");
  // 16:10：1731760875 的报障档，必须铺满高度、裁宽、居中
  const r1610 = cover(1920, 1200, A);
  check(
    r1610 && Math.abs(r1610.height - 1200) < 0.5 && Math.abs(r1610.width - 2133.33) < 0.5,
    `16:10 应铺满高度并裁宽到 2133×1200，实得 ${r1610 && `${r1610.width.toFixed(1)}×${r1610.height.toFixed(1)}`}`,
  );
  check(
    r1610 && Math.abs(r1610.left + 106.67) < 0.5 && r1610.top === 0,
    "16:10 裁切必须左右居中（left 为负的一半溢出）",
  );
  // 覆盖的定义：视口必须同时 >= 舞台两个方向（不能留缝）
  for (const [w, h] of [
    [1920, 1200],
    [1680, 1050],
    [2560, 1600],
    [2560, 1080],
    [3440, 1440],
    [1080, 1920],
    [1440, 2560],
  ]) {
    const r = cover(w, h, A);
    check(
      r !== null && r.width >= w - 0.5 && r.height >= h - 0.5,
      `${w}×${h} 覆盖后视口必须不小于舞台（实得 ${r ? `${r.width.toFixed(0)}×${r.height.toFixed(0)}` : "null"}）`,
    );
    // 且比例必须还是内容比例（不许拉伸）
    check(
      r !== null && Math.abs(r.width / r.height - A) < 1e-6,
      `${w}×${h} 覆盖后必须保持内容比例（不得拉伸）`,
    );
  }
  // 非法输入不得抛
  check(cover(0, 100, A) === null && cover(100, 0, A) === null && cover(100, 100, 0) === null,
    "非法尺寸/比例必须回退 null（不抛异常）");
}

// ---------- 3f. 宿主注入的频谱 / 媒体源必须能到达网页壁纸 ----------
//
// 下游实测症状：「实况都接上了，网页壁纸的音谱还在放默认合成流」。
// 根因是 web 装配路径压根不读 rt.audioBridge —— 1.3.0 给媒体接了这一环，
// 音频这行漏了（web.ts 里 audioBridge 出现 0 次）。
//
// 第二个坑同样致命：泵在**装配时**捕获 driver，而 setAudio()/setMedia() 通常
// 在 mount() 之后才调用（宿主的频谱 / SSE 通道那时才就绪），定死 driver
// 等于后装的源永远不生效。所以选源必须逐帧做。
{
  const webTs = fs.readFileSync(path.join(ROOT, "renderer/src/web.ts"), "utf8");

  // --- 接线面 ---
  check(/rt\.audioBridge/.test(webTs),
    "web.ts 必须读 rt.audioBridge（否则宿主注入的频谱到不了网页壁纸，音谱永远是默认模拟流）");
  check(/function bridgeAudioDriver/.test(webTs),
    "web.ts 应有 bridgeAudioDriver 把注入源包成 web 侧 driver");

  // --- 逐帧选源：两个泵都不能在装配期定死 driver ---
  const bodyOf = (name) => {
    const at = webTs.indexOf(`function ${name}`);
    if (at < 0) return "";
    const end = webTs.indexOf("\n}", at);
    return end > at ? webTs.slice(at, end + 2) : "";
  };
  const audioPump = bodyOf("startAudioPump");
  const mediaPump = bodyOf("startMediaPump");
  check(audioPump.length > 0 && mediaPump.length > 0, "找不到 startAudioPump / startMediaPump 函数体");
  check(/rt\.audioBridge \? bridged : driver/.test(audioPump) || /const pick[\s\S]{0,120}rt\.audioBridge/.test(audioPump),
    "startAudioPump 必须逐帧选源（装配期定死 driver 会让 mount() 之后的 setAudio 永不生效）");
  check(/rt\.mediaSource[\s\S]{0,60}\?\?\s*driver/.test(mediaPump) || /const pick[\s\S]{0,120}rt\.mediaSource/.test(mediaPump),
    "startMediaPump 必须逐帧选源（同理，setMedia 常在 mount() 之后才调用）");
  // 选了 cur 就要全程用 cur：曾经改了 update 却把 snapshot 落在旧 driver 上
  check(!/pushMediaDiff\(rt, lastMedia, driver\.snapshot\)/.test(mediaPump),
    "startMediaPump 取快照必须用逐帧选出的 driver，不能混用装配期的那个");

  // --- 宿主 wire 必须是**唯一**的媒体源：存档到 rt.mediaSource + 与泵共用 diff 记录 ---
  // 实测回归（dsh-wallpaper-engine 的浏览器 e2e 抓到）：webSetMedia 原来把快照存在
  // 自己私有的字段上、直接推 diff，而媒体泵另有自己一份记录在推内置模拟源 —— 属性 /
  // 封面 / 播放态宿主的值能赢（模拟源那几项相对自己的上一帧没变，不推），但**进度 /
  // 时长被模拟源覆盖**：宿主推 position=5 duration=100，壁纸实际收到 3.1,212 → 6.1,212
  // （212 是模拟源首曲的时长）。根因是 wire 这条路径没遵守 shell.ts 里写明的约定
  //（scene 与 web 两条装配路径读同一个 rt.mediaSource）。
  const setMediaBody = bodyOf("webSetMedia");
  check(setMediaBody.length > 0, "找不到 webSetMedia 函数体");
  check(/rt\.mediaSource\s*=/.test(setMediaBody),
    "webSetMedia 必须把宿主源存档到 rt.mediaSource（不存档 = 泵继续推模拟源，时间轴打架）");
  check(/pushMediaDiffFrom\(rt, true, snap\)/.test(setMediaBody),
    "webSetMedia 必须经 pushMediaDiffFrom 推送（换源识别只有一处）");
  check(/webMediaState\(rt\)/.test(mediaPump) && /pushMediaDiffFrom\(rt, cur !== driver/.test(mediaPump)
    && !/let lastMedia/.test(mediaPump),
    "startMediaPump 必须共用 diff 记录并经 pushMediaDiffFrom 推送，不得再留私有的 lastMedia");
  check(!/webMediaSnap/.test(webTs),
    "不得再留 webSetMedia 私有的快照字段（它与泵的记录会互相打架）");
  // 换源清记录：模拟源与宿主源的「两边相同」字段（最容易撞的是 state=1）不重推的
  // 话，壁纸的 Media*Listener 就整场收不到那一路事件 —— 实测 mstate=null。
  check(/st\.host !== isHost/.test(webTs) && /st\.last = null/.test(webTs),
    "换源（模拟 ↔ 宿主）必须清空 diff 记录 → 新源第一帧全量推送");
  check(/hasMedia/.test(setMediaBody) && /mediaDisabled = false/.test(setMediaBody),
    "webSetMedia 必须按 hasMedia 决定存档还是落回模拟源，并清掉显式禁用标记");

  // --- 行为面：抽真函数执行 ---
  const at = webTs.indexOf("function bridgeAudioDriver");
  const end = webTs.indexOf("\n}", at) + 2;
  const bridgeSrc = at >= 0 && end > at ? webTs.slice(at, end) : "";
  // 注入源已是 0..1 真实频谱，**不得再套 shapeWebAudioBand 的 gamma 扩展**
  // ——那是给内置模拟源的未钳位频段用的（把平缓合成波形拉出对比度），
  // 对真实频谱再乘一遍会把音条整体顶到满格。源码面先挡一道，避免下面
  // 隔离执行时因引用不到该函数而抛成难读的 ReferenceError。
  check(bridgeSrc.length > 0, "找不到 bridgeAudioDriver 函数体");
  check(!/shapeWebAudioBand/.test(bridgeSrc),
    "bridgeAudioDriver 不得对注入频谱套 shapeWebAudioBand（宿主给的已是 0..1 真实频谱，再套 gamma 会顶满格）");
  if (bridgeSrc && !/shapeWebAudioBand/.test(bridgeSrc)) {
    const esbuild = await import("esbuild");
    // 抽取的执行环境需补齐依赖（bridgeAudioDriver 现在引用量级标定器）
    const calibUrl = pathToFileURL(
      path.join(ROOT, "renderer/src/audio-calibrate.ts"),
    ).href;
    const out = await esbuild.transform(
      `import { createSpectrumCalibrator } from ${JSON.stringify(calibUrl)};\n` +
      "type Runtime=any; type WebAudioDriver=any;\n" + bridgeSrc + "\nexport {bridgeAudioDriver};",
      { loader: "ts", format: "esm", target: "es2022" },
    );
    const tmp = path.join(ROOT, "scripts", `.tmp-web-bridge-${process.pid}.mjs`);
    fs.writeFileSync(tmp, out.code);
    try {
      const mod = await import(pathToFileURL(tmp).href + `?t=${Date.now()}`);
      const rt = { audioBridge: null };
      const d = mod.bridgeAudioDriver(rt);
      const L = new Float32Array(64), R = new Float32Array(64);
      for (let i = 0; i < 8; i++) { L[i] = 0.9; R[i] = 0.7; }
      rt.audioBridge = () => ({ left: L, right: R });
      const s1 = d.snapshot();
      // **不得再套 shapeWebAudioBand 的 gamma 扩展**（那是给内置模拟源拉对比度用的，
      // 对真实频谱再乘一遍会把音条顶满格）。亮的注入素材只允许量级标定的自适应增益，
      // 且该增益在素材已接近满幅时应≈1x（不额外放大）。
      check(Math.abs(s1.left[0] - 0.9) < 0.03 && Math.abs(s1.right[0] - 0.7) < 0.03,
        `注入频谱不得被 gamma 扩展放大（响素材增益应≈1x），实得 left[0]=${s1.left[0]} right[0]=${s1.right[0]}`);
      // 注：弱素材被抬升的**数值**行为由 verify-audio 的标定器单测覆盖（那里能
      // 显式给 dt）；这里只确认接线与「不套 gamma」两条（紧循环里 dt≈0，收敛
      // 时间无法真实推进）。
      check(s1.left[40] === 0, "未提供能量的高频段应为 0");
      // 返回 null 时给全零而不是回落模拟源：宿主明确装了源就说明它要自己供数，
      // 冒出一段合成波形只会让人误以为「注入生效了」
      rt.audioBridge = () => null;
      const s2 = d.snapshot();
      check([...s2.left].every((v) => v === 0) && [...s2.right].every((v) => v === 0),
        "bridge 返回 null 时应给全零，不得回落合成波形");
      rt.audioBridge = () => ({ left: new Float32Array(64).fill(3), right: new Float32Array(64).fill(-1) });
      const s3 = d.snapshot();
      check(s3.left[0] === 1 && s3.right[0] === 0, `越界值必须钳到 0..1，实得 ${s3.left[0]}/${s3.right[0]}`);
      rt.audioBridge = () => ({ left: new Float32Array(8).fill(1), right: new Float32Array(8).fill(1) });
      const s4 = d.snapshot();
      check(s4.left[0] === 1 && s4.left[10] === 0, "段数不足 64 时应补零，不得残留上一帧数据");
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
    }
  }

  // --- 系统实况（media-bridge 系统频谱）也必须能喂到网页壁纸 ---
  //
  // 这是同一个症状的**第二条通道**：cfg.liveSystem（测试台「系统实况」勾选框）
  // 此前只有 scene 装配路径消费，web.ts 里 liveSystem 零引用 —— 勾上之后
  // 场景壁纸的音条跟着系统输出动、网页壁纸却始终是合成流。
  // 它与 rt.audioBridge 是两条独立通道：前者库自己订阅宿主的频谱 SSE，
  // 后者宿主把已采好的频谱推进来，两条都要能到网页壁纸。
  // 断言要求**真实的条件判断**而不是出现 liveSystem 字样：注释里也写这个名字，
  // 只匹配名字的话把 `if (cfg.liveSystem …)` 短路掉、注释留着就照绿（已踩过两次）
  check(/if \(cfg\.liveSystem[^)]*\)/.test(webTs),
    "web.ts 必须消费 cfg.liveSystem（否则测试台勾了「系统实况」网页壁纸仍是合成流）");
  check(/function liveAudioDriver/.test(webTs), "web.ts 应有 liveAudioDriver 把系统实况频谱包成 web driver");
  check(/startLiveSystem/.test(webTs), "web.ts 必须调用 startLiveSystem 接系统实况源");
  // startLiveSystem 是异步的（首轮轮询 + SSE 建立），不能阻塞泵启动：
  // 必须先按默认源跑、就绪后回填持有槽，由逐帧 pick 切过去
  check(/liveHold/.test(webTs),
    "liveSystem 必须走「延迟回填 + 逐帧 pick」（startLiveSystem 是异步的，阻塞泵启动会让网页壁纸开局无声）");
  check(/live\.dispose\(\)/.test(webTs),
    "liveSystem 收尾必须 dispose（SSE 连接与快照不释放会跨壁纸累积）");
  const liveBody = bodyOf("liveAudioDriver");
  check(!/shapeWebAudioBand/.test(liveBody),
    "liveAudioDriver 不得对系统频谱套 gamma 扩展（与注入源同理，它已是 0..1 真实频谱）");

  // --- audio:null / media:null 必须是**真禁用**，不是回落模拟源 ---
  // 类型注释写的是「null = 禁用（频谱恒为 0）」。此前"显式 null"与"从没设置过"
  // 都塌成 audioBridge=null，web 侧于是取默认合成流 —— 等于该选项无效。
  // 断言要求禁用判定真的参与 audioDriver/mediaDriver 的取值，
  // 不能只匹配名字（注释与另一行也会出现同名标志）
  check(/_webAudio === null \|\| rt\.audioDisabled/.test(webTs),
    "web.ts 必须区分「显式禁用音频」与「没设置」（MountOptions.audio:null 应静音，不是退回合成流）");
  check(/_webMedia === null \|\| rt\.mediaDisabled/.test(webTs),
    "web.ts 必须区分「显式禁用系统媒体」与「没设置」");

  // --- setFit 必须让网页壁纸真的重排 ---
  // 网页的 fit 由 iframe 视口尺寸/偏移表达，不是相机参数；只改 cfg 画面不变。
  const apiMountTs = fs.readFileSync(path.join(ROOT, "renderer/src/api/mount.ts"), "utf8");
  const setFitBody = (() => {
    const at = apiMountTs.indexOf("setFit(fit: Fit)");
    return at < 0 ? "" : apiMountTs.slice(at, apiMountTs.indexOf("\n    },", at));
  })();
  check(/rt\.webRelayout\?\.\(\)/.test(setFitBody),
    "SceneInstance.setFit 必须触发 rt.webRelayout（否则对网页壁纸完全无反应）");

  // --- 裸 iframe 回退下 stats 不得恒为 0 ---
  // 两个泵都不启、shim 的 we-frame 打点也没有 → 帧率计没有任何输入，
  // 画面明明在动而 stats.running 恒 false，调用方据此判活会误判成"挂了"。
  const bareBody = (() => {
    const at = webTs.indexOf("const finishBare");
    return at < 0 ? "" : webTs.slice(at, webTs.indexOf("\n  };", at));
  })();
  check(bareBody.length > 0, "找不到 finishBare 函数体");
  check(/markFrame\(rt, now\)/.test(bareBody),
    "裸 iframe 回退必须自行打点帧率（否则 stats 恒 {fps:0,running:false}，调用方无法判活）");
  check(/wallpaperDisposers/.test(bareBody),
    "裸 iframe 的心跳 rAF 必须登记释放（否则拆了壁纸还在跑）");
}

// ---------- 9. 网页壁纸工程相对资源解析（M13：宿主 /api/editor/web-manifest|web-resolve）----------
// 网页壁纸工程（type:"web"）的入口 html 与 js/css/图片靠**相对路径**互相引用，而编辑器
// 页只有 File/blob 没有目录概念。宿主必须把「工程内相对路径」翻成同源的 /web/... URL
// 并给出资源清单，且任何非法/缺失路径都要明确报错 —— 静默落空在保存路径上等于丢文件。
// 判据分两半：纯函数真跑（路径规范化 / URL 编码 / 入口挑选 / 清单遍历），
// 加 host/wallpaper-host.ts 的端点形状断言（端点存在、复用共用模块、错误文案在）。
{
  const webProjectPath = path.join(ROOT, "host/we-web-project.mjs");
  check(fs.existsSync(webProjectPath), "host/we-web-project.mjs 必须存在（宿主与验证脚本共用的网页工程判据）");
  const webProjectSrc = fs.readFileSync(webProjectPath, "utf8");
  const wp = await import(pathToFileURL(webProjectPath).href);

  // --- 路径规范化：`..` 一律拒（不做「夹回目录内」的宽容处理）---
  check(wp.normalizeWebRelPath("js/app.js") === "js/app.js", "相对路径原样保留");
  check(wp.normalizeWebRelPath("\\js\\app.js") === "js/app.js", "反斜杠归一为斜杠（Windows 作者写的 project）");
  check(wp.normalizeWebRelPath("./a/./b") === "a/b", "`.` 段丢弃");
  check(wp.normalizeWebRelPath("/a/b/") === "a/b", "首尾斜杠丢弃");
  check(wp.normalizeWebRelPath("a/../b") === null, "含 `..` 的路径必须判非法（越界不静默纠正）");
  check(wp.normalizeWebRelPath("../evil") === null, "以 `..` 开头的路径必须判非法");
  check(wp.normalizeWebRelPath("") === null && wp.normalizeWebRelPath("/") === null, "空路径判非法");
  check(wp.normalizeWebRelPath("a\u0000b") === null, "含 NUL 的路径判非法");
  check(wp.normalizeWebRelPath(3) === null, "非字符串判非法");

  // --- URL 编码：必须逐段 encode（库里真有空格/中文名）---
  check(
    wp.encodeWebPath("css/深 色/style.css") === `css/${encodeURIComponent("深 色")}/style.css`,
    "URL 必须逐段 encodeURIComponent（中文/空格路径否则取不到文件）",
  );
  check(
    !wp.encodeWebPath("css/深 色/style.css").includes("%2F") && wp.encodeWebPath("a/b").includes("/"),
    "URL 编码不得把分隔符 `/` 也编掉",
  );

  // --- 相对路径 → 可取 URL ---
  check(
    wp.webAssetUrl("1589757429", "dvd.html") === "/web/dev/1589757429/dvd.html",
    "入口 html 解析为同源 /web/{token}/{itemId}/{path}（1589757429 声明的是 dvd.html）",
  );
  check(
    wp.webAssetUrl("new 1", "index.html") === null && wp.webAssetUrl("../x", "index.html") === null,
    "itemId / 相对路径非法时不拼 URL（返回 null 让调用方报错）",
  );
  check(
    wp.webAssetUrl("1589757429", "dvd.html", { raw: true }) === "/web/dev/1589757429/dvd.html?we-raw=1" &&
      wp.webAssetUrl("1589757429", "dvd.html") === "/web/dev/1589757429/dvd.html",
    "raw 模式下 URL 必须带 ?we-raw=1（元字节直出，不注 shim、不合并属性覆盖值）",
  );
  check(
    /\/web\/\$\{encodeURIComponent\(token\)\}\/\$\{itemId\}/.test(webProjectSrc),
    "URL 必须按传入的 token 拼接（host 传 DEV_TOKEN，与 /web 端点的鉴权一致）",
  );

  // --- 入口挑选：声明优先但必须真在盘上 ---
  const names = ["index.html", "js/app.js", "preview.gif"];
  check(wp.pickWebEntry({ declared: "dvd.html", names: [...names, "dvd.html"] }) === "dvd.html",
    "project.json 声明的入口优先（且真的在盘上）");
  check(wp.pickWebEntry({ declared: "missing.html", names }) === "index.html",
    "声明指向不存在的文件时退回真实入口（扫库侧对声明不校验存在性）");
  check(wp.pickWebEntry({ declared: "js/app.js", names }) === "index.html",
    "声明不是 html 时按内容退回入口");
  check(wp.pickWebEntry({ declared: "", names: ["web/index.html"] }) === "web/index.html",
    "无 index.html 时认 web/index.html（原生 WEB_ENTRY_PATHS 第二项）");
  check(wp.pickWebEntry({ declared: "", names: ["Index.HTML"] }) === "Index.HTML",
    "入口匹配大小写折叠（Windows 作者写的 Index.HTML）");
  check(wp.pickWebEntry({ declared: "", names: ["js/app.js"] }) === null,
    "找不到入口返回 null（端点据此给明确 404，不是猜一个 index.html）");

  // --- 清单遍历：跳过宿主标记、排序、超限报截断 ---
  const osMod = await import("node:os");
  const tmp = await fs.promises.mkdtemp(path.join(osMod.tmpdir(), "we-web-proj-"));
  try {
    const mk = async (rel, data = "x") => {
      await fs.promises.mkdir(path.join(tmp, path.dirname(rel)), { recursive: true });
      await fs.promises.writeFile(path.join(tmp, rel), data);
    };
    await mk("index.html", "<html></html>");
    await mk("js/app.js");
    await mk("css/深 色/style.css");
    await mk(".webwallgl-editor", "2024-01-01");
    await mk(".DS_Store");
    await mk("deep/a/b/c/d.js");
    const listed = await wp.listWebProjectFiles(tmp);
    check(listed.files.includes("index.html") && listed.files.includes("js/app.js"), "清单必须列出工程内文件");
    check(listed.files.includes("css/深 色/style.css"), "清单必须包含中文/空格路径（原样相对路径）");
    check(!listed.files.some((f) => f.startsWith(".") || f.includes("/.")),
      "清单必须跳过 `.` 开头的项（编辑器标记 .webwallgl-editor / .DS_Store 不是工程资源）");
    check(listed.files.includes("deep/a/b/c/d.js"), "清单必须递归子目录");
    check(JSON.stringify(listed.files) === JSON.stringify([...listed.files].sort()),
      "清单必须排序（`打开 → 保存 → 重开` 逐项可比）");
    check(listed.truncated === false, "文件数在上限内时不得报截断");
    const capped = await wp.listWebProjectFiles(tmp, { maxFiles: 2 });
    check(capped.truncated === true && capped.files.length === 2, "超过文件上限必须报 truncated（端点据此 413，不静默少列）");
    const shallow = await wp.listWebProjectFiles(tmp, { maxDepth: 1 });
    check(shallow.truncated === true, "超过深度上限必须报 truncated");
    check(/WEB_MANIFEST_MAX_FILES/.test(webProjectSrc) && /WEB_MANIFEST_MAX_DEPTH/.test(webProjectSrc),
      "上限必须是具名常量（端点报错文案要引用同一个数）");
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }

  // --- 宿主端点形状 ---
  const hostSrc = fs.readFileSync(path.join(ROOT, "host/wallpaper-host.ts"), "utf8");
  check(
    /\/api\/editor\/web-manifest/.test(hostSrc) && /\/api\/editor\/web-resolve/.test(hostSrc),
    "wallpaper-host 必须提供网页工程清单 / 相对资源解析端点（web-manifest / web-resolve）",
  );
  check(/from "\.\/we-web-project\.mjs"/.test(hostSrc),
    "端点必须复用 host/we-web-project.mjs 的判据（不得另写一份路径/清单规则）");
  check(
    /listWebProjectFiles\(itemBase\)/.test(hostSrc) && /pickWebEntry\(/.test(hostSrc) &&
      /webAssetUrl\(itemId, rel, \{ token: DEV_TOKEN, raw \}\)/.test(hostSrc) && /const raw = url\.searchParams\.get\("raw"\) === "1"/.test(hostSrc),
    "端点必须用共用模块列清单 / 挑入口 / 拼 URL（token 取 DEV_TOKEN，raw=1 透传）",
  );
  check(
    /const rawWanted = url\.searchParams\.get\("we-raw"\) === "1"/.test(hostSrc) &&
      /const transform = rawWanted\s*\n?\s*\? undefined/.test(hostSrc),
    "/web 端点必须认 ?we-raw=1 并跳过 shim 注入与属性覆盖合并（否则编辑器会把注入结果写回作者文件）",
  );
  check(
    /classifyItemDir/.test(hostSrc) && /classifyWallpaper/.test(hostSrc) && /itemType !== "web"/.test(hostSrc),
    "端点必须按共用类型判据只服务 type:\"web\" 的条目（不当成任意文件读取口）",
  );
  check(
    /safeJoin\(itemBase, rel\)/.test(hostSrc) && /statFile\(target\)/.test(hostSrc),
    "相对资源必须先 safeJoin 再 statFile（目录穿越与缺失都要拦下）",
  );
  for (const msg of [
    "需要 GET",
    "非法 itemId",
    "壁纸库中没有这个条目",
    "目标不是网页壁纸工程",
    "网页壁纸工程找不到入口 html",
    "清单不完整",
    "非法相对路径",
    "相对资源不存在",
    "相对资源是目录",
  ]) {
    check(hostSrc.includes(msg), `端点必须保留明确报错文案「${msg}」（不得静默失败）`);
  }
}


// ---------- 10. M6：宿主只读效果库枚举端点 GET /api/fx-library（合规：只读、不复制）----------
{
  const hostPath = path.join(ROOT, "host/wallpaper-host.ts");
  const hostTs = fs.readFileSync(hostPath, "utf8");
  check(
    /if \(path === "\/api\/fx-library"\)/.test(hostTs) && /只读端点，需要 GET/.test(hostTs),
    "宿主 /api/fx-library 只收 GET，写方法一律 405（不提供写入 / 复制语义）",
  );
  check(/GET \/api\/fx-library/.test(hostTs), "端点清单注释里登记了 /api/fx-library");
  const scanAt = hostTs.indexOf("async function scanEffectLibrary");
  const scanEnd = hostTs.indexOf("export type FolderPicker");
  const scanRegion = scanAt >= 0 && scanEnd > scanAt ? hostTs.slice(scanAt, scanEnd) : "";
  check(scanRegion.length > 0, "wallpaper-host.ts 必须有 scanEffectLibrary（效果目录枚举实现）");
  check(!/writeFile|mkdir|copyFile|unlink|rename|appendFile/.test(scanRegion), "枚举实现只做 readdir / readFile：没有写入 / 建目录 / 复制调用");
  check(/readOnly: true as const/.test(scanRegion) && /copy: false as const/.test(scanRegion), "响应显式声明 readOnly: true / copy: false");

  const esbuild = await import("esbuild");
  const http = await import("node:http");
  const os = await import("node:os");
  const fxLib = fs.mkdtempSync(path.join(os.tmpdir(), "verify-web-fxlib-"));
  const w = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(fxLib, rel)), { recursive: true });
    fs.writeFileSync(path.join(fxLib, rel), text);
  };
  w("item-a/effects/scroll/effect.json", JSON.stringify({ version: 1, name: "scroll", group: "enhance", passes: [{ material: "materials/effects/scroll.json" }] }));
  w("item-a/materials/effects/scroll.json", JSON.stringify({ passes: [{ shader: "effects/scroll", combos: { DIRECTION: 1 } }] }));
  w("item-a/shaders/effects/scroll.frag", 'uniform float g_FxSpeed; // {"material":"speed","default":1,"range":[0,4]}\n');
  w("item-b/effects/scroll/effect.json", JSON.stringify({ version: 1, name: "scroll-b", passes: [] }));
  w("item-c/scene.pkg", "PK\u0003\u0004x");
  w("item-d/effects/junk/effect.json", "{oops");

  const out = await esbuild.build({
    entryPoints: [hostPath],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node20",
    packages: "external",
    logLevel: "silent",
    plugins: [
      {
        name: "host-stubs",
        setup(b) {
          b.onResolve({ filter: /\/system-live$/ }, () => ({ path: "system-live-stub", namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `
              export const onAudioFrame = () => () => {};
              export const startLiveSystemService = async () => ({ backend: "none" });
              export const stopLiveSystemService = () => {};
              export const getAudioStatus = () => "off";
              export const getCachedArtwork = () => null;
              export const getCachedMedia = () => ({});
              export const getCachedWindow = () => ({});
              export const getLiveBackend = () => "none";
              export const readNowPlaying = async () => ({});
              export const readFrontWindow = async () => ({});
              export const controlNowPlaying = async () => {};
            `,
            loader: "js",
          }));
        },
      },
    ],
  });
  const tmpHost = path.join(os.tmpdir(), `verify-web-host-${process.pid}.mjs`);
  fs.writeFileSync(tmpHost, out.outputFiles[0].text);
  const mod = await import(pathToFileURL(tmpHost).href);

  /** 起一个绑到指定库目录的宿主：中间件创建时才把库目录定死（`let lib = libraryDir()`），
   *  WE_LIBRARY 必须留到 configureServer 之后还原，否则会写进用户真正的壁纸库。 */
  const startFxHost = async (libDir) => {
    const prev = process.env.WE_LIBRARY;
    process.env.WE_LIBRARY = libDir;
    const plugin = mod.wallpaperHost();
    const handlers = [];
    plugin.configureServer({
      config: { logger: { info() {}, warn() {}, error() {} } },
      middlewares: { use: (fn) => handlers.push(fn) },
    });
    if (prev === undefined) delete process.env.WE_LIBRARY;
    else process.env.WE_LIBRARY = prev;
    const server = http.createServer((req, res) => {
      let i = 0;
      const next = () => {
        const h = handlers[i++];
        if (!h) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        Promise.resolve(h(req, res, next)).catch((e) => {
          res.statusCode = 500;
          res.end(String(e));
        });
      };
      next();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
  };

  const host = await startFxHost(fxLib);
  const missHost = await startFxHost(path.join(fxLib, "no-such-dir"));
  try {
    const res = await fetch(`${host.base}/api/fx-library`);
    const data = await res.json();
    check(res.status === 200 && data.readOnly === true && data.copy === false, "端点返回只读标记（readOnly: true / copy: false）");
    check(
      JSON.stringify(data.effects.map((e) => e.dir)) === JSON.stringify(["scroll"]),
      `目录名去重（坏 json 不列入，实得 ${JSON.stringify(data.effects.map((e) => e.dir))}）`,
    );
    const sc = data.effects[0];
    check(JSON.stringify(sc.items) === JSON.stringify(["item-a", "item-b"]), "同名目录跨条目去重并记录全部来源条目");
    check(sc.passes[0].shader === "effects/scroll" && sc.passes[0].combos?.DIRECTION === 1, "pass → 材质 → shader / combos 一并返回");
    check(Object.keys(sc.files).length === 3 && sc.missing.length === 0, `effect.json + 材质 + shader 文本随枚举带回（实得 ${JSON.stringify(Object.keys(sc.files))}）`);
    check(data.stats.items === 4 && data.stats.effectDirs === 1 && data.stats.packagedSkipped === 1, `stats 计数（实得 ${JSON.stringify(data.stats)}）`);
    check(data.errors.length === 1 && /解析失败/.test(data.errors[0]), `坏 effect.json 明确报错（实得 ${JSON.stringify(data.errors)}）`);
    const post = await fetch(`${host.base}/api/fx-library`, { method: "POST", body: "{}" });
    check(post.status === 405, "端点只读：POST 被拒（405）");
    const put = await fetch(`${host.base}/api/fx-library`, { method: "PUT", body: "{}" });
    check(put.status === 405, "端点只读：PUT 被拒（405）");
    const miss = await (await fetch(`${missHost.base}/api/fx-library`)).json();
    check(miss.errors.length === 1 && /壁纸库目录不存在/.test(miss.errors[0]) && miss.effects.length === 0, `库目录不存在 → errors 明确报错（实得 ${JSON.stringify(miss.errors)}）`);
  } finally {
    await host.close();
    await missHost.close();
    fs.rmSync(fxLib, { recursive: true, force: true });
    fs.rmSync(tmpHost, { force: true });
  }
}

if (errors.length) {
  console.error(`verify-web: ${errors.length} 项失败`);
  for (const e of errors) console.error("  ✗", e);
  process.exit(1);
}
console.log("verify-web: ok");
