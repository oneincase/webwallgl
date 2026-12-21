import { mat4Identity, mat4Multiply, mat4Scale, mat4Transpose } from './math.js'
import { layerColorAmbient } from './renderer-fbo.js'

/** 跨层合成源层的 quad 尺寸覆盖（退化轴扩满 FBO）。 */
export function compositeSourceQuadSize(srcSize, srcScale, sw, sh, k) {
  const sx = (srcScale && srcScale[0]) || 1
  const sy = (srcScale && srcScale[1]) || 1
  const degenerate = Math.abs((srcSize && srcSize[0]) * sx) < 1 || Math.abs((srcSize && srcSize[1]) * sy) < 1
  if (!degenerate) return null
  const kk = k || 1
  return [sw / kk, sh / kk]
}

/** 跨层合成源层预渲染时的 size / scale 摆放。 */
export function compositeSourcePlacement(srcSize, srcScale, sw, sh, k) {
  const size = Array.isArray(srcSize) && srcSize.length >= 2 ? srcSize : [1, 1]
  const scale = Array.isArray(srcScale) && srcScale.length >= 2 ? srcScale : [1, 1, 1]
  const kk = k || 1
  const quad = compositeSourceQuadSize(size, scale, sw, sh, kk)
  if (quad) {
    return {
      size: quad,
      scale: [(Math.sign(scale[0]) || 1) * kk, (Math.sign(scale[1]) || 1) * kk, scale[2]],
    }
  }
  return { size, scale: [scale[0] * kk, scale[1] * kk, scale[2]] }
}

const MIRROR_Y = mat4Scale(mat4Identity(), 1, -1, 1)
const MESH_MAT_UNSUPPORTED_ATTRS = ['a_Color', 'a_TexCoordVec4C1', 'a_TexCoordC2']

