// 最小 4x4 矩阵库（列主序，与 WebGL 一致）
export function mat4Identity() {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
}

/**
 * 列主序 4x4 相乘。**全引擎唯一实现**（2026-10 B4 合并，见 mdl-math.js 的同名委托）；
 * `out` 可选，省略则新分配。
 *
 * 合并记录：mdl-math 那份原来是显式四项求和，与这里的 `let s = 0; s += …` 在
 * **零的符号**上不同（实测 1e5 组随机矩阵 244 组位型不一致，全是 `+0` / `-0` ——
 * `0 + (-0)` 会归一成 `+0`）。零的符号不影响比较也不影响渲染像素，但既然合并就只留一处；
 * 合并后 MDL 侧跟随本实现（差异由 scripts/verify-mat.mjs 钉住）。
 */
export function mat4Multiply(a, b, out) {
  const o = out || new Float32Array(16)
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]
      o[c * 4 + r] = s
    }
  }
  return o
}

// 正交投影（世界 y 向下：top=0, bottom=height）
export function mat4Ortho(left, right, top, bottom, near, far) {
  const out = mat4Identity()
  out[0] = 2 / (right - left)
  out[5] = 2 / (bottom - top)
  out[10] = -2 / (far - near)
  out[12] = -(right + left) / (right - left)
  out[13] = -(bottom + top) / (bottom - top)
  out[14] = -(far + near) / (far - near)
  return out
}

export function mat4Translate(m, x, y, z) {
  return mat4Multiply(m, new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]))
}

// [we-scene patch] 4×4 转置（列主序）。
// 用途：WE 的 shader 是 HLSL 行向量语义（`mul(向量, 矩阵)`），hlsl2glsl 统一改写成
// `transpose(M) * 向量`。所以宿主要喂给这类 uniform 的必须是**转置后**的矩阵，
// 让 shader 里那个 transpose 抵消掉。直接喂逆矩阵会让平移项搬错位置
// （xray 实测齐次 w 从 1 变成 -613，开窗被钉死在画面中心）。
export function mat4Transpose(m) {
  const o = new Float32Array(16)
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) o[c * 4 + r] = m[r * 4 + c]
  return o
}

// [we-scene patch] 通用 4×4 求逆（列主序，与本文件其余矩阵一致）。
// 用途：g_EffectTextureProjectionMatrixInverse —— 全库 16 个指针 shader 声明它，
// 用来把归一化指针反投影回图层局部 UV（`mul(vec4(pointer*2-1,0,1), 该矩阵).xyw`
// 再做透视除法）。改动前该 uniform 从未绑定、恒为零矩阵，反投影结果塌成
// vec3(0) 再除零 —— cursorripple / iris_follow_cursor / juguangdeng 全部失效。
// 奇异矩阵返回单位矩阵（而非 NaN 矩阵）：宁可退化成「无反投影」，
// 也不要把 NaN 灌进顶点着色器让整层消失。
export function mat4Invert(m) {
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3]
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7]
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11]
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15]
  const b00 = a00 * a11 - a01 * a10
  const b01 = a00 * a12 - a02 * a10
  const b02 = a00 * a13 - a03 * a10
  const b03 = a01 * a12 - a02 * a11
  const b04 = a01 * a13 - a03 * a11
  const b05 = a02 * a13 - a03 * a12
  const b06 = a20 * a31 - a21 * a30
  const b07 = a20 * a32 - a22 * a30
  const b08 = a20 * a33 - a23 * a30
  const b09 = a21 * a32 - a22 * a31
  const b10 = a21 * a33 - a23 * a31
  const b11 = a22 * a33 - a23 * a32
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06
  if (!det || !Number.isFinite(det)) return mat4Identity()
  const d = 1 / det
  return new Float32Array([
    (a11 * b11 - a12 * b10 + a13 * b09) * d,
    (a02 * b10 - a01 * b11 - a03 * b09) * d,
    (a31 * b05 - a32 * b04 + a33 * b03) * d,
    (a22 * b04 - a21 * b05 - a23 * b03) * d,
    (a12 * b08 - a10 * b11 - a13 * b07) * d,
    (a00 * b11 - a02 * b08 + a03 * b07) * d,
    (a32 * b02 - a30 * b05 - a33 * b01) * d,
    (a20 * b05 - a22 * b02 + a23 * b01) * d,
    (a10 * b10 - a11 * b08 + a13 * b06) * d,
    (a01 * b08 - a00 * b10 - a03 * b06) * d,
    (a30 * b04 - a31 * b02 + a33 * b00) * d,
    (a21 * b02 - a20 * b04 - a23 * b00) * d,
    (a11 * b07 - a10 * b09 - a12 * b06) * d,
    (a00 * b09 - a01 * b07 + a02 * b06) * d,
    (a31 * b01 - a30 * b03 - a32 * b00) * d,
    (a20 * b03 - a21 * b01 + a22 * b00) * d,
  ])
}

