// 视口的「渲染选项」：帧率上限、音量、系统音频与画质选项。
// 全局一套、localStorage 记住、所有文档共用；挂载时随 MountOptions 带入，已挂载时热更。
//
// 音频一条：音量滑杆 > 0，编辑器预览就真的出声（引擎里的声音层 / 视频音轨开始播）；
// 「系统音频」再开一路宿主 loopback 频谱喂给引擎，音频反应层（g_AudioSpectrum* uniform、
// 「音频频谱条」效果、粒子音频门控、文字脚本 registerAudioBuffers）才会跟着系统声音动。
// 试听元素接进来的频谱源（setPreviewAudio）优先于系统音频：点「试听」时看的是那首歌。

import type { AntiAliasingMode, AudioSource, MediaSource, MountOptions, ParticleQuality, PostQuality, QualityOptions, SceneInstance } from "../../renderer/src/api/editor";

export type LocalAssetsMode = NonNullable<MountOptions["localAssets"]>;
import { createSystemAudioSource, mountAudioMeter, type AudioSourceStatus, type BandsSource } from "../audio-live";
import { et } from "../i18n";

/** 带状态查询的音频源（两条源都满足；面板状态文案用） */
export type LiveBandsSource = BandsSource & { status(): AudioSourceStatus };

type WeAssetsHostState = {
  ok?: boolean;
  configuredDir?: string | null;
  activeDir?: string | null;
  sourceId?: string | null;
  hasMaterials?: boolean;
  hasFonts?: boolean;
  materialCount?: number;
  fontCount?: number;
  pickSupported?: boolean;
  cancelled?: boolean;
  unsupported?: boolean;
  error?: string;
};

export type RenderSettingsOptions = {
  fps: HTMLSelectElement;
  volume: HTMLInputElement;
  volumeVal: HTMLElement;
  aa: HTMLSelectElement;
  pq: HTMLSelectElement;
  pp: HTMLSelectElement;
  fsr: HTMLSelectElement;
  /** 渲染过程渐显（3.1，默认关；见 renderer/src/fade-in.ts 的时序契约） */
  fadeIn: HTMLInputElement;
  /**
   * 渐显是**挂载期**效果（预览循环活在加载窗口里），没有 setQuality 那样的热更通道；
   * 勾选变化后由调用方重挂预览（keepTime），否则用户看不到任何反馈、开关就成了摆设。
   */
  onFadeChange?: () => void;
  /** WE 官方软件资产引用模式与目录配置（全局偏好，不写进工程） */
  weAssetsMode?: HTMLSelectElement;
  weAssetsDir?: HTMLInputElement;
  weAssetsPick?: HTMLButtonElement;
  weAssetsClear?: HTMLButtonElement;
  weAssetsStatus?: HTMLElement;
  /** 修改 WE 官方资产模式或目录后回调（重挂预览、刷新字体列表） */
  onAssetsChange?: () => void;
  /** 可选日志回调（记录设置成功/失败，不阻塞编辑） */
  assetsLog?: (msg: string, level?: "info" | "warn" | "error") => void;
  /** 「系统音频」开关 */
  sysAudio: HTMLInputElement;
  /** 音频状态文案（关 / 等待信号 / 已连接 / 试听中） */
  audioStatus: HTMLElement;
  /** 电平条容器 */
  audioMeter: HTMLElement;
  /** 当前挂载实例（没挂上时 null） */
  instance: () => SceneInstance | null;
};

export type RenderSettings = {
  fpsCap(): number;
  localAssetsMode(): LocalAssetsMode;
  whenAssetsReady(): Promise<void>;
  stockFonts(): string[];
  refreshAssetLabels(): void;
  /** 挂载期选项：fps / volume / quality / fadeIn / localAssets，开着系统音频时再带 audio 与媒体源 */
  mountOptions(): Pick<MountOptions, "fps" | "volume" | "quality" | "fadeIn" | "localAssets"> & { audio?: AudioSource; media?: MediaSource };
  /** 试听元素的分析源（null = 试听结束，回落到系统音频 / 引擎内置源） */
  setPreviewAudio(src: LiveBandsSource | null): void;
};

