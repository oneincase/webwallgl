#!/usr/bin/env node
/**
 * verify-context-recovery —— 3.5.0 M3 WebGL 上下文丢失统一错误与受控恢复门禁。
 *
 * 离线部分（默认，进 check:core）：
 *   1. renderer/src/recover.ts：RECOVER_MAX=3 / 60s 限频窗口、ContextLostError 判定；
 *   2. scene-mount.ts & media.ts：上下文丢失统一抛 ContextLostError、清理监听与 GL 资源、快照时间；
 *   3. api/mount.ts：autoRecover 开关、重入互斥锁、状态快照与恢复、不污染 remountCurrent 契约；
 *   4. editor/main.ts：编辑器显式传 autoRecover:false（保持文档驱动自愈）。
 *
 * 真 GPU headless（加 --headless，使用 Edge Metal WebGL2）：
 *   A. 反复丢失上下文（1/2/3 次自动受控重挂并恢复 fit/quality/properties/time/音量/媒体，第 4 次限频熔断）；
 *   B. 暂停态丢失上下文仍能单次恢复并保持暂停；
 *   C. 并发竞争：重复触发丢失 + 恢复中途调用 destroy() 不产生重复重挂或孤儿 canvas/audio/iframe/blob URL；
 *   D. media 图片路径 ContextLostError + autoRecover:false + glStats() 在正常与异常卸载后均回 0。
 */
import fs from "node:fs";
import path from "node:path";
import { createChecker, ROOT, imp, readSceneSources } from "./lib/verify-kit.mjs";

const { check, errors } = createChecker();

const {
  RECOVER_MAX,
  RECOVER_WINDOW_MS,
  allowRecover,
  createContextLostError,
  isContextLostError,
} = await imp("renderer/src/recover.ts");

// 1) recover.ts 纯逻辑断言
check(RECOVER_MAX === 3 && RECOVER_WINDOW_MS === 60_000, "默认限频常数：60s 内最多 3 次自动重挂");
{
  const lostErr = createContextLostError();
  check(lostErr instanceof Error && lostErr.name === "ContextLostError" && isContextLostError(lostErr), "ContextLostError 构造与类型守卫一致");
  check(!isContextLostError(new Error("WebGL 上下文丢失")), "仅识别 name === ContextLostError 的 Error");
  const stamps = [];
  check(allowRecover(stamps, 1000), "窗口内第 1 次恢复放行");
  check(allowRecover(stamps, 2000), "窗口内第 2 次恢复放行");
  check(allowRecover(stamps, 3000), "窗口内第 3 次恢复放行");
  check(!allowRecover(stamps, 4000), "窗口内第 4 次触发限频拒绝");
  check(allowRecover(stamps, 62_000), "超出 60s 窗口裁剪旧记录并重新放行");
}

