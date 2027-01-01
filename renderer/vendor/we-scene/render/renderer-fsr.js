import { mat4Invert, mat4Multiply, isPerspectiveScene } from './math.js'
import { layerCompositeBlendMode } from './renderer-fbo.js'

// FSR 3.1 modules are loaded lazily only when upscaling !== 'off' so the base player bundle carries zero FSR code.
let fsrModsCache = null
let fsrModsPromise = null

export function loadFsrModules() {
  if (fsrModsCache) return Promise.resolve(fsrModsCache)
  if (!fsrModsPromise) {
    fsrModsPromise = Promise.all([
      import('./fsr31.js'),
      import('./fsr31-composite.js'),
      import('./fsr31-scene.js'),
    ]).then(([fsr31, composite, sceneMod]) => {
      fsrModsCache = { ...fsr31, ...composite, ...sceneMod }
      return fsrModsCache
    })
  }
  return fsrModsPromise
}

/** 创建 FSR 3.1 帧准备 / 历史管理 / 合成呈现控制器。 */
export function createFsrController(gl, glReg, deps) {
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

  function fsrMotionLayers(scene, textures) {
    const effectsEnabled = deps.isEffectsEnabled()
    const whiteTex = deps.getWhiteTex()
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
    return layers.slice(0, index).some((layer) => layer.visible && !layer.destroyed &&
      (layer.textureName || layer.solid || layer.particle || layer.puppet || hasEffects(layer)))
      ? layers[index] : null
  }

  function prepareFsrFrame(scene, textures, width, height, roiRects, frameOptions) {
    if (frameOptions?.bypassUpscaling) {
      fsrHistory = null
      return null
    }
    const mode = frameOptions?.upscaling
    if (!fsrModsCache || !mode || mode === 'off') {
      if (fsrUpscaler) disposeFsrResources()
      fsrFailureKey = ''
      if (fsrState.mode !== 'off' || fsrState.reason) fsrState = { mode: 'off' }
      return null
    }
    const size = fsrModsCache.fsr31RenderSize(mode, width, height)
    if (!size) {
      if (fsrUpscaler) disposeFsrResources()
      fsrFailureKey = ''
      if (fsrState.mode !== 'off' || fsrState.reason) fsrState = { mode: 'off' }
      return null
    }
    if (size.width < 2 || size.height < 2) return declineFsr('输入分辨率过小')
    const hdrActive = deps.getHdrActive()
    const textBoundary = fsrTextBoundary(scene)
    if (textBoundary === null || (!hdrActive && deps.msaaSampleCount())) {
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
          fsrInputs ??= fsrModsCache.createFsr31SceneInputs(gl, glReg)
          fsrInputs.prepare(size.width, size.height)
        } else {
          fsrInputs?.dispose()
          fsrInputs = null
          fsrCompositeInputs ??= fsrModsCache.createFsr31CompositeInputs(gl, glReg)
        }
        fsrUpscaler ??= fsrModsCache.createFsr31Upscaler(gl, glReg)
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
    gl.useProgram(tonemap ? deps.tonemapProg : deps.copyProg)
    gl.bindVertexArray(deps.vao)
    deps.uploadQuad('pass', deps.PASS_QUAD)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    if (tonemap) {
      gl.uniform1i(deps.tonemapUni.tex, 0)
      if (deps.tonemapUni.mvp) gl.uniformMatrix4fv(deps.tonemapUni.mvp, false, deps.IDENT_M4)
    } else {
      gl.uniform1i(deps.copyUni.tex, 0)
      gl.uniform4f(deps.copyUni.color, 1, 1, 1, 1)
      deps.setFrameBasis(deps.copyUni, null)
      gl.uniform1i(deps.copyUni.blendPrep, 0)
      gl.uniformMatrix4fv(deps.copyUni.mvp, false, deps.IDENT_M4)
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
    const hdrActive = deps.getHdrActive()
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
        depthToView: fsrModsCache.fsr31DepthToView(target.width, target.height, projection),
        verticalFov: projection ? 2 * Math.atan(1 / projection[5]) : fsrModsCache.FSR31_SCENE_FOV,
        stationary: viewProj.every((value, index) => value === previousViewProj[index]),
      })
      presentFsrTexture(output, width, height, hdrActive && !overlayFramebuffer, overlayFramebuffer)
      fsrHistory = history
      markFsrPresented(frame, width, height)
      return true
    } catch (error) {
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
    const clearColor = deps.getFrameClearColor()
    const elapsed = previous ? time - previous.time : 0
    const reset = frame.resetHistory || !previous || elapsed < 0 || elapsed > 0.25 || previous.fit !== fit ||
      clearColor.some((value, index) => value !== previous.clearColor[index]) ||
      layers.length !== previous.layers.length || layers.some(({ layer, texture }, index) => {
        const priorLayer = previous.layers[index]
        return priorLayer.layer !== layer || priorLayer.texture !== texture
      })
    const sample = reset ? 0 : previous.sample + 1
    const { phaseCount, offset } = fsrModsCache.fsr31Jitter(sample, size.width, width)
    const draws = []
    let stationary = true
    for (let index = 0; index < layers.length; index++) {
      const entry = layers[index]
      const { layer, texture } = entry
      const mvp = mat4Multiply(viewProj, deps.layerWorldModelMatrix(layer, cam))
      entry.mvp = mvp
      if (deps.isLayerOffscreen(layer, cam)) continue
      const prevMvp = reset ? mvp : previous.layers[index].mvp
      if (stationary && prevMvp !== mvp && mvp.some((value, i) => value !== prevMvp[i])) stationary = false
      const baseCol = layer.ignoreLayerColor ? [1, 1, 1] : layer.color
      const textCol = layer.isText && !layer.ignoreLayerColor && layer.textColor ? layer.textColor : baseCol
      const bright = layer.isText ? 1 : layer.brightness
      draws.push({
        texture,
        mvp,
        prevMvp,
        color: (layer.isText && layer.textOpaquebackground)
          ? [1, 1, 1, 1]
          : [textCol[0] * bright, textCol[1] * bright, textCol[2] * bright, layer.alpha],
        depth: fsrModsCache.fsr31LayerDepth(index, layers.length),
      })
    }
    try {
      gl.bindVertexArray(deps.vao)
      const [quadKey, vertices] = deps.localQuadForCam(cam)
      deps.uploadQuad(quadKey, vertices)
      const { color, depth, motion, reactive } = fsrInputs.draw(clearColor, offset, draws, Math.log2(size.width / width))
      const output = fsrUpscaler.dispatch({
        color, depth, motion, reactive,
        jitter: offset,
        jitterPhaseCount: phaseCount,
        deltaTimeMs: elapsed > 0 ? Math.min(elapsed * 1000, 250) : 1000 / 60,
        reset,
        depthToView: fsrModsCache.fsr31DepthToView(size.width, size.height),
        verticalFov: fsrModsCache.FSR31_SCENE_FOV,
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

  return {
    getModsCache: () => fsrModsCache,
    disposeFsrResources,
    declineFsr,
    prepareFsrFrame,
    presentFsrTexture,
    fsrCompositeHistory,
    presentCompositeFsr,
    renderFsrFrame,
    getTarget: () => fsrTarget,
    clearTarget: () => { fsrTarget = null },
    getState: () => ({ ...fsrState }),
    getMipBias: () => fsrMipBias,
    setMipBias: (v) => { fsrMipBias = v },
  }
}
