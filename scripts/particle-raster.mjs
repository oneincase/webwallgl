// 粒子渲染的 CPU 参考光栅器（验证用，不参与运行时渲染）。
//
// 为什么需要它：浏览器里页面一转后台，rAF 被节流、画布停更，逐场景的像素测量就不可靠
// （实测整屏亮度读成 0）。而粒子的正确性恰恰集中在两处纯数值逻辑上：
//   1. 实例数据 → quad 顶点的展开（size / 非等比拉伸 / 旋转 / y 翻转 / 序列帧 uv）；
//   2. additive / translucent 两种混合的叠加结果（是否冲白、是否出现方块边）。
// 这两处都可以在 CPU 上按 shader 的公式逐字复算，得到与 GPU 一致的结论。
//
// 与 render/particles.js 的 _buildProgram 顶点/片元着色器严格对应，改 shader 时需同步改这里。
import { rgbaIsBlankWhite, spriteTrailLengthFactor, spriteTrailRotation, ropeParticleV, forEachRopeTrailStrip } from '../renderer/vendor/we-scene/render/particles.js'

// 采样贴图（双线性，clamp 到边缘；与 GL_LINEAR + CLAMP_TO_EDGE 一致）
function sampleTex(tex, u, v) {
  const { width: w, height: h, rgba } = tex
  const x = u * w - 0.5
  const y = v * h - 0.5
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const fx = x - x0
  const fy = y - y0
  const cx = (i) => (i < 0 ? 0 : i >= w ? w - 1 : i)
  const cy = (i) => (i < 0 ? 0 : i >= h ? h - 1 : i)
  const o00 = (cy(y0) * w + cx(x0)) * 4
  const o10 = (cy(y0) * w + cx(x0 + 1)) * 4
  const o01 = (cy(y0 + 1) * w + cx(x0)) * 4
  const o11 = (cy(y0 + 1) * w + cx(x0 + 1)) * 4
  const out = [0, 0, 0, 0]
  for (let c = 0; c < 4; c++) {
    const a = rgba[o00 + c] * (1 - fx) + rgba[o10 + c] * fx
    const b = rgba[o01 + c] * (1 - fx) + rgba[o11 + c] * fx
    out[c] = a * (1 - fy) + b * fy
  }
  return out
}

// 目标缓冲：Float32 RGB（0..1），便于观察 additive 叠加是否超过 1（过曝）
export function createTarget(width, height, fill) {
  const rgb = new Float32Array(width * height * 3)
  if (fill) {
    for (let i = 0; i < width * height; i++) {
      rgb[i * 3] = fill[0]
      rgb[i * 3 + 1] = fill[1]
      rgb[i * 3 + 2] = fill[2]
    }
  }
  return { width, height, rgb }
}

// 渲染一个粒子系统到目标缓冲。
/**
 * 官方 `ComputeParticleTangents` 的旋转基（与 `particle-shaders.js` 的顶点着色器逐字同构）：
 *   R = Rz · Rx · Ry；right/up 是它的两个轴；正交投影下屏幕形状取它们的 x/y 分量。
 * z 的符号沿用既有标定（652 个纯 z 模型的朝向逐位不能变）：right=(cos rz, sin rz)、
 * up=(-sin rz, cos rz)。导出给 verify-particles 用同一份数学（改一边必改另一边）。
 */
export function particleBasis(rx2, ry2, rz2) {
  const cz = Math.cos(rz2)
  const sz = Math.sin(rz2)
  const cx = Math.cos(rx2)
  const sx = Math.sin(rx2)
  const cy = Math.cos(ry2)
  const sy = Math.sin(ry2)
  return {
    rx: cz * cy - sz * sx * sy,
    ry: sz * cy + cz * sx * sy,
    ux: -sz * cx,
    uy: cz * cx,
  }
}

