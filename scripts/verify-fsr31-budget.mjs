#!/usr/bin/env node
// FSR 3.1 自动启用门的纯规则与异步查询状态机校验（不需要 GPU）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createFsr31Budget, evaluateFsr31Budget, medianMs, FSR31_BUDGET_DEFAULTS,
} from '../renderer/vendor/we-scene/render/fsr31-budget.js'

let passed = 0
const check = (value, message) => { assert.ok(value, message); passed++; console.log(`  ✓ ${message}`) }
const close = (a, b) => Math.abs(a - b) < 1e-9

console.log('FSR 3.1 自动门纯阈值')
check(medianMs([3, 1, 2]) === 2 && medianMs([4, 1, 3, 2]) === 2.5, 'medianMs 中位数（奇/偶）')
check(medianMs([]) !== medianMs([]), '空样本不是一个可比较数值（NaN）')
{
  const r = evaluateFsr31Budget(20, 16)
  check(r.enabled && close(r.savingMs, 4) && close(r.savingRatio, 0.2), '20→16ms 省 20% 且 4ms，超过双门槛')
  check(!evaluateFsr31Budget(20, 18.1).enabled, '只省 9.5% 未达 10% 门槛 → 不启用')
  check(evaluateFsr31Budget(20, 18).enabled, '正好省 10% → 启用')
  check(!evaluateFsr31Budget(4, 3.6).enabled, '比例过 10% 但绝对只省 0.4ms → 不启用')
  check(!evaluateFsr31Budget(3.9, 0.5).enabled, '原生低于 4ms 低负载线，再快也不自动启用')
  check(!evaluateFsr31Budget(20, 21).enabled && evaluateFsr31Budget(20, 21).savingMs < 0, 'FSR 更慢 → 不启用且报告负收益')
  check(!evaluateFsr31Budget(20, 20).enabled, '打平 → 不启用（无收益）')
  check(!evaluateFsr31Budget(NaN, 2).enabled && !evaluateFsr31Budget(20, -1).enabled, '无效计时 → 不启用')
}
check(FSR31_BUDGET_DEFAULTS.warmupFrames === 2 && FSR31_BUDGET_DEFAULTS.sampleFrames === 5 &&
  FSR31_BUDGET_DEFAULTS.minSavingRatio === 0.1 && FSR31_BUDGET_DEFAULTS.minSavingMs === 0.5,
  '默认阈值为暖2/样本5/省10%且≥0.5ms')

function fakeGl(times, { noExt = false, disjoint = false } = {}) {
  const state = { active: null, created: 0, begun: 0, ended: 0, deleted: 0, values: [...times], queries: [] }
  // WebGL2 的 QUERY_RESULT / QUERY_RESULT_AVAILABLE 是核心枚举，挂在 gl；
  // 扩展对象只有 TIME_ELAPSED_EXT / GPU_DISJOINT_EXT。
  const ext = { TIME_ELAPSED_EXT: 'elapsed', GPU_DISJOINT_EXT: 'disjoint' }
  const gl = {
    isContextLost: () => false,
    QUERY_RESULT_AVAILABLE: 'gl-available',
    QUERY_RESULT: 'gl-result',
    getExtension: (name) => (name === 'EXT_disjoint_timer_query_webgl2' && !noExt ? ext : null),
    createQuery: () => { const q = { id: ++state.created, value: state.values.shift(), available: false }; state.queries.push(q); return q },
    beginQuery: (_target, q) => { state.begun++; state.active = q },
    endQuery: () => { state.ended++; if (state.active) { state.active.available = true; state.active = null } },
    getQueryParameter: (q, p) => p === gl.QUERY_RESULT_AVAILABLE ? q.available : q.value * 1e6,
    getParameter: (p) => p === 'disjoint' ? state.disjoint : false,
    deleteQuery: (q) => { state.deleted++; if (q) q.deleted = true },
  }
  state.gl = gl
  state.setDisjoint = (v) => { state.disjoint = v }
  return state
}

