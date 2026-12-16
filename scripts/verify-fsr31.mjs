#!/usr/bin/env node
// FSR 3.1 场景超分的离线判据。--gpu 另外在真 GPU 上跑 WebGL2 管线。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fsr31RenderSize, fsr31Jitter, fsr31DepthToView, fsr31LayerDepth } from '../renderer/vendor/we-scene/render/fsr31-scene.js'
import { FSR31_SHADERS, FSR31_SHADER_RESOURCES } from '../renderer/vendor/we-scene/render/fsr31-shaders.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
let passed = 0
const check = (value, message) => {
  assert.ok(value, message)
  passed++
  console.log(`  ✓ ${message}`)
}

console.log('FSR 3.1 档位 / 输入约定')
check(fsr31RenderSize('off', 3840, 2160) === null, 'off 不分配输入')
check(JSON.stringify(fsr31RenderSize('fsr31-quality', 3840, 2160)) === JSON.stringify({ width: 2560, height: 1440 }), 'quality 1.5×')
check(JSON.stringify(fsr31RenderSize('fsr31-balanced', 3840, 2160)) === JSON.stringify({ width: 2258, height: 1270 }), 'balanced 1.7×，floor 并分别取宽高')
check(JSON.stringify(fsr31RenderSize('fsr31-performance', 3840, 2160)) === JSON.stringify({ width: 1920, height: 1080 }), 'performance 2×')
for (const mode of ['fsr31-quality', 'fsr31-balanced', 'fsr31-performance']) {
  const s = fsr31RenderSize(mode, 3840, 2160)
  check(s.width < 3840 && s.height < 2160 && s.width > 1919 && s.height > 1079, `${mode} 尺寸严格小于输出且有意义`)
}
for (const [ratio, width] of [[18, 2560], [23, 2258], [32, 1920], [72, 1280]]) {
  const offsets = Array.from({ length: ratio }, (_, i) => fsr31Jitter(i, width, 3840).offset.join(','))
  check(new Set(offsets).size === ratio, `jitter 周期 ${ratio} 内不重复`)
}
check(JSON.stringify(fsr31Jitter(0, 2560, 3840)) === JSON.stringify(fsr31Jitter(18, 2560, 3840)), 'jitter 严格循环')
const j = fsr31Jitter(0, 2560, 3840).offset
check(j.every((v) => v >= -0.5 && v <= 0.5) && (j[0] !== 0 || j[1] !== 0), 'jitter 在半像素内且第一相非零')
const dv = fsr31DepthToView(2560, 1440)
check(dv[0] > 1 && dv[1] < 0 && dv[2] > 0 && dv[3] > 0, '透视深度参数来自 1..32 非反转配置')
check(Math.abs(dv[3] - Math.tan(Math.PI / 6)) < 1e-12, '垂直视场角换算正确')
let prev = 1
for (let i = 0; i < 8; i++) {
  const d = fsr31LayerDepth(i, 8)
  check(d >= 0 && d <= 1 && d < prev, `层序编码深度 ${i} 单调`)
  const view = dv[1] / (d - dv[0])
  check(view >= 2 - 1e-5 && view <= 16 + 1e-5, `层序深度 ${i} 可逆到 2..16 视距`)
  prev = d
}
check(fsr31LayerDepth(0, 1) >= 0 && fsr31LayerDepth(0, 1) <= 1, '单图层深度不除零')

