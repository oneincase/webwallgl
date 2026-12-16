// Adapted from AMD FidelityFX SDK 1.1.4 (FSR 3.1.4), revision
// c6efa6bf7f2027b3ec94f28578bb5965eabb9e55. See ffx_spd.h and the
// ffx_fsr3upscaler_{luma,shading_change}_pyramid.h GPU sources.
//
// Copyright (C) 2024 Advanced Micro Devices, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

import { linkProgram } from './gl-util.js'

const fullscreenVertex = `#version 300 es
void main() {
    vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

const fragmentHeader = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
layout(location = 0) out vec4 outColor;
`

const sourceReduction = `
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy) * 2;
    vec2 a = loadSource(p);
    vec2 b = loadSource(p + ivec2(0, 1));
    vec2 c = loadSource(p + ivec2(1, 0));
    vec2 d = loadSource(p + ivec2(1, 1));
    outColor = vec4((a + b + c + d) * 0.25, 0.0, 0.0);
}`

const lumaSource = `${fragmentHeader}
uniform sampler2D u_CurrentLuma;
uniform ivec2 u_RenderSize;
const float epsilon = 6.10e-5;

vec2 loadSource(ivec2 p) {
    float luma = texelFetch(u_CurrentLuma, clamp(p, ivec2(0), u_RenderSize - 1), 0).r;
    return vec2(max(epsilon, log(max(luma, epsilon))), luma);
}
${sourceReduction}`

// Keep the SDK's nine compare-swap operations independent. Inlining them in
// the shader gives WebGL compilers constant indices and no inout aliases.
const sortSteps = [[0, 3], [1, 4], [0, 2], [1, 3], [0, 1], [2, 4], [1, 2], [3, 4], [2, 3]]
  .map(([a, b]) => `
    lo = min(samples[${a}], samples[${b}]);
    samples[${b}] = max(samples[${a}], samples[${b}]);
    samples[${a}] = lo;`).join('')

const shadingSource = `${fragmentHeader}
uniform sampler2D u_CurrentLuma;
uniform sampler2D u_PreviousLuma;
uniform sampler2D u_DilatedMotion;
uniform sampler2D u_Exposure;
uniform ivec2 u_RenderSize;
uniform ivec2 u_PreviousRenderSize;
uniform vec2 u_Jitter;
uniform vec2 u_PreviousJitter;
uniform float u_DeltaPreExposure;

const float epsilon = 6.10e-5;
const float fp16Max = 65504.0;
const ivec2 offsets[5] = ivec2[5](ivec2(0), ivec2(-1, 0), ivec2(1, 0),
                                 ivec2(0, -1), ivec2(0, 1));

void sortSet(inout float samples[5]) {
    float lo;
    ${sortSteps}
}

float minimumDifference(float current[5], float previous[5]) {
    sortSet(current);
    sortSet(previous);
    float nearest = fp16Max - 1.0;
    int a = 0;
    int b = 0;
    // The input samples are clamped to epsilon, hence the SDK's initial
    // test against its smallest positive FP32 value always succeeds.
    for (int i = 0; i < 5; i++) {
        float lhs = current[a];
        float rhs = previous[b];
        float diff = lhs - rhs;
        if (!(abs(diff) > epsilon)) return 0.0;
        diff = sign(diff) * (1.0 - min(lhs, rhs) / max(lhs, rhs));
        if (abs(diff) < abs(nearest)) nearest = diff;
        // The SDK increments a and then compares again with the advanced a.
        a += int(lhs < rhs);
        // On the last iteration both indices are unused after the comparison.
        if (i < 4) b += int(current[a] >= rhs);
    }
    return nearest < fp16Max - 1.0 ? nearest : 0.0;
}

vec2 loadSource(ivec2 p) {
    p = clamp(p, ivec2(0), u_RenderSize - 1);
    vec2 uv = (vec2(p) + 0.5) / vec2(u_RenderSize);
    vec2 previousUv = uv + u_PreviousJitter / vec2(u_PreviousRenderSize)
                    + texelFetch(u_DilatedMotion, p, 0).xy;
    if (any(lessThan(previousUv, vec2(0))) || any(greaterThan(previousUv, vec2(1)))) {
        return vec2(0);
    }

    vec2 currentUv = uv + u_Jitter / vec2(u_RenderSize);
    ivec2 currentPos = ivec2(floor(currentUv * vec2(u_RenderSize)));
    ivec2 previousPos = ivec2(floor(previousUv * vec2(u_PreviousRenderSize)));
    float exposure = texelFetch(u_Exposure, ivec2(0), 0).r;
    if (exposure == 0.0) exposure = 1.0;
    float current[5];
    float previous[5];
    for (int i = 0; i < 5; i++) {
        ivec2 cp = clamp(currentPos + offsets[i], ivec2(0), u_RenderSize - 1);
        ivec2 pp = clamp(previousPos + offsets[i], ivec2(0), u_PreviousRenderSize - 1);
        current[i] = max(texelFetch(u_CurrentLuma, cp, 0).r * exposure, epsilon);
        previous[i] = max(texelFetch(u_PreviousLuma, pp, 0).r * u_DeltaPreExposure * exposure, epsilon);
    }
    float diff = minimumDifference(current, previous);
    return vec2(diff, sign(diff));
}
${sourceReduction}`

