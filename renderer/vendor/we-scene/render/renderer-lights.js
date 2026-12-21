import { mat4Identity, mat4Multiply, mat4Scale, mat4Translate } from './math.js'
import { layerColorAmbient } from './renderer-fbo.js'

/** 灯光世界位置：与 layerModelMatrix 同一套坐标约定（2D 场景 y 取 projH−origin.y）。 */
export function lightWorldPosition(light, cam) {
  const o = (light && light.origin) || [0, 0, 0]
  const z = Number(o[2]) || 0
  if (cam && cam.perspective) return [Number(o[0]) || 0, Number(o[1]) || 0, z]
  const projH = cam && Number.isFinite(cam.projH) ? cam.projH : 0
  return [Number(o[0]) || 0, projH - (Number(o[1]) || 0), z]
}

/** V1 通道的颜色槽：color × intensity（缺省 intensity 1）。 */
export function lightColorIntensity(light) {
  const c = (light && light.color) || [1, 1, 1]
  const i = Number(light && light.intensity)
  const k = Number.isFinite(i) ? i : 1
  return [(Number(c[0]) || 0) * k, (Number(c[1]) || 0) * k, (Number(c[2]) || 0) * k]
}

/** 灯的衰减半径：装配侧字段名 lightRadius，兼容直接传 `radius` 的夹具。缺省 1000。 */
export function lightRadiusOf(light) {
  const r = Number(light && (light.lightRadius !== undefined ? light.lightRadius : light.radius))
  return Number.isFinite(r) ? r : 1000
}

/** 灯的衰减指数（仅 V1 通道用）。缺省 2 = 官方 LightObject 注册默认。 */
export function lightExponentOf(light) {
  const e = Number(light && light.exponent)
  return Number.isFinite(e) ? e : 2
}

/** 一盏灯最多占 4 槽（老通道固定 4；V1 本仓按 4 装配）。 */
export const MAX_SCENE_LIGHTS = 4

/** 材质 shader → 光照模型（v1 / v0 / lit2d）。 */
export function lightModelForShader(shader) {
  const s = String(shader || '').toLowerCase()
  if (s === 'generic4' || s === 'genericimage4' || s === 'chroma4' || s === 'fur4' ||
      s === 'foliage4' || s === 'genericparticle' || s === 'genericropeparticle') return 'v1'
  if (s === 'generic3' || s === 'genericimage3') return 'v0'
  return 'lit2d'
}

/** 模型 → 它消费的灯通道（'v1' = l* 前缀的灯；'legacy' = 不带前缀的 `point`）。 */
export function lightLaneForModel(model) {
  return model === 'lit2d' ? 'legacy' : 'v1'
}

/** 效果链底图那一趟的「局部 → 世界」矩阵：先缩放 1/f 再平移 −0.5。 */
export function litBaseLocalToWorld(worldModel, fboW, fboH) {
  const toUnit = mat4Scale(mat4Translate(mat4Identity(), -0.5, -0.5, 0), 1 / fboW, 1 / fboH, 1)
  return mat4Multiply(worldModel, toUnit)
}

/** 收集本帧喂给着色器的灯（按通道装箱）。 */
export function collectSceneLights(layers, cam, lane = 'v1') {
  const positions = new Float32Array(MAX_SCENE_LIGHTS * 3)
  const colors = new Float32Array(MAX_SCENE_LIGHTS * 3)
  const plainColors = new Float32Array(MAX_SCENE_LIGHTS * 3)
  const radii = new Float32Array(MAX_SCENE_LIGHTS)
  const exponents = new Float32Array(MAX_SCENE_LIGHTS)
  const used = []
  let count = 0
  for (const layer of layers || []) {
    if (!layer || !layer.isLight) continue
    if ((layer.lightLane === 'legacy' ? 'legacy' : 'v1') !== lane) continue
    if (count >= MAX_SCENE_LIGHTS) break
    const slot = count++
    used.push(layer.visible === false ? null : layer)
    if (layer.visible === false) continue
    const p = lightWorldPosition(layer, cam)
    const c = lightColorIntensity(layer)
    const raw = (layer && layer.color) || [1, 1, 1]
    positions.set(p, slot * 3)
    colors.set(c, slot * 3)
    plainColors.set([Number(raw[0]) || 0, Number(raw[1]) || 0, Number(raw[2]) || 0], slot * 3)
    radii[slot] = lightRadiusOf(layer)
    exponents[slot] = lightExponentOf(layer)
  }
  return { count, positions, colors, plainColors, radii, exponents, used }
}

