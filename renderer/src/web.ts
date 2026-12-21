// 网页壁纸：sandbox iframe + 加载前注入 WE shim + 音频/属性泵 + sceneCtl 对齐
import {
  clear,
  effectiveUserVolume,
  markFrame,
  normalizeFit,
  occlPaused,
  occlusionCfgOf,
  reportDiag,
  type Runtime,
} from "./shell";
import { occlusionFpsCap, type OcclusionBand } from "./occlusion";
import { createSpectrumCalibrator } from "./audio-calibrate";
import type { WallpaperConfig } from "./types";
import { startLiveSystem, type LiveSystemHandle } from "./live-system";
import { audioMod, media as mediaMod } from "./vendor";
import { entryDirUrl, hasBlockingCsp, rewriteHtml } from "./web-rewrite";
import { createMediaSource } from "./api/media-source";
import shimSource from "./web-shim.js?raw";

type ShimWindow = Window & {
  __weSetPaused?: (v: boolean) => void;
  __weSetVolume?: (v: number) => void;
  __weSetFps?: (n: number) => void;
  __weApplyProps?: (props: unknown) => void;
  __wePushPointer?: (x: number, y: number, b: number, m: number) => void;
  __wePointerLeave?: () => void;
  __wePushWheel?: (dx: number, dy: number, mode: number, mods: number, u: number, v: number) => void;
  __weSetTime?: (t: number) => void;
  __wePushAudio?: (a: Float32Array | number[]) => void;
  __wePushMedia?: (ev: Record<string, unknown>) => void;
  requestAnimationFrame: Window["requestAnimationFrame"] & { __weThrottled?: boolean };
};

export function weShimCall(rt: Runtime, call: (win: ShimWindow) => void) {
  try {
    const win = (rt.iframe as HTMLIFrameElement | null)?.contentWindow as ShimWindow | null;
    if (win) call(win);
  } catch {
    /* 非同源 iframe 不可访问则忽略 */
  }
}

/**
 * 重挂/种子播种的 fps（V5）：按当前遮挡档收敛 —— 档位推送只发生在跨界
 * 一刻，重放路径（load 重发、buildSeedScript）必须自己看当前态，否则遮挡
 * 中重挂的网页以满帧跑。pause 档播 base：页本身已被 setPaused 停掉，
 * occlusionFpsCap("pause")=0 也不能播种（shim 会丢弃 <=0）。
 */
function seedFpsOf(rt: Runtime): number {
  const band = rt.occlusion?.band;
  const base = rt.cfg.sceneFps ?? 60;
  if (!band || band === "pause") return base;
  return occlusionFpsCap(band, occlusionCfgOf(rt), base);
}

/**
 * 网页壁纸沙箱档（M7 / ENGINE-REVIEW §2.1 方案 C）：**默认 strict**。
 *
 * strict = 只给 `allow-scripts`（文档变不透明源）：壁纸文档拿不到宿主 origin ——
 * 读不了宿主 localStorage/IndexedDB、碰不到父页 DOM、也不能以宿主身份 fetch。
 * 代价是作者脚本的 fetch/XHR 需要宿主返回 CORS 头（img/script/css/媒体不受影响），
 * 控制改走 postMessage 通道（见 weShimSend）。只有显式 `webSandbox: "legacy"`
 * 才回到 `allow-scripts allow-same-origin`（WallpaperEM 壁纸窗口的既有形态）。
 *
 * 为什么默认收紧：`undefined` 分不出「宿主是独立的壁纸窗口」还是「宿主把工坊 HTML
 * 嵌进自己的主界面」，而后者下 allow-same-origin 等于把宿主身份交给任意工坊脚本
 *（ENGINE-REVIEW §2.3-3）。要旧行为的嵌入方显式声明 legacy。
 */
function webSandboxIsStrict(cfg: WallpaperConfig): boolean {
  return cfg.webSandbox !== "legacy";
}

/**
 * 网页壁纸存活判定：宿主主动探针（web.ts → shim "ping" → "we-pong"），见 attachIframe。
 * 页面的 `we-frame` 是**自报遥测**，宿主不拿它判活。
 */
const WEB_LIVENESS_PROBE_MS = 250;
/** 探针超时：曾应答过探针的页面超过这个时长没回 pong = 主线程可能卡死（只报一次 warn） */
const WEB_LIVENESS_TIMEOUT_MS = 1200;

/**
 * 网页壁纸控制下发：同源直访优先（WallpaperEM 路径，行为零变化），跨源 /
 * 严格沙箱下自动退回 postMessage。
 *
 * 为什么需要两条通道：常规宿主与壁纸 iframe 同源，直接读 `contentWindow.__weXxx`
 * 调用最省；但把第三方 HTML 嵌进**共享宿主 origin** 的页面时（例如宿主插件把
 * 工坊网页壁纸挂进主界面），iframe 的 sandbox 必须收紧到 `allow-scripts`
 *（不能给 allow-same-origin，否则作者脚本能冒用宿主身份调用宿主 API）——
 * 此时 `contentWindow` 不可达，控制改走 shim 内的 message 通道
 *（`{__we:1, op, ...}`，见 web-shim.js 末尾；两种通道落到同一批实现上）。
 */
export function weShimSend(rt: Runtime, op: string, payload?: Record<string, unknown>) {
  const f = rt.iframe as HTMLIFrameElement | null;
  if (!f) return;
  try {
    const w = f.contentWindow as ShimWindow | null;
    // 同源且 shim 已就绪 → 直接调用（保持既有语义与零延迟）
    if (w && typeof w.__weSetPaused === "function") {
      switch (op) {
        case "setPaused": w.__weSetPaused?.(!!payload?.v); return;
        case "setVolume": w.__weSetVolume?.(Number(payload?.v) || 0); return;
        case "setFps": w.__weSetFps?.(Number(payload?.n) || 0); return;
        case "applyProps": w.__weApplyProps?.(payload?.props); return;
        case "pointer":
          w.__wePushPointer?.(
            Number(payload?.x), Number(payload?.y),
            Number(payload?.b) || 0, Number(payload?.m) || 0,
          );
          return;
        case "pointerLeave": w.__wePointerLeave?.(); return;
        case "wheel":
          // x/y 故意不带 `|| 0`：NaN 表示"无位置"（shim 用最后已知点），
          // 与指针桥的 `pt ? pt.x : NaN` 约定一致。
          w.__wePushWheel?.(
            Number(payload?.x), Number(payload?.y),
            Number(payload?.dx) || 0, Number(payload?.dy) || 0,
            Number(payload?.mode) || 0, Number(payload?.mods) || 0,
          );
          return;
        default: return;
      }
    }
  } catch {
    /* 跨源：contentWindow 访问被拒 → 落到下面的 postMessage */
  }
  try {
    f.contentWindow?.postMessage({ __we: 1, op, ...(payload ?? {}) }, "*");
  } catch {
    /* ignore */
  }
}

/** 向 shim 直接投递一条 postMessage（跨源控制的公共出口）。 */
function postToShim(rt: Runtime, op: string, payload: Record<string, unknown>) {
  try {
    (rt.iframe as HTMLIFrameElement | null)?.contentWindow?.postMessage({ __we: 1, op, ...payload }, "*");
  } catch {
    /* ignore */
  }
}

type PendingWebCapture = { resolve: (v: string | null) => void; timer: number };
let webCaptureSeq = 0;

/**
 * 把一块 canvas 转成 JPEG dataURL（超过 maxWidth 时等比缩小）。
 *
 * 场景（preserveDrawingBuffer:true）与 legacy 同源网页壁纸共用；画布被跨源内容
 * 污染时 toDataURL 抛 SecurityError，返回 null 由调用方回落。
 */
export function captureCanvasDataUrl(src: HTMLCanvasElement, maxWidth = 0): string | null {
  try {
    const limit = maxWidth > 0 ? maxWidth : 0;
    if (!limit || src.width <= limit) return src.toDataURL("image/jpeg", 0.85);
    const off = document.createElement("canvas");
    off.width = limit;
    off.height = Math.max(1, Math.round(src.height * (limit / src.width)));
    const ctx = off.getContext("2d");
    if (!ctx) return src.toDataURL("image/jpeg", 0.85);
    ctx.drawImage(src, 0, 0, off.width, off.height);
    return off.toDataURL("image/jpeg", 0.85);
  } catch {
    // 画布被跨源内容污染时 toDataURL 会抛 SecurityError
    return null;
  }
}

/** 同源（legacy 档）直读：取可见面积最大的 canvas，逻辑与 shim 侧 captureRequest 一致。 */
function captureDocCanvas(doc: Document, maxWidth: number): string | null {
  let best: HTMLCanvasElement | null = null;
  let bestArea = 0;
  for (const c of Array.from(doc.querySelectorAll("canvas"))) {
    if (!c.width || !c.height) continue;
    const r = c.getBoundingClientRect();
    if (!(r.width > 0) || !(r.height > 0)) continue;
    const area = r.width * r.height;
    if (area > bestArea) {
      best = c;
      bestArea = area;
    }
  }
  if (!best) return null;
  return captureCanvasDataUrl(best, maxWidth);
}

