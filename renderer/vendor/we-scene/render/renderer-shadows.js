import { mat4Identity, mat4Multiply, mat4Ortho, mat4Perspective, mat4LookAt, mat4Scale } from './math.js'
import { linkProgram } from './gl-util.js'
import { computeSkinMatrices } from './mdl.js'
import { lightWorldPosition, lightRadiusOf, MAX_SCENE_LIGHTS } from './renderer-lights.js'

export const SHADOW_QUALITY = { OFF: 0, LOW: 1, HIGH: 2 }
export const SHADOW_TYPE = { NONE: 0, PROJ2D: 1, POINT_CUBE: 2 }
export const SHADOW_TEX_UNIT = 7
export const SHADOW_ATLAS_SIZE = 2048

/** WE common_pbr_2.h 9-tap PCF kernel offsets (units: shadow atlas texels). */
export const SHADOW_PCF_OFFSETS = [
  [-0.81616, -0.81616],
  [0, -1.02323],
  [0.81616, -0.81616],
  [-1.02323, 0],
  [0, 0],
  [1.02323, 0],
  [-0.81616, 0.81616],
  [0, 1.02323],
  [0.81616, 0.81616],
]

/** Six cube-face layout inside a 2x3 point-shadow tile (col in 0..1, row in 0..2). */
export const POINT_CUBE_FACES = [
  { col: 0, row: 0, dir: [1, 0, 0], up: [0, 1, 0] },
  { col: 1, row: 0, dir: [-1, 0, 0], up: [0, 1, 0] },
  { col: 0, row: 1, dir: [0, 1, 0], up: [0, 0, 1] },
  { col: 1, row: 1, dir: [0, -1, 0], up: [0, 0, -1] },
  { col: 0, row: 2, dir: [0, 0, 1], up: [0, 1, 0] },
  { col: 1, row: 2, dir: [0, 0, -1], up: [0, 1, 0] },
]

export function normalizeShadowQuality(q) {
  if (q === false || q === 0 || q === 'off' || q === 'disabled') return SHADOW_QUALITY.OFF
  if (q === 1 || q === 'low' || q === '1tap') return SHADOW_QUALITY.LOW
  return SHADOW_QUALITY.HIGH
}

export function lightForwardVector(angles) {
  const a = Array.isArray(angles) ? angles : [0, 0, 0]
  const pitch = Number(a[0]) || 0
  const yaw = Number(a[1]) || 0
  const x = -Math.sin(yaw)
  const z0 = -Math.cos(yaw)
  const y = -z0 * Math.sin(pitch)
  const z = z0 * Math.cos(pitch)
  const len = Math.hypot(x, y, z)
  if (!(len > 1e-6)) return [0, 0, -1]
  return [x / len, y / len, z / len]
}

function pickUpVector(dir) {
  return Math.abs(dir[1]) > 0.99 ? [0, 0, -1] : [0, 1, 0]
}

export function computePointShadowFace(dx, dy, dz) {
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  const az = Math.abs(dz)
  if (ax >= ay && ax >= az) {
    if (dx >= 0) return { faceIdx: 0, col: 0, row: 0, ndcX: dz / dx, ndcY: dy / dx, major: dx }
    const m = -dx
    return { faceIdx: 1, col: 1, row: 0, ndcX: -dz / m, ndcY: dy / m, major: m }
  }
  if (ay >= ax && ay >= az) {
    if (dy >= 0) return { faceIdx: 2, col: 0, row: 1, ndcX: dx / dy, ndcY: dz / dy, major: dy }
    const m = -dy
    return { faceIdx: 3, col: 1, row: 1, ndcX: dx / m, ndcY: -dz / m, major: m }
  }
  if (dz >= 0) return { faceIdx: 4, col: 0, row: 2, ndcX: -dx / dz, ndcY: dy / dz, major: dz }
  const m = -dz
  return { faceIdx: 5, col: 1, row: 2, ndcX: dx / m, ndcY: dy / m, major: m }
}

