// [we-scene patch] 粒子：CPU 模拟 + 实例化 quad（非 gl.POINTS：PointSize 上限、
// 需旋转、尺寸须随场景缩放）。局部空间模拟 → 图层变换到世界像素（y 向下）。
import { TAU, rand, randExp, parseVec, parseRandomVec, parseDist, num, audioGate, hash3, vnoise3, fbm3, noiseVec3 } from './particle-util.js'
import { buildParticleProgram, releaseParticleProgram, buildRopeTrailProgram, releaseRopeTrailProgram } from './particle-shaders.js'
import { audioResponse } from './audio.js'
import { MAX_SEQUENCE_MUL } from '../pkg/limits.js'

// [we-scene patch] 粒子质量倍率（性能设置面板「粒子」档）：同时缩 maxcount 上限
// 与发射率，语义与 instanceoverride 的 count 倍率一致（见 _applyOverride 注释）。
// 装配层（scene-mount）在档位切换时调 setter 并触发各系统 _applyOverride 重建池。
// 「关」档不经过这里：装配层直接跳过推进与渲染（零 CPU 模拟）。
let particleQualityScale = 1
export function setParticleQualityScale(s) {
  const n = Number(s)
  particleQualityScale = Number.isFinite(n) && n >= 0 ? n : 1
}
export function getParticleQualityScale() {
  return particleQualityScale
}

// [we-scene patch 3509806978] CPU 模拟的粒子密度上限（按质量档分级）。
// 背景：instanceoverride.count 是 WE 的「粒子数量倍率」。参考实现（linux-wallpaper
// engine 的 CParticle：rate = emitter.rate × override.rate，与 count 无关；
// Mirage：emit_speed = emitSpeed × 音频响应）里 **count 只放大池容量，从不乘进
// 发射率**——因为 count=5000 这类值若乘进 rate 会瞬间灌满整池（25/s × 5000 =
// 125000/s）。
// 本仓为支持 count<1 的「调稀」语义（Rain_secondary count=0.13 需要降密度），让
// rate 乘了 countMul——这在 count<1 时正确，但 count>1 的线性放大是密度/性能错误：
// 全库 83 个 count override 真实最大值只有 5（雨/火花），唯一离群是 3509806978
// 细节雪的 count=5000，把 360 池灌到 20000、每帧 CPU 算 fbm 湍流，稳态 2fps。
// 故对 count>1 的**发射率放大**按质量档封顶（count<1 的线性缩放原样保留）；
// 池容量另设硬上限（MAX_POOL_BY_QUALITY），只作用于「作者显式写了 count override」
// 的系统——无 override 的系统保留 20000 上限（Candles_1 maxcount=25000/rate=15000
// 是作者有意的高密度，不替它做决定）。
const MAX_POOL_BY_QUALITY = { low: 3000, medium: 6000, high: 12000 }
// rate 的 count 放大封顶（>1 时）。5 = 全库真实最大倍率（雨），雪异常值压到同档
const COUNT_RATE_MUL_CAP = { low: 3, medium: 5, high: 8 }
let particleDensityTier = 'high'
export function setParticleDensityTier(tier) {
  particleDensityTier = MAX_POOL_BY_QUALITY[tier] ? tier : 'high'
}
export function getParticleDensityTier() {
  return particleDensityTier
}

// 噪声倍频随密度档下降。high（默认）原样返回作者写的 oct，画面与改前逐位相同。
// medium 最多 2、low 固定 1：湍流一次调用是 3 个 fbm × oct 个倍频 × 8 个角点，
// 这是重粒子场景里 hash3 占一半 CPU 的来源。质量档此前只缩池子和发射率，
// 活粒子数经常碰不到池上限，中间档几乎不省 CPU。
export function noiseOctaves(authored) {
  const n = Math.max(1, authored | 0)
  if (particleDensityTier === 'low') return 1
  if (particleDensityTier === 'medium') return Math.min(n, 2)
  return n
}

// 「维持池满」型发射器（rate 与 instantaneous 都缺省）的补充上限。这类发射器
// 的总量由 maxcount 决定，而 maxcount 常是作者的预算上限而非期望值（见 _step）。
const PARTICLE_FILL_CAP = 2048
// 同时挂在一个系统上的事件绑定发射器上限（eventspawn 的 rate/fill 型）。
// 官方每个父粒子一个子系统实例，这里共用一个池，故设个上限防病态数据爆炸。
const EVENT_BOUND_CAP = 256
// 未消费的爆发点上限（事件子级不可见时不推进，队列会一直攒）
const EVENT_BURST_QUEUE_CAP = 64

// [we-scene patch] 绘制目标/场景捕获注入（MSAA 支持）。粒子 render() 历史上
// 不绑帧缓冲，靠「上一个合成调用残留的绑定」画到画布 —— MSAA 开启后最终目标
// 变成多重采样 FBO，必须显式绑定；REFRACT 的 copyTexImage2D 也不能读多重采样
// 缓冲，改由 renderer 的 captureBackdrop（内部带 MSAA blit 分支）代抓。
// 两个 provider 都由装配层注入；未注入时（离线 verifier 等）保持原行为。
let particleFrameTargetProvider = null
export function setParticleFrameTargetProvider(fn) {
  particleFrameTargetProvider = typeof fn === 'function' ? fn : null
}
let particleSceneCaptureFn = null
export function setParticleSceneCapture(fn) {
  particleSceneCaptureFn = typeof fn === 'function' ? fn : null
}
function bindParticleFrameTarget(gl) {
  const t = particleFrameTargetProvider ? particleFrameTargetProvider() : null
  gl.bindFramebuffer(gl.FRAMEBUFFER, t || null)
}

/** genericparticle 的 REFRACT combo：槽 0 常常是空白白图，形状在法线槽。 */
export function particlePassRefract(mat) {
  const c = mat && mat.passes && mat.passes[0] && mat.passes[0].combos
  return !!(c && Number(c.REFRACT) === 1)
}

// ---- 粒子材质 shader（F44）用的小工具 ----

const IDENTITY4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])

/** 列主元 16 float 矩阵转置（HLSL 行向量约定要转置上传，见 F22） */
function mat4Transpose(m) {
  if (!m || m.length < 16) return IDENTITY4
  return new Float32Array([
    m[0], m[4], m[8], m[12],
    m[1], m[5], m[9], m[13],
    m[2], m[6], m[10], m[14],
    m[3], m[7], m[11], m[15],
  ])
}

/**
 * 材质常量 → uniform（material 名经 shader 注释里的 `{"material":"名"}` 映射）。
 *
 * 与效果链（renderer.js 的 bindConstants）同语义：先按材质名设作者给的值
 * （含宿主注入的 `{user}` 包装，如 `color1 ← schemecolor`），再给未提供的常量补
 * 注释里声明的 default —— 否则作者没写的槽停在 GL 默认的 0，颜色直接变黑。
 */
function bindParticleMaterialConstants(gl, entry, constants) {
  const meta = (entry && entry.matMeta) || {}
  const uni = (entry && entry.uni) || null
  if (!uni) return
  const lower = new Map()
  for (const [k, v] of Object.entries(meta)) lower.set(k.toLowerCase(), v)
  const setOne = (name, value) => {
    const u = uni.get(name)
    if (!u || u.loc === null || u.loc === undefined) return false
    const raw = value && typeof value === 'object' && 'value' in value ? value.value : value
    const arr = String(raw == null ? '' : raw)
      .trim()
      .split(/\s+/)
      .map(Number)
    if (!arr.length || arr.some((x) => !Number.isFinite(x))) return false
    switch (u.type) {
      case 'float': gl.uniform1f(u.loc, arr[0]); break
      case 'int':
      case 'bool': gl.uniform1i(u.loc, Math.round(arr[0])); break
      case 'vec2': gl.uniform2f(u.loc, arr[0], arr[1]); break
      case 'vec3': gl.uniform3f(u.loc, arr[0], arr[1], arr[2]); break
      case 'vec4': gl.uniform4f(u.loc, arr[0], arr[1], arr[2], arr[3]); break
      default: return false
    }
    return true
  }
  const provided = new Set()
  for (const [key, value] of Object.entries(constants || {})) {
    const m = meta[key] || lower.get(String(key).toLowerCase())
    if (!m) continue
    if (setOne(m.uniform, value)) provided.add(String(key).toLowerCase())
  }
  for (const [matKey, m] of Object.entries(meta)) {
    if (provided.has(matKey.toLowerCase())) continue
    if (m.default !== undefined) setOne(m.uniform, m.default)
  }
}

/**
 * 贴图是否是 REFRACT 用的空白白占位（每像素 rgb≈255 且 a≈255）。
 * 2464842912 Raindrops Splatter Small 的 `particles 256x1280 blank` 就是这种：
 * 按普通精灵画会铺满不透明白方块。
 */
export function rgbaIsBlankWhite(rgba) {
  if (!rgba || rgba.length < 16) return false
  const n = rgba.length / 4
  const step = Math.max(1, (n / 64) | 0)
  let seen = 0
  for (let i = 0; i < n; i += step) {
    const o = i * 4
    if (rgba[o] < 250 || rgba[o + 1] < 250 || rgba[o + 2] < 250 || rgba[o + 3] < 250) return false
    seen++
  }
  return seen > 0
}

/**
 * Sprite Trail 的沿向倍率 —— 官方 `ComputeParticleTrailTangents`：
 *     up = v̂ × clamp(|v| × g_RenderVar0.x[Length], g_RenderVar0.z, g_RenderVar0.y[MaxLength])
 * 而 `g_RenderVar0.z` 是 **segment UV 时间偏移（恒 0）**，不是 minlength：
 * Mirage 的 `ParticleRender` 结构里只有 length / maxlength / subdivision / segments，
 * **没有 minlength 字段**（作者写进 JSON 的 `minlength` 官方直接忽略）。
 * 旧实现把它当下限夹紧 → 3801012392 两条雨丝速度低时会比官方长。
 * 故这里只夹 [0, maxLength]；Max Length 缺省 0 = 不设上限（保持既有约定）。
 */
export function spriteTrailLengthFactor(speed, length, minLength, maxLength) {
  let f = Math.abs(Number(speed) || 0) * (Number(length) || 0)
  const mx = Number(maxLength) || 0
  if (mx > 0) f = Math.min(mx, f)
  return f
}

/**
 * 发射器时序（语料 360 张：duration>0 5 张、delay 1 张、flags&4 周期发射 1 张 3584071721）。
 * - delay：开始发射前等待的秒数；
 * - duration：从开始发射起只发这么多秒，0 / 缺省 = 一直发；
 * - flags & 4 = 周期发射：发 [min,max]periodicduration 秒、停 [min,max]periodicdelay 秒，循环；
 *   maxtoemitperperiod > 0 时每个周期最多发这么多颗。
 * 时刻 t 是系统仿真时间（含 starttime 预热）。
 */
export function compileEmitterTiming(e) {
  const n = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
  const periodic = (n(e.flags, 0) & 4) !== 0
  return {
    delay: Math.max(0, n(e.delay, 0)),
    duration: Math.max(0, n(e.duration, 0)),
    periodic: periodic
      ? {
          durMin: Math.max(0, n(e.minperiodicduration, 0)),
          durMax: Math.max(0, n(e.maxperiodicduration, n(e.minperiodicduration, 0))),
          gapMin: Math.max(0, n(e.minperiodicdelay, 0)),
          gapMax: Math.max(0, n(e.maxperiodicdelay, n(e.minperiodicdelay, 0))),
          max: Math.max(0, Math.floor(n(e.maxtoemitperperiod, 0))),
          state: null,
        }
      : null,
  }
}

/**
 * 发射器在时刻 t 是否处于发射窗口。周期状态挂在 timing.periodic.state 上（随 t 单调推进）。
 * 返回 0 = 不发；Infinity = 不限量；正数 = 本周期还能发的颗数。
 */
export function emitterBudget(timing, t, rnd = Math.random) {
  if (!timing) return Infinity
  if (t < timing.delay) return 0
  if (timing.duration > 0 && t >= timing.delay + timing.duration) return 0
  const P = timing.periodic
  if (!P) return Infinity
  const pick = (a, b) => (b > a ? a + rnd() * (b - a) : a)
  let s = P.state
  if (!s) s = P.state = { start: timing.delay, len: pick(P.durMin, P.durMax), gap: pick(P.gapMin, P.gapMax), emitted: 0 }
  if (!(s.len + s.gap > 0)) return P.max > 0 ? Math.max(0, P.max - s.emitted) : Infinity
  for (let guard = 0; t >= s.start + s.len + s.gap && guard < 10000; guard++) {
    s.start += s.len + s.gap
    s.len = pick(P.durMin, P.durMax)
    s.gap = pick(P.gapMin, P.gapMax)
    s.emitted = 0
  }
  if (t < s.start || t >= s.start + s.len) return 0
  return P.max > 0 ? Math.max(0, P.max - s.emitted) : Infinity
}

/** 记账：本周期已发 n 颗（只对限量的周期发射器有意义） */
export function emitterSpent(timing, n) {
  const s = timing && timing.periodic && timing.periodic.state
  if (s) s.emitted += n
}

/** 贴图 +Y 对齐速度（投影空间）。零速度不转。 */
export function spriteTrailRotation(dx, dy) {
  if (!(dx || dy)) return 0
  return Math.atan2(dy, dx) - Math.PI / 2
}

/** 每个活粒子画几份实例：ropetrail 才按历史点数；spritetrail 永远 1。 */
export function particleInstanceSegs(trailCfg, trailSegments) {
  return trailCfg && trailCfg.kind === 'ropetrail' ? Math.max(1, trailSegments || 1) : 1
}

/**
 * Rope Trail 历史采样点数。官方字段是 `segments`（全库 maxlength 从不出现在
 * ropetrail 上）。缺省 8：旧实现误用 subdivision 默认 1 → max(2,1)=2，尾迹只有
 * 两帧，length=0.5 的雨丝（3792881540 Gotas）缩成几个像素点。
 */
export function ropeTrailHistoryCount(cfg) {
  if (!cfg || cfg.kind !== 'ropetrail') return 1
  const segs = Math.round(Number(cfg.segments) || 0)
  if (segs >= 2) return Math.min(32, segs)
  return 8
}

/**
 * Rope Trail 的 Length = 尾迹时长（秒）。文档：加长 Length 还要加 lifetime。
 * 0.2/0.4/0.5 是预设常见值；若当空间长度则亚像素不可见。
 */
export function ropeTrailDuration(cfg) {
  if (!cfg || cfg.kind !== 'ropetrail') return 0
  const L = Number(cfg.length)
  return Number.isFinite(L) && L > 0 ? L : 0.2
}

/**
 * rope 段端点的贴图 v。v=0 是纹理第 0 行（亮端，.tex 无翻行上传）：
 * 新生粒子 v≈0 亮、老年端 v→1 淡出。GPU 写实例与 CPU 参考光栅共用，
 * 改方向两边一起变，verify-particles 的「头亮于尾」判据才覆盖得到。
 */
export function ropeParticleV(p) {
  return p.life > 0 ? p.age / p.life : 0
}

/**
 * Sample subdivided centerline knots `(x, y, v)` along `p.trail` and emit connected
 * left/right mitered ribbon edge pairs `(lx, ly, rx, ry, v)` for seamless strip rendering.
 */
export function forEachRopeTrailStrip(p, trailCfg, trailSegments, trailSampleDt, sizePx, toWorld, emitPair) {
  const tr = p.trail
  if (!tr || !trailCfg) return
  const width = sizePx(p.size)
  if (!(width > 0)) return
  const segs = Math.max(2, trailSegments || 8)
  const shifts = p.trailShifts
  const rawCount = shifts === undefined ? segs : Math.min(segs, 2 + shifts)
  const tFrac = trailSampleDt > 0 ? Math.min(1, Math.max(0, (p.trailClock || 0) / trailSampleDt)) : 0
  const denom = shifts === undefined || shifts >= segs - 1
    ? Math.max(1, segs - 1)
    : Math.max(1e-4, rawCount - 2 + tFrac)
  const pts = []
  for (let j = 0; j < rawCount; j++) {
    const w = toWorld(tr[j * 3], tr[j * 3 + 1])
    const v = Math.min(1, Math.max(0, j === 0 ? 0 : (j - 1 + tFrac) / denom))
    const n = pts.length
    if (n === 0) {
      pts.push(w[0], w[1], v)
    } else if (Math.hypot(w[0] - pts[n - 3], w[1] - pts[n - 2]) >= 0.5) {
      pts.push(w[0], w[1], v)
    } else if (j === rawCount - 1 && n >= 6) {
      pts[n - 1] = v
    }
  }
  const count = (pts.length / 3) | 0
  if (count < 2) return

  const subCfg = Math.max(1, Math.min(16, Math.round(Number(trailCfg.subdivision) || 1)))
  const segCount = count - 1
  const maxSub = subCfg > 1 ? Math.max(1, Math.min(subCfg, Math.floor(128 / segCount))) : 1
  let ux, uy, tx, ty
  if (subCfg > 1 && count > 2) {
    ux = new Float64Array(segCount)
    uy = new Float64Array(segCount)
    tx = new Float64Array(count)
    ty = new Float64Array(count)
    for (let i = 0; i < segCount; i++) {
      const dx = pts[(i + 1) * 3] - pts[i * 3]
      const dy = pts[(i + 1) * 3 + 1] - pts[i * 3 + 1]
      const len = Math.hypot(dx, dy) || 1
      ux[i] = dx / len
      uy[i] = dy / len
    }
    for (let i = 1; i < count - 1; i++) {
      const sx = ux[i - 1] + ux[i]
      const sy = uy[i - 1] + uy[i]
      const sl = Math.hypot(sx, sy)
      if (sl > 1e-4) {
        tx[i] = sx / sl; ty[i] = sy / sl
      } else {
        tx[i] = ux[i]; ty[i] = uy[i]
      }
    }
    const h0x = 2 * ux[0] - tx[1], h0y = 2 * uy[0] - ty[1]
    const h0l = Math.hypot(h0x, h0y)
    tx[0] = h0l > 1e-4 ? h0x / h0l : ux[0]
    ty[0] = h0l > 1e-4 ? h0y / h0l : uy[0]
    const hlx = 2 * ux[segCount - 1] - tx[segCount - 1], hly = 2 * uy[segCount - 1] - ty[segCount - 1]
    const hll = Math.hypot(hlx, hly)
    tx[count - 1] = hll > 1e-4 ? hlx / hll : ux[segCount - 1]
    ty[count - 1] = hll > 1e-4 ? hly / hll : uy[segCount - 1]
  }
  const ptDistLine = (px, py, ax, ay, bx, by) => {
    const lx = bx - ax, ly = by - ay
    const len = Math.hypot(lx, ly)
    return len > 1e-4 ? Math.abs((px - ax) * ly - (py - ay) * lx) / len : 0
  }

  const samples = [pts[0], pts[1], pts[2]]
  for (let i = 0; i < segCount; i++) {
    const oA = i * 3, oB = (i + 1) * 3
    const ax = pts[oA], ay = pts[oA + 1], va = pts[oA + 2]
    const bx = pts[oB], by = pts[oB + 1], vb = pts[oB + 2]
    const segLen = Math.hypot(bx - ax, by - ay)
    if (!(segLen > 1e-4)) continue
    let steps = 1
    let c1x = ax, c1y = ay, c2x = bx, c2y = by
    if (subCfg > 1 && count > 2 && ((samples.length / 3) | 0) < 256) {
      const h = segLen / 3
      c1x = ax + tx[i] * h
      c1y = ay + ty[i] * h
      c2x = bx - tx[i + 1] * h
      c2y = by - ty[i + 1] * h
      const dev = Math.max(ptDistLine(c1x, c1y, ax, ay, bx, by), ptDistLine(c2x, c2y, ax, ay, bx, by))
      const ang = Math.acos(Math.max(-1, Math.min(1, tx[i] * tx[i + 1] + ty[i] * ty[i + 1])))
      const localCap = ang > 0.8 ? subCfg : maxSub
      if (dev >= 0.25 || ang >= 0.08) {
        steps = Math.max(2, Math.min(localCap, Math.ceil(Math.max(segLen / 10, dev / 1.0, ang / 0.1))))
      }
    }
    if (steps === 1) {
      samples.push(bx, by, vb)
    } else {
      for (let s = 1; s <= steps; s++) {
        const u = s / steps
        const iu = 1 - u
        const b0 = iu * iu * iu
        const b1 = 3 * iu * iu * u
        const b2 = 3 * iu * u * u
        const b3 = u * u * u
        const nx = b0 * ax + b1 * c1x + b2 * c2x + b3 * bx
        const ny = b0 * ay + b1 * c1y + b2 * c2y + b3 * by
        const nv = va + (vb - va) * u
        const last = samples.length
        if (Math.hypot(nx - samples[last - 3], ny - samples[last - 2]) > 1e-4) {
          samples.push(nx, ny, nv)
        } else if (s === steps) {
          samples[last - 1] = nv
        }
      }
    }
  }

  const m = (samples.length / 3) | 0
  if (m < 2) return
  const halfW = width * 0.5
  const sux = new Float64Array(m - 1)
  const suy = new Float64Array(m - 1)
  for (let i = 0; i < m - 1; i++) {
    const dx = samples[(i + 1) * 3] - samples[i * 3]
    const dy = samples[(i + 1) * 3 + 1] - samples[i * 3 + 1]
    const l = Math.hypot(dx, dy) || 1
    sux[i] = dx / l
    suy[i] = dy / l
  }
  for (let i = 0; i < m; i++) {
    let tpx, tpy, dotU = 1
    if (i === 0) {
      tpx = sux[0]; tpy = suy[0]
    } else if (i === m - 1) {
      tpx = sux[m - 2]; tpy = suy[m - 2]
    } else {
      const sx = sux[i - 1] + sux[i]
      const sy = suy[i - 1] + suy[i]
      const sl = Math.hypot(sx, sy)
      if (sl > 1e-4) {
        tpx = sx / sl; tpy = sy / sl
        dotU = Math.max(0.75, sux[i] * tpx + suy[i] * tpy)
      } else {
        tpx = sux[i]; tpy = suy[i]
      }
    }
    const nx = -tpy, ny = tpx
    const mw = halfW / dotU
    const px = samples[i * 3], py = samples[i * 3 + 1], pv = samples[i * 3 + 2]
    emitPair(px - nx * mw, py - ny * mw, px + nx * mw, py + ny * mw, pv)
  }
}

