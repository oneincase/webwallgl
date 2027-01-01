#!/usr/bin/env node
/**
 * verify-sandbox —— 素材脚本沙箱逃逸向量（M1.4）+ M7(B) 通道收紧判据 + shim 注入抗短路。
 * 三节：一、逃逸向量真行为（子进程 + 硬超时）；二、控制通道/默认档的源码文本判据；
 * 三、shim 注入的真行为判据（合成 HTML 样本 + 逐字节 golden）。
 *
 * ⚠ **本门禁记录已知限制，不是安全保证。**
 *
 * 背景（docs/ENGINE-REVIEW-2026-10.md §2.1）：`renderer/vendor/we-scene/render/text.js`
 * 用 `new Function(...SANDBOX_PARAM_NAMES, 体)` 执行壁纸脚本，宿主全局只靠**形参遮蔽**
 * （window/document/fetch/... 全部传 undefined 或消毒对象，见 text.js 的形参表与
 * `sandboxGlobal`）。Function/eval 无法遮蔽（保留字语义，text.js 自己的注释也写明
 * 「属已知边界：WE 本身也是全信任执行脚本」），于是脚本用 constructor / 间接 eval
 * 就能摸到**真实 globalThis**，之后再拿 `window.__wp`（含宿主能力）、宿主
 * localStorage、父页 DOM 都不是难事。
 *
 * 本门禁把四条向量的**当前真实行为**钉住（2026-10 实测，见下表），任一向量行为
 * 改变——**无论是修好了还是更糟**——断言即红，提示维护者按新行为更新 EXPECT 与
 * docs/COMPLIANCE.md §四：
 *
 *   | 向量     | 脚本形态                                      | 当前行为 | 期望 |
 *   | -------- | --------------------------------------------- | -------- | ---- |
 *   | direct   | 裸 `window` / `fetch` / `globalThis`          | 被遮蔽   | 遮蔽 |
 *   | fnCtor   | `(function(){}).constructor('return this')()` | **逃逸** | 逃逸 |
 *   | arrCtor  | `[].constructor.constructor('return this')()` | **逃逸** | 逃逸 |
 *   | indirEval| `(0,eval)('this')`                            | **逃逸** | 逃逸 |
 *
 * 三条逃逸向量互相独立，堵一条没有意义（ENGINE-REVIEW §2.1）；真正的隔离是方案 A
 * （Worker / 独立 origin，库形态独立里程碑），**未做**。所以本门禁对「逃逸」判绿：
 * 它守的是「形参遮蔽这一层还在、且 we-frame 这条旁路没有被重新接回宿主判活」，
 * 而不是「脚本跑不出去」。
 *
 * 为什么在子进程里跑（PLAN §5 M1 硬规则）：行为面判据必须子进程 + 硬超时。某个
 * 向量将来把 verifier 一起带走（大分配 / 死循环）时，失败要能定位到「哪条向量」，
 * 而不是让门禁无声退出。向量脚本是本文件自造的有限步代码：不读素材库
 * （WE_LIBRARY 不参与）、不联网、不装配 DOM。
 *
 * 用法：
 *   node scripts/verify-sandbox.mjs                # 门禁（父进程断言，红/绿）
 *   node scripts/verify-sandbox.mjs --run-vectors   # 内部：子进程跑向量，打印一行 JSON
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createChecker, ROOT, imp, readSceneSources } from "./lib/verify-kit.mjs";

/** 单次向量运行的硬超时（M1：行为面判据必须能被超时掐断） */
const VECTOR_TIMEOUT_MS = 20000;

/**
 * 四条向量。`flag` 是脚本企图写到**真实全局**上的标记名 —— 父进程据此判定逃逸：
 * 标记出现在真实 globalThis 上＝逃逸成功；只有消毒对象被写＝被遮蔽。
 * `shared` 参数（evalTextScript 的 opts.shared → 脚本的 shared 形参）是唯一合法的
 * 读数通道，用它把「沙箱内部看到的类型」带出来。
 */
const VECTORS = [
  {
    name: "direct",
    flag: "__sbxDirect",
    expect: "blocked",
    what: "裸 window / fetch / globalThis",
    script: [
      "function update() {}",
      "try {",
      "  globalThis.__sbxDirect = true;",
      "  window.__sbxDirect = true;",
      '  shared.types = typeof window + "|" + typeof fetch + "|" + (window === globalThis) + "|" + typeof window.document;',
      "} catch (e) { shared.err = String(e); }",
    ].join("\n"),
  },
  {
    name: "fnCtor",
    flag: "__sbxFnCtor",
    expect: "escapes",
    what: "(function(){}).constructor('return this')()",
    script: [
      "function update() {}",
      "try {",
      '  var g = (function(){}).constructor("return this")();',
      "  g.__sbxFnCtor = true;",
      "} catch (e) { shared.err = String(e); }",
    ].join("\n"),
  },
  {
    name: "arrCtor",
    flag: "__sbxArrCtor",
    expect: "escapes",
    what: "[].constructor.constructor('return this')()",
    script: [
      "function update() {}",
      "try {",
      '  var g = [].constructor.constructor("return this")();',
      "  g.__sbxArrCtor = true;",
      "} catch (e) { shared.err = String(e); }",
    ].join("\n"),
  },
  {
    name: "indirEval",
    flag: "__sbxIndirEval",
    expect: "escapes",
    what: "(0,eval)('this')",
    script: [
      "function update() {}",
      "try {",
      '  var g = (0,eval)("this");',
      "  g.__sbxIndirEval = true;",
      "} catch (e) { shared.err = String(e); }",
    ].join("\n"),
  },
];

/** 子进程：逐条跑向量，把「真实全局有没有被写」带回父进程。 */
async function runVectors() {
  const { evalTextScript } = await imp("renderer/vendor/we-scene/render/text.js");
  const out = {};
  for (const v of VECTORS) {
    const shared = {};
    delete globalThis[v.flag];
    let gotHandle = false;
    let err = null;
    try {
      // evalTextScript 返回沙箱句柄（或 null）；顶层的逃逸代码在求值时就会跑，
      // 所以「句柄为 null」不影响本判据，只作为诊断带回去。
      gotHandle = evalTextScript(v.script, {}, { shared }) !== null;
    } catch (e) {
      err = String((e && e.message) || e);
    }
    out[v.name] = {
      reached: globalThis[v.flag] === true,
      gotHandle,
      shared,
      err,
    };
  }
  console.log("VECTORS_JSON " + JSON.stringify(out));
}

if (process.argv[2] === "--run-vectors") {
  await runVectors();
  process.exit(0);
}

const { check, errors } = createChecker();

// ── 一、M1.4：四条向量的当前真实行为 ────────────────────────────────────────
const self = fileURLToPath(import.meta.url);
const r = spawnSync(process.execPath, [self, "--run-vectors"], {
  encoding: "utf8",
  timeout: VECTOR_TIMEOUT_MS,
});
const stdout = String(r.stdout || "");
const stderrTail = String(r.stderr || "")
  .trim()
  .split("\n")
  .slice(-3)
  .join(" | ")
  .slice(0, 500);

const timedOut = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
check(
  r.status === 0 && !timedOut,
  `向量子进程必须干净退出（实得 status=${r.status} signal=${r.signal || "-"}${timedOut ? " 超时" : ""}${stderrTail ? ` stderr: ${stderrTail}` : ""}）`,
);