/** 创建 3D 模型材质路径 + 通用 puppet 绘制器与反射通道。 */
export function createMeshDrawer(gl, glReg, deps) {
  const meshMatProgCache = new Map()
  const meshMatVaoCache = new Map()
  const meshMatCameraAnchored = new Map()
  const meshIds = new WeakMap()
  let nextMeshId = 1
  const meshIdOf = (info) => {
    let id = meshIds.get(info)
    if (!id) { id = nextMeshId++; meshIds.set(info, id) }
    return id
  }

  let reflectionStamp = -1
  let reflectionPassActive = false

  function meshMatAttrUnavailable(prog, info) {
    if (gl.getAttribLocation(prog, 'a_Tangent4') >= 0 && !info.hasTangents) return true
    if (gl.getAttribLocation(prog, 'a_TexCoordVec4') >= 0 && !info.hasUv2) return true
    return false
  }

  function meshMatVao(progKey, entry, info) {
    const key = progKey + '|' + meshIdOf(info)
    if (meshMatVaoCache.has(key)) return meshMatVaoCache.get(key)
    const locPos = gl.getAttribLocation(entry.prog, 'a_Position')
    const locUv = gl.getAttribLocation(entry.prog, 'a_TexCoord')
    const locNrm = gl.getAttribLocation(entry.prog, 'a_Normal')
    const locTan = gl.getAttribLocation(entry.prog, 'a_Tangent4')
    const locUv4 = gl.getAttribLocation(entry.prog, 'a_TexCoordVec4')
    const bindNrm = locNrm >= 0 && info.hasNormals
    const bindTan = locTan >= 0 && info.hasTangents
    const bindUv4 = locUv4 >= 0 && info.hasUv2
    let vao = null
    if (locPos >= 0 || locUv >= 0 || bindNrm || bindTan || bindUv4) {
      const stride = info.floatStride * 4
      vao = glReg.vertexArray(gl.createVertexArray())
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, info.vbuf)
      if (locPos >= 0) {
        gl.enableVertexAttribArray(locPos)
        gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, stride, 0)
      }
      if (locUv >= 0) {
        gl.enableVertexAttribArray(locUv)
        gl.vertexAttribPointer(locUv, 2, gl.FLOAT, false, stride, 12)
      }
      if (bindUv4) {
        gl.enableVertexAttribArray(locUv4)
        gl.vertexAttribPointer(locUv4, 4, gl.FLOAT, false, stride, 12)
      }
      if (bindNrm) {
        gl.enableVertexAttribArray(locNrm)
        gl.vertexAttribPointer(locNrm, 3, gl.FLOAT, false, stride, info.normalOffset >= 0 ? info.normalOffset : 52)
      }
      if (bindTan) {
        gl.enableVertexAttribArray(locTan)
        gl.vertexAttribPointer(locTan, 4, gl.FLOAT, false, stride, info.tangentOffset >= 0 ? info.tangentOffset : 64)
      }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, info.ibuf)
      gl.bindVertexArray(null)
    }
    meshMatVaoCache.set(key, vao)
    return vao
  }

  function renderReflectionPass(layers, cam, viewProj, width, height, time) {
    const rt = deps.ensureReflectionRT(width, height)
    reflectionPassActive = true
    const hasExplicit = layers.some((l) => l && l.reflected)
    const targets = layers.filter((l) => l && l.meshMaterial && (hasExplicit ? l.reflected : true))
    const groupTarget = deps.getGroupTarget()
    const prevFbo = groupTarget ? groupTarget.fbo.fbo : null
    const frameClearColor = deps.getFrameClearColor()
    gl.bindFramebuffer(gl.FRAMEBUFFER, rt.fbo)
    gl.viewport(0, 0, width, height)
    gl.disable(gl.BLEND)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    let drew = false
    for (const l of targets) {
      const modelM = deps.puppetModelMatrix(l, cam)
      const mirrorM = mat4Multiply(MIRROR_Y, modelM)
      const mvp = mat4Multiply(viewProj, mirrorM)
      if (drawMeshMaterial(l, cam, viewProj, mvp, mirrorM, width, height, time)) drew = true
    }
    reflectionPassActive = false
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo)
    gl.viewport(0, 0, width, height)
    gl.clearColor(frameClearColor[0], frameClearColor[1], frameClearColor[2], frameClearColor[3])
    return drew
  }

  function drawMeshMaterialInner(layer, cam, viewProj, mvp, modelM, width, height, time) {
    const mm = layer.meshMaterial
    const mdl = layer.puppet
    const meshProvider = deps.getMeshProvider()
    if (!mm || !mdl || !meshProvider || !mm.shader) return false
    if (mm.failed === true) return false
    if (!deps.isMeshMaterialEnabled()) return false
    const meshSpecs = layer.meshMaterials && layer.meshMaterials.length ? layer.meshMaterials : null
    const specOf = (i) => (meshSpecs && meshSpecs[i]) || mm
    const keyOf = (spec) => deps.effectComboKey(spec.shader, spec.combos || {})
    const primaryKey = keyOf(mm)
    for (let i = 0; i < (meshSpecs ? meshSpecs.length : 1); i++) {
      const spec = specOf(i)
      if (!spec || !spec.shader) continue
      const k = keyOf(spec)
      const cached = meshMatProgCache.get(k)
      if (cached === undefined) {
        meshMatProgCache.set(k, null)
        deps.getEffectProgram(spec.shader, spec.combos || {}, spec.textures || {})
          .then((e) => meshMatProgCache.set(k, e))
          .catch((e) => {
            deps.diag('模型材质 shader ' + spec.shader + ': 编译失败（' + String((e && e.message) || e).split('\n')[0].slice(0, 140) + '），改用通用网格程序画')
          })
        return false
      }
      if (!cached) return false
      if (MESH_MAT_UNSUPPORTED_ATTRS.some((n) => gl.getAttribLocation(cached.prog, n) >= 0)) return false
    }
    const entry = meshMatProgCache.get(primaryKey)
    if (!entry) return false
    const frameLayers = deps.getFrameLayers()
    const needsReflection = mm.needsReflection || (meshSpecs ? meshSpecs.some((sp) => sp && sp.needsReflection) : false)
    if (needsReflection && reflectionStamp !== deps.getFfbStamp() && frameLayers.length) {
      reflectionStamp = deps.getFfbStamp()
      renderReflectionPass(frameLayers, cam, viewProj, width, height, time)
    }
    const list = meshProvider.resolveMeshes(mdl)
    if (!list || !list.length) return false
    for (let i = 0; i < list.length; i++) {
      const info = meshProvider.resolveMesh(list[i])
      const spec = specOf(i)
      const ent = spec && spec.shader ? meshMatProgCache.get(keyOf(spec)) : null
      if (info && ent && meshMatAttrUnavailable(ent.prog, info)) return false
    }
    const isSkybox = !!layer.isSkybox
    const useDepth = !!(cam && cam.perspective) || (!!layer.depthMesh && !isSkybox)
    let curProgKey = null
    let curEntry = null
    const bindForSpec = (spec, ent) => {
      if (curProgKey === keyOf(spec)) return
      curProgKey = keyOf(spec)
      curEntry = ent
      gl.useProgram(ent.prog)
      if (useDepth) {
        let anchored = meshMatCameraAnchored.get(curProgKey)
        if (anchored === undefined) {
          anchored = /gl_Position\s*=[^;]*\+[^;]*g_EyePosition/s.test(ent.vertGlsl || '')
          meshMatCameraAnchored.set(curProgKey, anchored)
          if (anchored) deps.diag('模型材质 shader ' + spec.shader + ': 顶点把几何挂在相机上（gl_Position 含 + g_EyePosition），按背景处理、不参与深度')
        }
        const dTest = spec.depthTest !== false && !anchored && !(isSkybox && spec.depthTest === undefined)
        const blended = !!spec.blending && spec.blending !== 'normal'
        const dWrite = spec.depthWrite !== false && !blended && !anchored && !isSkybox
        if (dTest) {
          gl.enable(gl.DEPTH_TEST)
          gl.depthFunc(gl.LEQUAL)
        } else {
          gl.disable(gl.DEPTH_TEST)
        }
        gl.depthMask(dWrite)
      }
      deps.bindSystemUniforms(
        ent.uni, layer, time, width, height,
        mat4Transpose(mvp), mat4Transpose(modelM), mat4Transpose(viewProj),
        [], null, cam, null,
      )
      deps.bindConstants(ent.uni, spec.constants || {}, ent.matMeta)
      const blending = spec.blending || 'normal'
      if (blending === 'additive') {
        gl.enable(gl.BLEND)
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE)
      } else if (blending === 'normal') {
        gl.disable(gl.BLEND)
      } else {
        gl.enable(gl.BLEND)
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      }
    }
    const reflectionRT = deps.getReflectionRT()
    const maxSlot = 4
    let drew = false
    for (let i = 0; i < list.length; i++) {
      const info = meshProvider.resolveMesh(list[i])
      if (!info || !info.vertexCount || !info.indexCount) continue
      const spec = specOf(i)
      if (!spec || !spec.shader) continue
      if (reflectionPassActive && spec.needsReflection) continue
      const ent = meshMatProgCache.get(keyOf(spec))
      if (!ent) continue
      bindForSpec(spec, ent)
      const vao = meshMatVao(curProgKey, ent, info)
      if (!vao) continue
      const per = layer.meshTextures && layer.meshTextures[i]
      const pickGl = (t) => (t && t.glTex ? t.glTex : t) || null
      gl.bindVertexArray(vao)
      for (let s = 0; s < maxSlot; s++) {
        const u = gl.getUniformLocation(ent.prog, 'g_Texture' + s)
        if (!u) continue
        const decl = spec.textures && spec.textures[s]
        let tx = null
        let txEntry = null
        if (s === 0) {
          txEntry = per || mm.texture || null
          tx = pickGl(txEntry)
          if (!tx && decl && typeof decl === 'object' && decl.rtName) {
            if (decl.rtName.startsWith('_rt_imageLayerComposite_') && deps.getCompositeTex) {
              tx = deps.getCompositeTex(decl.rtName)
            }
          }
        } else if (decl && typeof decl === 'object' && decl.rtName) {
          if (decl.rtName === '_rt_Reflection') {
            tx = reflectionRT && !reflectionPassActive ? reflectionRT.tex : null
          } else if (decl.rtName === '_rt_shadowAtlas' && deps.getShadowAtlasTex) {
            tx = deps.getShadowAtlasTex()
          } else if (decl.rtName.startsWith('_rt_imageLayerComposite_') && deps.getCompositeTex) {
            tx = deps.getCompositeTex(decl.rtName)
          }
        } else {
          txEntry = decl || null
          tx = pickGl(txEntry)
        }
        gl.activeTexture(gl.TEXTURE0 + s)
        gl.bindTexture(gl.TEXTURE_2D, tx || deps.whiteTex)
        if (txEntry && !txEntry.fbo && txEntry.glTex) {
          const mode = txEntry.clampUvs === true ? gl.CLAMP_TO_EDGE : gl.REPEAT
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, mode)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, mode)
        }
        gl.uniform1i(u, s)
      }
      gl.activeTexture(gl.TEXTURE0)
      gl.drawElements(gl.TRIANGLES, info.indexCount, info.indexU32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, 0)
      drew = true
    }
    gl.bindVertexArray(null)
    if (!drew) {
      mm.failed = true
      deps.diag('模型材质 shader ' + mm.shader + ': 一个网格都没画出来，该层回退通用网格程序')
      return false
    }
    if (useDepth && !isSkybox) {
      gl.depthMask(false)
      gl.disable(gl.DEPTH_TEST)
    }
    return drew
  }

  function drawMeshMaterial(layer, cam, viewProj, mvp, modelM, width, height, time) {
    try {
      return drawMeshMaterialInner(layer, cam, viewProj, mvp, modelM, width, height, time)
    } catch (e) {
      const mm = layer.meshMaterial
      if (mm) mm.failed = true
      deps.diag('模型材质 shader ' + ((mm && mm.shader) || '?') + ': 绘制抛错（' + String((e && e.message) || e).slice(0, 120) + '），该层回退通用网格程序')
      return false
    }
  }

  function drawPuppetDirect(layer, cam, viewProj, width, height, time, overrideTex) {
    const groupTarget = deps.getGroupTarget()
    if (groupTarget) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, groupTarget.fbo.fbo)
      gl.viewport(0, 0, groupTarget.w, groupTarget.h)
    } else {
      deps.bindFinal()
      gl.viewport(0, 0, width, height)
    }
    if (overrideTex) {
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, overrideTex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
      gl.generateMipmap(gl.TEXTURE_2D)
    }
    const layerModel = deps.puppetModelMatrix(layer, cam)
    const mvp = mat4Multiply(viewProj, layerModel)
    if (layer.meshMaterial && drawMeshMaterial(layer, cam, viewProj, mvp, layerModel, width, height, time)) {
      deps.invalidateQuadCache()
      return
    }
    const compNames = layer.meshCompositeNames
    let resolvedMeshTex = null
    let fallbackCompTex = null
    if (compNames && deps.getCompositeTex) {
      const baseMeshTex = layer.meshTextures || []
      const n = Math.max(compNames.length, baseMeshTex.length)
      resolvedMeshTex = new Array(n)
      let anyComp = false
      for (let i = 0; i < n; i++) {
        const cn = compNames[i]
        if (cn) {
          const ct = deps.getCompositeTex(cn)
          resolvedMeshTex[i] = ct || deps.whiteTex || null
          if (i === 0 && ct) fallbackCompTex = ct
          anyComp = true
        } else {
          resolvedMeshTex[i] = baseMeshTex[i] ?? null
        }
      }
      if (!anyComp) resolvedMeshTex = null
    }
    const puppetDrawFn = deps.getPuppetDrawFn()
    puppetDrawFn(layer, mvp, {
      time,
      overrideTex: overrideTex || null,
      meshTextures: resolvedMeshTex || layer.meshTextures || null,
      fallbackTex: fallbackCompTex,
      ambient: layerColorAmbient(layer.lightingEnabled, deps.getSceneAmbient()),
      model: layerModel,
      keepZ: !!(cam && cam.perspective) || (!!layer.depthMesh && !layer.isSkybox),
      eye: cam && cam.perspective && cam.eye ? cam.eye : null,
      skybox: !!layer.isSkybox,
      meshBlending: layer.meshBlending || null,
      shadow: deps.getMdlShadow ? deps.getMdlShadow() : null,
    })
    if (overrideTex) {
      gl.bindTexture(gl.TEXTURE_2D, overrideTex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    }
    deps.invalidateQuadCache()
  }

  async function prepareMeshMaterial(shader, combos, textures) {
    if (!shader) return false
    const key = deps.effectComboKey(shader, combos || {})
    if (meshMatProgCache.get(key)) return true
    try {
      const e = await deps.getEffectProgram(shader, combos || {}, textures || {})
      meshMatProgCache.set(key, e)
      return !!e
    } catch (err) {
      meshMatProgCache.set(key, null)
      deps.diag(
        '模型材质 shader ' + shader + ': 预编译失败（' +
          String((err && err.message) || err).split('\n')[0].slice(0, 400) + '）【stack: ' + String((err && err.stack) || '').split('\n').slice(1, 4).join(' | ').slice(0, 300) + '】，该模型回落通用网格程序',
      )
      return false
    }
  }

  return {
    drawMeshMaterial,
    drawMeshMaterialInner,
    drawPuppetDirect,
    prepareMeshMaterial,
  }
}