console.log('FSR 3.1 着色器与接线')
for (const [name, source] of Object.entries(FSR31_SHADERS)) {
  check(source.startsWith('#version 300 es') && /precision highp float/.test(source), `${name} 是 GLSL ES 300`)
  check(!/gl_(Global|Local)InvocationID|image(Store|Load)|texture2D\(/.test(source), `${name} 无 compute 或 Vulkan GLSL 残留`)
}
check(/void Accumulate\(/.test(FSR31_SHADERS.accumulate) && /RCAS/.test(FSR31_SHADERS.rcas), '时域 Accumulate 与 RCAS 确实存在')
check(Object.keys(FSR31_SHADERS).length === 7, '七份上游派生着色器齐全')
check(FSR31_SHADER_RESOURCES.prepareInputs.outputs.length === 4, '输入阶段写入运动、两种深度及亮度')
check(FSR31_SHADER_RESOURCES.prepareReactivity.outputs.length === 3, '反应阶段写入遮罩、锁及积累因子')
check(fs.existsSync(path.join(ROOT, 'renderer/vendor/we-scene/render/FSR31-NOTICE.txt')), 'AMD 许可随源码保存')

async function probeGpu(probeComplexScene) {
  const { createRenderer } = await import('/renderer/vendor/we-scene/render/renderer.js')
  const { parseScene } = await import('/renderer/vendor/we-scene/scene/parse.js')
  const canvas = document.querySelector('canvas')
  const renderer = createRenderer(canvas)
  const gl = renderer.gl
  const width = canvas.width
  const height = canvas.height
  const scene = parseScene({
    general: { orthogonalprojection: { width, height }, clearcolor: '0.06 0.1 0.15' },
    objects: [
      { id: 1, solid: true, origin: '240 135 0', size: '480 270', color: '0.25 0.3 0.5' },
      { id: 2, solid: true, origin: '215 115 0', size: '162 75', color: '0.8 0.3 0.1', angles: '0 0 11' },
      { id: 3, solid: true, origin: '240 155 0', size: '134 60', color: '0.1 0.9 0.3', alpha: 0.5 },
    ],
  }, {})
  const textures = new Map()
  const snapshots = []
  const render = async (index, upscaling, options = {}) => {
    await renderer.render(scene, textures, width, height, index / 60, 'cover', 0, 0, undefined, { upscaling, ...options })
    const pixels = new Uint8Array(width * height * 4)
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    if (gl.getError() !== gl.NO_ERROR) throw new Error(`第 ${index} 帧出现 WebGL 错误`)
    return pixels
  }
  try {
    const base = await render(0, 'off')
    const resourceCount = renderer.glStats().total
    for (let i = 1; i <= 8; i++) {
      const pixels = await render(i, 'fsr31-quality')
      if (i === 1 || i === 8) snapshots.push(pixels)
    }
    const state = renderer.getUpscalingState()
    const activeResources = renderer.glStats().total
    scene.layers[1].origin[0] += 20
    const moved = await render(9, 'fsr31-quality')
    scene.layers[1].origin[0] -= 20
    const bypass = await render(10, 'fsr31-quality', { bypassUpscaling: true })
    const native = await render(10, 'off')
    const disabledResources = renderer.glStats().total
    await renderer.render(scene, textures, 2, 2, 11 / 60, 'cover', 0, 0, undefined, { upscaling: 'fsr31-quality' })
    const fallback = renderer.getUpscalingState()
    return {
      state, fallback, resourceCount, activeResources, disabledResources,
      animated: moved.some((value, i) => value !== snapshots[1][i]),
      accumulated: snapshots[0].some((value, i) => value !== snapshots[1][i]),
      nativeEqual: native.every((value, i) => value === base[i]),
      bypassEqual: bypass.every((value, i) => value === base[i]),
      corner: Array.from(snapshots[1].slice(-4)),
      complex: await probeComplexScene(createRenderer, parseScene, width, height),
    }
  } finally {
    renderer.dispose()
  }
}

async function probeComplexScene(createRenderer, parseScene, width, height) {
  const { makeTexture } = await import('/renderer/vendor/we-scene/render/gl-util.js')
  const { ParticleSystem, setParticleFrameTargetProvider } = await import('/renderer/vendor/we-scene/render/particles.js')
  const { layoutText, drawTextLayer } = await import('/renderer/vendor/we-scene/render/text-layout.js')
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const shaders = {
    'shaders/fixture_backdrop.vert': `
      attribute vec3 a_Position;
      attribute vec2 a_TexCoord;
      varying vec2 v_TexCoord;
      void main() {
        v_TexCoord = a_TexCoord;
        gl_Position = vec4(a_Position, 1.0);
      }`,
    'shaders/fixture_backdrop.frag': `
      uniform sampler2D g_Texture0;
      varying vec2 v_TexCoord;
      void main() {
        vec4 backdrop = texSample2D(g_Texture0, v_TexCoord);
        gl_FragColor = vec4(backdrop.bgr, backdrop.a);
      }`,
  }
  const diagnostics = []
  const renderer = createRenderer(canvas, {
    shaderResolver: (file) => shaders[file] ?? '',
    diag: (message) => diagnostics.push(message),
  })
  const gl = renderer.gl
  const scene = parseScene({
    general: { orthogonalprojection: { width, height }, clearcolor: '0 0 0' },
    objects: [
      { id: 1, solid: true, origin: '240 135 0', size: '480 270', color: '0.18 0.28 0.55' },
      { id: 2, origin: '54 135 0', size: '72 106' },
      { id: 4, solid: true, origin: '231 135 0', size: '54 76', color: '0.1 0.9 0.3', alpha: 0.5 },
      { id: 5, particle: 'particles/fixture.json', origin: '317 135 0', size: '48 48' },
      { id: 6, solid: true, origin: '423 135 0', size: '62 78', color: '0.75 0.5 0.25', brightness: 4 },
      { id: 3, text: 'FSR', origin: '148 135 0', size: '92 56' },
    ],
  }, {})
  const backdrop = scene.layers.find((layer) => layer.id === 2)
  backdrop.passthrough = true
  backdrop.effects = [{ visible: true, materialPasses: [{ shader: 'fixture_backdrop' }] }]

  // 装配器的文字纹理入口与生产路径相同。内容使用实际字形布局和 Canvas 2D 栅格化。
  const text = scene.layers.find((layer) => layer.id === 3)
  const textCanvas = document.createElement('canvas')
  const [boxW, boxH] = text.size
  textCanvas.width = boxW
  textCanvas.height = boxH
  const ctx = textCanvas.getContext('2d')
  const font = 'bold 34px sans-serif'
  ctx.font = font
  const layout = layoutText(text.text, { boxW, boxH, pointsize: 34 }, (s) => ctx.measureText(s).width)
  drawTextLayer(ctx, layout, { font })
  const textPixels = ctx.getImageData(0, 0, boxW, boxH).data
  const textTexture = makeTexture(gl, textPixels, boxW, boxH)
  text.textureName = 'fixture_text'
  const textures = new Map([[text.textureName, { glTex: textTexture, width: boxW, height: boxH }]])

  const particleLayer = scene.layers.find((layer) => layer.id === 5)
  const particles = new ParticleSystem(gl, { maxcount: 1 }, {}, particleLayer)
  const sprite = makeTexture(gl, new Uint8Array([255, 62, 16, 255]), 1, 1)
  particles.setTexture({ glTex: sprite, width: 1, height: 1 })
  const particle = particles.spawn({ kind: 'box', origin: [0, 0, 0] })
  particle.size = 82
  let particlePass
  setParticleFrameTargetProvider(() => renderer.getFrameTarget())
  renderer.setParticleRenderer(null, (id, camera, viewProjection, rw, rh) => {
    if (id !== particleLayer.id) return
    particles.render(viewProjection, rw, rh, camera.projW, camera.projH)
    const target = renderer.getFrameTarget()
    particlePass = { width: rw, height: rh, offscreen: target !== null,
      onTarget: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) === target }
  })

  const render = async (index, mode, options = {}) => {
    particlePass = null
    await renderer.render(scene, textures, width, height, index / 60, 'cover', 0, 0, undefined,
      { upscaling: mode, ...options })
    const pixels = new Uint8Array(width * height * 4)
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    const err = gl.getError()
    if (err !== gl.NO_ERROR) throw new Error(`复杂场景第 ${index} 帧出现 WebGL 错误 ${err}`)
    return { pixels, particlePass, state: renderer.getUpscalingState() }
  }
  const summarize = ({ pixels, particlePass, state }) => {
    const point = (x, y) => Array.from(pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 3))
    let textInk = 0
    for (let y = 111; y < 159; y++) {
      for (let x = 107; x < 190; x++) {
        const i = (y * width + x) * 4
        if (pixels[i] > 205 && pixels[i + 1] > 205 && pixels[i + 2] > 205) textInk++
      }
    }
    return { particlePass, state, textInk,
      backdrop: point(54, 135), transparent: point(231, 135), sprite: point(317, 135), highlight: point(423, 135) }
  }
  const textRegion = ({ pixels }) => {
    const rows = []
    for (let y = 111; y < 159; y++) {
      rows.push(pixels.slice((y * width + 107) * 4, (y * width + 190) * 4))
    }
    return rows
  }
  const textJitter = (native, samples) => {
    const reference = textRegion(native)
    return samples.map((sample) => textRegion(sample).reduce((count, row, y) =>
      count + row.filter((value, x) => Math.abs(value - reference[y][x]) > 4).length, 0))
  }
  try {
    const sdrNative = await render(0, 'off')
    const sdrSamples = []
    for (let i = 1; i <= 8; i++) sdrSamples.push(await render(i, 'fsr31-quality'))
    const bypass = await render(9, 'fsr31-quality', { bypassUpscaling: true })
    const sdrDisabled = await render(10, 'off')
    scene.general.hdr = true
    const hdrNative = await render(11, 'off')
    const hdrSamples = []
    for (let i = 12; i <= 19; i++) hdrSamples.push(await render(i, 'fsr31-quality'))
    const same = (a, b) => a.pixels.every((value, i) => value === b.pixels[i])
    return {
      sdrNative: summarize(sdrNative), sdrFsr: summarize(sdrSamples.at(-1)),
      hdrNative: summarize(hdrNative), hdrFsr: summarize(hdrSamples.at(-1)),
      sdrTextDrift: textJitter(sdrNative, sdrSamples), hdrTextDrift: textJitter(hdrNative, hdrSamples),
      nativeEqual: same(sdrNative, sdrDisabled), bypassEqual: same(sdrNative, bypass),
      diagnostics,
    }
  } finally {
    setParticleFrameTargetProvider(null)
    particles.dispose()
    gl.deleteTexture(sprite)
    gl.deleteTexture(textTexture)
    renderer.dispose()
  }
}

