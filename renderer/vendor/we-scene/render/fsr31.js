// AMD FidelityFX Super Resolution 3.1.4 upscaler on WebGL2.
// Original algorithm and shader terms: AMD FidelityFX SDK 1.1.4
// (c6efa6bf7f2027b3ec94f28578bb5965eabb9e55), Copyright (C) 2024 AMD.
// MIT license; see the repository LICENSE for the redistribution terms.

import { createFsr31Gl } from './fsr31-gl.js'
import { createFsr31Pyramid } from './fsr31-pyramid.js'
import { FSR31_SHADERS } from './fsr31-shaders.js'
import { RECONSTRUCT_VERT, DEPTH_ONLY_FRAG, STATIONARY_DEPTH_FRAG, UPSCALE_LOCKS_FRAG } from './fsr31-scatter.js'

// FsrRcasCon(2): two stops of attenuation gives a linear factor of 0.25.
const RCAS_CONFIG = new Uint32Array([0x3e800000, 0x34003400, 0, 0])
const ZERO = new Float32Array([0, 0, 0, 0])
const FAR_DEPTH = new Float32Array([1])
const RESET_EXPOSURE = new Float32Array([-1, 1, 0, 0])

function pyramidSize(w, h) {
  const rw = Math.max(1, w >> 1)
  const rh = Math.max(1, h >> 1)
  return {
    width: rw,
    height: rh,
    levels: Math.min(6, Math.max(1, Math.floor(Math.log2(Math.max(w, h))))),
  }
}

