#!/usr/bin/env node
/**
 * WE 音频可视化的离线校验（不依赖浏览器 / WebGL / 音频设备）。
 *
 * 覆盖四条链路：
 *   1. 模拟频谱流（render/audio.js）：确定性、取值域、静音段、节拍结构、降采样一致；
 *   2. audioResponse（pulse.vert CreateAudioResponse 的 CPU 镜像）逐公式复算；
 *   3. 文字脚本沙箱 engine.registerAudioBuffers（text.js）+ 视图填充联动；
 *   4. 粒子 audioprocessingmode 发射量门控（particles.js，合成模型不含库数据）；
 *   5. 真实壁纸 shader 转译冒烟：从本机库抽取 pulse / Simple_Audio_Bars，
 *      用 headers.ts 的公共头转译成 GLSL ES 3.0，做结构断言（音频 uniform 数组、
 *      ApplyBlending 内联、预处理残留、括号平衡）。
 *
 * 用法：node scripts/verify-audio.mjs   （退出码非 0 表示发现问题，可用于 CI）
 */
import fs from "node:fs";
import { join } from "node:path";

import { LIB, ROOT, imp, createChecker, readSceneSources } from "./lib/verify-kit.mjs";
const { createSimulatedAudio, audioResponse, fillAudioBuffers } = await imp(
  "renderer/vendor/we-scene/render/audio.js",
);
const { evalTextScript, evalObjectScript } = await imp("renderer/vendor/we-scene/render/text.js");
const { ParticleSystem } = await imp("renderer/vendor/we-scene/render/particles.js");
const { parsePkg, getEntry } = await imp("renderer/vendor/we-scene/pkg/container.js");
const { hlsl2glsl } = await imp("renderer/vendor/we-scene/render/hlsl2glsl.js");

const { check, errors } = createChecker();

// ---------- 1. 无真实音频源时的静默契约 ----------
// [we-scene patch] 模拟频谱流已移除（用户要求：没有真实音频时壁纸显示自带占位，
// 而不是合成一段假音乐让音条跳动）。本节断言新契约：恒定全零、silent=true、
// level=0，且对任意（含负）时间都有限。
{
  const sim = createSimulatedAudio(1);
  let maxAbs = 0;
  for (let i = 0; i < 60 * 60; i++) {
    const t = i / 60;
    const s = sim.update(t);
    for (const arr of [s.left64, s.right64, s.left32, s.right32, s.left16, s.right16, s.preL64, s.preR64]) {
      for (const v of arr) {
        check(Number.isFinite(v), `t=${t}: 频谱出现非有限值`);
        check(v === 0, `t=${t}: 无音频源时频谱必须为零（实得 ${v}）`);
        maxAbs = Math.max(maxAbs, Math.abs(v));
      }
    }
    check(s.level === 0, `t=${t}: 无音频源时 level 必须为 0（实得 ${s.level}）`);
    check(s.silent === true, `t=${t}: 无音频源时必须标记 silent`);
  }
  check(maxAbs === 0, `静默频谱应恒为零（最大幅值 ${maxAbs}）`);
  check(sim.bands === 64 || sim.bands === undefined, '频段基数应为 64');
}

  // 确定性：同 t 重复调用结果一致（暂停/回卷安全）
  const a = createSimulatedAudio(1).update(7.77);
  const b = createSimulatedAudio(1).update(7.77);
  for (let i = 0; i < 64; i++) {
    if (a.left64[i] !== b.left64[i]) {
      errors.push(`确定性破坏 @band ${i}: ${a.left64[i]} != ${b.left64[i]}`);
      break;
    }
  }

  // 降采样一致性：分组均值不改变频段均值
  const mean = (arr) => arr.reduce((s, v) => s + v, 0) / arr.length;
  const s2 = createSimulatedAudio(2).update(11.2);
  check(Math.abs(mean(s2.left64) - mean(s2.left32)) < 1e-6, "64→32 降采样均值漂移");
  check(Math.abs(mean(s2.left64) - mean(s2.left16)) < 1e-6, "64→16 降采样均值漂移");

  // [we-scene patch] 负时间必须全部有限：首帧 rAF 时间戳可以早于挂载时刻的
  // performance.now()（vsync 对齐），t=(now-start)/1000 ≈ -0.005。
  // `Math.floor(step) % 16` 得 -1 → patterns[i16<0] = undefined → 64 频段全 NaN
  // 灌进共享音频视图；3233141951 反光层的缩放脚本把 NaN 积分进 smoothValue
  // （作者脚本无自愈），整层永久塌成 scale=[0,0,1] 隐形。
  {
    const simNeg = createSimulatedAudio(3);
    for (const t of [-2, -1.2, -0.5, -0.05, -0.02, -0.005, -0.001, -1 / 60000]) {
      const s = simNeg.update(t);
      for (const arr of [s.left64, s.right64, s.left32, s.right32, s.left16, s.right16, s.preL64, s.preR64]) {
        for (const v of arr) check(Number.isFinite(v), `负时间 t=${t}: 频谱出现非有限值 ${v}`);
      }
      check(Number.isFinite(s.level), `负时间 t=${t}: level 非有限`);
    }
    // 接线断言：帧循环的场景时间必须钳非负（负 t 对一切下游无意义）
    const mountSrc = readSceneSources({ includeEditorControls: false });
    // 编辑器时钟（W1）把原式泛化成 sceneTimeAt：缺省参数下必须与
    // (now - start - pauseAccum) / 1000 等价，且整体钳非负。
    check(
      /const t = sceneTimeAt\(now, forced \? pausedTotal\(now\) : getPauseAccum\(\)\)/.test(mountSrc) &&
        /const sceneTimeAt = \(now: number, paused: number\) =>\s*Math\.max\(0, clockBase \+ \(\(now - clockAnchor - \(paused - clockPauseAtAnchor\)\) \/ 1000\) \* clockScale\)/.test(mountSrc) &&
        /let clockBase =[^;]+;\s*let clockAnchor = start;\s*let clockPauseAtAnchor = 0;\s*let clockScale = 1;/.test(mountSrc),
      "帧循环的场景时间必须钳非负（首帧 rAF 时间戳可早于挂载时刻），缺省时钟参数须与原式等价",
    );
  }

