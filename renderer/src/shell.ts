// 共享 Runtime：每实例独立（cfg/画布/渲染器互不可见），作 web/media/scene-mount 首参。
import { coverPeekOverflow, coverViewSize } from "../vendor/we-scene/render/math.js";
import { diagLevelOf, diagUrl } from "./diag-level";
import type { WallpaperConfig, WallpaperFit } from "./types";
import { softwareDprCap } from "./quality";
import type { QualityOptions, ResolvedQuality } from "./quality";
import type { VideoLoopPair } from "./video-loop";
import {
  DEFAULT_OCCLUSION_CONFIG,
  computeOcclusionFrame,
  isOcclusionStale,
  nextBand,
  normalizeOccluders,
  type BandState,
  type OcclusionBand,
  type Rect,
} from "./occlusion";
import type {
  DiagnosticLevel,
  EditorControls,
  OcclusionBandConfig,
  OcclusionPayload,
  OcclusionRect,
} from "./api/types";

/**
 * 有效渲染 DPR。0=跟 devicePixelRatio；正数=目标（可高于设备上报，WKWebView 恒报 1 时仍能超采样）；
 * 最长边封顶 MAX_BACKING_EDGE。
 */
const MAX_BACKING_EDGE = 4096;

export function effectiveDpr(rt: Runtime, cfg?: WallpaperConfig): number {
  const device = window.devicePixelRatio || 1;
  const raw = cfg?.renderDpr ?? rt.cfg?.renderDpr;
  let target: number;
  if (raw === undefined || raw === null || raw === 0 || Number.isNaN(Number(raw))) {
    target = device; // 自动跟随
  } else {
    target = Math.max(0.25, Number(raw));
  }
  // 软件渲染（无 GPU）：自动档再压一道 —— 画布面积直接决定软件光栅化的成本，
  // 实测「后处理 off + DPR 0.5」是 0fps → 46fps 的那个组合（见 quality.ts）。
  // 宿主显式给了 renderDpr 就不动它（softwareDprCap 内部判）。
  const cap = softwareDprCap(rt.softwareRenderer === true, raw);
  if (cap !== null) target = Math.min(target, cap);
  // 物理最长边保护：按 CSS 最长边算出目标 backing，超 4096 就等比收。
  const cssLongEdge = Math.max(window.innerWidth || 0, window.innerHeight || 0, 1);
  const byCap = MAX_BACKING_EDGE / cssLongEdge;
  return Math.max(0.25, Math.min(target, byCap));
}

/**
 * 规范化固定渲染档（issue #42）。null/缺省/非法（非有限、<1）返回 null（回自动
 * 跟随档）；长边超 MAX_BACKING_EDGE 等比收 —— 按 renderSize 自身长边算，不按
 * window 长边（嵌入卡片可能远小于窗口，effectiveDpr 的窗口基准不适用）。
 * 返回整数像素，直接就是最终 backing store 尺寸（不乘 DPR）。
 */
