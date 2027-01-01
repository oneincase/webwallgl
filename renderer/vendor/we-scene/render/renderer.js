import { mat4Identity, mat4Multiply, mat4Transpose, mat4Ortho, mat4Translate, mat4Scale, mat4TransformPoint, buildCamera, buildLayerPerspectiveVP, resolveParallaxFormula, letterboxBands } from './math.js'
// WebGL2 pass 管线：copy → 效果链（FBO 乒乓）→ 合成。层 FBO 正立（v-down）。
// 从子模块 re-export 纯函数与常量，保持 renderer.js 单一入口。
import {
  COLOR_BLEND_GL, BLEND_PREP, COMPOSITE_BLEND_FRAG, COPY_VERT, COPY_FRAG, COPY_LIT_VERT, COPY_LIT_FRAG,
  COMPOSITE_FRAG, BACKDROP_FRAG, FXAA_FRAG, BLOOM_LIGHTMAP_VERT, BLOOM_LIGHTMAP_FRAG, BLOOM_BLUR_VERT,
  BLOOM_BLUR_FRAG, BLOOM_APPLY_FRAG, TONEMAP_FRAG, layerQuadVerts, passQuadVerts, passQuadVertsYUp,
  localQuadVerts, localQuadVertsYup, ALIGN,
} from './renderer-glsl.js'
import { linkProgram, parseVec3Local, makeTexture, makeTextureMip, makeCompressedTextureMip, compressedFormatFor, makeR8TextureMip } from './gl-util.js'
import { createGlRegistry } from './gl-registry.js'
import {
  chainAlphaMeaningful, layerWantsPreserveBackdrop, layerWantsComposeBackdrop, collectGroupDescendantIds,
  colorBlendPlan, layerCompositeBlendMode, effectPassNeedsClear, needsShaderBlend, applyColorBlendCPU,
  effectFboSize, clampCompositeFboSize, bloomPostParams, layerColorAmbient, createFboSystem,
} from './renderer-fbo.js'
import {
  lightWorldPosition, lightColorIntensity, lightRadiusOf, lightExponentOf, MAX_SCENE_LIGHTS,
  lightModelForShader, lightLaneForModel, litBaseLocalToWorld, collectSceneLights, createLightController,
} from './renderer-lights.js'
import {
  cameraShakeOffset, daytimeFraction, puppetAnimMargin, layerCullBoundsOf, layerBoundsOutsideRoi,
  createCameraTransformController,
} from './renderer-camera.js'
import { loadFsrModules, createFsrController } from './renderer-fsr.js'
import {
  xrayUvScale, XRAY_IDLE_LAYER_UV, xrayShouldParkPointer, rewriteXrayFragScale, indexMatMetaLower,
  parseSamplerPaintDefaultColor, lookupMatMeta, effectComboKey, createMaterialRuntime,
} from './renderer-materials.js'
import { compositeSourceQuadSize, compositeSourcePlacement, createMeshDrawer } from './renderer-mesh.js'
import {
  SHADOW_QUALITY, SHADOW_TYPE, SHADOW_TEX_UNIT, SHADOW_ATLAS_SIZE, SHADOW_PCF_OFFSETS, POINT_CUBE_FACES,
  normalizeShadowQuality, lightForwardVector, computePointShadowFace, projectPointShadowJS, isShadowCasterLayer,
  buildDirectionalLightVP, buildSpotLightVP, buildPointFaceVPs, allocateShadowSlots, createShadowSystem,
} from './renderer-shadows.js'

export {
  chainAlphaMeaningful, layerWantsPreserveBackdrop, layerWantsComposeBackdrop, collectGroupDescendantIds,
  colorBlendPlan, layerCompositeBlendMode, effectPassNeedsClear, needsShaderBlend, applyColorBlendCPU,
  effectFboSize, clampCompositeFboSize, bloomPostParams, layerColorAmbient,
  lightWorldPosition, lightColorIntensity, lightRadiusOf, lightExponentOf, MAX_SCENE_LIGHTS,
  lightModelForShader, lightLaneForModel, litBaseLocalToWorld, collectSceneLights,
  puppetAnimMargin, layerCullBoundsOf, layerBoundsOutsideRoi,
  xrayUvScale, XRAY_IDLE_LAYER_UV, xrayShouldParkPointer, rewriteXrayFragScale, indexMatMetaLower,
  parseSamplerPaintDefaultColor, lookupMatMeta, compositeSourceQuadSize, compositeSourcePlacement,
  SHADOW_QUALITY, SHADOW_TYPE, SHADOW_TEX_UNIT, SHADOW_ATLAS_SIZE, SHADOW_PCF_OFFSETS, POINT_CUBE_FACES,
  normalizeShadowQuality, lightForwardVector, computePointShadowFace, projectPointShadowJS, isShadowCasterLayer,
  buildDirectionalLightVP, buildSpotLightVP, buildPointFaceVPs, allocateShadowSlots,
}