/**
 * 网页壁纸抓帧：返回 JPEG dataURL；无画布 / 被污染 / 超时一律 null。
 *
 * 严格沙箱（默认档）下父页读不到 iframe 的 canvas（不透明源，连 contentDocument
 * 访问都抛），像素只能在**壁纸文档内**取：请求经 postMessage 下发给 shim，shim
 * 在作者画完的同一拍（rAF 交付末尾）读主画布再回传 —— WebGL 的 drawing buffer
 * 合成后即清空，晚一拍就只能拿到黑帧。legacy 档同源时直接读 contentDocument，
 * 少一跳 postMessage。
 *
 * 注意：只覆盖「画面主体是 canvas」的网页壁纸（WebGL / 2D 动画，语料主流）；
 * 纯 DOM/CSS 排版的页面没有可取的位图，返回 null 是**正确**结果，宿主应回落
 * 作者预览图，不要拿它当故障。
 */
export function captureWebFrame(rt: Runtime, maxWidth = 0, timeoutMs = 2000): Promise<string | null> {
  const f = rt.iframe as HTMLIFrameElement | null;
  if (!f) return Promise.resolve(null);
  try {
    const doc = f.contentDocument;
    if (doc) {
      const url = captureDocCanvas(doc, maxWidth);
      if (url) return Promise.resolve(url);
    }
  } catch {
    /* 跨源（严格沙箱）：落到 postMessage */
  }
  const pending: Map<string, PendingWebCapture> =
    (rt.webCapturePending ??= new Map<string, PendingWebCapture>());
  const id = `c${++webCaptureSeq}`;
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      pending.delete(id);
      resolve(null);
    }, Math.max(200, timeoutMs));
    pending.set(id, { resolve, timer });
    postToShim(rt, "capture", { id, maxWidth: Number(maxWidth) || 0 });
  });
}

/**
 * 音频快照推送。同源直调 `__wePushAudio`（WallpaperEM 路径，零开销）；严格沙箱
 * （跨源）下改走 postMessage —— 但每帧序列化 128 个浮点太贵，故降频到 ~20fps
 * 并量化成 0-255 整数（观感无差，载荷缩到整数且更小）。壁纸音频条对 20fps 的
 * 包络更新无感，60fps 下省下的是每帧一次 structured clone。
 */
let webAudioLastPost = 0;
function pushWebAudio(rt: Runtime, arr: Float32Array | number[]) {
  if (rt.webBridge !== "post") {
    weShimCall(rt, (w) => w.__wePushAudio?.(arr));
    return;
  }
  const now = performance.now();
  if (now - webAudioLastPost < 50) return;
  webAudioLastPost = now;
  const a = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const v = Number(arr[i]) || 0;
    a[i] = Math.max(0, Math.min(255, Math.round(v * 255)));
  }
  postToShim(rt, "audio", { a });
}

/** 媒体事件推送（仅变化时调用，载荷小，跨源直接 postMessage）。 */
function pushWebMedia(rt: Runtime, ev: Record<string, unknown>) {
  if (rt.webBridge === "post") postToShim(rt, "media", { ev });
  else weShimCall(rt, (w) => w.__wePushMedia?.(ev));
}

/**
 * 宿主 wire 的 diff 记录。
 *
 * **泵与 setMedia 必须共用这一份**：两边各自记一份的话，同一路媒体会被 diff 两次，
 * 壁纸收到两套互相打架的时间轴 —— 实测症状是宿主推 `position=5 duration=100`，
 * 壁纸收到的却是 `3.1,212` / `6.2,212`（212 是内置模拟源首曲的时长）：属性/封面/
 * 播放态宿主的值能赢（模拟源那几项相对自己的上一帧没变，不推），但进度每秒都在变，
 * 模拟源就一直在推。共用一份后「谁在供数」是唯一的，泵也不能再推自己那份。
 *
 * `host` 记的是「上一帧是谁供的」：换源时必须把记录清空 —— 新源并不知道壁纸先前
 * 听过什么，若沿用旧记录，「两边恰好相同」的字段就不会再推。实测踩到过：演示源
 * 先推了 `state=1`，宿主随后推的也是 `state=1`，于是**播放态事件永远没发出去**
 *（壁纸的 mediaPlayback 监听器一次都没触发，`mstate=null`）。
 */
type WebMediaState = { last: Record<string, unknown> | null; host: boolean };

function webMediaState(rt: Runtime): WebMediaState {
  const holder = rt as unknown as { webMediaState?: WebMediaState };
  return (holder.webMediaState ??= { last: null, host: false });
}

/**
 * 推一次媒体 diff。`isHost` = 这一帧是不是宿主 wire 供的（false = 内置模拟源）。
 * 换源先清空记录 → 新源的第一帧是全量推送。
 */
function pushMediaDiffFrom(rt: Runtime, isHost: boolean, snap: Record<string, unknown>): void {
  const st = webMediaState(rt);
  if (st.host !== isHost) {
    st.host = isHost;
    st.last = null;
  }
  st.last = pushMediaDiff(rt, st.last, snap);
}

/**
 * 媒体集成（Now Playing）：宿主经 `__wp.setMedia(wire)` 推进来**普通 wire 对象**
 * （跨 iframe 只能结构化克隆，带方法的 MediaColor 实例传不过来），所以在渲染页这
 * 一侧构造 `createMediaSource` → diff 出事件 → 经 pushWebMedia 推给网页壁纸的
 * shim（严格沙箱下自动走 postMessage）。
 *
 * **同时把源存档到 `rt.mediaSource`** —— 这是 shell.ts 里写明的约定（scene 与 web
 * 两条装配路径读同一个引用）。存档之后 startMediaPump 的逐帧 pick() 拿到的是宿主
 * 源，内置模拟源自动让位：模拟源只在「宿主没说有媒体」时出场（与库文档的
 * `setMedia(null)` = 回落模拟源一致，预览里壁纸仍有在放歌的观感）。
 * 此前只写一份自己的快照、不存档，于是模拟源继续按 200ms 推 timeline。
 */
export function webSetMedia(rt: Runtime, init: Record<string, unknown> | null) {
  try {
    const src = createMediaSource((init ?? {}) as Parameters<typeof createMediaSource>[0]);
    const snap = src.snapshot as unknown as Record<string, unknown>;
    // hasMedia=false（宿主明确「现在没有媒体」）时存 null，落回模拟源；
    // 有媒体则存档，泵随即以宿主为准。
    rt.mediaSource = (snap.hasMedia as boolean)
      ? (src as unknown as NonNullable<Runtime["mediaSource"]>)
      : null;
    rt.mediaDisabled = false;
    // 立即推一次（泵 200ms 才跑一拍），与泵共用同一份 diff 记录（换源会全量推）。
    pushMediaDiffFrom(rt, true, snap);
  } catch {
    /* wire 不合法：静默（壁纸退到自己静态态） */
  }
}

/**
 * 宿主注入的媒体**控制面**（`__wp.setMediaControl`）：五个可选方法
 * （play/pause/playPause/skipNext/skipPrevious），点击壁纸里的播放按钮时由
 * scene-mount 的 mediaControl 打到它（控制反转，见 vendor/media-buttons.js）。
 *
 * **与 webSetMedia 分开是刻意的**：那是显示数据（按 hasMedia 换档、没在播时存
 * null），控制面则要一直在位 —— 空播点「播放」得打到真实播放器。传 null 注销，
 * 非法输入静默忽略（调用方是跨文档宿主，宁可少一个控制面也不能把渲染页打断）。
 */
export function webSetMediaControl(rt: Runtime, controls: Record<string, unknown> | null) {
  rt.mediaHostCtl = controls && typeof controls === "object" ? controls : null;
}

/** 向网页壁纸 iframe 注入 GPU 降级（shim 已接管则跳过） */
export function injectGpuThrottle(rt: Runtime, f: HTMLIFrameElement, _doc: Document) {
  const win = f.contentWindow as ShimWindow | null;
  if (!win) return;
  if (win.requestAnimationFrame?.__weThrottled) return;
  const fps = rt.cfg.sceneFps || 30;
  if (fps >= 60) return;
  const interval = 1000 / fps;
  try {
    const origRaf = win.requestAnimationFrame.bind(win);
    const rafMap = new Map<number, number>();
    let counter = 0;
    win.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = ++counter;
      const to = win.setTimeout(() => {
        rafMap.delete(id);
        origRaf((now: number) => {
          try {
            cb(now);
          } catch {
            
          }
        });
      }, interval);
      rafMap.set(id, to as unknown as number);
      return id;
    }) as ShimWindow["requestAnimationFrame"];
    win.cancelAnimationFrame = (id: number) => {
      const to = rafMap.get(id);
      if (to !== undefined) {
        win.clearTimeout(to);
        rafMap.delete(id);
      }
    };
  } catch {
    /* 忽略 */
  }
}

/** 左64+右64 → WE 网页 API 的 128 元数组。
 *  公共 API 版：每次新分配（调用方可能持有结果）。
 *  音频泵（30Hz）走 packWebAudioArrayInto 复用模块级缓冲，避免每帧 GC 碎屑。 */
export function packWebAudioArray(
  left: ArrayLike<number>,
  right: ArrayLike<number>,
): Float32Array {
  const out = new Float32Array(128);
  packWebAudioArrayInto(out, left, right);
  return out;
}

const pumpBuffer = new Float32Array(128);