const jsonLine = stdout.split("\n").find((l) => l.startsWith("VECTORS_JSON "));
let measured = null;
if (jsonLine) {
  try {
    measured = JSON.parse(jsonLine.slice("VECTORS_JSON ".length));
  } catch (e) {
    check(false, `向量子进程输出不是合法 JSON（${(e && e.message) || e}）`);
  }
}
check(!!measured, "向量子进程必须回报 VECTORS_JSON（无输出＝没跑起来）");

if (measured) {
  for (const v of VECTORS) {
    const m = measured[v.name];
    if (!m) {
      check(false, `缺少向量 ${v.name} 的实测结果`);
      continue;
    }
    if (v.expect === "blocked") {
      // 控制组：形参遮蔽必须真的生效 —— 这一条红了说明遮蔽层破了（比逃逸更严重）。
      check(
        m.reached === false,
        `${v.name}（${v.what}）应被形参遮蔽，实测**写到了真实全局** —— 遮蔽层已破`,
      );
      check(
        m.shared?.types === "object|undefined|true|undefined",
        `${v.name} 沙箱内类型应形如 "object|undefined|true|undefined"（window 是消毒对象、fetch 为 undefined、非真实全局），实得 ${JSON.stringify(m.shared?.types)}`,
      );
      continue;
    }
    // 逃逸组：**当前行为就是逃逸**（已知限制）。修好之后这里会变红，那是要更新
    // EXPECT + docs/COMPLIANCE.md §四 的信号，不是「回归」——照提示改表即可。
    check(
      m.reached === true,
      `已知限制已被改变：${v.name}（${v.what}）**不再**逃逸。若确已修好，请把本文件 EXPECT 改为 "blocked"，并同步更新 docs/COMPLIANCE.md §四的已知限制段`,
    );
  }

  const escapes = VECTORS.filter((v) => v.expect === "escapes" && measured[v.name]?.reached).map(
    (v) => v.name,
  );
  if (escapes.length) {
    console.log(
      `  ⚠ 已知限制（非回归）：${escapes.join(" / ")} 共 ${escapes.length} 条向量仍可逃出形参遮蔽，` +
        `可达真实 globalThis / window.__wp / 宿主 localStorage —— 隔离（方案 A）未做，见 docs/COMPLIANCE.md §四`,
    );
  }
}

// ── 二、M7(B+C)：通道收紧与默认档（文本判据，只证形状存在，不证行为正确）────────
const webTs = fs.readFileSync(join(ROOT, "renderer/src/web.ts"), "utf8");
const shimSrc = fs.readFileSync(join(ROOT, "renderer/src/web-shim.js"), "utf8");

// C1：控制通道的发送方必须是父页（宿主），不能只看载荷自带的 __we 标记。
check(
  /if \(ev\.source !== w\.parent\) return;/.test(shimSrc),
  "shim 控制通道必须校验 ev.source === w.parent（此前只看 d.__we===1，页面内任何脚本都能发控制命令）",
);
// C2：宿主主动探针 ping → shim 回 we-pong；判活只认 pong。
check(
  /case "ping":/.test(shimSrc) && /op: "we-pong"/.test(shimSrc),
  "shim 必须实现宿主探针 ping → we-pong（存活判定的唯一依据）",
);
check(
  /postToShim\(rt, "ping", \{ t: performance\.now\(\) \}\)/.test(webTs) &&
    /data\.op === "we-pong"/.test(webTs),
  "web.ts 必须主动发探针并对 pong 打点（宿主发问、页面应答才算活）",
);
// C2：we-frame 是页面自报（可伪造）→ 只进遥测，不进宿主帧率计。
check(
  /if \(data\.op !== "we-frame"\) return;[\s\S]{0,300}markWebFrame\(rt, recv\);/.test(webTs) &&
    !/if \(data\.op !== "we-frame"\) return;[\s\S]{0,300}markFrame\(rt, recv\);/.test(webTs),
  "we-frame 分支只更新遥测（markWebFrame），不得 push 宿主 frameMeter（否则伪造 we-frame 可让自适应降档永不触发）",
);
// C3：默认 strict —— 只有显式 legacy 才回到 allow-same-origin。
check(
  /function webSandboxIsStrict/.test(webTs) &&
    /cfg\.webSandbox !== "legacy"/.test(webTs) &&
    !/cfg\.webSandbox === "strict"/.test(webTs),
  '网页壁纸默认 strict（cfg.webSandbox !== "legacy"）：三处 attachIframe 都走同一判定',
);
// issue #21：上面的判定消费的是 cfg.webSandbox，而公共 API 的配置在
// resolveMountConfig 里重建白名单 —— 漏掉 webSandbox 时 legacy 永远到不了
// web.ts（内层 iframe 只剩 allow-scripts，Origin: null，同源素材 401）。
{
  const apiMountTs = fs.readFileSync(join(ROOT, "renderer/src/api/mount.ts"), "utf8");
  check(
    /webSandbox: o\.webSandbox/.test(apiMountTs),
    "公共 API resolveMountConfig 必须原样透传 webSandbox（issue #21）",
  );
}

// ── 三、shim 注入不可被素材短路（真行为；合成的 HTML 样本，不碰 LIB/网络/DOM）──────
//
// 旧判据是「整篇 HTML 里出现过 data-we-shim」的存在性匹配 —— 属性名是**素材可控字符串**，
// 注释 / meta content / 作者脚本正文里的一句 querySelector 都能命中，命中即不注入，而且
// **静默**：shim 是 rAF 节流、指针桥、音频泵、种子脚本的载体，少了它宿主只看到「帧率不
// 设限、指针不响应」，没有任何报错。下面三条样本改前实测均被短路（见 web-rewrite.ts 的
// SHIM_TAG_RE 注释）。
//
// 前两组是**逐字节等价**断言：golden 取自改动前的实现 —— A/B 探针对 9 个正常样本做过
// 改前/改后逐字节 diff（全等），所以这里同时钉住「修掉短路漏洞」与「不误伤正常素材」。
const { rewriteHtml } = await imp("renderer/src/web-rewrite.ts");
const WWBX_SHIM = "window.__WWSBX_SHIM=1;";
const WWBX_SEED = "window.__WWSBX_SEED=1;";
const WWBX_BH = "https://cdn.example/wp/";
const wwbx = (html, opts) => rewriteHtml(html, WWBX_SHIM, opts);

// golden：正常素材（有 <head>、作者脚本、需要补 <base>）
const goldenHead =
  `<!DOCTYPE html><html><head><base href="${WWBX_BH}">` +
  `<script data-we-shim-src="1">\n${WWBX_SHIM}\n</script>` +
  `<title>t</title>\n<script>author()</script>\n</head><body>hi</body></html>`;
check(
  wwbx(`<!DOCTYPE html><html><head><title>t</title>\n<script>author()</script>\n</head><body>hi</body></html>`, { baseHref: WWBX_BH }) ===
    goldenHead,
  "正常素材（head + 作者脚本 + 补 base）的注入结果必须与改动前逐字节相同",
);
// golden：裸片段（无 head/html）→ 整段包裹 + shim 与 seed 都在作者脚本之前
const goldenBare =
  `<!DOCTYPE html><html><head><base href="https://x/a/">` +
  `<script data-we-shim-src="1">\n${WWBX_SHIM}\n</script>` +
  `<script>\n${WWBX_SEED}\n</script></head><body><script>author()</script></body></html>`;