function run(gate, key, frames, onFrame) {
  const log = []
  for (let i = 0; i < frames; i++) {
    const g = gate.beginFrame(key)
    log.push(g)
    onFrame?.(g, i)
    g.end(true)
  }
  return log
}

console.log('FSR 3.1 自动门：原生先测 → FSR 试跑 → 锁结论')
{
  const mock = fakeGl([20, 21, 19, 20, 20, 16, 16, 17, 15, 16])
  const gate = createFsr31Budget(mock.gl)
  let firstOn = -1
  for (let i = 0; i < 20; i++) {
    const g = gate.beginFrame('scene|quality|480x270|v1')
    if (g.useFsr && firstOn < 0) firstOn = i
    g.end(true)
  }
  check(firstOn === 7, '前 2 暖帧+native 5 样本共 7 帧全原生，第 8 个 begin 才进入 FSR 试跑')
  const s = gate.getState()
  check(s.phase === 'done-on' && s.useFsr === true && s.trial === false, '样本齐后锁定 FSR on，不再 trial')
  check(close(s.nativeMedianMs, 20) && close(s.fsrMedianMs, 16) && s.nativeSamples.length === 5 && s.fsrSamples.length === 5,
    '用中位数：原生 20ms / FSR 16ms；各 5 个有效样本')
  check(mock.created === 10 && mock.deleted === 10, '10 个 timer query 全部删除，无临时 GPU 对象遗留')
  const again = gate.beginFrame('scene|quality|480x270|v1')
  check(again.useFsr && !again.trial, '锁定后同 key 持续用 FSR，不来回切')
  again.end(true)
  check(mock.created === 10, '锁定后每帧只做 O(1) 判定，不再创建 query')
}
{
  const mock = fakeGl([20, 21, 19, 20, 20, 25, 24, 26, 25, 25])
  const gate = createFsr31Budget(mock.gl)
  const log = run(gate, 'k', 20)
  check(log.some((f) => f.useFsr) && gate.getState().phase === 'done-off' && !gate.getState().useFsr,
    'FSR 更慢：试跑后锁回 off')
  check(gate.getState().reason.includes('无足够收益'), '锁 off 给出可读阈值原因')
  check(gate.beginFrame('k').useFsr === false && gate.getState().phase === 'done-off', '锁定后不重新试跑')
}
{
  const mock = fakeGl([1, 1.2, 1.1, 1.3, 1])
  const gate = createFsr31Budget(mock.gl)
  const log = run(gate, 'light', 20)
  check(!log.some((f) => f.useFsr) && gate.getState().phase === 'done-off', '原生 <4ms 低负载：不试 FSR 直接锁 off')
  check(gate.getState().reason.includes('低负载线'), '低负载原因写明')
  check(mock.created === 5, '低负载只花 5 个 native 采样，不做 FSR 试跑')
}
{
  const mock = fakeGl([], { noExt: true })
  const gate = createFsr31Budget(mock.gl)
  const g = gate.beginFrame('x')
  check(!g.useFsr && !g.trial && g.reason.includes('EXT_disjoint_timer_query_webgl2'), '无计时扩展：保守不启用并说明')
  g.end(true)
  check(mock.begun === 0 && gate.getState().phase === 'done-off', '无扩展不创建 query')
}
{
  const mock = fakeGl([20, 21, 19, 20, 20])
  const gate = createFsr31Budget(mock.gl)
  run(gate, 'd', 5)
  mock.setDisjoint(true)
  const g = gate.beginFrame('d')
  check(!g.useFsr && gate.getState().phase === 'done-off' && gate.getState().reason.includes('GPU_DISJOINT_EXT'), 'disjoint 置位：废弃计时并保守锁 off')
  check(mock.deleted === mock.created && gate.getState().pendingQueries === 0, 'disjoint 后未消费 query 也全部删除')
}
{
  const mock = fakeGl([20, 21, 19, 20, 20])
  mock.gl.getQueryParameter = (q, p) => p === 'available' ? false : q.value * 1e6
  const gate = createFsr31Budget(mock.gl, { maxQueryWaitFrames: 2, queryTimeoutMs: 1e9 })
  run(gate, 't', 4)
  let g = gate.beginFrame('t'); g.end(true) // 4th sample still? Drive to pending and wait
  // 从头用显式循环更清楚：此前的 4 次 run 已到样本期第4帧。重复 begin 仅看是否最终锁。
  let seenOff = false
  for (let i = 0; i < 12 && !seenOff; i++) {
    g = gate.beginFrame('t'); g.end(true); seenOff = gate.getState().phase === 'done-off'
  }
  check(seenOff && gate.getState().reason.includes('超时'), 'query 永不返回：最多等 2 次 begin 后超时锁 off，不无限等')
}
{
  const mock = fakeGl([20, 21])
  const gate = createFsr31Budget(mock.gl)
  run(gate, 'e', 3) // warm 2 + first sample begin 在第3次，之后 end(true) 推 pending
  const g = gate.beginFrame('e') // poll consumes first; 下一 sample
  g.end(false)
  check(gate.getState().phase === 'done-off' && gate.getState().reason.includes('没有按建议路线'), 'end(false)：本帧不算样本并锁 off')
}
{
  const mock = fakeGl([20, 21])
  const gate = createFsr31Budget(mock.gl)
  run(gate, 'm', 3) // warm2 + sample begin: returned frame.end(true) consumed -> pending
  const g = gate.beginFrame('m') // begins sample #2
  // 故意不调用 g.end
  const lost = gate.beginFrame('m')
  check(lost.useFsr === false && gate.getState().phase === 'done-off', '漏 end：下一 begin 保守锁 off，不死等')
}
{
  const once = [20, 21, 19, 20, 20, 16, 16, 17, 15, 16]
  const mock = fakeGl([...once, ...once])
  const gate = createFsr31Budget(mock.gl)
  run(gate, 'r', 20)
  check(gate.getState().phase === 'done-on', '准备 reset 的 gate 已 on')
  gate.reset()
  check(gate.getState().phase === 'idle', 'reset 清状态')
  const log = run(gate, 'r2', 20)
  check(log[0].trial && !log[0].useFsr && gate.getState().phase === 'done-on', 'reset/key 改变后允许重新量，不继承旧结论')
}
{
  const mock = fakeGl([20, 21, 19, 20, 20])
  const gate = createFsr31Budget(mock.gl)
  gate.beginFrame('a').end(true) // warm 1
  gate.beginFrame('a').end(true) // warm 2
  const activeFrame = gate.beginFrame('a') // starts first native timer, deliberately not ended
  assert.ok(activeFrame)
  const endedBefore = mock.ended
  gate.reset()
  check(mock.ended === endedBefore + 1 && mock.deleted === 1, 'reset 时有活跃 timer query：先 endQuery 再 deleteQuery')
  check(gate.getState().pendingQueries === 0, 'reset 后没有遗留计时对象')
}
{
  const mock = fakeGl([20, 21, 19, 20, 20])
  const gate = createFsr31Budget(mock.gl)
  gate.beginFrame('a').end(true)
  gate.beginFrame('a').end(true)
  gate.beginFrame('a')
  gate.dispose()
  check(mock.ended === 1 && mock.deleted === 1 && gate.getState().pendingQueries === 0, 'dispose 活跃查询也先 endQuery 再删')
  const after = gate.beginFrame('a')
  check(after.useFsr === false && after.trial === false, 'dispose 后 beginFrame 返回安全原生决策')
}
{
  const mock = fakeGl([20, 21, 19, 20, 20])
  const gate = createFsr31Budget(mock.gl)
  gate.beginFrame('x').end(true)
  gate.beginFrame('x').end(true)
  gate.beginFrame('x').end(true) // query pending
  mock.gl.getQueryParameter = () => { throw new Error('抛错探针') }
  const g = gate.beginFrame('x')
  check(!g.useFsr && gate.getState().phase === 'done-off' && gate.getState().reason.includes('读取 GPU 计时结果失败'), '读 query 抛错：保守锁 off')
  check(mock.deleted === mock.created && gate.getState().pendingQueries === 0, '读 query 抛错分支不泄漏未消费的 timer query')
}