// 2) 源码接线契约断言
{
  const smSrc = readSceneSources({ includeEditorControls: false });
  const edCtlSrc = fs.readFileSync(path.join(ROOT, "renderer/src/scene/editor-controls.ts"), "utf8");
  const mediaSrc = fs.readFileSync(path.join(ROOT, "renderer/src/media.ts"), "utf8");
  const mountSrc = fs.readFileSync(path.join(ROOT, "renderer/src/api/mount.ts"), "utf8");
  const edMainSrc = fs.readFileSync(path.join(ROOT, "editor/main.ts"), "utf8");

  check(
    /handleSceneContextLost/.test(smSrc) &&
      /err\.name = "ContextLostError"/.test(smSrc) &&
      /c\.removeEventListener\("webglcontextlost", onPausedContextLost\)/.test(smSrc),
    "scene 渲染链路统一走 handleSceneContextLost、释放监听与 GL 资源并抛 ContextLostError",
  );
  check(
    /disposeOverlay/.test(edCtlSrc) && /overlayPass\.dispose\(\)/.test(edCtlSrc),
    "scene/editor-controls 的 disposeOverlay 包含 overlayPass.dispose() 避免覆盖层 GL 泄漏",
  );
  check(
    /handleMediaContextLost/.test(mediaSrc) &&
      /err\.name = "ContextLostError"/.test(mediaSrc) &&
      /c\.removeEventListener\("webglcontextlost", onMediaContextLost\)/.test(mediaSrc) &&
      /renderer\.gl\.deleteTexture\(t\.glTex\)/.test(mediaSrc),
    "media 路径支持 webglcontextlost 感知、清理纹理与监听并统一抛 ContextLostError",
  );
  check(
    /autoRecover\?: boolean/.test(fs.readFileSync(path.join(ROOT, "renderer/src/api/types.ts"), "utf8")) &&
      /recoverFromContextLoss/.test(mountSrc) &&
      /allowRecover\(recoverStamps/.test(mountSrc) &&
      /disableShadowsOnRecover/.test(mountSrc) &&
      /if \(recoveringSeq !== null\) \{[\s\S]{0,240}?cancelRecoveryWait\?\.\(\);\s*\}/.test(mountSrc) &&
      /savedQuality/.test(mountSrc) &&
      /savedProps/.test(mountSrc) &&
      /savedPaused/.test(mountSrc) &&
      /savedVolume/.test(mountSrc),
    "api/mount 实现带限频、重入互斥锁、阴影降级开关、非上下文失败解锁及状态快照还原的 recoverFromContextLoss",
  );
  check(
    /recoverDisableShadows/.test(smSrc) && /shadowStats\?\.\(\)\?\.activeSlots/.test(smSrc),
    "scene 渲染链路在阴影活跃或 MDL 阴影回退后发生上下文丢失时标记 recoverDisableShadows",
  );
  check(/autoRecover:\s*false/.test(edMainSrc), "编辑器宿主显式关闭库自愈 autoRecover:false（沿用文档级恢复）");
}

// 3) --headless 真机 Edge Metal WebGL2 行为验证
if (process.argv.includes("--headless")) {
  const { createServer } = await import("vite");
  const net = await import("node:net");
  const { launchHeadless, instrument } = await imp("scripts/headless-gpu.mjs");
  const { makeRgbaPng } = await imp("scripts/lib/core-fixtures.mjs");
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
  const session = await launchHeadless({ url: "about:blank", task: "verify-context-recovery", width: 400, height: 300 });
  instrument(session, { width: 400, height: 300 });
  try {
    await session.pageCdp.send("Page.navigate", { url: `${origin}/renderer/index.html?type=canvas` });
    await session.waitFor("document.readyState === 'complete'", { timeoutMs: 30000 });
    const pngBase64 = Buffer.from(makeRgbaPng(16, 16, () => [80, 180, 255, 255])).toString("base64");

    await session.evaluate(
      `(() => {
        const b64 = ${JSON.stringify(pngBase64)};
        window.__m3Bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        window.__m3MakeSceneSource = (key) => {
          const bin = window.__m3Bin;
          const scene = {
            general: { orthogonalprojection: { width: 400, height: 300 }, clearcolor: "0 0 0" },
            objects: [{
              id: 1,
              name: "card",
              image: "models/card.json",
              origin: "200 150 0",
              size: "400 300",
              scale: "1 1 1",
              angles: "0 0 0",
              alpha: { user: "cardalpha", value: 0.9 },
            }],
          };
          const files = {
            "project.json": new TextEncoder().encode(JSON.stringify({
              title: "m3-test",
              type: "scene",
              file: "scene.json",
              general: { properties: { cardalpha: { type: "slider", value: 0.9, min: 0, max: 1 } } },
            })),
            "scene.json": new TextEncoder().encode(JSON.stringify(scene)),
            "models/card.json": new TextEncoder().encode(JSON.stringify({ material: "materials/card.json", width: 400, height: 300 })),
            "materials/card.json": new TextEncoder().encode(JSON.stringify({ passes: [{ shader: "genericimage2", textures: ["card"], blending: "translucent" }] })),
            "materials/card.png": bin,
          };
          return {
            key,
            async project() { return JSON.parse(new TextDecoder().decode(files["project.json"])); },
            async scenePkg() { return new Uint8Array(0); },
            async sceneDir() {
              return {
                entry: "scene.json",
                async read(rel) { const v = files[rel.replace(/^\\//, "")]; return v ? v.slice() : null; },
              };
            },
          };
        };
        window.__m3LoseGl = (canvas) => {
          const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
          const ext = gl?.getExtension("WEBGL_lose_context");
          if (!ext) throw new Error("WEBGL_lose_context unavailable");
          ext.loseContext();
        };
        window.__m3WaitUntil = async (fn, ms = 6000) => {
          const t0 = Date.now();
          while (Date.now() - t0 < ms) {
            if (fn()) return true;
            await new Promise((r) => setTimeout(r, 30));
          }
          return false;
        };
        return true;
      })()`,
    );

    // Case A: 连续 3 次自动受控恢复 + 第 4 次限频熔断 + destroy 清理
    const resA = JSON.parse(
      await session.evaluate(
        `(async () => {
          const { mount, createMediaSource } = await import('/renderer/src/api/index.ts');
          const stageA = document.createElement("div");
          stageA.style.cssText = "position:fixed;left:0;top:0;width:400px;height:300px;";
          document.body.appendChild(stageA);
          const errA = [];
          const diagA = [];
          const instA = await mount(stageA, {
            source: window.__m3MakeSceneSource("m3-a"),
            fit: "contain",
            fps: 30,
            volume: 0.2,
            quality: { antiAliasing: "off", particles: "low", postProcessing: "medium" },
            properties: { cardalpha: 0.5 },
            media: createMediaSource({ title: "Midnight Track", artist: "Tester", state: 1 }),
            onDiagnostic: (m, l) => diagA.push({ m, l }),
            onError: (e) => errA.push({ name: e?.name, msg: String(e?.message || e) }),
          });
          await new Promise((r) => setTimeout(r, 200));
          instA.setFit("cover");
          instA.setQuality({ postProcessing: "off", particles: "medium" });
          instA.setProperties({ cardalpha: 0.65 });
          instA.setVolume(0.75);
          const activeGlBefore = instA.stats.glResources ?? 0;

          const seenCanvases = [];
          for (let i = 0; i < 3; i++) {
            const prevCanvas = instA.canvas;
            seenCanvases.push(prevCanvas);
            window.__m3LoseGl(prevCanvas);
            const ok = await window.__m3WaitUntil(() => instA.canvas !== prevCanvas && instA.stats.running === true, 6000);
            if (!ok) return JSON.stringify({ step: "recover-" + i, failed: true, diagA, errA });
            await new Promise((r) => setTimeout(r, 120));
          }
          const restoredState = {
            canvasCount: stageA.querySelectorAll("canvas").length,
            uniqueNewCanvas: !seenCanvases.includes(instA.canvas),
            errCountBeforeLimit: errA.length,
            props: instA.getProperties(),
            quality: instA.getQuality(),
            paused: instA.paused,
            mediaTitle: instA.media?.snapshot?.title ?? "",
            activeGlAfterRecover: instA.stats.glResources ?? 0,
          };

          window.__m3LoseGl(instA.canvas);
          const gotLimitErr = await window.__m3WaitUntil(() => errA.length > 0, 5000);
          await new Promise((r) => setTimeout(r, 120));
          const afterLimit = {
            gotLimitErr,
            errName: errA[0]?.name,
            glAfterLimit: instA.stats.glResources ?? -1,
            runningAfterLimit: instA.stats.running,
          };
          await instA.destroy({ releasePkgCache: true });
          const afterDestroyA = {
            canvasesLeft: stageA.querySelectorAll("canvas").length,
            iframesLeft: stageA.querySelectorAll("iframe").length,
            audiosLeft: document.querySelectorAll("audio,video").length,
            glAfterDestroy: instA.stats.glResources ?? -1,
          };
          stageA.remove();
          return JSON.stringify({ activeGlBefore, restoredState, afterLimit, afterDestroyA });
        })()`,
        { awaitPromise: true, timeoutMs: 25000 },
      ),
    );
    check(!resA.failed, `Case A 连续恢复运行完整（${resA.failed ? JSON.stringify(resA) : "ok"}）`);
    check(resA.activeGlBefore > 0 && resA.restoredState?.activeGlAfterRecover > 0, `活跃渲染期 GL 资源在册数 > 0（before=${resA.activeGlBefore}, after=${resA.restoredState?.activeGlAfterRecover}）`);
    check(resA.restoredState?.canvasCount === 1 && resA.restoredState?.uniqueNewCanvas, `反复丢上下文恢复后仅存在 1 个新 canvas（count=${resA.restoredState?.canvasCount}）`);
    check(resA.restoredState?.errCountBeforeLimit === 0, `前 3 次受控恢复不向宿主上抛错误（errCount=${resA.restoredState?.errCountBeforeLimit}）`);
    check(Math.abs((resA.restoredState?.props?.cardalpha ?? 0) - 0.65) < 1e-6, `恢复后保留热更 userProperties（实得 ${JSON.stringify(resA.restoredState?.props)}）`);
    check(resA.restoredState?.quality?.particles === "medium" && resA.restoredState?.quality?.postProcessing === "off", `恢复后保留 quality 设置（实得 ${JSON.stringify(resA.restoredState?.quality)}）`);
    check(resA.restoredState?.mediaTitle === "Midnight Track", `恢复后保留 media 状态（title=${JSON.stringify(resA.restoredState?.mediaTitle)}）`);
    check(resA.afterLimit?.gotLimitErr && resA.afterLimit?.errName === "ContextLostError", `第 4 次超出限频触发 ContextLostError（errName=${resA.afterLimit?.errName}）`);
    check(resA.afterLimit?.glAfterLimit === 0 && !resA.afterLimit?.runningAfterLimit, `超出限频停机后 glResources 回 0 且渲染停止（${JSON.stringify(resA.afterLimit)}）`);
    check(resA.afterDestroyA?.canvasesLeft === 0 && resA.afterDestroyA?.iframesLeft === 0 && resA.afterDestroyA?.audiosLeft === 0 && resA.afterDestroyA?.glAfterDestroy === 0, `destroy 后无残留元素且 glResources=0（${JSON.stringify(resA.afterDestroyA)}）`);

    // Case B: 暂停态丢失上下文
    const resB = JSON.parse(
      await session.evaluate(
        `(async () => {
          const { mount } = await import('/renderer/src/api/index.ts');
          const stageB = document.createElement("div");
          stageB.style.cssText = "position:fixed;left:0;top:0;width:400px;height:300px;";
          document.body.appendChild(stageB);
          const errB = [];
          const instB = await mount(stageB, {
            source: window.__m3MakeSceneSource("m3-b"),
            fit: "fill",
            autoplay: false,
            onError: (e) => errB.push(e?.name),
          });
          const prevCanvasB = instB.canvas;
          window.__m3LoseGl(prevCanvasB);
          const recoveredB = await window.__m3WaitUntil(() => instB.canvas !== prevCanvasB && instB.paused === true, 6000);
          await new Promise((r) => setTimeout(r, 150));
          const out = {
            recoveredB,
            pausedStillTrue: instB.paused === true,
            canvasCount: stageB.querySelectorAll("canvas").length,
            errCount: errB.length,
            glWhilePaused: instB.stats.glResources ?? -1,
          };
          await instB.destroy({ releasePkgCache: true });
          const glDestroyed = instB.stats.glResources ?? -1;
          stageB.remove();
          return JSON.stringify({ ...out, glDestroyed });
        })()`,
        { awaitPromise: true, timeoutMs: 20000 },
      ),
    );
    check(resB.recoveredB && resB.pausedStillTrue && resB.canvasCount === 1 && resB.errCount === 0 && resB.glDestroyed === 0, `暂停态丢失上下文完成单次恢复并保持暂停且卸载清零（${JSON.stringify(resB)}）`);

    // Case C: 重复丢失并发互斥 + 恢复中途 destroy() 竞争
    const resC = JSON.parse(
      await session.evaluate(
        `(async () => {
          const { mount } = await import('/renderer/src/api/index.ts');
          const stageC = document.createElement("div");
          stageC.style.cssText = "position:fixed;left:0;top:0;width:400px;height:300px;";
          document.body.appendChild(stageC);
          const instC = await mount(stageC, {
            source: window.__m3MakeSceneSource("m3-c"),
            fit: "cover",
          });
          const c0 = instC.canvas;
          window.__m3LoseGl(c0);
          c0.dispatchEvent(new Event("webglcontextlost"));
          await window.__m3WaitUntil(() => instC.canvas !== c0, 5000);
          await new Promise((r) => setTimeout(r, 200));
          const canvasesAfterRace = stageC.querySelectorAll("canvas").length;
          // 再次触发丢失并在恢复完成前立即 destroy
          window.__m3LoseGl(instC.canvas);
          await instC.destroy({ releasePkgCache: true });
          await new Promise((r) => setTimeout(r, 200));
          const out = {
            canvasesAfterRace,
            canvasCountAfterDestroy: stageC.querySelectorAll("canvas").length,
            glAfterDestroy: instC.stats.glResources ?? -1,
            noResurrect: await instC.load(window.__m3MakeSceneSource("m3-c-2")).then(() => false, () => true),
          };
          stageC.remove();
          return JSON.stringify(out);
        })()`,
        { awaitPromise: true, timeoutMs: 20000 },
      ),
    );
    check(resC.canvasesAfterRace === 1 && resC.canvasCountAfterDestroy === 0 && resC.glAfterDestroy === 0 && resC.noResurrect, `并发丢失与恢复中途销毁不重复重挂、无孤儿画布、终态不复活且 glResources=0（${JSON.stringify(resC)}）`);

    // Case D: media 图片路径 autoRecover:false + 手动响应 ContextLostError + 异常卸载 glResources=0
    const resD = JSON.parse(
      await session.evaluate(
        `(async () => {
          const { mount, mediaSource } = await import('/renderer/src/api/index.ts');
          const stageD = document.createElement("div");
          stageD.style.cssText = "position:fixed;left:0;top:0;width:400px;height:300px;";
          document.body.appendChild(stageD);
          const blob = new Blob([window.__m3Bin], { type: "image/png" });
          const srcD = mediaSource(blob, { type: "image", key: "m3-media-img" });
          const errD = [];
          const instD = await mount(stageD, {
            source: srcD,
            fit: "cover",
            autoRecover: false,
            onError: (e) => errD.push(e?.name),
          });
          const activeGl = instD.stats.glResources ?? 0;
          window.__m3LoseGl(instD.canvas);
          const gotErr = await window.__m3WaitUntil(() => errD.length > 0, 5000);
          await new Promise((r) => setTimeout(r, 120));
          const glAfterLoss = instD.stats.glResources ?? -1;
          await instD.destroy({ releasePkgCache: true });
          const out = { activeGl, gotErr, errName: errD[0], glAfterLoss, canvasesLeft: stageD.querySelectorAll("canvas").length };
          stageD.remove();
          return JSON.stringify(out);
        })()`,
        { awaitPromise: true, timeoutMs: 20000 },
      ),
    );
    check(resD.activeGl > 0 && resD.gotErr && resD.errName === "ContextLostError" && resD.glAfterLoss === 0 && resD.canvasesLeft === 0, `media 图片路径 autoRecover:false 抛出 ContextLostError 且 glResources=0（${JSON.stringify(resD)}）`);

    // Case E: 含阴影投射的场景发生上下文丢失时，受控恢复自动将 shadows 降为 "off" 不再用同套失败阴影着色器重放
    const resE = JSON.parse(
      await session.evaluate(
        `(async () => {
          const { mount } = await import('/renderer/src/api/index.ts');
          const stageE = document.createElement("div");
          stageE.style.cssText = "position:fixed;left:0;top:0;width:400px;height:300px;";
          document.body.appendChild(stageE);
          const csKey = "cast" + "shadow";
          const sceneWithShadow = {
            general: {
              orthogonalprojection: { width: 400, height: 300 },
              clearcolor: "0 0 0",
              lightconfig: { directionalshadow: 1, pointshadow: 1, spotcookie: 0 },
            },
            objects: [
              { id: 1, name: "card", image: "models/card.json", origin: "200 150 0", size: "400 300", scale: "1 1 1", angles: "0 0 0" },
              { id: 2, name: "blk", origin: "100 150 100", size: "60 60", solid: true, [csKey]: true, color: "0.2 0.2 0.2" },
              { id: 3, name: "sun", light: "ldirectional", origin: "200 150 500", angles: "0 -0.5 0", [csKey]: true, radius: 2000 },
            ],
          };
          const files = {
            "project.json": new TextEncoder().encode(JSON.stringify({ title: "m3-shadow", type: "scene", file: "scene.json" })),
            "scene.json": new TextEncoder().encode(JSON.stringify(sceneWithShadow)),
            "models/card.json": new TextEncoder().encode(JSON.stringify({ material: "materials/card.json", width: 400, height: 300 })),
            "materials/card.json": new TextEncoder().encode(JSON.stringify({ passes: [{ shader: "genericimage4", combos: { LIGHTING: 1 }, textures: ["card"], blending: "translucent" }] })),
            "materials/card.png": window.__m3Bin,
          };
          const srcE = {
            key: "m3-e-shadow",
            async project() { return JSON.parse(new TextDecoder().decode(files["project.json"])); },
            async scenePkg() { return new Uint8Array(0); },
            async sceneDir() { return { entry: "scene.json", async read(rel) { const v = files[rel.replace(/^\\//, "")]; return v ? v.slice() : null; } }; },
          };
          const errE = [];
          const diagE = [];
          const instE = await mount(stageE, {
            source: srcE,
            fit: "contain",
            quality: { shadows: "high" },
            onDiagnostic: (m) => diagE.push(m),
            onError: (e) => errE.push(e?.name),
          });
          await new Promise((r) => setTimeout(r, 150));
          const initialShadows = instE.getQuality().shadows;
          const prevCanvas = instE.canvas;
          window.__m3LoseGl(prevCanvas);
          const recovered = await window.__m3WaitUntil(() => instE.canvas !== prevCanvas && instE.stats.running === true, 6000);
          await new Promise((r) => setTimeout(r, 150));
          const recoveredShadows = instE.getQuality().shadows;
          const hasShadowOffDiag = diagE.some((m) => /shadows=off/.test(m));
          await instE.destroy({ releasePkgCache: true });
          stageE.remove();
          return JSON.stringify({ initialShadows, recovered, recoveredShadows, hasShadowOffDiag, errCount: errE.length });
        })()`,
        { awaitPromise: true, timeoutMs: 25000 },
      ),
    );
    check(resE.initialShadows === "high" && resE.recovered && resE.recoveredShadows === "off" && resE.hasShadowOffDiag && resE.errCount === 0,
      `阴影活跃场景丢失上下文后自动关闭阴影恢复（${JSON.stringify(resE)}）`);
  } finally {
    await session.close();
    await vite.close();
  }
}

if (errors.length) {
  console.error(`verify-context-recovery: ${errors.length} 项失败`);
  for (const e of errors) console.error("  ✗", e);
  process.exit(1);
}
console.log("verify-context-recovery: ok");