/**
 * Geometric tangent-based cubic Bezier quad emitter for `ropetrail` along `p.trail`.
 * Kept alongside `forEachRopeTrailStrip` for fallback / refract path.
 */
export function forEachRopeTrailQuad(p, trailCfg, trailSegments, trailSampleDt, sizePx, toWorld, emit) {
  let prev = null
  forEachRopeTrailStrip(p, trailCfg, trailSegments, trailSampleDt, sizePx, toWorld, (lx, ly, rx, ry, v) => {
    const cx = (lx + rx) * 0.5, cy = (ly + ry) * 0.5, w = Math.hypot(rx - lx, ry - ly)
    if (prev) {
      const dx = cx - prev.cx, dy = cy - prev.cy, len = Math.hypot(dx, dy)
      if (len > 1e-4 && w > 0) emit((prev.cx + cx) * 0.5, (prev.cy + cy) * 0.5, Math.atan2(-dx, dy), w, len / w, prev.v, v)
    }
    prev = { cx, cy, v }
  })
}


class Particle {
  constructor() {
    this.alive = false
    // 位置 / 速度（图层局部空间，像素）
    this.x = this.y = this.z = 0
    this.vx = this.vy = this.vz = 0
    // 振荡类算子需要「未受振荡影响的基准位置」，否则振荡会与运动互相累加发散
    this.bx = this.by = this.bz = 0
    this.age = 0
    this.life = 1
    this.size = 1
    this.baseSize = 1
    this.rot = 0
    this.rotVel = 0
    this.rotX = 0
    this.rotY = 0
    this.rotVelX = 0
    this.rotVelY = 0
    this.r = this.g = this.b = 1
    this.baseR = this.baseG = this.baseB = 1
    this.alpha = 1
    this.baseAlpha = 1
    this.seed = 0
    this.frame = 0
    // 每粒子固化的随机相位：振荡类算子的 min/max 必须在**生成时**取一次，
    // 若每帧重取，随机相位会让粒子每帧跳到不同位置（表现为剧烈抖动）。
    // oscillateposition：三轴各自独立固化（官方每个激活轴一次 Random）
    this.oscPFreq = [0, 0, 0]
    this.oscPAmp = [0, 0, 0]
    this.oscPPhase = [0, 0, 0]
    this.oscAPhase = 0
    this.oscAFreq = 0
    this.oscAAmp = [0, 0]
    this.oscSPhase = 0
    this.oscSFreq = 0
    this.oscSAmp = [0, 0]
    this.turbSpeed = 0
    this.turbPhase = 0
    // ropetrail 才记历史折线；spritetrail 是单精灵转向+拉伸，不记历史
    this.trail = null
    // 距下一次把当前位置推进历史环的剩余时间累加（见 trailSampleDt）
    this.trailClock = 0
    this.trailShifts = 0
    // 发射序号：rope 渲染器按它把存活粒子连成一条绳（pool 槽位顺序 ≠ 发射顺序）
    this.seq = 0
  }
}

const ZERO3 = [0, 0, 0]

export class ParticleSystem {
  constructor(gl, model, override, layer) {
    this.gl = gl
    this.model = model || {}
    this.override = override || {}
    this.layer = layer || null

    // 图层变换：粒子在局部空间模拟，渲染时用它落到世界空间。
    // WE 语义：图层 origin 是发射器世界位置，scale 缩放整个系统（尺寸与速度同步缩放），
    // angles.z 旋转发射方向。忽略它们会让所有粒子堆在世界原点。
    this.syncLayerTransform()
    // 质量倍率与 _applyOverride 里同一处数学保持一致（构造路径无 override 时的初始池）
    this.maxCount = Math.max(1, Math.min(20000, num(this.model.maxcount, 100) * particleQualityScale))
    // 发射累加器改为按发射器各存一份（见 _step），此字段仅保留以防外部引用
    this.simTime = 0
    this.paused = false
    this.texture = null
    this.normalTex = null
    this.material = null
    this.blend = 'translucent'
    this.refract = false
    this.refractAmount = 0.05
    this.normalPacked = false
    this.opacityMul = 1
    this.lifetimeMul = 1
    this.visible = true
    this._ready = false
    this._prog = null
    this._vbuf = null
    this._quadBuf = null
    this._vao = null
    this._data = null
    this._sceneTex = null
    this._nv = [0, 0, 0]
    // [we-scene patch 2026-10-03] 粒子**材质 shader**（F44）：作者在粒子材质里写自己的
    // shader 时（pkg 内 `shaders/<名>.frag|.vert` 成对存在），用它的着色器画粒子，
    // 而不是内置精灵程序 —— WE 就是这么做的，而作者逻辑（例如 shimmering_particles 的
    // 「每颗颜色 = mix(color1, color2, 随机)」）只在那个 shader 里，丢掉它颜色整条不对。
    // 程序由宿主提供（它拿得到 shaderResolver/pkg）；首帧异步编译，未就绪先用内置路径画。
    this.matShader = null
    this._matEntry = undefined // undefined=未请求 / null=失败 / 对象=就绪
    this._matVao = null
    this._matVbuf = null
    this._matData = null
    // [we-scene patch] 序列帧**帧间交叉淡入**：官方在 animationmode==SEQUENCE 且
    // 模型 flags 的 `spritenoframeblending`(bit1=2) 未置位时开启 SPRITESHEETBLEND
    // （SceneCompiler.cpp:4535），frag 里 `mix(frame, nextFrame, frac(lifetime*numFrames))`。
    // 硬切会让快速动画的精灵「跳帧」发顿；全库粒子模型绝大多数没写 flags → 默认开。
    this.frameBlend = (num(model.flags, 0) & 2) === 0
    // 官方 Particle::FlagEnum bit0（wordspace）：粒子在**生成时**一次性变换到世界
    // 坐标，之后模拟与渲染都不再跟随图层原点（Mirage SceneCompiler / ParticleSystem：
    // IsNew 时 world_from_spawn_space 变换位置与速度，几何 base=0）。
    // 1425503532 Pac-Man 的 rope 光束靠它把父粒子的波动冻结成世界里的波形；
    // 缺这一位时整条光束随当前原点刚体平移，波形被抹掉。
    this.worldSpace = (num(model.flags, 0) & 1) !== 0
    // 序列帧（sprite sheet）。优先用贴图 TEXS 段里的**真实帧矩形**；
    // 只有在贴图没有 TEXS 时才退回按 sequencemultiplier 猜 N×N 方格
    // （猜测对横排/竖排的 sheet 是错的，会采样到跨帧的错位图块）。
    // 上界由真实语料标定（344 个包 / 208 个用到该字段，实测 max 500）—— 取 4096 是
    // 8× 余量、真实素材零改动；只约束 frameCount 的算术量级，不改采样语义
    // （frameCount 仍等于 N²，见 pkg/limits.js 的 MAX_SEQUENCE_MUL 说明）。
    this.sequenceMul = Math.max(1, Math.min(MAX_SEQUENCE_MUL, Math.round(num(this.model.sequencemultiplier, 1))))
    this.animationMode = this.model.animationmode || null
    this.texFrames = null // 由 setTexture 填充
    this.frameCount = this.sequenceMul * this.sequenceMul
    // 精灵 quad 的贴图宽高比（setTexture 按实际贴图/单帧尺寸覆盖）
    this.texAspectX = 1
    this.texAspectY = 1
    // 控制点（controlpointattract / mapsequencearoundcontrolpoint 用）
    // 锁鼠标有两种写法：显式 locktopointer:true，以及更常见的 flags bit0
    // （全库 flags=1 共 93 处 / 57 张壁纸，其中只有 10 处同时写了 locktopointer）。
    // 漏读 flags 会让「躲开光标再回去」整条链路停在原点（1425503532 Pac-Man）。
    this.controlPoints = (this.model.controlpoint || []).filter(Boolean).map((cp) => ({
      id: num(cp.id, 0),
      lockToPointer: !!cp.locktopointer || (num(cp.flags, 0) & 1) !== 0,
      offset: parseVec(cp.offset),
      // 世界空间的当前位置（局部空间）
      x: 0,
      y: 0,
      z: 0,
    }))
    this.pointer = null // {x,y} 局部空间鼠标位置
    // eventfollow / static 子级：每帧把本系统 origin 对到父粒子或父系统
    this._followParent = null
    this._followMode = null // 'particle' | 'origin'
    this._followOffset = [0, 0, 0]
    // 事件子发射器（children.type = eventspawn / eventdeath）：本系统的**发射**
    // 完全由父粒子的事件驱动，不再「装配即自播」（见 attachEventParent）。
    this._eventParent = null
    this._eventType = null // 'eventspawn' | 'eventdeath'
    this._eventOffset = null // children.origin：本系统在父局部空间的站位
    this._eventChildren = [] // 反向引用：本系统自己的事件子级
    this._burstQueue = [] // 待爆发点（本系统局部空间），父事件当帧入队、次帧消费
    this._bound = [] // eventspawn 的 rate / 「维持池满」发射器：随父粒子存续
    // 存活计数（O(1) 判池满）：spawn 在池满时环形扫描一次是 O(池容量)，
    // 8500 颗的烟花爆发在池满后每次要扫 12000 槽 × 8500 次 = 100M 次运算，
    // 会在爆发帧卡住主线程。死亡点只此一处（updateParticle）、出生点只此一处。
    this._aliveCount = 0
    this._poolGen = 0 // 池重建代数：绑定项靠它识别「父粒子已随重置作废」
    // rope 渲染器：把存活粒子按发射序连成一条绳（1425503532 的 Pac-Man 光束）
    this.ropeRenderer = null
    this._seq = 0
    this._ropeOrder = []

    this._ov = {}
    this.timeScale = 1
    this._applyOverride()

    // starttime：WE 用它预热模拟，让首帧就有铺满的粒子（雪/雾不会从空屏渐入）
    this.startTime = Math.max(0, Math.min(30, num(this.model.starttime, 0)))
    this._warmed = false

    // 预解析算子/初始化器：每帧遍历 JSON 并做 name 比较在 100k 粒子下开销可观
    this._compile()
  }

  /**
   * 热更：`instanceoverride` 与图层共享同一引用，resolveUserProps 会就地改 `.value`。
   * 挂载时算进 `_ov` 的颜色/倍率不会自动跟上 —— 自定义滑条改完必须再跑一遍。
   */
  reapplyOverride() {
    this._applyOverride()
  }

  /**
   * [we-scene patch] 逐帧写归一化颜色（instanceoverride.colorn 的 {script}，
   * 音频驱动粒子变色）。_ov.color 只在 spawn 时作为新粒子基色（见 _compile 的
   * color 初始化器），逐帧更新只影响之后出生的粒子——这正是 WE 语义（节拍变色
   * 时新粒子换新色、已存在粒子保持出生色）。与 _applyOverride 不同，不重建
   * pool（每帧重建会把全部存活粒子清空）。
   */
  setColorOverride(rgb) {
    const a = Array.isArray(rgb) ? rgb : [rgb?.x || 0, rgb?.y || 0, rgb?.z || 0]
    this._ov.color = [Number(a[0]) || 0, Number(a[1]) || 0, Number(a[2]) || 0]
  }

  /**
   * [we-scene patch] 关键帧动画的逐帧写回：与 _applyOverride（快照应用，重建
   * pool/编译参数）不同，这条只改对应倍率、不动任何重资源 —— 3233141951 龙烟
   * alpha 的 900 帧曲线（帧 608-830 掉到 0.01）每帧都要写一次，走
   * _applyOverride 会把 pool 每帧清空、粒子全灭。全库 4 处 override 动画
   * 目前都是 alpha；热更 reapplyOverride 的快照值最多维持一帧即被动画覆盖。
   */
  setOverrideValue(key, v) {
    const n = Number(v)
    if (!Number.isFinite(n)) return
    if (key === 'alpha') this.opacityMul = n
    else if (key === 'count') this._ov.countMul = n
    else if (key === 'size') this._ov.size = n
    else if (key === 'rate') this.timeScale = n
    else if (key === 'speed') this._ov.speed = n
    else if (key === 'lifetime') this.lifetimeMul = n
    else if (key === 'brightness') this._ov.brightness = n
    else this._ov[key] = n
  }

  _applyOverride() {
    // 重新应用前清掉上次的倍率，避免旧键残留（热更去掉某个 override 字段时）
    this._ov = {}
    this.opacityMul = 1
    this.lifetimeMul = 1
    // 粒子质量倍率（性能档位）：折进 maxcount 与 countMul 两处，与 count override
    // 同数学 —— 上限与发射率同比例缩，稳态密度才真的降（见下方 count 分支注释）。
    this.maxCount = Math.max(1, Math.min(20000, num(this.model.maxcount, 100) * particleQualityScale))
    const ov = this.override || {}
    for (const k of Object.keys(ov)) {
      if (k === 'id') continue
      const raw = ov[k]
      const val = raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw
      if (k === 'count') {
        // count 是 WE 的「粒子数量倍率」。两件事要分开：
        // 1) 池容量（maxCount）：按 base × count × 质量倍率放大，但带 CPU 硬上限。
        //    全库真实 count ∈ [0.05, 5]（83 处 override），3509806978 的 5000 是
        //    唯一离群值。有 count override 的系统按密度档封顶池容量。
        // 2) 发射率倍率（_ov.countMul）：稳态存活 ≈ rate × lifetime，不缩 rate 的话
        //    调小 count 密度不变（见下方 Rain_secondary 实测）。但参考实现
        //    （lwe / Mirage）里 count 从不乘 rate——因为 count>1 线性放大 rate 会把
        //    25/s 的雪炸成 125000/s。故：
        //      • count ≤ 1：rate 线性缩放（调稀语义，Rain_secondary=0.13 需要它）；
        //      • count > 1：rate 放大按密度档封顶（雨 count=5 落在 high 档 8 内，
        //        观感零回归；雪 count=5000 压到 8 → 稳态 ~2800 而非填满 20000）。
        const base = num(this.model.maxcount, 100)
        const mul = Number(val)
        const countMul = Number.isFinite(mul) ? mul : 1
        const poolCap = MAX_POOL_BY_QUALITY[particleDensityTier]
        this.maxCount = Math.max(
          1,
          Math.min(poolCap, Math.round(base * countMul * particleQualityScale)),
        )
        const rateCap = COUNT_RATE_MUL_CAP[particleDensityTier]
        const effective = countMul <= 1 ? countMul : Math.min(countMul, rateCap)
        this._ov.countMul = effective * particleQualityScale
        // 保留未封顶的原始倍率供诊断
        this._ov.countRaw = countMul
      } else if (k === 'alpha') {
        this.opacityMul = Number(val)
        if (!Number.isFinite(this.opacityMul)) this.opacityMul = 1
      } else if (k === 'color' || k === 'colorn') {
        // color 是 0–255，colorn 是 0–1 归一化。此前一律 /255 会把
        // colorn（如 "1 0.968 0.149"）压成近黑，粒子全部消失在暗背景里。
        const v = parseVec(val)
        this._ov.color = k === 'colorn' ? v : [v[0] / 255, v[1] / 255, v[2] / 255]
      } else if (k === 'size') {
        const n = val === null || val === undefined || val === '' ? 1 : Number(val)
        this._ov.size = Number.isFinite(n) ? n : 1
      } else if (k === 'rate') {
        // rate 是**仿真时间缩放（播放速率）**，不是 emitter 发射率倍率（对齐 Mirage
        // ParticleSubSystem::Advance：simulation_time = frame_time·rate）。
        // rate=0.4 → 仿真放慢到 40%：发射率与算子都变慢，但粒子在墙钟时间活得更久，
        // 稳态存活更多、ribbon 更密。当 emitter rateMul 直接缩放发射率会少 1/0.4 倍粒子。
        this.timeScale = Number(val)
        if (!Number.isFinite(this.timeScale)) this.timeScale = 1
      } else if (k === 'speed') {
        const n = val === null || val === undefined || val === '' ? 1 : Number(val)
        this._ov.speed = Number.isFinite(n) ? n : 1
      } else if (k === 'lifetime') {
        const n = val === null || val === undefined || val === '' ? 1 : Number(val)
        this.lifetimeMul = Number.isFinite(n) ? Math.max(0, n) : 1
      } else if (k === 'brightness') {
        const n = val === null || val === undefined || val === '' ? 1 : Number(val)
        this._ov.brightness = Number.isFinite(n) ? n : 1
      } else {
        this._ov[k] = val
      }
    }
    this.pool = []
    for (let i = 0; i < this.maxCount; i++) this.pool.push(new Particle())
    // 池已换成全新的（全死）粒子：存活计数归零，代数 +1 让仍在别处的
    // 绑定项（eventspawn 挂到本系统粒子上的发射器）识别出父粒子已作废。
    this._aliveCount = 0
    this._poolGen = (this._poolGen || 0) + 1
    // 新粒子的 trail 是 null，必须补分配，否则 rope 尾迹整条消失
    // （见 allocTrails 的注释：挂载期的 applyQuality 就会走到这里）。
    this.allocTrails()
  }