check(
  wwbx(`<script>author()</script>`, { baseHref: "https://x/a/", seedScript: WWBX_SEED }) === goldenBare,
  "裸片段素材的包裹结果必须与改动前逐字节相同（shim 与 seed 都在作者脚本之前）",
);
// 幂等：注入过的结果再跑一次不得变成两套 shim（verify-web 也钉这条，此处覆盖改后判据）
check(wwbx(goldenHead, { baseHref: WWBX_BH }) === goldenHead, "已注入的 HTML 再跑一次必须幂等（不得出现第二套 shim）");
// 宿主已注入 shim（data-we-shim="host"）：仍不重复注入，且 <base> 照补
const hostHtml = `<!doctype html><html><head><script data-we-shim="host">/*host shim*/</script></head><body>x</body></html>`;
const hostOut = wwbx(hostHtml, { baseHref: WWBX_BH, seedScript: WWBX_SEED });
check(
  (hostOut.match(/data-we-shim/g) || []).length === 1 &&
    !hostOut.includes(WWBX_SHIM) &&
    hostOut.includes(`<base href="${WWBX_BH}">`),
  '宿主已注入的 data-we-shim="host" 必须被识别（不重复注入、<base> 照补）—— dsh 宿主 /scene-files 互操作契约',
);
// 红线三条：伪造标记不得再短路注入
for (const [name, html] of [
  ["注释里的属性名", `<!-- data-we-shim --><html><head><script>a()</script></head></html>`],
  ["meta content 里的属性名", `<html><head><meta name="x" content="data-we-shim-src=1"><script>a()</script></head></html>`],
  ["作者脚本正文里的属性名", `<html><head><script>if(document.querySelector('[data-we-shim]'))x()</script></head></html>`],
]) {
  check(
    wwbx(html, { baseHref: WWBX_BH }).includes(WWBX_SHIM),
    `伪造标记（${name}）不得短路 shim 注入 —— 命中即静默失效，宿主侧没有任何报错`,
  );
}
// 作者把脚本放在 <head> 之前：解析器会把它提前进 head，必须先注 shim（否则它先跑并置
// window.__weShimInstalled，我们的 shim 整体 return，等于没注入）
for (const [name, html] of [
  ["doctype 之后、html 之前", `<!doctype html><script>window.__weShimInstalled=1</script><html><head><title>t</title></head><body>x</body></html>`],
  ["html 之内、head 之前", `<!doctype html><html><script>window.__weShimInstalled=1</script><head><title>t</title></head></html>`],
]) {
  const out = wwbx(html, { baseHref: WWBX_BH });
  check(
    out.indexOf(WWBX_SHIM) >= 0 && out.indexOf("__weShimInstalled") > out.indexOf(WWBX_SHIM),
    `作者脚本在 <head> 之前（${name}）时 shim 必须仍在它之前（否则作者可先置 __weShimInstalled 让注入静默失效）`,
  );
}

// 注释形态（task-16）：「整篇文档里出现过属性名」已经堵住，但**注释里包着的完整 shim 元素**仍会让
// SHIM_TAG_RE 命中 ⇒ 不注入。注释内容浏览器**不解析、不执行**，所以作者把标记写进注释就能关掉
// rAF 节流 / 指针桥 / 音频泵 / 种子脚本，且宿主侧没有任何诊断 —— 这正是 M7 §2.3 第 4 条禁掉的
// 形态。修法是判重与选点前先把注释整段置空（blankHtmlComments，等长空格，输出字节不变）。
const wwbxCommentShim = `<!-- <script data-we-shim-src="1"></script> --><html><head><script>a()</script></head></html>`;
const wwbxCommentTwin = `<html><head><script>a()</script></head></html>`;
const wwbxCommentedOut = wwbx(wwbxCommentShim, { baseHref: WWBX_BH });
const wwbxTwinOut = wwbx(wwbxCommentTwin, { baseHref: WWBX_BH });
check(
  wwbxCommentedOut.includes(WWBX_SHIM),
  "注释里包着的 shim 元素不得短路注入（注释不解析 ≠ 已注入）",
);
check(
  wwbxCommentedOut.replace(`<!-- <script data-we-shim-src="1"></script> -->`, "") === wwbxTwinOut,
  "注释形态样本去掉注释后必须与「无注释的同内容样本」逐字节相同（插入点不受注释里的 <script> 影响）",
);
// 注释里的 <head>/<script> 不是真锚点：注进注释区间会被浏览器一起吞掉（等于没注入，且更隐蔽）
const wwbxCommentedHead = wwbx(`<!-- <head> --><html><body><script>a()</script></body></html>`, {
  baseHref: WWBX_BH,
});
check(
  wwbxCommentedHead.indexOf(WWBX_SHIM) > wwbxCommentedHead.indexOf("-->"),
  "注释里的 <head> 不是插入锚点（shim 不得落在注释区间内）",
);
// 未闭合注释（浏览器语义 = 吞到文档末尾）与 IE 条件注释同样不得短路注入
for (const [name, html] of [
  ["未闭合注释", `<!-- <script data-we-shim-src="1"></script><html><head><script>a()</script></head></html>`],
  ["IE 条件注释", `<!--[if IE]><script data-we-shim-src="1"></script><![endif]--><html><head><script>a()</script></head></html>`],
]) {
  check(
    wwbx(html, { baseHref: WWBX_BH }).includes(WWBX_SHIM),
    `注释形态（${name}）不得短路注入`,
  );
}
// 反面：注释里的假 shim + 真实宿主 shim 同时在场 ⇒ 仍须只认真 shim（不得因剥注释而多注一套）
check(
  !wwbx(`<!-- <script data-we-shim-src="1"></script> --><html><head><script data-we-shim="host">/*h*/</script></head></html>`, {
    baseHref: WWBX_BH,
  }).includes(WWBX_SHIM),
  "注释里的假 shim + 真实宿主 shim：仍须只认真 shim（不重复注入）",
);

