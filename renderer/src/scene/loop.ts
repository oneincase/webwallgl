// Stage 7: Quality/adaptive scaling, FrameGate render loop, occlusion & pause/resume lifecycle,
// WebGL context loss handler, prewarm completion, cover-peek bounds, and startup completion.
import { probeHostCaps } from "../host-caps";
import { occlusionFpsCap, roiWorldRects, type WorldRect } from "../occlusion";
import {
  applyAutoQuality,
  createAdaptiveQuality,
  createAdaptiveVideoScale,
  nextVideoScale,
  normalizeQuality,
  normalizeVideoTexScale,
  particleQualityScale,
  postFboCapFactor,
  softwareDprCap,
  type ResolvedQuality,
} from "../quality";
import { isContextLostError } from "../recover";
import {
  FrameGate,
  markFrame,
  normalizeFit,
  occlusionCfgOf,
  occlPaused,
  reportDiag,
  resetFrameMeter,
  syncCanvasSize,
  tickOcclusion,
} from "../shell";
import { particles } from "../vendor";
import { applyCameraZoom, cameraZoomOf, coverContentBounds, fitWindow } from "../../vendor/we-scene/render/math.js";
import type { AssetsStage } from "./assets";
import type { AudioMediaStage } from "./audio";
import type { ParticlesStage } from "./particles";
import type { ScriptsStage } from "./scripts";
import type { TexturesStage } from "./textures";

/**
 * Initialize Stage 7: quality settings, adaptive scaling, WebGL context loss handler,
 * render loop (protected against synchronous rAF crashes), pause/resume/occlusion controls,
 * prewarm await, initial kickLoop, cover peek bounds, and host capability probe.
 */