/** CPU reference matching the GLSL point-shadow cube lookup for offline verification. */
export function projectPointShadowJS(worldPos, lightPos, near, far, atlasRect, texelSize = [1 / SHADOW_ATLAS_SIZE, 1 / SHADOW_ATLAS_SIZE], bias = 0.003) {
  const dx = worldPos[0] - lightPos[0]
  const dy = worldPos[1] - lightPos[1]
  const dz = worldPos[2] - lightPos[2]
  const f = computePointShadowFace(dx, dy, dz)
  if (!(f.major > near && f.major < far)) {
    return { hit: false, faceIdx: f.faceIdx, atlasU: 0, atlasV: 0, refZ: 1 }
  }
  const faceW = atlasRect[2] * 0.5
  const faceH = atlasRect[3] / 3
  const faceOriginU = atlasRect[0] + f.col * faceW
  const faceOriginV = atlasRect[1] + f.row * faceH
  const rawU = faceOriginU + (f.ndcX * 0.5 + 0.5) * faceW
  const rawV = faceOriginV + (f.ndcY * 0.5 + 0.5) * faceH
  const padU = (texelSize[0] || 0) * 1.5
  const padV = (texelSize[1] || 0) * 1.5
  const atlasU = Math.min(faceOriginU + faceW - padU, Math.max(faceOriginU + padU, rawU))
  const atlasV = Math.min(faceOriginV + faceH - padV, Math.max(faceOriginV + padV, rawV))
  const refZ = Math.min(1, Math.max(0, (far * (f.major - near)) / (f.major * (far - near)) - bias))
  return { hit: true, faceIdx: f.faceIdx, atlasU, atlasV, refZ }
}

export function isShadowCasterLayer(layer, cam) {
  if (!layer || layer.destroyed || layer.visible === false) return false
  if (layer.isLight || layer.isPostProcess || layer.isSkybox || layer.isContainer || layer.particle) return false
  if (layer.castShadow === true) return true
  if (layer.castShadow === false) return false
  return !!(layer.puppet && ((cam && cam.perspective) || layer.depthMesh))
}

export function buildDirectionalLightVP(light, cam, sceneBounds) {
  const dir = lightForwardVector(light && light.angles)
  const cascade = Number(light && light.lightParams && light.lightParams.cascadeDistance) || 0
  const persp = !!(cam && cam.perspective)
  const center = sceneBounds && sceneBounds.center
    ? sceneBounds.center
    : (persp ? [0, 0, 0] : [(cam && cam.projW ? cam.projW : 1920) * 0.5, (cam && cam.projH ? cam.projH : 1080) * 0.5, 0])
  const fallbackExtent = persp ? 25 : Math.max(cam && cam.projW ? cam.projW : 1920, cam && cam.projH ? cam.projH : 1080) * 0.75
  const halfExtent = cascade > 0 ? cascade : ((sceneBounds && sceneBounds.halfExtent) || fallbackExtent)
  const zRange = Math.max(halfExtent * 4, persp ? 200 : 2000)
  const eye = [center[0] - dir[0] * (zRange * 0.5), center[1] - dir[1] * (zRange * 0.5), center[2] - dir[2] * (zRange * 0.5)]
  const view = mat4LookAt(eye, center, pickUpVector(dir))
  const proj = mat4Ortho(-halfExtent, halfExtent, halfExtent, -halfExtent, 0.5, zRange * 1.5)
  return mat4Multiply(proj, view)
}

export function buildSpotLightVP(light, cam) {
  const pos = lightWorldPosition(light, cam)
  const dir = lightForwardVector(light && light.angles)
  const far = Math.max(lightRadiusOf(light), 10)
  const near = Math.max(0.5, far * 0.002)
  const oc = Number(light && light.lightParams && light.lightParams.outerCone) || 0
  let fovDeg = 60
  if (oc > 0) fovDeg = oc <= Math.PI ? (oc * 360) / Math.PI : oc
  fovDeg = Math.max(15, Math.min(160, fovDeg))
  const center = [pos[0] + dir[0], pos[1] + dir[1], pos[2] + dir[2]]
  const view = mat4LookAt(pos, center, pickUpVector(dir))
  const proj = mat4Perspective(fovDeg, 1, near, far)
  return mat4Multiply(proj, view)
}