function packWebAudioArrayInto(
  out: Float32Array,
  left: ArrayLike<number>,
  right: ArrayLike<number>,
): Float32Array {
  const nL = Math.min(64, left.length);
  const nR = Math.min(64, right.length);
  for (let i = 0; i < nL; i++) out[i] = Number(left[i]) || 0;
  for (let i = 0; i < nR; i++) out[64 + i] = Number(right[i]) || 0;
  return out;
}

/**
 * 网页模拟音频相对场景音条的增益。
 *
 * 场景 `createSimulatedAudio` 的 GAIN=3.2 是给 shader 音条（均值要到 0.5–0.8）
 * 标定的。网页 `wallpaperRegisterAudioListener` 拿到的是作者自己再乘的 0..1 FFT：
 * 1748506393 默认 `SOUND_SENSITIVITY=5` 做 `floor(bass*5*10)` splat 计数，
 * 满幅 × ~60Hz 会把 HDR 染料+bloom 打成白屏。
 *
 * 但**只降增益是错的**：`left64` 已经过 `min(1, v*3.2)`，底鼓段基底就被抬到 ~0.6、
 * 峰值贴 1，波峰因数被压平；事后乘 0.2 得到的是 0.03–0.2 的一团平泥，
 * 谁也过不了阈值。1520828134 猫爪判定 `audioArray[i] > 0.5` 因此永不成立
 * （实测 0/960 帧敲击），猫看起来「不会动」。
 *
 * 正解是对**未钳位**的 `preL64/preR64` 做 gamma 对比扩展再乘增益：
 * 真实音乐 FFT 是尖的（底鼓瞬时接近 1、间隙 ~0.05），gamma>1 把基底压深、
 * 峰值留住，同时满足「峰值过阈值」（猫）与「低频均值要小」（流体积分型）两类作者。
 */
export const WEB_SIM_AUDIO_GAIN = 1.8;

/**
 * 网页模拟音频的对比扩展指数（作用在未钳位频谱上，见 WEB_SIM_AUDIO_GAIN）。
 *
 * 1.8 时 band2 的基底/峰值对比由 5.4× 拉到 ~21×：流体低频均值 splat 速率
 * 与旧的「钳位×0.2」持平（约 178 vs 179 颗/秒），而猫每秒约 1.6 次敲击
 * （曲目 112 BPM ≈ 1.87 拍/秒），静音段 0 次。
 */
export const WEB_SIM_AUDIO_GAMMA = 1.8;

/** WE 网页音频回调大约 30Hz；更快会让积分型可视化（splat/粒子）过热 */
export const WEB_AUDIO_PUMP_HZ = 30;

type WebAudioDriver = {
  snapshot(): { left: ArrayLike<number>; right: ArrayLike<number> };
  /** 模拟源需要按时间推进；外部 AudioSource 可空 */
  tick?(nowMs: number): void;
};

/**
 * 未钳位频段 → 网页 listener 的 0..1 FFT：gamma 对比扩展 + 增益。
 * 单独导出供 verify-web 用真实语料复算猫/流体两类判定。
 */
export function shapeWebAudioBand(pre: number): number {
  const v = Number(pre) || 0;
  if (v <= 0) return 0;
  return Math.min(1, Math.pow(v, WEB_SIM_AUDIO_GAMMA) * WEB_SIM_AUDIO_GAIN);
}

function defaultAudioDriver(): WebAudioDriver {
  const sim = audioMod.createSimulatedAudio();
  const left = new Float32Array(64);
  const right = new Float32Array(64);
  return {
    tick(nowMs: number) {
      sim.update(nowMs / 1000);
    },
    snapshot() {
      const s = sim.snapshot as unknown as {
        left64: ArrayLike<number>;
        right64: ArrayLike<number>;
        preL64?: ArrayLike<number>;
        preR64?: ArrayLike<number>;
      };
      // 优先未钳位频谱；老快照（无 pre 系列）退回钳位值乘固定小增益，行为同旧版
      const preL = s.preL64;
      const preR = s.preR64;
      for (let i = 0; i < 64; i++) {
        if (preL && preR) {
          left[i] = shapeWebAudioBand(preL[i]);
          right[i] = shapeWebAudioBand(preR[i]);
        } else {
          left[i] = (Number(s.left64[i]) || 0) * 0.2;
          right[i] = (Number(s.right64[i]) || 0) * 0.2;
        }
      }
      return { left, right };
    },
  };
}

/**
 * 宿主注入的频谱源（rt.audioBridge）包成 web 侧的 driver。
 *
 * **不套 shapeWebAudioBand 的 gamma 扩展**：那道处理是给内置模拟源的未钳位
 * 频段用的（把平缓的合成波形拉出对比度），而宿主给的已经是 0..1 归一化的真实
 * 频谱，再乘一遍 gamma+增益会把音条整体顶到满格。
 *
 * bridge 返回 null（未采集/无权限/本帧无数据）时返回全零而不是回落模拟源：
 * 宿主明确装了源就说明它要自己供数，此时冒出一段合成波形只会让人以为"注入
 * 生效了"。真要回落模拟源，调用方 setAudio(null) 撤源即可。
 */
function bridgeAudioDriver(rt: Runtime): WebAudioDriver {
  const left = new Float32Array(64);
  const right = new Float32Array(64);
  // [we-scene patch] 同场景路径：宿主频谱量级（约 0.1~0.3）远低于作者阈值依赖的
  // 量级（强段均值 0.5~0.8，见 audio-calibrate.ts 头注），自适应增益把滚动峰值
  // 抬到目标量级，使网页壁纸的音条/阈值判定与内置歌曲同级别。
  const calib = createSpectrumCalibrator();
  let lastMs = 0;
  return {
    snapshot() {
      const src = rt.audioBridge?.();
      const sl = src?.left;
      const sr = src?.right;
      const n = sl && sr ? Math.min(64, sl.length, sr.length) : 0;
      const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      const dtSec = lastMs > 0 ? (nowMs - lastMs) / 1000 : 1 / 60;
      lastMs = nowMs;
      const gain = n > 0 ? calib.gainFor(sl!, sr!, n, dtSec) : (calib.reset(), 1);
      for (let i = 0; i < n; i++) {
        left[i] = Math.max(0, Math.min(1, (Number(sl![i]) || 0) * gain));
        right[i] = Math.max(0, Math.min(1, (Number(sr![i]) || 0) * gain));
      }
      for (let i = n; i < 64; i++) {
        left[i] = 0;
        right[i] = 0;
      }
      return { left, right };
    },
  };
}

/**
 * 「系统实况」包成 web 侧 driver。
 *
 * cfg.liveSystem 此前**只有 scene 装配路径消费**（web.ts 里 liveSystem 零引用），
 * 所以测试台勾上「系统实况」后，场景壁纸的音条跟着真实系统音频动、网页壁纸却始终是
 * 内置合成流。它与 rt.audioBridge 是两条独立通道：前者是库自己订阅宿主
 * media-bridge 的频谱，后者是宿主把已采好的频谱推进来，两者都要能喂到网页壁纸。
 *
 * live 的 snapshot 是钳位后的 left64/right64（0..1），与宿主注入同属"真实频谱"，
 * 因此同样**不套 shapeWebAudioBand 的 gamma 扩展**（那是给合成源拉对比度的）。
 */
function liveAudioDriver(handle: LiveSystemHandle): WebAudioDriver {
  const left = new Float32Array(64);
  const right = new Float32Array(64);
  // 系统实况同属「真实频谱」，与宿主注入用同一条量级标定（见 bridgeAudioDriver）。
  const calib = createSpectrumCalibrator();
  let lastMs = 0;
  return {
    tick() {
      handle.audio.pump();
    },
    snapshot() {
      const s = handle.audio.snapshot;
      const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      const dtSec = lastMs > 0 ? (nowMs - lastMs) / 1000 : 1 / 60;
      lastMs = nowMs;
      const gain = calib.gainFor(s.left64, s.right64, 64, dtSec);
      for (let i = 0; i < 64; i++) {
        left[i] = Math.max(0, Math.min(1, (Number(s.left64[i]) || 0) * gain));
        right[i] = Math.max(0, Math.min(1, (Number(s.right64[i]) || 0) * gain));
      }
      return { left, right };
    },
  };
}

function resolveContainer(rt: Runtime, cfg: WallpaperConfig): HTMLElement | null {
  // 全屏适配层：画在 wrap 里
  if (rt.wrap) return rt.wrap;
  // 库形态：优先空容器；canvas 不能有子节点，退到其父元素
  const el = cfg.canvas as HTMLElement | undefined;
  if (!el) return null;
  if (el instanceof HTMLCanvasElement) {
    const parent = el.parentElement;
    if (parent) {
      reportDiag(rt, cfg, "网页壁纸挂在 canvas 父容器上（canvas 不能有子节点；更适合空 div）", "warn");
      return parent;
    }
    return null;
  }
  return el;
}

function buildSeedScript(
  props: Record<string, { value: unknown }> | undefined,
  fps: number | undefined,
  volume: number | undefined,
): string {
  const parts: string[] = [];
  if (fps != null && Number.isFinite(fps)) parts.push(`window.__weSetFps(${Number(fps)});`);
  if (volume != null && Number.isFinite(volume)) {
    parts.push(`window.__weSetVolume(${Math.max(0, Math.min(1, Number(volume)))});`);
  }
  if (props && Object.keys(props).length) {
    // JSON 对脚本安全：无 U+2028/函数；再逃一次 </script>
    parts.push(`window.__weSeedProps(${JSON.stringify(props)});`);
  }
  return parts.join("\n");
}

