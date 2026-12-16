import { linkProgram } from './gl-util.js'
import { COPY_FRAG } from './renderer-glsl.js'

const FSR31_RATIOS = new Map([
  ['fsr31-quality', 1.5],
  ['fsr31-balanced', 1.7],
  ['fsr31-performance', 2],
])

export function fsr31RenderSize(mode, width, height) {
  const ratio = FSR31_RATIOS.get(mode)
  if (!ratio) return null
  return {
    width: Math.max(1, Math.floor(width / ratio)),
    height: Math.max(1, Math.floor(height / ratio)),
  }
}

function halton(index, base) {
  let fraction = 1
  let value = 0
  for (; index > 0; index = Math.floor(index / base)) {
    fraction /= base
    value += fraction * (index % base)
  }
  return value
}

export function fsr31Jitter(index, renderWidth, outputWidth) {
  const phaseCount = Math.trunc(8 * (outputWidth / renderWidth) ** 2)
  const sample = index % phaseCount + 1
  return { phaseCount, offset: [halton(sample, 2) - 0.5, 0.5 - halton(sample, 3)] }
}

// 正交精灵的遮挡由绘制顺序决定。为当前可见的不透明表面保留该顺序，并将
// 每个合成平面编码成 FSR 透视深度；颜色绘制不使用这些深度值。
const NEAR = 1
const FAR = 32
const DEPTH_SCALE = FAR / (FAR - NEAR)
export const FSR31_SCENE_FOV = Math.PI / 3

export function fsr31DepthToView(renderWidth, renderHeight, perspectiveProjection) {
  if (perspectiveProjection) {
    // WebGL window depth = (clipZ / clipW + 1) / 2. Match FSR's
    // deviceToView.y / (deviceDepth - deviceToView.x) convention.
    return [
      Math.max(1 + 2 ** -23, (1 - perspectiveProjection[10]) / 2),
      perspectiveProjection[14] / 2,
      1 / perspectiveProjection[0],
      1 / perspectiveProjection[5],
    ]
  }
  const halfAngle = Math.tan(FSR31_SCENE_FOV / 2)
  return [DEPTH_SCALE, -NEAR * DEPTH_SCALE, halfAngle * renderWidth / renderHeight, halfAngle]
}

export function fsr31LayerDepth(index, layerCount) {
  const viewDepth = 2 + 14 * (layerCount - index - 1) / Math.max(1, layerCount - 1)
  return DEPTH_SCALE - NEAR * DEPTH_SCALE / viewDepth
}

const SCENE_VERTEX = `#version 300 es
in vec3 a_Position;
in vec2 a_TexCoord;
uniform mat4 u_MVP;
uniform mat4 u_PrevMVP;
uniform vec2 u_JitterNDC;
out vec2 v_UV;
out highp vec2 v_Motion;
void main() {
  vec4 currentClip = u_MVP * vec4(a_Position, 1.0);
  vec4 prevClip = u_PrevMVP * vec4(a_Position, 1.0);
  // 此路径的正交平面 w 恒为 1，线性插值就是逐像素的真实重投影。
  v_Motion = 0.5 * (prevClip.xy - currentClip.xy);
  gl_Position = currentClip + vec4(u_JitterNDC, 0.0, 0.0);
  v_UV = a_TexCoord;
}`

// 使用 copy shader 的同一套采样、色调与 alpha。两个附件都使用正常的 source over。
// 对 reactive 附件，半透明覆盖累加到已有遮罩上，后画的完全不透明像素清除身后的遮罩。
const SCENE_COLOR_FRAGMENT = COPY_FRAG
  .replace('out vec4 fragColor;', 'layout(location=0) out vec4 fragColor;\nlayout(location=1) out vec4 reactive;')
  .replace('fragColor = c;', `fragColor = c;
  float coverage = clamp(c.a, 0.0, 1.0);
  reactive = vec4(coverage < 1.0 ? 1.0 : 0.0, 0.0, 0.0, coverage);`)

const SCENE_MOTION_FRAGMENT = `#version 300 es
precision mediump float;
in vec2 v_UV;
in highp vec2 v_Motion;
uniform sampler2D u_Tex;
uniform vec4 u_Color4;
uniform float u_MipBias;
uniform highp float u_Depth;
layout(location=0) out highp vec2 motion;
void main() {
  // 半透明区域仍用背后不透明面的运动和深度，颜色变化由 reactive 降低历史权重。
  if (texture(u_Tex, v_UV, u_MipBias).a * u_Color4.a < 1.0) discard;
  motion = v_Motion;
  gl_FragDepth = u_Depth;
}`