export function normalizeRenderSize(size?: { width?: number; height?: number } | null): { width: number; height: number } | null {
  if (!size) return null;
  const w = Math.round(Number(size.width));
  const h = Math.round(Number(size.height));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return null;
  const scale = Math.min(1, MAX_BACKING_EDGE / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

// [we-scene patch 2026-09-20] 资源分辨率倍率（清晰度 → 贴图尺寸）实现见 resource-scale.ts
// 规范化显示模式：兼容旧会话里的 fill（=拉伸）与 fit（=适应）。
// 旧 fill 是"忽略宽高比铺满"（会被拉伸变形），默认迁移到 cover 修复，不再默认拉伸。
export function normalizeFit(fit?: WallpaperFit): "cover" | "contain" | "stretch" {
  if (fit === "fit") return "contain"; // 旧"适应"
  if (fit === "fill") return "cover"; // 旧默认"填充"曾是拉伸 → 修复为等比裁切
  return fit === "contain" || fit === "stretch" ? fit : "cover";
}

// 视频/GIF/图片的 object-fit 映射：cover 等比铺满裁切、contain 等比留边、stretch 拉伸。
export function fitObjectFit(fit?: WallpaperFit): { objectFit: string; background: string } {
  const f = normalizeFit(fit);
  if (f === "contain") return { objectFit: "contain", background: "rgba(10,12,16,0.85)" };
  if (f === "stretch") return { objectFit: "fill", background: "transparent" };
  return { objectFit: "cover", background: "transparent" };
}

export type Runtime = {
  cfg: WallpaperConfig;
  video?: HTMLVideoElement;
  /** 场景内视频纹理循环对（每纹理一个） */
  videoPairs?: VideoLoopPair[];
  /**
   * 视频壁纸「重新静音时应切回 WebCodecs 静音循环」标记。
   * 取消静音会把 WebCodecs 路径回退成 A/B <video>（要音轨）；当音量回到 0 时
   * mount.ts 的 setVolume 据此重挂回 WebCodecs 路径（循环点帧级精确、帧率上限
   * 真正生效）。A/B 挂载时按 supportsWebCodecsVideo() 置位；WebCodecs 解码失败
   * 的回退会清零（别再尝试切回）。clear() 复位。
   */
  webcodecsPreferred?: boolean;
  img?: HTMLImageElement;
  iframe?: HTMLIFrameElement;
  /**
   * 网页壁纸的「露底自适配」复算钩子（web.ts 安装）。
   * setFit 切换时要调它：cover 才换覆盖式视口，contain/stretch 回满视口。
   */
  webRelayout?: () => void;
  canvas?: HTMLCanvasElement;
  ctx?: CanvasRenderingContext2D;
  raf?: number;
  sceneCleanup?: () => void;
  sceneAudio?: {
    setVolume: (vol: number) => void;
    audios: HTMLAudioElement[];
    /** 交还系统「正在播放」槽位：卸载每个元素的 src（暂停/静音时必须调，见 docs/CASEBOOK） */
    releaseSlots?: () => void;
    /** 恢复：把卸掉的 src 装回去（含暂停前的位置），供 resume 前调用 */
    reclaimSlots?: () => void;
    dispose?: () => void;
  };
  /**
   * 宿主经 setVolume 下发过的**精确**音量（0..1）。库内部的重挂（setRenderDpr /
   * restore / 质量回退等）会重建媒体元素，元素只按 cfg.muted 近似成 0/1 ——
   * 0.3 这类中间值会丢、静音态也可能被换文档冲掉。这里记住精确值，重挂完成后
   * 由 reapplyVolume 原样重放（三端媒体路径：sceneAudio / videoPairs / video /
   * web shim）。undefined = 宿主从未设置，各路径按 cfg.muted 近似（旧行为）。
   */
  userVolume?: number;
  /** 当前场景渲染器（含 dispose 释放 WebGL 上下文） */
  renderer?: {
    dispose?: () => void;
    /** [we-scene patch] ROI 图层剔除统计（getOcclusion / perf-bench 诊断读） */
    roiCullStats?: () => { lastFrame: number; gateLastFrame: number; frames: number; totalCulled: number };
    /**
     * [we-scene patch] WebGL 上下文是否已丢失。渲染循环据此把「静默冻结」变成 onError：
     * 丢失后引擎不再渲染（实测画面冻结、rAF 照跑、零诊断，见 docs/ENGINE-REVIEW-2026-10.md §3.2）。
     * 引擎已 preventDefault 保留恢复可能（实测 restoreContext 后 webglcontextrestored 会触发），
     * 但**不重建** GL 资源 —— 重挂载由宿主决定。
     */
    contextLost?: () => boolean;
    /**
     * [we-scene patch] GPU 资源在册数量（诊断出口，见 render/gl-registry.js）。
     * 卸载（dispose）之后应归零 —— 不归零说明有创建点漏登记或漏释放。
     * 主要给测试/宿主排查用，正常渲染路径不读它（避免每帧分配）。
     */
    glStats?: () => Record<string, number>;
    /** 阴影贴图统计（activeSlots>0 表示本帧有阴影活跃） */
    shadowStats?: () => { activeSlots?: number } | undefined;
  };
  /**
   * 阴影着色器/上下文故障标记：受控重挂恢复时关闭阴影再试，避免用同一失败着色器重复触发丢失。
   */
  recoverDisableShadows?: boolean;
  /**
   * [we-scene patch] 代际令牌：**每次 clear() 自增**（换壁纸 / 卸载 / 重挂都会走 clear）。
   *
   * 异步装配体（mountWeb 的 fetch 链、createScene 的 await 链）必须在每个 await 之后
   * 核对代际：装配途中来了新的一代（或实例被 destroy），旧的一代继续往下走就会
   * 「两代同时落地」—— 孤儿 iframe、destroy 后被复活、旧 render 提前 resolve 新代
   * 的首帧（docs/ENGINE-REVIEW-2026-10.md §3.3）。
   */
  gen?: number;
  /** 页面形态（main.ts 的壁纸页）：调试钩子默认开、探针归属按实例记账 */
  fullscreen?: boolean;
  /**
   * 调试钩子开关（`__noMaterialProps` / `__noBuiltinMatTint` / `__shaderPatch`）。
   * 默认 = 页面形态（fullscreen）开、**库实例关** —— 库嵌进宿主页时不该把宿主的同名全局
   * 当成配置读（宿主页面能靠它静默改变渲染），库调用方要调试就显式传 true。
   */
  debugHooks?: boolean;
  /** 待 revoke 的 blob URL（场景视频纹理 + 音效） */
  objectUrls?: string[];
  /** 场景内视频纹理元素（暂停并移除） */
  videoTextures?: HTMLVideoElement[];
  /** 文字挂件逐帧求值回调（渲染循环内调用；无文字对象时为空） */
  sceneTextUpdate?: (t: number) => void;
  /**
   * 场景/媒体壁纸的暂停·恢复·属性热更句柄（闭包内 rAF，不能从外部直接重启）
   */
  sceneCtl?: {
    pause(): void;
    resume(): void;
    applyUserProperties(props: Record<string, { value: unknown }>): void;
    /** 性能设置热更（抗锯齿/粒子/后处理档位，就地生效不重挂载） */
    setQuality?(q: QualityOptions): void;
    /** 视频纹理上传倍率热更（0=自动交给帧率守门，>0 固定；显式值优先于自动下坡） */
    setVideoTexScale?(scale: number): void;
    /**
     * 遮挡暂停的媒体停启（V5）。与 pause()/resume() 分开成对：**不碰 rt.paused**
     * —— 遮挡暂停期间用户仍可 pause()（不冲突，二者叠加），解除遮挡也不会
     * 顺带把用户的暂停意图清掉。on=true 停渲染循环+停音视频，on=false 恢复
     * （实现各自复用本路径的 pauseImpl/resumeImpl 或等价通道）。
     */
    setOccluded?(on: boolean): void;
    /** 当前场景时间（秒）；用于上下文丢失受控重挂恢复 */
    getTime?(): number;
    /**
     * 编辑器控制面（E0：可控时钟 / 单帧出图 / 拾取 / 活层快照）。实现在
     * scene-mount 渲染循环闭包内；场景装配完成前为空，经 api/editor 的 editorOf 透出。
     */
    editor?: EditorControls;
    /**
     * 遮挡降帧的档位推送（V5）。有库侧渲染循环的路径（scene / GL 媒体）逐帧
     * 读 rt.occlusion.band 自行收敛 fps，用不到本钩子；**web 壁纸没有库侧
     * 循环**，shim 侧 fps 只能靠推送变更 —— 每次档位变化（含回到 run、
     * fail-open 清态）都会调。收到 "pause" 时实现可忽略（整页暂停归
     * setOccluded(true) 管，且 0fps 不能播种给 shim）。
     */
    setOcclusionBand?(band: OcclusionBand): void;
  };
  /**
   * 外部指针注入句柄（桌面壁纸窗口在桌面 underlay 层收不到鼠标事件，由宿主
   * 轮询系统鼠标推入）。只有场景壁纸装配时设置；__wp.pushPointer 经它写入。
   * 协议与宿主实现指南见 docs/INTEGRATION.md。
   */
  pointerCtl?: {
    push(p: { u: number; v: number; buttons?: number; mods?: number }): void;
    leave(): void;
    /**
     * 滚轮注入（含 macOS 触摸板双指滚动与捏合）。**只有网页壁纸实现**——
     * 场景壁纸没有滚轮语义：WE 脚本沙箱不暴露滚轮 API，本机 194 张场景壁纸
     * 零消费（所有 `scroll` 命中都是纹理滚动 shader 的 g_ScrollSpeed）。
     * 场景侧不设此方法，`__wp.pushWheel` 对场景壁纸静默无效，与媒体壁纸同样处理。
     *
     * dx/dy 与 DOM 的 deltaX/deltaY 同向同量级；mode 对齐 deltaMode；
     * mods 是修饰键掩码（bit0 ctrl —— 触摸板捏合就是 ctrl + 滚轮）。
     * u/v 省略时由网页侧沿用最后已知的指针位置。
     */
    wheel?(ev: {
      dx: number;
      dy: number;
      mode?: number;
      mods?: number;
      u?: number;
      v?: number;
    }): void;
  };
  /** 当前场景的扁平化用户属性值表（mountScene 装配后写入；getProperties 用） */
  liveUserProps?: Record<string, unknown>;
  /**
   * 宿主注入的音频频谱源（`__wp.setAudioBridge` 设置）。
   *
   * 拉模式而非推模式：渲染循环每帧调一次，取当前 64 段左右声道频谱（值域 0..1）。
   * 宿主每帧推 128 个浮点要走字符串拼接与 JS 解析，安卓 WebView 上 60fps 下开销
   * 可观；让渲染器主动拉，宿主就能用同步原生桥直接返回。
   *
   * 返回 null 表示暂时无数据，此时回落到内置模拟源。
   */
  audioBridge?: (() => { left: ArrayLike<number>; right: ArrayLike<number> } | null) | null;
  /**
   * 宿主注入的系统媒体源（Now Playing）。由公共 API 的 `MountOptions.media` 或
   * `setMedia()` 设置，结构见 api/types.ts 的 MediaSource。
   *
   * **scene 与 web 两条装配路径读同一个引用**：两侧默认各自 new 一份
   * `createSimulatedMedia()`，但宿主装一次就该让两类壁纸看到同一份 Now Playing，
   * 而不是各显示各的。为 null 时各自回落到自己的模拟源。
   *
   * 与 audioBridge 同纪律：换壁纸不清空（装一次对之后所有场景生效）。
   */
  mediaSource?: unknown | null;
  /**
   * 显式禁用开关（`MountOptions.audio: null` / `media: null` 的语义）。
   *
   * 与「没设置」必须区分开：没设置要回落内置模拟源，显式 null 是**要静音/无媒体**
   * （类型注释写的就是「null = 禁用（频谱恒为 0）」）。此前两者都塌成
   * `audioBridge = null`，web 侧于是退回合成流，等于 `audio: null` 不生效。
   */
  audioDisabled?: boolean;
  mediaDisabled?: boolean;
  /**
   * 宿主注入的**控制面**（`__wp.setMediaControl`）。
   *
   * 与 `mediaSource`（显示源）**刻意分开**：显示源按 `hasMedia` 换档，没在播时
   * 根本不占驱动位（2388299037）；而控制要一直在位 —— 空播时点壁纸上的「播放」
   * 得唤醒真实播放器（控制反转），不能掉到模拟源去切模拟曲目。iframe 宿主尤其
   * 需要分开：数据面用 `setMedia(null)` 停掉时，控制面不该跟着消失。
   *
   * 五个方法全部可选（宿主可能只提供部分控制），选择与闸门在
   * render/media-buttons.js 的 hasMediaControl / pickControlDriver。
   * 与 mediaSource 同纪律：换壁纸不清空（装一次对之后所有场景生效）。
   */
  mediaHostCtl?: Record<string, unknown> | null;
  /** 当前生效的媒体控制面（mountScene 装配后写入；实例的 media 属性转发到它） */
  mediaCtl?: {
    readonly snapshot: unknown;
    skipNext(): unknown;
    skipPrevious(): unknown;
    play(): unknown;
    pause(): unknown;
    playPause(): unknown;
  };
  /** 场景基本信息（onSceneInfo 触发时写入；具体结构见 api/types.ts 的 SceneInfo） */
  info?: unknown;

  // ---- 库化桥接钩子：公共 API 在触发装配前设置；装配层只管调用 ----
  /** 诊断回调（reportDiag 先走这里，再走旧的 /diag img 上报）。级别名固定为
   *  api/types.ts 的 DiagnosticLevel —— 三档语义见该类型注释 */
  onDiagnostic?: (msg: string, level: DiagnosticLevel) => void;
  /** 装配失败回调。设了它，mountScene 的 catch 不再自动挂降级页（交回调用方兜） */
  onError?: (err: Error) => void;
  /** 首帧真正提交渲染后触发一次（mount() 的 Promise 靠它 resolve） */
  onFirstFrame?: () => void;
  /** 场景装配完成（首帧前）触发一次，带场景基本信息 */
  onSceneInfo?: (info: unknown) => void;
  /** pause() 置位；渲染循环 then 里看到它就不再排下一帧 */
  paused?: boolean;
  /** 上下文丢失前快照的场景时间（秒，用于受控重挂恢复时间位置） */
  savedSceneTime?: number;
  /** 挂载启动时间（ms，用于统计 firstFrameMs） */
  mountStartedAt?: number;
  /** 首帧完成耗时（ms） */
  firstFrameMs?: number;
  /** 最近一帧 GPU 耗时（ms，不支持时 null） */
  gpuMs?: number | null;
  /** 上次 renderer.dispose() 后的 glStats().total（用于确认卸载归零） */
  glResourcesAfterDispose?: number;
  /** 内部桥接：场景上下文数据，供 @webwallgl/editor 按需挂载 EditorControls（播放包不含编辑器代码） */
  sceneEditorCtx?: Record<string, any>;
  attachSceneEditor?: (ext: SceneEditorExtensionHandle) => void;

  // ---- 实例私有运行时 ----
  /** 全屏运行时的画布容器（公共 API 实例画在调用方 canvas 上，不用它） */
  wrap?: HTMLDivElement;
  /** cover 裁切预览的对齐状态（竖屏顶/底热区滑动） */
  coverAlign: { x: number; y: number; tx: number; ty: number };
  /**
   * cover 窥视的逐轴门控基准（场景挂载时由 scene-mount 写入：可见内容包围盒 +
   * 投影画布）。缺省（媒体/网页壁纸、未挂场景）视为两轴都溢出 = 既有行为。
   */
  coverPeek?: { contentW: number; contentH: number; projW: number; projH: number };
  /**
   * **实际生效**的质量档位（含自动降档的结果）。与 `cfg.quality`（宿主请求值）
   * 分开存：自动降档只动这个，`getQuality()` 读它，宿主据此能看出「我给的 high
   * 为什么没生效」。未挂载/未应用时为 undefined。
   */
  qualityEffective?: ResolvedQuality;
  /**
   * 软件渲染（无 GPU）标记：挂载时由 gpu-probe 探到后写入，供 DPR 封顶与自动降档用。
   * 未探测 = undefined（按「有 GPU」处理）。
   */
  softwareRenderer?: boolean;
  /**
   * 遮挡分档配置（`MountOptions.occlusion` 规范化结果；`false` = 显式关闭，
   * undefined = 未配置 → 用默认档）。setOcclusion/pushOcclusion 消费。
   */
  occlusionCfg?: OcclusionBandConfig | false;
  /**
   * 遮挡感知降载的当前状态（pushOcclusion 写入；渲染循环、frameStats、
   * ROI 图层裁剪消费）。undefined = 宿主从没推过遮挡（零行为差）。
   * 字段语义见 occlusion.ts；坐标系 = 画布 CSS 像素。
   */
  occlusion?: {
    /** 归一化遮挡矩形（画布 CSS 像素；画布 resize 后按原值重算） */
    occluders: OcclusionRect[];
    /** 分档用可见比例（宿主 ratio 优先，缺省精确分解口径） */
    ratio: number;
    /** 网格覆盖率（Lively 语义对照读数；不参与分档） */
    gridCoverage: number;
    /** 消费层可见矩形（碎片已保守合并 + 向外量化；ROI 图层裁剪用） */
    rects: Rect[];
    /** 当前生效档位（run/light/heavy/pause） */
    band: OcclusionBand;
    /** 档位状态机（滞回 + 驻留） */
    bandState: BandState;
    /** 最近一次有效载荷时刻（performance.now；超 OCCLUSION_STALE_MS fail-open） */
    receivedAt: number;
    /** 载荷对应的画布 CSS 尺寸（变化时重算 rects/ratio） */
    canvasW: number;
    canvasH: number;
    /** 宿主会话 id / 会话内序号（epoch 变化或 gen 回退 = 宿主重启，重置跟踪） */
    epoch?: number | string;
    gen: number;
  };
  /** fail-open 心跳定时器 id（遮挡态存在期间才有；见 ensureOcclusionTimer） */
  occlusionTick?: number;
  /** 实例级帧率计（见 frameStats） */
  frameMeter: { stamps: number[]; last: number; fps: number };
  /**
   * 按需渲染的静止心跳：静态媒体壁纸（图片 / 已解码 GIF）在当前输入没变而跳过
   * 渲染提交时，由渲染循环每帧刷新为 performance.now()。frameStats 靠它的**时效**
   * 把「静止待命」与「循环已死」区分开（见那里注释）。
   */
  renderIdleAt?: number;
  /** 实例注册的 window/document 级监听，destroy 时成对摘除（**跨壁纸存活**） */
  disposers: Array<() => void>;
  /**
   * 单张壁纸的一次性释放：AudioContext、为该壁纸挂的 window 监听等。
   * **每次 clear()（换壁纸/release/destroy）都排空** —— 与 `disposers` 的区别
   * 是生命周期：那个是实例级（cover 窥视监听要活到 destroy），这个是壁纸级，
   * 不逐张排就等于每换一次视频壁纸泄漏一个 AudioContext。
   */
  wallpaperDisposers?: Array<() => void>;
  /** cover 窥视的对齐动画 rAF 句柄 */
  peekRaf?: number;
  /** 网页壁纸跨源控制桥接模式与探针/就绪状态（web.ts 写入） */
  webBridge?: "post" | "direct";
  webLiveness?: { probes: number; pongs: number; lastPong: number; warned: boolean };
  webState?: { loaded: boolean; error: string | null };
  webCapturePending?: Map<string, { resolve: (dataUrl: string | null) => void; timer: number }>;
  // ---- 非核心类型的能力钩子（库化第 5 步）----
  // scene/video/gif/image/web 是核心能力；canvas 演示动画、降级页是壁纸页
  // （适配层）的职责，经这两个钩子注入。库实例不设置：未知类型安全地不渲染。
  /** dispatch 遇到非核心类型（canvas/未知）时调用（仅壁纸页设置） */
  onUnhandledType?: (cfg: WallpaperConfig) => void;
  /** 场景装配失败且调用方没给 onError 时的兜底（壁纸页挂降级页；库实例不需要） */
  fallbackPage?: () => void;
};

const EDITOR_FACTORY_KEY = Symbol.for("webwallgl.sceneEditorFactory");

export type SceneEditorExtensionHandle = {
  controls: EditorControls;
  makeScriptSlot?: (...args: any[]) => any;
  teardownLayer?: (ids: Set<unknown>, effects: Set<unknown>) => void;
  onFrameRendered?: (c: HTMLCanvasElement) => void;
  prepareCaptureSize?: (c: HTMLCanvasElement) => boolean;
  hasCaptureReq?: () => boolean;
  renderOnce?: () => Promise<void>;
  flushWaiters?: () => void;
  failWaiters?: (err: Error) => void;
  dispose?: () => void;
};

export type SceneEditorExtensionFactory = {
  install(ctx: Record<string, any>): SceneEditorExtensionHandle;
};

export function registerSceneEditorFactory(factory: SceneEditorExtensionFactory | null) {
  (globalThis as Record<PropertyKey, unknown>)[EDITOR_FACTORY_KEY] = factory;
}

export function getSceneEditorFactory(): SceneEditorExtensionFactory | null {
  return ((globalThis as Record<PropertyKey, unknown>)[EDITOR_FACTORY_KEY] as SceneEditorExtensionFactory | null) ?? null;
}

/**
 * 当前应生效的宿主音量：setVolume 下发过的精确值优先；从未设置过则按
 * cfg.muted 近似成 0/1（挂载选项 volume>0 时 applyOptions 已转成 setVolume，
 * 所以这里只需兜旧调用方）。
 */
export function effectiveUserVolume(rt: Runtime, cfg?: WallpaperConfig): number {
  const v = rt.userVolume;
  if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, Math.min(1, v));
  return (cfg ?? rt.cfg)?.muted === false ? 1 : 0;
}

/**
 * 把宿主音量重放到**当前这代**媒体元素上（scene 声音层 / 视频循环对 / 单视频 /
 * 网页 shim）。库内部重挂完成后各装配点调用：新元素只带 cfg.muted 的 0/1
 * 近似，中间音量会丢；WKWebView 上场景 BGM 走 WebAudio 路由后元素 muted 根本
 * 不生效，必须靠 sceneAudio（→ bgm 增益）重新落一次。
 *
 * 只在宿主显式 setVolume 过才重放：从未设置时保持作者侧元素状态（图层各自的
 * soundprops.volume），不压平。直接操作元素而不走 instance.setVolume：那条路
 * 对 WebCodecs 视频在 v<=0 时会再触发一次整段重挂（remountCurrent），重放点
 * 自己就在挂载流程里，递归重挂不可接受。
 */
export function reapplyVolume(rt: Runtime) {
  const v = rt.userVolume;
  if (typeof v !== "number" || !Number.isFinite(v)) return;
  const vol = Math.max(0, Math.min(1, v));
  try {
    rt.sceneAudio?.setVolume(vol);
  } catch {
    /* 个别装配阶段可能拒绝，静默 */
  }
  if (rt.videoPairs?.length) {
    for (const p of rt.videoPairs) {
      try {
        p.setVolume(vol);
      } catch {
        /* 忽略 */
      }
    }
  } else if (rt.video) {
    rt.video.volume = vol;
    rt.video.muted = vol <= 0;
  }
  if (rt.iframe) {
    try {
      (rt.iframe.contentWindow as unknown as { __weSetVolume?: (v: number) => void })
        .__weSetVolume?.(vol);
    } catch {
      /* 跨源/已卸载忽略 */
    }
  }
}

/**
 * 创建一个独立渲染运行时。
 *
 * `fullscreen: true` 是壁纸页形态：接管 document/body 样式、自建全屏 wrap 容器、
 * 注册 cover 窥视的 window 级指针监听。公共库实例不传——它们画在调用方的
 * canvas 上，不碰 document，也不监听 window（第 3 步把指针源改为 canvas 级）。
 */
export function createRuntime(opts?: { fullscreen?: boolean }): Runtime {
  const rt: Runtime = {
    cfg: { type: "canvas" },
    coverAlign: { x: 0.5, y: 0.5, tx: 0.5, ty: 0.5 },
    frameMeter: { stamps: [], last: 0, fps: 0 },
    disposers: [],
    gen: 0,
    fullscreen: opts?.fullscreen === true,
  };
  if (opts?.fullscreen) setupFullscreen(rt);
  return rt;
}

/** 壁纸页的一次性页面级设置（样式接管只做一次；wrap 与指针监听归实例） */
let fullscreenStylesApplied = false;

function setupFullscreen(rt: Runtime) {
  if (!fullscreenStylesApplied) {
    fullscreenStylesApplied = true;
    // 页面底色：桌面宿主要透明（壁纸窗口叠在桌面 underlay 层，透出下面的内容），
    // 但嵌入式宿主（安卓 WebView）透明会露出 WebView 自己的浅色默认底 —— contain
    // 留白处就成了刺眼的浅灰边。宿主用 ?opaque=1 声明"我要不透明背景"。
    const bg = rt.cfg?.opaque ? "#000" : "transparent";
    document.documentElement.style.cssText = `margin:0;height:100%;background:${bg};`;
    const root = document.body;
    root.style.cssText =
      `margin:0;width:100vw;height:100vh;overflow:hidden;background:${bg};position:relative;`;
  }
  const wrap = document.createElement("div");
  wrap.style.cssText = "position:fixed;inset:0;overflow:hidden;";
  document.body.appendChild(wrap);
  rt.wrap = wrap;
  registerCoverPeek(rt);
}

// 屏蔽默认 Tauri/WebKit 右键菜单（壁纸窗口应只响应用户自定义交互，不弹浏览器/调试菜单）
(() => {
  const block = (e: Event) => e.preventDefault();
  // 顶层文档：捕获+冒泡都拦，确保整页右键不弹菜单
  window.addEventListener("contextmenu", block, true);
  document.addEventListener("contextmenu", block, true);
  // 供 iframe（同源网页壁纸）加载后注入
  (window as unknown as Record<string, unknown>).__blockContextMenu = (doc: Document) =>
    doc.addEventListener("contextmenu", block, true);
})();

export function clear(rt: Runtime) {
  // 代际自增：所有「装配途中」的异步体在这一刻起作废（它们逐 await 核对 rt.gen）。
  // 放在函数最前面 —— clear 的后半段会拆掉画布/iframe/监听，任何还在飞的装配体
  // 都不该再往这个 runtime 上落地任何东西。
  rt.gen = (rt.gen ?? 0) + 1;
  // iframe 先导航走再移除：WKWebView 对带活动文档的 iframe 回收迟缓，
  // 置空 src 促发文档立即拆毁（网页壁纸大堆内存随文档释放）
  if (rt.iframe) {
    try {
      rt.iframe.contentWindow?.location.replace("about:blank");
    } catch {
      /* 跨源/已 detach 忽略 */
    }
  }
  // 全屏 wrap：一把清空。库形态无 wrap：只摘自己挂的 iframe，不碰调用方容器其它子节点。
  if (rt.wrap) {
    rt.wrap.innerHTML = "";
  } else if (rt.iframe?.isConnected) {
    try {
      rt.iframe.remove();
    } catch {
      
    }
  }
  if (rt.raf !== undefined) cancelAnimationFrame(rt.raf);
  rt.raf = undefined;
  // 停掉场景视频纹理循环对（取消 rAF 交换驱动 + 暂停解码）
  // （视频壁纸本身已是单 video + 原生 loop，无需在此处理）
  for (const p of rt.videoPairs ?? []) p.destroy();
  rt.videoPairs = undefined;
  rt.webcodecsPreferred = undefined;
  // 装配层自己登记的清理（链式，见各 mount* 的 `const prev = rt.sceneCleanup`）。
  // **必须 try/catch**：链上任何一环抛出都会让下面的 renderer.dispose /
  // 视频元素回收 / revokeObjectURL 全部跳过 —— 一次异常就漏一个 WebGL 上下文
  // 加一批 blob，且没有任何报错线索。
  if (rt.sceneCleanup) {
    try {
      rt.sceneCleanup();
    } catch {
      /* 单个清理失败不得中断整条 teardown */
    }
  }
  rt.sceneCleanup = undefined;
  rt.sceneCtl = undefined;
  rt.qualityEffective = undefined;
  rt.recoverDisableShadows = undefined;
  rt.pointerCtl = undefined;
  // 媒体控制面属于刚拆掉的那个场景：不清会让 instance.media 继续指向已销毁
  // 的沙箱闭包（调用它等于往废墟里派发事件）
  rt.mediaCtl = undefined;
  // 本张壁纸登记的一次性释放（AudioContext、为它挂的 window 监听等）。
  // **clear 就要排空，不能只在 destroyRuntime 里排** —— 换壁纸走的是 clear，
  // 不排就等于每换一次视频壁纸泄漏一个 AudioContext（Chrome 上限约 6 个，
  // 超了 new AudioContext() 直接抛，音频响应从此静默失效）。
  // 注意与 rt.disposers 区分：那个是实例级（cover 窥视监听要活到 destroy）。
  const ds = rt.wallpaperDisposers ?? [];
  rt.wallpaperDisposers = [];
  for (const d of ds) {
    try {
      d();
    } catch {
      /* 忽略 */
    }
  }
  // 释放旧场景渲染器（loseContext → 归还 WebGL 上下文与全部纹理/FBO/program/buffer）
  if (rt.renderer) {
    rt.renderer.dispose?.();
    rt.glResourcesAfterDispose = rt.renderer.glStats?.()?.total ?? 0;
    rt.renderer = undefined;
  }
  // 暂停并移除场景内视频纹理元素（避免后台继续解码占用内存）
  for (const v of rt.videoTextures ?? []) {
    v.pause();
    v.removeAttribute("src");
    v.load();
    v.remove();
  }
  rt.videoTextures = undefined;
  // revoke 所有 blob URL（场景视频纹理 + 音效）
  for (const u of rt.objectUrls ?? []) {
    try {
      URL.revokeObjectURL(u);
    } catch {
      /* 忽略 */
    }
  }
  rt.objectUrls = undefined;
  if (rt.sceneAudio) {
    for (const au of rt.sceneAudio.audios) {
      au.pause();
      au.removeAttribute("src");
      au.load();
    }
    // 关闭 BGM 频谱桥的共享 AudioContext（见 bgm-analyser.ts）
    try {
      rt.sceneAudio.dispose?.();
    } catch {
      /* ignore */
    }
    rt.sceneAudio = undefined;
  }
  if (rt.video) {
    // 非循环视频：同样清 src + load() 释放解码器（仅 remove 节点/pause 不足）
    rt.video.pause();
    rt.video.removeAttribute("src");
    try {
      rt.video.load();
    } catch {
      /* 忽略 */
    }
    rt.video.remove();
  }
  rt.video = undefined;
  rt.img = undefined;
  rt.iframe = undefined;
  rt.canvas = undefined;
  rt.ctx = undefined;
  rt.info = undefined;
  // 遮挡态不跨重挂保留（评估报告 R5）：旧载荷的画布尺寸/媒体停启状态都属于
  // 上一代装配，宿主在重挂完成后重推一次即可；这里直接清掉（不触恢复 ——
  // 媒体元素正随装配一起拆除），fail-open 心跳也一并停掉。
  rt.occlusion = undefined;
  stopOcclusionTimer(rt);
  // 调试出口持有整张场景图与全部贴图的 CPU 侧缓冲，拆场景时一并清掉
  clearSceneDebugGlobals(rt);
  resetFrameMeter(rt);
  // 按需渲染的静止心跳属于刚拆掉的那张壁纸：不清会让下一张（场景/视频）的
  // 观测面板继续显示「静止」。
  rt.renderIdleAt = 0;
}

/**
 * 彻底销毁运行时：clear 之外再摘掉 window/document 级监听、移除 wrap 容器。
 * 之后该 Runtime 不可再用。
 */
export function destroyRuntime(rt: Runtime) {
  // clear 自身已全程 try/catch，但它可能因外部原因抛出；实例级监听的摘除
  // 不能因此被跳过（那会把 window 监听永久留在宿主页上）
  try {
    clear(rt);
  } catch {
    /* 忽略 */
  }
  // cover 窥视的对齐动画：clear 只取消 rt.raf，peekRaf 是另一条
  if (rt.peekRaf !== undefined) {
    cancelAnimationFrame(rt.peekRaf);
    rt.peekRaf = undefined;
  }
  for (const off of rt.disposers.splice(0)) {
    try {
      off();
    } catch {
      /* 忽略 */
    }
  }
  rt.wrap?.remove();
  rt.wrap = undefined;
}

const utf8 = new TextDecoder();
export const readText = (bytes: Uint8Array) => utf8.decode(bytes).replace(/^\uFEFF/, "");

// 测试台状态栏 / 公共 API stats 要显示「壁纸真实在跑多少帧」。这个数不能由
// sceneFps 推算：它是上限，重场景（大量粒子/后期链）实际会掉到上限以下，
// 掉帧恰恰是要看的。所以由渲染循环每画完一帧打点，按滑动窗口算。
// 只统计**真正提交渲染**的帧：被帧率上限跳过的 rAF 不打点，否则读数永远是
// 显示器刷新率。窗口取 500ms，够稳又能在掉帧时及时反映。

const FPS_WINDOW_MS = 500;

/** 渲染循环每提交一帧调用一次（传入该帧的 rAF 时间戳） */
export function markFrame(rt: Runtime, now: number) {
  const s = rt.frameMeter.stamps;
  s.push(now);
  rt.frameMeter.last = now;
  const cut = now - FPS_WINDOW_MS;
  while (s.length && s[0] < cut) s.shift();
  // 窗口内 n 帧只跨 n-1 个间隔，用首末时间差算才不会系统性偏高
  const span = s.length >= 2 ? s[s.length - 1] - s[0] : 0;
  rt.frameMeter.fps = span > 0 ? ((s.length - 1) * 1000) / span : 0;
}

export function resetFrameMeter(rt: Runtime) {
  rt.frameMeter.stamps.length = 0;
  rt.frameMeter.last = 0;
  rt.frameMeter.fps = 0;
}

/**
 * 当前帧率快照。停下来（暂停 / 释放 / 循环出错熔断）时读数要归零而不是
 * 冻在最后一个值上 —— 一个不再更新的 60 会让人以为壁纸还在跑。
 *
 * `idle` 用来把「静止待命」与「真的没在出帧（暂停/挂了）」区分开：按需渲染的
 * 静态媒体壁纸循环还活着、画面完好，只是这一帧的输出与上一帧逐像素相同、
 * 不需要重新提交（见 media.ts 的按需渲染）。没有这一位的话，测试台只能靠
 * fps=0 判断，会把健康的静止壁纸显示成待机态。
 *
 * 遮挡态扩展（V5）：`occluded` = 遮挡暂停中（画面停在最后一帧，宿主撤载荷
 * 即恢复）；`throttled` = 遮挡降帧中（帧率上限被压低）。宿主看门狗靠这两个
 * 字段把「主动降载」与「故障停帧」区分开（评估报告 R6）。
 */
export function frameStats(rt: Runtime): {
  fps: number;
  running: boolean;
  idle: boolean;
  occluded?: boolean;
  throttled?: boolean;
  firstFrameMs?: number;
  gpuMs?: number | null;
  glResources?: number;
} {
  const occ = rt.occlusion;
  const throttled = !!occ && occ.band !== "run";
  const diagExtra = {
    ...(rt.firstFrameMs !== undefined ? { firstFrameMs: rt.firstFrameMs } : {}),
    ...(rt.gpuMs !== undefined ? { gpuMs: rt.gpuMs } : {}),
    glResources: rt.renderer?.glStats?.()?.total ?? rt.glResourcesAfterDispose ?? 0,
  };
  // 遮挡暂停优先上报：循环确实停着（running=false），但 occluded=true 表明
  // 这是主动降载而非故障 —— 宿主看门狗据此免报假警。
  if (occ && occ.band === "pause") {
    return { fps: 0, running: false, idle: false, occluded: true, throttled: false, ...diagExtra };
  }
  if (!rt.frameMeter.last || rt.paused) {
    return { fps: 0, running: false, idle: false, occluded: false, throttled, ...diagExtra };
  }
  const now = performance.now();
  // 静止位带心跳：按需渲染期间循环每帧刷新它，所以「活着但不出帧」是有时效的。
  // 循环一旦死掉（渲染出错熔断 / 释放），心跳过期，这里自动落回「没在跑」——
  // 不需要在每条退出路径上手动清位（漏一处就会把挂掉的壁纸报成健康）。
  const idle = !!rt.renderIdleAt && now - rt.renderIdleAt < Math.max(FPS_WINDOW_MS, 400);
  if (now - rt.frameMeter.last > Math.max(FPS_WINDOW_MS, 400)) {
    // 静止待命期间本就没有帧提交，不能因此判成没在跑；fps 如实为 0
    return { fps: 0, running: idle, idle, occluded: false, throttled, ...diagExtra };
  }
  return { fps: rt.frameMeter.fps, running: true, idle, occluded: false, throttled, ...diagExtra };
}

// ---- 遮挡感知降载（V5）：推送管线（setOcclusion 的实现层，api/mount 转发到这里）----

/** 遮挡矩形的参考坐标系 = 挂载元素的 CSS 尺寸（web 壁纸是容器，其余是画布） */
function occlusionCanvasSize(rt: Runtime): { w: number; h: number } {
  const el = rt.cfg.canvas;
  const w = el?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 0) || 0;
  const h = el?.clientHeight || (typeof window !== "undefined" ? window.innerHeight : 0) || 0;
  return { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) };
}

