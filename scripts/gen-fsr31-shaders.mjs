import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Usage: node scripts/gen-fsr31-shaders.mjs <FidelityFX-SDK checkout root or its sdk directory>
// The download omits sdk/include/FidelityFX/gpu/fsr1/ffx_fsr1.h, which the
// unmodified RCAS entry includes; gen-fsr31-shaders.fsr1.h is that file from
// the same SDK commit. An optional second argument overrides its include root.
let [sdk, rcasInclude] = process.argv.slice(2);
if (!sdk) throw new Error('Usage: node scripts/gen-fsr31-shaders.mjs <FidelityFX-SDK root> [include root]');
if (!existsSync(join(sdk, 'src/backends/vk/shaders/fsr3upscaler'))) sdk = join(sdk, 'sdk');
const temp = mkdtempSync(join(tmpdir(), 'fsr31-raster-'));
const passNames = {
  prepareInputs: 'prepare_inputs',
  shadingChange: 'shading_change',
  prepareReactivity: 'prepare_reactivity',
  lumaInstability: 'luma_instability',
  accumulate: 'accumulate',
  accumulateHdr: 'accumulate',
  rcas: 'rcas',
};

function removeFunction(source, name) {
  const signature = new RegExp(`^\\s*\\w+\\s+${name}\\([^\\n]*\\)\\s*\\{`, 'm').exec(source);
  if (!signature) throw new Error(`Missing function ${name}`);
  let depth = 1;
  let end = signature.index + signature[0].length;
  while (depth && end < source.length) {
    if (source[end] === '{') depth++;
    if (source[end] === '}') depth--;
    end++;
  }
  return source.slice(0, signature.index) + '\n' + source.slice(end);
}

