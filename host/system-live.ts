/**
 * 测试台「系统实况」——经 media-bridge（Node 子进程 + JSON 行协议）读真实系统媒体与系统输出频谱。
 *
 * media-bridge（仓库同级 ../media-bridge，Rust 单二进制，跨平台）负责：
 *   - Now Playing：MediaRemote / GSMTC / MPRIS，覆盖 Music / Spotify / 浏览器 / 任意播放器
 *     （事件：track / playback / artwork，只报变化）
 *   - 系统音频：回环采集**系统输出**（不是麦克风，无需浏览器录音授权），
 *     64 段 0-255 对数频谱（事件：spectrum，按订阅间隔推送）
 *   - 反向控制：play / pause / next / previous …（能力位 + 回执）
 *
 * 二进制解析顺序：MEDIA_BRIDGE_BIN 环境变量 → 自动安装位置 ~/.webwallgl/bin → 仓库内
 * vendor/media-bridge/<os>-<arch>/ → 同级 ../media-bridge/{target/release,dist,target/debug}
 * → PATH 上的 media-bridge。都找不到时 backend="none"，HTTP 端点照常应答（空快照），
 * 前端回落模拟源。打包应用会自动下载（app-entry.ts）或内置（桌面安装包）。
 *
 * 前台窗口 media-bridge 不管，仍走 AppleScript 轮询（System Events）。
 *
 * 本模块维护一份内存缓存，由子进程事件更新；HTTP/SSE 只读缓存。
 * 频谱帧经 onAudioFrame 回调交给 wallpaper-host 的 SSE 下发，浏览器侧不再采集。
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fillCollapsedSubBass } from "../shared/audio-bands.mjs";
import { installedMediaBridgePath, mediaBridgeAsset } from "./media-bridge-release.mjs";
import {
  lookupOnlineArtwork,
  onlineArtworkCacheKey,
  onlineArtworkEnabled,
  readOnlineArtworkCache,
  writeOnlineArtworkCache,
} from "./artwork-online";

const execFileAsync = promisify(execFile);

export type LiveMediaSnap = {
  hasMedia: boolean;
  /** 0 stopped / 1 playing / 2 paused —— 对齐 MediaPlaybackEvent */
  state: 0 | 1 | 2;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  position: number;
  duration: number;
  app: string;
  /** 当前曲目是否有缓存封面（经 /api/system/artwork 取） */
  hasArtwork: boolean;
  /** 数据从哪来，便于诊断 */
  source: "media-bridge" | "none";
};

export type LiveWindowSnap = {
  app: string;
  title: string;
  url: string;
};

export type MediaControl = "skipNext" | "skipPrevious" | "play" | "pause" | "playPause";

/** media-bridge spectrum 事件帧：64 段 0-255 对数刻度 */
export type AudioFrame = {
  bands: number[];
  peak: number;
  rms: number;
  sampleRate: number;
  tsMs: number;
};

/** 音频采集侧状态（给前端状态条 / 诊断用） */
export type AudioStatus = "live" | "denied" | "unavailable" | "idle" | "off";

const EMPTY_MEDIA: LiveMediaSnap = {
  hasMedia: false,
  state: 0,
  title: "",
  artist: "",
  album: "",
  albumArtist: "",
  position: 0,
  duration: 0,
  app: "",
  hasArtwork: false,
  source: "none",
};

export type CachedArtwork = {
  mime: string;
  data: Buffer;
  /** title|artist|album，与前端 trackKey 对齐 */
  key: string;
};

/** 当前曲目封面（不进 SSE JSON） */
let serviceArtwork: CachedArtwork | null = null;
/** 已读过的封面文件，避免 track/artwork 事件重复读盘 */
let artworkReadPath = "";
/** 已发起过在线封面查询的曲目键：同一首歌只查一次（播放事件每 ~1s 一条） */
let onlineArtworkKey = "";

const EMPTY_WINDOW: LiveWindowSnap = { app: "", title: "", url: "" };