  // 把 model 的 JSON 描述编译成扁平参数，避免每帧字符串比较
  _compile() {
    const m = this.model
    this.emitters = (m.emitter || []).map((e) => ({
      kind: e.name === 'boxrandom' ? 'box' : 'sphere',
      origin: parseVec(e.origin),
      directions: parseVec(e.directions, [1, 1, 1]),
      distanceMin: parseDist(e.distancemin),
      distanceMax: parseDist(e.distancemax),
      sign: e.sign ? parseVec(e.sign) : null,
      rate: num(e.rate, 0),
      // rate 与 instantaneous 都缺省 = 「维持池满」的常驻场（尘埃/灰烬/星空）。
      // 全库有 21 个这样的发射器（dust_motes_0 / ember_small / Shooting_Star_01）。
      // 若按 rate=0 处理，这些系统一颗粒子都不会出现（dust motes 整层消失）。
      // 但带 audioprocessingmode 的发射器例外：它的发射量由系统音频驱动，
      // 静音时 WE 的发射量趋近 0（_step 里按 audio.level 门控；无音频输入时恒 0）。
      // 若按「维持池满」处理，会把音频响应的星星填满并叠成一片过曝
      // （2419444134 的 reactive Stars 实测 15% 像素过曝）。故静音时按不发射处理。
      audioDriven: e.audioprocessingmode !== undefined,
      // audioprocessingbounds：发射量随响度平滑门控的区间。
      // 默认 (0.8,1.0) 对齐官方 ObjectParser.cpp 的 emitter 默认（不是操作器的
      // (0,1)）：省略 bounds 的音频发射器（3669623379 光束 light_shafts_0、
      // 3299228616 Star_*）只在强拍发射，用 (0,1) 会退化成几乎常发。
      audioBounds: parseVec(e.audioprocessingbounds, [0.8, 1.0]),
      // 与 shader 的 CreateAudioResponse 同源（mode: 0 关/1 左/2 右/3 双，
      // 频段平均 → smoothstep(bounds) → pow(exponent)）。官方 emitter 默认
      // exponent=2、freqStart=0、freqEnd=1。作者显式给的 frequencystart/end
      // 必须生效——3669623379 光束指定 1..15（剔除底鼓 band0），此前一律用
      // 整体 level，频段配置被静默丢弃。
      audioMode: num(e.audioprocessingmode, 0),
      audioExponent: num(e.audioprocessingexponent, 2),
      audioFreqStart: num(e.audioprocessingfrequencystart, 0),
      audioFreqEnd: num(e.audioprocessingfrequencyend, 1),
      fill: e.rate === undefined && e.instantaneous === undefined && e.audioprocessingmode === undefined,
      instantaneous: num(e.instantaneous, 0),
      speedMin: num(e.speedmin, 0),
      speedMax: num(e.speedmax, 0),
      // 发射器可贴到控制点。缺省 = 0，而 CP0 就是系统原点；
      // CP0 flags=1 锁鼠标时，粒子从光标处生出（鼠标轨迹），不是钉在图层 origin。
      controlPoint: e.controlpoint !== undefined && e.controlpoint !== null ? num(e.controlpoint, 0) : 0,
      timing: compileEmitterTiming(e),
      _burst: false,
    }))

    const init = m.initializer || []
    this.init = {
      life: null,
      size: null,
      color: null,
      alpha: null,
      velocity: null,
      rotation: null,
      angularVelocity: null,
      turbulentVelocity: null,
      mapAround: null,
      // [we-scene patch] mapsequencebetweencontrolpoints：沿控制点折线按发射
      // 序号投放 count 个点（放电/闪电分叉：CP0→CP1 间 count 点，rope 渲染连成链）。
      mapBetween: null,
    }
    for (const z of init) {
      switch (z.name) {
        case 'lifetimerandom':
          this.init.life = { min: num(z.min, 1), max: num(z.max, 1), exp: num(z.exponent, 1) }
          break
        case 'sizerandom':
          this.init.size = { min: num(z.min, 1), max: num(z.max, 1), exp: num(z.exponent, 1) }
          break
        case 'colorrandom':
          // WE 的 colorrandom 是 0–255；min/max 不保证有序（实测大量 min>max）。
          // 缺省是 (0,0,0)..(255,255,255)（官方 VecRandom 默认全 0，由调用方补满）
          this.init.color = {
            min: parseRandomVec(z.min) || [0, 0, 0],
            max: parseRandomVec(z.max) || [255, 255, 255],
          }
          break
        case 'alpharandom':
          this.init.alpha = { min: num(z.min, 1), max: num(z.max, 1) }
          break
        case 'velocityrandom':
          // 官方默认 min[0]=min[1]=-32、max[0]=max[1]=32（z 恒 0），再按 VecRandom 语义读
          this.init.velocity = {
            min: parseRandomVec(z.min) || [-32, -32, 0],
            max: parseRandomVec(z.max) || [32, 32, 0],
          }
          break
        case 'rotationrandom':
          // 官方：先 `r.max[2] = TAU` 再读 —— 标量 min/max 会把 z **归零**（只留 x），
          // 只有 max 缺键才保留「绕 z 随机一圈」。1199910952 的光轴写的正是标量
          // （min -0.4 / max -0.3）＝绕 x 侧倾 ±0.35，不是三轴一起转。
          this.init.rotation = {
            min: parseRandomVec(z.min) || [0, 0, 0],
            max: parseRandomVec(z.max) || [0, 0, TAU],
            exp: num(z.exponent, 1),
          }
          break
        case 'angularvelocityrandom':
          // 官方：先 `r.min[2] = -5; r.max[2] = 5` 再读
          this.init.angularVelocity = {
            min: parseRandomVec(z.min) || [0, 0, -5],
            max: parseRandomVec(z.max) || [0, 0, 5],
            exp: num(z.exponent, 1),
          }
          break
        case 'mapsequencearoundcontrolpoint':
          // Position around control point：在控制点周围 N 个点上轮流投放。
          // 3233141951 樱花轨迹 count=5、CP0 锁鼠标，花瓣从光标旁一圈冒出。
          this.init.mapAround = {
            count: Math.max(1, num(z.count, 1)),
            bounds: parseVec(z.bounds, [0, 1]),
            speedMin: parseVec(z.speedmin),
            speedMax: parseVec(z.speedmax, [0, 0, 0]),
            cp: num(z.controlpoint, 0),
          }
          this._mapAroundSeq = 0
          break
        case 'mapsequencebetweencontrolpoints':
          // 沿全部控制点折线投放 count 个有序点。limitbehavior:"mirror"
          // 时序号 ping-pong（闭环放电用）；arcamount 给每点一个确定性的
          // 垂直扰动（闪电分叉的锯齿感），flags 低位是行为位（保留但不强制）。
          this.init.mapBetween = {
            count: Math.max(1, num(z.count, 1)),
            arcAmount: num(z.arcamount, 0),
            mirror: z.limitbehavior === 'mirror',
            flags: num(z.flags, 0),
          }
          this._mapBetweenSeq = 0
          break
        case 'turbulentvelocityrandom':
          // 用噪声场绕 normal(right) 旋转 forward 向量给初速（AngleAxis(angle * scale + offset, normal) * forward）。
          // speedmin/speedmax 缺省 100/200（官方预设 ember/ember_small/bubbles1/wildfireembers 均省略两者）。
          this.init.turbulentVelocity = {
            scale: num(z.scale, 0.1),
            offset: num(z.offset, 0),
            speedMin: z.speedmin !== undefined && z.speedmin !== null ? num(z.speedmin, 100) : 100,
            speedMax: z.speedmax !== undefined && z.speedmax !== null
              ? num(z.speedmax, 200)
              : z.speedmin !== undefined && z.speedmin !== null
                ? Math.max(num(z.speedmin, 100), 200)
                : 200,
            phaseMin: num(z.phasemin, 0),
            phaseMax: z.phasemax !== undefined && z.phasemax !== null ? num(z.phasemax, 1) : 1,
            timeScale: num(z.timescale, 0),
            forward: parseVec(z.forward, [0, 1, 0]),
            normal: parseVec(
              z.right !== undefined && z.right !== null
                ? z.right
                : z.normal !== undefined && z.normal !== null
                  ? z.normal
                  : null,
              [0, 0, 1],
            ),
            // 音频处理（实测 Stars_copy1 "0.8 1"）：响度过门槛才施加湍流初速
            audioMode: num(z.audioprocessingmode, 0),
            audioBounds: parseVec(z.audioprocessingbounds, [0, 1]),
          }
          break
        default:
          break
      }
    }

    const ops = m.operator || []
    this.ops = {
      movement: null,
      angularMovement: null,
      alphaFade: null,
      alphaChange: null,
      sizeChange: null,
      colorChange: null,
      turbulence: [],
      oscAlpha: null,
      oscSize: null,
      oscPos: null,
      attract: [],
      vortex: [],
      remap: [],
      // [we-scene patch] 高级算子（缺口#4）
      capVelocity: null, // capvelocity：限速
      posOffsetRandom: null, // positionoffsetrandom：随时间的随机位移抖动
      collision: [], // collisionquad / collisionplane
      reduceNearCp: [], // reducemovementnearcontrolpoint：CP 邻域阻尼
      maintainDistance: null, // maintaindistancebetweencontrolpoints
      vortex2: [], // vortex_v2：环形涡流
    }
    for (const o of ops) {
      switch (o.name) {
        case 'movement':
          this.ops.movement = { gravity: parseVec(o.gravity), drag: num(o.drag, 0) }
          break
        case 'angularmovement':
          this.ops.angularMovement = { force: parseVec(o.force), drag: num(o.drag, 0) }
          break
        case 'alphafade':
          // WE 语义：fadeintime / fadeouttime 是**生命周期比例**（0–1），不是秒。
          // 省略时用编辑器默认 0.1 / 0.9（全库已写值里最常见；104 处只写了 name）。
          // 旧缺省 0 / 1 等于关掉淡入淡出，还盖掉「无 alpha 算子」时的默认包络
          // —— 2468489223 小鱼 500 条全程不透明，看起来像粒子爆炸。
          this.ops.alphaFade = { fadeIn: num(o.fadeintime, 0.1), fadeOut: num(o.fadeouttime, 0.9) }
          break
        case 'alphachange':
          this.ops.alphaChange = {
            startTime: num(o.starttime, 0),
            endTime: num(o.endtime, 1),
            startValue: num(o.startvalue, 1),
            endValue: num(o.endvalue, 0),
          }
          break
        case 'sizechange':
          this.ops.sizeChange = {
            startTime: num(o.starttime, 0),
            endTime: num(o.endtime, 1),
            startValue: num(o.startvalue, 1),
            endValue: num(o.endvalue, 0),
          }
          break
        case 'colorchange':
          this.ops.colorChange = {
            startTime: num(o.starttime, 0),
            endTime: num(o.endtime, 1),
            startValue: o.startvalue !== undefined ? parseVec(o.startvalue) : null,
            endValue: parseVec(o.endvalue, [1, 1, 1]),
          }
          break
        case 'turbulence':
          this.ops.turbulence.push({
            scale: num(o.scale, 0.01),
            speedMin: num(o.speedmin, 0),
            speedMax: num(o.speedmax, 0),
            timeScale: num(o.timescale, 1),
            phaseMin: num(o.phasemin, 0),
            phaseMax: num(o.phasemax, 0),
            mask: o.mask !== undefined ? parseVec(o.mask, [1, 1, 1]) : [1, 1, 1],
          })
          break
        case 'oscillatealpha':
        case 'oscillatesize':
        case 'oscillateposition': {
          // 官方 FrequencyValue（Mirage ParticleCompiler）：频率字段直接是
          // 角频率 w（GetMove/GetScale 里 w=freq，不再乘 TAU）；时间基是粒子年龄；
          // 相位每个激活轴独立 Random(phasemin, phasemax+TAU)。
          // frequencymax 显式为 0 时回退 frequencymin。
          const opName = o.name
          const isPos = opName === 'oscillateposition'
          const fMin = num(o.frequencymin, 0)
          let fMax = o.frequencymax === undefined ? (isPos ? 5 : 10) : num(o.frequencymax)
          if (fMax === 0) fMax = fMin
          const cfg = {
            freqMin: fMin,
            freqMax: fMax,
            scaleMin: num(o.scalemin, opName === 'oscillatesize' ? 0.8 : 0),
            scaleMax: num(o.scalemax, opName === 'oscillatesize' ? 1.2 : 1),
            phaseMin: num(o.phasemin, 0),
            phaseMax: num(o.phasemax, TAU),
          }
          if (opName === 'oscillatealpha') this.ops.oscAlpha = cfg
          else if (opName === 'oscillatesize') this.ops.oscSize = cfg
          else this.ops.oscPos = { ...cfg, mask: o.mask !== undefined ? parseVec(o.mask, [1, 1, 0]) : [1, 1, 0] }
          break
        }
        case 'controlpointattract':
          // 官方（Mirage ParticleCompiler）：threshold 是**作用门限**（距离 <
          // threshold 才受力），门内加速度恒为 normalize(cp - pos) * scale，
          // **没有**随距离的衰减；scale<0 = 排斥。
          this.ops.attract.push({
            cp: num(o.controlpoint, 0),
            origin: parseVec(o.origin),
            scale: num(o.scale, 0),
            threshold: num(o.threshold, 0),
          })
          break
        case 'vortex':
          this.ops.vortex.push({
            axis: parseVec(o.axis, [0, 0, 1]),
            offset: parseVec(o.offset),
            distanceInner: num(o.distanceinner, 0),
            distanceOuter: num(o.distanceouter, 0),
            speedInner: num(o.speedinner, 0),
            speedOuter: num(o.speedouter, 0),
            // 缺省贴在 CP0（系统原点）。CP0 锁鼠标时涡流跟着光标转，否则钉在图层中心。
            cp: o.controlpoint !== undefined && o.controlpoint !== null ? num(o.controlpoint, 0) : 0,
            // 音频处理（实测 "0.5 1"）：响度门控涡流强度（随节拍卷起/停转）
            audioMode: num(o.audioprocessingmode, 0),
            audioBounds: parseVec(o.audioprocessingbounds, [0, 1]),
          })
          break
        case 'remapvalue':
          this.ops.remap.push({
            output: o.output || 'velocity',
            rangeMin: parseVec(o.outputrangemin),
            rangeMax: parseVec(o.outputrangemax),
            fn: o.transformfunction || 'simplexnoise',
            inputScale: num(o.transforminputscale, 1),
          })
          break
        case 'capvelocity':
          // 限速：速度幅值夹到 maxspeed；blendinstart/end 是生命周期比例，
          // 在该区间内由 0 渐入到完整限速（闪电束出生时不被瞬间刹停）。
          this.ops.capVelocity = {
            maxSpeed: num(o.maxspeed, 0),
            blendInStart: num(o.blendinstart, 0),
            blendInEnd: num(o.blendinend, 1),
          }
          break
        case 'positionoffsetrandom':
          // 随时间缓变的随机位移（闪电束轻微抖动）。distance=位移半径，
          // timescale=抖动时间尺度（越大越慢），scale=幅度倍率。
          this.ops.posOffsetRandom = {
            distance: num(o.distance, 0),
            timeScale: num(o.timescale, 1),
            scale: num(o.scale, 1),
          }
          break
        case 'collisionquad':
        case 'collisionplane': {
          // 碰撞几何：粒子碰到面时法向速度归零（闪电/雨撞地面/墙面）。
          // quad 在 2D 粒子里取其法向轴（origin/size 定义的轴对齐面）；
          // plane 是单面。先实现「法向止速」，反弹留给后续（语料无 bounce 位）。
          const origin = parseVec(o.origin)
          const size = parseVec(o.size)
          this.ops.collision.push({
            kind: o.name === 'collisionquad' ? 'quad' : 'plane',
            origin,
            size,
            // 最大的非零尺寸轴 = 平面所在的静止轴；粒子该轴坐标越过 origin
            // 时把对应速度分量清零并夹回。
          })
          break
        }
        case 'reducemovementnearcontrolpoint': {
          // CP 邻域阻尼：粒子进入 distanceOuter 环后速度按距离向
          // reductioninner(‰) 衰减，distanceInner 内几乎静止（闪电两端锚定）。
          this.ops.reduceNearCp.push({
            cp: o.controlpoint !== undefined && o.controlpoint !== null ? num(o.controlpoint, 0) : 0,
            distanceInner: num(o.distanceinner, 0),
            distanceOuter: num(o.distanceouter, 0),
            reductionInner: num(o.reductioninner, 0) / 1000, // 官方用千分比
          })
          break
        }
        case 'maintaindistancebetweencontrolpoints':
          // 维持粒子在 CP 折线间距均匀（闪电束粒子不聚堆）。简化为把粒子
          // 吸回它在最近两个 CP 连线上、按发射序号应处的等分点。完整约束
          // 求解器属后续；当前对 rope 链已能消除明显聚堆。
          this.ops.maintainDistance = { enabled: true }
          break
        case 'vortex_v2':
          // 环形涡流（magic_vortex_orb）：ringradius 定义环、ringwidth 带宽，
          // 环上 speedouter 旋转、ringpulldistance 内的粒子被拉向环；
          // 中心 distanceInner..Outer 区间按径向距离插值速度。
          this.ops.vortex2.push({
            cp: o.controlpoint !== undefined && o.controlpoint !== null ? num(o.controlpoint, 0) : 0,
            distanceInner: num(o.distanceinner, 0),
            distanceOuter: num(o.distanceouter, 1),
            speedInner: num(o.speedinner, 0),
            speedOuter: num(o.speedouter, 0),
            ringRadius: num(o.ringradius, 0),
            ringWidth: num(o.ringwidth, 0),
            ringPullDistance: num(o.ringpulldistance, 0),
            flags: num(o.flags, 0),
          })
          break
        default:
          break
      }
    }

    // 渲染器：sprite（默认）/ spritetrail / rope / ropetrail
    // renderer 缺省 → sprite；显式 [] → 逻辑系统不画（父级 eventfollow 载体，全库 10 处）
    const rawR = this.model.renderer
    const omitted = rawR === undefined || rawR === null
    const rlist = Array.isArray(rawR) ? rawR : rawR ? [rawR] : []
    this.renderers = rlist.map((r) => {
      const kind = (r && r.name) || 'sprite'
      // spritetrail 省略 Length 不能当 0（理想长度恒 0 → 精灵消失）。库里 23 处没写。
      // ropetrail 的 length 是尾迹长度因子；maxlength 缺省 10（官方 ParticleLayerSpec
      // 默认，不是 0——否则 min(|v|·length, 0) 恒 0、quad 退化）。
      return {
        kind,
        length: num(r && r.length, kind === 'spritetrail' ? 0.1 : kind === 'ropetrail' ? 0.2 : 0),
        maxLength: num(r && r.maxlength, kind === 'ropetrail' ? 10 : 0),
        minLength: num(r && r.minlength, 0),
        subdivision: num(r && r.subdivision, 1),
        // Rope Trail 段数（官方 `segments`）
        segments: num(r && r.segments, 0),
        orientation: (r && r.orientation) || null,
      }
    })
    if (omitted && !this.renderers.length) {
      this.renderers = [{ kind: 'sprite', length: 0, maxLength: 0, minLength: 0, subdivision: 1, segments: 0, orientation: null }]
    }
    // Sprite Trail = 沿速度转向并按速度拉伸的**一条**精灵（length×speed，min/max 夹紧）。
    // Rope Trail 才是历史折线：Length=时长，segments=采样点数；maxlength 只属于 Sprite Trail。
    const tr = this.renderers.find((r) => r.kind === 'spritetrail' || r.kind === 'ropetrail')
    this.trailCfg = tr || null
    this.trailSegments = 1
    this.trailDuration = 0
    this.trailSampleDt = 0
    if (tr && tr.kind === 'ropetrail') {
      const segs = ropeTrailHistoryCount(tr)
      this.trailSegments = segs
      this.trailDuration = ropeTrailDuration(tr)
      this.trailSampleDt = this.trailDuration / Math.max(1, segs - 1)
    }
    this.allocTrails()
    // rope：粒子本身不是独立精灵，而是绳上的结——渲染时按发射序连成连续 ribbon。
    // 掉进默认 sprite 分支会把光束拆成一根根竖条纹（1425503532 Pac-Man）。
    this.ropeRenderer = this.renderers.find((r) => r.kind === 'rope') || null
  }