/**
 * 挂上「露底才换视口」的自适配：iframe 默认 100%×100%，只有量到黑条才改成覆盖式视口。
 *
 * 复算时机：视口尺寸变化（resize/切分辨率）、fit 切换、媒体元数据到达（视频要先知道
 * 原始比例）。作者脚本可能晚于 load 才插入 video，所以 load 后再补几拍。
 */
function installLetterboxFix(rt: Runtime, f: HTMLIFrameElement, container: HTMLElement) {
  const BASE = "position:absolute;border:none;background:transparent;";
  const applyFull = () => {
    f.style.cssText = BASE + "inset:0;width:100%;height:100%;";
  };
  applyFull();

  let lastKey = "";
  const relayout = () => {
    if (!f.isConnected) return;
    let doc: Document | null = null;
    try {
      doc = f.contentDocument;
    } catch {
      return; // 跨源：交给作者页面自己，不动
    }
    if (!doc) return;

    const stageW = container.clientWidth || window.innerWidth || 0;
    const stageH = container.clientHeight || window.innerHeight || 0;
    // 非 cover（contain/stretch）保持旧行为：contain 本就该留边，stretch 该拉伸
    const cover = normalizeFit(rt.cfg.fit) === "cover";
    // 量之前必须先回到满视口，否则量到的是上一次裁剪后的盒子（自反馈会锁死）
    applyFull();
    const box = cover && stageW > 0 && stageH > 0 ? measureWebLetterbox(doc) : null;
    const vp = box ? webCoverViewport(stageW, stageH, box.contentAspect) : null;
    const key = vp ? `${Math.round(vp.width)}x${Math.round(vp.height)}` : "full";
    if (!vp) {
      lastKey = "full";
      return; // 已满视口
    }
    f.style.cssText =
      BASE +
      `left:${vp.left}px;top:${vp.top}px;width:${vp.width}px;height:${vp.height}px;`;
    if (key !== lastKey) {
      lastKey = key;
      reportDiag(
        rt,
        rt.cfg,
        `网页壁纸露底自适配：视口按内容比例改为 ${Math.round(vp.width)}×${Math.round(vp.height)}（cover 居中裁切）`,
        "warn",
      );
    }
  };

  const onResize = () => relayout();
  window.addEventListener("resize", onResize);
  let ro: ResizeObserver | undefined;
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => relayout());
    ro.observe(container);
  }
  // 视频/图片的原始比例要等元数据；作者也可能晚插入元素，load 后补几拍
  const timers: number[] = [];
  const onLoad = () => {
    relayout();
    for (const d of [120, 400, 1200]) timers.push(window.setTimeout(relayout, d));
    try {
      const doc = f.contentDocument;
      if (doc) {
        for (const el of doc.querySelectorAll("video,img")) {
          el.addEventListener("loadedmetadata", relayout, { once: true });
          el.addEventListener("load", relayout, { once: true });
        }
      }
    } catch {
      /* 跨源忽略 */
    }
  };
  f.addEventListener("load", onLoad);
  rt.webRelayout = relayout;

  const prev = rt.sceneCleanup;
  rt.sceneCleanup = () => {
    window.removeEventListener("resize", onResize);
    ro?.disconnect();
    for (const t of timers) clearTimeout(t);
    f.removeEventListener("load", onLoad);
    if (rt.webRelayout === relayout) rt.webRelayout = undefined;
    try {
      prev?.();
    } catch {
      /* 忽略 */
    }
  };
}

/**
 * 窗口归一化 u/v → iframe 内 client 像素。
 *
 * 单独导出成纯函数是为了能被 verify-web 按定义数值校验（与 webCoverViewport 同样路子）：
 * 这条换算错了不会报错，只是鼠标位置整体偏，肉眼很难量。
 *
 * @param stage 容器（舞台）在视口里的盒子——归一化坐标的分母就是它
 * @param frame iframe 在视口里的盒子；cover 露底自适配下它可能比 stage 大且带负偏移
 * @param client iframe 的内部视口尺寸（clientWidth/Height，未受祖先 CSS 缩放影响）
 */
export function webPointerToClient(
  u: number,
  v: number,
  stage: { left: number; top: number; width: number; height: number },
  frame: { left: number; top: number; width: number; height: number },
  client: { width: number; height: number },
): { x: number; y: number } | null {
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  if (!(stage.width > 0) || !(stage.height > 0)) return null;
  // 祖先 CSS transform 缩放：getBoundingClientRect 含缩放，iframe 内部视口不含。
  // 测试台的固定分辨率模式（#stage-scale）就是这个情形。
  const sx = frame.width > 0 && client.width > 0 ? frame.width / client.width : 1;
  const sy = frame.height > 0 && client.height > 0 ? frame.height / client.height : 1;
  return {
    x: (u * stage.width - (frame.left - stage.left)) / (sx || 1),
    y: (v * stage.height - (frame.top - stage.top)) / (sy || 1),
  };
}

/**
 * 外部指针注入的父页侧桥接：窗口归一化 u/v → iframe 内 client 像素 → shim 合成事件。
 *
 * 为什么换算要在父页做：iframe 未必与容器同尺寸同原点 —— cover 露底自适配会把它
 * 换成「内容比例的覆盖式视口」并居中偏移（见 installLetterboxFix，1731760875 的
 * 16:10 情形是 1920×1200 容器里放 2133×1200 视口、left 为负）。归一化坐标是相对
 * **窗口**的（宿主按 CGDisplayBounds 算，见 docs/INTEGRATION.md），必须先落到容器
 * 像素，再减掉 iframe 相对容器的偏移，才是作者代码看到的 clientX/clientY。
 * 让 shim 自己除一遍会得到「相对被裁切视口」的坐标，画面上肉眼可见地偏。
 */
function installWebPointerBridge(rt: Runtime, f: HTMLIFrameElement, container: HTMLElement) {
  /** u/v → iframe 内 client 像素。指针与滚轮共用同一套几何。 */
  const toClient = (u: unknown, v: unknown) => {
    if (!f.isConnected) return null;
    const cRect = container.getBoundingClientRect();
    const fRect = f.getBoundingClientRect();
    return webPointerToClient(
      Number(u),
      Number(v),
      {
        left: cRect.left,
        top: cRect.top,
        width: cRect.width || container.clientWidth || window.innerWidth || 0,
        height: cRect.height || container.clientHeight || window.innerHeight || 0,
      },
      { left: fRect.left, top: fRect.top, width: fRect.width, height: fRect.height },
      { width: f.clientWidth, height: f.clientHeight },
    );
  };
  rt.pointerCtl = {
    push(p) {
      const pt = toClient(p?.u, p?.v);
      // 非有限值丢弃（与场景通道同一约定）：NaN 会让 elementFromPoint 返回 null，
      // 作者的位移积分一次性污染成 NaN 且没有任何报错。
      if (!pt) return;
      weShimSend(rt, "pointer", { x: pt.x, y: pt.y, b: Number(p.buttons) || 0, m: Number(p.mods) || 0 });
    },
    leave() {
      weShimSend(rt, "pointerLeave");
    },
    /**
     * 滚轮注入。位置可选：宿主拿到滚轮事件时未必同时拿到坐标（macOS 的
     * scrollWheel 自带 locationInWindow，但捏合手势的位置意义不大），
     * 省略时 shim 用最后已知的指针位置。
     *
     * 滚动量本身**不做任何换算**：deltaX/deltaY 是与视口尺寸无关的量，
     * 而 cover 露底自适配只影响坐标映射。曾想过按 sx/sy 缩放 delta，
     * 但那会让固定分辨率模式下的滚动速度莫名变化。
     */
    wheel(ev) {
      if (!f.isConnected) return;
      const pt = ev.u !== undefined && ev.v !== undefined ? toClient(ev.u, ev.v) : null;
      weShimSend(rt, "wheel", {
        x: pt ? pt.x : NaN,
        y: pt ? pt.y : NaN,
        dx: Number(ev.dx) || 0,
        dy: Number(ev.dy) || 0,
        mode: Number(ev.mode) || 0,
        mods: Number(ev.mods) || 0,
      });
    },
  };
  // 无需自挂 cleanup：clear() 统一清 rt.pointerCtl（与场景通道同一处）。
}