export async function mountLoopStage(
  assets: AssetsStage,
  audio: AudioMediaStage,
  texStage: TexturesStage,
  partStage: ParticlesStage,
  scriptsStage: ScriptsStage,
): Promise<void> {
  const {
    rt,
    cfg,
    canvas: c,
    cleanup,
    bridge,
    bakeQueue,
    scene,
    renderer,
    gpuTimer,
    ensureFsrBudgetGate,
    resetFsrBudgetScene,
    getFsrBudgetGate,
    requestedQuality,
    getSkippedScripts,
    getEditorExt,
    lateHooks,
  } = assets;
  const { textures, prewarmPrograms } = texStage;
  const { particleSystems, setParticleQualityOff } = partStage;
  const { soundAudios, dispatchResize, setLastResizeDispatch, getLastResize, setLastResize } = audio;
  const {
    applyLiveProps,
    pausedTotal,
    getPauseAccum,
    hasPauseStarted,
    markPauseStarted,
    finishPause,
    sceneTimeAt,
    currentTime,
    stepFrameState,
    afterFrameRendered,
  } = scriptsStage;

  const applyQuality = (q: ResolvedQuality) => {
    rt.qualityEffective = {
      ...q,
      upscaling: q.upscaling === "off" ? "off" : rt.qualityEffective?.upscaling ?? "off",
    };
    renderer.setAntiAliasing?.(q.antiAliasing);
    renderer.setEffectsEnabled?.(q.postProcessing !== "off");
    renderer.setFboCapFactor?.(postFboCapFactor(q.postProcessing));
    renderer.setShadowQuality?.(q.shadows ?? "high");
    setParticleQualityOff(q.particles === "off");
    particles.setParticleQualityScale?.(particleQualityScale(q.particles));
    particles.setParticleDensityTier?.(q.particles === "off" ? "high" : q.particles);
    for (const ps of particleSystems) ps._applyOverride?.();
    reportDiag(
      rt,
      cfg,
      `quality: aa=${q.antiAliasing} particles=${q.particles} post=${q.postProcessing} shadows=${q.shadows ?? "high"}`,
      "info",
    );
  };
  bridge.setQualityImpl = applyQuality;

  const autoRes = applyAutoQuality({
    quality: normalizeQuality(cfg.quality),
    explicit: cfg.quality,
    software: rt.softwareRenderer === true,
    enabled: cfg.autoQuality !== false,
  });
  for (const line of autoRes.applied) reportDiag(rt, cfg, `autoQuality: ${line}`, "warn");
  if (rt.softwareRenderer === true) {
    reportDiag(
      rt,
      cfg,
      `软件渲染（无 GPU）：画布 DPR 封顶 ${softwareDprCap(true, cfg.renderDpr) ?? "（宿主已指定，跳过）"}`,
      "warn",
    );
  }
  applyQuality(autoRes.quality);

  const playingVideos: Array<{ play: () => void }> = [];
  const playingAudios: HTMLAudioElement[] = [];

  const frameGate = new FrameGate(rt.cfg.sceneFps || 60);
  let gateFps = rt.cfg.sceneFps || 60;
  const adaptive = autoRes.allowAdaptive
    ? createAdaptiveQuality({
        onDowngrade: (next, reason) => {
          applyQuality({ ...(rt.qualityEffective ?? requestedQuality()), postProcessing: next });
          reportDiag(rt, cfg, `autoQuality: postProcessing → ${next}（${reason}）`, "warn");
        },
      })
    : null;

  const requestedVideoScale = () => normalizeVideoTexScale(rt.cfg.videoTexScale);
  let videoTexScale = 1;
  const applyVideoScale = (v: number) => {
    const next = v > 0 ? v : 1;
    if (next === videoTexScale) return;
    videoTexScale = next;
    renderer.setVideoTexScale?.(next);
  };
  applyVideoScale(requestedVideoScale());
  bridge.applyVideoScaleImpl = applyVideoScale;

  const adaptiveVideo = autoRes.allowAdaptive
    ? createAdaptiveVideoScale({
        onStepDown: (next, reason) => {
          applyVideoScale(next);
          reportDiag(rt, cfg, `autoQuality: 视频纹理上传倍率 → ${next}（${reason}）`, "warn");
        },
      })
    : null;

  let adaptiveAccum = 0;
  let lastAdaptiveT = 0;
  let resetUpscalingHistory = true;
  let lastUpscalingDiagnostic = "";
  lateHooks.setResetUpscalingHistory = (v: boolean) => {
    resetUpscalingHistory = v;
  };

  let renderInFlight: Promise<unknown> | null = null;
  let forcedQueued = false;
  lateHooks.getRenderInFlight = () => renderInFlight;

  const handleSceneContextLost = () => {
    if (bridge.isDisposed()) return;
    const err = new Error("WebGL 上下文丢失：画面已冻结且不再更新，需要重挂载");
    err.name = "ContextLostError";
    try {
      rt.savedSceneTime = currentTime();
    } catch {}
    if (rt.raf !== undefined) {
      cancelAnimationFrame(rt.raf);
      rt.raf = undefined;
    }
    resetFrameMeter(rt);
    reportDiag(rt, cfg, `上下文丢失：渲染已停止更新（引擎不重建 GL 资源）`, "error");
    bridge.markDisposed();
    getEditorExt()?.failWaiters?.(err);
    try {
      if ((rt.renderer?.shadowStats?.()?.activeSlots ?? 0) > 0) {
        rt.recoverDisableShadows = true;
      }
    } catch {}
    const runCleanup = rt.sceneCleanup;
    rt.sceneCleanup = undefined;
    try {
      runCleanup?.();
    } catch {}
    if (rt.renderer) {
      try {
        rt.renderer.dispose?.();
        rt.glResourcesAfterDispose = rt.renderer.glStats?.()?.total ?? 0;
      } catch {}
      rt.renderer = undefined;
    }
    if (rt.onError) rt.onError(err);
    else rt.fallbackPage?.();
  };

  const renderLoopImpl = (now: number, forced = false) => {
    if (bridge.isDisposed() || (rt.paused && !forced)) return;
    if (rt.renderer?.contextLost?.()) {
      handleSceneContextLost();
      return;
    }
    tickOcclusion(rt, now);
    if (bridge.isDisposed() || (!forced && (rt.paused || occlPaused(rt)))) return;

    const occlBand = rt.occlusion?.band;
    const baseFps = rt.cfg.sceneFps || 60;
    const fps = occlusionFpsCap(occlBand, occlusionCfgOf(rt), baseFps);
    if (fps !== gateFps) {
      gateFps = fps;
      frameGate.setFps(fps);
    }
    if (forced || frameGate.shouldRender(now)) {
      if (!forced) markFrame(rt, now);
      const occlActive = occlBand !== undefined && occlBand !== "run";
      if (occlActive) {
        adaptiveAccum = 0;
        lastAdaptiveT = 0;
      }
      if (adaptive && !occlActive) {
        if (lastAdaptiveT > 0) adaptiveAccum += rt.frameMeter.last - lastAdaptiveT;
        lastAdaptiveT = rt.frameMeter.last;
        if (adaptiveAccum >= 1000) {
          const dtS = adaptiveAccum / 1000;
          adaptiveAccum = 0;
          const postNow = (rt.qualityEffective ?? requestedQuality()).postProcessing;
          const capNow = rt.cfg.sceneFps || 60;
          const upNow = renderer.videoUploadStats?.();
          const videoDone = nextVideoScale(videoTexScale) === null;
          const budgetMs = capNow > 0 ? (1000 / capNow) * 0.25 : 8;
          const videoHeavy = !!(upNow && upNow.uploadsPerSec > 0 && upNow.costMs >= budgetMs);
          const videoPinned = requestedVideoScale() > 0;
          if (adaptiveVideo && !videoPinned && videoHeavy && !videoDone) {
            adaptiveVideo.tick(rt.frameMeter.fps, capNow, dtS, videoTexScale);
          } else {
            adaptive.tick(rt.frameMeter.fps, capNow, dtS, postNow);
            if (adaptiveVideo && !videoPinned && postNow === "off" && !videoDone && upNow && upNow.uploadsPerSec > 0) {
              adaptiveVideo.tick(rt.frameMeter.fps, capNow, dtS, videoTexScale);
            }
          }
        }
      }
      const editorExt = getEditorExt();
      if (!editorExt?.prepareCaptureSize?.(c)) {
        syncCanvasSize(rt, c, rt.cfg);
      }
      const cssW = c.clientWidth || window.innerWidth || 1;
      const cssH = c.clientHeight || window.innerHeight || 1;
      const prevResize = getLastResize();
      if (cssW !== prevResize.w || cssH !== prevResize.h) {
        setLastResize(cssW, cssH);
        setLastResizeDispatch(cssW, cssH);
        dispatchResize(cssW, cssH);
      }
      const t = sceneTimeAt(now, forced ? pausedTotal(now) : getPauseAccum());
      stepFrameState(now, t);

      const peek = rt.coverAlign;
      let roiWorld: WorldRect[] | undefined;
      const occSnap = rt.occlusion;
      if (occSnap && occSnap.rects.length) {
        const ortho = scene.general?.orthogonalprojection || {};
        const projW = ortho.width || c.width;
        const projH = ortho.height || c.height;
        const roiFit = normalizeFit(rt.cfg.fit);
        const win = fitWindow(roiFit, projW, projH, cssW, cssH, peek.x, peek.y);
        applyCameraZoom(win, cameraZoomOf(scene));
        roiWorld = roiWorldRects(occSnap.rects, win, cssW, cssH);
      }
      const captureThisFrame = editorExt?.hasCaptureReq?.() ?? false;
      const upscaling = requestedQuality().upscaling ?? "off";
      const softwareUpscaling = upscaling !== "off" && rt.softwareRenderer === true;
      const canUpscale = !captureThisFrame && !softwareUpscaling && upscaling !== "off";
      if (canUpscale) resetFsrBudgetScene(scene);
      const key = canUpscale
        ? [
            upscaling,
            c.width,
            c.height,
            rt.cfg.fit,
            fps,
            occlActive,
            rt.qualityEffective?.antiAliasing,
            rt.qualityEffective?.postProcessing,
            rt.qualityEffective?.particles,
          ].join(":")
        : "";
      const gateNow = canUpscale ? ensureFsrBudgetGate() : null;
      if (!captureThisFrame && upscaling === "off") getFsrBudgetGate()?.reset();
      const fsrGate =
        gateNow && !forced && !occlActive && document.visibilityState === "visible" ? gateNow.beginFrame(key) : null;
      let fsrGateEnded = false;
      const endFsrGate = (valid: boolean) => {
        if (fsrGateEnded || !fsrGate) return;
        fsrGateEnded = true;
        fsrGate.end(valid);
      };
      const frameOptions = {
        upscaling: canUpscale && (!gateNow || (fsrGate?.useFsr ?? gateNow.allows(key))) ? upscaling : "off",
        bypassUpscaling: captureThisFrame,
        resetHistory: resetUpscalingHistory || forced,
      };
      resetUpscalingHistory = captureThisFrame;
      if (rt.renderer?.contextLost?.()) {
        handleSceneContextLost();
        return;
      }
      const sampleGpuFrame = !forced && !fsrGate?.trial;
      if (sampleGpuFrame) gpuTimer.beginFrame();
      renderInFlight = renderer
        .render(scene, textures, c.width, c.height, t, normalizeFit(rt.cfg.fit), peek.x, peek.y, roiWorld, frameOptions)
        .then(() => {
          if (sampleGpuFrame) {
            gpuTimer.endFrame();
            rt.gpuMs = gpuTimer.lastMs();
          }
          const state = renderer.getUpscalingState();
          endFsrGate(!bridge.isDisposed() && !renderer.contextLost() && (state.mode !== "off") === fsrGate?.useFsr);
          const edNow = getEditorExt();
          if (bridge.isDisposed()) {
            edNow?.failWaiters?.(new Error("scene disposed"));
            return;
          }
          if (rt.renderer?.contextLost?.()) {
            handleSceneContextLost();
            return;
          }
          if (!captureThisFrame && (upscaling !== "off" || lastUpscalingDiagnostic)) {
            const mode = state.mode;
            const reason = softwareUpscaling ? "软件渲染" : state.reason ?? fsrGate?.reason;
            if (rt.qualityEffective && rt.qualityEffective.upscaling !== mode) {
              rt.qualityEffective = { ...rt.qualityEffective, upscaling: mode };
            }
            if (upscaling !== "off") {
              const message =
                mode === "off"
                  ? reason
                    ? `FSR 3.1 未启用：${reason}`
                    : ""
                  : !fsrGate?.trial &&
                    `FSR 3.1 ${mode} ${state.inputWidth}x${state.inputHeight} → ${state.outputWidth}x${state.outputHeight}${reason ? `（${reason}）` : ""}`;
              if (message && message !== lastUpscalingDiagnostic) {
                reportDiag(rt, cfg, message, mode === "off" ? "warn" : "info");
                lastUpscalingDiagnostic = message;
              }
            } else {
              lastUpscalingDiagnostic = "";
            }
          }
          edNow?.onFrameRendered?.(c);
          if (rt.onFirstFrame) {
            if (rt.firstFrameMs === undefined && rt.mountStartedAt !== undefined) {
              rt.firstFrameMs = Math.round((performance.now() - rt.mountStartedAt) * 10) / 10;
            }
            const first = rt.onFirstFrame;
            rt.onFirstFrame = undefined;
            try {
              first();
            } catch {}
            reportDiag(
              rt,
              cfg,
              `[perf] firstFrameMs=${rt.firstFrameMs ?? "?"} glResources=${renderer.glStats?.()?.total ?? 0}`,
              "info",
            );
          }
          if (!forced && (rt.paused || occlPaused(rt))) {
            edNow?.flushWaiters?.();
            return;
          }
          if (rt.renderer?.contextLost?.()) {
            handleSceneContextLost();
            return;
          }
          afterFrameRendered(t);
          edNow?.flushWaiters?.();
          if (!forced) rt.raf = requestAnimationFrame(renderLoop);
        })
        .catch((e: Error) => {
          if (sampleGpuFrame) gpuTimer.endFrame();
          endFsrGate(false);
          const edNow = getEditorExt();
          if (bridge.isDisposed()) {
            edNow?.failWaiters?.(e);
            return;
          }
          if (rt.renderer?.contextLost?.() || isContextLostError(e)) {
            handleSceneContextLost();
            return;
          }
          console.warn("scene render error:", e);
          const err = e instanceof Error ? e : new Error(String(e));
          edNow?.failWaiters?.(err);
          reportDiag(rt, cfg, `render: ${String(err.message || err).slice(0, 200)}`, "error");
          bridge.markDisposed();
          if (rt.onError) rt.onError(err);
          else rt.fallbackPage?.();
        });
    } else {
      if (!rt.paused && !occlPaused(rt)) rt.raf = requestAnimationFrame(renderLoop);
    }
  };

  const renderLoop = (now: number, forced = false) => {
    try {
      renderLoopImpl(now, forced);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      getEditorExt()?.failWaiters?.(err);
      if (bridge.isDisposed()) return;
      reportDiag(rt, cfg, `failed: renderLoop 异常，渲染循环终止 — ${String(err.message || err).slice(0, 200)}`, "error");
      bridge.markDisposed();
      rt.raf = undefined;
      if (rt.onError) rt.onError(err);
      else rt.fallbackPage?.();
    }
  };
  lateHooks.renderLoop = renderLoop;

  const kickLoop = () => {
    if (bridge.isDisposed() || rt.paused || occlPaused(rt)) return;
    if (rt.raf !== undefined) return;
    bakeQueue.arm();
    rt.raf = requestAnimationFrame(renderLoop);
  };

  const pauseImpl = () => {
    if (hasPauseStarted()) return;
    if (rt.raf !== undefined) {
      cancelAnimationFrame(rt.raf);
      rt.raf = undefined;
    }
    markPauseStarted(performance.now());
    playingVideos.length = 0;
    for (const entry of textures.values()) {
      if (entry?.videoCtl?.isPlaying?.()) {
        playingVideos.push(entry.videoCtl);
        entry.videoCtl.pause();
      }
    }
    playingAudios.length = 0;
    for (const au of soundAudios) {
      if (!au.paused && !au.ended) {
        playingAudios.push(au);
        au.pause();
      }
    }
    rt.sceneAudio?.releaseSlots?.();
  };
  const resumeImpl = () => {
    finishPause(performance.now());
    for (const ctl of playingVideos) {
      try {
        ctl.play();
      } catch {}
    }
    playingVideos.length = 0;
    rt.sceneAudio?.reclaimSlots?.();
    for (const au of playingAudios) void au.play().catch(() => {});
    playingAudios.length = 0;
    resetUpscalingHistory = true;
    frameGate.reset();
    kickLoop();
  };
  const setOccludedImpl = (on: boolean) => {
    if (on) {
      if (!hasPauseStarted()) pauseImpl();
      return;
    }
    if (!rt.paused) {
      resumeImpl();
      return;
    }
    finishPause(performance.now());
  };

  const renderOnce = (): Promise<void> => {
    const editorExt = getEditorExt();
    if (editorExt?.renderOnce) return editorExt.renderOnce();
    if (bridge.isDisposed()) return Promise.reject(new Error("scene disposed"));
    if ((rt.paused || occlPaused(rt)) && !forcedQueued) {
      forcedQueued = true;
      void (renderInFlight ?? Promise.resolve())
        .catch(() => {})
        .then(() => {
          forcedQueued = false;
          if (!bridge.isDisposed()) renderLoop(performance.now(), true);
        });
    }
    return Promise.resolve();
  };
  lateHooks.renderOncePaused = renderOnce;

  const onPausedContextLost = () => {
    setTimeout(() => {
      if (!bridge.isDisposed() && rt.renderer?.contextLost?.()) handleSceneContextLost();
    }, 0);
  };
  c.addEventListener("webglcontextlost", onPausedContextLost, { once: true });
  cleanup.push(() => c.removeEventListener("webglcontextlost", onPausedContextLost));

  bridge.pauseImpl = pauseImpl;
  bridge.resumeImpl = resumeImpl;
  bridge.setOccludedImpl = setOccludedImpl;
  bridge.getTimeImpl = currentTime;
  bridge.applyLiveImpl = applyLiveProps;
  bridge.requestUpscalingFrame = () => {
    resetUpscalingHistory = true;
    if (rt.paused || occlPaused(rt)) void renderOnce().catch(() => {});
    else kickLoop();
  };
  bridge.editorReady = true;
  const edExt = getEditorExt();
  if (edExt) bridge.editorImpl = edExt.controls;

  const totalSkipped = getSkippedScripts();
  if (totalSkipped) reportDiag(rt, cfg, `scripts disabled: skipped ${totalSkipped}`, "warn");
  const pendingWire = bridge.getPendingWire();
  if (pendingWire) {
    applyLiveProps(pendingWire);
    bridge.setPendingWire(null);
  }
  if (prewarmPrograms) await prewarmPrograms;
  kickLoop();

  {
    const ortho = scene.general?.orthogonalprojection;
    const projW = ortho?.width || c.width;
    const projH = ortho?.height || c.height;
    const fit = normalizeFit(rt.cfg.fit);
    const win = fitWindow(fit, projW, projH, c.width, c.height);
    reportDiag(
      rt,
      cfg,
      `fit ${fit}: view ${Math.round(win.viewW)}x${Math.round(win.viewH)} scene ${projW}x${projH} canvas ${c.width}x${c.height}`,
      "info",
    );
    const b = coverContentBounds(scene.layers);
    if (Number.isFinite(b.minX) && Number.isFinite(b.minY)) {
      rt.coverPeek = {
        contentW: b.maxX - b.minX,
        contentH: b.maxY - b.minY,
        projW,
        projH,
      };
      reportDiag(rt, cfg, `cover peek gate: content ${Math.round(b.maxX - b.minX)}x${Math.round(b.maxY - b.minY)}`, "info");
    } else {
      rt.coverPeek = { contentW: 0, contentH: 0, projW, projH };
      reportDiag(rt, cfg, `cover peek gate: content 0x0 (无出像素的层)`, "info");
    }
  }
  reportDiag(rt, cfg, `renderer started: ${scene.layers.length} layers`, "info");
  void probeHostCaps().then((line) => reportDiag(rt, cfg, line, "info"));
}