export function createFsr31Upscaler(gl, registry) {
  const c = createFsr31Gl(gl, registry)
  let pyramid
  let programs
  try {
    pyramid = createFsr31Pyramid(gl, registry)
    programs = {
      prepareInputs: c.program(FSR31_SHADERS.prepareInputs),
      shadingChange: c.program(FSR31_SHADERS.shadingChange),
      prepareReactivity: c.program(FSR31_SHADERS.prepareReactivity),
      lumaInstability: c.program(FSR31_SHADERS.lumaInstability),
      accumulate: c.program(FSR31_SHADERS.accumulate),
      rcas: c.program(FSR31_SHADERS.rcas),
      reconstruct: c.program(DEPTH_ONLY_FRAG, RECONSTRUCT_VERT),
      copyDepth: c.program(STATIONARY_DEPTH_FRAG),
      upscaleLocks: c.program(UPSCALE_LOCKS_FRAG),
    }
  } catch (error) {
    pyramid?.destroy()
    c.dispose()
    throw error
  }
  let sizes = null
  let targets = null
  let frame = null
  let disposed = false

  function allocate(width, height, outputWidth, outputHeight) {
    c.releaseTargets()
    targets = null
    sizes = null
    const half = pyramidSize(width, height)
    const tex = (format, linear = false) => c.texture(width, height, format, { linear })
    const out = (format, linear = false) => c.texture(outputWidth, outputHeight, format, { linear })
    const pair = (make) => [make(), make()]
    const t = {
      dilatedMotion: tex(gl.RG16F, true),
      dilatedDepth: tex(gl.R32F),
      farthestDepth: tex(gl.R16F, true),
      currentLuma: pair(() => tex(gl.R16F, true)),
      dilatedMasks: tex(gl.RGBA8, true),
      shadingChange: c.texture(half.width, half.height, gl.R8, { linear: true }),
      lowLocks: tex(gl.R8),
      newLocks: out(gl.R8),
      reconstructedDepth: tex(gl.DEPTH_COMPONENT32F),
      lumaHistory: pair(() => tex(gl.RGBA16F, true)),
      accumulation: pair(() => tex(gl.R8, true)),
      internalColor: pair(() => out(gl.RGBA16F, true)),
      lumaInstability: tex(gl.R16F, true),
      farthestDepthMip1: c.texture(half.width, half.height, gl.R16F, { linear: true }),
      frameInfo: pair(() => c.texture(1, 1, gl.RGBA32F)),
      spdMips: c.texture(half.width, half.height, gl.RG16F, { linear: true, levels: half.levels }),
      lanczos: c.texture(128, 1, gl.R16F, { linear: true }),
      output: out(gl.RGBA16F, true),
      zero: c.texture(1, 1, gl.R8),
    }
    t.fbo = {
      prepareInputs: t.currentLuma.map((luma) => c.framebuffer([t.dilatedMotion, t.dilatedDepth, t.farthestDepth, luma])),
      prepareReactivity: t.accumulation.map((accumulation) => c.framebuffer([t.dilatedMasks, t.lowLocks, accumulation])),
      lumaInstability: t.lumaHistory.map((history) => c.framebuffer([history, t.lumaInstability])),
      accumulate: t.internalColor.map((history) => c.framebuffer([history])),
      exposure: t.frameInfo.map((exposure) => c.framebuffer([exposure])),
      shadingChange: c.framebuffer([t.shadingChange]),
      newLocks: c.framebuffer([t.newLocks]),
      reconstructedDepth: c.framebuffer([], t.reconstructedDepth),
      output: c.framebuffer([t.output]),
    }

    // ffx_fsr3upscaler.cpp: interval 2*i/127 mapped by sinc · sinc/2,
    // rounded to signed 16-bit, sampled through R16_SNORM in the SDK.
    // WebGL2 filters R16F natively and has no core R16_SNORM.
    const weights = new Float32Array(128)
    const sinc = (z) => Math.abs(z) < 1e-7 ? 1 : Math.sin(Math.PI * z) / (Math.PI * z)
    for (let i = 0; i < 128; i++) {
      const x = 2 * i / 127
      weights[i] = Math.round(sinc(x) * sinc(x / 2) * 32767) / 32767
    }
    gl.bindTexture(gl.TEXTURE_2D, t.lanczos)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 128, 1, gl.RED, gl.FLOAT, weights)
    gl.bindTexture(gl.TEXTURE_2D, null)
    targets = t
    sizes = { width, height, outputWidth, outputHeight }
    frame = { turn: 0, frameIndex: 0, last: null }
  }

  function resetHistories() {
    const f = targets.fbo
    const previous = 1 - frame.turn
    gl.bindFramebuffer(gl.FRAMEBUFFER, f.prepareInputs[previous])
    gl.clearBufferfv(gl.COLOR, 3, ZERO)
    gl.bindFramebuffer(gl.FRAMEBUFFER, f.prepareReactivity[previous])
    gl.clearBufferfv(gl.COLOR, 2, ZERO)
    gl.bindFramebuffer(gl.FRAMEBUFFER, f.lumaInstability[previous])
    gl.clearBufferfv(gl.COLOR, 0, ZERO)
    gl.bindFramebuffer(gl.FRAMEBUFFER, f.exposure[previous])
    gl.clearBufferfv(gl.COLOR, 0, RESET_EXPOSURE)
    frame.frameIndex = 0
    frame.last = null
  }

  function setDrawState() {
    gl.disable(gl.BLEND)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.SCISSOR_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.colorMask(true, true, true, true)
    gl.depthMask(false)
    gl.activeTexture(gl.TEXTURE0)
  }

  function checkError(stage) {
    const err = gl.getError()
    if (err !== gl.NO_ERROR) throw new Error(`FSR 3.1 ${stage} GL 错误 ${err}`)
  }

  function pass(key, fbo, width, height, values) {
    c.draw(programs[key], fbo, width, height, values)
    if (frame.frameIndex === 0) checkError(key)
  }

  function reconstructDepth(motion, depth, depthToView, stationary) {
    const { width, height } = sizes
    const program = stationary ? programs.copyDepth : programs.reconstruct
    c.use(program, targets.fbo.reconstructedDepth, width, height, {
      uSize: [width, height], uDepth: depth, uMotion: motion, uDepthToView: depthToView,
    })
    gl.enable(gl.DEPTH_TEST)
    gl.depthMask(true)
    if (stationary) {
      gl.depthFunc(gl.ALWAYS)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    } else {
      gl.depthFunc(gl.LESS)
      gl.clearBufferfv(gl.DEPTH, 0, FAR_DEPTH)
      gl.drawArraysInstanced(gl.POINTS, 0, 4, width * height)
    }
    gl.depthFunc(gl.LESS)
    gl.depthMask(false)
    gl.disable(gl.DEPTH_TEST)
    if (frame.frameIndex === 0) checkError('重投影深度')
  }

  function dispatch({ color, depth, motion, reactive, jitter, jitterPhaseCount, deltaTimeMs, reset = false, depthToView, verticalFov, hdr = false, inputSrgb = false, stationary = false }) {
    if (!targets) throw new Error('FSR 3.1 尚未 prepare')
    if (disposed) throw new Error('FSR 3.1 已销毁')
    const { width, height, outputWidth, outputHeight } = sizes
    const halfSize = pyramidSize(width, height)
    setDrawState()
    if (reset || frame.last === null) resetHistories()
    if (hdr) programs.accumulateHdr ??= c.program(FSR31_SHADERS.accumulateHdr)
    const turn = frame.turn
    const prevTurn = 1 - turn
    const previous = frame.last
    const prevW = previous?.inputWidth ?? width
    const prevH = previous?.inputHeight ?? height
    const prevOutW = previous?.outputWidth ?? outputWidth
    const prevOutH = previous?.outputHeight ?? outputHeight
    const prevJitter = previous?.jitter ?? jitter
    const phaseCount = jitterPhaseCount || Math.trunc(8 * (outputWidth / width) ** 2)
    const deltaTime = Math.max(0, Math.min(1, deltaTimeMs / 1000))
    const constants = {
      iRenderSize: [width, height], iPreviousFrameRenderSize: [prevW, prevH],
      iUpscaleSize: [outputWidth, outputHeight], iPreviousFrameUpscaleSize: [prevOutW, prevOutH],
      iMaxRenderSize: [width, height], iMaxUpscaleSize: [outputWidth, outputHeight],
      fDeviceToViewDepth: depthToView,
      fJitter: jitter, fPreviousFrameJitter: prevJitter,
      fMotionVectorScale: [1, 1], fDownscaleFactor: [width / outputWidth, height / outputHeight],
      fMotionVectorJitterCancellation: [0, 0], fTanHalfFOV: Math.tan(verticalFov / 2) * width / height,
      fJitterSequenceLength: phaseCount,
      fDeltaTime: deltaTime, fDeltaPreExposure: 1, fViewSpaceToMetersFactor: 1, fFrameIndex: frame.frameIndex,
      fVelocityFactor: 1, fReactivenessScale: 1, fShadingChangeScale: 1,
      fAccumulationAddedPerFrame: 1 / 3, fMinDisocclusionAccumulation: -1 / 3,
      rcasConfig: RCAS_CONFIG,
      uSrgb: inputSrgb,
    }
    const t = targets
    const f = t.fbo
    const exposed = t.frameInfo[turn]
    const prevExposed = t.frameInfo[prevTurn]

    pass('prepareInputs', f.prepareInputs[turn], width, height, {
      ...constants, r_input_motion_vectors: motion, r_input_depth: depth, r_input_color_jittered: color,
    })
    reconstructDepth(t.dilatedMotion, t.dilatedDepth, depthToView, stationary)
    pyramid.runLuma({ width, height, currentLuma: t.currentLuma[turn], farthestDepth: t.farthestDepth,
      previousFrameInfo: prevExposed, frameInfo: exposed, farthestDepthMip1: t.farthestDepthMip1, deltaTime })
    pyramid.runShading({ width, height, previousWidth: prevW, previousHeight: prevH,
      currentLuma: t.currentLuma[turn], previousLuma: t.currentLuma[prevTurn], dilatedMotion: t.dilatedMotion,
      exposure: exposed, jitter, previousJitter: prevJitter, deltaPreExposure: 1, pyramid: t.spdMips })
    pass('shadingChange', f.shadingChange, halfSize.width, halfSize.height, { ...constants, r_spd_mips: t.spdMips })
    pass('prepareReactivity', f.prepareReactivity[turn], width, height, {
      ...constants, r_reconstructed_previous_nearest_depth: t.reconstructedDepth,
      r_dilated_motion_vectors: t.dilatedMotion, r_dilated_depth: t.dilatedDepth,
      r_reactive_mask: reactive ?? t.zero, r_transparency_and_composition_mask: t.zero,
      r_accumulation: t.accumulation[prevTurn], r_shading_change: t.shadingChange,
      r_current_luma: t.currentLuma[turn], r_input_exposure: exposed,
    })
    pass('upscaleLocks', f.newLocks, outputWidth, outputHeight, {
      uLowLocks: t.lowLocks, uRenderSize: [width, height], uOutputSize: [outputWidth, outputHeight], uJitter: jitter,
    })
    pass('lumaInstability', f.lumaInstability[turn], width, height, {
      ...constants, r_input_exposure: exposed, r_dilated_reactive_masks: t.dilatedMasks,
      r_dilated_motion_vectors: t.dilatedMotion, r_frame_info: exposed,
      r_luma_history: t.lumaHistory[prevTurn], r_farthest_depth_mip1: t.farthestDepthMip1,
      r_current_luma: t.currentLuma[turn],
    })
    pass(hdr ? 'accumulateHdr' : 'accumulate', f.accumulate[turn], outputWidth, outputHeight, {
      ...constants, r_input_exposure: exposed, r_dilated_reactive_masks: t.dilatedMasks,
      r_dilated_motion_vectors: t.dilatedMotion, r_input_motion_vectors: motion,
      r_internal_upscaled_color: t.internalColor[prevTurn], r_lanczos_lut: t.lanczos,
      r_farthest_depth_mip1: t.farthestDepthMip1, r_current_luma: t.currentLuma[turn],
      r_luma_instability: t.lumaInstability, r_input_color_jittered: color,
      r_new_locks: t.newLocks, r_accumulation: t.accumulation[prevTurn],
    })
    pass('rcas', f.output, outputWidth, outputHeight, {
      ...constants, r_input_exposure: exposed, r_rcas_input: t.internalColor[turn],
    })
    frame.turn = prevTurn
    frame.frameIndex += 1
    frame.last = { inputWidth: width, inputHeight: height, outputWidth, outputHeight, jitter: [...jitter] }
    return t.output
  }

  return {
    prepare(width, height, outputWidth, outputHeight) {
      if (disposed) throw new Error('FSR 3.1 已销毁')
      if (!(width >= 2 && height >= 2 && outputWidth >= width && outputHeight >= height)) throw new Error('FSR 3.1 尺寸无效')
      if (sizes?.width === width && sizes.height === height && sizes.outputWidth === outputWidth && sizes.outputHeight === outputHeight) return
      allocate(width, height, outputWidth, outputHeight)
    },
    dispatch,
    dispose() {
      if (disposed) return
      disposed = true
      pyramid.destroy()
      c.dispose()
      targets = null
      sizes = null
    },
  }
}