/** 创建帧内场景灯光与 uniform 绑定控制器。 */
export function createLightController(gl, copyLitUni, deps) {
  const emptyLights = () => ({
    count: 0,
    positions: new Float32Array(MAX_SCENE_LIGHTS * 3),
    colors: new Float32Array(MAX_SCENE_LIGHTS * 3),
    radii: new Float32Array(MAX_SCENE_LIGHTS),
    exponents: new Float32Array(MAX_SCENE_LIGHTS),
  })
  let sceneLights = { v1: emptyLights(), legacy: emptyLights() }
  const legacyLightColorRadius = new Float32Array(MAX_SCENE_LIGHTS * 4)
  const legacyLightPremultiplied = new Float32Array(MAX_SCENE_LIGHTS * 3)

  function refreshLegacyLightArrays() {
    const L = sceneLights.legacy
    for (let i = 0; i < MAX_SCENE_LIGHTS; i++) {
      const r = L.radii[i] || 0
      const cr = r * r
      for (let k = 0; k < 3; k++) {
        const c = L.colors[i * 3 + k] || 0
        const plain = (L.plainColors && L.plainColors[i * 3 + k]) || 0
        legacyLightColorRadius[i * 4 + k] = plain
        legacyLightPremultiplied[i * 3 + k] = c * cr
      }
      legacyLightColorRadius[i * 4 + 3] = r
    }
    return legacyLightColorRadius
  }

  function bindLitUniforms(modelM, layer, sceneAmbient, hdrActive) {
    const u = copyLitUni
    const model = lightModelForShader((layer && layer.lightShader) || 'genericimage2')
    const pack = sceneLights[lightLaneForModel(model)] || emptyLights()
    gl.uniformMatrix4fv(u.model, false, modelM)
    gl.uniform1i(u.lightCount, pack.count)
    gl.uniform3fv(u.lightPos, pack.positions)
    gl.uniform3fv(u.lightColor, pack.colors)
    gl.uniform1fv(u.lightRadius, pack.radii)
    gl.uniform1fv(u.lightExponent, pack.exponents)
    gl.uniform1i(u.lightModel, model === 'v1' ? 0 : 1)
    const amb = layerColorAmbient(true, sceneAmbient)
    gl.uniform3f(u.lightAmbient, amb[0], amb[1], amb[2])
    const rough = Number(layer && layer.lightRoughness)
    const metal = Number(layer && layer.lightMetallic)
    gl.uniform1f(u.lightRoughness, Number.isFinite(rough) ? rough : 0.5)
    gl.uniform1f(u.lightMetallic, Number.isFinite(metal) ? metal : 0.5)
    gl.uniform1i(u.lightHdr, hdrActive ? 1 : 0)
    if (deps && typeof deps.bindShadowUniforms === 'function') {
      deps.bindShadowUniforms(u, lightLaneForModel(model))
    }
  }

  return {
    getSceneLights: () => sceneLights,
    setSceneLights: (next) => { sceneLights = next },
    refreshLegacyLightArrays,
    getLegacyPositions: () => sceneLights.legacy.positions,
    getLegacyColorRadius: () => legacyLightColorRadius,
    getLegacyPremultiplied: () => legacyLightPremultiplied,
    bindLitUniforms,
  }
}