// The SDK includes compute-only helpers beside shared math. Keep reachable
// functions, including every overload of a reachable name.
function removeUnusedFunctions(source) {
  const functions = [];
  const signature = /^[ \t]*\w+[ \t]+(\w+)\([^;{}]*\)\s*\{/gm;
  for (const match of source.matchAll(signature)) {
    let depth = 1;
    let end = match.index + match[0].length;
    while (depth && end < source.length) {
      if (source[end] === '{') depth++;
      if (source[end] === '}') depth--;
      end++;
    }
    if (functions.at(-1)?.end > match.index) continue;
    functions.push({ name: match[1], start: match.index, end });
  }
  const reachable = new Set(['main']);
  for (let count = 0; count !== reachable.size;) {
    count = reachable.size;
    for (const { name, start, end } of functions) {
      if (!reachable.has(name)) continue;
      for (const match of source.slice(start, end).matchAll(/\b(\w+)\s*\(/g)) reachable.add(match[1]);
    }
  }
  for (const { name, start, end } of functions.reverse()) {
    // Vulkan GLSL permits const locals initialized with runtime values.
    const body = reachable.has(name) ? source.slice(start, end).replace(
      /\bconst\s+(?!u?int\s+\w+\s*=\s*\d+[uU]?\s*;)/g, '',
    ) : '';
    source = source.slice(0, start) + body + source.slice(end);
  }
  return source;
}

// AMD's input, history and RCAS kernels use linear RGB. Convert only at the
// scene-color callbacks and the final store, leaving the linear path as default.
function convertColorCallbacks(source, pass) {
  if (pass === 'prepare_inputs' || pass === 'accumulate') {
    return `uniform bool uSrgb;

vec3 Fsr31DecodeInputColor(vec3 color)
{
    if (!uSrgb) return color;
    vec3 low = color / 12.92;
    vec3 high = pow(max((color + 0.055) / 1.055, vec3(0.0)), vec3(2.4));
    return mix(high, low, lessThanEqual(color, vec3(0.04045)));
}

${source.replace(
      /return ((?:texelFetch|textureLod)\(r_input_color_jittered, [^;]+\.rgb);/g,
      'return Fsr31DecodeInputColor($1);',
    )}`;
  }
  if (pass === 'rcas') {
    return `uniform bool uSrgb;

vec3 Fsr31EncodeOutputColor(vec3 color)
{
    if (!uSrgb) return color;
    vec3 low = color * 12.92;
    vec3 high = 1.055 * pow(max(color, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
    return mix(high, low, lessThanEqual(color, vec3(0.0031308)));
}

${source.replace('rw_upscaled_output = vec4(fColor, 1.0);',
      'rw_upscaled_output = vec4(Fsr31EncodeOutputColor(fColor), 1.0);',
    )}`;
  }
  return source;
}

function convert(source, pass) {
  const bindings = {};
  const outputs = [];
  source = source.replace(/^\s*#.*$/gm, '');
  if (pass === 'prepare_inputs') {
    for (const name of ['StoreReconstructedDepth', 'SetReconstructedDepth', 'ReconstructPrevDepth']) {
      if (new RegExp(`void ${name}\\(`).test(source)) source = removeFunction(source, name);
    }
    source = source.replace(/^.*\bReconstructPrevDepth\(.*;\s*$/m, '');
  }
  if (pass === 'accumulate') {
    source = removeFunction(removeFunction(source, 'StoreNewLocks'), 'StoreUpscaledOutput');
    source = source.replace(/^.*\bStoreNewLocks\(.*;\s*$/m, '');
  }
  if (pass === 'rcas') {
    source = removeFunction(source, 'RCAS');
    source = source.replace(/RCAS\(gl_LocalInvocationID.*?\);/, 'CurrFilter(uvec2(gl_FragCoord.xy));');
    source = source.replace('LoadRCAS_Input(p)', 'LoadRCAS_Input(clamp(p, ivec2(0), UpscaleSize() - 1))');
  }
  source = source
    .replace(/layout\([^\n]*std140\)\s*uniform\s+\w+\s*\{([^}]+)\}\s*\w+\s*;/g,
      (_, members) => members.trim().replace(/^\s*(\w+\s+\w+\s*;)/gm, 'uniform $1'))
    .replace(/\b(?:cbFSR3Upscaler|cbRCAS)\./g, '')
    .replace(/^\s*layout\(local_size[^\n]+\n/gm, '\n')
    .replace(/gl_GlobalInvocationID\.xy/g, 'gl_FragCoord.xy')
    .replace('FSR3UPSCALER_EPSILON * 10;', 'FSR3UPSCALER_EPSILON * 10.0;')
    .replace(/ivec2\(((?:Max)?RenderSize\(\)) \* 0\.5f\)/g, 'max(ivec2(1), $1 / 2)')
    .replace('fUv * iTextureSize', 'fUv * vec2(iTextureSize)')
    .replace(/(\/|\*) ((?:PreviousFrame|Max)?(?:Render|Upscale)Size\(\))/g, '$1 vec2($2)')
    .replace(/\b(iPxPos|iPxHrPos) \+ 0\.5f/g, 'vec2($1) + 0.5f')
    .replace('fUv * iSize', 'fUv * vec2(iSize)')
    .replace(/\b1 - fPxFrac/g, '1.0 - fPxFrac')
    .replace(/return m != 0 \? ([^;]+?) : 0;/g, 'return m != 0.0 ? $1 : 0.0;')
    .replace('return m != 0 ?', 'return m != 0.0 ?')
    .replace('fWeightSum > 0)', 'fWeightSum > 0.0)')
    .replace('data.fLumaHistory[N_MINUS_4] != 0)', 'data.fLumaHistory[N_MINUS_4] != 0.0)')
    .replace(/\* x2 - 1;/g, '* x2 - 1.0;')
    .replace('25.0f / 16.0f - 1)', '25.0f / 16.0f - 1.0)')
    .replace('fKernelWeight.xx', 'vec2(fKernelWeight)')
    .replace(/^(\s*return fRgb \/ [^;]+)\.xxx;/gm, '$1;')
    .replace('1 - params.fDisocclusion', '1.0 - params.fDisocclusion')
    .replace('params.fShadingChange * 0,', 'params.fShadingChange * 0.0,')
    .replace('0 == FrameIndex()', '0.0 == FrameIndex()')
    .replace('fDissimilarLumaMax = 0;', 'fDissimilarLumaMax = 0.0;')
    .replace('uint uNumRejectionMasks = 4;', 'uint uNumRejectionMasks = 4u;')
    .replace('i < uNumRejectionMasks', 'i < int(uNumRejectionMasks)')
    .replace(/(\w+)\s+(\w+)\[([^\]]+)\]\s*=\s*\{([^{}]+)\};/g,
      (_, type, name, count, items) => `${type} ${name}[${count}] = ${type}[${count}](${items.trimEnd().replace(/,$/, '')});`)
    .replace(/layout\(set\s*=\s*0,\s*binding\s*=\s*(\d+)(?:,\s*(\w+))?\)\s*(?:writeonly\s+)?uniform\s+(\w+)\s+(\w+)\s*;/g,
      (_, slot, format, type, name) => {
        if (type === 'sampler') return '';
        if (type.endsWith('texture2D')) {
          bindings[name] = Number(slot);
          return `uniform highp sampler2D ${name};`;
        }
        if (name === 'rw_reconstructed_previous_nearest_depth') return '';
        if (pass === 'accumulate' && name === 'rw_upscaled_output') return '';
        if (pass === 'accumulate' && name === 'rw_new_locks') {
          bindings.r_new_locks = Number(slot);
          return 'uniform highp sampler2D r_new_locks;';
        }
        outputs.push({ name, slot: Number(slot), format: format ?? 'rgba16f' });
        return '';
      })
    .replace(/sampler2D\((\w+),\s*s_LinearClamp\)/g, '$1')
    .replace(/uintBitsToFloat\((texelFetch\(r_reconstructed_previous_nearest_depth, [^;]+\.r)\)/g, '$1')
    .replace(/imageLoad\(rw_new_locks,\s*(\w+)\)/g,
      pass === 'accumulate' ? 'texelFetch(r_new_locks, $1, 0)' : 'rw_new_locks')
    .replace(/imageStore\((\w+),\s*\w+,\s*([^;]+)\);/g, '$1 = $2;');

  if (pass === 'prepare_reactivity') {
    source = source.replace('StoreNewLocks(ComputeHrPosFromLrPos(ivec2(iPxPos)), fLockStrength)', 'StoreNewLocks(iPxPos, fLockStrength)');
    source = source.replace(/void main\(\)\s*\{/, '$&\n    rw_new_locks = vec4(0.0);');
  }
  if (pass === 'shading_change') {
    source = source.replace('SampleSPDMipLevel(fMipUv, iMipLevel)', 'SampleSPDMipLevel(fMipUv, uint(iMipLevel))');
    source = source.replace('GetSPDMipDimensions(0)', 'GetSPDMipDimensions(0u)');
    source = source.replace('(vec2(iPxPos) + 0.5f) / ShadingChangeRenderSize()', '(vec2(iPxPos) + 0.5f) / vec2(ShadingChangeRenderSize())');
    source = source.replace('Jitter() / RenderSize()', 'Jitter() / vec2(RenderSize())');
    source = source.replace('1.0f + iShadingChangeMipStart / s_MipLevelsToUse', '1.0f + float(iShadingChangeMipStart) / float(s_MipLevelsToUse)');
    source = source.replace('info.fSamples[iMipLevel] > 0)', 'info.fSamples[iMipLevel] > 0.0)');
    source = source.replace('for (int iMipLevel = iShadingChangeMipStart; iMipLevel < s_MipLevelsToUse;',
      'for (int iMipLevel = iShadingChangeMipStart; iMipLevel < min(s_MipLevelsToUse, availableMipLevels);');
    source = source.replace('const vec2 fMipUv =', `ivec2 baseSize = textureSize(r_spd_mips, 0);
    int availableMipLevels = 1 + int(floor(log2(float(max(baseSize.x, baseSize.y)))));
    info.fSamples = float[3](0.0, 0.0, 0.0);
    const vec2 fMipUv =`);
  }
  outputs.sort((a, b) => a.slot - b.slot);
  const outputDeclarations = outputs.map((output, index) =>
    `layout(location = ${index}) out vec4 ${output.name};`).join('\n');
  // GLSL ES 3.00 does not have the Vulkan C-style float suffix.
  source = removeUnusedFunctions(convertColorCallbacks(source, pass))
    .replace(/(?<![A-Za-z0-9_])(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?[fF](?![A-Za-z0-9_])/g,
      (literal) => literal.slice(0, -1))
    .replace(/^ +$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return {
    source: `#version 300 es\nprecision highp float;\nprecision highp int;\n${outputDeclarations}\n\n${source}\n`,
    bindings,
    outputs,
  };
}

try {
  if (!rcasInclude) {
    rcasInclude = join(temp, 'include');
    mkdirSync(join(rcasInclude, 'fsr1'), { recursive: true });
    copyFileSync(new URL('./gen-fsr31-shaders.fsr1.h', import.meta.url), join(rcasInclude, 'fsr1/ffx_fsr1.h'));
  }
  const inputDir = join(sdk, 'src/backends/vk/shaders/fsr3upscaler');
  const validator = process.env.GLSLANG_VALIDATOR || 'glslangValidator';
  const generated = {};
  for (const [key, pass] of Object.entries(passNames)) {
    const options = [
      '-E', '-S', 'comp', '-DFFX_GPU=1', '-DFFX_GLSL=1',
      '-DFFX_FSR3UPSCALER_OPTION_LOW_RESOLUTION_MOTION_VECTORS=1',
      '-DFFX_FSR3UPSCALER_OPTION_APPLY_SHARPENING=1',
      `-DFFX_FSR3UPSCALER_OPTION_HDR_COLOR_INPUT=${Number(key === 'accumulateHdr')}`,
      `-I${join(sdk, 'include/FidelityFX/gpu')}`,
    ];
    options.push(`-I${rcasInclude}`);
    const input = join(inputDir, `ffx_fsr3upscaler_${pass}_pass.glsl`);
    const expanded = execFileSync(validator, [...options, input], { encoding: 'utf8' });
    const result = convert(expanded, pass);
    const shader = join(temp, `${key}.frag`);
    writeFileSync(shader, result.source);
    try {
      execFileSync(validator, [shader], { stdio: 'inherit' });
    } catch (error) {
      writeFileSync(join(tmpdir(), 'fsr31-failed.frag'), result.source);
      throw error;
    }
    generated[key] = result;
  }
  // Retain AMD's MIT notice in standalone browser bundles, including minified UMD.
  const notice = readFileSync(join(inputDir, 'ffx_fsr3upscaler_prepare_inputs_pass.glsl'), 'utf8')
    .split('#version')[0].trim().split('\n')
    .map((line) => ` * ${line.replace(/^\/\/\s?/, '')}`.trimEnd()).join('\n');
  const sources = Object.entries(generated).map(([name, { source }]) => `  ${name}: \`${source}\`,`);
  const resources = Object.fromEntries(Object.entries(generated).map(([name, { bindings, outputs }]) => [name, { bindings, outputs }]));
  writeFileSync(new URL('../renderer/vendor/we-scene/render/fsr31-shaders.js', import.meta.url), [
    `/*! @license AMD FidelityFX SDK v1.1.4\n${notice}\n */`,
    '// Generated by scripts/gen-fsr31-shaders.mjs from AMD FidelityFX SDK v1.1.4 (c6efa6bf7f2027b3ec94f28578bb5965eabb9e55), MIT.',
    'export const FSR31_SHADERS = Object.freeze({',
    ...sources,
    '});',
    `export const FSR31_SHADER_RESOURCES = Object.freeze(${JSON.stringify(resources, null, 2)});`,
    '',
  ].join('\n'));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