export function mat4Scale(m, sx, sy, sz) {
  return mat4Multiply(m, new Float32Array([sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1]))
}

export function mat4RotateZ(m, rad) {
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return mat4Multiply(m, new Float32Array([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]))
}

export function mat4RotateX(m, rad) {
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return mat4Multiply(m, new Float32Array([1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]))
}

export function mat4RotateY(m, rad) {
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return mat4Multiply(m, new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]))
}

// 透视投影（Y-up，OpenGL clip z ∈ [-1,1]）。fovy 是竖向视角，单位度。
export function mat4Perspective(fovyDeg, aspect, near, far) {
  const f = 1 / Math.tan(((fovyDeg * Math.PI) / 180) / 2)
  const out = new Float32Array(16)
  out[0] = f / (aspect || 1)
  out[5] = f
  out[10] = (far + near) / (near - far)
  out[11] = -1
  out[14] = (2 * far * near) / (near - far)
  return out
}

function numField(v, dflt) {
  const r = v && typeof v === 'object' ? v.value : v
  return typeof r === 'number' && Number.isFinite(r) ? r : dflt
}

// 有没有声明 `orthogonalprojection` 决定 2D / 3D：
// **声明了（非空）= 2D 正交场景**（即使写了 fov，那是编辑器残留，必须走正交）；
// **没声明（缺失 / null / 空对象）= 3D 透视场景**，fov 缺省由 buildCamera 落 50。
//
// [we-scene patch 2026-10-03] 判据此前多要求 `fov > 0`，依据是工坊语料里唯一一个
// 「有 fov、无正交投影」的三体（3509243656）。但**官方内置 defaultprojects 的 8 个
// 3D 工程（arsenal/audiophile/demon_core/dna_fragment/fantasticcar/neon_sunset/
// ricepod/techno）都不写 fov**：旧判据把它们当 2D 像素正交，模型层的 MVP 变成
// 像素空间矩阵（实测 arsenal 的 puppets MVP 缩放 0.002 = 世界单位 1 ≈ 0.002px），
// `keepZ=false` ⇒ 整屏黑。语料对照：本机 349 个包里「无正交投影且无 fov」的
// 场景是 **0 个**，「有 fov 无正交」5 个（判据不变），其余 344 个都带正交投影 ——
// 所以去掉 fov 要求对工坊语料是恒等变换，只把这一类场景拉回它本来的语义。
//
// 「没有」= 键缺失 / null / **空对象**。scene.json 里透视场景写的是
// `"orthogonalprojection": null`，装配期另有代码会拿到 general 就顺手补字段
// （GIF 模板的 auto ortho），一旦补出一个 `{}`，这里 `g.orthogonalprojection`
// 就是真值 → 三体被当 2D 像素正交画到画布角落（全黑）。空对象必须按「无投影」算。
export function isPerspectiveScene(scene) {
  const g = scene && scene.general
  if (!g) return false
  const o = g.orthogonalprojection
  if (o && typeof o === 'object') {
    // 只要写过任何一个键（width/height/auto…）就当作者声明了正交投影；空对象按「没声明」算
    if (Object.keys(o).length > 0) return false
  } else if (o) {
    return false
  }
  return true
}

// 透视天空盒必须包住相机。作者常把盒放在原点（3509243656 scale 8×12×8、
// 网格约 ±1 → 世界半边长 8），相机却在 z≈10（盒外）。从外面只能看到 +Z
// 外壁一块球面，星空铺不满、边缘还拉丝。经典做法：平移锁到 eye，只留层旋转。
// 2D / 非天空盒仍用 layer.origin。天空盒不参与点击，hittest 不必跟这条。
export function layerWorldOrigin(layer, cam) {
  if (cam && cam.perspective && layer && layer.isSkybox && cam.eye) return cam.eye
  return layer.origin
}

export function mat4LookAt(eye, center, up) {
  const z = normalize([eye[0] - center[0], eye[1] - center[1], eye[2] - center[2]])
  const x = normalize(cross(up, z))
  const y = cross(z, x)
  const out = new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, 0, 0, 0, 1])
  out[12] = -(x[0] * eye[0] + x[1] * eye[1] + x[2] * eye[2])
  out[13] = -(y[0] * eye[0] + y[1] * eye[1] + y[2] * eye[2])
  out[14] = -(z[0] * eye[0] + z[1] * eye[1] + z[2] * eye[2])
  return out
}