const WINDOW_POLL_MS = 1_500;
const BRIDGE_CALL_TIMEOUT_MS = 4_000;
const BRIDGE_RESPAWN_DELAY_MS = 2_000;
const BRIDGE_MAX_RESPAWNS = 8;
/** 首次启用系统音频采集的等待上限：超时说明原生音频 tap 阻塞了 stdio 循环，自动回落 --no-audio 保住媒体实况 */
const SPECTRUM_INIT_TIMEOUT_MS = 1_500;
/** 频谱订阅间隔：20Hz 对可视化足够，SSE 本地转发无压力 */
const SPECTRUM_INTERVAL_MS = 50;
const MEDIA_EVENTS = ["track", "playback", "artwork", "lyrics", "status", "error"] as const;
const ALL_EVENTS = [...MEDIA_EVENTS, "spectrum"] as const;

class BridgeCallError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

// ---------- media-bridge 子进程（stdio JSON 行）----------

export type LiveStartResult = {
  backend: LiveService["backend"];
  bin: string | null;
  reason?: "ready" | "missing" | "disabled" | "failed";
};

type LiveService = {
  media: LiveMediaSnap;
  window: LiveWindowSnap;
  backend: "media-bridge" | "none";
  started: boolean;
};

const service: LiveService = {
  media: { ...EMPTY_MEDIA },
  window: { ...EMPTY_WINDOW },
  backend: "none",
  started: false,
};