/** 分档配置取值（undefined = 未配置 → 默认档；false 已在入口挡掉） */
export const occlusionCfgOf = (rt: Runtime): OcclusionBandConfig => {
  const c = rt.occlusionCfg;
  return c === undefined || c === false ? DEFAULT_OCCLUSION_CONFIG : c;
};

/** 遮挡暂停中（独立函数防属性链窄化误报；渲染循环各早退点统一用它） */
export const occlPaused = (rt: Runtime): boolean =>
  rt.occlusion !== undefined && rt.occlusion.band === "pause";

/** 清空遮挡态并解除遮挡暂停（payload null / fail-open 的公共出口） */
function clearOcclusion(rt: Runtime): void {
  stopOcclusionTimer(rt);
  const prev = rt.occlusion;
  rt.occlusion = undefined;
  if (prev?.band === "pause") rt.sceneCtl?.setOccluded?.(false);
  // 恢复全量帧率：web shim 没有循环可逐帧读档位，必须显式推回 run
  //（scene/media 的渲染循环见遮挡态为空，自然回 base fps）。
  if (prev) rt.sceneCtl?.setOcclusionBand?.("run");
}

/**
 * fail-open 心跳：只在遮挡态存在期间跑（1s 一拍，调 tickOcclusion）。
 *
 * 为什么不能用渲染循环兜底：视频壁纸（DOM 直显）与网页壁纸没有库侧 rAF
 * 循环，宿主失联后没人调 tickOcclusion，壁纸会冻在暂停态 —— 定时器对所有
 * 壁纸类型统一兜底；scene/media 的渲染循环另有逐帧 tick（响应更快），双跑
 * 无害（tickOcclusion 幂等）。
 */