export function mat4TransformPoint(m, x, y, z) {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15]
  return [
    (m[0] * x + m[4] * y + m[8] * z + m[12]) / w,
    (m[1] * x + m[5] * y + m[9] * z + m[13]) / w,
    (m[2] * x + m[6] * y + m[10] * z + m[14]) / w,
  ]
}

// 超宽场景常见的设计比例（3264246690 标题 16:9 / 16:10 / 21:9 / 32:9）。
// 窗口已经是其中某一个时，按设计高度满幅对齐，不要用略偏的像素比再裁一刀顶底。
export const DESIGN_ASPECTS = [
  [16, 9],
  [16, 10],
  [21, 9],
  [32, 9],
]

/**
 * 窗口宽高比若贴上设计比例或场景正交比，返回该比例下的可见窗口；否则 null。
 * 相对误差 2%：能吃掉 DPR 取整（1920×1081），分得清 16:9 和 16:10（差约 10%）。
 */
export function matchDesignAspect(width, height, projW, projH, relTol) {
  const a = width / height
  if (!Number.isFinite(a) || a <= 0 || !(projW > 0) || !(projH > 0)) return null
  const tol = relTol > 0 ? relTol : 0.02
  const design = projW / projH
  if (Math.abs(a - design) <= tol * design) {
    return { viewW: projW, viewH: projH }
  }
  for (const [rw, rh] of DESIGN_ASPECTS) {
    const r = rw / rh
    if (Math.abs(a - r) > tol * r) continue
    const viewH = projH
    const viewW = projH * r
    if (viewW > projW + 1e-6) {
      return { viewW: projW, viewH: projW / r }
    }
    return { viewW, viewH }
  }
  return null
}

/**
 * cover 窥视（顶/底热区滑动）的逐轴门控。
 *
 * 适配只该发生在「内容在那个轴上真的被裁掉」时。1920911984 这类壁纸：投影画布
 * 是竖的（1080×5760），内容却是一根旋转 90° 的横条（世界包围盒 3254×610）——
 * 按画布算 cover 纵向溢出 5000+，热区滑动会把视窗滑出条外（整屏空白）；
 * 按内容包围盒算纵向根本没溢出（610 ≈ 视窗 607）。所以这里吃**内容包围盒**
 * 与 cover 视窗尺寸，返回每个轴是否允许滑动。容差 2%：吃得下 DPR 取整与
 * 旋转包围盒的 ±1px 量化，1920911984 的 610/607.5（+0.4%）判为不溢出。
 * 纯函数，verify-cover-peek 直接跑。
 */
export function coverPeekOverflow(contentW, contentH, viewW, viewH, relTol) {
  const tol = relTol > 0 ? relTol : 0.02
  const overflow = (content, view) =>
    Number.isFinite(content) && Number.isFinite(view) && view > 0 ? content > view * (1 + tol) : true
  return {
    x: overflow(contentW, viewW),
    y: overflow(contentH, viewH),
  }
}

/** cover 视窗的世界尺寸（fit=cover，与 fitWindow 主路径同一公式，给窥视门控用） */
export function coverViewSize(projW, projH, width, height) {
  if (!(projW > 0) || !(projH > 0) || !(width > 0) || !(height > 0)) return null
  const scale = Math.max(width / projW, height / projH)
  return { viewW: width / scale, viewH: height / scale }
}

/**
 * 该层是否真会往画面里画像素 —— cover 窥视门控只认「画面覆盖范围」。
 *
 * 判据不能只看 visible：辅助层的矩形普遍比画面大得多，算进包围盒会让门控
 * 误判「两轴都溢出」，于是鼠标一碰左右热区就把视窗滑出真实画面（露出
 * clearcolor）。3257420414「放大镜」实测就是这个链路：`鼠标事件` 是 7000×3000
 * 的全局调色画布、`映射边缘1`/`映射顶部1` 是 1002×5460 的镜头长条（alpha 挂
 * newproperty13=0、转 28° 后 AABB 2872×4986），把基准从真实画面 2560×1440
 * 撑到 7000×4986，视窗 2560×1440 于是「两轴都溢出」。
 *
 *   - alpha ≤ 0：完全透明，不产生像素；
 *   - 空 composelayer（无子层）：效果画布/`_rt_imageLayerComposite` 捕获源，
 *     层内容本就是空白，尺寸是作者随手拉的画布而不是画面；
 *   - 其余（含带子层的分组容器、纯色层、贴图层、粒子/文字）照常计入。
 *
 * 纯函数，verify-cover-peek 直接跑。
 */