const reduce = `${fragmentHeader}
uniform sampler2D u_Source;
uniform ivec2 u_SourceSize;
uniform int u_Edge;

vec2 fetchSample(ivec2 p) {
    if (u_Edge == 1) p = min(p, u_SourceSize - 1);
    if (u_Edge == 2 && any(greaterThanEqual(p, u_SourceSize))) return vec2(0);
    return texelFetch(u_Source, p, 0).rg;
}

void main() {
    ivec2 p = ivec2(gl_FragCoord.xy) * 2;
    vec2 a = fetchSample(p);
    vec2 b = fetchSample(p + ivec2(1, 0));
    vec2 c = fetchSample(p + ivec2(0, 1));
    vec2 d = fetchSample(p + ivec2(1, 1));
    // AMD's source/epilogue texture loads are column-first. Intra-tile
    // shared-memory reductions use row-first order.
    vec2 sum = u_Edge == 0 ? a + b + c + d : a + c + b + d;
    outColor = vec4(sum * 0.25, 0.0, 0.0);
}`

const copyMip = `${fragmentHeader}
uniform sampler2D u_Source;
void main() {
    outColor = vec4(texelFetch(u_Source, ivec2(gl_FragCoord.xy), 0).rg, 0.0, 0.0);
}`

const updateFrameInfo = `${fragmentHeader}
uniform sampler2D u_Source;
uniform sampler2D u_PreviousFrameInfo;
uniform float u_DeltaTime;
void main() {
    vec2 averages = texelFetch(u_Source, ivec2(0), 0).rg;
    vec4 frameInfo = texelFetch(u_PreviousFrameInfo, ivec2(0), 0);
    float logLuma = averages.x;
    if (frameInfo.y < 1.0e4) {
        logLuma = max(0.0, frameInfo.y + (logLuma - frameInfo.y) * (1.0 - exp(-u_DeltaTime)));
    }
    float iso100 = log2(exp(logLuma) * 100.0 / 12.5);
    float exposure = 1.0 / ((78.0 / (0.65 * 100.0)) * pow(2.0, iso100));
    outColor = vec4(exposure, logLuma, averages.y, frameInfo.a);
}`

const half = (value, level = 1) => Math.max(1, value >> level)
const mipCount = (width, height) => Math.max(1, Math.floor(Math.log2(Math.max(width, height))))