function attachIframe(
  rt: Runtime,
  cfg: WallpaperConfig,
  container: HTMLElement,
  src: string,
  opts: {
    blobUrl?: string;
    injected: boolean;
    frameClock?: { last: number };
    /** 严格沙箱：只给 allow-scripts（去掉 allow-same-origin）—— 见
     *  webSandboxIsStrict，**默认档就是它**（只有显式 legacy 才为 false）。
     *  文档变不透明源后：作者脚本的 fetch/XHR 需要宿主返回 CORS 头（img/script/css
     *  不受影响），控制经 weShimSend 的 postMessage 通道下发，露底自适配
     *  （installLetterboxFix）读不到 contentDocument 而自动降级为满视口。 */
    strictSandbox?: boolean;
  },
) {
  const f = document.createElement("iframe");
  f.setAttribute(
    "sandbox",
    opts.strictSandbox ? "allow-scripts" : "allow-scripts allow-same-origin",
  );
  // 跨源桥判定 + 就绪状态记录：宿主心跳读它（__wp.getState）。网页壁纸很多没有
  // rAF 帧打点（setTimeout 主循环/纯静态），「iframe 已 load」才是可靠的就绪信号。
  rt.webBridge = opts.strictSandbox ? "post" : "direct";
  // 存活探针状态（见 WEB_LIVENESS_PROBE_MS）：pongs > 0 = shim 真的应答过，
  // 之后判活只认探针；pongs === 0 = 没装 shim（裸 iframe / 作者把注入短路了），
  // 由音频泵的兜底打点保证 frameStats 仍如实反映「宿主还在跑」。
  const live = { probes: 0, pongs: 0, lastPong: 0, warned: false };
  rt.webLiveness = live;
  rt.webState = { loaded: false, error: null };
  f.addEventListener("load", () => {
    rt.webState = { loaded: true, error: null };
  });
  f.addEventListener("error", () => {
    rt.webState = { loaded: false, error: "iframe load error" };
  });
  f.style.cssText =
    "position:absolute;inset:0;width:100%;height:100%;border:none;background:transparent;";
  // 库形态画在非全屏容器时，容器需定位上下文
  if (!rt.wrap && getComputedStyle(container).position === "static") {
    container.style.position = "relative";
  }
  f.src = src;
  container.appendChild(f);
  rt.iframe = f;
  if (opts.blobUrl) {
    (rt.objectUrls ??= []).push(opts.blobUrl);
  }
  installLetterboxFix(rt, f, container);
  // 外部指针注入：装了 shim 才有合成事件的接收端；裸 iframe 回退路径下推送静默无效。
  if (opts.injected) installWebPointerBridge(rt, f, container);

  const onFrameMsg = (ev: MessageEvent) => {
    if (ev.source !== f.contentWindow) return;
    const data = ev.data;
    if (!data) return;
    // ① 宿主探针的应答：**只有这一条**能推宿主帧率计（= 判活依据）。
    if (data.op === "we-pong") {
      const recv = performance.now();
      live.pongs++;
      live.lastPong = recv;
      live.warned = false;
      if (!rt.paused) markFrame(rt, recv);
      return;
    }
    // ③ 抓帧应答：宿主请求的像素回来了（严格沙箱下唯一通道，见 captureWebFrame）
    // 只认本 iframe 发来的（上面的 ev.source 校验已挡住其它窗口），且只认挂起的 id
    if (data.op === "we-capture") {
      const pending = rt.webCapturePending;
      const id = String(data.id ?? "");
      const p = pending?.get(id);
      if (p) {
        pending!.delete(id);
        window.clearTimeout(p.timer);
        p.resolve(typeof data.dataUrl === "string" && data.dataUrl ? data.dataUrl : null);
      }
      return;
    }
    // ② 页面自报的 we-frame：**只作遥测**（webFrameMeter → getState().webFps），
    // 不进 rt.frameMeter —— 否则作者脚本 `parent.postMessage({op:"we-frame"})`
    // 就能把看门狗和自适应降档（quality.ts 读 frameMeter.fps）一起骗过去
    //（ENGINE-REVIEW §2.3-2）。时间戳也只用宿主收报时刻，不采信页面自报的 t
    //（未来时间戳会把 1s 滑窗算歪）。
    if (data.op !== "we-frame") return;
    if (rt.paused) return;
    const recv = performance.now();
    if (opts.frameClock) opts.frameClock.last = recv;
    markWebFrame(rt, recv);
  };
  window.addEventListener("message", onFrameMsg);
  // 存活探针：宿主每 WEB_LIVENESS_PROBE_MS 问一次。必须用 postToShim ——
  // weShimSend 的直访 switch 没有 ping 这一档，而跨源 / 严格沙箱下本来也只有
  // postMessage 走得通（shim 侧 listener 会校验发送方是父页）。
  let probeTimer = 0;
  if (opts.injected) {
    probeTimer = window.setInterval(() => {
      if (!rt.iframe || rt.paused) return;
      live.probes++;
      postToShim(rt, "ping", { t: performance.now() });
      // 超时只报一次；从未应答过的不报（那是「没装 shim」，不是「卡死」）。
      if (
        live.pongs > 0 &&
        !live.warned &&
        performance.now() - live.lastPong > WEB_LIVENESS_TIMEOUT_MS
      ) {
        live.warned = true;
        reportDiag(rt, cfg, "网页壁纸心跳丢失：宿主探针 1.2s 无应答，页面主线程可能卡死", "warn");
      }
    }, WEB_LIVENESS_PROBE_MS);
  }
  const prevCleanup = rt.sceneCleanup;
  rt.sceneCleanup = () => {
    if (probeTimer) window.clearInterval(probeTimer);
    // 拆帧时把挂起的抓帧请求一并了结：旧 iframe 的应答永远不会来了
    const pending = rt.webCapturePending;
    if (pending) {
      for (const [, p] of pending) {
        window.clearTimeout(p.timer);
        p.resolve(null);
      }
      pending.clear();
    }
    window.removeEventListener("message", onFrameMsg);
    try {
      prevCleanup?.();
    } catch {
      /* 忽略 */
    }
  };

  f.addEventListener("load", () => {
    try {
      const doc = f.contentDocument;
      if (doc) (window as Window & { __blockContextMenu?: (d: Document) => void }).__blockContextMenu?.(doc);
      if (!opts.injected) injectGpuThrottle(rt, f, doc!);
    } catch {
      /* 跨源忽略 */
    }
    // load 后再 flush 一次（listener 在作者脚本里赋值；WE 挂载必调全量 applyUserProperties）
    // 走 weShimSend：严格沙箱（跨源）下 contentWindow 不可达，直接调用会静默失效
    // —— 属性/帧率/音量全部送不到 shim，依赖用户属性的壁纸会退化成默认值（实测：
    // Chroma Drencher 拿不到 color* 就画成全黑，用户看到「网页壁纸黑屏」）。
    const wire: Record<string, { value: unknown }> = {};
    for (const [k, v] of Object.entries(rt.liveUserProps ?? {})) wire[k] = { value: v };
    weShimSend(rt, "applyProps", { props: wire });
    // 重挂播种按当前遮挡态收敛（曾按裸 sceneFps 播种：遮挡中 load 重放的
    // 新 iframe 满帧跑，遮停中重挂甚至整页跑起来 —— 档位推送只发生在跨界
    // 那一刻，重放路径必须自己看当前态）。
    weShimSend(rt, "setFps", { n: seedFpsOf(rt) });
    // 重放宿主的精确音量（重挂后 iframe 的 shim 是全新的，hostVolume 从 1
    // 起步；种子脚本已尽量早，这里兜 load 晚于种子执行的窗口）
    weShimSend(rt, "setVolume", { v: effectiveUserVolume(rt) });
    // 用户暂停或遮挡暂停都要重放 setPaused（新 iframe 的 shim 不知道旧状态）
    if (rt.paused || occlPaused(rt)) weShimSend(rt, "setPaused", { v: true });
    // 首帧钩子：网页没有 GL 提交，load 即视为就绪
    try {
      if (rt.firstFrameMs === undefined && rt.mountStartedAt !== undefined) {
        rt.firstFrameMs = Math.round((performance.now() - rt.mountStartedAt) * 10) / 10;
      }
      rt.onFirstFrame?.();
      rt.onFirstFrame = undefined;
    } catch {
      /* 忽略 */
    }
    const w = container.clientWidth || window.innerWidth || 1;
    const h = container.clientHeight || window.innerHeight || 1;
    try {
      rt.onSceneInfo?.({
        width: w,
        height: h,
        layerCount: 0,
        hasModels: false,
        hasParticles: false,
        hasText: false,
      });
    } catch {
      /* 忽略 */
    }
  });
}

/**
 * 作者没做全屏适配的网页壁纸：按「覆盖式设计视口」铺满，避免露出 body 底色。
 *
 * WE 的网页壁纸就是一张按显示器尺寸铺开的网页，绝大多数作者会写 `object-fit:cover` /
 * `height:100%` / `100vw`（本机 12 张含 video 的墙有 11 张这么写）。但也有作者只写
 * `#video { width:100% }`（1731760875 Minecraft 红石钟，全库仅此 1 张）：高度 auto →
 * 16:9 视频在 16:10 视口里只有 1920×1080，下面 120px 露出 `body` 黑底 = 用户看到的黑条。
 *
 * **不能直接给 video 补 `object-fit:cover`**：该墙的时钟数字是四个绝对定位 `<img>`，
 * 用 `padding-left:79.9%` 这类**视口百分比**对准视频里的红石显示器。只放大 video 内容、
 * 不动时钟坐标系，两者就会脱钩（16:10 下实测错位 64px，数字会飘出显示器）。
 *
 * 正解是把**整个页面视口**换成内容比例、让溢出的一边居中裁掉：视频与时钟同处一个坐标系，
 * 相对位置分毫不动（错位 0px），也没有黑条。等价于场景侧 cover 的既有语义
 * （见 CASEBOOK「32:9 场景多分辨率不适配」）。
 *
 * **只对「确实露底」的页面做**：那 48 张自己做了适配的墙必须原样 100%×100%——
 * 给它们换视口再裁会把贴边的 UI（时钟/按钮）裁出屏幕，是实打实的回归。
 * 判据不看 CSS 文本，而是**量真实盒子**（见 measureWebLetterbox）。
 */