function ensureOcclusionTimer(rt: Runtime): void {
  if (rt.occlusionTick !== undefined) return;
  const start = setInterval(() => {
    tickOcclusion(rt, performance.now());
  }, 1000) as unknown as number;
  // Node（verify 脚本）下 unref 掉：定时器不能把进程挂住不退出；浏览器无此方法
  (start as unknown as { unref?: () => void }).unref?.();
  rt.occlusionTick = start;
}

function stopOcclusionTimer(rt: Runtime): void {
  if (rt.occlusionTick === undefined) return;
  clearInterval(rt.occlusionTick);
  rt.occlusionTick = undefined;
}

/**
 * 把当前遮挡档位施加到媒体（有库侧渲染循环的路径逐帧读档位；推送服务 web shim）。
 *
 * **幂等，且每次推送都复述一遍** —— 不只是跨界那一刻。原先这里有
 * `if (prevBand === band) return;`：宿主按契约 ≤2s 心跳重推同一档时直接早退，
 * 于是「用户 `resume()` 在遮挡期间把暂停掀了」这件事永远没人纠正 ——
 * scene 路径有 kickLoop / renderLoop 的 `occlPaused` 闸门兜着，web 与 media
 * 没有（`web.ts` 的 `resume()` 会直接下发 setPaused(false)、`media.ts` 的
 * `resume()` 会 player.resume()），错过那一刻就**永久**停在「以为在暂停、
 * 实则在满帧跑」，而 frameStats 仍报 occluded:true，宿主看门狗看不出异常。
 * 复述把三条路径收敛成同一语义。
 *
 * 幂等性由各实现保证，重复调用无副作用：scene / media 的 `setOccluded(true)`
 * 在 `pauseStarted ≠ 0` 时只记账、不重复捕获媒体；web 的 setPaused 重复下发无害；
 * `setOcclusionBand` 只是重算一次 fps 再下发。
 */