export function createRenderer(canvas, opts = {}) {
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, antialias: false, alpha: false, preserveDrawingBuffer: true })
  if (!gl) throw new Error('当前浏览器不支持 WebGL2')
  // [we-scene patch] 浮点颜色附件（HDR RGBA16F 场景目标、流体 r16f/rg16f）。
  // 桌面 ANGLE 一般默认可渲染到半浮点，显式请求 color_buffer_float 兜底；
  // 移动端只支持 half_float 扩展时由浏览器自行决定，缺失则 HDR 回退风险在 ensureHdrTarget。
  gl.getExtension('EXT_color_buffer_float')
  gl.getExtension('EXT_color_buffer_half_float')
  gl.getExtension('OES_texture_float_linear')
  // [we-scene patch] GPU 资源登记表（docs/ENGINE-REVIEW-2026-10.md §3.1）：创建点登记、
  // 正常释放路径销账、dispose 全量兜底。设计取舍与「为什么不 Proxy 包装 gl」见 gl-registry.js 头注。
  const glReg = createGlRegistry(gl)
  // [P1-3] 并行编译扩展：getEffectProgram 的链接在可用时走 linkProgramParallel —— 提交
  // 即返回，驱动后台编译与下一个 shader 的 hlsl2glsl 转译/装配重叠。失败路径与同步
  // linkProgram 逐字等价（glsl-repair 修复重链同一程序 / 删对象+抛同款错误）。
  // 内置 10 程序保持同步：它们是一次性的系统级缓存（Metal 冷只在本机首跑付一次），
  // 且首帧渲染入口就依赖它们，异步化会牵动所有绘制路径。
  const khrAsync = gl.getExtension('KHR_parallel_shader_compile') || null
  const shaderResolver = opts.shaderResolver || (async () => null)
  const diag = opts.diag || (() => {})
  // [we-scene patch] WebGL 上下文丢失（docs/ENGINE-REVIEW-2026-10.md §3.2）。
  //
  // 实测（真 GPU / ANGLE Metal）：丢失后画面**静默冻结** —— 相隔 1.5s 的两张截图逐字节
  // 相同，而 rAF 照跑、fps 照计、console 与 /diag 全空。这与 resolveMsaa 那段注释记录过的
  // MSAA blit 静默失败**症状完全一致**，没有任何信号能把两者区分开。
  //
  // 更硬的一条是规范级的：丢失事件无人 preventDefault() 时上下文**不可恢复** ——
  // 实测随后调 restoreContext() 画面依旧冻结、webglcontextrestored 一次都不触发。
  //
  // 所以这里只做三件必须的事，**不**重建 GL 资源（那需要独立里程碑）：
  //   1. preventDefault() —— 让浏览器保留恢复的可能（不调就永远恢复不了）；
  //   2. 标记 + 一次性诊断 —— 把「静默」变成宿主看得见的事件；
  //   3. 对外暴露 contextLost() —— 恢复/重挂载的决定权交给宿主（装配层接到 onError）。
  let contextLost = false
  let lostDiagDone = false
  let restoredDiagDone = false
  const onContextLost = (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault()
    contextLost = true
    if (!lostDiagDone) {
      lostDiagDone = true
      diag('上下文丢失：画面已冻结且不会再更新（rAF 仍在跑、fps 仍照计）—— 已 preventDefault 保留恢复可能，宿主应重挂载')
    }
  }
  const onContextRestored = () => {
    // 浏览器把上下文还回来了，但引擎缓存里的 program/FBO/纹理句柄全部失效 ——
    // 不重建就等于继续冻结，如实上报，由宿主决定重挂载。
    if (!restoredDiagDone) {
      restoredDiagDone = true
      diag('上下文丢失：浏览器已恢复上下文，但引擎不重建 GL 资源（句柄已失效）—— 宿主应重挂载')
    }
  }
  if (canvas && typeof canvas.addEventListener === 'function') {
    canvas.addEventListener('webglcontextlost', onContextLost)
    canvas.addEventListener('webglcontextrestored', onContextRestored)
  }
  // [we-scene patch] 视频帧中转离屏 canvas（video→GL 直传在部分 WebView 受限，用 drawImage 中转更稳）
  const videoCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null
  if (videoCanvas) {
    videoCanvas.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0'
  }
  let videoCanvasReported = false
  // [we-scene patch 2026-09-27] 上传源策略：**优先直传视频元素**。
  // WKWebView 实测（同一场景 / 3024 宽画布 / 30fps 上限）：
  //   离屏 canvas 中转 → 每帧把位图**同步**取回本进程（RemoteNativeImageProxy::
  //     platformImage），3024 宽上传堵主线程 40~80ms，视频得压到 0.35 才勉强 24~30fps；
  //   直传视频元素 → 同样满分辨率（3024×1701）30fps 满帧，主线程最长停顿 11~12ms。
  // 即当年那句「video→GL 直传在部分 WebView 受限」加的中转，在 macOS 上正是病根：
  // WebKit 能给视频元素走加速面，canvas 每次都要跨进程取像素。
  // 直传失败一次就永久回退中转（保留旧行为兜底）。
  let videoDirectChecked = false
  let videoDirectFailed = false
  // [we-scene patch] 上次上报的视频纹理上传尺寸（"WxH"）。上限随渲染目标变化，
  // 变了就重报一次，便于确认清晰度设置是否真的生效。
  let videoTexReportedSize = ''
  // [we-scene patch] 视频纹理上传的尺寸兜底上限（见 renderLayer 的视频纹理分支）。
  // HARD_CAP：即使硬件 MAX_TEXTURE_SIZE 和渲染目标都更大，也不超过这个值 ——
  //   4K 逐帧 texImage2D 在部分驱动上会掉帧，3840 是"够用且还扛得住"的档。
  // MIN_CAP：渲染目标尺寸在首帧前可能是 0/1，别据此把纹理压成一条线。
  const VIDEO_TEX_HARD_CAP = 3840
  const VIDEO_TEX_MIN_CAP = 1024
  // [we-scene patch 2026-09-26] 视频纹理上传的两个新约束。原因（实测，3510729512）：
  // WKWebView 下 WebGL 在 GPU 进程、页面在 WebContent 进程，**逐帧 `texImage2D(DOM 源)`
  // 要把像素同步取回本进程**（`RemoteNativeImageProxy::platformImage` → 同步 IPC），
  // 代价随该帧像素数线性走：上传 2570×1446 时主线程每帧堵 ~40ms（16fps / 上限 30），
  // 压到 1280×720 回到 29fps，完全不传 30fps。Chromium 无此代价（同页面满帧）。
  //   ① 图层足迹封顶（免费）：只需要 ≥ 该层在屏幕上占的设备像素，多传的采样阶段就扔掉。
  //   ② 上传倍率（取舍，只降不升）：宿主帧率守门把后处理降到底后，从这里继续下坡。
  //      `setVideoTexScale(0.5)` 即半幅上传 —— 全屏视频层唯一的减压手段。
  let videoTexScale = 1
  let videoUploadsPerSec = 0
  /** 近 1 秒内的上传次数窗口（守门用它判断「这个场景到底在不在传视频」） */
  let videoUploadCount = 0
  let videoUploadWindowAt = 0
  /** 单次上传的耗时（EMA，含同步取像素的等待；诊断出口用） */
  let videoUploadCostMs = 0
  /** 自适应下限：压到这个尺寸以下就没意义了（比首帧兜底 VIDEO_TEX_MIN_CAP 更低） */
  const VIDEO_TEX_ADAPTIVE_MIN = 640
  // 场景声明的正交视口（每帧在 renderScene 刷新）——图层足迹要用它把世界尺寸折成设备像素。
  // 透视场景保持 null：那里世界单位与像素的换算不是常数，不做足迹封顶（与 S4 同纪律）。
  let sceneOrtho = null
  /**
   * [we-scene patch 2026-09-26] 视频层的设备像素足迹（口径与宿主 [S4] 图层足迹表一致：
   * 正交投影下 devicePx = 世界尺寸 × 画布设备像素 / 视口世界尺寸，旋转取 AABB，
   * 有尺寸/缩放动画的层放宽 1.4）。
   *
   * 为什么视频纹理需要它：视频是**逐帧**上传的，多传的像素每帧都要付一次
   * （WKWebView 下还要同步跨进程取一回），不像图片只在装载时付一次。层没写 size
   * 时返回 0 = 算不出，调用方保持原上限（宁可多传，不擅自压糊）。
   */
  function videoLayerFootprintPx(layer, width, height) {
    if (!sceneOrtho) return 0
    const sz = (layer && layer.size) || null
    const sc = (layer && layer.scale) || [1, 1, 1]
    const w = Math.abs(Number(sz && sz[0]) || 0) * Math.abs(Number(sc[0]) || 1)
    const h = Math.abs(Number(sz && sz[1]) || 0) * Math.abs(Number(sc[1]) || 1)
    if (!(w > 0) || !(h > 0)) return 0
    const angles = (layer && layer.angles) || [0, 0, 0]
    const ang = Number(angles[2]) || 0
    const c = Math.abs(Math.cos(ang))
    const s = Math.abs(Math.sin(ang))
    const bw = w * c + h * s
    const bh = w * s + h * c
    const pxX = (width || 0) / Math.max(1, sceneOrtho.w)
    const pxY = (height || 0) / Math.max(1, sceneOrtho.h)
    const animLayers = layer && layer.animationlayers
    const animated = !!((layer && (layer.sizeAnimation || layer.scaleAnimation)) || (animLayers && animLayers.length))
    const safety = 1.15 * (animated ? 1.4 : 1)
    return Math.max(bw * pxX, bh * pxY) * safety
  }
  // FBO 分辨率限幅系数：0 = 关闭（全质量）；>0 时效果链 FBO 上限 = 屏幕占比 × 系数
  let fboCapFactor = opts.fboCapFactor === undefined ? 0 : opts.fboCapFactor
  // [we-scene patch] 性能设置（对标 WE 客户端：抗锯齿 / 后处理开关）。
  // aaMode：'off'（默认=现状）| 'fxaa'（帧末 FXAA pass）| 'msaa2' | 'msaa4'
  // （多重采样 FBO + blit resolve）。单选不叠加：MSAA 与 FXAA 是互斥路径。
  let aaMode = 'off'
  // effectsEnabled=false：图层效果链直通（renderLayer 落入既有的「无效果直接
  // 合成」路径）、整屏后期层（isPostProcess）整层跳过、内置 Bloom 关闭。
  let effectsEnabled = true
  // [we-scene patch] MSAA 离屏目标。架构上全帧都画「最终目标」（默认帧缓冲），
  // MSAA 开启时把它换成多重采样 renderbuffer FBO，帧末 blit resolve 回画布。
  // 结构：{ fbo, rbo, width, height, samples }；null = 未建/关闭。
  let hdrActive = false
  let hdrDiagDone = false
  let frameClearColor = [0, 0, 0, 1]
  let frameLayers = []
  let particleAdvanceFn = null
  // [we-scene patch] 粒子按图层渲染回调：fn(layerId, cam, viewProj, w, h)
  // 在 renderScene 的图层迭代中遇到 particle 层时调用，把粒子渲染到正确的 z 序位置。
  let particleRenderByLayer = null
  // [we-scene patch] 音频频谱源：宿主每帧 update 后由 bindSystemUniforms 把快照喂给
  // 效果 shader 的 g_AudioSpectrum*Left/Right uniform 数组（WE 保留 uniform 名，实测
  // 135/45/49 个效果 shader 在用）。provider 为纯取值函数（读当前快照，不推进状态）。
  let audioSnapshot = null
  const AUDIO_SPECTRUM_UNIFORMS = [
    ['g_AudioSpectrum16Left', 'left16'], ['g_AudioSpectrum16Right', 'right16'],
    ['g_AudioSpectrum32Left', 'left32'], ['g_AudioSpectrum32Right', 'right32'],
    ['g_AudioSpectrum64Left', 'left64'], ['g_AudioSpectrum64Right', 'right64'],
  ]
  function setAudioProvider(snapshotProvider) {
    audioSnapshot = snapshotProvider || null
  }
  // [we-scene patch] 效果常量脚本的运行时依赖，由宿主注入（见 setConstantScriptRuntime）。
  // 不在本文件直接 import text.js：renderer.js 是纯渲染层，text.js 带字体/画布依赖，
  // 硬引入会让离线校验脚本（无 DOM）连渲染器都加载不起来。
  const oneShotDiag = new Set()
  // [we-scene patch] 容器效果画布的首帧诊断开关
  let containerDiagDone = false
  // [we-scene patch] 内置 Bloom 门控的一次性诊断（HDR 开关无效果时的定位入口）
  let bloomDiagDone = false
  // 稳态采样点（挂载后第 1/120/600 帧 → reportDiag，HDR 无效果/过曝定位入口；
  // 可用 opts.bloomDebugFrames = 0 关闭）

  const copyProg = glReg.program(linkProgram(gl, COPY_VERT, COPY_FRAG))
  // [we-scene patch] 材质 LIGHTING combo 的直射光变体（见 renderer-glsl.js 的
  // COPY_LIT_FRAG 注释）：只有 lightingEnabled 的层走它，其余层完全不变。
  const copyLitProg = glReg.program(linkProgram(gl, COPY_LIT_VERT, COPY_LIT_FRAG))
  const compProg = glReg.program(linkProgram(gl, COPY_VERT, COMPOSITE_FRAG))
  const backdropProg = glReg.program(linkProgram(gl, COPY_VERT, BACKDROP_FRAG))
  // [we-scene patch] 内置 Bloom 后期（general.bloom；HDR 开关绑在这里）。
  // 三段 program 见 renderer-glsl.js 的 BLOOM_* 注释，语义 = WE localeffects/Bloom。
  const bloomLightProg = glReg.program(linkProgram(gl, BLOOM_LIGHTMAP_VERT, BLOOM_LIGHTMAP_FRAG))
  const bloomBlurProg = glReg.program(linkProgram(gl, BLOOM_BLUR_VERT, BLOOM_BLUR_FRAG))
  const bloomApplyProg = glReg.program(linkProgram(gl, COPY_VERT, BLOOM_APPLY_FRAG))
  // [we-scene patch] 固定管线表达不了的 colorBlendMode（ColorBurn/Overlay/HSL 系…）
  // 走这条：回读背景当纹理，在 shader 里用 ApplyBlending 算完直接写。见 shaderBlendMode。
  const compBlendProg = glReg.program(linkProgram(gl, COPY_VERT, COMPOSITE_BLEND_FRAG))
  // [we-scene patch] FXAA 抗锯齿（aaMode='fxaa' 时帧末执行，见 renderScene 末尾）
  const fxaaProg = glReg.program(linkProgram(gl, COPY_VERT, FXAA_FRAG))
  // [we-scene patch] HDR 色调映射（general.hdr=true 时把 fp16 场景目标映射回 SDR 画布）
  const tonemapProg = glReg.program(linkProgram(gl, COPY_VERT, TONEMAP_FRAG))

  const vao = glReg.vertexArray(gl.createVertexArray())
  gl.bindVertexArray(vao)
  const vbuf = glReg.buffer(gl.createBuffer())
  gl.bindBuffer(gl.ARRAY_BUFFER, vbuf)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0)
  gl.enableVertexAttribArray(1)
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12)
  gl.bindVertexArray(null)

  const whiteTex = glReg.texture(makeTexture(gl, new Uint8Array([255, 255, 255, 255]), 1, 1))
  // 无纹理的非 solid 层（纯效果层/文字对象层）：WE 语义为空层内容透明（白会导致纯白方块）
  const transparentTex = glReg.texture(makeTexture(gl, new Uint8Array([0, 0, 0, 0]), 1, 1))

  // ---- 视差（cameraparallax + 对象 parallaxDepth）----
  // [we-scene patch] 指针不再由本文件自挂监听器，改由宿主注入的统一指针源提供
  // （render/pointer.js）。改动前这里 window.addEventListener('mousemove') 挂了
  // **永不移除**，每次重挂载（切壁纸/改属性）泄漏一个；且与 main.ts 的粒子监听器
  // 各用一套归一化约定（[-1,1] vs [0,1]），指针语义分裂在两处。
  // provider 是**函数**（宿主闭包），必须调用它取状态 —— 直接当对象读字段全是
  // undefined（与 setAudioProvider 同一个坑，见 bindSystemUniforms 注释）。
  let pointerProvider = null
  function setPointerProvider(fn) {
    pointerProvider = fn || null
  }
  function readPointer() {
    if (!pointerProvider) return null
    const p = typeof pointerProvider === 'function' ? pointerProvider() : pointerProvider
    return p && p.state ? p.state : p
  }
  // 视差公式路径：legacy（默认全库）/ mirage（白名单壁纸，见 math.js）。
  const parallaxFormula = resolveParallaxFormula(opts)
  // 平滑状态：legacy 用 [-1,1]（与旧 amount×viewW 合成一致）；mirage 用 [0,1]
  //（Mirage 对 m_parallaxMousePos 做 delay 平滑，mouse 世界向量由公式现算）。
  const parallaxState = parallaxFormula === 'mirage'
    ? { x: 0.5, y: 0.5, sx: 0.5, sy: 0.5 }
    : { x: 0, y: 0, sx: 0, sy: 0 }
  // [we-scene patch] 视差上下文（每帧 renderScene 更新；layerModelMatrix /
  // hittest / 粒子宿主共用 layerParallaxOffset）：
  //   mode='mirage' → mx/my/amount（cx/cy 只作诊断，**不再进公式**：静态项已按
  //                   用户实机复核移除，见 math.js mirageParallaxOffset 的层表）
  //   mode='legacy' → lx/ly（已封顶+取负的 parOff）
  const parallaxCtx = {
    mode: parallaxFormula,
    mx: 0, my: 0, amount: 0, cx: 0, cy: 0,
    lx: 0, ly: 0,
    active: false,
  }
  let lastParallaxTime = 0

  // [we-scene patch] perspective 图层相机眼点（渲染世界坐标，每帧 renderScene 更新；
  // 无透视层时为 null）。hit-test 拿它做射线-平面求交。
  let perspEye = null
  // _rt_FullFrameBuffer 懒捕获缓存（见 resolveTextureName 注释）：ffbStamp 每帧
  // renderScene 帧首递增，sceneCanvasW/H 是当前画布尺寸（captureBackdrop 的入参）。
  let ffbStamp = 0
  let ffbEntry = null
  let sceneCanvasW = 0
  let sceneCanvasH = 0
  // [we-scene patch] g_Frametime 用的帧间隔（秒）。每帧 renderScene 开头由场景时间
  // 差分得出，首帧退化为 1/60（不能给 0：cursorripple 的 timeAmt = dt/0.02 会归零）。
  let lastFrametime = 1 / 60
  let lastFrameTimeStamp = -1
  // [we-scene patch] camerafade 开场淡入时长（秒）。scene.json 无此参数，WE 用固定
  // 内置时长；1.0 是观感近似值，可由宿主覆盖。见 renderScene 末尾的幕布实现。
  const fadeDuration = typeof opts.fadeDuration === 'number' && opts.fadeDuration >= 0 ? opts.fadeDuration : 1.0
  const boolProp = (v, dflt) => {
    const raw = v !== null && typeof v === 'object' ? v.value : v
    if (raw === true || raw === 1) return true
    if (raw === false || raw === 0) return false
    return dflt
  }
  const numProp2 = (v, dflt) => {
    const raw = v !== null && typeof v === 'object' ? v.value : v
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : dflt
  }
  // camerafade 幕布**默认不播**：官方文档（docs.wallpaperengine.io，SceneScript
  // IScene）对 camerafade 的定义是 "Whether the camera will show the fade effect
  // when changing paths" —— 相机**切换路径时**的淡入，不是挂载时的开场淡入。旧实现
  // 按字段名把它当开场淡入，全库 127/128 个 camerafade:true 的场景加载完成后还要先
  // 黑 fadeDuration 秒（幕布时间基准是首帧起算的 time），观感就是「壁纸加载变慢」。
  // 现在只有宿主显式 fade:true 才接线；场景显式写 false 的仍不放（缺省按关处理），
  // 默认无开场动画的壁纸不再叠加全局开场动画。
  const fadeEnabled = (general) => opts.fade === true && boolProp(general.camerafade, false)
  // [we-scene patch 2026-09-27] camerashake 运动模型重写 —— 对齐另一份开源实现
  // （linux-wallpaperengine src/wallpaper/2d/camera/parallax.cpp
  // 的 camera_shake_update；8 方向表 × {0.8,1.0,0.45,0.6} 系数这种组合不可能凭空
  // 发明，按官方运行时行为逐项标定而来，Almamu 原版只是没实现、并非官方语义）。
  // 旧实现（两条正弦乘积，issue#3 标定）的两处偏差（3463520581 amp=0.5 rough=1.0
  // speed=0.64 实测对比）：
  //   1. roughness 语义反了：旧码把它当 [0,1] 的低/高频混合权重，rough=1 → 100%
  //      高频连续细碎晃；官方语义是 [0,2]，≤1 全是平静基准档（grow=0），只有 >1
  //      才按 (rough-1)² 把方向系数放大到 6~8 倍。库里 roughness=1.0 的场景
  //      （3789602510 / 3463520581）官方观感是基准慢摆，旧码却跑最抖档。
  //   2. 运动模型不同：官方是「8 方向节拍 + smoothstep 缓动 + 正弦旁弯」——
  //      每 (π/2)/(2·speed) 秒切一拍（奇数拍停在中心，速度过零），
  //      dir0→中心→dir1→中心… 的沉稳慢摆；正弦乘积则是连续往返。
  //      同参数仿真：旧码峰值速度 ~38px/s vs 对齐实现 ~19px/s（4K），旧码快一倍。
  // 幅度：amp·min(viewW,viewH)·0.01（amp=1 → ±1% 短边；16:9 下 ≈ ±0.56% 视宽，
  // 与 issue#3 的 ±0.5% 同量级，标定不回退）。返回值直接是世界像素 ——
  // 旧版返回归一化值再由调用点乘比例，两处拆写让 verify 与实现漂移过，收敛到一处。
  function setVal(uni, name, setter) {
    const u = uni.get(name)
    if (u && u.loc !== null) setter(u.loc, u.type, u.size)
  }
  const mat3Identity = () => new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1])

  // [we-scene patch] 「层局部像素、原点在层中心」的正交投影，供指针反投影用。
  // 见 g_ModelViewProjectionMatrixInverse 的绑定注释：只有反投影到这个空间，
  // xray 的开窗中心才落在指针处。按尺寸缓存，避免每帧每 pass 新建矩阵。
  // 老通道灯的派生数组（vec4 = color×intensity + radius；预乘 = rgb × radius²）。
  // 每次 bindSystemUniforms 重算：只有 4 盏灯 × 数个乘加，比缓存失效管理便宜。

  function bindSystemUniforms(uni, layer, time, projW, projH, mvp, modelM, viewProjM, resolutions, passProj, cam, effectScreenMVP) {
    setVal(uni, 'g_Time', (l) => gl.uniform1f(l, time))
    setVal(uni, 'g_Daytime', (l) => gl.uniform1f(l, daytimeFraction()))
    setVal(uni, 'g_ModelViewProjectionMatrix', (l) => gl.uniformMatrix4fv(l, false, mvp))
    setVal(uni, 'g_ModelMatrix', (l) => gl.uniformMatrix4fv(l, false, modelM))
    // [we-scene patch] g_EffectModelMatrix：PBR 头的 v_WorldPos 用它算世界坐标
    // （fluidsimulation combine LIGHTING=1 的 vert）。此前只有 g_EffectModelViewProjectionMatrix。
    setVal(uni, 'g_EffectModelMatrix', (l) => gl.uniformMatrix4fv(l, false, modelM))
    // [we-scene patch 2026-10-03] **g_EyePosition**（世界空间眼点，F33）此前从未绑定 ——
    // 它一直是 uniform 默认的 (0,0,0)，而 WE 的 3D 模型 shader 普遍拿它算视方向：
    //   `vec3 eyeDir = normalize(g_EyePosition - a_Position);`（technohex 的菲涅尔项
    //   直接拿它当 glow 强度、car 的 v_Var1 是 viewDir、grid 的 v_HalfDir 是半角向量）。
    // 影响面：全库 12 个 shader 文件 / 6 张壁纸，**全部是官方内置 3D 族**
    // （audiophile/fantasticcar 的 grid、demon_core core、dna_fragment dna、ricepod、
    // techno）—— 工坊作者不写它，与 F21–F28 同族：只在内置壁纸上暴露。
    // 实测 techno：`v_Dot = pow(dot(eyeDir, normal)*0.5+0.5, 4) * |dot| * 12`，眼点在原点时
    // 整片地板算出 0 → 六边形网格全黑（官方 preview 是青/黄发光的网格地面）。
    // 透视场景给世界眼点；2D 正交场景的 cam.eye 是编辑器视口快照（与未绑定时的
    // (0,0,0) 同为「无意义值」，但至少是确定值），这一族 uniform 只有 3D shader 消费。
    setVal(uni, 'g_EyePosition', (l) => {
      const e = (cam && cam.eye) || [0, 0, 0]
      gl.uniform3f(l, Number(e[0]) || 0, Number(e[1]) || 0, Number(e[2]) || 0)
    })
    // [we-scene patch 2026-10-03] **老通道点光**（F34）：官方 `generic.frag` 用
    // `g_LightsPosition[4]`（世界位置）+ `g_LightsColorRadius[4]`（rgb = color×intensity、
    // w = radius）驱动 `ComputeLightSpecular`；`light: "point"` 这类不带 `l` 前缀的灯
    // 正是这条通道（见 collectSceneLights / parse.js 的 lightLane 注释）。
    // 此前这两个 uniform 全仓没有绑定点 —— 材质路径下的场景点光等于不存在，
    // 模型只剩 albedo × 环境项（arsenal 的桌面/手枪没有明暗就是这个原因）。
    // `g_LightsColorPremultiplied` 是同一份数据的预乘版（rgb × radius²，genericimage2 用）。
    lightCtrl.refreshLegacyLightArrays()
    setVal(uni, 'g_LightsPosition', (l) => gl.uniform3fv(l, lightCtrl.getLegacyPositions()))
    setVal(uni, 'g_LightsColorRadius', (l) => gl.uniform4fv(l, lightCtrl.getLegacyColorRadius()))
    setVal(uni, 'g_LightsColorPremultiplied', (l) => gl.uniform3fv(l, lightCtrl.getLegacyPremultiplied()))
    setVal(uni, 'g_LightSkylightColor', (l) => {
      gl.uniform3f(l, sceneSkylight[0] || 0, sceneSkylight[1] || 0, sceneSkylight[2] || 0)
    })
    // [we-scene patch] g_LightAmbientColor：genericimage*/PBR shader 的
    // `ambient = g_LightAmbientColor * albedo`。genericimage* 层在 JS 侧已乘
    // ambient（color4），但效果 pass（fluid combine LIGHTING=1）直接读此 uniform，
    // 未绑会取 (0,0,0) 使 ambient 段全黑。喂当前帧场景环境光（ambientcolor×π 封顶）。
    setVal(uni, 'g_LightAmbientColor', (l) => {
      const amb = layerColorAmbient(true, sceneAmbient)
      gl.uniform3f(l, amb[0], amb[1], amb[2])
    })
    setVal(uni, 'g_ViewProjectionMatrix', (l) => gl.uniformMatrix4fv(l, false, viewProjM))
    // [we-scene patch] g_EffectModelViewProjectionMatrix：pass 顶点 → **画布** NDC
    // （g_ModelViewProjectionMatrix 是 →效果 FBO）。oscilloscope 的 v_ViewCoord 靠它
    // 采样 _rt_FullFrameBuffer 对齐屏幕；此前从未绑定（零矩阵）→ xy/z=NaN。
    // 由调用点按 quad 空间（像素/NDC）算好转置后的矩阵传入（HLSL 行向量约定）。
    if (effectScreenMVP) {
      setVal(uni, 'g_EffectModelViewProjectionMatrix', (l) => gl.uniformMatrix4fv(l, false, effectScreenMVP))
    }
    // [we-scene patch] g_ModelViewProjectionMatrixInverse 曾硬编码为单位矩阵。
    // 这挡死了 xray（6 个壁纸）：它的 .vert 用**这个**矩阵（而非 Effect 版）
    // 把指针反投影成 sprite 的采样中心。两个必须同时满足的条件：
    // 1. **传「转置后的逆」，不能直接传逆。** WE 的 shader 是 HLSL 行向量语义
    //    （`mul(向量, 矩阵)`），hlsl2glsl 统一改写成 `transpose(M) * 向量`，
    //    于是 shader 里算的是 transpose(我们传进去的矩阵)。直接传逆矩阵时那个
    //    transpose 会把平移项搬错位置 —— 实测 4096×2048 的层上，指针 (0.2,0.2)
    //    反投影出的齐次 w 从 1 变成 **-613**，而 frag 紧接着做
    //    `v_PointerUV.xy / v_PointerUV.z`（z 存的就是 .xyw 的 w），
    //    偏移被大 w 压成近零 → 开窗死死钉在画面中心不动。
    // 2. **反投影的目标空间随 shader 版本变化，必须分两支。**
    //    xray.vert 在全库有**两个版本**，差别就在这个矩阵之后的归一化步骤：
    //      新版（5/6 个壁纸，用 g_EffectTextureProjectionMatrixInverse）：
    //        v_PointerUV.xyz = mul(vec4(pointer*2-1, 0, 1), Minv).xyw;
    //        v_PointerUV.xy *= 0.5;                     ← 乘 0.5
    //      旧版（仅 1994794519，用 g_ModelViewProjectionMatrixInverse）：
    //        v_PointerUV.xyz = mul(vec4(pointer*2-1, 0, 1), Minv).xyw;
    //        v_PointerUV.xy *= 1.0 / g_Texture0Resolution.xy;   ← 除以贴图像素分辨率
    //    frag 两版一致，都要求 P = v_PointerUV.xy / z 落在 **[-0.5, 0.5]**：
    //      d  = saturate(texSource - P)      texSource 是当前像素 UV ∈[0,1]
    //      uv = (d - 0.5) * v_PointerScale * … + 0.5
    //    halo 中心在 uv=0.5，故需 d=0.5，即 texSource = P + 0.5。
    //    于是：新版 `pointer*2-1 ∈[-1,1]` 乘 0.5 恰好得 [-0.5,0.5] → **传单位矩阵**；
    //    旧版还要再除以 texRes，故矩阵得先把量放大 texRes/2 抵消回来
    //    → **传 transpose(scale(texW/2, texH/2))**。
    //    两处曾都错传 `ortho(-W/2, W/2, …)` 的逆（W/H 取相机 projW/projH），
    //    那是**像素**空间：算出的 P 达 ±512/±256，紧随其后的
    //    `saturate(texSource - P)` 把整屏一律夹成 0 或 1，于是除正中心
    //    （P 恰为 0）外**权重恒为 0** —— 症状正是用户实测的「开窗只在正中心
    //    有、鼠标移到别处完全没反应」。离线复算：指针 u=0.25/0.75 时全行权重
    //    峰值 0.000，仅 u=0.5 有 0.733；改对后三个位置峰值均 0.733，
    //    峰值位置分别落在 texU=0.24/0.49/0.74，与指针一一对应。
    if (uni.get('g_ModelViewProjectionMatrixInverse')) {
      // 旧版要抵消 `*= 1/g_Texture0Resolution.xy`：取 Texture0 的像素尺寸。
      // resolutions 是 [slot, [w, h, texW, texH]]，slot 0 就是层内容贴图。
      let t0 = null
      for (const [i, res] of resolutions) if (i === 0) t0 = res
      const mvpInv = t0 && t0[0] > 0 && t0[1] > 0
        ? mat4Transpose(mat4Scale(mat4Identity(), t0[0] / 2, t0[1] / 2, 1))
        : IDENT_M4
      setVal(uni, 'g_ModelViewProjectionMatrixInverse', (l) => gl.uniformMatrix4fv(l, false, mvpInv))
    }
    setVal(uni, 'g_Brightness', (l) => gl.uniform1f(l, layer.brightness))
    setVal(uni, 'g_UserAlpha', (l) => gl.uniform1f(l, layer.alpha))
    setVal(uni, 'g_Alpha', (l) => gl.uniform1f(l, layer.alpha))
    setVal(uni, 'g_Color', (l) => gl.uniform3f(l, layer.color[0], layer.color[1], layer.color[2]))
    setVal(uni, 'g_Color4', (l) => gl.uniform4f(l, layer.color[0], layer.color[1], layer.color[2], 1))
    setVal(uni, 'g_CompositeColor', (l) => gl.uniform3f(l, layer.color[0], layer.color[1], layer.color[2]))
    setVal(uni, 'g_TexelSize', (l) => gl.uniform2f(l, 1 / projW, 1 / projH))
    setVal(uni, 'g_TexelSizeHalf', (l) => gl.uniform2f(l, 0.5 / projW, 0.5 / projH))
    setVal(uni, 'g_TextureReductionScale', (l) => gl.uniform1f(l, 1))
    // [we-scene patch] 指针 uniform（WE 保留名）。改动前这几个全是硬编码 0 /
    // 完全未绑定，导致全库 28 个壁纸的指针效果一律「编过了但毫无反应」。
    // g_PointerPosition 的空间是**归一化 [0,1]、Y 朝下**（原始屏幕空间）：
    // 依据是 cursorripple_apply_force.vert / iris_follow_cursor.vert 等都显式写
    // `pointer.y = 1.0 - pointer.y; // Flip pointer screen space Y to match
    // texture space Y` —— shader 自己负责翻 Y，我们**不要**替它翻。
    // g_PointerPositionLast 取「上一帧」而非「上一个事件」，见 render/pointer.js
    // 的 beginFrame 说明（否则 length(cur-last) 恒 ≈0，水波不起波）。
    const p = readPointer()
    const parkXray = xrayShouldParkPointer(!!(p && p.has), !!uni.get('g_PointerScale'))
    // 初始加载：xray 开窗若用默认 (0.5,0.5)，会在壁纸圆心挖一个洞。
    // 先按普通路径取屏幕归一化值并换算（下面整段换算是给真实指针用的），
    // 停车的最终坐标在换算之后统一盖成 XRAY_IDLE_LAYER_UV。iris/ripple 不走这支。
    let pu = p ? p.u : 0.5
    let pv = p ? p.v : 0.5
    let plu = p ? p.lastU : 0.5
    let plv = p ? p.lastV : 0.5
    // [we-scene patch] g_PointerPosition 要换算到**当前层的 UV 空间**，不能直接喂屏幕归一化值。
    // xray.frag 拿 `d = texSource - P` 求开窗中心，texSource 是当前像素的**层 UV**
    // ∈[0,1]。所以 P 也必须是层 UV。层铺满屏幕（层宽高比 == 画布宽高比）时两者恰好
    // 相等，此前一直没暴露；一旦层与画布宽高比不同，fit=cover 会把层的一部分裁到
    // 屏幕外，屏幕 v 与层 v 就差一个「裁掉的边距 + 缩放」。
    // 2854083091 层 4000×2667（3:2），画布 1280×720（16:9）：层铺屏后是 1280×853，
    // 上下各裁 67px。于是开窗中心在纵向按 (853/720) 倍率发散并偏移 —— 指针在画面
    // 顶端时开窗偏上 56px、底端时偏下 56px，正中间才恰好对上。用户描述的
    //「开窗没有以鼠标为中心跟随」就是这个：横向准、纵向越往边缘越偏。
    // cam.offX/offY/viewW/viewH 就是「屏幕窗口在场景坐标里的范围」（fitWindow 的产物），
    // 用它把屏幕归一化 → 场景像素 → 层 UV。层与画布同宽高比时该式退化为恒等，
    // 所以对其余壁纸零影响。
    if (cam && layer && layer.size && layer.size[0] > 0 && layer.size[1] > 0) {
      const lw = Math.abs(layer.size[0] * layer.scale[0])
      const lh = Math.abs(layer.size[1] * layer.scale[1])
      if (lw > 0 && lh > 0) {
        // 层矩形在场景坐标里的左上角（世界 y 向下，与 layerModelMatrix 同空间）
        const lx = layer.origin[0] - lw / 2
        const ly = (cam.projH - layer.origin[1]) - lh / 2
        const toLayerU = (u) => (cam.offX + u * cam.viewW - lx) / lw
        const toLayerV = (v) => (cam.offY + v * cam.viewH - ly) / lh
        pu = toLayerU(pu); pv = toLayerV(pv)
        plu = toLayerU(plu); plv = toLayerV(plv)
      }
    }
    // 停车必须在换算**之后**盖：换算是给真实指针的（屏幕 UV → 层 UV），
    // 停车的目标本身就是层 UV（见 XRAY_IDLE_LAYER_UV）。
    if (parkXray) { pu = XRAY_IDLE_LAYER_UV; pv = XRAY_IDLE_LAYER_UV; plu = pu; plv = pv }
    setVal(uni, 'g_PointerPosition', (l) => gl.uniform2f(l, pu, pv))
    setVal(uni, 'g_PointerPositionLast', (l) => gl.uniform2f(l, plu, plv))
    // g_PointerState：只有 cursorripple_apply_force.frag 用，且只读 `.z`
    // （`pointerMoveAmt + g_PointerState.z * 5.0`，即点击时额外注入一次冲量）。
    // 按 WE 语义 xy 放位置、z 放按键状态。
    setVal(uni, 'g_PointerState', (l) => gl.uniform4f(l, pu, pv, p && p.leftDown ? 1 : 0, 0))
    // g_ParallaxPosition：3088030303/shadow.vert 用 `g_PointerPosition -
    // g_ParallaxPosition` 求「指针相对平滑视差位置的偏移」，故喂**平滑后**的指针。
    // g_ParallaxPosition 要 [0,1]：mirage 状态本身就是；legacy 从 [-1,1] 换回。
    setVal(uni, 'g_ParallaxPosition', (l) => {
      if (parallaxCtx.mode === 'mirage') gl.uniform2f(l, parallaxState.sx, parallaxState.sy)
      else gl.uniform2f(l, parallaxState.sx * 0.5 + 0.5, parallaxState.sy * 0.5 + 0.5)
    })
    // g_Frametime：cursorripple_apply_force.frag 的 `timeAmt = g_Frametime / 0.02`
    // 是冲量的时间归一因子。不绑定则恒为 0 → 注入零力，水波**完全不动**且无报错。
    setVal(uni, 'g_Frametime', (l) => gl.uniform1f(l, lastFrametime))
    // g_EffectTextureProjectionMatrixInverse：把归一化指针反投影回图层局部 UV。
    // 效果 pass 的投影就是 passProj（layerOrtho，见调用点），取其逆即可；
    // 图层 pass 没有这个概念时退回单位矩阵（等价于「层铺满且轴对齐」的近似）。
    if (uni.get('g_EffectTextureProjectionMatrixInverse')) {
      // 与 g_ModelViewProjectionMatrixInverse 同一套推导（见上方长注释）：
      // 目标空间是**归一化**纹理偏移 ∈[-0.5,0.5]，不是层像素。
      // 6 个 xray 壁纸里 5 个用的是**这个** uniform（只有 1994794519 用 MVP 版），
      // 所以这里传错等于 5/6 的 xray 全哑 —— 必须与上面保持一致。
      setVal(uni, 'g_EffectTextureProjectionMatrixInverse', (l) => gl.uniformMatrix4fv(l, false, IDENT_M4))
    }
    for (let i = 0; i < 8; i++) {
      setVal(uni, 'g_Texture' + i, (l) => gl.uniform1i(l, i))
    }
    for (const [i, res] of resolutions) {
      setVal(uni, 'g_Texture' + i + 'Resolution', (l) => gl.uniform4f(l, res[0], res[1], res[2], res[3]))
    }
    // [we-scene patch] 音频频谱（WE 保留 uniform，见 render/audio.js 顶部说明）：
    // 程序声明了哪个分辨率就喂哪组，未声明的数组 inactive、不在 uni 表里自动跳过。
    // provider 是函数（宿主闭包），必须**调用**它拿快照——直接当对象读字段永远是
    // undefined，频谱一条都喂不进去（波形/音频条表现为恒零）。
    if (audioSnapshot) {
      const snap = typeof audioSnapshot === 'function' ? audioSnapshot() : audioSnapshot
      if (snap) {
        for (const [name, key] of AUDIO_SPECTRUM_UNIFORMS) {
          const arr = snap[key]
          if (arr) setVal(uni, name, (l) => gl.uniform1fv(l, arr))
        }
      }
    }
  }

  // constantshadervalues 的键是 material 名 → 经 matMeta 映射到 uniform 名并设值；缺省用注释 default
  // [we-scene patch issue#3] 键匹配大小写不敏感（编辑器写 "Strength"、注释是
  // "strength"；见 lookupMatMeta 注释）。
  let sceneAmbient = [1, 1, 1]
  // [we-scene patch 2026-10-03] `general.skylightcolor`（F34）：官方 generic.vert 的
  // `v_LightAmbientColor = mix(g_LightSkylightColor, g_LightAmbientColor, dot(normal, up)*0.5+0.5)`
  // —— 天空光/环境光按法线朝向插值。此前从没绑过这个 uniform（恒 (0,0,0)），
  // arsenal 的暖色天空光（0.396 0.329 0.200）因此整条丢失。
  let sceneSkylight = [0, 0, 0]
  // [we-scene patch] 当前渲染尺寸：scriptedConstants 里沙箱创建时要给
  // engine.screenResolution 一个真实默认值（resize 模板的 init 立即读它：
  // `init(value){ originalValue = value; resizeScreen(engine.screenResolution) }`，
  // 3396722575 / 3405117965）。每帧 renderScene 更新，比沙箱默认 1920×1080 准。
  let renderWidth = 1920
  let renderHeight = 1080
  // [we-scene patch] ROI 图层裁剪（V5 方案 E）：矩形走 renderScene 的**局部变量**
  // （roiRectsLocal，逐次调用传参）—— 不用模块态：render 调用点是 fire-and-forget
  //（scene-mount 里 void renderer.render().then()），帧超时重叠时上一次调用的
  // 帧末语句会改写/清掉下一次调用还在读的状态，剔除整帧失效。统计口径：
  // lastFrame = 上一帧因 ROI 跳过的层数，gateLastFrame = 到达 ROI 闸门的层数
  // （分母），frames/totalCulled 是累计 —— verify-occlusion 的判据读这里。
  let roiCullLastFrame = 0
  let roiCullFrames = 0
  let roiCullTotal = 0
  // 到达 ROI 闸门的图层数（过了视锥裁剪、粒子/容器/合成源分支之后的普通图层）：
  // 作为剔除数的分母，"本帧 42 层里剔了 5 层"才可读 —— 测试台 HUD 与 perf-bench 都读它
  let roiGateLastFrame = 0

  function resolveTextureName(name, inputFBO, effectFBOs, textures) {
    if (name === null || name === undefined || name === '') return null
    // [we-scene patch] `_rt_FullFrameBuffer`（backgroundTexture 隐藏槽，全库 45 张 /
    // oscilloscope、godrays/shine_combine、clipping_mask、frame_builder）= 本层绘制
    // **之前**的画布内容。此前落到 `_rt_` 分支返回 null → 白纹理兜底：oscilloscope 的
    // `mix(bg, albedo.rgb, albedo.a)` 在空容器（albedo.a≈0）上退化成整屏纯白
    // （3395777145 白屏根因）；albedo.a=1 的层 bg 被短路掉才一直没暴露。
    // 槽位常走 shader 声明的默认（samplerDefaults），预扫描不到，必须在这里懒捕获。
    // 语义与 passthrough 的画布回读一致；每帧渲染最多捕获一次（ffbStamp 由
    // renderScene 帧首递增），与 bloom 的 captureBackdrop 同级开销。
    if (name === '_rt_FullFrameBuffer') {
      if (!ffbEntry || ffbEntry.stamp !== ffbStamp) {
        // captureBackdrop 会把 FRAMEBUFFER 绑回默认画布、把 backdropTex 绑到
        // **当前活动纹理单元**且不恢复。本函数在 pass 的纹理绑定循环里被调：
        // 循环按 ti 依次 activeTexture(ti) + bindTexture，capture 会把先前几槽
        // 已绑好的贴图（combine 的 'previous' = 层输入）**覆盖成 backdropTex** ——
        // combine 采到的 albedo 变成灰画布，整屏只剩 clearcolor（2921280230 灰屏）；
        // 不恢复帧缓冲绑定还会把本次 pass 画进画布。两处状态都必须保存/恢复。
        const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING)
        const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D)
        ffbEntry = {
          glTex: fboSys.captureBackdrop(sceneCanvasW || 1, sceneCanvasH || 1),
          width: sceneCanvasW || 1,
          height: sceneCanvasH || 1,
          stamp: ffbStamp,
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo)
        gl.bindTexture(gl.TEXTURE_2D, prevTex)
      }
      return ffbEntry
    }
    if (name.startsWith('_rt_')) {
      // [we-scene patch] `_rt_imageLayerComposite_<objectId>_a` 指的是**另一个对象**
      // 跑完自己效果链后的合成结果（WE 的「图层作为纹理」：作者把一层设成
      // visible:false 当纯素材，另一层引用它，常用于遮罩和封面）。带层号时必须
      // 查预渲染表，不能返回 inputFBO —— 那是**当前层自己**的效果链输入。
      // 此前不看层号一律返回 inputFBO。2938612768 的背景层引用的是隐藏的
      // 「默认音频封面azb」，取到自己（空容器 = 全透明）后整屏只剩灰底，
      // 原版那张模糊铺屏的专辑封面完全不见。全库 92 处引用 / 22 个壁纸。
      // 不带层号的裸 `_rt_imageLayerComposite` 仍指当前层，保持原样。
      if (name.startsWith('_rt_imageLayerComposite')) {
        if (!compositeEnabled) return inputFBO
        if (compositeFBOs.has(name)) return compositeFBOs.get(name)
        return inputFBO
      }
      if (effectFBOs.has(name)) return effectFBOs.get(name)
      return null
    }
    // [we-scene patch] 效果自定义 FBO **不一定带 `_rt_` 前缀**。
    // `_rt_` 是 WE 内置全屏缓冲的命名约定，但 effect.json 的 `fbos` 是作者自己起名的，
    // 工坊效果普遍用裸名：bloom 的 `blur_start_2`/`blur_end_2`…、bokeh_blur 的
    // `_downscaled1`/`_full1`/`_coc`、crt_screen 的 `render_target`。
    // 这些名字在 `target`/`source`/`bind` 三处都是直接查 effectFBOs 的，唯独这里
    // 因为前缀判断落到了 `textures.get(name)` —— 贴图表里当然没有，于是返回 null，
    // 调用方兜底成**白纹理**。
    // 后果是多 pass 效果的链路从中间断掉：bloom 的 apply pass 槽 0 本该取模糊结果、
    // 槽 2 取原图，两个都变成纯白 ⇒ `ApplyBlending(31, white, white*tint, mask)`
    // 恒为白 ⇒ 尾灯/高光位置糊成纯白方块（3789462324 车尾灯，掩码形状就是白块轮廓）。
    // 全库 3 种效果 / 8 个壁纸：bloom(3)、bokeh_blur(2)、crt_screen(3)。
    // 放在贴图表查找**之前**：FBO 名是效果私有的，同名贴图不该抢占。
    if (effectFBOs.has(name)) return effectFBOs.get(name)
    return textures.get(name) || null
  }

  // 静态 quad 单例 + 变更才上传：避免每帧每 pass 新建 Float32Array 与 bufferData
  const PASS_QUAD = passQuadVerts()
  const LOCAL_QUAD = localQuadVerts()
  const LOCAL_QUAD_YUP = localQuadVertsYup()
  // 最终合成 quad 按**世界朝向约定**选：
  //   2D 场景世界 y 向下，model 矩阵含 projH−y 翻转，LOCAL_QUAD（+y 采 v=1）与之对消 → 正立；
  //   3D 透视场景世界 y 向上，model 矩阵不翻 y，必须用 LOCAL_QUAD_YUP（+y 采 v=0）才正立。
  // 两种输入（无效果直画源纹理、效果链 FBO）在各自空间里朝向约定一致，故只看 cam.perspective。
  // 返回 [缓存 key, 顶点]：两条路径 key 必须不同，否则同一帧里切到另一套会让
  // uploadQuad 因 key 相同而跳过上传，拿错 quad（场景整体 2D 或 3D 时本不会混用，
  // 但 key 相同是隐性坑）。
  function localQuadForCam(cam) {
    return cam && cam.perspective ? ['local-yup', LOCAL_QUAD_YUP] : ['local', LOCAL_QUAD]
  }
  const layerQuadCache = new Map()
  function layerQuad(w, h) {
    const key = w + 'x' + h
    let q = layerQuadCache.get(key)
    if (q === undefined) {
      q = layerQuadVerts(w, h)
      layerQuadCache.set(key, q)
    }
    return q
  }
  // 效果 pass 用（issue #22）：a_Position y 向上的像素 quad，缓存键前缀必须与
  // layerQuad 区分 —— 两者同尺寸时数值不同，共键会互串顶点缓冲。
  const passQuadCache = new Map()
  function passQuadYUp(w, h) {
    const key = w + 'x' + h
    let q = passQuadCache.get(key)
    if (q === undefined) {
      q = passQuadVertsYUp(w, h)
      passQuadCache.set(key, q)
    }
    return q
  }
  // [issue #23] 顶点位移检测用的 vert 源缓存（按 shader 名；getEffectProgram 的
  // shaderSrcCache 在程序缓存之后，外扩估算在链装配期就要读源码）。
  const effectVertSrcCache = new Map()
  // [3815761795] 自引用反转 alpha 检测用的 frag 源缓存（按 shader 名）。
  const effectFragSrcCache = new Map()
  let currentQuadKey = null
  function uploadQuad(key, verts) {
    if (currentQuadKey === key) return
    gl.bindBuffer(gl.ARRAY_BUFFER, vbuf)
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW)
    currentQuadKey = key
  }

  // copy/composite 程序 uniform 位置缓存（每帧查找 → 一次初始化）
  const copyUni = {
    mvp: gl.getUniformLocation(copyProg, 'u_MVP'),
    tex: gl.getUniformLocation(copyProg, 'u_Tex'),
    color: gl.getUniformLocation(copyProg, 'u_Color4'),
    frameOrigin: gl.getUniformLocation(copyProg, 'u_FrameOrigin'),
    frameU: gl.getUniformLocation(copyProg, 'u_FrameU'),
    frameV: gl.getUniformLocation(copyProg, 'u_FrameV'),
    blendPrep: gl.getUniformLocation(copyProg, 'u_BlendPrep'),
    mipBias: gl.getUniformLocation(copyProg, 'u_MipBias'),
  }
  const compUni = {
    mvp: gl.getUniformLocation(compProg, 'u_MVP'),
    tex: gl.getUniformLocation(compProg, 'u_Tex'),
    color: gl.getUniformLocation(compProg, 'u_Color4'),
    blendPrep: gl.getUniformLocation(compProg, 'u_BlendPrep'),
  }
  // [we-scene patch] LIGHTING 直射光变体的 uniform 表（COPY_LIT_FRAG）。
  const copyLitUni = {
    mvp: gl.getUniformLocation(copyLitProg, 'u_MVP'),
    tex: gl.getUniformLocation(copyLitProg, 'u_Tex'),
    color: gl.getUniformLocation(copyLitProg, 'u_Color4'),
    frameOrigin: gl.getUniformLocation(copyLitProg, 'u_FrameOrigin'),
    frameU: gl.getUniformLocation(copyLitProg, 'u_FrameU'),
    frameV: gl.getUniformLocation(copyLitProg, 'u_FrameV'),
    blendPrep: gl.getUniformLocation(copyLitProg, 'u_BlendPrep'),
    mipBias: gl.getUniformLocation(copyLitProg, 'u_MipBias'),
    model: gl.getUniformLocation(copyLitProg, 'u_Model'),
    lightCount: gl.getUniformLocation(copyLitProg, 'u_LightCount'),
    lightPos: gl.getUniformLocation(copyLitProg, 'u_LightPos'),
    lightColor: gl.getUniformLocation(copyLitProg, 'u_LightColor'),
    lightRadius: gl.getUniformLocation(copyLitProg, 'u_LightRadius'),
    lightExponent: gl.getUniformLocation(copyLitProg, 'u_LightExponent'),
    lightModel: gl.getUniformLocation(copyLitProg, 'u_LightModel'),
    lightAmbient: gl.getUniformLocation(copyLitProg, 'u_LightAmbient'),
    lightRoughness: gl.getUniformLocation(copyLitProg, 'u_LightRoughness'),
    lightMetallic: gl.getUniformLocation(copyLitProg, 'u_LightMetallic'),
    lightHdr: gl.getUniformLocation(copyLitProg, 'u_LightHdr'),
    shadowAtlas: gl.getUniformLocation(copyLitProg, 'u_ShadowAtlas'),
    shadowQuality: gl.getUniformLocation(copyLitProg, 'u_ShadowQuality'),
    shadowTexel: gl.getUniformLocation(copyLitProg, 'u_ShadowTexel'),
    shadowType: gl.getUniformLocation(copyLitProg, 'u_ShadowType'),
    shadowVP: gl.getUniformLocation(copyLitProg, 'u_ShadowVP'),
    shadowAtlasRect: gl.getUniformLocation(copyLitProg, 'u_ShadowAtlasRect'),
    shadowPointProj: gl.getUniformLocation(copyLitProg, 'u_ShadowPointProj'),
    shadowBias: gl.getUniformLocation(copyLitProg, 'u_ShadowBias'),
  }
  // 本帧灯光状态（renderScene 每帧刷新，见 collectSceneLights 的通道语义注释）：
  // 两条通道各存一份，绘制时按层的模型取对应那份。

    // 模型分派与通道取灯必须同源：'lit2d'（genericimage2）吃老通道的 `point` 灯，
    // 其余（V1 那代）吃 `l*` 灯。装配侧没记 lightShader（旧装配/离线夹具）时按
    // genericimage2 走，与改动前「全部灯 + d²」的老行为在单通道语料上一致。
  const backdropUni = {
    mvp: gl.getUniformLocation(backdropProg, 'u_MVP'),
    tex: gl.getUniformLocation(backdropProg, 'u_Tex'),
  }
  const compBlendUni = {
    mvp: gl.getUniformLocation(compBlendProg, 'u_MVP'),
    tex: gl.getUniformLocation(compBlendProg, 'u_Tex'),
    backdrop: gl.getUniformLocation(compBlendProg, 'u_Backdrop'),
    blendMode: gl.getUniformLocation(compBlendProg, 'u_BlendMode'),
    canvasSize: gl.getUniformLocation(compBlendProg, 'u_CanvasSize'),
    opacity: gl.getUniformLocation(compBlendProg, 'u_Opacity'),
  }
  const bloomLightUni = {
    tex: gl.getUniformLocation(bloomLightProg, 'u_Tex'),
    texel: gl.getUniformLocation(bloomLightProg, 'u_Texel'),
    damp: gl.getUniformLocation(bloomLightProg, 'u_Damp'),
    alpha: gl.getUniformLocation(bloomLightProg, 'u_Alpha'),
    strength: gl.getUniformLocation(bloomLightProg, 'u_Strength'),
    threshold: gl.getUniformLocation(bloomLightProg, 'u_Threshold'),
    metric: gl.getUniformLocation(bloomLightProg, 'u_Metric'),
  }
  const bloomBlurUni = {
    tex: gl.getUniformLocation(bloomBlurProg, 'u_Tex'),
    texel: gl.getUniformLocation(bloomBlurProg, 'u_Texel'),
    res: gl.getUniformLocation(bloomBlurProg, 'u_Res'),
    radius: gl.getUniformLocation(bloomBlurProg, 'u_Radius'),
    dir: gl.getUniformLocation(bloomBlurProg, 'u_Dir'),
    alpha: gl.getUniformLocation(bloomBlurProg, 'u_Alpha'),
    strength: gl.getUniformLocation(bloomBlurProg, 'u_Strength'),
    iterations: gl.getUniformLocation(bloomBlurProg, 'u_Iterations'),
  }
  const bloomApplyUni = {
    mvp: gl.getUniformLocation(bloomApplyProg, 'u_MVP'),
    tex: gl.getUniformLocation(bloomApplyProg, 'u_Tex'),
    alpha: gl.getUniformLocation(bloomApplyProg, 'u_Alpha'),
    strength: gl.getUniformLocation(bloomApplyProg, 'u_Strength'),
    tint: gl.getUniformLocation(bloomApplyProg, 'u_Tint'),
  }
  const fxaaUni = {
    mvp: gl.getUniformLocation(fxaaProg, 'u_MVP'),
    tex: gl.getUniformLocation(fxaaProg, 'u_Tex'),
    texel: gl.getUniformLocation(fxaaProg, 'u_Texel'),
  }
  const tonemapUni = {
    mvp: gl.getUniformLocation(tonemapProg, 'u_MVP'),
    tex: gl.getUniformLocation(tonemapProg, 'u_Tex'),
  }
  const IDENT_M4 = mat4Identity()
  const IDENT_M3 = mat3Identity()
  const fboSys = createFboSystem(gl, glReg, {
    diag, copyProg, copyUni, setFrameBasis, uploadQuad, PASS_QUAD, IDENT_M4, vao,
    bloomLightProg, bloomLightUni, bloomBlurProg, bloomBlurUni, bloomApplyProg, bloomApplyUni,
    getAaMode: () => aaMode, setAaMode: (m) => { aaMode = m },
    getHdrActive: () => hdrActive, getGroupTarget: () => groupTarget,
    getFsrTarget: () => fsrCtrl.getTarget(), bindFinal: () => bindFinal(),
  })
  const camCtrl = createCameraTransformController(parallaxCtx)
  const shadowSys = createShadowSystem(gl, glReg, {
    diag,
    whiteTex,
    getMeshProvider: () => meshProvider,
    getMaxTextureSize: () => maxTextureSize || 2048,
    puppetModelMatrix: camCtrl.puppetModelMatrix,
    layerWorldModelMatrix: camCtrl.layerWorldModelMatrix,
    bindFinal: () => bindFinal(),
    invalidateQuadCache: () => { currentQuadKey = null },
  })
  const lightCtrl = createLightController(gl, copyLitUni, {
    bindShadowUniforms: shadowSys.bindLitUniforms,
  })
  const fsrCtrl = createFsrController(gl, glReg, {
    diag, isEffectsEnabled: () => effectsEnabled, getWhiteTex: () => whiteTex,
    msaaSampleCount: () => fboSys.msaaSampleCount(), getHdrActive: () => hdrActive,
    getFrameClearColor: () => frameClearColor,
    layerWorldModelMatrix: camCtrl.layerWorldModelMatrix,
    isLayerOffscreen: camCtrl.isLayerOffscreen,
    vao, localQuadForCam, uploadQuad, PASS_QUAD, IDENT_M4,
    tonemapProg, tonemapUni, copyProg, copyUni, setFrameBasis,
  })
  const matRuntime = createMaterialRuntime(gl, glReg, {
    khrAsync, shaderResolver, diag, readPointer,
    getRenderWidth: () => renderWidth, getRenderHeight: () => renderHeight,
    getLastFrametime: () => lastFrametime, daytimeFraction, IDENT_M4, IDENT_M3,
  })
  function frameTarget() {
    return fsrCtrl.getTarget()?.fbo ?? (hdrActive ? fboSys.getHdrSceneFbo()?.fbo : fboSys.getMsaaTarget()?.fbo) ?? null
  }
  function bindFinal() {
    gl.bindFramebuffer(gl.FRAMEBUFFER, frameTarget())
  }
  function setBlend(mode) {
    if (mode === 'translucent') {
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    } else if (mode === 'additive') {
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE)
    } else {
      gl.disable(gl.BLEND)
    }
  }

  // 图层的 colorBlendMode（scene.json 的 colorBlendMode，语义同 common_blending.h 的
  // blend mode 编号）→ 合成到画布时的 GL 混合模式。
  // 只映射能用固定管线表达的几种；其余（Overlay/SoftLight 等需要读回目标色）
  // 退回 translucent，与此前行为一致。
  // 这一步不做的后果：像 3299228616 的 ripple1440p 水面层，贴图是一张几乎全黑、
  // 靠 Add 混合只贡献亮部高光的图（colorBlendMode=9），若按 translucent 合成，
  // 黑色像素会被当成不透明色直接糊住背景，看起来就是"一层黑色蒙版盖住了壁纸"。
  // 混合模式与源色预处理的映射在模块级 colorBlendPlan（那里有完整推导与归属证据）。
  // 这里只负责把它翻译成 GL 调用，并把 prep 记下来供 compositeLayer 写进 u_BlendPrep。
  let blendPrep = 0
  function setColorBlend(colorBlendMode) {
    const { mode, prep } = colorBlendPlan(colorBlendMode)
    blendPrep = prep
    if (mode === 'additive') {
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE)
    } else if (mode === 'multiply') {
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.DST_COLOR, gl.ZERO, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    } else if (mode === 'screen') {
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    } else {
      setBlend('translucent')
    }
  }
  // [we-scene patch] 图层的「裁剪包围盒」：世界 AABB 中心/半宽高 + 余量。
  // 几何本体已提到模块级 layerCullBoundsOf（纯函数，供 verify 直接调用做行为断言）；
  // 这里只把闭包态 parallaxCtx 传进去 —— 视锥裁剪与 ROI 图层裁剪（V5 方案 E）必须用
  // **逐字相同**的 AABB/余量口径，两处各写一份迟早漂移（见模块级函数的注释）。

  function compositeLayer(prog, inputTex, color4, layer, cam, viewProj, width, height, premultiplied = false, frameBasis = null, contentRect = null, chainScale = null, mipBias = 0) {
    const base = camCtrl.layerModelMatrix(layer, cam)
    // [we-scene patch] contentRect（puppet 网格超出层矩形时）：层 FBO 覆盖的是
    // 「层矩形 ∪ 网格包围盒」，比 layer.size 大且中心可能偏移，合成 quad 必须按
    // 同一个矩形来放，否则放大的内容会被当成层矩形缩放贴回去（人物整体变大/错位）。
    // 局部 quad 是 [-0.5,0.5]，故先按尺寸比放大、再补上中心偏移（网格 y-up → 屏幕 y-down 取负）。
    let m = base.m
    if (contentRect) {
      const cx = (contentRect[0] + contentRect[2] / 2) * layer.scale[0]
      const cy = (contentRect[1] + contentRect[3] / 2) * layer.scale[1]
      m = mat4Translate(m, cx, -cy, 0)
      m = mat4Scale(m, contentRect[2] * layer.scale[0], contentRect[3] * layer.scale[1], 1)
    } else if (chainScale) {
      // [issue #23] 顶点位移外扩链：FBO 全域 = 内容 + 2P（四周对称），合成 quad
      // 等比放大 k = chain/内容 —— 中心不动、内区恰好落回原层矩形，padding 区
      // 显示到层矩形之外（与 WE 的溢出观感一致）。用「base 尺寸 × k」而不是
      // 直接用 chain 像素数，避开 base.w（未取整）与 fboW（取整）的舍入差。
      m = mat4Scale(m, base.w * chainScale[0], base.h * chainScale[1], 1)
    } else {
      m = mat4Scale(m, base.w, base.h, 1)
    }
    const mvp = mat4Multiply(viewProj, m)
    // [we-scene patch] 固定管线表达不了的 colorBlendMode 改走 shader 侧混合：
    // 回读画布当 dst，用 ApplyBlending 算完直接写（见 needsShaderBlend 的归属证据）。
    // 三个前置条件缺一不可：
    //  - `!premultiplied`：容器画布（音频条 / audio_ring）有自己一套 alpha 约定，
    //    见下方 [A]/[B] 分流，套 ApplyBlending 会把那两类都打错；
    //  - `!groupTarget`：组渲染时目标是组 FBO，而回读拿到的是**画布**——
    //    用画布当 dst 等于把组外的像素混进组内，位置和内容都不对。组自身合成到
    //    画布那一趟仍会正常走到这里（那时 groupTarget 已复位）；
    //  - `needsShaderBlend`：Normal 与 5 个固定管线模式继续走原路，不白烧一次拷贝。
    const useShaderBlend =
      !premultiplied && !groupTarget && needsShaderBlend(layer.colorBlendMode)
    if (useShaderBlend) {
      const backdrop = fboSys.backdropForDraw(width, height)
      gl.useProgram(compBlendProg)
      // 结果由 shader 直接算出，GL 混合必须关掉（再叠一次等于混两遍）
      gl.disable(gl.BLEND)
      bindFinal()
      gl.viewport(0, 0, width, height)
      gl.bindVertexArray(vao)
      { const [k, v] = localQuadForCam(cam); uploadQuad(k, v) }
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, inputTex)
      gl.uniform1i(compBlendUni.tex, 0)
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, backdrop)
      gl.uniform1i(compBlendUni.backdrop, 1)
      gl.uniform1i(compBlendUni.blendMode, Number(layer.colorBlendMode) | 0)
      gl.uniform2f(compBlendUni.canvasSize, width, height)
      // 层 alpha 是 WE 混合的 opacity。inputTex 是原始贴图（solid 层是 1×1 白），
      // 不透传这里会把 alpha=0 的层按全不透明参与 ColorBurn/Overlay 等混合，
      // 3793592591 的白色 Katı 层因此把整屏冲成纯白。
      gl.uniform1f(compBlendUni.opacity, color4[3])
      gl.uniformMatrix4fv(compBlendUni.mvp, false, mvp)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
      // 纹理单元 1 用完解绑：后续 pass 按单元号取样，留着会串图
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, null)
      gl.activeTexture(gl.TEXTURE0)
      return
    }
    const uni = prog === compProg ? compUni : (prog === copyLitProg ? copyLitUni : copyUni)
    gl.useProgram(prog)
    // [we-scene patch] LIGHTING 层：直射光要在**这一趟**算（本地 quad 的空间位置
    // 经 m 映到世界，再和灯的世界位置求 L）。m 就是本函数下面用的模型矩阵，
    // 即「local [-0.5,0.5] → 世界」；灯位置与它同空间（见 collectSceneLights）。
    if (prog === copyLitProg) lightCtrl.bindLitUniforms(m, layer, sceneAmbient, hdrActive)
    // [we-scene patch] 容器效果画布（空容器 + 音频可视化等）的合成方式。
    // 两类容器效果的输出约定**正好相反**，必须分流，一刀切必然牺牲一类：
    //  [A] 形状在 alpha（Simple_Audio_Bars，TRANSPARENCY=REPLACE 为声明默认 1）：
    //        finalColor = ApplyBlending(0, mix(u_BarColor, scene.rgb, scene.a),
    //                                   u_BarColor, bar*opacity)
    //        alpha      = bar * u_BarOpacity
    //      容器基底 scene=(0,0,0,0) ⇒ 两个混合参数都是 u_BarColor，
    //      mix(A,B,op) 在 A==B 时**恒等于 u_BarColor**，与 bar 无关 —— 形状只在 alpha。
    //      这类必须按直通 alpha 做 over：否则 bar=0 处的白 rgb 会铺满整个 quad。
    //      实测症状：2134765860 "Visualizer 32"（340x250 @1313,537）整块纯白矩形，
    //      把该层 size 改成 80x60 白块同步缩小（归属确认）。
    //  [B] 发光在 rgb、alpha 恒为基底（audio_ring，BLENDMODE=31 Add）：
    //        finalColor = A + B*opacity;  alpha = scene.a  ⇒ 空容器下恒为 0
    //      这类必须让 rgb 直接叠加：按 alpha 合成会因 alpha=0 整个消失
    //      （实测音箱上的蓝色光环不见了）。
    // 判据取自着色器**实际写出的 alpha 是否携带信息**：由 renderLayer 在跑完
    // 效果链后置位（见 containerAlphaMeaningful）。无法判定时按 [B] 处理 ——
    // 少遮挡比整层消失更接近 WE 观感。
    if (premultiplied) {
      // 容器画布走自己的一套混合，不是 Screen/Multiply，必须清掉上一层残留的预处理
      blendPrep = 0
      gl.enable(gl.BLEND)
      if (layer.containerAlphaMeaningful) {
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      } else {
        gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      }
    } else {
      // 对象无 colorBlendMode 时回退基色材质的 blending（additive 发光层的黑底
      // 必须加法合成，2734266359 spot overlay 黑方块）。见 layerCompositeBlendMode。
      setColorBlend(layerCompositeBlendMode(layer.colorBlendMode, layer.materialBlending))
    }
    // Screen/Multiply 必须在 shader 里先按 src.a 处理一遍，见 BLEND_PREP 注释。
    // 这条路径是所有「效果链层」和「直接层」的最终合成出口，统一在这里设置。
    if (uni.blendPrep !== null && uni.blendPrep !== undefined) {
      gl.uniform1i(uni.blendPrep, blendPrep)
    }
    // [we-scene patch] 组渲染目标：子层的最终合成要写进组 FBO 而非画布。
    if (groupTarget) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, groupTarget.fbo.fbo)
      gl.viewport(0, 0, groupTarget.w, groupTarget.h)
    } else {
      bindFinal()
      gl.viewport(0, 0, width, height)
    }
    gl.bindVertexArray(vao)
    { const [k, v] = localQuadForCam(cam); uploadQuad(k, v) }
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, inputTex)
    gl.uniform1i(uni.tex, 0)
    gl.uniformMatrix4fv(uni.mvp, false, mvp)
    if (uni.color !== null && uni.color !== undefined) gl.uniform4f(uni.color, color4[0], color4[1], color4[2], color4[3])
    // 序列帧：无效果链的图层直接在这一趟采样当前帧（猫层就是这条路径）。
    // copyProg 是共享的，非序列帧层必须显式复位成整图直通，否则会残留上一层的格子。
    setFrameBasis(uni, frameBasis, mipBias)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
  }

  // 把帧的仿射 UV 基写进 copyProg；basis 为 null 时复位成整图直通 (0,0)+(1,0)+(0,1)。
  // compProg 没有这三个 uniform（getUniformLocation 返回 null），故先判空。
  function setFrameBasis(uni, basis, mipBias = 0) {
    if (!uni || uni.frameOrigin === null || uni.frameOrigin === undefined) return
    if (uni.mipBias != null) gl.uniform1f(uni.mipBias, mipBias)
    if (basis) {
      gl.uniform2f(uni.frameOrigin, basis[0], basis[1])
      gl.uniform2f(uni.frameU, basis[2], basis[3])
      gl.uniform2f(uni.frameV, basis[4], basis[5])
    } else {
      gl.uniform2f(uni.frameOrigin, 0, 0)
      gl.uniform2f(uni.frameU, 1, 0)
      gl.uniform2f(uni.frameV, 0, 1)
    }
  }

  // [we-scene patch] puppet 骨骼网格图层：由外部注入的 MDL 渲染器绘制（见 setPuppetRenderer）
  // 网格坐标 = 图层局部像素、y 轴朝上，故 model 矩阵在层变换后翻转 y。
  let puppetDrawFn = null
  // [we-scene patch 2026-10-03] **材质 shader 路径**（F13）：模型层若带 `layer.meshMaterial`
  // （该模型材质的 pass shader 不是内置 albedo 一族），就用**材质自己的 GLSL** 画网格。
  //
  // 为什么必须做：官方内置 defaultprojects 的 3D 模型材质全是自定义 GLSL
  // （`skybox`/`dome`/`car`/`core`/`ricepod*`/`techno*`/`pistols/knife_df`…），
  // 本仓此前一律走通用网格程序（u_tex × u_light*），等于把作者的光照/渐变/自发光
  // 整片丢掉 —— 观感是「带贴图的素模」。天空盒（skybox.vert 把相机位置加进顶点）
  // 这类只要不走材质 shader 就必然画错。
  //
  // 与 quad 效果 pass 共用同一条编译链（getEffectProgram：hlsl2glsl + include 解析 +
  // 常量元数据），uniform 复用 bindSystemUniforms / bindConstants；
  // 几何由宿主注入（setMeshProvider(mdlRenderer)，见 mdl.js 的 resolveMeshes/resolveMesh）。
  let meshProvider = null
  // 材质路径总开关：宿主注入（scene-mount 按 debugHooks + __noMeshMaterial 决定）。
  // 关闭时全部模型退回通用网格程序 —— 排查回归 / 线上兜底用，见 drawMeshMaterial 注释。
  let meshMaterialEnabled = true

  let groupTarget = null
  // [we-scene patch] 跨层合成表：`_rt_imageLayerComposite_<objectId>_a` → 该对象跑完
  // 自己效果链后的 FBO。带模型的源每帧开头由 renderCompositeSources 填充；
  // 空 composelayer 源在主循环走到该层 z 序时由 captureEmptyComposeAtZOrder 回读画布填入。
  const compositeFBOs = new Map()
  // [we-scene patch 3448845950] GL_MAX_TEXTURE_SIZE 缓存。创建时取一次（值对上下文恒定），
  // 稳态热路径（视频/动图逐帧上传、合成源钳制）只读缓存 —— perf P0（docs/PERF-PLAN-2026-11.md）：
  // 每帧 getParameter 在多视频层壁纸（3818986268）上占稳态 CPU ~4.6%。
  // 全文件对 gl.MAX_TEXTURE_SIZE 的直查只允许两处：这里初始化 + 合成源钳制的惰性兜底（verify-arch 守卫）。
  let maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 0
  // 空 composelayer 合成源：预渲染阶段无法回读（后面的层还没画），先记下名字，
  // 主循环按图层顺序捕获。oid → Set<完整纹理名>
  const pendingEmptyCompose = new Map()
  // [we-scene patch 2026-09-14] **copybackground 源**（图层自身内容 = 身后画面，
  // 再套效果链，如 2464842912 的 Beam：copybackground + scroll = 流光盘带）也必须
  // 按 z 序回读：预渲染跑在主循环之前，画布只有 clearcolor，复制出来是一张空图。
  // 这些层的「上一帧成品」在这里留一份：预渲染阶段（renderCompositeSources）把
  // 引用它们的合成源（107 遮罩层）先填上——**差一帧**，对流光盘带这类自走动画无感。
  const zOrderComposePersist = new Map()
  // [we-scene patch] A/B 开关（调试用）：关掉后 `_rt_imageLayerComposite_*` 退回
  // 改动前的行为（一律返回当前层自己的 inputFBO），用来判定某处画面异常
  // 是本次改动引入的回归、还是改动前就存在。
  let compositeEnabled = true
  // [we-scene patch 2026-10-07] 上一帧的相机与视图投影（编辑器 getModelMvp 用；绘制不读）
  let lastFrameMats = null
  const meshDrawer = createMeshDrawer(gl, glReg, {
    diag, getMeshProvider: () => meshProvider, isMeshMaterialEnabled: () => meshMaterialEnabled,
    getEffectProgram: matRuntime.getEffectProgram, effectComboKey,
    getReflectionRT: () => fboSys.getReflectionRT(), ensureReflectionRT: fboSys.ensureReflectionRT,
    getGroupTarget: () => groupTarget, bindFinal: () => bindFinal(),
    getFrameClearColor: () => frameClearColor, getFrameLayers: () => frameLayers,
    getFfbStamp: () => ffbStamp, getPuppetDrawFn: () => puppetDrawFn,
    getSceneAmbient: () => sceneAmbient, whiteTex, bindSystemUniforms,
    bindConstants: matRuntime.bindConstants, puppetModelMatrix: camCtrl.puppetModelMatrix,
    getShadowAtlasTex: () => shadowSys.getAtlasTex(),
    getMdlShadow: () => shadowSys.getMdlShadowPayload(),
    getCompositeTex: (rtName) => compositeFBOs.get(rtName)?.tex || null,
    invalidateQuadCache: () => { currentQuadKey = null },
  })

  // [we-scene patch] puppet 的效果链跑在**贴图空间**，不再有「把网格渲进层 FBO」这一步。
  // 旧实现：先蒙皮渲进 FBO A（几何空间），再把效果盖在形变后的画面上。
  // 这对 3148125112 的丝袜切换是错的 —— 实测 `materials/腿2.tex`（白丝）的不透明
  // 像素有 **100.0%** 落在 `materials/腿1.tex`（光腿）的不透明像素内，两张图在
  // **未形变的贴图空间**逐像素对齐；同层的 waterwaves / opacity 蒙版又都是
  // 1286×1148 = 层尺寸的一半，同样按层矩形归一化。也就是说这些资源全部作于
  // 静止姿势的贴图坐标系，必须先在贴图上合成、再由网格整体形变。
  // 旧顺序把平整的丝袜贴到已经抬腿的画面上，只能糊出一条错位白带。
  // 网格 UV 与静止姿势位置严格对应（u=(x+W/2)/W、v=(H/2-y)/H，见 mdl.js 头注），
  // 所以「贴图空间」就是「层矩形空间」：效果链按普通图片层那套跑完，
  // 把输出当作新贴图交给网格采样即可（见 drawPuppetDirect 的 overrideTex）。
  // 附带收益：contentRect（层矩形 ∪ 网格包围盒）随之失效并被删除。它原本是为了
  // 让 FBO 装下超出层矩形的网格，但那是几何空间的问题；贴图空间里效果链的画布
  // 天然就是层矩形，与蒙版基准一致，不需要再扩。


  // [we-scene patch] `config.passthrough`：层的效果链输入 = 它**背后已渲染的画面**，
  // 而不是一块空白画布。全库 120 处、全部是容器，其中 119 个是「空容器 + 效果」。
  // 为什么必须实现：工坊音频可视化普遍写成
  //   finalColor = ApplyBlending(MODE, lerp(barColor, scene.rgb, scene.a), barColor, bar*op)
  // 空画布下 scene=(0,0,0,0)，那个 lerp 原样返回 barColor，两个混合参数相同
  // ⇒ **rgb 完全不含 bar 形状**，形状只能寄望于 alpha。TRANSPARENCY=REPLACE 的
  // 尚有 alpha 兜底（见 compositeLayer 的 [A]/[B] 判定），而 PRESERVE
  // （alpha = scene.a = 0）连 alpha 都没有 —— 整块 quad 成了恒定纯色。
  // 3789131791「Green」就是这样糊出一块 1920×1080 青色矩形。给它真实背景后
  // scene.a=1，bar=0 处输出精确等于原背景（离线复算：[0.10,0.12,0.25] 原样返回）。
  // 做法：把画布当前内容按**层矩形的屏幕投影**采样进层 FBO。层的世界变换可能带
  // 旋转与负缩放（库内 86/119 有 z 旋转、93/119 有负缩放），所以不能用轴对齐
  // 矩形回读；这里逐顶点把层局部 quad 的四角变换到屏幕、算出各自的画布 UV，
  // 由 GPU 做透视正确的插值 —— 旋转/镜像自动成立。
  // 画布内容先拷进一张纹理（WebGL 不能一边采样默认帧缓冲一边写它）。
  // **内部格式必须是 RGB8，不能是 RGBA8。** 画布上下文是 `alpha: false`
  // （见 main.ts 的 getContext），默认帧缓冲根本没有 alpha 通道，
  // 而 copyTexImage2D 要求目标格式的每个分量在源里都存在 —— 拿 RGBA8 去拷
  // 会得到 `INVALID_OPERATION`(1282) 并**静默留下一张全零纹理**
  // （实测：RGBA8 → err=1282、像素 [0,0,0,0]；RGB8 → err=0、像素 [206,146,95,255]）。
  // 症状是 passthrough 层的背景变成纯黑方块而不是真实画面。
  // 把画布内容按层矩形的屏幕投影画进层 FBO（passthrough 层的效果链输入）。
  function drawBackdropToFBO(layer, fbo, fboW, fboH, cam, viewProj, width, height) {
    const src = fboSys.captureBackdrop(width, height)
    const base = camCtrl.layerModelMatrix(layer, cam)
    let m = base.m
    m = mat4Scale(m, base.w, base.h, 1)
    const mvp = mat4Multiply(viewProj, m)
    // 层局部 quad 的四角（与 LOCAL_QUAD 同约定：local +y = 屏幕下方）
    // → NDC → 画布 UV（y 已朝上，与 copyTexImage2D 得到的 GL 纹理一致）。
    const corners = [
      [-0.5, 0.5], [0.5, 0.5],   // 屏幕**下方**两角
      [-0.5, -0.5], [0.5, -0.5], // 屏幕**上方**两角
    ].map(([lx, ly]) => {
      const p = mat4TransformPoint(mvp, lx, ly, 0)
      return [p[0] * 0.5 + 0.5, p[1] * 0.5 + 0.5]
    })
    const [sbl, sbr, stl, str] = corners
    // 层 FBO 的内容是**倒置**的（见 layerQuadVerts）：合成时 LOCAL_QUAD 让
    // local +y（屏幕下方）去采 v=1，而这里 ortho 的 top=fboH ⇒ 行 y=fboH 就是 v=1。
    // 所以 **FBO 顶行必须装屏幕下方两角**，装反了整块背景会上下翻转
    // （实测 2134765860 的 amp 区域显示成错位的画面副本）。
    const verts = new Float32Array([
      0, fboH, 0, sbl[0], sbl[1],
      0, 0, 0, stl[0], stl[1],
      fboW, fboH, 0, sbr[0], sbr[1],
      fboW, fboH, 0, sbr[0], sbr[1],
      0, 0, 0, stl[0], stl[1],
      fboW, 0, 0, str[0], str[1],
    ])
    gl.useProgram(backdropProg)
    setBlend('normal')
    gl.disable(gl.BLEND)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fbo)
    gl.viewport(0, 0, fboW, fboH)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindVertexArray(vao)
    // 顶点数据逐层不同（取决于层的屏幕投影），key 传 null 强制每次重传
    gl.bindBuffer(gl.ARRAY_BUFFER, vbuf)
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW)
    currentQuadKey = null
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, src)
    gl.uniform1i(backdropUni.tex, 0)
    gl.uniformMatrix4fv(backdropUni.mvp, false, mat4Ortho(0, fboW, 0, fboH, -10000, 10000))
    gl.drawArrays(gl.TRIANGLES, 0, 6)
    gl.enable(gl.BLEND)
  }

  // [we-scene patch] 空 composelayer 作 `_rt_imageLayerComposite` 源：在**该层自己的 z 序**
  // 把画布当前内容按层矩形抠进独占 FBO。这才是 WE 的 composelayer 语义
  // （捕获身后已渲染画面），不是「跑一遍空层效果链」。
  // 不能放在 renderCompositeSources 里：那趟在主循环之前，画布只有 clearcolor，
  // 预渲染只能给一张全透明图。clipping_mask 吃到透明 clip（rgb=0）会把白底三角
  // 混成不透明色块；回退 inputFBO 则 clip≈albedo≈白，BLENDMODE 5（Darken）
  // 仍是白三角。2902406982 中间那组几何组件就是这样糊成实心白块的。
  // 必须在主循环里、画完排在它前面的层之后、continue 跳过空容器自身之前调用。
  // drawBackdropToFBO 会改 FBO / viewport / program，回来一定要绑回画布。
  async function captureEmptyComposeAtZOrder(layer, textures, cam, viewProj, width, height, time) {
    if (!compositeEnabled || groupTarget) return
    const names = pendingEmptyCompose.get(layer.id)
    if (!names || names.size === 0) return
    const sw = Math.max(1, Math.round(Math.abs(layer.size[0] * (layer.scale[0] || 1))))
    const sh = Math.max(1, Math.round(Math.abs(layer.size[1] * (layer.scale[1] || 1))))
    if (sw <= 1 && sh <= 1) return
    const fbo = fboSys.getFBO(sw, sh, 'lc:' + layer.id)
    // [we-scene patch 2026-09-14] 带可见效果链的 copybackground 源（Beam：copybackground
    // + scroll/transform）：光把身后画面抠进 FBO 不够，还要在**这块内容上跑效果链**。
    // 走 renderLayer + groupTarget —— 与主循环里「可见的 passthrough 层」完全同一条
    // 路径（drawBackdropToFBO 回读当前画布 → 效果链 → 合成进 groupTarget）。
    const hasVisibleEffects = (layer.effects || []).some((e) => e.visible)
    if (hasVisibleEffects) {
      const savedTarget = groupTarget
      groupTarget = { fbo, w: sw, h: sh }
      try {
        await renderLayer(layer, textures, cam, viewProj, width, height, time)
      } catch (e) {
        diag(`z 序合成源 ${layer.id} 效果链失败: ${e && e.message}`)
      } finally {
        groupTarget = savedTarget
      }
    } else {
      drawBackdropToFBO(layer, fbo, sw, sh, cam, viewProj, width, height)
    }
    for (const n of names) compositeFBOs.set(n, fbo)
    pendingEmptyCompose.delete(layer.id)
    // 留一帧成品给下一帧的预渲染阶段（引用方可能在它之前绘制）
    if (layer.copybackground) {
      for (const n of names) zOrderComposePersist.set(n, fbo)
    }
    bindFinal()
    gl.viewport(0, 0, width, height)
  }


  async function renderScene(scene, textures, width, height, time, fit, alignX, alignY, roiRects, frameOptions) {
    // 上下文丢失/已判死时立刻短路：继续跑只会把每帧的 GL 调用全变成 no-op（部分实现还会
    // 刷警告），既白耗 CPU 又让「rAF 照跑、fps 照计」这个迷惑现象继续骗人。诊断已上报过。
    if (contextLost || (typeof gl.isContextLost === 'function' && gl.isContextLost())) {
      if (!contextLost) {
        contextLost = true
        onContextLost(null)
      }
      return
    }
    const outputWidth = width
    const outputHeight = height
    renderWidth = outputWidth
    renderHeight = outputHeight
    // ROI 图层裁剪（V5 方案 E）：宿主把遮挡可见区逆映射成世界矩形传入；本帧
    // 生效（局部变量，帧重叠安全）。统计**每帧无条件复位**（ROI 没生效的帧也
    // 清零）—— 否则"全幅跳过"的帧不复位，分母跨帧累加只增不减。
    const roiRectsLocal = roiRects && roiRects.length ? roiRects : null
    roiCullLastFrame = 0
    roiGateLastFrame = 0
    if (roiRectsLocal) roiCullFrames++
    fboSys.advanceStamp()
    // [we-scene patch] HDR：general.hdr=true 时场景画进 fp16 目标（SDR 路径
    // hdrActive 恒 false，下面所有 bindFinal/captureBackdrop/粒子目标零行为差）。
    // HDR 与 MSAA 不叠加（fp16 多重采样兼容性差，HDR 壁纸一般不开 MSAA）。
    hdrActive = !!(scene.general && (scene.general.hdr === true || (scene.general.hdr && scene.general.hdr.value === true)))
    if (frameOptions?.upscaling && frameOptions.upscaling !== 'off' && !frameOptions.bypassUpscaling && !fsrCtrl.getModsCache()) {
      await loadFsrModules()
    }
    const fsrFrame = fsrCtrl.prepareFsrFrame(scene, textures, width, height, roiRectsLocal, frameOptions)
    const fsrTgt = fsrCtrl.getTarget()
    if (fsrTgt) {
      width = fsrTgt.width
      height = fsrTgt.height
      // Only compensate for the sampling derivatives lost by reducing the
      // scene raster size. Extra sharpening would amplify fine-edge aliasing.
      fsrCtrl.setMipBias(Math.log2(width / outputWidth))
    } else if (hdrActive) {
      fboSys.ensureHdrTarget(width, height)
      // [we-scene patch] 这里原来是 `msaaTarget = null` —— 只丢引用、不删 FBO/RBO，
      // 在**活着的上下文里**是真泄漏（docs/ENGINE-REVIEW-2026-10.md §3.1）。
      // 走 destroyMsaaTarget()：删对象 + 销账。语料实测 393 个条目里 `"hdr"` 出现 0 次，
      // 该分支目前不可达，但运行期由脚本/属性把 hdr 打开即会踩到，属隐患清理。
      fboSys.destroyMsaaTarget()
    }
    // [we-scene patch] MSAA：尺寸/档位变化时重建多重采样目标，并把「最终绘制
    // 目标」切到它（aaMode=off 时 bindFinal 就是默认帧缓冲，零行为差）。
    // 必须在 clear 之前绑定 —— 否则清的是画布而画的是 MSAA 缓冲。
    if (fsrFrame) fboSys.destroyMsaaTarget()
    else if (!hdrActive) fboSys.ensureMsaaTarget(width, height)
    bindFinal()
    gl.viewport(0, 0, width, height)
    const general = scene.general || {}
    // [we-scene patch 2026-09-26] 视频纹理的「图层足迹」需要世界→设备像素的常数换算：
    // 只有显式正交投影（orthogonalprojection.width/height 且 auto 不为 true）才有。
    // 口径与宿主侧的 [S4] 图层足迹表一致（那边用它定图片贴图的尺寸）。
    {
      const ortho = general.orthogonalprojection
      const ow = Number(ortho && ortho.width) || 0
      const oh = Number(ortho && ortho.height) || 0
      sceneOrtho = ow > 0 && oh > 0 && !(ortho && ortho.auto === true) ? { w: ow, h: oh } : null
    }
    // HDR 目标首帧不清零会残留上一场景；clearColor 作用于当前绑定的 HDR FBO。
    if (!hdrDiagDone) { hdrDiagDone = true; if (hdrActive) diag(`hdr scene target: RGBA16F ${width}x${height}`) }
    // [we-scene patch] 场景环境光（g_LightAmbientColor）：材质 combos.LIGHTING=1
    // 的 genericimage* 层，官方 shader 做 color = albedo * g_LightAmbientColor
    // （无灯光直射项时）；g_LightAmbientColor = ambientcolor×π 封顶 1（口径见
    // layerColorAmbient 注释，3737267090 实测标定）。每帧缓存供 renderLayer
    // 的 color4 使用。
    sceneAmbient = parseVec3Local(general.ambientcolor || '1 1 1')
    sceneSkylight = parseVec3Local(general.skylightcolor || '0 0 0')
    if (general.clearenabled !== false) {
      const cc = parseVec3Local(general.clearcolor || '0 0 0')
      gl.clearColor(cc[0], cc[1], cc[2], 1)
      frameClearColor = [cc[0], cc[1], cc[2], 1]
    } else {
      gl.clearColor(0, 0, 0, 1)
      frameClearColor = [0, 0, 0, 1]
    }
    // [we-scene patch 2026-09-28] 深度缓冲也一起清：真 3D 网格的深度测试需要它
    // （HDR/MSAA 目标本轮补上了深度附件）。顺序不能反 —— 深度清同样受**深度写掩码**
    // 约束，mask 在前一帧末尾被置 false 时先清等于没清。2D 场景没有深度附件，
    // 这一位是空操作。
    gl.depthMask(true)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.depthMask(false)
    // [we-scene patch] 帧间隔（g_Frametime）。用场景时间差分而非 performance.now()，
    // 与 g_Time 同源，暂停/限帧时不会算出虚高的 dt。异常值（首帧、跳变、标签页
    // 切回的巨大间隔）钳到 [1/1000, 1/10]：cursorripple 的冲量与 dt 成正比，
    // 一个 2 秒的 dt 会拍出一道贯穿全屏的假波纹。
    if (lastFrameTimeStamp >= 0) {
      const dt = time - lastFrameTimeStamp
      lastFrametime = dt > 0 && dt < 1 ? dt : Math.min(0.1, Math.max(0.001, dt || 1 / 60))
    }
    lastFrameTimeStamp = time
    const cam = buildCamera(scene, outputWidth, outputHeight, fit, alignX, alignY)
    // [we-scene patch] 本帧灯光（场景灯光对象的可见性/颜色/强度可能被脚本或用户
    // 属性逐帧改：2890473419 的「光源3」强度挂音频响应脚本、三盏灯的颜色与开关
    // 都是用户属性）。相机建好后按通道各算一次，供所有 LIGHTING 层的绘制使用：
    // `l*` 灯（V1 通道）给 genericimage4 那代，`point` 灯（老通道）给 genericimage2。
    lightCtrl.setSceneLights({
      v1: collectSceneLights(scene.layers, cam, 'v1'),
      legacy: collectSceneLights(scene.layers, cam, 'legacy'),
    })
    shadowSys.prepareAndRender(scene, textures, cam, lightCtrl.getSceneLights(), width, height, time)
    let viewProj = mat4Multiply(cam.projection, cam.view)
    ffbStamp++
    sceneCanvasW = width
    sceneCanvasH = height

    // ---- 场景级视差（cameraparallax）+ 对象级视差基准 ----
    const parRaw = general.cameraparallax
    const parEnabled = parRaw === true || (parRaw !== null && typeof parRaw === 'object' && parRaw.value === true)
    const ptr = readPointer()
    // 指针：mirage 存 [0,1]；legacy 存 [-1,1]（与旧 amount×viewW 合成一致）。
    if (ptr) {
      if (parallaxCtx.mode === 'mirage') {
        parallaxState.x = ptr.u
        parallaxState.y = ptr.v
      } else {
        parallaxState.x = ptr.u * 2 - 1
        parallaxState.y = ptr.v * 2 - 1
      }
    }
    // 视差只在 cameraparallax 开启时生效。
    // 我曾自作主张给所有场景加了一个 0.02 的「默认对象视差基准」，理由是
    // 「作者显式给图层设了 parallaxDepth 就一定想要视差效果」——这个判断是错的。
    // 全库 109 个没开视差的壁纸里 41 个有非零 parallaxDepth，但那是
    // WE 的**默认模板值**（拖一个图层进场景就是 1.0/1.0），不代表作者想让它动。
    // 作者想要伪 3D 效果时，会去开「摄像头视差」开关（全库 22 个场景明确开了）。
    // 关掉开关就意味着「所有层都不动」——包括对象视差。这是 WE 的标准语义。
    if (!cam.perspective && opts.parallax !== false && parEnabled) {
      // [we-scene patch] 这三个字段可能是 `{user, value}` 用户属性包装
      // （parse.js 的 resolveUserProps 按设计**保留包装、只就地解 .value**，
      // 下游一律读 `.value`）。原先直接 `typeof x === 'number'` 判断，包装对象
      // 一律落到默认值 —— 3195212886 的 mouseinfluence 作者设的是 **-0.35**
      // （负值 = 反向、幅度小），被当成默认 1 后算出 **960px** 的相机位移，
      // 正是「鼠标一动整个画面乱飘」。
      const numProp = (v, dflt) => {
        const raw = v !== null && typeof v === 'object' ? v.value : v
        return typeof raw === 'number' && Number.isFinite(raw) ? raw : dflt
      }
      const amount = numProp(general.cameraparallaxamount, 0)
      const influence = numProp(general.cameraparallaxmouseinfluence, 1)
      const delay = numProp(general.cameraparallaxdelay, 1)
      const parDt = time - lastParallaxTime
      lastParallaxTime = time
      const parAlpha = parDt > 0 ? 1 - Math.exp(-parDt / Math.max(0.05, delay)) : 1
      parallaxState.sx += (parallaxState.x - parallaxState.sx) * parAlpha
      parallaxState.sy += (parallaxState.y - parallaxState.sy) * parAlpha

      if (parallaxCtx.mode === 'mirage') {
        // Mirage（SceneUniformBinder.cpp:260-292）：mouse 直接乘 ortho×influence；
        // 层位移含 (origin−center) 静态项；depth 直接乘；无封顶。
        // 仅白名单壁纸（3233141951 等）启用——全库默认走下方 legacy。
        parallaxCtx.mx = (0.5 - parallaxState.sx) * cam.projW * influence
        parallaxCtx.my = (parallaxState.sy - 0.5) * cam.projH * influence
        parallaxCtx.amount = amount
        parallaxCtx.cx = cam.projW / 2
        parallaxCtx.cy = cam.projH / 2
        parallaxCtx.lx = 0
        parallaxCtx.ly = 0
      } else {
        // Legacy（全库默认）：相机固定，第 i 层平移 +(d/2)×parOff。
        // depth=0 → 完全不动（2974757317 全 depth=0 回归基准）；
        // 60px 封顶：amount→px 比例无从考证，统一压到「几十像素轻微浮动」。
        // XY 都取负：「朝指针方向看」——近景与鼠标反向漂。
        const strength = amount * influence
        const PARALLAX_MAX_PX = 60
        const rawOffX = parallaxState.sx * strength * cam.viewW
        const rawOffY = parallaxState.sy * strength * cam.viewH
        const over = Math.max(Math.abs(rawOffX), Math.abs(rawOffY)) / PARALLAX_MAX_PX
        const damp = over > 1 ? 1 / over : 1
        parallaxCtx.lx = -(rawOffX * damp)
        parallaxCtx.ly = -(rawOffY * damp)
        parallaxCtx.mx = 0
        parallaxCtx.my = 0
        parallaxCtx.amount = 0
      }
      parallaxCtx.active = true
    } else {
      parallaxCtx.active = false
      parallaxCtx.lx = 0
      parallaxCtx.ly = 0
    }

    // [we-scene patch] camerashake：相机整体抖动（全库 5 个场景开启）。
    // 与视差不同，抖动是**相机自身**位移（整个画面一起晃），所以右乘到 viewProj
    // 才是在世界空间平移 —— 写成左乘会落到投影后的 NDC 空间（全宽仅 2.0），
    // 几十像素的偏移被当成十几个屏幕宽，画面直接跑飞。
    let shakeM = null
    if (!cam.perspective && opts.shake !== false) {
      // 返回值已是世界像素（amp·min(viewW,viewH)·0.01，见 cameraShakeOffset 注释）
      const sh = cameraShakeOffset(general, time, cam.viewW, cam.viewH)
      if (sh && (sh.x !== 0 || sh.y !== 0)) {
        shakeM = mat4Translate(mat4Identity(), sh.x, sh.y, 0)
        viewProj = mat4Multiply(viewProj, shakeM)
      }
    }

    // [we-scene patch] perspective 图层的独立视图投影（2890473419 3D 卡片倾斜）。
    // 旗标由脚本 init 写入（thisLayer.perspective=true），挂载后任意帧出现都要
    // 即时生效，所以每帧探测。z=0 平面与正交逐像素重合（buildLayerPerspectiveVP），
    // 未旋转的层与普通层无缝对齐。相机抖动同样右乘，两个相机一起晃。
    let viewProjPersp = null
    perspEye = null
    if (!cam.perspective) {
      for (const l of scene.layers) {
        if (!l.perspective || l.destroyed) continue
        const lp = buildLayerPerspectiveVP(cam, general)
        if (lp) {
          viewProjPersp = shakeM ? mat4Multiply(lp.viewProj, shakeM) : lp.viewProj
          perspEye = lp.eye
        }
        break
      }
    }
    lastFrameMats = { cam, viewProj, viewProjPersp }
    let compositeHistory = null
    let compositeJitter = null
    if (fsrCtrl.getTarget()) {
      compositeHistory = fsrCtrl.fsrCompositeHistory(fsrFrame, viewProj, time, fit, !!roiRectsLocal)
      compositeJitter = fsrCtrl.getModsCache().fsr31Jitter(compositeHistory.sample, width, outputWidth)
      const [dx, dy] = compositeJitter.offset
      const clipOffset = mat4Translate(mat4Identity(), 2 * dx / width, 2 * dy / height, 0)
      viewProj = mat4Multiply(clipOffset, viewProj)
      if (viewProjPersp) viewProjPersp = mat4Multiply(clipOffset, viewProjPersp)
    }

    // [we-scene patch] 把归一化指针换算成世界像素并写回指针源。
    // 必须在这里做（而非宿主侧）：cam 每帧由 buildCamera 构造，只在帧内可得。
    // 补偿恒为 0：视差改成纯分层效果后**相机不再平移**，画面整体没有位移，
    // 减去 layerParallaxScale 反而会让指针与画面错开一个视差量。
    if (pointerProvider) {
      const src = typeof pointerProvider === 'function' ? pointerProvider() : pointerProvider
      if (src && typeof src.syncWorld === 'function') {
        src.syncWorld(cam, 0, 0)
      }
    }

    // [we-scene patch] 首帧一次性诊断：容器效果画布的解析/门控状态（音频可视化不可见时定位用）
    if (!containerDiagDone) {
      containerDiagDone = true
      const cs = (scene.layers || []).filter((l) => l.isContainer)
      const candidates = cs.filter((l) => (l.effects || []).some((e) => e.visible) && !l.hasChildren)
      const resolved = candidates.filter((l) => (l.effects || []).some((e) => (e.materialPasses || []).length > 0))
      diag(
        `containers total=${cs.length} canvasCandidates=${candidates.length} passesResolved=${resolved.length}` +
          ` names=${candidates.slice(0, 4).map((l) => l.name || '?').join('/')}`,
      )
    }
    // [we-scene patch] 跨层合成源：必须先于主循环跑完（渲染顺序 = 数组顺序，
    // 源层可能排在引用方后面），结果落进各自独占的 FBO 供引用方采样。
    await renderCompositeSources(scene, textures, cam, width, height, time)
    // [we-scene patch] 组渲染目标：带子层且挂了效果的容器，效果作用在**子层合成图**上。
    // 先把这些容器的子孙 id 收集起来，主循环里跳过它们（改由容器统一渲染）。
    // 必须收孙层：3787937755 眼睛/手挂在身子下面，组容器的 childIds 只有身子。
    // 全库 15 个这类容器 / 9 个壁纸；3264246690 的三条 DANGER 胶带就是
    // 「容器挂 scroll + 子层出图」，此前整组被跳过，胶带完全静止。
    const layerById = new Map()
    for (const l of scene.layers) if (l.id !== undefined) layerById.set(l.id, l)
    const groupChildIds = new Set()
    const groupContainers = []
    for (const layer of scene.layers) {
      if (!layer.visible || layer.destroyed || !layer.isContainer || !layer.hasChildren) continue
      // [3448845950] 带效果槽且有显式 size 的 composelayer（即便当前效果全关）仍走组 FBO，
      // 以维持容器矩形对子层的裁剪边界（669 长条框 1380x1000 裁掉左滑隐藏的长条阴影 90）。
      const hasBoundedFx = (layer.effects || []).length > 0 && Number(layer.size?.[0]) > 0 && Number(layer.size?.[1]) > 0
      if (!hasBoundedFx && !(layer.effects || []).some((e) => e.visible)) continue
      const kids = layer.childIds || []
      if (kids.length === 0) continue
      groupContainers.push(layer)
      collectGroupDescendantIds(layer, layerById, groupChildIds)
    }
    // [we-scene patch] 粒子每帧推进：在图层迭代前统一推进所有粒子系统（dt 由宿主管理）。
    // 必须在渲染之前完成，以免粒子位置在帧内不一致。
    if (particleAdvanceFn) {
      try { particleAdvanceFn() }
      catch (e) { diag('particle advance error: ' + (e && e.message)) }
    }
    // 透视场景：天空盒先画（当背景），再画恒星/UI。没有深度缓冲排序时
    // 天空盒若按 scene.json 顺序排在星星后面，会把三星盖住。
    const drawLayers = cam.perspective
      ? scene.layers.slice().sort((a, b) => Number(!!b.isSkybox) - Number(!!a.isSkybox))
      : scene.layers
    // 供 `_rt_Reflection` 找回 `reflected: true` 的模型层（见 renderReflectionPass）
    frameLayers = drawLayers
    let fsrUsedThisFrame = false
    const fsrPresented = fsrFrame?.layers && fsrCtrl.renderFsrFrame(fsrFrame, cam, viewProj, width, height, time, fit)
    if (fsrPresented) fsrUsedThisFrame = true
    if (fsrFrame?.layers && !fsrPresented) {
      fboSys.ensureMsaaTarget(width, height)
      bindFinal()
      gl.viewport(0, 0, width, height)
      gl.clearColor(...frameClearColor)
      gl.depthMask(true)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.depthMask(false)
    }
    if (!fsrPresented) for (const layer of drawLayers) {
      if (compositeHistory && layer === fsrFrame.textBoundary) {
        const overlay = hdrActive ? fboSys.ensureHdrTarget(outputWidth, outputHeight) : null
        fsrUsedThisFrame = fsrCtrl.presentCompositeFsr(fsrFrame, compositeHistory, viewProj, compositeJitter.offset,
          compositeJitter.phaseCount, cam, outputWidth, outputHeight, overlay?.fbo)
        compositeHistory = null
        fsrCtrl.clearTarget()
        fsrCtrl.setMipBias(0)
        width = sceneCanvasW = outputWidth
        height = sceneCanvasH = outputHeight
        viewProj = lastFrameMats.viewProj
        viewProjPersp = lastFrameMats.viewProjPersp
        ffbStamp++
      }
      // destroyed：thisScene.destroyLayer 的墓碑。visible 字段脚本的
      // `return value` 可能在拆层的同一帧把 visible 写回 true
      // （3786330502 开场淡出），墓碑必须比写回更硬。
      // [we-scene patch] 但**被引用的空 composelayer 源必须先回读再跳过**。
      // 这些层就是靠 visible:false 才不出现在画面上的纯素材（renderCompositeSources
      // 的注释也写了「源层几乎都是 visible:false」），可 z 序回读的钩子
      // captureEmptyComposeAtZOrder 挂在下面 isContainer 分支里，被这一行提前
      // continue 掉，于是 `_rt_imageLayerComposite_<id>_a` 永远进不了 compositeFBOs，
      // resolveTextureName 回退成 inputFBO（引用方自己的链输入）。clipping_mask
      //   albedo.rgb = ApplyBlending(mode, albedo.rgb, clip.rgb, mask * albedo.a * u_alpha)
      // 于是拿白底胶囊自己当 clip，白混白 = 一块矩形白板盖在卡片外
      // （2938612768 音条左侧白块）。全库 23 个空 composelayer 源里有 6 个是这种
      // visible:false 形态（2938612768 / 2974757317 各 3 个），另 17 个恰好
      // visible:true 才一直是对的。destroyed 墓碑不放行：那是层已经不存在了。
      if (layer.destroyed) continue
      // perspective 图层换透视 VP（z=0 与正交逐像素重合，见 buildLayerPerspectiveVP）。
      const layerVP = layer.perspective && viewProjPersp ? viewProjPersp : viewProj
      if (!layer.visible) {
        if (pendingEmptyCompose.has(layer.id)) {
          await captureEmptyComposeAtZOrder(layer, textures, cam, layerVP, width, height, time)
        }
        continue
      }
      // [we-scene patch] 全屏后期：无可见效果的分隔层仍跳过（2134765860 一堆空
      // fullscreenlayer）。有 waterripple/pulse/godrays 的必须画，回读走
      // usePassthrough → drawBackdropToFBO。再整层 continue 就是静图（973101892）。
      if (layer.isPostProcess && !(layer.effects || []).some((e) => e.visible)) continue
      // [we-scene patch] 后处理关档：整屏后期层整层跳过。这类层的内容全部由
      // 效果链生成（基础贴图常为空/白底），效果直通后裸画 quad 就是白块。
      if (!effectsEnabled && layer.isPostProcess) continue
      // 组渲染目标的子层：由所属容器在自己的位置统一画（见下方 renderContainerGroup）
      if (groupChildIds.has(layer.id)) continue
      if (layer.isPostProcess && cam.perspective) {
        // 3D 透视场景中的 fullscreenlayer / fullscreen 模型层（如 neon_sunset cloudsbg）：
        // 若按 3D 透视 origin=[0,0,0] 与 eye=[0,0,0] 投影会被近裁剪面吞掉，必须切到 2D 全屏正交。
        const postCam = {
          view: mat4Identity(),
          projection: mat4Ortho(0, width, 0, height, -10000, 10000),
          eye: [0, 0, 0],
          projW: width,
          projH: height,
          offX: 0,
          offY: 0,
          viewW: width,
          viewH: height,
          perspective: false,
        }
        const savedOrigin = layer.origin
        const savedSize = layer.size
        const savedScale = layer.scale
        const savedAngles = layer.angles
        layer.origin = [width / 2, height / 2, 0]
        layer.size = [width, height]
        layer.scale = [1, 1, 1]
        layer.angles = [0, 0, 0]
        try {
          await renderLayer(layer, textures, postCam, postCam.projection, width, height, time)
        } finally {
          layer.origin = savedOrigin
          layer.size = savedSize
          layer.scale = savedScale
          layer.angles = savedAngles
        }
        continue
      }
      if (layer.isContainer) {
        // composelayer 的子层已拆成世界坐标独立渲染，容器自身无内容。
        // 但「空容器 + 图层效果」是 WE 音频可视化的标准做法（全库 186 处：
        // 示波器 / Simple_Audio_Bars / audio_ring 都挂在无子层的容器上），
        // 这种容器要按「透明画布」参与效果链，否则波形/音频条整组不可见。
        const hasVisibleEffects = (layer.effects || []).some((e) => e.visible)
        if (!hasVisibleEffects) {
          // 空 composelayer 被当成合成源时：在这一刻回读身后画面，再跳过自身绘制。
          await captureEmptyComposeAtZOrder(layer, textures, cam, layerVP, width, height, time)
          continue
        }
        if (layer.hasChildren) {
          // 带子层：走组渲染目标（子层 → 组 FBO → 效果链 → 合成）
          if ((layer.childIds || []).length > 0) {
            await renderContainerGroup(layer, scene, textures, cam, layerVP, width, height, time)
          }
          continue
        }
      }
      if (layer.particle) {
        // [we-scene patch] 粒子图层：按图层 z 序渲染（由 particleRenderByLayer 渲染贴合的粒子系统）。
        // 不再「全部堆在最后」，而是**在图层迭代的正确位置**渲染，确保粒子与场景层正确穿插。
        // 例如雨景的底层雨滴（layer.id=12）渲染在人物层（layer.id~30）之前，人物不被雨幕遮挡。
        if (particleRenderByLayer) {
          try { await particleRenderByLayer(layer.id, cam, layerVP, width, height) }
          catch (e) { diag('particle render error: ' + (e && e.message)) }
        }
        continue
      }
      // [we-scene patch] 视锥裁剪：完全落在可见窗口外的图层不必渲染。
      // 作者常放超出屏幕的大图供视差平移（3113287126 的背景层 quad 达 8289×1554，
      // 而屏幕只有 3840 宽），这些层的效果链 FBO 会按整层尺寸分配 —— 跳过屏外层
      // 既省显存与逐 pass 开销，也不会改变画面（屏外内容本就被裁掉）。
      if (camCtrl.isLayerOffscreen(layer, cam)) continue
      roiGateLastFrame++
      // [we-scene patch] ROI 图层裁剪（V5 方案 E）：与全部遮挡可见矩形都不相交的层
      // 跳过。与视锥裁剪同一位置（合成源/容器/粒子分支都在它之前各自处理，
      // 本判定只作用于普通图层渲染 —— 与既有裁剪语义一致，不越界）。
      if (roiRectsLocal && camCtrl.isLayerOutsideRoi(layer, cam, roiRectsLocal)) {
        roiCullLastFrame++
        roiCullTotal++
        continue
      }
      await renderLayer(layer, textures, cam, layerVP, width, height, time)
    }
    // [we-scene patch] camerafade 幕布：实现为「最后叠一层由不透明渐变到全透明的
    // clearcolor 幕布」，而不是改每层的 alpha：后者要穿透效果链、且会把「层自身
    // alpha 参与的混合」算错；幕布只影响最终像素，整屏淡入观感一致。
    // **默认不播**：官方文档对 camerafade 的定义是「相机切换路径时的淡入」，不是
    // 挂载开场淡入 —— 曾按开场淡入误读，127/128 个壁纸加载完成后还要先黑 1 秒，
    // 观感等于加载变慢。现在只有宿主显式 fade:true 才进入这里；时长 1.0s 仍是
    // 观感近似、无数据出处（可用 opts.fadeDuration 覆盖）。
    // 时间基准用 time（main.ts 传的是 (now-start)/1000，自挂载起算），首帧即 0。
    if (fadeEnabled(general) && time < fadeDuration) {
      const k = Math.max(0, Math.min(1, time / fadeDuration))
      // smoothstep 收尾更柔和；1-k 是幕布不透明度（k=0 全遮、k=1 全透）
      const cover = 1 - k * k * (3 - 2 * k)
      if (cover > 0.002) {
        const cc = parseVec3Local(general.clearcolor || '0 0 0')
        gl.useProgram(copyProg)
        gl.enable(gl.BLEND)
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        bindFinal()
        gl.viewport(0, 0, width, height)
        gl.bindVertexArray(vao)
        uploadQuad('pass', PASS_QUAD)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, whiteTex)
        gl.uniform1i(copyUni.tex, 0)
        gl.uniform4f(copyUni.color, cc[0], cc[1], cc[2], cover)
        // 复位帧矩形：copyProg 是共享的，残留上一层的子矩形会让幕布只取一格
        setFrameBasis(copyUni, null)
        // 幕布走普通 alpha 混合，同样要清掉上一层的 Screen/Multiply 预处理
        if (copyUni.blendPrep !== null && copyUni.blendPrep !== undefined) {
          gl.uniform1i(copyUni.blendPrep, 0)
        }
        gl.uniformMatrix4fv(copyUni.mvp, false, IDENT_M4)
        gl.drawArrays(gl.TRIANGLES, 0, 6)
      }
    }
    // [we-scene patch 2026-10-12] **contain 的 letterbox 遮罩：设计矩形之外一律画
    // clearcolor**。fit=contain（「完整显示」）时可视窗口比设计矩形大（fitWindow 的
    // 加高/加宽分支，例如 5120×1440 场景在 16:9 窗口得 5120×2880），而场景里
    // **超出设计矩形的层内容照旧会画出来** —— 3264246690 的人物网格 y 到 2059、
    // 斜向 DANGER 胶带端部 y 跨 −186..1812，全部落在设计矩形（0..1440）之外，于是
    // 在上下黑边里露出「人物下半身浮在灰底上」的画面。用户看到的「适配完整显示时
    // 人物后面的图层比例不对」正是这个：设计矩形只有 5120×1440，背景层当然止步于
    // 1440，而 puppet 继续往下画。
    // WE 的原生语义里场景是先渲染到**设计尺寸**的画布、再按 fit 合成进窗口的 ⇒
    // 设计矩形之外的内容根本不存在于最终画面；这里按设计矩形的屏幕矩形把四边盖回
    // clearColor，得到同一张最终图（只动帧末像素，不碰任何 FBO/效果链/puppet 变换）。
    // 实现用「限制 viewport + 全屏纯色 quad」而不是 gl.scissor：本文件的屏幕空间
    // gl.viewport 调用点散布（1110/2785/2857/3084/3098/3617/3738/3779/4096/4142/
    // 4175/4460 等），一旦开启 scissor 就会误裁所有 FBO pass；此处只在帧末把几块
    // 轴对齐矩形刷成纯色，副作用最小。只对 contain 生效：cover 的「peek 溢出」是
    // 本仓有意为之的取景（view 可以超出设计矩形），不能被遮掉。
    if (fit === 'contain' && !cam.perspective && cam.viewW > 0 && cam.viewH > 0) {
      const rects = letterboxBands(cam.viewW, cam.viewH, cam.offX, cam.offY, cam.projW, cam.projH, width, height)
      if (rects.length) {
        const cc = frameClearColor || [0, 0, 0, 1]
        gl.useProgram(copyProg)
        gl.enable(gl.BLEND)
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        bindFinal()
        gl.bindVertexArray(vao)
        uploadQuad('pass', PASS_QUAD)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, whiteTex)
        gl.uniform1i(copyUni.tex, 0)
        gl.uniform4f(copyUni.color, cc[0], cc[1], cc[2], 1)
        setFrameBasis(copyUni, null)
        if (copyUni.blendPrep !== null && copyUni.blendPrep !== undefined) {
          gl.uniform1i(copyUni.blendPrep, 0)
        }
        gl.uniformMatrix4fv(copyUni.mvp, false, IDENT_M4)
        for (const r of rects) {
          gl.viewport(r[0], r[1], r[2], r[3])
          gl.drawArrays(gl.TRIANGLES, 0, 6)
        }
        gl.viewport(0, 0, width, height)
      }
    }
    // [we-scene patch] MSAA resolve：图层+camerafade 都画进了多重采样缓冲，
    // 这里解析回默认帧缓冲。之后的 bloom / FXAA 走的都是单采样画布路径，
    // 与 aaMode=off 完全一致（captureBackdrop 的 copyTexImage2D 也要求如此）。
    // HDR 没有 MSAA 目标（场景在 fp16 FBO），跳过；最后由 tonemap 落到画布。
    if (!hdrActive) fboSys.resolveMsaa(width, height)
    // [we-scene patch] 内置 Bloom 后期（general.bloom）。必须最后跑：它吃的是
    // 「本帧最终画面」（含 camerafade 幕布），与 WE 的整屏后期位置一致。
    // strength ≤ 0.001 时 WE 原 shader 三段全部直通/零输出，等价无 bloom。
    // 后处理关档（effectsEnabled=false）时整个跳过 —— Bloom 也是后处理。
    const bloom = effectsEnabled ? bloomPostParams(general) : null
    if (!bloomDiagDone) {
      bloomDiagDone = true
      diag(
        bloom
          ? `bloom post: on strength=${bloom.strength} threshold=${bloom.threshold} iter=${bloom.iterations} radius=${bloom.radius} damp=${bloom.damp} hdr=${bloom.hdr}`
          : 'bloom post: off',
      )
    }
    if (bloom && bloom.strength > 0.001) {
      fboSys.applyBloomPost(bloom, width, height)
    }
    // [we-scene patch] HDR combine/tonemap：把 fp16 场景（含 bloom 的 >1 高光）
    // 映射回 SDR 默认画布。禁混合、全屏覆盖写；[0,1] 恒等，仅高光 rolloff。
    // 必须在 bloom 之后、FXAA 之前（FXAA 吃已色调映射的 SDR 画面）。
    if (compositeHistory) {
      fsrUsedThisFrame = fsrCtrl.presentCompositeFsr(fsrFrame, compositeHistory, viewProj,
        compositeJitter.offset, compositeJitter.phaseCount, cam, outputWidth, outputHeight)
      fsrCtrl.clearTarget()
      width = outputWidth
      height = outputHeight
    } else if (hdrActive && fboSys.getHdrSceneFbo()) {
      gl.useProgram(tonemapProg)
      gl.disable(gl.BLEND)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, width, height)
      gl.bindVertexArray(vao)
      uploadQuad('pass', PASS_QUAD)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, fboSys.getHdrSceneFbo().tex)
      gl.uniform1i(tonemapUni.tex, 0)
      if (tonemapUni.mvp) gl.uniformMatrix4fv(tonemapUni.mvp, false, IDENT_M4)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
    }
    // [we-scene patch] FXAA 抗锯齿：帧末最后一趟，吃「最终画面」（含 bloom）。
    // HDR 时画面已 tonemap 到默认画布，这里从画布直接回读（不能用 captureBackdrop，
    // 那在 HDR 下返回未映射的 fp16 场）。
    if (aaMode === 'fxaa' && !fsrUsedThisFrame) {
      let sceneTex
      if (hdrActive) {
        sceneTex = fboSys.captureHdrCanvasBackdrop(width, height)
      } else {
        sceneTex = fboSys.captureBackdrop(width, height)
      }
      gl.useProgram(fxaaProg)
      gl.disable(gl.BLEND)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, width, height)
      gl.bindVertexArray(vao)
      uploadQuad('pass', PASS_QUAD)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, sceneTex)
      gl.uniform1i(fxaaUni.tex, 0)
      gl.uniform2f(fxaaUni.texel, 1 / width, 1 / height)
      gl.uniformMatrix4fv(fxaaUni.mvp, false, IDENT_M4)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
    }
    gl.bindVertexArray(null)
    fboSys.pruneUnusedFbos()
  }

  // [we-scene patch] 跨层合成源：把被 `_rt_imageLayerComposite_<id>_a` 引用的对象
  // 预渲染到**各自独占**的 FBO，供引用方在自己的效果链里采样。
  // WE 的「图层作为纹理」：作者把一层设成 visible:false 当纯素材（封面、遮罩），
  // 另一层引用它跑完效果链后的合成结果。全库 92 处引用 / 22 个壁纸。
  // 三个必须绕开的坑（README「已知未实现」记过两次失败尝试）：
  // 1. **不能共用乒乓 fboA/fboB。** 那两个按尺寸缓存、被所有图层共享，源层跑完
  //    效果链后结果还留在乒乓上，引用方进来第一件事就是 clear 它 —— 之前
  //    「让素材层照常渲染再登记 FBO」就是这么整屏全白的。这里给每个源层
  //    `getFBO(w, h, 'lc:'+id)` 独占一块：fboCache 按 `tag|WxH` 缓存，
  //    tag 唯一就不会被任何人抢走。窗口改尺寸后本帧没用到的旧尺寸会回收。
  //    前缀 `lc:` 避开效果自定义 FBO 的名字空间。
  // 2. **必须绕开 visible 与 offscreen 两道门。** 源层几乎都是 visible:false
  //    （主循环第一行就 continue），且常被摆在取景外（2938612768 的三张默认封面
  //    origin 是 -418,-573）。所以这里不走主循环，直接调 renderLayer。
  // 3. **必须先于引用方跑完。** 渲染顺序就是 scene.layers 数组顺序，源层完全可能
  //    排在引用方后面，所以这趟预渲染放在主循环之前。
  // 用「以源层矩形为视口」的局部相机（同 renderContainerGroup 的 groupCam），
  // 并把 origin 挪到视口中心 —— 源层的世界坐标就此完全不参与，屏外也无所谓。
  // 合成纹理名 → 对象 id。名字来自 scene 数据，一帧里会反复扫，按字符串记住解析结果。
  // -1 = 不是合成名（避免下次再跑正则）。对象 id 可以是 0，不能拿 0 当哨兵。
  const compositeIdCache = new Map()
  function compositeObjectId(n) {
    if (typeof n !== 'string') return -1
    let id = compositeIdCache.get(n)
    if (id === undefined) {
      const m = /^_rt_imageLayerComposite_(\d+)_[a-z]$/.exec(n)
      id = m ? Number(m[1]) : -1
      compositeIdCache.set(n, id)
    }
    return id
  }
  async function renderCompositeSources(scene, textures, cam, width, height, time) {
    compositeFBOs.clear()
    pendingEmptyCompose.clear()
    // [we-scene patch 2026-09-14] 先把**上一帧**按 z 序捕获的 copybackground 源
    // 填回来：引用它们的层（2464842912 的 107 遮罩层）可能排在它们之前绘制，
    // 预渲染阶段拿不到当帧成品 —— 差一帧，对流光盘带这类自走动画无感。
    for (const [n, fbo] of zOrderComposePersist) compositeFBOs.set(n, fbo)
    // 扫描所有 pass 的贴图槽与 bind，收集被引用的对象 id
    const wanted = new Map() // objectId(number) → Set<完整纹理名>
    // 自引用（引用方 id === 被引用 id）的层：见下方循环里的说明，不预渲染
    const selfRefIds = new Set()
    let noteOwner = null
    const noteName = (n) => {
      const oid = compositeObjectId(n)
      if (oid < 0) return
      if (noteOwner !== null && oid === noteOwner) selfRefIds.add(oid)
      let set = wanted.get(oid)
      if (!set) { set = new Set(); wanted.set(oid, set) }
      set.add(n)
    }
    for (const layer of scene.layers || []) {
      noteOwner = layer.id
      for (const eff of layer.effects || []) {
        if (!eff.visible) continue
        // scene.json 侧的贴图槽（作者在编辑器里填的）
        for (const p of eff.passes || []) {
          for (const t of p.textures || []) noteName(t)
          // [we-scene patch 3243449890] **属性槽被顶掉的原槽贴图也要算引用。**
          // parse 把 `usertextures` 绑定的槽名换成了属性名（`newproperty58`），原名
          // 只留在 textureFallbacks 里；用户没选图时渲染端正是回落到这个名字采样
          // （见下方 ov.textureFallbacks 那段）。漏掉它 → 合成源永远不预渲染 →
          // resolveTextureName 落 inputFBO 兜底：3243449890 的四块三角拿自己的
          // 白底占位当 clip，`ApplyBlending` 出来仍是纯白，而 WE 里这四块是
          // 「背景蒙版」层的合成图（身后画面）。全库 18 张 / 143 槽是同一结构
          // （`$mediaThumbnail -> _rt_imageLayerComposite_*` 的封面槽占大头）。
          for (const t of p.textureFallbacks || []) noteName(t)
        }
        // effect.json 侧的 bind（binds 挂在 materialPasses 上，不是 scene 的 passes）
        for (const mp of eff.materialPasses || []) {
          for (const b of mp.binds || []) noteName(b && b.name)
          for (const t of mp.textures || []) noteName(t)
        }
      }
      // [we-scene patch] 3D 模型材质 / generic4 网格也允许把 `_rt_imageLayerComposite_*`
      // 当漫反射/参数贴图（如 3509243656 的天空盒 #331 ← #589、导航盘 #436 ← #433）。
      noteName(layer.textureName)
      for (const tn of layer.meshCompositeNames || []) noteName(tn)
      if (layer.meshMaterial) {
        for (const t of layer.meshMaterial.textures || []) noteName(t && t.rtName)
      }
      for (const sp of layer.meshMaterials || []) {
        if (!sp) continue
        for (const t of sp.textures || []) noteName(t && t.rtName)
      }
    }
    // 清理上一帧遗留、这一帧已没人引用的 z 序成品
    for (const n of [...zOrderComposePersist.keys()]) {
      let used = false
      for (const set of wanted.values()) {
        if (set.has(n)) { used = true; break }
      }
      if (!used) zOrderComposePersist.delete(n)
    }
    if (wanted.size === 0) return
    // [we-scene patch 2026-09-21] **合成源必须按依赖顺序预渲染：被引用者先做。**
    //
    // `wanted` 是按**图层顺序**插入的，而图层的 z 序与依赖方向常常相反：引用方
    // 通常排在前面（本墙 13 → 107 → 94）。按插入顺序走，预渲染 107 时
    // `compositeFBOs` 里还没有 `_rt_imageLayerComposite_94_a`，`resolveTextureName`
    // 返回 null → blend pass 的 `g_Texture1` 落到 sampler 声明里的 `default`
    // （`materials/effects/blend.json` 用的是 `util/white`）→ `A × 白 = A`，
    // 上游那层的 multiply 等于没乘。
    //
    // 现场（2464842912）：107 的 multiply 本该乘上 Beam 的近黑合成图、把遮罩项压成 0，
    // 于是下游 ColorDodge 应当是**惰性**的（作者工坊图：轮拱 34.2 / 车身 68.9，
    // 与原画 32.2 / 60.1 齐平）。顺序反了以后 `composite107 = 遮罩原文` →
    // ColorDodge 把整片剪影打到过曝：实测轮拱 **140.7**（11 帧 140.6~141.1，稳定）
    // / 车身 115.6，即 4.4× / 1.9×。
    // 判据：合成源的预渲染顺序必须是其引用关系的拓扑序。
    const depOrder = (() => {
      const ids = [...wanted.keys()]
      const deps = new Map()
      for (const oid of ids) {
        const l = (scene.layers || []).find((x) => x.id === oid)
        const set = new Set()
        if (l) {
          const scan = (v) => {
            if (typeof v === 'string') {
              const d = compositeObjectId(v)
              if (d >= 0 && d !== oid && wanted.has(d)) set.add(d)
            } else if (Array.isArray(v)) {
              v.forEach(scan)
            }
          }
          for (const eff of l.effects || []) {
            if (!eff.visible) continue
            for (const p of eff.passes || []) {
              for (const t of p.textures || []) scan(t)
              // 属性槽的原槽贴图同算依赖（与上面的 noteName 同一理由）：源层之间的
              // 引用方向决定了预渲染顺序，漏了 fallback 这一路，拓扑序会退化成插入序。
              scan(p.textureFallbacks)
            }
            for (const mp of eff.materialPasses || []) {
              for (const b of mp.binds || []) scan(b && b.name)
              for (const t of mp.textures || []) scan(t)
            }
          }
          scan(l.textureName)
          scan(l.meshCompositeNames)
          if (l.meshMaterial) {
            for (const t of l.meshMaterial.textures || []) scan(t && t.rtName)
          }
          for (const sp of l.meshMaterials || []) {
            if (sp) for (const t of sp.textures || []) scan(t && t.rtName)
          }
        }
        deps.set(oid, set)
      }
      const out = []
      const state = new Map()
      const visit = (oid) => {
        const st = state.get(oid) || 0
        if (st !== 0) return // 1 = 正在访问（环）：自引用已单独筛掉，这里直接跳过
        state.set(oid, 1)
        for (const d of deps.get(oid) || []) visit(d)
        state.set(oid, 2)
        out.push(oid)
      }
      for (const oid of ids) visit(oid)
      return out
    })()
    for (const oid of depOrder) {
      const names = wanted.get(oid)
      const src = (scene.layers || []).find((l) => l.id === oid)
      if (!src || src.particle || src.isPostProcess) continue
      // [we-scene patch] **自引用**（层在自己的效果链里引用自己的合成结果）不预渲染。
      // 全库 26 处，形态是 blur / godrays 这类「取当前链上画面再叠一层」的效果
      // （1444077782 的 Fullscreen、1457581889 的 Compose、1937925563 的可视化条）。
      // 这时该给的是**当前 pass 的链输入**，也就是 resolveTextureName 的
      // inputFBO 回退路径；若在这里预渲染一份「跑完整条效果链」的副本再喂回去，
      // 整条链会被施加两遍。跳过即可，回退路径已是正解。
      if (selfRefIds.has(oid)) continue
      // [we-scene patch] **无内容的空 composelayer 不能在这里预渲染。**
      // WE 语义里 composelayer 是「捕获身后已渲染画面」的画布。本函数跑在主循环
      // 之前，画布只有 clearcolor，预渲染只会产出一张全透明图。clipping_mask
      //   albedo.rgb = ApplyBlending(mode, albedo.rgb, clip.rgb, mask * albedo.a * u_alpha)
      // 喂全透明 clip（rgb=0）会把图层混成一块**不透明色块**；回退 inputFBO
      // 则 clip≈白底三角自身，BLENDMODE 5 仍是白块。
      // 2902406982 的 8 个「三角」层引用 6 个空的「三角模块」就是这个结构。
      // 正解：登记进 pendingEmptyCompose，等主循环走到该层 z 序再
      // captureEmptyComposeAtZOrder 回读。带模型的源不受影响，仍走下方预渲染。
      const srcImage = typeof src.image === 'string' ? src.image : ''
      const isEmptyCompose = src.isContainer && !src.hasChildren &&
        srcImage.indexOf('models/util/composelayer') === 0 &&
        !(src.effects || []).some((e) => e.visible)
      // [we-scene patch 2026-09-14] **copybackground 源同样不能在预渲染里做**：
      // 它的内容 = 身后已渲染画面（再套 scroll/transform 等效果链），而本函数跑在
      // 主循环之前、画布只有 clearcolor —— 预渲染出来是一张空图。
      // 2464842912 的 Beam（copybackground + scroll，实心 32×32 ×19.97）就是这样：
      // 它是「流光盘带」的本体，被 107 遮罩层的 blend 引用、再被主图层 ColorDodge
      // 叠到车身上。预渲染拿到空图 → 流光整段消失（只剩静态剪影）。
      // 正解同空 composelayer：登记进 pendingEmptyCompose，主循环走到该层 z 序时
      // 连效果链一起做（captureEmptyComposeAtZOrder 里走 renderLayer）。
      // [we-scene patch 2748169441] **但这只对「自己没有内容」的 copybackground 层成立**。
      // scene.json 里 `copybackground` 是编辑器的一个开关，作者给**有贴图的整幅画面层**
      // 也会写 true（2748169441 的 7 个时段美术层：`models/下午16-18.json` +
      // `materials/…` 贴图 + copybackground:true + solid:true）。
      // 这类层的**可见路径**画的是自己的贴图（`texObj = !layer.solid && layer.textureName`
      // 命中，主循环里 copybackground 根本不参与内容选择）；只有合成源这条路按
      // 「内容 = 身后画面」处理，于是 366 的六个 blend 全部把**同一张身后画面**
      // 混进来 —— `_rt_imageLayerComposite_{24,28,32,36,40,339,351}_a` 六张内容完全
      // 相同（同一时刻逐点采样一致），时段美术永远切不过去：白天也显示 1-4 点那张
      // 夜景（它自带一块大白斑），夜间灯/pulse 也永远盖不上。
      // 判据与可见路径同源：**层有真贴图（!solid && textureName）时按自己的内容预渲染**。
      // 无贴图的实心/空容器（Beam 那种 32×32 solid）仍走 z 序回读，行为不变。
      const hasOwnContent = !src.solid && !!src.textureName
      const needsZOrderBackdrop = !!src.copybackground && !hasOwnContent
      if (isEmptyCompose || needsZOrderBackdrop) {
        pendingEmptyCompose.set(oid, names)
        continue
      }
      // 3D 透视场景下（如 3509243656 的 #589 4096×2048×0.00066、#433 5×5×0.009），
      // scale 是米制世界缩小因子而非贴图缩放；按 src.size 原样建合成 FBO 并用单位视图矩阵
      // 正交渲染，避免被缩成 3×1 或当成 1×1 跳过。
      const perspPixelScale = !!(cam && cam.perspective) && (
        Math.abs(src.size[0] * (src.scale[0] || 1)) < Math.max(4, Math.abs(src.size[0]) * 0.1) ||
        Math.abs(src.size[1] * (src.scale[1] || 1)) < Math.max(4, Math.abs(src.size[1]) * 0.1)
      )
      const effScaleX = perspPixelScale ? (Math.sign(src.scale[0]) || 1) : (src.scale[0] || 1)
      const effScaleY = perspPixelScale ? (Math.sign(src.scale[1]) || 1) : (src.scale[1] || 1)
      const swRaw = Math.max(1, Math.round(Math.abs(src.size[0] * effScaleX)))
      const shRaw = Math.max(1, Math.round(Math.abs(src.size[1] * effScaleY)))
      if (swRaw <= 1 && shRaw <= 1) continue
      // [we-scene patch 3448845950] 源层尺寸必须**钳到 GPU 的 MAX_TEXTURE_SIZE**
      // （见 clampCompositeFboSize 的注释：文本素材层会长到 13136px）。
      // 纹理尺寸上限一帧取一次（老 GPU 上 8192，够用且省 getParameter 开销）。
      if (maxTextureSize <= 0) maxTextureSize = Math.max(1, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 8192)
      const clamped = clampCompositeFboSize(swRaw, shRaw, maxTextureSize)
      const sw = clamped.width
      const sh = clamped.height
      const k = clamped.k
      const fbo = fboSys.getFBO(sw, sh, 'lc:' + oid)
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fbo)
      gl.viewport(0, 0, sw, sh)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      const srcCam = {
        view: perspPixelScale ? mat4Identity() : cam.view,
        projection: mat4Ortho(0, sw, 0, sh, -10000, 10000),
        eye: cam.eye,
        projW: sw,
        projH: sh,
        offX: 0,
        offY: 0,
        viewW: sw,
        viewH: sh,
      }
      // groupTarget 是模块级单变量：保存/恢复而不是硬置 null，否则嵌套时会破坏外层
      const savedTarget = groupTarget
      const savedOrigin = src.origin
      const savedScale = src.scale
      const savedAngles = src.angles
      const savedVisible = src.visible
      const savedSize = src.size
      groupTarget = { fbo, w: sw, h: sh }
      // [we-scene patch 3448845950] **退化尺寸的源层要先把 quad 撑满 FBO。**
      // 层自身内容矩形（size×scale）在某个轴上 <1px 时，compositeLayer 会按
      // `mat4Scale(w, h)` 画一个零高度的 quad —— 什么都写不进合成 FBO，引用方
      // 永远采到全 0 纹理。现场：本墙「音频缓冲区 - 积累」(id 1475) 是
      // `size 64×0 / scale 0` 的**生成器**层（WE 里它只用来跑
      // audio_buffer_accumulation，几何没有意义），音频条那一层用 SOURCE=0 +
      // `_rt_imageLayerComposite_1475_a` 读它的频谱缓冲，结果读到全 0 ⇒ 14 根
      // 音条恒停在最小高度（用户报「音频组件不动」；把 combo 改成 SOURCE=1 走
      // 内置频谱立刻会动，这就是判据）。判据函数见 compositeSourceQuadSize。
      // 源层摆到视口正中、去掉自身旋转。
      // [we-scene patch 2026-09-21] **size / scale 一起算**（见 compositeSourcePlacement）：
      // compositeLayer 的 quad 世界尺寸 = `size × scale`，而这块 FBO 恰好按
      // `size × scale` 开 —— 只有把原 scale 乘回钳制系数 k，quad 才正好铺满 FBO。
      // 旧实现写 `sign(scale) * k`（丢掉模长，等效 scale=1），于是 **scale≠1 的源层
      // 内容被画成 FBO 正中的一小块**、四周全透明：
      //   2464842912「Beam」32×32 × scale 19.97 → 合成图里只剩 32×32 的小块，
      //   下游 107（1920×1080 × scale 2）也被缩到画面中央 1/4；
      //   车身上那层 ColorDodge 的「流光」既没有内容可走动（Beam 的竖直光带被缩成
      //   32px），又只剩一块静止的遮罩亮斑 —— 用户报「车身没有从车头到车尾的循环
      //   灯光流动」。
      // 退化源层仍走单位模长 × k（savedScale 那一轴是 0，乘原值会把 3448845950 的
      // 音频条修回去）。判据：quad 世界尺寸 == FBO 尺寸（scale=1 的源层逐位不变）。
      const placed = perspPixelScale
        ? compositeSourcePlacement(src.size, [Math.sign(savedScale[0]) || 1, Math.sign(savedScale[1]) || 1, savedScale[2]], sw, sh, k)
        : compositeSourcePlacement(src.size, savedScale, sw, sh, k)
      src.origin = [sw / 2, srcCam.projH - sh / 2, perspPixelScale ? 0 : savedOrigin[2]]
      src.size = placed.size
      src.scale = placed.scale
      src.angles = [0, 0, 0]
      src.visible = true
      try {
        await renderLayer(src, textures, srcCam, srcCam.projection, sw, sh, time)
        for (const n of names) compositeFBOs.set(n, fbo)
      } catch (e) {
        diag(`composite 源层 ${oid} 渲染失败: ${e && e.message}`)
      } finally {
        groupTarget = savedTarget
        src.origin = savedOrigin
        src.scale = savedScale
        src.angles = savedAngles
        src.visible = savedVisible
        src.size = savedSize
      }
    }
    bindFinal()
    gl.viewport(0, 0, width, height)
  }

  // [we-scene patch] 组渲染目标：带子层的容器，其效果作用在**子层合成图**上。
  // WE 语义：composelayer 是一块画布，子层画在画布上，容器的效果对整块画布生效。
  // 此前渲染器把这类容器整个跳过（子层已合并成世界坐标各画各的），于是容器上挂的
  // 效果一处都不生效 —— 3264246690 的三条 DANGER 胶带挂的是 scroll（speedx 0.1），
  // 表现就是胶带纹理完全静止。全库 15 个这类容器 / 9 个壁纸。
  // 必须收**孙层**。childIds 只有直接孩子：3787937755 的 1361 挂 depthparallax，
  // 直接孩子只有身子 68，眼睛 1115 / 手 72 是 68 的孩子。只画直接子层时脸跟着
  // 视差走、眼睛钉在世界坐标上，看起来就像「眼睛单独随视差移动」。
  // 做法：用一台「以容器为视口」的临时相机把子孙画进组 FBO，再把该 FBO 当成容器的
  // 层内容纹理走既有效果链。容器 quad 的世界变换仍由 layerModelMatrix 给出，
  // 所以组 FBO 的 0..1 uv 必须正好对应容器矩形 —— groupCam 的 projW/projH 取容器
  // 尺寸、并把容器中心平移到视口中心。
  // **关键**：parse 阶段已把父级的 origin/scale/angles 合并进子层（见 parse.js 的
  // 父子层级合并），子层现在拿的是世界变换。而容器合成时会再套一次自己的变换，
  // 直接画子层等于把容器的 scale/rotate 施加两遍（实测胶带粗了一倍、倾角翻倍）。
  // 故渲染子层进组 FBO 前要先**除掉容器那一份**：位置换算到容器局部、
  // scale 除以容器 scale、angle 减去容器 angle。
  async function renderContainerGroup(container, scene, textures, cam, viewProj, width, height, time) {
    const gw = Math.max(1, Math.round(Math.abs(container.size[0])))
    const gh = Math.max(1, Math.round(Math.abs(container.size[1])))
    const kids = container.childIds || []
    if (kids.length === 0) return
    const byId = new Map()
    for (const l of scene.layers) if (l.id !== undefined) byId.set(l.id, l)
    const idSet = collectGroupDescendantIds(container, byId)
    const children = scene.layers.filter((l) => idSet.has(l.id) && l.visible)
    if (children.length === 0) return

    const groupFBO = fboSys.getFBO(gw, gh, 'group', hdrActive ? 'rgba161616f' : undefined)
    // 粒子组拷背景防 WRITEALPHA 涂实色
    if (!container.copybackgroundExplicit && !children.some((c) => !c.particle)) {
      drawBackdropToFBO(container, groupFBO, gw, gh, cam, viewProj, width, height)
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, groupFBO.fbo)
      gl.viewport(0, 0, gw, gh)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
    }

    // 组内相机：视口 = 容器矩形（左上角为原点），世界 y-down 与主相机一致。
    const groupCam = {
      view: cam.view,
      projection: mat4Ortho(0, gw, 0, gh, -10000, 10000),
      eye: cam.eye,
      projW: gw,
      projH: gh,
      offX: 0,
      offY: 0,
      viewW: gw,
      viewH: gh,
    }
    const groupViewProj = groupCam.projection

    // 容器自身的变换（要从子层里除掉）
    const csx = container.scale[0] || 1
    const csy = container.scale[1] || 1
    const cang = container.angles[2] || 0
    const cos = Math.cos(-cang)
    const sin = Math.sin(-cang)

    groupTarget = { fbo: groupFBO, w: gw, h: gh }
    const groupXform = { cx: container.origin[0], cy: container.origin[1], csx, csy, cang, gw, gh }
    try {
      for (const child of children) {
        if (child.isPostProcess) continue
        // 分组用的 composelayer 自己没有像素，子孙会按世界坐标单独画进同一块 FBO。
        // 把它当空层再跑一遍效果，等于在组图上盖一块空白画布。
        if (child.isContainer && (child.childIds || []).length > 0) continue
        if (child.particle) {
          if (particleRenderByLayer) {
            try { await particleRenderByLayer(child.id, groupCam, groupViewProj, gw, gh, groupXform) }
            catch (e) { diag('group particle render error: ' + (e && e.message)) }
          }
          continue
        }
        const savedOrigin = child.origin
        const savedScale = child.scale
        const savedAngles = child.angles
        // 世界 → 容器局部：平移到容器原点、反旋转、反缩放，再放到组视口中心
        const dx = savedOrigin[0] - container.origin[0]
        const dy = savedOrigin[1] - container.origin[1]
        const rx = (dx * cos - dy * sin) / csx
        const ry = (dx * sin + dy * cos) / csy
        child.origin = [gw / 2 + rx, gh / 2 + ry, savedOrigin[2]]
        child.scale = [savedScale[0] / csx, savedScale[1] / csy, savedScale[2]]
        child.angles = [savedAngles[0], savedAngles[1], savedAngles[2] - cang]
        try {
          await renderLayer(child, textures, groupCam, groupViewProj, gw, gh, time)
        } finally {
          child.origin = savedOrigin
          child.scale = savedScale
          child.angles = savedAngles
        }
      }
    } finally {
      groupTarget = null
    }

    // 组图当作容器的层内容，走既有效果链（copy pass 会把它铺满层 FBO）
    container.groupTex = groupFBO.tex
    container.groupW = gw
    container.groupH = gh
    try {
      await renderLayer(container, textures, cam, viewProj, width, height, time)
    } finally {
      container.groupTex = null
    }
  }

  async function renderLayer(layer, textures, cam, viewProj, width, height, time) {
    // [we-scene patch] 场景灯光对象（light: point/…）**不画自己**：它在 WE 里是
    // 只照亮 LIGHTING 材质的光源，编辑器手柄只在编辑器出现。此前本仓按普通层
    // 走绘制路径（solid 纯色、size=[0,0] 才恰好没露相），现在明确跳过，
    // 免得作者把灯的 size/scale 调过之后突然多出一块纯色方块。
    if (layer.isLight && !layer.image && !layer.isText && !layer.particle && !layer.isComponent) return
    // [we-scene patch] puppet 图层：几何由 MDL 网格提供，而非层 quad
    const isPuppet = !!(layer.puppet && puppetDrawFn)
    const texObj = !layer.solid && layer.textureName ? textures.get(layer.textureName) : null
    // 视频纹理层：把当前视频帧上传到 WebGL（帧时间戳变化才上传）
    if (texObj && texObj.video) {
      const v = texObj.video
      if (v.readyState >= 2 && v.currentTime !== texObj.lastUploaded) {
        gl.bindTexture(gl.TEXTURE_2D, texObj.glTex)
        try {
          // [we-scene patch] 用离屏 canvas 中转视频帧（video 直传 WebGL 在 WKWebView 可能失败）
          let vw = v.videoWidth || texObj.width
          let vh = v.videoHeight || texObj.height
          // [we-scene patch] 纹理尺寸上限。三个约束取最小：
          //   1) 硬件 MAX_TEXTURE_SIZE —— 超了 texImage2D 直接失败；
          //   2) 当前渲染目标长边 —— 上传比渲染目标更大的纹理是纯浪费，多出的
          //      像素在采样阶段就被丢掉，只白付每帧上传带宽；
          //   3) VIDEO_TEX_HARD_CAP —— 兜底，防某些驱动报了巨大的 MAX_TEXTURE_SIZE
          //      却在 4K 逐帧上传时掉帧。
          // **不再**用固定 2048：那个值比典型渲染目标还小（Retina 上常见 3024
          // 甚至 3840），4K 源被降到 2048 再放大，观感明显发糊 —— 实测日志
          // `video tex ready 2048x1152 (src 3840x2160)` 就是这个损失。
          const targetMax = Math.max(width || 0, height || 0)
          // [perf P0 2026-11] 逐帧上传不再查 GL：读创建时取好的 maxTextureSize 缓存
          //（0 = 上下文异常，跳过硬件钳制，语义同旧代码的 maxTex > 0 判断）。
          let limit = VIDEO_TEX_HARD_CAP
          if (maxTextureSize > 0) limit = Math.min(limit, maxTextureSize)
          if (targetMax > 0) limit = Math.min(limit, targetMax)
          // 渲染目标异常小（首帧前 width/height 可能是 0/1）时别把纹理压成一条线
          limit = Math.max(limit, VIDEO_TEX_MIN_CAP)
          // [we-scene patch 2026-09-26] ① 图层足迹封顶（免费，不减画质）：
          // 只需要 ≥ 这层在屏幕上占的设备像素，超出的采样阶段就被扔掉，纯白付
          // 每帧同步取像素的代价。口径同宿主 [S4]（正交场景才做；旋转取 AABB；
          // 有尺寸/缩放动画的层放宽 1.4 —— 动画会把足迹撑大，宁可少省不可变糊）。
          const footprint = videoLayerFootprintPx(layer, width, height)
          if (footprint > 0) limit = Math.min(limit, Math.max(VIDEO_TEX_ADAPTIVE_MIN, footprint))
          // [we-scene patch 2026-09-26] ② 自适应倍率（宿主帧率守门驱动，只降不升）。
          if (videoTexScale < 1) {
            limit = Math.min(limit, Math.max(VIDEO_TEX_ADAPTIVE_MIN, limit * videoTexScale))
          }
          let scale = 1
          if (Math.max(vw, vh) > limit) scale = limit / Math.max(vw, vh)
          const uw = Math.max(1, Math.round(vw * scale))
          const uh = Math.max(1, Math.round(vh * scale))
          let src = v
          if (videoDirectFailed && videoCanvas && uw > 0 && uh > 0) {
            if (videoCanvas.width !== uw || videoCanvas.height !== uh) {
              videoCanvas.width = uw
              videoCanvas.height = uh
            }
            const vctx = videoCanvas.getContext('2d')
            if (vctx) {
              vctx.clearRect(0, 0, uw, uh)
              vctx.drawImage(v, 0, 0, uw, uh)
              src = videoCanvas
            }
          }
          // [we-scene patch 2026-09-26] 单次上传耗时（EMA）。WKWebView 下这里会包含
          // 同步取像素的等待 —— 正是要找的那个数；诊断出口与守门判断都看它。
          const uploadT0 = typeof performance !== 'undefined' ? performance.now() : 0
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src)
          if (uploadT0 > 0) {
            const cost = performance.now() - uploadT0
            videoUploadCostMs = videoUploadCostMs > 0 ? videoUploadCostMs * 0.8 + cost * 0.2 : cost
          }
          // 上传次数窗口（每秒结算一次，供 videoUploadsPerSec）
          {
            const nowMs = typeof performance !== 'undefined' ? performance.now() : 0
            if (!videoUploadWindowAt) videoUploadWindowAt = nowMs
            videoUploadCount++
            const span = nowMs - videoUploadWindowAt
            if (span >= 1000) {
              videoUploadsPerSec = Math.round((videoUploadCount * 1000) / span)
              videoUploadCount = 0
              videoUploadWindowAt = nowMs
            }
          }
          // [we-scene patch 2026-09-27] 直传首次失败（个别 WebView）：标记 + 立刻
          // 改用离屏 canvas 中转重传本帧，之后永久走中转。
          if (!videoDirectChecked) {
            videoDirectChecked = true
            if (gl.getError() !== gl.NO_ERROR && videoCanvas) {
              videoDirectFailed = true
              try {
                if (videoCanvas.width !== uw || videoCanvas.height !== uh) {
                  videoCanvas.width = uw
                  videoCanvas.height = uh
                }
                const vctx2 = videoCanvas.getContext('2d')
                if (vctx2) {
                  vctx2.clearRect(0, 0, uw, uh)
                  vctx2.drawImage(v, 0, 0, uw, uh)
                  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoCanvas)
                  // [we-scene patch issue #10] 清空 GL 错误队列，但**必须有上限**：
                  // 原写法 `while (gl.getError() !== gl.NO_ERROR) {}` 在粘性错误
                  // （CONTEXT_LOST_WEBGL）下永远拿不到 NO_ERROR —— 这是个不带让出的
                  // 死循环，直接卡死主线程：连 rAF 都不再走，表现为整页冻死。
                  // 有上限 + CONTEXT_LOST 立刻放弃（上下文没了，排空也没有意义）。
                  for (let drain = 0; drain < 16; drain++) {
                    const glErr = gl.getError()
                    if (glErr === gl.NO_ERROR) break
                    if (glErr === gl.CONTEXT_LOST_WEBGL) break
                  }
                }
              } catch (e) {  }
              diag('video upload: 直传失败，改用离屏 canvas 中转')
            }
          }
          texObj.width = uw
          texObj.height = uh
          texObj.lastUploaded = v.currentTime
          // [we-scene patch] 上传尺寸变化时重报（limit 现在跟随渲染目标，改清晰度/
          // 改窗口都会变）。只报一次会让诊断停留在首帧那个值，排错时误导。
          // 判重记在各自纹理上：多路视频尺寸不同（如 640x338 / 640x360）时，共用一个
          // 变量会被交替改写，每帧都判成「变了」而刷屏（实测 ~120 条/秒）。
          videoTexReportedSize = uw + 'x' + uh
          if (texObj.reportedSize !== videoTexReportedSize) {
            texObj.reportedSize = videoTexReportedSize
            videoCanvasReported = true
            diag(
              'video tex ready ' + uw + 'x' + uh + ' (src ' + vw + 'x' + vh + ', limit ' + limit +
                ', footprint ' + (footprint > 0 ? Math.round(footprint) : 'n/a') +
                ', texScale ' + videoTexScale + ', upload ' + videoUploadCostMs.toFixed(1) + 'ms)',
            )
          }
        } catch (e) {
          if (!videoCanvasReported) {
            videoCanvasReported = true
            diag('video upload FAIL: ' + ((e && e.message) || e))
          }
          console.warn('[we-scene] 视频帧上传失败:', e && e.message, 'readyState=', v.readyState, 'cur=', v.currentTime)
          // 视频帧不可用（如跨域/解码中）：保留上一帧
        }
      }
    }
    // [we-scene patch] 动图贴图（预设壁纸用户选的 .gif，见 scene-mount 的
    // loadWallpaperFile）：<img> 由浏览器推进动画帧，这里逐帧把它画进离屏 canvas
    // 再上传（GIF 没有可读的帧时间戳，无法像视频那样按 currentTime 去重，
    // 只在帧率上限内每帧上传一次）。
    if (texObj && texObj.animatedImage) {
      const img = texObj.animatedImage
      if (img.complete && img.naturalWidth > 0) {
        gl.bindTexture(gl.TEXTURE_2D, texObj.glTex)
        try {
          let vw = img.naturalWidth || texObj.width
          let vh = img.naturalHeight || texObj.height
          const targetMax = Math.max(width || 0, height || 0)
          // [perf P0 2026-11] 逐帧上传不再查 GL：读创建时取好的 maxTextureSize 缓存
          //（0 = 上下文异常，跳过硬件钳制，语义同旧代码的 maxTex > 0 判断）。
          let limit = VIDEO_TEX_HARD_CAP
          if (maxTextureSize > 0) limit = Math.min(limit, maxTextureSize)
          if (targetMax > 0) limit = Math.min(limit, targetMax)
          limit = Math.max(limit, VIDEO_TEX_MIN_CAP)
          let scale = 1
          if (Math.max(vw, vh) > limit) scale = limit / Math.max(vw, vh)
          const uw = Math.max(1, Math.round(vw * scale))
          const uh = Math.max(1, Math.round(vh * scale))
          let src = img
          if (videoCanvas && uw > 0 && uh > 0) {
            if (videoCanvas.width !== uw || videoCanvas.height !== uh) {
              videoCanvas.width = uw
              videoCanvas.height = uh
            }
            const vctx = videoCanvas.getContext('2d')
            if (vctx) {
              vctx.clearRect(0, 0, uw, uh)
              vctx.drawImage(img, 0, 0, uw, uh)
              src = videoCanvas
            }
          }
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src)
        } catch (e) {
          // 动图帧不可用（解码中/跨域）：保留上一帧。
          // 一次性上报 —— 这条路径逐帧都在跑，静默的话现象只是「GIF 层黑块/不动」，
          // 没有任何线索指向这里（与脚本那两条同属 §3.5 的静默清单）。
          const gifKey = 'gif:' + (layer && layer.id !== undefined ? layer.id : '?')
          if (!oneShotDiag.has(gifKey)) {
            oneShotDiag.add(gifKey)
            diag(`动图帧上传失败（保留上一帧）：层 ${(layer && layer.id) ?? '?'}${layer && layer.textureName ? ' ' + layer.textureName : ''} — ${String((e && e.message) || e).slice(0, 140)}`)
          }
        }
      }
    }
    // [we-scene patch] 组渲染目标的容器：层内容 = 刚渲染好的子层合成图（groupTex）。
    const srcTex = layer.groupTex
      ? layer.groupTex
      : (texObj && texObj.glTex ? texObj.glTex : (layer.solid ? whiteTex : transparentTex))
    // [we-scene patch] passthrough：层内容 = 背后已渲染的画面（见 drawBackdropToFBO）。
    // 只对「没有自己内容」的层生效 —— 有贴图或组图时那才是层内容，
    // WE 的 passthrough 只影响空画布那一档。groupTex 走组渲染目标另一条路。
    // Transparency=Preserve（combo 0）没有旗标时也走这条：shader 写 alpha=scene.a，
    // 空画布下音条不可见。见 layerWantsPreserveBackdrop。
    // [we-scene patch] 组渲染目标内禁止走主画布式 passthrough：嵌套空 composelayer
    // （3078285611「音频识别跳动」）若回读主画布会把身后像素烘成不透明底；组内应
    // 从透明画布起步，靠容器 alpha 加法合成把 WRITEALPHA=0 的波形叠上去。
    // （组内若仍需身后内容，captureBackdrop 在 groupTarget 下会改读组 FBO。）
    const usePassthrough = (!!layer.passthrough || !!layer.isPostProcess || layerWantsPreserveBackdrop(layer) || layerWantsComposeBackdrop(layer)) && !layer.groupTex && !texObj && !isPuppet && !groupTarget
    // puppet 层的层内容尺寸由 size 决定（网格坐标即层局部像素），而非贴图尺寸。
    // 空内容层（容器效果画布/纯效果层，无 textureName）同理：效果链 FBO 必须
    // 按图层 size 分配，否则会退化成 1×1，波形/音频条/光效被压缩成一个像素。
    // [we-scene patch] 序列帧层的「层内容」是**单帧**，不是整张 sprite sheet。
    // 用整张 sheet 的尺寸分配 FBO 会把一格拉伸铺满 —— 3299228616 的 AM/PM
    // 贴图是 22×40（上 AM 下 PM），按 40 高分配再把 22×20 的一格拉满，
    // 效果链输出的字符纵向拉伸一倍。故这里取帧尺寸。
    // [we-scene patch] puppet 层的「层内容」= 它的**平面贴图**（未形变），
    // 效果链在贴图空间跑完后才交给网格采样（见 drawPuppetToFBO 位置的长注释）。
    // 贴图尺寸恒等于 layer.size（库内 5/5 实测一致），与蒙版的层矩形基准天然对齐。
    let contentW
    let contentH
    if (layer.groupTex) {
      contentW = layer.groupW || layer.size[0]
      contentH = layer.groupH || layer.size[1]
    } else if (isPuppet || !texObj) {
      contentW = layer.size[0]
      contentH = layer.size[1]
    } else {
      // [we-scene patch 3351179520] 效果链 FBO 不能跟着**被绑定贴图**的像素尺寸走：
      // 媒体封面层（1.3.16+ 把 $mediaThumbnail 真实封面绑成基础贴图）的封面图常常
      // 只有 150×150，链 FBO 随之缩成 150²、圆裁/透视全在邮票里跑，合成时再拉伸回
      // 层矩形 ⇒ 封面内容放大 4 倍以上（用户报「专辑封面异常大、还是方形的」）。
      // WE 语义是链 FBO = 层矩形的世界像素：层有声明 size 就用 size×scale
      // （与 layerModelMatrix 的 base.w/h 同源，合成 1:1 不缩放），没声明才回落贴图。
      const dw = Math.round(Math.abs((layer.size && layer.size[0]) || 0) * Math.abs((layer.scale && layer.scale[0]) || 1))
      const dh = Math.round(Math.abs((layer.size && layer.size[1]) || 0) * Math.abs((layer.scale && layer.scale[1]) || 1))
      contentW = dw > 0 ? dw : texObj.width
      contentH = dh > 0 ? dh : texObj.height
    }
    if (!isPuppet && texObj && layer.spriteSheet) {
      const fl = texObj.frames
      const flist = Array.isArray(fl) ? fl : fl && fl.list
      if (flist && flist.length) {
        contentW = flist[0].width || contentW
        contentH = flist[0].height || contentH
      }
    }
    const w = Math.max(1, Math.round(contentW))
    const h = Math.max(1, Math.round(contentH))
    // [we-scene patch] 材质 LIGHTING combo 开启时**不在 color4 里乘环境光**：
    // 那一半由着色器负责（直射光路径 COPY_LIT_FRAG，或无灯时按官方
    // ambient = max(0.001, g_LightAmbientColor) * albedo），避免乘两次。
    // 口径与实测依据见 layerColorAmbient。
    // g_LightAmbientColor uniform 现已在 bindSystemUniforms 绑定（shader 自己
    // 乘 ambient），故 LIGHTING 层的 color4 给恒等、由 shader 单次应用，避免
    // 0.3 灰被 color4 与 shader 各乘一次（0.94²≈0.88 偏暗）；非 LIGHTING 层
    // shader 不读该 uniform（#if LIGHTING=0），ambient 仍在 color4 侧应用。
    const amb = layer.lightingEnabled ? [1, 1, 1] : layerColorAmbient(layer.lightingEnabled, sceneAmbient)
    const baseCol = layer.ignoreLayerColor ? [1, 1, 1] : layer.color
    const textCol = layer.isText && !layer.ignoreLayerColor && layer.textColor ? layer.textColor : baseCol
    // WE CSceneText (font.frag / flat.frag) only consumes color & alpha, never brightness.
    const bright = layer.isText ? 1 : layer.brightness
    const color4 = (layer.isText && layer.textOpaquebackground)
      ? [1, 1, 1, 1]
      : [
          textCol[0] * bright * amb[0],
          textCol[1] * bright * amb[1],
          textCol[2] * bright * amb[2],
          layer.alpha,
        ]
    // [we-scene patch] 后处理关档：效果列表置空，落入下方既有的「无效果直接
    // 合成」路径（基础层照常绘制，效果链整体直通）。
    const effects = effectsEnabled ? (layer.effects || []).filter((e) => e.visible) : []

    // 效果降采样（性能档位）：fboCapFactor > 0 时效果链 FBO 上限 = 屏幕占比 × 系数（0=全质量）。
    // 注意 copy pass 会把**整张贴图**铺满 fboW×fboH，所以任何缩小 FBO 的做法都是降质，
    // 不能以「屏外部分反正看不见」为理由单独裁小 —— 屏外内容同样占着贴图 UV 空间。
    // 巨型层（如 3113287126 的背景层 8289×1554）在全质量档确实按整层分配，
    // 这是全质量的既定代价；要省显存请调 fboCapFactor，而不是在这里做隐式缩减。
    let fboW = w
    let fboH = h
    if (fboCapFactor > 0 && cam.projW > 0 && cam.projH > 0) {
      // 层在屏幕上的实际占用；超出可见窗口的部分不必参与分辨率预算
      const visW = Math.min(Math.abs(layer.size[0] * layer.scale[0]), cam.viewW)
      const visH = Math.min(Math.abs(layer.size[1] * layer.scale[1]), cam.viewH)
      const screenW = visW * (width / cam.projW)
      const screenH = visH * (height / cam.projH)
      if (screenW > 0 && screenH > 0) {
        const capW = Math.max(64, Math.round(screenW * fboCapFactor))
        const capH = Math.max(64, Math.round(screenH * fboCapFactor))
        if (capW < w) fboW = capW
        if (capH < h) fboH = capH
      }
    }
    if (!groupTarget && width > 0 && height > 0) {
      // [3018519288] 按视口面积封顶离屏效果链 FBO（<= 2x 视口像素，保持长宽比），
      // 防止 size*scale 倍增（如 8812x8763 x 12 pass）拖垮 GPU（~200ms -> <20ms）。
      const maxFboPixels = width * height * 2
      if (fboW * fboH > maxFboPixels) {
        const s = Math.sqrt(maxFboPixels / (fboW * fboH))
        fboW = Math.max(1, Math.round(fboW * s))
        fboH = Math.max(1, Math.round(fboH * s))
      }
    }

    // [issue #23 P1] 文字层的顶点位移外扩边距（padding）。
    // 2684578755 实证：官方 WE 里 skew(MODE=1) 的日期「2026」完整，我们被裁 ——
    // 效果链 FBO = 图层纹理尺寸，位移 = inset × 内容高（Date 0.40×105 ≈ 42px）
    // 超出文字画布 ~20% 的留白，字形顶部被吃。修法 = 效果链 FBO 四周外扩 P、
    // copy 画进内区、合成按 contentRect 放回（内区 ↔ 原层矩形，padding 区
    // 显示到层矩形之外，与 WE 的溢出观感一致）。
    // **只对文字层启用**：2748169441 / 3470764447 的音频条同样带大 inset，但
    // 「位移后塌出画布」的剪切斜带是用户对照 WE 确认过的造型（forbidden.md：
    // 不要改那条 skew），非文字层保持现状、只吃 [issue #23] 的越界诊断。
    // 预算（docs/EFFECT-PADDING-PLAN.md §4）：P ≤ 0.5×min(fboW,fboH) ——
    // 目标案例（0.27/0.40）都落在内；极端 inset（0.97）天然超预算，维持原裁切。
    // g_Texture0Resolution 仍按**内容尺寸**绑定（位移量不随 padding 放大，
    // 与 WE 的实测斜率一致，见 issue #22 的数值论证）。
    let padPx = 0
    if (layer.isText && effects.length) {
      for (const eff of effects) {
        const passes = eff.materialPasses || []
        for (let pi = 0; pi < passes.length; pi++) {
          const mp = passes[pi]
          if (!mp.shader) continue
          const ov = eff.passes && eff.passes[pi]
          const consts = { ...(mp.constants || {}), ...((ov && ov.constantshadervalues) || {}) }
          const insetNum = (k) => {
            const raw = consts[k]
            const n = raw !== null && typeof raw === 'object' ? Number(raw.value) : Number(raw)
            return Number.isFinite(n) ? Math.abs(n) : 0
          }
          if (!(insetNum('left') || insetNum('right') || insetNum('top') || insetNum('bottom'))) continue
          // 确认是顶点位移 shader（读 vert 源，与 progEntry.vertexDisplace 同一正则；
          // 材质 JSON 带这四个常量名但不动 position 的效果不外扩）
          let vertSrc = effectVertSrcCache.get(mp.shader)
          if (vertSrc === undefined) {
            vertSrc = (await shaderResolver('shaders/' + mp.shader + '.vert')) || ''
            effectVertSrcCache.set(mp.shader, vertSrc)
          }
          if (!/position\s*\.\s*x[y]?\s*(\+=|-=|=)/.test(vertSrc) && !/position\s*\.\s*y\s*(\+=|-=)/.test(vertSrc)) continue
          const lR = Math.max(insetNum('left'), insetNum('right')) * fboH
          const tB = Math.max(insetNum('top'), insetNum('bottom')) * fboW
          padPx = Math.max(padPx, Math.ceil(Math.max(lR, tB)))
        }
      }
      padPx = Math.min(padPx, Math.floor(0.5 * Math.min(fboW, fboH)))
    }
    const chainW = fboW + padPx * 2
    const chainH = fboH + padPx * 2

    // 无效果：直接合成
    if (effects.length === 0) {
      if (isPuppet) meshDrawer.drawPuppetDirect(layer, cam, viewProj, width, height, time)
      else {
        let directTex = srcTex
        let directBasis
        let hasDirectBasis = false
        if (!layer.groupTex && texObj && layer.spriteSheet && texObj.pages && texObj.pages.length > 1) {
          directBasis = camCtrl.spriteFrameBasis(layer, texObj, time)
          hasDirectBasis = true
          if (layer.spritePageGlTex) directTex = layer.spritePageGlTex
        }
        compositeLayer(
          // [we-scene patch] LIGHTING 层走直射光变体（color4 里没有 ambient，
          // 由着色器按官方公式把 ambient 与直射项一起算，见 COPY_LIT_FRAG）。
          layer.lightingEnabled ? copyLitProg : copyProg,
          directTex, color4, layer, cam, viewProj, width, height, false,
          hasDirectBasis ? directBasis : camCtrl.spriteFrameBasis(layer, texObj, time), null, null, texObj && !groupTarget ? fsrCtrl.getMipBias() : 0,
        )
      }
      return
    }

    // copy pass → FBO A（乒乓 A/B 必须独立实例）。[issue #23] 尺寸 = 内容 + 2×padding，
    // copy 的 MVP 用 ortho(-P, w+P, -P, h+P) 把内容画进内区（FBO 存储倒置约定不变），
    // padding 区保持 copy 前清好的透明。
    const fboA = hdrActive ? fboSys.getFBO(chainW, chainH, 'ping', 'rgba161616f') : fboSys.getFBO(chainW, chainH, 'ping')
    const fboB = hdrActive ? fboSys.getFBO(chainW, chainH, 'pong', 'rgba161616f') : fboSys.getFBO(chainW, chainH, 'pong')
    const layerOrtho = mat4Ortho(-padPx, fboW + padPx, -padPx, fboH + padPx, -10000, 10000)
    if (isPuppet) {
      // puppet 的效果链在贴图空间：这里走和普通图片层完全相同的 copy pass，
      // 把平面贴图铺进 FBO A；网格形变留到链尾（见文件中部那段长注释）。
      gl.useProgram(copyProg)
      setBlend('normal')
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fbo)
      gl.viewport(0, 0, chainW, chainH)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.bindVertexArray(vao)
      // MDL 渲染器换过 VAO/VBO 绑定，共享的 quad 缓存键已经不可信：
      // 上一个 puppet 层若用了同尺寸的 key，uploadQuad 会直接 return，
      // 于是这一趟拿着 MDL 的顶点缓冲画 —— 表现为人物碎成一片。
      currentQuadKey = null
      uploadQuad('layer' + fboW + 'x' + fboH, layerQuad(fboW, fboH))
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, srcTex)
      gl.uniform1i(copyUni.tex, 0)
      // 颜色/亮度/alpha 留到网格那一趟乘（puppetDrawFn 自己带 u_color），
      // 这里保持直通，否则会被乘两次。
      gl.uniform4f(copyUni.color, 1, 1, 1, 1)
      setFrameBasis(copyUni, null)
      if (copyUni.blendPrep !== null && copyUni.blendPrep !== undefined) {
        gl.uniform1i(copyUni.blendPrep, 0)
      }
      gl.uniformMatrix4fv(copyUni.mvp, false, layerOrtho)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
    } else if (usePassthrough) {
      // [we-scene patch] passthrough 层的「层内容」= 它背后已渲染的画面
      // （见 drawBackdropToFBO 的注释）。这类层没有自己的贴图，
      // 按空画布喂给效果链会让「rgb 与形状无关」的工坊音频 shader 糊成纯色块。
      drawBackdropToFBO(layer, fboA, fboW, fboH, cam, viewProj, width, height)
    } else {
      gl.useProgram(copyProg)
      setBlend('normal')
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fbo)
      gl.viewport(0, 0, chainW, chainH)
      // 先清成透明：fboA/fboB 按尺寸缓存、被所有图层共享，上一层的内容会残留。
      // waterwaves 这类效果做 UV 位移时会采样到 quad 之外，层 FBO 是 CLAMP_TO_EDGE，
      // 于是把残留像素（solid 层缺贴图时回退的 whiteTex 尤为明显）沿边缘拉出来 ——
      // 表现就是水面倾斜幅度稍大就在边上漏出白色底色。
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.bindVertexArray(vao)
      uploadQuad('layer' + fboW + 'x' + fboH, layerQuad(fboW, fboH))
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, srcTex)
      // [we-scene patch] LIGHTING 层这一趟换成直射光着色器：贴图→层色这一步就是
      // 官方 genericimage* 的 albedo 着色点（效果链跑在着色**之后**，与 WE 的
      // 「材质先出图、效果再改图」一致）。本趟局部空间是 [0,fboW]×[0,fboH]，
      // 而合成 quad 的局部空间是 [-0.5,0.5]²，两者的 UV 约定都等于 (x/w, y/h)，
      // 故世界位置 = m · (x/w−0.5, y/h−0.5)——用 layerWorldModelMatrix（与合成
      // 同一份矩阵）右乘这个归一化平移即可。
      const baseProg = layer.lightingEnabled ? copyLitProg : copyProg
      const baseUni = baseProg === copyLitProg ? copyLitUni : copyUni
      gl.useProgram(baseProg)
      if (baseProg === copyLitProg) {
        lightCtrl.bindLitUniforms(litBaseLocalToWorld(camCtrl.layerWorldModelMatrix(layer, cam), fboW, fboH), layer, sceneAmbient, hdrActive)
      }
      gl.uniform1i(baseUni.tex, 0)
      // [we-scene patch] 图层材质 shader（_layerMaterial，如 workshop tint）自己吃
      // g_TintColor / 纹理色；copy 若再乘 layer.color，作者把层色设成黑（3789604238
      // Dark Revamped 的 Simple Visualizer）会在进效果链前把贴图乘成全黑，音谱消失。
      // WE 里这类 shader 往往不读 g_Color，层色本就不该在 copy 预乘。
      const copyColor = effects.some((e) => e && e.layerMaterial)
        ? [1, 1, 1, color4[3]]
        : color4
      gl.uniform4f(baseUni.color, copyColor[0], copyColor[1], copyColor[2], copyColor[3])
      // 序列帧：只采样当前帧那一格（非序列帧层为整图直通）；多页图集按页切绑定纹理
      const copyBasis = camCtrl.spriteFrameBasis(layer, texObj, time)
      if (!layer.groupTex && texObj && layer.spriteSheet && layer.spritePageGlTex) {
        gl.bindTexture(gl.TEXTURE_2D, layer.spritePageGlTex)
      }
      setFrameBasis(baseUni, copyBasis)
      // 层 FBO 初始 copy 是纯直通：写进 FBO 的就是纹理原样，不做 Screen/Multiply
      // 预处理。那些只在最终合成到画布时才用，留在 compositeLayer 里设置。
      if (baseUni.blendPrep !== null && baseUni.blendPrep !== undefined) {
        gl.uniform1i(baseUni.blendPrep, 0)
      }
      gl.uniformMatrix4fv(baseUni.mvp, false, layerOrtho)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
    }

    // 效果链
    let curInput = fboA // 当前主 FBO（asInput）
    let curDraw = fboB // 乒乓目标
    let pongWritten = false // fboB 本帧是否已被本链写过（见 effectPassNeedsClear）
    // 为什么需要 pongWritten：fboA 每帧在 copy 阶段被清零并灌入层内容，所以它是干净
    // 的；fboB 没有对应的清理点，而 `getFBO` 的缓存键只有 `tag|WxH|format`（tag 是
    // 字面量 'pong'，不含 layer.id），命中即原样复用 —— 于是 fboB 会带着**上一帧**的
    // 内容跨帧存活。
    // additive/translucent 是 LOAD 语义（保留目标）故不清屏 —— 这对链中间的 pass 是
    // 对的（它就是要叠加到本帧的 passInput 上），但对**链的第一个 pass** 是错的：那时
    // outFBO 是不清的 fboB，叠加对象是上一帧的残留。单 pass 的链更是如此，且链尾会把
    // fboB 直接当结果合成出去。
    // 表现：单 pass + additive + 大蒙版的工坊壁纸（r8 贴图经 fromR8 解出 alpha≡1，
    // SRC_ALPHA 恒为 1 ⇒ 每帧满量叠加）几十帧后饱和成蒙版形状的**纯白块**。
    // 修法：本帧第一次写 fboB 时无条件清一次，语义回到「每帧从干净目标开始」。
    const effectFBOs = new Map()
    const uniqueFboTags = layer._uniqueFboTags || (layer._uniqueFboTags = new Map())
    let inTargetSeq = false
    let seqInput = fboA
    const flatPasses = []
    const failedEffects = new Set()
    for (const eff of effects) {
      for (const f of eff.fbos || []) {
        if (!effectFBOs.has(f.name)) {
          const [ew, eh] = effectFboSize(f, fboW, fboH)
          // unique: 每层一份历史缓冲，并持久化 swap 后的槽位→缓冲映射（fluidsimulation Velocity/Dye 跨帧乒乓）。
          const defaultTag = f.unique ? layer.id + ':' + f.name : f.name
          const tag = f.unique ? (uniqueFboTags.get(f.name) || defaultTag) : defaultTag
          if (f.unique && !uniqueFboTags.has(f.name)) uniqueFboTags.set(f.name, tag)
          // FBO 像素格式（fluidsimulation 需要浮点速度/压力场；缺省 rgba8888）。
          effectFBOs.set(f.name, fboSys.getFBO(ew, eh, tag, f.format))
        }
      }
      const passes = eff.materialPasses || []
      for (let pi = 0; pi < passes.length; pi++) {
        flatPasses.push({ eff, mp: passes[pi], ov: eff.passes && eff.passes[pi] })
      }
    }
    const chainFragGlsl = []
    for (let fi = 0; fi < flatPasses.length; fi++) {
      const { eff, mp, ov } = flatPasses[fi]
      if (failedEffects.has(eff)) continue
      const combos = { ...(mp.combos || {}), ...((ov && ov.combos) || {}) }
      // [we-scene patch] audio_responsive_oscilloscope：作者未写 WRITEALPHA/TRANSPARENCY
      // 时 shader 默认是 0/0（Normal + 不写 alpha）—— alpha 恒等于 scene.a。
      // 叠在主画布 passthrough（RGB8→a=1）上像一块不透明底；嵌进透明组 FBO
      // （3078285611「音频识别跳动」挂在「音乐父级」下）则 a≡0，波形 rgb 进得去
      // 但父级 SRC_ALPHA 合成后整段消失。抬到 WRITEALPHA=1 + TRANSPARENCY=Replace
      // 让波形进 alpha，透明区真正透出。作者显式写了的 combo 不覆盖。
      if (/audio_responsive_oscilloscope/i.test(mp.shader || '')) {
        const oc = (ov && ov.combos) || {}
        const mc = mp.combos || {}
        if (oc.WRITEALPHA === undefined && mc.WRITEALPHA === undefined) combos.WRITEALPHA = 1
        if (oc.TRANSPARENCY === undefined && mc.TRANSPARENCY === undefined) combos.TRANSPARENCY = 1
      }
      // 本 pass 提供的纹理（material + scene override 合并，用于纹理关联 combo）
      const mpT = mp.textures || []
      const ovT = (ov && ov.textures) || []
      const mergedTex = []
      for (let i = 0; i < Math.max(mpT.length, ovT.length); i++) {
        if (ovT[i] !== undefined && ovT[i] !== null) mergedTex[i] = ovT[i]
        else mergedTex[i] = mpT[i] !== undefined ? mpT[i] : null
      }
      // [we-scene patch 2388299037] 封面显示优先级：外部真实封面 > 模拟/测试封面 >
      // 壁纸内置封面。保留名（$mediaThumbnail / $mediaPreviousThumbnail）在当前
      // 纹素表里**没有条目**时（媒体被禁用、没有测试源），回落到作者写在原槽里的
      // 内置封面（parse 的 textureFallbacks）。有占位/测试封面（generated）时不回落
      // —— 那是优先级里的第二级。
      // [we-scene patch] **不限于 `$` 保留名**：`usertextures` 同样可以把槽绑到
      // **场景用户属性**上（`{name:"custombackground"}`，属性类型 file/scenetexture）。
      // parse 已经把槽名换成属性名、原槽贴图存进 textureFallbacks。属性没被用户
      // 改过（值为 ""）时纹素表里既没有属性名、也没有别的回落点 —— 这个槽就落
      // `resolveTextureName` 的 whiteTex 兜底。而 whiteTex 在 blend 这类效果里
      // 是**实打实的白色输入**：`BLENDMODE 0` = Normal，`albedo.rgb = blendColor.rgb`
      // 直接把整屏刷白（2067939514 的「Solid」是 1920×1080 全屏背景层，一白就是整屏）。
      // 全库 22 张有 pass 级 usertextures，其中 10 张绑的是属性名而非 `$` 保留名。
      // 判据是「**纹素表里查不到这个名字**」而不是「名字以 $ 开头」：封面那三级
      // 优先级靠 `textures.get('$mediaThumbnail')` 是否存在来判定，属性纹理将来若
      // 由宿主按属性名注册进纹素表（用户选了自定义图）也走同一条短路。
      if (ov && Array.isArray(ov.textureFallbacks)) {
        for (let i = 0; i < mergedTex.length; i++) {
          const nm = mergedTex[i]
          if (typeof nm !== 'string' || nm === '') continue
          if (textures && textures.get(nm)) continue
          const fb = ov.textureFallbacks[i]
          if (fb) mergedTex[i] = fb
        }
      }
      // [3815761795] **可见层自引用自己的合成 RT** + 反转 alpha 盒填充：效果采样
      // `_rt_imageLayerComposite_<自己的id>`。该引用在 WE 里无法以独立纹理解析
      // （合成 = 层画进场景缓冲、含身后画面，不是层自己的透明底内容）——
      // 用户对照 WE 实证：时间组件 hollow_out 的黑框**不渲染**，可见的只是
      // 层自身的文字（黑色）。我们的旧解析（自引用回退 inputFBO = 文字画布）
      // 会让反转 alpha 的效果把「非字形区」填成 Hole Color ⇒ 一块黑框。
      // 处理：跳过整个效果，链输出 = 层自身内容（copy），与 WE 一致。
      // **收窄条件**：只对「采样 g_Texture0 的 alpha 并做 1.0-x 反转填充」的
      // 盒填充家族生效（hollow_out）。同为自引用但拿自己**当底图做 combine** 的
      // 效果不在此列 —— 2408936835 的 shine（shine_combine 槽 1 =
      // `_rt_imageLayerComposite_86_b` = 自己的底图）：inputFBO 行为正是底图来源，
      // 跳过会让光效整个消失（本机 A/B 实证）。隐藏素材层（3448845950 蒙版）的
      // 合成源走预渲染，同样不受影响。
      if (layer.visible !== false) {
        for (const nm of mergedTex) {
          if (typeof nm !== 'string' || compositeObjectId(nm) !== layer.id) continue
          let fragSrc = effectFragSrcCache.get(mp.shader)
          if (fragSrc === undefined) {
            fragSrc = (await shaderResolver('shaders/' + mp.shader + '.frag')) || ''
            effectFragSrcCache.set(mp.shader, fragSrc)
          }
          const invertMaskFill = /1\.0\s*-\s*[a-z_.]*alpha/i.test(fragSrc) || /invertedalpha/i.test(fragSrc)
          if (!invertMaskFill) continue
          failedEffects.add(eff)
          if (layer.isText) {
            // 组件作者把**同一个共享色**同时绑在文字与盒填充上（Hole Color 常量 =
            // chTime_color，快照形如 "0 0 0"）：盒不可渲染后，该色就是文字色 ——
            // 跳过时把它应用到 layer.color/textColor（用户规格：字黑色、盒透明）。
            // 只在层没有显式颜色绑定时兜底，不覆盖作者写的颜色。
            const selfConsts = { ...(mp.constants || {}), ...((ov && ov.constantshadervalues) || {}) }
            // 颜色类常量优先（hollow_out 的 "Hole Color"）；同族效果的色常量名不统一，
            // 其余按「值形如 'r g b' 字符串」兜底。
            const names = Object.keys(selfConsts)
            const ordered = names.filter((k) => /hole|color|tint|fill/i.test(k)).concat(names.filter((k) => !/hole|color|tint|fill/i.test(k)))
            for (const k of ordered) {
              const raw = selfConsts[k]
              const val = raw !== null && typeof raw === 'object' ? raw.value : raw
              if (typeof val === 'string' && /^\s*[\d.+-]+\s+[\d.+-]+\s+[\d.+-]+\s*$/.test(val)) {
                const parts = val.trim().split(/\s+/).map(Number)
                if (parts.every((n) => Number.isFinite(n))) {
                  layer.color = [parts[0], parts[1], parts[2]]
                  layer.textColor = layer.color.slice()
                }
                break
              }
            }
          }
          const selfKey = 'selfcomp:' + (layer.id !== undefined ? layer.id : layer.name) + '|' + (eff.file || mp.shader || '?')
          if (!oneShotDiag.has(selfKey)) {
            oneShotDiag.add(selfKey)
            diag('效果采样自身的合成结果做反转 alpha 填充（' + nm + '）：该引用在 WE 中不可独立解析、不产生可见输出，已跳过（层 ' + (layer.name || layer.id) + '）')
          }
          break
        }
        if (failedEffects.has(eff)) continue
      }
      // [we-scene patch] pass 编译失败（缺失公共头/不支持的组合）时跳过**整个效果**，
      // 而不是只跳过这一个 pass。多 pass 效果的后续 pass 依赖前置 pass 写入的中间
      // target FBO（如 cursorripple 的 _rt_EightBuffer2）；只跳过失败的那个会让 combine
      // 之类的 pass 拿着没写过的 FBO 继续跑，把整层刷成纯白/花屏蒙版。
      // [we-scene patch] copy 命令 pass（`{"command":"copy","target":X,"source":Y}`）：
      // 无 material、无 shader，语义是把 source FBO 整块拷到 target FBO。
      // motionblur / audio_buffer_accumulation 靠它把「本帧累积结果」存进一个
      // unique FBO 当作下一帧的历史。不实现的后果不是少个效果，而是**画面冲白**：
      // accumulation pass 采样的历史缓冲永远是初始清零值，
      // `mix(pastAlbedo, albedo, rate)` 每帧把自己的输出又当输入，正反馈到饱和。
      // [we-scene patch] swap 命令（fluidsimulation 末尾乒乓）：交换 source/target
      // 两个 FBO 名指向的缓冲，不拷像素。下一帧的 curl 从「本帧 advection 产出」
      // 的场起步 —— effect.json 在 Velocity/Dye 链末尾各放一次 swap。
      // 只换 Map 的指向：unique 缓冲本身跨帧保留（在 fboCache 里），名字 A 此后
      // 指向原 B 的缓冲，所有按名解析的 bind 自动读到正确场。
      if (mp.swapCommand) {
        const a = mp.source ? effectFBOs.get(mp.source) : null
        const b = mp.target ? effectFBOs.get(mp.target) : null
        if (a && b && mp.source !== mp.target) {
          effectFBOs.set(mp.source, b)
          effectFBOs.set(mp.target, a)
          const ta = uniqueFboTags.get(mp.source)
          const tb = uniqueFboTags.get(mp.target)
          if (ta && tb) {
            uniqueFboTags.set(mp.source, tb)
            uniqueFboTags.set(mp.target, ta)
          }
        }
        continue
      }
      if (mp.copyCommand) {
        const srcEntry = mp.source ? effectFBOs.get(mp.source) : null
        const dstEntry = mp.target ? effectFBOs.get(mp.target) : null
        if (srcEntry && dstEntry) {
          // 用 copy 程序做一次全屏拷贝（不能用 blitFramebuffer：两侧尺寸可能不同）
          gl.useProgram(compProg)
          setBlend('normal')
          gl.bindFramebuffer(gl.FRAMEBUFFER, dstEntry.fbo)
          gl.viewport(0, 0, dstEntry.width, dstEntry.height)
          gl.bindVertexArray(vao)
          uploadQuad('pass', PASS_QUAD)
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, srcEntry.tex)
          gl.uniform1i(compUni.tex, 0)
          if (compUni.color !== null && compUni.color !== undefined) {
            gl.uniform4f(compUni.color, 1, 1, 1, 1)
          }
          // 历史缓冲拷贝是纯直通，不需要 Screen/Multiply 预处理
          if (compUni.blendPrep !== null && compUni.blendPrep !== undefined) {
            gl.uniform1i(compUni.blendPrep, 0)
          }
          gl.uniformMatrix4fv(compUni.mvp, false, IDENT_M4)
          // PASS_QUAD 是 6 顶点 TRIANGLES 列表（第二组重复对角线那两个点）。
          // 画 TRIANGLE_STRIP 4 个顶点时第 4 个刚好是重复的 TR，第二条退化，
          // 历史缓冲只写入一块对角三角。FBO 另一半留着清零/未定义，合成到
          // 画布再经层 FBO 倒置，就是 1444077782 左侧那块硬边白三角。
          // 其余效果 pass 一律 TRIANGLES 6，copy 必须同构。
          gl.drawArrays(gl.TRIANGLES, 0, 6)
          bindFinal()
        }
        continue
      }
      // [we-scene patch issue #10/#11] 空 pass（没有 shader 也不是命令 pass）直接跳过。
      // 形状来自 effects-parse 的「材质缺失 / 里没有 shader / pass 未识别」三条分支，
      // 那三处**已经**各自报了诊断。继续往下走会拿 `shader: null` 去解析
      // `shaders/null.frag` / `shaders/null.vert`，于是同一个根因后面再挂两条误导
      // 信息（「缺少 shaders/null.vert」+「pass 编译失败 shader=null」）——
      // 真正的原因反而被淹掉。
      if (!mp.shader) continue
      let progEntry
      try {
        progEntry = await matRuntime.getEffectProgram(mp.shader, combos, mergedTex)
      } catch (e) {
        const msg = (e && e.message) || String(e)
        // 已缓存的失败每帧每层都会再进这里；只在首次编译失败时打日志，避免刷屏拖垮 FPS 观感。
        if (!/已缓存/.test(msg)) {
          // [we-scene patch issue #10] 编译失败摘要**显式**走诊断通道（shader 名 +
          // 错误首行）。此前只有下面那句 console.warn，靠 scene-mount 的 `[we-scene]`
          // 前缀桥接才到得了宿主 —— 那层桥是给「忘了加诊断的告警」兜底的，
          // 关键失败不该依赖它。这里去掉前缀，避免同一件事被桥接再报一遍
          // （宿主侧要是同一条诊断出现两次，比不报还难读）。
          diag('跳过效果（pass 编译失败）: ' + mp.shader + ' — ' + String(msg).split('\n')[0].slice(0, 160))
          console.warn('跳过效果（pass 编译失败）:', mp.shader, msg)
        }
        failedEffects.add(eff)
        continue
      }
      const prog = progEntry.prog
      const uni = progEntry.uni
      if (progEntry.fragGlsl) chainFragGlsl.push(progEntry.fragGlsl)
      // 目标与输入
      let outFBO
      let passInput
      if (mp.target) {
        if (!inTargetSeq) {
          seqInput = curInput
          inTargetSeq = true
        }
        outFBO = effectFBOs.get(mp.target) || curInput
        passInput = seqInput
      } else {
        inTargetSeq = false
        outFBO = curDraw
        passInput = curInput
      }
      gl.useProgram(prog)
      const blendMode = mp.blending || 'normal'
      setBlend(blendMode)
      gl.bindFramebuffer(gl.FRAMEBUFFER, outFBO.fbo)
      gl.viewport(0, 0, outFBO.width, outFBO.height)
      // [we-scene patch 3486806915] 覆盖写 pass（setBlend else 分支=关混合；WE 镜像
      // Normal/Disable → loadOp DONT_CARE + 层目标 force_clear）先把 ping-pong 目标
      // 清透明：栅格化没画到的区域会原样留下目标旧内容 —— fboA 在 copy 阶段写的
      // solid 白底，被 skew Vertex 顶点位移（top≠0）的 quad 腾出来就是音频条旁的
      // 白楔（三角 = 原 quad − 位移 quad 的集合差，3486806915 #384）。
      // translucent/additive 是 LOAD 语义（保留目标），不清；!mp.target 保证
      // outFBO ≠ passInput 且不会被其他 pass 按名当历史读。
      // [we-scene patch] 例外：本帧第一次写 fboB 时必须清 —— 见 effectPassNeedsClear
      // 的注释。链中间 pass 的目标是**本帧**刚写出来的 passInput，LOAD 语义成立；
      // 链首 pass 的目标是上一帧残留的 fboB，没有「保留」可言。
      const needClear = effectPassNeedsClear(
        !!mp.target,
        blendMode,
        outFBO === fboB,
        !pongWritten,
      )
      if (!mp.target && outFBO === fboB) pongWritten = true
      if (needClear) {
        gl.clearColor(0, 0, 0, 0)
        gl.clear(gl.COLOR_BUFFER_BIT)
      }
      gl.bindVertexArray(vao)
      // [we-scene patch] 效果 pass 顶点空间按 shader 约定二选一（判定见 getEffectProgram）：
      //   mul(MVP) 系 → 像素 quad + 转置像素正交 MVP（WE 像素顶点语义，
      //     skew 位移 87px=层宽 34% 合理；NDC 下 87 个 NDC 直接跑出裁剪体，
      //     3470764447 Audio Bar 白块）。转置上传是 HLSL 行向量 `transpose(M)*v`
      //     的约定（同 xray 逆矩阵先例），直接喂列主元会丢平移项。
      //     [issue #22] quad 用 passQuadYUp（y 向上）+ ortho(0,w,h,0)（top=h），
      //     与 layerQuad/ortho(0,w,0,h) 的差别**只**在 a_Position 的 y 轴朝向：
      //     WE 顶点位移效果在 +left 时上抬左半边（y 向上语义），旧 quad 的
      //     a_Position.y 向下 ⇒ 方向镜像。恒等直通性不变（顶点的 FBO 行 == 携带 v，
      //     见 passQuadVertsYUp 注释），非位移类 pass 逐像素不受影响。
      //   NDC 直通系（gl_Position=vec4(a_Position,1)）→ NDC quad + 单位阵。
      const usePixelQuad = !progEntry.ndcDirect
      if (usePixelQuad) {
        uploadQuad('passYUp' + outFBO.width + 'x' + outFBO.height, passQuadYUp(outFBO.width, outFBO.height))
      } else {
        uploadQuad('pass', PASS_QUAD)
      }
      const passMVP = usePixelQuad
        ? mat4Transpose(mat4Ortho(0, outFBO.width, outFBO.height, 0, -10000, 10000))
        : IDENT_M4
      // 纹理绑定
      const texNames = mp.textures || []
      const maxTex = Math.max(texNames.length, 8)
      const resolutions = new Map()
      for (let ti = 0; ti < maxTex; ti++) {
        // 本槽的名字 = 上面合并好的 mergedTex（含 `$` 保留名 / 用户属性名的原槽回落）。
        // 这里曾经按 mp.textures / ov.textures 重新推一遍，与 mergedTex 是同一段逻辑的
        // 两份实现 —— 回落只写进 mergedTex 时，真正绑纹理的这一路就永远拿不到它。
        let name = mergedTex[ti] !== undefined ? mergedTex[ti] : null
        // bind 覆盖：定义在**每个 pass** 上（effect.json 的 passes[i].bind），
        // 由 effects-parse 存进 mp.binds。此前误读效果级的 eff.binds（恒为 undefined），
        // 使 cursorripple 这类多 pass 效果的 bind 全部失效：combine pass 的槽 1
        // 本该绑 previous（真实画面），落空后取到白纹理 → 整层被刷成纯白蒙版。
        for (const b of mp.binds || []) {
          if (b.index === ti) name = b.name
        }
        // WE 语义：槽 0 为空 = 当前输入 FBO（asInput）；'previous' 同义
        let entry
        // 槽为空且 shader 声明了 paintdefaultcolor：按该色兜底（WE 编辑器行为），
        // 比白纹理优先。blur_precise 未绑 mask 槽时遮罩恒黑 = 不模糊
        // （3476557017 日期/时钟发虚）。
        let paintDefault = null
        if (ti !== 0 && (name === null || name === undefined || name === '') && progEntry.samplerPaintDefaults) {
          const pc = progEntry.samplerPaintDefaults.get(ti)
          if (pc) paintDefault = matRuntime.getPaintDefaultEntry(pc)
        }
        if (ti === 0 && (name === null || name === undefined || name === '')) {
          entry = passInput
        } else {
          // [we-scene patch] 槽为空时先回退 shader 声明的默认贴图，再谈白纹理。
          // xray 的 sprite 槽（g_Texture2，`"default":"particle/halo_6"`）在 4 个壁纸里
          // 是 null —— 落白纹理会让开窗形状彻底消失（blendSample 恒 (1,1)、
          // 混合权重处处相同、画面对鼠标零响应）。
          if ((name === null || name === undefined || name === '') && progEntry.samplerDefaults) {
            const dflt = progEntry.samplerDefaults.get(ti)
            if (dflt) name = dflt
          }
          entry = resolveTextureName(name, passInput, effectFBOs, textures)
        }
        if (name === 'previous') entry = passInput
        if (entry === null) {
          // 只在「**声明了名字**却解析不到」时上报。空槽（ti ≥ 声明数 —— 上面的
          // `maxTex = Math.max(texNames.length, 8)` 会把槽补齐到 8 个）本来就该回落白，
          // paintDefault 命中的是作者意图的兜底 —— 这两种都不是故障，报了就是假警报
          // （实测：不改这条会 3/4 张壁纸各刷一条「名 null」）。
          // 真故障是「有名字但拿不到贴图」：这也是 blend 类效果把白当真实输入、
          // 进而整屏白的头号来源，故按 层+槽+名 去重报一次（§3.5 的静默清单）。
          if (!paintDefault && typeof name === 'string' && name) {
            const missKey = 'texmiss:' + (layer && layer.id !== undefined ? layer.id + '|' : '') + ti + '|' + name
            if (!oneShotDiag.has(missKey)) {
              oneShotDiag.add(missKey)
              diag(`纹理缺失，回落白色：层 ${(layer && layer.id) ?? '?'} 槽 ${ti} 名 ${name}`)
            }
          }
          entry = paintDefault || { glTex: whiteTex, width: 1, height: 1, tex: whiteTex }
        }
        let t = entry.fbo ? entry : { tex: entry.glTex || whiteTex, width: entry.width || 1, height: entry.height || 1 }
        gl.activeTexture(gl.TEXTURE0 + ti)
        gl.bindTexture(gl.TEXTURE_2D, t.tex)
        // [we-scene patch] 效果链输入槽（ti>=1）的环绕按**贴图自身**的 wrap 设置：
        // 官方效果 shader 普遍用「随 g_Time 无界增长的 uv」采样槽 1+ —— waterripple
        // 的法线槽是典型：rippleCoords.xy = uv + g_Time*g_AnimationSpeed²，
        // .zw = uv*1.333 - g_Time*g_AnimationSpeed²。包装端（gl-util 的 makeTexture*/
        // makeR8TextureMip）默认 CLAMP_TO_EDGE，于是坐标离开 [0,1] 就被钉在边缘纹素：
        // n1/n2 退化成常量 → normal 恒定 → 涟漪先变形、约 1/g_AnimationSpeed² 秒后
        // 完全消失（3295448069）。而 WE 的官方缺省是 REPEAT（tex-json clampuvs 缺省
        // false），故无标记的槽 1+ 一律 REPEAT。
        // 但**不是所有槽都能回绕**：xray 的 sprite 槽（particle/halo_6，tex-json
        // clampuvs:true）在 frag 里先 `saturate(unprojectedUVs)` 再以指针为中心缩放，
        // 开窗之外的像素 uv 落在 [0,1] 区间外并逐格重复 —— 强制 REPEAT 会让 halo
        // 形状无限平铺，整屏出现无数个相同开窗（2212279721）。clampUvs 标记由
        // scene-mount 从 .tex flags bit1（TEXI flag，229 张官方素材与 tex-json
        // clampuvs 逐一吻合，零反例）带入；程序化贴图按官方语义各自标注。
        // 槽 0 是层内容、passInput/effectFBOs 是渲染目标，保持 CLAMP —— 那正是下方
        // waterwaves 注释要的语义（uv 位移后采样到 quad 之外要贴边而不是回绕）。
        if (ti >= 1 && !entry.fbo && entry.glTex && entry.samplerWrapSet !== true) {
          const mode = entry.clampUvs === true ? gl.CLAMP_TO_EDGE : gl.REPEAT
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, mode)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, mode)
          // 贴图对象（entry）在多个 pass / 多帧之间共享，设一次即可，避免每帧的冗余调用。
          entry.samplerWrapSet = true
        }
        // [issue #23] 外扩链的槽 0（链输入 = padded FBO）按**内容尺寸**上报：
        // skew 家族的位移 = g_Texture0Resolution.zw × inset，放大成 padded 尺寸
        // 会让位移量随 padding 膨胀（与 WE 实测斜率矛盾，issue #22 数值论证）。
        // blur 等以 .zw 当 texel 的混合链拿到的会是内容 texel 而非真实 texel ——
        // 偏差 ≤ 2P/pw，且这类链一般不与 skew 同链，可接受。
        // 实现：换上报用的 t 本体（tex 仍指 padded FBO 纹理，只改 width/height 字段），
        // resolutions.set 一行保持 M1.7 判据的字面形状（verify-mat 按字面求值）。
        if (padPx > 0 && entry === passInput) t = { tex: t.tex, width: fboW, height: fboH }
        resolutions.set(ti, [t.width, t.height, t.width, t.height])
      }
      // 系统 uniform（mvp 随 quad 空间，见上方说明）
      // g_EffectModelViewProjectionMatrix：pass 顶点 → 画布 NDC。链末端 compositeLayer
      // 把 FBO 内容按层矩形贴回画布（model*scale(w,h)，FBO 全域=层矩形全域），
      // 所以 pass 像素先归一到层局部 [-0.5,0.5]，再经同一模型矩阵到世界、经 viewProj
      // 到画布 NDC。NDC 直通 quad 的局部归一是 scale(0.5)。puppet contentRect 的
      // 映射不走这层矩形基准，此处不覆盖（语料暂无 backgroundTexture×puppet）。
      let effectScreenMVP = null
      if (uni.get('g_EffectModelViewProjectionMatrix')) {
        const base = camCtrl.layerModelMatrix(layer, cam)
        let em = mat4Scale(base.m, base.w, base.h, 1)
        // [issue #22] 像素 quad 换成 y 向上（passQuadYUp + ortho(0,w,h,0)）后，
        // pass 像素 → 层局部的归一化也必须翻 y：pass y=0 在屏幕**下**方 → 局部 +0.5，
        // y=h 在屏幕上方 → 局部 −0.5。旧式 (x/w−0.5, y/h−0.5) 在新空间会把
        // shine/godrays 的 v_ScreenCoord 上下颠倒（它们拿该矩阵把 pass 顶点投到
        // 画布 NDC 采样 _rt_FullFrameBuffer，屏幕对齐语义必须保持不变）。
        // M·p = S·p + t：先 scale(1/w, −1/h) 再 translate(−0.5, +0.5)，即
        // mat4Translate(mat4Scale(I, 1/w, −1/h), −0.5, +0.5)（math.js 的
        // Translate/Scale 都是右乘，T·S 才是「先缩放后平移」）。
        // [issue #23] 外扩链（padPx>0）再减去内区起点 P：局部坐标以**内容**为准
        // （内区 [P, P+w] ↔ 层局部 [−0.5, +0.5]），屏幕对齐语义不变。
        em = usePixelQuad
          ? mat4Multiply(em, mat4Scale(
              mat4Translate(mat4Identity(), -0.5 - padPx / fboW, 0.5 + padPx / fboH, 0),
              1 / fboW, -1 / fboH, 1,
            ))
          : mat4Multiply(em, mat4Scale(mat4Identity(), 0.5, 0.5, 1))
        effectScreenMVP = mat4Transpose(mat4Multiply(viewProj, em))
      }
      bindSystemUniforms(uni, layer, time, cam.projW, cam.projH, passMVP, layerOrtho, IDENT_M4, resolutions, layerOrtho, cam, effectScreenMVP)
      // 常量（material 名 → uniform 映射）
      // [we-scene patch] 先跑常量脚本：带 {script} 的常量逐帧求值后才是当前值。
      // cacheKey 用 shader + pass 序号，保证同一 pass 的沙箱跨帧复用（脚本有内部状态）。
      // [we-scene patch] 常量动画的控制器必须**先于** scriptedConstants 预建：
      // 沙箱创建即同步补发媒体事件，getAnimation() 要能拿到本常量的控制器。
      const constCacheKey = (layer.id || layer.name || '?') + '|' + (mp.shader || '?') + '|' + fi
      const constMerged = { ...(mp.constants || {}), ...((ov && ov.constantshadervalues) || {}) }
      // [issue #23] 顶点位移越界的一次性 info：效果链 FBO = 图层纹理尺寸，位移
      // 超出「内容四周留白」的部分直接被裁。渲染器不知道内容墨迹边距，只能按
      // **常量 inset × 内容尺寸**（注意：外扩链用 fboW/fboH 而不是 padded 的
      // outFBO 尺寸 —— 位移量以内容为基准）估算给个提示（skew 家族的
      // left/right/top/bottom；transform 的 offset/scale、foliagesway 的时变摆动
      // 不在此列，估不了就不报）。
      // [issue #23 P1] 文字层已外扩（padPx ≥ disp）= 裁切已被吸收，不再报；
      // 预算被截断（disp > padPx）或非文字层才报。只 info 不 warn：位移大 ≠ 一定
      // 裁 —— 2748169441 的 top=-0.97 是作者要的「剪切后斜带」造型。
      // one-shot 按 层+shader 去重，不刷屏。
      if (usePixelQuad && progEntry.vertexDisplace) {
        const insetNum = (k) => {
          const raw = constMerged[k]
          const n = raw !== null && typeof raw === 'object' ? Number(raw.value) : Number(raw)
          return Number.isFinite(n) ? Math.abs(n) : 0
        }
        const lR = Math.max(insetNum('left'), insetNum('right')) * fboH
        const tB = Math.max(insetNum('top'), insetNum('bottom')) * fboW
        const disp = Math.max(lR, tB)
        if (disp > 4 && !(padPx > 0 && disp <= padPx + 0.5)) {
          const clipKey = 'vclip:' + (layer.id !== undefined ? layer.id : layer.name) + '|' + (mp.shader || '?')
          if (!oneShotDiag.has(clipKey)) {
            oneShotDiag.add(clipKey)
            diag(
              '顶点位移效果可能裁切：层 ' + (layer.name || layer.id) + ' ' + (mp.shader || '?') +
                ' inset ≤ ' + Math.round(disp / Math.max(fboW, fboH) * 100) + '% → 位移约 ' + Math.round(disp) +
                'px（画布 ' + fboW + '×' + fboH + (padPx > 0 ? '，外扩 ' + padPx + 'px 后仍超出' : '') +
                '）；效果目标=图层尺寸，内容边距不足时超出部分被裁（issue #23）',
            )
          }
        }
      }
      matRuntime.ensureConstAnimRecs(constMerged, constCacheKey, time)
      matRuntime.bindConstants(
        uni,
        matRuntime.animatedConstants(
          matRuntime.scriptedConstants(
            constMerged,
            constCacheKey,
            time,
            layer,
          ),
          constCacheKey,
          time,
          layer,
        ),
        progEntry.matMeta,
      )
      gl.drawArrays(gl.TRIANGLES, 0, 6)
      // 更新乒乓
      if (!mp.target) {
        const tmp = curDraw
        curDraw = curInput
        curInput = outFBO
        void tmp
      }
    }
    // [we-scene patch] 容器合成前判定「效果输出的 alpha 是否携带形状信息」。
    // 判据是最后一个 pass 的 frag 里 alpha 的写法：若只写 `alpha = scene.a`
    // （audio_ring 那类，空容器下恒为 0），alpha 无信息，rgb 必须直接叠加；
    // 若写成 `bar * opacity` / `max(scene.a, …)` 之类（Simple_Audio_Bars），
    // 形状就在 alpha 里，必须按 alpha 遮蔽，否则整块 quad 被 rgb 刷满。
    // 结果缓存在图层上供 compositeLayer 取用（见那里的详细注释）。
    // [we-scene patch] 只有「空容器效果画布」才需要那套 alpha 语义判定
    // （见 compositeLayer 的 [A]/[B] 注释）。组渲染目标的容器层内容是子层的
    // 真实 RGBA 合成图，alpha 本来就携带形状，按普通 over 合成即可 —— 走
    // premultiplied 分支会在「无信息 → 加法」判定下把胶带按加法糊上去。
    if (layer.isContainer && !layer.groupTex && !usePassthrough && layer.containerAlphaMeaningful === undefined) {
      // [we-scene patch] 必须扫**整条效果链**，不能只看最后一个 pass。
      // 2974757317 的「音频1/音频2」链是 Simple_Audio_Bars → scroll → opacity，
      // 而 scroll/opacity 都是直通效果（`gl_FragColor = albedo;`，没有 float alpha），
      // 只看末尾就取不到任何 alpha 信息 → 误判成「无信息 → 加法」→ 音频条又被
      // 刷成整块白（实测两块白色矩形）。语义上只要链上**有一个** pass 把形状写进
      // alpha，最终 FBO 的 alpha 就携带形状，就该按 alpha 合成。
      // 判据实现与 verifier 单源共享（chainAlphaMeaningful 的注释即两族语义）。
      layer.containerAlphaMeaningful = chainAlphaMeaningful(chainFragGlsl)
      diag(`container "${layer.name || '?'}" alpha ${layer.containerAlphaMeaningful ? '携带形状 → SRC_ALPHA' : '无信息 → 加法'}`)
    }
    // [we-scene patch] puppet 收尾：效果链输出的是**贴图空间**的成品（丝袜已经合成
    // 在腿上、蒙版已按层矩形生效），现在才让网格采样它做形变。走的仍是无效果那条
    // drawPuppetDirect 路径，只是把采样源换成链尾 FBO。
    if (isPuppet) {
      meshDrawer.drawPuppetDirect(layer, cam, viewProj, width, height, time, curInput.tex)
      return
    }
    // 合成。容器效果画布按上面的判定选择混合方式（见 compositeLayer 注释）
    // [we-scene patch] passthrough 层绕开 [A]/[B] 那套判定：它的 FBO 里是
    // 「背景 + 效果」的**不透明**结果，按普通 over 直接盖回原位即可
    // （效果没改动的像素恰好等于原背景，视觉上零遮挡）。走 premultiplied 的
    // 加法分支会把整块背景又加一遍，画面直接过曝。
    // [issue #23] 外扩链等比放回（chainScale，见 compositeLayer 注释）：
    // FBO 全域 =「内容 + 2P」，对称外扩 ⇒ 内区恰好落回原层矩形，padding 区
    // 显示到层矩形之外，与 WE 的溢出观感一致。
    // passthrough 与无贴图透明容器（usePassthrough / !texObj && !groupTex && !solid）
    // 在 copy 阶段未应用 layer.alpha（color4[3]）：drawBackdropToFBO 强制 alpha=1，
    // transparentTex 乘任何颜色仍为 0。链尾按普通 over 或加法缩放 rgb 补回整层透明度；
    // 有贴图 / groupTex / solid 的层已在 copy 阶段乘过 color4，链尾保持 [1,1,1,1]。
    const compColor = (usePassthrough || (!texObj && !layer.groupTex && !layer.solid))
      ? (layer.isContainer && !layer.groupTex && !usePassthrough && !layer.containerAlphaMeaningful
          ? [color4[3], color4[3], color4[3], color4[3]]
          : [1, 1, 1, color4[3]])
      : [1, 1, 1, 1]
    compositeLayer(compProg, curInput.tex, compColor, layer, cam, viewProj, width, height, !!layer.isContainer && !layer.groupTex && !usePassthrough, null, null,
      padPx > 0 ? [chainW / fboW, chainH / fboH] : null)
  }

  return {
    gl,
    async render(...args) {
      try { await renderScene(...args) } finally { fsrCtrl.clearTarget(); fsrCtrl.setMipBias(0) }
    },
    /**
     * 按实际完成的绘制报告状态，包含关闭时的回退原因。
     * @returns {{mode: 'off'|'fsr31-quality'|'fsr31-balanced'|'fsr31-performance', reason?: string, inputWidth?: number, inputHeight?: number, outputWidth?: number, outputHeight?: number}}
     */
    getUpscalingState: function () {
      return fsrCtrl.getState()
    },
    /** 上下文是否已丢失（或浏览器已判死）。宿主据此决定重挂载；见 onContextLost 的说明。 */
    contextLost: function () {
      return contextLost || (typeof gl.isContextLost === 'function' && gl.isContextLost())
    },
    getFBO: fboSys.getFBO,
    getEffectProgram: matRuntime.getEffectProgram,
    progCache: matRuntime.progCache,
    shaderResolver,
    whiteTex,
    /**
     * [we-scene patch 2026-09-26] 视频纹理上传倍率（1 = 不额外压；0.5 = 半幅上传）。
     *
     * 宿主帧率守门在后处理降到底之后用它继续下坡。存在意义：WKWebView 逐帧
     * `texImage2D(DOM 源)` 要同步跨进程取像素，代价随像素数线性（实测 2570×1446
     * → 16fps、1280×720 → 29fps、不传 → 满帧），全屏视频层没有别的减压手段。
     * 只由宿主调用；非法值按 1（原行为）。
     */
    setVideoTexScale: function (s) {
      const v = Number(s)
      videoTexScale = Number.isFinite(v) && v > 0 && v <= 1 ? v : 1
    },
    /** [we-scene patch 2026-09-26] 诊断出口：视频纹理上传现状（守门据此跳过无视频的场景） */
    videoUploadStats: function () {
      return {
        uploadsPerSec: videoUploadsPerSec,
        costMs: Math.round(videoUploadCostMs * 10) / 10,
        texScale: videoTexScale,
        tex: videoTexReportedSize,
      }
    },
    /**
     * [we-scene patch] ROI 图层裁剪统计（V5 方案 E 的可观测面，verify-occlusion
     * 与宿主诊断读这里）：lastFrame = 上一帧因 ROI 跳过的层数；gateLastFrame =
     * 到达 ROI 闸门的层数（分母）；frames = 带 ROI 渲染的帧数；totalCulled =
     * 累计跳过层数。
     */
    roiCullStats: function () {
      return { lastFrame: roiCullLastFrame, gateLastFrame: roiGateLastFrame, frames: roiCullFrames, totalCulled: roiCullTotal }
    },
    // 场景切换时清空 shader 相关缓存（避免复用上一个场景的 shader 源/程序）
    resetShaderCaches: function () {
      matRuntime.resetShaderCaches()
    },
    // 运行时切换效果降采样系数（性能档位：0=全质量，1=效果链 ≤ 屏幕尺寸）
    setFboCapFactor: function (v) {
      fboCapFactor = v
    },
    // [we-scene patch] 抗锯齿模式热切换：'off' | 'fxaa' | 'msaa2' | 'msaa4'。
    // 非法值按 off 处理；MSAA 目标在下一帧 renderScene 开头按新档位重建。
    setAntiAliasing: function (mode) {
      aaMode = (mode === 'fxaa' || mode === 'msaa2' || mode === 'msaa4') ? mode : 'off'
    },
    setShadowQuality: function (q) {
      shadowSys.setQuality(q)
    },
    shadowStats: function () {
      return shadowSys.getStats()
    },
    // [we-scene patch] 后处理总开关热切换（false = 效果链直通 + 跳整屏后期层 + 关 Bloom）
    setEffectsEnabled: function (on) {
      effectsEnabled = !!on
    },
    // [we-scene patch] 当前帧的「最终绘制目标」FBO（MSAA 开 = 多重采样 FBO，
    // 关 = null 即默认帧缓冲）。粒子系统自己绑帧缓冲，经这个出口拿同一目标。
    getFrameTarget: function () {
      return groupTarget ? groupTarget.fbo.fbo : frameTarget()
    },
    // [we-scene patch] 「当前已绘制内容」纹理捕获（REFRACT 粒子注入用）。
    // 使用 backdropForDraw 带出独立 scratch 副本：HDR/组目标激活时 captureBackdrop
    // 会直接返回当前绑定写入的目标纹理，直接采样会在 drawArraysInstanced 触发 GL_INVALID_OPERATION (1282)。
    captureSceneTexture: function (w, h) {
      return fboSys.backdropForDraw(w, h)
    },
    // [we-scene patch] 注入粒子推进+按层渲染回调：
    //   advanceFn() — 每帧推进所有粒子系统（由宿主管理 dt 和 audio）
    //   renderByLayerFn(layerId, cam, viewProj, w, h) — 按图层渲染对应粒子系统
    setParticleRenderer: function (advanceFn, renderByLayerFn) {
      particleAdvanceFn = typeof advanceFn === 'function' ? advanceFn : null
      particleRenderByLayer = typeof renderByLayerFn === 'function' ? renderByLayerFn : null
    },
    // [we-scene patch] 注入效果常量脚本运行时：
    //   setConstantScriptRuntime(evalObjectScript, { userProperties, audioViews, shared })
    // 不注入时带 {script} 的效果常量退化为初始快照（即改动前的行为）。
    setConstantScriptRuntime: matRuntime.setConstantScriptRuntime,
    /** 已创建的效果常量沙箱收到 applyUserProperties（惰性缓存，挂载时可能还是空的） */
    applyConstUserProperties: function (changed) {
      matRuntime.applyConstUserProperties(changed)
    },
    /** [we-scene patch] 效果常量脚本的加载统计（调试出口） */
    constantScriptStats: function () {
      return matRuntime.constantScriptStats()
    },
    /** [we-scene patch] 跨层合成的 A/B 开关（调试出口） */
    setCompositeEnabled: function (on) {
      compositeEnabled = !!on
    },
    /** [we-scene patch] 跨层合成表的调试出口：本帧解析出的 `_rt_imageLayerComposite_*` */
    compositeStats: function () {
      const out = []
      const px = new Uint8Array(4)
      for (const [name, fbo] of compositeFBOs) {
        let center = null
        try {
          gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fbo)
          gl.readPixels(fbo.w >> 1, fbo.h >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
          center = [px[0], px[1], px[2], px[3]]
        } catch { }
        out.push({ name, w: fbo.w, h: fbo.h, center })
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      return out
    },
    // [we-scene patch 2026-09-28] 效果常量动画控制器（按动画**定义对象**查）。
    // 给脚本 API `IMaterial.getAnimation(name)` 用（见 text.js makeEffectHandle）：
    // 返回渲染侧正在推进的那个控制器，play()/setFrame() 才真的作用到画面。
    getConstantAnimation: function (def) {
      return matRuntime.getConstantAnimation(def)
    },
    // [we-scene patch] 注入 puppet 网格绘制回调：fn(layer, mvp, { time })
    // 由宿主用 MDL 渲染器实现；puppet 图层按自身 z 序参与图层循环与效果链。
    setPuppetRenderer: function (fn) {
      puppetDrawFn = fn
    },
    /**
     * [we-scene patch 2026-10-03] **装配期预编译**模型材质程序（F17）。
     *
     * 为什么必须预编译而不是首帧 fire-and-forget：`getEffectProgram` 的 include 解析是
     * **异步**的（官方头文件按需从 local-assets 取），而编译失败会把 null 写进 progCache
     * 当**永久哨兵** —— 首帧抢跑时头还没到，这条 shader 就被判死刑，表现是
     * `core`/`backgroundsphere` 这类材质**时好时坏**（同一构建两次运行一次报 undeclared
     * 一次通过）。装配期 `await` 一次把所有 include 落进缓存，之后每帧都是缓存命中。
     * 失败仍回落通用网格程序（返回 false），不影响挂载。
     */
    prepareMeshMaterial: meshDrawer.prepareMeshMaterial,
    /**
     * [P1-2] 首帧程序预建（PERF-PLAN P1-2）：贴图就绪后、渲染循环开始前，按渲染循环
     * **同一套合并规则**（combos / 场景覆盖 / oscilloscope 特例 / textureFallbacks 回落）
     * 算出首帧要请求的全部 (shader, combos, textures) 并发建好。progCache 命中后首帧
     * 只剩绘制，hlsl2glsl 转译与链接开销移进装配段与其它装配工作重叠。
     * 失败在这里**静默**：首帧按旧路径请求时会重试并照旧报诊断/写 null 哨兵，行为不变。
     * 可见性与渲染循环同口径（visible === false 跳过；脚本中途翻可见的层回退首帧编译）。
     * 本函数**永不抛**：内部任何意外都降级为 console.warn，装配/首帧行为不变。
     * @param textures 渲染循环同一张「名字 → 纹理」表（scene-mount 装配时的 textures），
     *   textureFallbacks 回落判定用它（与 renderEffectChain 同口径）。
     */
    async prewarmPrograms(layers, textures) {
     try {
      const specs = []
      const seen = new Set()
      for (const layer of layers || []) {
        if (!layer || layer.visible === false) continue
        for (const eff of layer.effects || []) {
          const passes = eff.materialPasses || []
          for (let pi = 0; pi < passes.length; pi++) {
            const mp = passes[pi]
            const ov = eff.passes && eff.passes[pi]
            if (!mp || !mp.shader) continue
            // —— 以下与 renderEffectChain 的 pass 头部逐条对应（改那边必须同步这里）——
            const combos = { ...(mp.combos || {}), ...((ov && ov.combos) || {}) }
            if (/audio_responsive_oscilloscope/i.test(mp.shader || '')) {
              const oc = (ov && ov.combos) || {}
              const mc = mp.combos || {}
              if (oc.WRITEALPHA === undefined && mc.WRITEALPHA === undefined) combos.WRITEALPHA = 1
              if (oc.TRANSPARENCY === undefined && mc.TRANSPARENCY === undefined) combos.TRANSPARENCY = 1
            }
            const mpT = mp.textures || []
            const ovT = (ov && ov.textures) || []
            const mergedTex = []
            for (let i = 0; i < Math.max(mpT.length, ovT.length); i++) {
              mergedTex[i] = ovT[i] !== undefined && ovT[i] !== null ? ovT[i] : mpT[i] !== undefined ? mpT[i] : null
            }
            if (ov && Array.isArray(ov.textureFallbacks)) {
              for (let i = 0; i < mergedTex.length; i++) {
                const nm = mergedTex[i]
                if (typeof nm !== 'string' || nm === '') continue
                if (textures && textures.get(nm)) continue
                const fb = ov.textureFallbacks[i]
                if (fb) mergedTex[i] = fb
              }
            }
            // 去重口径含纹理名（texCombos 只在 getEffectProgram 内并入键；同名同
            // combos 的重复 pass 在这里就挡掉，省掉无谓的缓存查询）。
            const dedupe =
              mp.shader + '\u0000' + effectComboKey(mp.shader, combos) + '\u0000' +
              mergedTex.map((t) => (t == null ? '\u0001' : String(t))).join('\u0002')
            if (seen.has(dedupe)) continue
            seen.add(dedupe)
            specs.push({ shader: mp.shader, combos, textures: mergedTex })
          }
        }
      }
      await Promise.all(specs.map((s) => matRuntime.getEffectProgram(s.shader, s.combos, s.textures).catch(() => {})))
     } catch (err) {
      console.warn('[we-scene] 程序预建失败（忽略，首帧按旧路径编译）:', (err && err.message) || err)
     }
    },
    // [we-scene patch 2026-10-03] 注入**模型几何提供者**（宿主的 mdl 渲染器实例）：
    // 材质 shader 路径要用它的 resolveMeshes/resolveMesh 取交错 VBO 与索引缓冲。
    setMeshProvider: function (p) {
      meshProvider = p
    },
    /** [we-scene patch 2026-10-03] 模型材质路径总开关（false = 全部走通用网格程序） */
    setMeshMaterialEnabled: function (on) {
      meshMaterialEnabled = on !== false
    },
    // [we-scene patch] 注入音频频谱快照源：fn() → { left16, right16, …, left64, right64 }。
    // 宿主每帧先推进模拟器/采集器再进入 render；这里是纯读取（见 render/audio.js）。
    setAudioProvider: setAudioProvider,    // [we-scene patch] 注入统一指针源：fn() → createPointerSource() 的返回值
    // （见 render/pointer.js）。渲染器从中读归一化指针喂 g_Pointer* uniform 与
    // 相机/对象视差，并在帧内回调其 syncWorld(cam, parOffX, parOffY) 把世界坐标
    // 算回去供脚本/粒子/hit-test 使用。宿主负责挂载与 dispose。
    setPointerProvider: setPointerProvider,
    // [we-scene patch] 视差上下文。每层位移由 layerParallaxOffset(layer, ctx)
    // 按 mode 分发（legacy / mirage）；hit-test 与粒子宿主共用。
    getParallaxOffset: function () {
      return parallaxCtx
    },
    // perspective 图层相机眼点（渲染世界坐标），无透视层返回 null。hit-test 用。
    getPerspectiveEye: function () {
      return perspEye
    },
    // [we-scene patch 2026-10-07] 编辑器（W15）：模型层按上一帧相机绘制所用的 MVP
    // （与 drawPuppetDirect 同一套：viewProj[perspective 层换透视 VP] · puppetModelMatrix），
    // 网格坐标 → 画布 NDC。还没画过一帧返回 null。
    getModelMvp: function (layer) {
      const f = lastFrameMats
      if (!f || !layer) return null
      const vp = layer.perspective && f.viewProjPersp ? f.viewProjPersp : f.viewProj
      return mat4Multiply(vp, camCtrl.puppetModelMatrix(layer, f.cam))
    },
    // 释放 WebGL 上下文（loseContext → 浏览器回收全部纹理/FBO/program/buffer）
    dispose: function () {
      try {
        // 先摘监听：loseContext() 会触发 webglcontextlost，若不先摘，每次正常卸载
        // 都会被自己的处理器记成「上下文丢失」并上报一条诊断（假故障）。
        if (canvas && typeof canvas.removeEventListener === 'function') {
          canvas.removeEventListener('webglcontextlost', onContextLost)
          canvas.removeEventListener('webglcontextrestored', onContextRestored)
        }
        fsrCtrl.disposeFsrResources()
        // 再全量释放：**必须在 loseContext() 之前** —— 上下文一旦丢失，后续 delete
        // 全是 no-op，等于没释放。这一步把「靠扩展回收」变成「自己回收 + 扩展兜底」，
        // 扩展不可用时也能确定性归还（docs/ENGINE-REVIEW-2026-10.md §3.1）。
        glReg.destroyAll()
        const ext = gl.getExtension('WEBGL_lose_context')
        if (ext) ext.loseContext()
      } catch (e) { /* 忽略：无法强制释放时交给 GC 兜底 */ }
    },
    /** GPU 资源在册数量（诊断出口）：卸载后应归零，否则说明有创建点漏登记或漏释放。 */
    glStats: function () {
      return glReg.stats()
    },
  }
}


export { ALIGN, makeTexture, makeTextureMip, makeCompressedTextureMip, compressedFormatFor, makeR8TextureMip }