let bridgeBin: string | null = null;
let bridgeBinResolved = false;
let bridgeProc: ChildProcess | null = null;
let startPromise: Promise<LiveStartResult> | null = null;
let bridgeBuf = "";
let bridgeSeq = 0;
let bridgeRespawns = 0;
let bridgeShuttingDown = false;
let serviceEpoch = 0;
let bridgeSessionReady = false;
let audioDisabledByFallback = false;
const pending = new Map<
  number,
  { resolve: (msg: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }
>();

/** 最新频谱帧 + 采集侧状态 */
let latestAudio: AudioFrame | null = null;
let lastAudioAtMs = 0;
let audioStatus: AudioStatus = "idle";

const audioFrameListeners = new Set<(frame: AudioFrame) => void>();

/** 频谱帧到达时回调（wallpaper-host 用它向 SSE 客户端扇出） */
export function onAudioFrame(cb: (frame: AudioFrame) => void): () => void {
  audioFrameListeners.add(cb);
  return () => audioFrameListeners.delete(cb);
}

export function getAudioStatus(): AudioStatus {
  if (service.backend !== "media-bridge") return "off";
  if (audioStatus === "live" && Date.now() - lastAudioAtMs > 1_500) return "unavailable";
  return audioStatus;
}

export function getLatestAudioFrame(): AudioFrame | null {
  return latestAudio;
}

function recordAudioFrame(frame: AudioFrame) {
  latestAudio = frame;
  lastAudioAtMs = Date.now();
  if (audioStatus !== "live") audioStatus = "live";
  for (const cb of audioFrameListeners) {
    try {
      cb(frame);
    } catch {
      /* 单个订阅者抛错不影响其他 */
    }
  }
}

function recordAudioSourceState(state: string) {
  if (state === "running") {
    // 真正"活"要看帧有没有来；这里只把 denied/unavailable 摘掉
    if (audioStatus === "denied" || audioStatus === "unavailable") audioStatus = "idle";
  } else if (state === "denied") {
    audioStatus = "denied";
  } else if (state === "unavailable" || state === "error") {
    audioStatus = "unavailable";
  }
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const VENDOR_OS_OF: Record<string, string> = { darwin: "mac", win32: "win", linux: "linux" };

/** 枚举当前平台及工作目录/仓库下所有可能的 media-bridge 二进制候选路径 */
export function mediaBridgeCandidates(
  roots: string[] = [process.cwd(), resolve(MODULE_DIR, ".."), MODULE_DIR],
  platform = process.platform,
  arch = process.arch,
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (p: string | null | undefined) => {
    if (!p) return;
    if (!seen.has(p)) {
      seen.add(p);
      candidates.push(p);
    }
  };
  const override = process.env.MEDIA_BRIDGE_BIN?.trim();
  add(override);
  add(installedMediaBridgePath(platform));

  const exe = platform === "win32" ? "media-bridge.exe" : "media-bridge";
  const osDir = VENDOR_OS_OF[platform];
  const archDir = arch === "arm64" ? "arm64" : "x64";
  const releaseAsset = mediaBridgeAsset(platform, arch, false);

  const uniqueRoots = [...new Set(roots.map((r) => resolve(r)))];
  for (const base of uniqueRoots) {
    if (osDir) {
      add(resolve(base, "vendor", "media-bridge", `${osDir}-${archDir}`, exe));
    }
    for (const repoDir of [resolve(base, "../media-bridge"), resolve(base, "media-bridge")]) {
      add(resolve(repoDir, "target", "release", exe));
      if (releaseAsset) add(resolve(repoDir, "dist", releaseAsset));
      add(resolve(repoDir, "target", "debug", exe));
    }
  }
  return candidates;
}

/**
 * 解析 media-bridge 二进制：env 覆盖（桌面安装包内置的经 Electron 主进程设到这里）→ 自动安装位置
 * （~/.webwallgl/bin，见 media-bridge-release.mjs）→ 仓库 vendor/media-bridge → 同级构建产物 → PATH。
 * 结果（含失败）缓存。
 */
export async function resolveBridgeBin(): Promise<string | null> {
  if (bridgeBinResolved) return bridgeBin;
  bridgeBinResolved = true;
  if (process.env.WWGL_NO_MEDIA_BRIDGE === "1") return null;
  for (const p of mediaBridgeCandidates()) {
    try {
      const st = await stat(p);
      if (!st.isFile()) continue;
      if (process.platform !== "win32") await access(p, constants.X_OK);
      bridgeBin = p;
      return bridgeBin;
    } catch {
      /* 下一个候选 */
    }
  }
  if (process.platform !== "win32") {
    try {
      const { stdout } = await execFileAsync("which", ["media-bridge"], {
        timeout: 2_000,
        encoding: "utf8",
      });
      const p = stdout.trim();
      if (p) {
        bridgeBin = p;
        return bridgeBin;
      }
    } catch {
      /* PATH 上没有 */
    }
  }
  return null;
}

/** 调一次方法，resolve 出 result；`ok:false` / 超时 / 进程不在 → reject */
function callBridge(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = BRIDGE_CALL_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (!bridgeProc || !bridgeProc.stdin) {
      reject(new Error("media-bridge 未运行"));
      return;
    }
    const id = ++bridgeSeq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new BridgeCallError(`media-bridge ${method} 超时`, "timeout"));
    }, timeoutMs);
    const settle = (msg: Record<string, unknown>) => {
      if (msg.ok === true) {
        resolve((msg.result ?? {}) as Record<string, unknown>);
      } else {
        const err = (msg.error ?? {}) as Record<string, unknown>;
        reject(
          new BridgeCallError(
            String(err.message ?? err.code ?? `${method} 失败`),
            String(err.code ?? "error"),
          ),
        );
      }
    };
    pending.set(id, { resolve: settle, timer });
    try {
      bridgeProc.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

function applyNow(now: unknown) {
  if (now == null || typeof now !== "object") return;
  const o = now as Record<string, unknown>;
  const playback = (o.playback ?? {}) as Record<string, unknown>;
  const track = (o.track ?? null) as Record<string, unknown> | null;
  const stateStr = String(playback.state ?? "stopped");

  if (o.hasMedia !== true || !track || stateStr === "stopped") {
    service.media = { ...EMPTY_MEDIA };
    // 曲目没了就一并丢掉封面与「已查过」的记号，下一首重新判定
    serviceArtwork = null;
    artworkReadPath = "";
    onlineArtworkKey = "";
    return;
  }

  const source = (track.source ?? {}) as Record<string, unknown>;
  const artwork = (track.artwork ?? null) as Record<string, unknown> | null;
  // control 等回执里的 now 可能省略 artwork；曲目没换就不回退封面标志
  const prev = service.media;
  const sameTrack =
    prev.hasMedia &&
    prev.title === String(track.title ?? "") &&
    prev.artist === String(track.artist ?? "") &&
    prev.album === String(track.album ?? "");
  const hasArtwork = !!(artwork && artwork.path) || (sameTrack && prev.hasArtwork);

  const snap: LiveMediaSnap = {
    hasMedia: true,
    state: stateStr === "playing" ? 1 : 2,
    title: String(track.title ?? ""),
    artist: String(track.artist ?? ""),
    album: String(track.album ?? ""),
    albumArtist: String(track.albumArtist ?? ""),
    position: Number(playback.positionMs ?? 0) / 1000,
    duration: Number(track.durationMs ?? playback.durationMs ?? 0) / 1000,
    app: String(source.appName ?? ""),
    hasArtwork,
    source: "media-bridge",
  };
  service.media = snap;
  service.backend = "media-bridge";

  // 封面落盘在 media-bridge 缓存目录，直接读文件进内存（HTTP 端点只读缓存）
  if (artwork && typeof artwork.path === "string") {
    void refreshArtwork(String(artwork.path), String(artwork.mime ?? "image/jpeg"));
  } else {
    // 播放器不给封面（实测汽水音乐不写 ArtworkData）→ 按歌名+歌手去公开曲库补一张
    void refreshOnlineArtwork(snap);
  }
}

/**
 * 在线封面兜底：只在播放器没给封面、且本曲还没查过时发起一次。
 * 查不到就保持「无封面」（绝不伪造），查到了才把 hasArtwork 翻成 true —— 前端据此
 * 换 /api/system/artwork 的 URL，编辑器与壁纸都走同一条通道。
 */
async function refreshOnlineArtwork(snap: LiveMediaSnap) {
  if (!onlineArtworkEnabled()) return;
  const title = snap.title.trim();
  if (!title) return;
  const key = `${snap.title}|${snap.artist}|${snap.album}`;
  if (serviceArtwork?.key === key) return;
  if (onlineArtworkKey === key) return;
  onlineArtworkKey = key;
  const cacheKey = onlineArtworkCacheKey({ title, artist: snap.artist, album: snap.album });
  try {
    const cached = await readOnlineArtworkCache(cacheKey);
    const art = cached ?? (await lookupOnlineArtwork({ title, artist: snap.artist, album: snap.album }));
    if (!art) return;
    // 查询期间可能已经换歌：只认当前曲目
    if (`${service.media.title}|${service.media.artist}|${service.media.album}` !== key) return;
    serviceArtwork = { mime: art.mime, data: art.data, key };
    if (!cached) void writeOnlineArtworkCache(cacheKey, art);
    service.media = { ...service.media, hasArtwork: true };
  } catch {
    /* 在线源失败 = 无封面，交给前端回落默认外观 */
  }
}

async function refreshArtwork(path: string, mime: string) {
  if (path === artworkReadPath && serviceArtwork) return;
  try {
    const data = await readFile(path);
    artworkReadPath = path;
    serviceArtwork = {
      mime,
      data,
      key: `${service.media.title}|${service.media.artist}|${service.media.album}`,
    };
  } catch {
    /* 封面文件暂时读不到（竞态/权限）就等下一个事件；实在没有就走在线源 */
    void refreshOnlineArtwork(service.media);
  }
}

function handleBridgeEvent(msg: Record<string, unknown>) {
  const event = String(msg.event ?? "");
  if (event === "track" || event === "playback") {
    applyNow(msg.now);
  } else if (event === "artwork") {
    const art = (msg.artwork ?? null) as Record<string, unknown> | null;
    if (art && typeof art.path === "string") {
      void refreshArtwork(String(art.path), String(art.mime ?? "image/jpeg"));
    }
  } else if (event === "spectrum") {
    const frame = (msg.frame ?? null) as Record<string, unknown> | null;
    if (frame && Array.isArray(frame.bands) && frame.bands.length === 64) {
      const sampleRate = Number(frame.sampleRate ?? 16000);
      const bands = fillCollapsedSubBass(
        frame.bands.map((b) => Math.max(0, Math.min(255, Number(b) || 0))),
        sampleRate,
      );
      recordAudioFrame({
        bands,
        peak: Number(frame.peak ?? 0),
        rms: Number(frame.rms ?? 0),
        sampleRate,
        tsMs: Number(frame.tsMs ?? Date.now()),
      });
    }
  } else if (event === "status") {
    const status = (msg.status ?? null) as Record<string, unknown> | null;
    const sources = Array.isArray(status?.sources) ? status!.sources : [];
    for (const s of sources as Record<string, unknown>[]) {
      if (String(s.name ?? "") === "audio") recordAudioSourceState(String(s.state ?? ""));
    }
  } else if (event === "error") {
    // 数据源出错（如 macOS 音频录制未授权）：按来源标记，别反复触发采集
    if (String(msg.source ?? "") === "audio") {
      recordAudioSourceState(String(msg.code ?? "unavailable") === "denied" ? "denied" : "unavailable");
    }
  }
}

function handleBridgeLine(line: string) {
  if (!line) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    /* 坏行忽略 */
    return;
  }
  if (msg.event !== undefined) {
    handleBridgeEvent(msg);
    return;
  }
  if (msg.id === null || msg.id === undefined) return;
  const entry = pending.get(Number(msg.id));
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(Number(msg.id));
  entry.resolve(msg);
}

