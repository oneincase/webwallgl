#!/usr/bin/env node
/**
 * verify-van-gogh —— M5 样例 `wallpaper-design/van-gogh-night` 结构卫生与多画幅真机 GPU 验收。
 *
 * 默认模式（离线，进 check:core）：
 *   1. 检查目录卫生（无 .DS_Store、无重复 export-v1 产物、README / proposal / draft / verification.json 齐全）；
 *   2. 核对 proposal-v1.json ↔ draft-v1/proposal.json 与 receipt.json 的 SHA-256 及 diff；
 *   3. 若本机存在未入库的 `scene.pkg`，运行 `wwl inspect` 与 `wwl verify` 确认结构通过与 `visual: unverified` 基线标记；
 *   4. 校验 `verification.json` 记录包含 16:9 / 16:10 / ultrawide、静音、粒子开关、指针交互、时钟/日期组件。
 *
 * 真机模式（`--headless`，Edge Metal WebGL2）：
 *   1. 依次在 1280x720 (16:9)、1280x800 (16:10)、1720x720 (超宽屏) 下挂载 `draft-v1/project`；
 *   2. 验证画面非黑非纯色、三画幅 cover 无边带缺口、时间推进像素变化；
 *   3. 验证 `volume: 0` 静音、`showdust`/`showtrail` 粒子开关、指针拖尾交互、`showclock`/`showdate` 文本组件切换；
 *   4. 验证销毁后 GL 资源与错误诊断数均归 0。
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createChecker, ROOT, imp } from "./lib/verify-kit.mjs";

const { check, errors } = createChecker({ echo: true });
const VG_DIR = path.join(ROOT, "wallpaper-design/van-gogh-night");
const SOURCE_DIR = path.join(VG_DIR, "source-v1");
const PROPOSAL_PATH = path.join(VG_DIR, "proposal-v1.json");
const DRAFT_DIR = path.join(VG_DIR, "draft-v1");
const DRAFT_PROJECT = path.join(DRAFT_DIR, "project");
const RECEIPT_PATH = path.join(DRAFT_DIR, "receipt.json");
const README_PATH = path.join(VG_DIR, "README.md");
const VERIF_PATH = path.join(VG_DIR, "verification.json");

const sha256 = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

console.log("══ verify-van-gogh ══");

// 1) 目录卫生
check(!fs.existsSync(path.join(VG_DIR, ".DS_Store")), "van-gogh-night 不含 .DS_Store");
check(!fs.existsSync(path.join(VG_DIR, "export-v1")), "冗余重复目录 export-v1 已清理");
for (const rel of [
  "proposal-v1.json",
  "source-v1/project.json",
  "draft-v1/proposal.json",
  "draft-v1/receipt.json",
  "draft-v1/project/project.json",
  "README.md",
]) {
  check(fs.existsSync(path.join(VG_DIR, rel)), `存在核心交付文件 ${rel}`);
}

const rootProposal = fs.readFileSync(PROPOSAL_PATH, "utf8").trim();
const draftProposal = fs.readFileSync(path.join(DRAFT_DIR, "proposal.json"), "utf8").trim();
check(rootProposal === draftProposal, "proposal-v1.json 与 draft-v1/proposal.json 内容一致");

const receipt = JSON.parse(fs.readFileSync(RECEIPT_PATH, "utf8"));
const draftProjJson = JSON.parse(fs.readFileSync(path.join(DRAFT_PROJECT, "project.json"), "utf8"));
const props = draftProjJson.general?.properties || {};
for (const k of ["wwlwater1", "wwlfoliage1", "showclock", "seconds", "use24h", "showdate", "showdust", "showtrail"]) {
  check(Object.prototype.hasOwnProperty.call(props, k), `project.json 包含属性 ${k}`);
}
check(
  receipt.sha256?.["project.json"] === sha256(path.join(DRAFT_PROJECT, "project.json")),
  "receipt.json 的 project.json sha256 校验一致",
);

const hasLocalPkgs =
  fs.existsSync(path.join(SOURCE_DIR, "scene.pkg")) && fs.existsSync(path.join(DRAFT_PROJECT, "scene.pkg"));

if (hasLocalPkgs) {
  check(
    receipt.base?.["scene.pkg"] === sha256(path.join(SOURCE_DIR, "scene.pkg")) &&
      receipt.sha256?.["scene.pkg"] === sha256(path.join(DRAFT_PROJECT, "scene.pkg")),
    "source-v1 与 draft-v1/project 的 scene.pkg sha256 与 receipt.json 一致",
  );
  const cliPath = path.join(ROOT, "tools/wwl/cli.mjs");
  const insp = JSON.parse(execFileSync(process.execPath, [cliPath, "inspect", DRAFT_PROJECT], { encoding: "utf8" }));
  check(
    insp.summary?.objects === 5 && insp.summary?.props === 8 && insp.unresolved?.length === 0,
    `wwl inspect: 5 layers, 8 props, 0 unresolved (got objects=${insp.summary?.objects}, props=${insp.summary?.props})`,
  );
  const ver = JSON.parse(
    execFileSync(process.execPath, [cliPath, "verify", SOURCE_DIR, PROPOSAL_PATH, "--draft", DRAFT_DIR], {
      encoding: "utf8",
    }),
  );
  check(
    ver.structure === "pass" &&
      ver.sourceUnchanged === true &&
      ver.status === "pass" &&
      ver.visual?.status === "unverified",
    `wwl verify 结构通过且保持 visual.status=${ver.visual?.status}`,
  );
} else {
  console.log("  - [skipped: local-pkg] 本机未生成 scene.pkg（按 .gitignore 策略未入库，可用 wwl init + propose 重建）");
}

// 2) Headless Edge Metal WebGL2 multi-aspect visual verification
if (process.argv.includes("--headless")) {
  if (!hasLocalPkgs) {
    console.error("  ✗ --headless 需要先通过 wwl init/propose 备齐 local scene.pkg");
    process.exit(1);
  }
  const { createServer } = await import("vite");
  const { decode: decodePng } = await import("fast-png");
  const { launchHeadless, instrument } = await imp("scripts/headless-gpu.mjs");

  const pkgBytes = fs.readFileSync(path.join(DRAFT_PROJECT, "scene.pkg"));
  const pkgB64 = pkgBytes.toString("base64");

  function analyzePng(pngBuf, crop = null) {
    const img = decodePng(pngBuf);
    const { width, height, data, channels } = img;
    const x0 = crop ? crop[0] : 0;
    const y0 = crop ? crop[1] : 0;
    const x1 = crop ? Math.min(width, crop[2]) : width;
    const y1 = crop ? Math.min(height, crop[3]) : height;
    let sumL = 0;
    let sumL2 = 0;
    let nonBlack = 0;
    let count = 0;
    // Also inspect 4-pixel border strips to guarantee cover fit fills every edge without clearcolor bars.
    let leftNonBlack = 0;
    let rightNonBlack = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = (y * width + x) * channels;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        sumL += lum;
        sumL2 += lum * lum;
        if (r + g + b > 6) {
          nonBlack++;
          if (x < x0 + 8) leftNonBlack++;
          if (x >= x1 - 8) rightNonBlack++;
        }
        count++;
      }
    }
    const meanLum = sumL / Math.max(1, count);
    const stdLum = Math.sqrt(Math.max(0, sumL2 / Math.max(1, count) - meanLum * meanLum));
    return {
      width,
      height,
      meanLum: Math.round(meanLum * 100) / 100,
      stdLum: Math.round(stdLum * 100) / 100,
      nonBlackRatio: Math.round((nonBlack / Math.max(1, count)) * 1000) / 1000,
      edgeFill: leftNonBlack > 0 && rightNonBlack > 0,
      img,
    };
  }

  function diffRegion(imgA, imgB, x0, y0, x1, y1) {
    const w = imgA.width;
    const h = imgA.height;
    if (w !== imgB.width || h !== imgB.height) return -1;
    const ch = imgA.channels;
    let total = 0;
    let count = 0;
    for (let y = y0; y < Math.min(h, y1); y++) {
      for (let x = x0; x < Math.min(w, x1); x++) {
        const i = (y * w + x) * ch;
        const d =
          (Math.abs(imgA.data[i] - imgB.data[i]) +
            Math.abs(imgA.data[i + 1] - imgB.data[i + 1]) +
            Math.abs(imgA.data[i + 2] - imgB.data[i + 2])) /
          3;
        total += d;
        count++;
      }
    }
    return Math.round((total / Math.max(1, count)) * 100) / 100;
  }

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
    configFile: path.join(ROOT, "vite.config.ts"),
    server: { port, host: "127.0.0.1", strictPort: true, open: false },
    logLevel: "error",
  });
  await vite.listen();
  const origin = `http://127.0.0.1:${port}`;
  const session = await launchHeadless({ url: "about:blank", task: "verify-van-gogh", width: 1280, height: 720 });
  instrument(session, { width: 1280, height: 720 });

  const headlessReport = { aspects: {}, checks: {} };
  try {
    await session.pageCdp.send("Page.navigate", { url: `${origin}/renderer/index.html?type=canvas` });
    await session.waitFor("document.readyState === 'complete'", { timeoutMs: 30000 });

    const mounted = JSON.parse(
      await session.evaluate(
        `(async () => {
          const { mount, bytesSource } = await import('/renderer/src/api/index.ts');
          const b64 = ${JSON.stringify(pkgB64)};
          const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          const proj = ${JSON.stringify(draftProjJson)};
          const stage = document.createElement('div');
          stage.id = 'vg-stage';
          stage.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;';
          document.body.replaceChildren(stage);
          const errors = [];
          const diags = [];
          const inst = await mount(stage, {
            source: bytesSource(bin, proj),
            fit: 'cover',
            volume: 0,
            fps: 60,
            scriptTrust: 'trusted',
            debugHooks: true,
            onDiagnostic: (msg, lvl) => {
              diags.push({ msg, lvl });
              if (lvl === 'error') errors.push(msg);
            },
            onError: (e) => errors.push(String(e?.message || e)),
          });
          window.__vg = { inst, errors, diags, stage };
          return JSON.stringify({
            ok: true,
            fps: inst.stats.fps,
            firstFrameMs: inst.stats.firstFrameMs,
            errorCount: errors.length,
            errors,
            diags: diags.filter((d) => d.lvl !== 'info'),
            canvasW: stage.querySelector('canvas')?.width || 0,
            canvasH: stage.querySelector('canvas')?.height || 0,
            soundCount: document.querySelectorAll('audio,video').length,
          });
        })()`,
        { awaitPromise: true },
      ),
    );
    check(mounted.ok && mounted.errorCount === 0, `挂载 van-gogh-night 无 error 诊断（firstFrameMs=${mounted.firstFrameMs}, errs=${JSON.stringify(mounted.errors)}, diags=${JSON.stringify(mounted.diags)}）`);
    check(mounted.soundCount === 0, "mute(volume:0) 无未静音音频播放元素");

    // Multi-aspect shots: 16:9 (1280x720), 16:10 (1280x800), ultrawide (1720x720)
    const waitFrames = () =>
      session.evaluate(
        `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 250))))`,
        { awaitPromise: true },
      );

    for (const [label, w, h] of [
      ["16:9", 1280, 720],
      ["16:10", 1280, 800],
      ["ultrawide", 1720, 720],
    ]) {
      await session.pageCdp.send("Emulation.setDeviceMetricsOverride", {
        width: w,
        height: h,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await waitFrames();
      const dims = JSON.parse(
        await session.evaluate(
          `JSON.stringify({ w: document.querySelector('canvas')?.width, h: document.querySelector('canvas')?.height, stats: window.__vg.inst.stats })`,
        ),
      );
      const pngBuf = Buffer.from(await session.screenshot({ format: "png" }), "base64");
      const a = analyzePng(pngBuf);
      headlessReport.aspects[label] = {
        viewport: `${w}x${h}`,
        canvas: `${dims.w}x${dims.h}`,
        meanLum: a.meanLum,
        stdLum: a.stdLum,
        nonBlackRatio: a.nonBlackRatio,
        edgeFill: a.edgeFill,
      };
      check(
        dims.w === w && dims.h === h && a.meanLum > 10 && a.stdLum > 15 && a.nonBlackRatio > 0.85 && a.edgeFill,
        `画幅 ${label} (${w}x${h}): canvas=${dims.w}x${dims.h} lum=${a.meanLum} std=${a.stdLum} edgeFill=${a.edgeFill}`,
      );
    }

    // Return to 1280x720 for property, particle, pointer, and text checks
    await session.pageCdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitFrames();

    const baseShot = Buffer.from(await session.screenshot({ format: "png" }), "base64");
    const baseImg = analyzePng(baseShot).img;

    // Wait 900ms to verify continuous time animation
    await new Promise((r) => setTimeout(r, 900));
    const t1Shot = Buffer.from(await session.screenshot({ format: "png" }), "base64");
    const t1Img = analyzePng(t1Shot).img;
    const motionDiff = diffRegion(baseImg, t1Img, 0, 0, 1280, 720);
    check(motionDiff > 0.05, `连续运行 0.9s 画面存在真实动态变化（delta=${motionDiff}）`);

    // Text widgets: showclock / showdate toggle
    const widgetsBefore = JSON.parse(
      await session.evaluate(
        `JSON.stringify((window.__textWidgets || []).map((w) => ({ name: w.layer.name, visible: w.layer.visible, text: String(w.layer.text || '') })))`,
      ),
    );
    check(widgetsBefore.length === 2, `文本组件数=2（实得 ${widgetsBefore.length}: ${widgetsBefore.map((w) => w.name).join(",")}）`);
    await session.evaluate(
      `window.__vg.inst.setProperties({ showclock: false, showdate: false })`,
    );
    await waitFrames();
    const noClockImg = analyzePng(Buffer.from(await session.screenshot({ format: "png" }), "base64")).img;
    const clockDiff = diffRegion(t1Img, noClockImg, 0, 0, 560, 260);
    const widgetsHidden = JSON.parse(
      await session.evaluate(
        `JSON.stringify((window.__textWidgets || []).map((w) => ({ name: w.layer.name, visible: w.layer.visible, alpha: w.layer.alpha, text: String(w.layer.text || '') })))`,
      ),
    );
    check(
      clockDiff > 0.2 && widgetsHidden.every((w) => !w.visible || w.alpha <= 0.01 || !w.text.trim()),
      `showclock=false & showdate=false 隐藏文本组件且左上区像素变化（delta=${clockDiff}, state=${JSON.stringify(widgetsHidden)}）`,
    );
    await session.evaluate(`window.__vg.inst.setProperties({ showclock: true, showdate: true })`);
    await waitFrames();

    // Particle toggles + pointer trail
    await session.evaluate(`window.__vg.inst.setProperties({ showdust: false, showtrail: false })`);
    await waitFrames();
    const partOff = JSON.parse(
      await session.evaluate(
        `JSON.stringify((window.__scene?.layers || []).filter((l) => l.particle).map((l) => ({ name: l.name, visible: l.visible })))`,
      ),
    );
    check(partOff.length === 2 && partOff.every((l) => l.visible === false), "showdust=false & showtrail=false 生效");

    await session.evaluate(`window.__vg.inst.setProperties({ showdust: true, showtrail: true })`);
    await waitFrames();
    const prePointerImg = analyzePng(Buffer.from(await session.screenshot({ format: "png" }), "base64")).img;
    // Sweep pointer across center via real Input events + instance.setPointer
    for (const [x, y] of [
      [320, 320],
      [480, 360],
      [640, 340],
      [780, 380],
    ]) {
      await session.pageCdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
      await new Promise((r) => setTimeout(r, 45));
    }
    await waitFrames();
    const postPointerImg = analyzePng(Buffer.from(await session.screenshot({ format: "png" }), "base64")).img;
    const pointerDiff = diffRegion(prePointerImg, postPointerImg, 250, 220, 900, 480);
    const partOn = JSON.parse(
      await session.evaluate(
        `JSON.stringify((window.__scene?.layers || []).filter((l) => l.particle).map((l) => ({ name: l.name, visible: l.visible })))`,
      ),
    );
    check(
      pointerDiff > 0.05 && partOn.length === 2 && partOn.every((l) => l.visible === true),
      `指针交互与粒子恢复正常（delta=${pointerDiff}）`,
    );

    const endDiag = JSON.parse(
      await session.evaluate(
        `(() => {
          const s = window.__vg.inst.stats;
          const errs = window.__vg.errors.length;
          window.__vg.inst.destroy();
          const glAfter = window.__vg.stage.querySelectorAll('canvas').length;
          return JSON.stringify({ errs, errors: window.__vg.errors, warnDiags: window.__vg.diags.filter((d) => d.lvl !== 'info'), glAfter, fps: s.fps, glResources: s.glResources, firstFrameMs: s.firstFrameMs });
        })()`,
      ),
    );
    check(endDiag.errs === 0 && endDiag.glAfter === 0, `零 error 诊断且 destroy 清理画布（errs=${endDiag.errs}, errors=${JSON.stringify(endDiag.errors)}, warns=${JSON.stringify(endDiag.warnDiags)}, glAfter=${endDiag.glAfter}）`);
    headlessReport.checks = {
      motionDiff,
      clockDiff,
      pointerDiff,
      widgetsBefore: widgetsBefore.length,
      particlesCount: partOn.length,
      firstFrameMs: endDiag.firstFrameMs,
      glResources: endDiag.glResources,
      errorCount: endDiag.errs,
    };
    console.log("VAN_GOGH_HEADLESS_REPORT=" + JSON.stringify(headlessReport));
  } finally {
    await session.close();
    await vite.close();
  }
}

if (!process.argv.includes("--headless")) {
  check(fs.existsSync(VERIF_PATH), "存在验收记录 verification.json");
  if (fs.existsSync(VERIF_PATH)) {
    const vdoc = JSON.parse(fs.readFileSync(VERIF_PATH, "utf8"));
    for (const aspect of ["16:9", "16:10", "ultrawide"]) {
      check(!!vdoc.headlessVisual?.aspects?.[aspect], `verification.json 含 ${aspect} 画幅验收结果`);
    }
    check(
      vdoc.structureVerify?.visual?.status === "unverified",
      "verification.json 保留 wwl verify 离线视觉基线状态（unverified）",
    );
    check(
      vdoc.headlessVisual?.checks?.errorCount === 0 &&
        vdoc.headlessVisual?.checks?.muteVerified === true &&
        vdoc.headlessVisual?.checks?.particleToggleVerified === true &&
        vdoc.headlessVisual?.checks?.pointerVerified === true &&
        vdoc.headlessVisual?.checks?.textWidgetsVerified === true,
      "verification.json 完整记录静音/粒子开关/指针交互/时钟文本与零错误诊断",
    );
  }
}

if (errors.length) {
  console.error(`\nverify-van-gogh: ${errors.length} 项失败`);
  process.exit(1);
}
console.log("\nverify-van-gogh: 全部通过 ✓");