export function layerPaintsContent(l) {
  if (!l || l.visible === false || l.destroyed) return false
  const a = l.alpha != null && typeof l.alpha === 'object' && !Array.isArray(l.alpha) ? l.alpha.value : l.alpha
  if (a != null && Number.isFinite(Number(a)) && Number(a) <= 0) return false
  if (l.isContainer && !l.hasChildren) return false
  return true
}

/**
 * 可见图层的世界包围盒（旋转矩形取 AABB 并集），cover 窥视门控的内容基准。
 * layers 是 parse 产出的层（visible 已折叠父链；origin/scale/angles 为 world 值）。
 * 只统计「会画出来」的层（layerPaintsContent）：不可见 / 透明 / 零尺寸 /
 * 空 composelayer 跳过。
 * 返回 {minX,minY,maxX,maxY}；没有任何出像素的层时各分量为 Infinity/-Infinity
 * —— **这不等于「随便滑」**，调用方要按「无内容 → 无溢出」处理。
 */
export function coverContentBounds(layers) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const l of layers || []) {
    if (!layerPaintsContent(l)) continue
    const w = Math.abs((l.size?.[0] ?? 0) * (l.scale?.[0] ?? 1))
    const h = Math.abs((l.size?.[1] ?? 0) * (l.scale?.[1] ?? 1))
    if (!(w > 0) && !(h > 0)) continue
    const az = Number(l.angles?.[2] ?? 0) || 0
    const cos = Math.abs(Math.cos(az))
    const sin = Math.abs(Math.sin(az))
    const ew = w * cos + h * sin
    const eh = w * sin + h * cos
    const cx = Number(l.origin?.[0] ?? 0) || 0
    const cy = Number(l.origin?.[1] ?? 0) || 0
    minX = Math.min(minX, cx - ew / 2)
    maxX = Math.max(maxX, cx + ew / 2)
    minY = Math.min(minY, cy - eh / 2)
    maxY = Math.max(maxY, cy + eh / 2)
  }
  return { minX, minY, maxX, maxY }
}

// 场景默认相机（WE 2D 约定：世界坐标 = 像素，y 向下）
// 注意：2D 正交场景渲染时忽略 scene.json 的 eye/center/up（那是编辑器最后保存的相机状态，运行时不用），使用固定相机
// 根据显示模式计算「可见窗口」：把场景设计尺寸（projW×projH）映射到屏幕（width×height）时，
// 用统一的等比缩放，避免 16:9 内容在 16:10 屏幕上被拉伸。
//   cover():  以较大缩放铺满并裁切溢出（无黑边、不变形，桌面壁纸默认）。
//             窗口已是 16:9/16:10/21:9/32:9（或场景自身比例）时，按设计尺寸对齐，不再裁顶底。
//             默认居中；alignX/alignY∈[0,1] 把窗口滑向被裁的那一侧（竖屏顶/底预览）。
//   contain():以较小缩放完整显示并居中留边（黑边由 clearColor 填充）。
//   stretch()/其他：保持原行为，忽略宽高比铺满（会拉伸变形）。
export function fitWindow(fit, projW, projH, width, height, alignX, alignY) {
  // align 0=顶/左、0.5=居中、1=底/右。缺省 0.5 与旧行为逐字相同。
  // 仅 cover 有溢出可滑；contain/stretch 无裁切，忽略 align。
  const ax = clamp01(alignX)
  const ay = clamp01(alignY)
  if (fit === 'cover') {
    const matched = matchDesignAspect(width, height, projW, projH)
    if (matched) {
      return {
        offX: (projW - matched.viewW) * ax,
        offY: (projH - matched.viewH) * ay,
        viewW: matched.viewW,
        viewH: matched.viewH,
      }
    }
    const scale = Math.max(width / projW, height / projH)
    const viewW = width / scale
    const viewH = height / scale
    return { offX: (projW - viewW) * ax, offY: (projH - viewH) * ay, viewW, viewH }
  }
  if (fit === 'contain') {
    const screenAspect = width / height
    const contentAspect = projW / projH
    if (contentAspect > screenAspect) {
      // 内容更宽：宽对齐、加高窗口以完整显示场景（上下留边）
      const viewW = projW
      const viewH = projW / screenAspect
      return { offX: 0, offY: (projH - viewH) / 2, viewW, viewH }
    }
    // 内容更高：高对齐、加宽窗口以完整显示场景（左右留边）
    const viewH = projH
    const viewW = projH * screenAspect
    return { offY: 0, offX: (projW - viewW) / 2, viewW, viewH }
  }
  // stretch（或未识别模式）：显示整个场景，交给 viewport 拉伸
  return { offX: 0, offY: 0, viewW: projW, viewH: projH }
}