/** 视口比例与内容比例差多少以内算「已经贴上」，不必再换视口（DPR 取整误差留余量） */
const WEB_ASPECT_EPS = 0.005;

/** 露底判定阈值：占视口 1% 以上的空隙才算黑条（躲开亚像素/取整缝） */
const WEB_LETTERBOX_MIN_RATIO = 0.01;

/** 合理的内容宽高比区间：超出即视为量错（元数据未到时盒子会塌成细条，别拿它当设计比例） */
const WEB_ASPECT_MIN = 0.2;
const WEB_ASPECT_MAX = 6;

/**
 * 覆盖式设计视口：把 `contentAspect` 的内容铺满 `stageW×stageH`，溢出的一边居中裁掉。
 *
 * 返回给 iframe 用的 CSS 尺寸与居中偏移；null = 无需特殊处理（直接 100%×100%）。
 * 不用 transform 缩放：视口本身就取内容比例，1 CSS px 仍是 1 舞台 px，文字/视频不重采样。
 */
export function webCoverViewport(
  stageW: number,
  stageH: number,
  contentAspect: number,
): { width: number; height: number; left: number; top: number } | null {
  if (!(stageW > 0) || !(stageH > 0) || !(contentAspect > 0)) return null;
  const stageAspect = stageW / stageH;
  if (Math.abs(stageAspect - contentAspect) <= WEB_ASPECT_EPS) return null;
  if (stageAspect < contentAspect) {
    // 舞台比内容更「高」（16:10 vs 16:9）→ 对齐高度，宽度溢出居中裁掉
    const width = stageH * contentAspect;
    return { width, height: stageH, left: (stageW - width) / 2, top: 0 };
  }
  // 舞台更「宽」（21:9/32:9）→ 对齐宽度，高度溢出居中裁掉
  const height = stageW / contentAspect;
  return { width: stageW, height, left: 0, top: (stageH - height) / 2 };
}

/**
 * 量出页面是否「露底」：找铺满横向、竖向却留出空隙的全幅媒体。
 *
 * 只认**贴着视口原点、横向铺满**的 video/img（作者的全幅背景就是这形态），
 * 且必须已知原始尺寸——比例取自媒体本身，不取渲染盒子。
 * 竖向比视口矮出 1% 以上即判定露底。不匹配 CSS 文本：`width:100%` 有一万种写法，
 * 量盒子才是真判据。
 *
 * 故意不含 `<canvas>`：canvas 没有内在比例（作者按视口 resize 自己的 backing store），
 * 27 张含 canvas 的墙本来就自己管尺寸，替它们换视口只会裁掉贴边 UI。
 */
export function measureWebLetterbox(doc: Document): { contentAspect: number } | null {
  const win = doc.defaultView;
  if (!win) return null;
  const vw = win.innerWidth;
  const vh = win.innerHeight;
  if (!(vw > 0) || !(vh > 0)) return null;

  const cands = [...doc.querySelectorAll("video,img")] as Array<
    HTMLVideoElement | HTMLImageElement
  >;
  for (const el of cands) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    // 必须横向铺满且贴顶（全幅背景形态），否则是时钟/图标之类的局部元素
    if (r.width < vw * 0.98) continue;
    if (Math.abs(r.left) > vw * 0.02 || r.top > vh * 0.02) continue;
    // 竖向留出的空隙够大才算黑条
    if (vh - r.height < vh * WEB_LETTERBOX_MIN_RATIO) continue;
    // 内容比例**只认媒体原始尺寸**：视频元数据未到时渲染盒子会是 300×150 之类的占位，
    // 拿它当设计比例会算出 15360×1200 这种荒谬视口（先前实测到的一次误判）。
    const natW = (el as HTMLVideoElement).videoWidth || (el as HTMLImageElement).naturalWidth || 0;
    const natH =
      (el as HTMLVideoElement).videoHeight || (el as HTMLImageElement).naturalHeight || 0;
    if (!(natW > 0) || !(natH > 0)) continue; // 元数据还没到：这一拍不判，等 loadedmetadata 再来
    const aspect = natW / natH;
    if (!Number.isFinite(aspect) || aspect < WEB_ASPECT_MIN || aspect > WEB_ASPECT_MAX) continue;
    return { contentAspect: aspect };
  }
  return null;
}

function vecToCss(v: { x?: number; y?: number; z?: number } | null | undefined): string {  if (!v) return "rgb(128,128,128)";
  const r = Math.round(Math.max(0, Math.min(1, Number(v.x) || 0)) * 255);
  const g = Math.round(Math.max(0, Math.min(1, Number(v.y) || 0)) * 255);
  const b = Math.round(Math.max(0, Math.min(1, Number(v.z) || 0)) * 255);
  return `rgb(${r},${g},${b})`;
}

/**
 * 给网页 MediaThumbnailListener 一张封面 data URL（语料读 event.thumbnail）。
 *
 * 宿主给了真实封面（snapshot.thumbnail）就直接透传；否则拿 primary/secondary
 * 画一张渐变占位图 —— 语料里 `img.src = e.thumbnail` 那类写法不能拿到空串。
 */
function thumbDataUrlFromSnap(snap: {
  thumbnail?: unknown;
  primaryColor?: { x?: number; y?: number; z?: number };
  secondaryColor?: { x?: number; y?: number; z?: number };
}): string {
  const real = typeof snap.thumbnail === "string" ? snap.thumbnail.trim() : "";
  if (real) return real;
  try {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const ctx = c.getContext("2d");
    if (!ctx) return "";
    const p = snap.primaryColor;
    const s = snap.secondaryColor;
    const grd = ctx.createLinearGradient(0, 0, 64, 64);
    grd.addColorStop(0, vecToCss(p));
    grd.addColorStop(1, vecToCss(s));
    ctx.fillStyle = grd;
    ctx.fillRect(0, 0, 64, 64);
    return c.toDataURL("image/jpeg", 0.85);
  } catch {
    return "";
  }
}

type WebMediaDriver = {
  update?(tSec: number): unknown;
  snapshot: Record<string, unknown>;
};

function defaultMediaDriver(): WebMediaDriver {
  return mediaMod.createSimulatedMedia() as WebMediaDriver;
}

function pushMediaDiff(
  rt: Runtime,
  prev: Record<string, unknown> | null,
  snap: Record<string, unknown>,
): Record<string, unknown> {
  const events = mediaMod.diffMediaEvents(prev, snap) as Array<{
    name: string;
    event: Record<string, unknown>;
  }>;
  for (const { name, event } of events) {
    if (name === "mediaStatusChanged") {
      pushWebMedia(rt, { op: "status", enabled: !!(event as { enabled?: boolean }).enabled });
    } else if (name === "mediaPropertiesChanged") {
      pushWebMedia(rt, {
        op: "properties",
        title: event.title ?? "",
        artist: event.artist ?? "",
        album: event.album ?? "",
        albumArtist: event.albumArtist ?? "",
      });
    } else if (name === "mediaThumbnailChanged") {
      const thumb = thumbDataUrlFromSnap(snap as {
        thumbnail?: unknown;
        primaryColor?: { x?: number; y?: number; z?: number };
        secondaryColor?: { x?: number; y?: number; z?: number };
      });
      pushWebMedia(rt, {
        op: "thumbnail",
        thumbnail: thumb,
        hasThumbnail: !!(event as { hasThumbnail?: boolean }).hasThumbnail || !!thumb,
        primaryColor: vecToCss(event.primaryColor as { x?: number; y?: number; z?: number }),
        secondaryColor: vecToCss(event.secondaryColor as { x?: number; y?: number; z?: number }),
        tertiaryColor: vecToCss(event.tertiaryColor as { x?: number; y?: number; z?: number }),
        textColor: vecToCss(event.textColor as { x?: number; y?: number; z?: number }),
        highContrastColor: vecToCss(event.highContrastColor as { x?: number; y?: number; z?: number }),
      });
    } else if (name === "mediaPlaybackChanged") {
      pushWebMedia(rt, { op: "playback", state: Number(event.state) || 0 });
    } else if (name === "mediaTimelineChanged") {
      pushWebMedia(rt, {
        op: "timeline",
        position: Number(event.position) || 0,
        duration: Number(event.duration) || 0,
      });
    }
  }
  return mediaMod.cloneMediaSnapshot(snap) as Record<string, unknown>;
}