// ---------- 1b. 真实音频量级标定（audio-calibrate.ts）----------
// 宿主真实频谱典型量级 0.1~0.3，而作者按「强段均值 0.5~0.8」设计阈值；标定器
// 用滚动峰值把真实音频抬到该量级（用户实测：不标定时真实音谱反馈明显弱于内置）。
{
  const { build } = await import("esbuild")
  const { pathToFileURL } = await import("node:url")
  const calOut = await build({
    entryPoints: [join(ROOT, "renderer/src/audio-calibrate.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  })
  const calTmp = join(ROOT, "scripts", `.tmp-calib-${process.pid}.mjs`)
  fs.writeFileSync(calTmp, calOut.outputFiles[0].text)
  let calMod = {}
  try {
    calMod = await import(pathToFileURL(calTmp).href)
  } finally {
    fs.unlinkSync(calTmp)
  }
  const { createSpectrumCalibrator, createSpectrumSmoother, fillCollapsedSubBass } = calMod
  check(typeof createSpectrumCalibrator === "function" && typeof createSpectrumSmoother === "function" && typeof fillCollapsedSubBass === "function", "audio-calibrate 导出齐全")
  {
    const mk = (peak) => {
      const l = new Float32Array(64)
      const r = new Float32Array(64)
      for (let i = 0; i < 64; i++) { l[i] = peak * (1 - i / 128); r[i] = peak * (1 - i / 128) * 0.98 }
      return { l, r }
    }
    // (a) 弱素材（峰 0.15）应被抬到作者量级
    {
      const c = createSpectrumCalibrator()
      let peak = 0
      for (let f = 0; f < 90; f++) { // 1.5s @60fps
        const { l, r } = mk(0.15)
        const g = c.gainFor(l, r, 64, 1 / 60)
        for (let i = 0; i < 64; i++) peak = Math.max(peak, Math.min(1, l[i] * g))
      }
      check(peak > 0.5 && peak <= 1, `弱素材（峰 0.15）标定后峰值应落入作者量级 0.5~1（实得 ${peak.toFixed(3)}）`)
    }
    // (b) 响亮素材（峰 0.95）不得被额外放大到削波
    {
      const c = createSpectrumCalibrator()
      let peak = 0
      for (let f = 0; f < 90; f++) {
        const { l, r } = mk(0.95)
        const g = c.gainFor(l, r, 64, 1 / 60)
        for (let i = 0; i < 64; i++) peak = Math.max(peak, Math.min(1, l[i] * g))
      }
      check(peak <= 1.0001 && c.currentGain() <= 1.05, `响亮素材不应被放大（增益 ${c.currentGain().toFixed(2)}，峰 ${peak.toFixed(3)}）`)
    }
    // (c) 静音不放大：全零输入下输出仍为零
    {
      const c = createSpectrumCalibrator()
      const z = new Float32Array(64)
      let maxOut = 0
      for (let f = 0; f < 120; f++) {
        const g = c.gainFor(z, z, 64, 1 / 60)
        for (let i = 0; i < 64; i++) maxOut = Math.max(maxOut, z[i] * g)
      }
      check(maxOut === 0, `静音输入必须输出零（实得 ${maxOut}）`)
    }
    // (d) 确定性：同一串输入两次运行得到同一串增益
    {
      const run = () => {
        const c = createSpectrumCalibrator()
        const out = []
        for (let f = 0; f < 60; f++) {
          const { l, r } = mk(f < 30 ? 0.2 : 0.6)
          out.push(c.gainFor(l, r, 64, 1 / 60))
        }
        return out
      }
      const a = run()
      const b = run()
      check(a.every((v, i) => v === b[i]), "标定器必须确定性（同输入同增益）")
    }
    // (e) 时域包络平滑：抑制 20Hz 量化 `0 <-> 1/255` 频闪，且静音最终归零
    if (createSpectrumSmoother) {
      const sm = createSpectrumSmoother()
      const dl = new Float32Array(64)
      const dr = new Float32Array(64)
      const pulseL = new Float32Array(64)
      const zeroL = new Float32Array(64)
      pulseL[0] = 2 / 255
      sm.smooth(pulseL, pulseL, dl, dr, 64, 1 / 60, 1)
      const firstHit = dl[0]
      sm.smooth(zeroL, zeroL, dl, dr, 64, 1 / 60, 1)
      const after1Drop = dl[0]
      sm.smooth(zeroL, zeroL, dl, dr, 64, 1 / 60, 1)
      const after2Drop = dl[0]
      check(
        firstHit > 0.002 && after1Drop > 0.001 && after2Drop > 0.0005 && after1Drop < firstHit && after2Drop < after1Drop,
        `20Hz 单帧阶跃掉零时包络应连续衰减（防止 #547 黑/白频闪），实得 [${firstHit.toFixed(5)}, ${after1Drop.toFixed(5)}, ${after2Drop.toFixed(5)}]`,
      )
      for (let f = 0; f < 180; f++) sm.smooth(zeroL, zeroL, dl, dr, 64, 1 / 60, 1)
      check(dl[0] === 0 && dr[0] === 0, `持续静音后包络必须归零（实得 ${dl[0]}）`)
    }
    // (f) 16 kHz FFT 低频塌陷补齐：只从 47-63Hz（4..5）向塌陷的 31Hz 槽（0..3）补齐且幂等，1kHz 不泄漏、48kHz 不动
    if (fillCollapsedSubBass) {
      const bass16k = new Array(64).fill(0)
      bass16k[4] = 80
      bass16k[5] = 60
      fillCollapsedSubBass(bass16k, 16_000)
      const once0 = bass16k[0]
      fillCollapsedSubBass(bass16k, 16_000)
      check(once0 >= 55 && bass16k[0] === once0 && bass16k[3] >= bass16k[0], `16kHz 塌陷槽应从 audible 低音补齐且幂等（[0]=${bass16k[0]}, [3]=${bass16k[3]}）`)
      const tone1k = new Array(64).fill(0)
      tone1k[26] = 200
      fillCollapsedSubBass(tone1k, 16_000)
      check(tone1k[0] === 0 && tone1k[3] === 0, "1kHz 中高频单音不得向低音第 0..3 段泄漏")
      const hi48k = new Array(64).fill(0)
      hi48k[4] = 80
      fillCollapsedSubBass(hi48k, 48_000)
      check(hi48k[0] === 0, "48kHz 采样率不改写第 0 段")
    }
  }
}

// ---------- 2. audioResponse：与 pulse.vert CreateAudioResponse 逐公式对照 ----------
{
  const bands = { left: new Float32Array(16), right: new Float32Array(16) };
  for (let i = 0; i < 16; i++) {
    bands.left[i] = i / 32; // 0, 1/32, ..., 15/32
    bands.right[i] = 1 - i / 32;
  }
  // mode=3：[min,max] 平均 → smoothstep(bounds) → pow(power) × amount
  const v = audioResponse(bands, 3, 0, 7, [0.2, 0.6], 2, 1.5);
  let sum = 0;
  for (let i = 0; i <= 7; i++) sum += (bands.left[i] + bands.right[i]) * 0.5;
  let expect = sum / 8;
  {
    const k = Math.min(1, Math.max(0, (expect - 0.2) / (0.6 - 0.2)));
    expect = k * k * (3 - 2 * k);
    expect = Math.min(1, Math.max(0, Math.pow(expect, 2))) * 1.5;
  }
  check(Math.abs(v - expect) < 1e-9, `audioResponse 与 shader 公式不一致 ${v} != ${expect}`);
  check(audioResponse(bands, 0, 0, 15, [0, 1], 1, 1) === 0, "mode=0 应返回 0");
  const vl = audioResponse(bands, 1, 0, 0, [0, 1], 1, 1);
  const vr = audioResponse(bands, 2, 0, 0, [0, 1], 1, 1);
  check(Math.abs(vl - bands.left[0]) < 1e-9 && Math.abs(vr - bands.right[0]) < 1e-9, "mode=1/2 声道选错");
}

// ---------- 3. 文字脚本沙箱 registerAudioBuffers ----------
{
  const script = `
'use strict';
let audioBuffer = engine.registerAudioBuffers(16);
export function update(value) {
    return 'bass=' + Math.round(audioBuffer.average[0] * 100);
}
`;
  const views = new Map();
  const sb = evalTextScript(script, {}, { audioViews: views });
  check(sb !== null, "含 registerAudioBuffers 的脚本求值失败");
  if (sb) {
    check(views.has(16), "registerAudioBuffers(16) 未注册视图");
    // 未填充时全 0
    const r0 = sb.callUpdate("");
    check(r0 === "bass=0", `静音时脚本文本错误: ${r0}`);
    // 填充后读到最新值（n=16 视图 = 64 band 按 4 个一组求均值）
    const sim = createSimulatedAudio(3);
    const snap = sim.update(5.5);
    fillAudioBuffers(views, snap);
    const gmean = (arr, i) => (arr[i * 4] + arr[i * 4 + 1] + arr[i * 4 + 2] + arr[i * 4 + 3]) / 4;
    const expect = Math.round(((gmean(snap.left64, 0) + gmean(snap.right64, 0)) / 2) * 100);
    const r1 = sb.callUpdate(r0);
    check(r1 === `bass=${expect}`, `视图填充后脚本文本错误: ${r1} != bass=${expect}`);
    // 同 n 共享一份；任意 n（如 32/64）可注册；越界 n 收敛到 64
    const v16 = views.get(16);
    sb.engine.registerAudioBuffers(16);
    check(views.get(16) === v16, "同 n 未共享视图");
    sb.engine.registerAudioBuffers(64);
    check(views.has(64), "n=64 未注册");
    sb.engine.registerAudioBuffers(99);
    check(views.has(64), "n>64 未收敛到 64");
  }
  // 无宿主音频（缺 audioViews）：返回全零数组且不抛错（与 WE 静音一致）
  const sb2 = evalTextScript(script, {}, {});
  if (sb2) check(sb2.callUpdate("") === "bass=0", "无音频宿主下脚本文本应为 bass=0");
}

// ---------- 4. 粒子 audioprocessingmode ----------
{
  // 合成模型：音频驱动 rate 发射器 + 音频常驻场（无 rate），都带 "0.5 1" 门槛
  const mk = () => ({
    maxcount: 100,
    emitter: [
      { name: "sphererandom", rate: 40, audioprocessingmode: 3, audioprocessingbounds: "0.5 1", distancemin: 1, distancemax: 2 },
      { name: "sphererandom", audioprocessingmode: 3, audioprocessingbounds: "0.5 1", distancemin: 1, distancemax: 2 },
    ],
    initializer: [{ name: "lifetimerandom", min: 10, max: 10 }],
    operator: [],
    renderer: [{ name: "billboard" }],
  });
  const glStub = null; // 只跑模拟，不渲染（setTexture 前不会碰 GL）
  const live = (ps) => ps.pool.reduce((s, p) => s + (p.alive ? 1 : 0), 0);

  const silent = new ParticleSystem(glStub, mk(), null, {});
  for (let i = 0; i < 120; i++) silent.advance(1 / 60, null); // 无音频 = 静音
  check(live(silent) === 0, `静音时音频粒子应不发射，实发 ${live(silent)}`);

  const loud = new ParticleSystem(glStub, mk(), null, {});
  for (let i = 0; i < 120; i++) loud.advance(1 / 60, { level: 0.9 }); // 响度 0.9 过 "0.5 1" 门槛
  check(live(loud) > 30, `响度 0.9 时发射过少：${live(loud)}`);

  const soft = new ParticleSystem(glStub, mk(), null, {});
  for (let i = 0; i < 120; i++) soft.advance(1 / 60, { level: 0.45 }); // 低于 bounds 下限
  check(live(soft) === 0, `响度 0.45 未过门槛不应发射：${live(soft)}`);

  // 常驻场：目标池量 ∝ 响度（lifetime 10s；只跑到 5s，避开首批粒子 10s 同时死亡的低谷）
  const steady = new ParticleSystem(glStub, mk(), null, {});
  for (let i = 0; i < 300; i++) steady.advance(1 / 60, { level: 0.9 });
  const full = live(steady);
  check(full > 60, `音频常驻场池量过低：${full}`);
  const quiet = new ParticleSystem(glStub, mk(), null, {});
  for (let i = 0; i < 300; i++) quiet.advance(1 / 60, { level: 0 });
  check(live(quiet) === 0, "响度 0 常驻场应为空");
  void full;
}

// ---------- 4b. 发射器音频参数：mode/频段/bounds/exponent（3669623379 光束）----------
// 缺陷：emitter 的 audioprocessingmode/frequencystart/end 此前被解析但门控只用整体
// level（audioGate(bounds, level)），省略的 bounds 默认成 (0,1)，频段与 exponent 全丢。
// 3669623379 的 light_shafts_0 指定 mode=3、freq 1..15（剔除底鼓 band0）、省略 bounds
// 与 exponent，官方 ObjectParser.cpp 默认 bounds=(0.8,1.0)、exponent=2。旧实现里光束
// 被底鼓电平推着常发（实机 live 恒 4/40、~0.3/s），真实音乐（中高频驱动）反而错。
{
  const snap = (b) => ({
    level: 1,
    left16: new Float32Array(16).map((_, i) => (b(i) ? 0.95 : 0)),
    right16: new Float32Array(16).map((_, i) => (b(i) ? 0.95 : 0)),
  });
  const run = (emitter, audio, frames = 600) => {
    const model = {
      maxcount: 200,
      emitter: [emitter],
      initializer: [{ name: "lifetimerandom", min: 10, max: 10 }],
      operator: [],
      renderer: [{ name: "billboard" }],
    };
    const ps = new ParticleSystem(null, model, null, {});
    for (let i = 0; i < frames; i++) ps.advance(1 / 60, audio);
    return ps.pool.reduce((s, p) => s + (p.alive ? 1 : 0), 0);
  };
  const liveCount = (x) => x;

  // 3669 光束配置（来自真实 light_shafts_0.json）
  const beamEmitter = {
    name: "sphererandom", rate: 40,
    audioprocessingmode: 3, audioprocessingfrequencystart: 1, audioprocessingfrequencyend: 15,
    distancemin: 0, distancemax: 0,
  };
  const probe = new ParticleSystem(null, {
    maxcount: 1, emitter: [beamEmitter], initializer: [], operator: [], renderer: [{ name: "billboard" }],
  }, null, {});
  const ce = probe.emitters[0];
  check(ce.audioMode === 3, `光束 mode 应为 3，实得 ${ce.audioMode}`);
  check(ce.audioFreqStart === 1 && ce.audioFreqEnd === 15, `光束频段应为 1..15，实得 ${ce.audioFreqStart}..${ce.audioFreqEnd}`);
  check(ce.audioBounds[0] === 0.8 && ce.audioBounds[1] === 1.0,
    `省略 bounds 的 emitter 默认应为 (0.8,1)（官方 ObjectParser），实得 (${ce.audioBounds})`);
  check(ce.audioExponent === 2, `省略 exponent 的 emitter 默认应为 2（官方 ObjectParser），实得 ${ce.audioExponent}`);

  // 频段选择：只在 band0（底鼓）满幅、band1..15 全静时，门控必须为 0（旧实现会因 level 高而常发）
  check(liveCount(run(beamEmitter, snap((i) => i === 0))) === 0, "光束 freq=1..15：只有底鼓 band0 时不应发射");
  // band1..15 满幅时应大量发射
  check(liveCount(run(beamEmitter, snap((i) => i >= 1 && i <= 15))) > 100, "光束 band1..15 满幅时应大量发射");
  // 静音不发
  check(liveCount(run(beamEmitter, snap(() => false))) === 0, "光束全静时不应发射");

  // 作者显式窄频带（2857410102 starfield：freq 15..15）必须只看那一个 band
  const narrow = { name: "sphererandom", rate: 100, audioprocessingmode: 3,
    audioprocessingfrequencystart: 15, audioprocessingfrequencyend: 15,
    audioprocessingbounds: "0.01 0.01", audioprocessingexponent: 1 };
  check(run(narrow, snap((i) => i === 0)) === 0, "窄频带 freq=15：band0 满幅不应发射");
  check(run(narrow, snap((i) => i === 15)) > 100, "窄频带 freq=15：band15 满幅应发射");
}

// ---------- 5. 真实壁纸 shader 转译冒烟 ----------
// headers.ts 是 TS 文件，模板串里没有反引号/插值，用正则安全提取两份公共头。
{
  const headersSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/headers.ts"), "utf8");
  const extract = (name) => {
    const m = new RegExp("'" + name + "'\\s*:\\s*`([^`]*)`").exec(headersSrc);
    if (!m) throw new Error("headers.ts 缺少 " + name);
    return m[1];
  };
  const headers = {
    "common.h": extract("common.h"),
    "common_blending.h": extract("common_blending.h"),
  };
  const INCLUDE_RE = /^[ \t]*#include[ \t]+"([^"]+)"/gm;
  const expand = (src, pkgEntries, pkgData) =>
    src.replace(INCLUDE_RE, (all, name) => {
      if (headers[name]) return headers[name];
      const e = pkgEntries.find((x) => x.name === "shaders/" + name);
      if (e) return pkgData.slice(e.off, e.off + e.size).toString("utf8");
      return all; // 缺失保留，转译后会被结构检查抓出
    });

  const structCheck = (name, glsl, expectIn) => {
    check(!/^[ \t]*#(if|ifdef|ifndef|include|define)/m.test(glsl), `${name}: 预处理指令残留`);
    const open = (glsl.match(/{/g) || []).length;
    const close = (glsl.match(/}/g) || []).length;
    check(open === close && open > 0, `${name}: 花括号不平衡 ${open}/${close}`);
    check(!/\b\d+[fh]\b/.test(glsl), `${name}: f/h 后缀残留`);
    check(!/\buint\b/.test(glsl), `${name}: uint 残留`);
    // float % 非法（int % int 合法）：以「% 任一侧出现浮点字面量」为残留信号
    check(/(^|\s)[\w.)]+\s*%\s*\d+\.\d|\d+\.\d\s*%\s*[\w(]/.test(glsl) === false, `${name}: float % 残留`);
    for (const s of expectIn) check(glsl.includes(s), `${name}: 缺少 ${s}`);
  };

  // 5a. 内置 pulse（2885492021）：AUDIOPROCESSING=0 与 =3 两条路径
  const pulsePkgFile = join(LIB, "2885492021", "scene.pkg");
  if (fs.existsSync(pulsePkgFile)) {
    const buf = fs.readFileSync(pulsePkgFile);
    const pkg = parsePkg(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    const entrySlice = (name) => {
      const e = getEntry(pkg, name);
      return e ? Buffer.from(e) : null;
    };
    for (const stage of ["frag", "vert"]) {
      const src = entrySlice("shaders/effects/pulse." + stage);
      check(src !== null, `pkg 缺 pulse.${stage}`);
      if (!src) continue;
      const expanded = expand(src.toString("utf8"), pkg.entries, pkg.buf);
      const glslOn = hlsl2glsl(expanded, stage, { AUDIOPROCESSING: 3, PULSECOLOR: 1, PULSEALPHA: 0, MASK: 1 }, () => null);
      structCheck(`pulse.${stage}@audio=3`, glslOn, stage === "vert"
        ? ["uniform float g_AudioSpectrum16Left[16]", "CreateAudioResponse(g_AudioSpectrum16Left, g_AudioSpectrum16Right)", "smoothstep"]
        : ["ApplyBlending(9,", "v_AudioPulse"]);
      const glslOff = hlsl2glsl(expanded, stage, { AUDIOPROCESSING: 0, PULSECOLOR: 1, PULSEALPHA: 0, MASK: 1 }, () => null);
      structCheck(`pulse.${stage}@audio=0`, glslOff, stage === "vert"
        ? ["uniform mat4", "v_TexCoord = a_TexCoord.xyxy"]
        : ["sin(g_Time * g_PulseSpeed"]);
      // audio=3 时两个 stage 都含 v_AudioPulse（vert 写 / frag 读）；audio=0 时整块裁掉
      check(glslOn.includes("v_AudioPulse"), `audio=3: ${stage} 缺少 v_AudioPulse`);
      check(!glslOff.includes("v_AudioPulse"), "audio=0 时 varying 应被裁掉");
      check(!glslOff.includes("CreateAudioResponse"), "audio=0 时 CreateAudioResponse 应被裁掉");
    }
  }

  // 5b. workshop Simple_Audio_Bars（2370927443，本库音频条的公共源头）：
  // RESOLUTION 组合决定声明哪组 uniform 数组；直读频谱不经 CreateAudioResponse
  const barsPkgFile = join(LIB, "2370927443", "scene.pkg");
  if (fs.existsSync(barsPkgFile)) {
    const buf = fs.readFileSync(barsPkgFile);
    const pkg = parsePkg(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    const e = getEntry(pkg, "shaders/workshop/2084198056/effects/Simple_Audio_Bars.frag");
    check(e !== undefined, "pkg 缺 Simple_Audio_Bars.frag");
    if (e) {
      const src = Buffer.from(e).toString("utf8");
      for (const res of [16, 32, 64]) {
        const expanded = expand(src, pkg.entries, pkg.buf);
        const glsl = hlsl2glsl(expanded, "frag", { RESOLUTION: res, SHAPE: 0, TRANSPARENCY: 1, A_SMOOTH_CURVE: 0, ANTIALIAS: 0, CLIP_LOW: 0, CLIP_HIGH: 0, BLENDMODE: 0 }, () => null);
        structCheck(`bars.frag@res=${res}`, glsl, [
          `uniform float g_AudioSpectrum${res}Left[${res}]`,
          `g_AudioSpectrum${res}Left[int(barFreq1)]`,
          "ApplyBlending(0,",
        ]);
        check(!glsl.includes("g_AudioSpectrum64") || res === 64, `res=${res} 泄漏了 64 组数组`);
      }
    }
  }
}

// ---------- 6. 效果常量脚本：动态颜色 ----------
// [we-scene patch] constantshadervalues 里的 {script} 此前完全没实现，setConstant
// 只读 `.value`（scene.json 里的初始快照）。全库 194 个效果常量带 script、其中
// 63 个是颜色，WE 官方「颜色循环」模板靠 update() 每帧返回 WEColor.hsv2rgb(...)
// 改写颜色 —— 不跑脚本就是**整块固定色**，音频可视化的配色全部丢失。
// 这里直接扫全库的效果常量脚本，断言颜色类全部可求值且输出随时间变化。
{
  const ids = fs.existsSync(LIB) ? fs.readdirSync(LIB).filter((d) => fs.existsSync(join(LIB, d, "scene.pkg"))) : [];
  let colorTotal = 0;
  let colorOk = 0;
  const cycle = evalObjectScript("export function update(){return WEColor.hsv2rgb({x:engine.runtime/3,y:1,z:1});}", null, { userProperties: {} });
  const colors = [0, 1, 2].map(t => {
    cycle.engine.runtime = t;
    const {x,y,z} = cycle.callUpdate({});
    return [x,y,z].map(v => Math.round(v)).join("");
  });
  check(colors.join() === "100,010,001", "色相循环应随时间依次输出红绿蓝");
  let colorDynamic = 0, timedScripts = 0;
  for (const id of ids) {
    let pkg;
    let raw;
    try {
      const buf = fs.readFileSync(join(LIB, id, "scene.pkg"));
      pkg = parsePkg(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      raw = JSON.parse(Buffer.from(getEntry(pkg, "scene.json")).toString("utf8"));
    } catch { continue; }
    const walk = (o) => {
      if (!o || typeof o !== "object") return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (o.constantshadervalues && typeof o.constantshadervalues === "object") {
        for (const [k, v] of Object.entries(o.constantshadervalues)) {
          if (!v || typeof v !== "object" || typeof v.script !== "string") continue;
          if (!/color|颜色/i.test(k)) continue;
          colorTotal++;
          if (/engine\s*\.\s*runtime|WEColor\s*\.\s*hsv2rgb/.test(v.script)) timedScripts++;
          const sb = evalObjectScript(v.script, v.scriptproperties || null, { userProperties: {} });
          // 「可求值」= 沙箱建起来。属性驱动型脚本（纯 applyUserProperties，无 update，
          // 2847470774 的两个颜色常量正是这种形态）同样合法，只是不进下面的动态判据。
          if (!sb) continue;
          colorOk++;
          if (!sb.hasUpdate) continue;
          if (sb.init) sb.init();
          const seen = new Set();
          for (const t of [0, 1, 2, 3, 5]) {
            if (sb.engine) { sb.engine.runtime = t; sb.engine.frametime = 1 / 60; }
            const arg = { x: 1, y: 1, z: 1 };
            let ret;
            try { ret = sb.callUpdate(arg); } catch { ret = undefined; }
            const src = ret !== undefined && ret !== null ? ret : arg;
            if (src && typeof src === "object") {
              const x = Number(src.x), y = Number(src.y), z = Number(src.z);
              if ([x, y, z].every(Number.isFinite)) seen.add(`${x.toFixed(3)} ${y.toFixed(3)} ${z.toFixed(3)}`);
            }
          }
          if (seen.size > 1) colorDynamic++;
        }
      }
      for (const x of Object.values(o)) walk(x);
    };
    walk(raw);
  }
  if (colorTotal > 0) {
    check(colorOk === colorTotal, `效果常量颜色脚本 ${colorTotal} 个，仅 ${colorOk} 个可求值`);
    // 只有属性绑定的库不含时间驱动脚本，上面的固定样例始终检查色相循环。
    // 若为 0 说明沙箱缺 WEColor 或 runtime 没推进 —— 正是「整块固定色」的成因。
    if (timedScripts) check(colorDynamic > 0, `效果常量颜色脚本无一随时间变化（应有色相循环）`);
  }
}

// ---------- 7. BGM 频谱桥（mergeBgmBands）：35 张「声音层+音频反应」壁纸 ----------
{
  // TS 模块经 esbuild bundle 后在 Node 直行（与 verify-textures 同模式）
  const { build } = await import("esbuild");
  const { pathToFileURL } = await import("node:url");
  const out = await build({
    entryPoints: [join(ROOT, "renderer/src/bgm-analyser.ts")],
    bundle: true, write: false, format: "esm", platform: "neutral", target: "es2022",
  });
  const tmp = join(ROOT, "scripts", `.tmp-bgm-${process.pid}.mjs`);
  fs.writeFileSync(tmp, out.outputFiles[0].text);
  let bgm;
  try {
    bgm = await import(pathToFileURL(tmp).href);
  } finally {
    fs.unlinkSync(tmp);
  }
  const arr = (n, v) => new Float32Array(n).fill(v);
  const close = (a, b) => Math.abs(a - b) < 1e-5;
  const snap = () => ({
    left64: arr(64, 0.2), right64: arr(64, 0.2),
    left32: arr(32, 0.2), right32: arr(32, 0.2),
    left16: arr(16, 0.2), right16: arr(16, 0.2),
  });
  // BGM 0.8 取 max → 0.8（不与基底相加，避免双倍）
  {
    const s = snap();
    bgm.mergeBgmBands(s, arr(64, 0.8), 1);
    check(close(s.left64[0], 0.8) && close(s.right64[10], 0.8), "BGM 0.8 应逐频段取 max 到 0.8");
  }
  // BGM 0.1 低于基底 0.2 → 保持 0.2
  {
    const s = snap();
    bgm.mergeBgmBands(s, arr(64, 0.1), 1);
    check(close(s.left64[0], 0.2), "BGM 低于基底时应保留基底（max 语义）");
  }
  // 增益 + 钳位 1
  {
    const s = snap();
    bgm.mergeBgmBands(s, arr(64, 0.9), 2);
    check(close(s.left64[0], 1), "BGM ×gain 后应钳位到 1");
  }
  // 32/16 派生数组同步降采样（max）
  {
    const s = snap();
    const band = arr(64, 0);
    band[5] = 0.7;
    bgm.mergeBgmBands(s, band, 1);
    check(s.left32.some((v) => close(v, 0.7)), "BGM 32 段降采样应取组内 max（某段含 0.7）");
    check(s.left16.some((v) => close(v, 0.7)), "BGM 16 段应同步");
  }
  // 应用层增益必须 ≤1：getByteFrequencyData 是 dB 线标，压缩母带播放时多数
  // 频段 ≥0.5，×2 一类增益会让 min(1) 把全频段钳到 1 —— 音量一开音频响应成
  // 满幅直线，静音回落模拟源才正常（用户实测 35 张 BGM 壁纸）。
  {
    const src = readSceneSources({ includeEditorControls: false });
    const m = /(?:export )?const BGM_SPECTRUM_GAIN = ([\d.]+)/.exec(src);
    check(!!m, "scene-mount 应有 BGM_SPECTRUM_GAIN 常量");
    const g = m ? Number(m[1]) : 0;
    check(g > 0 && g <= 1, `BGM_SPECTRUM_GAIN 应在 (0,1]，实得 ${g}（>1 会全频段钳满成直线）`);
  }
  // 典型音乐（全频段 0.55~0.90）经合并后必须保留起伏，不得整条钳到 1
  {
    const s = snap();
    const music = new Float32Array(64);
    for (let i = 0; i < 64; i++) music[i] = 0.55 + (i % 8) * 0.05;
    bgm.mergeBgmBands(s, music, 1);
    const ones = [...s.left64].filter((v) => v >= 0.999).length;
    check(ones < 64, `典型音乐不应全频段钳满（${ones}/64 段=1）`);
  }
  // #37：静音首次出帧不打开输出，解除静音只绑定一次，再次静音应挂起。
  {
    const original = globalThis.AudioContext;
    let contexts = 0, sources = 0;
    const gain = { value: 1 };
    let ctx;
    globalThis.AudioContext = class {
      state = "running";
      constructor() { contexts++; ctx = this; }
      createAnalyser() { return { frequencyBinCount: 1024 }; }
      createGain() { return { gain, connect() {} }; }
      createMediaElementSource() { sources++; return { connect() {} }; }
      async suspend() { this.state = "suspended"; }
      async resume() { this.state = "running"; }
      async close() { this.state = "closed"; }
    };
    try {
      const a = bgm.createBgmAnalyser();
      const el = {};
      a.setVolume(0);
      a.attach(el);
      a.flush();
      a.resume();
      check(contexts === 0 && !a.routes(el), "#37: 静音首帧不应创建 AudioContext");
      a.setVolume(0.4);
      check(a.routes(el) && gain.value === 0.4, "#37: 解除静音时接入待处理音源并恢复主增益");
      a.setVolume(0);
      a.resume();
      check(ctx?.state === "suspended" && gain.value === 0, "#37: 静音时 play 不应唤醒上下文");
      a.setVolume(0.7);
      a.flush();
      check(ctx?.state === "running" && contexts === 1 && sources === 1, "#37: 再次开启应复用音频图");
      const lateEl = {};
      a.attach(lateEl);
      a.setVolume(0.8);
      check(a.routes(lateEl) && sources === 2, "#37: 非静音期间后挂接音源应随 setVolume flush");
      a.dispose();
      a.setVolume(0.5);
      check(ctx?.state === "closed" && contexts === 1, "#37: 销毁时关闭上下文且不再重建");
    } finally {
      if (original === undefined) delete globalThis.AudioContext;
      else globalThis.AudioContext = original;
    }
    const audioSceneSrc = readSceneSources({ includeEditorControls: false });
    check(
      /const setSceneVolume = \(vol: number\) => \{[\s\S]{0,160}bgm\.setVolume\(v\);[\s\S]{0,300}for \(const au of soundAudios\)/.test(
        audioSceneSrc,
      ),
      "#37: setSceneVolume 必须先 bgm.setVolume(v) 再按 bgm.routes(au) 写元素音量（防解除静音瞬间双重衰减）",
    );
  }
  // P1-4（2026-12-06）：AudioContext 的创建（无头真机实测 42–55ms）不得发生在 attach 里
  // —— attach 只登记，建图挪到 flush()，由 scene-mount 在首帧后的独立任务里调。
  {
    const src = fs.readFileSync(join(ROOT, "renderer/src/bgm-analyser.ts"), "utf8");
    const attachSlice = /const attach = \(audio: HTMLAudioElement\) => \{[\s\S]*?\n  \};/.exec(src)?.[0] ?? "";
    check(!!attachSlice, "P1-4: bgm-analyser 应能定位 attach 切片");
    check(!/ensureCtx|createMediaElementSource|new AC\(/.test(attachSlice),
      "P1-4: attach 不得建图/建上下文（ensureCtx 与 createMediaElementSource 必须只在 flush 路径）");
    check(/const flush = \(\): void => \{/.test(src), "P1-4: analyser 必须有 flush()（延迟建图入口）");
    // 无 AudioContext 环境（Node 即是）：attach→flush 全程不得抛、不得路由、频谱为 null
    {
      const a = bgm.createBgmAnalyser();
      const el = { paused: true };
      let threw = "";
      try {
        a.attach(el);
        a.attach(el); // 幂等
        a.flush();
      } catch (e) {
        threw = String((e && e.message) || e);
      }
      check(threw === "", `P1-4: 无 AudioContext 下 attach+flush 不得抛（${threw}）`);
      check(a.routes(el) === false, "P1-4: 无 AudioContext 时 flush 后必须保持未路由（放弃分析，声音照常）");
      check(a.readBands() === null, "P1-4: 无 AudioContext 时 readBands 必须为 null");
      a.setVolume(0.5);
      a.dispose();
    }
    // 接线判据：首帧链上必须排 flush；脚本触发的 play() 路径必须先补路由
    const msrc = readSceneSources({ includeEditorControls: false });
    const flushWired = /rt\.onFirstFrame = \(\) => \{[\s\S]{0,200}?bgm\.flush\(\)/.test(msrc);
    check(flushWired, "P1-4: scene-mount 必须把 bgm.flush 挂进首帧链（AudioContext 挪到首帧后）");
    check(/bgm\.flush\(\);[\s\S]{0,120}?bgm\.resume\(\)/.test(msrc),
      "P1-4: startsilent 的脚本 play() 路径必须先补路由（flush）再放声");
    // 变异红测：摘掉首帧 flush 接线（整条双 rAF 排程）⇒ 接线判据必须转红。
    // 接线形态若变，本条「命中源码」会转红提醒同步更新变异。
    const MUT_WIRING = "requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => bgm.flush(), 0)));";
    const mutated = msrc.replace(MUT_WIRING, "");
    check(mutated !== msrc, "P1-4: 变异（摘 flush 接线）必须命中源码（判据失去牙齿）");
    check(flushWired && !/rt\.onFirstFrame = \(\) => \{[\s\S]{0,200}?bgm\.flush\(\)/.test(mutated),
      "P1-4: 变异（摘 flush 接线）必须让接线判据转红");
  }
}

if (errors.length) {
  console.error(`verify-audio: ${errors.length} 处失败`);
  for (const e of errors) console.error("  - " + e);
  process.exit(1);
}
console.log("verify-audio: all checks passed");
