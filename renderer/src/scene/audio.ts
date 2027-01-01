// Stage 2 & Sound Stage: Audio simulation/bridge/calibrator, media snapshots/controls,
// window title simulation, liveSystem attachment, sound layers & BGM AnalyserNode integration.
import { createSpectrumCalibrator, createSpectrumSmoother } from "../audio-calibrate";
import { createBgmAnalyser, mergeBgmBands } from "../bgm-analyser";
import { startLiveSystem, type LiveSystemHandle } from "../live-system";
import { effectiveUserVolume, reapplyVolume, reportDiag, type Runtime } from "../shell";
import { audioMod, media, mediaButtons, system } from "../vendor";
import type { AssetsStage } from "./assets";
import { upsertRun } from "./stage-types";

// [we-scene patch] BGM 频谱并入增益（≤1 保住动态）。
export const BGM_SPECTRUM_GAIN = 1.0;

export type AudioMediaStage = {
  supportsAudioProcessing: boolean;
  simAudio: ReturnType<typeof audioMod.createSimulatedAudio>;
  simMedia: ReturnType<typeof media.createSimulatedMedia>;
  simWindow: ReturnType<typeof system.createSimulatedWindowTitle>;
  shortcuts: ReturnType<typeof system.createShortcutHandler>;
  audioSim: { enabled: boolean };
  mediaSim: { enabled: boolean; override: Record<string, unknown> | null };
  hostAudio: { active: boolean; snapshot: any; pump: () => void };
  audioDriverRef: { current: { snapshot: any; pump: () => void } | null };
  wallpaperAudio: ReturnType<typeof media.createWallpaperAudioMedia>;
  activeAudioSnapshot: () => any;
  setFrameAudioSnapshot: (snap: any) => void;
  audioViews: Map<number, { left: Float32Array; right: Float32Array; average: Float32Array }>;
  animEventSinks: Map<any, any[]>;
  constAnimEventQueue: Array<{ layer: any; events: Array<{ frame: number; name: string }> }>;
  registerAnimEventSink: (layer: any, sink: any) => void;
  mediaHooks: any[];
  resizeHooks: Set<any>;
  registerResizeHook: (sb: any) => void;
  dispatchResize: (w: number, h: number) => void;
  setLastResizeDispatch: (w: number, h: number) => void;
  getLastResize: () => { w: number; h: number };
  setLastResize: (w: number, h: number) => void;
  currentMediaDriver: () => any;
  mediaSnapshot: () => any;
  registerMediaHook: (sb: any) => void;
  holdMediaReplay: () => void;
  flushMediaReplay: () => void;
  dispatchMediaNow: () => void;
  mediaControl: {
    readonly snapshot: any;
    skipNext: () => any;
    skipPrevious: () => any;
    play: () => any;
    pause: () => any;
    playPause: () => any;
  };
  getTimeOfDay: () => number;
  getWindowTitleSnapshot: () => any;
  refreshTimeOfDay: (nowMs: number) => void;
  pumpAudioAndMedia: (tSec: number, uploadThumbnailBitmap: (bmp: ImageBitmap | HTMLImageElement, w: number, h: number) => any) => void;
  getLiveHandle: () => LiveSystemHandle | null;
  attachLiveSystem: (opts: {
    textures: Map<string, any>;
    uploadThumbnailBitmap: (bmp: ImageBitmap | HTMLImageElement, w: number, h: number) => any;
    bindPendingInstanceMedia: () => void;
  }) => Promise<void>;
  soundAudios: HTMLAudioElement[];
  bgm: ReturnType<typeof createBgmAnalyser>;
  mountSoundLayers: () => Promise<void>;
};

/**
 * Initialize simulated/host audio streams, media control inversion, resize/animEvent hooks,
 * live system stream attachment, and scene sound tracks + BGM spectrum analyser.
 */