  /**
   * [we-scene patch 2026-09-21] 给池里每个粒子分配 rope 历史环。
   *
   * **pool 每次重建都必须重跑**：`_applyOverride()` 会 `this.pool = []` 再 new 一批
   * 全新粒子，新粒子的 `trail` 是 `null`，而 render 的尾迹分支有
   * `if (trail && p.trail)` 这道守卫 —— 漏分配就等于**该系统的 rope 尾迹整条消失**，
   * 渲染退化成「每个粒子一个孤立小精灵」。
   *
   * 现场：`scene-mount` 挂载时 `applyQuality()` 会对**所有**粒子系统调
   * `_applyOverride()`（性能档位要重算池容量），于是全库 36 个 `ropetrail` 系统
   * （23 张壁纸）的尾迹从挂载起就是死的。2464842912 两个车轮的 Magic Vortex
   * （`ropetrail`，作者把颜色改成品红、`size ×2`）本该是绕轮顺时针流动的光带，
   * 实际渲染成一圈孤立碎点 —— 用户报「车轮上应该是顺时针循环的灯光流动，
   * 不是现在这种错误的粒子旋转」。
   */
  allocTrails() {
    const tr = this.trailCfg
    if (!tr || tr.kind !== 'ropetrail') return
    const segs = Math.max(1, this.trailSegments || 1)
    for (const p of this.pool) {
      if (!p.trail || p.trail.length !== segs * 3) p.trail = new Float32Array(segs * 3)
      p.trailClock = 0
      p.trailShifts = 0
    }
  }

  setModel(model) {
    this.model = model
    this._compile()
  }

  /**
   * [we-scene patch] 编辑器热更粒子文件（M2）：把新的模型**按引用**交给引擎，
   * 之后就地改这份对象的值即当帧生效（与 instanceoverride 的用法一致）。
   *
   * 为什么不像 setOverrideValue 那样每次都走 reapplyOverride()：`_applyOverride()`
   * 结尾无条件 `this.pool = []` 再重建整个池 —— 屏幕上所有粒子瞬间清零，
   * 调一次滑条闪一次。只有 `maxcount` 变了才必须付这个代价（池容量得重算）；
   * 其余参数走 `_compile()`：它只重读 `this.model`，不动池，当帧生效。
   *
   * 返回应用后的池容量（调用方可用它判断这次是不是重建过池）。
   */
  applyModel(model) {
    const prevMax = num(this.model && this.model.maxcount, 100)
    const nextMax = num(model && model.maxcount, 100)
    this.model = model
    this._applyModelSettings()
    if (nextMax !== prevMax) this.reapplyOverride()
    this._compile()
    return this.maxCount
  }

  /**
   * 重读模型里那些「只在构造时算一次」的顶层设置（flags / sequencemultiplier /
   * animationmode / controlpoint / starttime）。口径与构造函数逐条一致 ——
   * 改这边要同步那边，反之亦然。
   *
   * 这些量每帧被读（worldSpace 见 advance、controlPoints 见 _cpPos、startTime 见
   * 预热），不重读的话编辑器改完要重挂整个场景才看得见。
   */
  _applyModelSettings() {
    const model = this.model || {}
    this.frameBlend = (num(model.flags, 0) & 2) === 0
    this.worldSpace = (num(model.flags, 0) & 1) !== 0
    this.sequenceMul = Math.max(1, Math.min(MAX_SEQUENCE_MUL, Math.round(num(model.sequencemultiplier, 1))))
    this.animationMode = model.animationmode || null
    // 有真实帧矩形（贴图 TEXS）时帧数由它决定，与 setTexture 同口径
    this.frameCount = this.texFrames ? this.texFrames.length : this.sequenceMul * this.sequenceMul
    this.controlPoints = (model.controlpoint || []).filter(Boolean).map((cp) => ({
      id: num(cp.id, 0),
      lockToPointer: !!cp.locktopointer || (num(cp.flags, 0) & 1) !== 0,
      offset: parseVec(cp.offset),
      x: 0,
      y: 0,
      z: 0,
    }))
    this.startTime = Math.max(0, Math.min(30, num(model.starttime, 0)))
  }

  setMaterial(mat) {
    this.material = mat
    const pass = mat && mat.passes && mat.passes[0]
    this.blend = (pass && pass.blending) || 'translucent'
    this.refract = particlePassRefract(mat)
    // 官方 Refract Amount（ui_editor_properties_refract_amount）：common_particles.h 的
    // uniform 声明是 `default 0.05, range [-1,1]` —— 缺省 0.05、允许负值（反向扰动）。
    // 旧实现缺省 0.04 且把上限钳到 0.35（会悄悄改掉作者写的 2 之类的大值）。
    const cv = pass && pass.constantshadervalues
    const rawAmt = cv && cv.ui_editor_properties_refract_amount
    const amt = Number(rawAmt)
    this.refractAmount = Number.isFinite(amt) ? Math.min(1, Math.max(-1, amt)) : 0.05
    // 官方 Overbright（ui_editor_properties_overbright）：乘在精灵 RGB 上的亮度
    // 系数，编辑器滑条缺省 1。此前整个键被静默丢弃 → 等效恒 1.0，3151551777 的
    // Bokeh 光斑材质写了 0.25，渲染出来亮 4 倍，additive 大光斑糊住整个画面。
    // 注意 Number(null)=0：键缺失时必须显式落缺省 1，不能走 Number()。
    const rawOb = cv ? cv.ui_editor_properties_overbright : undefined
    const ob = Number(rawOb)
    this.overbright = rawOb == null || !Number.isFinite(ob) ? 1 : Math.max(0, ob)
  }

  /**
   * [we-scene patch 2026-10-03] **粒子材质自己的 shader**（F44）。
   *
   * WE 的粒子材质可以写任意 shader（`materials/x.json` 的 `passes[0].shader`，源在
   * pkg 的 `shaders/<名>.frag|.vert`），引擎按 `common_particles.h` 那套顶点约定喂它：
   * a_Position = 粒子中心、a_TexCoordVec4 = (角点 uv.xy, rot.z, size)、a_TexCoordC2 =
   * (rot.x, rot.y)、a_Color = 粒子色。作者的颜色/形变逻辑都写在里面 —— 官方内置
   * shimmering_particles 的 `try { v_Color.rgb = mix(g_Color1, g_Color2, rand) }` 就是
   * 唯一决定颜色的地方，不跑它就只剩内置精灵程序的白/随机色（用户报的「只有黑白」）。
   *
   * `load` 由宿主提供（只有它拿得到 pkg 与 shaderResolver）：返回 `getEffectProgram`
   * 的条目 `{prog, uni, matMeta, ...}`。首帧异步、失败永久回落内置精灵路径。
   */
  setMaterialShader(load, opts) {
    if (typeof load !== 'function') return
    const o = opts || {}
    this.matShader = {
      name: typeof o.name === 'string' ? o.name : '',
      constants: o.constants || {},
      load,
    }
    this._matEntry = undefined
  }

  /** 同步一次材质 shader 的编译状态；返回就绪的条目或 null（未就绪/失败按内置路径画） */
  _pollMaterialShader() {
    const ms = this.matShader
    if (!ms) return null
    if (this._matEntry === undefined) {
      this._matEntry = null // 先占位，避免每帧重复发起
      Promise.resolve()
        .then(() => ms.load())
        .then((e) => {
          this._matEntry = e || null
        })
        .catch(() => {
          this._matEntry = null
        })
      return null
    }
    return this._matEntry || null
  }

  setNormalTexture(tex) {
    this.normalTex = tex || null
    // [we-scene patch] 法线通道布局（官方打包 vs 我们的生成器）：由贴图层判定后带过来，
    // 透传给着色器的 u_normalPacked（见 particle-shaders.js 的 DecompressNormalWithMask 注释）。
    this.normalPacked = !!(tex && tex.packed)
  }

  // 注入贴图 {glTex, width, height, frames?}
  // frames 为 TEXS 序列帧表（像素坐标；每帧带仿射基 uDir/vDir），有则据此切图。
  // 同时认数组（list 上挂 atlasWidth）和 {list, atlasWidth, atlasHeight}：
  // 只认 `.length` 时整对象会被当成「无帧表」，退回 sequencemultiplier 的 N×N
  // 方格，72 帧字符图集会变成 2×2 大块 —— Matrix 雨看起来字都挤成一团。
  setTexture(tex) {
    // [we-scene patch 2026-09-20] R8 单通道反照率（GL_R8 上传）要在着色器里补映射
    this.albedoR8 = !!(tex && tex.albedoR8)
    this.texture = tex
    this._ready = !!tex
    const raw = tex && tex.frames
    const list = Array.isArray(raw) ? raw : raw && raw.list && raw.list.length ? raw.list : null
    // 归一化分母：优先用帧表自带的图集尺寸（texture.js 从 mip0 取），退回贴图尺寸。
    // 不能用 .tex 头部的 textureWidth —— 1444077782 那里它是**单帧**尺寸 316x214，
    // 真实图集是 2048x1024。
    // UV 分母必须等于实际上传的贴图尺寸。atlasWidth 来自 mip0，但 decodeMip0
    // 过去会把 POT 填充裁成 TEXI 声明尺寸（matrix 72：512→450），两者不一致
    // 时采样跨到邻帧，掉落代码变成一团碎字（2974757317）。
    const denW = (tex && tex.width) || (list && ((raw && raw.atlasWidth) || list.atlasWidth)) || 0
    const denH = (tex && tex.height) || (list && ((raw && raw.atlasHeight) || list.atlasHeight)) || 0
    if (list && denW > 0 && denH > 0) {
      // 帧矩形归一化为 uv（着色器按 uvScale/uvOffset 直接采样，无需知道网格结构）
      this.texFrames = list.map((f) => ({
        ou: f.x / denW,
        ov: f.y / denH,
        su: f.width / denW,
        sv: f.height / denH,
      }))
      this.frameCount = this.texFrames.length
    } else {
      this.texFrames = null
      this.frameCount = this.sequenceMul * this.sequenceMul
    }
    // [we-scene patch] 精灵 quad 的尺寸/宽高比**按官方公式**
    // （assets/shaders/common_particles.h::ComputeParticlePosition）：
    //     quad 宽 = size × 0.5
    //     quad 高 = size × 0.5 × (帧高 / 帧宽)
    // 即 `size` 是「两倍精灵宽度」，高度只由**帧**的高宽比拉伸（SPRITESHEET 时用
    // 帧的高宽比，否则用贴图的高宽比）。旧实现把 size 当**长边**（宽 = size×w/long、
    // 高 = size×h/long）：方形贴图会大 2 倍、竖长贴图反而小 2 倍 —— 与 Mirage 出帧
    // 逐帧对照时「我们的粒子又大又糊」（halo/雾/光斑尤其明显）就是这个。
    // size 本体一个字都不改（sim 与 WE 的 sizerandom 同语义），只改 quad 映射。
    let aw = 1
    let ah = 1
    if (this.texFrames && list) {
      aw = list[0].width || 1
      ah = list[0].height || 1
    } else if (tex && tex.width > 0 && tex.height > 0) {
      aw = tex.width
      ah = tex.height
    }
    const longSide = Math.max(aw, ah) || 1
    this.texAspectX = 0.5
    this.texAspectY = 0.5 * ((ah || 1) / (aw || 1))
    // 保留：TEXS / 贴图单帧的长边（诊断与旧判据读它；不再参与尺寸换算）
    this.frameLongPx = longSide
    this._frameData = undefined // 帧表变化时重建 uniform 缓存
  }

  setVisible(v) {
    this.visible = v
  }

  /**
   * [we-scene patch] 从图层重新读取变换（构造时也走这里）。
   *
   * 发射器变换原先只在构造时缓存一次、之后**从不刷新**。父组一旦带脚本/动画
   * 变换（全库 17 个粒子层有脚本化祖先），图层被 recomposeWorld 挪走了，
   * 粒子却仍从旧位置喷出来 —— 画面上是「人物滑走了、他的火焰留在原地」。
   * 宿主在 recompose 之后对脏子树里的粒子层调用本方法。
   */
  syncLayerTransform() {
    const layer = this.layer
    const lo = layer && layer.origin ? layer.origin : [0, 0, 0]
    const ls = layer && layer.scale ? layer.scale : [1, 1, 1]
    const la = layer && layer.angles ? layer.angles : [0, 0, 0]
    this.originX = lo[0] || 0
    this.originY = lo[1] || 0
    this.originZ = lo[2] || 0
    this.scaleX = ls[0] === 0 ? 1 : ls[0]
    this.scaleY = ls[1] === 0 ? 1 : ls[1]
    // [we-scene patch] scene.json 的 angles 本来就是**弧度**（官方 Node.cpp：
    // "Static scene.json `angles` are already radians"，脚本 API 才用度、在沙箱桥
    // scriptAnglesToRad 转换；renderer.js 的 mat4RotateZ 也直用该值）。这里曾
    // ×PI/180 把 0.346rad 当 0.346°，1039919954 的两条烟带因此躺平（缺双刀倾角）。
    this.angleZ = la[2] || 0
    // [we-scene patch] 图层 scale **一律**乘进精灵尺寸（官方：粒子位置与 quad 都过
    // 图层 model matrix，等比也一样）。旧实现只对非等比图层乘 min(|sx|,|sy|)、等比图层
    // 恒 1（当时为 3226487183 代码雨「50px 字 × 1.476 = 74px 与列距 74px 叠住」加的
    // 保险）—— 但那正是 WE 的行为：作者按放大后的结果排的版，我们必须跟上。
    // 非等比时仍拆成「等比部分进 sysScale、差值进 spriteStretch」，与 model matrix 等价。
    const asx = Math.abs(this.scaleX)
    const asy = Math.abs(this.scaleY)
    this.sysScale = Math.min(asx, asy) || 1
    this.spriteStretchX = asx / this.sysScale
    this.spriteStretchY = asy / this.sysScale
  }

  /**
   * [we-scene patch] Mirage 对象视差的渲染偏移（cameraparallax 场景级 × parallaxDepth）。
   * 粒子层不走 layerModelMatrix（渲染回调直传 cam/viewProj），视差偏移由宿主每帧
   * 按共享公式（math.js mirageParallaxOffset）算好后注入，render 输出时整体平移——
   * 只动绘制位置，已发射粒子的模拟坐标不变（视差是相机效果，不改粒子运动）。
   */
  setParallaxOffset(x, y) {
    this.parallaxX = Number(x) || 0
    this.parallaxY = Number(y) || 0
  }

  // 宿主每帧提供鼠标位置（世界像素）；转到局部空间供控制点使用
  setPointer(worldX, worldY) {
    const l = this.worldToLocal(worldX, worldY)
    this.pointer = { x: l[0], y: l[1] }
  }

  // 子级挂到父系统：eventfollow 跟父粒子走，static 跟父系统 origin 走。
  attachFollow(parent, mode, offset) {
    this._followParent = parent || null
    this._followMode = mode === 'particle' || mode === 'origin' ? mode : null
    const o = offset || [0, 0, 0]
    this._followOffset = [o[0] || 0, o[1] || 0, o[2] || 0]
    // 立即对一次：否则首帧（以及 eventfollow 在父粒子尚未生成时）会停在
    // 未加 offset 的父 origin，Matrix 33 列叠成一坨。
    this._syncFollow()
  }

  leaderParticle() {
    const pool = this.pool
    for (let i = 0; i < pool.length; i++) if (pool[i].alive) return pool[i]
    return null
  }

  /**
   * [we-scene patch] 挂成某个粒子系统的**事件子发射器**。
   *
   * WE 语义（ObjectParser 的 `children.type`，见 OWE ParticleRuntime / Mirage
   * SceneCompiler 的 SpawnType）：子级不是「装配即自播的独立系统」，而是由父粒子的
   * 事件临时创建的实例 —— `eventspawn` 在父粒子**生成**时、`eventdeath` 在父粒子
   * **死亡**时各建一个，位置取父粒子当时的世界坐标（SpawnChild → FollowWorldPosition）。
   * 本仓此前按独立系统处理（README 旧文），于是子级只在装配首帧于**图层 origin**
   * 爆发一次、此后再不出现：2131872317 三层烟花共 7 个 eventdeath 子级，8500 颗的
   * 爆开、闪光 flare 与冲击波 distort 全都不见了（升空的火箭死了却什么都不炸）。
   *
   * offset = `children.origin`（父系统局部坐标）：本系统与父同图层变换、外加这个站位。
   */
  attachEventParent(parent, type, offset) {
    if (!parent || (type !== 'eventdeath' && type !== 'eventspawn')) return
    const o = offset || [0, 0, 0]
    this._eventParent = parent
    this._eventType = type
    this._eventOffset = [o[0] || 0, o[1] || 0, o[2] || 0]
    if (!parent._eventChildren.includes(this)) parent._eventChildren.push(this)
    this._syncEventOrigin()
  }

  // 事件子级的坐标系跟着父图层走（父层被脚本/动画挪走时子级不能留在原地）
  _syncEventOrigin() {
    const parent = this._eventParent
    if (!parent || !this._eventOffset) return
    const w = parent.localToWorld(this._eventOffset[0], this._eventOffset[1])
    this.originX = w[0]
    this.originY = w[1]
  }

  // 粒子局部坐标 → 世界像素（y 向下，与 originX/originY 同一空间；投影翻转在 render）
  localToWorld(lx, ly) {
    const px = lx * this.scaleX
    const py = ly * this.scaleY
    const c = Math.cos(this.angleZ)
    const s = Math.sin(this.angleZ)
    return [this.originX + px * c - py * s, this.originY + px * s + py * c]
  }

  // localToWorld 的逆（与 setPointer 同一段数学）：世界像素 → 本系统局部坐标
  worldToLocal(wx, wy) {
    const dx = wx - this.originX
    const dy = wy - this.originY
    const c = Math.cos(-this.angleZ)
    const s = Math.sin(-this.angleZ)
    return [(dx * c - dy * s) / (this.scaleX || 1), (dx * s + dy * c) / (this.scaleY || 1)]
  }

  /**
   * 父粒子事件回调（kind: 'spawn' | 'death'）。
   * 位置一律「父局部 → 世界 → 本系统局部」走两端变换，而不是直接抄父坐标：
   * 子级可能带自己的 children.origin / scale / angles。
   */
  onParentEvent(kind, parent, particle, wx, wy, wz) {
    // 事件到达时先对齐坐标系：父层可能刚被脚本/关键帧挪过（本系统上一帧的同步已过期）
    this._syncEventOrigin()
    const l = this.worldToLocal(wx, wy)
    const q = this._burstQueue
    if (q.length >= EVENT_BURST_QUEUE_CAP) q.shift()
    q.push([l[0], l[1], wz])
    if (kind !== 'spawn') return
    // rate / 「维持池满」型发射器：官方每个父粒子一个实例，实例随父粒子存续 ——
    // 发射位置每帧取父粒子当前位置（雨滴溅起的水花跟着雨滴走）。
    for (const em of this.emitters) {
      // 已用 instantaneous 爆发过的发射器不再挂绑定：官方是「实例 + 各自发射器」，
      // 两者可以并存，但全库 43 个事件子级里没有这种写法（有 rate 的都是纯 rate 型）
      if (em.instantaneous > 0) continue
      if (!(em.rate > 0) && !em.fill) continue
      if (this._bound.length >= EVENT_BOUND_CAP) break
      this._bound.push({
        em,
        parent,
        particle,
        seq: particle.seq,
        poolGen: parent._poolGen,
        pos: [l[0], l[1], wz],
        accum: 0,
        parts: [], // fill 型的配额追踪（只存本实例发出的粒子）
        cap: em.fill ? Math.min(this.maxCount, PARTICLE_FILL_CAP) : 0,
      })
    }
  }

  // 通知本系统的事件子级（父粒子出生/死亡）。无子级时是一次数组长度判断。
  _notifyChildren(kind, p) {
    const kids = this._eventChildren
    if (!kids.length) return
    const w = this.localToWorld(p.x, p.y)
    for (const c of kids) {
      if (kind === 'death' ? c._eventType !== 'eventdeath' : c._eventType !== 'eventspawn') continue
      c.onParentEvent(kind, this, p, w[0], w[1], p.z)
    }
  }