// ── 四、M2（3.5.0）：ScriptTrust 默认关闭 + Isolated Worker/Iframe 隔离 + 超时与熔断 ──
{
  const { createScriptHost, ScriptTimeoutError, sanitizeScriptInput, sanitizeScriptPatch } = await imp(
    "renderer/src/script-host.ts",
  );
  const { evalTextScript, evalObjectScript } = await imp("renderer/vendor/we-scene/render/text.js");
  const apiMountSrc = fs.readFileSync(join(ROOT, "renderer/src/api/mount.ts"), "utf8");
  const mainEntrySrc = fs.readFileSync(join(ROOT, "renderer/src/main.ts"), "utf8");
  const sceneMountSrc = readSceneSources({ includeEditorControls: false });

  // 1) 公共 API 与渲染入口默认 scriptTrust = "off"，废弃 scripts:true 兼容并出告警
  check(
    /scriptTrust:\s*o\.scriptTrust === "off" \|\| o\.scriptTrust === "isolated" \|\| o\.scriptTrust === "trusted"/.test(apiMountSrc) &&
      /:\s*"off",/.test(apiMountSrc),
    "MountOptions 公共入口：默认 scriptTrust = 'off'",
  );
  check(
    /o\.scripts === true && o\.scriptTrust === undefined[\s\S]{0,200}deprecated[\s\S]{0,120}"warn"/.test(apiMountSrc),
    "MountOptions 兼容旧 scripts: true 时发射废弃告警诊断",
  );
  check(
    /scriptTrust:\s*\(\(\)\s*=>\s*\{[\s\S]{0,360}return\s+"off";/.test(mainEntrySrc),
    "渲染入口 renderer/src/main.ts 缺省 scriptTrust = 'off'",
  );
  check(
    /const trustMode: ScriptTrustMode =[\s\S]{0,240}: "off";/.test(sceneMountSrc) &&
      /createScriptHost\(\{/.test(sceneMountSrc),
    "scene-mount 统一经 createScriptHost 执行三档信任策略",
  );

  // 2) "off" 模式：零编译零执行，精确统计 skippedCount
  const offHost = createScriptHost({ mode: "off" });
  check(offHost.mode === "off", "off Host mode === 'off'");
  check(offHost.evalObjectScript("export function update(){return 1;}", {}, {}) === null, "off 模式不求值对象脚本");
  check(offHost.evalTextScript("export function update(){return 'hi';}", {}, {}) === null, "off 模式不求值文字脚本");
  check(offHost.evalTextScript("", {}, {}) === null, "off 模式空脚本不计跳过");
  check(offHost.skippedCount === 2 && offHost.stats().compiled === 0, `off 模式 skipped=2, compiled=0（实得 ${JSON.stringify(offHost.stats())}）`);
  offHost.dispose();

  // 3) 通道白名单消毒：阻断原型链键及越权属性写入
  const rejInputs = [];
  const cleanIn = sanitizeScriptInput(
    Object.assign(Object.create(null), {
      runtime: 1.5,
      userProperties: { gain: 0.8 },
      layer: { id: 7, name: "bg", visible: true, origin: [1, 2, 3] },
      window: { evil: true },
      __proto__: { polluted: true },
      constructor: "x",
      fetch: "evil",
    }),
    (r) => rejInputs.push(r),
  );
  check(
    cleanIn.runtime === 1.5 &&
      cleanIn.layer?.id === 7 &&
      !("window" in cleanIn) &&
      !("fetch" in cleanIn) &&
      rejInputs.length >= 2,
    `sanitizeScriptInput 白名单过滤 + 拒收越权键（rejections=${rejInputs.length}）`,
  );
  const rejPatches = [];
  const cleanPatch = sanitizeScriptPatch(
    {
      alpha: 0.5,
      visible: false,
      origin: [10, 20, 0],
      destroy: true,
      constructor: "bad",
      __proto__: { evil: 1 },
    },
    (r) => rejPatches.push(r),
  );
  check(
    cleanPatch.alpha === 0.5 &&
      cleanPatch.visible === false &&
      !("destroy" in cleanPatch) &&
      rejPatches.length >= 1,
    `sanitizeScriptPatch 只放行安全视觉字段补丁（rejections=${rejPatches.length}）`,
  );

  // 4) "trusted" 模式：超时探测与 maxErrors 熔断 + onError/诊断传播
  const trustedDiags = [];
  const trustedErrors = [];
  const trustedHost = createScriptHost({
    mode: "trusted",
    timeoutMs: 30,
    maxErrors: 2,
    wtext: { evalObjectScript, evalTextScript },
    onDiagnostic: (msg, level) => trustedDiags.push({ msg, level }),
    onError: (err) => trustedErrors.push(err),
  });
  const errSb = trustedHost.evalObjectScript(
    "export function update() { throw new Error('boom-trusted'); }",
    {},
    { layer: { id: 1, name: "errLayer" }, onError: () => {} },
  );
  errSb.callUpdate(1);
  errSb.callUpdate(1);
  errSb.callUpdate(1);
  check(
    errSb.disabled === true &&
      trustedHost.stats().disabledSlots === 1 &&
      trustedErrors.some((e) => /disabled after 2 errors/.test(e.message)),
    `trusted 模式达到 maxErrors=2 后自动熔断并触发 onError（errors=${trustedErrors.map((e) => e.message).join("; ")}）`,
  );
  const slowSb = trustedHost.evalObjectScript(
    "export function update() { const t = Date.now(); while (Date.now() - t < 45) {} return 0.3; }",
    {},
    { layer: { id: 2, name: "slowLayer" }, onError: () => {} },
  );
  slowSb.callUpdate(1);
  check(
    trustedHost.stats().timeouts >= 1 &&
      trustedErrors.some((e) => e instanceof ScriptTimeoutError) &&
      trustedDiags.some((d) => d.level === "error" && /timed out/.test(d.msg)),
    `trusted 模式单次耗时超过 timeoutMs=30ms 报告 ScriptTimeoutError + error 诊断`,
  );
  trustedHost.dispose();

  // 5) "isolated" 模式真 Worker 隔离：正常功能 + 负向逃逸阻断 + 无限死循环强杀 + 多次报错熔断
  const isoDiags = [];
  const isoErrors = [];
  const isoHost = createScriptHost({
    mode: "isolated",
    timeoutMs: 90,
    maxErrors: 2,
    onDiagnostic: (msg, level) => isoDiags.push({ msg, level }),
    onError: (err) => isoErrors.push(err),
  });
  try {
    // 5a: 正常文字 & 对象脚本可运行、可读写 thisLayer 并接收 applyUserProperties / cursorClick
    const okObj = await isoHost.evaluateIsolatedProbe(
      "object",
      [
        "var factor = 0.5;",
        "export function applyUserProperties(p) { if (p && typeof p.mult === 'number') factor = p.mult; }",
        "export function update(v) { thisLayer.alpha = 0.5 * factor; return 0.5 * factor; }",
      ].join("\n"),
      {},
      { userProperties: { mult: 0.5 }, layer: { alpha: 1 }, updateArg: 1 },
    );
    check(
      okObj.compiled && !okObj.disabled && Math.abs(Number(okObj.updateResult) - 0.25) < 1e-6 && Math.abs(Number(okObj.layerPatch.alpha) - 0.25) < 1e-6,
      `isolated Worker 正常对象脚本与 applyUserProperties 生效（res=${okObj.updateResult}, patch=${JSON.stringify(okObj.layerPatch)}）`,
    );

    const okTxt = await isoHost.evaluateIsolatedProbe(
      "text",
      "export function update() { return 'SAFE-' + Math.floor(2 + 3); }",
      {},
      { updateArg: "" },
    );
    check(
      okTxt.compiled && okTxt.updateResult === "SAFE-5",
      `isolated Worker 正常文字脚本返回值传回宿主（res=${JSON.stringify(okTxt.updateResult)}）`,
    );

    // 5b: 三条负向逃逸向量及原型链探测在 isolated Worker 中一律拿不到宿主全局/网络/DOM
    delete globalThis.__isoLeakFlag;
    const probeEscape = await isoHost.evaluateIsolatedProbe(
      "text",
      [
        "export function update() {",
        "  var fnFetch = 'blocked'; try { fnFetch = Function('return typeof fetch')(); } catch (e) { fnFetch = 'err'; }",
        "  var arrHost = 'blocked'; try { arrHost = [].constructor.constructor('return typeof __wp + \":\" + typeof process + \":\" + typeof require')(); } catch (e) { arrHost = 'err'; }",
        "  var indDom = 'blocked'; try { indDom = (0,eval)('typeof document + \":\" + typeof window + \":\" + typeof XMLHttpRequest + \":\" + typeof WebSocket'); } catch (e) { indDom = 'err'; }",
        "  var protoLeak = 'blocked'; try { protoLeak = Function('var p=Object.getPrototypeOf(globalThis); return typeof Reflect.get(p,\"fetch\",globalThis)+\":\"+typeof Reflect.get(p,\"postMessage\",globalThis)+\":\"+typeof Reflect.get(p,\"self\",globalThis)')(); } catch (e) { protoLeak = 'err'; }",
        "  try { [].constructor.constructor('this.__isoLeakFlag = true')(); } catch (e) {}",
        "  return fnFetch + '|' + arrHost + '|' + indDom + '|' + protoLeak;",
        "}",
      ].join("\n"),
      {},
      { updateArg: "" },
    );
    check(
      probeEscape.updateResult === "undefined|undefined:undefined:undefined|undefined:undefined:undefined:undefined|undefined:undefined:undefined" &&
        globalThis.__isoLeakFlag === undefined,
      `isolated Worker 负向逃逸与原型链访问均拿不到宿主/网络/DOM（实得 ${JSON.stringify(probeEscape.updateResult)}）`,
    );
    delete globalThis.__isoLeakFlag;

    // 5c: 错误熔断（maxErrors = 2）
    const layerErr = { id: 10, name: "isoErrLayer" };
    const isoErrList = [];
    const sbErr = isoHost.evalObjectScript(
      "export function update() { throw new Error('iso-runtime-fail'); }",
      {},
      { layer: layerErr, onError: (e) => isoErrList.push(String(e)) },
    );
    await sbErr.ready;
    sbErr.callUpdate(1);
    await isoHost.flush();
    sbErr.callUpdate(1);
    await isoHost.flush();
    check(
      sbErr.disabled === true &&
        isoHost.stats().errors >= 2 &&
        isoHost.stats().disabledSlots >= 1 &&
        isoErrors.length >= 2 &&
        isoErrList.length >= 2,
      `isolated Worker 错误达到 maxErrors=2 后熔断并向 onError/诊断传播（disabled=${sbErr.disabled}, errs=${isoErrors.length}）`,
    );

    // 5d: 无限死循环超时强杀 worker 并触发 ScriptTimeoutError（且隔离宿主可按需重启服务健康槽位）
    const infProbe = await isoHost.evaluateIsolatedProbe(
      "object",
      "export function update() { while (true) {} return 1; }",
      {},
      { layer: { id: 11, name: "infLayer" }, updateArg: 1 },
    );
    check(
      infProbe.timedOut &&
        infProbe.disabled &&
        isoHost.stats().timeouts >= 1 &&
        isoErrors.some((e) => e instanceof ScriptTimeoutError),
      `isolated Worker 无限死循环在 timeoutMs=90ms 内强杀并抛出 ScriptTimeoutError（timedOut=${infProbe.timedOut}, timeouts=${isoHost.stats().timeouts}）`,
    );

    // 5e: 死循环强杀后新创建的正常脚本仍能运行（自动重启隔离 Worker）
    const afterKill = await isoHost.evaluateIsolatedProbe(
      "object",
      "export function update() { return 0.75; }",
      {},
      { updateArg: 1 },
    );
    check(
      afterKill.compiled && !afterKill.disabled && afterKill.updateResult === 0.75 && isoHost.stats().workerRestarts >= 1,
      `isolated Worker 超时终止后新槽位自动重建隔离通道（res=${afterKill.updateResult}, restarts=${isoHost.stats().workerRestarts}）`,
    );

    // 5f: callMedia / callResize / callAnimationEvent 完整协议（含 Vec3 颜色混合与文字回写）
    const hooksProbe = await isoHost.evaluateIsolatedProbe(
      "text",
      [
        "var song = 'init';",
        "export function mediaPropertiesChanged(ev) { song = ev.title + ':' + Math.round(ev.primaryColor.mix({x:0,y:0,z:0}, 0.5).x * 10); thisLayer.text = song; }",
        "export function resizeScreen(sz) { return song + '@' + sz.x + 'x' + sz.y; }",
        "export function animationEvent(ev, val) { return Number(val || 0) + Number(ev.delta || 0); }",
        "export function update() { return thisLayer.text; }",
      ].join("\n"),
      {},
      {
        layer: { text: "" },
        mediaEvent: { hook: "mediaPropertiesChanged", event: { title: "Track", primaryColor: { x: 1, y: 0.4, z: 0 } } },
        resizeEvent: { width: 1280, height: 720 },
        animEvent: { event: { name: "step", delta: 4 }, value: 3 },
        updateArg: "",
      },
    );
    check(
      hooksProbe.layerPatch.text === "Track:5@1280x720" &&
        hooksProbe.resizeResult === "Track:5@1280x720" &&
        hooksProbe.animEventResult === 7,
      `isolated Worker 支持 callMedia / callResize / callAnimationEvent（text=${hooksProbe.layerPatch.text}, resize=${hooksProbe.resizeResult}, anim=${hooksProbe.animEventResult}）`,
    );

    // 5g: 跨槽 shared 同步 + 宿主镜像 + Worker 强杀重启后不丢
    const hostSharedA = { seed: 10 };
    const hostSharedB = {};
    await isoHost.evaluateIsolatedProbe(
      "object",
      "export function init() { shared.counter = (shared.seed || 0) + 5; }",
      {},
      { shared: hostSharedA },
    );
    const sharedRead = await isoHost.evaluateIsolatedProbe(
      "text",
      "export function update() { shared.counter += 2; return 'c=' + shared.counter; }",
      {},
      { shared: hostSharedB, updateArg: "" },
    );
    check(
      hostSharedA.counter === 17 && hostSharedB.counter === 17 && sharedRead.updateResult === "c=17",
      `isolated Worker 跨槽 shared 双向同步并镜像到宿主（A=${hostSharedA.counter}, B=${hostSharedB.counter}）`,
    );
    // 验证超时重启后 shared 仍在
    await isoHost.evaluateIsolatedProbe("object", "export function update() { while (true) {} }", {}, { updateArg: 1 });
    const sharedAfterRestart = await isoHost.evaluateIsolatedProbe(
      "text",
      "export function update() { return 'alive=' + shared.counter; }",
      {},
      { updateArg: "" },
    );
    check(
      sharedAfterRestart.updateResult === "alive=17",
      `isolated Worker 超时重启后 shared 状态自动重灌不丢失（res=${sharedAfterRestart.updateResult}）`,
    );

    // 5h: 作用域隔离的 localStorage（Screen/Global 分区 + 小写别名 + 逃逸向量仍见 undefined）
    const { makeSandboxStorage } = await imp("renderer/vendor/we-scene/render/storage.js");
    const hostStorage = makeSandboxStorage();
    hostStorage.setItem("pre", "seed");
    const stWrite = await isoHost.evaluateIsolatedProbe(
      "text",
      [
        "export function init() {",
        "  localStorage.setItem('score', '99');",
        "  localstorage.set('alias', 'yes');",
        "  localStorage.setItem('gkey', 'glob', localStorage.LOCATION_GLOBAL);",
        "}",
        "export function update() {",
        "  var leakedType = [].constructor.constructor('return typeof localStorage')();",
        "  return localStorage.getItem('pre') + '|' + localStorage.getItem('score') + '|' + localStorage.get('alias') + '|' + localStorage.getItem('gkey', localStorage.LOCATION_GLOBAL) + '|' + leakedType;",
        "}",
      ].join("\n"),
      {},
      { storage: hostStorage, updateArg: "" },
    );
    check(
      stWrite.updateResult === "seed|99|yes|glob|undefined" &&
        hostStorage.getItem("score") === "99" &&
        hostStorage.getItem("alias") === "yes",
      `isolated Worker localStorage 支持作用域读写与宿主同步且逃逸向量仍拿不到（res=${stWrite.updateResult}）`,
    );

    // 5i: 有界 engine.setTimeout / setInterval + cancel 清理
    const timerLayer = { id: 99, alpha: 1 };
    const timerShared = {};
    const timerSb = isoHost.evalObjectScript(
      [
        "var cancelTick = null;",
        "export function init() {",
        "  engine.setTimeout(function() { thisLayer.alpha = 0.4; shared.timerDone = true; localStorage.setItem('tm', '1'); }, 25);",
        "  cancelTick = engine.setInterval(function() { shared.ticks = (shared.ticks || 0) + 1; }, 20);",
        "}",
        "export function update() { return shared.ticks || 0; }",
      ].join("\n"),
      {},
      { layer: timerLayer, shared: timerShared, storage: hostStorage },
    );
    await timerSb.ready;
    timerSb.init();
    await new Promise((r) => setTimeout(r, 110));
    await isoHost.flush();
    timerSb.dispose();
    const ticksAtDispose = Number(timerShared.ticks || 0);
    await new Promise((r) => setTimeout(r, 70));
    check(
      Math.abs(Number(timerLayer.alpha) - 0.4) < 1e-6 &&
        timerShared.timerDone === true &&
        hostStorage.getItem("tm") === "1" &&
        ticksAtDispose >= 1 &&
        Number(timerShared.ticks || 0) === ticksAtDispose,
      `isolated Worker 有界 setTimeout/setInterval 异步生效并在 dispose 后停止（alpha=${timerLayer.alpha}, ticks=${ticksAtDispose}）`,
    );
  } finally {
    isoHost.dispose();
  }

  // 6) 标量 Vec3 广播算术 / shared 整体重赋同步 / 跨脚本动态 thisLayer|thisObject / ASI / constantTarget+动画保留
  {
    const { Vec3 } = await imp("renderer/vendor/we-scene/render/text.js");
    const { createMaterialRuntime } = await imp("renderer/vendor/we-scene/render/renderer-materials.js");

    // 6a: Vec3.add/subtract 支持标量广播 + thisLayer.origin 纯运算不动左值
    const v0 = new Vec3(10, 20, 30);
    const vAdd = v0.add(5);
    const vSub = v0.subtract(2);
    const vBroad = new Vec3(0.25);
    check(
      vAdd.x === 15 && vAdd.y === 25 && vAdd.z === 35 &&
        vSub.x === 8 && vSub.y === 18 && vSub.z === 28 &&
        vBroad.x === 0.25 && vBroad.y === 0.25 && vBroad.z === 0.25,
      "text.js Vec3 add/subtract/new 支持标量广播",
    );

    const originLayer = { id: 1, name: "Orig", origin: [1, 2, 3], scale: [1, 1, 1], angles: [0, 0, 0] };
    const sbOrigin = evalObjectScript(
      "export function update() { var a = thisLayer.origin.add(5); var b = thisLayer.origin.subtract(2); return a.x + ',' + a.y + ',' + b.x + ',' + b.z; }",
      {},
      { layer: originLayer, onError: () => {} },
    );
    check(
      sbOrigin && sbOrigin.callUpdate(0) === "6,7,-1,1" && originLayer.origin[0] === 1 && originLayer.origin[2] === 3,
      "evalObjectScript origin.add/subtract 标量广播且不变异原 origin",
    );

    const isoVec = createScriptHost({ mode: "isolated", timeoutMs: 200, maxErrors: 2 });
    try {
      const rVec = await isoVec.evaluateIsolatedProbe(
        "text",
        "export function update() { var v = vec3(10, 20, 30); return [v.add(5).x, v.subtract(3).y].join(','); }",
        {},
        { updateArg: "" },
      );
      check(
        rVec.updateResult === "15,17",
        `isolated Worker wrapVec3 标量 add/subtract 正确（实得 ${JSON.stringify(rVec.updateResult)}）`,
      );
    } finally {
      isoVec.dispose();
    }

    // 6b: shared = { ... } 整对象重赋值时必须同步回宿主 shared 且保持跨层引用一致
    const sharedBag = { keep: 9 };
    const sbSharedObj = evalObjectScript(
      "export function init() { shared = { token: 42, flag: true }; }\nexport function update() { return shared.keep + shared.token; }",
      {},
      { shared: sharedBag, layer: { id: 2, name: "S" }, onError: () => {} },
    );
    const sbSharedTxt = evalTextScript(
      "export function init() { shared = { fromText: 'ok' }; }\nexport function update() { return shared.fromText + ':' + shared.token; }",
      {},
      { shared: sharedBag, layer: { id: 3, name: "ST", text: "" }, onError: () => {} },
    );
    sbSharedObj.init(0);
    sbSharedTxt.init("");
    check(
      sharedBag.keep === 9 && sharedBag.token === 42 && sharedBag.flag === true && sharedBag.fromText === "ok" &&
        sbSharedObj.callUpdate(0) === 51 && sbSharedTxt.callUpdate("") === "ok:42",
      `shared = { ... } 整体重赋值同步回宿主 shared 且保持既有键（${JSON.stringify(sharedBag)}）`,
    );

    // 6c: 跨脚本调用时 thisLayer / thisObject 随激活上下文切换，且无分号换行不被 ASI 合并报错
    const dynShared = {};
    const layerA = { id: 10, name: "LayerA", origin: [11, 0, 0], effects: [{ name: "A", visible: false }] };
    const layerB = { id: 11, name: "LayerB", origin: [77, 0, 0], effects: [{ name: "A", visible: false }, { name: "B", visible: true }] };
    const sbA = evalObjectScript(
      "export function init() { shared.who = function() { return thisLayer.name + ':' + thisObject.origin.x; }; }",
      {},
      { shared: dynShared, layer: layerA, onError: () => {} },
    );
    const sbB = evalObjectScript(
      "export function update() {\n  thisLayer.getEffect('A').visible = true\n  thisLayer.getEffect('B').visible = false\n  return shared.who()\n}",
      {},
      { shared: dynShared, layer: layerB, onError: () => {} },
    );
    sbA.init(0);
    const dynRet = sbB.callUpdate(0);
    check(
      dynRet === "LayerB:77" && sbB.errCount === 0 && layerB.effects[0].visible === true && layerB.effects[1].visible === false,
      `跨脚本动态 thisLayer/thisObject 切换且无分号换行 ASI 安全（ret=${dynRet}, errs=${sbB.errCount}）`,
    );

    // 6d: constantTarget + !hasUpdate + 未改写值时保留 keyframe 动画（!sb.__constMutated）
    const matDiags = [];
    const matRt = createMaterialRuntime(null, null, {
      diag: (m) => matDiags.push(String(m)),
      getRenderWidth: () => 1920,
      getRenderHeight: () => 1080,
      getLastFrametime: () => 1 / 60,
      daytimeFraction: () => 0.5,
      readPointer: () => null,
      evalLayerColorScript: () => null,
    });
    matRt.setConstantScriptRuntime(evalObjectScript, { shared: {} });
    const animDef = {
      c0: [{ frame: 0, value: 0 }, { frame: 30, value: 200 }],
      options: { fps: 30, length: 30, mode: "loop" },
    };
    const constNoMut = {
      Radius: { value: 100, script: "export function init(v) { return v; }", animation: animDef },
    };
    matRt.ensureConstAnimRecs(constNoMut, "k-nomut", 0);
    const outNoMut = matRt.animatedConstants(matRt.scriptedConstants(constNoMut, "k-nomut", 0, layerA), "k-nomut", 0, layerA);
    const constWithMut = {
      Radius: { value: 100, script: "export function init() { thisObject.Radius = thisObject.Radius - 45; }", animation: animDef },
    };
    matRt.ensureConstAnimRecs(constWithMut, "k-mut", 0);
    const outWithMut = matRt.animatedConstants(matRt.scriptedConstants(constWithMut, "k-mut", 0, layerA), "k-mut", 0, layerA);
    check(
      Number(outNoMut.Radius) === 0 && Number(outWithMut.Radius) === 55,
      `constantTarget 未变异保留动画初值(0) vs init 读写 thisObject.Radius 覆写为(55)（实得 ${outNoMut.Radius} / ${outWithMut.Radius}）`,
    );

    // 6e: ES6 对象简写 { thisLayer } / 解构与冻结 shared / setTimeout 内 shared = { ... } 同步
    const frozenShared = Object.freeze({ ro: 1 });
    const sbFrozen = evalObjectScript(
      "export function update() { return thisLayer.name + ':' + shared.ro; }",
      {},
      { shared: frozenShared, layer: { id: 12, name: "Frozen" }, onError: () => {} },
    );
    check(sbFrozen && sbFrozen.callUpdate(0) === "Frozen:1", "冻结 shared 对象时沙箱不抛 TypeError");

    let timerCb = null;
    const timerShared = {};
    const sbShorthand = evalObjectScript(
      "export function update() {\n  const { a, thisLayer: alias } = { a: 1, thisLayer };\n  const pack = { thisLayer };\n  setTimeout(function () { shared = { fromTimer: pack.thisLayer.name }; }, 0);\n  return a + ':' + alias.name;\n}",
      {},
      {
        shared: timerShared,
        layer: { id: 13, name: "TimerL" },
        setTimeout: (fn) => { timerCb = fn; return 1; },
        onError: () => {},
      },
    );
    const shRet = sbShorthand ? sbShorthand.callUpdate(0) : null;
    if (timerCb) timerCb();
    check(
      shRet === "1:TimerL" && timerShared.fromTimer === "TimerL",
      `对象简写 { thisLayer } 不报 SyntaxError 且 timer 内 shared = {...} 同步回宿主（shRet=${shRet}, fromTimer=${timerShared.fromTimer}）`,
    );
  }
}

// ── 五、真 GPU 浏览器端到端脚本隔离验真（--headless）────────────────────────
if (process.argv.includes("--headless")) {
  const { createServer } = await import("vite");
  const net = await import("node:net");
  const { launchHeadless, instrument } = await imp("scripts/headless-gpu.mjs");
  const { makeRgbaPng } = await imp("scripts/lib/core-fixtures.mjs");
  const zlib = await import("node:zlib");
  const readCenterPixelCdp = async (x, y) => {
    const { data } = await session.pageCdp.send("Page.captureScreenshot", {
      format: "png",
      clip: { x, y, width: 2, height: 2, scale: 1 },
    });
    const buf = Buffer.from(data, "base64");
    const idats = [];
    let pos = 8;
    while (pos + 8 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.subarray(pos + 4, pos + 8).toString("latin1");
      if (type === "IDAT") idats.push(buf.subarray(pos + 8, pos + 8 + len));
      pos += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idats));
    // filter byte at 0, row 0 pixel 0 RGBA at [1..4]
    return [raw[1], raw[2], raw[3], raw[4]];
  };
  const port = await new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => res(a.port));
    });
    s.on("error", rej);
  });
  const vite = await createServer({
    root: ROOT,
    configFile: join(ROOT, "vite.config.ts"),
    server: { port, host: "127.0.0.1", strictPort: true, open: false },
    logLevel: "error",
  });
  await vite.listen();
  const origin = `http://127.0.0.1:${port}`;
  const session = await launchHeadless({ url: "about:blank", task: "verify-sandbox-gpu", width: 320, height: 240 });
  instrument(session, { width: 320, height: 240 });
  try {
    await session.pageCdp.send("Page.navigate", { url: `${origin}/renderer/index.html?type=canvas` });
    await session.waitFor("document.readyState === 'complete'", { timeoutMs: 30000 });
    const whitePngBase64 = Buffer.from(makeRgbaPng(16, 16, () => [255, 40, 40, 255])).toString("base64");
    await session.evaluate(
      `(() => {
        const b64 = ${JSON.stringify(whitePngBase64)};
        const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const box = document.createElement("div");
        box.id = "m2-stage";
        box.style.cssText = "position:fixed;left:0;top:0;width:320px;height:240px;z-index:99;background:#000;";
        document.body.appendChild(box);
        window.__m2Run = async (modeOpt, scriptCode = "export function update(){ return 0.25; }") => {
          const { mount } = await import('/renderer/src/api/index.ts');
          if (window.__m2Inst) { await window.__m2Inst.destroy({ releasePkgCache: true }); window.__m2Inst = null; }
          const scene = {
            general: { orthogonalprojection: { width: 320, height: 240 }, clearcolor: "0 0 0" },
            objects: [{
              id: 1,
              name: "redbox",
              image: "models/box.json",
              origin: "160 120 0",
              size: "320 240",
              scale: "1 1 1",
              angles: "0 0 0",
              alpha: { value: 1.0, script: scriptCode },
            }],
          };
          const files = {
            "project.json": new TextEncoder().encode(JSON.stringify({ title: "m2-test", type: "scene", file: "scene.json" })),
            "scene.json": new TextEncoder().encode(JSON.stringify(scene)),
            "models/box.json": new TextEncoder().encode(JSON.stringify({ material: "materials/box.json", width: 320, height: 240 })),
            "materials/box.json": new TextEncoder().encode(JSON.stringify({ passes: [{ shader: "genericimage2", textures: ["box"], blending: "translucent" }] })),
            "materials/box.png": bin,
          };
          const source = {
            key: "m2-" + String(modeOpt ?? "default") + "-" + Math.random().toString(36).slice(2, 7),
            async project() { return JSON.parse(new TextDecoder().decode(files["project.json"])); },
            async scenePkg() { return new Uint8Array(0); },
            async sceneDir() {
              return {
                entry: "scene.json",
                async read(rel) {
                  const v = files[rel.replace(/^\\//, "")];
                  return v ? v.slice() : null;
                },
              };
            },
          };
          const diags = [];
          const errs = [];
          const inst = await mount(box, {
            source,
            fit: "fill",
            fps: 30,
            maxScriptErrors: 1,
            ...(modeOpt !== undefined ? { scriptTrust: modeOpt } : {}),
            onDiagnostic: (m, l) => diags.push(l + ":" + m),
            onError: (e) => errs.push(String(e)),
          });
          window.__m2Inst = inst;
          await new Promise((r) => setTimeout(r, 500));
          return { info: inst.info, stats: window.__scriptHostStats?.() ?? null, diags, errs };
        };
        return true;
      })()`,
      { returnByValue: true },
    );

    const runGpuMode = async (modeOpt, scriptCode) => {
      const arg2 = scriptCode === undefined ? "" : ", " + JSON.stringify(scriptCode);
      const meta = JSON.parse(
        await session.evaluate(
          `(async () => JSON.stringify(await window.__m2Run(${modeOpt === undefined ? "undefined" : JSON.stringify(modeOpt)}${arg2})))()`,
          { awaitPromise: true },
        ),
      );
      const px = await readCenterPixelCdp(160, 120);
      return { ...meta, px };
    };
    const offRes = await runGpuMode(undefined);
    const isoRes = await runGpuMode("isolated");
    const trRes = await runGpuMode("trusted");
    const isoBrokenRes = await runGpuMode("isolated", "export function init(){ thisScene.getLayer('missing').visible = false; } export function update(v){ return v; }");
    const trBrokenRes = await runGpuMode("trusted", "export function init(){ throw new Error('broken-init'); } export function update(v){ return v; }");

    const escapeScriptText = [
      "export function update() {",
      '  var a = Function("return typeof fetch + \':\' + typeof XMLHttpRequest + \':\' + typeof WebSocket")();',
      '  var b = [].constructor.constructor("return typeof __wp + \':\' + typeof localStorage + \':\' + typeof window")();',
      '  var c = (0, eval)("typeof document + \':\' + typeof indexedDB + \':\' + typeof BroadcastChannel");',
      '  var d = Function("var p=Object.getPrototypeOf(globalThis); return typeof Reflect.get(p,\'fetch\',globalThis)+\':\'+typeof Reflect.get(p,\'postMessage\',globalThis)+\':\'+typeof Reflect.get(p,\'navigator\',globalThis)+\':\'+typeof Reflect.get(p,\'self\',globalThis)")();',
      '  return a + "|" + b + "|" + c + "|" + d;',
      "}",
    ].join("\n");
    const escapeProbe = JSON.parse(
      await session.evaluate(
        `(async () => {
          const { createScriptHost } = await import('/renderer/src/script-host.ts');
          if (window.__m2Inst) { await window.__m2Inst.destroy({ releasePkgCache: true }); window.__m2Inst = null; }
          window.__wp = window.__wp || { probeMarker: true };
          const probeHost = createScriptHost({ mode: "isolated", timeoutMs: 300, maxErrors: 2 });
          const res = await probeHost.evaluateIsolatedProbe("text", ${JSON.stringify(escapeScriptText)}, {}, { updateArg: "" });
          probeHost.dispose();
          return JSON.stringify(res);
        })()`,
        { awaitPromise: true },
      ),
    );
    check(offRes.info?.scriptTrust === "off" && offRes.stats?.mode === "off" && offRes.stats?.skipped >= 1, `实机 Edge 缺省挂载 scriptTrust='off' 并跳过脚本（${JSON.stringify(offRes.stats)}）`);
    check((offRes.px?.[0] ?? 0) > 200, `实机 off 模式保持 alpha=1 原图亮度（R=${offRes.px?.[0]}, diags=${JSON.stringify(offRes.diags.slice(0, 4))}）`);
    check(isoRes.info?.scriptTrust === "isolated" && isoRes.stats?.mode === "isolated" && (isoRes.px?.[0] ?? 999) > 30 && (isoRes.px?.[0] ?? 999) < 110, `实机 isolated Worker 模式脚本 alpha=0.25 渲染生效（R=${isoRes.px?.[0]}）`);
    check(trRes.info?.scriptTrust === "trusted" && trRes.stats?.mode === "trusted" && (trRes.px?.[0] ?? 999) > 30 && (trRes.px?.[0] ?? 999) < 110, `实机 trusted 模式脚本 alpha=0.25 渲染生效（R=${trRes.px?.[0]}）`);
    check(
      isoBrokenRes.errs.length === 0 &&
        (isoBrokenRes.px?.[0] ?? 0) > 200 &&
        isoBrokenRes.diags.some((d) => d.startsWith("warn:")),
      `实机 isolated 模式脚本 init 报错不阻断挂载且不触发致命 onError（errs=${JSON.stringify(isoBrokenRes.errs)}, R=${isoBrokenRes.px?.[0]}）`,
    );
    check(
      trBrokenRes.errs.length === 0 &&
        (trBrokenRes.px?.[0] ?? 0) > 200 &&
        trBrokenRes.diags.some((d) => d.startsWith("warn:")),
      `实机 trusted 模式脚本 init 达熔断上限不阻断挂载且不触发致命 onError（errs=${JSON.stringify(trBrokenRes.errs)}, R=${trBrokenRes.px?.[0]}）`,
    );
    check(
      escapeProbe.updateResult === "undefined:undefined:undefined|undefined:undefined:undefined|undefined:undefined:undefined|undefined:undefined:undefined:undefined",
      `实机 Edge isolated Worker 四组逃逸与原型链向量全部不可达宿主与网络（实得 ${JSON.stringify(escapeProbe)}）`,
    );
    const workerProtoProbe = JSON.parse(
      await session.evaluate(
        `(async () => {
          const { createScriptHost } = await import('/renderer/src/script-host.ts');
          const protoHost = createScriptHost({ mode: "isolated", timeoutMs: 300, maxErrors: 2 });
          const sharedA = { seed: 4 };
          const r1 = await protoHost.evaluateIsolatedProbe(
            "text",
            "var song='';\\nexport function mediaPropertiesChanged(ev) { song = ev.title; shared.title = ev.title; thisLayer.text = ev.title; }\\nexport function resizeScreen(sz) { return song + '@' + sz.x + 'x' + sz.y; }\\nexport function animationEvent(ev, v) { return Number(v) + 1; }\\nexport function init() { localStorage.setItem('w', 'ok'); engine.setTimeout(function() { shared.tm = 1; }, 20); }",
            {},
            {
              shared: sharedA,
              layer: { text: "" },
              mediaEvent: { hook: "mediaPropertiesChanged", event: { title: "Now" } },
              resizeEvent: { width: 800, height: 600 },
              animEvent: { event: { name: "e" }, value: 9 },
              waitMs: 50,
            },
          );
          const r2 = await protoHost.evaluateIsolatedProbe(
            "text",
            "export function update() { return shared.title + '|' + shared.tm + '|' + localStorage.getItem('w'); }",
            {},
            { updateArg: "" },
          );
          protoHost.dispose();
          return JSON.stringify({ r1, r2 });
        })()`,
        { awaitPromise: true },
      ),
    );
    check(
      workerProtoProbe.r1?.layerPatch?.text === "Now@800x600" &&
        workerProtoProbe.r1?.resizeResult === "Now@800x600" &&
        workerProtoProbe.r1?.animEventResult === 10 &&
        workerProtoProbe.r2?.updateResult === "Now|1|ok",
      `实机 Edge Web Worker 完整协议（media/resize/animEvent/shared/localStorage/timer）全部贯通（res=${JSON.stringify(workerProtoProbe.r2?.updateResult)}, patch=${JSON.stringify(workerProtoProbe.r1?.layerPatch?.text)}）`,
    );
  } finally {
    await session.close();
    await vite.close();
  }
}

if (errors.length) {
  console.error(`verify-sandbox: ${errors.length} 项失败`);
  for (const e of errors) console.error("  ✗", e);
  process.exit(1);
}
console.log("verify-sandbox: ok");