export function mountAudioMediaStage(assets: AssetsStage): AudioMediaStage {
  const { rt, cfg, renderer, project, scene, readAsset, cleanup, lateHooks } = assets;

  const supportsAudioProcessing =
    (project as { general?: { supportsaudioprocessing?: boolean } } | null)?.general?.supportsaudioprocessing !== false;
  const simAudio = audioMod.createSimulatedAudio();
  const simMedia = media.createSimulatedMedia();
  const simWindow = system.createSimulatedWindowTitle();

  let live: LiveSystemHandle | null = null;
  const liveHold: {
    mediaDriver: { snapshot: any } | null;
    lastSnap: { get: () => any; setHasThumbnail: (v: boolean) => void };
  } = {
    mediaDriver: null,
    lastSnap: {
      get: () => null,
      setHasThumbnail: () => {},
    },
  };
  const audioDriverRef: { current: { snapshot: any; pump: () => void } | null } = { current: null };
  const wallpaperAudio = media.createWallpaperAudioMedia(media.MEDIA_PLAYBACK, media.mediaVec3);
  let liveMediaOverride: any = null;
  const hasLiveMedia = (drv: any) => !!(drv && drv.snapshot && drv.snapshot.hasMedia);
  const currentMediaDriver = (): any =>
    hasLiveMedia(liveMediaOverride)
      ? liveMediaOverride
      : hasLiveMedia(rt.mediaSource)
        ? (rt.mediaSource as { snapshot: unknown })
        : (wallpaperAudio.hasCurrent() ? wallpaperAudio : null) ?? simMedia;
  let windowDriver: any = simWindow;

  const audioSim = { enabled: supportsAudioProcessing && !rt.audioDisabled };
  const zero = (n: number) => new Float32Array(n);
  const SILENT_AUDIO = {
    left16: zero(16),
    right16: zero(16),
    left32: zero(32),
    right32: zero(32),
    left64: zero(64),
    right64: zero(64),
    level: 0,
    silent: true,
  };
  const calibGainRef = { current: 1 };
  const hostAudio = (() => {
    const snapshot = {
      left64: zero(64),
      right64: zero(64),
      left32: zero(32),
      right32: zero(32),
      left16: zero(16),
      right16: zero(16),
      preL64: zero(64),
      preR64: zero(64),
      level: 0,
      silent: true,
    };
    const down = (dst: Float32Array, src: Float32Array) => {
      const g = src.length / dst.length;
      for (let i = 0; i < dst.length; i++) {
        let s = 0;
        const i0 = Math.floor(i * g);
        const i1 = Math.max(i0 + 1, Math.floor((i + 1) * g));
        for (let j = i0; j < i1; j++) s += src[j];
        dst[i] = s / (i1 - i0);
      }
    };
    const calib = createSpectrumCalibrator();
    const smoother = createSpectrumSmoother();
    let lastPumpMs = 0;
    return {
      active: false,
      snapshot,
      pump() {
        const src = rt.audioBridge?.();
        if (!src || !src.left || !src.right) {
          this.active = false;
          calib.reset();
          smoother.reset();
          return;
        }
        const n = Math.min(64, src.left.length, src.right.length);
        const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
        const dtSec = lastPumpMs > 0 ? (nowMs - lastPumpMs) / 1000 : 1 / 60;
        lastPumpMs = nowMs;
        const gain = calib.gainFor(src.left, src.right, n, dtSec);
        calibGainRef.current = gain;
        smoother.smooth(src.left, src.right, snapshot.left64, snapshot.right64, n, dtSec, gain);
        let sum = 0;
        for (let i = 0; i < 64; i++) {
          snapshot.preL64[i] = snapshot.left64[i];
          snapshot.preR64[i] = snapshot.right64[i];
          if (i < 48) sum += snapshot.left64[i];
        }
        down(snapshot.left32, snapshot.left64);
        down(snapshot.right32, snapshot.right64);
        down(snapshot.left16, snapshot.left64);
        down(snapshot.right16, snapshot.right64);
        snapshot.level = Math.min(1, sum / 48);
        snapshot.silent = snapshot.level < 0.02;
        this.active = true;
      },
    };
  })();

  const activeAudioSnapshot = () =>
    hostAudio.active ? hostAudio.snapshot : audioDriverRef.current ? audioDriverRef.current.snapshot : simAudio.snapshot;
  let frameAudioSnapshot: any = null;
  renderer.setAudioProvider(() => {
    if (!audioSim.enabled) return SILENT_AUDIO;
    return frameAudioSnapshot || activeAudioSnapshot();
  });

  const audioViews = new Map<number, { left: Float32Array; right: Float32Array; average: Float32Array }>();
  const animEventSinks = new Map<any, any[]>();
  const constAnimEventQueue: Array<{ layer: any; events: Array<{ frame: number; name: string }> }> = [];
  const registerAnimEventSink = (layer: any, sink: any) => {
    if (!layer || !sink || !sink.sandbox) return;
    let list = animEventSinks.get(layer);
    if (!list) {
      list = [];
      animEventSinks.set(layer, list);
    }
    upsertRun(list, (s: any) => s?.sandbox === sink.sandbox && s?.kind === sink.kind && s?.field === sink.field, sink);
  };
  lateHooks.animEventSinks = animEventSinks;

  (window as unknown as Record<string, unknown>).__audioStats = () => ({
    enabled: audioSim.enabled,
    live: !!audioDriverRef.current,
    host: hostAudio.active
      ? {
          active: true,
          level: Math.round(hostAudio.snapshot.level * 1000) / 1000,
          silent: hostAudio.snapshot.silent,
          bass: Math.round(hostAudio.snapshot.left64[2] * 1000) / 1000,
          gain: Math.round(calibGainRef.current * 100) / 100,
        }
      : { active: false },
    level: audioSim.enabled
      ? Math.round((audioDriverRef.current ? audioDriverRef.current.snapshot : simAudio.snapshot).level * 1000) / 1000
      : 0,
    silent: audioSim.enabled ? (audioDriverRef.current ? audioDriverRef.current.snapshot : simAudio.snapshot).silent : true,
    bass: audioSim.enabled
      ? Math.round((audioDriverRef.current ? audioDriverRef.current.snapshot : simAudio.snapshot).left64[2] * 1000) / 1000
      : 0,
  });
  (window as unknown as Record<string, unknown>).__audioMute = (on: boolean) => {
    audioSim.enabled = !on;
    return audioSim.enabled;
  };
  reportDiag(
    rt,
    cfg,
    `audio: ${audioDriverRef.current ? "live system" : "simulated"} stream, supportsaudioprocessing=${supportsAudioProcessing}`,
    "info",
  );

  const shortcuts = system.createShortcutHandler((name: string) => {
    reportDiag(rt, cfg, `openUserShortcut: ${name}`, "info");
  });
  const mediaSim = { enabled: !rt.mediaDisabled, override: null as Record<string, unknown> | null };
  const mediaHooks: any[] = [];
  const resizeHooks = new Set<any>();
  lateHooks.mediaHooks = mediaHooks;
  lateHooks.resizeHooks = resizeHooks;

  let lastResizeW = 0;
  let lastResizeH = 0;
  let lastResizeDispatch: { w: number; h: number } | null = null;
  let timeOfDayValue = (() => {
    const d = new Date();
    return (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400;
  })();
  let lastTodSec = -1;

  const registerResizeHook = (sb: any) => {
    if (!sb || !sb.hasResizeHook || typeof sb.callResize !== "function") return;
    if (resizeHooks.has(sb)) return;
    resizeHooks.add(sb);
    if (lastResizeDispatch) {
      try {
        sb.callResize(lastResizeDispatch.w, lastResizeDispatch.h);
      } catch {}
    }
  };
  const dispatchResize = (w: number, h: number) => {
    for (const sb of resizeHooks) {
      if (!sb || sb.disabled) continue;
      try {
        sb.callResize(w, h);
      } catch {}
    }
  };

  let lastMediaSnap: any = null;
  let mediaThumbnailLastSrc: string | undefined;
  liveHold.lastSnap = {
    get: () => lastMediaSnap,
    setHasThumbnail: (v: boolean) => {
      if (lastMediaSnap) lastMediaSnap.hasThumbnail = v;
    },
  };

  const mediaSnapshot = () => currentMediaDriver().snapshot;
  let pendingMediaReplay: any[] | null = null;
  const replayMedia = (sb: any) => {
    if (!mediaSnapshot().hasMedia) return;
    for (const { name, event } of media.diffMediaEvents(null, mediaSnapshot())) {
      try {
        sb.callMedia(name, event);
      } catch {}
    }
  };
  const registerMediaHook = (sb: any) => {
    if (!sb || !sb.hasMediaHook || mediaHooks.includes(sb)) return;
    mediaHooks.push(sb);
    if (pendingMediaReplay) pendingMediaReplay.push(sb);
    else replayMedia(sb);
  };
  const holdMediaReplay = () => {
    pendingMediaReplay ??= [];
  };
  const flushMediaReplay = () => {
    const list = pendingMediaReplay;
    pendingMediaReplay = null;
    if (list) for (const sb of list) replayMedia(sb);
  };

  (window as unknown as Record<string, unknown>).__mediaStats = () => ({
    enabled: mediaSim.enabled,
    live: !!live,
    hooks: mediaHooks.length,
    title: mediaSnapshot().title,
    artist: mediaSnapshot().artist,
    album: mediaSnapshot().album,
    state: mediaSnapshot().state,
    position: Math.round(mediaSnapshot().position),
    duration: mediaSnapshot().duration,
    hasThumbnail: mediaSnapshot().hasThumbnail,
    lyric: mediaSnapshot().lyricLine,
    primaryColor: mediaSnapshot().primaryColor
      ? [mediaSnapshot().primaryColor.x, mediaSnapshot().primaryColor.y, mediaSnapshot().primaryColor.z]
      : null,
  });
  (window as unknown as Record<string, unknown>).__mediaSet = (patch: Record<string, unknown>) => {
    try {
      Object.assign(mediaSnapshot(), patch || {});
    } catch {
      reportDiag(rt, cfg, "__mediaSet: 当前媒体快照为只读视图（壁纸音频驱动），覆写跳过", "info");
    }
    const evts = media.diffMediaEvents(lastMediaSnap, mediaSnapshot());
    for (const { name, event } of evts) for (const sb of mediaHooks) sb.callMedia(name, event);
    lastMediaSnap = media.cloneMediaSnapshot(mediaSnapshot());
    return (window as unknown as Record<string, () => unknown>).__mediaStats();
  };
  const dispatchMediaNow = () => {
    const evts = media.diffMediaEvents(lastMediaSnap, mediaSnapshot());
    for (const { name, event } of evts) {
      for (const sb of mediaHooks) {
        try {
          sb.callMedia(name, event);
        } catch {}
      }
    }
    lastMediaSnap = media.cloneMediaSnapshot(mediaSnapshot());
  };

  const injectedControlSource = (): any => {
    if (mediaButtons.hasMediaControl(rt.mediaSource)) return rt.mediaSource;
    return mediaButtons.hasMediaControl(rt.mediaHostCtl) ? rt.mediaHostCtl : null;
  };
  const controlMediaDriver = (): any =>
    mediaButtons.pickControlDriver(liveMediaOverride, injectedControlSource(), currentMediaDriver());
  const callDriver = (name: "skipNext" | "skipPrevious" | "play" | "pause" | "playPause") => {
    const drv = controlMediaDriver();
    const fn = drv?.[name];
    if (typeof fn === "function") {
      try {
        fn.call(drv);
      } catch (e) {
        reportDiag(rt, cfg, `media ${name} 失败: ${(e as Error)?.message}`, "warn");
      }
    }
    dispatchMediaNow();
    return mediaSnapshot();
  };
  const mediaControl = {
    get snapshot() {
      return mediaSnapshot();
    },
    skipNext: () => callDriver("skipNext"),
    skipPrevious: () => callDriver("skipPrevious"),
    play: () => callDriver("play"),
    pause: () => callDriver("pause"),
    playPause: () => callDriver("playPause"),
  };
  rt.mediaCtl = mediaControl as unknown as Runtime["mediaCtl"];
  (window as unknown as Record<string, unknown>).__mediaControl = mediaControl;
  (window as unknown as Record<string, unknown>).__system = {
    media: mediaControl,
    windowTitle: windowDriver.snapshot,
    shortcuts: shortcuts.last,
    live: null as null | (() => unknown),
  };
  (window as unknown as Record<string, unknown>).__liveSystem = () => ({
    audio: "off",
    media: "offline",
    window: "offline",
  });

  const attachLiveSystem = async (opts: {
    textures: Map<string, any>;
    uploadThumbnailBitmap: (bmp: ImageBitmap | HTMLImageElement, w: number, h: number) => any;
    bindPendingInstanceMedia: () => void;
  }) => {
    const { uploadThumbnailBitmap } = opts;
    cleanup.push(() => {
      live?.dispose();
      live = null;
    });
    if (!cfg.liveSystem) return;
    const liveSlot: { handle: { dispose(): void } | null; dead: boolean } = {
      handle: null,
      dead: false,
    };
    (rt.wallpaperDisposers ??= []).push(() => {
      liveSlot.dead = true;
      try {
        liveSlot.handle?.dispose();
      } catch {}
      liveSlot.handle = null;
    });
    try {
      const uploadLiveArtwork = async (info: { url: string; trackKey: string; title: string; artist: string }) => {
        try {
          const res = await fetch(info.url, { cache: "no-store" });
          if (!res.ok) return;
          const blob = await res.blob();
          const bmp = await createImageBitmap(blob, { premultiplyAlpha: "none" });
          const palette = uploadThumbnailBitmap(bmp, bmp.width, bmp.height);
          bmp.close?.();
          const snap = currentMediaDriver().snapshot;
          if (palette) {
            snap.primaryColor = media.mediaVec3(...palette.primary);
            snap.secondaryColor = media.mediaVec3(...palette.secondary);
            snap.tertiaryColor = media.mediaVec3(...palette.tertiary);
            snap.textColor = media.mediaVec3(0.98, 0.98, 1);
            snap.highContrastColor = media.mediaVec3(1, 1, 1);
          }
          snap.hasThumbnail = true;
          liveHold.lastSnap.setHasThumbnail(false);
          reportDiag(rt, cfg, `liveSystem: artwork ${info.title || info.trackKey}`, "info");
        } catch (e) {
          reportDiag(rt, cfg, `liveSystem: artwork 失败 (${e instanceof Error ? e.message : e})`, "warn");
        }
      };

      live = await startLiveSystem({
        origin: location.origin,
        onArtwork: (info) => {
          void uploadLiveArtwork(info);
        },
      });
      if (liveSlot.dead) {
        try {
          live.dispose();
        } catch {}
        live = null;
      } else {
        liveSlot.handle = live;
        liveMediaOverride = live.media;
        windowDriver = live.windowTitle;
        liveHold.mediaDriver = live.media;
        if (live.status().audio === "live") audioDriverRef.current = live.audio;
        if (currentMediaDriver().snapshot.hasMedia) {
          for (const { name, event } of media.diffMediaEvents(null, currentMediaDriver().snapshot)) {
            for (const sb of mediaHooks) {
              try {
                sb.callMedia(name, event);
              } catch {}
            }
          }
          lastMediaSnap = media.cloneMediaSnapshot(currentMediaDriver().snapshot);
        }
        const st = live.status();
        reportDiag(
          rt,
          cfg,
          `liveSystem: audio=${st.audio} media=${st.media} window=${st.window}` +
            (st.title ? ` title="${st.title}"` : "") +
            (st.hasArtwork ? " artwork=1" : ""),
          "info",
        );
        reportDiag(
          rt,
          cfg,
          `audio: ${audioDriverRef.current ? "live system" : "simulated"} stream, supportsaudioprocessing=${supportsAudioProcessing}`,
          "info",
        );
        (window as unknown as Record<string, unknown>).__system = {
          media: mediaControl,
          windowTitle: windowDriver.snapshot,
          shortcuts: shortcuts.last,
          live: () => live!.status(),
        };
        (window as unknown as Record<string, unknown>).__liveSystem = () => live!.status();
      }
    } catch (e) {
      reportDiag(rt, cfg, `liveSystem: 启动失败，回退模拟源 (${e instanceof Error ? e.message : e})`, "warn");
      live = null;
    }
  };

  const soundAudios: HTMLAudioElement[] = [];
  const soundSrcs = new WeakMap<HTMLAudioElement, string>();
  const soundUnloaded = new WeakSet<HTMLAudioElement>();
  const soundArmed = new WeakSet<HTMLAudioElement>();
  const soundWant = new WeakSet<HTMLAudioElement>();
  const soundPos = new WeakMap<HTMLAudioElement, number>();
  const unloadSound = (au: HTMLAudioElement) => {
    if (soundUnloaded.has(au)) return;
    const src = au.getAttribute("src") || au.currentSrc || "";
    if (!src) return;
    soundSrcs.set(au, src);
    try {
      soundPos.set(au, au.currentTime);
    } catch {}
    try {
      au.pause();
    } catch {}
    au.removeAttribute("src");
    try {
      au.load();
    } catch {}
    soundUnloaded.add(au);
  };
  const reloadSound = (au: HTMLAudioElement) => {
    if (!soundUnloaded.has(au)) return;
    const src = soundSrcs.get(au);
    if (!src) return;
    au.src = src;
    soundUnloaded.delete(au);
    const pos = soundPos.get(au) ?? 0;
    if (pos > 0) {
      au.addEventListener(
        "loadedmetadata",
        () => {
          try {
            au.currentTime = pos;
          } catch {}
        },
        { once: true },
      );
    }
    try {
      au.load();
    } catch {}
  };

  const bgm = createBgmAnalyser();
  bgm.setVolume(effectiveUserVolume(rt, cfg));
  const bgmCleanup = () => bgm.dispose();
  cleanup.push(() => {
    for (const au of soundAudios) {
      try {
        au.pause();
      } catch {}
    }
    bgmCleanup();
  });

  const mountSoundLayers = async () => {
    const bgmPrevFirst = rt.onFirstFrame;
    rt.onFirstFrame = () => {
      if (bgmPrevFirst) bgmPrevFirst();
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => bgm.flush(), 0)));
    };
    for (const layer of scene.layers) {
      if (!layer.sound || !layer.sound.length) continue;
      try {
        for (const snd of layer.sound) {
          const entry = await readAsset(snd);
          if (!entry) continue;
          const ext = (snd.split(".").pop() || "").toLowerCase();
          const mime =
            ext === "mp3" ? "audio/mpeg" : ext === "ogg" ? "audio/ogg" : ext === "flac" ? "audio/flac" : "audio/wav";
          const blob = new Blob([entry as BlobPart], { type: mime });
          const url = URL.createObjectURL(blob);
          (rt.objectUrls ??= []).push(url);
          const au = document.createElement("audio");
          au.src = url;
          au.loop = layer.soundprops?.playbackmode === "loop";
          au.volume = Math.max(0, Math.min(1, layer.soundprops?.volume ?? 1));
          au.muted = cfg.muted !== false;
          bgm.attach(au);
          if (!au.muted && effectiveUserVolume(rt, cfg) > 0) soundArmed.add(au);
          layer.soundCtl = {
            play() {
              reloadSound(au);
              soundWant.add(au);
              if (au.ended) {
                try {
                  au.currentTime = 0;
                } catch {}
              }
              bgm.flush();
              bgm.resume();
              void au.play().catch(() => {});
              wallpaperAudio.markPlayed(au);
            },
            pause() {
              soundWant.delete(au);
              au.pause();
              if (soundArmed.has(au)) unloadSound(au);
            },
            stop() {
              soundWant.delete(au);
              au.pause();
              try {
                au.currentTime = 0;
              } catch {}
              if (soundArmed.has(au)) unloadSound(au);
              wallpaperAudio.markStopped(au);
            },
            isPlaying: () => !au.paused && !au.ended,
            getVolume: () => au.volume,
            setVolume: (v: number) => {
              au.volume = Math.max(0, Math.min(1, v));
            },
          };
          wallpaperAudio.register(au, layer.name || "");
          if (!layer.soundprops?.startsilent && !rt.paused) {
            soundWant.add(au);
            bgm.resume();
            void au.play().catch(() => {});
          }
          soundAudios.push(au);
          break;
        }
      } catch (e) {
        console.warn(`声音图层 ${layer.name} 加载失败: ${(e as Error).message}`);
      }
    }

    const setSceneVolume = (vol: number) => {
      const v = Math.max(0, Math.min(1, vol));
      // 解除静音可能刚刚通过 flush() 建立路由：先更新主增益再设置元素音量，避免与主增益双重衰减。
      bgm.setVolume(v);
      for (const au of soundAudios) {
        if (bgm.routes(au)) {
          au.volume = 1;
          au.muted = v <= 0;
        } else {
          au.volume = v;
          au.muted = v <= 0;
        }
        if (v > 0) {
          soundArmed.add(au);
          if (soundUnloaded.has(au) && soundWant.has(au)) {
            reloadSound(au);
            void au.play().catch(() => {});
          }
        } else if (soundArmed.has(au)) {
          unloadSound(au);
        }
      }
    };

    rt.sceneAudio = {
      setVolume: setSceneVolume,
      audios: soundAudios,
      releaseSlots: () => {
        for (const au of soundAudios) if (soundArmed.has(au)) unloadSound(au);
      },
      reclaimSlots: () => {
        for (const au of soundAudios) if (soundUnloaded.has(au) && soundWant.has(au)) reloadSound(au);
      },
      dispose: bgmCleanup,
    };
    reapplyVolume(rt);
  };

  const pumpAudioAndMedia = (
    t: number,
    uploadThumbnailBitmap: (bmp: ImageBitmap | HTMLImageElement, w: number, h: number) => any,
  ) => {
    if (mediaSim.enabled) {
      if (live?.media) live.media.pump();
      const drv = currentMediaDriver();
      if (typeof drv?.update === "function") drv.update(t);
      const snap = drv.snapshot;
      const evts = media.diffMediaEvents(lastMediaSnap, snap);
      if (lastMediaSnap === null || evts.length) {
        if (lastMediaSnap !== null || snap.hasMedia) {
          for (const { name, event } of evts) {
            for (const sb of mediaHooks) {
              try {
                sb.callMedia(name, event);
              } catch {}
            }
          }
        }
        lastMediaSnap = media.cloneMediaSnapshot(snap);
        if (
          mediaThumbnailLastSrc !== snap.thumbnail &&
          typeof snap.thumbnail === "string" &&
          snap.thumbnail
        ) {
          const nextSrc = snap.thumbnail;
          mediaThumbnailLastSrc = nextSrc;
          void (async () => {
            try {
              const blob = await fetch(nextSrc, { cache: "no-store" }).then((r) => (r.ok ? r.blob() : null));
              if (!blob) return;
              const bmp = await createImageBitmap(blob, { premultiplyAlpha: "none" });
              if (mediaThumbnailLastSrc !== nextSrc) {
                bmp.close?.();
                return;
              }
              const bw = bmp.width;
              const bh = bmp.height;
              const palette = uploadThumbnailBitmap(bmp, bw, bh);
              bmp.close?.();
              if (palette) {
                const s = mediaSnapshot();
                s.primaryColor = media.mediaVec3(...palette.primary);
                s.secondaryColor = media.mediaVec3(...palette.secondary);
                s.tertiaryColor = media.mediaVec3(...palette.tertiary);
                s.textColor = media.mediaVec3(0.98, 0.98, 1);
                s.highContrastColor = media.mediaVec3(1, 1, 1);
              }
              reportDiag(rt, cfg, `media: $mediaThumbnail 已更新（${bw}×${bh}）`, "info");
            } catch (e) {
              reportDiag(rt, cfg, `media: 封面上传失败（${e instanceof Error ? e.message : e}）`, "warn");
            }
          })();
        }
      }
    }
    if (live?.windowTitle) live.windowTitle.pump();
    else simWindow.update(t);
  };

  return {
    supportsAudioProcessing,
    simAudio,
    simMedia,
    simWindow,
    shortcuts,
    audioSim,
    mediaSim,
    hostAudio,
    audioDriverRef,
    wallpaperAudio,
    activeAudioSnapshot,
    setFrameAudioSnapshot: (snap: any) => {
      frameAudioSnapshot = snap;
    },
    audioViews,
    animEventSinks,
    constAnimEventQueue,
    registerAnimEventSink,
    mediaHooks,
    resizeHooks,
    registerResizeHook,
    dispatchResize,
    setLastResizeDispatch: (w: number, h: number) => {
      lastResizeDispatch = { w, h };
    },
    getLastResize: () => ({ w: lastResizeW, h: lastResizeH }),
    setLastResize: (w: number, h: number) => {
      lastResizeW = w;
      lastResizeH = h;
    },
    currentMediaDriver,
    mediaSnapshot,
    registerMediaHook,
    holdMediaReplay,
    flushMediaReplay,
    dispatchMediaNow,
    mediaControl,
    getTimeOfDay: () => timeOfDayValue,
    getWindowTitleSnapshot: () => windowDriver.snapshot,
    refreshTimeOfDay: (nowMs: number) => {
      const todSec = Math.floor(nowMs / 1000);
      if (todSec !== lastTodSec) {
        lastTodSec = todSec;
        const d = new Date();
        timeOfDayValue = (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400;
      }
    },
    pumpAudioAndMedia,
    getLiveHandle: () => live,
    attachLiveSystem,
    soundAudios,
    bgm,
    mountSoundLayers,
  };
}