const QUALITY_KEY = "webwallgl-quality";
const RENDER_KEY = "webwallgl-render";
const WE_ASSETS_KEY = "webwallgl-we-assets";
const ASSET_MODES = new Set<LocalAssetsMode>(["off", "fonts", "lazy", "all"]);

function isLocalAssetsMode(v: unknown): v is LocalAssetsMode {
  return typeof v === "string" && ASSET_MODES.has(v as LocalAssetsMode);
}

function read(key: string): Record<string, unknown> {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 隐私模式 / 配额满：只是不记住 */
  }
}

const hasOption = (sel: HTMLSelectElement, v: unknown) => typeof v === "string" && [...sel.options].some((o) => o.value === v);

export function mountRenderSettings(o: RenderSettingsOptions): RenderSettings {
  const q = read(QUALITY_KEY);
  if (hasOption(o.aa, q.aa)) o.aa.value = q.aa as string;
  if (hasOption(o.pq, q.pq)) o.pq.value = q.pq as string;
  if (hasOption(o.pp, q.pp)) o.pp.value = q.pp as string;
  if (hasOption(o.fsr, q.fsr)) o.fsr.value = q.fsr as string;
  const r = read(RENDER_KEY);
  if (hasOption(o.fps, String(r.fps ?? ""))) o.fps.value = String(r.fps);
  if (typeof r.volume === "number" && r.volume >= 0 && r.volume <= 1) o.volume.value = String(r.volume);
  if (r.sysAudio === true) o.sysAudio.checked = true;
  // 渐显默认关：localStorage 只记 true 的显式开启（缺省形态与「从没这个键」同义）
  if (r.fadeIn === true) o.fadeIn.checked = true;

  // ── WE 官方软件资产 ───────────────────────────────────────────────────
  const wa = read(WE_ASSETS_KEY);
  const hasExplicitMode = isLocalAssetsMode(wa.mode);
  const devDefault =
    typeof import.meta !== "undefined" && !!(import.meta as { env?: { DEV?: boolean } }).env?.DEV;
  let savedCustomDir: string | null = typeof wa.dir === "string" && wa.dir.trim() ? wa.dir.trim() : null;
  let weMode: LocalAssetsMode = hasExplicitMode ? (wa.mode as LocalAssetsMode) : savedCustomDir || devDefault ? "lazy" : "off";
  if (o.weAssetsMode && hasOption(o.weAssetsMode, weMode)) o.weAssetsMode.value = weMode;
  if (o.weAssetsDir && savedCustomDir) o.weAssetsDir.value = savedCustomDir;

  let hostState: WeAssetsHostState | null = null;
  let hostDown = false;
  let lastError: string | null = null;
  let busy = false;
  let cachedFonts: string[] = [];
  let fontsLoadedFor = "";

  const saveWeAssets = () => write(WE_ASSETS_KEY, { mode: weMode, ...(savedCustomDir ? { dir: savedCustomDir } : {}) });

  const sourceLabel = (id: string | null | undefined) => {
    if (id === "custom") return et("render.weAssetsSrcCustom");
    if (id === "env") return et("render.weAssetsSrcEnv");
    return et("render.weAssetsSrcLocal");
  };

  const renderWeAssetsUi = () => {
    if (o.weAssetsMode && hasOption(o.weAssetsMode, weMode)) o.weAssetsMode.value = weMode;
    const displayDir = hostState?.configuredDir ?? savedCustomDir ?? "";
    if (o.weAssetsDir && document.activeElement !== o.weAssetsDir) o.weAssetsDir.value = displayDir;
    if (o.weAssetsDir) {
      o.weAssetsDir.disabled = busy || hostDown;
      o.weAssetsDir.title = hostState?.activeDir || displayDir || et("render.weAssetsDirTip");
    }
    if (o.weAssetsPick) o.weAssetsPick.disabled = busy || hostDown;
    if (o.weAssetsClear) o.weAssetsClear.disabled = busy || hostDown || !(hostState?.configuredDir || savedCustomDir);
    if (o.weAssetsStatus) {
      o.weAssetsStatus.classList.remove("is-ok", "is-err");
      if (lastError) {
        o.weAssetsStatus.classList.add("is-err");
        o.weAssetsStatus.textContent = lastError;
        o.weAssetsStatus.title = lastError;
      } else if (hostDown) {
        o.weAssetsStatus.textContent = et("render.weAssetsNoHost");
        o.weAssetsStatus.title = "";
      } else if (hostState?.activeDir) {
        if (weMode === "off") {
          o.weAssetsStatus.textContent = et("render.weAssetsStatusOff", { src: sourceLabel(hostState.sourceId) });
        } else {
          o.weAssetsStatus.classList.add("is-ok");
          o.weAssetsStatus.textContent = et("render.weAssetsStatusConnected", {
            src: sourceLabel(hostState.sourceId),
            m: hostState.materialCount ?? 0,
            f: hostState.fontCount ?? 0,
          });
        }
        o.weAssetsStatus.title = hostState.activeDir;
      } else {
        o.weAssetsStatus.textContent = et("render.weAssetsStatusDisconnected");
        o.weAssetsStatus.title = "";
      }
    }
  };

  async function refreshStockFonts() {
    if (weMode === "off" || !hostState?.hasFonts || !hostState.sourceId || !hostState.activeDir) {
      cachedFonts = [];
      fontsLoadedFor = "";
      return;
    }
    const key = `${hostState.sourceId}|${hostState.activeDir}`;
    if (fontsLoadedFor === key) return;
    try {
      const res = await fetch(`/api/local-assets/${encodeURIComponent(hostState.sourceId)}/fonts/index.json`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { names?: string[] };
      cachedFonts = Array.isArray(data.names) ? data.names : [];
      fontsLoadedFor = key;
    } catch {
      cachedFonts = [];
      fontsLoadedFor = "";
    }
  }

  async function reqJson(url: string, init?: RequestInit): Promise<WeAssetsHostState> {
    const res = await fetch(url, init);
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("application/json")) throw new Error(`HOST_UNAVAILABLE:${res.status}`);
    const data = (await res.json()) as WeAssetsHostState;
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function postWeAssetsDir(body: unknown): Promise<WeAssetsHostState> {
    return reqJson("/api/local-assets-dir", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  const assetsReadyPromise: Promise<void> = (async () => {
    if (!o.weAssetsMode && !o.weAssetsDir && !o.weAssetsPick && !o.weAssetsClear && !o.weAssetsStatus) return;
    try {
      if (savedCustomDir) {
        try {
          hostState = await postWeAssetsDir({ dir: savedCustomDir });
          savedCustomDir = hostState.configuredDir ?? savedCustomDir;
          saveWeAssets();
        } catch (e) {
          const msg = (e as Error).message;
          if (msg.startsWith("HOST_UNAVAILABLE:")) throw e;
          lastError = msg;
          savedCustomDir = null;
          saveWeAssets();
          hostState = await reqJson("/api/local-assets-dir");
        }
      } else {
        hostState = await reqJson("/api/local-assets-dir");
        // 非开发环境（桌面安装包/静态构建）若宿主已有官方目录（host-config.json / WE_LOCAL_ASSETS）且用户未显式关闭，自动启用
        if (!hasExplicitMode && hostState.activeDir && weMode === "off") {
          weMode = "lazy";
        }
      }
      await refreshStockFonts();
    } catch {
      hostDown = true;
    }
    renderWeAssetsUi();
  })();

  const applyHostState = async (st: WeAssetsHostState, { clear, promote }: { clear?: boolean; promote?: boolean } = {}) => {
    hostState = st;
    hostDown = false;
    lastError = null;
    savedCustomDir = clear ? null : (st.configuredDir ?? null);
    if (promote && weMode === "off") weMode = "lazy";
    saveWeAssets();
    await refreshStockFonts();
    renderWeAssetsUi();
    o.onAssetsChange?.();
  };

  const commitDir = async (rawDir: string) => {
    const trimmed = rawDir.trim();
    if (!trimmed) {
      await clearDir();
      return;
    }
    if (trimmed === (hostState?.configuredDir ?? savedCustomDir ?? "") && !lastError) return;
    busy = true;
    renderWeAssetsUi();
    try {
      const st = await postWeAssetsDir({ dir: trimmed });
      await applyHostState(st, { promote: true });
      o.assetsLog?.(
        et("log.weAssetsSet", {
          dir: st.activeDir ?? trimmed,
          m: st.materialCount ?? 0,
          f: st.fontCount ?? 0,
        }),
      );
    } catch (e) {
      const msg = (e as Error).message;
      lastError = msg;
      if (o.weAssetsDir) o.weAssetsDir.value = hostState?.configuredDir ?? savedCustomDir ?? "";
      o.assetsLog?.(et("err.weAssetsDir", { msg }), "error");
    } finally {
      busy = false;
      renderWeAssetsUi();
    }
  };

  const clearDir = async () => {
    if (busy || hostDown) return;
    busy = true;
    renderWeAssetsUi();
    try {
      const st = await postWeAssetsDir({ clear: true });
      await applyHostState(st, { clear: true });
      o.assetsLog?.(et("log.weAssetsCleared"));
    } catch (e) {
      const msg = (e as Error).message;
      lastError = msg;
      o.assetsLog?.(et("err.weAssetsDir", { msg }), "error");
    } finally {
      busy = false;
      renderWeAssetsUi();
    }
  };

  if (o.weAssetsMode) {
    o.weAssetsMode.onchange = () => {
      if (!isLocalAssetsMode(o.weAssetsMode!.value) || o.weAssetsMode!.value === weMode) return;
      weMode = o.weAssetsMode!.value;
      saveWeAssets();
      void refreshStockFonts().then(() => {
        renderWeAssetsUi();
        o.onAssetsChange?.();
      });
    };
  }
  if (o.weAssetsDir) {
    o.weAssetsDir.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void commitDir(o.weAssetsDir!.value);
      }
    };
    o.weAssetsDir.onchange = () => void commitDir(o.weAssetsDir!.value);
  }
  if (o.weAssetsPick) {
    o.weAssetsPick.onclick = async () => {
      if (busy || hostDown) return;
      busy = true;
      renderWeAssetsUi();
      try {
        const data = await postWeAssetsDir({ pick: true });
        if (data.cancelled) {
          if (!data.unsupported) return;
          const typed = window.prompt(et("prompt.weAssetsDir"), o.weAssetsDir?.value || hostState?.activeDir || "");
          if (typed === null) return;
          busy = false;
          await commitDir(typed);
          return;
        }
        await applyHostState(data, { promote: true });
        o.assetsLog?.(
          et("log.weAssetsSet", {
            dir: data.activeDir ?? "",
            m: data.materialCount ?? 0,
            f: data.fontCount ?? 0,
          }),
        );
      } catch (e) {
        const msg = (e as Error).message;
        lastError = msg;
        o.assetsLog?.(et("err.weAssetsDir", { msg }), "error");
      } finally {
        busy = false;
        renderWeAssetsUi();
      }
    };
  }
  if (o.weAssetsClear) {
    o.weAssetsClear.onclick = () => void clearDir();
  }
  renderWeAssetsUi();

  const quality = () => ({
    antiAliasing: o.aa.value as AntiAliasingMode,
    particles: o.pq.value as ParticleQuality,
    postProcessing: o.pp.value as PostQuality,
    upscaling: o.fsr.value as NonNullable<QualityOptions["upscaling"]>,
  });
  const saveQuality = () => write(QUALITY_KEY, { aa: o.aa.value, pq: o.pq.value, pp: o.pp.value, fsr: o.fsr.value });
  const saveRender = () =>
    write(RENDER_KEY, { fps: Number(o.fps.value), volume: Number(o.volume.value), sysAudio: o.sysAudio.checked, fadeIn: o.fadeIn.checked });
  const syncVolumeLabel = () => (o.volumeVal.textContent = `${Math.round(Number(o.volume.value) * 100)}%`);

  // ── 音频源 ─────────────────────────────────────────────────────────────
  const sys = createSystemAudioSource();
  const meter = mountAudioMeter(o.audioMeter);
  let previewSrc: LiveBandsSource | null = null;
  if (o.sysAudio.checked) sys.start();
  const activeSrc = (): LiveBandsSource | null => previewSrc ?? (o.sysAudio.checked ? sys : null);
  const statusText = (s: AudioSourceStatus) =>
    et(s === "live" ? "audio.live" : s === "preview" ? "audio.previewing" : s === "idle" ? "audio.idle" : "audio.off");
  const syncAudioStatus = () => (o.audioStatus.textContent = statusText(activeSrc()?.status() ?? "off"));
  meter.onFrame(syncAudioStatus);
  /** 开/关/换源都走这里：挂载后热更引擎音频源 + 媒体源 + 电平条 + 状态文案 */
  const applyAudio = () => {
    const src = activeSrc();
    o.instance()?.setAudio(src);
    // 封面走同一条系统实况：频谱和 Now Playing 是宿主同一个 SSE 推下来的，
    // 只装频谱就会出现「音条会动、封面不出来」。关掉时交回引擎内置媒体源。
    o.instance()?.setMedia(o.sysAudio.checked ? sys.media() : null);
    meter.setSource(src);
    syncAudioStatus();
  };

  o.fps.onchange = () => {
    saveRender();
    o.instance()?.setFps(Number(o.fps.value));
  };
  o.volume.oninput = () => {
    syncVolumeLabel();
    o.instance()?.setVolume(Number(o.volume.value));
  };
  o.volume.onchange = saveRender;
  o.sysAudio.onchange = () => {
    if (o.sysAudio.checked) sys.start();
    else sys.stop();
    saveRender();
    applyAudio();
  };
  o.aa.onchange = () => {
    saveQuality();
    o.instance()?.setQuality({ antiAliasing: quality().antiAliasing });
  };
  o.pq.onchange = () => {
    saveQuality();
    o.instance()?.setQuality({ particles: quality().particles });
  };
  o.pp.onchange = () => {
    saveQuality();
    o.instance()?.setQuality({ postProcessing: quality().postProcessing });
  };
  o.fsr.onchange = () => {
    saveQuality();
    o.instance()?.setQuality({ upscaling: quality().upscaling });
  };
  // 渐显没有热更通道（效果活在加载窗口里）：存档 + 重挂预览。重挂走调用方注入的
  // onFadeChange（mountCurrent(keepTime)），面板模块不碰实例生命周期。
  o.fadeIn.onchange = () => {
    saveRender();
    o.onFadeChange?.();
  };
  syncVolumeLabel();
  syncAudioStatus();

  return {
    fpsCap: () => Number(o.fps.value),
    localAssetsMode: () => weMode,
    whenAssetsReady: () => assetsReadyPromise,
    stockFonts: () => cachedFonts,
    refreshAssetLabels: renderWeAssetsUi,
    mountOptions: () => {
      const opts: Pick<MountOptions, "fps" | "volume" | "quality" | "fadeIn" | "localAssets"> & { audio?: AudioSource; media?: MediaSource } = {
        fps: Number(o.fps.value),
        volume: Number(o.volume.value),
        quality: quality(),
        fadeIn: o.fadeIn.checked,
        localAssets: weMode,
      };
      // 只在真开着音频源时才带 audio 键：mount.ts 里「键存在」= 显式接管整条音频模拟，
      // 传 null 会连引擎内置的 BGM 分析一起关掉（音频反应层连壁纸自带的歌都不跟）。
      const src = activeSrc();
      if (src) opts.audio = src;
      // 系统媒体源（封面 / 歌名）与系统音频同一个开关：媒体键同理只在开时才带。
      if (o.sysAudio.checked) opts.media = sys.media();
      return opts;
    },
    setPreviewAudio: (src) => {
      previewSrc = src;
      applyAudio();
    },
  };
}
