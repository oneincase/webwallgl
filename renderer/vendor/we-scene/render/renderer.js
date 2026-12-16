import { mat4Identity, mat4Multiply, mat4Ortho, mat4RotateX, mat4RotateY, mat4RotateZ, mat4Translate, mat4Scale, mat4Invert, mat4Transpose, mat4TransformPoint, buildCamera, buildLayerPerspectiveVP, isPerspectiveScene, layerParallaxOffset, resolveParallaxFormula, parallaxDepthFactor, layerWorldOrigin, letterboxBands } from './math.js'
import { hlsl2glsl } from './hlsl2glsl.js'
// WebGL2 pass 管线：copy → 效果链（FBO 乒乓）→ 合成。层 FBO 正立（v-down）。
// ALIGN/makeTexture* re-export 供 hittest / verify 与本文件共用同一份。
import { COLOR_BLEND_GL, BLEND_PREP, COMPOSITE_BLEND_FRAG, COPY_VERT, COPY_FRAG, COPY_LIT_VERT, COPY_LIT_FRAG, COMPOSITE_FRAG, BACKDROP_FRAG, FXAA_FRAG, BLOOM_LIGHTMAP_VERT, BLOOM_LIGHTMAP_FRAG, BLOOM_BLUR_VERT, BLOOM_BLUR_FRAG, BLOOM_APPLY_FRAG, TONEMAP_FRAG, layerQuadVerts, passQuadVerts, passQuadVertsYUp, localQuadVerts, localQuadVertsYup, GL_TYPES, ALIGN } from './renderer-glsl.js'
import { linkProgram, linkProgramParallel, compile, parseVec3Local, makeTexture, makeTextureMip, makeCompressedTextureMip, compressedFormatFor, makeR8TextureMip } from './gl-util.js'
import { createGlRegistry } from './gl-registry.js'
import { createFsr31Upscaler } from './fsr31.js'
import { createFsr31CompositeInputs } from './fsr31-composite.js'
import { createFsr31SceneInputs, fsr31DepthToView, fsr31Jitter, fsr31LayerDepth, fsr31RenderSize, FSR31_SCENE_FOV } from './fsr31-scene.js'
import { createAnimation, linkAnimations } from './animation.js'
// applyBlending：WE 32 个混合模式的 CPU 逐字实现，供 applyColorBlendCPU 在
// shader 侧混合的模式下做参考（effects.js 零 import，不构成环）。
import { applyBlending } from './effects.js'

/**
 * [we-scene patch] puppet 骨骼动画能把网格推出层矩形多远（视锥裁剪的额外余量，[x, y] 像素）。
 *
 * 视锥裁剪判的是图层的**静态** origin，可 puppet 的网格是被骨骼动画推着走的：
 * 「停在屏外、靠动画开进画面」的层会被每帧裁掉，动画永远播不出来。
 * 2477602742 的三节火车 origin 在 x=5613/11478/17315（场景仅 2560 宽），
 * Train2/Train3 静态判定下必被裁；它们的动画把根骨拉出 18000+px，正是驶过道口的那几秒。
 * 症状是道口灯闪、栏杆落、汽笛响，唯独没有车。
 *
 * 单独导出而非内联在 isLayerOffscreen 里，是为了能被 verify-groups 直接调用做回归 ——
 * 内联时只能用正则近似检查接线，改坏了测不出来。
 */
export function puppetAnimMargin(layer) {
  const b = layer && layer.puppet && layer.puppet.animBound
  if (!b) return [0, 0]
  // 两轴量级差很大（火车 x=18046 / y=4425），必须分轴，共用一个余量会过度放宽
  return [b.x * Math.abs(layer.scale[0]), b.y * Math.abs(layer.scale[1])]
}

/**
 * [we-scene patch] 图层的「裁剪包围盒」：世界 AABB 中心/半宽高 + 余量（**纯函数**）。
 *
 * 从 isLayerOffscreen 的闭包内提到模块级导出，理由与上面的 puppetAnimMargin 逐字相同：
 * 视锥裁剪与 ROI 图层裁剪（V5 方案 E）必须共用**同一份** AABB/余量口径（视差上界、
 * puppet 动画余量这类「多裁一层就是事故」的逻辑只允许一个真源），而内联在
 * createRenderer 闭包里时 verify 只能用正则近似检查接线 —— **改坏了测不出来**。
 * 提到模块级之后 verify-occlusion 可以直接调用它做行为断言（同 puppetAnimMargin 被
 * verify-groups 直接调用的先例）。
 *
 * parallaxCtx 必须由调用方传入（renderScene 每帧就地更新它，是闭包态）；
 * 其余输入全部来自 layer / cam。返回 null = 该层不参与任何 AABB 裁剪
 * （透视场景 / 透视图层 / 尺寸未知），调用方照画。
 */
export function layerCullBoundsOf(layer, cam, parallaxCtx) {
  // 透视场景的世界单位不是像素，2D AABB 裁剪会把几乎所有层判到窗外。
  if (cam && cam.perspective) return null
  // perspective 图层：X/Y 旋转 + 透视投影后 2D AABB 不再成立（旋转可以把屏外
  // 边缘转进画面），停用裁剪。
  if (layer.perspective) return null
  const sw = layer.size[0] * layer.scale[0]
  const sh = layer.size[1] * layer.scale[1]
  // 尺寸未知（0）的层不裁：文字/声音/纯效果层的 size 常为 0，但仍可能有内容
  if (sw === 0 || sh === 0) return null
  // 负缩放（镜像）会让宽高为负，取绝对值才是真实包围盒
  let halfW = Math.abs(sw) / 2
  let halfH = Math.abs(sh) / 2
  // 旋转后的 AABB：用旋转矩阵作用于半宽半高向量，取绝对值之和
  const ang = layer.angles[2]
  if (ang !== 0) {
    const c = Math.abs(Math.cos(ang))
    const s = Math.abs(Math.sin(ang))
    const rw = halfW * c + halfH * s
    const rh = halfW * s + halfH * c
    halfW = rw
    halfH = rh
  }
  const cx = layer.origin[0]
  const cy = cam.projH - layer.origin[1]
  // 视差与相机抖动会让层浮动；留余量避免边缘层被误裁。
  // 注意：**相机抖动（camerashake）没有进这个余量**（它右乘到 viewProj 上做世界平移，
  // cam 自身不变）。当前语料 21 张开启抖动的场景 roughness 全部 ≤1，峰值 ≤12.2px
  // （1080p）≪ 64px，所以不可触发；若将来出现 roughness>1 且 amp 较大的场景，
  // 这里需要补上 shake 位移，否则 ROI 会在摇镜时误裁可见区边缘的层。
  let margin = 64
  if (layer.parallaxDepthOwn || layer.parallaxDepth || layer.parallaxDepthProp) {
    if (parallaxCtx.active && parallaxCtx.mode === 'mirage') {
      // 引擎原式上界 = |anchor − center + mouse| × |d| × amount（静态项也计入，
      // 见 math.js mirageParallaxOffset）
      const depth = layer.parallaxDepthProp || layer.parallaxDepth || [0, 0]
      const anchor = layer.parallaxAnchor || [cx, cam.projH - cy]
      const ox = Math.abs(anchor[0] - parallaxCtx.cx + parallaxCtx.mx) * Math.abs(depth[0]) * parallaxCtx.amount
      const oy = Math.abs(anchor[1] - parallaxCtx.cy + parallaxCtx.my) * Math.abs(depth[1]) * parallaxCtx.amount
      margin += ox + oy
    } else if (parallaxCtx.active && layer.parallaxDepth) {
      // Legacy 上界 = |d|/2 × |parOff|（parOff 已 60px 封顶）
      margin += Math.abs(parallaxDepthFactor(layer.parallaxDepth[0]) * parallaxCtx.lx)
      margin += Math.abs(parallaxDepthFactor(layer.parallaxDepth[1]) * parallaxCtx.ly)
    }
  }
  // [we-scene patch] puppet 的骨骼动画会把网格推离 origin，而这里判的是**静态** origin，
  // 于是「停在屏外、靠动画开进来」的层会被每帧裁掉，动画永远播不出来。
  // 2477602742 的三节火车 origin 在 x=5613/11478/17315（场景仅 2560 宽），
  // 动画把根骨从 +102 拉到 -17944 —— 那正是火车驶过道口的那几秒。
  // 症状是道口灯闪、栏杆落、汽笛响，唯独没有车。
  const ext = puppetAnimMargin(layer)
  return { cx, cy, halfW, halfH, marginX: margin + ext[0], marginY: margin + ext[1] }
}

/**
 * [we-scene patch] ROI 相交判定（**纯函数**，isLayerOutsideRoi 与 verify 共用）：
 * 包围盒（已含与视锥裁剪同源的余量）与**全部** ROI 世界矩形都不相交 → true（可跳过）。
 * 多矩形天然支持：任一相交就画。
 *
 * 这里是**严格**相交（`>` / `<`）：边界接触算不相交 → 跳过。余量已把 AABB 外扩，
 * 边界接触意味着图层本体离 ROI 至少一个余量，必然落在可见区之外 —— 保守方向仍是
 * 「多画」，只有确认完全不相交才跳（漏画在 preserveDrawingBuffer 画布上会留陈旧像素）。
 */
export function layerBoundsOutsideRoi(b, roiRects) {
  // 没有 ROI（undefined / 空表）= 不裁 —— 宿主没推遮挡时与引入本功能前**零行为差**
  if (!roiRects || roiRects.length === 0) return false
  // 包围盒未知（透视场景 / 透视图层 / 尺寸 0）→ 不裁，照画
  if (!b) return false
  for (let i = 0; i < roiRects.length; i++) {
    const r = roiRects[i]
    if (
      b.cx + b.halfW + b.marginX > r.x0 &&
      b.cx - b.halfW - b.marginX < r.x1 &&
      b.cy + b.halfH + b.marginY > r.y0 &&
      b.cy - b.halfH - b.marginY < r.y1
    ) {
      return false
    }
  }
  return true
}

/**
 * [we-scene patch] 容器效果链输出的 alpha 是否携带形状信息（合成方式判据）。
 * 抽成纯函数供 renderer 与 verifier 单源共用（复合层合成 3395777145 白屏根因）：
 *  - 任一 pass 写 `float alpha = <非 scene.a>`（Simple_Audio_Bars 的 bar*opacity）→ 有信息；
 *  - 任一 pass 调用 `BlendTransparency(` **且** WRITEALPHA 把波形写进 alpha
 *    （`ApplyBlending(..., opacity * wave.a)` / `vec4(u_color, u_brightness * smoothed)`）
 *    → 有信息：alpha 按波形成形，rgb 常自带背景，按 SRC_ALPHA 合成；误判成「无信息 →
 *    加法」会把背景叠两遍 → 整屏泛白（3395777145）。
 *  - WRITEALPHA=0（默认）时 wave.a 恒 1 且不参与 rgb 权重，`BlendTransparency(Normal)`
 *    仍等于 scene.a —— 形状只在 rgb。此时必须判「无信息 → 加法」，否则空画布 / 组
 *    FBO 下 a=0 会让波形消失；再叠主画布 passthrough（RGB8→a=1）则整块变成不透明底
 *    （3078285611 歌手名下「音频识别跳动」）。
 */