export function buildPointFaceVPs(lightPos, near, far) {
  const proj = mat4Perspective(90, 1, near, far)
  return POINT_CUBE_FACES.map((f) => {
    const target = [lightPos[0] + f.dir[0], lightPos[1] + f.dir[1], lightPos[2] + f.dir[2]]
    return mat4Multiply(proj, mat4LookAt(lightPos, target, f.up))
  })
}

function emptyLanePack() {
  return {
    types: new Int32Array(MAX_SCENE_LIGHTS),
    vps: new Float32Array(MAX_SCENE_LIGHTS * 16),
    rects: new Float32Array(MAX_SCENE_LIGHTS * 4),
    pointProj: new Float32Array(MAX_SCENE_LIGHTS * 4),
    biases: new Float32Array(MAX_SCENE_LIGHTS),
    slots: [null, null, null, null],
    activeCount: 0,
  }
}

function setMat4At(buf, slot, mat) {
  buf.set(mat, slot * 16)
}

export function allocateShadowSlots(lightsByLane, lightconfig, quality, cam, sceneBounds, atlasSize = SHADOW_ATLAS_SIZE) {
  const q = normalizeShadowQuality(quality)
  const size = Math.max(256, atlasSize | 0)
  const halfPx = size >> 1
  const out = {
    enabled: q > SHADOW_QUALITY.OFF,
    quality: q,
    atlasSize: size,
    texelSize: [1 / size, 1 / size],
    activeCount: 0,
    v1: emptyLanePack(),
    legacy: emptyLanePack(),
    passes: [],
    primarySlot: null,
  }
  if (q === SHADOW_QUALITY.OFF) return out

  const cfg = lightconfig || {}
  const budget = {
    point: Math.max(0, Number(cfg.pointshadow !== undefined ? cfg.pointshadow : 1) || 0),
    directional: Math.max(0, Number(cfg.directionalshadow !== undefined ? cfg.directionalshadow : 1) || 0),
    spot: Math.max(0, Number(cfg.spotcookie !== undefined ? cfg.spotcookie : 0) || 0),
  }

  let tileCursor = 0
  const assignLane = (laneName) => {
    const lanePack = out[laneName]
    const used = (lightsByLane && lightsByLane[laneName] && lightsByLane[laneName].used) || []
    for (let i = 0; i < Math.min(used.length, MAX_SCENE_LIGHTS); i++) {
      if (tileCursor >= MAX_SCENE_LIGHTS) break
      const light = used[i]
      if (!light || light.visible === false || !light.lightParams || !light.lightParams.castshadow) continue
      const kind = light.lightType === 'directional' || light.lightType === 'spot' ? light.lightType : 'point'
      if (budget[kind] <= 0) continue
      budget[kind]--

      const tile = tileCursor++
      const col = tile & 1
      const row = (tile >> 1) & 1
      const rect = [col * 0.5, row * 0.5, 0.5, 0.5]
      const pxRect = [col * halfPx, row * halfPx, halfPx, halfPx]
      const lightPos = lightWorldPosition(light, cam)

      if (kind === 'point') {
        const far = Math.max(lightRadiusOf(light), 10)
        const near = Math.max(0.5, far * 0.002)
        const bias = 0.003
        const faceVPs = buildPointFaceVPs(lightPos, near, far)
        lanePack.types[i] = SHADOW_TYPE.POINT_CUBE
        lanePack.rects.set(rect, i * 4)
        lanePack.pointProj.set([near, far, 0, 0], i * 4)
        lanePack.biases[i] = bias
        lanePack.activeCount++
        const fw = Math.floor(halfPx / 2)
        const fh = Math.floor(halfPx / 3)
        for (let fi = 0; fi < POINT_CUBE_FACES.length; fi++) {
          const fc = POINT_CUBE_FACES[fi]
          out.passes.push({
            light,
            lane: laneName,
            slot: i,
            kind,
            vp: faceVPs[fi],
            pxRect: [pxRect[0] + fc.col * fw, pxRect[1] + fc.row * fh, fw, fh],
          })
        }
        const slotRec = { lane: laneName, slot: i, kind, type: SHADOW_TYPE.POINT_CUBE, rect, vp: faceVPs[0], lightPos, pointProj: [near, far, 0, 0], bias }
        lanePack.slots[i] = slotRec
        if (!out.primarySlot) out.primarySlot = slotRec
      } else {
        const vp = kind === 'directional'
          ? buildDirectionalLightVP(light, cam, sceneBounds)
          : buildSpotLightVP(light, cam)
        const bias = kind === 'directional' ? 0.0025 : 0.002
        lanePack.types[i] = SHADOW_TYPE.PROJ2D
        setMat4At(lanePack.vps, i, vp)
        lanePack.rects.set(rect, i * 4)
        lanePack.biases[i] = bias
        lanePack.activeCount++
        out.passes.push({ light, lane: laneName, slot: i, kind, vp, pxRect })
        const slotRec = { lane: laneName, slot: i, kind, type: SHADOW_TYPE.PROJ2D, rect, vp, lightPos, pointProj: [0, 0, 0, 0], bias }
        lanePack.slots[i] = slotRec
        if (!out.primarySlot) out.primarySlot = slotRec
      }
      out.activeCount++
    }
  }

  assignLane('v1')
  assignLane('legacy')
  return out
}