  _syncFollow() {
    const parent = this._followParent
    const mode = this._followMode
    if (!parent || !mode) return
    const off = this._followOffset
    // children.origin 是父系统局部坐标，必须走 localToWorld（含图层 scale/旋转）。
    // 以前直接加到世界 origin 上：2974757317 层 scale=1.5、43 列 × 60px 只铺了
    // 2520px，掉落代码挤在画面左侧一条带里，铺不满 3840 宽。
    if (mode === 'particle') {
      const host = parent.leaderParticle()
      if (!host) return
      const w = parent.localToWorld(host.x + off[0], host.y + off[1])
      this.originX = w[0]
      this.originY = w[1]
    } else {
      const w = parent.localToWorld(off[0], off[1])
      this.originX = w[0]
      this.originY = w[1]
    }
  }


  /**
   * @param em 发射器
   * @param at 可选的发射基点（本系统局部坐标）：事件子级在父粒子的事件点爆发时用，
   *           叠加在 emitter.origin 之外（与 official 的实例位置 = 父粒子世界坐标一致）。
   * @returns 生成的粒子，池满时 null
   */
  spawn(em, at) {
    // 池满直接返回：环形扫描一次是 O(池容量)，爆发 8500 颗而池只有 12000 槽时，
    // 后面的每一颗都要白扫一遍全池（见 _aliveCount 注释）。
    if (this._aliveCount >= this.pool.length) return null
    // 线性扫描找空位在 maxcount 大时是热点；用游标做环形查找
    const pool = this.pool
    const n = pool.length
    let p = null
    let cur = this._cursor || 0
    for (let i = 0; i < n; i++) {
      const q = pool[(cur + i) % n]
      if (!q.alive) {
        p = q
        this._cursor = (cur + i + 1) % n
        break
      }
    }
    if (!p) return null

    p.alive = true
    p.age = 0
    p.seed = Math.random()
    p.rot = 0
    p.rotVel = 0
    p.rotX = 0
    p.rotY = 0
    p.rotVelX = 0
    p.rotVelY = 0
    p.vx = p.vy = p.vz = 0
    p.frame = 0
    p.seq = this._seq++

    // ---- 发射位置 ----
    const o = em.origin
    if (em.kind === 'box') {
      const d = em.distanceMax || [0, 0, 0]
      const dmin = em.distanceMin
      const dir = em.directions || [1, 1, 1]
      // boxrandom：在 ±distancemax * directions 的盒内均匀取点（distancemin 存在时作为偏移基准）
      p.x = o[0] + rand(-d[0], d[0]) * dir[0] + (dmin ? dmin[0] : 0)
      p.y = o[1] + rand(-d[1], d[1]) * dir[1] + (dmin ? dmin[1] : 0)
      p.z = o[2] + rand(-d[2], d[2]) * dir[2] + (dmin ? dmin[2] : 0)
    } else {
      // sphererandom：球壳内随机方向 × [distancemin, distancemax] 半径，
      // 再按 directions 各轴缩放（"1 0.03 0" = 几乎水平的一条线）
      const dir = em.directions
      const rmin = em.distanceMin ? em.distanceMin[0] : 0
      const rmax = em.distanceMax ? em.distanceMax[0] : 0
      // 均匀单位方向：**按 directions 激活的轴数取对应维度**（对齐 Mirage
      // ParticleEmitter：dir[2]=0 的 2D 场景里 z 强制 0、(nx,ny) 是严格单位
      // 圆盘——否则 3D 球面方向投影到 2D 后半径 = r·√(1−u²) 随机缩短，
      // 2464842912 的 magic vortex 粒子会从 r=256 缩到 r≈70、螺旋填满轮盘内部）
      // 激活轴数（对齐 Mirage ActiveAxisCount）：决定方向维度与半径分布
      const useZ = Math.abs(dir[2]) > 1e-6
      const useX = Math.abs(dir[0]) > 1e-6
      const useY = Math.abs(dir[1]) > 1e-6
      const dims = Math.max(1, (useX?1:0) + (useY?1:0) + (useZ?1:0))
      let nx, ny, nz
      if (useZ) {
        const u = Math.random() * 2 - 1
        const th = Math.random() * TAU
        const sq = Math.sqrt(Math.max(0, 1 - u * u))
        nx = sq * Math.cos(th)
        ny = sq * Math.sin(th)
        nz = u
      } else {
        const th = Math.random() * TAU
        nx = Math.cos(th)
        ny = Math.sin(th)
        nz = 0
      }
      if (em.sign) {
        // sign 非 0 的轴强制取正（半球发射）
        if (em.sign[0]) nx = Math.abs(nx) * Math.sign(em.sign[0])
        if (em.sign[1]) ny = Math.abs(ny) * Math.sign(em.sign[1])
        if (em.sign[2]) nz = Math.abs(nz) * Math.sign(em.sign[2])
      }
      // 半径：按维度均匀（Mirage RandomRadius：d 维内取 lerp(rmin^d,rmax^d) 再开 d 次方，
      // 2D=面积均匀、3D=体积均匀）
      const lo = Math.max(0, rmin), hi = Math.max(lo, rmax)
      const r = lo === hi ? lo : Math.pow(lo**dims + Math.random()*(hi**dims - lo**dims), 1/dims)
      p.x = o[0] + nx * r * dir[0]
      p.y = o[1] + ny * r * dir[1]
      p.z = o[2] + nz * r * dir[2]
      // 发射器自身的 speedmin/max：沿发射方向的初速
      if (em.speedMax || em.speedMin) {
        const sp = rand(em.speedMin, em.speedMax)
        p.vx += nx * sp
        p.vy += ny * sp
        p.vz += nz * sp
      }
    }

    // 发射器原点 = 控制点（缺省 CP0 = 系统原点）。CP0 锁鼠标时粒子生在光标处，
    // 已存在的粒子坐标不跟着 origin 挪 —— 这才能拖出轨迹而不是一团粘在指针上。
    {
      const emitAt = this._cpPos(em.controlPoint)
      if (emitAt) {
        p.x += emitAt[0]
        p.y += emitAt[1]
        p.z += emitAt[2]
      } else {
        const spec = this.controlPoints.find((c) => c.id === em.controlPoint)
        if (spec && spec.lockToPointer) {
          p.alive = false
          return
        }
      }
    }

    // Position around control point：绕控制点按 count 等分圆轮流投放
    if (this.init.mapAround) {
      const ma = this.init.mapAround
      const around = this._cpPos(ma.cp)
      if (around) {
        const n = ma.count
        const i = this._mapAroundSeq++
        const u = n > 0 ? (i % n) / n : 0
        const t = ma.bounds[0] + (ma.bounds[1] - ma.bounds[0]) * u
        const ang = t * TAU
        const rmin = em.distanceMin ? em.distanceMin[0] : 0
        const rmax = em.distanceMax ? em.distanceMax[0] : 0
        const rad = rmax > 0 ? rmax : rmin
        p.x = around[0] + Math.cos(ang) * rad
        p.y = around[1] + Math.sin(ang) * rad
        p.z = around[2]
        const k = Math.random()
        p.vx += ma.speedMin[0] + (ma.speedMax[0] - ma.speedMin[0]) * k
        p.vy += ma.speedMin[1] + (ma.speedMax[1] - ma.speedMin[1]) * k
        p.vz += ma.speedMin[2] + (ma.speedMax[2] - ma.speedMin[2]) * k
      }
    }

    // mapsequencebetweencontrolpoints：沿控制点折线按发射序号投放 count 点。
    if (this.init.mapBetween) {
      const mb = this.init.mapBetween
      // 收集有有效位置的控制点作为折线顶点（按 id 排序）
      const cps = this.controlPoints
        .map((c) => ({ id: c.id, pos: this._cpPos(c.id) }))
        .filter((c) => c.pos)
        .sort((a, b) => a.id - b.id)
        .map((c) => c.pos)
      if (cps.length >= 2) {
        const n = mb.count
        let idx = this._mapBetweenSeq++ % Math.max(1, n)
        if (mb.mirror && n > 2) {
          // ping-pong：0..n-1..1 循环
          const period = 2 * (n - 1)
          const m = idx % period
          idx = m < n ? m : period - m
        }
        // 折线总长
        const segLen = []
        let total = 0
        for (let s = 0; s < cps.length - 1; s++) {
          const d = Math.hypot(cps[s + 1][0] - cps[s][0], cps[s + 1][1] - cps[s][1], cps[s + 1][2] - cps[s][2])
          segLen.push(d)
          total += d
        }
        const t = n > 1 ? idx / (n - 1) : 0
        let dist = t * total
        let sx = cps[0][0], sy = cps[0][1], sz = cps[0][2]
        for (let s = 0; s < segLen.length; s++) {
          if (dist <= segLen[s] || s === segLen.length - 1) {
            const f = segLen[s] > 1e-6 ? Math.min(1, dist / segLen[s]) : 0
            sx = cps[s][0] + (cps[s + 1][0] - cps[s][0]) * f
            sy = cps[s][1] + (cps[s + 1][1] - cps[s][1]) * f
            sz = cps[s][2] + (cps[s + 1][2] - cps[s][2]) * f
            break
          }
          dist -= segLen[s]
        }
        // arc：确定性垂直扰动（按 idx 给锯齿，闪电分叉）。
        if (mb.arcAmount) {
          // 该段方向
          let ax = 0, ay = 0
          for (let s = 0; s < segLen.length; s++) {
            if (t >= (segLen.slice(0, s).reduce((a, b) => a + b, 0)) / (total || 1) - 1e-9 &&
                t <= (segLen.slice(0, s + 1).reduce((a, b) => a + b, 0)) / (total || 1) + 1e-9) {
              const dx = cps[s + 1][0] - cps[s][0], dy = cps[s + 1][1] - cps[s][1]
              const l = Math.hypot(dx, dy) || 1
              ax = -dy / l; ay = dx / l
              break
            }
          }
          const jitter = (hash3(idx, 0, 0) * 2 - 1) * mb.arcAmount * (total / Math.max(1, n))
          sx += ax * jitter
          sy += ay * jitter
        }
        p.x = sx; p.y = sy; p.z = sz
      }
    }

    // 事件子级的爆发基点（父粒子的事件位置）叠加在发射器位置之上。
    // 放在 mapAround 之后：那一支是**覆写** p.x/y/z，不是叠加。
    if (at) {
      p.x += at[0]
      p.y += at[1]
      p.z += at[2]
    }

    // ---- 初始化器 ----
    const I = this.init
    const speedMul = Number.isFinite(this._ov.speed) ? this._ov.speed : 1
    const sizeMul = Number.isFinite(this._ov.size) ? this._ov.size : 1

    p.life = I.life ? Math.max(0.001, randExp(I.life.min, I.life.max, I.life.exp) * this.lifetimeMul) : 1
    // 无 sizerandom 时官方默认 size=20（Domain/Scene/World.cppm 的 Particle::size），
    // 旧实现落 1 → 这些系统（441 个模型里的 3 个）精灵小 20 倍。
    p.baseSize = I.size ? randExp(I.size.min, I.size.max, I.size.exp) * sizeMul : 20 * sizeMul
    p.size = p.baseSize

    if (I.color) {
      const mn = I.color.min
      const mx = I.color.max
      // min/max 无序（实测大量 min>max），逐分量取区间 —— **每个分量一个独立随机**。
      // 官方语义（引擎 VecRandom：`for (c) color[c] = min[c] + rand()*(max[c]-min[c])`；
      // 参考实现 linux-wallpaperengine particle_spawner.cpp 的 colorrandom 就是逐
      // 分量循环）。此前三个分量共用同一个 t：`min=(0,0,0) max=(255,255,255)` 这种
      // 「整色域随机」直接退化成**灰阶**（r=g=b），区间逐通道不同的 929 处更是全错 ——
      // shimmering_particles（全库 1120 处 colorrandom）官方出图是粉/紫/橙/白的花色
      // 光斑，我们是一整屏灰白光斑，用户报的「只有黑白」就是它。
      p.baseR = (mn[0] + (mx[0] - mn[0]) * Math.random()) / 255
      p.baseG = (mn[1] + (mx[1] - mn[1]) * Math.random()) / 255
      p.baseB = (mn[2] + (mx[2] - mn[2]) * Math.random()) / 255
    } else {
      p.baseR = p.baseG = p.baseB = 1
    }
    // instanceoverride 的 color/colorn 覆盖初始化器（用户属性调色）
    if (this._ov.color) {
      p.baseR = this._ov.color[0]
      p.baseG = this._ov.color[1]
      p.baseB = this._ov.color[2]
    }
    p.r = p.baseR
    p.g = p.baseG
    p.b = p.baseB

    p.baseAlpha = (I.alpha ? rand(I.alpha.min, I.alpha.max) : 1) * this.opacityMul
    p.alpha = p.baseAlpha

    if (I.velocity) {
      p.vx += rand(I.velocity.min[0], I.velocity.max[0]) * speedMul
      p.vy += rand(I.velocity.min[1], I.velocity.max[1]) * speedMul
      p.vz += rand(I.velocity.min[2], I.velocity.max[2]) * speedMul
    }
    if (I.turbulentVelocity) {
      const tv = I.turbulentVelocity
      // 音频门控：响度未过 bounds 时湍流初速不施加（spawn 时读 _step 存的响度）
      const tvK = tv.audioMode ? audioGate(tv.audioBounds, this._audioLevel || 0) : 1
      const sp = rand(tv.speedMin, tv.speedMax) * speedMul * tvK
      const t = this.simTime * (tv.timeScale || 0)
      const phase = rand(tv.phaseMin || 0, tv.phaseMax || 0)
      const nv = noiseVec3(p.x * 0.005, p.y * 0.005, t + phase, noiseOctaves(3), this._nv)
      // forward / normal 正交基（退化时回落默认正交轴）
      let fx = tv.forward[0], fy = tv.forward[1], fz = tv.forward[2]
      const fl = Math.hypot(fx, fy, fz)
      if (fl > 1e-6) { fx /= fl; fy /= fl; fz /= fl } else { fx = 0; fy = 1; fz = 0 }
      let nx = tv.normal[0], ny = tv.normal[1], nz = tv.normal[2]
      let nl = Math.hypot(nx, ny, nz)
      if (nl > 1e-6) { nx /= nl; ny /= nl; nz /= nl } else { nx = 0; ny = 0; nz = 1 }
      let dot = fx * nx + fy * ny + fz * nz
      if (Math.abs(dot) > 0.999) {
        if (Math.abs(fz) < 0.9) { nx = 0; ny = 0; nz = 1 } else { nx = 1; ny = 0; nz = 0 }
        dot = fx * nx + fy * ny + fz * nz
      }
      // u = forward 投影到法平面，v = nrm × u
      let ux = fx - dot * nx, uy = fy - dot * ny, uz = fz - dot * nz
      const ul = Math.hypot(ux, uy, uz) || 1
      ux /= ul; uy /= ul; uz /= ul
      const vx = ny * uz - nz * uy
      const vy = nz * ux - nx * uz
      const vz = nx * uy - ny * ux
      const nu = nv[0] * ux + nv[1] * uy + nv[2] * uz
      const nvp = nv[0] * vx + nv[1] * vy + nv[2] * vz
      const noiseAngle = nu !== 0 || nvp !== 0 ? Math.atan2(nvp, nu) : 0
      const theta = noiseAngle * tv.scale + tv.offset
      const c = Math.cos(theta), s = Math.sin(theta)
      const dx = ux * c + vx * s + nx * dot
      const dy = uy * c + vy * s + ny * dot
      const dz = uz * c + vz * s + nz * dot
      p.vx += dx * sp
      p.vy += dy * sp
      p.vz += dz * sp
    }
    // [we-scene patch] rotation / angularvelocity 都是 **vec3**：官方 ComputeParticleTangents
    // 用 rotation.xyz 建旋转基（Rz·Rx·Ry），x/y 分量是「精灵朝屏幕里侧倾」——正交投影下
    // 表现为对应轴按 cos 压缩。全库 51/703 个粒子模型写了 x/y（lightshafts 的三轴
    // rotationrandom、leaves5…），旧实现只取 [2] 让这些精灵的侧倾完全没体现。
    if (I.rotation) {
      p.rotX = randExp(I.rotation.min[0], I.rotation.max[0], I.rotation.exp)
      p.rotY = randExp(I.rotation.min[1], I.rotation.max[1], I.rotation.exp)
      p.rot = randExp(I.rotation.min[2], I.rotation.max[2], I.rotation.exp)
    }
    if (I.angularVelocity) {
      p.rotVelX = randExp(I.angularVelocity.min[0], I.angularVelocity.max[0], I.angularVelocity.exp)
      p.rotVelY = randExp(I.angularVelocity.min[1], I.angularVelocity.max[1], I.angularVelocity.exp)
      p.rotVel = randExp(I.angularVelocity.min[2], I.angularVelocity.max[2], I.angularVelocity.exp)
    }
    // 官方 override：`p.angularVelocity *= modifiers.Speed()`（三轴同乘）
    p.rotVelX *= speedMul
    p.rotVelY *= speedMul
    p.rotVel *= speedMul

    // 振荡参数在生成时固化一次（每帧重取会导致抖动）。官方每个激活轴/槽位各做
    // 一次独立 Random（频率、幅度、相位三轴互不相关），相位区间是
    // [phasemin, phasemax + TAU]（Mirage FrequencyValue::GenFrequency）。
    const O = this.ops
    if (O.oscPos) {
      for (let d = 0; d < 3; d++) {
        if (!O.oscPos.mask[d]) continue
        p.oscPFreq[d] = rand(O.oscPos.freqMin, O.oscPos.freqMax)
        p.oscPAmp[d] = rand(O.oscPos.scaleMin, O.oscPos.scaleMax)
        p.oscPPhase[d] = rand(O.oscPos.phaseMin, O.oscPos.phaseMax + TAU)
      }
    }
    if (O.oscAlpha) {
      p.oscAFreq = rand(O.oscAlpha.freqMin, O.oscAlpha.freqMax)
      p.oscAAmp = [O.oscAlpha.scaleMin, O.oscAlpha.scaleMax]
      p.oscAPhase = rand(O.oscAlpha.phaseMin, O.oscAlpha.phaseMax + TAU)
    }
    if (O.oscSize) {
      p.oscSFreq = rand(O.oscSize.freqMin, O.oscSize.freqMax)
      p.oscSAmp = [O.oscSize.scaleMin, O.oscSize.scaleMax]
      p.oscSPhase = rand(O.oscSize.phaseMin, O.oscSize.phaseMax + TAU)
    }
    if (O.turbulence.length) {
      const t0 = O.turbulence[0]
      p.turbSpeed = rand(t0.speedMin, t0.speedMax)
      p.turbPhase = rand(t0.phaseMin, t0.phaseMax)
    }

    // 序列帧：randomframe 随机起始帧，否则按生命进度推进
    if (this.frameCount > 1) {
      p.frame = this.animationMode === 'randomframe' ? Math.floor(Math.random() * this.frameCount) : 0
    }
    p.frameB = p.frame
    p.frameMix = 0

    // 世界空间系统（flags bit0）：在**生成时**一次性把位置/速度/朝向变换到世界
    // 坐标（官方 IsNew 分支 world_from_spawn_space），之后模拟与渲染都不再跟随
    // 图层原点。eventfollow 子级此时 origin 已 _syncFollow 到父粒子当前世界位置，
    // 所以每颗粒子出生在父粒子当时所在处 —— 旧粒子留在旧位置，rope 才能把
    // 父粒子的波动历史连成冻结在世界里的波形（1425503532 Pac-Man 光束）。
    if (this.worldSpace) {
      const c = Math.cos(this.angleZ)
      const s = Math.sin(this.angleZ)
      const lx = p.x * this.scaleX
      const ly = p.y * this.scaleY
      p.x = this.originX + lx * c - ly * s
      p.y = this.originY + lx * s + ly * c
      const vx = p.vx * this.scaleX
      const vy = p.vy * this.scaleY
      p.vx = vx * c - vy * s
      p.vy = vx * s + vy * c
      p.vz = p.vz * (this.scaleZ || 1)
      // 注意：精灵自转不加图层角——worldspace 几何整体跳过模型矩阵
      // （官方只在 spawn 时旋位置/速度），加了会让非零 angles 的图层精灵偏转。
    }

    p.bx = p.x
    p.by = p.y
    p.bz = p.z
    if (p.trail) {
      // 轨迹初始化为当前位置，避免新粒子拖出一条从原点来的长尾
      for (let i = 0; i < p.trail.length; i += 3) {
        p.trail[i] = p.x
        p.trail[i + 1] = p.y
        p.trail[i + 2] = p.z
      }
      p.trailClock = 0
      p.trailShifts = 0
    }

    this._aliveCount++
    // eventspawn 子级：父粒子**生成**即触发（位置 = 父粒子出生点，见 onParentViewEvent）
    if (this._eventChildren.length) this._notifyChildren('spawn', p)
    return p
  }


