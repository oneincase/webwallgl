import {
  mat4Identity,
  mat4Translate,
  mat4Scale,
  mat4RotateX,
  mat4RotateY,
  mat4RotateZ,
  layerParallaxOffset,
  parallaxDepthFactor,
  layerWorldOrigin,
} from './math.js'
import { ALIGN } from './renderer-glsl.js'

const SHAKE_DIRS = [
  [-1, 1], [1, -1], [-1, 1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, -1],
]
const SHAKE_BASE = [0.8, 1.0, 0.45, 0.6, 0.8, 1.0, 0.45, 0.6]
const SHAKE_ROUGH = [6.0, 8.0, 1.0, 1.0, 6.0, 8.0, 1.0, 1.0]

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

/** camerashake 位移计算（8 方向节拍 + smoothstep 缓动 + 正弦旁弯）。 */
export function cameraShakeOffset(general, time, viewW, viewH) {
  if (!boolProp(general.camerashake, false)) return null
  const amp = numProp2(general.camerashakeamplitude, 0)
  if (amp === 0) return null
  const speed = numProp2(general.camerashakespeed, 1)
  const rough = Math.max(0, Math.min(2, numProp2(general.camerashakeroughness, 0)))
  const growSq = Math.max(0, rough - 1) ** 2
  const beatPos = Math.max(0, time * speed * 2) / (Math.PI * 0.5)
  const beat = Math.floor(beatPos)
  const local = beatPos - beat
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
  const amount = local * local * (3 - 2 * local)
  const bend = Math.sin(local * Math.PI) * (0.09 + growSq * 0.04) * len
  const scale = amp * Math.min(viewW, viewH) * 0.01
  return {
    x: (ax * (1 - amount) + bx * amount + (-dy / len) * bend) * scale,
    y: (ay * (1 - amount) + by * amount + (dx / len) * bend) * scale,
  }
}

let dayVal = 0
let dayUntil = -1

/** g_Daytime：一天中的时刻 [0,1)，同一秒内复用 Date 结果。 */
export function daytimeFraction() {
  const now = Date.now()
  if (now >= dayUntil) {
    const d = new Date(now)
    const k = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()
    dayVal = k / 86400
    dayUntil = now + (1000 - d.getMilliseconds())
  }
  return dayVal
}

/** puppet 骨骼动画能把网格推出层矩形的视锥裁剪余量 [x, y]。 */
export function puppetAnimMargin(layer) {
  const b = layer && layer.puppet && layer.puppet.animBound
  if (!b) return [0, 0]
  return [b.x * Math.abs(layer.scale[0]), b.y * Math.abs(layer.scale[1])]
}

/** 图层的世界空间裁剪包围盒（中心/半宽高 + 余量）；返回 null 表示不参与 AABB 裁剪。 */
export function layerCullBoundsOf(layer, cam, parallaxCtx) {
  if (cam && cam.perspective) return null
  if (layer.perspective) return null
  const sw = layer.size[0] * layer.scale[0]
  const sh = layer.size[1] * layer.scale[1]
  if (sw === 0 || sh === 0) return null
  let halfW = Math.abs(sw) / 2
  let halfH = Math.abs(sh) / 2
  const ang = layer.angles[2]
  if (ang !== 0) {
    const c = Math.abs(Math.cos(ang))
    const s = Math.abs(Math.sin(ang))
    const rw = halfW * c + halfH * s
    const rh = halfW * s + halfH * c
    halfW = rw
    halfH = rh
  }
  let cx = layer.origin[0]
  let cy = cam.projH - layer.origin[1]
  const ao = layer.textAnchorOffset
  if (ao && (ao[0] || ao[1])) {
    const lx = ao[0] * layer.scale[0]
    const ly = -ao[1] * layer.scale[1]
    if (ang !== 0) {
      const ca = Math.cos(-ang)
      const sa = Math.sin(-ang)
      cx += lx * ca - ly * sa
      cy += lx * sa + ly * ca
    } else {
      cx += lx
      cy += ly
    }
  }
  let margin = 64
  if (layer.parallaxDepthOwn || layer.parallaxDepth || layer.parallaxDepthProp) {
    if (parallaxCtx.active && parallaxCtx.mode === 'mirage') {
      const depth = layer.parallaxDepthProp || layer.parallaxDepth || [0, 0]
      const anchor = layer.parallaxAnchor || [cx, cam.projH - cy]
      const ox = Math.abs(anchor[0] - parallaxCtx.cx + parallaxCtx.mx) * Math.abs(depth[0]) * parallaxCtx.amount
      const oy = Math.abs(anchor[1] - parallaxCtx.cy + parallaxCtx.my) * Math.abs(depth[1]) * parallaxCtx.amount
      margin += ox + oy
    } else if (parallaxCtx.active && layer.parallaxDepth) {
      margin += Math.abs(parallaxDepthFactor(layer.parallaxDepth[0]) * parallaxCtx.lx)
      margin += Math.abs(parallaxDepthFactor(layer.parallaxDepth[1]) * parallaxCtx.ly)
    }
  }
  const ext = puppetAnimMargin(layer)
  return { cx, cy, halfW, halfH, marginX: margin + ext[0], marginY: margin + ext[1] }
}