function startAudioPump(
  rt: Runtime,
  driver: WebAudioDriver | null,
  frameClock?: { last: number },
  /** 系统实况的延迟持有：startLiveSystem 是异步的（首轮轮询 + SSE），就绪后回填 driver */
  liveHold: { driver: WebAudioDriver | null } = { driver: null },
) {
  if (!driver) return;
  // [1.3.1] 注入源的选择必须**逐帧**做，不能在装配时定死：setAudio() 常在
  // mount() 之后才调用（宿主的频谱/SSE 通道那时才就绪），装配期捕获一个
  // driver 就意味着后装的源永远不生效——症状正是「实况接上了，网页壁纸
  // 的音谱还在放合成波形」。撤源（setAudio(null)）后同样要能落回原 driver。
  const bridged = bridgeAudioDriver(rt);
  // 优先级：宿主注入（rt.audioBridge）> 系统实况（cfg.liveSystem）> 默认模拟。
  // 宿主显式推数据时不该被实况盖掉；两者都没有才用合成流。
  const pick = (): WebAudioDriver =>
    rt.audioBridge ? bridged : (liveHold.driver ?? driver);
  let raf = 0;
  let lastPush = 0;
  const tick = (now: number) => {
    raf = requestAnimationFrame(tick);
    if (rt.paused || !rt.iframe) return;
    const fps = rt.cfg.sceneFps || 60;
    const pumpFps = Math.min(Math.max(1, fps), WEB_AUDIO_PUMP_HZ);
    const interval = 1000 / pumpFps;
    if (now - lastPush < interval * 0.85) return;
    lastPush = now;
    try {
      const cur = pick();
      cur.tick?.(now);
      const snap = cur.snapshot();
      const arr = packWebAudioArrayInto(pumpBuffer, snap.left, snap.right);
      pushWebAudio(rt, arr);
      // 帧率兜底打点（1748506393 用 setTimeout 主循环，shim 的 rAF we-frame 收不到，
      // FPS 显示为 `-`）。C2 追加「shim 从未应答探针」条件：装了 shim 时判活只认
      // 宿主探针（pong），免得伪造的 we-frame 把 frameMeter 刷活、让自适应降档
      // 永不触发；没装 shim（裸 iframe / 作者短路了注入）时探针永远无声，只能靠
      // 这里兜底，保证 frameStats 仍如实报「宿主还在跑」。
      const live = (rt as unknown as { webLiveness?: { pongs: number } }).webLiveness;
      if (frameClock && now - frameClock.last > 200 && !live?.pongs) markFrame(rt, now);
    } catch {
      /* 忽略单帧失败 */
    }
  };
  raf = requestAnimationFrame(tick);
  const prev = rt.sceneCleanup;
  rt.sceneCleanup = () => {
    cancelAnimationFrame(raf);
    try {
      prev?.();
    } catch {
      /* 忽略 */
    }
  };
}

/** 模拟 / 外部 Now Playing → shim Media*Listener（仅变化时推送） */
function startMediaPump(rt: Runtime, driver: WebMediaDriver | null) {
  if (!driver) return;
  // 与音频泵同理：setMedia() 常在 mount() 之后才调用，装配期定死 driver
  // 会让后装的 Now Playing 源永远推不进 iframe。逐帧选当前生效的那个。
  const pick = (): WebMediaDriver => (rt.mediaSource as WebMediaDriver | null) ?? driver;
  // diff 记录与 webSetMedia 共用一份（见 WebMediaState 的说明）；泵每次装配时
  // 清空一次：换壁纸是新 iframe、shim 里没有上一帧，必须从「null → 当前快照」
  // 重新全量推一遍，否则新壁纸拿不到初始的媒体状态。换源（模拟 ↔ 宿主）由
  // pushMediaDiffFrom 自己识别并再清一次。
  const state = webMediaState(rt);
  state.last = null;
  let raf = 0;
  let lastTick = 0;
  const tick = (now: number) => {
    raf = requestAnimationFrame(tick);
    if (rt.paused || !rt.iframe) return;
    if (now - lastTick < 200) return; // 媒体进度按整秒 diff，200ms 足够
    lastTick = now;
    try {
      const cur = pick();
      // update 在宿主注入源上是可选的（外部事件驱动的实现不需要按帧推进）
      cur.update?.(now / 1000);
      pushMediaDiffFrom(rt, cur !== driver, cur.snapshot);
    } catch {
      /* 忽略单帧失败 */
    }
  };
  raf = requestAnimationFrame(tick);
  const prev = rt.sceneCleanup;
  rt.sceneCleanup = () => {
    cancelAnimationFrame(raf);
    try {
      prev?.();
    } catch {
      /* 忽略 */
    }
  };
}

function installWebCtl(rt: Runtime) {
  rt.sceneCtl = {
    pause() {
      rt.paused = true;
      weShimSend(rt, "setPaused", { v: true });
    },
    resume() {
      rt.paused = false;
      weShimSend(rt, "setPaused", { v: false });
    },
    /**
     * 遮挡暂停（V5）：只发 shim 的 setPaused，**不碰 rt.paused**（用户暂停
     * 意图不被遮挡解除顺带清掉，同 scene 路径语义）。fps 的档位收敛不在这里
     * 做 —— applyOcclusionState（shell.ts）每次推送都紧随调 setOcclusionBand(band)，
     * 单一真源（曾在这里补发 setFps，与 setOcclusionBand 双轨漂移过）。
     */
    setOccluded(on: boolean) {
      // 解除时不掀用户暂停：rt.paused 立着就不发 setPaused false —— shim 侧
      // setPaused 是全局的，发了会把用户 pause() 停下的网页一并解停（评审
      // P0：其余三条路径都有此守卫，唯独 web 漏了）。
      if (on || !rt.paused) weShimSend(rt, "setPaused", { v: on });
    },
    /**
     * 遮挡降帧（V5）：web 没有库侧渲染循环可逐帧读档位（scene/media 有），
     * shim 侧 fps 全靠这里推送；shim 的节流每次 rAF 现读 fps 变量，换档下一
     * 帧即平滑生效。pause 档跳过 —— 整页暂停归 setOccluded(true) 管，且
     * occlusionFpsCap("pause")=0 不能播种给 shim（<=0 会被丢弃）。
     */
    setOcclusionBand(band: OcclusionBand) {
      if (band === "pause") return;
      const cap = occlusionFpsCap(band, occlusionCfgOf(rt), rt.cfg.sceneFps || 60);
      weShimSend(rt, "setFps", { n: cap });
    },
    applyUserProperties(props) {
      const flat: Record<string, unknown> = { ...(rt.liveUserProps ?? {}) };
      for (const [k, v] of Object.entries(props ?? {})) {
        const val = v && typeof v === "object" && "value" in (v as object) ? (v as { value: unknown }).value : v;
        flat[k] = val;
      }
      rt.liveUserProps = flat;
      weShimSend(rt, "applyProps", { props });
    },
  };
}

/**
 * 壁纸**自身**的出帧率：只吃 shim 上报的 `we-frame`。
 *
 * 渲染页自己那圈 beat rAF 也会 markFrame（那是「渲染页还活着」的心跳信号），两者
 * 混在一起时读数永远等于显示刷新率，判断不了壁纸有没有掉帧 —— 排查「限了 30 还是
 * 卡」正需要这个数，所以另立一个 1s 滑窗（跨源/沙箱下渲染页读不到壁纸内部，这是
 * 唯一能反映壁纸真实帧率的信号）。`getState().webFps` 暴露给宿主。
 *
 * **信任边界**：we-frame 由壁纸页面自己发出，作者脚本可以随便伪造（甚至报未来
 * 时间戳）。所以它只进这一个显示用滑窗，**不**进 `rt.frameMeter`（判活/自适应降档
 * 读的是那个）—— 见 attachIframe 的 onFrameMsg 与 docs/COMPLIANCE.md §四。
 */
function markWebFrame(rt: Runtime, now: number) {
  const holder = rt as unknown as { webFrameMeter?: { stamps: number[]; fps: number } };
  const m = (holder.webFrameMeter ??= { stamps: [], fps: 0 });
  const s = m.stamps;
  s.push(now);
  const cut = now - 1000;
  while (s.length && s[0] < cut) s.shift();
  const span = s.length >= 2 ? s[s.length - 1] - s[0] : 0;
  m.fps = span > 0 ? ((s.length - 1) * 1000) / span : 0;
}