  updateParticle(p, dt) {
    p.age += dt
    if (p.age >= p.life) {
      // eventdeath 子级：在父粒子**死亡点**爆发（位置要趁 p 还没被回收时取）
      if (this._eventChildren.length) this._notifyChildren('death', p)
      p.alive = false
      this._aliveCount--
      return
    }
    const lt = p.age / p.life // 生命进度 0..1
    const O = this.ops

    // --- 力 / 速度 ---
    if (O.movement) {
      p.vx += O.movement.gravity[0] * dt
      p.vy += O.movement.gravity[1] * dt
      p.vz += O.movement.gravity[2] * dt
      if (O.movement.drag > 0) {
        // 指数衰减，dt 无关（线性 1-drag*dt 在大 dt 下会变成负数使速度反向）
        const d = Math.exp(-O.movement.drag * dt)
        p.vx *= d
        p.vy *= d
        p.vz *= d
      }
    }
    if (O.angularMovement) {
      // 官方 angularmovement：`acc = DragForce(GetAngular(p), drag) + force`（DragForce = -v*drag）
      // 再 `AngularAccelerate(acc, dt)`（= angularVelocity += acc*dt）。三轴同式；
      // 旧实现只做 z，且用 exp(-drag*dt) 近似（Euler 与指数衰减在小 dt 下差别极小）。
      const f = O.angularMovement.force
      const drag = O.angularMovement.drag || 0
      p.rotVelX += (-p.rotVelX * drag + (f[0] || 0)) * dt
      p.rotVelY += (-p.rotVelY * drag + (f[1] || 0)) * dt
      p.rotVel += (-p.rotVel * drag + (f[2] || 0)) * dt
    }

    // 湍流：噪声场加速度（雪花飘、烟雾扰动）
    for (const t of O.turbulence) {
      const ts = t.timeScale || 1
      const nv = noiseVec3(
        p.bx * t.scale,
        p.by * t.scale,
        this.simTime * t.scale * ts + p.turbPhase,
        noiseOctaves(3),
        this._nv,
      )
      p.vx += nv[0] * p.turbSpeed * t.mask[0] * dt
      p.vy += nv[1] * p.turbSpeed * t.mask[1] * dt
      p.vz += nv[2] * p.turbSpeed * t.mask[2] * dt
    }

    // 控制点吸引/排斥（scale<0 = 排斥）。官方公式（Mirage ParticleCompiler
    // controlpointattract）：距离 < threshold 时加速度恒为 scale（沿归一化方向），
    // 门限只是开关，力不随距离衰减；threshold<=0 = 全距离生效。
    for (const a of O.attract) {
      let cp = this._cpPos(a.cp)
      if (!cp) continue
      if (this.worldSpace) {
        // 世界空间系统里粒子坐标已是世界坐标，控制点偏移（局部）也要变换到世界
        const w = this.localToWorld(cp[0] + (a.origin[0] || 0), cp[1] + (a.origin[1] || 0))
        cp = [w[0], w[1], cp[2]]
        const dx = cp[0] - p.x
        const dy = cp[1] - p.y
        const dist = Math.hypot(dx, dy)
        if (dist < 1e-3) continue
        if (a.threshold > 0 && dist >= a.threshold) continue
        const f = (a.scale * dt) / dist
        p.vx += dx * f
        p.vy += dy * f
        continue
      }
      const dx = cp[0] + a.origin[0] - p.x
      const dy = cp[1] + a.origin[1] - p.y
      const dist = Math.hypot(dx, dy)
      if (dist < 1e-3) continue
      if (a.threshold > 0 && dist >= a.threshold) continue
      const f = (a.scale * dt) / dist
      p.vx += dx * f
      p.vy += dy * f
    }

    // 涡流：绕轴的切向速度。中心相对控制点（缺省 CP0 = 系统原点）。
    for (const v of O.vortex) {
      const base = this._cpPos(v.cp) || [0, 0, 0]
      const dx = p.x - (base[0] + v.offset[0])
      const dy = p.y - (base[1] + v.offset[1])
      const dist = Math.hypot(dx, dy)
      if (dist < 1e-3) continue
      const span = v.distanceOuter - v.distanceInner
      const k = span > 0 ? Math.min(1, Math.max(0, (dist - v.distanceInner) / span)) : 0
      // 音频门控（_step 每帧存 _audioLevel）：响度低时涡流停转
      const vK = v.audioMode ? audioGate(v.audioBounds, this._audioLevel || 0) : 1
      const speed = v.speedInner + (v.speedOuter - v.speedInner) * k
      // 切向（绕 z 轴）：方向 = -axis×radial（对齐官方/Mirage/open-wallpaper-engine；
      // axis=(0,0,1) 时为 (dy,-dx)）
      p.vx += (dy / dist) * speed * dt * vK
      p.vy += (-dx / dist) * speed * dt * vK
    }

    // remapvalue：噪声重映射到速度/速率
    for (const rm of O.remap) {
      const s = rm.inputScale || 1
      const nv = noiseVec3(p.bx * 0.01 * s, p.by * 0.01 * s, this.simTime * 0.1, noiseOctaves(rm.fn === 'fbmnoise' ? 4 : 2), this._nv)
      if (rm.output === 'velocity') {
        for (let i = 0; i < 3; i++) {
          const t = (nv[i] + 1) / 2
          const val = rm.rangeMin[i] + (rm.rangeMax[i] - rm.rangeMin[i]) * t
          if (i === 0) p.vx = val
          else if (i === 1) p.vy = val
          else p.vz = val
        }
      } else if (rm.output === 'speed') {
        const t = (nv[0] + 1) / 2
        const mul = rm.rangeMin[0] + (rm.rangeMax[0] - rm.rangeMin[0]) * t
        const len = Math.hypot(p.vx, p.vy) || 1
        p.vx = (p.vx / len) * mul
        p.vy = (p.vy / len) * mul
      }
    }

    // vortex_v2：环形涡流。绕 CP 在 ringRadius 环上旋转，带内的粒子被
    // speedOuter 卷起；ringPullDistance 内的粒子额外获得指向环的径向拉力
    // （magic_vortex_orb：粒子被吸到环上沿环高速转）。
    for (const v of O.vortex2) {
      const base = this._cpPos(v.cp) || [0, 0, 0]
      const dx = p.x - base[0]
      const dy = p.y - base[1]
      const dist = Math.hypot(dx, dy)
      if (dist < 1e-3) continue
      const span = Math.max(1e-6, v.distanceOuter - v.distanceInner)
      const k = Math.min(1, Math.max(0, (dist - v.distanceInner) / span))
      const speed = v.speedInner + (v.speedOuter - v.speedInner) * k
      p.vx += (dy / dist) * speed * dt
      p.vy += (-dx / dist) * speed * dt
      // 拉向环（在 ringPullDistance 内、且不在环带宽内时）
      if (v.ringRadius > 0 && v.ringPullDistance > 0) {
        const toRing = v.ringRadius - dist
        if (Math.abs(toRing) > v.ringWidth && Math.abs(toRing) < v.ringPullDistance) {
          const pull = (toRing / Math.max(1, v.ringPullDistance)) * v.speedOuter
          p.vx += (dx / dist) * pull * dt
          p.vy += (dy / dist) * pull * dt
        }
      }
    }

    // reducemovementnearcontrolpoint：CP 邻域内速度向 0 衰减。
    // reductionInner 是千分比（1000 = 完全静止）；distanceInner 内满阻尼，
    // distanceInner..Outer 线性过渡到 0。
    for (const r of O.reduceNearCp) {
      const cp = this._cpPos(r.cp)
      if (!cp) continue
      const d = Math.hypot(p.x - cp[0], p.y - cp[1])
      let damp = 0
      if (d <= r.distanceInner) damp = r.reductionInner
      else if (d < r.distanceOuter && r.distanceOuter > r.distanceInner) {
        damp = r.reductionInner * (1 - (d - r.distanceInner) / (r.distanceOuter - r.distanceInner))
      }
      if (damp > 0) {
        const f = Math.exp(-damp * dt)
        p.vx *= f
        p.vy *= f
        p.vz *= f
      }
    }

    // collisionquad / collisionplane：法向止速 + 位置夹回。
    // 取 size 的主轴为平面静止轴（quad 的另一轴若是长度则做双向夹）。
    for (const c of O.collision) {
      const o = c.origin
      const sx = c.size[0], sy = c.size[1]
      // 选 size 里"面位置"语义：origin 给出面坐标，粒子越过则停。
      // quad（闪电地面常见 origin "0 -300 0" size "4000 200"）：y 越过 -300 夹住。
      if (sy !== 0 && p.y < o[1]) {
        p.y = o[1]
        if (p.vy < 0) p.vy = 0
      }
      if (sx !== 0 && Math.abs(p.x - o[0]) > Math.abs(sx) / 2) {
        // quad 横向边界（很宽，通常不触发）
        if (p.x < o[0]) { p.x = o[0] - Math.abs(sx) / 2; if (p.vx < 0) p.vx = 0 }
        else { p.x = o[0] + Math.abs(sx) / 2; if (p.vx > 0) p.vx = 0 }
      }
    }

    // maintaindistancebetweencontrolpoints：把粒子轻拉回 CP 折线最近点
    // （闪电束沿两 CP 连线分布，不飞散）。只对有 ≥2 个有效 CP 的系统生效。
    if (O.maintainDistance) {
      let bx = 0, by = 0, best = Infinity
      for (let ci = 0; ci < this.controlPoints.length - 1; ci++) {
        const a = this._cpPos(this.controlPoints[ci].id)
        const b = this._cpPos(this.controlPoints[ci + 1].id)
        if (!a || !b) continue
        const ex = b[0] - a[0], ey = b[1] - a[1]
        const el2 = ex * ex + ey * ey || 1
        let t = ((p.x - a[0]) * ex + (p.y - a[1]) * ey) / el2
        t = Math.min(1, Math.max(0, t))
        const qx = a[0] + ex * t, qy = a[1] + ey * t
        const d = (p.x - qx) ** 2 + (p.y - qy) ** 2
        if (d < best) { best = d; bx = qx; by = qy }
      }
      if (best < Infinity) {
        const f = Math.min(1, 4 * dt) // 软拉回，不硬钉
        p.vx += (bx - p.x) * f / Math.max(dt, 1e-4)
        p.vy += (by - p.y) * f / Math.max(dt, 1e-4)
      }
    }

    // capvelocity：速度幅值夹到 maxspeed（blendin 按生命周期比例渐入）。
    if (O.capVelocity && O.capVelocity.maxSpeed > 0) {
      const cv = O.capVelocity
      let k = 1
      if (cv.blendInEnd > cv.blendInStart) {
        k = Math.min(1, Math.max(0, (p.age / Math.max(1e-4, p.life) - cv.blendInStart) / (cv.blendInEnd - cv.blendInStart)))
      }
      if (k > 0) {
        const sp = Math.hypot(p.vx, p.vy, p.vz)
        const limit = cv.maxSpeed / Math.max(1e-4, k) // k 小时放宽限速（渐入）
        if (sp > limit) {
          const f = limit / sp
          p.vx *= f; p.vy *= f; p.vz *= f
        }
      }
    }

    // --- 积分 ---
    p.bx += p.vx * dt
    p.by += p.vy * dt
    p.bz += p.vz * dt
    p.rotX += p.rotVelX * dt
    p.rotY += p.rotVelY * dt
    p.rot += p.rotVel * dt

    // 振荡位移叠加在基准位置上（不回写基准，否则与运动互相累加发散）。
    // 官方 oscillateposition（Mirage ParticleCompiler）：时间基是粒子年龄；
    // 频率字段直接是角频率 w（GetMove: del=-scale*w*sin(w*age+phase)*dt），
    // 积分得 offset = scale*(cos(w*age+phase) - cos(phase))，age=0 时为 0；
    // 三轴各自独立的频率/幅度/相位，mask[d]<0.01 的轴跳过。
    p.x = p.bx
    p.y = p.by
    p.z = p.bz
    if (O.oscPos) {
      const m = O.oscPos.mask
      const age0 = p.age
      for (let d = 0; d < 3; d++) {
        if (!(m[d] >= 0.01)) continue
        const w = p.oscPFreq[d]
        const ph = w * age0 + p.oscPPhase[d]
        const off = p.oscPAmp[d] * (Math.cos(ph) - Math.cos(p.oscPPhase[d]))
        if (d === 0) p.x += off
        else if (d === 1) p.y += off
        else p.z += off
      }
    }

    // positionoffsetrandom：随时间缓变的随机位移（闪电束抖动）。
    // distance=位移半径(px)、timescale=抖动速率；每粒子种子保证各点独立。
    if (O.posOffsetRandom && O.posOffsetRandom.distance > 0) {
      const por = O.posOffsetRandom
      const tt = this.simTime * (por.timeScale || 1)
      const s0 = p.seed * 100
      const amp = por.distance
      p.x += (vnoise3(s0, tt * 0.3, 0) - 0.5) * 2 * amp
      p.y += (vnoise3(0, s0, tt * 0.3) - 0.5) * 2 * amp
    }

    // --- 尺寸 ---
    let size = p.baseSize
    if (O.sizeChange) {
      const sc = O.sizeChange
      const span = sc.endTime - sc.startTime
      const k = span > 0 ? Math.min(1, Math.max(0, (lt - sc.startTime) / span)) : lt >= sc.startTime ? 1 : 0
      size *= sc.startValue + (sc.endValue - sc.startValue) * k
    }
    if (O.oscSize) {
      // 官方 GetScale：(cos(w*age+phase)+1)/2 在 scaleMin..scaleMax 间插值
      const ph = p.oscSFreq * p.age + p.oscSPhase
      size *= p.oscSAmp[0] + ((Math.cos(ph) + 1) * 0.5) * (p.oscSAmp[1] - p.oscSAmp[0])
    }
    p.size = size

    // --- 颜色 ---
    // instanceoverride 的 color/colorn 优先级高于内置 colorchange 调色（如 3543723414 野火
    // preset 自带橙红 colorchange，但实例覆写为青蓝 colorn）
    if (O.colorChange && !this._ov.color) {
      const cc = O.colorChange
      const span = cc.endTime - cc.startTime
      const k = span > 0 ? Math.min(1, Math.max(0, (lt - cc.startTime) / span)) : lt >= cc.startTime ? 1 : 0
      // startvalue 缺省时以粒子自身初始色为起点
      const s0 = cc.startValue || [p.baseR, p.baseG, p.baseB]
      p.r = s0[0] + (cc.endValue[0] - s0[0]) * k
      p.g = s0[1] + (cc.endValue[1] - s0[1]) * k
      p.b = s0[2] + (cc.endValue[2] - s0[2]) * k
    }

    // --- 透明度 ---
    let a = p.baseAlpha
    if (O.alphaFade) {
      // fadeintime / fadeouttime 是生命比例：[0,fadeIn] 淡入，[fadeOut,1] 淡出
      const fi = O.alphaFade.fadeIn
      const fo = O.alphaFade.fadeOut
      if (fi > 0 && lt < fi) a *= lt / fi
      if (fo < 1 && lt > fo) a *= Math.max(0, (1 - lt) / (1 - fo))
    } else if (!O.alphaChange && !this.ropeRenderer) {
      // 无任何 alpha 算子时给一条温和的默认包络，避免粒子突然出现/消失。
      // rope 渲染器不走这条（官方 alpha 恒为初始值）：绳的新旧端淡入淡出完全由
      // 贴图 v 渐变表达（v=0 亮端对新生点、v=1 透明端对最老点），自加包络会把
      // 本该最亮的新生端（1425503532 Pac-Man 光束头）压暗，并让老端叠乘两次。
      if (lt < 0.1) a *= lt / 0.1
      else if (lt > 0.85) a *= (1 - lt) / 0.15
    }
    if (O.alphaChange) {
      const ac = O.alphaChange
      const span = ac.endTime - ac.startTime
      const k = span > 0 ? Math.min(1, Math.max(0, (lt - ac.startTime) / span)) : lt >= ac.startTime ? 1 : 0
      a *= ac.startValue + (ac.endValue - ac.startValue) * k
    }
    if (O.oscAlpha) {
      // 官方 GetScale：(cos(w*age+phase)+1)/2 在 scaleMin..scaleMax 间插值
      const ph = p.oscAFreq * p.age + p.oscAPhase
      a *= p.oscAAmp[0] + ((Math.cos(ph) + 1) * 0.5) * (p.oscAAmp[1] - p.oscAAmp[0])
    }
    p.alpha = Math.max(0, a)

    // 序列帧推进（非 randomframe 时按生命进度走完一轮）。
    // [we-scene patch] 同时给出**下一帧与混合权重**（官方 ComputeSpriteFrame：
    // currentFrame = floor(lifetime*numFrames)、nextFrame = min(n-1, cur+1)、
    // frameBlend = frac(lifetime*numFrames)），帧间连续过渡而不是硬切。
    if (this.frameCount > 1 && this.animationMode !== 'randomframe') {
      const ff = lt * this.frameCount
      const a = Math.min(this.frameCount - 1, Math.floor(ff))
      p.frame = a
      p.frameB = Math.min(this.frameCount - 1, a + 1)
      p.frameMix = this.frameBlend ? Math.min(1, Math.max(0, ff - a)) : 0
    }

    // 轨迹采样：按 Rope Trail Length（秒）把当前位置推进历史环。
    // 旧实现每帧挪一格 → 尾迹时长 ≈ segments/fps；segments 还被算成 2，
    // length=0.5 的雨丝只剩两帧间距（3792881540）。
    if (p.trail) {
      const tr = p.trail
      const step = this.trailSampleDt
      if (step > 0) {
        p.trailClock = (p.trailClock || 0) + dt
        let shifts = 0
        const cap = this.trailSegments || 8
        while (p.trailClock >= step && shifts < cap) {
          p.trailClock -= step
          shifts++
          p.trailShifts = Math.min(cap, (p.trailShifts || 0) + 1)
          for (let i = tr.length - 3; i >= 3; i -= 3) {
            tr[i] = tr[i - 3]
            tr[i + 1] = tr[i - 2]
            tr[i + 2] = tr[i - 1]
          }
        }
      }
      // 头节点始终贴当前点，避免采样间隙里尖端停住
      tr[0] = p.x
      tr[1] = p.y
      tr[2] = p.z
    }
  }

  // 控制点当前位置（局部空间）
  _cpPos(id) {
    const cp = this.controlPoints.find((c) => c.id === id)
    if (!cp) return null
    if (cp.lockToPointer) {
      if (!this.pointer) return null
      return [this.pointer.x + cp.offset[0], this.pointer.y + cp.offset[1], cp.offset[2]]
    }
    return cp.offset
  }