const shadowVertSrc = (maxBones) => `#version 300 es
in vec3 a_pos;
in vec2 a_uv;
in vec4 a_bone;
in vec4 a_weight;
uniform mat4 u_MVP;
uniform float u_KeepZ;
uniform int u_BoneCount;
uniform mat4 u_Skin[${maxBones}];
out vec2 v_uv;
void main() {
  vec4 p = vec4(a_pos, 1.0);
  vec4 skinned = vec4(0.0);
  float total = 0.0;
  if (u_BoneCount > 0) {
    for (int i = 0; i < 4; i++) {
      float w = a_weight[i];
      if (w <= 0.0) continue;
      int bi = int(a_bone[i]);
      if (bi < 0 || bi >= u_BoneCount) continue;
      skinned += (u_Skin[bi] * p) * w;
      total += w;
    }
  }
  vec4 local = total > 0.0 ? skinned / total : p;
  vec4 lp = vec4(local.xy, local.z * u_KeepZ, 1.0);
  gl_Position = u_MVP * lp;
  v_uv = a_uv;
}`

const SHADOW_DEPTH_FRAG = `#version 300 es
precision mediump float;
in vec2 v_uv;
uniform sampler2D u_Tex;
uniform float u_AlphaCutout;
void main() {
  if (u_AlphaCutout > 0.5 && texture(u_Tex, v_uv).a < 0.1) discard;
}`

function initDepthCompTex(gl, tex, size, internalFmt) {
  gl.bindTexture(gl.TEXTURE_2D, tex)
  if (size === 1) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT16, 1, 1, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_SHORT, new Uint16Array([0xffff]))
  } else {
    const type = internalFmt === gl.DEPTH_COMPONENT24 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFmt, size, size, 0, gl.DEPTH_COMPONENT, type, null)
  }
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL)
  gl.bindTexture(gl.TEXTURE_2D, null)
}

