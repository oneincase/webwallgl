// 场景壁纸装配编排器（mountScene：7 阶段顺序装配与统一回滚栈）。
import { isSoftwareRenderer } from "./gpu-probe";
import { normalizeQuality, normalizeVideoTexScale } from "./quality";
import { clear, effectiveDpr, reportDiag, type Runtime } from "./shell";
import type { WallpaperConfig } from "./types";
import { mountAssetsStage } from "./scene/assets";
import { mountAudioMediaStage } from "./scene/audio";
import { mountLoopStage } from "./scene/loop";
import { mountParticlesStage } from "./scene/particles";
import { mountPuppetsAndTextStage } from "./scene/puppets";
import { mountScriptsStage } from "./scene/scripts";
import { createStageCleanupStack, type SceneMountBridge } from "./scene/stage-types";
import { mountTexturesStage } from "./scene/textures";

export { dropPkgCache, fontFaceCache } from "./scene/assets";

/**
 * Mount a Wallpaper Engine scene wallpaper onto `rt` through modular lifecycle stages:
 *   1) assets/context/parser/script-host  2) audio/media  3) textures & fade-in
 *   4) pointer/timers/particles  5) puppets/models/camera/text  6) scripts/animations
 *   7) quality/adaptive render loop.
 * Guarantees reverse-order resource rollback if any stage throws or aborts mid-mount.
 */
export function mountScene(rt: Runtime, cfg: WallpaperConfig) {
  clear(rt);
  rt.softwareRenderer = isSoftwareRenderer();

  const c =
    (cfg.canvas instanceof HTMLCanvasElement ? cfg.canvas : null) ??
    document.createElement("canvas");
  const dpr = effectiveDpr(rt, cfg);
  const vw = c.clientWidth || window.innerWidth || 1;
  const vh = c.clientHeight || window.innerHeight || 1;
  c.width = Math.max(1, Math.round(vw * dpr));
  c.height = Math.max(1, Math.round(vh * dpr));
  if (!(cfg.canvas instanceof HTMLCanvasElement)) {
    c.style.cssText = "position:absolute;inset:0;width:100%;height:100%;";
    rt.wrap?.appendChild(c);
  }
  rt.canvas = c;

  const cleanup = createStageCleanupStack();
  let disposed = false;
  cleanup.push(() => {
    disposed = true;
  });
  rt.sceneCleanup = () => cleanup.runAll();

  let pendingWire: Record<string, { value: unknown }> | null = null;
  let fadeRestore: (() => void) | null = null;
  const requestedQuality = () => normalizeQuality(rt.cfg.quality);
  let lastRequestedUpscaling = requestedQuality().upscaling;

  const bridge: SceneMountBridge = {
    isDisposed: () => disposed,
    markDisposed: () => {
      disposed = true;
    },
    setPendingWire: (wire) => {
      pendingWire = wire;
    },
    getPendingWire: () => pendingWire,
    setFadeRestore: (fn) => {
      fadeRestore = fn;
    },
    runFadeRestore: () => {
      fadeRestore?.();
    },
    editorReady: false,
  };

  rt.sceneCtl = {
    pause() {
      bridge.pauseImpl?.();
    },
    resume() {
      bridge.resumeImpl?.();
    },
    applyUserProperties(props) {
      if (bridge.applyLiveImpl) bridge.applyLiveImpl(props);
      else pendingWire = { ...(pendingWire || {}), ...props };
    },
    setQuality(q) {
      rt.cfg.quality = { ...normalizeQuality(rt.cfg.quality), ...(q ?? {}) };
      const next = requestedQuality();
      bridge.setQualityImpl?.(next);
      if (next.upscaling !== lastRequestedUpscaling) {
        lastRequestedUpscaling = next.upscaling;
        bridge.requestUpscalingFrame?.();
      }
    },
    setVideoTexScale(scale) {
      rt.cfg.videoTexScale = normalizeVideoTexScale(scale);
      bridge.applyVideoScaleImpl?.(rt.cfg.videoTexScale);
    },
    setOccluded(on: boolean) {
      bridge.setOccludedImpl?.(on);
    },
    getTime() {
      return bridge.getTimeImpl?.() ?? 0;
    },
    get editor() {
      return bridge.editorImpl;
    },
  };

  void (async () => {
    try {
      const assets = await mountAssetsStage({ rt, cfg, canvas: c, cleanup, bridge, requestedQuality });
      if (!assets || bridge.isDisposed()) return;

      const audio = mountAudioMediaStage(assets);
      const texStage = await mountTexturesStage(assets, audio);
      if (bridge.isDisposed()) return;

      const partStage = await mountParticlesStage(assets, audio, texStage);
      if (bridge.isDisposed()) return;

      await audio.mountSoundLayers();
      if (bridge.isDisposed()) return;

      const pupStage = await mountPuppetsAndTextStage(assets, audio, texStage, partStage);
      if (!pupStage || bridge.isDisposed()) return;

      const scriptsStage = await mountScriptsStage(assets, audio, texStage, partStage, pupStage);
      if (!scriptsStage || bridge.isDisposed()) return;

      await mountLoopStage(assets, audio, texStage, partStage, scriptsStage);
    } catch (e) {
      const wasDisposed = bridge.isDisposed();
      bridge.runFadeRestore();
      cleanup.runAll();
      if (wasDisposed) return;
      if (e && (e as Error).name === "AbortError") return;
      console.warn("scene render failed:", e);
      const err = e instanceof Error ? e : new Error(String(e));
      reportDiag(rt, cfg, `failed: ${String(err.message || err).slice(0, 200)}`, "error");
      if (rt.onError) rt.onError(err);
      else rt.fallbackPage?.();
    }
  })();
}