  advance(dt, audio) {
    if (this.paused || !this.visible) return
    // instanceoverride.rate：仿真时间缩放（播放速率）。所有 spawn/算子/寿命都按仿真 dt 推进，
    // 故 rate<1 时发射变慢、粒子墙钟寿命按 1/rate 拉长，稳态存活更多（对齐 Mirage）。
    dt = dt * (this.timeScale === undefined ? 1 : Math.max(0, this.timeScale))
    this._syncFollow()
    // starttime 预热：首帧一次性快进，让场景一打开就有稳定的粒子分布
    if (!this._warmed) {
      this._warmed = true
      if (this.startTime > 0) {
        const step = 1 / 30
        const wantSteps = Math.min(900, Math.round(this.startTime / step))
        // [we-scene patch 3509806978] 预热步数必须按池规模设预算，不能对
        // maxCount=20000 的系统也跑满 450 步。starttime=15 的「细节雪」被
        // instanceoverride.count=5000 放大到 360×5000（截断 20000）后，450 步
        // 每步都线性扫全池（fill 的存活计数 + spawn 环形查找 + update 全量），
        // 单次 advance 实测 56.6s，4 个雪系统串行把首帧推到 145s，整个测试台卡死。
        // 实测雪系统只需 ~25 步（0.8s 模拟）就到稳态满池（lifetime 8~20s +
        // rate=25×countMul），多跑的步数纯属重复扫池。预算口径 = 步数×池规模，
        // 上限取 2.4e5「粒子步」：
        //   - 常规系统（池 ≤ 800）：wantSteps 不变，预热完整（观感零回归）；
        //   - 巨型池（20000）：压到 12 步（≈0.4s 模拟），单系统预热亚秒级；
        //   - 中间规模线性插值。
        // 巨型池通常伴生巨大的 countMul（雪被 instanceoverride.count=5000 放大），
        // 其发射率同样被放大，12 步内生成量已足以铺满；少跑的只是「确认稳态」的
        // 冗余扫池。正确性不受影响——最终粒子分布由 spawn/update 决定。
        const PARTICLE_STEP_BUDGET = 240_000
        const stepsByBudget = Math.max(1, Math.floor(PARTICLE_STEP_BUDGET / Math.max(1, this.maxCount)))
        const steps = Math.min(wantSteps, stepsByBudget)
        for (let i = 0; i < steps; i++) this._step(step)
      }
    }
    this._step(dt, audio)
  }

  _step(dt, audio) {
    this.simTime += dt
    // 音频快照：level = 整体响度 0..1（render/audio.js 的模拟频谱；离线/无音频时为 0）
    const level = audio && Number.isFinite(audio.level) ? Math.max(0, Math.min(1, audio.level)) : 0
    this._audioLevel = level
    // 事件子级（eventspawn / eventdeath）的发射完全由父粒子事件驱动，走不了下面的
    // 自动分支 —— 自动分支会让它在装配首帧于图层 origin 白爆一次
    //（2131872317 的三个烟花的 8500 颗爆开此前就是「开局闪一下、之后再无」）。
    if (this._eventParent) {
      this._stepEventChild(dt)
    } else for (const em of this.emitters) {
      // delay / duration / 周期发射：窗口外整个发射器不动（含爆发与维持池满）
      const budget = emitterBudget(em.timing, this.simTime)
      if (budget <= 0) continue
      // instantaneous：一次性爆发 N 个（烟花/冲击波）
      if (em.instantaneous > 0 && !em._burst) {
        em._burst = true
        const nb = Math.min(em.instantaneous, this.maxCount, budget)
        for (let i = 0; i < nb; i++) this.spawn(em)
        emitterSpent(em.timing, nb)
      }
      // 无 rate 的常驻场：维持池满（粒子按 lifetime 自然回收，补充维持总量恒定）。
      // 这类发射器没有 rate 来自然限流，总量完全由 maxcount 决定，而 maxcount 是
      // 作者在编辑器里填的「预算上限」而非期望值 —— 同一个 dust_motes_0 预设在 7 个
      // 场景里都是 128，只有 2370927443 被改成 100000。WE 靠 GPU 预算实际压制它；
      // 照搬会画出近两万颗尘埃（占该场景粒子总量的 82%），既拖慢渲染又让画面糊成一片。
      // 故按同预设的常见量级封顶，更接近真实观感。
      if (em.fill) {
        const cap = Math.min(this.maxCount, PARTICLE_FILL_CAP)
        const live = this._aliveCount
        // 单帧补充量也设上限，避免首帧一次性生成造成明显卡顿
        let refill = Math.min(cap - live, 512)
        while (refill-- > 0) this.spawn(em)
        continue
      }
      // 音频驱动发射器（audioprocessingmode）：发射量随响度门控（smoothstep(bounds)）。
      // 有 rate 的按 rate×k 发射；无 rate 的按「池目标量 ∝ k」维持（WE 音频常驻场）。
      if (em.audioDriven) {
        // 优先走与 shader CreateAudioResponse 同源的频段响应（mode/频段/bounds/
        // exponent）；快照没带频段数组（离线合成 audio 只给 level）时退回整体响度门控。
        let k
        if (audio && (audio.left16 || audio.right16)) {
          k = audioResponse(
            { left: audio.left16, right: audio.right16 },
            em.audioMode, em.audioFreqStart, em.audioFreqEnd,
            em.audioBounds, em.audioExponent, 1,
          )
        } else {
          k = audioGate(em.audioBounds, level)
        }
        if (em.rate > 0) {
          const rate = em.rate * k * (this._ov.countMul !== undefined ? this._ov.countMul : 1)
          if (!(rate > 0)) continue
          em._accum = (em._accum || 0) + rate * dt
          let n = Math.floor(em._accum)
          if (n > 0) {
            em._accum -= n
            if (n > this.maxCount) n = this.maxCount
            for (let i = 0; i < n; i++) this.spawn(em)
          }
        } else {
          const target = Math.round(Math.min(this.maxCount, PARTICLE_FILL_CAP) * k)
          const live = this._aliveCount
          let refill = Math.min(target - live, 256)
          while (refill-- > 0) this.spawn(em)
        }
        continue
      }
      // 发射率受 count 倍率影响；rate（instanceoverride）是仿真时间缩放，已作用于 dt
      const rate =
        em.rate *
        (this._ov.countMul !== undefined ? this._ov.countMul : 1)
      if (!(rate > 0)) continue
      // 累加器必须**按发射器各存一份**：低速发射器（如光轴 rate=0.3/s）每帧只累加
      // 0.005 颗，需要几百帧才凑够 1 颗。若与其它发射器共用一个累加器，
      // 高速发射器会在每帧把整数部分取走，低速发射器的零头被反复清掉、永远发不出粒子
      // （2885492021 的光轴存活数只降不升，看起来就是"几根固定不动的光柱"）。
      em._accum = (em._accum || 0) + rate * dt
      let n = Math.floor(em._accum)
      if (n > 0) {
        em._accum -= n
        // 单帧生成上限：rate 可达 15000/s，掉帧时累积量会瞬间打满池子
        if (n > this.maxCount) n = this.maxCount
        if (n > budget) n = budget
        for (let i = 0; i < n; i++) this.spawn(em)
        emitterSpent(em.timing, n)
      }
    }
    const pool = this.pool
    for (let i = 0; i < pool.length; i++) {
      if (pool[i].alive) this.updateParticle(pool[i], dt)
    }
  }

  /**
   * 事件子级的发射：只做两件事 —— 消费父粒子事件排下的爆发点，推进挂在父粒子上
   * 的 rate / 「维持池满」发射器。两者的位置都是**父粒子的当前位置**。
   */
  _stepEventChild(dt) {
    // 本系统坐标系跟着父图层走（父层被脚本/动画挪走时子级不能留在原地）
    this._syncEventOrigin()
    const q = this._burstQueue
    if (q.length) {
      this._burstQueue = []
      for (const at of q) this._burstAt(at)
    }
    if (!this._bound.length) return
    const keep = []
    for (const b of this._bound) {
      const p = b.particle
      // 父粒子已死、槽位被复用（seq 变了），或父系统重建过池（代数变了）→ 释放
      if (!p.alive || p.seq !== b.seq || b.parent._poolGen !== b.poolGen) continue
      const w = b.parent.localToWorld(p.x, p.y)
      const l = this.worldToLocal(w[0], w[1])
      b.pos[0] = l[0]
      b.pos[1] = l[1]
      b.pos[2] = p.z
      this._emitBound(b, dt)
      keep.push(b)
    }
    this._bound = keep
  }

  /**
   * [we-scene patch 2026-09-28] 脚本一次性爆发 n 颗（WE `layer.emitParticles(n)`）。
   *
   * 与 `_burstAt` 的区别：`_burstAt` 放的是**发射器自己声明的** instantaneous 颗
   * （几何/效果随时间自播用），这里颗数由脚本给（柯比吃食物 20/50 颗、撞击 3/10 颗）。
   * 位置/方向/尺寸/寿命的随机化完全走 spawn()，与常规发射同源，所以视觉上是
   * 「该发射器喷了一簇」，不是另画一套。
   *
   * 只看常规发射器（`_bound` 是事件子发射器的绑定项，由父粒子事件驱动，不该被脚本引爆）。
   * 池满时 spawn 返回 null，这里按实际生成数返回，不循环重试（避免脚本里一次 50 颗
   * 卡住整帧）。
   */
  emitBurst(count) {
    const n = Math.max(0, Math.min(4096, Math.floor(Number(count) || 0)))
    if (!n) return 0
    const ems = (this.emitters || []).filter((em) => em && em.kind !== undefined)
    if (!ems.length) return 0
    let made = 0
    for (let i = 0; i < n; i++) {
      const em = ems[i % ems.length]
      if (this.spawn(em, ZERO3)) made++
    }
    return made
  }

  // 在指定基点（本系统局部坐标）爆发：该发射器的 instantaneous 颗全放出去
  _burstAt(at) {
    for (const em of this.emitters) {
      if (!(em.instantaneous > 0)) continue
      const n = Math.min(em.instantaneous, this.maxCount)
      for (let i = 0; i < n; i++) if (!this.spawn(em, at)) break
    }
  }

  _emitBound(b, dt) {
    const em = b.em
    if (b.cap > 0) {
      // 「维持池满」型（无 rate / instantaneous）：官方每个父粒子一个实例、各自一份池，
      // 故配额按**本实例**算，父粒子一死就释放（Shooting Star 的 Flare 就是这样
      // 挂在流星头上的一团光晕）。
      let live = 0
      const keep = []
      for (const e of b.parts) {
        if (e.p.alive && e.p.seq === e.seq) {
          live++
          keep.push(e)
        }
      }
      b.parts = keep
      let want = Math.min(b.cap - live, 32)
      while (want-- > 0) {
        const p = this.spawn(em, b.pos)
        if (!p) break
        b.parts.push({ p, seq: p.seq })
      }
      return
    }
    const mul = (this._ov.countMul !== undefined ? this._ov.countMul : 1)
    const rate = em.rate * mul
    if (!(rate > 0)) return
    b.accum = (b.accum || 0) + rate * dt
    let n = Math.floor(b.accum)
    if (n <= 0) return
    b.accum -= n
    if (n > this.maxCount) n = this.maxCount
    for (let i = 0; i < n; i++) if (!this.spawn(em, b.pos)) break
  }


