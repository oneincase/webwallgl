import { hlsl2glsl } from './hlsl2glsl.js'
import { GL_TYPES } from './renderer-glsl.js'
import { linkProgram, linkProgramParallel, makeTexture } from './gl-util.js'
import { createAnimation, linkAnimations } from './animation.js'

/** xray.frag UV scale（新版 varying 倒数语义）。 */
export function xrayUvScale(gPointerScale) {
  const g = Number(gPointerScale)
  if (!Number.isFinite(g) || g < 0.001) return 999
  return 1 / g
}

export const XRAY_IDLE_LAYER_UV = -1

/** 还没收到指针事件时，xray 开窗不能停在屏幕中心。 */
export function xrayShouldParkPointer(pointerHas, hasPointerScaleUni) {
  return !!hasPointerScaleUni && !pointerHas
}

const XRAY_FRAG_UV_SCALE =
  'mix(999.0, 1.0 / max(g_PointerScale, 0.001), step(0.001, g_PointerScale))'

/** 只改写新版（`*= v_PointerScale`）的取倒数，旧版 `*= g_PointerScale` 保持官方原样。 */
export function rewriteXrayFragScale(fragGlsl) {
  if (typeof fragGlsl !== 'string') return fragGlsl
  if (/unprojectedUVs\s*\*=\s*mix\(999\.0,\s*1\.0\s*\/\s*max\(\s*g_PointerScale/.test(fragGlsl)) {
    return fragGlsl
  }
  if (!/unprojectedUVs\s*\*=\s*v_PointerScale\s*\*/.test(fragGlsl)) return fragGlsl
  let out = fragGlsl
  if (!/uniform\s+float\s+g_PointerScale\b/.test(out)) {
    out = out.replace(/void\s+main\s*\(/, 'uniform float g_PointerScale;\nvoid main(')
  }
  return out.replace(
    /unprojectedUVs\s*\*=\s*v_PointerScale\s*\*/,
    'unprojectedUVs *= ' + XRAY_FRAG_UV_SCALE + ' *',
  )
}

const matMetaLowerCache = new WeakMap()

/** 建小写 material 名索引以支持大小写不敏感查表。 */
export function indexMatMetaLower(matMeta) {
  if (!matMeta) return new Map()
  const hit = matMetaLowerCache.get(matMeta)
  if (hit) return hit
  const m = new Map()
  for (const k of Object.keys(matMeta)) m.set(k.toLowerCase(), k)
  matMetaLowerCache.set(matMeta, m)
  return m
}

const UNIFORM_QUALIFIER = '(?:(?:lowp|mediump|highp)[ \\t]+)?'

/** 解析 sampler 槽注释里的 paintdefaultcolor → Map(slot → "r g b a")。 */
export function parseSamplerPaintDefaultColor(src) {
  const out = new Map()
  const re = new RegExp('uniform\\s+' + UNIFORM_QUALIFIER + 'sampler2D\\s+g_Texture(\\d+)\\s*;\\s*\\/\\/([^\\n]*)', 'g')
  let m
  while ((m = re.exec(src))) {
    const pc = /"paintdefaultcolor"\s*:\s*"([^"]+)"/.exec(m[2])
    if (pc && pc[1]) out.set(Number(m[1]), pc[1])
  }
  return out
}

/** 先精确后小写；再退 ui_editor_properties_ 前缀短名查表。 */
export function lookupMatMeta(matMeta, lowerIndex, matKey) {
  if (!matMeta) return undefined
  if (matMeta[matKey]) return matMeta[matKey]
  let k = lowerIndex && lowerIndex.get(String(matKey).toLowerCase())
  if (k === undefined) {
    const short = String(matKey).replace(/^ui_editor_properties_/, '')
    if (short !== matKey) k = lowerIndex && lowerIndex.get(short.toLowerCase())
  }
  return k !== undefined ? matMeta[k] : undefined
}

function parseDefaultValue(s) {
  if (s.startsWith('"')) return s.slice(1, -1)
  const n = Number(s)
  return Number.isFinite(n) ? n : undefined
}

export function parseMaterialMeta(src) {
  const meta = {}
  const re = new RegExp('uniform\\s+' + UNIFORM_QUALIFIER + '[A-Za-z0-9_]+\\s+([A-Za-z_][A-Za-z0-9_]*)[^;]*;\\s*\\/\\/([^\\n]*)', 'g')
  let m
  while ((m = re.exec(src)) !== null) {
    const uniformName = m[1]
    const comment = m[2]
    const mat = /"material"\s*:\s*"([^"]+)"/.exec(comment)
    if (!mat) continue
    const def = /"default"\s*:\s*("(?:[^"]*)"|-?\d+(?:\.\d+)?)/.exec(comment)
    meta[mat[1]] = { uniform: uniformName, default: def ? parseDefaultValue(def[1]) : undefined }
  }
  return meta
}