/** Create GPU shadow atlas & PCF uniform binder tracked by glReg. */
export function createShadowSystem(gl, glReg, deps) {
  let quality = SHADOW_QUALITY.HIGH
  let atlasSize = 0
  let atlasTex = null
  let atlasFbo = null
  let dummyTex = glReg.texture(gl.createTexture())
  initDepthCompTex(gl, dummyTex, 1, gl.DEPTH_COMPONENT16)

  let shadowProg = null
  let shadowProgFailed = false
  let shadowUni = null
  let shadowMaxBones = 0
  let idSkin = null
  let quadVao = null
  let quadVbo = null
  let currentAlloc = null
  let lastStats = { quality, activeSlots: 0, atlasSize: 0, casters: 0 }

  function ensureShadowProg() {
    if (shadowProg) return shadowProg
    if (shadowProgFailed) return null
    try {
      const maxVecs = Number(gl.getParameter(gl.MAX_VERTEX_UNIFORM_VECTORS)) || 256
      shadowMaxBones = Math.max(16, Math.min(64, Math.floor((maxVecs - 24) / 4)))
      idSkin = new Float32Array(shadowMaxBones * 16)
      for (let bi = 0; bi < shadowMaxBones; bi++) idSkin.set(mat4Identity(), bi * 16)
      shadowProg = glReg.program(
        linkProgram(gl, shadowVertSrc(shadowMaxBones), SHADOW_DEPTH_FRAG, {
          attribs: [[0, 'a_pos'], [1, 'a_uv'], [2, 'a_bone'], [3, 'a_weight']],
        }),
      )
      shadowUni = {
        mvp: gl.getUniformLocation(shadowProg, 'u_MVP'),
        keepZ: gl.getUniformLocation(shadowProg, 'u_KeepZ'),
        boneCount: gl.getUniformLocation(shadowProg, 'u_BoneCount'),
        skin: gl.getUniformLocation(shadowProg, 'u_Skin'),
        tex: gl.getUniformLocation(shadowProg, 'u_Tex'),
        alphaCutout: gl.getUniformLocation(shadowProg, 'u_AlphaCutout'),
      }
      quadVao = glReg.vertexArray(gl.createVertexArray())
      quadVbo = glReg.buffer(gl.createBuffer())
      gl.bindVertexArray(quadVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
        -0.5, 0.5, 0, 0, 1,
        -0.5, -0.5, 0, 0, 0,
        0.5, 0.5, 0, 1, 1,
        0.5, 0.5, 0, 1, 1,
        -0.5, -0.5, 0, 0, 0,
        0.5, -0.5, 0, 1, 0,
      ]), gl.STATIC_DRAW)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12)
      gl.disableVertexAttribArray(2)
      gl.disableVertexAttribArray(3)
      gl.bindVertexArray(null)
      return shadowProg
    } catch (e) {
      shadowProgFailed = true
      shadowProg = null
      if (deps && typeof deps.diag === 'function') {
        deps.diag('shadow depth shader 失败，已降级关闭阴影: ' + ((e && e.message) || e))
      }
      return null
    }
  }

  function ensureAtlasTarget(desiredSize) {
    const cap = Math.max(512, Math.min(desiredSize || SHADOW_ATLAS_SIZE, deps.getMaxTextureSize ? deps.getMaxTextureSize() : SHADOW_ATLAS_SIZE))
    if (atlasTex && atlasFbo && atlasSize === cap) return
    if (atlasFbo) {
      gl.deleteFramebuffer(atlasFbo)
      glReg.release(atlasFbo)
      atlasFbo = null
    }
    if (atlasTex) {
      gl.deleteTexture(atlasTex)
      glReg.release(atlasTex)
      atlasTex = null
    }
    atlasSize = cap
    atlasTex = glReg.texture(gl.createTexture())
    atlasFbo = glReg.framebuffer(gl.createFramebuffer())
    initDepthCompTex(gl, atlasTex, cap, gl.DEPTH_COMPONENT24)
    gl.bindFramebuffer(gl.FRAMEBUFFER, atlasFbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, atlasTex, 0)
    gl.drawBuffers([gl.NONE])
    gl.readBuffer(gl.NONE)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      initDepthCompTex(gl, atlasTex, cap, gl.DEPTH_COMPONENT16)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, atlasTex, 0)
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }

  function getActiveTex() {
    return currentAlloc && currentAlloc.activeCount > 0 && atlasTex ? atlasTex : dummyTex
  }

  function prepareAndRender(scene, textures, cam, lightsByLane, viewWidth, viewHeight, time) {
    const targetSize = Math.min(SHADOW_ATLAS_SIZE, deps.getMaxTextureSize ? deps.getMaxTextureSize() : SHADOW_ATLAS_SIZE)
    const alloc = allocateShadowSlots(lightsByLane, scene && scene.lightconfig, quality, cam, null, targetSize)
    currentAlloc = alloc
    if (!alloc.enabled || alloc.activeCount === 0) {
      lastStats = { quality, activeSlots: 0, atlasSize: 0, casters: 0 }
      gl.activeTexture(gl.TEXTURE0 + SHADOW_TEX_UNIT)
      gl.bindTexture(gl.TEXTURE_2D, dummyTex)
      gl.activeTexture(gl.TEXTURE0)
      return alloc
    }

    const layers = (scene && scene.layers) || []
    const casters = layers.filter((l) => isShadowCasterLayer(l, cam))
    if (!ensureShadowProg()) {
      currentAlloc = { ...alloc, activeCount: 0, primarySlot: null, passes: [] }
      lastStats = { quality, activeSlots: 0, atlasSize: 0, casters: 0 }
      gl.activeTexture(gl.TEXTURE0 + SHADOW_TEX_UNIT)
      gl.bindTexture(gl.TEXTURE_2D, dummyTex)
      gl.activeTexture(gl.TEXTURE0)
      return currentAlloc
    }
    ensureAtlasTarget(alloc.atlasSize)

    gl.bindFramebuffer(gl.FRAMEBUFFER, atlasFbo)
    gl.disable(gl.CULL_FACE)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.colorMask(false, false, false, false)
    gl.viewport(0, 0, atlasSize, atlasSize)
    gl.clearDepth(1.0)
    gl.clear(gl.DEPTH_BUFFER_BIT)

    if (casters.length > 0 && shadowProg) {
      gl.useProgram(shadowProg)
      gl.uniform1i(shadowUni.tex, 0)
      const meshProvider = deps.getMeshProvider ? deps.getMeshProvider() : null

      gl.enable(gl.SCISSOR_TEST)
      for (const pass of alloc.passes) {
        const [vx, vy, vw, vh] = pass.pxRect
        gl.viewport(vx, vy, vw, vh)
        gl.scissor(vx, vy, vw, vh)
        for (const layer of casters) {
          const texObj = !layer.solid && layer.textureName ? textures.get(layer.textureName) : null
          const isPuppet = !!layer.puppet
          const modelM = isPuppet
            ? deps.puppetModelMatrix(layer, cam)
            : deps.layerWorldModelMatrix(layer, cam)
          const mvp = mat4Multiply(pass.vp, modelM)
          gl.uniformMatrix4fv(shadowUni.mvp, false, mvp)
          if (isPuppet && meshProvider) {
            const keepZ = !!(cam && cam.perspective) || (!!layer.depthMesh && !layer.isSkybox)
            gl.uniform1f(shadowUni.keepZ, keepZ ? 1 : 0)
            const skin = computeSkinMatrices(layer.puppet, time || 0, layer.animationLayers, null)
            const boneCount = skin && layer.puppet.bones ? Math.min(layer.puppet.bones.length, shadowMaxBones) : 0
            if (boneCount > 0) {
              gl.uniformMatrix4fv(shadowUni.skin, false, skin.subarray(0, boneCount * 16))
              gl.uniform1i(shadowUni.boneCount, boneCount)
            } else {
              gl.uniformMatrix4fv(shadowUni.skin, false, idSkin)
              gl.uniform1i(shadowUni.boneCount, 0)
            }
            const list = meshProvider.resolveMeshes(layer.puppet) || []
            for (let mi = 0; mi < list.length; mi++) {
              const mesh = list[mi]
              if (!mesh || mesh.textureChannelOverlay) continue
              const info = meshProvider.resolveMesh(mesh)
              if (!info || !info.vao || !info.indexCount) continue
              const per = layer.meshTextures && layer.meshTextures[mi]
              const tx = (per && per.glTex) || (texObj && texObj.glTex) || null
              gl.activeTexture(gl.TEXTURE0)
              gl.bindTexture(gl.TEXTURE_2D, tx || deps.whiteTex)
              gl.uniform1f(shadowUni.alphaCutout, tx ? 1 : 0)
              gl.bindVertexArray(info.vao)
              gl.drawElements(gl.TRIANGLES, info.indexCount, info.indexU32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, 0)
            }
          } else {
            gl.uniform1f(shadowUni.keepZ, 1)
            gl.uniform1i(shadowUni.boneCount, 0)
            const tx = (texObj && texObj.glTex) || null
            gl.activeTexture(gl.TEXTURE0)
            gl.bindTexture(gl.TEXTURE_2D, tx || deps.whiteTex)
            gl.uniform1f(shadowUni.alphaCutout, tx ? 1 : 0)
            gl.bindVertexArray(quadVao)
            gl.drawArrays(gl.TRIANGLES, 0, 6)
          }
        }
      }
      gl.disable(gl.SCISSOR_TEST)
      gl.bindVertexArray(null)
    }

    gl.colorMask(true, true, true, true)
    gl.depthMask(false)
    gl.disable(gl.DEPTH_TEST)
    deps.bindFinal()
    gl.viewport(0, 0, viewWidth, viewHeight)
    gl.activeTexture(gl.TEXTURE0 + SHADOW_TEX_UNIT)
    gl.bindTexture(gl.TEXTURE_2D, getActiveTex())
    gl.activeTexture(gl.TEXTURE0)
    deps.invalidateQuadCache()

    lastStats = {
      quality,
      activeSlots: alloc.activeCount,
      atlasSize,
      casters: casters.length,
    }
    return alloc
  }

  function bindLitUniforms(uni, laneName) {
    if (!uni || uni.shadowQuality === null || uni.shadowQuality === undefined) return
    const alloc = currentAlloc
    const lane = alloc && alloc[laneName]
    const active = !!(alloc && alloc.enabled && lane && lane.activeCount > 0)
    gl.activeTexture(gl.TEXTURE0 + SHADOW_TEX_UNIT)
    gl.bindTexture(gl.TEXTURE_2D, getActiveTex())
    gl.activeTexture(gl.TEXTURE0)
    if (uni.shadowAtlas !== null && uni.shadowAtlas !== undefined) gl.uniform1i(uni.shadowAtlas, SHADOW_TEX_UNIT)
    gl.uniform1i(uni.shadowQuality, active ? alloc.quality : 0)
    if (!active) return
    gl.uniform2f(uni.shadowTexel, alloc.texelSize[0], alloc.texelSize[1])
    if (uni.shadowType) gl.uniform1iv(uni.shadowType, lane.types)
    if (uni.shadowVP) gl.uniformMatrix4fv(uni.shadowVP, false, lane.vps)
    if (uni.shadowAtlasRect) gl.uniform4fv(uni.shadowAtlasRect, lane.rects)
    if (uni.shadowPointProj) gl.uniform4fv(uni.shadowPointProj, lane.pointProj)
    if (uni.shadowBias) gl.uniform1fv(uni.shadowBias, lane.biases)
  }

  function getMdlShadowPayload() {
    const alloc = currentAlloc
    const slot = alloc && alloc.enabled ? alloc.primarySlot : null
    if (!slot) return null
    return {
      active: true,
      atlasTex: getActiveTex(),
      quality: alloc.quality,
      texelSize: alloc.texelSize,
      type: slot.type,
      vp: slot.vp,
      rect: slot.rect,
      lightPos: slot.lightPos,
      pointProj: slot.pointProj,
      bias: slot.bias,
    }
  }

  function setQuality(q) {
    quality = normalizeShadowQuality(q)
  }

  return {
    getQuality: () => quality,
    setQuality,
    getAtlasTex: getActiveTex,
    prepareAndRender,
    bindLitUniforms,
    getMdlShadowPayload,
    getStats: () => ({ ...lastStats, quality }),
  }
}