  // viewProj：场景投影矩阵；projH 用于 y 翻转（世界 y 向下 → 投影空间）
  /**
   * [we-scene patch 2026-10-03] 用**粒子材质自己的 shader** 画（F44）。
   *
   * 顶点流按官方 `common_particles.h` 的约定：每颗粒子 6 个顶点（两个三角形，
   * 角点 uv ∈ {0,1}²，`ComputeParticlePosition` 里减 0.5 展开成对称 quad），
   * 每顶点 13 float：a_Position(3) + a_TexCoordVec4(4: uv.xy, rot.z, size) +
   * a_Color(4) + a_TexCoordC2(2: rot.x, rot.y)。位置/尺寸/颜色与内置精灵路径**同源**
   * （同一个 toWorld/sizePx/bright），所以两条路径的几何完全一致，差别只在着色。
   *
   * 矩阵要**转置上传**：官方 shader 写 `mul(vec4(p,1), g_ModelViewProjectionMatrix)`
   * （HLSL 行向量），转译后是 `transpose(M) * p`（F22），喂 viewProj 的转置才等价。
   * 返回值 false = 这一帧放弃材质路径（缺属性/缺程序），交给下面的内置路径。
   */
  _renderMaterialShader(gl, entry, viewProj, pool, toWorld, sizePx, bright) {
    const prog = entry && entry.prog
    if (!prog) return false
    // 属性按名取位置（程序是通用效果程序构建器编的，不预设 location）
    const locPos = gl.getAttribLocation(prog, 'a_Position')
    const locUv = gl.getAttribLocation(prog, 'a_TexCoordVec4')
    const locCol = gl.getAttribLocation(prog, 'a_Color')
    const locRot = gl.getAttribLocation(prog, 'a_TexCoordC2')
    if (locPos < 0 || locUv < 0) return false
    let live = 0
    for (let i = 0; i < pool.length; i++) if (pool[i].alive) live++
    if (!live) return false
    const STRIDE = 13 // float/顶点
    const need = live * 6 * STRIDE
    if (!this._matData || this._matData.length < need) this._matData = new Float32Array(Math.max(need, 4096))
    const data = this._matData
    let k = 0
    for (let i = 0; i < pool.length; i++) {
      const p = pool[i]
      if (!p.alive) continue
      const c = toWorld(p.x, p.y)
      // 官方几何把 `size` 当**半宽**用（引擎喂进顶点流的 `a_TexCoordVec4.w` 是
      // `p.size * 0.5`，见本文件 render() 里「官方几何 size=p.size*0.5」那条注释与
      // 内置精灵 shader 的 a_stretchFrame 标定）——直接喂 size 会让每个 quad 大一倍，
      // 满屏粒子糊成一片（实测：整帧橙红一团、看不到独立光斑）。
      const size = sizePx(p.size) * 0.5
      const rz = p.rot || 0
      const rx = p.rotX || 0
      const ry = p.rotY || 0
      const cr = p.r * bright
      const cg = p.g * bright
      const cb = p.b * bright
      // 两个三角形：(0,0)-(1,0)-(0,1) 与 (1,0)-(1,1)-(0,1)
      for (let v = 0; v < 6; v++) {
        const u = v === 1 || v === 3 || v === 4 ? 1 : 0
        const vv = v === 2 || v === 4 || v === 5 ? 1 : 0
        data[k++] = c[0]
        data[k++] = c[1]
        data[k++] = p.z + (this.worldSpace ? 0 : (this.originZ || 0))
        data[k++] = u
        data[k++] = vv
        data[k++] = rz
        data[k++] = size
        data[k++] = cr
        data[k++] = cg
        data[k++] = cb
        data[k++] = p.alpha
        data[k++] = rx
        data[k++] = ry
      }
    }
    if (!this._matVbuf) this._matVbuf = gl.createBuffer()
    if (!this._matVao) this._matVao = gl.createVertexArray()
    gl.bindVertexArray(this._matVao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this._matVbuf)
    gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, k), gl.DYNAMIC_DRAW)
    const S = STRIDE * 4
    gl.enableVertexAttribArray(locPos)
    gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, S, 0)
    gl.enableVertexAttribArray(locUv)
    gl.vertexAttribPointer(locUv, 4, gl.FLOAT, false, S, 12)
    if (locCol >= 0) {
      gl.enableVertexAttribArray(locCol)
      gl.vertexAttribPointer(locCol, 4, gl.FLOAT, false, S, 28)
    }
    if (locRot >= 0) {
      gl.enableVertexAttribArray(locRot)
      gl.vertexAttribPointer(locRot, 2, gl.FLOAT, false, S, 44)
    }

    bindParticleFrameTarget(gl)
    gl.useProgram(prog)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture.glTex)
    const set1i = (n, v) => {
      const l = gl.getUniformLocation(prog, n)
      if (l) gl.uniform1i(l, v)
    }
    set1i('g_Texture0', 0)
    const uRes = gl.getUniformLocation(prog, 'g_Texture0Resolution')
    if (uRes) {
      const tw = this.texture.width || 1
      const th = this.texture.height || 1
      gl.uniform4f(uRes, tw, th, 1 / tw, 1 / th)
    }
    // 矩阵：官方 mul(v, M) 行向量 → 转译成 transpose(M)*v，故喂转置（见 F22）。
    // g_ModelMatrix 只被 WORLDBLUR 用来取「世界 z」判模糊；我们的顶点位置已经是
    // 投影空间世界坐标（图层变换已含），再乘图层矩阵会二次施加 ⇒ 给单位阵。
    const uMvp = gl.getUniformLocation(prog, 'g_ModelViewProjectionMatrix')
    if (uMvp) gl.uniformMatrix4fv(uMvp, false, mat4Transpose(viewProj))
    const uModel = gl.getUniformLocation(prog, 'g_ModelMatrix')
    if (uModel) gl.uniformMatrix4fv(uModel, false, IDENTITY4)
    const uR0 = gl.getUniformLocation(prog, 'g_RenderVar0')
    if (uR0) gl.uniform4f(uR0, 0, 0, 0, 0)
    bindParticleMaterialConstants(gl, entry, (this.matShader && this.matShader.constants) || {})

    gl.enable(gl.BLEND)
    if (this.blend === 'additive') gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
    else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.depthMask(false)
    gl.drawArrays(gl.TRIANGLES, 0, live * 6)
    gl.depthMask(true)
    gl.bindVertexArray(null)
    return true
  }

  render(viewProj, width, height, projW, projH) {
    if (!this._ready || !this.visible) return
    if (!this.renderers.length) return
    const gl = this.gl
    if (!this._prog) this._buildProgram(gl)

    const trail = this.trailCfg && this.trailCfg.kind === 'ropetrail' ? this.trailCfg : null
    const spriteTrail = this.trailCfg && this.trailCfg.kind === 'spritetrail' ? this.trailCfg : null
    const rope = this.ropeRenderer
    const segs = particleInstanceSegs(this.trailCfg, this.trailSegments)
    // 每实例 18 float：pos(3) size(1) rot(1) color(4) frame(1) aspect(2) vrange(2)
    //                   frameB+mix(2) rotX+rotY(2)
    const STRIDE = 18
    const pool = this.pool
    // rope：先按发射序收集存活粒子（pool 槽位会循环复用，槽位序 ≠ 发射序）
    let order = null
    if (rope) {
      order = this._ropeOrder
      order.length = 0
      for (let i = 0; i < pool.length; i++) if (pool[i].alive) order.push(pool[i])
      order.sort((a, b) => a.seq - b.seq)
    }
    let live = 0
    if (order) live = order.length
    else for (let i = 0; i < pool.length; i++) if (pool[i].alive) live++
    if (live === 0 || (rope && live < 2)) return

    // ropetrail 按历史点（含 subdivision 样条细分）展开多段；rope 按发射序连 (live-1) 段；其余每粒子 1 个 quad
    const subEst = trail ? Math.max(1, Math.min(8, Math.round(trail.subdivision || 1))) : 1
    const estCount = rope ? Math.max(0, live - 1) : trail ? live * Math.max(1, segs - 1) * subEst : live
    const need = estCount * STRIDE
    if (!this._data || this._data.length < need) this._data = new Float32Array(Math.max(need, 1024))
    let data = this._data
    let k = 0
    const ensure = () => {
      if (k + STRIDE <= data.length) return
      const next = new Float32Array(Math.max(data.length * 2, k + STRIDE))
      next.set(data.subarray(0, k))
      data = this._data = next
    }

    const bright = (Number.isFinite(this._ov.brightness) ? this._ov.brightness : 1) * (this.overbright ?? 1)
    // 世界空间系统的位置/速度在 spawn 时已含图层 origin/scale/angle，渲染端只做
    // 投影翻转（视差偏移仍整体生效）；尺寸也不再乘图层 scale（官方几何 size=p.size*0.5）。
    const ws = this.worldSpace
    const gx = ws ? this._groupXform : null
    const gcsx = gx ? (gx.csx || 1) : 1
    const gcsy = gx ? (gx.csy || 1) : 1
    const acsx = Math.abs(gcsx)
    const acsy = Math.abs(gcsy)
    const minC = Math.min(acsx, acsy) || 1
    const gcang = gx ? (gx.cang || 0) : 0
    const gcos = gx ? Math.cos(-gcang) : 1
    const gsin = gx ? Math.sin(-gcang) : 0
    const sysScale = gx ? (1 / minC) : ws ? 1 : this.sysScale
    // [we-scene patch] 官方公式下 size=100 对 50×50 帧自然得到 50px 宽（100×0.5），
    // 旧实现需要一条「80~120 → 帧长边百分比」的补偿 hack 才等价，已在 quad 映射里
    // 一次性解决（见 setTexture 的 texAspect）。此处只保留图层缩放。
    const sizePx = (s) => Math.abs(s) * sysScale
    // 精灵形状 = 贴图宽高比 × 图层非等比 scale（worldspace 不含图层 scale）
    const stretchX = (gx ? (minC / acsx) : ws ? 1 : this.spriteStretchX) * (this.texAspectX || 1)
    const stretchY = (gx ? (minC / acsy) : ws ? 1 : this.spriteStretchY) * (this.texAspectY || 1)
    const cos = gx ? gcos : ws ? 1 : Math.cos(this.angleZ)
    const sin = gx ? gsin : ws ? 0 : Math.sin(this.angleZ)
    const ox = ws ? (this.parallaxX || 0) : this.originX + (this.parallaxX || 0)
    const oy = ws ? (this.parallaxY || 0) : this.originY + (this.parallaxY || 0)
    const sx = ws ? 1 : this.scaleX
    const sy = ws ? 1 : this.scaleY

    // 局部 → 世界（含图层 origin/scale/angles），再 y 翻转到投影空间
    const toWorld = (lx, ly) => {
      if (gx) {
        const dx = ox + lx - gx.cx
        const dy = oy + ly - gx.cy
        return [
          gx.gw / 2 + (dx * gcos - dy * gsin) / gcsx,
          projH - (gx.gh / 2 + (dx * gsin + dy * gcos) / gcsy),
        ]
      }
      const px = lx * sx
      const py = ly * sy
      return [ox + px * cos - py * sin, projH - (oy + px * sin + py * cos)]
    }

    // [we-scene patch 2026-10-03] 粒子材质自带 shader 时走它（F44）：形变/颜色都由
    // 作者 shader 决定（官方 shimmering_particles 的颜色就整条写在那儿）。程序未就绪
    // 或编译失败时**照常走下面的内置精灵路径**，与模型材质的「首帧异步、失败永久回落」
    // 同策略；rope/trail 渲染器不吃材质 shader（官方 THICKFORMAT 是另一套顶点约定）。
    if (!rope && !trail && !spriteTrail) {
      const matEntry = this._pollMaterialShader()
      if (matEntry) {
        if (this._renderMaterialShader(gl, matEntry, viewProj, pool, toWorld, sizePx, bright)) return
      }
    }

    // Connected mitered TRIANGLE_STRIP for non-refract ropetrail: eliminates radial gap wedges on curved paths.
    if (trail && !(this.refract && this.normalTex && this.normalTex.glTex)) {
      this._renderRopeTrailStrip(gl, viewProj, pool, trail, toWorld, sizePx, bright)
      return
    }

    if (rope) {
      // rope：相邻发射序的两粒子连成一个拉伸段。贴图 u 横跨绳宽（横截面是
      // 「两侧亮边线 + 柔光」），v 沿绳按粒子寿命推进（v=1 是纹理亮端 = 新生端，
      // 随年龄淡到透明端）。逐段重复整张贴图会在粒子间距处出现周期性亮带。
      for (let i = 0; i + 1 < live; i++) {
        const a = order[i]
        const b = order[i + 1]
        const wa = toWorld(a.x, a.y)
        const wb = toWorld(b.x, b.y)
        const dx = wb[0] - wa[0]
        const dy = wb[1] - wa[1]
        const dist = Math.hypot(dx, dy)
        const width = (sizePx(a.size) + sizePx(b.size)) * 0.5
        if (!(width > 0)) continue
        data[k++] = (wa[0] + wb[0]) * 0.5
        data[k++] = (wa[1] + wb[1]) * 0.5
        data[k++] = 0
        data[k++] = width
        // 局部 +y 轴旋到「旧粒子 → 新粒子」方向：(0,1) 旋转后 = (-sin, cos)
        data[k++] = Math.atan2(-dx, dy)
        data[k++] = (a.r + b.r) * 0.5 * bright
        data[k++] = (a.g + b.g) * 0.5 * bright
        data[k++] = (a.b + b.b) * 0.5 * bright
        data[k++] = (a.alpha + b.alpha) * 0.5
        // 实例布局 = a_stretchFrame(stretchX, stretchY, frame) + a_vrange(v0, v1)：
        // stretchX=1（绳宽 = 粒子 size），stretchY 令 quad 长度正好盖住两粒子间距。
        // ⚠ 槽位顺序曾写反成 (frame, stretchX, stretchY) → stretchX=0 → quad 零宽
        // 全部退化（1425503532 光束整条消失）。
        data[k++] = 1
        data[k++] = dist / width
        data[k++] = 0
        // v=0 是贴图第 0 行（亮端，无翻行上传）：新生端 v≈0 亮，老年端 v→1 淡出
        data[k++] = ropeParticleV(a)
        data[k++] = ropeParticleV(b)
        // 帧间混合槽位：rope 段不做帧混合（官方 ropetrail 走 THICKFORMAT 路径）
        data[k++] = 0
        data[k++] = 0
        data[k++] = 0 // rotX
        data[k++] = 0 // rotY
      }
    }
    // ropetrail 与 spritetrail 同构：每颗粒子输出**一个沿当前速度方向**的 quad
    // （官方 genericparticle 的 TRAILRENDERER → ComputeParticleTrailTangents 用
    // velocity 算 right/up；不是沿历史折线的多个 quad）。长度因子：
    //   ropetrail  factor = min(|v|·length, maxLength)（无 minLength）
    //   spritetrail 同款（带 minLength 夹紧）
    // 写一个 quad 实例（18 float）。width=横向像素，along=纵向拉伸倍数，
    // vrange=段两端沿贴图 v 的取值；rope/ropetrail 横向不吃 spriteStretch，直接 stX=1。
    const emitQuad = (cx, cy, rot, width, along, v0, v1, p, frame, stX = stretchX) => {
      ensure()
      data[k++] = cx; data[k++] = cy; data[k++] = 0
      data[k++] = width
      data[k++] = rot
      data[k++] = p.r * bright
      data[k++] = p.g * bright
      data[k++] = p.b * bright
      data[k++] = p.alpha
      data[k++] = stX
      data[k++] = along
      data[k++] = frame
      data[k++] = v0
      data[k++] = v1
      // 下一帧序号 + 帧间混合权重（官方 SPRITESHEETBLEND）
      data[k++] = p.frameB === undefined ? p.frame : p.frameB
      data[k++] = p.frameMix || 0
      // 三轴旋转（rotX/rotY）必须透传，shader 据此建旋转基
      data[k++] = p.rotX || 0
      data[k++] = p.rotY || 0
    }

    for (let i = 0; i < pool.length && !rope; i++) {
      const p = pool[i]
      if (!p.alive) continue

      if (trail && p.trail) {
        forEachRopeTrailQuad(
          p,
          trail,
          this.trailSegments,
          this.trailSampleDt,
          sizePx,
          toWorld,
          (cx, cy, rot, width, along, v0, v1) => emitQuad(cx, cy, rot, width, along, v0, v1, p, p.frame, 1),
        )
      } else if (spriteTrail) {
        const cfg = spriteTrail
        const c = toWorld(p.x, p.y)
        const c2 = toWorld(p.x + p.vx, p.y + p.vy)
        const dvx = c2[0] - c[0], dvy = c2[1] - c[1]
        const w = sizePx(p.size)
        const rot = spriteTrailRotation(dvx, dvy)
        const factor = spriteTrailLengthFactor(
          Math.hypot(p.vx, p.vy), cfg.length, cfg.minLength, cfg.maxLength)
        emitQuad(c[0], c[1], rot, w, factor, 0, 1, p, p.frame)
      } else {
        const c = toWorld(p.x, p.y)
        emitQuad(c[0], c[1], p.rot, sizePx(p.size), stretchY, 0, 1, p, p.frame)
      }
    }

    const drawnCount = (k / STRIDE) | 0
    if (drawnCount === 0) return

    const prog = this._prog
    // [we-scene patch] 显式绑定「最终绘制目标」（MSAA 时是多重采样 FBO，否则
    // 是默认帧缓冲）。历史上不绑、靠残留状态画到画布；MSAA 下残留目标可能是
    // 上一帧某个效果链 FBO，必须钉死。
    bindParticleFrameTarget(gl)
    gl.useProgram(prog.prog)
    gl.bindVertexArray(this._vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this._vbuf)
    gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, k), gl.DYNAMIC_DRAW)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture.glTex)
    gl.uniform1i(prog.uniTex, 0)
    gl.uniformMatrix4fv(prog.uniMvp, false, viewProj)
    const useRefract = this.refract && this.normalTex && this.normalTex.glTex
    if (prog.uniRefract) gl.uniform1i(prog.uniRefract, useRefract ? 1 : 0)
    if (prog.uniAlbedoR8) gl.uniform1i(prog.uniAlbedoR8, this.albedoR8 ? 1 : 0)
    if (useRefract) {
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, this.normalTex.glTex)
      if (prog.uniNormal) gl.uniform1i(prog.uniNormal, 1)
      if (prog.uniNormalPacked) gl.uniform1i(prog.uniNormalPacked, this.normalPacked ? 1 : 0)
      // [we-scene patch] 官方 frag 在 `#if REFRACT` 下**无条件**采画面
      // （`color.rgb *= texSample2D(g_Texture3, refracted)`），与混合模式无关。
      // 旧实现把 additive 排除在外（当时用的是「用画面替换 albedo」的写法，会冲白）；
      // 现在按官方改成 albedo × 顶点色 × 画面 的**相乘**，且空白 albedo 的 alpha 由法线
      // 偏离给出，additive 也能安全采样 —— 直接证据：2464842912 车尾那块被冲白的
      // 加色水花（Splash，Refract Amount=1）在 Mirage 里是暗的场景色。
      // 画布是 alpha:false，copyTexImage2D 必须 RGB8，RGBA8 会 INVALID_OPERATION
      // 并留下全零纹理（见 renderer.js captureBackdrop）。
      const sampleScene = true
      if (prog.uniSampleScene) gl.uniform1i(prog.uniSampleScene, sampleScene ? 1 : 0)
      if (sampleScene) {
        const dw = width || gl.drawingBufferWidth
        const dh = height || gl.drawingBufferHeight
        // 必须在 TEXTURE2 上绑 scene 拷贝：copyTexImage2D 写的是当前 unit，
        // 若仍停在 TEXTURE1 会把法线贴图覆盖掉。
        gl.activeTexture(gl.TEXTURE2)
        if (particleSceneCaptureFn) {
          // [we-scene patch] MSAA 安全路径：由 renderer 代抓「当前已绘制内容」
          // （多重采样缓冲不能 copyTexImage2D，captureBackdrop 内部走 blit）。
          // 抓取会动帧缓冲绑定，拿回纹理后必须重新绑回绘制目标。
          const tex = particleSceneCaptureFn(dw, dh)
          gl.bindTexture(gl.TEXTURE_2D, tex || this.texture.glTex)
          bindParticleFrameTarget(gl)
        } else {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null)
          if (!this._sceneTex) {
            this._sceneTex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, this._sceneTex)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
          } else {
            gl.bindTexture(gl.TEXTURE_2D, this._sceneTex)
          }
          // 尺寸没变时用 copyTexSubImage2D：copyTexImage2D 每次都重新分配存储。
          if (this._sceneW === dw && this._sceneH === dh) {
            gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, dw, dh)
          } else {
            gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB8, 0, 0, dw, dh, 0)
            this._sceneW = dw
            this._sceneH = dh
          }
        }
        if (prog.uniScene) gl.uniform1i(prog.uniScene, 2)
        if (prog.uniResolution) gl.uniform2f(prog.uniResolution, dw, dh)
        if (prog.uniRefractScale) gl.uniform1f(prog.uniRefractScale, Number.isFinite(this.refractAmount) ? this.refractAmount : 0.05)
      } else {
        gl.activeTexture(gl.TEXTURE2)
        gl.bindTexture(gl.TEXTURE_2D, this.texture.glTex)
        if (prog.uniScene) gl.uniform1i(prog.uniScene, 2)
      }
    } else if (prog.uniNormal) {
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, this.texture.glTex)
      gl.uniform1i(prog.uniNormal, 1)
      gl.activeTexture(gl.TEXTURE2)
      gl.bindTexture(gl.TEXTURE_2D, this.texture.glTex)
      if (prog.uniScene) gl.uniform1i(prog.uniScene, 2)
      if (prog.uniSampleScene) gl.uniform1i(prog.uniSampleScene, 0)
    }
    const fd = this._frameUniformData()
    if (fd) {
      gl.uniform1i(prog.uniFrameCount, fd.count)
      gl.uniform4fv(prog.uniFrames, fd.arr)
    } else {
      gl.uniform1i(prog.uniFrameCount, 0)
    }

    gl.enable(gl.BLEND)
    // WE 混合模式：additive 用于发光类（火花/萤火虫/光晕），translucent 是普通 alpha。
    // 贴图是非预乘的，故 alpha 混合用 (SRC_ALPHA, 1-SRC_ALPHA)；
    // additive 也要乘 SRC_ALPHA，否则透明区域会把整块贴图矩形加亮成方块。
    if (this.blend === 'additive') gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
    else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.depthMask(false)

    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, drawnCount)

    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }

  _renderRopeTrailStrip(gl, viewProj, pool, trail, toWorld, sizePx, bright) {
    if (!this._ropeBuilt) this._ropeBuilt = buildRopeTrailProgram(gl)
    let buf = this._ropeData
    if (!buf || buf.length < 4096) buf = this._ropeData = new Float32Array(8192)
    let k = 0
    const pushV = (x, y, r, g, b, a, u, v) => {
      if (k + 8 > buf.length) {
        const next = new Float32Array(buf.length * 2)
        next.set(buf.subarray(0, k))
        buf = this._ropeData = next
      }
      buf[k++] = x; buf[k++] = y
      buf[k++] = r; buf[k++] = g; buf[k++] = b; buf[k++] = a
      buf[k++] = u; buf[k++] = v
    }
    for (let i = 0; i < pool.length; i++) {
      const p = pool[i]
      if (!p.alive || !p.trail) continue
      const cr = p.r * bright, cg = p.g * bright, cb = p.b * bright, ca = p.alpha
      let first = true
      forEachRopeTrailStrip(p, trail, this.trailSegments, this.trailSampleDt, sizePx, toWorld, (lx, ly, rx, ry, v) => {
        if (first) {
          if (k > 0) {
            const o = k - 8
            pushV(buf[o], buf[o + 1], buf[o + 2], buf[o + 3], buf[o + 4], buf[o + 5], buf[o + 6], buf[o + 7])
            pushV(lx, ly, cr, cg, cb, ca, 0, v)
          }
          first = false
        }
        pushV(lx, ly, cr, cg, cb, ca, 0, v)
        pushV(rx, ry, cr, cg, cb, ca, 1, v)
      })
    }
    const vertCount = (k / 8) | 0
    if (vertCount < 4) return

    const built = this._ropeBuilt
    const prog = built.prog
    bindParticleFrameTarget(gl)
    gl.useProgram(prog.prog)
    gl.bindVertexArray(built.vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, built.vbuf)
    gl.bufferData(gl.ARRAY_BUFFER, buf.subarray(0, k), gl.DYNAMIC_DRAW)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture.glTex)
    if (prog.uniTex) gl.uniform1i(prog.uniTex, 0)
    if (prog.uniAlbedoR8) gl.uniform1i(prog.uniAlbedoR8, this.albedoR8 ? 1 : 0)
    if (prog.uniMvp) gl.uniformMatrix4fv(prog.uniMvp, false, viewProj)

    gl.enable(gl.BLEND)
    if (this.blend === 'additive') gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
    else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.depthMask(false)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, vertCount)
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }

  _buildProgram(gl) {
    // GPU 装配已抽至 particle-shaders.js；此处只把产物挂到实例上。
    // 程序与静态 quad 按 GL 上下文共享（同上下文的系统着色器完全相同），
    // 实例缓冲和 VAO 仍是每个系统一份。
    const built = buildParticleProgram(gl)
    this._built = built
    this._quadBuf = built.quadBuf
    this._vbuf = built.vbuf
    this._vao = built.vao
    this._prog = built.prog
    if (!this._nv) this._nv = [0, 0, 0]
  }

  // 序列帧 uv 表（vec4[]：xy=offset zw=scale）。
  // 有 TEXS 用真实帧矩形；否则按 sequencemultiplier 退回 N×N 方格。
  _frameUniformData() {
    if (this._frameData !== undefined) return this._frameData
    let list = this.texFrames
    if (!list && this.sequenceMul > 1) {
      const n = this.sequenceMul
      list = []
      // 只造「消费端读得到的那几项」：uniform 数组是 u_frames[128]，下面是
      // `cap = Math.min(list.length, 128)`，所以 N×N 里第 129 项之后永远无人读取。
      // 语料里 N 最大 500（= 25 万项），按 128 截断后**输出逐字节相同**，
      // 但把「素材可控字段 → 分配量」这条路封死了（未截断时 N 可被构造成 DoS：
      // 实测 N=100000 时这里要造 1e10 个对象 / 273 秒，见 docs/ENGINE-REVIEW-2026-10.md §9.2）。
      const frameCap = 128
      for (let r = 0; r < n && list.length < frameCap; r++)
        for (let c = 0; c < n && list.length < frameCap; c++)
          list.push({ ou: c / n, ov: r / n, su: 1 / n, sv: 1 / n })
    }
    if (!list || list.length === 0) {
      this._frameData = null
      return null
    }
    // 72 帧字符图集（matrix spritesheet 72）超过旧上限 64 会丢末尾字符；
    // 与 shader `u_frames[128]` 对齐。
    const cap = Math.min(list.length, 128)
    const arr = new Float32Array(cap * 4)
    for (let i = 0; i < cap; i++) {
      arr[i * 4] = list[i].ou
      arr[i * 4 + 1] = list[i].ov
      arr[i * 4 + 2] = list[i].su
      arr[i * 4 + 3] = list[i].sv
    }
    this._frameData = { count: cap, arr }
    return this._frameData
  }

  // 诊断用：当前存活粒子数
  liveCount() {
    let n = 0
    for (const p of this.pool) if (p.alive) n++
    return n
  }

  dispose() {
    this.paused = true
    const gl = this.gl
    if (!gl) return
    try {
      if (this._vbuf) gl.deleteBuffer(this._vbuf)
      if (this._matVbuf) gl.deleteBuffer(this._matVbuf)
      if (this._vao) gl.deleteVertexArray(this._vao)
      if (this._matVao) gl.deleteVertexArray(this._matVao)
      // 程序和静态 quad 按上下文共享，引用归零才删。没有共享槽时（旧路径）自己删。
      if (this._built && this._built._slot) releaseParticleProgram(gl, this._built)
      else {
        if (this._quadBuf) gl.deleteBuffer(this._quadBuf)
        if (this._prog && this._prog.prog) gl.deleteProgram(this._prog.prog)
      }
      if (this._ropeBuilt) releaseRopeTrailProgram(gl, this._ropeBuilt)
      if (this._sceneTex) gl.deleteTexture(this._sceneTex)
    } catch (e) {
      /* 上下文可能已丢失 */
    }
    this._prog = null
    this._vbuf = null
    this._quadBuf = null
    this._vao = null
    this._data = null
    this._sceneTex = null
    this._sceneW = 0
    this._sceneH = 0
    this._built = null
    this._ropeBuilt = null
    this._ropeData = null
  }
}