// [we-scene patch 2026-10-12] **contain 的 letterbox 带矩形**（画布像素、屏幕 y 向下）。
// fit=contain 时可视窗口比设计矩形大（fitWindow 的加高/加宽分支），设计矩形
// [0,projW]×[0,projH] 只占画布中间一块；WE 的原生语义是「场景先渲染到设计尺寸的
// 画布、再按 fit 合成进窗口」，所以设计矩形之外**不属于最终画面**、应填 clearColor。
// 但本渲染器是直接画到画布上的，view 之外的内容（例：3264246690 人物网格 y 到 2059、
// 设计高只有 1440）会照常出现在黑边区里 —— 观感就是「人物下半身浮在灰底外、背景层
// 显得太窄」。这里给出「需要盖回 clearColor」的矩形清单，供 renderer.js 的 contain
// 遮罩 pass 使用；矩形是纯函数输出，可直接做门禁断言（scripts/verify-pointer.mjs）。
// 世界→画布：sx=(wx−offX)/viewW*width、sy=(wy−offY)/viewH*height
// （与 mat4Ortho(offX, offX+viewW, offY+viewH, offY) 同口径）。
export function letterboxBands(viewW, viewH, offX, offY, projW, projH, width, height, minPx = 0.5) {
  if (!(viewW > 0) || !(viewH > 0) || !(width > 0) || !(height > 0)) return []
  const x0 = (-offX / viewW) * width
  const x1 = ((projW - offX) / viewW) * width
  const y0 = (-offY / viewH) * height
  const y1 = ((projH - offY) / viewH) * height
  const rects = []
  // GL viewport 原点在左下，屏幕 y 向下 ⇒ 顶部带要换算成 (height - y0)。
  if (y0 > minPx) rects.push([0, height - y0, width, y0])
  if (height - y1 > minPx) rects.push([0, 0, width, height - y1])
  if (x0 > minPx) rects.push([0, 0, x0, height])
  if (width - x1 > minPx) rects.push([x1, 0, width - x1, height])
  return rects
}

export function buildCamera(scene, width, height, fit, alignX, alignY) {
  const general = scene.general
  const cam = scene.camera
  const eyeV = cam && cam.eye ? parseVec(cam.eye) : [0, 0, 0]
  const centerV = cam && cam.center ? parseVec(cam.center) : [0, 0, -1]
  // [we-scene patch] 3509243656（三体）是全库唯一「fov 有、orthogonalprojection 无」
  // 的场景。改动前这里算了 lookAt，投影却永远是像素正交：世界单位 ≈ 1 的星星
  // 被当成 1 个像素画在画布角落，画面只剩黑底。正交场景（带 orthogonalprojection）
  // 仍忽略 eye/center —— 那是编辑器视口，运行时不用。
  if (isPerspectiveScene(scene)) {
    const aspect = height > 0 ? width / height : 16 / 9
    // 运行时相机位姿优先取相机实体（引擎把相机 attach 到它的节点）；
    // 没有相机实体时回落到顶层 scene.camera 的编辑器视口快照。
    const rc = scene.runtimeCamera
    // 场景级相机路径通过 runtimeCamera.up 提供显式滚转。
    const rcUp = rc && Array.isArray(rc.up) && rc.up.length >= 3 ? rc.up : null
    let upV = rcUp ? [Number(rcUp[0]), Number(rcUp[1]), Number(rcUp[2])] : cam && cam.up ? parseVec(cam.up) : [0, 1, 0]
    const fov = rc && rc.fov > 0 ? rc.fov : numField(general.fov, 50)
    const near = Math.max(numField(general.nearz, 0.01), 1e-4)
    const far = Math.max(numField(general.farz, 10000), near + 1)
    let rEye, rCenter
    if (rc) {
      rEye = rc.eye.slice()
      // [we-scene patch 2026-09-28] 脚本直给的看向点（`setCameraTransforms({eye, center})`，
      // 见 scene-mount 的 refreshRuntimeCamera）：有 center 就用它，别再按 angles 推 ——
      // Free Cam 的自由视角没有「角度」这个概念，只有一对 eye/center。
      const ctr = Array.isArray(rc.center) && rc.center.length >= 3 ? rc.center : null
      if (ctr && ctr.every((v) => Number.isFinite(Number(v)))) {
        rCenter = [Number(ctr[0]), Number(ctr[1]), Number(ctr[2])]
      } else {
        // 相机实体 angles 是弧度。按 Rz·Ry·Rx 同时旋转默认朝向和上方向。
        let fwd = [0, 0, -1]
        const angles = rc.angles || []
        const rx = Number(angles[0]) || 0
        const ry = Number(angles[1]) || 0
        const rz = Number(angles[2]) || 0
        if (rx || ry || rz) {
          const rotation = mat4RotateX(mat4RotateY(mat4RotateZ(mat4Identity(), rz), ry), rx)
          fwd = [-rotation[8], -rotation[9], -rotation[10]]
          if (!rcUp) upV = [rotation[4], rotation[5], rotation[6]]
        }
        rCenter = [rEye[0] + fwd[0], rEye[1] + fwd[1], rEye[2] + fwd[2]]
      }
    } else {
      rEye = eyeV
      rCenter = centerV
    }
    const view = mat4LookAt(rEye, rCenter, upV)
    const projection = mat4Perspective(fov, aspect, near, far)
    return {
      view,
      projection,
      eye: rEye,
      center: rCenter,
      projW: aspect,
      projH: 1,
      offX: 0,
      offY: 0,
      viewW: aspect,
      viewH: 1,
      perspective: true,
    }
  }
  const view = mat4Identity()
  const projW = general && general.orthogonalprojection ? general.orthogonalprojection.width || width : width
  const projH = general && general.orthogonalprojection ? general.orthogonalprojection.height || height : height
  // 世界 y 向下：y=0 → NDC +1（屏幕顶）。ortho(left, right, top, bottom)
  const win = fitWindow(fit, projW, projH, width, height, alignX, alignY)
  // [we-scene patch] 脚本 thisScene.setCameraTransforms({zoom}) 叠在 fit 窗口上。
  // zoom=1.01（3151551777 火车震动）= 视口缩小 1%、画面略放大。zoom=1 是无操作，
  // 不改 cover/contain 的既有窗口，也不碰 16:9 设计比例匹配。
  applyCameraZoom(win, cameraZoomOf(scene))
  const projection = mat4Ortho(win.offX, win.offX + win.viewW, win.offY + win.viewH, win.offY, -10000, 10000)
  return { view, projection, eye: eyeV, projW, projH, offX: win.offX, offY: win.offY, viewW: win.viewW, viewH: win.viewH, perspective: false }
}