function rejectAllPending(code: string, message: string) {
  for (const [, entry] of pending) {
    clearTimeout(entry.timer);
    entry.resolve({ ok: false, error: { code, message } });
  }
  pending.clear();
}

function stopBridge(signal: NodeJS.Signals = "SIGTERM") {
  bridgeShuttingDown = true;
  bridgeSessionReady = false;
  if (bridgeProc) {
    try {
      bridgeProc.kill(signal);
    } catch {
      /* ignore */
    }
    bridgeProc = null;
  }
  rejectAllPending("stopped", "media-bridge 已停止");
}

function spawnBridge(bin: string, extraArgs: string[] = []) {
  bridgeShuttingDown = false;
  bridgeSessionReady = false;
  let child: ChildProcess;
  try {
    child = spawn(bin, ["serve", ...extraArgs], { stdio: ["pipe", "pipe", "pipe"] });
  } catch {
    service.backend = "none";
    return;
  }
  bridgeProc = child;
  bridgeBuf = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    bridgeBuf += chunk;
    let idx: number;
    while ((idx = bridgeBuf.indexOf("\n")) >= 0) {
      const line = bridgeBuf.slice(0, idx).trim();
      bridgeBuf = bridgeBuf.slice(idx + 1);
      handleBridgeLine(line);
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", () => {
    /* media-bridge 的日志走 stderr；测试台不转发 */
  });
  child.on("error", () => {
    if (bridgeProc !== child) return;
    bridgeProc = null;
    rejectAllPending("error", "media-bridge 启动出错");
  });
  child.on("exit", () => {
    if (bridgeProc !== child) return;
    const wasReady = bridgeSessionReady;
    bridgeProc = null;
    bridgeSessionReady = false;
    service.backend = "none";
    audioStatus = "off";
    latestAudio = null;
    rejectAllPending("exited", "media-bridge 已退出");
    // dev server 常驻，已就绪的 media-bridge 意外退出（崩溃/被杀）时拉起，启动失败的不盲目反复重启
    if (wasReady && !bridgeShuttingDown && service.started && bridgeRespawns < BRIDGE_MAX_RESPAWNS) {
      bridgeRespawns++;
      setTimeout(() => {
        if (!bridgeShuttingDown && !bridgeProc) {
          service.started = false;
          startPromise = null;
          void startLiveSystemService();
        }
      }, BRIDGE_RESPAWN_DELAY_MS).unref?.();
    }
  });
}