// cam: { offX, offY, viewW, viewH, projH } —— 与 math.js 的 buildCamera 输出一致。
// 顶点变换逐字对应 particles.js 的顶点着色器。
export function rasterizeSystem(target, ps, cam, opts) {
  const { width: W, height: H, rgb } = target
  const tex = ps.texture && ps.texture.pixels ? ps.texture.pixels : null
  if (!tex) return { drawn: 0, skipped: 'no texture pixels' }
  // REFRACT：官方是「用已绘制画面做 UV 偏移后乘进 albedo」。CPU 侧要有一张假画面
  // （opts.scene = {width,height,rgb}）才判得出切线方向/蒙版/alpha 三项语义。
  const scene = opts && opts.scene ? opts.scene : null
  const nrmPix = ps.normalTex && ps.normalTex.pixels ? ps.normalTex.pixels : null
  const refractOn = !!(scene && nrmPix && ps.refract)
  const refractAmount = Number.isFinite(ps.refractAmount) ? ps.refractAmount : 0.05
  const sampleScene = (u, v) => {
    const sw = scene.width
    const sh = scene.height
    const x = Math.min(sw - 1, Math.max(0, Math.round(u * sw - 0.5)))
    const y = Math.min(sh - 1, Math.max(0, Math.round(v * sh - 0.5)))
    const o = (y * sw + x) * 3
    return [scene.rgb[o], scene.rgb[o + 1], scene.rgb[o + 2]]
  }

  // worldspace 粒子 spawn 时已含图层 origin/scale/angle，光栅端只做投影翻转
  //（与 particles.js render() 同一组分流）
  const ws = !!ps.worldSpace
  const sysScale = ws ? 1 : ps.sysScale
  // 与 particles.js 的顶点着色器一致：精灵形状 = 贴图宽高比 × 图层非等比 scale
  const stretchX = (ws ? 1 : ps.spriteStretchX) * (ps.texAspectX || 1)
  const stretchY = (ws ? 1 : ps.spriteStretchY) * (ps.texAspectY || 1)
  const cosL = ws ? 1 : Math.cos(ps.angleZ)
  const sinL = ws ? 0 : Math.sin(ps.angleZ)
  const originX = ws ? (ps.parallaxX || 0) : ps.originX + (ps.parallaxX || 0)
  const originY = ws ? (ps.parallaxY || 0) : ps.originY + (ps.parallaxY || 0)
  const scaleX = ws ? 1 : ps.scaleX
  const scaleY = ws ? 1 : ps.scaleY
  // 与 particles.js 的 fillInstanceData 同构：材质 overbright（3151551777 Bokeh
  // 0.25）与 instanceoverride.brightness 相乘，改一边必改另一边
  const bright = (Number.isFinite(ps._ov.brightness) ? ps._ov.brightness : 1) * (ps.overbright ?? 1)
  // 序列帧：优先真实 TEXS 帧矩形，否则按 sequencemultiplier 退回 N×N 方格
  let frames = ps.texFrames
  if (!frames && ps.sequenceMul > 1) {
    const n = ps.sequenceMul
    frames = []
    for (let r = 0; r < n; r++)
      for (let c = 0; c < n; c++) frames.push({ ou: c / n, ov: r / n, su: 1 / n, sv: 1 / n })
  }
  const additive = ps.blend === 'additive'
  const punchBlank = !!(ps.refract && rgbaIsBlankWhite(tex.rgba))
  const trail = ps.trailCfg && ps.trailCfg.kind === 'ropetrail' ? ps.trailCfg : null
  const spriteTrail = ps.trailCfg && ps.trailCfg.kind === 'spritetrail' ? ps.trailCfg : null

  // 世界（投影空间）→ 屏幕像素
  const sx = W / cam.viewW
  const sy = H / cam.viewH
  let drawn = 0

  // 局部 → 世界（含图层 origin/scale/angles），y 翻转到投影空间（与 GPU 的 toWorld 一致）
  const toWorld = (lx, ly) => {
    const px = lx * scaleX
    const py = ly * scaleY
    return [originX + px * cosL - py * sinL, cam.projH - (originY + px * sinL + py * cosL)]
  }

  // Connected trapezoid strip rasterization for ropetrail (matches GPU TRIANGLE_STRIP without seam wedges)
  const drawStripSpan = (l0x, l0y, r0x, r0y, l1x, l1y, r1x, r1y, cr2, cg2, cb2, ca, v0, v1) => {
    const p0x = (l0x - cam.offX) * sx, p0y = (l0y - cam.offY) * sy
    const p1x = (r0x - cam.offX) * sx, p1y = (r0y - cam.offY) * sy
    const p2x = (l1x - cam.offX) * sx, p2y = (l1y - cam.offY) * sy
    const p3x = (r1x - cam.offX) * sx, p3y = (r1y - cam.offY) * sy
    const area1 = (p1x - p0x) * (p2y - p0y) - (p1y - p0y) * (p2x - p0x)
    const area2 = (p3x - p1x) * (p2y - p1y) - (p3y - p1y) * (p2x - p1x)
    const gx0 = Math.max(0, Math.floor(Math.min(p0x, p1x, p2x, p3x)))
    const gx1 = Math.min(W - 1, Math.ceil(Math.max(p0x, p1x, p2x, p3x)))
    const gy0 = Math.max(0, Math.floor(Math.min(p0y, p1y, p2y, p3y)))
    const gy1 = Math.min(H - 1, Math.ceil(Math.max(p0y, p1y, p2y, p3y)))
    if (gx1 < gx0 || gy1 < gy0) return
    drawn++
    const inv1 = Math.abs(area1) > 1e-6 ? 1 / area1 : 0
    const inv2 = Math.abs(area2) > 1e-6 ? 1 / area2 : 0
    for (let py = gy0; py <= gy1; py++) {
      for (let px = gx0; px <= gx1; px++) {
        let u = -1, v = 0, hit = false
        if (inv1 !== 0) {
          const w0 = ((p2x - p1x) * (py - p1y) - (p2y - p1y) * (px - p1x)) * inv1
          const w1 = ((p0x - p2x) * (py - p2y) - (p0y - p2y) * (px - p2x)) * inv1
          const w2 = ((p1x - p0x) * (py - p0y) - (p1y - p0y) * (px - p0x)) * inv1
          if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
            u = w1
            v = w0 * v0 + w1 * v0 + w2 * v1
            hit = true
          }
        }
        if (!hit && inv2 !== 0) {
          const w1 = ((p2x - p3x) * (py - p3y) - (p2y - p3y) * (px - p3x)) * inv2
          const w3 = ((p1x - p2x) * (py - p2y) - (p1y - p2y) * (px - p2x)) * inv2
          const w2 = ((p3x - p1x) * (py - p1y) - (p3y - p1y) * (px - p1x)) * inv2
          if (w1 > 0 && w3 >= 0 && w2 >= 0) {
            u = w1 + w3
            v = w1 * v0 + w3 * v1 + w2 * v1
            hit = true
          }
        }
        if (!hit || punchBlank) continue
        const t = sampleTex(tex, Math.max(0, Math.min(1, u)), Math.max(0, Math.min(1, v)))
        const ta = (t[3] / 255) * ca
        if (ta <= 0) continue
        const o = (py * W + px) * 3
        const srcR = (t[0] / 255) * cr2
        const srcG = (t[1] / 255) * cg2
        const srcB = (t[2] / 255) * cb2
        if (additive) {
          rgb[o] += srcR * ta; rgb[o + 1] += srcG * ta; rgb[o + 2] += srcB * ta
        } else {
          rgb[o] = srcR * ta + rgb[o] * (1 - ta); rgb[o + 1] = srcG * ta + rgb[o + 1] * (1 - ta); rgb[o + 2] = srcB * ta + rgb[o + 2] * (1 - ta)
        }
      }
    }
  }

  // 画一个实例 quad（与顶点着色器逐字对应）：
  // quad 宽 = size*stX，长 = size*stY，rot 为投影空间弧度；uv.y = mix(v0, v1, corner.y+0.5)
  const drawOne = (wx, wy, rot, size, stX, stY, cr2, cg2, cb2, ca, frameIdx, v0, v1, frameB, frameMix, rotX, rotY) => {
    const basis = particleBasis(rotX || 0, rotY || 0, rot)
    const halfW = (size * stX) / 2
    const halfH = (size * stY) / 2
    // 包围盒：基向量（含拉伸）→ 屏幕
    const bx = basis.rx * size * stX
    const by = basis.ry * size * stX
    const ex = basis.ux * size * stY
    const ey = basis.uy * size * stY
    const ext = (Math.abs(bx) + Math.abs(ex) + Math.abs(by) + Math.abs(ey)) / 2

    // 屏幕范围
    const cxs = (wx - cam.offX) * sx
    const cys = (wy - cam.offY) * sy
    const rx = ext * sx
    const ry = ext * sy
    const x0 = Math.max(0, Math.floor(cxs - rx))
    const x1 = Math.min(W - 1, Math.ceil(cxs + rx))
    const y0 = Math.max(0, Math.floor(cys - ry))
    const y1 = Math.min(H - 1, Math.ceil(cys + ry))
    if (x1 < x0 || y1 < y0) return
    drawn++

    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        // 屏幕像素 → 投影空间 → 精灵局部：解 [right*stX | up*stY] * (cu,cv) = (dx,dy)
        const dxw = px / sx + cam.offX - wx
        const dyw = py / sy + cam.offY - wy
        const det = basis.rx * basis.uy - basis.ux * basis.ry
        const cu = det === 0 ? 1 : (dxw * basis.uy - dyw * basis.ux) / (det * size * stX)
        const cv = det === 0 ? 1 : (basis.rx * dyw - basis.ry * dxw) / (det * size * stY)
        if (cu < -0.5 || cu > 0.5 || cv < -0.5 || cv > 0.5) continue
        // corner → uv（与顶点着色器一致：不翻 v，投影空间 y 已翻）
        let u = cu + 0.5
        let v = v0 + (v1 - v0) * (cv + 0.5)
        // 帧间交叉淡入（官方 SPRITESHEETBLEND）：同一 quad 采当前帧与下一帧后 mix。
        // 与 particle-shaders.js 的 frag 逐字对应，改一边必改另一边。
        let t
        if (frames && frames.length) {
          // 帧矩形以左上为原点（TEXS 是 top-down 像素坐标）
          const pick = (fi, uu, vv) => {
            const fr = frames[Math.max(0, Math.min(frames.length - 1, fi | 0))]
            return [uu * fr.su + fr.ou, 1 - ((1 - vv) * fr.sv + fr.ov)]
          }
          const [ua, va] = pick(frameIdx, u, v)
          t = sampleTex(tex, ua, va)
          const mixW = frameMix || 0
          if (mixW > 0) {
            const [ub, vb] = pick(frameB === undefined ? frameIdx : frameB, u, v)
            const t2 = sampleTex(tex, ub, vb)
            t = [
              t[0] + (t2[0] - t[0]) * mixW,
              t[1] + (t2[1] - t[1]) * mixW,
              t[2] + (t2[2] - t[2]) * mixW,
              t[3] + (t2[3] - t[3]) * mixW,
            ]
          }
        } else {
          t = sampleTex(tex, u, v)
        }
        // REFRACT + 空白白图：GPU 走折射；CPU 光栅没有假画面可采时不能按不透明
        // 白 quad 画，否则 2468489223 Splatter Small 会在离线结果里铺满白方块。
        if (punchBlank && !refractOn) continue
        if (refractOn) {
          // 官方 frag（逐字对应 particle-shaders.js）：
          //   offset = v_ScreenTangents.xy*normal.x + v_ScreenTangents.zw*normal.y
          //   offset *= normal.a（DXT5nm 取原始 R）× v_Color.a
          //   color.rgb *= scene(u_uv + offset)
          // 切线与顶点着色器同构：精灵旋转后的 x/y 轴 × Refract Amount。
          const n = sampleTex(nrmPix, u, v)
          const dxt = n[0] > 0.85 * 255 && n[2] < 0.15 * 255
          const nx = dxt ? (n[3] / 255) * 2 - 1 : (n[0] / 255) * 2 - 1
          const ny = dxt ? (n[1] / 255) * 2 - 1 : (n[1] / 255) * 2 - 1
          const nMask = Math.min(dxt ? n[0] / 255 : n[3] / 255, 1)
          const co = Math.cos(rot)
          const si = Math.sin(rot)
          const offX = (co * nx + -si * ny) * refractAmount * nMask * ca
          const offY = (si * nx + co * ny) * refractAmount * nMask * ca
          const su = px / (W - 1)
          const sv = py / (H - 1)
          const sc = sampleScene(
            Math.min(1, Math.max(0, su + offX)),
            Math.min(1, Math.max(0, sv + offY)),
          )
          const rr = (t[0] / 255) * cr2 * sc[0]
          const gg = (t[1] / 255) * cg2 * sc[1]
          const bb2 = (t[2] / 255) * cb2 * sc[2]
          const o2 = (py * W + px) * 3
          if (additive) {
            rgb[o2] += rr
            rgb[o2 + 1] += gg
            rgb[o2 + 2] += bb2
          } else {
            rgb[o2] = rr
            rgb[o2 + 1] = gg
            rgb[o2 + 2] = bb2
          }
          continue
        }
        const ta = (t[3] / 255) * ca
        if (ta <= 0) continue
        const o = (py * W + px) * 3
        const srcR = (t[0] / 255) * cr2
        const srcG = (t[1] / 255) * cg2
        const srcB = (t[2] / 255) * cb2
        if (additive) {
          // gl.blendFunc(SRC_ALPHA, ONE)
          rgb[o] += srcR * ta
          rgb[o + 1] += srcG * ta
          rgb[o + 2] += srcB * ta
        } else {
          // gl.blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)
          rgb[o] = srcR * ta + rgb[o] * (1 - ta)
          rgb[o + 1] = srcG * ta + rgb[o + 1] * (1 - ta)
          rgb[o + 2] = srcB * ta + rgb[o + 2] * (1 - ta)
        }
      }
    }
  }

  if (ps.ropeRenderer) {
    // rope：相邻发射序的两粒子连成一个拉伸段（u 横跨绳宽，v 沿绳按寿命推进）
    const order = []
    for (const p of ps.pool) if (p.alive) order.push(p)
    order.sort((a, b) => a.seq - b.seq)
    for (let i = 0; i + 1 < order.length; i++) {
      const a = order[i]
      const b = order[i + 1]
      const wa = toWorld(a.x, a.y)
      const wb = toWorld(b.x, b.y)
      const dx = wb[0] - wa[0]
      const dy = wb[1] - wa[1]
      const dist = Math.hypot(dx, dy)
      const width = (Math.abs(a.size) + Math.abs(b.size)) * 0.5 * sysScale
      if (!(width > 0) || !(dist > 0)) continue
      drawOne(
        (wa[0] + wb[0]) * 0.5,
        (wa[1] + wb[1]) * 0.5,
        Math.atan2(-dx, dy),
        width,
        1,
        dist / width,
        ((a.r + b.r) / 2) * bright,
        ((a.g + b.g) / 2) * bright,
        ((a.b + b.b) / 2) * bright,
        (a.alpha + b.alpha) / 2,
        0,
        ropeParticleV(a),
        ropeParticleV(b),
      )
    }
    return { drawn }
  }

  for (const p of ps.pool) {
    if (!p.alive) continue
    // 局部 → 世界（含图层 origin/scale/angles），y 翻转到投影空间
    const lx = p.x * scaleX
    const ly = p.y * scaleY
    const wx = originX + lx * cosL - ly * sinL
    const wy = cam.projH - (originY + lx * sinL + ly * cosL)

    if (trail && p.trail) {
      let prev = null
      forEachRopeTrailStrip(
        p,
        trail,
        ps.trailSegments,
        ps.trailSampleDt,
        (s) => Math.abs(s) * sysScale,
        toWorld,
        (lx, ly, rx, ry, v) => {
          if (prev) {
            drawStripSpan(prev.lx, prev.ly, prev.rx, prev.ry, lx, ly, rx, ry, p.r * bright, p.g * bright, p.b * bright, p.alpha, prev.v, v)
          }
          prev = { lx, ly, rx, ry, v }
        },
      )
      continue
    }

    let pStretchX = stretchX
    let pStretchY = stretchY
    let rot = p.rot
    if (spriteTrail) {
      const factor = spriteTrailLengthFactor(
        Math.hypot(p.vx, p.vy),
        spriteTrail.length,
        spriteTrail.minLength,
        spriteTrail.maxLength,
      )
      pStretchY = stretchY * factor
      const lx1 = (p.x + p.vx) * scaleX
      const ly1 = (p.y + p.vy) * scaleY
      const wx1 = originX + lx1 * cosL - ly1 * sinL
      const wy1 = cam.projH - (originY + lx1 * sinL + ly1 * cosL)
      rot = spriteTrailRotation(wx1 - wx, wy1 - wy)
    }

    const size = Math.abs(p.size) * sysScale
    if (!(size * pStretchX) || !(size * pStretchY)) continue

    drawOne(wx, wy, rot, size, pStretchX, pStretchY, p.r * bright, p.g * bright, p.b * bright, p.alpha, p.frame, 0, 1, p.frameB, p.frameMix, p.rotX, p.rotY)
  }
  return { drawn }
}

