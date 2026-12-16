// FSR 3.1 自动启用门：同一场景先量原生 GPU 帧耗时，再量 FSR 候选。
//
// 只用于 scene-mount 的常规实时帧。导出、暂停后的补画、外部直接调用 renderer
// 的探针都不走这里；调用方不要在这些帧上调用 beginFrame。
//
// 调用契约（一个 begin 对应一个 end，使用 try/finally）：
//   const gate = budget.beginFrame(key)
//   ...按 gate.useFsr 选择是否走 FSR，画完并提交...
//   gate.end(actuallyUsedFsr === gate.useFsr)
// 传入 false 表示该帧没有按建议提交（FSR prepare/dispatch 回退、被截屏绕过等），
// 该帧不计入样本并从此锁回原生。必须在同一帧、任何 render 异常之后也调用 end；
// 未配对的 end 会让本门保守地锁定原生。不启动 rAF、不阻塞 GPU、不改变 GL 状态。

/** 默认参数。纯数值，调用方可只传 opts 覆盖其中一部分。 */
export const FSR31_BUDGET_DEFAULTS = Object.freeze({
  /** 各阶段前丢弃的暖帧数（着色器/JIT/缓存冷启动不计） */
  warmupFrames: 2,
  /** 各阶段保留的样本数：用中位数，抗单帧抖动 */
  sampleFrames: 5,
  /** 原生中位数低于此值就不试 FSR：低负载无需超分，也避免试跑帧明显变慢 */
  minNativeMs: 4,
  /** FSR 中位数至少要省的原生耗时比例（同时要过 minSavingMs） */
  minSavingRatio: 0.1,
  /** 噪声地板：省下的绝对毫秒必须达到此值 */
  minSavingMs: 0.5,
  /** 一次异步 timer query 等结果的最长墙钟时间 */
  queryTimeoutMs: 1500,
  /** 一次异步 timer query 等结果的最多 beginFrame 次数（防无 rAF 也防永不完成） */
  maxQueryWaitFrames: 30,
})

/** 就绪时读 QUERY_RESULT，单位纳秒→ms。无效值返回 null（调用方保守关掉）。 */
export function medianMs(values) {
  if (!Array.isArray(values) || values.length === 0) return NaN
  const sorted = values.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b)
  if (!sorted.length) return NaN
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * 纯阈值判定。同时过相对收益（至少 minSavingRatio）和绝对收益（至少
 * minSavingMs）才启用：少量样本的计时噪声不会把 0.1ms 的差当收益；同值附近
 * 不启用，防止在门槛边上反复切换。测试可直接调用，不需要 WebGL。
 */
export function evaluateFsr31Budget(nativeMedianMs, fsrMedianMs, opts = {}) {
  const cfg = { ...FSR31_BUDGET_DEFAULTS, ...opts }
  if (!(Number.isFinite(nativeMedianMs) && nativeMedianMs > 0 && Number.isFinite(fsrMedianMs) && fsrMedianMs > 0)) {
    return { enabled: false, savingMs: 0, savingRatio: 0, reason: 'GPU 帧计时数据无效' }
  }
  if (nativeMedianMs < cfg.minNativeMs) {
    return {
      enabled: false,
      savingMs: 0,
      savingRatio: 0,
      reason: `原生帧耗时 ${nativeMedianMs.toFixed(2)}ms 低于 ${cfg.minNativeMs}ms 低负载线，无需自动超分`,
    }
  }
  const savingMs = nativeMedianMs - fsrMedianMs
  const savingRatio = savingMs / nativeMedianMs
  if (savingMs >= cfg.minSavingMs && savingRatio >= cfg.minSavingRatio) {
    return {
      enabled: true,
      savingMs,
      savingRatio,
      reason: `FSR ${fsrMedianMs.toFixed(2)}ms 对原生 ${nativeMedianMs.toFixed(2)}ms，省 ${savingMs.toFixed(2)}ms（${(savingRatio * 100).toFixed(0)}%）`,
    }
  }
  return {
    enabled: false,
    savingMs,
    savingRatio,
    reason: `FSR ${fsrMedianMs.toFixed(2)}ms 对原生 ${nativeMedianMs.toFixed(2)}ms 无足够收益（要求省 ≥${(cfg.minSavingRatio * 100).toFixed(0)}% 且 ≥${cfg.minSavingMs}ms）`,
  }
}

