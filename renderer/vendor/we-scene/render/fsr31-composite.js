import { createFsr31Gl } from './fsr31-gl.js'

const REPROJECT = `#version 300 es
precision highp float;
precision highp int;

uniform highp sampler2D uColor;
uniform highp sampler2D uDepth;
uniform highp sampler2D uPreviousColor;
uniform highp sampler2D uPreviousDepth;
uniform vec4 uInverseViewProjection[4];
uniform vec4 uPreviousViewProjection[4];
uniform vec2 uJitter;
uniform vec2 uPreviousJitter;
uniform bool uPerspective;
uniform bool uHdr;
layout(location = 0) out vec2 outMotion;
layout(location = 1) out float outReactive;

const float FAR_CLEAR = 0.9999999;
const float PROJECTION_EPSILON = 1e-7;

void main() {
  vec2 size = vec2(textureSize(uDepth, 0));
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  vec2 uv = gl_FragCoord.xy / size;
  vec2 ndc = uv * 2.0 - 1.0;
  float depth = texelFetch(uDepth, pixel, 0).r;
  bool background = depth >= FAR_CLEAR;
  mat4 inverseVp = mat4(uInverseViewProjection[0], uInverseViewProjection[1],
                       uInverseViewProjection[2], uInverseViewProjection[3]);
  mat4 previousVp = mat4(uPreviousViewProjection[0], uPreviousViewProjection[1],
                        uPreviousViewProjection[2], uPreviousViewProjection[3]);
  vec4 homogeneous = inverseVp * vec4(ndc, depth * 2.0 - 1.0, 1.0);
  vec4 world = homogeneous / homogeneous.w;
  if (background && uPerspective) {
    // A cleared perspective pixel describes a viewing ray. The projective
    // difference also handles an infinite far plane without dividing by w.
    vec4 nearHomogeneous = inverseVp * vec4(ndc, -1.0, 1.0);
    vec4 nearPoint = nearHomogeneous / nearHomogeneous.w;
    world = vec4(world.xyz - nearPoint.xyz, 0.0);
  }

  vec4 previous = previousVp * world;
  bool invalid = background && uPerspective ? !(abs(previous.w) > PROJECTION_EPSILON) : !(previous.w > PROJECTION_EPSILON);
  if (invalid || any(isinf(previous)) || any(isnan(previous))) {
    outMotion = vec2(0.0);
    outReactive = 1.0;
    return;
  }

  vec3 previousNdc = previous.xyz / previous.w;
  vec2 previousUnjittered = previousNdc.xy * 0.5 + 0.5;
  vec2 historyUv = previousUnjittered + uPreviousJitter / size;
  outMotion = clamp(previousUnjittered - (uv - uJitter / size), vec2(-2.0), vec2(2.0));
  vec2 edge = vec2(0.5) / size;
  float expectedDepth = background ? 1.0 : previousNdc.z * 0.5 + 0.5;
  if (any(lessThan(historyUv, edge)) || any(greaterThan(historyUv, vec2(1.0) - edge)) ||
      expectedDepth < 0.0 || expectedDepth > 1.0) {
    outReactive = 1.0;
    return;
  }

  float historyDepth = texture(uPreviousDepth, historyUv).r;
  // Perspective device depth is nonlinear. Scale the comparison by distance
  // to the far endpoint so that nearby changes remain meaningful at depth.
  float depthScale = uPerspective ? max(0.002, 1.0 - expectedDepth) : 1.0;
  float depthDifference = abs(expectedDepth - historyDepth) / depthScale;
  float depthReaction = smoothstep(0.012, 0.065, depthDifference);
  if (background != (historyDepth >= FAR_CLEAR)) depthReaction = 1.0;

  // Sub-pixel jitter changes a high-contrast edge's coverage from one frame
  // to the next. A single-sample comparison would call that a reactive edge
  // and disable the history exactly where antialiasing is needed. Compare
  // against the same four previous texels that a bilinear lookup would
  // interpolate. Unchanged resolution edges then accumulate.
  vec3 color = texelFetch(uColor, pixel, 0).rgb;
  ivec2 p = ivec2(floor(historyUv * size - 0.5));
  ivec2 last = ivec2(size) - 1;
  vec3 a = texelFetch(uPreviousColor, clamp(p, ivec2(0), last), 0).rgb;
  vec3 b = texelFetch(uPreviousColor, clamp(p + ivec2(1, 0), ivec2(0), last), 0).rgb;
  vec3 c = texelFetch(uPreviousColor, clamp(p + ivec2(0, 1), ivec2(0), last), 0).rgb;
  vec3 d = texelFetch(uPreviousColor, clamp(p + 1, ivec2(0), last), 0).rgb;
  vec3 historyLow = min(min(a, b), min(c, d));
  vec3 historyHigh = max(max(a, b), max(c, d));
  vec3 difference = max(vec3(0.0), max(color - historyHigh, historyLow - color));
  if (uHdr) difference /= 1.0 + max(abs(color), max(abs(historyLow), abs(historyHigh)));
  float colorDifference = max(max(difference.r, difference.g), difference.b);
  float colorReaction = smoothstep(0.03, 0.22, colorDifference);
  // FSR documentation recommends keeping reactive <= 0.9. At 1 it defeats
  // the history entirely; tiny incidental differences are not full disocclusion.
  outReactive = min(0.9, max(depthReaction, colorReaction));
}`

const CLEAR = new Float32Array(4)