// [we-scene patch] 相机 zoom 收缩（buildCamera 与 scene-mount 的 ROI 世界逆映射
// 共用的单一真源）：以窗口中心锚定把 viewW/viewH 除以 zoom。曾只在 buildCamera
// 内联 —— ROI 映射用裸 fitWindow，zoom<1 时算出的可见窗偏小、可见区边缘图层
// 被静默误裁（独立评审实测 0.9 → 每侧 107px，超 64px 裁剪余量）。
// zoom=1.01（3151551777 火车震动）= 视口缩小 1%、画面略放大。zoom=1 是无操作：
// 不改 cover/contain 的既有窗口，也不碰 16:9 设计比例匹配。
export function applyCameraZoom(win, zoom) {
  if (Number.isFinite(zoom) && zoom > 0 && Math.abs(zoom - 1) > 1e-6) {
    const cx = win.offX + win.viewW / 2
    const cy = win.offY + win.viewH / 2
    const vw = win.viewW / zoom
    const vh = win.viewH / zoom
    win.offX = cx - vw / 2
    win.offY = cy - vh / 2
    win.viewW = vw
    win.viewH = vh
  }
}

// [we-scene patch] zoom 取值：cameraTransforms.zoom 优先（脚本/动画运行时改写），
// 回落 general.zoom（挂载静态值）。WE 属性可能是 {value} 包装，两种形态都收。
export function cameraZoomOf(scene) {
  const zRaw = scene && scene.cameraTransforms ? scene.cameraTransforms.zoom : (scene && scene.general ? scene.general.zoom : undefined)
  const zVal = zRaw && typeof zRaw === 'object' ? zRaw.value : zRaw
  return Number(zVal)
}

