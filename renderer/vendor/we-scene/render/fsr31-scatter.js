// AMD FidelityFX SDK v1.1.4, ffx_fsr3upscaler_prepare_inputs.h and
// ffx_fsr3upscaler_common.h. Copyright (C) 2024 Advanced Micro Devices, Inc.
// MIT, see the repository LICENSE for the redistribution terms.

// Each source texel contributes to up to four destination texels. WebGL2 has
// no imageAtomicMin. Point rasterization plus a depth test computes the same
// nearest device-depth reduction, in a texture that later passes can sample.
export const RECONSTRUCT_VERT = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D uDepth;
uniform highp sampler2D uMotion;
uniform ivec2 uSize;
uniform vec4 uDepthToView;
void main() {
  ivec2 source = ivec2(gl_InstanceID % uSize.x, gl_InstanceID / uSize.x);
  float depth = texelFetch(uDepth, source, 0).r;
  vec2 motion = texelFetch(uMotion, source, 0).rg;
  float viewDepth = min(uDepthToView.y / (depth - uDepthToView.x), 65504.0);
  float motionThreshold = mix(0.25, 0.75, clamp(viewDepth / 100.0, 0.0, 1.0));
  if (length(motion * vec2(3840.0, 2160.0)) <= motionThreshold) motion = vec2(0.0);
  vec2 position = vec2(source) + motion * vec2(uSize);
  ivec2 offset = ivec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 fraction = fract(position);
  vec2 weights = mix(1.0 - fraction, fraction, vec2(offset));
  ivec2 destination = ivec2(floor(position)) + offset;
  bool inside = all(greaterThanEqual(destination, ivec2(0))) && all(lessThan(destination, uSize));
  if (inside && weights.x * weights.y > 0.00061) {
    vec2 ndc = (vec2(destination) + 0.5) / vec2(uSize) * 2.0 - 1.0;
    gl_Position = vec4(ndc, depth * 2.0 - 1.0, 1.0);
  } else {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  }
  gl_PointSize = 1.0;
}`

export const DEPTH_ONLY_FRAG = `#version 300 es
precision highp float;
void main() {}`

// Without motion, each depth sample maps back to its own pixel. The full
// scatter reduces to a copy, including the clear depth at uncovered pixels.
export const STATIONARY_DEPTH_FRAG = `#version 300 es
precision highp float;
uniform highp sampler2D uDepth;
void main() {
  gl_FragDepth = texelFetch(uDepth, ivec2(gl_FragCoord.xy), 0).r;
}`

// ComputeHrPosFromLrPos maps each input texel to at most one output texel.
// At upscale ratios this mapping is injective, so we can invert it and check
// the forward mapping instead of scattering the sparse locks into an image.
export const UPSCALE_LOCKS_FRAG = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D uLowLocks;
uniform vec2 uRenderSize;
uniform vec2 uOutputSize;
uniform vec2 uJitter;
layout(location = 0) out vec4 outLock;
void main() {
  vec2 outputPixel = floor(gl_FragCoord.xy);
  vec2 source = floor((outputPixel + 0.5) * uRenderSize / uOutputSize + uJitter);
  vec2 destination = floor((source + 0.5 - uJitter) / uRenderSize * uOutputSize);
  bool inside = all(greaterThanEqual(source, vec2(0.0))) && all(lessThan(source, uRenderSize));
  float confidence = 0.0;
  if (inside && all(equal(outputPixel, destination))) {
    confidence = texelFetch(uLowLocks, ivec2(source), 0).r;
  }
  outLock = vec4(confidence, 0.0, 0.0, 1.0);
}`