export function createFsr31CompositeInputs(gl, glReg) {
  if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('FSR 3.1 需要可渲染浮点纹理')

  const gpu = createFsr31Gl(gl, glReg)
  let reproject
  try {
    reproject = gpu.program(REPROJECT)
  } catch (error) {
    gpu.dispose()
    throw error
  }

  let targets = null
  let current = 0
  let previousJitter = null
  let prepared = false
  let disposed = false

  function createSceneTargets(width, height, colorFormat) {
    return [0, 1].map(() => {
      const color = gpu.texture(width, height, colorFormat, { linear: true })
      const depth = gpu.texture(width, height, gl.DEPTH_COMPONENT32F, { linear: true })
      const fbo = gpu.framebuffer([color], depth)
      return { fbo, color, depth, width, height, colorFormat }
    })
  }

  function prepare(width, height, hdr = false) {
    if (disposed) throw new Error('FSR 3.1 场景输入已销毁')
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw new Error('FSR 3.1 场景输入尺寸无效')
    }
    hdr = Boolean(hdr)
    if (targets?.width !== width || targets.height !== height || targets.hdr !== hdr) {
      const previousFramebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING)
      const previousActiveTexture = gl.getParameter(gl.ACTIVE_TEXTURE)
      gpu.releaseTargets()
      targets = null
      current = 0
      previousJitter = null
      prepared = false
      try {
        let scenes
        if (hdr) {
          scenes = createSceneTargets(width, height, gl.RGBA16F)
        } else {
          try {
            scenes = createSceneTargets(width, height, gl.RGB8)
          } catch {
            gpu.releaseTargets()
            scenes = createSceneTargets(width, height, gl.RGBA8)
          }
        }
        const motion = gpu.texture(width, height, gl.RG16F)
        const reactive = gpu.texture(width, height, gl.R8)
        const analysisFbo = gpu.framebuffer([motion, reactive])
        targets = { scenes, width, height, hdr, motion, reactive, analysisFbo }
      } catch (error) {
        gpu.releaseTargets()
        throw error
      } finally {
        gl.activeTexture(previousActiveTexture)
        gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
      }
    }
    prepared = true
    return targets.scenes[current]
  }

  function resolve({ inverseViewProjection, previousViewProjection, jitter, perspective, reset }) {
    if (!prepared) throw new Error('FSR 3.1 场景输入未准备')
    const { width, height, hdr, scenes, analysisFbo, motion, reactive } = targets
    const { color, depth } = scenes[current]
    const previousFramebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING)
    const previousViewport = gl.getParameter(gl.VIEWPORT)
    const previousActiveTexture = gl.getParameter(gl.ACTIVE_TEXTURE)
    const previousVertexArray = gl.getParameter(gl.VERTEX_ARRAY_BINDING)
    const previousBlend = gl.isEnabled(gl.BLEND)
    const previousDepthTest = gl.isEnabled(gl.DEPTH_TEST)
    const previousCullFace = gl.isEnabled(gl.CULL_FACE)
    const previousScissor = gl.isEnabled(gl.SCISSOR_TEST)
    const previousStencil = gl.isEnabled(gl.STENCIL_TEST)
    const previousColorMask = gl.getParameter(gl.COLOR_WRITEMASK)
    const previousDepthMask = gl.getParameter(gl.DEPTH_WRITEMASK)
    gl.disable(gl.BLEND)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.SCISSOR_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.colorMask(true, true, true, true)
    gl.depthMask(false)
    try {
      if (reset || !previousJitter || !inverseViewProjection || !previousViewProjection) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, analysisFbo)
        gl.clearBufferfv(gl.COLOR, 0, CLEAR)
        gl.clearBufferfv(gl.COLOR, 1, CLEAR)
      } else {
        const previous = scenes[1 - current]
        // Matrix columns are vec4 arrays so the shared uniform uploader can
        // bind each whole matrix with a single uniform4fv call.
        gpu.draw(reproject, analysisFbo, width, height, {
          uColor: color,
          uDepth: depth,
          uPreviousColor: previous.color,
          uPreviousDepth: previous.depth,
          'uInverseViewProjection[0]': inverseViewProjection,
          'uPreviousViewProjection[0]': previousViewProjection,
          uJitter: jitter,
          uPreviousJitter: previousJitter,
          uPerspective: Boolean(perspective),
          uHdr: hdr,
        })
      }
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
      gl.viewport(previousViewport[0], previousViewport[1], previousViewport[2], previousViewport[3])
      gl.bindVertexArray(previousVertexArray)
      gl.activeTexture(previousActiveTexture)
      previousBlend ? gl.enable(gl.BLEND) : gl.disable(gl.BLEND)
      previousDepthTest ? gl.enable(gl.DEPTH_TEST) : gl.disable(gl.DEPTH_TEST)
      previousCullFace ? gl.enable(gl.CULL_FACE) : gl.disable(gl.CULL_FACE)
      previousScissor ? gl.enable(gl.SCISSOR_TEST) : gl.disable(gl.SCISSOR_TEST)
      previousStencil ? gl.enable(gl.STENCIL_TEST) : gl.disable(gl.STENCIL_TEST)
      gl.colorMask(previousColorMask[0], previousColorMask[1], previousColorMask[2], previousColorMask[3])
      gl.depthMask(previousDepthMask)
    }
    previousJitter = [jitter[0], jitter[1]]
    current = 1 - current
    prepared = false
    return { color, depth, motion, reactive }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    gpu.dispose()
    targets = null
    previousJitter = null
    prepared = false
  }

  return { prepare, resolve, dispose }
}
