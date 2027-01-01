import { applyBlending } from './effects.js'
import { COLOR_BLEND_GL, BLEND_PREP } from './renderer-glsl.js'
import { parseVec3Local } from './gl-util.js'

/** 容器效果链输出的 alpha 是否携带形状信息（合成方式判据）。 */
export function chainAlphaMeaningful(fragSources) {
  for (const src of fragSources || []) {
    if (typeof src !== 'string') continue
    const m = src.match(/\bfloat\s+alpha\s*=\s*([^;]+);/)
    if (m && !/^\s*scene\s*\.\s*a\s*$/.test(m[1])) return true
    if (src.includes('BlendTransparency(')) {
      if (/ApplyBlending\s*\([^;]*wave\.a/.test(src)) return true
      if (/vec4\s*\(\s*u_color\s*,\s*u_brightness\s*\*\s*smoothed\s*\)/.test(src)) return true
      continue
    }
  }
  return false
}

/** 空容器效果把 Transparency 设成 Preserve（combo=0）时保留背景。 */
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

/** 空 composelayer（无子层）挂效果时，层内容 = 身后已渲染画面（copybackground:false 除外）。 */
export function layerWantsComposeBackdrop(layer) {
  if (!layer || !layer.isContainer || layer.hasChildren) return false
  if (layer.copybackgroundExplicit && layer.copybackground === false) return false
  return true
}

/** 递归收集组容器后代图层 id（粒子和后期层不进组）。 */
export function collectGroupDescendantIds(layer, layerById, out) {
  if (!out) out = new Set()
  if (!layerById) return out
  for (const id of layer.childIds || []) {
    const child = layerById.get(id)
    if (!child || child.isPostProcess) continue
    out.add(id)
    collectGroupDescendantIds(child, layerById, out)
  }
  return out
}

/** 图层 colorBlendMode → GL 混合模式名 + shader 侧源色预处理档位。 */
export function colorBlendPlan(colorBlendMode) {
  const mode = COLOR_BLEND_GL[colorBlendMode] || 'translucent'
  return { mode, prep: BLEND_PREP[mode] || 0 }
}

/** 层最终合成到画布时使用的混合模式。 */
export function layerCompositeBlendMode(colorBlendMode, materialBlending) {
  const m = Number(colorBlendMode)
  if (Number.isFinite(m) && m !== 0) return m
  return materialBlending === 'additive' ? 9 : (Number.isFinite(m) ? m : 0)
}

/** 效果链里 pass 开始前是否先清空写入目标。 */
export function effectPassNeedsClear(hasTarget, blendMode, targetIsPong, firstPongWrite) {
  if (hasTarget) return false
  if (targetIsPong && firstPongWrite) return true
  return blendMode !== 'translucent' && blendMode !== 'additive'
}

/** colorBlendMode 是否必须走 shader 侧混合（回读背景）。 */
export function needsShaderBlend(colorBlendMode) {
  const m = Number(colorBlendMode)
  if (!Number.isFinite(m) || m === 0) return false
  return !COLOR_BLEND_GL[m]
}

/** colorBlendPlan 的 CPU 参考实现。 */
export function applyColorBlendCPU(colorBlendMode, dst, src, op) {
  if (needsShaderBlend(colorBlendMode)) {
    return applyBlending(colorBlendMode, [dst, dst, dst], [src, src, src], op)[0]
  }
  const { mode, prep } = colorBlendPlan(colorBlendMode)
  let s = src
  if (prep === 1) s = src * op
  else if (prep === 2) s = 1 - op + src * op
  if (mode === 'screen') return s + dst * (1 - s)
  if (mode === 'multiply') return dst * s
  if (mode === 'additive') return dst + src * op
  return dst * (1 - op) + src * op
}

/** 效果自定义 FBO 的像素尺寸。 */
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

/** 跨层合成源 FBO 的尺寸钳制。 */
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

/** 内置 Bloom 后期（general.bloom）的参数解析。 */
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
    metric: hdrMode ? 1 : 0,
  }
}