// [we-scene patch] 2D 场景里「perspective 图层」（脚本 thisLayer.perspective=true，
// 全库 4 张 / 16 层：2890473419 整张 3D 卡片、2983846453 云/时钟、3118949804
// 音谱、3206627081 时钟）的透视视图投影。
//
// 语义照 open-wallpaper-engine（WE 重实现）SceneObjectParsers.cpp 的
// global_perspective 相机：相机架在可见窗口中心正前方，z=0 平面上的投影与
// 正交**逐像素重合**（未旋转的透视层与正交层无缝对齐），旋转层才产生 3D 透视形变。
//   distance = (H/2) / tan(fovY/2)
//   fovY = general.perspectiveoverridefov > 0 ? 它 : 2·atan((H/2)/1000)（距离 1000 反推）
// H/W 取 buildCamera 的 fit 窗口（offX/offY/viewW/viewH），cover 裁切与 zoom 因此
// 自动继承 —— 与 C++ 直接吃正交设计尺寸等价（它运行期正交窗随窗口变化）。
// 世界 y 向下，相机 up=(0,-1,0)。near 取 1（透视层 z 可达 +500，距相机仅百余像素）。
export function buildLayerPerspectiveVP(cam, general) {
  if (!cam || cam.perspective) return null
  if (!(cam.viewW > 0) || !(cam.viewH > 0)) return null
  const override = numField(general && general.perspectiveoverridefov, 0)
  let fovY, dist
  if (override > 0) {
    fovY = override
    dist = cam.viewH / 2 / Math.tan(((fovY * Math.PI) / 180) / 2)
  } else {
    dist = 1000
    fovY = (2 * Math.atan(cam.viewH / 2 / dist) * 180) / Math.PI
  }
  const cx = cam.offX + cam.viewW / 2
  const cy = cam.offY + cam.viewH / 2
  const eye = [cx, cy, dist]
  // 视图矩阵：相机轴与世界轴平行，但 y 要翻（渲染世界 y 向下，相机空间 y 向上）。
  // mat4LookAt 是旋转群构造，y 翻与 x 不翻不可兼得（会镜像 x）——直接写：
  //   camera = (xw - cx, -(yw - cy), zw - dist)
  // z=0 的点在相机前方（zc=-dist<0）✓；世界 +x → NDC 右 ✓；世界 +y(下) → NDC 下 ✓。
  const view = new Float32Array([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, -cx, cy, -dist, 1])
  const projection = mat4Perspective(fovY, cam.viewW / cam.viewH, 1, dist + 20000)
  return { viewProj: mat4Multiply(projection, view), eye, fovY, dist }
}

function clamp01(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0.5
  return n < 0 ? 0 : n > 1 ? 1 : n
}

function parseVec(s) {
  return String(s).trim().split(/\s+/).map(Number)
}

function normalize(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1
  return [v[0] / l, v[1] / l, v[2] / l]
}

function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

// 对象视差深度系数。线性 d/2（**仅 legacy 路径**）：
//   |d|=1 时与旧饱和函数 d/(1+|d|) 同为 0.5，depth=0 仍钉住；
//   大 depth 按作者写的比例走（2802243144 文字 pd=25 vs 鸟 pd≈1.75 ≈ 14 倍），
//   不再被饱和压成几乎同一位移。不要给文字层另乘固定倍数。
export function parallaxDepthFactor(d) {
  const n = Number(d)
  return Number.isFinite(n) ? n * 0.5 : 0
}

// ---- 视差双路径（2026-09-19 用户拍板）----
//
// Mirage 公式（SceneUniformBinder.cpp:260-292）在 3233141951 上对齐人物/挂饰/
// 粒子，但静态项 (anchor−center)×depth×amount 对全库其它壁纸过大
// （pd 大 / origin 离中心远 → 上千像素），会把已校准的「几十像素浮动」观感打烂。
// 因此：
//   · legacy（默认，全库）= 旧近似：offset = (d/2) × parOff，parOff 经 60px 封顶；
//   · mirage（白名单壁纸）= 引擎原式：含节点静态项、深度直接乘、无 d/2、无封顶
//     （节点 = 沿父链最上层未被 disablepropagation 截断的祖先，见 parse.js）。
// renderer / hittest / 粒子宿主一律走 layerParallaxOffset，改一边必改三边。

/** 走 Mirage 公式的壁纸 ID（其余默认 legacy）。opts.parallaxFormula 可强制覆盖。 */
export const MIRAGE_PARALLAX_WALLPAPERS = Object.freeze(['3233141951'])

/**
 * 解析视差公式路径。
 * @param {{ parallaxFormula?: string, workshopId?: string|number }|null|undefined} opts
 * @returns {'legacy'|'mirage'}
 */
export function resolveParallaxFormula(opts) {
  const explicit = opts && opts.parallaxFormula
  if (explicit === 'mirage' || explicit === 'legacy') return explicit
  const id = opts && opts.workshopId != null ? String(opts.workshopId) : ''
  if (id && MIRAGE_PARALLAX_WALLPAPERS.includes(id)) return 'mirage'
  return 'legacy'
}

/**
 * Legacy 路径：offset = (d/2) × (ctx.lx, ctx.ly)。
 * ctx.lx/ly 已是帧级封顶+取负后的 parOff（见 renderer renderScene）。
 */
export function legacyParallaxOffset(layer, ctx) {
  if (!ctx || !ctx.active || !layer.parallaxDepth) return [0, 0]
  const lx = ctx.lx || 0
  const ly = ctx.ly || 0
  if (lx === 0 && ly === 0) return [0, 0]
  const fx = parallaxDepthFactor(layer.parallaxDepth[0])
  const fy = parallaxDepthFactor(layer.parallaxDepth[1])
  return [fx * lx, fy * ly]
}