export function parseSamplerDefaults(src) {
  const out = new Map()
  const re = new RegExp('uniform\\s+' + UNIFORM_QUALIFIER + 'sampler2D\\s+g_Texture(\\d+)\\s*;\\s*\\/\\/([^\\n]*)', 'g')
  let m
  while ((m = re.exec(src)) !== null) {
    const slot = Number(m[1])
    const def = /"default"\s*:\s*"([^"]+)"/.exec(m[2])
    if (def && def[1]) out.set(slot, def[1])
  }
  return out
}

export function parseTextureCombos(src) {
  const out = []
  const re = new RegExp('uniform\\s+' + UNIFORM_QUALIFIER + 'sampler2D\\s+(g_Texture(\\d+))[^;]*;\\s*\\/\\/([^\\n]*)', 'g')
  let m
  while ((m = re.exec(src)) !== null) {
    const combo = /"combo"\s*:\s*"([^"]+)"/.exec(m[3])
    if (combo) out.push({ slot: Number(m[2]), name: m[1], combo: combo[1] })
  }
  return out
}

export function effectComboKey(shaderName, combos) {
  if (!combos) return shaderName || ''
  const keys = Object.keys(combos)
  if (keys.length === 0) return shaderName || ''
  let s = shaderName || ''
  for (let i = 0; i < keys.length; i++) s += '\0' + keys[i] + '=' + combos[keys[i]]
  return s
}

export function parseVecValue(v) {
  if (typeof v === 'number') return [v, v, v, v]
  const p = String(v).trim().split(/[\s,]+/).map(Number)
  return [p[0] || 0, p[1] || 0, p[2] || 0, p[3] || 0]
}

function constShapeOk(val, isScalar) {
  if (isScalar) return typeof val === 'number' && Number.isFinite(val)
  return !!val && typeof val === 'object' && Number.isFinite(Number(val.x)) && Number.isFinite(Number(val.y))
}