async function initBridgeSession(enableAudio: boolean) {
  await callBridge("hello", {}, 6_000);
  bridgeRespawns = 0;
  bridgeSessionReady = true;
  service.backend = "media-bridge";
  // 1) 先只订阅媒体/歌词/状态事件（不触碰原生音频 tap），确保 Now Playing 立即建立且永不被音频权限阻塞
  await callBridge("subscribe", { events: [...MEDIA_EVENTS] });
  applyNow(await callBridge("now"));
  if (!enableAudio) {
    audioStatus = "unavailable";
    return;
  }
  // 2) 再尝试打开系统音频频谱；若 stdioDispatch 被原生音频初始化死锁（超时），抛给上层改用 --no-audio 重启
  try {
    await callBridge(
      "subscribe",
      { events: [...ALL_EVENTS], intervalMs: SPECTRUM_INTERVAL_MS },
      SPECTRUM_INIT_TIMEOUT_MS,
    );
    const frame = await callBridge("spectrum", {}, SPECTRUM_INIT_TIMEOUT_MS);
    if (Array.isArray(frame.bands)) recordAudioFrame(frame as unknown as AudioFrame);
  } catch (e) {
    if (e instanceof BridgeCallError && e.code === "timeout") throw e;
    const code = e instanceof BridgeCallError ? e.code : "unavailable";
    recordAudioSourceState(code === "denied" ? "denied" : "unavailable");
    void callBridge("subscribe", { events: [...MEDIA_EVENTS] }).catch(() => {
      /* 退订失败不影响已建立的媒体事件流 */
    });
  }
}