/** Rasterize AMD SPD's reductions, replacing the shared-memory levels with FP32 draw targets. */
export function createFsr31Pyramid(gl, glReg = null) {
  if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('FSR 3.1 SPD requires EXT_color_buffer_float')

  const programs = []
  const fbo = gl.createFramebuffer()
  const vao = gl.createVertexArray()
  if (!fbo || !vao) {
    gl.deleteFramebuffer(fbo)
    gl.deleteVertexArray(vao)
    throw new Error('无法创建 FSR 3.1 金字塔帧缓冲或顶点数组')
  }
  glReg?.framebuffer(fbo)
  glReg?.vertexArray(vao)
  let scratch = []
  let publishedLuma = null

  function makeProgram(source, uniforms) {
    const program = linkProgram(gl, fullscreenVertex, source, { attribs: [] })
    glReg?.program(program)
    programs.push(program)
    return { program, locations: Object.fromEntries(uniforms.map((name) => [name, gl.getUniformLocation(program, name)])) }
  }

  const allocate = (format, width, height) => {
    const texture = gl.createTexture()
    if (!texture) throw new Error('无法创建 FSR 3.1 金字塔纹理')
    glReg?.texture(texture)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    return { texture, width, height }
  }

  function resize(target, format, width, height) {
    if (target?.width === width && target.height === height) return target
    const next = allocate(format, width, height)
    gl.deleteTexture(target?.texture ?? null)
    if (target) glReg?.release(target.texture)
    return next
  }

  function destroy() {
    for (const target of scratch) {
      gl.deleteTexture(target.texture)
      glReg?.release(target.texture)
    }
    scratch = []
    gl.deleteTexture(publishedLuma?.texture ?? null)
    if (publishedLuma) glReg?.release(publishedLuma.texture)
    publishedLuma = null
    for (const program of programs.splice(0)) {
      gl.deleteProgram(program)
      glReg?.release(program)
    }
    gl.deleteVertexArray(vao)
    gl.deleteFramebuffer(fbo)
    glReg?.release(vao)
    glReg?.release(fbo)
  }

  let lumaProgram, shadingProgram, reduceProgram, copyProgram, frameProgram
  try {
    lumaProgram = makeProgram(lumaSource, ['u_CurrentLuma', 'u_RenderSize'])
    shadingProgram = makeProgram(shadingSource, [
      'u_CurrentLuma', 'u_PreviousLuma', 'u_DilatedMotion', 'u_Exposure',
      'u_RenderSize', 'u_PreviousRenderSize', 'u_Jitter', 'u_PreviousJitter', 'u_DeltaPreExposure',
    ])
    reduceProgram = makeProgram(reduce, ['u_Source', 'u_SourceSize', 'u_Edge'])
    copyProgram = makeProgram(copyMip, ['u_Source'])
    frameProgram = makeProgram(updateFrameInfo, ['u_Source', 'u_PreviousFrameInfo', 'u_DeltaTime'])
  } catch (error) {
    destroy()
    throw error
  }

  function begin(width, height) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.drawBuffers([gl.COLOR_ATTACHMENT0])
    gl.bindVertexArray(vao)
    gl.disable(gl.BLEND)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.SCISSOR_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.colorMask(true, true, true, true)
    gl.activeTexture(gl.TEXTURE0)

    // The shared-mem part of SPD builds full power-of-two blocks even on the
    // final partial tile. Preserve those clamped values in scratch rather than
    // repeatedly clamping to the floor-sized texture mip after each pass.
    // One SPD workgroup owns a 64x64 source tile and produces a 32x32 mip
    // 0 tile even when the requested number of mips is below six.
    const w = Math.ceil(width / 64) * 32
    const h = Math.ceil(height / 64) * 32
    scratch[0] = resize(scratch[0], gl.RG32F, w, h)
    scratch[1] = resize(scratch[1], gl.RG32F, half(w), half(h))
    return [w, h]
  }

  function bind(loc, texture, unit = 0) {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindSampler(unit, null)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.uniform1i(loc, unit)
  }

  function draw(texture, width, height, level = 0) {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, level)
    gl.viewport(0, 0, width, height)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  function downsample(source, sourceW, sourceH, dest, destW, destH, edge = 0) {
    const { program, locations } = reduceProgram
    gl.useProgram(program)
    bind(locations.u_Source, source)
    gl.uniform2i(locations.u_SourceSize, sourceW, sourceH)
    gl.uniform1i(locations.u_Edge, edge)
    draw(dest, destW, destH)
  }

  function runLuma({ width, height, currentLuma, farthestDepth, previousFrameInfo, frameInfo, farthestDepthMip1, deltaTime }) {
    // AMD computes at most 12 levels, publishing mip 5 as RG16F before
    // the final workgroup re-reads it. The common 1x1 terminal needs a
    // reduction of four clamped copies in GL just like any other level.
    const levels = Math.min(12, mipCount(width, height))
    const localLevels = Math.min(6, levels)
    let [w, h] = begin(width, height)
    let source = scratch[0].texture
    const { program, locations } = lumaProgram
    gl.useProgram(program)
    bind(locations.u_CurrentLuma, currentLuma)
    gl.uniform2i(locations.u_RenderSize, width, height)
    draw(source, w, h)

    downsample(farthestDepth, width, height, farthestDepthMip1, half(width), half(height), 1)
    for (let level = 1; level < localLevels; level++) {
      const next = scratch[level % 2].texture
      if (level === 5 && levels > localLevels) {
        const mipW = half(width, 6)
        const mipH = half(height, 6)
        publishedLuma = resize(publishedLuma, gl.RG16F, mipW, mipH)
        downsample(source, w, h, publishedLuma.texture, mipW, mipH)
        source = publishedLuma.texture
        w = mipW
        h = mipH
      } else {
        downsample(source, w, h, next, half(w), half(h))
        source = next
        w = half(w)
        h = half(h)
      }
    }

    for (let level = localLevels; level < levels; level++) {
      const next = scratch[level % 2].texture
      const handoff = level === localLevels
      // The final SPD workgroup reduces a square region rooted at (0, 0),
      // with zero-valued reads beyond the published mip at the hand-off.
      const side = 2 ** (levels - level - 1)
      downsample(source, w, h, next, side, side, handoff ? 2 : 0)
      source = next
      w = side
      h = side
    }

    gl.useProgram(frameProgram.program)
    const frame = frameProgram.locations
    bind(frame.u_Source, source)
    bind(frame.u_PreviousFrameInfo, previousFrameInfo, 1)
    gl.uniform1f(frame.u_DeltaTime, deltaTime)
    draw(frameInfo, 1, 1)
  }

  function runShading({ width, height, previousWidth, previousHeight, currentLuma, previousLuma, dilatedMotion,
    exposure, jitter, previousJitter, deltaPreExposure, pyramid }) {
    const levels = Math.min(6, mipCount(width, height))
    let [w, h] = begin(width, height)
    let source = scratch[0].texture
    const { program, locations } = shadingProgram
    gl.useProgram(program)
    bind(locations.u_CurrentLuma, currentLuma)
    bind(locations.u_PreviousLuma, previousLuma, 1)
    bind(locations.u_DilatedMotion, dilatedMotion, 2)
    bind(locations.u_Exposure, exposure, 3)
    gl.uniform2i(locations.u_RenderSize, width, height)
    gl.uniform2i(locations.u_PreviousRenderSize, previousWidth, previousHeight)
    gl.uniform2f(locations.u_Jitter, jitter[0], jitter[1])
    gl.uniform2f(locations.u_PreviousJitter, previousJitter[0], previousJitter[1])
    gl.uniform1f(locations.u_DeltaPreExposure, deltaPreExposure)
    draw(source, w, h)

    for (let level = 0; level < levels; level++) {
      if (level > 0) {
        const next = scratch[level % 2].texture
        downsample(source, w, h, next, half(w), half(h))
        source = next
        w = half(w)
        h = half(h)
      }
      // These half-float stores are read by ShadingChange, while the next
      // downsample still consumes the FP32 values SPD would keep in its LDS.
      gl.useProgram(copyProgram.program)
      bind(copyProgram.locations.u_Source, source)
      draw(pyramid, half(width, level + 1), half(height, level + 1), level)
    }
  }

  return { runLuma, runShading, destroy }
}