// 统计目标缓冲：过曝比例、平均亮度、被触及像素、空间分布、轴对齐硬边
export function analyzeTarget(target, baseFill) {
  const { width: W, height: H, rgb } = target
  const N = W * H
  const base = baseFill || [0, 0, 0]
  let sumL = 0
  let over1 = 0
  let touched = 0
  const GX = 8
  const GY = 8
  const grid = new Array(GX * GY).fill(0)
  // 轴对齐硬边：统计「相邻列亮度突变超过阈值」的长竖直连续段（方块边的特征）
  let hardEdgePixels = 0
  const lum = (o) => rgb[o] * 0.299 + rgb[o + 1] * 0.587 + rgb[o + 2] * 0.114
  const baseL = base[0] * 0.299 + base[1] * 0.587 + base[2] * 0.114
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 3
      const L = lum(o)
      sumL += L
      if (rgb[o] > 1.001 || rgb[o + 1] > 1.001 || rgb[o + 2] > 1.001) over1++
      if (Math.abs(L - baseL) > 0.02) {
        touched++
        grid[((y * GY / H) | 0) * GX + ((x * GX / W) | 0)]++
      }
      // 水平方向的陡变（贴图边缘不收敛时会出现整列的同位置突变）
      if (x > 0) {
        const dL = Math.abs(L - lum(o - 3))
        if (dL > 0.25) hardEdgePixels++
      }
    }
  }
  const nz = grid.filter((g) => g > 0).length
  const gmax = Math.max(...grid)
  return {
    avgLum: +(sumL / N).toFixed(4),
    overExposedPct: +((over1 / N) * 100).toFixed(2),
    touchedPct: +((touched / N) * 100).toFixed(2),
    gridCellsTouched: nz,
    worstCellSharePct: touched ? +((gmax / touched) * 100).toFixed(1) : 0,
    hardEdgePixels,
  }
}