async function startBridgeWithFallback(bin: string, epoch: number): Promise<boolean> {
  if (epoch !== serviceEpoch) return false;
  try {
    spawnBridge(bin, audioDisabledByFallback ? ["--no-audio"] : []);
    await initBridgeSession(!audioDisabledByFallback);
    if (epoch !== serviceEpoch) {
      stopBridge("SIGKILL");
      service.backend = "none";
      return false;
    }
    return true;
  } catch (e) {
    const audioTimedOut = !audioDisabledByFallback && e instanceof BridgeCallError && e.code === "timeout";
    stopBridge(audioTimedOut ? "SIGKILL" : "SIGTERM");
    service.backend = "none";
    if (audioTimedOut && epoch === serviceEpoch) {
      audioDisabledByFallback = true;
      audioStatus = "unavailable";
      try {
        spawnBridge(bin, ["--no-audio"]);
        await initBridgeSession(false);
        if (epoch !== serviceEpoch) {
          stopBridge("SIGKILL");
          service.backend = "none";
          return false;
        }
        return true;
      } catch {
        stopBridge("SIGKILL");
        service.backend = "none";
      }
    }
    return false;
  }
}

// ---------- 前台窗口（media-bridge 不管，AppleScript 轮询）----------

async function readFrontWindowOnce(): Promise<LiveWindowSnap> {
  if (process.platform !== "darwin") return { ...EMPTY_WINDOW };
  let raw = "";
  try {
    const { stdout } = await execFileAsync(
      "osascript",
      [
        "-e",
        `tell application "System Events"
  set p to first application process whose frontmost is true
  set appName to name of p
  set winTitle to ""
  try
    set winTitle to name of front window of p
  end try
  return appName & "|||" & winTitle
end tell`,
      ],
      { timeout: 4_000, encoding: "utf8", maxBuffer: 256 * 1024 },
    );
    raw = stdout.trim();
  } catch {
    return { ...EMPTY_WINDOW };
  }
  const p = raw === "none" ? [] : raw.split("|||");
  if (p.length < 1) return { ...EMPTY_WINDOW };
  return { app: p[0] || "", title: p[1] || "", url: "" };
}

let windowTimer: ReturnType<typeof setInterval> | null = null;

async function pollWindow() {
  try {
    service.window = await readFrontWindowOnce();
  } catch {
    /* keep */
  }
}

// ---------- 对外 API（wallpaper-host 端点只读这些）----------

/**
 * 启动后台采集（幂等）。Vite 插件 configureServer 时调一次即可。
 */