/**
 * Mirage 路径（= 引擎原式，2026-09-19 用 Mirage 自渲染帧逐像素定案）：
 *
 *   offset = (anchor − camPos + mouse) ⊗ depth × amount      （在 **y-up 节点空间**）
 *   anchor = 视差节点的世界位置（见 parse.js：沿父链最上层未被 disablepropagation
 *            截断的祖先 = 「组视差带着整棵子树刚性平移」）
 *   depth  = **该节点自己声明的** parallaxDepth（子层自己写的不参与）
 *   mouse  = ((0.5 − px)·orthoW, (py − 0.5)·orthoH) × mouseinfluence
 *   camPos = 正交主相机节点 = (orthoW/2, orthoH/2) = 场景中心
 *
 * 无 d/2、无 60px 封顶 —— 与 legacy 的差别就在这里。
 *
 * ---- 为什么是这一版（三轮翻烧饼的收尾证据）----
 *
 * 前两轮的错法都记在 CASEBOOK「视差公式」章里：
 *   ① 只留 mouse 项（当前 HEAD 之前的状态）：指针居中时 offset 恒 0，各层停在
 *      **作者构图位**，但那不是引擎画出来的位置；
 *   ② 加了静态项却把 **y 符号写反**（`oy = (origin.y−camY)·d·amount` 直接加到
 *      y-down 世界的 cy 上）：等价于引擎式的**反向**平移，于是所有在场景中心
 *      下方的层（刀/烟/面具01/挂饰）被**上移** 97~208px、上方层（发饰）被下移。
 *
 * 定案方式：把 Mirage 自己的 `SceneWallpaper` CLI 出帧（`-C` 预热缓存后
 * `scene-ready ≈13.8s`，60MB 包首跑会撞 30s 加载超时），同一相位取 6 帧中位数
 * 压掉粒子随机性，再让本渲染器在同一相位下逐候选出帧比对 —— 整帧相关
 * **0.900（本版）/ 0.899（同式但用层自己位置）/ 0.723（无静态项）/ 0.528（y 反号）**；
 * 逐特征 60px 窗平均|Δ亮度|（越低越像 Mirage）：
 *
 *   | 特征 | 本版 | 无静态项 | y 反号 |
 *   | --- | --- | --- | --- |
 *   | 补#487（唯一全静态层） | **11.5** | 42.1 | 36.6 |
 *   | 补#45 | **11.0** | 28.6 | 55.7 |
 *   | 眼睛（眼焰锚点） | **13.3** | 21.1 | 42.2 |
 *   | 脸 | **13.1** | 22.2 | 54.8 |
 *   | 刀 | **19.6** | 45.5 | 100.9 |
 *   | 发饰 | **8.6** | 40.5 | 65.7 |
 *   | 挂饰1 | **22.6** | 44.8 | 32.0 |
 *
 * 用户实机原话「Mirage 能正常渲染，感觉是视差算法造成的」与上表一致。
 */
export function mirageParallaxOffset(layer, ctx) {
  if (!ctx || !ctx.active) return [0, 0]
  // 深度取「视差节点自己声明的」；老路径/克隆层没有该字段时回退继承值。
  const depth = layer.parallaxDepthProp || layer.parallaxDepth
  if (!depth) return [0, 0]
  const dx = Number(depth[0])
  const dy = Number(depth[1])
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return [0, 0]
  if (dx === 0 && dy === 0) return [0, 0]
  const anchor = layer.parallaxAnchor
    || (layer.origin ? [layer.origin[0], layer.origin[1]] : null)
  if (!anchor) return [0, 0]
  const ax = Number(ctx.amount) || 0
  const cx = Number(ctx.cx) || 0
  const cy = Number(ctx.cy) || 0
  const ox = (anchor[0] - cx + (Number(ctx.mx) || 0)) * dx * ax
  // 引擎在 y-up 节点空间平移；本渲染器世界 y 向下（cy = projH − origin.y），
  // 所以回传时取负 —— 漏掉这个负号就是上面 ② 的错法。
  const oyUp = (anchor[1] - cy + (Number(ctx.my) || 0)) * dy * ax
  return [ox, -oyUp]
}

/** 单一真源分发：按 ctx.mode 选 legacy / mirage。 */
export function layerParallaxOffset(layer, ctx) {
  if (!ctx || !ctx.active) return [0, 0]
  return ctx.mode === 'mirage' ? mirageParallaxOffset(layer, ctx) : legacyParallaxOffset(layer, ctx)
}