function applyOcclusionState(rt: Runtime, prevBand: OcclusionBand, band: OcclusionBand): void {
  if (band === "pause") rt.sceneCtl?.setOccluded?.(true);
  else if (prevBand === "pause") rt.sceneCtl?.setOccluded?.(false);
  // web 无库侧渲染循环，shim 侧 fps 全靠推送（scene/media 循环自己逐帧收敛，
  // 实现里可以不接）。顺序在 setOccluded 之后：pause→X 先恢复再按新档限帧。
  rt.sceneCtl?.setOcclusionBand?.(band);
}

/**
 * 处理一次遮挡推送（公共 API `setOcclusion` 的实现；null = 清除/恢复全量）。
 *
 * 流水线：归一化（钳到画布、滤非法）→ 决策层 ratio（宿主值优先，缺省用
 * 消费层分解的精确可见比例 —— 网格只作对照读数）+ 消费层矩形（精确分解 +
 * 保守合并）→ 滞回分档 → 跨界时停/启媒体。
 * epoch 变化或 gen 回退视为宿主重启：档位状态机整体重置（防新会话的载荷被
 * 当乱序丢弃，评估报告 §2.5 契约）。
 */
export function pushOcclusion(rt: Runtime, payload: OcclusionPayload | null): void {
  if (rt.occlusionCfg === false) return; // MountOptions.occlusion: false 显式关闭
  if (!payload || !Array.isArray(payload.occluders)) {
    clearOcclusion(rt);
    return;
  }
  const now = performance.now();
  const prev = rt.occlusion;
  const epoch = payload.epoch;
  const gen = Number(payload.gen);
  // 宿主重启检测：epoch 更换，或 gen 比上一个会话还小
  const restarted =
    !!prev && ((epoch !== undefined && prev.epoch !== undefined && epoch !== prev.epoch)
      || (Number.isFinite(gen) && gen < prev.gen));
  const canvas = occlusionCanvasSize(rt);
  const occluders = normalizeOccluders(canvas, payload.occluders);
  const frame = computeOcclusionFrame(canvas, occluders, payload.ratio);
  const { state, band } = nextBand(restarted ? null : prev?.bandState ?? null, frame.ratio, now, occlusionCfgOf(rt));
  rt.occlusion = {
    occluders,
    ratio: frame.ratio,
    gridCoverage: frame.gridCoverage,
    rects: frame.rects,
    band,
    bandState: state,
    receivedAt: now,
    canvasW: canvas.w,
    canvasH: canvas.h,
    epoch,
    gen: Number.isFinite(gen) ? gen : prev?.gen ?? 0,
  };
  ensureOcclusionTimer(rt);
  applyOcclusionState(rt, prev?.band ?? "run", band);
}