export function createFsr31SceneInputs(gl, glReg) {
  let targets = null
  let colorProgram = null
  let motionProgram = null

  function makeProgram(fragment) {
    const program = glReg.program(linkProgram(gl, SCENE_VERTEX, fragment))
    const uniform = (name) => gl.getUniformLocation(program, name)
    return {
      program,
      mvp: uniform('u_MVP'),
      prevMvp: uniform('u_PrevMVP'),
      jitter: uniform('u_JitterNDC'),
      tex: uniform('u_Tex'),
      color: uniform('u_Color4'),
      depth: uniform('u_Depth'),
      mipBias: uniform('u_MipBias'),
      frameOrigin: uniform('u_FrameOrigin'),
      frameU: uniform('u_FrameU'),
      frameV: uniform('u_FrameV'),
      blendPrep: uniform('u_BlendPrep'),
    }
  }

  function destroyTargets() {
    if (!targets) return
    for (const fbo of [targets.colorFbo, targets.motionFbo]) {
      gl.deleteFramebuffer(fbo)
      glReg.release(fbo)
    }
    for (const texture of [targets.color, targets.reactive, targets.motion, targets.depth]) {
      gl.deleteTexture(texture)
      glReg.release(texture)
    }
    targets = null
  }

  function makeTexture(format, width, height, filter) {
    const texture = glReg.texture(gl.createTexture())
    if (!texture) throw new Error('FSR 3.1 场景纹理分配失败')
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return texture
  }

  function makeFramebuffer() {
    const fbo = glReg.framebuffer(gl.createFramebuffer())
    if (!fbo) throw new Error('FSR 3.1 场景帧缓冲分配失败')
    return fbo
  }

  function attach(point, texture) {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, point, gl.TEXTURE_2D, texture, 0)
  }

  function checkFramebuffer(label) {
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
    if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error(`FSR 3.1 ${label}帧缓冲不完整 (${status})`)
  }

  function prepare(width, height) {
    if (targets?.width === width && targets.height === height) return
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('FSR 3.1 需要可渲染浮点纹理')
    colorProgram ??= makeProgram(SCENE_COLOR_FRAGMENT)
    motionProgram ??= makeProgram(SCENE_MOTION_FRAGMENT)
    destroyTargets()
    targets = { width, height, colorFbo: null, motionFbo: null, color: null, reactive: null, motion: null, depth: null }
    gl.activeTexture(gl.TEXTURE0)
    try {
      targets.color = makeTexture(gl.RGBA8, width, height, gl.LINEAR)
      targets.reactive = makeTexture(gl.RGBA8, width, height, gl.NEAREST)
      targets.motion = makeTexture(gl.RG16F, width, height, gl.NEAREST)
      targets.depth = makeTexture(gl.DEPTH_COMPONENT32F, width, height, gl.NEAREST)
      targets.colorFbo = makeFramebuffer()
      gl.bindFramebuffer(gl.FRAMEBUFFER, targets.colorFbo)
      attach(gl.COLOR_ATTACHMENT0, targets.color)
      attach(gl.COLOR_ATTACHMENT1, targets.reactive)
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])
      checkFramebuffer('颜色与反应遮罩')
      targets.motionFbo = makeFramebuffer()
      gl.bindFramebuffer(gl.FRAMEBUFFER, targets.motionFbo)
      attach(gl.COLOR_ATTACHMENT0, targets.motion)
      attach(gl.DEPTH_ATTACHMENT, targets.depth)
      checkFramebuffer('运动矢量与深度')
    } catch (err) {
      destroyTargets()
      throw err
    } finally {
      gl.bindTexture(gl.TEXTURE_2D, null)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    }
  }

  function draw(clearColor, jitter, draws, mipBias = 0) {
    const { width, height, colorFbo, motionFbo } = targets
    const dx = 2 * jitter[0] / width
    const dy = 2 * jitter[1] / height
    gl.viewport(0, 0, width, height)
    gl.activeTexture(gl.TEXTURE0)
    gl.disable(gl.SCISSOR_TEST)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.CULL_FACE)
    gl.colorMask(true, true, true, true)
    gl.bindFramebuffer(gl.FRAMEBUFFER, colorFbo)
    gl.clearBufferfv(gl.COLOR, 0, clearColor)
    gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0])
    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.useProgram(colorProgram.program)
    gl.uniform2f(colorProgram.jitter, dx, dy)
    gl.uniform1i(colorProgram.tex, 0)
    gl.uniform1f(colorProgram.mipBias, mipBias)
    gl.uniform2f(colorProgram.frameOrigin, 0, 0)
    gl.uniform2f(colorProgram.frameU, 1, 0)
    gl.uniform2f(colorProgram.frameV, 0, 1)
    gl.uniform1i(colorProgram.blendPrep, 0)
    for (const { texture, mvp, color } of draws) {
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.uniformMatrix4fv(colorProgram.mvp, false, mvp)
      gl.uniform4fv(colorProgram.color, color)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, motionFbo)
    gl.disable(gl.BLEND)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.depthMask(true)
    gl.clearBufferfv(gl.DEPTH, 0, [1])
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0])
    gl.useProgram(motionProgram.program)
    gl.uniform2f(motionProgram.jitter, dx, dy)
    gl.uniform1i(motionProgram.tex, 0)
    gl.uniform1f(motionProgram.mipBias, mipBias)
    for (const { texture, mvp, prevMvp, color, depth } of draws) {
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.uniformMatrix4fv(motionProgram.mvp, false, mvp)
      gl.uniformMatrix4fv(motionProgram.prevMvp, false, prevMvp)
      gl.uniform4fv(motionProgram.color, color)
      gl.uniform1f(motionProgram.depth, depth)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
    }
    gl.depthMask(false)
    gl.disable(gl.DEPTH_TEST)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    return targets
  }

  return {
    prepare,
    draw,
    dispose() {
      destroyTargets()
      for (const info of [colorProgram, motionProgram]) {
        if (!info) continue
        gl.deleteProgram(info.program)
        glReg.release(info.program)
      }
      colorProgram = null
      motionProgram = null
    },
  }
}