console.log('GpuTimer 与 FSR3.1 计时互斥 / 坏查询驱逐')
{
  const { build } = await import('esbuild')
  const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
  const gpuTimerPath = path.join(rootDir, 'renderer/src/gpu-timer.ts')
  const origTimerSrc = fs.readFileSync(gpuTimerPath, 'utf8')
  const loadGpuTimer = async (overrideSrc) => {
    const out = await build({
      entryPoints: [gpuTimerPath],
      bundle: false,
      write: false,
      format: 'esm',
      target: 'es2022',
      plugins: overrideSrc === undefined ? [] : [{
        name: 'override-gpu-timer',
        setup(b) {
          b.onLoad({ filter: /gpu-timer\.ts$/ }, () => ({ contents: overrideSrc, loader: 'ts' }))
        },
      }],
    })
    const code = out.outputFiles[0].text
    return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  }

  function fakeTimerGl({ returnNullOnce = false, stuck = false } = {}) {
    const state = { active: null, created: 0, begun: 0, ended: 0, deleted: 0, availCalls: 0, queries: [] }
    const ext = { TIME_ELAPSED_EXT: 0x88bf, GPU_DISJOINT_EXT: 0x8fbb }
    const gl = {
      CURRENT_QUERY: 0x8865,
      QUERY_RESULT_AVAILABLE: 0x8867,
      QUERY_RESULT: 0x8866,
      isContextLost: () => false,
      getExtension: (n) => (n === 'EXT_disjoint_timer_query_webgl2' ? ext : null),
      getQuery: (_target, pname) => (pname === 0x8865 ? state.active : null),
      createQuery: () => { const q = { id: ++state.created, ns: 8_420_000, available: false }; state.queries.push(q); return q },
      beginQuery: (_t, q) => { state.begun++; state.active = q },
      endQuery: () => { state.ended++; if (state.active) { state.active.available = !stuck; state.active = null } },
      getQueryParameter: (q, p) => {
        if (p === 0x8867) {
          state.availCalls++
          if (returnNullOnce && state.availCalls === 1) return null
          return q.available
        }
        return q.ns
      },
      getParameter: () => false,
      deleteQuery: () => { state.deleted++ },
    }
    return { gl, state }
  }

  const { createGpuTimer } = await loadGpuTimer()
  // 1) 另一个 TIME_ELAPSED_EXT 查询已在活跃（fsr31-budget 探测期）：不并发 beginQuery，也不抢 endQuery
  {
    const { gl, state } = fakeTimerGl()
    const timer = createGpuTimer(gl)
    const extQuery = { external: true }
    state.active = extQuery
    timer.beginFrame()
    timer.endFrame()
    check(state.begun === 0 && state.ended === 0 && state.active === extQuery,
      '已有外部 TIME_ELAPSED_EXT 活跃查询时 gpuTimer 让出且不抢 endQuery')
    state.active = null
    timer.beginFrame()
    timer.endFrame()
    check(state.begun === 1 && state.ended === 1 && timer.lastMs() === 8.42,
      '外部查询结束后 gpuTimer 正常恢复采样 (8.42ms)')
    timer.dispose()
  }

  // 2) getQueryParameter 返回 null（Chrome INVALID_OPERATION）：立即出队并 deleteQuery，不反复报错
  {
    const { gl, state } = fakeTimerGl({ returnNullOnce: true })
    const timer = createGpuTimer(gl)
    timer.beginFrame()
    timer.endFrame()
    const pollsBefore = state.availCalls
    const deletedBefore = state.deleted
    timer.beginFrame()
    timer.endFrame()
    check(deletedBefore === 1 && state.availCalls === pollsBefore + 1 && timer.lastMs() === 8.42,
      '可用性返回非布尔(null)时立即删除坏查询，后续帧不再卡死在同一无效句柄')
    timer.dispose()
  }

  // 3) 一直返回 false 的卡死查询：超过等待帧数上限后驱逐，后续帧可重新建查询（不被 inflight>=6 永久锁死）
  {
    const { gl, state } = fakeTimerGl({ stuck: true })
    const timer = createGpuTimer(gl)
    for (let i = 0; i < 36; i++) {
      timer.beginFrame()
      timer.endFrame()
    }
    check(state.deleted >= 1 && state.created > 6, '长期未就绪查询超过帧阈值后自动驱逐释放且恢复采样')
    timer.dispose()
  }

  // 4) loop.ts 协调接线：fsrGate?.trial 期间跳过 gpuTimer
  const loopSrc = fs.readFileSync(path.join(rootDir, 'renderer/src/scene/loop.ts'), 'utf8')
  check(/const sampleGpuFrame = !forced && !fsrGate\?\.trial/.test(loopSrc) &&
    /if \(sampleGpuFrame\) gpuTimer\.beginFrame\(\)/.test(loopSrc) &&
    (loopSrc.match(/if \(sampleGpuFrame\) \{?\s*gpuTimer\.endFrame\(\)/g) || []).length === 2,
    'loop.ts：fsrGate 试跑期(trial)跳过 gpuTimer，彻底避免同上下文双 beginQuery')

  // 5) 变异红测（内存编译，不落盘）：去掉 CURRENT_QUERY 检查或非布尔清理后，对应护栏断言必须失败
  const mutNoCurrent = origTimerSrc.replace(
    /const curBefore = readCurrentQuery\(\)[\s\S]*?if \(curBefore !== undefined && curBefore !== null\) return/,
    'const curBefore = null; if (curBefore !== null) return',
  )
  const mutNoBoolGuard = origTimerSrc.replace(
    /if \(typeof available !== "boolean"\)/,
    'if (false && typeof available !== "boolean")',
  )
  check(mutNoCurrent !== origTimerSrc && mutNoBoolGuard !== origTimerSrc, 'gpu-timer 变异注入命中目标锚点')
  const { createGpuTimer: mutTimer1 } = await loadGpuTimer(mutNoCurrent)
  const m1 = fakeTimerGl()
  m1.state.active = { external: true }
  mutTimer1(m1.gl).beginFrame()
  check(m1.state.begun > 0, '变异红测：去掉 CURRENT_QUERY 守卫后必触发重复 beginQuery 违规')

  const { createGpuTimer: mutTimer2 } = await loadGpuTimer(mutNoBoolGuard)
  const m2 = fakeTimerGl({ returnNullOnce: true })
  const mt2 = mutTimer2(m2.gl)
  mt2.beginFrame()
  mt2.endFrame()
  check(m2.state.deleted === 0, '变异红测：去掉非布尔返回值守卫后坏查询滞留队列无法回收')
}

if (process.argv.includes('--gpu')) {
  const { launchHeadless, instrument } = await import('./headless-gpu.mjs')
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
  const server = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><canvas id=c width=256 height=256></canvas>') }
    const file = path.join(root, decodeURIComponent(req.url))
    if (!file.startsWith(root) || !fs.existsSync(file)) return res.writeHead(404).end()
    res.writeHead(200, { 'content-type': 'text/javascript' }); fs.createReadStream(file).pipe(res)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const page = `(async()=>{try{
    const gl=document.getElementById('c').getContext('webgl2',{antialias:false,alpha:false});
    const ext=gl.getExtension('EXT_disjoint_timer_query_webgl2');
    if(!ext)return {ok:false,error:'no EXT_disjoint_timer_query_webgl2'};
    const mod=await import('/renderer/vendor/we-scene/render/fsr31-budget.js');
    const vs=gl.createShader(gl.VERTEX_SHADER);gl.shaderSource(vs,'#version 300 es\\nvoid main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(p*2.0-1.0,0.0,1.0);}');gl.compileShader(vs);
    const fssrc=n=>'#version 300 es\\nprecision highp float;uniform int uN;out vec4 o;void main(){float s=0.;vec2 p=gl_FragCoord.xy*0.013;for(int i=0;i<'+n+';i++){s+=sin(p.x+float(i)*p.y);}o=vec4(fract(s),fract(s*3.),0.1,1.);}';
    function mk(n){const fs=gl.createShader(gl.FRAGMENT_SHADER);gl.shaderSource(fs,fssrc(n));gl.compileShader(fs);if(!gl.getShaderParameter(fs,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(fs));const p=gl.createProgram();gl.attachShader(p,vs);gl.attachShader(p,fs);gl.linkProgram(p);if(!gl.getProgramParameter(p,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(p));return p;}
    const progs={light:mk(100),heavy:mk(24000)};gl.bindVertexArray(gl.createVertexArray());
    const out={ok:true,constants:{qra:gl.QUERY_RESULT_AVAILABLE,qr:gl.QUERY_RESULT,time:ext.TIME_ELAPSED_EXT,disjoint:ext.GPU_DISJOINT_EXT},runs:[]};
    async function run(name,opts,pick){const gate=opts?mod.createFsr31Budget(gl,opts):mod.createFsr31Budget(gl);let sts=[];for(let i=0;i<32;i++){const g=gate.beginFrame('gpu-'+name);gl.useProgram(pick(g.useFsr));gl.viewport(0,0,256,256);gl.drawArrays(gl.TRIANGLES,0,3);g.end(true);await new Promise(r=>setTimeout(r,20));sts.push([g.useFsr,g.trial,g.phase||'']);}const st=gate.getState();out.runs.push({name,state:st,used:sts.filter(a=>a[0]).length,firstUse:sts.findIndex(a=>a[0]),log:sts.slice(0,18)});gate.dispose();}
    await run('benefit',undefined,use=>use?progs.light:progs.heavy);
    await run('adverse',{minNativeMs:0.05,minSavingMs:0.05,minSavingRatio:0.05},use=>use?progs.heavy:progs.light);
    await run('lowload',undefined,use=>progs.light);
    return out;
  }catch(e){return {ok:false,error:String(e.stack||e)}}})()`
  let session
  try {
    for (let attempt = 0; attempt < 3 && !session; attempt++) {
      try { session = instrument(await launchHeadless({ url: `http://127.0.0.1:${server.address().port}/`, bin: process.env.WE_CHROME || '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', noSandbox: true, task: 'verify-fsr31-budget-gpu' })) }
      catch (error) { console.log(`  （GPU 启动重试：${String(error).split('\n')[0].slice(0, 120)}）`) }
    }
    if (!session) throw new Error('无法启动真 GPU 浏览器')
    console.log('  ', await session.probeRenderer())
    await session.evaluate(`window.__r=null;void (${page}).then(r=>window.__r=r,e=>window.__r={ok:false,error:String(e.stack||e)})`)
    let r
    for (let i = 0; i < 120 && !r; i++) { await new Promise((x) => setTimeout(x, 250)); r = await session.evaluate('window.__r') }
    check(r?.ok === true && r.constants.qra === 34919 && r.constants.qr === 34918, '真 GPU timer query：QUERY_RESULT_AVAILABLE/QUERY_RESULT 是 WebGL2 核心枚举')
    const benefit = r.runs.find((x) => x.name === 'benefit')
    const adverse = r.runs.find((x) => x.name === 'adverse')
    const low = r.runs.find((x) => x.name === 'lowload')
    check(benefit.state.phase === 'done-on' && benefit.state.useFsr && benefit.firstUse >= 7 && benefit.state.nativeSamples.length === 5,
      `真 GPU 高负载正例：原生 ${benefit.state.nativeMedianMs?.toFixed(2)}ms → FSR ${benefit.state.fsrMedianMs?.toFixed(2)}ms，锁 on，${benefit.firstUse} 帧前没走 FSR`)
    check(adverse.state.phase === 'done-off' && !adverse.state.useFsr && adverse.state.fsrMedianMs > adverse.state.nativeMedianMs,
      '真 GPU 反向负载：FSR 更慢，试跑后锁 off')
    check(low.state.phase === 'done-off' && low.used === 0 && low.state.nativeSamples.length === 5,
      '真 GPU 低负载：原生低于 4ms，不试 FSR 直接 off')
  } finally { await session?.close(); server.close() }
}

console.log(`verify-fsr31-budget: ${passed} checks passed`)