/**
 * 渲染循环每帧调用的遮挡维护（两件事，都很便宜）：
 *   1. fail-open：超过 OCCLUSION_STALE_MS 没收到新推送 → 视为宿主失联，
 *      清空遮挡态并恢复全量（宿主崩溃不能把壁纸冻在暂停态）；
 *   2. 画布 resize 后按原遮挡矩形重算（宿主随后会带新坐标重推，这只是过渡）。
 */
export function tickOcclusion(rt: Runtime, now: number): void {
  const occ = rt.occlusion;
  if (!occ) return;
  if (isOcclusionStale(occ.receivedAt, now)) {
    clearOcclusion(rt);
    return;
  }
  const canvas = occlusionCanvasSize(rt);
  if (canvas.w === occ.canvasW && canvas.h === occ.canvasH) return;
  const frame = computeOcclusionFrame(canvas, occ.occluders, undefined);
  const { state, band } = nextBand(occ.bandState, frame.ratio, now, occlusionCfgOf(rt));
  rt.occlusion = {
    ...occ,
    ratio: frame.ratio,
    gridCoverage: frame.gridCoverage,
    rects: frame.rects,
    band,
    bandState: state,
    canvasW: canvas.w,
    canvasH: canvas.h,
  };
  applyOcclusionState(rt, occ.band, band);
}