/** ROI 相交判定：包围盒与全部 ROI 世界矩形都不相交时返回 true。 */
export function layerBoundsOutsideRoi(b, roiRects) {
  if (!roiRects || roiRects.length === 0) return false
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

/** 创建图层裁剪、序列帧 UV 基向量与模型矩阵缓存控制器。 */
export function createCameraTransformController(parallaxCtx) {
  const modelMatrixCache = new WeakMap()
  const spriteDurCache = new WeakMap()

  function layerCullBounds(layer, cam) {
    return layerCullBoundsOf(layer, cam, parallaxCtx)
  }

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

  function isLayerOutsideRoi(layer, cam, roiRects) {
    return layerBoundsOutsideRoi(layerCullBounds(layer, cam), roiRects)
  }

  function spriteFrameBasis(layer, texObj, time) {
    layer.spritePageGlTex = null
    if (!layer.spriteSheet) return null
    const frames = texObj && texObj.frames
    const list = Array.isArray(frames) ? frames : frames && frames.list
    if (!list || list.length === 0) return null
    const texW = (frames && frames.atlasWidth) || texObj.width || 0
    const texH = (frames && frames.atlasHeight) || texObj.height || 0
    if (texW <= 0 || texH <= 0) return null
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
      idx = Math.floor(Number(anim.frame)) || 0
      if (!(idx >= 0)) idx = 0
      if (idx >= list.length) idx = list.length - 1
    } else if (list.length > 1) {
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
    const page = texObj.pages && f && f.imageId !== undefined ? texObj.pages[f.imageId] : null
    layer.spritePageGlTex = page ? page.glTex : null
    const pageW = (page && page.width) || texW
    const pageH = (page && page.height) || texH
    const uX = f.uDir ? f.uDir[0] : f.width
    const uY = f.uDir ? f.uDir[1] : 0
    const vX = f.vDir ? f.vDir[0] : 0
    const vY = f.vDir ? f.vDir[1] : f.height
    return [f.x / pageW, f.y / pageH, uX / pageW, uY / pageH, vX / pageW, vY / pageH]
  }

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
    const ao = layer.textAnchorOffset
    if (rec &&
      rec.ox === o[0] && rec.oy === o[1] && rec.oz === o[2] &&
      rec.sx === sz[0] && rec.sy === sz[1] &&
      rec.scx === sc[0] && rec.scy === sc[1] && rec.scz === sc[2] &&
      rec.ax === ang[0] && rec.ay === ang[1] && rec.az === ang[2] &&
      rec.align === (layer.alignment || '') &&
      rec.tox === (ao ? ao[0] : 0) && rec.toy === (ao ? ao[1] : 0) &&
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
      const wo = layerWorldOrigin(layer, cam)
      m = mat4Translate(m, wo[0], wo[1], wo[2])
      const ax = layer.angles[0] || 0
      const ay = layer.angles[1] || 0
      if (ay) m = mat4RotateY(m, ay)
      if (ax) m = mat4RotateX(m, ax)
      m = mat4RotateZ(m, -layer.angles[2])
    } else {
      m = mat4Translate(m, layer.origin[0], cam.projH - layer.origin[1], layer.origin[2])
      if (layer.parallaxDepth && parallaxCtx.active) {
        const off = layerParallaxOffset(layer, parallaxCtx)
        if (off[0] !== 0 || off[1] !== 0) m = mat4Translate(m, off[0], off[1], 0)
      }
      m = mat4RotateZ(m, -layer.angles[2])
      if (layer.perspective) {
        if (layer.angles[1]) m = mat4RotateY(m, -layer.angles[1])
        if (layer.angles[0]) m = mat4RotateX(m, layer.angles[0])
      }
    }
    if (ao && (ao[0] || ao[1])) {
      m = mat4Translate(m, ao[0] * layer.scale[0], -ao[1] * layer.scale[1], 0)
    }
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
    next.tox = ao ? ao[0] : 0; next.toy = ao ? ao[1] : 0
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

  function layerWorldModelMatrix(layer, cam, contentRect = null) {
    const base = layerModelMatrix(layer, cam)
    if (!contentRect) return mat4Scale(base.m, base.w, base.h, 1)
    const cx = (contentRect[0] + contentRect[2] / 2) * layer.scale[0]
    const cy = (contentRect[1] + contentRect[3] / 2) * layer.scale[1]
    let m = mat4Translate(base.m, cx, -cy, 0)
    m = mat4Scale(m, contentRect[2] * layer.scale[0], contentRect[3] * layer.scale[1], 1)
    return m
  }

  function puppetModelMatrix(layer, cam) {
    const base = layerModelMatrix(layer, cam)
    const sy = cam && cam.perspective ? layer.scale[1] : -layer.scale[1]
    const sz = cam && cam.perspective ? (layer.scale[2] || 1) : 1
    return mat4Scale(base.m, layer.scale[0], sy, sz)
  }

  return {
    layerCullBounds,
    isLayerOffscreen,
    isLayerOutsideRoi,
    spriteFrameBasis,
    layerModelMatrix,
    layerWorldModelMatrix,
    puppetModelMatrix,
  }
}