export async function startLiveSystemService(): Promise<LiveStartResult> {
  if (service.started && startPromise) return startPromise;
  if (service.started) {
    return {
      backend: service.backend,
      bin: bridgeBin,
      reason:
        service.backend === "media-bridge"
          ? "ready"
          : process.env.WWGL_NO_MEDIA_BRIDGE === "1"
            ? "disabled"
            : bridgeBin
              ? "failed"
              : "missing",
    };
  }
  service.started = true;
  bridgeShuttingDown = false;
  const epoch = serviceEpoch;

  startPromise = (async (): Promise<LiveStartResult> => {
    const bin = await resolveBridgeBin();
    if (epoch !== serviceEpoch) {
      return { backend: "none", bin: null, reason: "disabled" };
    }
    if (!bin) {
      service.backend = "none";
      if (process.platform === "darwin" && epoch === serviceEpoch) {
        await pollWindow();
        if (epoch === serviceEpoch) {
          windowTimer ??= setInterval(() => void pollWindow(), WINDOW_POLL_MS);
          windowTimer.unref?.();
        }
      }
      return {
        backend: "none",
        bin: null,
        reason: process.env.WWGL_NO_MEDIA_BRIDGE === "1" ? "disabled" : "missing",
      };
    }

    const ok = await startBridgeWithFallback(bin, epoch);
    if (epoch !== serviceEpoch) {
      return { backend: "none", bin, reason: "disabled" };
    }

    if (process.platform === "darwin") {
      await pollWindow();
      if (epoch === serviceEpoch) {
        windowTimer ??= setInterval(() => void pollWindow(), WINDOW_POLL_MS);
        windowTimer.unref?.();
      }
    }

    return {
      backend: service.backend,
      bin,
      reason: ok ? "ready" : "failed",
    };
  })();
  return startPromise;
}

/**
 * 运行中换上（新装好的）media-bridge：自动下载在服务起来之后才完成，此前解析结果已缓存为「没有」。
 * 已经连上一个 media-bridge 时不动它。
 */
export async function useBridgeBinary(bin: string): Promise<LiveStartResult> {
  process.env.MEDIA_BRIDGE_BIN = bin;
  if (bridgeProc) return { backend: service.backend, bin: bridgeBin, reason: "ready" };
  bridgeBinResolved = false;
  bridgeBin = null;
  bridgeRespawns = 0;
  audioDisabledByFallback = false;
  service.started = false;
  startPromise = null;
  return startLiveSystemService();
}

/** 读缓存（同步）；未 start 时返回空 */
export function getCachedMedia(): LiveMediaSnap {
  return service.media;
}

export function getCachedArtwork(): CachedArtwork | null {
  if (!serviceArtwork) return null;
  const key = `${service.media.title}|${service.media.artist}|${service.media.album}`;
  if (serviceArtwork.key !== key) return null;
  return serviceArtwork;
}

export function getCachedWindow(): LiveWindowSnap {
  return service.window;
}

export function getLiveBackend(): LiveService["backend"] {
  return service.backend;
}

/** 兼容旧调用：确保服务已起，再取一次最新快照 */
export async function readNowPlaying(): Promise<LiveMediaSnap> {
  await startLiveSystemService();
  if (service.backend === "media-bridge") {
    try {
      applyNow(await callBridge("now"));
    } catch {
      /* 读缓存 */
    }
  }
  return service.media;
}

export async function readFrontWindow(): Promise<LiveWindowSnap> {
  await startLiveSystemService();
  if (!service.window.app) await pollWindow();
  return service.window;
}

const CONTROL_ACTIONS: Record<MediaControl, string> = {
  skipNext: "next",
  skipPrevious: "previous",
  play: "play",
  pause: "pause",
  playPause: "play-pause",
};

/** 控制当前系统正在播放；media-bridge 回执里带控制后的完整快照 */
export async function controlNowPlaying(action: MediaControl): Promise<LiveMediaSnap> {
  await startLiveSystemService();
  if (service.backend !== "media-bridge") return service.media;
  try {
    const result = await callBridge("control", { action: CONTROL_ACTIONS[action] });
    // applied=false（播放器不支持）也带 now，照常刷新缓存
    applyNow(result.now);
  } catch {
    /* 控制失败保留旧缓存 */
  }
  return service.media;
}

export function stopLiveSystemService() {
  serviceEpoch++;
  stopBridge("SIGKILL");
  if (windowTimer) {
    clearInterval(windowTimer);
    windowTimer = null;
  }
  service.backend = "none";
  service.started = false;
  service.media = { ...EMPTY_MEDIA };
  startPromise = null;
  audioDisabledByFallback = false;
  audioStatus = "off";
  latestAudio = null;
}

process.on("exit", () => stopBridge());