/** 图层基色的环境光乘子。 */
export function layerColorAmbient(lightingEnabled, ambient) {
  if (!lightingEnabled) return [1, 1, 1]
  const a = ambient || [0, 0, 0]
  return [
    Math.min(1, Math.max(0.001, Number(a[0]) || 0) * Math.PI),
    Math.min(1, Math.max(0.001, Number(a[1]) || 0) * Math.PI),
    Math.min(1, Math.max(0.001, Number(a[2]) || 0) * Math.PI),
  ]
}

/** 创建帧缓冲池、HDR/MSAA 离屏目标、反射目标与背景抓帧/Bloom 后期控制器。 */
export function createFboSystem(gl, glReg, deps) {
  const fboCache = new Map()
  let fboStamp = 1
  const FBO_FORMATS = {
    rgba8888: { ifmt: gl.RGBA8, fmt: gl.RGBA, type: gl.UNSIGNED_BYTE },
    rgba_backbuffer: { ifmt: gl.RGBA8, fmt: gl.RGBA, type: gl.UNSIGNED_BYTE },
    rgba161616f: { ifmt: gl.RGBA16F, fmt: gl.RGBA, type: gl.HALF_FLOAT },
    r16f: { ifmt: gl.R16F, fmt: gl.RED, type: gl.HALF_FLOAT },
    rg1616f: { ifmt: gl.RG16F, fmt: gl.RG, type: gl.HALF_FLOAT },
  }

  let msaaTarget = null
  let msaaDiagDone = false
  let msaaResolveDiagDone = false
  let hdrSceneFbo = null
  let reflectionRT = null
  let backdropTex = null
  let bloomFrameCount = 0

  function advanceStamp() {
    fboStamp++
    return fboStamp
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

  function msaaSampleCount() {
    const mode = deps.getAaMode()
    if (mode === 'msaa2') return 2
    if (mode === 'msaa4') return 4
    return 0
  }

  function ensureHdrTarget(width, height) {
    if (hdrSceneFbo && hdrSceneFbo.width === width && hdrSceneFbo.height === height) return hdrSceneFbo
    if (hdrSceneFbo) {
      gl.deleteFramebuffer(hdrSceneFbo.fbo)
      gl.deleteTexture(hdrSceneFbo.tex)
      if (hdrSceneFbo.depthRbo) gl.deleteRenderbuffer(hdrSceneFbo.depthRbo)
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
    const depthRbo = glReg.renderbuffer(gl.createRenderbuffer())
    gl.bindRenderbuffer(gl.RENDERBUFFER, depthRbo)
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRbo)
    gl.bindRenderbuffer(gl.RENDERBUFFER, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    hdrSceneFbo = { fbo, tex, depthRbo, width, height }
    return hdrSceneFbo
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

  function ensureMsaaTarget(width, height) {
    const want = msaaSampleCount()
    if (!want || !(width > 0) || !(height > 0)) {
      if (msaaTarget) destroyMsaaTarget()
      return
    }
    if (msaaTarget && msaaTarget.width === width && msaaTarget.height === height && msaaTarget.samples === want) return
    destroyMsaaTarget()
    let samples = want
    try {
      const supported = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA8, gl.SAMPLES)
      let max = 0
      if (supported && supported.length) for (const s of supported) if (s > max) max = s
      if (!(max >= want)) samples = 0
    } catch {
      samples = 0
    }
    if (!samples) {
      if (!msaaDiagDone) { msaaDiagDone = true; deps.diag(`msaa: 驱动不支持 ${want}x 多重采样，回退 off`) }
      deps.setAaMode('off')
      return
    }
    const fbo = glReg.framebuffer(gl.createFramebuffer())
    const rbo = glReg.renderbuffer(gl.createRenderbuffer())
    gl.bindRenderbuffer(gl.RENDERBUFFER, rbo)
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, width, height)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rbo)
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
      if (!msaaDiagDone) { msaaDiagDone = true; deps.diag(`msaa: FBO 不完整（${want}x ${width}x${height}），回退 off`) }
      deps.setAaMode('off')
      return
    }
    msaaTarget = { fbo, rbo, depthRbo, width, height, samples }
    if (!msaaDiagDone) { msaaDiagDone = true; deps.diag(`msaa: on ${samples}x ${width}x${height}`) }
  }

  function resolveMsaa(width, height) {
    if (!msaaTarget) return
    const dst = getFBO(width, height, 'msaaResolve')
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, msaaTarget.fbo)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dst.fbo)
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
    gl.useProgram(deps.copyProg)
    gl.disable(gl.BLEND)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, width, height)
    gl.bindVertexArray(deps.vao)
    deps.uploadQuad('pass', deps.PASS_QUAD)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, dst.tex)
    gl.uniform1i(deps.copyUni.tex, 0)
    gl.uniform4f(deps.copyUni.color, 1, 1, 1, 1)
    deps.setFrameBasis(deps.copyUni, null)
    if (deps.copyUni.blendPrep !== null && deps.copyUni.blendPrep !== undefined) {
      gl.uniform1i(deps.copyUni.blendPrep, 0)
    }
    gl.uniformMatrix4fv(deps.copyUni.mvp, false, deps.IDENT_M4)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
    if (!msaaResolveDiagDone) {
      msaaResolveDiagDone = true
      const err = gl.getError()
      if (err !== gl.NO_ERROR) deps.diag(`msaa resolve: glErr=${err}`)
    }
  }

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

  function captureBackdrop(width, height) {
    const groupTarget = deps.getGroupTarget()
    if (groupTarget) return groupTarget.fbo.tex
    const fsrTarget = deps.getFsrTarget()
    const hdrActive = deps.getHdrActive()
    if (fsrTarget && hdrActive) {
      const { width: w, height: h, fbo } = fsrTarget
      const snapshot = getFBO(w, h, 'fsrBackdrop', 'rgba161616f')
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, snapshot.fbo)
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      return snapshot.tex
    }
    if (hdrActive && hdrSceneFbo) return hdrSceneFbo.tex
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
    gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB8, 0, 0, width, height, 0)
    if (fsrTarget) gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    return backdropTex
  }

  function backdropForDraw(width, height) {
    const bd = captureBackdrop(width, height)
    const blitScratchBackdrop = (srcFbo, w, h, tag, fmt) => {
      const prevFbo = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
      const scratch = getFBO(w, h, tag, fmt)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFbo)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, scratch.fbo)
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo)
      return scratch.tex
    }
    const groupTarget = deps.getGroupTarget()
    if (groupTarget && bd === groupTarget.fbo.tex) {
      return blitScratchBackdrop(groupTarget.fbo.fbo, groupTarget.w, groupTarget.h, 'groupBackdrop', deps.getHdrActive() ? 'rgba161616f' : undefined)
    }
    const hdrActive = deps.getHdrActive()
    if (!(hdrActive && hdrSceneFbo && bd === hdrSceneFbo.tex)) return bd
    return blitScratchBackdrop(hdrSceneFbo.fbo, width, height, 'hdrBackdrop', 'rgba161616f')
  }

  function applyBloomPost(p, width, height) {
    const sceneTex = captureBackdrop(width, height)
    const hdrActive = deps.getHdrActive()
    const fsrTarget = deps.getFsrTarget()
    const bw = Math.max(1, Math.round(width / 4))
    const bh = Math.max(1, Math.round(height / 4))
    const bufFmt = hdrActive ? 'rgba161616f' : undefined
    const bufA = getFBO(bw, bh, 'bloomA', bufFmt)
    const bufB = getFBO(bw, bh, 'bloomB', bufFmt)
    gl.bindVertexArray(deps.vao)
    deps.uploadQuad('pass', deps.PASS_QUAD)
    gl.activeTexture(gl.TEXTURE0)
    gl.useProgram(deps.bloomLightProg)
    gl.disable(gl.BLEND)
    gl.bindFramebuffer(gl.FRAMEBUFFER, bufA.fbo)
    gl.viewport(0, 0, bw, bh)
    gl.bindTexture(gl.TEXTURE_2D, sceneTex)
    gl.uniform1i(deps.bloomLightUni.tex, 0)
    gl.uniform2f(deps.bloomLightUni.texel, 1 / width, 1 / height)
    gl.uniform1f(deps.bloomLightUni.damp, p.damp)
    gl.uniform1f(deps.bloomLightUni.alpha, p.alpha)
    gl.uniform1f(deps.bloomLightUni.strength, p.strength)
    gl.uniform1f(deps.bloomLightUni.threshold, p.threshold)
    gl.uniform1i(deps.bloomLightUni.metric, p.metric)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
    gl.useProgram(deps.bloomBlurProg)
    const blurPass = (src, dst, dirX, dirY) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo)
      gl.viewport(0, 0, dst.width, dst.height)
      gl.bindTexture(gl.TEXTURE_2D, src.tex)
      gl.uniform1i(deps.bloomBlurUni.tex, 0)
      gl.uniform2f(deps.bloomBlurUni.texel, 1 / src.width, 1 / src.height)
      gl.uniform2f(deps.bloomBlurUni.res, src.width, src.height)
      gl.uniform1f(deps.bloomBlurUni.radius, p.radius)
      gl.uniform2f(deps.bloomBlurUni.dir, dirX, dirY)
      gl.uniform1f(deps.bloomBlurUni.alpha, p.alpha)
      gl.uniform1f(deps.bloomBlurUni.strength, p.strength)
      gl.uniform1f(deps.bloomBlurUni.iterations, p.iterations)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
    }
    blurPass(bufA, bufB, 1, 0)
    blurPass(bufB, bufA, 0, 1)
    gl.useProgram(deps.bloomApplyProg)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fsrTarget?.fbo ?? (hdrActive && hdrSceneFbo ? hdrSceneFbo.fbo : null))
    gl.viewport(0, 0, width, height)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    gl.bindTexture(gl.TEXTURE_2D, bufA.tex)
    gl.uniform1i(deps.bloomApplyUni.tex, 0)
    gl.uniformMatrix4fv(deps.bloomApplyUni.mvp, false, deps.IDENT_M4)
    gl.uniform1f(deps.bloomApplyUni.alpha, p.alpha)
    gl.uniform1f(deps.bloomApplyUni.strength, p.strength)
    gl.uniform3f(deps.bloomApplyUni.tint, p.tint[0], p.tint[1], p.tint[2])
    gl.drawArrays(gl.TRIANGLES, 0, 6)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    bloomFrameCount++
    if (bloomFrameCount === 1 || bloomFrameCount === 120 || bloomFrameCount === 600) {
      const px = hdrActive ? new Float32Array(4) : new Uint8Array(4)
      gl.bindFramebuffer(gl.FRAMEBUFFER, bufA.fbo)
      gl.readPixels(bw >> 1, bh >> 1, 1, 1, gl.RGBA, hdrActive ? gl.FLOAT : gl.UNSIGNED_BYTE, px)
      deps.bindFinal()
      deps.diag(`bloom frame ${bloomFrameCount}: center=[${[...px].map((x) => +x.toFixed(3))}] glErr=${gl.getError()} threshold=${p.threshold} strength=${p.strength} metric=${p.metric} hdr=${hdrActive}`)
    }
  }

  function captureHdrCanvasBackdrop(width, height) {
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
    return backdropTex
  }

  return {
    FBO_FORMATS,
    getStamp: () => fboStamp,
    advanceStamp,
    getFBO,
    pruneUnusedFbos,
    msaaSampleCount,
    ensureHdrTarget,
    getHdrSceneFbo: () => hdrSceneFbo,
    ensureMsaaTarget,
    getMsaaTarget: () => msaaTarget,
    destroyMsaaTarget,
    resolveMsaa,
    ensureReflectionRT,
    getReflectionRT: () => reflectionRT,
    captureBackdrop,
    backdropForDraw,
    captureHdrCanvasBackdrop,
    applyBloomPost,
  }
}