if (process.argv.includes('--gpu')) {
  console.log('FSR 3.1 真 GPU 冒烟')
  const { launchHeadless, instrument } = await import('./headless-gpu.mjs')
  const http = await import('node:http')
  const html = '<!doctype html><meta charset="utf-8"><canvas id=c width=480 height=270></canvas>'
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    if (pathname === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(html)
    const file = path.resolve(ROOT, `.${pathname}`)
    if (!file.startsWith(path.join(ROOT, 'renderer/vendor/we-scene') + path.sep) || !fs.existsSync(file)) {
      return res.writeHead(404).end('not found')
    }
    res.writeHead(200, { 'content-type': 'text/javascript' })
    fs.createReadStream(file).pipe(res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const edge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  const bin = process.env.WE_CHROME || (fs.existsSync(edge) ? edge : undefined)
  let result
  try {
    for (let attempt = 0; attempt < 3 && !result; attempt++) {
      let session
      try {
        session = instrument(await launchHeadless({ bin, url: `http://127.0.0.1:${server.address().port}/`, task: 'verify-fsr31' }))
        await session.evaluate(`void (${probeGpu})(${probeComplexScene}).then(result=>window.result={result},error=>window.result={error:error.message})`)
        result = await session.waitFor('window.result', { timeoutMs: 30000 })
      } catch (error) {
        if (attempt === 2) throw error
        console.log(`  （浏览器连接重试：${error.message.split('\n')[0]}）`)
      } finally { await session?.close() }
    }
  } finally { server.close() }
  if (result.error) throw new Error(result.error)
  const r = result.result
  assert.deepEqual(r.state, { mode: 'fsr31-quality', inputWidth: 320, inputHeight: 180, outputWidth: 480, outputHeight: 270 })
  check(r.accumulated && r.animated, '真 GPU 历史积累与图层移动均改变输出')
  check(r.corner[2] > 30 && r.corner[3] === 255, '超分覆盖全尺寸画布')
  check(r.nativeEqual && r.activeResources > r.resourceCount && r.disabledResources === r.resourceCount,
    '关闭超分后与原生逐像素相等，超分资源全部释放')
  check(r.bypassEqual, '绕过超分的截图帧与原生逐像素相等')
  check(r.fallback.mode === 'off' && !!r.fallback.reason, '输入尺寸过小则回退并给出原因')

  const c = r.complex
  check(c.nativeEqual && c.bypassEqual, '复杂 SDR 场景关闭或绕过超分后的画面与原生逐像素相等')
  const near = (a, b, limit = 8) => a.every((value, i) => Math.abs(value - b[i]) <= limit)
  for (const [native, fsr] of [[c.sdrNative, c.sdrFsr], [c.hdrNative, c.hdrFsr]]) {
    const range = native === c.sdrNative ? 'SDR' : 'HDR'
    const fixture = JSON.stringify({ native, fsr, diagnostics: c.diagnostics })
    check(fsr.state.mode === 'fsr31-quality', `${range} 复杂场景启用超分 ${fixture}`)
    check(native.particlePass?.width === 480 && native.particlePass?.height === 270 && native.particlePass.onTarget &&
      fsr.particlePass?.width === 320 && fsr.particlePass?.height === 180 && fsr.particlePass.offscreen && fsr.particlePass.onTarget,
    `${range} 粒子实际绘制到预期的帧缓冲和内部尺寸`)
    check(near(native.backdrop, [140, 71, 46]) && near(fsr.backdrop, native.backdrop), `${range} 回读效果保留交换后的场景颜色`)
    check(near(native.transparent, [36, 150, 108]) && near(fsr.transparent, native.transparent), `${range} 半透明区域正确混色`)
    check(near(native.sprite, [255, 62, 16]) && near(fsr.sprite, native.sprite), `${range} 粒子区域保留精灵颜色`)
    check(native.textInk > 100 && fsr.textInk === native.textInk, `${range} 文字字形覆盖与原生相同`)
  }
  check([...c.sdrTextDrift, ...c.hdrTextDrift].every((channels) => channels === 0),
    `16 帧抖动序列中文字 ROI 无明显像素漂移，SDR ${c.sdrTextDrift}，HDR ${c.hdrTextDrift}`)
  check(near(c.sdrNative.highlight, [255, 255, 255]) && near(c.hdrNative.highlight, [255, 170, 85]) &&
    near(c.hdrFsr.highlight, c.hdrNative.highlight, 12), 'HDR 超白高光完成色调映射并保持色相')
  check(!c.diagnostics.some((message) => /跳过效果|编译失败|纹理缺失/.test(message)), '复杂场景效果程序编译并成功执行')
}
console.log(`verify-fsr31: ${passed} checks passed`)
export { probeGpu, probeComplexScene }