/** 创建材质编译缓存、默认色纹理及效果常量脚本/动画求值系统。 */
export function createMaterialRuntime(gl, glReg, deps) {
  const progCache = new Map()
  const progInflight = new Map()
  const includeCache = new Map()
  const shaderSrcCache = new Map()
  const paintDefaultTexCache = new Map()

  let evalObjectScriptFn = null
  let userProps = null
  let scriptAudioViews = null
  let scriptShared = null
  let scriptInputView = null
  let scriptTimers = null
  let scriptStorage = null
  let constScriptSink = null
  let constAnimEventQueue = null

  const constScriptCache = new Map()
  const constAnimCache = new Map()
  const constAnimLinkedCache = new Set()
  const constAnimByDef = new WeakMap()
  const constScriptDiag = { total: 0, ok: 0, failed: 0, updateFails: 0 }
  const oneShotDiag = new Set()

  async function getEffectProgram(shaderName, combos, providedTextures) {
    let src = shaderSrcCache.get(shaderName)
    if (src === undefined) {
      const fragSrc = (await deps.shaderResolver('shaders/' + shaderName + '.frag')) || ''
      const vertSrc = (await deps.shaderResolver('shaders/' + shaderName + '.vert')) || ''
      if (!fragSrc.length || !vertSrc.length) {
        const missing = []
        if (!fragSrc.length) missing.push('shaders/' + shaderName + '.frag')
        if (!vertSrc.length) missing.push('shaders/' + shaderName + '.vert')
        deps.diag(
          'effect shader ' + shaderName + ': 缺少 ' + missing.join(' + ') +
            '（效果 shader 必须 .frag/.vert 成对），该 pass 无法编译、已跳过 —— 图层会退回内置材质',
        )
      }
      src = {
        frag: fragSrc,
        vert: vertSrc,
        texCombos: parseTextureCombos(fragSrc),
        vertexDisplace: /position\s*\.\s*x[y]?\s*(\+=|-=|=)/.test(vertSrc) || /position\s*\.\s*y\s*(\+=|-=)/.test(vertSrc),
      }
      shaderSrcCache.set(shaderName, src)
    }
    const effectiveCombos = { ...combos }
    for (const tc of src.texCombos) {
      if (providedTextures && providedTextures[tc.slot] && effectiveCombos[tc.combo] === undefined) {
        effectiveCombos[tc.combo] = 1
      }
    }
    const key = effectComboKey(shaderName, effectiveCombos)
    if (progCache.has(key)) {
      const hit = progCache.get(key)
      if (hit === null) throw new Error('shader=' + shaderName + ' 编译失败（已缓存）')
      return hit
    }
    const inflight = progInflight.get(key)
    if (inflight) return inflight
    const build = (async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        const missing = new Set()
        const resolver = (file) => {
          if (includeCache.has(file)) return includeCache.get(file)
          missing.add(file)
          return null
        }
        const fragGlsl = rewriteXrayFragScale(hlsl2glsl(src.frag, 'frag', effectiveCombos, resolver, src.vert))
        const vertGlsl = hlsl2glsl(src.vert, 'vert', effectiveCombos, resolver, src.frag)
        if (missing.size === 0) {
          let prog
          try {
            if (deps.khrAsync) {
              prog = glReg.program(await linkProgramParallel(gl, vertGlsl, fragGlsl, {}, deps.khrAsync).waitReady())
            } else {
              prog = glReg.program(linkProgram(gl, vertGlsl, fragGlsl))
            }
          } catch (e) {
            progCache.set(key, null)
            const msg = String((e && e.message) || e)
            const mline = /ERROR:\s*\d+:(\d+):/.exec(msg)
            let bad = ''
            if (mline) {
              const ln = Number(mline[1])
              const vLine = vertGlsl.split('\n')[ln - 1]
              const fLine = fragGlsl.split('\n')[ln - 1]
              const pick = vLine && vLine.trim() ? { stage: 'vert', line: vLine } : fLine && fLine.trim() ? { stage: 'frag', line: fLine } : null
              if (pick) bad = pick.stage + ': ' + pick.line.trim().slice(0, 150)
            }
            const sizes = '[vert ' + vertGlsl.split('\n').length + ' / frag ' + fragGlsl.split('\n').length + ' 行]'
            throw new Error('shader=' + shaderName + ' ' + msg + ' ' + sizes + (bad ? '  ← ' + bad : ''))
          }
          const uni = new Map()
          const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS)
          for (let i = 0; i < n; i++) {
            const info = gl.getActiveUniform(prog, i)
            const base = info.name.replace(/\[0\]$/, '')
            uni.set(base, { loc: gl.getUniformLocation(prog, info.name), type: GL_TYPES[info.type] || 'unknown', size: info.size })
          }
          const includeMeta = {}
          const seenInc = new Set()
          const walkIncludes = (text) => {
            for (const m of String(text).matchAll(/#include[ \t]+"([^"]+)"/g)) {
              if (seenInc.has(m[1])) continue
              seenInc.add(m[1])
              const inc = includeCache.get(m[1])
              if (!inc) continue
              Object.assign(includeMeta, parseMaterialMeta(inc))
              walkIncludes(inc)
            }
          }
          walkIncludes(src.vert)
          walkIncludes(src.frag)
          const matMeta = { ...includeMeta, ...parseMaterialMeta(src.vert), ...parseMaterialMeta(src.frag) }
          const ndcDirect = /gl_Position\s*=\s*vec4\s*\(\s*a_Position/.test(src.vert) &&
            !/[aA]_Position[\s\S]{0,40}mul\s*\(/.test(src.vert)
          const samplerDefaults = new Map([...parseSamplerDefaults(src.vert), ...parseSamplerDefaults(src.frag)])
          const samplerPaintDefaults = new Map([...parseSamplerPaintDefaultColor(src.vert), ...parseSamplerPaintDefaultColor(src.frag)])
          const entry = { prog, uni, matMeta, samplerDefaults, samplerPaintDefaults, fragGlsl, vertGlsl, ndcDirect }
          progCache.set(key, entry)
          return entry
        }
        await Promise.all(Array.from(missing).map(async (f) => {
          includeCache.set(f, (await deps.shaderResolver('shaders/' + f)) || '')
        }))
      }
      throw new Error('include 解析失败: ' + shaderName)
    })()
    progInflight.set(key, build)
    return build.finally(() => {
      progInflight.delete(key)
    })
  }

  function getPaintDefaultEntry(colorStr) {
    let entry = paintDefaultTexCache.get(colorStr)
    if (entry) return entry
    const parts = String(colorStr).trim().split(/\s+/).map(Number)
    const c = (i) => {
      const v = parts[i]
      return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : (i < 3 ? 0 : 1)
    }
    const rgba = new Uint8Array([
      Math.round(c(0) * 255), Math.round(c(1) * 255), Math.round(c(2) * 255), Math.round(c(3) * 255),
    ])
    entry = { glTex: glReg.texture(makeTexture(gl, rgba, 1, 1)), width: 1, height: 1 }
    paintDefaultTexCache.set(colorStr, entry)
    return entry
  }

  function setConstantScriptRuntime(evalFn, opts) {
    evalObjectScriptFn = typeof evalFn === 'function' ? evalFn : null
    userProps = (opts && opts.userProperties) || null
    scriptAudioViews = (opts && opts.audioViews) || null
    scriptShared = (opts && opts.shared) || null
    scriptInputView = (opts && opts.inputView) || null
    scriptTimers = (opts && opts.timers) || null
    scriptStorage = (opts && opts.storage) || null
    constScriptSink = (opts && typeof opts.onSandbox === 'function') ? opts.onSandbox : null
    constAnimEventQueue = (opts && Array.isArray(opts.animEventQueue)) ? opts.animEventQueue : null
    constScriptCache.clear()
    constAnimCache.clear()
    constAnimLinkedCache.clear()
  }

  function setConstant(uni, name, value) {
    const u = uni.get(name)
    if (!u || u.loc === null) return
    const raw = value && value.value !== undefined ? value.value : value
    const arr = parseVecValue(raw)
    switch (u.type) {
      case 'float': gl.uniform1f(u.loc, arr[0]); break
      case 'int':
      case 'bool': gl.uniform1i(u.loc, raw === true || raw === 1 ? 1 : Math.round(arr[0])); break
      case 'vec2': gl.uniform2f(u.loc, arr[0], arr[1]); break
      case 'vec3': gl.uniform3f(u.loc, arr[0], arr[1], arr[2]); break
      case 'vec4': gl.uniform4f(u.loc, arr[0], arr[1], arr[2], arr[3]); break
      case 'mat4': gl.uniformMatrix4fv(u.loc, false, deps.IDENT_M4); break
      case 'mat3': gl.uniformMatrix3fv(u.loc, false, deps.IDENT_M3); break
      default: break
    }
  }

  function bindConstants(uni, constants, matMeta) {
    const lowerIndex = indexMatMetaLower(matMeta)
    for (const [matKey, value] of Object.entries(constants || {})) {
      const entry = lookupMatMeta(matMeta, lowerIndex, matKey)
      if (!entry) continue
      setConstant(uni, entry.uniform, value)
    }
    const providedLower = new Set(Object.keys(constants || {}).map((k) => k.toLowerCase()))
    for (const [matKey, entry] of Object.entries(matMeta || {})) {
      if (providedLower.has(matKey.toLowerCase())) continue
      if (entry.default !== undefined) setConstant(uni, entry.uniform, entry.default)
    }
  }

  function scriptedConstants(constants, cacheKey, time, layer) {
    if (!constants) return constants
    let hasScript = false
    for (const v of Object.values(constants)) {
      if (v !== null && typeof v === 'object' && typeof v.script === 'string') { hasScript = true; break }
    }
    if (!hasScript) return constants
    if (!evalObjectScriptFn) return constants
    const out = { ...constants }
    for (const [key, v] of Object.entries(constants)) {
      if (v === null || typeof v !== 'object' || typeof v.script !== 'string') continue
      const sk = cacheKey + '|' + key
      let sb = constScriptCache.get(sk)
      if (sb === undefined) {
        constScriptDiag.total++
        try {
          sb = evalObjectScriptFn(v.script, v.scriptproperties || v.scriptProperties || null, {
            userProperties: userProps || {},
            screenResolution: { x: deps.getRenderWidth(), y: deps.getRenderHeight() },
            timeOfDay: deps.daytimeFraction(),
            audioViews: scriptAudioViews || undefined,
            layer: layer || null,
            shared: scriptShared || {},
            inputView: scriptInputView || undefined,
            setTimeout: scriptTimers ? scriptTimers.setTimeout : undefined,
            clearTimeout: scriptTimers ? scriptTimers.clearTimeout : undefined,
            setInterval: scriptTimers ? scriptTimers.setInterval : undefined,
            clearInterval: scriptTimers ? scriptTimers.clearInterval : undefined,
            storage: scriptStorage || undefined,
            constantTarget: {
              key,
              get: () => sb?.__lastConstValue,
              set: (val) => {
                if (sb) {
                  sb.__lastConstValue = val
                  sb.__constMutated = true
                }
              },
            },
            getAnimationForProperty: () => {
              const rec = constAnimCache.get(cacheKey + '|anim|' + key)
              return rec ? rec.ctrl : null
            },
          })
        } catch (e) {
          sb = null
          if (!oneShotDiag.has(sk)) {
            oneShotDiag.add(sk)
            deps.diag(`脚本求值失败（该常量退回 scene.json 快照值）：${sk} — ${String((e && e.message) || e).slice(0, 160)}`)
          }
        }
        if (sb) constScriptDiag.ok++
        else constScriptDiag.failed++
        constScriptCache.set(sk, sb)
        if (sb) {
          const rawVal = v.value !== undefined ? v.value : v
          const base0 = parseVecValue(rawVal)
          const scalar = typeof rawVal === 'number'
          const initArg = scalar ? base0[0] : { x: base0[0], y: base0[1], z: base0[2] }
          sb.__lastConstValue = scalar ? initArg : { x: initArg.x, y: initArg.y, z: initArg.z }
          const ir = sb.init(initArg)
          const initWritten = !!sb.__constMutated
          const writtenVal = sb.__lastConstValue
          sb.__lastConstValue = constShapeOk(ir, scalar) ? ir : initArg
          if (initWritten && !constShapeOk(ir, scalar)) sb.__lastConstValue = writtenVal
          sb.__constMutated = initWritten || (constShapeOk(ir, scalar) && (scalar
            ? ir !== initArg
            : (Number(ir.x) !== initArg.x || Number(ir.y) !== initArg.y || Number(ir.z ?? 0) !== initArg.z)))
        }
        if (sb && typeof sb.applyUserProperties === 'function') {
          try { sb.applyUserProperties(userProps || {}) } catch { /* 初值应用失败不拖垮渲染 */ }
        }
        if (sb && (sb.hasMediaHook || sb.hasAnimEventHook || sb.hasResizeHook) && constScriptSink) {
          try { constScriptSink(sb, { layer, key }) } catch { /* 登记失败不该拖垮渲染 */ }
        }
      }
      if (!sb || sb.disabled) continue
      const isScalar = typeof (v.value !== undefined ? v.value : v) === 'number'
      if (!sb.hasUpdate) {
        if (v.animation && v.animation.options && !sb.__constMutated) continue
        const src = sb.__lastConstValue
        if (src !== undefined && src !== null) {
          if (typeof src === 'number' && Number.isFinite(src)) out[key] = src
          else if (src && typeof src === 'object') {
            const x = Number(src.x), y = Number(src.y), z = Number(src.z)
            if (Number.isFinite(x) && Number.isFinite(y)) {
              out[key] = Number.isFinite(z) ? `${x} ${y} ${z}` : `${x} ${y} 0`
            }
          }
        }
        continue
      }
      if (sb.engine) {
        sb.engine.runtime = time
        sb.engine.frametime = deps.getLastFrametime()
        sb.engine.timeOfDay = deps.daytimeFraction()
        const ptr = deps.readPointer()
        if (ptr && ptr.screenW && ptr.screenH) {
          sb.engine.screenResolution = { x: ptr.screenW, y: ptr.screenH }
        }
      }
      if (!constShapeOk(sb.__lastConstValue, isScalar)) {
        const base = parseVecValue(v.value !== undefined ? v.value : v)
        sb.__lastConstValue = isScalar ? base[0] : { x: base[0], y: base[1], z: base[2] }
      }
      const arg = sb.__lastConstValue
      let ret
      try {
        ret = sb.callUpdate(arg)
      } catch (e) {
        ret = undefined
        constScriptDiag.updateFails++
        const failKey = 'u:' + (layer && layer.id !== undefined ? layer.id + '|' + key : cacheKey + '|' + key)
        if (!oneShotDiag.has(failKey)) {
          oneShotDiag.add(failKey)
          deps.diag(`脚本 update 抛错（此后每帧静默跳过，该常量不再更新）：${failKey.slice(2)} — ${String((e && e.message) || e).slice(0, 160)}`)
        }
      }
      const src = ret !== undefined && ret !== null ? ret : arg
      if (constShapeOk(src, isScalar)) sb.__lastConstValue = src
      if (typeof src === 'number' && Number.isFinite(src)) out[key] = src
      else if (src && typeof src === 'object') {
        const x = Number(src.x), y = Number(src.y)
        const z = Number(src.z)
        if (Number.isFinite(x) && Number.isFinite(y)) {
          out[key] = Number.isFinite(z) ? `${x} ${y} ${z}` : `${x} ${y} 0`
        }
      }
    }
    return out
  }

  function ensureConstAnimRecs(constants, cacheKey, time) {
    if (!constants) return
    for (const [key, v] of Object.entries(constants)) {
      if (!v || typeof v !== 'object' || !v.animation || !v.animation.options) continue
      const sk = cacheKey + '|anim|' + key
      let rec = constAnimCache.get(sk)
      if (!rec) {
        const ctrl = createAnimation(v.animation)
        const raw = v.value !== undefined ? v.value : 0
        ctrl.baseNumeric = Array.isArray(raw) ? raw.slice() : raw
        rec = { ctrl, prevTime: time }
        constAnimCache.set(sk, rec)
        if (v.animation && typeof v.animation === 'object') constAnimByDef.set(v.animation, ctrl)
      }
    }
  }

  function animatedConstants(constants, cacheKey, time, layer) {
    if (!constants) return constants
    let hasAnim = false
    for (const v of Object.values(constants)) {
      if (v && typeof v === 'object' && v.animation && v.animation.options) { hasAnim = true; break }
    }
    if (!hasAnim) return constants
    const out = { ...constants }
    const siblings = new Map()
    for (const [key, v] of Object.entries(constants)) {
      if (!v || typeof v !== 'object' || !v.animation || !v.animation.options) continue
      const sk = cacheKey + '|anim|' + key
      let rec = constAnimCache.get(sk)
      if (!rec) {
        const ctrl = createAnimation(v.animation)
        const raw = v.value !== undefined ? v.value : 0
        ctrl.baseNumeric = Array.isArray(raw) ? raw.slice() : raw
        rec = { ctrl, prevTime: time }
        constAnimCache.set(sk, rec)
        if (v.animation && typeof v.animation === 'object') constAnimByDef.set(v.animation, ctrl)
      }
      siblings.set(key, rec.ctrl)
    }
    if (!constAnimLinkedCache.has(cacheKey)) {
      constAnimLinkedCache.add(cacheKey)
      linkAnimations(siblings, (msg) => deps.diag(`${cacheKey}: ${msg}`))
    }
    for (const [key, v] of Object.entries(constants)) {
      if (!v || typeof v !== 'object' || !v.animation || !v.animation.options) continue
      const sk = cacheKey + '|anim|' + key
      const rec = constAnimCache.get(sk)
      const dt = time - rec.prevTime
      rec.prevTime = time
      if (rec.ctrl.playing) rec.ctrl.advance(Math.max(0, dt))
      if (constAnimEventQueue) {
        const evs = rec.ctrl.takeEvents()
        if (evs.length) constAnimEventQueue.push({ layer, events: evs })
      } else {
        rec.ctrl.takeEvents()
      }
      out[key] = rec.ctrl.applyTo(rec.ctrl.baseNumeric)
    }
    return out
  }

  return {
    progCache,
    shaderSrcCache,
    resetShaderCaches() {
      for (const p of progCache.values()) {
        const prog = p && (p.prog || p)
        if (prog) {
          gl.deleteProgram(prog)
          glReg.release(prog)
        }
      }
      progCache.clear()
      includeCache.clear()
      shaderSrcCache.clear()
    },
    getEffectProgram,
    getPaintDefaultEntry,
    setConstantScriptRuntime,
    applyConstUserProperties(changed) {
      if (!changed) return
      for (const sb of constScriptCache.values()) {
        if (sb && typeof sb.applyUserProperties === 'function') {
          try { sb.applyUserProperties(changed) } catch { /* 单沙箱失败不拖垮热更 */ }
        }
      }
    },
    constantScriptStats() {
      return { ...constScriptDiag, cached: constScriptCache.size }
    },
    getConstantAnimation(def) {
      return def && constAnimByDef.get(def) ? constAnimByDef.get(def) : null
    },
    bindConstants,
    scriptedConstants,
    ensureConstAnimRecs,
    animatedConstants,
  }
}