function optionsOf(input) {
  const out = { ...FSR31_BUDGET_DEFAULTS }
  if (!input || typeof input !== 'object') return out
  for (const k of Object.keys(out)) {
    if (Number.isFinite(input[k]) && input[k] > 0) out[k] = input[k]
  }
  out.sampleFrames = Math.max(1, Math.round(out.sampleFrames))
  out.warmupFrames = Math.max(0, Math.round(out.warmupFrames))
  out.maxQueryWaitFrames = Math.max(1, Math.round(out.maxQueryWaitFrames))
  return out
}

/**
 * @param {WebGL2RenderingContext} gl
 * @param {Partial<typeof FSR31_BUDGET_DEFAULTS>} [options]
 */
export function createFsr31Budget(gl, options) {
  const cfg = optionsOf(options)
  let ext = null
  let extChecked = false
  let extDeniedReason = ''
  let activeKey = null
  let stage = 'idle'
  let stageFrames = 0
  let samples = { native: [], fsr: [] }
  let pending = []
  let active = null
  let seq = 0
  let disposed = false
  let lockedUse = false
  let lockedReason = ''
  let nativeMedianMs = NaN
  let fsrMedianMs = NaN
  let frameSerial = 0

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  const isDone = () => stage === 'done-on' || stage === 'done-off'
  const copyReason = () => (stage === 'done-off' ? lockedReason : undefined)

  function deleteQuietly(q) {
    if (!q) return
    try { gl.deleteQuery(q) } catch { /* 上下文丢失：已无 GL 对象可删 */ }
  }

  function clearPending() {
    for (const rec of pending) deleteQuietly(rec.q)
    pending = []
    if (active && !active.ended && active.q) {
      // 活跃查询必须先 endQuery 才能 deleteQuery（WebGL 不允许删活跃 query）。
      try { gl.endQuery(ext.TIME_ELAPSED_EXT) } catch { /* 上下文丢失或未进查询态 */ }
      deleteQuietly(active.q)
    }
    active = null
  }

  function lock(use, reason) {
    stage = use ? 'done-on' : 'done-off'
    lockedUse = !!use
    lockedReason = reason || ''
    clearPending()
  }

  function lockOff(reason) {
    lock(false, reason)
  }

  function resetInternal(nextKey = null) {
    clearPending()
    activeKey = nextKey
    stage = 'native-warm'
    stageFrames = 0
    samples = { native: [], fsr: [] }
    seq++
    lockedUse = false
    lockedReason = ''
    nativeMedianMs = NaN
    fsrMedianMs = NaN
    frameSerial = 0
  }

  function ensureExtension() {
    if (extChecked) return !!ext
    extChecked = true
    try {
      if (typeof gl.isContextLost === 'function' && gl.isContextLost()) {
        extDeniedReason = 'WebGL 上下文丢失，未启用自动超分'
        return false
      }
      ext = gl.getExtension('EXT_disjoint_timer_query_webgl2')
      if (!ext) extDeniedReason = '没有 EXT_disjoint_timer_query_webgl2，无法实测 GPU 帧耗时，保持原生渲染'
      return !!ext
    } catch (error) {
      ext = null
      extDeniedReason = `GPU 计时扩展初始化失败：${String((error && error.message) || error)}`
      return false
    }
  }

  function poll() {
    if (!ext || pending.length === 0) return
    let disjoint = false
    try { disjoint = !!gl.getParameter(ext.GPU_DISJOINT_EXT) } catch (error) {
      lockOff(`读取 GPU 计时状态失败：${String((error && error.message) || error)}`)
      return
    }
    if (disjoint) {
      // 计时被其它 GPU 工作打断/上下文事件影响，结果不可信，本轮不再试。
      lockOff('GPU_DISJOINT_EXT 置位，计时不可信，保持原生渲染')
      return
    }
    const list = pending
    pending = []
    const keep = []
    for (const rec of list) {
      rec.waitFrames++
      let available = false
      let raw = 0
      try {
        // WebGL2 queries are core objects: the result enums live on gl, not on
        // the extension object (only TIME_ELAPSED_EXT / GPU_DISJOINT_EXT do).
        available = !!gl.getQueryParameter(rec.q, gl.QUERY_RESULT_AVAILABLE)
        if (available) raw = gl.getQueryParameter(rec.q, gl.QUERY_RESULT)
      } catch (error) {
        for (const other of list) deleteQuietly(other.q)
        lockOff(`读取 GPU 计时结果失败：${String((error && error.message) || error)}`)
        return
      }
      if (available) {
        deleteQuietly(rec.q)
        rec.q = null
        const ms = Number(raw) / 1e6
        if (!Number.isFinite(ms) || ms <= 0) {
          lockOff('GPU 计时返回无效值，保持原生渲染')
          return
        }
        samples[rec.phase].push(ms)
      } else if (rec.waitFrames > cfg.maxQueryWaitFrames || now() - rec.startedAt > cfg.queryTimeoutMs) {
        deleteQuietly(rec.q)
        rec.q = null
        for (const other of list) deleteQuietly(other.q)
        lockOff('等待 GPU 计时结果超时，保持原生渲染')
        return
      } else {
        keep.push(rec)
      }
    }
    pending = pending.concat(keep)
  }

  function startQuery(phase) {
    let q = null
    try {
      q = gl.createQuery()
      if (!q) throw new Error('createQuery 返回空')
      gl.beginQuery(ext.TIME_ELAPSED_EXT, q)
    } catch (error) {
      if (q) deleteQuietly(q)
      lockOff(`启动 GPU 计时查询失败：${String((error && error.message) || error)}`)
      return null
    }
    active = { seq: ++seq, ended: false, q, phase, startedAt: now() }
    return active
  }

  function endActive(valid) {
    const a = active
    if (!a || a.ended) return
    a.ended = true
    try { gl.endQuery(ext.TIME_ELAPSED_EXT) } catch (error) { lockOff(`结束 GPU 计时查询失败：${String((error && error.message) || error)}`); return }
    if (valid !== true) {
      lockOff('试跑帧没有按建议路线提交，放弃自动超分')
      return
    }
    pending.push({ q: a.q, phase: a.phase, startedAt: a.startedAt, waitFrames: 0 })
    active = null
  }

  function makeFrame(useFsr, trial) {
    const token = active?.seq ?? 0
    const frame = {
      useFsr,
      trial,
      reason: copyReason(),
      end: (valid = true) => {
        if (disposed || token === 0 || (active && active.seq !== token)) return
        endActive(valid)
      },
    }
    if (trial) frame.phase = stage
    return frame
  }

  function lockedFrame() {
    return { useFsr: lockedUse, trial: false, reason: lockedReason || undefined, end: () => {} }
  }

  function beginFrame(nextKey) {
    if (disposed) return { useFsr: false, trial: false, reason: 'FSR 自动门已销毁', end: () => {} }
    if (nextKey !== activeKey) resetInternal(nextKey)
    if (isDone()) return lockedFrame()
    if (active && !active.ended) {
      // 上一帧 begin 后没有 end（调用方异常）：该查询不计，绝不因为缺样本卡死。
      try { gl.endQuery(ext.TIME_ELAPSED_EXT) } catch { /* 忽略 */ }
      deleteQuietly(active.q)
      active = null
      lockOff('上一帧没有结束 GPU 计时，保持原生渲染')
      return lockedFrame()
    }
    if (!ensureExtension()) {
      lockOff(extDeniedReason)
      return lockedFrame()
    }
    try { if (typeof gl.isContextLost === 'function' && gl.isContextLost()) { lockOff('WebGL 上下文丢失，未启用自动超分'); return lockedFrame() } } catch { /* ignore */ }
    poll()
    if (isDone()) return lockedFrame()
    frameSerial++

    for (let loop = 0; loop < 8; loop++) {
      if (stage === 'native-warm') {
        if (stageFrames >= cfg.warmupFrames) { stage = 'native-sample'; stageFrames = 0; continue }
        stageFrames++
        return makeFrame(false, true)
      }
      if (stage === 'native-sample') {
        if (stageFrames >= cfg.sampleFrames) { stage = 'native-result'; continue }
        if (!startQuery('native')) return lockedFrame()
        stageFrames++
        return makeFrame(false, true)
      }
      if (stage === 'native-result') {
        if (samples.native.length < cfg.sampleFrames) {
          if (pending.length === 0) { lockOff('没有可用的原生 GPU 计时样本，保持原生渲染'); return lockedFrame() }
          return makeFrame(false, true)
        }
        nativeMedianMs = medianMs(samples.native.slice(0, cfg.sampleFrames))
        if (!Number.isFinite(nativeMedianMs)) { lockOff('原生 GPU 计时无效，保持原生渲染'); return lockedFrame() }
        if (nativeMedianMs < cfg.minNativeMs) {
          lockOff(`原生帧耗时 ${nativeMedianMs.toFixed(2)}ms 低于 ${cfg.minNativeMs}ms 低负载线，无需自动超分`)
          return lockedFrame()
        }
        stage = 'fsr-warm'; stageFrames = 0
        continue
      }
      if (stage === 'fsr-warm') {
        if (stageFrames >= cfg.warmupFrames) { stage = 'fsr-sample'; stageFrames = 0; continue }
        stageFrames++
        return makeFrame(true, true)
      }
      if (stage === 'fsr-sample') {
        if (stageFrames >= cfg.sampleFrames) { stage = 'fsr-result'; continue }
        if (!startQuery('fsr')) return lockedFrame()
        stageFrames++
        return makeFrame(true, true)
      }
      if (stage === 'fsr-result') {
        if (samples.fsr.length < cfg.sampleFrames) {
          if (pending.length === 0) { lockOff('没有可用的 FSR GPU 计时样本，保持原生渲染'); return lockedFrame() }
          return makeFrame(true, true)
        }
        fsrMedianMs = medianMs(samples.fsr.slice(0, cfg.sampleFrames))
        const verdict = evaluateFsr31Budget(nativeMedianMs, fsrMedianMs, cfg)
        lock(verdict.enabled, verdict.reason)
        return lockedFrame()
      }
      // 不应到达；永不在此循环等待。
      lockOff('自动超分门状态无效，保持原生渲染')
      return lockedFrame()
    }
    lockOff('自动超分门状态未推进，保持原生渲染')
    return lockedFrame()
  }

  function reset() {
    if (disposed) return
    clearPending()
    seq++
    activeKey = null
    stage = 'idle'
    stageFrames = 0
    samples = { native: [], fsr: [] }
    pending = []
    active = null
    lockedUse = false
    lockedReason = ''
    nativeMedianMs = NaN
    fsrMedianMs = NaN
    frameSerial = 0
  }

  function dispose() {
    if (disposed) return
    clearPending()
    disposed = true
    stage = 'done-off'
    lockedUse = false
    lockedReason = 'FSR 自动门已销毁'
  }

  function getState() {
    return {
      phase: stage,
      useFsr: isDone() ? lockedUse : stage.startsWith('fsr-'),
      trial: !isDone() && stage !== 'idle',
      reason: lockedReason || undefined,
      nativeMedianMs: Number.isFinite(nativeMedianMs) ? nativeMedianMs : null,
      fsrMedianMs: Number.isFinite(fsrMedianMs) ? fsrMedianMs : null,
      nativeSamples: samples.native.slice(),
      fsrSamples: samples.fsr.slice(),
      pendingQueries: pending.length + (active && !active.ended ? 1 : 0),
      frames: frameSerial,
    }
  }

  function allows(key) {
    return activeKey === key && stage === 'done-on'
  }

  return { beginFrame, reset, dispose, getState, allows }
}