/**
 * 帧率上限调度器（相位累加 / accumulation 模式）。
 *
 * 旧实现是「死重闸门」：
 *   if (now - lastRender >= 1000 / fps) { lastRender = now; render(); }
 * 在 60fps 上限下有两个系统性缺陷，导致实测跑不满 60：
 *  1. 浮点量化 + vsync 抖动：60Hz 屏 rAF 间隔偶尔 16.664ms < 闸门 16.6667ms，
 *     该帧被误丢，要再等一个 vsync（33.3ms）才放行 —— 实测周期性掉到
 *     58~30fps，且帧距在 16.6 / 33.3ms 间抖（画面一顿一顿）。
 *  2. 高刷屏（120/144Hz）闸门与刷新节拍不对齐：144Hz、cap 60 时每 2.4 个
 *     vsync 才该放一帧，取整后约每 2~3 个 vsync 放一帧，长期均值只有 ~48fps。
 *
 * 做法：维护一条理想节拍栅格 nextAt（每放行一帧 += interval）。每个 rAF 只问
 * 「是否已越过下一节拍」，越过即放行。栅格不随实际出帧时刻漂移，所以长期平均
 * 帧率恒等于上限，且放行的 vsync 在栅格上均匀分布（120Hz cap60 严格隔帧，
 * 144Hz cap60 按 2,3,2,3… 分布，均值精确 60）。节拍严重落后（切后台回来 /
 * 掉帧）时重锚到当前时刻，不一次性补历史帧。
 */
export class FrameGate {
  /** 亚毫秒容差：吸收浮点量化与 vsync 抖动，避免「差零点零几毫秒」误丢帧 */
  private static EPS_MS = 0.5;
  private interval = 0;
  private nextAt = 0;
  private armed = false;

  constructor(fps: number) {
    this.interval = FrameGate.intervalFor(fps);
  }

  private static intervalFor(fps: number): number {
    const n = Number(fps);
    // 0 / 非法：不限帧（interval 0 → 每个 rAF 都放行）
    return n > 0 && isFinite(n) ? 1000 / n : 0;
  }

  /** 运行中热改上限（工具条 fps 滑条）；保留节拍相位平滑收敛。 */
  setFps(fps: number) {
    this.interval = FrameGate.intervalFor(fps);
  }

  /** 本个 rAF（传入其 DOMHighResTimeStamp）是否应当提交一帧。 */
  shouldRender(now: number): boolean {
    const interval = this.interval;
    if (interval <= 0) return true; // 不限帧
    if (!this.armed) {
      this.armed = true;
      this.nextAt = now; // 首个 rAF 立即放行，并以此为相位原点铺节拍
      return true;
    }
    if (now + FrameGate.EPS_MS < this.nextAt) return false;
    this.nextAt += interval;
    // 落后超过一整帧（卡顿 / 切后台返回）：重锚到当前时刻之后，不追补历史帧，
    // 否则会连环放行造成一次瞬时冲刺。
    if (this.nextAt < now - interval) this.nextAt = now + interval;
    return true;
  }

  /** 暂停后恢复时调用：清空相位，恢复后首帧立即出、再重新铺节拍。 */
  reset() {
    this.armed = false;
    this.nextAt = 0;
  }
}


/** 渲染器诊断上报。**级别由上报方声明**（第 4 参，三档语义见 api/types.ts 的
 *  DiagnosticLevel）：本仓库自己的调用点逐处给级别，纯文本判据只兜外部透传文案。
 *  两条通道带同一个级别 —— 库化桥接的 onDiagnostic（公共 API 的回调面）与旧的
 *  /diag img 通道（宿主日志；经内容服务器，用 <img> 免 CORS）；后者的 query 里
 *  也带 lvl=，嵌入方不必再对文案做关键字匹配（issue #13）。 */
export function reportDiag(rt: Runtime, cfg: WallpaperConfig, msg: string, level: DiagnosticLevel) {
  const lvl = diagLevelOf(msg, level);
  try {
    rt.onDiagnostic?.(msg, lvl);
  } catch {
    /* 回调抛错不打断渲染 */
  }
  try {
    // mediaBase 常是相对路径（/media/dev）——new URL 相对串无 base 会抛，诊断通道
    // 从此静默断线（渲染端告警全部丢失）。必须挂 location.href 作 base。
    const origin = cfg.mediaBase ? new URL(cfg.mediaBase, window.location.href).origin : "";
    if (origin) {
      const img = new Image();
      img.src = diagUrl(origin, cfg.src, msg, lvl);
    }
  } catch {
    /* 忽略 */
  }
}

// cover 居中裁切：竖屏壁纸在 16:9 窗口上上下被切掉。鼠标靠近屏幕顶/底时把
// 可见窗口滑向对应端（align 0=顶/左，1=底/右），裁切模式下也能扫完整张图。
// 横屏壁纸在瘦窗口上同理走左右。离开热区或离开窗口回到居中。
// 不拦截点击，不影响壁纸脚本指针。无溢出时 (proj-view)*align=0，平移是空操作。
// 库化改造：监听与状态归实例（rt.coverAlign / rt.disposers）。只有全屏运行时
// 注册 window 级监听 —— 公共 API 实例画在页面局部，不该截获整页指针。
// 第 3 步会给公共实例接 canvas 级指针源。

const COVER_EDGE_PX = 96;
const COVER_LERP = 0.14;

// 逐轴窥视门控：内容包围盒没溢出 cover 视窗的轴不允许滑动（target 与当前值都钉回
// 居中，避免残留 target 在热区离开后继续拖动）。没有场景基准（媒体/网页壁纸）时
// 两轴都放行 = 既有行为。
function peekAxes(rt: Runtime): { x: boolean; y: boolean } {
  const cp = rt.coverPeek;
  if (!cp) return { x: true, y: true };
  const view = coverViewSize(cp.projW, cp.projH, window.innerWidth, window.innerHeight);
  if (!view) return { x: true, y: true };
  return coverPeekOverflow(cp.contentW, cp.contentH, view.viewW, view.viewH);
}

export function resetCoverAlign(rt: Runtime) {
  rt.coverAlign.x = rt.coverAlign.y = rt.coverAlign.tx = rt.coverAlign.ty = 0.5;
  applyCoverAlignToDom(rt);
}

function axisTarget(t: number, edge: number): number {
  if (t <= edge) return (0.5 * t) / edge;
  if (t >= 1 - edge) return 0.5 + (0.5 * (t - (1 - edge))) / edge;
  return 0.5;
}