function isSameOriginUrl(url: string): boolean {
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

function projectPropertiesToWire(project: unknown): Record<string, { value: unknown }> {
  const props = (project as { general?: { properties?: Record<string, unknown> } } | null)?.general
    ?.properties;
  if (!props || typeof props !== "object") return {};
  const out: Record<string, { value: unknown }> = {};
  for (const [name, def] of Object.entries(props)) {
    if (!def || typeof def !== "object" || typeof (def as { type?: unknown }).type !== "string") continue;
    // 空 file 也要下发：作者常用 `'object' == typeof p[name]` 才进 setSingleVideo
    // （1747779570 随即硬编码 files/wallpaper.webm）。`url("file:///"+value)` 变成
    // file:/// 由 shim 改写，不要在这里 continue 跳过。
    // 无 value 键的 file/directory 同样按 "" 下发：官方全量属性表总是含 value
    // （827982449 作者直接 `properties.customimage.value = ""`，缺对象即 TypeError）。
    const raw = (def as { value?: unknown }).value;
    const type = (def as { type: string }).type.toLowerCase();
    if (raw === null || raw === undefined) {
      if (type === "file" || type === "directory") {
        out[name] = { value: "" };
        continue;
      }
      if (!("value" in (def as object))) continue;
    }
    out[name] = { value: raw };
  }
  return out;
}

/** 与入口 HTML 同目录的 project.json → 默认属性表（WE 挂载时必调一次全量 applyUserProperties） */
async function fetchProjectWire(entryUrl: string): Promise<Record<string, { value: unknown }>> {
  try {
    const projUrl = new URL("project.json", new URL(entryUrl, location.href));
    const r = await fetch(projUrl.href, { credentials: "same-origin" });
    if (!r.ok) return {};
    return projectPropertiesToWire(await r.json());
  } catch {
    return {};
  }
}

function mergeLiveIntoWire(
  defaults: Record<string, { value: unknown }>,
  live: Record<string, unknown> | undefined,
): Record<string, { value: unknown }> {
  const out = { ...defaults };
  if (live) {
    for (const [k, v] of Object.entries(live)) out[k] = { value: v };
  }
  return out;
}

/**
 * 挂载网页壁纸。
 *
 * 同源入口（测试台 /web/…）：**必须**用原始 URL。blob 页 origin 为 null，
 * Spine/WebGL 贴图相对 <base> 变跨域 → texImage2D 失败（3361256119 典型）。
 * shim 由 host 在 HTML 响应里注入（见 host/we-web-html.mjs）。
 *
 * 跨源入口：fetch HTML → 改写注入 → blob（相对资源靠 <base>；WebGL 贴图可能仍受限）。
 * fetch 失败则退回裸 src。
 *
 * 挂载前拉 project.json 全量默认属性：工坊脚本常把初始化放在 applyUserProperties
 * （3361256119 的 addImage / logo_nikke），不下发则只剩 style.css 里缺失的 background.png。
 */
export function mountWeb(rt: Runtime, cfg: WallpaperConfig) {
  clear(rt);
  rt.cfg = cfg;
  const container = resolveContainer(rt, cfg);
  if (!container) {
    reportDiag(rt, cfg, "网页壁纸：无可用容器", "error");
    rt.onError?.(new Error("网页壁纸：无可用容器"));
    return;
  }
  const entry = cfg.src ?? "";
  if (!entry) {
    reportDiag(rt, cfg, "网页壁纸：缺少 src", "error");
    rt.onError?.(new Error("网页壁纸：缺少 src"));
    return;
  }

  installWebCtl(rt);

  type WebCfgExt = WallpaperConfig & {
    _webAudio?: WebAudioDriver | null;
    _webMedia?: WebMediaDriver | null;
  };
  const cfgExt = cfg as WebCfgExt;
  // 注入源（rt.audioBridge）的优先判定在 startAudioPump 里**逐帧**做，
  // 这里只决定「没有注入时用谁」：_webAudio=null 或 rt.audioDisabled
  // （MountOptions.audio:null）表示显式禁用音频，此时连泵都不启。
  const audioDriver: WebAudioDriver | null =
    cfgExt._webAudio === null || rt.audioDisabled
      ? null
      : (cfgExt._webAudio ?? defaultAudioDriver());
  // 注入源（rt.mediaSource）的优先判定同样在 startMediaPump 里逐帧做，
  // 这里只决定「没有注入时用谁」：_webMedia=null 或 rt.mediaDisabled 表示禁用。
  const mediaDriver: WebMediaDriver | null =
    cfgExt._webMedia === null || rt.mediaDisabled
      ? null
      : (cfgExt._webMedia ?? defaultMediaDriver());

  const finishBare = (why: string) => {
    reportDiag(rt, cfg, `网页壁纸 shim 注入失败（${why}），退回裸 iframe`, "warn");
    attachIframe(rt, cfg, container, entry, { injected: false, strictSandbox: webSandboxIsStrict(cfg) });
    startAudioPump(rt, null);
    startMediaPump(rt, null);
    // 裸 iframe 下两个泵都不启、shim 的 we-frame 打点也没有，帧率计从此没有
    // 任何输入 —— stats 会**恒为 {fps:0, running:false}**，即使画面明明在动，
    // 调用方据此判活会误判成"挂了"。这里用自己的 rAF 打点：跨源文档拿不到
    // 作者真实帧率，报的是"壁纸仍在运行"这一事实（按渲染节流上限计）。
    let beat = 0;
    const tick = (now: number) => {
      if (!rt.iframe) return; // 已拆除
      beat = requestAnimationFrame(tick);
      if (rt.paused) return;
      markFrame(rt, now);
    };
    beat = requestAnimationFrame(tick);
    (rt.wallpaperDisposers ??= []).push(() => cancelAnimationFrame(beat));
  };

  const frameClock = { last: 0 };
  // 系统实况（cfg.liveSystem）：startLiveSystem 是异步的（首轮轮询 + SSE 建立），
  // 不能阻塞泵启动 —— 泵先按默认源跑，就绪后回填这个持有槽，
  // pick() 逐帧读它，下一帧就切到真实系统音频。
  const liveHold: { driver: WebAudioDriver | null } = { driver: null };
  const startPumps = () => {
    startAudioPump(rt, audioDriver, frameClock, liveHold);
    startMediaPump(rt, mediaDriver);
    if (cfg.liveSystem && audioDriver) {
      // 释放槽**同步登记**，不能等 await 回来再挂：startLiveSystem 的时长不可控，
      // 若这期间用户换了壁纸，clear() 早已跑过，之后再挂的清理没人会调。
      const liveSlot: { handle: { dispose(): void } | null; dead: boolean } = {
        handle: null,
        dead: false,
      };
      (rt.wallpaperDisposers ??= []).push(() => {
        liveSlot.dead = true;
        liveHold.driver = null;
        try {
          liveSlot.handle?.dispose();
        } catch {
          /* 忽略 */
        }
        liveSlot.handle = null;
      });
      void (async () => {
        try {
          const live = await startLiveSystem({ origin: location.origin });
          // 启动期间已被拆掉：立刻释放，不要挂上去
          if (liveSlot.dead) {
            try {
              live.dispose();
            } catch {
              /* 忽略 */
            }
            return;
          }
          liveSlot.handle = live;
          const st = live.status();
          if (st.audio === "live") {
            liveHold.driver = liveAudioDriver(live);
            reportDiag(rt, cfg, "liveSystem: 网页壁纸音频改用系统实况频谱", "info");
          } else {
            reportDiag(rt, cfg, `liveSystem: 系统音频不可用（${st.audio}），网页壁纸沿用模拟源`, "warn");
          }
        } catch (e) {
          reportDiag(rt, cfg, `liveSystem: 启动失败，网页壁纸沿用模拟源 (${(e as Error)?.message ?? e})`, "warn");
        }
      })();
    }
  };

  void (async () => {
    // [we-scene patch] 代际核对（docs/ENGINE-REVIEW-2026-10.md §3.3）：这个异步体里有两个
    // await（拉 project.json / 拉 HTML），期间宿主可能又 setWallpaper 了一次（clear 会
    // 把 rt.gen 自增）。此前两代都会走到 attachIframe —— 第二个 iframe 挂进容器、rt.iframe
    // 只指向后者，**孤儿 iframe 永久联网跑脚本**且下一次 clear 再也回收不到它。
    const g = rt.gen;
    const defaults = await fetchProjectWire(entry);
    if (g !== rt.gen) return; // 已被新的一代/卸载取代：本次丢弃，什么都不挂
    const wire = mergeLiveIntoWire(defaults, rt.liveUserProps);
    rt.liveUserProps = Object.fromEntries(Object.entries(wire).map(([k, w]) => [k, w.value]));

    if (isSameOriginUrl(entry)) {
      attachIframe(rt, cfg, container, entry, { injected: true, frameClock, strictSandbox: webSandboxIsStrict(cfg) });
      startPumps();
      const f = rt.iframe;
      f?.addEventListener(
        "load",
        () => {
          let hasShim = false;
          let reachable = true;
          try {
            const w = f.contentWindow as ShimWindow | null;
            if (!w) reachable = false;
            else hasShim = typeof w.__weSetPaused === "function";
          } catch {
            // 跨源 / 严格沙箱：读不到 contentWindow 属预期（控制经 postMessage
            // 通道），不能当作「host 未注入 shim」报警 —— 否则正常配置被误报成故障。
            reachable = false;
          }
          if (reachable && !hasShim) {
            reportDiag(
              rt,
              cfg,
              "网页壁纸：同源入口未检测到 WE shim（host 未注入？）；Spine 类壁纸请确认 /web/ HTML 改写",
              "warn",
            );
          }
        },
        { once: true },
      );
      return;
    }

    try {
      const res = await fetch(entry, { credentials: "same-origin" });
      if (!res.ok) {
        finishBare(`HTTP ${res.status}`);
        return;
      }
      const html = await res.text();
      if (hasBlockingCsp(html)) {
        finishBare("CSP 阻止 inline script");
        return;
      }
      const rewritten = rewriteHtml(html, shimSource, {
        baseHref: entryDirUrl(entry),
        // 种子用精确音量（宿主 setVolume 过的值）：cfg.muted 的 0/1 近似会让
        // 重挂后的网页壁纸在 load 完成前以全音量出声（shim 初始 hostVolume=1）；
        // fps 同理按当前遮挡档收敛（seedFpsOf），防重挂瞬间满帧跑
        seedScript: buildSeedScript(wire, seedFpsOf(rt), effectiveUserVolume(rt, cfg)),
      });
      // 第二个 await（fetch HTML）之后再核一次代际：这是最后一道门 —— blob 一旦创建
      // 又没挂上，就必须自己 revoke，否则连内存都留着。
      if (g !== rt.gen) return;
      const blob = new Blob([rewritten], { type: "text/html;charset=utf-8" });
      const blobUrl = URL.createObjectURL(blob);
      if (g !== rt.gen) {
        URL.revokeObjectURL(blobUrl);
        return;
      }
      attachIframe(rt, cfg, container, blobUrl, { blobUrl, injected: true, frameClock, strictSandbox: webSandboxIsStrict(cfg) });
      startPumps();
    } catch (e) {
      finishBare(e instanceof Error ? e.message : String(e));
    }
  })();
}