export function chainAlphaMeaningful(fragSources) {
  for (const src of fragSources || []) {
    if (typeof src !== 'string') continue
    const m = src.match(/\bfloat\s+alpha\s*=\s*([^;]+);/)
    if (m && !/^\s*scene\s*\.\s*a\s*$/.test(m[1])) return true
    if (src.includes('BlendTransparency(')) {
      // WRITEALPHA=1：波形进 alpha（混合权重乘 wave.a，或 wave = vec4(color, smoothed)）
      if (/ApplyBlending\s*\([^;]*wave\.a/.test(src)) return true
      if (/vec4\s*\(\s*u_color\s*,\s*u_brightness\s*\*\s*smoothed\s*\)/.test(src)) return true
      // WRITEALPHA=0：仅有 BlendTransparency 调用不足以说明 alpha 携带形状
      continue
    }
  }
  return false
}

/**
 * [we-scene patch] 空容器效果把 Transparency 设成 Preserve（combo=0）时，
 * shader 写 `alpha = scene.a`。空画布 scene.a=0 ⇒ 音条整层消失或变成一块纯色。
 * 作者要的是「叠在已画内容上、没 bar 的地方保持原样」，等价于 passthrough。
 * 3233141951「剑音条」显式 TRANSPARENCY=0 却没打 passthrough 旗标；中音条走默认
 * REPLACE（1），不走这条。
 */
export function layerWantsPreserveBackdrop(layer) {
  for (const e of (layer && layer.effects) || []) {
    if (e.visible === false) continue
    const n = Math.max((e.passes || []).length, (e.materialPasses || []).length)
    for (let i = 0; i < n; i++) {
      const pc = (e.passes && e.passes[i] && e.passes[i].combos) || {}
      const mc = (e.materialPasses && e.materialPasses[i] && e.materialPasses[i].combos) || {}
      const t = pc.TRANSPARENCY !== undefined ? pc.TRANSPARENCY : mc.TRANSPARENCY
      if (Number(t) === 0) return true
    }
  }
  return false
}

/**
 * [we-scene patch] 空 composelayer（无子层）挂效果时，层内容 = 身后已渲染画面。
 *
 * WE 编辑器「可调整组合层」默认不写 `config.passthrough`（全库 36 处：
 * CRT / vignette / 模糊 / 滤镜），但语义就是一块局部后期画布，着色器采
 * `g_Texture0` framebuffer。fullscreenlayer 已走 `isPostProcess`；有子层的
 * 走 groupTex。空画布 +「alpha 无信息 → 加法」会把效果链输出的黑底不透明
 * 盖住背景 —— 3798926489 GlitchGirl 人物还在、彩色故障底没了，诊断正好是
 * `container "Adjustable Composition Layer" alpha 无信息 → 加法`。
 * 已显式 passthrough 的 98 处路径不变。
 */
export function layerWantsComposeBackdrop(layer) {
  // 无子层的 composelayer：效果链输入默认是身后画面（3798926489 的 crt/vhs/vignette 滤镜链、
  // 官方真值证实必须喂身后画面）。但作者在 WE 编辑器里显式关掉「复制背景」时
  // （copybackground === false，例：3351179520 的 393 circular_text / 103 音条）
  // 层内容必须是自己的空画布，否则滤镜把整块背景副本重新合成一遍 ⇒ 画面中部出现大斜面。
  if (!layer || !layer.isContainer || layer.hasChildren) return false
  // 只有作者**显式**写进 scene.json 的 copybackground:false 才算「不要背景」；
  // 键不存在时（3798926489 的 crt/vhs/vignette）仍是回读身后画面。
  if (layer.copybackgroundExplicit && layer.copybackground === false) return false
  return true
}

/**
 * [we-scene patch] 组渲染目标要收进 FBO / 主循环跳过的图层 id。
 *
 * `layer.childIds` 只有**直接**孩子。3787937755 的「可调整组合层」1361 挂
 * depthparallax，直接孩子只有身子 68；眼睛 1115、手 72 是 68 的孩子。
 * 只 add 直接 childIds 的话，身子进组吃视差，眼睛在主循环按世界坐标另画，
 * 鼠标一动就从眼眶里滑出去。全库 6 个组容器带孙层 / 5 张壁纸。
 *
 * 粒子和后期层不进组（renderContainerGroup 本来就不画它们），留给主循环。
 */
export function collectGroupDescendantIds(layer, layerById, out) {
  if (!out) out = new Set()
  if (!layerById) return out
  for (const id of layer.childIds || []) {
    const child = layerById.get(id)
    if (!child || child.particle || child.isPostProcess) continue
    out.add(id)
    collectGroupDescendantIds(child, layerById, out)
  }
  return out
}

/**
 * [we-scene patch] 图层 colorBlendMode → GL 混合模式名 + shader 侧源色预处理档位。
 *
 * 返回 `{ mode, prep }`：`mode` 交给 blendFunc 选因子，`prep` 是 u_BlendPrep 的值
 * （0=直通 / 1=乘 src.a / 2=向白插值）。**两者必须配套**，单独改一边就错。
 *
 * WE 的语义是 `mix(dst, Blend(dst, src), op)`，op 含层 alpha × 效果链写出的 alpha：
 *   Screen   展开 = dst + op*(src - dst*src)
 *   Multiply 展开 = dst*(1 - op + op*src)
 * op 都乘在 **src 一侧**，而固定管线的 dst 因子只有 ONE_MINUS_SRC_COLOR / SRC_COLOR
 * 这种「原样的 src」可选 —— op 不可能在 blendFunc 里表达，只能预先合进 src.rgb：
 *   Screen  : src' = src*op          ⇒ blendFunc(ONE, ONE_MINUS_SRC_COLOR)
 *   Multiply: src' = mix(1, src, op) ⇒ blendFunc(DST_COLOR, ZERO)
 * 取 1 / 0 分别是两种混合的单位元（Screen 叠黑不变、Multiply 叠白不变），
 * 故 op=0 时精确退化为「这一层不存在」。
 *
 * 不做预处理的后果：src.a 在 blendFunc 里根本没出现，任何半透明层都按**全不透明**合成。
 * 3789462324「Clouds Back」层 alpha=0.5、opacity 效果再乘 0.26（实际 0.13），
 * 却把云按 100% 盖在人物脸上 —— 即用户报的「云被渲染在人物前面」。
 * 归属证据：把该层 colorBlendMode 由 7 改成 0（走 translucent，正确用了 SRC_ALPHA）
 * 人物立刻干净。
 *
 * 单独导出而非内联进 setColorBlend，是为了能被 verify-groups 直接调用做数值回归 ——
 * 内联时只能用正则近似检查接线，改坏了测不出来（见 G 区块同样的教训）。
 */
export function colorBlendPlan(colorBlendMode) {
  const mode = COLOR_BLEND_GL[colorBlendMode] || 'translucent'
  return { mode, prep: BLEND_PREP[mode] || 0 }
}

/**
 * 层最终合成到画布时用哪个混合模式。
 *
 * 优先 scene.json 对象自带的 colorBlendMode（非 0）；对象没写（默认 0）时回退到
 * **基色材质的 blending 字段**：材质声明 additive 的发光层（黑底光斑贴图，
 * 2734266359 的两个 spot overlay）必须加法合成，否则全不透明黑底按 translucent
 * 糊成一整块黑方块。全库「additive 材质 + 对象无 colorBlendMode」只有 3 层
 * （2734266359 ×2、3789604238 ×1），其余 additive 材质的对象都带 colorBlendMode，
 * 所以这个回退不会改变既有壁纸的行为。纯函数，verify-groups 直接跑。
 */
export function layerCompositeBlendMode(colorBlendMode, materialBlending) {
  const m = Number(colorBlendMode)
  if (Number.isFinite(m) && m !== 0) return m
  return materialBlending === 'additive' ? 9 : (Number.isFinite(m) ? m : 0)
}

/**
 * 效果链里「这个 pass 开始前要不要先清空写入目标」。
 *
 * 三档语义（与 WE 的 loadOp 对齐）：
 *   · normal/其它      → DONT_CARE + force_clear，**总是清**（栅格化没画到的区域会
 *                        原样留下目标旧内容，见 3486806915 的白楔）。
 *   · translucent/additive → LOAD 语义，**保留目标**，链中间的 pass 就靠这个把本 pass
 *                        叠到上一 pass 的输出上。
 *   · 但 LOAD 语义的前提是「目标里装着**本帧**已经画好的东西」。乒乓缓冲 fboB 没有
 *     对应的清理点：`getFBO` 的缓存键只有 `tag|WxH|format`，tag 是字面量 'pong'
 *     （不含 layer.id），命中即原样复用 —— 于是 fboB 会带着**上一帧**的内容跨帧存活。
 *     链的第一个 pass（尤其是单 pass 链）写 fboB 时，LOAD 的叠加对象就是上一帧残留，
 *     而链尾又会把 fboB 直接当结果合成出去。
 *
 * 后果（实测）：单 pass + additive + 大面积蒙版的工坊壁纸，r8 贴图经 fromR8 解出
 * alpha≡1 ⇒ `blendFuncSeparate(SRC_ALPHA, ONE, …)` 的 SRC_ALPHA 恒为 1 ⇒ 每帧满量
 * 叠加，几十帧后饱和成**蒙版形状的纯白块**（作者侧看是「壁纸右侧一大片白」）。
 * 桌面 WE 不受影响，因为它是每帧重建渲染目标。
 *
 * 修法就是这里：本帧**第一次**写 fboB 时无条件清一次，语义回到「每帧从干净目标
 * 开始」。链中后续 pass 仍走 LOAD，交错读写不受影响。
 *
 * 纯函数，verify-fx-chain-clear 直接跑数值回归。
 */
export function effectPassNeedsClear(hasTarget, blendMode, targetIsPong, firstPongWrite) {
  if (hasTarget) return false
  if (targetIsPong && firstPongWrite) return true
  return blendMode !== 'translucent' && blendMode !== 'additive'
}

/**
 * [we-scene patch] 这个 colorBlendMode 是否必须走 shader 侧混合（回读背景）。
 *
 * COLOR_BLEND_GL 只收录能用固定管线 blendFunc 表达的 5 个编号（2/6/7/9/31）。
 * 其余非 0 编号此前一律回退 translucent —— 即「按不透明色盖上去」，对
 * ColorBurn / Overlay / SoftLight / HSL 系这些 dst 的非线性函数完全不成立。
 *
 * 实测后果（3287715210「发光少女」，用户报「壁纸不显示人物」）：作者在人物层
 * **之上**放了一张 7200x4800 的渐变图，colorBlendMode=3（ColorBurn）。该图是
 * JPEG——没有 alpha 通道，解码后 alpha 恒 1——所以 translucent 回退把它当成
 * 一张完全不透明的幕布，人物 100% 被盖住。作者预览图里人物清晰可见，渐变只是
 * 一层染色。
 *
 * mode 0（Normal）与缺省不在此列：它们的语义本就是 translucent 的 mix，
 * 固定管线精确表达，走回读只是白烧一次画布拷贝。
 *
 * 影响面（本地库 246 张全扫）：16 个编号 / 65 层 / 约 30 张壁纸此前静默走错。
 * 单独导出而非内联，是为了让离线判据能直接调用做数值回归。
 */
export function needsShaderBlend(colorBlendMode) {
  const m = Number(colorBlendMode)
  if (!Number.isFinite(m) || m === 0) return false
  return !COLOR_BLEND_GL[m]
}

/**
 * [we-scene patch] colorBlendPlan 的 CPU 参考实现：给定 dst/src/op 算出合成结果。
 * 与 GPU 路径**同源**（同一张 COLOR_BLEND_GL / BLEND_PREP 表 + 同样的因子），
 * 供 verify-groups 逐模式核对代数恒等式。改了 GPU 侧却没同步这里，测试会立刻炸。
 */
export function applyColorBlendCPU(colorBlendMode, dst, src, op) {
  // shader 侧混合的模式：CPU 参考就是 applyBlending 本体（effects.js 那份逐字实现），
  // 不能套固定管线那套因子推导 —— 两条路径的代数完全不同。
  if (needsShaderBlend(colorBlendMode)) {
    return applyBlending(colorBlendMode, [dst, dst, dst], [src, src, src], op)[0]
  }
  const { mode, prep } = colorBlendPlan(colorBlendMode)
  // shader 侧的 u_BlendPrep
  let s = src
  if (prep === 1) s = src * op
  else if (prep === 2) s = 1 - op + src * op
  // 固定管线的 blendFunc
  if (mode === 'screen') return s + dst * (1 - s) // (ONE, ONE_MINUS_SRC_COLOR)
  if (mode === 'multiply') return dst * s // (DST_COLOR, ZERO)
  if (mode === 'additive') return dst + src * op // (SRC_ALPHA, ONE)
  return dst * (1 - op) + src * op // translucent (SRC_ALPHA, ONE_MINUS_SRC_ALPHA)
}

/**
 * 效果自定义 FBO 的像素尺寸。
 *
 * `scale`：相对层 FBO 的除数（2 = 半分辨率），工坊 bloom/bokeh 用这个。
 * `fit`：长边上限。cursorripple 的 `_rt_EightBuffer*` 写 `fit: 512`，配套蒙版
 * 按这个分辨率绘制（3299228616 的 simulate 蒙版就是 512×288 = 3840×2160 纳入
 * 512 长边）。忽略 fit 时力场跑在整层（4K），`simTexel * 100` 的邻域在 UV 里
 * 缩了 7.5 倍，8bit 每帧再减 1/255，波还没传开就被量化掉 —— 看起来就是
 * 「鼠标涟漪没触发」。
 *
 * 单独导出给 verify-pointer 做数值回归：改坏了公式，离线就能红。
 */
export function effectFboSize(fboDef, baseW, baseH) {
  const scale = (fboDef && Number(fboDef.scale)) || 1
  let w = Math.max(1, Math.round(baseW / (scale || 1)))
  let h = Math.max(1, Math.round(baseH / (scale || 1)))
  const fit = fboDef && Number(fboDef.fit)
  if (Number.isFinite(fit) && fit > 0) {
    const long = Math.max(w, h)
    if (long > fit) {
      const s = fit / long
      w = Math.max(1, Math.round(w * s))
      h = Math.max(1, Math.round(h * s))
    }
  }
  return [w, h]
}

/**
 * [we-scene patch 3448845950] 跨层合成源 FBO 的尺寸钳制。
 *
 * 素材层（`visible:false` 的隐藏层，被 `_rt_imageLayerComposite_<id>_a` 引用）
 * 的 FBO 按「层尺寸 × 层缩放」开。**文本素材层**的尺寸是 autosize 长出来的：
 * 3448845950 的「圆盘文字」（环形文字遮罩）报 13136×736，而 MAX_TEXTURE_SIZE
 * 只有 8192 的机器上 texImage2D 直接 INVALID_VALUE —— 附件尺寸为 0 的 FBO，
 * 之后每次 clear/draw 都是 GL_INVALID_FRAMEBUFFER_OPERATION（每帧刷屏），
 * `_rt_imageLayerComposite_102_a` 整张作废，引用它的那一层拿不到遮罩。
 *
 * 钳法：等比缩到长边 ≤ maxTex，并把同一个 k 交给调用方折进源层的 scale
 * （quad 恰好铺满缩小后的 FBO，UV 关系不变）。
 *
 * 单独导出给 verify-groups 做数值回归：改坏了钳制比例，离线就能红。
 *
 * @param {number} swRaw 源层像素宽（size[0] × |scale[0]|）
 * @param {number} shRaw 源层像素高
 * @param {number} maxTex GL_MAX_TEXTURE_SIZE
 * @returns {{width:number, height:number, k:number}} 钳后尺寸与缩放系数（k ≤ 1）
 */
export function clampCompositeFboSize(swRaw, shRaw, maxTex) {
  const sw = Math.max(1, Math.round(Math.abs(swRaw) || 1))
  const sh = Math.max(1, Math.round(Math.abs(shRaw) || 1))
  const limit = Math.max(1, Math.floor(Number(maxTex) || 1))
  const k = Math.min(1, limit / sw, limit / sh)
  return {
    width: Math.max(1, Math.round(sw * k)),
    height: Math.max(1, Math.round(sh * k)),
    k,
  }
}

/**
 * 内置 Bloom 后期（general.bloom）的参数解析。纯函数，离线判据直接跑这个。
 *
 * 「HDR 切换无效果」的根因是 general.bloom 没有任何消费者（壁纸把 hdr 属性绑在
 * `general.bloom` 上做 SDR/HDR 后期切换）。参数到 WE 内置 Bloom（localeffects
 * 2822917890）uniform 的映射，按字段名与材质注释逐一对号：
 *   bloomhdrscatter → u_radius（材质 label 就叫 "Scatter"）；bloomhdriterations →
 *   u_iterations；bloomhdrstrength / bloomstrength → u_strength；bloomhdrthreshold /
 *   bloomthreshold → u_threshold；bloomhdrfeather → u_damp（"Damp brightness"，
 *   亮部阈值软边；命名对应是推断，语料值 0~0.3 落在合理区间）；bloomtint → u_tint。
 *
 * `general.hdr === true`（场景以 HDR 模式保存的旗标，全库 4 张 hdr 绑定壁纸都是
 * true）用 bloomhdr* 家族；否则用经典 strength/threshold/tint，未指定的迭代/散射/
 * 软边取材质默认 8 / 3 / 0.5。strength ≤ 0.001 时 WE 原 shader 全部分支直通
 * （light_map/blur 输出 0、apply 直通场景），等价于无 bloom —— 调用方据此跳过。
 *
 * ⛔ **HDR 家族（metric=1）的分支是「冻结」的，禁止再动**（用户指令，2026-10-03）：
 * 2026-10-03 曾按官方素材把 HDR 家族换成 `hdr_downsample`/`combine_hdr` 的 **fp16 金字塔链**
 * （提交 c936db5），实机验证显示**改坏了 HDR 壁纸**，随后整条回滚（提交 f147d8a）。结论：
 * HDR 家族**保持本文件这套 SDR 等效校准**（raw sRGB 亮度 + smoothstep 软窗口 + strength 双乘），
 * 它是当年对 4 张 HDR 壁纸实测对齐的既有口径，也是本仓对 HDR 壁纸的**验收基线**。
 * 官方那条链（含 `bloomhdriterations` 当层数、`bloomhdrfeather` 当 knee 的读法）在 3299228616
 * 上能对上官方 preview，但整体观感与既有基线冲突（例如 2927608774 过曝、暗部被抬起来）；
 * 除非有**官方运行时同属性出帧**做定标，否则不要重开这件事 —— 判据（verify-bloom）锁的
 * 就是这套口径，改它等于改验收基线。
 *
 * **亮度判定口径（metric）**：
 * 经典家族（metric=0）= WE 引擎 `downsample_quarter_bloom` 原样——
 * `albedo × saturate(max(r,g,b) − threshold)` 软拐点（只留超阈能量，亮场景
 * 不会全屏通过）→ 饱和度 ×2 → ×strength 一次（2026-09-11 起，取代误用的
 * 「pow2.2 + 三通道求和硬判定 + blur 双程 strength²」，3791670523 等整屏冲白）。
 * HDR 家族（metric=1）= 既有 raw sRGB 亮度 + 软窗口校准（2646504847 过曝修复，
 * threshold 以 1.0=白点标定）；其真身是 fp16 金字塔 + combine_hdr，尚未重写。
 */
/**
 * [we-scene patch] 图层基色的环境光乘子。
 *
 * 官方 genericimage2/3/4 与 genericparticle 在 `#if LIGHTING` 下：
 *   ambient = max(0.001, g_LightAmbientColor) * color
 *   color   = CombineLighting(directLight, ambient)
 * 直射项由 COPY_LIT_FRAG 那条路径按官方 common_pbr.h 实算（场景有灯光对象时不再
 * 是 0），本函数只负责 ambient 那一半。
 * **g_LightAmbientColor ≠ 原始 ambientcolor**：引擎按辐照度口径喂入
 * ambientcolor×π（3737267090 实测：ambient=0.3 灰默认 + 无灯光时，官方
 * preview/反照率整帧比值 ≈0.94~1.03；3047405322 同为 0.87——raw 0.3 直乘会
 * 整体压暗 70%，3737267090「整体太黑」即此；ambient=1.0 的 2894296965 比值
 * 中位 ≈1.03 → 封顶 1；三体 ambient=0 → 0.001 地板仍近黑）。
 * - lightingEnabled=false（99.9% 的层，combo 没开 LIGHTING）：返回 [1,1,1]，不碰。
 * - true：逐分量 min(1, max(0.001, a)×π)（0.3 灰默认 ≙ 0.94 近原亮度，
 *   白色封顶 1，纯黑保官方 0.001 下限×π）。
 *
 * 场景灯光对象的**直射项**不在这里（2026-09-24 起已实现，见 COPY_LIT_FRAG 与
 * collectSceneLights）：本函数只管 ambient 那一半。注意 ambient 也要在 LIGHTING
 * 层里只应用一次（color4 侧给恒等，见 renderLayer）。
 *
 * 纯函数供离线 verifier 直接跑（不创建 WebGL 上下文）。
 */
export function layerColorAmbient(lightingEnabled, ambient) {
  if (!lightingEnabled) return [1, 1, 1]
  const a = ambient || [0, 0, 0]
  return [
    Math.min(1, Math.max(0.001, Number(a[0]) || 0) * Math.PI),
    Math.min(1, Math.max(0.001, Number(a[1]) || 0) * Math.PI),
    Math.min(1, Math.max(0.001, Number(a[2]) || 0) * Math.PI),
  ]
}

// ---------- 场景灯光对象（light: point/lpoint/spot/lspot/directional） ----------
//
// **两条通道 × 两代衰减公式**（2026-09-24 定性；依据 = 官方 shader 明文
// `local-assets/shaders/{common_pbr.h,common_pbr_2.h,common_fragment.h,generic*.frag}`
// ＋ 对本机已安装运行时（`wallpaper64.exe`）的只读静态分析
// （见 `docs/re/scene-lighting.md`；给出生成器 `0x140169140` 打出的字符串原文），两者互证）：
//
//   ① **V1 通道**：`light` 串**带** `l` 前缀（lpoint/lspot/ltube/ldirectional）。
//      引擎把 `color×intensity` 填 `g_LPoint_Color[i].rgb`、**radius 填同一个
//      `.w`**、exponent 填 `g_LPoint_Origin[i].w`，并**只按 `lightconfig` 给的
//      槽位数装箱**（未写 lightconfig ⇒ 一盏都不装；`point` 这类老串被这条通道
//      整个丢掉）。消费它的是 generic4 / genericimage4 这一代材质——官方那份
//      `PerformLighting_V1` **不在 .frag 文件里**，是引擎按场景灯清单生成的字
//      符串（本地运行时清单实测），正文转 `common_pbr_2.h::ComputePBRLightShadow`：
//          radiance = color×intensity × saturate(1 − d/radius)^exponent
//      没有 1/d²：**radius 是衰减半径、exponent 是衰减指数**（这就是 scene.json
//      里那个 exponent 的唯一读者）。
//
//   ② **老通道（4 槽固定）**：`light` 串**不带** `l`（`point` 或未知串，官方
//      enum = 5）。引擎填 `g_LightsPosition[4]` + `g_LightsColorRadius[4]`
//      （rgb = color×intensity、w = radius），另有一份预乘 `g_LightsColorPremultiplied`
//      = color×intensity×radius²。消费者是 genericimage2（2D 图层：
//      `ComputePBRLight(..., g_LightsColorPremultiplied[i].rgb, …)`
//      ⇒ `radiance = color×intensity×radius²/d²`，官方 common_pbr.h 的 1/d²）
//      与 generic/generic2（`ComputeLight` 的 `color × saturate(1−d/radius)²`，
//      **本仓未实现**，全库没有 LIGHTING pass 用它——verify-props 有名单断言）。
//
// **两代公式不能互相替换**：3737267090 的 `lpoint`（i=1.79 r=2048 e=4，灯在桌
// 前 z=609）按老通道的 radius²/d² 算，灯正下方权重 ≈ 1.79×(2048/609)² ≈ **20**，
// 整片桌面饱和过曝再被 bloom 抹成大白斑（实测 8.14% 像素 ≥250，灯关掉 0%）；
// 按 V1 的 `1.79×(1−609/2048)^4 ≈ 0.44` 才是作者 preview 里的柔和暖光。
// 反过来 2890473419 的三盏是 `point`（老通道），换成 V1 公式会整体偏暗。
// 判据见 verify-props 第 12 节（模型分派 + 两条公式形状 + 真实语料峰值 <1）。

/** 灯光世界位置：与 layerModelMatrix 同一套坐标约定（2D 场景 y 取 projH−origin.y）。 */
export function lightWorldPosition(light, cam) {
  const o = (light && light.origin) || [0, 0, 0]
  const z = Number(o[2]) || 0
  if (cam && cam.perspective) return [Number(o[0]) || 0, Number(o[1]) || 0, z]
  const projH = cam && Number.isFinite(cam.projH) ? cam.projH : 0
  return [Number(o[0]) || 0, projH - (Number(o[1]) || 0), z]
}

/**
 * V1 通道的颜色槽：官方 `g_LPoint_Color[i].rgb = color × intensity`
 * （本地运行时实测 `0x140193283`–`0x1401932c8`）。radius² 不在 CPU 侧预乘，
 * 由着色器按模型决定要不要乘（老通道的 `g_LightsColorPremultiplied` 才是预乘版）。
 * 缺省 intensity 1（灯对象默认 0 只在作者没写时生效，本仓保留 1 以兼容无该字段
 * 的旧语料；全库有灯壁纸都显式写了 intensity 或绑了用户属性）。
 */
export function lightColorIntensity(light) {
  const c = (light && light.color) || [1, 1, 1]
  const i = Number(light && light.intensity)
  const k = Number.isFinite(i) ? i : 1
  return [(Number(c[0]) || 0) * k, (Number(c[1]) || 0) * k, (Number(c[2]) || 0) * k]
}

/** 灯的衰减半径：装配侧字段名 lightRadius，兼容直接传 `radius` 的夹具。缺省 1000。 */
export function lightRadiusOf(light) {
  const r = Number(light && (light.lightRadius !== undefined ? light.lightRadius : light.radius))
  return Number.isFinite(r) ? r : 1000
}

/** 灯的衰减指数（仅 V1 通道用）。缺省 2 = 官方 LightObject 注册默认。 */
export function lightExponentOf(light) {
  const e = Number(light && light.exponent)
  return Number.isFinite(e) ? e : 2
}

/** 一盏灯最多占 4 槽（老通道固定 4；V1 的 `lightconfig` 上限 15，本仓按 4 装配）。 */
export const MAX_SCENE_LIGHTS = 4

/**
 * 材质 shader → 光照模型（官方两代分派表，见上面的通道注释）：
 *   'v1'    generic4 / genericimage4 / chroma4 / fur4 / foliage4（＋两种粒子）：
 *           V1 通道 + `saturate(1−d/radius)^exponent`
 *   'v0'    generic3 / genericimage3：V1 通道 + `radius²/d²`（SHADERVERSION≥62 口径）
 *   'lit2d' genericimage2：老通道 + `radius²/d²`
 * 未知 shader 落 'lit2d'（老通道 + d²，即改动前的行为），并由 verify-props 的
 * 台账断言「全库 LIGHTING pass 只出现上述四种 shader」兜住——generic/generic2
 * 那条 `saturate(1−d/radius)²` 通道没实现，真出现时要人看一眼，别静默套错公式。
 */
export function lightModelForShader(shader) {
  const s = String(shader || '').toLowerCase()
  if (s === 'generic4' || s === 'genericimage4' || s === 'chroma4' || s === 'fur4' ||
      s === 'foliage4' || s === 'genericparticle' || s === 'genericropeparticle') return 'v1'
  if (s === 'generic3' || s === 'genericimage3') return 'v0'
  return 'lit2d'
}

/** 模型 → 它消费的灯通道（'v1' = l* 前缀的灯；'legacy' = 不带前缀的 `point`）。 */
export function lightLaneForModel(model) {
  return model === 'lit2d' ? 'legacy' : 'v1'
}

/**
 * [we-scene patch] 效果链底图那一趟的「局部 → 世界」矩阵：底图 quad 的局部空间是
 * [0,fboW]×[0,fboH]（layerQuadVerts），而 layerWorldModelMatrix 期望的局部空间是
 * [-0.5,0.5]²（两者的 UV 都等于 (x/w, y/h)，只差一次归一化平移）。
 *
 * **矩阵合成顺序是这条链上最容易静默错的一处**：math.js 的 mat4Translate/mat4Scale
 * 都是右乘（M·T / M·S），所以「先缩放 1/f、再平移 −0.5」必须写成 scale(translate(I))
 * —— 写反成 translate(scale(I)) 会把平移量一起缩放掉，u_Model 的平移变成层原点附近，
 * 片元世界坐标整体偏半个层宽/高（2890473419 实测：灯距离被高估 ~1.5 倍，人物只亮了
 * 一点点，一眼看不出是矩阵错）。判据见 verify-props 第 12 节：局部四角必须映射到
 * 「层世界矩形」的四角。
 */
export function litBaseLocalToWorld(worldModel, fboW, fboH) {
  const toUnit = mat4Scale(mat4Translate(mat4Identity(), -0.5, -0.5, 0), 1 / fboW, 1 / fboH, 1)
  return mat4Multiply(worldModel, toUnit)
}

/**
 * 收集本帧喂给着色器的灯（按通道装箱，语义照官方两个 packer）：
 * 只收 `lane` 这条通道的灯（'v1' = 带 `l` 前缀；'legacy' = `point`/未知串），
 * 按**场景对象顺序**取前 4 盏，不可见的灯**占槽但留零**（引擎是 `continue`
 * 不压缩下标，槽位零色自然不贡献）—— 与「按可见性过滤后压缩」只在灯多于 4 盏
 * 且有隐藏灯时才有差别，这里照官方保真。
 */
export function collectSceneLights(layers, cam, lane = 'v1') {
  const positions = new Float32Array(MAX_SCENE_LIGHTS * 3)
  const colors = new Float32Array(MAX_SCENE_LIGHTS * 3)
  // [we-scene patch 2026-10-03] **纯颜色**（不乘 intensity，F39）：同一条老通道的两份
  // uniform 面向**不同消费公式**，引擎给的量也不同 ——
  //   · `g_LightsColorRadius.rgb`（generic/generic2 走 `ComputeLight`）
  //   · `g_LightsColorPremultiplied.rgb`（genericimage2 走 `color×强度×radius²/d²`）
  // 证据链：① arsenal 官方 `preview.jpg` 的最亮 5% 均值 RGB = (182,158,121)（暖、不饱和），
  // 而我们（rgb=色×强度=1.87 白灯主导）是 (253,248,235) 且 ≥250 占 3.2% —— 官方那盏白灯
  // 的贡献明显更小；② 同一份取证里 genericimage2 的 `color×强度×radius²/d²` 是**已被
  // 2890473419 的官方预览标定过**的，不能动 ⇒ 强度只进预乘那一份。
  // 影响面（全库 366 包 + 官方 assets 交叉查）：读 `g_LightsColorRadius` 的只有
  // arsenal 的 `generic` 与 demon_core 的 `core`；`g_LightsColorPremultiplied` 本仓无人读。
  const plainColors = new Float32Array(MAX_SCENE_LIGHTS * 3)
  const radii = new Float32Array(MAX_SCENE_LIGHTS)
  const exponents = new Float32Array(MAX_SCENE_LIGHTS)
  const used = []
  let count = 0
  for (const layer of layers || []) {
    if (!layer || !layer.isLight) continue
    if ((layer.lightLane === 'legacy' ? 'legacy' : 'v1') !== lane) continue
    if (count >= MAX_SCENE_LIGHTS) break
    const slot = count++
    used.push(layer.visible === false ? null : layer)
    if (layer.visible === false) continue
    const p = lightWorldPosition(layer, cam)
    const c = lightColorIntensity(layer)
    const raw = (layer && layer.color) || [1, 1, 1]
    positions.set(p, slot * 3)
    colors.set(c, slot * 3)
    plainColors.set([Number(raw[0]) || 0, Number(raw[1]) || 0, Number(raw[2]) || 0], slot * 3)
    radii[slot] = lightRadiusOf(layer)
    exponents[slot] = lightExponentOf(layer)
  }
  return { count, positions, colors, plainColors, radii, exponents, used }
}

export function bloomPostParams(general) {
  const g = general || {}
  const boolOf = (v, dflt) => {
    const raw = v !== null && typeof v === 'object' ? v.value : v
    if (raw === true || raw === 1) return true
    if (raw === false || raw === 0) return false
    return dflt
  }
  const numOf = (v, dflt) => {
    const raw = v !== null && typeof v === 'object' ? v.value : v
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : dflt
  }
  if (!boolOf(g.bloom, false)) return null
  const hdrMode = boolOf(g.hdr, false)
  const strength = hdrMode ? numOf(g.bloomhdrstrength, 1.5) : numOf(g.bloomstrength, 1.5)
  const tint = parseVec3Local(g.bloomtint || '1 1 1')
  return {
    enabled: true,
    hdr: hdrMode,
    strength,
    threshold: hdrMode ? numOf(g.bloomhdrthreshold, 0.1) : numOf(g.bloomthreshold, 0.65),
    iterations: Math.max(1, Math.round(hdrMode ? numOf(g.bloomhdriterations, 8) : 8)),
    radius: Math.max(0, hdrMode ? numOf(g.bloomhdrscatter, 3) : 3),
    damp: hdrMode ? numOf(g.bloomhdrfeather, 0.5) : 0.5,
    alpha: 1,
    tint,
    // 亮度判定口径：HDR 家族 = raw sRGB 亮度 + 软窗口（shader u_Metric=1），
    // 经典家族 = 引擎 downsample_quarter_bloom 软拐点（u_Metric=0）。见上方注释。
    metric: hdrMode ? 1 : 0,
  }
}

/**
 * xray.frag 把 sprite UV 按 scale 从中心拉开：uv = (d - 0.5) * scale * … + 0.5
 *
 * 两套不能混的「大小」：
 *   - **开窗**（采 halo 贴图的窗口）：scale 越大，UV 拉得越开，采到更多黑边。
 *   - **效果范围**（halo 亮区盖住的层 UV 半径）：∝ 1/scale。
 *
 * 这个函数只服务**新版 varying 形态**：官方 vert 写
 * `v_PointerScale = mix(999, 1/g_PointerScale, step(0.001, g))`，size ∈ [0,1]，
 * frag 乘 v_PointerScale ⇒ scale = 1/size，size 越大范围越大，size=1 是恒等。
 * 旧版形态的 scale 就是 g 本身（官方 exponent 语义，范围 ∝ 1/g），**不要**
 * 拿这个函数去套旧版 —— 方向相反是作者绑定的语义，见 rewriteXrayFragScale。
 *
 * 离线断言用这个纯函数，不要在测试里再抄一份 mix/step。
 */
export function xrayUvScale(gPointerScale) {
  const g = Number(gPointerScale)
  if (!Number.isFinite(g) || g < 0.001) return 999
  return 1 / g
}

/**
 * 未收到鼠标时 xray 开窗用的**层 UV**坐标：一整屏在层外。
 * 不要改成 (0.5,0.5)（壁纸圆心一个洞），也不要改全局指针初值（视差/iris
 * 要相对中心为零）。只在本文件 bind 时对 xray 替换。
 *
 * 必须是层 UV（不是屏幕归一化）：层比屏幕高时，「一屏」在层 UV 里不足 1
 * （1586038665 层 2471×3467、画布 1280×720，纵向一屏只有 0.4 层 UV），
 * 屏外开窗会从远处探回屏内。停到 -1 后屏内 d 恒 ≥1、被 saturate 夹平，
 * 开窗与 size 无关地落在 halo 盘外。见 docs/CASEBOOK.md「1586038665 初始加载图层断层 + x-ray 范围异常大」。
 */
export const XRAY_IDLE_LAYER_UV = -1

/**
 * 还没收到指针事件时，xray 开窗不能停在屏幕中心。只判定 xray（程序里有
 * `g_PointerScale`）；iris / ripple 仍用中心，避免眼球看向屏外、涟漪从角上起。
 */
export function xrayShouldParkPointer(pointerHas, hasPointerScaleUni) {
  return !!hasPointerScaleUni && !pointerHas
}

const XRAY_FRAG_UV_SCALE =
  'mix(999.0, 1.0 / max(g_PointerScale, 0.001), step(0.001, g_PointerScale))'

/**
 * 只改写**新版**（`*= v_PointerScale`）的取倒数，旧版 `*= g_PointerScale` 保持官方原样。
 *
 * 新版 vert 自己写 `v_PointerScale = mix(999, 1/g, step(0.001, g))`，frag 里把
 * varying 换成等价表达式是为了让「size 调大 → 范围变大」在片元内自洽（size=1 是恒等）。
 * 不要在 JS setConstant 里再倒一次（会双倒：size=1 仍对、调大范围又缩回去）。
 *
 * 旧版不能跟着倒。旧版的 `g_PointerScale` 是 **exponent** 语义（material
 * `ui_editor_particle_element_exponent`，官方注释 range [0.01, 20]，缺省 5），
 * 官方就是 `*= g`：范围 ∝ 1/g。1586038665 的作者滑条（1–10，默认 2）正是按这套
 * 调的——默认 2 对应 0.25 层 UV 的开窗。改成 `*= 1/g` 后默认值变成 0.5 的 UV 放大，
 * 开窗半径 1.0 层 UV ≥ 整层：实测 d′ 全屏只落在 [0.259, 0.741]（halo 亮盘内），
 * 开窗面积 100%，配合 saturate 边界变成整屏洗白 + 直线断层。
 * 「调到 10 只剩小圆点」是旧版滑条的**官方行为**（作者把 size 绑在 exponent 上），
 * 不是 bug —— 详见 docs/CASEBOOK.md「1586038665 初始加载图层断层 + x-ray 范围异常大」。
 */
export function rewriteXrayFragScale(fragGlsl) {
  if (typeof fragGlsl !== 'string') return fragGlsl
  if (/unprojectedUVs\s*\*=\s*mix\(999\.0,\s*1\.0\s*\/\s*max\(\s*g_PointerScale/.test(fragGlsl)) {
    return fragGlsl
  }
  if (!/unprojectedUVs\s*\*=\s*v_PointerScale\s*\*/.test(fragGlsl)) return fragGlsl
  let out = fragGlsl
  if (!/uniform\s+float\s+g_PointerScale\b/.test(out)) {
    out = out.replace(/void\s+main\s*\(/, 'uniform float g_PointerScale;\nvoid main(')
  }
  return out.replace(
    /unprojectedUVs\s*\*=\s*v_PointerScale\s*\*/,
    'unprojectedUVs *= ' + XRAY_FRAG_UV_SCALE + ' *',
  )
}

/**
 * [we-scene patch issue#3] constantshadervalues 键 → matMeta 条目必须**大小写不敏感**。
 *
 * WE 编辑器保存的 scene.json 用首字母大写的属性名，而效果 shader 注释里的
 * material 名是小写 —— WE 官方 shake 预览场景就是活证：
 *   scene.json:  {"constantshadervalues": {"Strength":0.3, "Speed":1, "Power":0.78}}
 *   shake.frag:  uniform float g_Amp; // {"material":"strength", ...}
 * 编辑器是键的唯一写入方，WE 运行时能让这些大写键生效，说明匹配必然不区分
 * 大小写。精确匹配落空时作者设置会被静默丢弃、回落注释 default —— 对 shake
 * 就是 strength=0.1、speed=1、bounds="0 1"（全窗）：作者用 bounds 窗口和低速
 * 调好的轻微缓慢晃动被放大成全窗快速晃动，即 issue #3「晃动效果阈值/幅度参数
 * 映射不当，出现剧烈晃动」的直接成因（本机库的实证形态见下一函数注释）。
 *
 * 两个函数拆开：index 每帧建一次传给 bindConstants 循环复用（每帧每 pass 都要查）。
 * 键冲突（同 shader 声明两个只差大小写的 material 名）取后一个 —— 无此语料，防御即可。
 */
const matMetaLowerCache = new WeakMap()
export function indexMatMetaLower(matMeta) {
  if (!matMeta) return new Map()
  const hit = matMetaLowerCache.get(matMeta)
  if (hit) return hit
  const m = new Map()
  for (const k of Object.keys(matMeta)) m.set(k.toLowerCase(), k)
  matMetaLowerCache.set(matMeta, m)
  return m
}

/**
 * [we-scene patch 2026-10-03] uniform 声明里的**精度限定符**槽位（F25）。
 *
 * 三处解析 uniform 的正则（parseMaterialMeta / sampler 默认槽 / sampler 默认色）
 * 都必须吃掉它：`uniform lowp vec3 g_Tint;` 若按「一个词 + 名字」解析，
 * 名字组会捕获到 `vec3`，于是 matMeta 指向一个不存在的 uniform、作者的值与
 * 注释 default 双双静默失效。工坊作者不写限定符、官方内置工程写，
 * 所以症状只在内置官方壁纸上暴露（fantasticcar 全黑）。
 *
 * 三个限定符**各自带尾随空白** —— 与 hlsl2glsl 的 uniform 去重正则同款写法，
 * 那处踩过「只有 lowp 带空白、回溯后把 mediump 当类型」的坑（见 F15）。
 */
const UNIFORM_QUALIFIER = '(?:(?:lowp|mediump|highp)[ \\t]+)?'

/**
 * [we-scene patch] 解析 sampler 槽注释里的 paintdefaultcolor：
 * `uniform sampler2D g_Texture2; // {"paintdefaultcolor":"0 0 0 1"}`
 * → Map(slot → "r g b a")。WE 编辑器对未绑槽绘制该颜色；纹理关联 combo
 * 也按"槽位有纹理"启用。blur_precise 未绑 mask 时黑遮罩 = 不模糊
 * （3476557017 日期/时钟发虚：旧路径槽空落白纹理且 MASK combo 未开启）。
 */
export function parseSamplerPaintDefaultColor(src) {
  const out = new Map()
  // 精度限定符同样要吃掉（见 parseMaterialMeta 的注释）
  const re = new RegExp('uniform\\s+' + UNIFORM_QUALIFIER + 'sampler2D\\s+g_Texture(\\d+)\\s*;\\s*\\/\\/([^\\n]*)', 'g')
  let m
  while ((m = re.exec(src))) {
    const pc = /"paintdefaultcolor"\s*:\s*"([^"]+)"/.exec(m[2])
    if (pc && pc[1]) out.set(Number(m[1]), pc[1])
  }
  return out
}

/** 先精确后小写；再退「ui_editor_properties_ 前缀名 → 短名」（本机库 23 处
 * strength / 17 speed / 11 friction / 10 bounds 用这种键 —— 粒子侧的
 * `ui_editor_properties_overbright` 是同一写入方的同款行为，overbright 当年
 * 也是靠显式识别这个前缀才接上的）。能精确命中就不走归一化（零开销路径）。 */
export function lookupMatMeta(matMeta, lowerIndex, matKey) {
  if (!matMeta) return undefined
  if (matMeta[matKey]) return matMeta[matKey]
  let k = lowerIndex && lowerIndex.get(String(matKey).toLowerCase())
  if (k === undefined) {
    const short = String(matKey).replace(/^ui_editor_properties_/, '')
    if (short !== matKey) k = lowerIndex && lowerIndex.get(short.toLowerCase())
  }
  return k !== undefined ? matMeta[k] : undefined
}

/**
 * [we-scene patch 3448845950] 跨层合成源层的 quad 尺寸覆盖。
 *
 * `_rt_imageLayerComposite_<id>_a` 的 FBO 按「源层内容矩形 size×scale」钳制而来，
 * 但真正画进这块 FBO 的 `compositeLayer` 用的是
 * `mat4Scale(size[0]*scale[0], size[1]*scale[1])` —— 某个轴上 <1px 时 quad 退化，
 * **一个像素都写不进去**，引用方永远采到全 0 纹理（本墙音频条恒停在最小高度）。
 * 源层在这条路径上只是「生成器」（几何无意义）时把 quad 撑到 FBO 全域
 * （size = FBO 尺寸 / k，故 quad 尺寸 size*k == FBO）。
 *
 * 抽成纯函数：离线判据直接跑它 + 真实语料（3448845950 的 64×0 音频缓冲区层），
 * 不在这里再抄一份分支。
 *
 * @returns {number[]|null} 需要覆盖的 [w, h]；非退化源层返回 null（一个字节都不动）。
 */
export function compositeSourceQuadSize(srcSize, srcScale, sw, sh, k) {
  const sx = (srcScale && srcScale[0]) || 1
  const sy = (srcScale && srcScale[1]) || 1
  const degenerate = Math.abs((srcSize && srcSize[0]) * sx) < 1 || Math.abs((srcSize && srcSize[1]) * sy) < 1
  if (!degenerate) return null
  const kk = k || 1
  return [sw / kk, sh / kk]
}

/**
 * [we-scene patch 2026-09-21] 跨层合成源层预渲染时的 size / scale 摆放。
 *
 * 不变量：**quad 的世界尺寸必须等于合成 FBO 尺寸**（FBO 就是按 `size × scale`
 * 钳制出来的），否则源层内容会缩到 FBO 正中、四周留透明，引用方采到一张
 * 只有中央一小块有内容的图。
 *
 * 旧实现把 `scale` 写成 `sign(scale) * k`（丢掉模长），只有 scale=1 的源层恰好
 * 等价；`scale ≠ 1` 的源层全部缩水（2464842912 的 Beam 32×32×19.97 → 只剩
 * 32×32 的一小块，车身上的「流光」因此既不动也没内容）。
 *
 * 退化源层（某轴 <1px）由 `compositeSourceQuadSize` 把 quad 撑满 FBO，此时
 * `scale` 取单位模长 × k —— 不能乘原 scale，那个轴是 0，乘出来还是退化。
 *
 * @returns {{size: number[], scale: number[]}} 预渲染期要写进源层的 size / scale。
 */
export function compositeSourcePlacement(srcSize, srcScale, sw, sh, k) {
  const size = Array.isArray(srcSize) && srcSize.length >= 2 ? srcSize : [1, 1]
  const scale = Array.isArray(srcScale) && srcScale.length >= 2 ? srcScale : [1, 1, 1]
  const kk = k || 1
  const quad = compositeSourceQuadSize(size, scale, sw, sh, kk)
  if (quad) {
    return {
      size: quad,
      scale: [(Math.sign(scale[0]) || 1) * kk, (Math.sign(scale[1]) || 1) * kk, scale[2]],
    }
  }
  return { size, scale: [scale[0] * kk, scale[1] * kk, scale[2]] }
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
  let msaaTarget = null
  let msaaDiagDone = false
  // [we-scene patch] HDR 场景目标（general.hdr=true）。场景/粒子/效果先画进
  // RGBA16F（加法叠加可 >1.0），bloom 在其上跑，帧末 tonemap 回 SDR 画布。
  // 帧作用域：每帧 renderScene 开头按 hdr 旗标激活，SDR 场景恒为 null（零路径差）。
  let hdrSceneFbo = null
  let hdrActive = false
  let hdrDiagDone = false
  let fsrInputs = null
  let fsrCompositeInputs = null
  let fsrTarget = null
  let fsrUpscaler = null
  let fsrSizeKey = ''
  let fsrFailureKey = ''
  let fsrHistory = null
  let fsrState = { mode: 'off' }
  let fsrMipBias = 0

  function disposeFsrResources() {
    for (const resource of [fsrInputs, fsrCompositeInputs, fsrUpscaler]) {
      try { resource?.dispose() } catch { /* 上下文丢失后清理是尽力而为 */ }
    }
    fsrInputs = null
    fsrCompositeInputs = null
    fsrTarget = null
    fsrUpscaler = null
    fsrSizeKey = ''
    fsrHistory = null
  }

  function declineFsr(reason) {
    fsrHistory = null
    fsrState = { mode: 'off', reason }
    return null
  }

  // 普通图层可用真实的逐层运动矢量。遇到复杂图层后改用完整合成路径，仍然提交 FSR。
  function fsrMotionLayers(scene, textures) {
    const layers = []
    for (const layer of scene.layers) {
      if (!layer.visible || layer.destroyed) continue
      const hasEffects = (layer.effects || []).some((effect) => effect.visible)
      if (layer.isPostProcess && (!effectsEnabled || !hasEffects)) continue
      if (layer.isContainer && !hasEffects) continue
      if (layer.isLight && !layer.image && !layer.isText && !layer.particle && !layer.isComponent) continue
      if (layer.particle || layer.puppet || layer.model || layer.modelSrc || layer.perspective) return null
      if ((effectsEnabled && hasEffects) || layer.groupTex || layer.isContainer || layer.passthrough || layer.copybackground) return null
      if (!layer.solid && !layer.textureName) continue
      if (layer.isText || layer.isComponent || layer.lightingEnabled || layer.spriteSheet) return null
      const blend = layerCompositeBlendMode(layer.colorBlendMode, layer.materialBlending)
      if (blend !== 0 && blend !== 1) return null
      const entry = textures.get(layer.textureName)
      if ((!entry?.glTex && !layer.solid) || entry?.video || entry?.animatedImage || String(layer.textureName).startsWith('$')) {
        return null
      }
      layers.push({ layer, texture: entry?.glTex || whiteTex })
    }
    return layers.length ? layers : null
  }

  // Text drawn on the jittered grid loses glyph coverage. Draw it and the
  // following 2D layers at output resolution, preserving their z order.
  // If a text's group is already drawn by the prefix, or later objects need
  // its low-resolution depth, a single native pass preserves the composition.
  function fsrTextBoundary(scene) {
    const { layers } = scene
    const index = layers.findIndex((layer) => layer.visible && !layer.destroyed && layer.isText)
    if (index < 0) return undefined
    if (isPerspectiveScene(scene)) return null
    const byId = new Map(layers.map((layer, order) => [layer.id, { layer, order }]))
    const hasEffects = (layer) => (layer.effects || []).some((effect) => effect.visible)
    for (let i = index; i < layers.length; i++) {
      const layer = layers[i]
      if (!layer.visible || layer.destroyed) continue
      if (layer.depthMesh || layer.perspective || layer.reflected) return null
      for (let parent = byId.get(layer.parentId), remaining = layers.length;
        parent && remaining > 0; parent = byId.get(parent.layer.parentId), remaining--) {
        if (parent.order < index && parent.layer.isContainer && hasEffects(parent.layer)) return null
      }
    }
    // With no drawable prefix, output-sized rendering is sufficient.
    return layers.slice(0, index).some((layer) => layer.visible && !layer.destroyed &&
      (layer.textureName || layer.solid || layer.particle || layer.puppet || hasEffects(layer)))
      ? layers[index] : null
  }

  function prepareFsrFrame(scene, textures, width, height, roiRects, frameOptions) {
    if (frameOptions?.bypassUpscaling) {
      // 导出只绕过当前帧，保留预览资源，恢复时重新积累历史。
      fsrHistory = null
      return null
    }
    const mode = frameOptions?.upscaling
    const size = fsr31RenderSize(mode, width, height)
    if (!size) {
      if (fsrUpscaler) disposeFsrResources()
      fsrFailureKey = ''
      if (fsrState.mode !== 'off' || fsrState.reason) fsrState = { mode: 'off' }
      return null
    }
    if (size.width < 2 || size.height < 2) return declineFsr('输入分辨率过小')
    const textBoundary = fsrTextBoundary(scene)
    if (textBoundary === null || (!hdrActive && msaaSampleCount())) {
      if (fsrUpscaler) disposeFsrResources()
      return declineFsr(textBoundary === null ? '保留文字的原生合成' : '保留已选择的 MSAA 抗锯齿')
    }

    const layers = fsrCompositeInputs || hdrActive || roiRects || textBoundary || isPerspectiveScene(scene)
      ? null
      : fsrMotionLayers(scene, textures)
    const pipeline = layers ? 'layers' : hdrActive ? 'hdr' : 'scene'
    const key = `${mode}:${size.width}x${size.height}:${width}x${height}:${pipeline}`
    if (key === fsrFailureKey) return null
    try {
      if (key !== fsrSizeKey) {
        if (layers) {
          fsrInputs ??= createFsr31SceneInputs(gl, glReg)
          fsrInputs.prepare(size.width, size.height)
        } else {
          fsrInputs?.dispose()
          fsrInputs = null
          fsrCompositeInputs ??= createFsr31CompositeInputs(gl, glReg)
        }
        fsrUpscaler ??= createFsr31Upscaler(gl, glReg)
        fsrUpscaler.prepare(size.width, size.height, width, height)
        fsrSizeKey = key
        fsrFailureKey = ''
        fsrHistory = null
      }
      if (!layers) fsrTarget = fsrCompositeInputs.prepare(size.width, size.height, hdrActive)
    } catch (error) {
      fsrFailureKey = key
      disposeFsrResources()
      return declineFsr(String(error?.message || error))
    }
    return { key, mode, size, layers, textBoundary, resetHistory: frameOptions.resetHistory === true }
  }

  function presentFsrTexture(texture, width, height, tonemap = false, framebuffer = null) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.viewport(0, 0, width, height)
    gl.disable(gl.BLEND)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.SCISSOR_TEST)
    gl.disable(gl.CULL_FACE)
    gl.colorMask(true, true, true, true)
    gl.useProgram(tonemap ? tonemapProg : copyProg)
    gl.bindVertexArray(vao)
    uploadQuad('pass', PASS_QUAD)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    if (tonemap) {
      gl.uniform1i(tonemapUni.tex, 0)
      if (tonemapUni.mvp) gl.uniformMatrix4fv(tonemapUni.mvp, false, IDENT_M4)
    } else {
      gl.uniform1i(copyUni.tex, 0)
      gl.uniform4f(copyUni.color, 1, 1, 1, 1)
      setFrameBasis(copyUni, null)
      gl.uniform1i(copyUni.blendPrep, 0)
      gl.uniformMatrix4fv(copyUni.mvp, false, IDENT_M4)
    }
    gl.drawArrays(gl.TRIANGLES, 0, 6)
  }

  function markFsrPresented(frame, width, height) {
    fsrState = { mode: frame.mode, inputWidth: frame.size.width, inputHeight: frame.size.height, outputWidth: width, outputHeight: height }
  }

  function fsrCompositeHistory(frame, viewProj, time, fit, hasRoi) {
    const previous = fsrHistory
    const elapsed = previous ? time - previous.time : 0
    const reset = frame.resetHistory || !previous || elapsed < 0 || elapsed > 0.25 ||
      previous.fit !== fit || previous.hasRoi !== hasRoi || previous.textBoundary !== frame.textBoundary
    const sample = reset ? 0 : previous.sample + 1
    return {
      reset, sample, viewProj, time, fit, hasRoi, elapsed, textBoundary: frame.textBoundary,
      previousViewProj: reset ? viewProj : previous.viewProj,
    }
  }

  function presentCompositeFsr(frame, history, jitteredViewProj, jitter, phaseCount, cam, width, height, overlayFramebuffer = null) {
    const target = fsrTarget
    try {
      const { reset, viewProj, previousViewProj, elapsed } = history
      const inputs = fsrCompositeInputs.resolve({
        inverseViewProjection: mat4Invert(jitteredViewProj),
        previousViewProjection: previousViewProj,
        jitter, perspective: cam.perspective, reset,
      })
      const projection = cam.perspective ? cam.projection : null
      const output = fsrUpscaler.dispatch({
        ...inputs,
        jitter, jitterPhaseCount: phaseCount,
        deltaTimeMs: elapsed > 0 ? Math.min(elapsed * 1000, 250) : 1000 / 60,
        reset, hdr: hdrActive, inputSrgb: !hdrActive,
        depthToView: fsr31DepthToView(target.width, target.height, projection),
        verticalFov: projection ? 2 * Math.atan(1 / projection[5]) : FSR31_SCENE_FOV,
        stationary: viewProj.every((value, index) => value === previousViewProj[index]),
      })
      presentFsrTexture(output, width, height, hdrActive && !overlayFramebuffer, overlayFramebuffer)
      fsrHistory = history
      markFsrPresented(frame, width, height)
      return true
    } catch (error) {
      // 复杂场景已经推进过脚本/粒子。先呈现本帧颜色，下一帧恢复原生，避免重复推进。
      presentFsrTexture(target.color, width, height, hdrActive && !overlayFramebuffer, overlayFramebuffer)
      fsrFailureKey = frame.key
      disposeFsrResources()
      declineFsr(String(error?.message || error))
      return false
    }
  }

  function renderFsrFrame(frame, cam, viewProj, width, height, time, fit) {
    const { layers, size } = frame
    const previous = fsrHistory
    const clearColor = frameClearColor
    const elapsed = previous ? time - previous.time : 0
    const reset = frame.resetHistory || !previous || elapsed < 0 || elapsed > 0.25 || previous.fit !== fit ||
      clearColor.some((value, index) => value !== previous.clearColor[index]) ||
      layers.length !== previous.layers.length || layers.some(({ layer, texture }, index) => {
        const priorLayer = previous.layers[index]
        return priorLayer.layer !== layer || priorLayer.texture !== texture
      })
    const sample = reset ? 0 : previous.sample + 1
    const { phaseCount, offset } = fsr31Jitter(sample, size.width, width)
    const draws = []
    let stationary = true
    for (let index = 0; index < layers.length; index++) {
      const entry = layers[index]
      const { layer, texture } = entry
      const mvp = mat4Multiply(viewProj, layerWorldModelMatrix(layer, cam))
      entry.mvp = mvp
      // 将裁掉的图层也保存在本帧历史中，图层由屏外进入时仍有真实的上一帧变换。
      if (isLayerOffscreen(layer, cam)) continue
      const prevMvp = reset ? mvp : previous.layers[index].mvp
      if (stationary && prevMvp !== mvp && mvp.some((value, i) => value !== prevMvp[i])) stationary = false
      draws.push({
        texture,
        mvp,
        prevMvp,
        color: [layer.color[0] * layer.brightness, layer.color[1] * layer.brightness, layer.color[2] * layer.brightness, layer.alpha],
        depth: fsr31LayerDepth(index, layers.length),
      })
    }
    try {
      gl.bindVertexArray(vao)
      const [quadKey, vertices] = localQuadForCam(cam)
      uploadQuad(quadKey, vertices)
      const { color, depth, motion, reactive } = fsrInputs.draw(clearColor, offset, draws, Math.log2(size.width / width))
      const output = fsrUpscaler.dispatch({
        color, depth, motion, reactive,
        jitter: offset,
        jitterPhaseCount: phaseCount,
        deltaTimeMs: elapsed > 0 ? Math.min(elapsed * 1000, 250) : 1000 / 60,
        reset,
        depthToView: fsr31DepthToView(size.width, size.height),
        verticalFov: FSR31_SCENE_FOV,
        hdr: false,
        inputSrgb: true,
        stationary,
      })
      if (!output) throw new Error('FSR 3.1 放大阶段没有输出纹理')
      presentFsrTexture(output, width, height)
      fsrHistory = { layers, sample, fit, time, clearColor }
      markFsrPresented(frame, width, height)
      return true
    } catch (error) {
      fsrFailureKey = frame.key
      disposeFsrResources()
      declineFsr(String(error?.message || error))
      return false
    }
  }

  function msaaSampleCount() {
    if (aaMode === 'msaa2') return 2
    if (aaMode === 'msaa4') return 4
    return 0
  }
  // 当前帧的「最终绘制目标」：MSAA 开 = 多重采样 FBO，关 = 默认帧缓冲（null）。
  // 帧内所有「画到画布」的位置一律走 bindFinal()，不能写死 null —— 否则 MSAA
  // 开启时那部分绘制会绕过多重采样直接上屏（resolve 后又盖掉，表现为闪烁/丢失）。
  function bindFinal() {
    gl.bindFramebuffer(gl.FRAMEBUFFER, frameTarget())
  }
  function frameTarget() {
    return fsrTarget?.fbo ?? (hdrActive ? hdrSceneFbo?.fbo : msaaTarget?.fbo) ?? null
  }
  // 取得/复用 HDR 场景 FBO（RGBA16F，CLAMP 边缘、LINEAR）。
  function ensureHdrTarget(width, height) {
    if (hdrSceneFbo && hdrSceneFbo.width === width && hdrSceneFbo.height === height) return hdrSceneFbo
    if (hdrSceneFbo) {
      gl.deleteFramebuffer(hdrSceneFbo.fbo)
      gl.deleteTexture(hdrSceneFbo.tex)
      if (hdrSceneFbo.depthRbo) gl.deleteRenderbuffer(hdrSceneFbo.depthRbo)
      // 销账：这三件已显式删除，dispose 时不该再删一遍（重复 delete 无害，但计数会失真）
      glReg.release(hdrSceneFbo.fbo)
      glReg.release(hdrSceneFbo.tex)
      if (hdrSceneFbo.depthRbo) glReg.release(hdrSceneFbo.depthRbo)
    }
    const fbo = glReg.framebuffer(gl.createFramebuffer())
    const tex = glReg.texture(gl.createTexture())
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    // [we-scene patch 2026-09-28] HDR 目标必须带**深度附件**。
    //
    // 没有深度缓冲时，`gl.enable(DEPTH_TEST)` 是**空转**（GL 规定：帧缓冲没有深度
    // 附件时深度测试恒通过），而 hdr:true 的场景整帧都画进这张 FBO（见 bindFinal）。
    // 后果是真 3D 网格之间的前后关系完全失效：3281559867 的舞台 15 个子网格里，
    // 后画的草地（mesh5/mesh12）把几何上更近的棋盘地坪（mesh8，深度差 1e-5）整片盖住，
    // 作者 preview 里那块棋盘地坪看不见。
    // 定界手法（一分钟出结论）：把 depthFunc 临时改成 `NEVER` —— 画面纹丝不动
    // 就说明深度测试根本没参与（若真生效，3D 网格应当整块消失）。同一手法也验过
    // `GREATER` 反号，那时画面有变化只是因为它改的是默认帧缓冲那条路径。
    const depthRbo = glReg.renderbuffer(gl.createRenderbuffer())
    gl.bindRenderbuffer(gl.RENDERBUFFER, depthRbo)
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRbo)
    gl.bindRenderbuffer(gl.RENDERBUFFER, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    hdrSceneFbo = { fbo, tex, depthRbo, width, height }
    return hdrSceneFbo
  }
  // 粒子系统（particles.js）绘制自己绑帧缓冲，经返回对象的 getFrameTarget 取同一目标。
  function ensureMsaaTarget(width, height) {
    const want = msaaSampleCount()
    if (!want || !(width > 0) || !(height > 0)) {
      if (msaaTarget) { destroyMsaaTarget() }
      return
    }
    if (msaaTarget && msaaTarget.width === width && msaaTarget.height === height && msaaTarget.samples === want) return
    destroyMsaaTarget()
    // 钳位到驱动实际支持的采样数；完全不支持时回退 off（diag 一次性上报）。
    // 取数组最大值而不是 [0]：返回顺序依赖驱动，不能假设降序。
    let samples = want
    try {
      const supported = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA8, gl.SAMPLES)
      let max = 0
      if (supported && supported.length) for (const s of supported) if (s > max) max = s
      if (!(max >= want)) samples = 0
    } catch (e) { samples = 0 }
    if (!samples) {
      if (!msaaDiagDone) { msaaDiagDone = true; diag(`msaa: 驱动不支持 ${want}x 多重采样，回退 off`) }
      aaMode = 'off'
      return
    }
    const fbo = glReg.framebuffer(gl.createFramebuffer())
    const rbo = glReg.renderbuffer(gl.createRenderbuffer())
    gl.bindRenderbuffer(gl.RENDERBUFFER, rbo)
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, width, height)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rbo)
    // [we-scene patch 2026-09-28] MSAA 目标同样要深度附件（理由见 ensureHdrTarget）：
    // 缺了它时 `aa=msaa*` 的场景里 3D 网格深度测试静默失效。分辨率/采样数必须与
    // 颜色附件完全一致，否则 FBO 不完整（下面那条 checkFramebufferStatus 会兜住）。
    const depthRbo = glReg.renderbuffer(gl.createRenderbuffer())
    gl.bindRenderbuffer(gl.RENDERBUFFER, depthRbo)
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, width, height)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRbo)
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
    gl.bindRenderbuffer(gl.RENDERBUFFER, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    if (!ok) {
      gl.deleteFramebuffer(fbo)
      gl.deleteRenderbuffer(rbo)
      gl.deleteRenderbuffer(depthRbo)
      glReg.release(fbo)
      glReg.release(rbo)
      glReg.release(depthRbo)
      if (!msaaDiagDone) { msaaDiagDone = true; diag(`msaa: FBO 不完整（${want}x ${width}x${height}），回退 off`) }
      aaMode = 'off'
      return
    }
    msaaTarget = { fbo, rbo, depthRbo, width, height, samples }
    if (!msaaDiagDone) { msaaDiagDone = true; diag(`msaa: on ${samples}x ${width}x${height}`) }
  }
  function destroyMsaaTarget() {
    if (!msaaTarget) return
    gl.deleteFramebuffer(msaaTarget.fbo)
    gl.deleteRenderbuffer(msaaTarget.rbo)
    if (msaaTarget.depthRbo) gl.deleteRenderbuffer(msaaTarget.depthRbo)
    glReg.release(msaaTarget.fbo)
    glReg.release(msaaTarget.rbo)
    if (msaaTarget.depthRbo) glReg.release(msaaTarget.depthRbo)
    msaaTarget = null
  }
  // MSAA → 默认帧缓冲 resolve（多重采样缓冲不能被采样，只能 blit 解析）。
  // **不能直接 blit 到默认帧缓冲**：WebKit（WKWebView/ANGLE Metal）对
  // 「多重采样 RGBA8 → 默认 FB」的 blit 一律报 INVALID_OPERATION 静默失败
  // （alpha:true/false 都试过），表现是画面冻结在切换 MSAA 前的最后一帧
  // （preserveDrawingBuffer 留着旧帧，rAF 照跑、fps 照计，极具迷惑性）。
  // 合法路径：blit 到同格式 RGBA8 纹理 FBO（实测 err=0），再把该纹理全屏
  // 合成回画布 —— 多一趟直通 copy，代价可忽略。
  let msaaResolveDiagDone = false
  function resolveMsaa(width, height) {
    if (!msaaTarget) return
    const dst = getFBO(width, height, 'msaaResolve')
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, msaaTarget.fbo)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dst.fbo)
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
    gl.useProgram(copyProg)
    gl.disable(gl.BLEND)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, width, height)
    gl.bindVertexArray(vao)
    uploadQuad('pass', PASS_QUAD)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, dst.tex)
    gl.uniform1i(copyUni.tex, 0)
    gl.uniform4f(copyUni.color, 1, 1, 1, 1)
    // 直通合成：复位帧基与 Screen/Multiply 预处理，防上一层残留
    setFrameBasis(copyUni, null)
    if (copyUni.blendPrep !== null && copyUni.blendPrep !== undefined) {
      gl.uniform1i(copyUni.blendPrep, 0)
    }
    gl.uniformMatrix4fv(copyUni.mvp, false, IDENT_M4)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
    // 一次性错误探针：别的驱动若也有 resolve 怪癖，diag 里要能看见
    if (!msaaResolveDiagDone) {
      msaaResolveDiagDone = true
      const err = gl.getError()
      if (err !== gl.NO_ERROR) diag(`msaa resolve: glErr=${err}`)
    }
  }
  // [we-scene patch] 粒子每帧推进（由宿主注入，见 setParticleRenderer）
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
  let evalObjectScriptFn = null
  let userProps = null
  let scriptAudioViews = null
  let scriptShared = null
  let scriptInputView = null
  // [we-scene patch] engine.setTimeout/setInterval（SCENESCRIPT-PLAN P1-1）：效果常量
  // 是定时器的挂点之一（全库 8 处），由宿主注入统一的一份 createEngineTimers 实例。
  let scriptTimers = null
  // [we-scene patch] 按壁纸共享的 localStorage（宿主注入，见 setConstantScriptRuntime）
  let scriptStorage = null
  // [we-scene patch] 效果常量沙箱是**惰性创建**的（首次渲染到该 pass 才建），
  // 宿主没法一次性扫出来，所以留一个回调：新建带媒体钩子的沙箱时反向登记给宿主。
  // 效果常量是媒体回调的最大挂载点（全库 101/308），不接这个口子它们一处都收不到。
  let constScriptSink = null
  const constScriptCache = new Map()
  const constAnimCache = new Map()
  // 联动组接线是一次性的（悬空 parent 的诊断不能每帧重报）
  const constAnimLinkedCache = new Set()
  // [we-scene patch] 常量动画的帧事件共享队列：常量动画在 render 内（bindConstants
  // 里）推进，事件由此推入，宿主帧循环在 render 后统一做图层级广播
  //（官方 AnimationEvent：同层全部脚本的 animationEvent(event, value)）。
  let constAnimEventQueue = null
  const constScriptDiag = { total: 0, ok: 0, failed: 0, updateFails: 0 }
  // 脚本失败的一次性上报表（docs/ENGINE-REVIEW-2026-10.md §3.5）：
  // 两条静默路径原先只有计数没有文案 —— 求值失败只 `failed++`，update 抛错连计数都没有。
  // 现象都是「脚本没跑/停更，画面不动但一切看起来正常」，排查时不知道是哪个脚本、为什么。
  // 这里按 sk（含图层+常量名）去重，每条只报一次，避免逐帧刷屏。
  const oneShotDiag = new Set()
  function setConstantScriptRuntime(evalFn, opts) {
    evalObjectScriptFn = typeof evalFn === 'function' ? evalFn : null
    userProps = (opts && opts.userProperties) || null
    scriptAudioViews = (opts && opts.audioViews) || null
    scriptShared = (opts && opts.shared) || null
    scriptInputView = (opts && opts.inputView) || null
    scriptTimers = (opts && opts.timers) || null
    // [we-scene patch] SceneScript localStorage（P1-2）：常量沙箱与其余四个
    // eval 点共用同一份按壁纸共享的 storage；宿主注入，渲染层只透传。
    scriptStorage = (opts && opts.storage) || null
    constScriptSink = (opts && typeof opts.onSandbox === 'function') ? opts.onSandbox : null
    constAnimEventQueue = (opts && Array.isArray(opts.animEventQueue)) ? opts.animEventQueue : null
    constScriptCache.clear()
    constAnimCache.clear()
    constAnimLinkedCache.clear()
  }
  // [we-scene patch] 容器效果画布的首帧诊断开关
  let containerDiagDone = false
  // [we-scene patch] 内置 Bloom 门控的一次性诊断（HDR 开关无效果时的定位入口）
  let bloomDiagDone = false
  // 稳态采样点（挂载后第 1/120/600 帧 → reportDiag，HDR 无效果/过曝定位入口；
  // 可用 opts.bloomDebugFrames = 0 关闭）
  let bloomFrameCount = 0
  let bloomDebugFrames = typeof opts.bloomDebugFrames === 'number' ? opts.bloomDebugFrames : 3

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

  // FBO 缓存（tag 区分用途：乒乓 A/B 必须是两个独立实例；同一 tag+尺寸复用）
  const fboCache = new Map()
  let fboStamp = 1
  /**
   * FBO 颜色附件格式表（fluidsimulation 的 GPU 速度/压力场需要半浮点）。
   * 键 = effect.json `fbos[].format`。RGBA8888 / rgba_backbuffer 走经典 RGBA8
   * （backbuffer 是命名约定，附件本身就是 RGBA）。
   */
  const FBO_FORMATS = {
    rgba8888: { ifmt: gl.RGBA8, fmt: gl.RGBA, type: gl.UNSIGNED_BYTE },
    rgba_backbuffer: { ifmt: gl.RGBA8, fmt: gl.RGBA, type: gl.UNSIGNED_BYTE },
    rgba161616f: { ifmt: gl.RGBA16F, fmt: gl.RGBA, type: gl.HALF_FLOAT },
    r16f: { ifmt: gl.R16F, fmt: gl.RED, type: gl.HALF_FLOAT },
    rg1616f: { ifmt: gl.RG16F, fmt: gl.RG, type: gl.HALF_FLOAT },
  }
  function getFBO(w, h, tag, formatName) {
    const fkey = formatName && FBO_FORMATS[formatName] ? formatName : 'rgba8888'
    const fm = FBO_FORMATS[fkey]
    const key = (tag || '') + '|' + w + 'x' + h + '|' + fkey
    if (fboCache.has(key)) {
      const hit = fboCache.get(key)
      hit.stamp = fboStamp
      return hit
    }
    const fbo = glReg.framebuffer(gl.createFramebuffer())
    const tex = glReg.texture(gl.createTexture())
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, fm.ifmt, w, h, 0, fm.fmt, fm.type, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    // 新建附件内容未定义。效果的中间 target FBO（_rt_*）可能因其写入 pass 编译失败而
    // 始终没被写过，后续 pass 采样到未定义内容会得到整屏白/花屏，故先清零。
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    const entry = { fbo, tex, width: w, height: h, stamp: fboStamp, format: fkey }
    fboCache.set(key, entry)
    return entry
  }
  function pruneUnusedFbos() {
    for (const [key, entry] of fboCache) {
      if (entry.stamp === fboStamp) continue
      if (entry.fbo) gl.deleteFramebuffer(entry.fbo)
      if (entry.tex) gl.deleteTexture(entry.tex)
      glReg.release(entry.fbo)
      glReg.release(entry.tex)
      fboCache.delete(key)
    }
  }

  // 效果 shader 缓存：key = effectComboKey(shaderName, combos)
  const progCache = new Map()
  // [P1-2] 在途程序表：key → 编译中的 Promise。prewarmPrograms（装配末尾预建）与首帧
  // 渲染、prepareMeshMaterial 并发请求同一 (shader, combos) 时共享同一次编译 —— 不重复
  // 链接，也不会出现「首帧抢跑 → null 永久哨兵」的 F17 竞态（哨兵只在真编译失败后写）。
  const progInflight = new Map()
  const includeCache = new Map()
  const shaderSrcCache = new Map()
  // 解析 material 元数据：uniform 声明行注释里的 {"material":"speedx","default":1} → { speedx: { uniform, default } }
  //
  // [we-scene patch 2026-10-03] **精度限定符必须吃掉**（F25）。此前模式串只有
  // `uniform\s+<一个词>\s+<名字>`，遇到 `uniform lowp vec3 g_Tint;` 时那「一个词」吃掉
  // `lowp`、**名字组捕获到 `vec3`** —— 于是 matMeta 里 `tint` 指向一个不存在的 uniform
  // `vec3`，`setConstant` 查不到就静默返回：作者的值与注释 default 双双失效，
  // 该 uniform 停在 GL 默认的 (0,0,0)。
  // 实测口径（全库 6020 个 shader / 23804 条带 material 注释的声明）：只有 21 条带
  // 精度限定符，集中在**官方内置 6 个工程**（fantasticcar `g_Tint`/`g_PaintColor` 一族、
  // demon_core、audiophile、retro…）—— 工坊作者不写限定符，所以症状此前只在
  // 「内置官方壁纸」这条线上暴露：fantasticcar 的穹顶/车漆/网格全黑（mean=6）而
  // 官方出图是蓝天+红车+反光地板。
  // 三个限定符各自带尾随空白（与 hlsl2glsl 的 uniform 去重正则同款写法，那处踩过
  // 「只有 lowp 带空白」的坑：分组失配后回溯，把 mediump 当类型、名字组吃到 float）。
  function parseMaterialMeta(src) {
    const meta = {}
    const re = new RegExp('uniform\\s+' + UNIFORM_QUALIFIER + '[A-Za-z0-9_]+\\s+([A-Za-z_][A-Za-z0-9_]*)[^;]*;\\s*\\/\\/([^\\n]*)', 'g')
    let m
    while ((m = re.exec(src)) !== null) {
      const uniformName = m[1]
      const comment = m[2]
      const mat = /"material"\s*:\s*"([^"]+)"/.exec(comment)
      if (!mat) continue
      const def = /"default"\s*:\s*("(?:[^"]*)"|-?\d+(?:\.\d+)?)/.exec(comment)
      meta[mat[1]] = { uniform: uniformName, default: def ? parseDefaultValue(def[1]) : undefined }
    }
    return meta
  }

  // [we-scene patch] sampler 槽的默认贴图：`uniform sampler2D g_Texture2; //
  // {"material":"sprite","default":"particle/halo_6"}` —— scene.json 里该槽为 null 时
  // 应回退到这个声明值，而不是白纹理。
  // 为什么单独解析：parseMaterialMeta 按 **material 名**建索引（供 bindConstants 用），
  // 而纹理是按 **sampler 序号**绑定的，两者对不上，于是纹理槽的 default 一直无人消费。
  // 实测影响 4 个 xray 壁纸（textures[2]=null）：sprite 落白纹理后开窗形状完全消失、
  // 画面对鼠标零响应。这个缺口对所有带 "default":"贴图名" 的 sampler 槽通用，不止 xray。
  function parseSamplerDefaults(src) {
    const out = new Map()
    const re = new RegExp('uniform\\s+' + UNIFORM_QUALIFIER + 'sampler2D\\s+g_Texture(\\d+)\\s*;\\s*\\/\\/([^\\n]*)', 'g')
    let m
    while ((m = re.exec(src)) !== null) {
      const slot = Number(m[1])
      const def = /"default"\s*:\s*"([^"]+)"/.exec(m[2])
      // 只取贴图路径形态的 default（util/white 之类也算，渲染器已有该内置纹理）
      if (def && def[1]) out.set(slot, def[1])
    }
    return out
  }
  // [we-scene patch] sampler 槽未绑贴图时的「绘制默认色」：`//
  // {"paintdefaultcolor":"0 0 0 1"}`。WE 编辑器对未绑槽画这个颜色，不是白。
  // 典型：blur_precise_gaussian 的 mask 槽（"paintdefaultcolor":"0 0 0 1"）——
  // 作者不绑遮罩时遮罩恒黑，mix 权重 0 = 不模糊；落白纹理会满强度模糊，
  // 3476557017 的日期/时钟因此字体发虚。
  function parseSamplerPaintDefaults(src) {
    return parseSamplerPaintDefaultColor(src)
  }
  // 纹理关联 combo：sampler uniform 注释声明 combo，且该槽提供了纹理 → combo = 1（ShaderUnit.cpp:545-617）
  function parseTextureCombos(src) {
    const out = []
    const re = new RegExp('uniform\\s+' + UNIFORM_QUALIFIER + 'sampler2D\\s+(g_Texture(\\d+))[^;]*;\\s*\\/\\/([^\\n]*)', 'g')
    let m
    while ((m = re.exec(src)) !== null) {
      const combo = /"combo"\s*:\s*"([^"]+)"/.exec(m[3])
      if (combo) out.push({ slot: Number(m[2]), name: m[1], combo: combo[1] })
    }
    return out
  }
  function parseDefaultValue(s) {
    if (s.startsWith('"')) return s.slice(1, -1)
    const n = Number(s)
    return Number.isFinite(n) ? n : undefined
  }
  // 效果程序缓存键。插入序拼接，和 JSON.stringify 一样稳定，但不走序列化。
  function effectComboKey(shaderName, combos) {
    if (!combos) return shaderName || ''
    const keys = Object.keys(combos)
    if (keys.length === 0) return shaderName || ''
    let s = shaderName || ''
    for (let i = 0; i < keys.length; i++) s += '\0' + keys[i] + '=' + combos[keys[i]]
    return s
  }
  async function getEffectProgram(shaderName, combos, providedTextures) {
    // shader 源与纹理 combo 按名缓存：避免每帧每 pass 重新 fetch/正则
    let src = shaderSrcCache.get(shaderName)
    if (src === undefined) {
      const fragSrc = (await shaderResolver('shaders/' + shaderName + '.frag')) || ''
      const vertSrc = (await shaderResolver('shaders/' + shaderName + '.vert')) || ''
      // [we-scene patch issue #10] **缺 stage 必须出声**。效果 shader 一律 .frag + .vert
      // 成对提供（官方效果、全库语料都是），这里少一半时旧代码把源当空串继续走：
      // 链接必然失败 → 上层 catch 只 console.warn → 图层退回内置材质画出纯色块。
      // 作者看到的只是「效果没生效」，会先去怀疑 effects/*.json、材质字段、贴图名，
      // 其实只差一个 .vert。这条诊断指名到具体缺哪个文件，且天然一次性
      // （shaderSrcCache 已缓存该名字，不会每帧重报）。
      if (!fragSrc.length || !vertSrc.length) {
        const missing = []
        if (!fragSrc.length) missing.push('shaders/' + shaderName + '.frag')
        if (!vertSrc.length) missing.push('shaders/' + shaderName + '.vert')
        diag(
          'effect shader ' + shaderName + ': 缺少 ' + missing.join(' + ') +
            '（效果 shader 必须 .frag/.vert 成对），该 pass 无法编译、已跳过 —— 图层会退回内置材质',
        )
      }
      src = {
        frag: fragSrc,
        vert: vertSrc,
        texCombos: parseTextureCombos(fragSrc),
        // [issue #23] 顶点位移检测（对**转译前**的 HLSL 源，与 ndcDirect 同一时机）：
        // `position.x +=` / `position.y +=` / `position.xy =`（skew/transform/foliagesway
        // 家族）。声明行 `vec3 position = a_Position;` 不匹配。效果目标 = 图层纹理
        // 尺寸，位移超出画布的部分会被裁掉 —— pass 循环据此发一次性诊断（见下方
        // vertexClipDiag），不再让「文字边缘被吃掉」无迹可寻。
        vertexDisplace: /position\s*\.\s*x[y]?\s*(\+=|-=|=)/.test(vertSrc) || /position\s*\.\s*y\s*(\+=|-=)/.test(vertSrc),
      }
      shaderSrcCache.set(shaderName, src)
    }
    // 纹理关联 combo 只随**真实绑定的纹理**开启（ShaderUnit.cpp 按槽位是否有纹理决定）。
    // paintdefaultcolor 只是 WE 编辑器视口对未绑槽的绘制色，运行时既不生成那张纹理、
    // 也不开 combo：未绑槽的 shader 走自身默认路径（tint 的 mask → g_BlendAlpha 权重；
    // blur_precise 的 mask → 全屏模糊）。曾按「painted 也算已提供」处理，导致 tint
    // 壁纸被白遮罩按 mask=1 全屏刷成纯色、blur 未绑遮罩时反而不模糊。
    const effectiveCombos = { ...combos }
    for (const tc of src.texCombos) {
      if (providedTextures && providedTextures[tc.slot] && effectiveCombos[tc.combo] === undefined) {
        effectiveCombos[tc.combo] = 1
      }
    }
    const key = effectComboKey(shaderName, effectiveCombos)
    if (progCache.has(key)) {
      const hit = progCache.get(key)
      // null = 编译失败哨兵：避免每帧每层重试同一坏 shader（2902406982 的
      // clipping_mask 编不过时曾把 FPS 打到个位数并刷爆 console）。
      if (hit === null) throw new Error('shader=' + shaderName + ' 编译失败（已缓存）')
      return hit
    }
    // [P1-2] 在途去重：并发调用共享同一次编译（见 progInflight 注释）
    const inflight = progInflight.get(key)
    if (inflight) return inflight
    const build = (async () => {
    // include 同步缓存：miss 时记录并补拉，重试转译
    for (let attempt = 0; attempt < 4; attempt++) {
      const missing = new Set()
      const resolver = (file) => {
        if (includeCache.has(file)) return includeCache.get(file)
        missing.add(file)
        return null
      }
      // [we-scene patch] 互传配对 stage 的源码：WE 常只在一个 stage 声明 [COMBO]
      // 而另一个 stage 直接 #if 它（godrays_gaussian / shine_gaussian 的 KERNEL
      // 只声明在 .vert）。不互传时两侧默认值不同 → varying 数组长度不一致 → 链接失败。
      const fragGlsl = rewriteXrayFragScale(hlsl2glsl(src.frag, 'frag', effectiveCombos, resolver, src.vert))
      const vertGlsl = hlsl2glsl(src.vert, 'vert', effectiveCombos, resolver, src.frag)
      if (missing.size === 0) {
        let prog
        try {
          if (khrAsync) {
            // [P1-3] 并行提交 + 后台轮询；注册与 uniform 枚举都在 waitReady 之后
            //（未链接完的程序不能 useProgram/枚举 uniform）。
            prog = glReg.program(await linkProgramParallel(gl, vertGlsl, fragGlsl, {}, khrAsync).waitReady())
          } else {
            prog = glReg.program(linkProgram(gl, vertGlsl, fragGlsl))
          }
        } catch (e) {
          progCache.set(key, null)
          // [we-scene patch 2026-10-03] 把**出错那一行转译产物**带进错误信息：
          // GL 的 info log 只给行号（`ERROR: 0:87: …`），而这一行在多级改写之后
          // 早已不是作者写的样子 —— 没有这段，排查只能在「离线复现」里盲猜参数差异
          // （backgroundsphere 的 opaque 赋值就是这么耗掉的）。上限 160 字符。
          //
          // [we-scene patch 2026-10-03 续] 两个 stage 都要查：GL 的错误行号只在**它正在
          // 编译的那个 stage** 里成立，而这里先编译 vert。此前只查 fragGlsl 的行 ——
          // vert 出错时按同一行号去 frag 里取，取到的是无关行或空串（arsenal 的
          // `generic` 报 `ERROR: 0:123` 时就是这样，诊断尾巴是空的，白瞎一次排查）。
          const msg = String((e && e.message) || e)
          const mline = /ERROR:\s*\d+:(\d+):/.exec(msg)
          let bad = ''
          if (mline) {
            const ln = Number(mline[1])
            const vLine = vertGlsl.split('\n')[ln - 1]
            const fLine = fragGlsl.split('\n')[ln - 1]
            const pick = vLine && vLine.trim() ? { stage: 'vert', line: vLine } : fLine && fLine.trim() ? { stage: 'frag', line: fLine } : null
            if (pick) bad = pick.stage + ': ' + pick.line.trim().slice(0, 150)
          }
          const sizes = '[vert ' + vertGlsl.split('\n').length + ' / frag ' + fragGlsl.split('\n').length + ' 行]'
          throw new Error('shader=' + shaderName + ' ' + msg + ' ' + sizes + (bad ? '  ← ' + bad : ''))
        }
        const uni = new Map()
        const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS)
        for (let i = 0; i < n; i++) {
          const info = gl.getActiveUniform(prog, i)
          const base = info.name.replace(/\[0\]$/, '')
          // size > 1 = uniform 数组（如 float g_AudioSpectrum16Left[16]）；数组元素
          // 连续排布，用首元素 location + uniform1fv 一次设完
          uni.set(base, { loc: gl.getUniformLocation(prog, info.name), type: GL_TYPES[info.type] || 'unknown', size: info.size })
        }
        // 公共头也声明带 material/default 的 uniform（common_composite.h 的
        // g_CompositeColor 默认 "1 1 1"）：不解析就停在 GL 的 0，结果被乘成黑。
        // 作者 shader 自身的声明优先。
        const includeMeta = {}
        const seenInc = new Set()
        const walkIncludes = (text) => {
          for (const m of String(text).matchAll(/#include[ \t]+"([^"]+)"/g)) {
            if (seenInc.has(m[1])) continue
            seenInc.add(m[1])
            const inc = includeCache.get(m[1])
            if (!inc) continue
            Object.assign(includeMeta, parseMaterialMeta(inc))
            walkIncludes(inc)
          }
        }
        walkIncludes(src.vert)
        walkIncludes(src.frag)
        const matMeta = { ...includeMeta, ...parseMaterialMeta(src.vert), ...parseMaterialMeta(src.frag) }
        // [we-scene patch] 效果 vert 有两种顶点约定（全库并存）：
        //   A. `mul(vec4(a_Position,1), g_ModelViewProjectionMatrix)` —— 像素空间
        //      quad(0..w) + 转置像素正交 MVP（skew 等顶点位移 shader，3470764447）。
        //   B. `gl_Position = vec4(a_Position, 1.0)` 直通不乘 MVP（D3D pretransformed
        //      风格；motionblur_accumulation 等）—— 顶点必须是 NDC±1，像素 quad 会
        //      整块裁掉、历史缓冲断链 → 白块（1444077782 回归）。
        // 编译期扫 vert 源判定，渲染期按标志选 quad/MVP。
        const ndcDirect = /gl_Position\s*=\s*vec4\s*\(\s*a_Position/.test(src.vert) &&
          !/[aA]_Position[\s\S]{0,40}mul\s*\(/.test(src.vert)
        // sampler 槽的默认贴图名（scene.json 该槽为 null 时回退用）
        const samplerDefaults = new Map([...parseSamplerDefaults(src.vert), ...parseSamplerDefaults(src.frag)])
        // sampler 槽未绑贴图时的绘制默认色（vert/frag 都声明时 frag 优先）
        const samplerPaintDefaults = new Map([...parseSamplerPaintDefaults(src.vert), ...parseSamplerPaintDefaults(src.frag)])
        const entry = { prog, uni, matMeta, samplerDefaults, samplerPaintDefaults, fragGlsl, vertGlsl, ndcDirect }
        progCache.set(key, entry)
        return entry
      }
      await Promise.all(Array.from(missing).map(async (f) => {
        includeCache.set(f, (await shaderResolver('shaders/' + f)) || '')
      }))
    }
    throw new Error('include 解析失败: ' + shaderName)
    })()
    progInflight.set(key, build)
    return build.finally(() => {
      progInflight.delete(key)
    })
  }

  const whiteTex = glReg.texture(makeTexture(gl, new Uint8Array([255, 255, 255, 255]), 1, 1))
  // 无纹理的非 solid 层（纯效果层/文字对象层）：WE 语义为空层内容透明（白会导致纯白方块）
  const transparentTex = glReg.texture(makeTexture(gl, new Uint8Array([0, 0, 0, 0]), 1, 1))
  // shader 声明 paintdefaultcolor 的未绑槽：按色缓存 1×1 纹理（见 getPaintDefaultEntry）
  const paintDefaultTexCache = new Map()
  function getPaintDefaultEntry(colorStr) {
    let entry = paintDefaultTexCache.get(colorStr)
    if (entry) return entry
    const parts = String(colorStr).trim().split(/\s+/).map(Number)
    const c = (i) => {
      const v = parts[i]
      return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : (i < 3 ? 0 : 1)
    }
    const rgba = new Uint8Array([
      Math.round(c(0) * 255), Math.round(c(1) * 255), Math.round(c(2) * 255), Math.round(c(3) * 255),
    ])
    entry = { glTex: glReg.texture(makeTexture(gl, rgba, 1, 1)), width: 1, height: 1 }
    paintDefaultTexCache.set(colorStr, entry)
    return entry
  }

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
  const SHAKE_DIRS = [
    [-1, 1], [1, -1], [-1, 1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, -1],
  ]
  const SHAKE_BASE = [0.8, 1.0, 0.45, 0.6, 0.8, 1.0, 0.45, 0.6]
  const SHAKE_ROUGH = [6.0, 8.0, 1.0, 1.0, 6.0, 8.0, 1.0, 1.0]
  function cameraShakeOffset(general, time, viewW, viewH) {
    if (!boolProp(general.camerashake, false)) return null
    const amp = numProp2(general.camerashakeamplitude, 0)
    if (amp === 0) return null
    const speed = numProp2(general.camerashakespeed, 1)
    // roughness ∈ [0,2]：≤1 基准档（grow=0），>1 才按平方放大抖动系数
    const rough = Math.max(0, Math.min(2, numProp2(general.camerashakeroughness, 0)))
    const growSq = Math.max(0, rough - 1) ** 2
    // 节拍：每 (π/2)/(2·speed) 秒一拍（speed=1 → ~0.785s；3463520581 → ~1.23s）
    const beatPos = Math.max(0, time * speed * 2) / (Math.PI * 0.5)
    const beat = Math.floor(beatPos)
    const local = beatPos - beat
    // 奇数拍停在中心（速度过零），偶数拍按 (拍号/2)%8 取方向
    const sample = (i) => {
      if (i & 1) return [0, 0]
      const d = (i >> 1) % 8
      const f = SHAKE_BASE[d] * (1 + (SHAKE_ROUGH[d] - 1) * growSq)
      return [SHAKE_DIRS[d][0] * f, SHAKE_DIRS[d][1] * f]
    }
    const [ax, ay] = sample(beat)
    const [bx, by] = sample(beat + 1)
    const dx = bx - ax
    const dy = by - ay
    const len = Math.hypot(dx, dy) || 1
    const amount = local * local * (3 - 2 * local) // smoothstep：拍内缓入缓出
    // 旁弯：沿节拍位移的垂直方向叠一点正弦弧线，往返不是直线（官方观感）
    const bend = Math.sin(local * Math.PI) * (0.09 + growSq * 0.04) * len
    const scale = amp * Math.min(viewW, viewH) * 0.01
    return {
      x: (ax * (1 - amount) + bx * amount + (-dy / len) * bend) * scale,
      y: (ay * (1 - amount) + by * amount + (dx / len) * bend) * scale,
    }
  }
  // [we-scene patch] g_Daytime：WE 语义是「一天中的时刻」，取 [0,1)（0=午夜）。
  // 全库 14 处脚本读 engine.timeOfDay，shader 侧的 g_Daytime 同源。
  // 改动前硬编码 0（恒为午夜），依赖它做昼夜变化的场景永远停在夜里。
  // g_Daytime 的分辨率本来就是整秒。同一秒内复用，避免每个 uniform 都 new Date()。
  let dayVal = 0
  let dayUntil = -1
  function daytimeFraction() {
    const now = Date.now()
    if (now >= dayUntil) {
      const d = new Date(now)
      const k = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()
      dayVal = k / 86400
      dayUntil = now + (1000 - d.getMilliseconds())
    }
    return dayVal
  }

  function setVal(uni, name, setter) {
    const u = uni.get(name)
    if (u && u.loc !== null) setter(u.loc, u.type, u.size)
  }
  function parseVecValue(v) {
    if (typeof v === 'number') return [v, v, v, v]
    // WE 默认值和工坊效果常用 `"0.0, 1.0"`（逗号）；只按空白切会把 `"0.05,"` 读成 NaN。
    const p = String(v).trim().split(/[\s,]+/).map(Number)
    return [p[0] || 0, p[1] || 0, p[2] || 0, p[3] || 0]
  }
  function setConstant(uni, name, value) {
    const u = uni.get(name)
    if (!u || u.loc === null) return
    const raw = value && value.value !== undefined ? value.value : value
    const arr = parseVecValue(raw)
    switch (u.type) {
      case 'float': gl.uniform1f(u.loc, arr[0]); break
      case 'int':
      case 'bool': gl.uniform1i(u.loc, raw === true || raw === 1 ? 1 : Math.round(arr[0])); break
      case 'vec2': gl.uniform2f(u.loc, arr[0], arr[1]); break
      case 'vec3': gl.uniform3f(u.loc, arr[0], arr[1], arr[2]); break
      case 'vec4': gl.uniform4f(u.loc, arr[0], arr[1], arr[2], arr[3]); break
      case 'mat4': gl.uniformMatrix4fv(u.loc, false, IDENT_M4); break
      case 'mat3': gl.uniformMatrix3fv(u.loc, false, IDENT_M3); break
      default: break
    }
  }
  const mat3Identity = () => new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1])

  // [we-scene patch] 「层局部像素、原点在层中心」的正交投影，供指针反投影用。
  // 见 g_ModelViewProjectionMatrixInverse 的绑定注释：只有反投影到这个空间，
  // xray 的开窗中心才落在指针处。按尺寸缓存，避免每帧每 pass 新建矩阵。
  // 老通道灯的派生数组（vec4 = color×intensity + radius；预乘 = rgb × radius²）。
  // 每次 bindSystemUniforms 重算：只有 4 盏灯 × 数个乘加，比缓存失效管理便宜。
  const legacyLightColorRadius = new Float32Array(MAX_SCENE_LIGHTS * 4)
  const legacyLightPremultiplied = new Float32Array(MAX_SCENE_LIGHTS * 3)
  function refreshLegacyLightArrays() {
    const L = sceneLights.legacy
    for (let i = 0; i < MAX_SCENE_LIGHTS; i++) {
      const r = L.radii[i] || 0
      const cr = r * r
      for (let k = 0; k < 3; k++) {
        const c = L.colors[i * 3 + k] || 0            // color × intensity（预乘那份用）
        const plain = (L.plainColors && L.plainColors[i * 3 + k]) || 0
        // `g_LightsColorRadius.rgb` = 纯颜色（见 collectSceneLights 的 F39 注释：官方
        // generic.frag 这条通道不含 intensity —— arsenal 官方预览的暖色池子是判据）
        legacyLightColorRadius[i * 4 + k] = plain
        legacyLightPremultiplied[i * 3 + k] = c * cr
      }
      legacyLightColorRadius[i * 4 + 3] = r
    }
    return legacyLightColorRadius
  }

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
    refreshLegacyLightArrays()
    setVal(uni, 'g_LightsPosition', (l) => gl.uniform3fv(l, sceneLights.legacy.positions))
    setVal(uni, 'g_LightsColorRadius', (l) => gl.uniform4fv(l, legacyLightColorRadius))
    setVal(uni, 'g_LightsColorPremultiplied', (l) => gl.uniform3fv(l, legacyLightPremultiplied))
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
  function bindConstants(uni, constants, matMeta) {
    const lowerIndex = indexMatMetaLower(matMeta)
    for (const [matKey, value] of Object.entries(constants || {})) {
      const entry = lookupMatMeta(matMeta, lowerIndex, matKey)
      if (!entry) continue
      setConstant(uni, entry.uniform, value)
    }
    // 未提供的常数用 shader 注释里的 default。xray 的 `g_PointerScale` 不再例外：
    // 官方对「material 没写值」就是用声明里的 default（旧版声明 5 = exponent、
    // 新版声明 0.2 经 1/g 也是 5），两者等价且都是小开窗。曾经按「1 = 恒等」
    // 给这个 uniform 单独塞过一个缺省常量，那是给改写后的 1/g 语义配的锚；
    // 换成官方 ×g 后 1 反而把开窗放到最大（1368497013 的 csv 里本来就没有 size，
    // 它会吃到这个错缺省）。判据见 verify-pointer「缺省统一用声明 default」。
    // 「已提供」的判断同样大小写不敏感 —— 否则同一名义键会先按大写设一次值、
    // 再在这里被 default 二次覆盖，作者设置等于没设。
    const providedLower = new Set(Object.keys(constants || {}).map((k) => k.toLowerCase()))
    for (const [matKey, entry] of Object.entries(matMeta || {})) {
      if (providedLower.has(matKey.toLowerCase())) continue
      if (entry.default !== undefined) setConstant(uni, entry.uniform, entry.default)
    }
  }

  // 这里曾有一个 `parkXrayUntilPointer`（idle 时把 g_PointerScale 打到 0 藏窗），
  // 已在 2026-09-24 删除。idle 的藏窗现在只靠 bindSystemUniforms 把开窗中心停到
  // **层 UV** (-1,-1)（见上面 g_PointerPosition 的换算）：屏内每个像素的 d 都 ≥1，
  // saturate 夹平 ⇒ d′ 落在 halo 盘外，任何 size（官方语义 s=g≥1 或 1/size≥1）都不显形。
  // **不要**再改 g_PointerScale：官方 ×g 语义下 g=0 会让 uv 缩放系数塌成 0、
  // `d′` 全屏落到 halo 圆心 = 整屏全亮 —— 与 1/g 时代「打 0 藏窗」的意图正好相反。
  // 见 docs/CASEBOOK.md「1586038665 初始加载图层断层 + x-ray 范围异常大」。

  // ---- 效果常量脚本（constantshadervalues 里的 {script, value}）----
  // [we-scene patch] 这类脚本此前**完全没有实现**：setConstant 只读 `.value`，
  // 即那份写死在 scene.json 里的初始快照。全库 194 个效果常量带 script，
  // 其中 63 个是颜色 —— WE 官方「颜色循环」模板正是靠
  // `update(value){ return WEColor.hsv2rgb({x: engine.runtime * speed, …}) }`
  // 逐帧改写颜色。不跑脚本 ⇒ 颜色永远是初值 ⇒ 表现为**整块固定色**，
  // 而作者要的是随时间/音频动态变化的色彩。
  // 复用 text.js 的 evalObjectScript（同族语义：update(value) 返回新值，
  // vec3 字段传可变 {x,y,z}），沙箱、熔断、scriptProperties 全部沿用。
  // [we-scene patch] 常量脚本的反馈链只收与字段形状一致的值：标量键要有限数字、
  // 向量键要带有限 x/y 的对象（Vec2 允许、z 可缺）。脏值保留上一态 ——
  // 把 NaN 喂回下一帧会让输出永久 NaN。
  function constShapeOk(val, isScalar) {
    if (isScalar) return typeof val === 'number' && Number.isFinite(val)
    return !!val && typeof val === 'object' && Number.isFinite(Number(val.x)) && Number.isFinite(Number(val.y))
  }

  // [we-scene patch] 当前帧场景环境光颜色（g_LightAmbientColor），renderScene
  // 每帧更新；LIGHTING combo 开启的图层基色乘它（见 renderLayer color4）。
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
  function scriptedConstants(constants, cacheKey, time, layer) {
    if (!constants) return constants
    let hasScript = false
    for (const v of Object.values(constants)) {
      if (v !== null && typeof v === 'object' && typeof v.script === 'string') { hasScript = true; break }
    }
    if (!hasScript) return constants
    if (!evalObjectScriptFn) return constants
    const out = { ...constants }
    for (const [key, v] of Object.entries(constants)) {
      if (v === null || typeof v !== 'object' || typeof v.script !== 'string') continue
      const sk = cacheKey + '|' + key
      let sb = constScriptCache.get(sk)
      if (sb === undefined) {
        constScriptDiag.total++
        try {
          sb = evalObjectScriptFn(v.script, v.scriptproperties || v.scriptProperties || null, {
            userProperties: userProps || {},
            // init 里立刻读 engine.screenResolution 的 resize 模板（3396722575）
            // 需要创建时就是当前画布尺寸；timeOfDay 同理（昼夜脚本 init 就读）。
            screenResolution: { x: renderWidth, y: renderHeight },
            timeOfDay: daytimeFraction(),
            audioViews: scriptAudioViews || undefined,
            // [we-scene patch] 必须传 layer：媒体回调里 `thisObject.visible = e.hasThumbnail`
            // 与 `thisObject.getAnimation().play()` 都要写回真图层。此前没传，
            // thisObject 是个哑层代理，这 101 处脚本的写入全进了空气。
            layer: layer || null,
            // [we-scene patch] 与文字/对象脚本共用同一份 shared。3396722575 的
            // geometric_transform.Strength 写 `value = shared.textz1`，由隐藏层
            // object 86 每帧写入；不注入则读到 undefined，退回快照 0.5，圆环不呼吸。
            shared: scriptShared || {},
            // 3791967416 聚光灯 delayedPointer 读 input.cursorScreenPosition。
            // 常量沙箱此前不传 inputView，光标恒为 0，灯钉在左上角。
            inputView: scriptInputView || undefined,
            // [we-scene patch] 延时逻辑（全库常量挂点 8 处）。此前拿 no-op stub，
            // 定时回调从不触发。
            setTimeout: scriptTimers ? scriptTimers.setTimeout : undefined,
            clearTimeout: scriptTimers ? scriptTimers.clearTimeout : undefined,
            setInterval: scriptTimers ? scriptTimers.setInterval : undefined,
            clearInterval: scriptTimers ? scriptTimers.clearInterval : undefined,
            // 五 eval 点共享同一份 localStorage（P1-2）
            storage: scriptStorage || undefined,
            // [we-scene patch] 官方语义：无参 getAnimation() = **本常量自己的**
            // 动画（constAnimCache 里那份）。此前 thisObject 是图层代理，拿到的是
            // 同层对象字段动画或中性对象 —— 3163060610 的 21 个常量 leader 全部
            // 够不到（CAniClass 包错对象，折叠/展开交互不可能工作）。
            getAnimationForProperty: () => {
              const rec = constAnimCache.get(cacheKey + '|anim|' + key)
              return rec ? rec.ctrl : null
            },
          })
        } catch (e) {
          sb = null
          // 一次性上报：不带文案时这个 catch 完全不可见（只有 failed 计数）
          if (!oneShotDiag.has(sk)) {
            oneShotDiag.add(sk)
            diag(`脚本求值失败（该常量退回 scene.json 快照值）：${sk} — ${String((e && e.message) || e).slice(0, 160)}`)
          }
        }
        if (sb) constScriptDiag.ok++
        else constScriptDiag.failed++
        constScriptCache.set(sk, sb)
        // [we-scene patch] WE 语义：init(value) 收到字段的**当前值**——向量字段是
        // 带分量属性的对象、标量字段是数值。此前无参调用，`init(value){ initialValue
        // = value.x }` 形态的音频缩放脚本（3264246690 的月亮/胶带，全库音频可视化
        // 模板的标准写法）会在 init 里 TypeError 熔断，动态缩放整体失效。
        if (sb) {
          const rawVal = v.value !== undefined ? v.value : v
          const base0 = parseVecValue(rawVal)
          const scalar = typeof rawVal === 'number'
          const initArg = scalar ? base0[0] : { x: base0[0], y: base0[1], z: base0[2] }
          // [we-scene patch] init 返回值 = 常量新初值（WE 语义），同时是逐帧
          // 反馈的起点：淡出脚本静音加载时 `return 0`，应从 0 开始而不是快照 1。
          const ir = sb.init(initArg)
          sb.__lastConstValue = constShapeOk(ir, scalar) ? ir : initArg
        }
        // [we-scene patch] WE 语义：applyUserProperties 在**加载时也要调一次**（初值
        // 应用），之后才在属性变化时再调。纯属性驱动的常量脚本（2847470774 的
        // `applyUserProperties(changed){ thisObject.color = shared.accentColor }`，
        // 没有 update）此前创建后从没收到过属性 —— 脚本色永远不生效。
        // 与 main.ts 效果可见性脚本的既有 init()+applyUserProperties() 序列一致。
        if (sb && typeof sb.applyUserProperties === 'function') {
          try { sb.applyUserProperties(userProps || {}) } catch { /* 初值应用失败不拖垮渲染 */ }
        }
        // 带媒体钩子、animationEvent 或 resizeScreen 钩子的新沙箱反向登记给宿主
        //（惰性创建，宿主扫不到）。animationEvent 登记要带上图层与常量名：官方
        // 语义是**图层级广播**，宿主要按图层找到这层全部带钩子的沙箱；
        // resizeScreen 由宿主在画布尺寸变化（含首帧）时统一派发。
        if (sb && (sb.hasMediaHook || sb.hasAnimEventHook || sb.hasResizeHook) && constScriptSink) {
          try { constScriptSink(sb, { layer, key }) } catch { /* 登记失败不该拖垮渲染 */ }
        }
      }
      // 没有 update 的沙箱不参与逐帧求值，但**不能在这里丢弃**——
      // 纯媒体回调脚本正是这种形态，它靠上面的 sink 登记后由宿主派发。
      if (!sb || sb.disabled || !sb.hasUpdate) continue
      // engine.runtime 必须逐帧推进：颜色循环脚本整个动画都由它驱动，
      // 停在 0 等于永远输出同一个色（与「不跑脚本」的症状完全一样）。
      // [we-scene patch] engine.timeOfDay 同样必须每帧刷新，而且**漏了它会直接毁画面**：
      // 2134765860 的「夜灯」用 blend 效果把 `day lo` 叠在背景上，叠加强度 g_Multiply
      // 挂了个昼夜脚本 —— smoothStep 组合出「7 点前与 18 点后为 1，白天为 0」的门。
      // timeOfDay 恒为沙箱默认的 0（= 午夜）时该门恒为 1，于是夜灯贴图**全天满强度**
      // 叠加；配合 BLENDMODE=0（Normal，mix 语义）直接把墙面 mix 成一大块纯白。
      // 全库 14 处脚本读 engine.timeOfDay，与 shader 侧 g_Daytime 同源，统一用
      // daytimeFraction() 供给。
      if (sb.engine) {
        sb.engine.runtime = time
        sb.engine.frametime = lastFrametime
        sb.engine.timeOfDay = daytimeFraction()
        // 聚光灯脚本用 screenResolution 把 cursorScreenPosition 归一化到 [0,1]。
        const ptr = readPointer()
        if (ptr && ptr.screenW && ptr.screenH) {
          sb.engine.screenResolution = { x: ptr.screenW, y: ptr.screenH }
        }
      }
      const isScalar = typeof (v.value !== undefined ? v.value : v) === 'number'
      // [we-scene patch] WE 语义：update(value) 收到的是属性**当前值** = 脚本
      // 上一帧的返回值（首轮是 init 返回值）。此前每帧都用 scene.json 快照重建
      // 入参，`value = WEMath.mix(value, 0, engine.frametime / fadeOutDur)` 这类
      // 递推每帧都被拉回快照 —— 淡出在数学上不可能完成（3233141951 中音条
      // alpha 恒 ≈0.97）。对象入参保持同一身份（分量原地更新），init 里捕获
      // 引用的写法（3264246690 音频缩放模板）不受影响。
      if (!constShapeOk(sb.__lastConstValue, isScalar)) {
        const base = parseVecValue(v.value !== undefined ? v.value : v)
        sb.__lastConstValue = isScalar ? base[0] : { x: base[0], y: base[1], z: base[2] }
      }
      const arg = sb.__lastConstValue
      let ret
      try {
        ret = sb.callUpdate(arg)
      } catch (e) {
        // 逐帧路径：原先连计数都没有（异常被完全吞掉，脚本从此静默停更、画面「不动」
        // 而其它一切正常）。按 图层+常量 去重报一次，并累加计数供宿主看总量。
        ret = undefined
        constScriptDiag.updateFails++
        const failKey = 'u:' + (layer && layer.id !== undefined ? layer.id + '|' + key : cacheKey + '|' + key)
        if (!oneShotDiag.has(failKey)) {
          oneShotDiag.add(failKey)
          diag(`脚本 update 抛错（此后每帧静默跳过，该常量不再更新）：${failKey.slice(2)} — ${String((e && e.message) || e).slice(0, 160)}`)
        }
      }
      // WE 语义：脚本可以「原地改写传入对象」或「返回新值」，两种都要支持。
      const src = ret !== undefined && ret !== null ? ret : arg
      // 本帧输出回流为下帧输入（形状合法才收，防 NaN 入反馈环）。
      if (constShapeOk(src, isScalar)) sb.__lastConstValue = src
      if (typeof src === 'number' && Number.isFinite(src)) out[key] = src
      else if (src && typeof src === 'object') {
        const x = Number(src.x), y = Number(src.y)
        const z = Number(src.z)
        // Vec2 返回只有 x/y；缺 z 当 0，不能整段丢掉（3791967416 delayedPointer）。
        if (Number.isFinite(x) && Number.isFinite(y)) {
          out[key] = Number.isFinite(z) ? `${x} ${y} ${z}` : `${x} ${y} 0`
        }
      }
    }
    return out
  }

  // ---- 效果常量关键帧（constantshadervalues 里的 {animation, value}）----
  // [we-scene patch] 与对象字段动画同一套 createAnimation。此前只跑 {script}，
  // 带 animation 的常量永远停在 scene.json 快照。3233141951「剑音条01」opacity
  // 快照是 0、真正淡入在第 18 帧；不采样这条轨 ⇒ 武士刀音频条永远透明。
  // 全库 55 处效果常量动画（verify-animation 按 animation 键遍历已覆盖求值核）。
  // [we-scene patch] rec 预建必须先于 scriptedConstants：媒体淡入模板
  // （3151551777 Media Opacity）的常量沙箱在 scriptedConstants 里创建并**同步
  // 补发** mediaThumbnailChanged → getAnimation().play()。若此时 rec 还没建
  //（旧序：animatedConstants 在外层后跑），getAnimationForProperty 落空拿到
  // 中性哑对象，play() 静默丢失，startpaused 的淡入永远停在 alpha 0 ——
  // 歌名/歌手/专辑整行不显示，且无任何报错。
  // [we-scene patch 2026-09-28] 动画定义对象 → 控制器。脚本 API
  // `getEffect(i).getMaterial(j).getAnimation("fade")` 要拿到**同一个**控制器
  //（自己 new 一个只是另一个播放头，play() 影响不到渲染那一份）。
  const constAnimByDef = new WeakMap()
  function ensureConstAnimRecs(constants, cacheKey, time) {
    if (!constants) return
    for (const [key, v] of Object.entries(constants)) {
      if (!v || typeof v !== 'object' || !v.animation || !v.animation.options) continue
      const sk = cacheKey + '|anim|' + key
      let rec = constAnimCache.get(sk)
      if (!rec) {
        const ctrl = createAnimation(v.animation)
        const raw = v.value !== undefined ? v.value : 0
        ctrl.baseNumeric = Array.isArray(raw) ? raw.slice() : raw
        rec = { ctrl, prevTime: time }
        constAnimCache.set(sk, rec)
        if (v.animation && typeof v.animation === 'object') constAnimByDef.set(v.animation, ctrl)
      }
    }
  }

  function animatedConstants(constants, cacheKey, time, layer) {
    if (!constants) return constants
    let hasAnim = false
    for (const v of Object.values(constants)) {
      if (v && typeof v === 'object' && v.animation && v.animation.options) { hasAnim = true; break }
    }
    if (!hasAnim) return constants
    const out = { ...constants }
    // [we-scene patch] 先建齐本映射内全部控制器，再按 key 接一次联动组
    //（children 不自播、播放头从属于 leader——3163060610 的折叠/展开全靠它，
    // 此前 children 加载即自播完）。rec 可能已被 ensureConstAnimRecs 预建。
    const siblings = new Map()
    for (const [key, v] of Object.entries(constants)) {
      if (!v || typeof v !== 'object' || !v.animation || !v.animation.options) continue
      const sk = cacheKey + '|anim|' + key
      let rec = constAnimCache.get(sk)
      if (!rec) {
        const ctrl = createAnimation(v.animation)
        const raw = v.value !== undefined ? v.value : 0
        ctrl.baseNumeric = Array.isArray(raw) ? raw.slice() : raw
        rec = { ctrl, prevTime: time }
        constAnimCache.set(sk, rec)
        if (v.animation && typeof v.animation === 'object') constAnimByDef.set(v.animation, ctrl)
      }
      siblings.set(key, rec.ctrl)
    }
    if (!constAnimLinkedCache.has(cacheKey)) {
      constAnimLinkedCache.add(cacheKey)
      linkAnimations(siblings, (msg) => diag(`${cacheKey}: ${msg}`))
    }
    for (const [key, v] of Object.entries(constants)) {
      if (!v || typeof v !== 'object' || !v.animation || !v.animation.options) continue
      const sk = cacheKey + '|anim|' + key
      const rec = constAnimCache.get(sk)
      // [we-scene patch] advance 语义取代场景时间钉：autoplay（rate=1）时两者
      // 等价，且层被裁/晚出现时 prevTime 追平照样补上一整段 intro；但脚本驱动
      //（play/rate/setFrame——3163060610 的 CAniClass 全这么干）时钉时间会每帧
      // 把播放头拉回场景时钟，脚本播放永远跑不起来。
      // startpaused 停帧 0（playing=false 不推进），与钉时间行为一致。
      const dt = time - rec.prevTime
      rec.prevTime = time
      if (rec.ctrl.playing) rec.ctrl.advance(Math.max(0, dt))
      // [we-scene patch] 帧事件入共享队列，宿主帧循环 render 后图层级广播
      //（事件在 render 内产生，当帧派发）。
      if (constAnimEventQueue) {
        const evs = rec.ctrl.takeEvents()
        if (evs.length) constAnimEventQueue.push({ layer, events: evs })
      } else {
        rec.ctrl.takeEvents() // 无队列也要清，防积压
      }
      out[key] = rec.ctrl.applyTo(rec.ctrl.baseNumeric)
    }
    return out
  }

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
          glTex: captureBackdrop(sceneCanvasW || 1, sceneCanvasH || 1),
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
  }
  // 本帧灯光状态（renderScene 每帧刷新，见 collectSceneLights 的通道语义注释）：
  // 两条通道各存一份，绘制时按层的模型取对应那份。
  const emptyLights = () => ({
    count: 0,
    positions: new Float32Array(MAX_SCENE_LIGHTS * 3),
    colors: new Float32Array(MAX_SCENE_LIGHTS * 3),
    radii: new Float32Array(MAX_SCENE_LIGHTS),
    exponents: new Float32Array(MAX_SCENE_LIGHTS),
  })
  let sceneLights = { v1: emptyLights(), legacy: emptyLights() }
  // [we-scene patch] 给 LIGHTING 直射光那一趟绑灯：modelM = 本趟局部空间 → 世界
  // （必须与 u_LightPos 同空间 —— 两类层的局部空间不同：图片层是 [0,fboW]×[0,fboH]
  // 或 [-0.5,0.5]，真 3D 网格是网格局部坐标）。
  function bindLitUniforms(modelM, layer) {
    const u = copyLitUni
    // 模型分派与通道取灯必须同源：'lit2d'（genericimage2）吃老通道的 `point` 灯，
    // 其余（V1 那代）吃 `l*` 灯。装配侧没记 lightShader（旧装配/离线夹具）时按
    // genericimage2 走，与改动前「全部灯 + d²」的老行为在单通道语料上一致。
    const model = lightModelForShader((layer && layer.lightShader) || 'genericimage2')
    const pack = sceneLights[lightLaneForModel(model)] || emptyLights()
    gl.uniformMatrix4fv(u.model, false, modelM)
    gl.uniform1i(u.lightCount, pack.count)
    gl.uniform3fv(u.lightPos, pack.positions)
    gl.uniform3fv(u.lightColor, pack.colors)
    gl.uniform1fv(u.lightRadius, pack.radii)
    gl.uniform1fv(u.lightExponent, pack.exponents)
    gl.uniform1i(u.lightModel, model === 'v1' ? 0 : 1)
    const amb = layerColorAmbient(true, sceneAmbient)
    gl.uniform3f(u.lightAmbient, amb[0], amb[1], amb[2])
    const rough = Number((layer && layer.lightRoughness))
    const metal = Number((layer && layer.lightMetallic))
    gl.uniform1f(u.lightRoughness, Number.isFinite(rough) ? rough : 0.5)
    gl.uniform1f(u.lightMetallic, Number.isFinite(metal) ? metal : 0.5)
    gl.uniform1i(u.lightHdr, hdrActive ? 1 : 0)
  }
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
  function layerCullBounds(layer, cam) {
    return layerCullBoundsOf(layer, cam, parallaxCtx)
  }

  // 图层的世界空间 AABB 与可见窗口是否完全不相交。
  // 世界坐标同 layerModelMatrix：y 已翻成 cam.projH - origin.y，可见窗口是
  // [offX, offX+viewW] × [offY, offY+viewH]（见 buildCamera 的 fitWindow）。
  function isLayerOffscreen(layer, cam) {
    const b = layerCullBounds(layer, cam)
    if (!b) return false
    return (
      b.cx + b.halfW + b.marginX < cam.offX ||
      b.cx - b.halfW - b.marginX > cam.offX + cam.viewW ||
      b.cy + b.halfH + b.marginY < cam.offY ||
      b.cy - b.halfH - b.marginY > cam.offY + cam.viewH
    )
  }

  // [we-scene patch] ROI 图层裁剪（V5 方案 E）：图层的 AABB（含与视锥裁剪同源的
  // 余量）与**全部** ROI 世界矩形都不相交才跳过。世界矩形由宿主把遮挡可见区
  // 经 fitWindow 逆映射得到（相机不动，ROI 只是第二个裁剪查询窗口），随
  // renderScene 逐次调用传入（局部态，帧重叠安全）。
  // 多矩形天然支持：任一相交就画。只做**纯渲染期跳过** —— 绝不写 visible/
  // visibleSelf（否则触发 recomputeVisibility 抖动、遮挡区图层收不到
  // cursorLeave）；renderCompositeSources 的合成源预渲染不经这里（那是要
  // 「绕开 visible/offscreen 两道门」的既有约定，动了引用方吃白块）。
  function isLayerOutsideRoi(layer, cam, roiRects) {
    return layerBoundsOutsideRoi(layerCullBounds(layer, cam), roiRects)
  }

  // [we-scene patch] 序列帧动画：算出当前该采样 sprite sheet 的哪一格。
  // WE 的做法是给图层 material 打 `combos: { spritesheet: 1 }`（大小写两种写法
  // 全库都有），贴图本身在 TEXS 段带一张帧表（每帧一组仿射 UV 基 + duration）。
  // 图层的 size 是**单帧尺寸**（如 3250755486 的猫是 220x220），而贴图是
  // 1320x1540 的整张 sheet。
  // 不实现的后果：整张 sheet 被铺满 quad —— 那只猫显示成 6x7 的贴图网格。
  // 全库 52 个图层 / 7 个壁纸用它（其中 37 层由脚本钉帧，15 层自动播放）。
  // 帧的选择有两条来源，脚本优先：
  //   1) `thisLayer.getTextureAnimation().setFrame(n)` —— 37 层这么用，语义是
  //      **把这一格钉住**（3299228616 的 AM/PM 按当前小时选 0/1；3292361861 的
  //      开关按钮按状态选 0..3）。这类层往往还先调 stop()/pause()。
  //      若把它们按时间自动播，AM/PM 会每秒闪一次 —— 明显错误。
  //   2) 无脚本时按时间自动播：各帧 duration 累加取模。时间基准用场景时间
  //      （自挂载起算），故限帧/暂停时播放进度与画面一致，不会因丢帧跳格。
  //      duration ≤ 0 的帧按 1/30s 兜底（避免除零卡死在第 0 帧）。
  // 返回 [originU, originV, uU, uV, vU, vV]（都已归一化到图集尺寸），
  // 供 COPY_FRAG 做 `origin + u·uDir + v·vDir` 仿射采样 —— 矩形表达不了
  // Raiden Friends 末 3 帧的 90° 旋转打包。
  function spriteFrameBasis(layer, texObj, time) {
    if (!layer.spriteSheet) return null
    const frames = texObj && texObj.frames
    const list = Array.isArray(frames) ? frames : frames && frames.list
    if (!list || list.length === 0) return null
    // 归一化分母必须是**图集真实像素尺寸**。texObj.width/height 是解码后的
    // mip0 尺寸，与 TEXS 校验用的 atlasWidth/Height 同源；头部的 textureWidth
    // 在 1444077782 上是单帧尺寸（316x214），拿它当分母会整表错位。
    const texW = (frames && frames.atlasWidth) || texObj.width || 0
    const texH = (frames && frames.atlasHeight) || texObj.height || 0
    if (texW <= 0 || texH <= 0) return null
    // 让脚本能读到真实帧数（thisLayer.getTextureAnimation().frameCount）
    layer.spriteFrameCount = list.length

    let idx = 0
    const anim = layer.textureAnimation
    let durRec = spriteDurCache.get(list)
    if (!durRec || durRec.n !== list.length) {
      let sum = 0
      for (const f of list) sum += f.duration > 0 ? f.duration : 1 / 30
      durRec = { n: list.length, total: sum }
      spriteDurCache.set(list, durRec)
    }
    const total = durRec.total
    layer.spriteDuration = total
    if (anim && anim.frame !== null && anim.frame !== undefined) {
      // 脚本钉帧：取整并夹到合法区间（语料里有 `setFrame(bool*1)`、
      // `setFrame((n+1)%3)` 这类写法，值可能是布尔或越界数）
      idx = Math.floor(Number(anim.frame)) || 0
      if (!(idx >= 0)) idx = 0
      if (idx >= list.length) idx = list.length - 1
    } else if (list.length > 1) {
      // 自动播放。有脚本控制器时按相位推进：每帧加 dt × rate（rate 可被脚本改，
      // 2847470774 等 `getTextureAnimation().rate = 9`）；pause() 冻结在当前帧，
      // stop() 回第 0 帧（restart），再 play() 从头播。
      let phase = time
      if (anim) {
        const dt = anim.lastTime === undefined ? 0 : Math.max(0, time - anim.lastTime)
        anim.lastTime = time
        if (anim.restart) anim.phase = 0
        if (anim.restart && anim.playing !== false) anim.restart = false
        if (anim.playing !== false) {
          const r = Number(anim.rate)
          anim.phase = (anim.phase || 0) + dt * (Number.isFinite(r) ? r : 1)
        }
        phase = anim.phase || 0
      }
      if (total > 0) {
        let t = phase % total
        if (t < 0) t += total
        for (let i = 0; i < list.length; i++) {
          const d = list[i].duration > 0 ? list[i].duration : 1 / 30
          if (t < d) { idx = i; break }
          t -= d
          idx = i
        }
      }
    }
    layer.spriteFrameIndex = idx

    const f = list[idx]
    // TEXS 的 y 是**从贴图顶部**量的，而层 FBO 的 copy pass 已经把内容上下倒置
    // （见 layerQuadVerts 注释：FBO 顶 ← 纹理 v=1 ← 图像底行）。基向量作用在
    // 采样坐标上，故这里按「图像行」直接给，不再翻 y。
    // 旧帧表（粒子端产出的纯矩形，无 uDir/vDir）退化成轴对齐基。
    const uX = f.uDir ? f.uDir[0] : f.width
    const uY = f.uDir ? f.uDir[1] : 0
    const vX = f.vDir ? f.vDir[0] : 0
    const vY = f.vDir ? f.vDir[1] : f.height
    return [f.x / texW, f.y / texH, uX / texW, uY / texH, vX / texW, vY / texH]
  }

  const modelMatrixCache = new WeakMap()
  const spriteDurCache = new WeakMap()
  // 图层局部变换（不含投影）：把 [-0.5,0.5] 的 local quad 映射到世界空间。
  // 同一层在一帧里会被合成、光照、puppet 多次取矩阵。输入没变就复用上一份
  // （调用方只读 m，mat4Translate/Scale 都写出新数组）。
  function layerModelMatrix(layer, cam) {
    const o = layer.origin || [0, 0, 0]
    const sc = layer.scale || [1, 1, 1]
    const ang = layer.angles || [0, 0, 0]
    const sz = layer.size || [0, 0]
    const depth = layer.parallaxDepth
    const anchor = layer.parallaxAnchor
    const eye = cam && cam.eye
    const persp = !!(cam && cam.perspective)
    const sky = !!(persp && layer.isSkybox && eye)
    const rec = modelMatrixCache.get(layer)
    if (rec &&
      rec.ox === o[0] && rec.oy === o[1] && rec.oz === o[2] &&
      rec.sx === sz[0] && rec.sy === sz[1] &&
      rec.scx === sc[0] && rec.scy === sc[1] && rec.scz === sc[2] &&
      rec.ax === ang[0] && rec.ay === ang[1] && rec.az === ang[2] &&
      rec.align === (layer.alignment || '') &&
      rec.layerPersp === !!layer.perspective &&
      rec.camPersp === persp &&
      rec.projH === (cam ? cam.projH : 0) &&
      rec.sky === sky &&
      (!sky || (rec.ex === eye[0] && rec.ey === eye[1] && rec.ez === eye[2])) &&
      rec.pActive === parallaxCtx.active &&
      rec.pMx === parallaxCtx.mx && rec.pMy === parallaxCtx.my &&
      rec.pAmt === parallaxCtx.amount &&
      rec.pCx === parallaxCtx.cx && rec.pCy === parallaxCtx.cy &&
      rec.pLx === parallaxCtx.lx && rec.pLy === parallaxCtx.ly &&
      rec.pMode === parallaxCtx.mode &&
      rec.d0 === (depth ? depth[0] : 0) && rec.d1 === (depth ? depth[1] : 0) &&
      rec.anx === (anchor ? anchor[0] : 0) && rec.any === (anchor ? anchor[1] : 0)
    ) return rec.out
    const w = layer.size[0] * layer.scale[0]
    const h = layer.size[1] * layer.scale[1]
    let m = mat4Identity()
    if (cam && cam.perspective) {
      // 3D Y-up：origin 原样用，不再做 projH - y（那是 2D 像素场景的 Y 翻转）。
      // 天空盒锁到 cam.eye，否则相机在盒外只看得到一块球面（3509243656）。
      const o = layerWorldOrigin(layer, cam)
      m = mat4Translate(m, o[0], o[1], o[2])
      const ax = layer.angles[0] || 0
      const ay = layer.angles[1] || 0
      if (ay) m = mat4RotateY(m, ay)
      if (ax) m = mat4RotateX(m, ax)
      m = mat4RotateZ(m, -layer.angles[2])
    } else {
    m = mat4Translate(m, layer.origin[0], cam.projH - layer.origin[1], layer.origin[2])
    // 对象级视差（parallaxDepth）：相机不动，各层按自身深度平移。
    // 放在旋转之前 = 沿世界轴平移。公式路径见 math.js layerParallaxOffset
    // （legacy = d/2×parOff+60px 封顶；mirage = Mirage 原样含静态项）。
    if (layer.parallaxDepth && parallaxCtx.active) {
      const off = layerParallaxOffset(layer, parallaxCtx)
      if (off[0] !== 0 || off[1] !== 0) m = mat4Translate(m, off[0], off[1], 0)
    }
    // 旋转：参考实现 y-up 空间 rotate(-angle)，等效 y-down 屏幕 rotate(-angle)（正角度=屏幕逆时针）
    m = mat4RotateZ(m, -layer.angles[2])
    // [we-scene patch] perspective 图层（脚本 thisLayer.perspective=true）再叠
    // X/Y 轴 3D 旋转，顺序与 WE 重实现（open-wallpaper-engine SceneNode）一致：
    // M = T·Rz·Ry·Rx。该层由主循环改用 buildLayerPerspectiveVP 的透视 VP 绘制，
    // 旋转在 z=0 正交对齐的相机下产生透视形变；脚本写 angles 的单位是**角度**，
    // 沙箱代理（makeScriptAngleVec）已转成弧度。
    // 符号（渲染世界 y 向下）经投影数值验证，判据 = 卡片朝向指针：
    //   指针右下 → 脚本 rotation=(+11°,+9°,…) → 右/下边缘必须放大。
    //   X 保持 +（下边放大=朝下 ✓），**Y 要取负**（+θ 会让左边放大=朝左 ✗）。
    //   Z 沿用 2D 既有的 -angles[2]（y 翻转约定，全库标定）。
    if (layer.perspective) {
      if (layer.angles[1]) m = mat4RotateY(m, -layer.angles[1])
      if (layer.angles[0]) m = mat4RotateX(m, layer.angles[0])
    }
    }
    // [we-scene patch] WE alignment：origin 锚在图层 quad 的对应边/角（bottom=底边中点、
    // topleft=左上角…）。这是音频条「底部对齐、随频谱向上伸缩」的基准
    // （全库 112 处 / 18 壁纸）。
    // 锚点偏移的单位是**像素**（w/h），不是局部 quad。矩阵列主序、右乘施加，
    // 后面那句 mat4Scale(w,h) 只作用于它**右侧**的顶点，不会把这里的平移量放大。
    // 早先写成 (ax-0.5, 0.5-ay) 相当于只偏了「不到 1 个像素」，非 center 层
    // 等于仍然绕中心对齐 —— 3148125112 的「柱子/柱子布料」（bottom，应上移
    // 526px）整根柱子沉到画面外，只剩顶端露在人物左脚下方，看着像被裁掉。
    // x 分量还得取反：origin 要落在锚点上，quad 就得往**反方向**长。
    // left(ax=0) 期望 x∈[0,w]，需要 +w/2，即 (0.5-ax)*w；写成 (ax-0.5)*w 会
    // 朝反方向偏一整个层宽（3148125112「指针」topright 横向差 1634px）。
    // y 分量两种写法在 y-down 下同号，取 (0.5-ay)*h 保持对称。
    const a = ALIGN[layer.alignment] || [0.5, 0.5]
    if (a[0] !== 0.5 || a[1] !== 0.5) {
      m = mat4Translate(m, (0.5 - a[0]) * w, (0.5 - a[1]) * h, 0)
    }
    const out = { m, w, h }
    const next = rec || {}
    next.ox = o[0]; next.oy = o[1]; next.oz = o[2]
    next.sx = sz[0]; next.sy = sz[1]
    next.scx = sc[0]; next.scy = sc[1]; next.scz = sc[2]
    next.ax = ang[0]; next.ay = ang[1]; next.az = ang[2]
    next.align = layer.alignment || ''
    next.layerPersp = !!layer.perspective
    next.camPersp = persp
    next.projH = cam ? cam.projH : 0
    next.sky = sky
    if (sky) { next.ex = eye[0]; next.ey = eye[1]; next.ez = eye[2] }
    next.pActive = parallaxCtx.active
    next.pMx = parallaxCtx.mx; next.pMy = parallaxCtx.my
    next.pAmt = parallaxCtx.amount
    next.pCx = parallaxCtx.cx; next.pCy = parallaxCtx.cy
    next.pLx = parallaxCtx.lx; next.pLy = parallaxCtx.ly
    next.pMode = parallaxCtx.mode
    next.d0 = depth ? depth[0] : 0; next.d1 = depth ? depth[1] : 0
    next.anx = anchor ? anchor[0] : 0; next.any = anchor ? anchor[1] : 0
    next.out = out
    if (!rec) modelMatrixCache.set(layer, next)
    return out
  }

  /**
   * [we-scene patch] 「local [-0.5,0.5]² → 世界」的模型矩阵，供合成 quad 与
   * LIGHTING 直射光共用同一份（两处必须逐字同源：光照的 L 向量用 worldPos 算，
   * 一旦和实际绘制的落点差一点，光斑就整体偏移）。
   */
  function layerWorldModelMatrix(layer, cam, contentRect = null) {
    const base = layerModelMatrix(layer, cam)
    if (!contentRect) return mat4Scale(base.m, base.w, base.h, 1)
    const cx = (contentRect[0] + contentRect[2] / 2) * layer.scale[0]
    const cy = (contentRect[1] + contentRect[3] / 2) * layer.scale[1]
    let m = mat4Translate(base.m, cx, -cy, 0)
    m = mat4Scale(m, contentRect[2] * layer.scale[0], contentRect[3] * layer.scale[1], 1)
    return m
  }

  function compositeLayer(prog, inputTex, color4, layer, cam, viewProj, width, height, premultiplied = false, frameBasis = null, contentRect = null, chainScale = null, mipBias = 0) {
    const base = layerModelMatrix(layer, cam)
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
      const backdrop = backdropForDraw(width, height)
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
    if (prog === copyLitProg) bindLitUniforms(m, layer)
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
  const meshMatProgCache = new Map() // shader|combos → entry | null（编译中/失败）
  const meshMatVaoCache = new Map() // 程序键|网格号 → VAO | null（不支持的属性组合）
  const meshIdOf = (() => {
    const ids = new WeakMap()
    let n = 0
    return (m) => {
      let id = ids.get(m)
      if (id === undefined) {
        id = ++n
        ids.set(m, id)
      }
      return id
    }
  })()
  // 材质程序声明了、但网格数据里**没有**对应属性的名字。
  // [we-scene patch 2026-10-03] `a_Tangent4` 从这张表里移出（F22）：源码族的网格
  // 现在会解析切线（mdl-parse 按 TANGENT 位读 vec4、mdl.js 交错到 VBO 尾部），
  // car 的材质路径因此可以真正接管。**声明了却拿到 null 数据**时仍要回落 ——
  // 属性数组未启用会让该 attribute 读常量 (0,0,0,0)（法线归零即整片黑），
  // 所以判定从「名字黑名单」改成「名字 + 数据可用性」（见 meshMatVao/drawMeshMaterialInner）。
  const MESH_MAT_UNSUPPORTED_ATTRS = ['a_Color', 'a_TexCoordVec4C1', 'a_TexCoordC2']
  // [we-scene patch 2026-10-03] **贴着相机的壳**（F41）：`gl_Position = M * (a_Position + g_EyePosition)`
  // 这类顶点把几何整体挂在相机上（天空壳/大气/光环），它的 z 是「离相机多远」而不是场景深度 ——
  // 半径常常只有 2~4 个单位，比场景里任何还在写深度的东西都近，写进深度就会把后面的模型
  // 整片拒掉（ricepod 的 orbit FX：飞船只剩前半截，官方 preview 是完整的一条船）。
  // 判据：只认 **gl_Position 表达式里出现 `+ g_EyePosition`**；全库（366 包 + 官方内置）
  // 只有 ricepod 的 3 个 vert 命中，改这条对别的壁纸是恒等变换。
  const meshMatCameraAnchored = new Map() // progKey → bool
  /**
   * 程序声明了某属性、但网格没有对应数据 → 不能走材质路径。
   *
   * 只对**新增能力**（a_Tangent4）做这条要求：它此前恒在名字黑名单里、任何模型材质
   * 都会回落，所以「有数据才放行」是**纯增量**（不会让任何既有壁纸改走别的路径）。
   * a_Normal 的旧行为保持不变（有数据才绑、没数据就不绑）—— 把它也纳入要求会改动
   * 工坊语料的既有行为（打包族单网格模型本来就没有法线），不是本次的目标。
   */
  function meshMatAttrUnavailable(prog, info) {
    if (gl.getAttribLocation(prog, 'a_Tangent4') >= 0 && !info.hasTangents) return true
    // a_TexCoordVec4 = [uv, uv2] 一条连续 vec4（官方 generic.vert 的 LIGHTMAP 分支用它
    // 取光照图 UV）。网格没有第二套 UV 时不能绑，否则 zw 会读到越界/别的属性数据。
    if (gl.getAttribLocation(prog, 'a_TexCoordVec4') >= 0 && !info.hasUv2) return true
    return false
  }

  /**
   * 按程序声明的 attribute 位置，把 mdl 的交错 VBO 绑成一套 VAO（按程序+网格缓存）。
   *
   * [we-scene patch 2026-10-03] **不要求程序有 a_Position**（F29）。WE 的 shader 里有一类
   * **NDC 直通**顶点：`bg.vert`（dna_fragment 与 retro 的全屏背景层）声明了 a_Position
   * 却一次没用，位置由 `gl_Position = vec4(a_TexCoord * 2 - 1, 0.5, 1)` 直接从 UV 算 ——
   * GL 会把未使用的属性**优化掉**，`getAttribLocation('a_Position')` 返回 -1。
   * 旧实现在 locPos < 0 时整层放弃（返回 null）→ 自愈闸门判「一个网格都没画出来」→
   * 该层永久回落通用网格程序（作者的云层/图案混合整条丢失）。
   * 现在改为「程序要的属性里**至少有一条**能从交错 VBO 供给就建 VAO」：位置由着色器
   * 自己算的这类 shader 只需要 a_TexCoord。
   */
  function meshMatVao(progKey, entry, info) {
    const key = progKey + '|' + meshIdOf(info)
    if (meshMatVaoCache.has(key)) return meshMatVaoCache.get(key)
    const locPos = gl.getAttribLocation(entry.prog, 'a_Position')
    const locUv = gl.getAttribLocation(entry.prog, 'a_TexCoord')
    const locNrm = gl.getAttribLocation(entry.prog, 'a_Normal')
    const locTan = gl.getAttribLocation(entry.prog, 'a_Tangent4')
    const locUv4 = gl.getAttribLocation(entry.prog, 'a_TexCoordVec4')
    const bindNrm = locNrm >= 0 && info.hasNormals
    const bindTan = locTan >= 0 && info.hasTangents
    const bindUv4 = locUv4 >= 0 && info.hasUv2
    let vao = null
    if (locPos >= 0 || locUv >= 0 || bindNrm || bindTan || bindUv4) {
      const stride = info.floatStride * 4
      vao = glReg.vertexArray(gl.createVertexArray()) // 登记表：上下文丢失/卸载时可确定性释放
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, info.vbuf)
      if (locPos >= 0) {
        gl.enableVertexAttribArray(locPos)
        gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, stride, 0)
      }
      if (locUv >= 0) {
        gl.enableVertexAttribArray(locUv)
        gl.vertexAttribPointer(locUv, 2, gl.FLOAT, false, stride, 12)
      }
      // a_TexCoordVec4 = uv(2) + uv2(2) 连续四个 float，起点就是 uv 的偏移（见 mdl.js 的交错布局）
      if (bindUv4) {
        gl.enableVertexAttribArray(locUv4)
        gl.vertexAttribPointer(locUv4, 4, gl.FLOAT, false, stride, 12)
      }
      if (bindNrm) {
        gl.enableVertexAttribArray(locNrm)
        gl.vertexAttribPointer(locNrm, 3, gl.FLOAT, false, stride, info.normalOffset >= 0 ? info.normalOffset : 52)
      }
      // 切线（vec4：xyz + handedness），交错布局的末段（见 mdl.js ensureMesh）
      if (bindTan) {
        gl.enableVertexAttribArray(locTan)
        gl.vertexAttribPointer(locTan, 4, gl.FLOAT, false, stride, info.tangentOffset >= 0 ? info.tangentOffset : 64)
      }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, info.ibuf)
      gl.bindVertexArray(null)
    }
    meshMatVaoCache.set(key, vao)
    return vao
  }

  /**
   * [we-scene patch 2026-10-03] **`_rt_Reflection`（镜像反射渲染目标）**。
   *
   * 谁需要它：官方内置 fantasticcar 的地板 `grid.frag` 采样 `g_Texture1`（材质里
   * 写的是 `"_rt_Reflection"`）当反照率 —— 反射目标缺失时该槽落白纹理，整块地板
   * 变成一团纯白高光（实测 mean 里地板占掉半个画面），既没有条纹也没有倒影。
   * 全库用到它的场景只有 2 个（fantasticcar 的 grid、arsenal 的 planks，后者走
   * 引擎内置 generic 程序、不在材质路径上）。
   *
   * WE 的语义（由 grid.frag 的采样方式反推，判据唯一）：地板按**屏幕 UV** 采样
   * （`screenUV = (v_ScreenPos.xy / v_ScreenPos.z) * 0.5 + 0.5`），所以 RT 必须与
   * 主画面同尺寸、同相机、同投影 —— 于是「把 mirrored 几何用同一台相机画进 RT」
   * 就是正确解：地板像素 F 与它反射出的物点 M·P 在**同一条从眼点出发的射线**上，
   * 屏幕坐标必然相同，按 screenUV 取回即得镜像。
   *
   * 实现：只在**本帧第一次有层需要它**时画一趟（`reflected: true` 的模型层，
   * 模型矩阵左乘 scale(1,-1,1) = 关于 y=0 平面的镜像），画完恢复帧缓冲与视口。
   * 深度/混合沿用材质路径自己的处理（那一路本来就在画前清深度）。
   */
  let reflectionRT = null // { tex, fbo, w, h }
  let reflectionStamp = -1 // 本帧是否已画过（对齐 ffbStamp）
  // 反射通道进行中：此时**不能**再采样 `_rt_Reflection` 自己（采样同时是渲染目标 =
  // 反馈环 ⇒ drawArrays 抛 INVALID_OPERATION、整次绘制被丢弃）。反射面自身的
  // 材质在反射通道里按「无反射贴图」处理（白纹理），物理上镜面也不该映出自己。
  let reflectionPassActive = false
  let frameClearColor = [0, 0, 0, 1] // 帧首 clearColor（反射 RT 清完要还原）
  /** 本帧参与绘制的层（renderScene 每帧填；`_rt_Reflection` 要用它找回 reflected 层） */
  let frameLayers = []
  function ensureReflectionRT(w, h) {
    if (reflectionRT && reflectionRT.w === w && reflectionRT.h === h) return reflectionRT
    if (reflectionRT) {
      try {
        gl.deleteTexture(reflectionRT.tex)
        gl.deleteFramebuffer(reflectionRT.fbo)
        glReg.release(reflectionRT.tex)
        glReg.release(reflectionRT.fbo)
      } catch {
        /* 上下文可能已丢失 */
      }
      reflectionRT = null
    }
    const tex = glReg.texture(gl.createTexture())
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const fbo = glReg.framebuffer(gl.createFramebuffer())
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    reflectionRT = { tex, fbo, w, h }
    return reflectionRT
  }

  /** 关于 y=0 平面的镜像（世界坐标；WE 的地板就是 y=0 平面） */
  const MIRROR_Y = mat4Scale(mat4Identity(), 1, -1, 1)

  /** 画一趟反射（每个需要 `_rt_Reflection` 的帧只画一次）；返回是否可用 */
  function renderReflectionPass(layers, cam, viewProj, width, height, time) {
    const rt = ensureReflectionRT(width, height)
    reflectionPassActive = true
    // [we-scene patch 2026-10-03] **没有显式反射清单时，整场都要进反射缓冲**（F38）。
    //
    // `reflected: true` 是「这个对象也画进 `_rt_Reflection`」的清单（fantasticcar
    // 的 Dome/Car、audiophile 的 bars），但**清单可以不存在**：arsenal 三个对象
    // 一个都没标，而它的桌面材质照样 `textures: [planks, planks_normal,
    // planks_lightmap, "_rt_Reflection"]` + `reflection: 1` —— 官方那面桌子是有倒影的
    // （作者做的是「整桌木地板 + 灯下高光」的景，桌面本就该映出枪/刀）。
    // 语义取舍：**场里有任何 `reflected: true` 就只画那些（作者显式挑过）；
    // 一个都没有时按「整场」处理** —— 否则这类工程永远拿不到反射（用户实测：
    // 「感觉还缺反射效果」）。
    const hasExplicit = layers.some((l) => l && l.reflected)
    const targets = layers.filter((l) => l && l.meshMaterial && (hasExplicit ? l.reflected : true))
    const prevFbo = groupTarget ? groupTarget.fbo.fbo : null
    gl.bindFramebuffer(gl.FRAMEBUFFER, rt.fbo)
    gl.viewport(0, 0, width, height)
    gl.disable(gl.BLEND)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    let drew = false
    for (const l of targets) {
      const modelM = puppetModelMatrix(l, cam)
      const mirrorM = mat4Multiply(MIRROR_Y, modelM)
      const mvp = mat4Multiply(viewProj, mirrorM)
      if (drawMeshMaterial(l, cam, viewProj, mvp, mirrorM, width, height, time)) drew = true
    }
    reflectionPassActive = false
    // 还原：帧缓冲回到调用方原本的目标（画布 / 组 FBO），视口与清屏色复位
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo)
    gl.viewport(0, 0, width, height)
    gl.clearColor(frameClearColor[0], frameClearColor[1], frameClearColor[2], frameClearColor[3])
    return drew
  }

  /**
   * 用材质 shader 画模型层。返回 true = 已由本路径绘制（调用方跳过通用网格程序）。
   * 任意一步不满足（程序还在编译 / 声明了不支持的 attribute / 没有几何）都返回 false，
   * 由通用网格程序兜底 —— 宁可退化成素模，也不能让图层消失。
   */
  function drawMeshMaterial(layer, cam, viewProj, mvp, modelM, width, height, time) {
    try {
      return drawMeshMaterialInner(layer, cam, viewProj, mvp, modelM, width, height, time)
    } catch (e) {
      const mm = layer.meshMaterial
      if (mm) mm.failed = true
      diag('模型材质 shader ' + ((mm && mm.shader) || '?') + ': 绘制抛错（' + String((e && e.message) || e).slice(0, 120) + '），该层回退通用网格程序')
      return false
    }
  }
  function drawMeshMaterialInner(layer, cam, viewProj, mvp, modelM, width, height, time) {
    const mm = layer.meshMaterial
    const mdl = layer.puppet
    if (!mm || !mdl || !meshProvider || !mm.shader) return false
    // 自愈闸门：本层/本材质一旦失败过（抛错、或一个网格都没画出来）就永久回退通用网格程序。
    // 判据来自 neon_sunset：把两个模型材质的 frag 染成纯红/纯蓝后画面**依然纯黑** ——
    // 说明材质路径没把几何画出来，而它又「成功」地接管了这一层（通用程序不再画），
    // 于是整屏只剩 clearcolor。宁可退化成素模，也绝不能让图层消失。
    if (mm.failed === true) return false
    // [we-scene patch 2026-10-03] 逃生开关（与 __shaderPatch/__noMaterialProps 同一套约定）：
    // `window.__noMeshMaterial = true` 让所有模型退回通用网格程序。
    // 存在理由：材质路径对个别壁纸仍有回归（neon_sunset 实测 F13 开 mean=0 / 关 mean=143，
    // 两个模型材质 own shader 画成黑），留一个免改代码的回退口，排查与线上兜底都用它。
    if (!meshMaterialEnabled) return false
    // [we-scene patch 2026-10-03] **逐子网格材质**（F35）：多子网格模型里每个网格有自己的
    // 材质 JSON，**combos 也可能不同**（arsenal：刀 = lightmap+normalmap、桌面 =
    // +reflection+detailinalpha）—— combos 决定编译哪套 `#if` 分支，所以每个网格各自要
    // 一个程序、各自的常量与槽位贴图。宿主在 `layer.meshMaterials` 里按 resolveMeshes()
    // 的顺序给出规格，缺项回落到层级的 `mm`（单材质模型的旧行为一字不变）。
    const meshSpecs = layer.meshMaterials && layer.meshMaterials.length ? layer.meshMaterials : null
    const specOf = (i) => (meshSpecs && meshSpecs[i]) || mm
    const keyOf = (spec) => effectComboKey(spec.shader, spec.combos || {})
    const primaryKey = keyOf(mm)
    // 本帧要用到的全部规格先查缓存：任一还在编译就先让通用程序画这一帧
    // （与旧行为一致：首帧异步编译，下一帧起走材质）。
    for (let i = 0; i < (meshSpecs ? meshSpecs.length : 1); i++) {
      const spec = specOf(i)
      if (!spec || !spec.shader) continue
      const k = keyOf(spec)
      const cached = meshMatProgCache.get(k)
      if (cached === undefined) {
        meshMatProgCache.set(k, null)
        getEffectProgram(spec.shader, spec.combos || {}, spec.textures || {})
          .then((e) => meshMatProgCache.set(k, e))
          .catch((e) => {
            diag('模型材质 shader ' + spec.shader + ': 编译失败（' + String((e && e.message) || e).split('\n')[0].slice(0, 140) + '），改用通用网格程序画')
          })
        return false
      }
      if (!cached) return false
      if (MESH_MAT_UNSUPPORTED_ATTRS.some((n) => gl.getAttribLocation(cached.prog, n) >= 0)) return false
    }
    const entry = meshMatProgCache.get(primaryKey)
    if (!entry) return false
    // `_rt_Reflection` 是本帧的反射渲染目标：第一次遇到需要它的层时先把反射画出来
    // （同帧只画一次；本函数随后就把 RT 当纹理采样）。层列表由 renderScene 每帧填。
    const needsReflection = mm.needsReflection || (meshSpecs ? meshSpecs.some((sp) => sp && sp.needsReflection) : false)
    if (needsReflection && reflectionStamp !== ffbStamp && frameLayers.length) {
      reflectionStamp = ffbStamp
      renderReflectionPass(frameLayers, cam, viewProj, width, height, time)
    }
    const list = meshProvider.resolveMeshes(mdl)
    if (!list || !list.length) return false
    // 程序要的顶点属性必须**每个子网格都有数据**（法线/切线，见 meshMatAttrUnavailable）：
    // 缺一条就整层回落通用网格程序，不在半路画出「一部分网格有光照、一部分全黑」。
    for (let i = 0; i < list.length; i++) {
      const info = meshProvider.resolveMesh(list[i])
      const spec = specOf(i)
      const ent = spec && spec.shader ? meshMatProgCache.get(keyOf(spec)) : null
      if (info && ent && meshMatAttrUnavailable(ent.prog, info)) return false
    }
    // [we-scene patch 2026-10-03] **深度：帧内不再每层清，交给深度测试做层间遮挡**（F40）。
    //
    // 此前每画一个模型层就 `clear(DEPTH_BUFFER_BIT)` —— 于是**后画的层无条件覆盖先画的层**：
    // fantasticcar 的地板（层序在车之后）整片盖住车身，用户看到的正是「底板穿透了上层车模型」
    // （网格线还印在车漆上）。深度测试本来就该负责这件事，而帧首已经统一清过一次
    // （见 renderScene 的「深度缓冲也一起清」）。
    //
    // 唯一的例外是**天空盒**：它的几何把整台相机包在里面，「近侧壳」比场景里任何东西都近，
    // 写进深度后会把后面所有模型全拒掉（实测 ricepod mean 35 → 13）。天空盒本来就是背景，
    // 按「不写深度」画（standard 做法）——它被 drawLayers 排在最前，先画不会盖任何东西。
    // 天空盒兜底：材质没声明 depthtest/depthwrite 时（ricepod 的 skybox.json 声明了，
    // 但工件里存在不声明的），天空盒一律不写深度 —— 它包着相机，写深度会把全场拒掉。
    const isSkybox = !!layer.isSkybox
    // [we-scene patch 2026-10-08] 2D 场景里的**真 3D 网格**层（材质显式声明 depthtest:"enabled"，
    // 宿主标成 layer.depthMesh）也要深度测试：理由见 drawPuppetDirect 的 keepZ 注释。
    // 判据是「显式 enabled」而不是 F40 的 `!== "disabled"` —— 2D 场景里未声明深度的层很多，
    // 放宽会让它们按无意义的建模残留 z 重排层间遮挡。天空盒照旧排除。
    const useDepth = !!(cam && cam.perspective) || (!!layer.depthMesh && !isSkybox)
    let curProgKey = null
    let curEntry = null
    const bindForSpec = (spec, ent) => {
      if (curProgKey === keyOf(spec)) return
      curProgKey = keyOf(spec)
      curEntry = ent
      gl.useProgram(ent.prog)
    // [we-scene patch 2026-10-03] **矩阵必须转置上传**（F22）。
    //
    // WE 的 shader 是 HLSL 行向量语义（`mul(vec4(p,1), M)`），hlsl2glsl 把每个调用
    // 改写成 `transpose(M) * v` —— 所以喂进去的矩阵得是 GL 列主元阵的**转置**，
    // 否则平移项落在最后一行（被当成 0）→ 几何错位/退化。这条路此前没转置：
    // fantasticcar 的穹顶/车漆/网格全画在错误的位置与大小（实测车占满屏幕上半、
    // 地平线跑到屏幕中间），而**单帧无害**的假象让它一直在「着色」方向被排查。
    // 同一约定在既有代码里有两处先例：效果 pass 的 `passMVP`（`mat4Transpose(mat4Ortho…)`）
    // 与 `g_EffectModelViewProjectionMatrix`（`mat4Transpose(mat4Multiply(viewProj, em))`），
    // 两处都是为了满足 HLSL 行向量约定。bindSystemUniforms 内部只把这几个矩阵
    // 原样 uniformMatrix4fv 上传（不参与别的推导），所以在这里转置是唯一改动点。
      // [we-scene patch 2026-10-03] **逐网格深度状态**（F40）：按材质声明的
      // `depthtest`/`depthwrite`（缺省都开）设置，配合「帧内不再每层清深度」，
      // 层间遮挡由深度测试负责 —— 这才是 WE 的行为；此前每层清一次等于「后画的层
      // 无条件盖住先画的层」（fantasticcar 地板盖车）。
      if (useDepth) {
        let anchored = meshMatCameraAnchored.get(curProgKey)
        if (anchored === undefined) {
          anchored = /gl_Position\s*=[^;]*\+[^;]*g_EyePosition/s.test(ent.vertGlsl || '')
          meshMatCameraAnchored.set(curProgKey, anchored)
          if (anchored) diag('模型材质 shader ' + spec.shader + ': 顶点把几何挂在相机上（gl_Position 含 + g_EyePosition），按背景处理、不参与深度')
        }
        const dTest = spec.depthTest !== false && !anchored && !(isSkybox && spec.depthTest === undefined)
        // [we-scene patch 2026-10-03] **混合 pass 不写深度**（F46）。
        //
        // alpha 混合 / 加算的图层里，**alpha≈0 的像素不是遮挡物**：太阳方块的透明边角、
        // 加算光晕的黑底，它们对画面零贡献，但一旦写进深度就会把**后画的图层整片拒掉**。
        // 用户实测的 neon_sunset「太阳外围一个黑方块」就是它 —— 层序 太阳(2)→地形(3)，
        // 太阳方块写深度后，它覆盖区里的地形（远处的山谷/山脊）全被 LEQUAL 拒掉，
        // 露出 clearcolor 黑块；把该层 `depthWrite` 运行时置 false 即恢复（A/B 实测
        // 黑块区黑像素占比 25.8% → 12.3%，剩下的是天光本身）。深度**测试**仍按材质
        // 声明开：先画的近物照样挡得住它，后画的几何也照常按各自的深度叠上去。
        //
        // 为什么连显式 `depthwrite: enabled` 也不认：内置语料里混合 pass 显式写
        // depthwrite 的只有 neon_sunset 这两处（neonsun/neongrid），而作者自己的
        // 官方预览**没有**这个黑块 —— 说明 WE 的这条 flag 在它手里不会凿洞（WE 要么
        // 按距离排序后画它、要么同样忽略混合 pass 的深度写）。其余混合 pass 一律是
        // 显式 disabled 或留空，所以这条规则对别的壁纸是恒等变换。
        const blended = !!spec.blending && spec.blending !== 'normal'
        const dWrite = spec.depthWrite !== false && !blended && !anchored && !isSkybox
        if (dTest) {
          gl.enable(gl.DEPTH_TEST)
          gl.depthFunc(gl.LEQUAL)
        } else {
          gl.disable(gl.DEPTH_TEST)
        }
        gl.depthMask(dWrite)
      }
      bindSystemUniforms(
        ent.uni, layer, time, width, height,
        mat4Transpose(mvp), mat4Transpose(modelM), mat4Transpose(viewProj),
        [], null, cam, null,
      )
      bindConstants(ent.uni, spec.constants || {}, ent.matMeta)
      const blending = spec.blending || 'normal'
      if (blending === 'additive') {
        gl.enable(gl.BLEND)
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE)
      } else if (blending === 'normal') {
        gl.disable(gl.BLEND)
      } else {
        gl.enable(gl.BLEND)
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      }
    }
    // 采样器：槽 0 = 该网格贴图（多子网格各自材质）/ 整层贴图；槽 1+ 取材质声明的
    // 其余贴图（car 的法线贴图就在 g_Texture1 —— 不绑的话采样全黑、N·L=0，整车全黑）。
    // 缺槽一律给白纹理：GLSL 采样未绑定 sampler 会得到 (0,0,0,1)，乘进光照即整片黑。
    const maxSlot = 4
    let drew = false
    for (let i = 0; i < list.length; i++) {
      const info = meshProvider.resolveMesh(list[i])
      if (!info || !info.vertexCount || !info.indexCount) continue
      const spec = specOf(i)
      if (!spec || !spec.shader) continue
      // 反射通道里**跳过镜面自身的网格**（材质采样 `_rt_Reflection` 的那些，如
      // arsenal 的桌面 planks、fantasticcar 的 grid）：它们与镜面共面，
      // 映出来的就是自己 —— 采样即自反馈（丢绘制），即便绕开也只是一层自我涂抹的
      // 污渍。剔掉之后「桌面映出枪与刀」才是作者要的画面（F38）。
      if (reflectionPassActive && spec.needsReflection) continue
      const ent = meshMatProgCache.get(keyOf(spec))
      if (!ent) continue
      bindForSpec(spec, ent)
      const vao = meshMatVao(curProgKey, ent, info)
      if (!vao) continue
      // 每网格贴图优先（多子网格各有材质），其次整层贴图，最后白纹理（无贴图材质）
      const per = layer.meshTextures && layer.meshTextures[i]
      const pickGl = (t) => (t && t.glTex ? t.glTex : t) || null
      gl.bindVertexArray(vao)
      for (let s = 0; s < maxSlot; s++) {
        const u = gl.getUniformLocation(ent.prog, 'g_Texture' + s)
        if (!u) continue
        const decl = spec.textures && spec.textures[s]
        // `"_rt_*"` 的名字由宿主标成 `{rtName}`（见 scene-mount 的 model 分支）：
        // 目前只解析 `_rt_Reflection`（本帧的反射目标，见 renderReflectionPass）。
        // 注意 `{rtName}` **不是纹理对象**，不能走 pickGl（否则 bindTexture 抛
        // TypeError 并被自愈闸门判成「绘制抛错」→ 整层回落通用程序）。
        let tx = null
        let txEntry = null
        if (s === 0) {
          txEntry = per || mm.texture || null
          tx = pickGl(txEntry)
        } else if (decl && typeof decl === 'object' && decl.rtName) {
          tx = decl.rtName === '_rt_Reflection' && reflectionRT && !reflectionPassActive ? reflectionRT.tex : null
        } else {
          txEntry = decl || null
          tx = pickGl(txEntry)
        }
        gl.activeTexture(gl.TEXTURE0 + s)
        gl.bindTexture(gl.TEXTURE_2D, tx || whiteTex)
        // [we-scene patch 2026-10-03] **环绕模式**（F36）：模型的材质贴图按 WE 缺省
        // REPEAT，`.tex flags bit1`（clampUvs）标了才 CLAMP。材质路径此前完全不设，
        // 纹理留着上传时的默认 —— 而**模型材质的 uv 常常是平铺的**（arsenal 桌面
        // uv ∈ [-3.4, 4.7]，8 个瓦片）：CLAMP 采样让整张桌子贴到边缘那一列纹素上
        // （木头纹理糊成条纹），更要命的是**法线贴图**也采到边缘纹素 → 切线空间法线
        // 指向侧向 → `lightDot ≤ 0` → 桌子一点光都不吃（实测 light 项恒 0，
        // 而它的光照图其实是亮的）。效果链那条（槽 1+）早就有这套规则，材质路径漏了。
        // 渲染目标（`{rtName}` / entry.fbo）保持 CLAMP：它按屏幕 UV 采样，回绕只会串图。
        if (txEntry && !txEntry.fbo && txEntry.glTex) {
          const mode = txEntry.clampUvs === true ? gl.CLAMP_TO_EDGE : gl.REPEAT
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, mode)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, mode)
        }
        gl.uniform1i(u, s)
      }
      gl.activeTexture(gl.TEXTURE0)
      gl.drawElements(gl.TRIANGLES, info.indexCount, info.indexU32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, 0)
      drew = true
    }
    gl.bindVertexArray(null)
    if (!drew) {
      mm.failed = true
      diag('模型材质 shader ' + mm.shader + ': 一个网格都没画出来，该层回退通用网格程序')
      return false
    }
    // [we-scene patch 2026-10-03] **收尾必须还原深度状态**（与 mdl.js 内置路径逐字同纪律）：
    // 开着 DEPTH_TEST + 深度写掩码进入后续图层，会把 z=0 的 2D 四边形按模型的深度值
    // 拒掉 —— neon_sunset 因此整屏变黑（实测：F13 开 mean=0、关 mean=143）。
    if (useDepth && !isSkybox) {
      // 与 mdl.js 内置路径逐字一致（depthMask 收尾置 false，不是 true）——
      // 二分实验（只画一帧即回退）曾把整帧救回 143，说明破坏是**逐帧累积**的；
      // 收尾留下的 depthMask 差异是首要嫌疑。
      gl.depthMask(false)
      gl.disable(gl.DEPTH_TEST)
    }
    return drew
  }
  // [we-scene patch] 当前组渲染目标（非 null 时，图层的最终合成写进这个 FBO 而非画布）。
  // 见 renderContainerGroup：带子层的容器要先把子层合成到组 FBO 再整体跑效果。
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
  function puppetModelMatrix(layer, cam) {
    const base = layerModelMatrix(layer, cam)
    // 2D：scale(sx, -sy) 网格 y-up → 场景 y-down。透视场景本身 Y-up，不再翻 Y。
    const sy = cam && cam.perspective ? layer.scale[1] : -layer.scale[1]
    const sz = cam && cam.perspective ? (layer.scale[2] || 1) : 1
    return mat4Scale(base.m, layer.scale[0], sy, sz)
  }

  // 直接绘制到画布。组渲染时改写进组 FBO（见 groupTarget）。
  // [we-scene patch] overrideTex：puppet 层跑完效果链后，网格要采样**效果链输出**
  // 而不是原始贴图（见 renderLayer 里「puppet 的效果链在贴图空间」那段注释）。
  function drawPuppetDirect(layer, cam, viewProj, width, height, time, overrideTex) {
    if (groupTarget) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, groupTarget.fbo.fbo)
      gl.viewport(0, 0, groupTarget.w, groupTarget.h)
    } else {
      bindFinal()
      gl.viewport(0, 0, width, height)
    }
    // [we-scene patch] 链尾 FBO 每帧重建 mip：效果链 FBO 本是 LINEAR 无 mip 的，
    // 而 puppet 贴图在画布上通常被大幅缩小（3264246690 人物贴图 3658×2000 →
    // 屏上 ~840px ≈ 4.4×），无 mip 采样会让细线艺术以满幅对比度显示并带
    // 反锯齿刻线。MIN_FILTER 必须**每帧**在 generateMipmap 之前重设：结尾会把
    // 池化 FBO 还原成 LINEAR（防其他层吃到过期 mip），如果只在首帧设一次
    // trilinear，第 2 帧起就是「生成了 mip 但采样器不用」。
    if (overrideTex) {
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, overrideTex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
      gl.generateMipmap(gl.TEXTURE_2D)
    }
    const layerModel = puppetModelMatrix(layer, cam)
    const mvp = mat4Multiply(viewProj, layerModel)
    // [we-scene patch 2026-10-03] **材质 shader 优先**：带 meshMaterial 的模型层用材质
    // 自己的 GLSL 画（见 drawMeshMaterial）；编译中就先用通用程序画这一帧。
    if (layer.meshMaterial && drawMeshMaterial(layer, cam, viewProj, mvp, layerModel, width, height, time)) {
      currentQuadKey = null
      return
    }
    // [we-scene patch] 真 3D 静态网格（generic4 + LIGHTING，仅 3509243656 的
    // 球体/天空盒）同样受场景环境光：u_color 乘 max(0.001, ambientcolor)。
    // 2D puppet（人物）材质是 puppettexturechannels、不开 LIGHTING，乘子为 1。
    puppetDrawFn(layer, mvp, {
      time,
      overrideTex: overrideTex || null,
      ambient: layerColorAmbient(layer.lightingEnabled, sceneAmbient),
      // [we-scene patch 2026-09-28] 图层模型矩阵（3D 网格光照要它的旋转部分当法线矩阵）
      model: layerModel,
      // [we-scene patch] 顶点 z 只有透视场景该参与投影：2D puppet 的网格 z 是建模残留
      // （3737267090 人物 z∈[111,435]），放过去会按深度被别的层挡住；而透视场景里的
      // 真 3D 网格（三体的天空盒/恒星/地球）必须保留 z，否则球体被压平在相机平面上
      // 退化成一条边（天空盒只剩一条细缝、整屏近黑）。
      //
      // [we-scene patch 2026-10-08] **材质显式声明 depthtest:"enabled" 的层例外**：它们不是
      // 2D 精灵，而是**为 2D 场景准备的真 3D 网格**（宿主解析材质后标 layer.depthMesh，见
      // scene-mount 的 puppet / model 两条装配分支）。这类网格的局部坐标已经按像素量好摆好，
      // z 就是真实的模型厚度、不是建模残留；把 z 压平后深度测试整个不参与，自遮挡退化成
      // 「按三角形顺序画」：导入的 OBJ 会看到头套盖住脸、手臂/黑上衣/鞋被自己朝后的那半边
      // 糊掉（用户报的「渲染出来和原型有差距」就是这个）。天空盒仍然排除（见上面的兜底）。
      keepZ: !!(cam && cam.perspective) || (!!layer.depthMesh && !layer.isSkybox),
      // [we-scene patch 2026-10-05] 世界眼点（场景距离雾按到它的距离算；只有透视场景有意义）
      eye: cam && cam.perspective && cam.eye ? cam.eye : null,
      // [we-scene patch 2026-10-04] 天空盒：帧内深度共享后（F49），它的近侧壳会把
      // 场内所有模型拒掉 —— 交给绘制方按「只测不写」画（与 F40 材质路径同一规则）。
      skybox: !!layer.isSkybox,
      // [we-scene patch 2026-10-04] 逐子网格 blending（F50）：多子网格 3D 模型按
      // 「显式声明不透明的先画、其余后画」排序 —— 树卡片这类 alpha 网格要排在它身后的
      // 楼房之后，透明像素才不会把楼房写没（3477054430「树图层黑色方块」）。
      meshBlending: layer.meshBlending || null,
    })
    // [we-scene patch] 链尾 FBO 由同尺寸的层共享（getFBO 池）：其他层（图片层
    // compositeLayer 1:1 或放大采样）不能吃到这里的 trilinear + 本帧 mip ——
    // 它们的 mip 是过期的，缩小采样会读出残影。画完立刻还原 LINEAR。
    if (overrideTex) {
      gl.bindTexture(gl.TEXTURE_2D, overrideTex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    }
    currentQuadKey = null // MDL 渲染器换过 VAO/buffer，失效 quad 缓存
  }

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
  let backdropTex = null
  function captureBackdrop(width, height) {
    // [we-scene patch] 组渲染目标内回读必须吃组 FBO，不能回退到主画布。
    // 嵌套空 composelayer（3078285611「音频识别跳动」挂在「音乐父级」下）若从
    // 主画布 copyTexImage2D（RGB8 → 采样 a≡1），会把角色衣服等身后像素烘成
    // 不透明底，示波器整块带背景；组 FBO 是 RGBA 且 clear(0,0,0,0)，空区 a=0
    // 才能与 WRITEALPHA=0 的加法合成拼出透明波形。
    if (groupTarget) {
      return groupTarget.fbo.tex
    }
    if (fsrTarget && hdrActive) {
      // 粒子折射和混合着色器会同时写回主场景，用副本避免采样同一附件。
      const { width: w, height: h, fbo } = fsrTarget
      const snapshot = getFBO(w, h, 'fsrBackdrop', 'rgba161616f')
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, snapshot.fbo)
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      return snapshot.tex
    }
    // [we-scene patch] HDR：直接返回 fp16 场景纹理（copyTexImage2D 只吃
    // 画布、且会把 >1 的高光截断到 8bit）。passthrough/REFRACT/效果链回读
    // 在 HDR 下都取这张未色调映射的场。
    if (hdrActive && hdrSceneFbo) {
      return hdrSceneFbo.tex
    }
    // [we-scene patch] MSAA 分支：copyTexImage2D 不能读多重采样缓冲
    // （INVALID_OPERATION），先把当前内容 blit resolve 到一块普通 FBO 再返回其纹理。
    // 语义与下方画布回读完全一致（调用方只关心「当前已绘制内容」这张纹理）。
    // RGBA8 即可：blit 不涉copyTexImage2D 的「目标分量必须在源里存在」限制。
    if (msaaTarget) {
      const fbo = getFBO(width, height, 'msaaBackdrop')
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, msaaTarget.fbo)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbo.fbo)
      gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
      return fbo.tex
    }
    if (backdropTex === null) {
      backdropTex = glReg.texture(gl.createTexture())
      gl.bindTexture(gl.TEXTURE_2D, backdropTex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fsrTarget?.fbo ?? null)
    gl.bindTexture(gl.TEXTURE_2D, backdropTex)
    // copyTexImage2D 一次完成「分配 + 拷贝」，画布尺寸变化自动跟随
    gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB8, 0, 0, width, height, 0)
    if (fsrTarget) gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    return backdropTex
  }

  /**
   * [we-scene patch 2026-10-03] 给「采样身后画面」的绘制取一张**不会与自己打架**的底图（F32）。
   *
   * 为什么需要它：`captureBackdrop` 在 HDR 场景下**故意**返回 fp16 场景纹理本身
   * （passthrough/REFRACT/效果链读它才不会被 8bit 截断），而 shader-blend 这一趟
   * 是先 `bindFinal()`（HDR 下就是同一个 FBO）再采样它 —— **采样目标同时是渲染目标**，
   * WebGL 判为反馈环，`drawArrays` 抛 INVALID_OPERATION（1282）并**丢弃这次绘制**。
   * 症状：razer_bedroom 的 6 个 cbm=11/12 图层（glow2/3/4、NEON、hue-bulb、一条 wave）
   * 全部不出现，诊断里只留两条 `bloom glErr=1282`（错误被 bloom 的 getError 顺带读走）。
   * 修法与 MSAA 分支同款：先把场景纹理 blit 到一块独立 FBO，采样那份拷贝。
   * 池化 FBO 按 `fboStamp` 在本帧末回收，逐帧复用不会累积。
   */
  function backdropForDraw(width, height) {
    const bd = captureBackdrop(width, height)
    if (!(hdrActive && hdrSceneFbo && bd === hdrSceneFbo.tex)) return bd
    const scratch = getFBO(width, height, 'hdrBackdrop')
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, hdrSceneFbo.fbo)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, scratch.fbo)
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
    return scratch.tex
  }

  // [we-scene patch] 内置 Bloom 后期（general.bloom）。「部分壁纸提供 HDR 属性、
  // 切换后无任何效果」的根因：hdr 属性绑在 general.bloom 上（2902406982 /
  // 3287715210 / 3299228616 / 3764725758），而内置 Bloom 此前没有任何消费者。
  // WE 的运行时实现 = localeffects "Bloom"（2822917890）整屏后期：
  // light_map → 1/4 分辨率亮部图 → 双向高斯 → Add 合成回场景。effect.json 的
  // 两个 _rt_buffer 都是 scale:4，这里用 getFBO 同尺寸缓存。
  // 场景纹理用 captureBackdrop 的画布回读（copyTexImage2D，RGB8）：不动主循环
  // 的绘制路径，零风险拿到「本帧最终画面」。light_map 4 抽头只偏移 ±1 全分辨率
  // 纹素，降采样带锯齿是 WE 原样（它的 first pass 也直接吃全分辨率 previous）。
  function applyBloomPost(p, width, height) {
    const sceneTex = captureBackdrop(width, height)
    const bw = Math.max(1, Math.round(width / 4))
    const bh = Math.max(1, Math.round(height / 4))
    // HDR：亮部/模糊缓冲也用 fp16（>1 的能量不被 8bit 截断），bloom 在
    // 色调映射前累加；SDR 仍 RGBA8，行为不变。
    const bufFmt = hdrActive ? 'rgba161616f' : undefined
    const bufA = getFBO(bw, bh, 'bloomA', bufFmt)
    const bufB = getFBO(bw, bh, 'bloomB', bufFmt)
    gl.bindVertexArray(vao)
    uploadQuad('pass', PASS_QUAD)
    gl.activeTexture(gl.TEXTURE0)
    // 1) light_map：全分辨率场景 → 1/4 亮部图
    gl.useProgram(bloomLightProg)
    gl.disable(gl.BLEND)
    gl.bindFramebuffer(gl.FRAMEBUFFER, bufA.fbo)
    gl.viewport(0, 0, bw, bh)
    gl.bindTexture(gl.TEXTURE_2D, sceneTex)
    gl.uniform1i(bloomLightUni.tex, 0)
    gl.uniform2f(bloomLightUni.texel, 1 / width, 1 / height)
    gl.uniform1f(bloomLightUni.damp, p.damp)
    gl.uniform1f(bloomLightUni.alpha, p.alpha)
    gl.uniform1f(bloomLightUni.strength, p.strength)
    gl.uniform1f(bloomLightUni.threshold, p.threshold)
    gl.uniform1i(bloomLightUni.metric, p.metric)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
    // 2) 高斯横/纵各一趟（±iterations 抽头，exp(-|n|*0.1) 权重，Scatter 缩放步长）
    gl.useProgram(bloomBlurProg)
    const blurPass = (src, dst, dirX, dirY) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo)
      gl.viewport(0, 0, dst.width, dst.height)
      gl.bindTexture(gl.TEXTURE_2D, src.tex)
      gl.uniform1i(bloomBlurUni.tex, 0)
      gl.uniform2f(bloomBlurUni.texel, 1 / src.width, 1 / src.height)
      gl.uniform2f(bloomBlurUni.res, src.width, src.height)
      gl.uniform1f(bloomBlurUni.radius, p.radius)
      gl.uniform2f(bloomBlurUni.dir, dirX, dirY)
      gl.uniform1f(bloomBlurUni.alpha, p.alpha)
      gl.uniform1f(bloomBlurUni.strength, p.strength)
      gl.uniform1f(bloomBlurUni.iterations, p.iterations)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
    }
    blurPass(bufA, bufB, 1, 0)
    blurPass(bufB, bufA, 0, 1)
    // 3) apply：Add（ApplyBlending 31）加回场景。ONE/ONE 只加 rgb，alpha +0。
    // HDR：加进 fp16 场景目标（>1 不截断），帧末再 tonemap；SDR 加回画布。
    gl.useProgram(bloomApplyProg)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fsrTarget?.fbo ?? (hdrActive && hdrSceneFbo ? hdrSceneFbo.fbo : null))
    gl.viewport(0, 0, width, height)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    gl.bindTexture(gl.TEXTURE_2D, bufA.tex)
    gl.uniform1i(bloomApplyUni.tex, 0)
    gl.uniformMatrix4fv(bloomApplyUni.mvp, false, IDENT_M4)
    gl.uniform1f(bloomApplyUni.alpha, p.alpha)
    gl.uniform1f(bloomApplyUni.strength, p.strength)
    gl.uniform3f(bloomApplyUni.tint, p.tint[0], p.tint[1], p.tint[2])
    gl.drawArrays(gl.TRIANGLES, 0, 6)
    // 恢复默认混合（后续帧的第一趟 draw 各自会设，这里保守复原）
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    bloomFrameCount++
    if (bloomFrameCount === 1 || bloomFrameCount === 120 || bloomFrameCount === 600) {
      // [we-scene patch 2026-10-03] **HDR 回读必须用 FLOAT/32 位**（F31）。
      // 这里此前写的是 `type = HALF_FLOAT` + `Float32Array` —— 类型与数组位宽不匹配，
      // readPixels 当场抛 INVALID_OPERATION（1282）、像素一个字节都不写，于是：
      //   · 诊断本身成了「可疑渲染异常」（razer_bedroom / shimmering_particles 的
      //     `bloom glErr=1282` 就是它，被记进 DEFAULTPROJECTS-PLAN 的疑似缺陷清单）；
      //   · 读回来恒是 `[0,0,0,0]`，把「HDR 场景的 bloom 强度」这条观测整个废掉。
      // WebGL2 对浮点目标的规定组合是 RGBA + FLOAT + Float32Array（HALF_FLOAT 要配
      // Uint16Array）；RGBA16F 可渲染本身就意味着 EXT_color_buffer_float 在位。
      const px = hdrActive ? new Float32Array(4) : new Uint8Array(4)
      gl.bindFramebuffer(gl.FRAMEBUFFER, bufA.fbo)
      gl.readPixels(bw >> 1, bh >> 1, 1, 1, gl.RGBA, hdrActive ? gl.FLOAT : gl.UNSIGNED_BYTE, px)
      bindFinal()
      diag(`bloom frame ${bloomFrameCount}: center=[${[...px].map((x) => +x.toFixed(3))}] glErr=${gl.getError()} threshold=${p.threshold} strength=${p.strength} metric=${p.metric} hdr=${hdrActive}`)
    }
  }

  // 把画布内容按层矩形的屏幕投影画进层 FBO（passthrough 层的效果链输入）。
  function drawBackdropToFBO(layer, fbo, fboW, fboH, cam, viewProj, width, height) {
    const src = captureBackdrop(width, height)
    const base = layerModelMatrix(layer, cam)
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
  async function captureEmptyComposeAtZOrder(layer, cam, viewProj, width, height, time) {
    if (!compositeEnabled || groupTarget) return
    const names = pendingEmptyCompose.get(layer.id)
    if (!names || names.size === 0) return
    const sw = Math.max(1, Math.round(Math.abs(layer.size[0] * (layer.scale[0] || 1))))
    const sh = Math.max(1, Math.round(Math.abs(layer.size[1] * (layer.scale[1] || 1))))
    if (sw <= 1 && sh <= 1) return
    const fbo = getFBO(sw, sh, 'lc:' + layer.id)
    // [we-scene patch 2026-09-14] 带可见效果链的 copybackground 源（Beam：copybackground
    // + scroll/transform）：光把身后画面抠进 FBO 不够，还要在**这块内容上跑效果链**。
    // 走 renderLayer + groupTarget —— 与主循环里「可见的 passthrough 层」完全同一条
    // 路径（drawBackdropToFBO 回读当前画布 → 效果链 → 合成进 groupTarget）。
    const hasVisibleEffects = (layer.effects || []).some((e) => e.visible)
    if (hasVisibleEffects) {
      const savedTarget = groupTarget
      groupTarget = { fbo, w: sw, h: sh }
      try {
        renderLayer(layer, textures, cam, viewProj, width, height, time)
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
    fboStamp++
    // [we-scene patch] HDR：general.hdr=true 时场景画进 fp16 目标（SDR 路径
    // hdrActive 恒 false，下面所有 bindFinal/captureBackdrop/粒子目标零行为差）。
    // HDR 与 MSAA 不叠加（fp16 多重采样兼容性差，HDR 壁纸一般不开 MSAA）。
    hdrActive = !!(scene.general && (scene.general.hdr === true || (scene.general.hdr && scene.general.hdr.value === true)))
    const fsrFrame = prepareFsrFrame(scene, textures, width, height, roiRectsLocal, frameOptions)
    if (fsrTarget) {
      width = fsrTarget.width
      height = fsrTarget.height
      // Only compensate for the sampling derivatives lost by reducing the
      // scene raster size. Extra sharpening would amplify fine-edge aliasing.
      fsrMipBias = Math.log2(width / outputWidth)
    } else if (hdrActive) {
      ensureHdrTarget(width, height)
      // [we-scene patch] 这里原来是 `msaaTarget = null` —— 只丢引用、不删 FBO/RBO，
      // 在**活着的上下文里**是真泄漏（docs/ENGINE-REVIEW-2026-10.md §3.1）。
      // 走 destroyMsaaTarget()：删对象 + 销账。语料实测 393 个条目里 `"hdr"` 出现 0 次，
      // 该分支目前不可达，但运行期由脚本/属性把 hdr 打开即会踩到，属隐患清理。
      destroyMsaaTarget()
    }
    // [we-scene patch] MSAA：尺寸/档位变化时重建多重采样目标，并把「最终绘制
    // 目标」切到它（aaMode=off 时 bindFinal 就是默认帧缓冲，零行为差）。
    // 必须在 clear 之前绑定 —— 否则清的是画布而画的是 MSAA 缓冲。
    if (fsrFrame) destroyMsaaTarget()
    else if (!hdrActive) ensureMsaaTarget(width, height)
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
    sceneLights = {
      v1: collectSceneLights(scene.layers, cam, 'v1'),
      legacy: collectSceneLights(scene.layers, cam, 'legacy'),
    }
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
    if (fsrTarget) {
      compositeHistory = fsrCompositeHistory(fsrFrame, viewProj, time, fit, !!roiRectsLocal)
      compositeJitter = fsr31Jitter(compositeHistory.sample, width, outputWidth)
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
      if (!(layer.effects || []).some((e) => e.visible)) continue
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
    const fsrPresented = fsrFrame?.layers && renderFsrFrame(fsrFrame, cam, viewProj, width, height, time, fit)
    if (fsrPresented) fsrUsedThisFrame = true
    if (fsrFrame?.layers && !fsrPresented) {
      // 运行时分配或执行失败时，当帧直接按原管线补画，避免空白画布或低分辨率残帧。
      ensureMsaaTarget(width, height)
      bindFinal()
      gl.viewport(0, 0, width, height)
      gl.clearColor(...frameClearColor)
      gl.depthMask(true)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.depthMask(false)
    }
    if (!fsrPresented) for (const layer of drawLayers) {
      if (compositeHistory && layer === fsrFrame.textBoundary) {
        const overlay = hdrActive ? ensureHdrTarget(outputWidth, outputHeight) : null
        fsrUsedThisFrame = presentCompositeFsr(fsrFrame, compositeHistory, viewProj, compositeJitter.offset,
          compositeJitter.phaseCount, cam, outputWidth, outputHeight, overlay?.fbo)
        compositeHistory = null
        fsrTarget = null
        fsrMipBias = 0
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
          await captureEmptyComposeAtZOrder(layer, cam, layerVP, width, height, time)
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
      if (layer.isContainer) {
        // composelayer 的子层已拆成世界坐标独立渲染，容器自身无内容。
        // 但「空容器 + 图层效果」是 WE 音频可视化的标准做法（全库 186 处：
        // 示波器 / Simple_Audio_Bars / audio_ring 都挂在无子层的容器上），
        // 这种容器要按「透明画布」参与效果链，否则波形/音频条整组不可见。
        const hasVisibleEffects = (layer.effects || []).some((e) => e.visible)
        if (!hasVisibleEffects) {
          // 空 composelayer 被当成合成源时：在这一刻回读身后画面，再跳过自身绘制。
          await captureEmptyComposeAtZOrder(layer, cam, layerVP, width, height, time)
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
      if (isLayerOffscreen(layer, cam)) continue
      roiGateLastFrame++
      // [we-scene patch] ROI 图层裁剪（V5 方案 E）：与全部遮挡可见矩形都不相交的层
      // 跳过。与视锥裁剪同一位置（合成源/容器/粒子分支都在它之前各自处理，
      // 本判定只作用于普通图层渲染 —— 与既有裁剪语义一致，不越界）。
      if (roiRectsLocal && isLayerOutsideRoi(layer, cam, roiRectsLocal)) {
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
    if (!hdrActive) resolveMsaa(width, height)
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
      applyBloomPost(bloom, width, height)
    }
    // [we-scene patch] HDR combine/tonemap：把 fp16 场景（含 bloom 的 >1 高光）
    // 映射回 SDR 默认画布。禁混合、全屏覆盖写；[0,1] 恒等，仅高光 rolloff。
    // 必须在 bloom 之后、FXAA 之前（FXAA 吃已色调映射的 SDR 画面）。
    if (compositeHistory) {
      fsrUsedThisFrame = presentCompositeFsr(fsrFrame, compositeHistory, viewProj,
        compositeJitter.offset, compositeJitter.phaseCount, cam, outputWidth, outputHeight)
      fsrTarget = null
      width = outputWidth
      height = outputHeight
    } else if (hdrActive && hdrSceneFbo) {
      gl.useProgram(tonemapProg)
      gl.disable(gl.BLEND)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, width, height)
      gl.bindVertexArray(vao)
      uploadQuad('pass', PASS_QUAD)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, hdrSceneFbo.tex)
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
        if (backdropTex === null) {
          backdropTex = glReg.texture(gl.createTexture())
          gl.bindTexture(gl.TEXTURE_2D, backdropTex)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.bindTexture(gl.TEXTURE_2D, backdropTex)
        gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB8, 0, 0, width, height, 0)
        sceneTex = backdropTex
      } else {
        sceneTex = captureBackdrop(width, height)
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
    pruneUnusedFbos()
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
      const swRaw = Math.max(1, Math.round(Math.abs(src.size[0] * (src.scale[0] || 1))))
      const shRaw = Math.max(1, Math.round(Math.abs(src.size[1] * (src.scale[1] || 1))))
      if (swRaw <= 1 && shRaw <= 1) continue
      // [we-scene patch 3448845950] 源层尺寸必须**钳到 GPU 的 MAX_TEXTURE_SIZE**
      // （见 clampCompositeFboSize 的注释：文本素材层会长到 13136px）。
      // 纹理尺寸上限一帧取一次（老 GPU 上 8192，够用且省 getParameter 开销）。
      if (maxTextureSize <= 0) maxTextureSize = Math.max(1, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 8192)
      const clamped = clampCompositeFboSize(swRaw, shRaw, maxTextureSize)
      const sw = clamped.width
      const sh = clamped.height
      const k = clamped.k
      const fbo = getFBO(sw, sh, 'lc:' + oid)
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fbo)
      gl.viewport(0, 0, sw, sh)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      const srcCam = {
        view: cam.view,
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
      const placed = compositeSourcePlacement(src.size, savedScale, sw, sh, k)
      src.origin = [sw / 2, srcCam.projH - sh / 2, savedOrigin[2]]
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

    const groupFBO = getFBO(gw, gh, 'group')
    gl.bindFramebuffer(gl.FRAMEBUFFER, groupFBO.fbo)
    gl.viewport(0, 0, gw, gh)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)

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
    try {
      for (const child of children) {
        if (child.isPostProcess || child.particle) continue
        // 分组用的 composelayer 自己没有像素，子孙会按世界坐标单独画进同一块 FBO。
        // 把它当空层再跑一遍效果，等于在组图上盖一块空白画布。
        if (child.isContainer && (child.childIds || []).length > 0) continue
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
    const color4 = [
      layer.color[0] * layer.brightness * amb[0],
      layer.color[1] * layer.brightness * amb[1],
      layer.color[2] * layer.brightness * amb[2],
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
      if (isPuppet) drawPuppetDirect(layer, cam, viewProj, width, height, time)
      else {
        compositeLayer(
          // [we-scene patch] LIGHTING 层走直射光变体（color4 里没有 ambient，
          // 由着色器按官方公式把 ambient 与直射项一起算，见 COPY_LIT_FRAG）。
          layer.lightingEnabled ? copyLitProg : copyProg,
          srcTex, color4, layer, cam, viewProj, width, height, false,
          spriteFrameBasis(layer, texObj, time), null, null, texObj && !groupTarget ? fsrMipBias : 0,
        )
      }
      return
    }

    // copy pass → FBO A（乒乓 A/B 必须独立实例）。[issue #23] 尺寸 = 内容 + 2×padding，
    // copy 的 MVP 用 ortho(-P, w+P, -P, h+P) 把内容画进内区（FBO 存储倒置约定不变），
    // padding 区保持 copy 前清好的透明。
    const fboA = getFBO(chainW, chainH, 'ping')
    const fboB = getFBO(chainW, chainH, 'pong')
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
        bindLitUniforms(litBaseLocalToWorld(layerWorldModelMatrix(layer, cam), fboW, fboH), layer)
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
      // 序列帧：只采样当前帧那一格（非序列帧层为整图直通）
      setFrameBasis(baseUni, spriteFrameBasis(layer, texObj, time))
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
    let inTargetSeq = false
    let seqInput = fboA
    const flatPasses = []
    const failedEffects = new Set()
    for (const eff of effects) {
      for (const f of eff.fbos || []) {
        if (!effectFBOs.has(f.name)) {
          const [ew, eh] = effectFboSize(f, fboW, fboH)
          // unique: 每层一份历史缓冲。1444077782 挂了两个 fullscreen motionblur，
          // 同名 `_rt_FullCompoBuffer1` 若走全局缓存会串历史，第二趟读到半块白。
          const tag = f.unique ? layer.id + ':' + f.name : f.name
          // FBO 像素格式（fluidsimulation 需要浮点速度/压力场；缺省 rgba8888）。
          effectFBOs.set(f.name, getFBO(ew, eh, tag, f.format))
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
        progEntry = await getEffectProgram(mp.shader, combos, mergedTex)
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
          if (pc) paintDefault = getPaintDefaultEntry(pc)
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
        const base = layerModelMatrix(layer, cam)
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
      ensureConstAnimRecs(constMerged, constCacheKey, time)
      bindConstants(
        uni,
        animatedConstants(
          scriptedConstants(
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
      drawPuppetDirect(layer, cam, viewProj, width, height, time, curInput.tex)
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
    compositeLayer(compProg, curInput.tex, [1, 1, 1, 1], layer, cam, viewProj, width, height, !!layer.isContainer && !layer.groupTex && !usePassthrough, null, null,
      padPx > 0 ? [chainW / fboW, chainH / fboH] : null)
  }

  return {
    gl,
    async render(...args) {
      try { await renderScene(...args) } finally { fsrTarget = null; fsrMipBias = 0 }
    },
    /**
     * 按实际完成的绘制报告状态，包含关闭时的回退原因。
     * @returns {{mode: 'off'|'fsr31-quality'|'fsr31-balanced'|'fsr31-performance', reason?: string, inputWidth?: number, inputHeight?: number, outputWidth?: number, outputHeight?: number}}
     */
    getUpscalingState: function () {
      return { ...fsrState }
    },
    /** 上下文是否已丢失（或浏览器已判死）。宿主据此决定重挂载；见 onContextLost 的说明。 */
    contextLost: function () {
      return contextLost || (typeof gl.isContextLost === 'function' && gl.isContextLost())
    },
    getFBO,
    getEffectProgram,
    progCache,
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
      // 清 Map 的同时**真的删掉** GL program：原来只 clear Map，程序对象留在上下文里
      // 直到 GC 或上下文回收（docs/ENGINE-REVIEW-2026-10.md §3.1）。
      for (const p of progCache.values()) {
        if (p) {
          gl.deleteProgram(p)
          glReg.release(p)
        }
      }
      progCache.clear()
      includeCache.clear()
      if (shaderSrcCache) shaderSrcCache.clear()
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
    // [we-scene patch] 后处理总开关热切换（false = 效果链直通 + 跳整屏后期层 + 关 Bloom）
    setEffectsEnabled: function (on) {
      effectsEnabled = !!on
    },
    // [we-scene patch] 当前帧的「最终绘制目标」FBO（MSAA 开 = 多重采样 FBO，
    // 关 = null 即默认帧缓冲）。粒子系统自己绑帧缓冲，经这个出口拿同一目标。
    getFrameTarget: function () {
      return frameTarget()
    },
    // [we-scene patch] 「当前已绘制内容」纹理捕获（REFRACT 粒子注入用）。
    // 内部带 MSAA blit 分支；MSAA 关时 = 原 copyTexImage2D 画布回读。
    captureSceneTexture: function (w, h) {
      return captureBackdrop(w, h)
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
    setConstantScriptRuntime: setConstantScriptRuntime,
    /** 已创建的效果常量沙箱收到 applyUserProperties（惰性缓存，挂载时可能还是空的） */
    applyConstUserProperties: function (changed) {
      if (!changed) return
      for (const sb of constScriptCache.values()) {
        if (sb && typeof sb.applyUserProperties === 'function') {
          try { sb.applyUserProperties(changed) } catch { /* 单沙箱失败不拖垮热更 */ }
        }
      }
    },
    /** [we-scene patch] 效果常量脚本的加载统计（调试出口） */
    constantScriptStats: function () {
      return { ...constScriptDiag, cached: constScriptCache.size }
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
      return def && constAnimByDef.get(def) ? constAnimByDef.get(def) : null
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
    async prepareMeshMaterial(shader, combos, textures) {
      if (!shader) return false
      const key = effectComboKey(shader, combos || {})
      if (meshMatProgCache.get(key)) return true
      try {
        const e = await getEffectProgram(shader, combos || {}, textures || {})
        meshMatProgCache.set(key, e)
        return !!e
      } catch (err) {
        meshMatProgCache.set(key, null)
        diag(
          '模型材质 shader ' + shader + ': 预编译失败（' +
            String((err && err.message) || err).split('\n')[0].slice(0, 400) + '）【stack: ' + String((err && err.stack) || '').split('\n').slice(1, 4).join(' | ').slice(0, 300) + '】，该模型回落通用网格程序',
        )
        return false
      }
    },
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
      await Promise.all(specs.map((s) => getEffectProgram(s.shader, s.combos, s.textures).catch(() => {})))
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
      return mat4Multiply(vp, puppetModelMatrix(layer, f.cam))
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
        disposeFsrResources()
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