function applyCoverAlignToDom(rt: Runtime) {
  const pos = `${(rt.coverAlign.x * 100).toFixed(2)}% ${(rt.coverAlign.y * 100).toFixed(2)}%`;
  const obj = rt.video ?? rt.img;
  if (obj && obj.isConnected) obj.style.objectPosition = pos;
}

export function advanceCoverAlign(rt: Runtime): { x: number; y: number } {
  if (normalizeFit(rt.cfg.fit) !== "cover") {
    rt.coverAlign.x = rt.coverAlign.y = rt.coverAlign.tx = rt.coverAlign.ty = 0.5;
    applyCoverAlignToDom(rt);
    return rt.coverAlign;
  }
  // 无溢出的轴钉回居中：热区残留下来的 target 不许继续拖动视窗
  const axes = peekAxes(rt);
  if (!axes.x) rt.coverAlign.tx = 0.5;
  if (!axes.y) rt.coverAlign.ty = 0.5;
  if (!axes.x) rt.coverAlign.x = 0.5;
  if (!axes.y) rt.coverAlign.y = 0.5;
  rt.coverAlign.x += (rt.coverAlign.tx - rt.coverAlign.x) * COVER_LERP;
  rt.coverAlign.y += (rt.coverAlign.ty - rt.coverAlign.y) * COVER_LERP;
  if (Math.abs(rt.coverAlign.x - rt.coverAlign.tx) < 0.001) rt.coverAlign.x = rt.coverAlign.tx;
  if (Math.abs(rt.coverAlign.y - rt.coverAlign.ty) < 0.001) rt.coverAlign.y = rt.coverAlign.ty;
  applyCoverAlignToDom(rt);
  return rt.coverAlign;
}

function ensurePeekTick(rt: Runtime) {
  if (rt.peekRaf !== undefined) return;
  rt.peekRaf = requestAnimationFrame(() => {
    rt.peekRaf = undefined;
    advanceCoverAlign(rt);
    if (Math.abs(rt.coverAlign.x - rt.coverAlign.tx) > 0.001 || Math.abs(rt.coverAlign.y - rt.coverAlign.ty) > 0.001) {
      ensurePeekTick(rt);
    }
  });
}

function onCoverPointer(rt: Runtime, clientX: number, clientY: number, inside: boolean) {
  if (!inside || normalizeFit(rt.cfg.fit) !== "cover") {
    rt.coverAlign.tx = 0.5;
    rt.coverAlign.ty = 0.5;
    ensurePeekTick(rt);
    return;
  }
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);
  const edgeX = Math.min(0.22, Math.max(0.1, COVER_EDGE_PX / w));
  const edgeY = Math.min(0.22, Math.max(0.1, COVER_EDGE_PX / h));
  // 逐轴门控：内容在该轴没被裁掉（1920911984 的旋转横条纵向只有 610）就不滑动，
  // 否则热区会把视窗滑出内容区（整屏空白）。
  const axes = peekAxes(rt);
  rt.coverAlign.tx = axes.x ? axisTarget(clientX / w, edgeX) : 0.5;
  rt.coverAlign.ty = axes.y ? axisTarget(clientY / h, edgeY) : 0.5;
  ensurePeekTick(rt);
}

function registerCoverPeek(rt: Runtime) {
  const move = (e: PointerEvent) => onCoverPointer(rt, e.clientX, e.clientY, true);
  const leave = () => onCoverPointer(rt, 0, 0, false);
  window.addEventListener("pointermove", move, { passive: true });
  window.addEventListener("pointerleave", leave, { passive: true });
  document.addEventListener("pointerleave", leave, { passive: true });
  rt.disposers.push(() => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerleave", leave);
    document.removeEventListener("pointerleave", leave);
  });
}

/**
 * 场景装配挂在 window 上的调试出口。它们是排障刚需（`__scene` / `__textures`
 * 是定位白块、缺层的主要手段），但**必须在拆场景时清掉**：`__textures` 持有
 * 每张贴图的 CPU 侧 RGBA 缓冲（512×512 的封面栅格等），`__scene` 持有全部已解析
 * 图层与模型。不清就等于每种壁纸类型各钉住一份上一次的完整场景图，
 * 直到下次同类挂载才被覆盖。
 */
const SCENE_DEBUG_GLOBALS = [
  "__scene", "__sceneLayers", "__textures", "__objScripts", "__textWidgets",
  "__mediaHooks", "__mediaControl", "__mediaStats", "__mediaSet", "__system",
  "__liveSystem", "__audioStats", "__audioMute", "__particleStats",
  "__particleToggle", "__pointerStats", "__compositeStats", "__compositeEnable",
  // [we-scene patch] 2026-10 补漏：这 6 个同样往 window 写（实测逐点核对过），
  // 原先不在表里 ⇒ 卸载后它们把场景图/沙箱/资源列表钉在宿主页上，
  // 要等下一次同类壁纸挂载才被覆盖。
  "__shared", "__effectScripts", "__memStats", "__scriptHostStats",
  "__animEventsFired", "__animEventLog", "__localAssets",
] as const;

/**
 * 探针当前的归属实例。多实例下「卸载 A」不能删掉 B 还在用的调试面 —— 原先
 * clearSceneDebugGlobals() 是无条件全局 delete，A 一卸载 B 的 __scene/__textures 就没了
 * （docs/ENGINE-REVIEW-2026-10.md §3.4）。
 *
 * 归属 = **最后一个写它的实例**：装配完成时登记，卸载时只有仍是自己名下才删。
 */
const probeOwner = new Map<string, Runtime>();

/** 装配完成时调用：这些键的值刚由本实例写入，归属改记到本实例名下。 */
export function ownSceneDebugGlobals(rt: Runtime) {
  for (const k of SCENE_DEBUG_GLOBALS) probeOwner.set(k, rt);
}

function clearSceneDebugGlobals(rt: Runtime) {
  const w = window as unknown as Record<string, unknown>;
  for (const k of SCENE_DEBUG_GLOBALS) {
    if (probeOwner.get(k) !== rt) continue; // 已被别的实例接管：不删（删了就是删别人的）
    probeOwner.delete(k);
    if (k in w) delete w[k];
  }
}


/**
 * 把画布 backing store 对齐当前**显示尺寸**（canvas 的 CSS 尺寸；全屏 canvas
 * 即窗口尺寸）。尺寸变了返回 true。cover/contain 的可见窗口按 backing store 算，
 * 挂载后窗口一变（测试台切 16:9/21:9/32:9、显示器休眠唤醒）或嵌入页面后
 * 容器改尺寸，若不改这里，相机仍按旧宽高比裁切，再被 CSS 拉伸 —— 画面变形。
 */
export function syncCanvasSize(rt: Runtime, canvas: HTMLCanvasElement, cfg?: WallpaperConfig): boolean {
  // [issue #42] 固定渲染档：renderSize 即最终物理像素，不量 CSS 尺寸、不乘 DPR。
  // 判断仍在**每帧**的本函数内（verify-arch 守卫要求调用点每帧执行）：运行时
  // setRenderSize / updateOptions 切档在下一帧就地收敛 —— 改 canvas.width/height
  // 只清 drawing buffer 不丢 context，无需 setRenderDpr 那套换 canvas 的重挂。
  const fixed = normalizeRenderSize(cfg?.renderSize ?? rt.cfg?.renderSize);
  if (fixed) {
    if (canvas.width === fixed.width && canvas.height === fixed.height) return false;
    canvas.width = fixed.width;
    canvas.height = fixed.height;
    return true;
  }
  const dpr = effectiveDpr(rt, cfg);
  const w = Math.max(1, Math.round((canvas.clientWidth || window.innerWidth || 1) * dpr));
  const h = Math.max(1, Math.round((canvas.clientHeight || window.innerHeight || 1) * dpr));
  if (canvas.width === w && canvas.height === h) return false;
  canvas.width = w;
  canvas.height = h;
  return true;
}

export { RESOURCE_REF_DPR, resourceScaleFor, resourceScaleForNormal } from "./resource-scale";
