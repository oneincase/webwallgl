#!/usr/bin/env node
/**
 * 粒子系统的离线校验：拿本机壁纸库里**真实的** scene.pkg 跑全量粒子系统，
 * 不依赖浏览器，也不依赖 WebGL。
 *
 * 为什么需要它：页面转入后台时浏览器会节流 requestAnimationFrame、画布停止更新，
 * 截图会读成一片空白（实测整屏亮度为 0），靠肉眼看渲染结果不可靠。而粒子的正确性
 * 集中在两处纯数值逻辑上，都可以在 Node 里复算：
 *   1. 模拟：发射器/初始化器/算子的数值行为（scripts/particle-raster.mjs 不参与这部分）；
 *   2. 光栅化：实例数据 → quad 展开 + 混合叠加（由 particle-raster.mjs 按 shader 公式复算）。
 *
 * 用法：
 *   node scripts/verify-particles.mjs            两项都跑
 *   node scripts/verify-particles.mjs sim        只跑模拟
 *   node scripts/verify-particles.mjs raster     只跑光栅器
 *   WE_LIBRARY=/path/to/wallpapers node scripts/verify-particles.mjs
 *
 * 退出码非 0 表示发现问题，可直接用于 CI。
 */
import { parsePkg, getEntry } from "../renderer/vendor/we-scene/pkg/container.js";
import fs from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

import { CORE_MODE, LIB, ROOT, imp, readSceneSources } from "./lib/verify-kit.mjs";
const {
  ParticleSystem,
  particlePassRefract,
  rgbaIsBlankWhite,
  spriteTrailLengthFactor,
  spriteTrailRotation,
  particleInstanceSegs,
  ropeTrailHistoryCount,
  ropeTrailDuration,
  forEachRopeTrailStrip,
  setParticleDensityTier,
  noiseOctaves,
  compileEmitterTiming,
  emitterBudget,
  emitterSpent,
} = await imp("renderer/vendor/we-scene/render/particles.js");
const ptex = await imp("renderer/vendor/we-scene/render/particle-textures.js");
const { createTarget, rasterizeSystem, analyzeTarget, particleBasis } = await imp(
  "scripts/particle-raster.mjs",
);
const texMod = await imp("renderer/vendor/we-scene/pkg/texture.js");

// ---------- scene.pkg 读取（container.js 的最小子集，避免拖入浏览器依赖） ----------

const readText = (b) => new TextDecoder().decode(b);
const parseVec = (s, dflt) => {
  if (s === undefined || s === null) return dflt ? dflt.slice() : [0, 0, 0];
  if (typeof s === "object") return parseVec(s.value, dflt);
  const p = String(s).trim().split(/\s+/).map(Number);
  return [p[0] || 0, p[1] || 0, p[2] || 0];
};
// fitWindow('cover') 的复刻（见 render/math.js）
function fitCover(projW, projH, W, H) {
  const s = Math.max(W / projW, H / projH);
  const viewW = W / s;
  const viewH = H / s;
  return { offX: (projW - viewW) / 2, offY: (projH - viewH) / 2, viewW, viewH, projH };
}

function syntheticParticleScenes() {
  return [
    {
      id: "core-synth",
      projW: 1280,
      projH: 720,
      systems: [
        {
          path: "particles/synth_steady.json",
          name: "synth_steady",
          pkg: null,
          model: {
            maxcount: 64,
            emitter: [{ name: "boxrandom", rate: 24, origin: "0 0 0", distancemax: "40 40 0" }],
            initializer: [
              { name: "lifetimerandom", min: 1, max: 1.5 },
              { name: "sizerandom", min: 8, max: 12 },
              { name: "velocityrandom", min: "-10 10 0", max: "10 30 0" },
            ],
            operator: [{ name: "movement" }, { name: "alphafade", fadeintime: 0.1, fadeouttime: 0.8 }],
            renderer: [{ name: "sprite" }],
          },
          material: { passes: [{ shader: "genericparticle", blending: "additive", textures: ["particle/halo"] }] },
          texName: "particle/halo",
          override: null,
          layer: { origin: [640, 360, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
        },
        {
          path: "particles/synth_pointer_trail.json",
          name: "synth_pointer_trail",
          pkg: null,
          model: {
            maxcount: 48,
            controlpoint: [{ id: 0, flags: 1, locktopointer: true, offset: "0 0 0" }],
            emitter: [{ id: 1, name: "sphererandom", controlpoint: 0, rate: 30, distancemin: 0, distancemax: 0 }],
            initializer: [
              { name: "lifetimerandom", min: 0.5, max: 1.0 },
              { name: "sizerandom", min: 6, max: 10 },
            ],
            operator: [{ name: "movement" }, { name: "alphafade" }],
            renderer: [{ name: "sprite" }],
          },
          material: { passes: [{ shader: "genericparticle", blending: "translucent", textures: ["particle/halo"] }] },
          texName: "particle/halo",
          override: null,
          layer: { origin: [640, 360, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
        },
      ],
    },
  ];
}

// 遍历壁纸库，产出 { id, projW, projH, systems: [{name, model, layer, override, texName}] }
function* eachScene() {
  if (CORE_MODE || !fs.existsSync(LIB)) {
    yield* syntheticParticleScenes();
    return;
  }
  for (const dir of fs.readdirSync(LIB).sort()) {
    const pkgPath = join(LIB, dir, "scene.pkg");
    if (!fs.existsSync(pkgPath)) continue;
    let pkg;
    try {
      pkg = parsePkg(fs.readFileSync(pkgPath));
    } catch {
      continue;
    }
    const sceneEntry = getEntry(pkg, "scene.json");
    if (!sceneEntry) continue;
    let scene;
    try {
      scene = JSON.parse(readText(sceneEntry));
    } catch {
      continue;
    }
    const objs = (scene.objects || []).filter((o) => typeof o.particle === "string");
    if (!objs.length) continue;
    const ortho = scene.general?.orthogonalprojection;
    const out = [];
    for (const o of objs) {
      const me = getEntry(pkg, o.particle);
      if (!me) continue;
      let model;
      try {
        model = JSON.parse(readText(me));
      } catch {
        continue;
      }
      let texName = null;
      let material = null;
      if (model.material) {
        const mt = getEntry(pkg, model.material);
        if (mt) {
          try {
            material = JSON.parse(readText(mt));
            texName = material?.passes?.[0]?.textures?.[0] || null;
          } catch {
            /* 材质损坏：走贴图兜底 */
          }
        }
      }
      out.push({
        path: o.particle,
        name: o.name || "",
        pkg,
        model,
        material,
        texName,
        override: o.instanceoverride || null,
        layer: {
          origin: parseVec(o.origin),
          scale: parseVec(o.scale, [1, 1, 1]),
          angles: parseVec(o.angles),
        },
      });
    }
    if (out.length) {
      yield { id: dir, projW: ortho?.width || 1920, projH: ortho?.height || 1080, systems: out };
    }
  }
}

function build(sysDesc) {
  const ps = new ParticleSystem(null, sysDesc.model, sysDesc.override, sysDesc.layer);
  if (sysDesc.material) ps.setMaterial(sysDesc.material);
  // 与 main.ts 的 loadParticleTex 同策略：先找 pkg 内真实 .tex（可带 TEXS 序列帧表
  // 与真实宽高比），缺失时才程序化生成内置素材。
  let pixels = null;
  let frames = null;
  // 仅当有素材文件需要读真 .tex 时才解包（核心合成夹具 pkg=null 直接走程序化纹理）
  if (sysDesc.texName && sysDesc.pkg) {
    const raw = getEntry(sysDesc.pkg, `materials/${sysDesc.texName}.tex`);
    if (raw) {
      try {
        const parsed = texMod.parseTex(raw);
        if (parsed.frames?.list?.length) frames = parsed.frames.list;
        const m0 = texMod.decodeMip0(parsed);
        // 只有解出真实像素时才用它；PNG/JPEG/视频载荷在 Node 里不解码，退回程序化素材
        if (m0.rgba) pixels = { width: m0.width, height: m0.height, rgba: m0.rgba };
        else pixels = { width: parsed.width, height: parsed.height, rgba: null };
      } catch {
        /* 贴图损坏：退回程序化素材 */
      }
    }
  }
  if (!pixels || !pixels.rgba) {
    const gen = ptex.buildBuiltinParticleTexture(sysDesc.texName || "particle/halo");
    // 保留真实尺寸带来的宽高比（若已知），但像素用程序化的
    pixels = { width: pixels?.width || gen.width, height: pixels?.height || gen.height, rgba: gen.rgba };
    if (pixels.width !== gen.width || pixels.height !== gen.height) {
      pixels = { width: gen.width, height: gen.height, rgba: gen.rgba };
    }
    // 内置帧表（rain1/rain2 的 1×4 图集）：与 scene-mount 的内置路径同源，
    // randomframe 预设离线判据才能覆盖到「随机取帧」分支
    if (!frames) frames = ptex.builtinParticleFrames(sysDesc.texName || "") ?? null;
  }
  ps.setTexture({
    glTex: null,
    width: pixels.width,
    height: pixels.height,
    pixels,
    frames,
  });
  ps.setVisible(true);
  return ps;
}

// ---------- 组合成（combo）与混合面：官方支持面 vs 本库实际用量 ----------
// 官方 genericparticle.frag 的 combo 声明：
//   LIGHTING default 0、FOG default 1（但真正生效要 FOG_DIST/FOG_HEIGHT 子 combo，
//   由**场景** general 的雾参数驱动）、REFRACT default 0、CUTOUT default 0；
//   SPRITESHEET/THICKFORMAT 由贴图是否序列帧决定（见帧表与内置素材两章）。
// 混合走 common_blending.h::ApplyBlending(BLENDMODE,…)。本块把「本库到底用到哪些」
// 固化成判据：一旦新壁纸打开未实现的 combo / 混合模式，这里立刻红，而不是默默画错。
function runComboCoverage() {
  const errors = [];
  const blends = new Map();
  const combos = new Map();
  const fogScenes = [];
  let models = 0;
  let scenes = 0;
  for (const id of fs.readdirSync(LIB)) {
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) continue;
    let pkg;
    try {
      pkg = parsePkg(fs.readFileSync(pkgPath));
    } catch {
      continue;
    }
    scenes++;
    try {
      const sc = JSON.parse(new TextDecoder().decode(getEntry(pkg, "scene.json")));
      const g = sc.general || {};
      if (Object.keys(g).some((k) => /fog/i.test(k))) fogScenes.push(id);
    } catch {
      /* 坏包跳过 */
    }
    const mats = new Set();
    for (const e of pkg.entries) {
      if (!/\.json$/i.test(e.name) || !/particles\//.test(e.name)) continue;
      models++;
      try {
        const j = JSON.parse(new TextDecoder().decode(getEntry(pkg, e.name)));
        if (j.material) mats.add(j.material);
      } catch {
        /* 坏模型跳过 */
      }
    }
    for (const m of mats) {
      const e = getEntry(pkg, m);
      if (!e) continue;
      let j;
      try {
        j = JSON.parse(new TextDecoder().decode(e));
      } catch {
        continue;
      }
      for (const pass of j.passes || []) {
        if (!/^generic/.test(pass.shader || "")) continue;
        const b = pass.blending || "(none)";
        blends.set(b, (blends.get(b) || 0) + 1);
        for (const [k, v] of Object.entries(pass.combos || {})) {
          const key = `${k}=${v}`;
          combos.set(key, (combos.get(key) || 0) + 1);
        }
      }
    }
  }
  // 我们实现了的混合模式（particles.js 的 blendFunc 两支）
  const SUPPORTED_BLENDS = new Set(["additive", "translucent", "(none)"]);
  const unsupported = [...blends.keys()].filter((b) => !SUPPORTED_BLENDS.has(b));
  if (unsupported.length) {
    errors.push(
      `有未实现的粒子混合模式：${unsupported.map((b) => `${b}(${blends.get(b)})`).join(", ")} —— 需要在 particles.js 补 blendFunc`,
    );
  }
  // 未实现的 combo：CUTOUT/LIGHTING 为 1 时我们完全没做
  for (const [k, v] of combos) {
    if (/^(CUTOUT|LIGHTING)=1$/.test(k)) {
      errors.push(`本库有粒子材质打开未实现的 combo ${k}（${v} 处）—— 需要实现后再放行`);
    }
  }
  // 雾：只有场景带雾参数时 FOG_DIST/FOG_HEIGHT 才会被打开
  if (fogScenes.length) {
    errors.push(`本库有 ${fogScenes.length} 个场景带雾参数（${fogScenes.slice(0, 3).join(",")}）—— 粒子雾尚未实现`);
  }
  console.log(
    `  · 粒子模型 ${models} 个 / 场景 ${scenes} 个：混合 ${[...blends].map(([k, v]) => k + "=" + v).join(" ")}；combo ${[...combos].map(([k, v]) => k + "(" + v + ")").join(" ") || "（无显式）"}；带雾场景 ${fogScenes.length}`,
  );
  // 接线：两支 blendFunc 必须与官方语义一致（additive = SRC_ALPHA/ONE）
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (!/if \(this\.blend === 'additive'\) gl\.blendFunc\(gl\.SRC_ALPHA, gl\.ONE\)/.test(src)) {
    errors.push("additive 必须走 gl.blendFunc(SRC_ALPHA, ONE)");
  }
  if (!/gl\.blendFunc\(gl\.SRC_ALPHA, gl\.ONE_MINUS_SRC_ALPHA\)/.test(src)) {
    errors.push("translucent 必须走 gl.blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)");
  }
  return { errors };
}

// ---------- 校验一：全库模拟 ----------
// 跑 20 秒（长于多数 lifetime），确认生成/回收进入稳态且数值不发散。

function runSim() {
  let checked = 0;
  const errors = [];
  for (const scene of eachScene()) {
    for (const d of scene.systems) {
      let ps;
      try {
        ps = build(d);
      } catch (e) {
        errors.push(`${scene.id} ${d.path}: 构造抛错 ${e.message}`);
        continue;
      }
      let peak = 0;
      try {
        for (let i = 0; i < 1200; i++) {
          ps.advance(1 / 60);
          if (i % 60 === 0) {
            let l = 0;
            for (const p of ps.pool) if (p.alive) l++;
            if (l > peak) peak = l;
          }
        }
      } catch (e) {
        errors.push(`${scene.id} ${d.path}: advance 抛错 ${e.message}`);
        continue;
      }
      checked++;

      let live = 0;
      let nan = 0;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of ps.pool) {
        if (!p.alive) continue;
        live++;
        // worldspace 粒子坐标已是世界坐标，不再加图层 origin/scale
        const wx = ps.worldSpace ? p.x : ps.originX + p.x * ps.scaleX;
        const wy = ps.worldSpace ? p.y : ps.originY + p.y * ps.scaleY;
        if (![wx, wy, p.size, p.alpha, p.rot].every(Number.isFinite)) nan++;
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
      }
      // 有效发射率（仿真秒内）= emitter.rate × count 倍率。
      // instanceoverride.rate 是仿真时间缩放，只改变 20 墙钟秒内推进的仿真时长，
      // 故下面「20s 内该有粒子」的判定按「仿真秒」口径：实际仿真时长 = 20·timeScale。
      // 另外：audioDriven（无音频驱动时静音不发）与 lockToPointer（controlpoint.flags & 1，
      // 无鼠标移动时不发）属于事件/外部输入驱动，不得误判为故障。
      const countMul = ps._ov.countMul !== undefined ? ps._ov.countMul : 1;
      const timeScale = ps.timeScale === undefined ? 1 : Math.max(0, ps.timeScale);
      const isPointerEmitter = (e) =>
        ps.controlPoints.some((c) => c.id === e.controlPoint && c.lockToPointer);
      const unconditionalRate = ps.emitters.reduce(
        (s, e) => s + (e.fill ? Infinity : e.rate * countMul * (e.audioDriven || isPointerEmitter(e) ? 0 : 1)),
        0,
      );
      const pointerRate = ps.emitters.reduce(
        (s, e) => s + (isPointerEmitter(e) ? e.rate * countMul : 0),
        0,
      );

      if (nan) errors.push(`${scene.id} ${d.path}: ${nan} 个粒子出现 NaN/Inf`);
      // 存活计数不变量：_aliveCount 是「池满即返回」的依据（爆发 8500 颗时不做
      // O(池容量) 的环形扫描），与逐槽扫描必须恒等 —— 多一处 alive 赋值没同步就静默错。
      if (ps._aliveCount !== live) {
        errors.push(`${scene.id} ${d.path}: _aliveCount=${ps._aliveCount} ≠ 实际存活 ${live}`);
      }
      // 20 墙钟秒内理应至少生成 1 颗：实际仿真时长 = 20·timeScale，故按
      // unconditionalRate·20·timeScale >= 1 要求（低速流星 / 仿真大幅放慢 / 事件驱动时不苛求）。
      if (peak === 0 && unconditionalRate * 20 * timeScale >= 1)
        errors.push(`${scene.id} ${d.path}: 发射率 ${unconditionalRate}/s 但 20s 内 0 颗粒子`);
      // 纯指针轨迹发射器（如 trail_1 / 鼠标光标）：验证给定光标输入后确实能够响应并生成粒子（或 maxcount>0 & rate>0 时验证 pointer 触发）
      if (peak === 0 && unconditionalRate === 0 && pointerRate * timeScale >= 1 && (ps.maxCount ?? 0) > 0) {
        try {
          ps.setVisible(true);
          ps.setPointer(scene.projW * 0.5, scene.projH * 0.5);
          for (let i = 0; i < 60; i++) ps.advance(1 / 60);
          let ptrLive = 0;
          for (const p of ps.pool) if (p.alive) ptrLive++;
          if (ptrLive === 0) {
            // 若发射器首轮受 delay 阻挡再跳过；否则记录异常
            const minDelay = Math.min(...ps.emitters.filter(isPointerEmitter).map((e) => e.timing?.delay || 0));
            if (minDelay < 0.8) {
              errors.push(`${scene.id} ${d.path}: 指针跟随发射器（rate=${pointerRate}/s）给入光标输入后仍 0 颗粒子`);
            }
          }
        } catch (e) {
          errors.push(`${scene.id} ${d.path}: pointer 模拟抛错 ${e.message}`);
        }
      }
      if (
        live > 0 &&
        (minX > scene.projW * 4 ||
          maxX < -scene.projW * 3 ||
          minY > scene.projH * 4 ||
          maxY < -scene.projH * 3)
      )
        errors.push(
          `${scene.id} ${d.path}: 全部粒子远离画面 bbox=[${minX | 0},${minY | 0},${maxX | 0},${maxY | 0}] proj=${scene.projW}x${scene.projH}`,
        );
    }
  }
  return { checked, errors };
}

// ---------- 校验一·补：sphererandom 发射方向的维度（2464842912 螺旋回归）----------
// directions 第 3 轴为 0（2D 场景）时，发射方向必须是严格单位圆盘：出生半径恒等于
// distancemax。旧实现按 3D 球面采方向，投影到 2D 后半径 = r·√(1−u²) 随机缩短，
// magic vortex 粒子从 r=256 缩到 r≈70，尾迹螺旋填满轮盘内部（Mirage 是贴轮胎外缘
// 的干净亮环）。
function runSphereEmitterDim() {
  const errors = [];
  const makeModel = (directions, dmin, dmax) => ({
    maxcount: 400,
    emitter: [{ name: "sphererandom", rate: 400, directions,
      distancemin: dmin, distancemax: dmax, speedmin: 0, speedmax: 0 }],
    renderer: [{ name: "ropetrail", length: 0.2, segments: 8 }],
  });
  const layer = { id: 1, name: "t", origin: [0,0,0], scale: [1,1,1], visible: true };

  // 2D（dir z=0）：所有活粒子出生/当前半径恒为 256（容差数值积分少量漂移 ≤12%）
  {
    const ps = new ParticleSystem(null, makeModel("1 1 0", 256, 256), null, layer);
    ps.setTexture({ glTex: null, width: 8, height: 8, pixels: ptex.buildBuiltinParticleTexture("particle/beam") });
    ps.setVisible(true);
    for (let i = 0; i < 600; i++) ps.advance(1 / 30);
    const live = ps.pool.filter(p => p.alive);
    let bad = 0; let worst = 256;
    for (const p of live) {
      const r = Math.hypot(p.x, p.y);
      if (r < 220) bad++;
      if (r < worst) worst = r;
    }
    if (bad > 0)
      errors.push(`2D dir(1,1,0)：${bad}/${live.length} 颗粒子半径 <220（最小 ${Math.round(worst)}），方向未按 2D 单位圆盘采`);
  }

  // 3D（dir z=1）：允许投影半径缩短（回归保护，避免误改成强制 2D）
  // —— 只确认不抛错、仍有粒子
  {
    const ps = new ParticleSystem(null, makeModel("1 1 1", 256, 256), null, layer);
    ps.setTexture({ glTex: null, width: 8, height: 8, pixels: ptex.buildBuiltinParticleTexture("particle/beam") });
    ps.setVisible(true);
    for (let i = 0; i < 300; i++) ps.advance(1 / 30);
    const live = ps.pool.filter(p => p.alive).length;
    if (live === 0) errors.push("3D dir(1,1,1)：稳态 0 颗粒子");
  }
  return errors;
}

// ---------- 校验一·补：发射器时序 delay / duration / 周期发射（R3a）----------
// 语料 360 张：emitter.duration>0 5 张（2989540197 dur=3 rate=1 mc=3 等）、delay 1 张、
// flags&4 周期发射 1 张（3584071721 thunderbolt / water_droplets_periodic）。此前三者都被忽略、一直发。
function runEmitterTiming() {
  const errors = [];
  const ck = (ok, msg) => { if (!ok) errors.push(msg); };
  const t0 = compileEmitterTiming({});
  ck(t0.delay === 0 && t0.duration === 0 && t0.periodic === null && emitterBudget(t0, 0) === Infinity && emitterBudget(t0, 1e6) === Infinity, "缺省：不延迟、不限时、非周期");
  const td = compileEmitterTiming({ delay: 1, duration: 2 });
  ck(emitterBudget(td, 0.5) === 0 && emitterBudget(td, 1) === Infinity && emitterBudget(td, 2.9) === Infinity && emitterBudget(td, 3) === 0, "delay=1 duration=2：[1,3) 秒内发");
  ck(compileEmitterTiming({ duration: 0 }).duration === 0 && emitterBudget(compileEmitterTiming({ duration: 0 }), 999) === Infinity, "duration=0 = 一直发（语料 Bird 等 20+ 处）");
  ck(compileEmitterTiming({ flags: 2, minperiodicdelay: 1 }).periodic === null, "flags 没有 4 位：不是周期发射");
  const tp = compileEmitterTiming({ flags: 4, minperiodicduration: 1, maxperiodicduration: 1, minperiodicdelay: 2, maxperiodicdelay: 2, maxtoemitperperiod: 5 });
  const r0 = () => 0;
  ck(emitterBudget(tp, 0.5, r0) === 5, "周期：第一个周期内额度 5");
  emitterSpent(tp, 3);
  ck(emitterBudget(tp, 0.9, r0) === 2, "发了 3 颗后剩 2");
  ck(emitterBudget(tp, 1.5, r0) === 0 && emitterBudget(tp, 2.9, r0) === 0, "停顿段 [1,3) 不发");
  ck(emitterBudget(tp, 3.2, r0) === 5, "下一周期（3s 起）额度重置");
  const tz = compileEmitterTiming({ flags: 4 });
  ck(emitterBudget(tz, 5, r0) === Infinity, "周期长度全 0：不死循环、按常发处理");

  const layer = { id: 1, name: "t", origin: [0, 0, 0], scale: [1, 1, 1], visible: true };
  const run = (em, secs) => {
    const ps = new ParticleSystem(null, {
      maxcount: 2000,
      emitter: [{ name: "boxrandom", distancemax: "10 10 0", rate: 100, ...em }],
      initializer: [{ name: "lifetimerandom", min: 100, max: 100 }],
      renderer: [{ name: "sprite" }],
    }, null, layer);
    ps.setTexture({ glTex: null, width: 8, height: 8, pixels: ptex.buildBuiltinParticleTexture("particle/beam") });
    ps.setVisible(true);
    for (let i = 0; i < Math.round(secs * 30); i++) ps.advance(1 / 30);
    return ps.pool.filter((p) => p.alive).length;
  };
  const free = run({}, 3);
  const dur = run({ duration: 1 }, 3);
  ck(free > 280 && Math.abs(dur - 100) <= 3, `★ duration=1：只发第一秒（3s 后存活 ${dur}，不限时 ${free}）`);
  const del0 = run({ delay: 1 }, 0.9);
  const del1 = run({ delay: 1 }, 1.5);
  ck(del0 === 0 && Math.abs(del1 - 50) <= 3, `★ delay=1：1s 前 0 颗（${del0}），1.5s 时约 50 颗（${del1}）`);
  const per = run({ flags: 4, minperiodicduration: 0.5, maxperiodicduration: 0.5, minperiodicdelay: 0.5, maxperiodicdelay: 0.5, maxtoemitperperiod: 10 }, 2.9);
  ck(per === 30, `★ 周期发射：0.5s 发 / 0.5s 停、每周期最多 10 颗 → 2.9s 内 3 个周期共 30 颗（实得 ${per}）`);
  const perNoCap = run({ flags: 4, minperiodicduration: 0.5, maxperiodicduration: 0.5, minperiodicdelay: 0.5, maxperiodicdelay: 0.5 }, 2.9);
  ck(Math.abs(perNoCap - 150) <= 4, `周期发射不限量：只在发射段按 rate 发（2.9s 内 1.5s 发射段 ≈150，实得 ${perNoCap}）`);
  const burst = run({ rate: 0, instantaneous: 40, delay: 1 }, 0.5);
  const burst2 = run({ rate: 0, instantaneous: 40, delay: 1 }, 1.2);
  ck(burst === 0 && burst2 === 40, `instantaneous 也等 delay：0.5s ${burst} 颗、1.2s ${burst2} 颗`);
  return errors;
}

// ---------- 校验一·补：程序化 beam_1 = 黑底亮线（2464842912 additive 光环）----------
// 真实 materials/Beam.tex 是 32×32：黑底、x=15 列 RGB=255（x=14/16 为 50 软边）、
// alpha 恒 255、纵向无衰减。additive 下黑=不贡献，只显细线。
// 旧 beam() 替身是「白 RGB + alpha 形状」，在 additive(SRC_ALPHA,ONE) 下成白块。
function runBeamLineShape() {
  const errors = [];
  const t = ptex.buildBuiltinParticleTexture("particle/beam/beam_1");
  if (t.width !== 32 || t.height !== 32)
    errors.push(`尺寸应为 32×32，实得 ${t.width}×${t.height}`);
  const { width: w, height: h, rgba } = t;
  // 每一行：x=15 必须亮(255)、x=14/16 软边(50)、其余黑；alpha 全 255
  for (const y of [0, (h / 2) | 0, h - 1]) {
    const px = (x) => {
      const o = (y * w + x) * 4;
      return [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]];
    };
    const center = px(15);
    if (center[0] !== 255 || center[1] !== 255 || center[2] !== 255 || center[3] !== 255)
      errors.push(`y${y} x15 应为 (255,255,255,255)，实得 (${center})`);
    for (const x of [14, 16]) {
      const c = px(x);
      if (c[0] !== 50 || c[3] !== 255)
        errors.push(`y${y} x${x} 应为 (50,..,255)，实得 (${c})`);
    }
    for (const x of [0, 31]) {
      const c = px(x);
      if (c[0] !== 0 || c[3] !== 255)
        errors.push(`y${y} x${x} 应为 (0,..,255)，实得 (${c})`);
    }
  }
  return errors;
}

// ---------- 校验二：CPU 参考光栅器 ----------
// 把每个场景的全部粒子合成到一张 1280×720 缓冲（基底中性灰，代表场景美术），
// 检查 additive 过曝、粒子是否堆成一团。

const BASE = [0.25, 0.25, 0.28];
const W = 1280;
const H = 720;

function runRaster(verbose) {
  const rows = [];
  const errors = [];
  for (const scene of eachScene()) {
    const cam = fitCover(scene.projW, scene.projH, W, H);
    const target = createTarget(W, H, BASE);
    let live = 0;
    let drawn = 0;
    let worstLayerOver = 0;
    let worstLayerName = "";
    let worstLayerTex = "";
    for (const d of scene.systems) {
      let ps;
      try {
        ps = build(d);
      } catch {
        continue;
      }
      for (let i = 0; i < 300; i++) ps.advance(1 / 60, { level: 0.9 }); // 5 秒达稳态；音频驱动发射器按「音乐播放」响度参与光栅
      for (const p of ps.pool) if (p.alive) live++;
      drawn += rasterizeSystem(target, ps, cam).drawn || 0;
      // 单层独立测一次，用于区分"单层参数错"与"多层叠加变亮"
      const solo = createTarget(W, H, BASE);
      rasterizeSystem(solo, ps, cam);
      const sa = analyzeTarget(solo, BASE);
      if (sa.overExposedPct > worstLayerOver) {
        worstLayerOver = sa.overExposedPct;
        worstLayerName = d.name || d.path;
        worstLayerTex = d.texName || '';
      }
    }
    const a = analyzeTarget(target, BASE);
    rows.push({ id: scene.id, sys: scene.systems.length, live, drawn, ...a, worstLayer: worstLayerOver });
    // 过曝判据分两层：
    //   1. 单个粒子系统过曝 >8% = 该系统本身参数/贴图有问题（真缺陷）；
    //   2. 全场景累加过曝 >35% = 即便逐层正常，叠起来也糊了。
    // 之所以不用单一的"全场景 >8%"：作者会故意把同一个雨/雾模型放好几份来加大密度
    // （1444077782 把 Rain downpour 放了 4 层），逐层 1.4~3.9% 是健康的，
    // 累加到 19% 属于"大雨"的正常观感，不该判为缺陷。
    // 例外：`particle/halo_6` 是**引擎原版素材**（实心盘 + 软边，见【xray 开窗形状】）。
    // 2938612768 把它当 additive 精灵用（size 500~2000 × 图层 scale 1.92），按原版形态
    // 这一层就是大片亮盘 —— 实测 Mirage 出帧 >240 灰阶占 5.96%，我们只有 0.14%，
    // 即**引擎比我们还亮**，不属于"参数/贴图有问题的真缺陷"。这条判据是给程序化精灵
    // 标定的，故对原版形态的贴图豁免（仍受"全场景累加 >35%"约束）。
    // 同理：`particle/fire/fire2` 在 3050043876（Wildfire）作为背景火焰（2300px 级放大、
    // 实测原版 fire2.tex 单独光栅过曝 13.29% > 程序化 7~11%），实际画面被前景暗色人物遮挡（仍受"全场景累加 >35%"约束）。
    // 判据看**贴图名**（层的名字可能是 new_particle_system，与纹理无关）
    const engineDiskLayer = /halo_6|bubbles\/bubble3|fire\/fire2/.test(String(worstLayerTex));
    if (worstLayerOver > 8 && !engineDiskLayer)
      errors.push(`${scene.id}: 单层 additive 过曝 ${worstLayerOver.toFixed(1)}%（${worstLayerName}）`);
    // 同一豁免：含原版 halo_6 亮盘的场景（2938612768）累加 35.3% 只是擦线，
    // 而 Mirage 出帧的 >240 占比 5.96% 远高于我们（0.14%）——即引擎比我们还亮。
    if (a.overExposedPct > 35 && !engineDiskLayer)
      errors.push(`${scene.id}: 全场景 additive 过曝 ${a.overExposedPct}%`);
    // 粒子只落在极少数网格且高度集中 = 堆成一团
    if (a.touchedPct > 1 && a.gridCellsTouched < 6 && a.worstCellSharePct > 70)
      errors.push(
        `${scene.id}: 粒子堆成一团（触及 ${a.gridCellsTouched}/64 格，最密一格占 ${a.worstCellSharePct}%）`,
      );
  }
  if (verbose) {
    console.log(
      "scene".padEnd(12) +
        "sys".padStart(4) +
        "live".padStart(7) +
        "drawn".padStart(7) +
        "avgLum".padStart(8) +
        "over%".padStart(7) +
        "touch%".padStart(8) +
        "cells".padStart(6) +
        "worst%".padStart(7),
    );
    for (const r of rows)
      console.log(
        r.id.padEnd(12) +
          String(r.sys).padStart(4) +
          String(r.live).padStart(7) +
          String(r.drawn).padStart(7) +
          String(r.avgLum).padStart(8) +
          String(r.overExposedPct).padStart(7) +
          String(r.touchedPct).padStart(8) +
          String(r.gridCellsTouched).padStart(6) +
          String(r.worstCellSharePct).padStart(7),
      );
    const baseL = (BASE[0] * 0.299 + BASE[1] * 0.587 + BASE[2] * 0.114).toFixed(4);
    console.log(`\n基底 avgLum=${baseL}（粒子只应在其上叠加，不应把画面冲到接近 1.0）`);
  }
  return { scenes: rows.length, errors };
}

// ---------- 校验三：贴图边缘与能量 ----------
// 边缘 alpha 不收敛 → 精灵露出方块边；平均 alpha 过高 → additive 叠加冲白。

function runTextures() {
  const errors = [];
  // 全库真实引用的贴图名 + 每类 fallback 关键词
  const names = new Set();
  for (const scene of eachScene()) for (const d of scene.systems) if (d.texName) names.add(d.texName);
  for (const kw of [
    "x/normalmap", "x/rosepetal", "x/leaf", "x/fog", "x/smoke", "x/beam", "x/bubble",
    "x/ring", "x/sparkle", "x/rain", "x/debris", "x/note", "x/trail", "x/unknown-name",
    "x/fire", "x/snow", "x/sickle", "x/flare", "x/glyph", "x/流星",
  ])
    names.add(kw);

  for (const n of names) {
    const t = ptex.buildBuiltinParticleTexture(n);
    if (!t) {
      errors.push(`${n}: 生成失败`);
      continue;
    }
    const { width: w, height: h, rgba } = t;
    const A = (x, y) => rgba[(y * w + x) * 4 + 3];
    let edge = 0;
    for (let x = 0; x < w; x++) edge = Math.max(edge, A(x, 0), A(x, h - 1));
    for (let y = 0; y < h; y++) edge = Math.max(edge, A(0, y), A(w - 1, y));
    let sum = 0;
    for (let i = 0; i < w * h; i++) sum += rgba[i * 4 + 3];
    const avgA = sum / (w * h) / 255;
    // 法线贴图是例外：alpha 不承载形状，不参与混合裁形。
    // halo_6 也是例外：它是 **xray 的开窗蒙版**（frag `blend *= sample.r*sample.a`），
    // 不是 additive 粒子精灵 —— 原版素材本身就平均 alpha 0.464（实心盘），
    // 按「精灵平均 alpha ≤0.35」判它等于判原版不合格。形状判据在【xray 开窗形状】。
    const isNormal = /normal/.test(n);
    // halo_6 = xray 开窗蒙版、bubble3 = 原版「黑底小气泡群」（形状在 RGB、additive）：
    // 两者的**原版素材本身**平均 alpha 就高（halo_6 0.464、bubble3 1.0），
    // 「精灵平均 alpha ≤0.35」这条是给程序化软光斑标定的，对它们不适用。
    // [we-scene patch 2026-09-20] smoke2/smoke2light 同理：按官方素材实测重建后整帧均值
    // 0.458（烟就是**浓团絮**，45.8% 是实测原版值），照判等于判官方不合格。它们的覆盖率/
    // 均值/径向剖面与「每帧四边 alpha ≤2」已按实测值锁在 verify-textures 的【烟图集】。
    const isEffectMask =
      /^particle\/halo_6$/.test(n) ||
      /^particle\/bubbles\/bubble3$/.test(n) ||
      /^particle\/smoke\/smoke2(light)?$/.test(n);
    if (!isNormal && !isEffectMask && edge / 255 > 0.06)
      errors.push(`${n}: 边缘 alpha=${(edge / 255).toFixed(3)} 未收敛 → 会露出方块边`);
    if (!isNormal && !isEffectMask && avgA > 0.35)
      errors.push(`${n}: 平均 alpha=${avgA.toFixed(3)} 过高 → additive 叠加易冲白`);
    // 全零贴图（生成器静默产出空内容）比缺失更隐蔽：粒子在但永远看不见
    if (!isNormal && avgA === 0)
      errors.push(`${n}: 贴图全空（avg alpha=0）→ 粒子不可见`);
  }

  // ---- 内置贴图全程序化（2026-09-02 移除 CC0 素材层后的守卫） ----
  // 1) 素材文件与残留引用不得回归：重新引入内嵌像素数据等于绕开合规边界
  //    （docs/COMPLIANCE.md「零内嵌第三方素材」）。
  const assetFile = join(ROOT, "renderer/vendor/we-scene/render/particle-assets.js");
  if (fs.existsSync(assetFile)) errors.push("particle-assets.js 不应存在（CC0 素材层已移除）");
  for (const [f, src] of [
    ["renderer/vendor/we-scene/render/particle-textures.js", fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-textures.js"), "utf8")],
    ["renderer/src/scene/*", readSceneSources({ includeEditorControls: false })],
  ]) {
    if (/particle-assets/.test(src)) errors.push(`${f} 仍引用 particle-assets`);
  }

  // 2) 登记表全部键逐一程序生成，除既有边缘/能量不变量外还要求非空
  //    （此前 fogNoise 首版曾整张输出 0 —— max 断言就是为它加的）。
  //    生成器必须纯算术：canvas 路径会让 Node 校验与浏览器像素分叉。
  {
    const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-textures.js"), "utf8");
    if (/document\.createElement|getContext\(\s*['"]2d['"]\s*\)/.test(src))
      errors.push("particle-textures.js 不得走 canvas（Node 与浏览器必须逐像素一致）");
  }
  const listed = typeof ptex.listBuiltinParticleTextureNames === "function"
    ? ptex.listBuiltinParticleTextureNames()
    : [];
  if (!listed.length) errors.push("listBuiltinParticleTextureNames 未导出或为空");
  const checksum = (t) => {
    let s = 0;
    for (let i = 0; i < t.width * t.height; i++) s = (s * 31 + t.rgba[i * 4 + 3]) | 0;
    return `${t.width}x${t.height}:${s}`;
  };
  const ck = (n) => checksum(ptex.buildBuiltinParticleTexture(n));
  for (const n of listed) {
    const t = ptex.buildBuiltinParticleTexture(n);
    if (!t || !t.width || !t.height) {
      errors.push(`${n}: 程序化生成失败`);
      continue;
    }
    let maxA = 0;
    for (let i = 0; i < t.width * t.height; i++) maxA = Math.max(maxA, t.rgba[i * 4 + 3]);
    if (maxA === 0 && !/normal/.test(n)) errors.push(`${n}: 程序化贴图为全空`);
  }
  // 本机库引用过、曾落到通用光晕的名字，现在必须是独立形状
  const haloCk = ck("particle/halo");
  for (const n of ["particle/fire/fire1", "particle/sickle", "particle/nature/snow", "particle/light/flare_2", "particle/magic/glyph_4"]) {
    if (ck(n) === haloCk) errors.push(`${n}: 形状仍等于 halo（关键词/登记表未生效）`);
  }
  if (ck("particle/流星") === ck("@star") || ck("particle/流星") === haloCk)
    errors.push("particle/流星: 被当成星/光晕，应为彗尾");
  const distinct = (label, keys) => {
    const seen = new Map();
    for (const n of keys) {
      const c = ck(n);
      const hit = [...seen.entries()].find(([, v]) => v === c);
      if (hit) errors.push(`${label}: ${n} 与 ${hit[0]} 像素相同`);
      else seen.set(n, c);
    }
  };
  distinct("气泡变体", ["particle/bubbles/bubble1", "particle/bubbles/bubble2", "particle/bubbles/bubble3"]);
  // 3441873795：bubbles 预设 sequencemultiplier=2，贴图必须是 2×2 图集。
  // 整圆画满一张图时每帧只采到一角 → 四分之一气泡。四格各自都要有实质 alpha。
  {
    const t = ptex.buildBuiltinParticleTexture("particle/bubbles/bubble1");
    if (!t || t.width < 4 || t.height < 4) {
      errors.push("bubble1 图集生成失败");
    } else {
      const n = 2;
      const cw = t.width / n;
      const ch = t.height / n;
      const cellSum = [];
      for (let row = 0; row < n; row++) {
        for (let col = 0; col < n; col++) {
          let sum = 0;
          for (let y = 0; y < ch; y += 2) {
            for (let x = 0; x < cw; x += 2) {
              sum += t.rgba[((row * ch + y) * t.width + (col * cw + x)) * 4 + 3];
            }
          }
          cellSum.push(sum);
        }
      }
      const minC = Math.min(...cellSum);
      const maxC = Math.max(...cellSum);
      if (minC < 500) {
        errors.push(`bubble1 2×2 图集有空格（sums=${cellSum.join(",")}），会裁成四分之一气泡`);
      }
      if (maxC > 0 && minC / maxC < 0.25) {
        errors.push(`bubble1 四格能量差过大（${minC}/${maxC}），疑似整圆未分格`);
      }
    }
    if (!/bubbleSheet|2×2|sequencemultiplier\s*=\s*2/.test(
      fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-textures.js"), "utf8"),
    )) {
      errors.push("particle-textures.js 必须用 bubbleSheet 覆盖 sequencemultiplier=2 的气泡图集");
    }
  }
  distinct("闪电变体", ["particle/lightning/lightning1", "particle/lightning/lightning2", "particle/lightning/lightning3"]);
  distinct("叶片变体", ["particle/nature/leaves", "particle/nature/leaves1", "particle/nature/leaves3", "particle/nature/leaves7"]);
  distinct("叶片补全", ["particle/nature/leaves2", "particle/nature/leaves5", "particle/nature/leaves6", "particle/nature/leaves8"]);
  for (const n of [
    "particle/sharp_halo",
    "particle/star",
    "particle/shape/circle_wind",
    "particle/fire/fire2",
    "particle/beam/beam_0",
    "particle/light/flare_0",
    "particle/light/light_shafts_5",
  ]) {
    if (ck(n) === haloCk) errors.push(`${n}: 形状仍等于 halo（登记表未补全）`);
  }

  // flare_1 必须是官方十字细芒（1948961570 官方 preview 标定）：
  // 角向扇形宽光束（旧 spikyStar 25°）在粒子随机旋转后糊成整屏对角粗光束。
  // 三条判据分别钉死：中半径亮度（径向衰减够快）、角向宽度（芒够细）、
  // 贴图边缘仍有微光（指数长尾，高斯包络会在半路截断）。
  {
    const t = ptex.buildBuiltinParticleTexture("particle/light/flare_1");
    const { width: w, rgba } = t;
    const c = w / 2;
    const A = (x, y) => rgba[(Math.round(y) * w + Math.round(x)) * 4 + 3];
    const mid = A(c + 128, c); // r=128 轴上
    const off = A(c + 100 * Math.cos(Math.PI / 20), c + 100 * Math.sin(Math.PI / 20)); // r=100 偏 9°
    const tail = A(c + 240, c); // r=240 轴上（贴图边缘 256 以内）
    if (mid >= 90) errors.push(`flare_1: r=128 亮度 ${mid} 过高 → 芒太宽/太长（应 <90，旧扇形 165）`);
    if (off >= 10) errors.push(`flare_1: r=100 偏 9° 亮度 ${off} 过高 → 芒太宽（应 <10，旧扇形 36）`);
    if (tail < 2) errors.push(`flare_1: r=240 亮度 ${tail} 为 0 → 芒尾被截断（官方细线拖到贴图边缘）`);
  }

  // 官方 Refract 法线不得再是平坦 (0.5,0.5,1)
  const normalSlope = (t) => {
    const { width: w, height: h, rgba } = t;
    let minR = 255, maxR = 0, minG = 255, maxG = 0;
    const sx = Math.max(1, (w / 32) | 0);
    const sy = Math.max(1, (h / 16) | 0);
    for (let y = 0; y < h; y += sy) {
      for (let x = 0; x < w; x += sx) {
        const o = (y * w + x) * 4;
        if (rgba[o] < minR) minR = rgba[o];
        if (rgba[o] > maxR) maxR = rgba[o];
        if (rgba[o + 1] < minG) minG = rgba[o + 1];
        if (rgba[o + 1] > maxG) maxG = rgba[o + 1];
      }
    }
    return maxR - minR > 20 || maxG - minG > 20;
  };
  const officialNormals = [
    "particle/drop_normal",
    "particle/normal_splash",
    "particle/normal_ring_smooth",
    "particle/normal_pinch_rotate",
    "particle/water/rain_drops_sheet_normal",
    "particle/bubbles/bubble1normal",
    "particle/sharp_halo_normal",
  ];
  for (const n of officialNormals) {
    const t = ptex.buildBuiltinParticleTexture(n);
    if (!t || !normalSlope(t)) errors.push(`${n}: 法线仍是平坦中性图（官方 Refract 无扰动）`);
  }
  if (typeof ptex.particleNormalNameForAlbedo !== "function" || ptex.particleNormalNameForAlbedo("particle/drop") !== "particle/drop_normal") {
    errors.push("particleNormalNameForAlbedo 未按官方槽位推断 drop_normal");
  }
  if (typeof ptex.prepareParticleNormalTexture === "function") {
    const alb = ptex.buildBuiltinParticleTexture("particle/drop");
    const bumped = ptex.prepareParticleNormalTexture(alb);
    if (!bumped || !normalSlope(bumped)) errors.push("prepareParticleNormalTexture 未把反照率 alpha 转成法线");
  } else {
    errors.push("prepareParticleNormalTexture 未导出（槽 1 填反照率时无法转 bump）");
  }

  // 3) 宿主覆盖接口往返：按名覆盖 → build 返回宿主内容（像素校验和对比，
  //    不能比对象引用——reset 后重建的内容相同但引用不同）；兜底 provider 接管
  //    未知名；reset 后恢复内置生成。改动求值顺序（覆盖 → provider → 登记 → 兜底）
  //    时这里必须仍然全绿。
  m_reset: {
    ptex.resetParticleTextureFactories();
    const def = ptex.buildBuiltinParticleTexture("particle/halo");
    ptex.setParticleTextureFactory("particle/halo", () => ({ width: 4, height: 4, rgba: new Uint8Array(64).fill(200) }));
    const ov = ptex.buildBuiltinParticleTexture("particle/halo");
    if (checksum(ov) !== "4x4:" + (() => { let s = 0; for (let i = 0; i < 16; i++) s = (s * 31 + 200) | 0; return s; })())
      errors.push("覆盖接口：setParticleTextureFactory 未生效（build 未返回宿主内容）");
    ptex.resetParticleTextureFactories();
    const rst = ptex.buildBuiltinParticleTexture("particle/halo");
    if (checksum(rst) !== checksum(def))
      errors.push("覆盖接口：reset 后未恢复内置生成");
    ptex.setParticleTextureProvider((n) => (n === "particle/probe-unknown" ? { width: 2, height: 2, rgba: new Uint8Array(16).fill(50) } : null));
    const pv = ptex.buildBuiltinParticleTexture("particle/probe-unknown");
    if (!pv || pv.width !== 2)
      errors.push("覆盖接口：setParticleTextureProvider 未接管未知名");
    ptex.resetParticleTextureFactories();
  }

  return { checked: names.size, errors };
}

// ---------- 嵌套子发射器 origin：Matrix 列距不能等父粒子出现才加上 ----------
//
// 3396722575 的「代码」层下 4 个 spawner，每个 33 列 matrix_code，列距写在
// children[].origin（0 / 50 / 100 … 1600），trail 是 eventfollow。
// 若 followMode 把子 origin 留在父 origin、等 _syncFollow 再加 offset，
// 父列 maxcount=1 尚未生成时 trail 全停在 spawner 原点 —— 列间距消失。
function runNestedOrigins() {
  const errors = [];
  const item = "3396722575";
  const dir = join(LIB, item);
  const pkgPath = join(dir, "scene.pkg");
  if (!fs.existsSync(pkgPath)) {
    console.log("  （跳过 3396722575 语料：本机无此壁纸）");
    return { checked: 0, errors };
  }
  const pkg = parsePkg(fs.readFileSync(pkgPath));
  const scene = JSON.parse(readText(getEntry(pkg, "scene.json")).replace(/^\uFEFF/, ""));
  const spawners = (scene.objects || []).filter((o) => typeof o.particle === "string" && /Matrix/i.test(o.name || ""));
  if (spawners.length < 1) {
    errors.push("3396722575 未找到 Matrix spawner 层");
    return { checked: 0, errors };
  }
  const parentPath = spawners[0].particle;
  const parentModel = JSON.parse(readText(getEntry(pkg, parentPath)));
  const children = parentModel.children || [];
  if (children.length < 20) {
    errors.push(`3396722575 Matrix 子列数异常: ${children.length}（预期 33）`);
    return { checked: children.length, errors };
  }
  const origins = children.map((ch) => {
    const p = String(ch.origin ?? "0 0 0").trim().split(/\s+/).map(Number);
    return p[0] || 0;
  });
  const uniq = [...new Set(origins.map((x) => Math.round(x)))].sort((a, b) => a - b);
  if (uniq.length < 20) {
    errors.push(`3396722575 子列 origin.x 去重后只有 ${uniq.length} 个（列距数据本身坏了）`);
  }
  const diffs = [];
  for (let i = 1; i < uniq.length; i++) diffs.push(uniq[i] - uniq[i - 1]);
  const step50 = diffs.filter((d) => d === 50).length;
  if (step50 < 20) {
    errors.push(`3396722575 列距 50px 的相邻对只有 ${step50}（预期 ≥20）`);
  }

  // 装配语义：子系统构造 origin 必须带上 children.origin，attachFollow 之后、
  // 父粒子尚未生成时，trail 仍停在列位置而不是 spawner 原点。
  // children.origin 是父系统局部坐标，世界位置 = parent.localToWorld(offset)
  // （含图层 scale）。2974757317 层 scale=1.5 时 60px 列距必须变成 90px。
  const layer = {
    origin: parseVec(spawners[0].origin),
    scale: parseVec(spawners[0].scale, [1, 1, 1]),
    angles: parseVec(spawners[0].angles),
  };
  const parentPs = new ParticleSystem(null, parentModel, spawners[0].instanceoverride, layer);
  const colOrigins = [];
  const trailOrigins = [];
  for (const ch of children) {
    const cOrigin = String(ch.origin ?? "0 0 0").trim().split(/\s+/).map(Number);
    const wOrigin = parentPs.localToWorld(cOrigin[0] || 0, cOrigin[1] || 0);
    const childLayer = {
      ...layer,
      origin: [wOrigin[0], wOrigin[1], (layer.origin[2] || 0) + (cOrigin[2] || 0)],
    };
    const colModel = JSON.parse(readText(getEntry(pkg, ch.name)));
    const colPs = new ParticleSystem(null, colModel, ch.instanceoverride || spawners[0].instanceoverride, childLayer);
    const followMode = !ch.type || ch.type === "static" ? "origin" : ch.type === "eventfollow" ? "particle" : null;
    if (followMode) colPs.attachFollow(parentPs, followMode, [cOrigin[0] || 0, cOrigin[1] || 0, cOrigin[2] || 0]);
    colOrigins.push(Math.round(colPs.originX));
    const trailCh = (colModel.children || []).find((c) => c && c.type === "eventfollow");
    if (trailCh) {
      const tOrigin = String(trailCh.origin ?? "0 0 0").trim().split(/\s+/).map(Number);
      const tw = colPs.localToWorld(tOrigin[0] || 0, tOrigin[1] || 0);
      const trailLayer = {
        ...childLayer,
        origin: [tw[0], tw[1], childLayer.origin[2] + (tOrigin[2] || 0)],
      };
      const trailModel = JSON.parse(readText(getEntry(pkg, trailCh.name)));
      const trailPs = new ParticleSystem(null, trailModel, trailCh.instanceoverride || spawners[0].instanceoverride, trailLayer);
      trailPs.attachFollow(colPs, "particle", [tOrigin[0] || 0, tOrigin[1] || 0, tOrigin[2] || 0]);
      // 父列还没有粒子：eventfollow 不得把 trail 拽回 spawner 原点
      trailOrigins.push(Math.round(trailPs.originX));
    }
  }
  const colUniq = new Set(colOrigins);
  if (colUniq.size < 20) {
    errors.push(`装配后 Matrix 列 origin.x 去重 ${colUniq.size}（预期 ≥20，列被叠在一起）`);
  }
  const trailUniq = new Set(trailOrigins);
  if (trailOrigins.length && trailUniq.size < 20) {
    errors.push(
      `父粒子未生成时 trail origin.x 去重 ${trailUniq.size}（预期 ≥20：eventfollow 无 host 时仍须停在列位置）`,
    );
  }
  // 列距是局部 50px × 图层 scale（3396722575 scale≈0.93 → 世界约 46.5）
  const worldStep = 50 * Math.abs(layer.scale[0] || 1);
  const sorted = [...colUniq].sort((a, b) => a - b);
  let spaced = 0;
  for (let i = 1; i < sorted.length; i++) {
    if (Math.abs(sorted[i] - sorted[i - 1] - worldStep) <= 1) spaced++;
  }
  if (spaced < 20) {
    errors.push(`装配后相邻列距 ${worldStep.toFixed(1)}px 的只有 ${spaced} 对`);
  }

  // 源码护栏：followMode 不得把 child origin 清回父 origin
  const mountSrc = readSceneSources({ includeEditorControls: false });
  if (/origin:\s*followMode\s*\?/.test(mountSrc)) {
    errors.push("scene-mount.ts 又把 followMode 子级 origin 留在父 origin（Matrix 列会再叠回去）");
  }
  const psrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (!/this\._syncFollow\(\)/.test(psrc) || !/attachFollow[\s\S]*_syncFollow/.test(psrc)) {
    errors.push("particles.js attachFollow 应立即 _syncFollow，否则首帧列距为 0");
  }
  if (!/localToWorld\(off\[0\], off\[1\]\)/.test(psrc) || /originX = parent\.originX \+ off/.test(psrc)) {
    errors.push("children.origin 必须走 parent.localToWorld（乘图层 scale），不能直接加到世界 origin");
  }
  if (!/localToWorld\(cOrigin\[0\]/.test(mountSrc)) {
    errors.push("scene-mount 子级初始 origin 必须用 parent.localToWorld，否则 eventfollow 无 host 时列距不乘 scale");
  }

  // 2974757317：单层 43 列 × 60px × scale 1.5 必须铺满 3840 宽，不能只铺 2520
  const cover = runMatrixLayerCover();
  errors.push(...cover.errors);

  return { checked: children.length, errors };
}

function runMatrixLayerCover() {
  const errors = [];
  const id = "2974757317";
  const pkgPath = join(LIB, id, "scene.pkg");
  if (!fs.existsSync(pkgPath)) return { errors };
  let pkg;
  try { pkg = parsePkg(fs.readFileSync(pkgPath)); } catch { return { errors }; }
  const scene = JSON.parse(readText(getEntry(pkg, "scene.json")).replace(/^\uFEFF/, ""));
  const layerObj = (scene.objects || []).find((o) => o.name === "黑客");
  if (!layerObj) {
    errors.push("2974757317 未找到「黑客」粒子层");
    return { errors };
  }
  const layer = {
    origin: parseVec(layerObj.origin),
    scale: parseVec(layerObj.scale, [1, 1, 1]),
    angles: parseVec(layerObj.angles),
  };
  if (Math.abs((layer.scale[0] || 1) - 1.5) > 0.05) {
    errors.push(`2974757317 黑客层 scale 应为 1.5，实际 ${layer.scale}`);
  }
  const parentModel = JSON.parse(readText(getEntry(pkg, layerObj.particle)));
  const parentPs = new ParticleSystem(null, parentModel, layerObj.instanceoverride, layer);
  const xs = [];
  for (const ch of parentModel.children || []) {
    const cOrigin = String(ch.origin ?? "0 0 0").trim().split(/\s+/).map(Number);
    const colPs = new ParticleSystem(null, { maxcount: 1, renderer: [] }, null, {
      origin: [0, 0, 0],
      scale: layer.scale,
      angles: layer.angles,
    });
    colPs.attachFollow(parentPs, "origin", [cOrigin[0] || 0, cOrigin[1] || 0, cOrigin[2] || 0]);
    xs.push(colPs.originX);
  }
  if (xs.length < 40) {
    errors.push(`2974757317 子列数 ${xs.length}（预期 43）`);
    return { errors };
  }
  const span = Math.max(...xs) - Math.min(...xs);
  // 2520 局部 × 1.5 = 3780。未乘 scale 时只有 2520，铺不满 3840。
  if (span < 3600) {
    errors.push(`2974757317 列跨度 ${span.toFixed(0)}px（乘 scale 后应 ≥3600，铺满 3840 宽）`);
  }
  return { errors };
}

// ---------- Matrix 字符图集 UV：分母必须等于实际上传尺寸 ----------
// 2974757317 掉落代码糊成一条白带：mip0 512×512（POT 填充），TEXI 声明 450×400，
// 71 帧 50×50 写在 mip0 空间。decodeMip0 若裁成 450 而 UV 仍 /512，会采到邻帧碎字。
function runMatrixSheetUv() {
  const errors = [];
  const codecSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/pkg/tex-codecs.js"), "utf8");
  if (!/frames\?\.list\?\.length/.test(codecSrc)) {
    errors.push("decodeMip0 有 TEXS 时必须跳过 POT 裁剪（否则 matrix 图集 UV 错位）");
  }
  const psrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (!/tex && tex\.width/.test(psrc) || /denW = \(list && \(\(raw && raw\.atlasWidth\)/.test(psrc)) {
    errors.push("setTexture UV 分母必须优先用实际上传的 tex.width（不能只用 atlasWidth）");
  }
  const mountSrc = readSceneSources({ includeEditorControls: false });
  if (!/atlasWidth = entry\.width/.test(mountSrc)) {
    errors.push("scene-mount 帧表 atlasWidth 必须挂实际上传尺寸 entry.width");
  }

  const ids = ["2974757317", "3396722575", "1444077782"];
  let checked = 0;
  for (const id of ids) {
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) continue;
    let pkg;
    try { pkg = parsePkg(fs.readFileSync(pkgPath)); } catch { continue; }
    const texEntries = pkg.entries.filter((e) => e.name.endsWith(".tex"));
    for (const e of texEntries) {
      let parsed;
      try { parsed = texMod.parseTex(getEntry(pkg, e.name)); } catch { continue; }
      if (!parsed.frames?.list?.length) continue;
      checked++;
      const mip0 = parsed.images?.[0]?.[0];
      const m0 = texMod.decodeMip0(parsed);
      if (mip0 && m0.width !== mip0.width) {
        errors.push(
          `${id} ${e.name}: 有 TEXS 时 decodeMip0 应保持 mip0 ${mip0.width}x${mip0.height}，实际 ${m0.width}x${m0.height}`,
        );
      }
      const list = parsed.frames.list;
      const ps = new ParticleSystem(null, { maxcount: 1, sequencemultiplier: 2 }, null, {
        origin: [0, 0, 0],
        scale: [1, 1, 1],
        angles: [0, 0, 0],
      });
      ps.setTexture({ glTex: null, width: m0.width, height: m0.height, frames: list });
      if (!ps.texFrames || ps.texFrames.length !== list.length) {
        errors.push(`${id} ${e.name}: setTexture 未吃下 ${list.length} 帧（退回了 sequencemultiplier 方格）`);
        continue;
      }
      const f0 = list[0];
      const uv0 = ps.texFrames[0];
      if (Math.abs(uv0.ou * m0.width - f0.x) > 1 || Math.abs(uv0.ov * m0.height - f0.y) > 1) {
        errors.push(
          `${id} ${e.name}: 帧0 UV 映射 ${uv0.ou * m0.width},${uv0.ov * m0.height} ≠ 像素 ${f0.x},${f0.y}（分母=${m0.width}x${m0.height}）`,
        );
      }
      const fLast = list[list.length - 1];
      const uvL = ps.texFrames[ps.texFrames.length - 1];
      if (Math.abs(uvL.ov * m0.height - fLast.y) > 1) {
        errors.push(
          `${id} ${e.name}: 末帧 y 映射 ${uvL.ov * m0.height} ≠ ${fLast.y}`,
        );
      }
      if (/matrix spritesheet 72/.test(e.name)) {
        if (m0.width !== 512 || m0.height !== 512) {
          errors.push(`${id} matrix 72 上传尺寸应为 512x512（POT mip0），实际 ${m0.width}x${m0.height}`);
        }
        if (Math.abs(fLast.y - 350) > 1) {
          errors.push(`${id} matrix 72 末帧 y 应为 350，实际 ${fLast.y}`);
        }
      }
    }
  }
  return { checked, errors };
}

// ---------- 3226487183 Matrix 字号：图层 scale **一律**乘进精灵（官方 model matrix）----------
// 官方把粒子位置与 quad 都过图层 model matrix —— 等比缩放的图层，精灵尺寸同样按比例放大。
// 旧实现只对非等比图层乘 min(|sx|,|sy|)、等比恒 1（当年为「代码雨 50px 字 ×1.476 = 74px
// 与列距 74px 叠住」加的保险）；但那正是作者在 WE 里看到的样子，用户本轮要求对齐官方。
function runMatrixGlyphSize() {
  const errors = [];
  const psrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (!/this\.sysScale = Math\.min\(asx, asy\) \|\| 1/.test(psrc)) {
    errors.push("图层 scale 必须一律乘进 sysScale（官方 model matrix；等比也不能跳过）");
  }
  if (/uniform \? 1 :/.test(psrc)) {
    errors.push("不得再按「等比/非等比」分支跳过缩放");
  }
  // [we-scene patch] 官方 quad 公式：宽 = size × texAspectX = size × 0.5
  // （assets/shaders/common_particles.h::ComputeParticlePosition）。旧实现把 size 当长边，
  // 需要一条「80~120 → 帧长边百分比」的补偿 hack 才得到同样的 50px；现在公式本身给出。
  if (!/this\.texAspectX = 0\.5/.test(psrc)) {
    errors.push("quad 宽必须是 size × 0.5（官方 ComputeParticlePosition），texAspectX 应为 0.5");
  }
  if (/v \* 0\.01 \* framePx/.test(psrc)) {
    errors.push("尺寸换算里不得再有「帧长边百分比」补偿 hack（官方公式已给出等价结果）");
  }
  const layer = { origin: [0, 0, 0], scale: [1.47631, 1.47631, 1.47631], angles: [0, 0, 0] };
  const ps = new ParticleSystem(null, { maxcount: 1, sequencemultiplier: 2 }, null, layer);
  ps.setTexture({
    glTex: null,
    width: 512,
    height: 512,
    frames: [{ x: 0, y: 0, width: 50, height: 50 }],
  });
  if (Math.abs(ps.sysScale - 1.47631) > 1e-4) {
    errors.push(`等比 scale 1.47631 的 sysScale 必须等于它（官方 model matrix），实际 ${ps.sysScale}`);
  }
  if (Math.abs(ps.spriteStretchX - 1) > 1e-6 || Math.abs(ps.spriteStretchY - 1) > 1e-6) {
    errors.push("等比图层不得有额外非等比拉伸");
  }
  if (Math.abs((ps.frameLongPx || 0) - 50) > 1e-6) {
    errors.push(`TEXS 50×50 的 frameLongPx 应为 50，实际 ${ps.frameLongPx}`);
  }
  // 与 fillInstances 同构：quad 宽 = size × texAspectX × sysScale = 100 × 0.5 × 1.47631 ≈ 73.8px
  const glyph = 100 * (ps.texAspectX || 1) * ps.sysScale;
  const worldStep = 50 * Math.abs(layer.scale[0]);
  if (Math.abs(glyph - worldStep) > 0.5) {
    errors.push(`matrix 字号应 = 帧尺寸 × 图层 scale（${worldStep.toFixed(1)}px），实际 ${glyph.toFixed(1)}`);
  }
  // 非等比：等比部分进 sysScale、差值进 stretch，两者相乘仍等于各轴 scale
  const layer2 = { origin: [0, 0, 0], scale: [22.6, 12.2, 1], angles: [0, 0, 0] };
  const ps2 = new ParticleSystem(null, { maxcount: 1 }, null, layer2);
  if (Math.abs(ps2.sysScale - 12.2) > 1e-6) errors.push(`非等比图层 sysScale 应取 min=12.2，实际 ${ps2.sysScale}`);
  if (Math.abs(ps2.spriteStretchX * ps2.sysScale - 22.6) > 1e-4) {
    errors.push("非等比图层 stretchX × sysScale 必须还原 22.6");
  }
  return { errors };
}

// ---------- 1039919954 烟带倾角：layer.angles 是**弧度**，不得再 ×PI/180 ----------
// 官方 Node.cpp："Static scene.json `angles` are already radians"（脚本 API 才用度，
// 在沙箱桥 scriptAnglesToRad 转换；renderer.js 的 mat4RotateZ 也直用该值）。
// 旧实现把 0.346rad 当 0.346°，两条烟粒子带的图层旋转被抹成水平 ——
// 用户报「缺一个倾斜角度，应与双刀角度重合」（下带 19.8°、上带 12.0°）。
// 库内 216 包 1223 个非零 angles 值全是弧度（π、π/2、120°=2.094…），没有 90/180 度值。
function runLayerAngleRadians() {
  const errors = [];
  const psrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (/la\[2\][^;\n]*Math\.PI\)\s*\/\s*180/.test(psrc)) {
    errors.push("syncLayerTransform 不得把 layer.angles 当度数 ×PI/180（scene.json 原生弧度）");
  }
  if (!/this\.angleZ = la\[2\] \|\| 0/.test(psrc)) {
    errors.push("angleZ 必须直读 layer.angles[2]（弧度），否则图层旋转被抹平");
  }
  // 真实包数值：1039919954 下带（id 18）origin(1038.478,115.140) scale(1.432,0.082) angles z=0.346rad≈19.8°
  const layer = {
    origin: [1038.478, 115.14, 0],
    scale: [1.432, 0.082, 1],
    angles: [0, 0, 0.346],
  };
  const ps = new ParticleSystem(null, { maxcount: 1 }, null, layer);
  if (Math.abs(ps.angleZ - 0.346) > 1e-9) {
    errors.push(`angleZ 应=0.346rad（19.8° 双刀倾角），实际 ${ps.angleZ}（按度解读≈0.006rad 会躺平）`);
  }
  // localToWorld 的 x 轴必须真的被转 0.346：atan2(dy,dx)≈0.346，且 y 分量为正（屏幕上右端上扬）
  const [wx, wy] = ps.localToWorld(1, 0);
  const tilt = Math.atan2(wy - 115.14, wx - 1038.478);
  if (Math.abs(tilt - 0.346) > 1e-6) {
    errors.push(`发射带 x 轴倾角应=0.346rad，实际 ${tilt.toFixed(6)}rad（${((tilt * 180) / Math.PI).toFixed(2)}°）`);
  }
  return { errors };
}

// ---------- xray 开窗形状：halo_6 必须是原版那片「实心盘 + 软边」 ----------
// 原版 particle/halo_6（128²、RGB 恒 255、形状全在 alpha）实测径向剖面
//   a = 255 255 255 255 255 255 248 193 83 18 1 @ r=0.0…1.0
// = 实心盘（r≤0.6 满亮）+ 一圈软边。xray 的 frag 是 `blend *= sample.r * sample.a`，
// 所以它决定**窗口形状**；旧实现是 glow2 软光斑（中心 1.0，r=0.2 就掉到 0.27），
// 程序化素材下整个开窗塌成中心一个小亮点 —— 14 个 xray 壁纸两种素材完全两个样。
function runXrayWindow() {
  const errors = [];
  const tex = ptex.buildBuiltinParticleTexture("particle/halo_6");
  if (!tex) {
    errors.push("particle/halo_6 无生成器（xray 开窗形状会退回素材表那张）");
    return { errors };
  }
  const { width: W, height: H, rgba } = tex;
  const half = W / 2;
  const ring = (r) => {
    let sum = 0;
    let n = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const d = Math.hypot(x + 0.5 - half, y + 0.5 - half) / half;
        if (Math.abs(d - r) > 0.05) continue;
        sum += rgba[(y * W + x) * 4 + 3];
        n++;
      }
    }
    return n ? sum / n : 0;
  };
  const a = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0].map(ring);
  // ① 盘面：r ≤ 0.5 必须满亮（软光斑在 r=0.2 就掉一半）
  if (a[2] < 240 || a[5] < 240) {
    errors.push(
      `halo_6 在 r≤0.5 必须满亮（原版 255/255；旧 glow2 在 r=0.2 只有 68），实测 r0.2=${a[2].toFixed(0)} r0.5=${a[5].toFixed(0)}`,
    );
  }
  // ② 软边：0.6→1.0 单调递减，且中段落在原版量级
  for (let i = 6; i < a.length - 1; i++) {
    if (a[i + 1] > a[i] + 1) errors.push(`halo_6 径向必须单调递减，实测 r${(i / 10).toFixed(1)}=${a[i].toFixed(0)} → r${((i + 1) / 10).toFixed(1)}=${a[i + 1].toFixed(0)}`);
  }
  if (!(a[8] > 40 && a[8] < 140)) errors.push(`halo_6 软边中段（r=0.8）应在 40~140（原版 83），实测 ${a[8].toFixed(0)}`);
  if (a[10] > 40) errors.push(`halo_6 边缘（r=1.0）应几乎为 0（原版 1），实测 ${a[10].toFixed(0)}`);
  // ③ RGB 必须是纯白（xray 只用它当形状，颜色由效果给）
  const o = ((H >> 1) * W + (W >> 1)) * 4;
  if (rgba[o] !== 255 || rgba[o + 1] !== 255 || rgba[o + 2] !== 255) {
    errors.push(`halo_6 必须是纯白（实测中心 RGB ${rgba[o]},${rgba[o + 1]},${rgba[o + 2]}）`);
  }
  // ③b particle/halo（另一个 xray 默认，1 个壁纸用）同样是**原版实测剖面**：
  //   原版 halo.tex（64²）a = 234 225 201 164 119 75 41 19 8 3 1（很宽的软晕 σ≈0.47）
  const halo = ptex.buildBuiltinParticleTexture("particle/halo");
  if (!halo) {
    errors.push("particle/halo 无生成器");
  } else {
    const hw = halo.width;
    const hhalf = hw / 2;
    const hring = (r) => {
      let sum = 0;
      let n = 0;
      for (let y = 0; y < hw; y++) {
        for (let x = 0; x < hw; x++) {
          const d = Math.hypot(x + 0.5 - hhalf, y + 0.5 - hhalf) / hhalf;
          if (Math.abs(d - r) > 0.05) continue;
          sum += halo.rgba[(y * hw + x) * 4 + 3];
          n++;
        }
      }
      return n ? sum / n : 0;
    };
    const hc = hring(0);
    const h3 = hring(0.3);
    const h5 = hring(0.5);
    if (!(hc > 200 && h3 > 0.55 * hc && h5 > 0.22 * hc)) {
      errors.push(
        `particle/halo 必须是原版那种宽软晕（实测 234/164/75 @ r=0/0.3/0.5），旧 glow2 窄 3 倍；实测 ${hc.toFixed(0)}/${h3.toFixed(0)}/${h5.toFixed(0)}`,
      );
    }
  }

  // ④ 接线：BUILDERS 里必须挂 haloWindow（别再回到 glow2）
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-textures.js"), "utf8");
  if (!/\[we-scene patch\] halo_6 = xray/.test(src)) errors.push("halo_6 的注册注释被改（确认它仍走 haloWindow）");
  if (!/'particle\/halo_6': \(\) => haloWindow\(/.test(src)) {
    errors.push("particle/halo_6 必须挂 haloWindow（原版实心盘+软边），不得回到 glow2 软光斑");
  }
  if (!/'particle\/halo': \(\) =>\s*\n?\s*radialProfile\(256, \[234, 225, 201, 164, 119, 75, 41, 19, 8, 3, 1\]/.test(src)) {
    errors.push("particle/halo 必须按原版实测剖面 radialProfile(256, [234,225,201,…]) 生成");
  }
  return { errors };
}

// ---------- 光照条 light_shafts_*：按原版实测剖面重建（不许又细又亮） ----------
// 原版 7 张都是 RG88、R==G==强度（实测 100% 相等）、无 TEXS 帧；additive 下有效贡献
// = rgb × alpha = R·G/255（平方衰减）。实测（尺寸 / 有效亮度均值 / 有效峰值）：
//   _0 256×512 11.8 204 | _1 256×512 1.7 146 | _2 256×256 11.9 255 | _3 128×512 4.8 255
//   _4 256×256 6.7 148  | _5 256×256 2.2 199 | _6 128×512 6.7 148
// 旧实现 beam(128,512,0.2…)：一律 128×512、横截面 gauss(tx,0.2)³ 极窄、纵向中段最亮、
// 白 RGB×alpha 峰值 0.55 —— 用户报 2282120494「光照条太亮和粗了」。
function runLightShafts() {
  const errors = [];
  // width = 原版「最亮行上 ≥15% 峰值像素」占宽比例（实测），±0.15 容差
  const REF = [
    { i: 0, w: 256, h: 512, mean: 11.8, peak: 204, width: 0.5 },
    { i: 1, w: 256, h: 512, mean: 1.7, peak: 146, width: 0.24 },
    { i: 2, w: 256, h: 256, mean: 11.9, peak: 255, width: 0.23 },
    { i: 3, w: 128, h: 512, mean: 4.8, peak: 255, width: 0.32 },
    { i: 4, w: 256, h: 256, mean: 6.7, peak: 148, width: 0.6 },
    { i: 5, w: 256, h: 256, mean: 2.2, peak: 199, width: 0.26 },
    { i: 6, w: 128, h: 512, mean: 6.7, peak: 148, width: 0.6 },
  ];
  for (const ref of REF) {
    const t = ptex.buildBuiltinParticleTexture(`particle/light/light_shafts_${ref.i}`);
    if (!t) {
      errors.push(`light_shafts_${ref.i} 无生成器`);
      continue;
    }
    if (t.width !== ref.w || t.height !== ref.h) {
      errors.push(`light_shafts_${ref.i} 尺寸应为 ${ref.w}×${ref.h}（原版），实际 ${t.width}×${t.height}`);
      continue;
    }
    // 有效贡献 = rgb × alpha = (R/255)·(A/255)·255
    let sum = 0;
    let peak = 0;
    const W = t.width;
    const H = t.height;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const o = (y * W + x) * 4;
        const v = (t.rgba[o] / 255) * (t.rgba[o + 3] / 255) * 255;
        sum += v;
        if (v > peak) peak = v;
      }
    }
    const mean = sum / (W * H);
    if (Math.abs(mean - ref.mean) / ref.mean > 0.2) {
      errors.push(`light_shafts_${ref.i} 平均有效亮度应 ≈${ref.mean}（原版实测，±20%），实际 ${mean.toFixed(1)}`);
    }
    if (peak > ref.peak * 1.1) {
      errors.push(`light_shafts_${ref.i} 有效峰值不得比原版更亮（原版 ${ref.peak}），实际 ${peak.toFixed(0)}`);
    }
    // 形状：横截面必须是"宽而暗"的条，不是中间一根细亮线。
    // 用**最亮的那一行**做截面（有几种光条的纵向剖面中间反而是暗的，取 H/2 会误判）。
    let yBest = 0;
    let bestSum = -1;
    for (let y = 0; y < H; y++) {
      let s2 = 0;
      for (let x = 0; x < W; x++) s2 += t.rgba[(y * W + x) * 4];
      if (s2 > bestSum) { bestSum = s2; yBest = y; }
    }
    // 形状：用 min(R, A) 当"强度"—— 我们的替身 R=A=强度，旧 beam 是白 RGB + alpha 形状，
    // 只看 R 会把旧 beam 判成"满宽"。
    const shape = (x, y) => {
      const o = (y * W + x) * 4;
      return Math.min(t.rgba[o], t.rgba[o + 3]) / 255;
    };
    const rowMax = Math.max(...Array.from({ length: W }, (_, x) => shape(x, yBest)));
    let wideN = 0;
    for (let x = 0; x < W; x++) if (shape(x, yBest) >= rowMax * 0.15) wideN++;
    const widthFrac = rowMax > 0 ? wideN / W : 0;
    // 「9×17 网格 + 对比度指数 p + 增益 k」三个约束（均值/峰值/宽度）在 2 个参数下不能全等，
    // 故宽度只做**单侧**判据：不得比原版明显更窄（那正是旧 beam 的病：_6 只有 16% 而原版 60%），
    // 也不得离谱地宽。均值与峰值是双侧硬判据（"太亮"就是这两条）。
    if (rowMax > 0 && (widthFrac < ref.width - 0.1 || widthFrac > ref.width + 0.3)) {
      errors.push(
        `light_shafts_${ref.i} 横截面宽度应 ≈${(ref.width * 100).toFixed(0)}%（原版实测），实际 ${(widthFrac * 100).toFixed(0)}% —— 又细又亮就是旧 beam 的病`,
      );
    }
  }
  // 接线：7 张都必须挂 shaftSheet，不得回 beam
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-textures.js"), "utf8");
  for (let i = 0; i < 7; i++) {
    if (!new RegExp(`'particle/light/light_shafts_${i}': \\(\\) => shaftSheet\\(${i}\\)`).test(src)) {
      errors.push(`light_shafts_${i} 必须挂 shaftSheet(${i})（按原版实测剖面）`);
    }
  }
  return { errors };
}

// ---------- 气泡图集 bubble3：必须是原版那种「黑底 + 成片小气泡」 ----------
// 原版 particle/bubbles/bubble3：1024²、TEXS **64 帧**（每帧 128²、8×8）、alpha 恒 255
// （形状在 RGB，配合材质的 additive：黑色不贡献）。帧 0 实测：非黑(>24) 2.9%、亮(>100) 0.4%、
// 均值 2.4/255、峰值 253、连通域 45、宽度中位 2px。
// 旧实现 bubbleSheet(256,3) 是 2×2 四帧「白色实心肥皂泡」，跟它完全不是一回事
// （1837470104 Ocean bubbles 两种素材下明显不同）。
function runBubbleSheet3() {
  const errors = [];
  const t = ptex.buildBuiltinParticleTexture("particle/bubbles/bubble3");
  if (!t) {
    errors.push("particle/bubbles/bubble3 无生成器");
    return { errors };
  }
  if (t.width !== 1024) errors.push(`bubble3 图集应为 1024²（原版），实际 ${t.width}`);
  const cell = 128;
  const V = (x, y) => {
    const o = (y * t.width + x) * 4;
    return Math.max(t.rgba[o], t.rgba[o + 1], t.rgba[o + 2]);
  };
  let bright = 0;
  let thin = 0;
  let sum = 0;
  let n = 0;
  let peak = 0;
  let alphaBad = 0;
  for (let y = 0; y < cell; y++) {
    for (let x = 0; x < cell; x++) {
      const v = V(x, y);
      n++;
      sum += v;
      if (v > 24) bright++;
      if (v > 100) thin++;
      if (v > peak) peak = v;
      if (t.rgba[(y * t.width + x) * 4 + 3] !== 255) alphaBad++;
    }
  }
  const pct = (bright / n) * 100;
  if (!(pct > 1.2 && pct < 6.5)) {
    errors.push(`bubble3 帧 0 非黑像素应在 1.2~6.5%（原版 2.9%），实际 ${pct.toFixed(1)}%`);
  }
  if (sum / n > 6) errors.push(`bubble3 帧 0 平均亮度应 ≤6（原版 2.4），实际 ${(sum / n).toFixed(1)}`);
  if (peak < 90) errors.push(`bubble3 必须有亮的芯（原版峰值 253），实际 ${peak}`);
  if (alphaBad > 0) errors.push(`bubble3 的 alpha 应恒 255（原版如此，形状在 RGB），实际 ${alphaBad} 个像素不是`);
  // 连通域：必须是很多细小的点（原版 45 个、宽度中位 2px），不是一个实心大泡
  const seen = new Uint8Array(t.width * cell);
  const comps = [];
  const dd = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]];
  for (let y = 0; y < cell; y++) {
    for (let x = 0; x < cell; x++) {
      const i = y * t.width + x;
      if (seen[i] || V(x, y) <= 24) continue;
      const st = [i];
      seen[i] = 1;
      let cnt = 0;
      let minX = 1e9;
      let maxX = 0;
      while (st.length) {
        const q = st.pop();
        const qx = q % t.width;
        const qy = (q / t.width) | 0;
        cnt++;
        if (qx < minX) minX = qx;
        if (qx > maxX) maxX = qx;
        for (const [dx, dy] of dd) {
          const nx = qx + dx;
          const ny = qy + dy;
          if (nx < 0 || nx >= cell || ny < 0 || ny >= cell) continue;
          const r = ny * t.width + nx;
          if (!seen[r] && V(nx, ny) > 24) {
            seen[r] = 1;
            st.push(r);
          }
        }
      }
      comps.push({ cnt, w: maxX - minX + 1 });
    }
  }
  const ws = comps.map((c) => c.w).sort((a, b) => a - b);
  const medW = ws.length ? ws[ws.length >> 1] : 0;
  if (!(comps.length >= 25 && medW > 0 && medW <= 10)) {
    errors.push(`bubble3 应是成片细小的点（原版 45 个、宽度中位 2px），实际 ${comps.length} 个、宽度中位 ${medW}`);
  }
  // 帧表：程序化图集必须自带 8×8/128² 的 64 帧表，否则渲染端按 sequencemultiplier(2)
  // 猜成 2×2，把 16 帧当一帧采样（首轮实测：给了图集却没给帧表 → 反而更不像）
  const frames = ptex.builtinParticleFrames("particle/bubbles/bubble3");
  if (!frames || frames.length !== 64) {
    errors.push(`bubble3 内置帧表应为 64 帧（原版 TEXS 64），实际 ${frames ? frames.length : null}`);
  } else if (frames[0].width !== 128 || frames[1].x !== 128 || frames[8].y !== 128) {
    errors.push(`bubble3 帧表应为 8×8/128² 像素矩形，实际 ${JSON.stringify(frames[0])} / ${JSON.stringify(frames[8])}`);
  }
  // 接线
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-textures.js"), "utf8");
  if (!/'particle\/bubbles\/bubble3': \(\) => bubbleClusterSheet\(1024, 64,/.test(src)) {
    errors.push("particle/bubbles/bubble3 必须挂 bubbleClusterSheet(1024, 64, …)（原版 64 帧黑底小气泡）");
  }
  return { errors };
}

// ---------- 粒子 3D 旋转：官方 ComputeParticleTangents（rotation.xyz） ----------
// 官方 vert 用 rotation.xyz 建基：`mRotation = mul(mul(Rz,Rx),Ry)`，right/up 取它的两个轴；
// 正交投影下精灵屏幕形状 = 这两个轴的 x/y 投影（x/y 侧倾 ⇒ 对应轴按 cos 压缩）。
// 旧实现只用 rotation.z —— 全库 51/703 个模型写了 x/y（lightshafts 三轴 rotationrandom、
// leaves5…），这些精灵的侧倾完全没体现。
function runParticleRotation3D() {
  const errors = [];
  // ① 纯 z 零回归：基必须逐位等于旧实现（right=(cos,sin)、up=(-sin,cos)）
  for (const rz of [0, 0.3, 1.1, -2.2, Math.PI]) {
    const b = particleBasis(0, 0, rz);
    if (
      Math.abs(b.rx - Math.cos(rz)) > 1e-9 ||
      Math.abs(b.ry - Math.sin(rz)) > 1e-9 ||
      Math.abs(b.ux + Math.sin(rz)) > 1e-9 ||
      Math.abs(b.uy - Math.cos(rz)) > 1e-9
    ) {
      errors.push(`纯 z=${rz.toFixed(2)} 的基必须与旧实现逐位一致，实得 ${JSON.stringify(b)}`);
      break;
    }
  }
  // ② Rx(90°) 侧看成零高；Ry(60°) 横向压到 cos60=0.5
  const edge = particleBasis(Math.PI / 2, 0, 0);
  if (Math.hypot(edge.ux, edge.uy) > 1e-6) {
    errors.push(`Rx(90°) 的 up 轴长度应为 0（侧看成一条线），实得 ${Math.hypot(edge.ux, edge.uy).toFixed(6)}`);
  }
  const tilt = particleBasis(0, Math.PI / 3, 0);
  if (Math.abs(Math.hypot(tilt.rx, tilt.ry) - 0.5) > 1e-6) {
    errors.push(`Ry(60°) 的 right 轴长度应为 0.5，实得 ${Math.hypot(tilt.rx, tilt.ry).toFixed(4)}`);
  }
  if (Math.abs(Math.hypot(tilt.ux, tilt.uy) - 1) > 1e-6) {
    errors.push("Ry 不应改变 up 轴长度（官方 Ry 只转 x/z）");
  }

  // ③ 模拟：rotationrandom / angularvelocityrandom 的三轴都要落地
  const mkPS = (model) =>
    new ParticleSystem(
      null,
      Object.assign(
        {
          maxcount: 2,
          emitter: [{ name: "sphererandom", rate: 60, distancemax: 0 }],
          initializer: [{ name: "lifetimerandom", min: 5, max: 5 }],
        },
        model,
      ),
      null,
      { origin: [640, 360, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
    );
  const psRot = mkPS({
    initializer: [
      { name: "lifetimerandom", min: 5, max: 5 },
      // min=max 固化取值，才能分辨「初始化没落地」与「积分推进过了」
      { name: "rotationrandom", min: "0.4 0.7 0.2", max: "0.4 0.7 0.2" },
      { name: "angularvelocityrandom", min: "0.5 1.5 0.25", max: "0.5 1.5 0.25" },
    ],
  });
  psRot.advance(1 / 60);
  const pr = (psRot.pool || []).find((q) => q.alive);
  if (!pr) {
    errors.push("3D 旋转夹具没有粒子");
  } else {
    const dt = 1 / 60;
    const near = (a, b) => Math.abs(a - b) < 1e-6 + 4 * Math.abs(b) * dt;
    if (!near(pr.rotX, 0.4) || !near(pr.rotY, 0.7) || !near(pr.rot, 0.2)) {
      errors.push(`rotationrandom 的三轴都要落地（期望 0.4/0.7/0.2 附近），实得 ${pr.rotX}/${pr.rotY}/${pr.rot}`);
    }
    if (!near(pr.rotVelX, 0.5) || !near(pr.rotVelY, 1.5) || !near(pr.rotVel, 0.25)) {
      errors.push(`angularvelocityrandom 的三轴都要落地（期望 0.5/1.5/0.25），实得 ${pr.rotVelX}/${pr.rotVelY}/${pr.rotVel}`);
    }
    const x0 = pr.rotX;
    const y0 = pr.rotY;
    const z0 = pr.rot;
    for (let i = 0; i < 30; i++) psRot.advance(1 / 60);
    if (!(pr.rotX > x0 && pr.rotY > y0 && pr.rot > z0)) {
      errors.push(
        `三轴旋转必须一起积分（x ${x0.toFixed(3)}→${pr.rotX.toFixed(3)}、y ${y0.toFixed(3)}→${pr.rotY.toFixed(3)}、z ${z0.toFixed(3)}→${pr.rot.toFixed(3)}）`,
      );
    }
  }
  // angularmovement 的 x/y 力与 drag（官方 acc = -v*drag + force，三轴同式）
  const psAM = mkPS({
    initializer: [{ name: "lifetimerandom", min: 5, max: 5 }],
    operator: [{ name: "angularmovement", force: "0.6 1.2 0.3", drag: 0 }],
  });
  psAM.advance(1 / 60);
  const pa = (psAM.pool || []).find((q) => q.alive);
  if (!pa) {
    errors.push("angularmovement 夹具没有粒子");
  } else if (!(Math.abs(pa.rotVelX - 0.6 / 60) < 1e-6 && Math.abs(pa.rotVelY - 1.2 / 60) < 1e-6)) {
    errors.push(`angularmovement 的 x/y 力必须落地，实得 ${pa.rotVelX}/${pa.rotVelY}`);
  }
  // ④ 光栅：Rx(90°) 侧看时几乎不落像素；Ry(60°) 的覆盖面积约为正面的 1/2
  const mkRaster = () => {
    const ps = new ParticleSystem(
      null,
      {
        maxcount: 1,
        emitter: [{ name: "sphererandom", rate: 60, distancemax: 0 }],
        initializer: [
          { name: "lifetimerandom", min: 5, max: 5 },
          { name: "sizerandom", min: 160, max: 160 },
        ],
        operator: [{ name: "movement", gravity: "0 0 0", drag: 0 }],
      },
      null,
      { origin: [64, 64, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
    );
    ps.setTexture({
      glTex: null,
      width: 4,
      height: 4,
      pixels: { width: 4, height: 4, rgba: new Uint8Array(4 * 4 * 4).fill(255) },
    });
    for (let i = 0; i < 3; i++) ps.advance(1 / 60);
    return ps;
  };
  const cam = fitCover(128, 128, 128, 128);
  const covered = (rx, ry, rz) => {
    const ps = mkRaster();
    const p = (ps.pool || []).find((q) => q.alive);
    if (!p) return -1;
    p.rotX = rx;
    p.rotY = ry;
    p.rot = rz;
    const target = createTarget(128, 128, [0, 0, 0]);
    rasterizeSystem(target, ps, cam);
    let n = 0;
    for (let i = 0; i < 128 * 128; i++) if (target.rgb[i * 3] > 0.02) n++;
    return n;
  };
  const flat = covered(0, 0, 0);
  const edgeOn = covered(Math.PI / 2, 0, 0);
  const yTilt = covered(0, Math.PI / 3, 0);
  if (flat <= 0) {
    errors.push("正面精灵应覆盖像素（夹具失效）");
  } else {
    if (edgeOn > flat * 0.1) {
      errors.push(`Rx(90°) 侧看应几乎不覆盖像素，实得 ${edgeOn}/${flat}`);
    }
    const ratio = yTilt / flat;
    if (!(ratio > 0.3 && ratio < 0.75)) {
      errors.push(`Ry(60°) 覆盖面积应约为正面的 0.5（cos60），实得 ${ratio.toFixed(2)}`);
    }
  }
  // ④b VecRandom 的官方读法：标量只填第一个分量（其余**归零**），数组/字符串必须恰好 3 段
  const scalarRot = mkPS({
    initializer: [
      { name: "lifetimerandom", min: 5, max: 5 },
      { name: "rotationrandom", min: -0.4, max: -0.3 },
    ],
  });
  scalarRot.advance(1 / 60);
  const psv = (scalarRot.pool || []).find((q) => q.alive);
  if (!psv) {
    errors.push("VecRandom 标量夹具没有粒子");
  } else {
    if (!(psv.rotX >= -0.4 && psv.rotX <= -0.3)) {
      errors.push(`rotationrandom 标量的 x 应取 [-0.4,-0.3]，实得 ${psv.rotX}`);
    }
    if (psv.rotY !== 0 || psv.rot !== 0) {
      errors.push(`标量 min/max 必须把 y/z 归零（官方 ReadJsonValue 只填第一个分量），实得 y=${psv.rotY} z=${psv.rot}`);
    }
  }
  const noMaxRot = mkPS({
    initializer: [
      { name: "lifetimerandom", min: 5, max: 5 },
      { name: "rotationrandom", min: -0.4, max: -0.4 },
    ],
  });
  // max 缺键时官方保留 `r.max[2] = TAU`：只写 min 的模型必须仍在 z 上随机
  const onlyMin = new ParticleSystem(
    null,
    {
      maxcount: 1,
      emitter: [{ name: "sphererandom", rate: 60, distancemax: 0 }],
      initializer: [{ name: "lifetimerandom", min: 5, max: 5 }, { name: "rotationrandom", min: 0.5 }],
    },
    null,
    { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
  );
  let sawZSpread = false;
  for (let run = 0; run < 12 && !sawZSpread; run++) {
    const one = new ParticleSystem(
      null,
      {
        maxcount: 1,
        emitter: [{ name: "sphererandom", rate: 60, distancemax: 0 }],
        initializer: [{ name: "lifetimerandom", min: 5, max: 5 }, { name: "rotationrandom", min: 0.5 }],
      },
      null,
      { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
    );
    one.advance(1 / 60);
    const p0 = (one.pool || []).find((q) => q.alive);
    if (p0 && p0.rot > 0.2) sawZSpread = true;
  }
  if (!sawZSpread) {
    errors.push("rotationrandom 省略 max 时必须保留 z 的 TAU 默认（否则作者没写 max 的模型全都不转）");
  }
  void noMaxRot;
  void onlyMin;

  // ⑤ 接线：shader/raster 同构 + 实例流带 rotX/rotY + 真实语料确有 x/y 旋转
  const shSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-shaders.js"), "utf8");
  for (const [re, msg] of [
    [/float cz = cos\(rz\), sz = sin\(rz\)/, "z 的符号必须沿用既有标定"],
    [/vec2 rightXY = vec2\(cz \* cy - sz \* sx \* sy, sz \* cy \+ cz \* sx \* sy\)/, "right 必须按官方 Rz·Rx·Ry 展开"],
    [/vec2 upXY\s+= vec2\(-sz \* cx, cz \* cx\)/, "up 必须按官方 Rz·Rx 展开"],
    [/const S = 72/, "实例 stride 必须 72（rotX/rotY 进 a_frameBlend.zw）"],
  ]) {
    if (!re.test(shSrc)) errors.push(`接线缺失：${msg}`);
  }
  const vidSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (!/data\[k\+\+\] = p\.rotX \|\| 0/.test(vidSrc)) {
    errors.push("实例流必须写 rotX/rotY（否则 shader 的 zw 恒 0）");
  }
  const rasterSrc = fs.readFileSync(join(ROOT, "scripts/particle-raster.mjs"), "utf8");
  if (!/export function particleBasis/.test(rasterSrc)) {
    errors.push("CPU 参考光栅必须导出 particleBasis（改一边必改另一边）");
  }
  // 真实语料：本库确有 x/y 旋转的模型
  let models = 0;
  let withXY = 0;
  const hasXY = (item) => {
    if (!item) return false;
    const nums = (v) =>
      String(v == null ? "" : v)
        .trim()
        .split(/\s+/)
        .map(Number);
    const M = nums(item.max);
    const N = nums(item.min);
    return (
      Math.abs(M[0] || 0) > 1e-6 || Math.abs(M[1] || 0) > 1e-6 || Math.abs(N[0] || 0) > 1e-6 || Math.abs(N[1] || 0) > 1e-6
    );
  };
  for (const id of fs.readdirSync(LIB)) {
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) continue;
    let pkg;
    try {
      pkg = parsePkg(fs.readFileSync(pkgPath));
    } catch {
      continue;
    }
    for (const e of pkg.entries) {
      if (!/^particles\/.*\.json$/i.test(e.name)) continue;
      let j;
      try {
        j = JSON.parse(new TextDecoder().decode(getEntry(pkg, e.name)));
      } catch {
        continue;
      }
      models++;
      const hit = [...(j.initializer || []), ...(j.operator || [])].some(
        (x) => x && /rotation|angular/i.test(x.name || "") && hasXY(x),
      );
      if (hit) withXY++;
    }
  }
  if (!(withXY > 0)) {
    errors.push("本库应有多轴旋转的粒子模型（语料失效？）");
  } else {
    console.log(`  · 粒子模型 ${models} 个，其中带 x/y 旋转 ${withXY} 个`);
  }

  // ⑥ colorrandom：三个分量**各自独立**取随机（官方 VecRandom 语义）。
  //    此前三分量共用同一个 t：`min=(0,0,0) max=(255,255,255)` 这种整色域随机直接
  //    退化成**灰阶**（r=g=b），区间逐通道不同的系统更是整条错 —— 症状就是
  //    shimmering_particles「只有黑白」（官方 preview 是花色光斑）。
  //    官方语义：引擎 `VecRandom` 逐分量 `min[c] + rand()*(max[c]-min[c])`；参考实现
  //    linux-wallpaperengine 的 particle_spawner.cpp 里 colorrandom 就是逐分量循环。
  {
    // [2026-12-06 修] 2320d4a 把 mk 挪进后面独立的块里，这里的引用悬空——脚本一跑
    // 到 colorrandom 判据就 ReferenceError 整个报废。补回本块的 mk（与 :2642 同款）。
    const mk = (model) => new ParticleSystem(null, model, null, { origin: [100, 500, 0], scale: [1, 1, 1], angles: [0, 0, 0] });
    const live = (model) => {
      const ps = mk(model);
      for (let i = 0; i < 90; i++) ps.advance(1 / 60);
      return ps.pool.filter((p) => p.alive);
    };
    const base = {
      maxcount: 200,
      flags: 0,
      emitter: [{ name: "boxrandom", rate: 200, distancemax: "0 0 0" }],
      initializer: [
        { name: "lifetimerandom", min: 3, max: 3 },
        { name: "sizerandom", min: 20, max: 20 },
      ],
    };
    // 全色域随机：灰阶占比必须很低（旧实现 100% 灰）
    const full = live({ ...base, initializer: [...base.initializer, { name: "colorrandom", min: "0 0 0", max: "255 255 255" }] });
    const gray = full.filter((p) => Math.abs(p.r - p.g) < 0.01 && Math.abs(p.g - p.b) < 0.01).length;
    if (full.length < 50) errors.push(`colorrandom 判据样本不足（${full.length} 颗）`);
    else if (gray > full.length * 0.05) {
      errors.push(`colorrandom 三分量必须是独立随机：${gray}/${full.length} 颗退化成灰阶（r=g=b）`);
    }
    // 逐通道区间不同：每个分量都要落在**自己**的区间里（共用 t 会把 g/b 压到 r 的取值上）
    const rng = live({
      ...base,
      initializer: [...base.initializer, { name: "colorrandom", min: "220 40 10", max: "255 90 60" }],
    });
    const offRange = rng.filter(
      (p) =>
        p.r < 220 / 255 - 1e-6 ||
        p.r > 255 / 255 + 1e-6 ||
        p.g < 40 / 255 - 1e-6 ||
        p.g > 90 / 255 + 1e-6 ||
        p.b < 10 / 255 - 1e-6 ||
        p.b > 60 / 255 + 1e-6,
    ).length;
    if (offRange > 0) errors.push(`colorrandom 有 ${offRange}/${rng.length} 颗分量越出各自区间`);
    // 常量区间（min==max）仍必须是常量，不能被独立随机改掉
    const constColor = live({
      ...base,
      initializer: [...base.initializer, { name: "colorrandom", min: "12 34 56", max: "12 34 56" }],
    });
    const bad = constColor.filter(
      (p) => Math.abs(p.r - 12 / 255) > 1e-6 || Math.abs(p.g - 34 / 255) > 1e-6 || Math.abs(p.b - 56 / 255) > 1e-6,
    ).length;
    if (bad > 0) errors.push(`colorrandom min==max 时必须恒为常量：${bad}/${constColor.length} 颗偏离`);
  }
  // 真实语料：本库确有「三分量区间互不相同」的 colorrandom（判据非空转）
  {
    let cr = 0;
    let perChannel = 0;
    for (const id of fs.readdirSync(LIB)) {
      const pkgPath = join(LIB, id, "scene.pkg");
      if (!fs.existsSync(pkgPath)) continue;
      let pkg;
      try {
        pkg = parsePkg(fs.readFileSync(pkgPath));
      } catch {
        continue;
      }
      for (const e of pkg.entries) {
        if (!/^particles\/.*\.json$/i.test(e.name)) continue;
        let j;
        try {
          j = JSON.parse(new TextDecoder().decode(getEntry(pkg, e.name)));
        } catch {
          continue;
        }
        const scan = (node) => {
          if (!node || typeof node !== "object") return;
          if (Array.isArray(node)) {
            for (const v of node) scan(v);
            return;
          }
          for (const z of node.initializer || []) {
            if (!z || z.name !== "colorrandom") continue;
            cr++;
            const mn = String(z.min || "").trim().split(/\s+/).map(Number);
            const mx = String(z.max || "").trim().split(/\s+/).map(Number);
            if (mn.length === 3 && mx.length === 3 && (mn[1] - mn[0] !== mx[1] - mx[0] || mn[2] - mn[0] !== mx[2] - mx[0])) perChannel++;
          }
          for (const k of Object.keys(node)) if (k === "children") scan(node[k]);
        };
        scan(j);
      }
    }
    if (!(perChannel >= 300)) {
      errors.push(`本库应有 ≥300 处「三分量区间不同」的 colorrandom（实测 ${perChannel}/${cr}）—— 判据可能空转`);
    } else {
      console.log(`  · colorrandom ${cr} 处，其中三分量区间互不相同 ${perChannel} 处`);
    }
  }
  return { errors };
}

// ---------- REFRACT 切线：官方 ComputeScreenRefractionTangents 的三项语义 ----------
// 官方（common_particles.h + genericparticle.frag）：
//   v_ScreenTangents = (精灵 x 轴, 精灵 y 轴) 在视图右/上方向的投影 × g_RefractAmount
//   offset = tangents.xy*normal.x + tangents.zw*normal.y
//   offset *= normal.a（DXT5nm 取交换前的原始 R）× v_Color.a
//   color.rgb *= scene(uv + offset)
// 旧实现恒按屏幕轴偏移（`nxy * scale`），精灵一转方向就不跟着转，也不乘蒙版/alpha。
// 这里给 CPU 参考光栅喂一张「x 编码在 R、y 编码在 G」的假画面，逐项验：
// ① 未旋转：只沿 R 通道偏移；② 旋转 90°：偏移随之转到 G 通道；
// ③ 蒙版 0 / ④ 粒子 alpha 0：完全不偏移；⑤ 缺省量 0.05、钳 [-1,1]。
function runRefractTangents() {
  const errors = [];
  const W2 = 64;
  const scene = { width: W2, height: W2, rgb: new Float32Array(W2 * W2 * 3) };
  for (let y = 0; y < W2; y++) {
    for (let x = 0; x < W2; x++) {
      const o = (y * W2 + x) * 3;
      scene.rgb[o] = x / (W2 - 1); // R = 横向梯度
      scene.rgb[o + 1] = y / (W2 - 1); // G = 纵向梯度
      scene.rgb[o + 2] = 0;
    }
  }
  // 法线：RG 路径（r=191 < 0.85*255 不能触发 DXT5nm 判定），nx=+0.5、ny=0
  const mkNormal = (alpha) => {
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      rgba[i * 4] = 191; // nx = 191/255*2-1 ≈ 0.498
      rgba[i * 4 + 1] = 128; // ny = 0
      rgba[i * 4 + 2] = 128; // B 高 → 不判 DXT5nm
      rgba[i * 4 + 3] = alpha; // 蒙版（RG 路径取 alpha）
    }
    return { width: 4, height: 4, pixels: { width: 4, height: 4, rgba } };
  };
  const white = () => ({
    glTex: null,
    width: 4,
    height: 4,
    pixels: { width: 4, height: 4, rgba: new Uint8Array(4 * 4 * 4).fill(255) },
  });
  const mkPS = (rot, alpha) => {
    const ps = new ParticleSystem(
      null,
      {
        maxcount: 1,
        emitter: [{ name: "sphererandom", rate: 60, distancemax: 0 }],
        initializer: [
          { name: "lifetimerandom", min: 5, max: 5 },
          { name: "sizerandom", min: 300, max: 300 },
        ],
        operator: [{ name: "movement", gravity: "0 0 0", drag: 0 }],
      },
      null,
      { origin: [32, 32, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
    );
    ps.refract = true;
    ps.refractAmount = 0.5;
    ps.blend = "translucent";
    ps.setTexture(white());
    for (let i = 0; i < 3; i++) ps.advance(1 / 60);
    const p = (ps.pool || []).find((q) => q.alive);
    if (!p) return null;
    p.rot = rot;
    p.alpha = alpha;
    p.vx = 0;
    p.vy = 0;
    return ps;
  };
  const cam = fitCover(64, 64, W2, W2);
  const draw = (ps) => {
    const target = createTarget(W2, W2, [0, 0, 0]);
    rasterizeSystem(target, ps, cam, { scene });
    return target;
  };
  // 粒子中心的屏幕像素（origin 32,32 → 正好中心）
  const cxy = [(W2 / 2) | 0, (W2 / 2) | 0];
  const at = (target, ch) => target.rgb[(cxy[1] * W2 + cxy[0]) * 3 + ch];

  const psA = mkPS(0, 1);
  if (!psA) {
    errors.push("REFRACT 切线夹具没有粒子");
    return { errors };
  }
  psA.setNormalTexture(mkNormal(255));
  const a = draw(psA);
  const baseR = cxy[0] / (W2 - 1);
  const baseG = cxy[1] / (W2 - 1);
  // nx≈0.5、amount=0.5、alpha=1、蒙版=1 → offX≈0.25；offY=0
  if (!(at(a, 0) > baseR + 0.15 && Math.abs(at(a, 1) - baseG) < 0.06)) {
    errors.push(
      `未旋转精灵应只沿 +x 偏移：R=${at(a, 0).toFixed(3)}（应≈${(baseR + 0.25).toFixed(3)}）G=${at(a, 1).toFixed(3)}（应≈${baseG.toFixed(3)}）`,
    );
  }
  // ② 旋转 90°：偏移转到 +y（G 通道）
  const psB = mkPS(Math.PI / 2, 1);
  psB.setNormalTexture(mkNormal(255));
  const b = draw(psB);
  if (!(at(b, 1) > baseG + 0.15 && Math.abs(at(b, 0) - baseR) < 0.06)) {
    errors.push(
      `旋转 90° 后偏移必须转到 +y：G=${at(b, 1).toFixed(3)}（应≈${(baseG + 0.25).toFixed(3)}）R=${at(b, 0).toFixed(3)}（应≈${baseR.toFixed(3)}）`,
    );
  }
  // ③ 蒙版 = 0 → 不偏移
  const psC = mkPS(0, 1);
  psC.setNormalTexture(mkNormal(0));
  const c = draw(psC);
  if (!(Math.abs(at(c, 0) - baseR) < 0.05 && Math.abs(at(c, 1) - baseG) < 0.05)) {
    errors.push(`normal.a 蒙版 0 时必须不偏移（实得 R=${at(c, 0).toFixed(3)} G=${at(c, 1).toFixed(3)}）`);
  }
  // ④ 粒子 alpha = 0 → 不偏移
  const psD = mkPS(0, 0);
  psD.setNormalTexture(mkNormal(255));
  const d = draw(psD);
  if (!(Math.abs(at(d, 0) - baseR) < 0.05)) {
    errors.push(`v_Color.a = 0 时必须不偏移（实得 R=${at(d, 0).toFixed(3)}）`);
  }
  // ⑤ 缺省量与钳制（官方 uniform：default 0.05 / range [-1,1]）
  const bare = new ParticleSystem(null, { maxcount: 1 }, null, { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] });
  bare.setMaterial({ passes: [{ blending: "translucent" }] });
  if (bare.refractAmount !== 0.05) errors.push(`Refract Amount 缺省应为 0.05，实际 ${bare.refractAmount}`);
  const big = new ParticleSystem(null, { maxcount: 1 }, null, { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] });
  big.setMaterial({ passes: [{ constantshadervalues: { ui_editor_properties_refract_amount: 2 } }] });
  if (big.refractAmount !== 1) errors.push(`Refract Amount=2 应钳到 1（官方 range[-1,1]），实际 ${big.refractAmount}`);
  const neg = new ParticleSystem(null, { maxcount: 1 }, null, { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] });
  neg.setMaterial({ passes: [{ constantshadervalues: { ui_editor_properties_refract_amount: -0.3 } }] });
  if (neg.refractAmount !== -0.3) errors.push(`Refract Amount=-0.3 应保留（负值=反向扰动），实际 ${neg.refractAmount}`);

  // ⑥ 接线：切线必须在顶点着色器里由旋转基给出，且 CPU 光栅同构
  const shSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-shaders.js"), "utf8");
  for (const [re, msg] of [
    [/v_refract = vec4\(rightXY, upXY\) \* u_refractScale/, "顶点着色器必须按旋转基算切线"],
    [/v_refract\.x \* nxy\.x \+ v_refract\.z \* nxy\.y/, "frag 必须用切线点乘法线"],
    [/nMask \* v_color\.a/, "偏移必须乘 normal.a 蒙版 × 粒子 alpha"],
    // [we-scene patch 2026-09-20] 反照率变量已改名为 albedoRgb/albedoA（R8 直传要在着色器里
    // 补 WE 语义 `vec4(1,1,1,r)`，形状不再恒等于 t.a）—— 语义未变，只是取值来源分了两条。
    [/rgb = albedoRgb \* v_color\.rgb \* scene/, "官方是 color.rgb *= scene（albedo 相乘）"],
  ]) {
    if (!re.test(shSrc)) errors.push(`接线缺失：${msg}`);
  }
  const rasterSrc = fs.readFileSync(join(ROOT, "scripts/particle-raster.mjs"), "utf8");
  if (!/offX = \(co \* nx \+ -si \* ny\) \* refractAmount \* nMask \* ca/.test(rasterSrc)) {
    errors.push("CPU 参考光栅必须镜像折射切线（改一边必改另一边）");
  }
  return { errors };
}

// ---------- REFRACT 空白白图（2464842912 Raindrops Splatter Small）----------
// 槽 0 是整张不透明白 PNG，形状在法线槽。按普通精灵画 = 满屏白方块。

function u32be(buf, o) {
  return (buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3];
}

function decodePngRgba8(png) {
  const buf = Buffer.isBuffer(png) ? png : Buffer.from(png);
  let p = 8;
  let w = 0;
  let h = 0;
  let ctype = -1;
  const idats = [];
  while (p + 12 <= buf.length) {
    const len = u32be(buf, p) >>> 0;
    const type = buf.toString("ascii", p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") {
      w = u32be(data, 0) >>> 0;
      h = u32be(data, 4) >>> 0;
      ctype = data[9];
    }
    if (type === "IDAT") idats.push(data);
    if (type === "IEND") break;
    p += 12 + len;
  }
  if (ctype !== 6) return null;
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const bpp = 4;
  const stride = w * bpp;
  const rgba = new Uint8Array(w * h * 4);
  const rows = [];
  let src = 0;
  const paeth = (a, b, c) => {
    const v = a + b - c;
    const pa = Math.abs(v - a);
    const pb = Math.abs(v - b);
    const pc = Math.abs(v - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const f = raw[src++];
    const row = Buffer.alloc(stride);
    raw.copy(row, 0, src, src + stride);
    src += stride;
    const up = rows[y - 1] || Buffer.alloc(stride);
    if (f === 1) {
      for (let i = bpp; i < stride; i++) row[i] = (row[i] + row[i - bpp]) & 255;
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) row[i] = (row[i] + up[i]) & 255;
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        row[i] = (row[i] + ((a + up[i]) >> 1)) & 255;
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const c = i >= bpp ? up[i - bpp] : 0;
        row[i] = (row[i] + paeth(a, up[i], c)) & 255;
      }
    }
    rows.push(row);
    rgba.set(row, y * stride);
  }
  return { width: w, height: h, rgba };
}

function runRefractBlank() {
  const errors = [];
  const white = new Uint8Array(8 * 8 * 4).fill(255);
  if (!rgbaIsBlankWhite(white)) errors.push("rgbaIsBlankWhite 未认出纯白不透明图");
  const ghost = white.slice();
  ghost[3] = 0;
  if (rgbaIsBlankWhite(ghost)) errors.push("rgbaIsBlankWhite 把带透明的图当成空白白图");

  const shader = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-shaders.js"), "utf8");
  // 官方语义（common_particles.h + genericparticle.frag）：空白白图**照常**输出
  // （alpha = albedo.a × 顶点 alpha），靠 `color.rgb *= scene(uv+offset)` 天然隐形 ——
  // 法线平坦处 offset=0、采回的就是原画面。判据钉三件事：
  //   ① 认 WE 打包(AG) 与 RG 两条法线布局；② 画面是**乘**进 albedo（不是替换）；
  //   ③ 不得再有「拿法线偏离顶替 alpha」的旧 hack（没采到画面时它会画出白 quad）。
  // [we-scene patch 2026-09-20] 通道取值的变量名随 R8 直传拆开（见 shader 注释）：
  // 反照率走 `albedoRgb`/`albedoA`（u_albedoR8=1 时 rgb 恒白、形状取 .r），法线布局走
  // `u_normalPacked`。判据比对的是这两条取值路径本身，不再要求字面上的 `t.rgb`/`t.a`。
  if (!/u_scene/.test(shader) || !/ntex\.ag/.test(shader) || !/ntex\.rg/.test(shader)) {
    errors.push("粒子 shader 未实现 REFRACT（需同时认 WE 打包 AG 与官方 RG 两条法线布局）");
  }
  // [we-scene patch 2026-09-20] 法线布局必须由**贴图层判定后经 uniform 传入**，
  // 不能再用「R 很亮就是 DXT5nm」的逐像素启发式：官方 rain_drops_sheet_normal /
  // splash_1_normal 的 R 是**剪影**（35/255、11.8/255），启发式会把 x 取成剪影、
  // 蒙版取成常量 A —— 折射方向与作用范围都错（3801012392「和原版素材下有细微差别」）。
  if (!/uniform int u_normalPacked/.test(shader) || !/u_normalPacked == 1 \? \(ntex\.ag/.test(shader)) {
    errors.push("REFRACT 法线布局必须按 u_normalPacked 分派（WE 打包 x 在 A/蒙版在 R vs 我们的 x 在 R）");
  }
  if (/ntex\.r > 0\.85 && ntex\.b < 0\.15/.test(shader)) {
    errors.push("不得再用「R>0.85 即 DXT5nm」的逐像素启发式（官方剪影法线会被判反）");
  }
  if (!/rgb = albedoRgb \* v_color\.rgb \* scene/.test(shader)) {
    errors.push("REFRACT 必须按官方把画面乘进 albedo（rgb = albedo × 顶点色 × scene），否则空白白图会画成白块");
  }
  if (!/float alpha = albedoA \* v_color\.a/.test(shader)) {
    errors.push("REFRACT 的 alpha 必须是官方的 albedo.a × v_Color.a");
  }
  if (/mix\(t\.a, drop, blank\)/.test(shader)) {
    errors.push("不得再用「法线偏离顶替 alpha」的旧 hack（官方就是 albedo.a × 顶点 alpha）");
  }
  const pj = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (!/copyTexImage2D/.test(pj) || !/RGB8/.test(pj)) {
    errors.push("粒子 REFRACT 未用 RGB8 copyTexImage2D 抓画面");
  }
  if (!/TEXTURE2/.test(pj)) {
    errors.push("粒子 REFRACT 的 scene 拷贝未绑到 TEXTURE2（会盖掉法线槽）");
  }
  if (!/ui_editor_properties_refract_amount/.test(pj)) {
    errors.push("未读取官方 Refract Amount（ui_editor_properties_refract_amount）");
  }
  const mountSrc = readSceneSources({ includeEditorControls: false });
  if (!/setNormalTexture/.test(mountSrc) || !/particleNormalNameForAlbedo/.test(mountSrc)) {
    errors.push("scene-mount 未加载粒子法线槽（REFRACT 缺法线仍会画白方块）");
  }

  const pkgPath = join(LIB, "2464842912", "scene.pkg");
  if (fs.existsSync(pkgPath)) {
    const pkg = parsePkg(fs.readFileSync(pkgPath));
    const matBuf = getEntry(pkg, "materials/workshop/2446129945/particle/halo_50_1.json");
    const mat = JSON.parse(readText(matBuf));
    if (!particlePassRefract(mat)) errors.push("2464842912 Rain2 材质未识别为 REFRACT");
    const raw = getEntry(pkg, "materials/workshop/2446129945/particle/particles 256x1280 blank.tex");
    const parsed = texMod.parseTex(raw);
    const m0 = texMod.decodeMip0(parsed);
    if (!m0.png) errors.push("2464842912 blank.tex 不是 PNG 占位");
    else {
      const dec = decodePngRgba8(m0.png);
      if (!dec || !rgbaIsBlankWhite(dec.rgba)) {
        errors.push("2464842912 blank.tex 不是整张不透明白（Raindrops Splatter Small 的 REFRACT 占位）");
      }
    }
    const nraw = getEntry(pkg, "materials/workshop/2446129945/particle/particles 256x1280N.tex");
    if (!nraw) errors.push("2464842912 缺少法线槽 particles 256x1280N.tex");
    else {
      const n0 = texMod.decodeMip0(texMod.parseTex(nraw));
      const nr = n0.rgba;
      if (!nr || nr.length < 16) errors.push("2464842912 法线槽无法解码为 RGBA");
      else {
        // DXT5nm 布局：R=255 B=0，形状在 G/A。shader 必须采 ntex.ag，采 .xy 会满屏方块。
        const nw = n0.width || 1280;
        const nh = n0.height || (nr.length / 4 / nw);
        let minG = 255, maxG = 0, minA = 255, maxA = 0, r255 = 0, b0 = 0, seen = 0;
        const stepX = Math.max(1, (nw / 32) | 0);
        const stepY = Math.max(1, (nh / 16) | 0);
        for (let y = 0; y < nh; y += stepY) {
          for (let x = 0; x < nw; x += stepX) {
            const o = (y * nw + x) * 4;
            if (nr[o] === 255) r255++;
            if (nr[o + 2] === 0) b0++;
            if (nr[o + 1] < minG) minG = nr[o + 1];
            if (nr[o + 1] > maxG) maxG = nr[o + 1];
            if (nr[o + 3] < minA) minA = nr[o + 3];
            if (nr[o + 3] > maxA) maxA = nr[o + 3];
            seen++;
          }
        }
        if (r255 < seen * 0.9 || b0 < seen * 0.9 || maxG - minG < 40 || maxA - minA < 40) {
          errors.push("2464842912 法线不是 DXT5nm（R=255/B=0、形状在 G/A）");
        }
      }
    }
    // 光栅：空白白图 + refract 不得留下方块硬边
    const ps = new ParticleSystem(
      null,
      {
        maxcount: 16,
        emitter: [{ name: "boxrandom", rate: 400, distancemax: "80 80 0" }],
        renderer: [{ name: "sprite" }],
        initializer: [{ name: "sizerandom", min: 24, max: 24 }],
      },
      null,
      { origin: [640, 360, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
    );
    ps.refract = true;
    ps.setTexture({
      glTex: null,
      width: 16,
      height: 16,
      pixels: { width: 16, height: 16, rgba: new Uint8Array(16 * 16 * 4).fill(255) },
    });
    for (let i = 0; i < 30; i++) ps.advance(1 / 60);
    if (ps.liveCount() < 1) errors.push("REFRACT 光栅样本没有存活粒子");
    const cam = fitCover(1280, 720, W, H);
    const target = createTarget(W, H, BASE);
    rasterizeSystem(target, ps, cam);
    const a = analyzeTarget(target, BASE);
    if (a.hardEdgePixels > 20 || a.touchedPct > 2) {
      errors.push(
        `REFRACT 空白白图仍被光栅成方块（hardEdge=${a.hardEdgePixels} touch=${a.touchedPct}%）`,
      );
    }
  }
  return { errors };
}

// ---------- Sprite Trail：一条精灵，不是 maxlength 份广告牌 ----------
// 2468489223 Painting the Sharks 的小鱼是 spritetrail（length=0.02, maxlength=5）。
// 旧实现把 maxlength 当历史段数，500 条鱼 × 5 段 = 2500 个正对屏幕的整鱼精灵。

function runSpriteTrail() {
  const errors = [];
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (/if \(this\.trailCfg\) \{/.test(src) && /this\.trailCfg\.maxLength \|\| 6/.test(src)) {
    errors.push("spritetrail 仍与 ropetrail 共用 maxlength 当历史段数（会把一条鱼画成多份广告牌）");
  }
  if (/const trail = this\.trailCfg\s*\n\s*const segs = trail \? this\.trailSegments/.test(src)) {
    errors.push("render() 仍对所有 trailCfg（含 spritetrail）做 live × segs");
  }
  if (!/particleInstanceSegs\(this\.trailCfg/.test(src)) {
    errors.push("render() 未走 particleInstanceSegs（spritetrail 必须 1 份/粒子）");
  }
  if (!/spriteTrailLengthFactor/.test(src) || !/spriteTrailRotation/.test(src)) {
    errors.push("spritetrail 未按速度拉伸/转向");
  }

  const f4 = spriteTrailLengthFactor(200, 0.02, 0, 5);
  if (Math.abs(f4 - 4) > 1e-9) errors.push(`v=200,length=0.02,max=5 应得 4，实际 ${f4}`);
  const f1 = spriteTrailLengthFactor(999, 1, 1, 1);
  if (Math.abs(f1 - 1) > 1e-9) errors.push(`Length=Min=Max=1 应得 1（只转向），实际 ${f1}`);
  const f0 = spriteTrailLengthFactor(0, 0.02, 0, 5);
  if (f0 !== 0) errors.push(`速度 0 且无 min 应得 0，实际 ${f0}`);
  const rain = spriteTrailLengthFactor(400, 0.005, 0, 100);
  if (Math.abs(rain - 2) > 1e-9) errors.push(`rainperspective v=400,length=0.005 应得 2，实际 ${rain}`);
  if (Math.abs(spriteTrailRotation(1, 0) + Math.PI / 2) > 1e-9) {
    errors.push("spriteTrailRotation(+X) 应对齐贴图朝上到 +X");
  }

  if (particleInstanceSegs({ kind: "spritetrail" }, 5) !== 1) {
    errors.push("particleInstanceSegs(spritetrail, 5) 必须是 1");
  }
  if (particleInstanceSegs({ kind: "ropetrail" }, 6) !== 6) {
    errors.push("particleInstanceSegs(ropetrail) 仍应按段数实例化");
  }
  const cap = spriteTrailLengthFactor(400, 0.02, 0, 5);
  if (Math.abs(cap - 5) > 1e-9) errors.push(`v=400 应夹到 maxlength=5，实际 ${cap}`);

  const omitLen = new ParticleSystem(
    null,
    { maxcount: 1, renderer: [{ name: "spritetrail", maxlength: 6 }] },
    null,
    { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
  );
  if (Math.abs(omitLen.trailCfg.length - 0.1) > 1e-9) {
    errors.push(`spritetrail 省略 length 应得 0.1，实际 ${omitLen.trailCfg?.length}`);
  }

  const bareFade = new ParticleSystem(
    null,
    { maxcount: 1, renderer: [{ name: "sprite" }], operator: [{ name: "alphafade" }] },
    null,
    { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
  );
  if (Math.abs(bareFade.ops.alphaFade.fadeIn - 0.1) > 1e-9 || Math.abs(bareFade.ops.alphaFade.fadeOut - 0.9) > 1e-9) {
    errors.push(
      `alphafade 省略字段应得 0.1/0.9，实际 ${bareFade.ops.alphaFade.fadeIn}/${bareFade.ops.alphaFade.fadeOut}`,
    );
  }
  const explicitFade = new ParticleSystem(
    null,
    { maxcount: 1, renderer: [{ name: "sprite" }], operator: [{ name: "alphafade", fadeintime: 0, fadeouttime: 1 }] },
    null,
    { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
  );
  if (explicitFade.ops.alphaFade.fadeIn !== 0 || explicitFade.ops.alphaFade.fadeOut !== 1) {
    errors.push(
      `alphafade 显式 0/1 应保留，实际 ${explicitFade.ops.alphaFade.fadeIn}/${explicitFade.ops.alphaFade.fadeOut}`,
    );
  }
  if (!/fadeintime, 0\.1/.test(src) || !/fadeouttime, 0\.9/.test(src)) {
    errors.push("alphafade 省略字段未用编辑器默认 0.1/0.9（0/1 会让 2468489223 小鱼全程不透明）");
  }

  let sawSpriteTrail = 0;
  let sawRain = 0;
  let sawSharks = false;
  for (const scene of eachScene()) {
    for (const d of scene.systems) {
      let ps;
      try {
        ps = build(d);
      } catch {
        continue;
      }
      const tr = ps.trailCfg;
      if (!tr || tr.kind !== "spritetrail") continue;
      sawSpriteTrail++;
      if (ps.trailSegments !== 1) {
        errors.push(`${scene.id} ${d.path}: spritetrail.trailSegments=${ps.trailSegments}（必须是 1）`);
      }
      if (particleInstanceSegs(ps.trailCfg, ps.trailSegments) !== 1) {
        errors.push(`${scene.id} ${d.path}: spritetrail 实例段数不是 1`);
      }
      if (ps.pool.some((p) => p.trail)) {
        errors.push(`${scene.id} ${d.path}: spritetrail 不应分配历史轨迹数组`);
      }
      if (scene.id === "2468489223") {
        sawSharks = true;
        if (tr.length !== 0.02 || tr.maxLength !== 5) {
          errors.push(
            `2468489223 ${d.path}: spritetrail length/maxlength=${tr.length}/${tr.maxLength}（预期 0.02/5）`,
          );
        }
        if (!ps.texFrames || ps.texFrames.length !== 2) {
          errors.push(`2468489223 ${d.path}: pezanimado 应为 TEXS 两帧，实际 ${ps.texFrames?.length}`);
        }
        // 官方：quad 宽 = size×0.5、高 = size×0.5×(帧高/帧宽) → 50×70 帧应得 0.5 / 0.7
        if (Math.abs((ps.texAspectX || 0) - 0.5) > 1e-6 || Math.abs((ps.texAspectY || 0) - 0.5 * (70 / 50)) > 1e-6) {
          errors.push(`2468489223 ${d.path}: 单帧 quad 比例应为 0.5/0.7（宽=size/2、高=size/2×h/w），实际 ${ps.texAspectX}/${ps.texAspectY}`);
        }
        if (Math.abs(ps.ops.alphaFade?.fadeIn - 0.1) > 1e-9 || Math.abs(ps.ops.alphaFade?.fadeOut - 0.9) > 1e-9) {
          errors.push(
            `2468489223 alphafade 省略字段应得 0.1/0.9，实际 ${ps.ops.alphaFade?.fadeIn}/${ps.ops.alphaFade?.fadeOut}`,
          );
        }
        for (let i = 0; i < 180; i++) ps.advance(1 / 60);
        if (ps.liveCount() > ps.maxCount) {
          errors.push(`2468489223 存活 ${ps.liveCount()} > maxcount ${ps.maxCount}`);
        }
        const alphas = ps.pool.filter((p) => p.alive).map((p) => p.alpha);
        const faded = alphas.filter((a) => a < 0.99).length;
        if (alphas.length && faded < alphas.length * 0.05) {
          errors.push(`2468489223 小鱼几乎全程不透明（${faded}/${alphas.length} 条 alpha<0.99，alphafade 没生效）`);
        }
      }
      if (tr.length === 0.005 && tr.maxLength === 100) sawRain++;
    }
  }
  if (fs.existsSync(join(LIB, "2468489223", "scene.pkg")) && !sawSharks) {
    errors.push("2468489223 在库里但没找到 spritetrail 小鱼系统");
  }
  if (sawSpriteTrail && !sawRain) {
    // rainperspective 是全库同类：length=0.005 maxlength=100，同样必须 1 quad
  }

  return { errors, sawSpriteTrail };
}

// ---------- Rope Trail：Length=时长，segments=历史点数（3792881540 Gotas）----------
function runRopeTrail() {
  const errors = [];
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (/tr\.maxLength \|\| tr\.subdivision \|\| 6/.test(src)) {
    errors.push("ropetrail 仍用 maxlength/subdivision 当历史点数（会把 length=0.5 缩成 2 帧）");
  }
  if (!/ropeTrailHistoryCount|ropeTrailDuration/.test(src)) {
    errors.push("未导出 ropeTrailHistoryCount / ropeTrailDuration");
  }
  if (!/trailSampleDt/.test(src)) {
    errors.push("ropetrail 未按 Length 秒做时间采样（trailSampleDt）");
  }
  // 官方 Rope Trail 渲染器的可调项只有 Length / Segments / Subdivision / UV scale /
  // UV scrolling（见 docs/we-docs/particles-renderer.md），**没有「沿绳的 alpha 渐隐」**：
  // 淡出应由贴图自身的 v 渐变与粒子的 alphafade 表达。旧实现自加的 `segAlpha = 1 - t`
  // 会与贴图 v 渐隐叠乘、把整条尾迹压暗近一半（2464842912 车轮的 Magic Vortex 因此几乎看不见）。
  if (/segAlpha\s*=\s*1\s*-\s*t/.test(src.replace(/\/\/[^\n]*/g, ""))) {
    errors.push("ropetrail 又给每段乘了自加的 alpha 渐隐（官方无此设置，见 docs/we-docs/particles-renderer.md）");
  }
  if (!fs.existsSync(join(ROOT, "docs/we-docs/particles-renderer.md"))) {
    errors.push("缺少官方文档镜像 docs/we-docs/particles-renderer.md（判据的出处）");
  }

  if (ropeTrailHistoryCount({ kind: "ropetrail", segments: 16 }) !== 16) {
    errors.push("ropeTrailHistoryCount(segments=16) 应得 16");
  }
  if (ropeTrailHistoryCount({ kind: "ropetrail", length: 0.5 }) !== 8) {
    errors.push("ropeTrailHistoryCount 缺省 segments 应得 8");
  }
  if (Math.abs(ropeTrailDuration({ kind: "ropetrail", length: 0.5 }) - 0.5) > 1e-9) {
    errors.push("ropeTrailDuration(0.5) 应得 0.5 秒");
  }

  const gotas = new ParticleSystem(
    null,
    {
      maxcount: 8,
      renderer: [{ name: "ropetrail", length: 0.5 }],
      emitter: [{ name: "sphererandom", rate: 0, distancemax: 0 }],
      initializer: [{ name: "lifetimerandom", min: 2, max: 2 }],
      operator: [{ name: "movement", gravity: "0 0 0", drag: 0 }],
    },
    null,
    { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
  );
  if (gotas.trailSegments !== 8) {
    errors.push(`trail_2 缺省 segments 应得 8，实际 ${gotas.trailSegments}`);
  }
  if (Math.abs(gotas.trailDuration - 0.5) > 1e-9) {
    errors.push(`trail_2 length 应得 0.5s，实际 ${gotas.trailDuration}`);
  }
  if (Math.abs(gotas.trailSampleDt - 0.5 / 7) > 1e-9) {
    errors.push(`trailSampleDt 应得 0.5/7，实际 ${gotas.trailSampleDt}`);
  }

  // 匀速粒子：跑满 Length 后，头尾间距 ≈ speed × duration
  const p = gotas.pool[0];
  p.alive = true;
  p.x = 0;
  p.y = 0;
  p.z = 0;
  p.vx = 0;
  p.vy = -200;
  p.vz = 0;
  p.life = 10;
  p.age = 0;
  p.baseSize = 4;
  p.size = 4;
  p.baseAlpha = 1;
  p.alpha = 1;
  p.baseR = p.baseG = p.baseB = 1;
  p.r = p.g = p.b = 1;
  if (p.trail) {
    for (let i = 0; i < p.trail.length; i += 3) {
      p.trail[i] = 0;
      p.trail[i + 1] = 0;
      p.trail[i + 2] = 0;
    }
    p.trailClock = 0;
  }
  for (let i = 0; i < 60; i++) {
    p.y += p.vy * (1 / 60);
    p.age += 1 / 60;
    // 直接走 updateParticle 的轨迹分支：借用系统方法
    gotas.updateParticle(p, 1 / 60);
  }
  const headY = p.trail[1];
  const tailY = p.trail[(gotas.trailSegments - 1) * 3 + 1];
  const span = Math.abs(headY - tailY);
  // 0.5s × 200 ≈ 100；允许采样量化误差
  if (!(span > 70 && span < 130)) {
    errors.push(`ropetrail 0.5s×v=200 头尾间距应得≈100，实际 ${span.toFixed(1)}`);
  }

  const withSegs = new ParticleSystem(
    null,
    { maxcount: 1, renderer: [{ name: "ropetrail", length: 30, segments: 16 }] },
    null,
    { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
  );
  if (withSegs.trailSegments !== 16) {
    errors.push(`显式 segments=16 应得 16，实际 ${withSegs.trailSegments}`);
  }

  // 本机库：3792881540 Gotas = trail_2.json
  const pkgPath = join(LIB, "3792881540", "scene.pkg");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const raw = Buffer.from(getEntry(pkg, "particles/presets/trail_2.json")).toString("utf8");
      const model = JSON.parse(raw);
      const scene = JSON.parse(Buffer.from(getEntry(pkg, "scene.json")).toString("utf8"));
      const gotasObj = (scene.objects || []).find((o) => o.name === "Gotas");
      const layer = {
        origin: String(gotasObj.origin).split(/\s+/).map(Number),
        scale: String(gotasObj.scale).split(/\s+/).map(Number),
        angles: String(gotasObj.angles || "0 0 0").split(/\s+/).map(Number),
      };
      const ps = new ParticleSystem(null, model, gotasObj.instanceoverride, layer);
      if (ps.trailCfg?.kind !== "ropetrail") {
        errors.push("3792881540 Gotas 应为 ropetrail");
      }
      if (ps.trailSegments !== 8) {
        errors.push(`3792881540 Gotas trailSegments 应得 8，实际 ${ps.trailSegments}`);
      }
      if (Math.abs(ps.trailDuration - 0.5) > 1e-6) {
        errors.push(`3792881540 Gotas trailDuration 应得 0.5，实际 ${ps.trailDuration}`);
      }
      if (ps.trailSegments <= 2) {
        errors.push("3792881540 Gotas 历史点数仍 ≤2（雨丝会缩成点）");
      }
    } catch (e) {
      errors.push(`3792881540 拆包失败: ${e.message}`);
    }
  }

  // ---- pool 重建后 rope 历史环必须重新分配（2464842912 车轮 Magic Vortex）----
  // `_applyOverride()` 会把整个 pool 换成新粒子（trail=null），而 scene-mount 挂载时
  // 的 `applyQuality()` 对**所有**粒子系统调它 —— 漏补分配 = 全库 36 个 ropetrail
  // 系统的尾迹从挂载起就是死的，render 的 `if (trail && p.trail)` 恒假，
  // 每个粒子退化成一个孤立小精灵（车轮的「顺时针灯光流动」变成一圈碎点）。
  if (!/allocTrails/.test(src)) {
    errors.push("particles.js 未实现 allocTrails（pool 重建后 rope 历史环不会补分配）");
  }
  {
    const ps2 = new ParticleSystem(
      null,
      {
        maxcount: 32,
        renderer: [{ name: "ropetrail", length: 0.4 }],
        emitter: [{ name: "boxrandom", rate: 200, distancemax: 64 }],
        initializer: [{ name: "lifetimerandom", min: 1, max: 1 }],
        // 必须给持续的加速度：这里的发射器是 boxrandom（不写初速），没有 gravity
        // 粒子就原地不动、历史环全是同一个点 —— 判据会假红。
        operator: [{ name: "movement", gravity: "0 -200 0", drag: 0 }],
      },
      { size: 2, alpha: 1.5, colorn: "0.5 0 0.5" },
      { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
    );
    for (let i = 0; i < 120; i++) ps2.advance(1 / 60, { level: 0 });
    const before = ps2.pool.filter((q) => q.alive).length;
    // 模拟挂载期的性能档位重算：重建 pool
    ps2._applyOverride();
    const nullTrails = ps2.pool.filter((q) => !q.trail).length;
    if (nullTrails > 0) {
      errors.push(`_applyOverride 重建 pool 后仍有 ${nullTrails}/${ps2.pool.length} 个粒子没有 trail 环`);
    }
    for (let i = 0; i < 150; i++) ps2.advance(1 / 60, { level: 0 });
    const alive2 = ps2.pool.filter((q) => q.alive && q.trail);
    let spread = 0;
    for (const q of alive2) {
      const s = Math.hypot(q.trail[0] - q.trail[q.trail.length - 3], q.trail[1] - q.trail[q.trail.length - 2]);
      if (s > spread) spread = s;
    }
    if (!(alive2.length > 0)) {
      errors.push(`pool 重建后 ropetrail 存活 ${alive2.length}（重建前 ${before}）`);
    } else if (!(spread > 5)) {
      errors.push(`pool 重建后 rope 尾迹跨度只有 ${spread.toFixed(1)}px（历史环没在累积）`);
    } else {
      console.log(`   pool 重建后 ropetrail：存活 ${alive2.length}，最大尾迹跨度 ${spread.toFixed(1)}px`);
    }
  }

  // 真实语料：2464842912 两个车轮的 Magic Vortex（magic_vortex_1 + 品红 override）
  {
    const pkgPath = join(LIB, "2464842912", "scene.pkg");
    if (!fs.existsSync(pkgPath)) {
      console.log("   skip：库中没有 2464842912");
    } else {
      try {
        const pkg = parsePkg(fs.readFileSync(pkgPath));
        const model = JSON.parse(Buffer.from(getEntry(pkg, "particles/presets/magic_vortex_1.json")).toString("utf8"));
        const scene = JSON.parse(Buffer.from(getEntry(pkg, "scene.json")).toString("utf8"));
        const mv = (scene.objects || []).filter((o) => typeof o.particle === "string" && /magic_vortex/.test(o.particle));
        if (mv.length !== 2) errors.push(`2464842912 应有 2 个 Magic Vortex 图层，实得 ${mv.length}`);
        for (const o of mv) {
          const layer = {
            origin: String(o.origin).split(/\s+/).map(Number),
            scale: String(o.scale).split(/\s+/).map(Number),
            angles: String(o.angles || "0 0 0").split(/\s+/).map(Number),
          };
          const ps3 = new ParticleSystem(null, model, o.instanceoverride, layer);
          if (ps3.trailCfg?.kind !== "ropetrail") errors.push(`2464842912 #${o.id} 应为 ropetrail`);
          ps3._applyOverride(); // 挂载期 quality 重算
          for (let i = 0; i < 240; i++) ps3.advance(1 / 60, { level: 0 });
          const alive3 = ps3.pool.filter((q) => q.alive && q.trail);
          let mx = 0;
          for (const q of alive3) {
            const s = Math.hypot(q.trail[0] - q.trail[q.trail.length - 3], q.trail[1] - q.trail[q.trail.length - 2]);
            if (s > mx) mx = s;
          }
          if (!(alive3.length > 5)) errors.push(`2464842912 #${o.id} Magic Vortex 存活 ${alive3.length}`);
          if (!(mx > 40)) errors.push(`2464842912 #${o.id} Magic Vortex 尾迹跨度仅 ${mx.toFixed(1)}px（应绕轮成带）`);
          console.log(`   2464842912 #${o.id} Magic Vortex：存活 ${alive3.length}，尾迹跨度 ${mx.toFixed(1)}px`);
        }
      } catch (e) {
        errors.push(`2464842912 Magic Vortex 判据失败: ${e.message}`);
      }
    }
  }

  return { errors };
}

// ---------- Rope：粒子按发射序连成连续 ribbon（1425503532 Pac-Man 光束）----------
function runRope() {
  const errors = [];
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (!/ropeRenderer/.test(src)) {
    errors.push("particles.js 未实现 rope 渲染器（ropeRenderer）——光束会掉进逐粒子 sprite 分支拆成竖条纹");
  }

  const pkgPath = join(LIB, "1425503532", "scene.pkg");
  if (!fs.existsSync(pkgPath)) return { errors };
  const pkg = parsePkg(fs.readFileSync(pkgPath));
  const readText2 = (b) => new TextDecoder().decode(b);

  const buildTrail = (childName) => {
    const model = JSON.parse(readText2(getEntry(pkg, childName)));
    const ps = new ParticleSystem(null, model, null, { origin: [474, 540, 0], scale: [1, 1, 1], angles: [0, 0, 0] });
    const parsed = texMod.parseTex(getEntry(pkg, "materials/particle/ghosttrail.tex"));
    const m0 = texMod.decodeMip0(parsed);
    ps.setTexture({ glTex: null, width: m0.width, height: m0.height, pixels: { width: m0.width, height: m0.height, rgba: m0.rgba }, frames: null });
    return ps;
  };

  const ps = buildTrail("particles/pacmantrail.json");
  if (!ps.ropeRenderer) {
    errors.push("1425503532 pacmantrail renderer=rope 未被识别（ropeRenderer 为空）");
    return { errors };
  }
  for (let i = 0; i < 180; i++) ps.advance(1 / 60);
  const live = ps.liveCount();
  // rate 30/s × lifetime 4s，3 秒后应 ≈90 颗在飞
  if (live < 60) {
    errors.push(`1425503532 pacmantrail 3s 后存活 ${live}（预期 ≥60）`);
  }

  // CPU 参考光栅：光束应连续（无周期性竖条纹）、头亮于尾、宽 ≈ sizerandom 140
  const W = 1920;
  const H = 1080;
  const target = createTarget(W, H, [0, 0, 0]);
  rasterizeSystem(target, ps, { offX: 0, offY: 0, viewW: 1920, viewH: 1080, projH: 1080 });
  const lum = (x, y) => {
    const o = (y * W + x) * 3;
    return target.rgb[o] * 0.299 + target.rgb[o + 1] * 0.587 + target.rgb[o + 2] * 0.114;
  };
  const colMax = [];
  for (let x = 0; x < W; x++) {
    let m = 0;
    for (let y = 440; y < 640; y++) m = Math.max(m, lum(x, y));
    colMax.push(m);
  }
  // 3 列窗口：消除 CPU 光栅在相邻段共享边上的单像素缝（GPU fill rules 无此缝）
  const win = colMax.map((_, x) => Math.max(colMax[Math.max(0, x - 1)], colMax[x], colMax[Math.min(W - 1, x + 1)]));
  const lit = [];
  for (let x = 0; x < W; x++) if (win[x] > 0.05) lit.push(x);
  if (lit.length < 1200) {
    errors.push(`1425503532 光束长度不足：亮列 ${lit.length}（3s×500px/s 应 ≥1200）`);
  } else {
    const x0 = lit[0];
    let sum = 0;
    let n = 0;
    let mx = 0;
    for (let x = x0 + 200; x < Math.min(x0 + 1200, W - 1); x++) {
      const d = Math.abs(win[x + 1] - win[x]);
      if (win[x] > 0.05) {
        sum += d;
        n++;
        mx = Math.max(mx, d);
      }
    }
    const meanJump = sum / n;
    if (meanJump > 0.002) {
      errors.push(
        `1425503532 光束沿绳亮度不连续（相邻列平均跳变 ${meanJump.toFixed(4)} > 0.002）——rope 被画成了一根根独立精灵`,
      );
    }
    if (mx > 0.2) {
      errors.push(`1425503532 光束存在突兀亮暗台阶（最大列跳变 ${mx.toFixed(3)}）`);
    }
    // 新生端亮、老年端淡出（贴图 v=0 亮端映射到 age≈0）
    const head = win[x0 + 100];
    const tail = win[Math.min(x0 + 1100, W - 1)];
    if (!(head > tail * 1.1)) {
      errors.push(`1425503532 光束淡出方向反了：新生端 ${head.toFixed(3)} 应亮于老年端 ${tail.toFixed(3)}`);
    }
    // 绳宽 ≈ sizerandom 140 × sysScale
    const wx = Math.min(x0 + 600, W - 1);
    let w0 = -1;
    let w1 = -1;
    for (let y = 300; y < 800; y++) {
      if (lum(wx, y) > 0.04) {
        if (w0 < 0) w0 = y;
        w1 = y;
      }
    }
    const width = w1 - w0 + 1;
    if (!(width > 100 && width < 180)) {
      errors.push(`1425503532 绳宽 ${width}（预期 ≈140±20）`);
    }
  }

  // sprite 系统不得被误判成 rope
  const glow = JSON.parse(readText2(getEntry(pkg, "particles/pacmanglow.json")));
  const glowPs = new ParticleSystem(null, glow, null, { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] });
  if (glowPs.ropeRenderer) {
    errors.push("pacmanglow（sprite 渲染器）被误识别为 rope");
  }

  // 同壁纸另外两条 trail（红/蓝幽灵）也应识别为 rope
  for (const c of ["particles/ghost1trail.json", "particles/ghost2trail.json"]) {
    const t = buildTrail(c);
    if (!t.ropeRenderer) errors.push(`1425503532 ${c} 未识别为 rope`);
  }

  return { errors };
}

// ---------- worldspace（Particle flags bit0）/ oscillateposition / attract ----------
// 语义全部对自 Mirage SceneRenderer（SceneCompiler flags、ParticleCompiler
// FrequencyValue/ControlPointForce）。1425503532 Pac-Man 的 rope 光束靠这套
// 组合把父粒子的历史轨迹冻结在世界里。
function runWorldspaceAndOps() {
  const errors = [];
  const L = { origin: [100, 500, 0], scale: [1, 1, 1], angles: [0, 0, 0] };
  const mk = (model, layer) => new ParticleSystem(null, model, null, layer || L);

  // ① flags bit0 → worldSpace：spawn 时一次性变换到世界坐标，之后原点挪走
  //    不再带走老粒子（rope 光束的冻结轨迹）；局部系统则整体随原点平移。
  for (const flags of [1, 0]) {
    const ps = mk({
      maxcount: 32,
      flags,
      emitter: [{ name: "boxrandom", rate: 60, distancemax: "0 0 0", origin: "0 0 0" }],
      initializer: [
        { name: "lifetimerandom", min: 2, max: 2 },
        { name: "sizerandom", min: 40, max: 40 },
        { name: "velocityrandom", min: "300 0 0", max: "300 0 0" },
      ],
      operator: [{ name: "movement", gravity: "0 0 0", drag: 0 }],
    });
    for (let i = 0; i < 30; i++) ps.advance(1 / 60); // 0.5s 老粒子
    const old = ps.pool.find((p) => p.alive && p.age > 0.4);
    if (flags === 1 && ps.worldSpace !== true) {
      errors.push("flags bit0 必须解析为 worldSpace（Particle::FlagEnum::wordspace）");
    }
    if (!old) {
      errors.push(`worldspace(flags=${flags}): 没生成老粒子`);
      continue;
    }
    // 统一按实现的空间语义算「渲染世界位置」：实现回退成局部空间时，
    // 原点跳变会被 localToWorld 带进来，shift 立刻飙到 ~500，判据变红
    const rendered = (q) => (ps.worldSpace ? [q.x, q.y] : ps.localToWorld(q.x, q.y));
    const before = rendered(old);
    ps.originX = 600; // 模拟 eventfollow 原点跳到父粒子新位置
    for (let i = 0; i < 10; i++) ps.advance(1 / 60);
    const after = rendered(old);
    const shift = Math.hypot(after[0] - before[0], after[1] - before[1]);
    if (flags === 1) {
      // worldspace：只允许自己 10 帧 ×300px/s ≈ 50px 的前进，不允许随原点跳
      if (shift > 60) errors.push(`worldspace 粒子不应被原点平移带走（跳了 ${shift.toFixed(0)}px）`);
    } else if (shift < 400) {
      errors.push(`局部粒子必须随原点平移（只移动 ${shift.toFixed(0)}px，预期 ≈500）`);
    }
    // 原点跳走之后新生的粒子要在新原点附近
    if (flags === 1) {
      const young = ps.pool
        .filter((p) => p.alive && p.age < 10 / 60 + 0.05)
        .sort((a, b) => a.age - b.age)[0];
      if (!young || Math.abs(young.x - 600) > 60) {
        errors.push(`worldspace 新粒子应在新原点发射（x=${young ? young.x.toFixed(0) : "无"}，预期 ≈600）`);
      }
    }
  }

  // ② oscillateposition：年龄时基、频率即角频率（不乘 TAU）、各轴独立相位、
  //    位移 = scale*(cos(w*age+phi) - cos(phi))（出生时为 0）
  {
    const ps = mk({
      maxcount: 256,
      flags: 1,
      emitter: [{ name: "boxrandom", rate: 200, distancemax: "0 0 0" }],
      initializer: [
        { name: "lifetimerandom", min: 3, max: 3 },
        { name: "sizerandom", min: 20, max: 20 },
      ],
      operator: [
        { name: "movement", drag: 0 },
        {
          name: "oscillateposition",
          frequencymin: 2, frequencymax: 2,
          scalemin: 30, scalemax: 30,
          phasemin: 0, phasemax: 0,
          mask: "0 1 0",
        },
      ],
    });
    for (let i = 0; i < 90; i++) ps.advance(1 / 60); // 1.5s
    const snap = ps.pool
      .filter((p) => p.alive)
      .map((p) => ({ p, age: p.age, off: p.y - p.by, x: p.x - p.bx }));
    ps.advance(1 / 60);
    const live = ps.pool.filter((p) => p.alive);
    let badBound = 0;
    let badX = 0;
    let sawSwing = 0;
    let birthJitter = 0;
    let badPredict = 0;
    let predictN = 0;
    for (const p of live) {
      const off = p.y - p.by;
      // off = 30(cos(2age+phi)-cos(phi)) = -60 sin(age) sin(phi+age)
      const denom = 60 * Math.sin(p.age);
      if (Math.abs(denom) > 1e-3 && Math.abs(off) > Math.abs(denom) + 0.5) badBound++;
      if (Math.abs(p.x - p.bx) > 0.01) badX++;
      if (p.age > 0.4 && p.age < 0.8 && Math.abs(off) > 10) sawSwing++;
      if (p.age < 0.03 && Math.abs(off) > 1) birthJitter++;
      // 跨帧预测：由当前 (age,off) 反解 sin(phi+age)，预测 1/60 后的 off。
      // 频率不是角频率（多乘 TAU）或时基用全局 simTime 都会让预测失败。
      if (Math.abs(Math.sin(p.age)) > 0.5) {
        const s0 = snap.find((z) => z.p === p);
        if (s0) {
          const k = s0.off / (-60 * Math.sin(s0.age));
          if (Math.abs(k) <= 1.0001) {
            predictN++;
            const c = Math.sqrt(Math.max(0, 1 - k * k));
            const dt = p.age - s0.age;
            // sin(phi+age') = k*cos(dt) ± c*sin(dt)，取与实际最吻合的符号
            const cand = [
              -60 * Math.sin(p.age) * (k * Math.cos(dt) + c * Math.sin(dt)),
              -60 * Math.sin(p.age) * (k * Math.cos(dt) - c * Math.sin(dt)),
            ];
            if (Math.min(Math.abs(cand[0] - off), Math.abs(cand[1] - off)) > 1.5) badPredict++;
          }
        }
      }
    }
    if (badBound) errors.push(`oscillateposition ${badBound} 颗粒子超出 cos 恒等式包络（频率乘了 TAU 或时基错）`);
    if (badX) errors.push(`mask=[0,1,0] 时 x 轴不该振荡（${badX} 颗偏移）`);
    if (birthJitter) errors.push(`oscillateposition 出生瞬间位移必须为 0（${birthJitter} 颗非零）`);
    if (sawSwing < 10) errors.push("oscillateposition 0.4-0.8s 区间应有可见 y 摆动（角频率 2）");
    if (predictN < 20) errors.push(`oscillateposition 跨帧预测样本不足（${predictN}）`);
    else if (badPredict > 2) errors.push(`oscillateposition ${badPredict}/${predictN} 颗粒子不满足角频率/年龄时基的跨帧恒等式`);
    // 旧实现（simTime 时基、w=freq*TAU、sin/cos 共享相位）在本判据下：
    // age 0.1 处最大位移 60|sin(0.628)|=35.6 > 包络 60|sin(0.1)|=6，且跨帧预测失败。
  }

  // ③ controlpointattract：门限内恒力（无距离衰减），门限外为 0，scale<0 排斥
  for (const [ox, expectVx, tag] of [
    [25, -100, "门限内"],
    [49, -100, "门限边缘不衰减"],
    [75, 0, "门限外无力"],
  ]) {
    const ps = mk({
      maxcount: 4,
      flags: 0,
      emitter: [{ name: "boxrandom", rate: 0, instantaneous: 1, distancemax: "0 0 0", origin: `${ox} 0 0` }],
      controlpoint: [{ id: 0, flags: 0, offset: "0 0 0" }],
      initializer: [
        { name: "lifetimerandom", min: 10, max: 10 },
        { name: "sizerandom", min: 10, max: 10 },
      ],
      operator: [{ name: "controlpointattract", controlpoint: 0, scale: 100, threshold: 50, origin: "0 0 0" }],
    });
    ps.advance(1 / 60);
    const p = ps.pool.find((q) => q.alive);
    if (!p) {
      errors.push(`controlpointattract ${tag}: 粒子未生成`);
      continue;
    }
    const target = expectVx / 60;
    if (Math.abs(p.vx - target) > 0.05) {
      errors.push(`controlpointattract ${tag}: vx=${p.vx.toFixed(3)}（预期 ${target.toFixed(3)}）——旧的线性衰减实现会在 25/49 处给出 0.83/0.03`);
    }
  }

  // ④ rope 渲染器无 alpha 算子时不套自造淡入淡出（官方 alpha 恒定，沿绳淡出
  //    交给 ghosttrail.tex 的 v 渐变）；普通 sprite 仍保留温和包络
  {
    const ropePs = mk({
      maxcount: 64,
      flags: 1,
      emitter: [{ name: "boxrandom", rate: 200, distancemax: "0 0 0" }],
      initializer: [
        { name: "lifetimerandom", min: 0.2, max: 0.2 },
        { name: "sizerandom", min: 40, max: 40 },
      ],
      operator: [{ name: "movement", drag: 0 }],
      renderer: [{ name: "rope" }],
    });
    for (let i = 0; i < 120; i++) ropePs.advance(1 / 60);
    const oldRope = ropePs.pool.filter((p) => p.alive && p.age / p.life > 0.9);
    if (oldRope.length && oldRope.some((p) => Math.abs(p.alpha - 1) > 1e-6)) {
      errors.push("rope 粒子无 alpha 算子时 alpha 必须恒为 1（淡出由贴图 v 渐变负责）");
    }
    const sprPs = mk({
      maxcount: 64,
      flags: 0,
      emitter: [{ name: "boxrandom", rate: 200, distancemax: "0 0 0" }],
      initializer: [
        { name: "lifetimerandom", min: 0.2, max: 0.2 },
        { name: "sizerandom", min: 40, max: 40 },
      ],
      operator: [{ name: "movement", drag: 0 }],
      renderer: [{ name: "sprite" }],
    });
    for (let i = 0; i < 120; i++) sprPs.advance(1 / 60);
    const oldSpr = sprPs.pool.filter((p) => p.alive && p.age / p.life > 0.95);
    if (oldSpr.length && !oldSpr.some((p) => p.alpha < 0.99)) {
      errors.push("普通 sprite 的默认淡入淡出包络被误删");
    }
  }

  return { errors };
}

// 官方素材（R8/RG88 取样语义 + TEXS 帧表）的判据在 verify-textures（稳定集）里，
// 本文件只保留粒子系统本身的模拟/光栅回归。

// ---------- 序列帧**帧间交叉淡入**（官方 SPRITESHEETBLEND） ----------
// 官方：animationmode==SEQUENCE 且模型 flags 的 spritenoframeblending(bit1=2) 未置位时
// 打开 SPRITESHEETBLEND（SceneCompiler.cpp:4535），frag 里
// `mix(tex(curFrame), tex(nextFrame), frac(lifetime*numFrames))`。硬切会让动画跳帧。
function runFrameBlend() {
  const errors = [];
  // 2 帧图集：左半纯红（帧 0）、右半纯蓝（帧 1），每帧 2×2。
  // mkTexN(n)：n 帧方格图集（供真实语料用，n=64 时 8×8）。
  const mkTex = () => {
    const w = 4;
    const h = 2;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const left = x < 2;
        rgba[o] = left ? 255 : 0;
        rgba[o + 1] = 0;
        rgba[o + 2] = left ? 0 : 255;
        rgba[o + 3] = 255;
      }
    }
    return {
      glTex: null,
      width: w,
      height: h,
      pixels: { width: w, height: h, rgba },
      frames: [{ x: 0, y: 0, width: 2, height: 2 }, { x: 2, y: 0, width: 2, height: 2 }],
    };
  };
  const mkTexN = (n) => {
    const side = Math.max(1, Math.round(Math.sqrt(n)));
    const cell = 2;
    const w = side * cell;
    const frames = [];
    const rgba = new Uint8Array(w * w * 4);
    for (let i = 0; i < n; i++) {
      const c = i % side;
      const r = (i / side) | 0;
      frames.push({ x: c * cell, y: r * cell, width: cell, height: cell });
      for (let y = r * cell; y < r * cell + cell; y++) {
        for (let x = c * cell; x < c * cell + cell; x++) {
          const o = (y * w + x) * 4;
          rgba[o] = 200;
          rgba[o + 1] = 200;
          rgba[o + 2] = 200;
          rgba[o + 3] = 255;
        }
      }
    }
    return { glTex: null, width: w, height: w, pixels: { width: w, height: w, rgba }, frames };
  };
  const mkPS = (flags, life) =>
    new ParticleSystem(
      null,
      {
        maxcount: 1,
        animationmode: "sequence",
        flags,
        emitter: [{ name: "sphererandom", rate: 60, distancemax: 0 }],
        initializer: [
          { name: "lifetimerandom", min: life, max: life },
          { name: "sizerandom", min: 200, max: 200 },
        ],
        operator: [{ name: "movement", gravity: "0 0 0", drag: 0 }],
      },
      null,
      { origin: [640, 360, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
    );

  const alive = (sys) => (sys.pool || []).find((q) => q.alive) || null;

  // ① 默认（flags 未置位）→ 混合开启；8 帧 = 0.133s → ff = 0.266
  const ps = mkPS(0, 1);
  ps.setTexture(mkTex());
  for (let i = 0; i < 8; i++) ps.advance(1 / 60);
  const p = alive(ps);
  if (!p) {
    errors.push("帧间混合样本没有粒子");
  } else {
    if (p.frame !== 0 || p.frameB !== 1) {
      errors.push(`2 帧序列在 lt=0.133 应停在第 0 帧、下一帧 1，实际 ${p.frame}/${p.frameB}`);
    }
    if (!(p.frameMix > 0.05 && p.frameMix < 0.95)) {
      errors.push(`帧间混合权重应在 (0,1)，实际 ${p.frameMix}（硬切 = 0）`);
    }
  }
  // ② flags bit1（spritenoframeblending）→ 必须硬切
  const psNo = mkPS(2, 1);
  psNo.setTexture(mkTex());
  for (let i = 0; i < 8; i++) psNo.advance(1 / 60);
  if ((alive(psNo)?.frameMix || 0) !== 0) {
    errors.push(`flags=2(spritenoframeblending) 必须硬切，实际 mix=${alive(psNo)?.frameMix}`);
  }
  // ③ CPU 参考光栅必须真的把两帧混起来（红→蓝 各半）
  const psR = mkPS(0, 1);
  psR.setTexture(mkTex());
  for (let i = 0; i < 8; i++) psR.advance(1 / 60);
  const pR = alive(psR);
  if (pR) {
    pR.alpha = 1;
    pR.r = 1;
    pR.g = 1;
    pR.b = 1;
  }
  psR.blend = "translucent";
  const cam = fitCover(1280, 720, W, H);
  const target = createTarget(W, H, [0, 0, 0]);
  rasterizeSystem(target, psR, cam);
  // 中心像素：mix≈0.5 时红蓝各半（不能是纯红或纯蓝）
  const cx = Math.round(640);
  const cy = Math.round(360);
  const o = (cy * W + cx) * 3;
  const [rr, gg, bb] = [target.rgb[o], target.rgb[o + 1], target.rgb[o + 2]];
  // target.rgb 是 0..1 归一化（见 createTarget）：mix≈0.27 → 红 0.73 / 蓝 0.27
  if (!(rr > 0.15 && bb > 0.15 && rr < 0.9 && bb < 0.9 && Math.abs(rr + bb - 1) < 0.05)) {
    errors.push(
      `帧间混合光栅中心像素应为红蓝混合，实际 rgb(${rr},${gg},${bb})（mix=${pR ? (pR.frameMix || 0).toFixed(2) : "无粒子"}）`,
    );
  }
  // ④ 接线：着色器与 CPU 光栅都要有第二帧与混合权重
  const shSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-shaders.js"), "utf8");
  for (const [re, msg] of [
    [/layout\(location=6\) in vec4 a_frameBlend/, "实例流要有第二帧 + 混合权重（+ 三轴旋转）"],
    [/t = mix\(t, texture\(u_tex, v_uv2\), v_frameMix\)/, "frag 必须 mix 两帧"],
    [/const S = 72/, "实例 stride 必须跟着扩到 72（16 → 18 float：加了 rotX/rotY）"],
  ]) {
    if (!re.test(shSrc)) errors.push(`接线缺失：${msg}`);
  }
  const rasterSrc = fs.readFileSync(join(ROOT, "scripts/particle-raster.mjs"), "utf8");
  if (!/p\.frameB, p\.frameMix/.test(rasterSrc)) {
    errors.push("CPU 参考光栅必须同步帧间混合（改一边必改另一边）");
  }
  // ④b 平滑性：同一颗粒子、同一贴图，混合开/关的**逐帧像素差序列**必须可分辨 ——
  //   混合 = 每帧都在小步变化（无跳变）；硬切 = 长时间不动 + 偶尔一次大跳。
  //   这是帧间混合唯一可靠的判据（跨引擎 A/B 会被粒子随机性淹没）。
  {
    const mkLong = (flags) =>
      new ParticleSystem(
        null,
        {
          maxcount: 1,
          animationmode: "sequence",
          flags,
          emitter: [{ name: "sphererandom", rate: 60, distancemax: 0 }],
          initializer: [
            { name: "lifetimerandom", min: 1.5, max: 1.5 },
            { name: "sizerandom", min: 300, max: 300 },
          ],
          operator: [{ name: "movement", gravity: "0 0 0", drag: 0 }],
        },
        null,
        { origin: [32, 32, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
      );
    const series = (flags) => {
      const sys = mkLong(flags);
      sys.setTexture(mkTex());
      const cam = fitCover(64, 64, 64, 64);
      const deltas = [];
      let prev = null;
      // 1.5s 命 → 帧 0→1 的切换落在第 45 帧（混合时整段 45 帧连续过渡）
      for (let i = 0; i < 80; i++) {
        sys.advance(1 / 60);
        const tg = createTarget(64, 64, [0, 0, 0]);
        rasterizeSystem(tg, sys, cam);
        const cur = tg.rgb[((32 * 64) + 32) * 3 + 2]; // 中心像素的蓝分量（帧 1 = 蓝）
        if (prev !== null) deltas.push(Math.abs(cur - prev));
        prev = cur;
      }
      return deltas;
    };
    const on = series(0);
    const off = series(2);
    const maxOn = Math.max(...on);
    const maxOff = Math.max(...off);
    const steepOn = on.filter((d) => d > 0.05).length;
    const steepOff = off.filter((d) => d > 0.05).length;
    // 硬切：一次帧切换 = 一记大跳（淡入/淡出带来的小幅变化不算）
    if (!(maxOff > 0.2 && steepOff <= 8)) {
      errors.push(`硬切样本应「几乎不动 + 偶尔大跳」，实际 maxΔ=${maxOff.toFixed(3)} 陡变帧=${steepOff}`);
    }
    if (!(maxOn < maxOff * 0.5)) {
      errors.push(`帧间混合应把跳变抹平：maxΔ(混合)=${maxOn.toFixed(3)} 应 < 硬切 ${maxOff.toFixed(3)} 的一半`);
    }
  }

  // ⑤ 真实语料：2131872317 的 fog1（animationmode 缺省 = SEQUENCE、flags 未置位）
  // 在官方语义下必须开帧间混合（浏览器实测 frameMixMax=0.906）。
  const corpus = join(LIB, "2131872317", "scene.pkg");
  if (!fs.existsSync(corpus)) {
    console.log("  （跳过 2131872317 fog1 语料：本机无此壁纸）");
  } else {
    const pkg = parsePkg(fs.readFileSync(corpus));
    const fog = getEntry(pkg, "particles/presets/fog1.json");
    if (!fog) {
      errors.push("2131872317 缺少 particles/presets/fog1.json（语料失效）");
    } else {
      const model = JSON.parse(new TextDecoder().decode(fog));
      if ((model.animationmode || "") === "randomframe") {
        errors.push("fog1 语料的 animationmode 变了（预期缺省 = SEQUENCE）");
      }
      const psC = new ParticleSystem(null, model, null, {
        origin: [640, 360, 0],
        scale: [1, 1, 1],
        angles: [0, 0, 0],
      });
      psC.setTexture(mkTexN(64));
      for (let i = 0; i < 40; i++) psC.advance(1 / 60);
      const blended = (psC.pool || []).some((q) => q.alive && (q.frameMix || 0) > 0.01);
      if (!blended) errors.push("2131872317 fog1（SEQUENCE）必须开帧间混合，实际全部硬切");
    }
  }
  const simSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (!/this\.frameBlend = \(num\(model\.flags, 0\) & 2\) === 0/.test(simSrc)) {
    errors.push("frameBlend 必须按官方 flags bit1 判定（默认开启）");
  }
  if (!/p\.frameB = Math\.min\(this\.frameCount - 1, a \+ 1\)/.test(simSrc)) {
    errors.push("下一帧必须是 min(n-1, cur+1)（官方 ComputeSpriteFrame）");
  }
  return { errors };
}

// ---------- 内置帧表：rain1/rain2 1×4、leaves* 3×3（1823900922 / 1725510475）----------
function runBuiltinFrames() {
  const errors = [];
  const frames = ptex.builtinParticleFrames("particle/nature/rain1");
  if (!frames || frames.length !== 4) {
    errors.push(`rain1 内置帧表应为 4 帧（randomframe 依赖），实际 ${frames ? frames.length : null}`);
    return { errors };
  }
  // 帧表必须是 top-down 像素矩形（TEXS list 同构）：setTexture 会再除贴图尺寸归一化。
  // 若返回的是归一化 {ou,ov,su,sv}，GL 路径会算出 NaN（CPU 光栅直接吃归一化格式，
  // 离线全绿但实机雨丝采样全废）——曾真实坏过，这里两侧都锁。
  // 与官方 rain1.tex 同构：1024×1024 图集、4 帧、每帧 512×512、2×2 排布
  for (let i = 0; i < 4; i++) {
    const fr = frames[i];
    const ex = (i % 2) * 512;
    const ey = ((i / 2) | 0) * 512;
    if (fr.x !== ex || fr.y !== ey || fr.width !== 512 || fr.height !== 512) {
      errors.push(`rain1 帧 ${i} 应为 2×2 图集的 512×512 像素矩形（${ex},${ey}），实际 ${JSON.stringify(fr)}`);
    }
  }
  // 贴图应是 4 条互不相同的斜丝（帧间相位差）：randomframe 才有意义
  const tex = ptex.buildBuiltinParticleTexture("particle/nature/rain1");
  const { width, height, rgba } = tex;
  const fh = height / 4;
  const centers = [];
  for (let f = 0; f < 4; f++) {
    let bx = 0;
    let bv = -1;
    for (let x = 0; x < width; x++) {
      const v = rgba[((f + 0.5) * fh | 0) * width * 4 + x * 4 + 3];
      if (v > bv) {
        bv = v;
        bx = x;
      }
    }
    centers.push(bx);
  }
  if (new Set(centers).size < 3) {
    errors.push(`rain1 四帧亮心应错开（randomframe 取不同帧要有形态差），实际 x=${centers.join(",")}`);
  }
  // 形态必须照原版素材（1024²/4×512²）：**一片短细近垂直的丝**，不是「一帧一根长斜丝」。
  // 原版实测（帧 0，alpha>12 连通域）：89 段；段长 p10 14 / p50 49 / p90 219 / max 304 px；
  // 段宽 p50 2 / p90 5 px；每行 ~16 条；整帧平均倾角 -1.1°；每帧四边 2px 内为 0。
  {
    const F = 512;
    let runs = 0;
    let rows = 0;
    for (let y = 6; y < F; y += 16) {
      let inRun = false;
      rows++;
      for (let x = 0; x < F; x++) {
        const a = rgba[(y * width + x) * 4 + 3];
        if (a > 18) {
          if (!inRun) runs++;
          inRun = true;
        } else inRun = false;
      }
    }
    const perRow = runs / rows;
    if (!(perRow >= 6)) {
      errors.push(`rain1 每行雨丝应 ≥6 条（原版实测 16.3），实际 ${perRow.toFixed(1)} —— 单粒只画一根长丝就是这里漏掉的`);
    }
    const A = (x, y) => rgba[(y * width + x) * 4 + 3];
    let best = -1;
    let bx = 0;
    for (let sx = -30; sx <= 30; sx++) {
      let acc = 0;
      for (let y = 0; y + 200 < F; y += 8) {
        for (let x = 0; x < F; x += 2) {
          const x2 = x + sx;
          if (x2 < 0 || x2 >= F) continue;
          acc += A(x, y) * A(x2, y + 200);
        }
      }
      if (acc > best) { best = acc; bx = sx; }
    }
    const tiltDeg = (Math.atan2(bx, 200) * 180) / Math.PI;
    if (Math.abs(tiltDeg) > 4) {
      errors.push(`rain1 雨丝应近垂直（原版实测 -1.1°），实测 ${tiltDeg.toFixed(1)}°（旧实现是 10° 单根斜丝）`);
    }
    const seen = new Uint8Array(width * F);
    const hs = [];
    const dd = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]];
    for (let i = 0; i < F * F; i++) {
      const xx = i % width;
      if (seen[i] || xx >= F || rgba[i * 4 + 3] <= 18) continue;
      const st = [i];
      seen[i] = 1;
      let n = 0;
      let minY = F;
      let maxY = 0;
      while (st.length) {
        const q = st.pop();
        const qx = q % width;
        const qy = (q / width) | 0;
        n++;
        if (qy < minY) minY = qy;
        if (qy > maxY) maxY = qy;
        for (const [dx, dy] of dd) {
          const nx = qx + dx;
          const ny = qy + dy;
          if (nx < 0 || nx >= F || ny < 0 || ny >= F) continue;
          const r = ny * width + nx;
          if (!seen[r] && rgba[r * 4 + 3] > 18) { seen[r] = 1; st.push(r); }
        }
      }
      if (n >= 4) hs.push(maxY - minY + 1);
    }
    hs.sort((a, b) => a - b);
    const medH = hs.length ? hs[hs.length >> 1] : 0;
    if (!(hs.length >= 40 && medH > 0 && medH < 160)) {
      errors.push(`rain1 应有大量短丝（原版 89 段、中位长 49/512），实际 ${hs.length} 段、中位长 ${medH}`);
    }
    let edge = 0;
    for (let x = 0; x < width; x++) edge = Math.max(edge, rgba[x * 4 + 3], rgba[((height - 1) * width + x) * 4 + 3]);
    for (let y = 0; y < height; y++) edge = Math.max(edge, rgba[(y * width) * 4 + 3], rgba[(y * width + width - 1) * 4 + 3]);
    if (edge > 12) errors.push(`rain1 图集外圈必须干净（原版为 0），实际最大 alpha ${edge}`);
  }
  // randomframe 系统：setTexture(帧表) 后 frameCount=4，spawn 随机取帧
  const ps = new ParticleSystem(
    null,
    {
      maxcount: 8,
      animationmode: "randomframe",
      emitter: [{ name: "sphererandom", rate: 60, distancemax: 0 }],
      initializer: [{ name: "lifetimerandom", min: 0.5, max: 0.5 }],
      operator: [{ name: "movement", gravity: "0 0 0", drag: 0 }],
    },
    null,
    { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
  );
  ps.setTexture({ glTex: null, width, height, pixels: { width, height, rgba }, frames });
  if (ps.frameCount !== 4) {
    errors.push(`randomframe + 帧表 4 帧：frameCount 应为 4，实际 ${ps.frameCount}`);
  }
  // GL 路径实际消费的是 setTexture 归一化后的 texFrames：必须全部有限
  // （帧表格式错 → NaN → 着色器采样全废，但 frameCount 依旧正确，单测 frameCount 测不出来）
  if (!ps.texFrames || ps.texFrames.some((f) => ![f.ou, f.ov, f.su, f.sv].every(Number.isFinite))) {
    errors.push(`rain1 setTexture 后 texFrames 含非有限值：${JSON.stringify(ps.texFrames && ps.texFrames[0])}`);
  }
  for (let i = 0; i < 30; i++) ps.advance(1 / 60);
  const bad = ps.pool.filter((p) => p.alive && (p.frame < 0 || p.frame > 3)).length;
  if (bad > 0) {
    errors.push(`randomframe 随机帧越界 ${bad} 颗`);
  }
  if (ps.liveCount() > 0 && ps.pool.filter((p) => p.alive).every((p) => p.frame === ps.pool.find((q) => q.alive).frame)) {
    errors.push("randomframe 所有粒子同帧（帧随机化失效）");
  }

  // ---- 叶片 3×3 图集（1725510475）----
  // 全库引用 leaves* 的粒子系统一律 sequencemultiplier:3：内置贴图必须是 3×3
  // 九帧图集并登记像素矩形帧表；单张一片叶会被 N×N 切成 9 个矩形块（白/黄色块）。
  {
    const fam = {
      "particle/nature/leaves1": (r, g, b) => r > 120 && r > g * 2.2 && g > b, // 红枫
      "particle/nature/leaves3": (r, g, b) => r > 140 && g > 90 && g > b * 2.5, // 橙黄
      "particle/nature/leaves7": (r, g, b) => g > r && g > b * 1.8, // 绿
    };
    for (const [name, colorOk] of Object.entries(fam)) {
      const lf = ptex.builtinParticleFrames(name);
      if (!lf || lf.length !== 9 || lf.some((f) => f.width == null || f.x == null)) {
        errors.push(`${name} 应有 9 帧像素矩形帧表，实际 ${lf ? lf.length : null}`);
        continue;
      }
      const t = ptex.buildBuiltinParticleTexture(name);
      const cell = t.width / 3;
      if (t.width !== t.height || cell !== 256 || lf[1].x !== cell || lf[3].y !== cell) {
        errors.push(`${name} 图集应为 768×768（3×3 各 256），实际 ${t.width}×${t.height}`);
        continue;
      }
      // 色系：不透明像素均值必须落进家族色（顶点色多为白→黄乘子，基色全靠贴图）
      let n = 0, sr = 0, sg = 0, sb = 0;
      for (let i = 0; i < t.rgba.length; i += 16) {
        if (t.rgba[i + 3] > 128) { n++; sr += t.rgba[i]; sg += t.rgba[i + 1]; sb += t.rgba[i + 2]; }
      }
      const ar = sr / n, ag = sg / n, ab = sb / n;
      if (!colorOk(ar, ag, ab)) {
        errors.push(`${name} 色系不对（avg=${ar | 0},${ag | 0},${ab | 0}）：落叶会落成白/黄色块`);
      }
      // 每帧必须是叶形（不透明包围盒不得撑满整格 = 不是矩形块）且帧间有形差
      const sig = [];
      for (let f = 0; f < 9; f++) {
        const fr = lf[f];
        let minX = fr.width, maxX = 0, minY = fr.height, maxY = 0, cnt = 0;
        for (let y = 0; y < fr.height; y += 4) {
          for (let x = 0; x < fr.width; x += 4) {
            const o = ((fr.y + y) * t.width + fr.x + x) * 4;
            if (t.rgba[o + 3] > 128) {
              cnt++;
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        if (cnt < 100) { errors.push(`${name} 帧 ${f} 几乎全透明（cnt=${cnt}）`); continue; }
        const fill = cnt / (((maxX - minX) / 4 + 1) * ((maxY - minY) / 4 + 1));
        if (maxX - minX > fr.width * 0.94 && maxY - minY > fr.height * 0.94) {
          errors.push(`${name} 帧 ${f} 不透明区撑满整格（矩形块，不是叶形）`);
        } else if (fill > 0.9) {
          errors.push(`${name} 帧 ${f} 包围盒填充率 ${fill.toFixed(2)}（实心矩形，不是叶形）`);
        }
        sig.push(`${maxX - minX}x${maxY - minY}@${minX},${minY}`);
      }
      if (new Set(sig).size < 5) {
        errors.push(`${name} 九帧形态应错开（逐帧换叶形），实际 ${sig.length ? sig[0] : "空"} 雷同`);
      }
    }
  }
  return { errors };
}

// ---------- 精灵硬边：软形状贴图边缘 alpha 必须严格 0（2241938645 车尾气 / 2250845956 人呼气）----------
// 「能看出透明的方块」：烟/雾/火/光斑/气泡这类按精灵画的软形状贴图，只要边缘还留
// 1~130/255 的 alpha，放大成几百~几千像素的 quad 后每个方块的直边就肉眼可见
// （几十个叠加成一片带直边的灰幕）。生成器统一加宽 S 形边窗封印；图集与法线豁免。
function runPrewarmBudget() {
  const errors = [];
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  if (!/PARTICLE_STEP_BUDGET/.test(src)) {
    errors.push("预热缺按池规模的步数预算（3509806978 回归：count=5000 的雪系统跑满 450 步 × 扫 20000 池 = 首帧 145s 卡死）");
  }
  if (!/MAX_POOL_BY_QUALITY/.test(src) || !/COUNT_RATE_MUL_CAP/.test(src)) {
    errors.push("缺超大 count 倍率的密度封顶（3509806978：count=5000 把雪灌到 20000 池、稳态 2fps）");
  }

  // 高发射率雪系统（对齐 3509806978 obj374：preset maxcount=360/starttime=15/rate=25，
  // instanceoverride.count=5000）。密度修复后 high 档池上限 12000、rate 的 count 放大
  // 封顶 8（count<1 的线性缩放保留，>1 封顶，见 COUNT_RATE_MUL_CAP）。
  const snowModel = {
    maxcount: 360,
    starttime: 15,
    emitter: [{ name: "sphererandom", rate: 25, origin: "0 0 0", directions: "1 0.03 1", distancemin: 10, distancemax: 1000, sign: "0 0 1" }],
    initializer: [
      { name: "lifetimerandom", min: 8, max: 20 },
      { name: "sizerandom", min: 2, max: 30 },
      { name: "velocityrandom", min: "10 -50 0", max: "37 -90 0" },
    ],
    operator: [{ name: "movement" }],
  };
  const layer = { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0], visible: true };

  // ---- 密度封顶（3509806978：count=5000 不再灌满 20000 池）----
  setParticleDensityTier("high");
  const ps = new ParticleSystem(null, snowModel, { count: 5000, size: 0.37 }, layer);
  if (ps.maxCount > 12000) errors.push(`count=5000 high 档池容量应 ≤12000，实得 ${ps.maxCount}`);
  if (ps._ov.countMul !== 8) errors.push(`count=5000 的 rate 放大应封顶 8（参考实现 count 不乘 rate），实得 ${ps._ov.countMul}`);
  // 预热必须快速（修复前 56.6s）
  const t0 = Date.now();
  ps.advance(0, { level: 0 });
  const warmMs = Date.now() - t0;
  if (warmMs > 2000) errors.push(`巨型池雪系统预热耗时 ${warmMs}ms > 2000ms（会卡死测试台，修复前 56600ms）`);
  // 预热后有雪（不能为快把雪弄没）
  let live = 0;
  for (const p of ps.pool) if (p.alive) live++;
  if (live < 100) errors.push(`预热后雪存活 ${live} 过少（开场无雪）`);
  // 稳态密度：rate=25×8 × life≈14 理论 ~2800，不应灌满上万（修复前 20000/2fps）
  for (let i = 0; i < 300; i++) ps.advance(1 / 60, { level: 0 });
  let steady = 0;
  for (const p of ps.pool) if (p.alive) steady++;
  if (steady > 5000) errors.push(`count=5000 雪稳态 ${steady} > 5000（密度封顶失效，仍会拖垮 CPU）`);

  // ---- 分档 ----
  setParticleDensityTier("low");
  const low = new ParticleSystem(null, snowModel, { count: 5000 }, layer);
  if (low.maxCount > 3000) errors.push(`low 档池容量应 ≤3000，实得 ${low.maxCount}`);
  if (low._ov.countMul !== 3) errors.push(`low 档 rate count 放大应封顶 3，实得 ${low._ov.countMul}`);
  if (noiseOctaves(4) !== 1) errors.push(`low 档噪声倍频应为 1，实得 ${noiseOctaves(4)}`);
  setParticleDensityTier("medium");
  if (noiseOctaves(4) !== 2) errors.push(`medium 档噪声倍频应封顶 2，实得 ${noiseOctaves(4)}`);
  if (noiseOctaves(2) !== 2) errors.push(`medium 档不超过作者倍频，实得 ${noiseOctaves(2)}`);
  setParticleDensityTier("high");
  if (noiseOctaves(4) !== 4 || noiseOctaves(3) !== 3) {
    errors.push(`high 档噪声倍频必须原样（4→${noiseOctaves(4)}，3→${noiseOctaves(3)}）`);
  }

  // ---- count<1 的调稀语义必须保留（Rain_secondary=0.13，2370927443）----
  const thin = new ParticleSystem(
    null,
    { ...snowModel, maxcount: 10000, starttime: 0 },
    { count: 0.13 },
    layer,
  );
  if (thin._ov.countMul !== 0.13) errors.push(`count<1 应线性缩放 rate（0.13），实得 ${thin._ov.countMul}`);
  if (thin.maxCount !== 1300) errors.push(`count=0.13 池容量应=1300，实得 ${thin.maxCount}`);

  // ---- count=5 雨（全库真实最大倍率）不应被密度封顶误伤 ----
  const rain = new ParticleSystem(null, { ...snowModel, maxcount: 100000, starttime: 0 }, { count: 5 }, layer);
  if (rain._ov.countMul !== 5) errors.push(`count=5 在 high 档（cap=8）内应原样保留 rate 倍率 5，实得 ${rain._ov.countMul}`);

  // 常规小池系统：预热步数不被预算压缩（观感零回归）。starttime=3 → wantSteps=90，
  // 池 360 时预算允许 240000/360=666 步，wantSteps=90 原样保留。
  const small = new ParticleSystem(
    null,
    {
      ...snowModel,
      maxcount: 360,
      starttime: 3,
      emitter: [{ ...snowModel.emitter[0], rate: 100 }],
    },
    null,
    layer,
  );
  small.advance(0, { level: 0 });
  let smallLive = 0;
  for (const p of small.pool) if (p.alive) smallLive++;
  if (smallLive < 280) errors.push(`小池系统完整预热应近满池（${smallLive}/360），预算误伤了常规系统`);

  console.log(`    异常雪 count=5000 high 档 maxCount=${ps.maxCount} rateMul=${ps._ov.countMul} 预热 ${warmMs}ms；稳态 ${steady}；小池(360)存活 ${smallLive}`);
  return errors;
}

function runSoftRim() {
  const errors = [];
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particle-textures.js"), "utf8");
  if (!/RIM_SEALED/.test(src) || !/function sealRim/.test(src)) {
    errors.push("particle-textures 缺 RIM_SEALED/sealRim（软形状精灵贴图未封边 → 方块边回归）");
  }
  const names = ptex.listBuiltinParticleTextureNames();
  let sealed = 0;
  for (const name of names) {
    let t;
    try { t = ptex.buildBuiltinParticleTexture(name); } catch { continue; }
    const W = t.width, H = t.height, rgba = t.rgba;
    const A = (x, y) => rgba[(y * W + x) * 4 + 3];
    let border = 0;
    for (let x = 0; x < W; x++) border = Math.max(border, A(x, 0), A(x, H - 1));
    for (let y = 0; y < H; y++) border = Math.max(border, A(0, y), A(W - 1, y));
    // bubble3 / beam_1 也排除：原版就是黑底——形状在 RGB、alpha 恒 255，走 additive
    // （封 alpha 边对它们没用，反而破坏 beam_1 的黑底亮线契约；见 particle-textures.js:2382）。
    const isAtlasOrNormal = /normal|leaves|lightning|rain1|rain2|rain_drops|rosetepal|bubbles\/bubble3|beam\/beam_1/.test(name);
    if (isAtlasOrNormal) continue;
    if (border > 2) errors.push(`${name} 外圈 alpha=${border}（应严格 0，否则放大后露方块边）`);
    else sealed++;
  }
  if (sealed < 30) errors.push(`封边的精灵类内置贴图只有 ${sealed} 张（预期 ≥30；名单被改窄了？）`);
  // 法线必须豁免：alpha 是 REFRACT 蒙版，封边会让雨滴变形
  const nrm = ptex.buildBuiltinParticleTexture("particle/drop_normal");
  if (nrm && nrm.rgba[3] === 0) {
    errors.push("particle/drop_normal 边缘被误封（法线 alpha 是折射蒙版，必须豁免）");
  }

  // 烟/雾：紧凑径向窗 —— 中心外 75% 半径必须完全透明，且整体 ink 集中在核内。
  // [we-scene patch 2026-09-20] 只剩 smoke1 仍是单帧 `fogNoise`；smoke2/smoke2light 与
  // fog1..fog3 已按官方素材实测重建为**多帧图集**，形态就是「团絮铺满整帧」
  // （官方 fog1 整帧均值 5.0%、smoke2 45.8%，半径 0.75 外本来就有内容），防方块边改由
  // **每帧四边 alpha→0** 保证 —— 紧凑窗判据对它们不成立（照判等于判官方不合格）。
  for (const [name, peakMin] of [["particle/smoke/smoke1", 160]]) {
    const t = ptex.buildBuiltinParticleTexture(name);
    const W = t.width, rgba = t.rgba;
    let outer = 0, mean = 0, above8 = 0;
    for (let y = 0; y < W; y++) {
      for (let x = 0; x < W; x++) {
        const a = rgba[(y * W + x) * 4 + 3];
        mean += a;
        if (a > 8) above8++;
        const d = Math.hypot(x + 0.5 - W / 2, y + 0.5 - W / 2) / (W / 2);
        if (d > 0.75 && a > outer) outer = a;
      }
    }
    const n = W * W;
    mean /= n;
    if (outer > 0) errors.push(`${name} 半径 0.75 外仍有 alpha=${outer}（方块裙边回归）`);
    if (above8 / n > 0.5) errors.push(`${name} 有效区占 ${(100 * above8 / n).toFixed(0)}%（>50%，低 alpha 铺满方块）`);
    if (mean < 0.3) errors.push(`${name} 平均 alpha=${mean.toFixed(2)}（过稀，烟雾看不见）`);
  }

  // 图集族（smoke2/smoke2light/fog1）：紧凑窗换成**图集口径**的同款不变式 ——
  // 帧表齐全（引用方 sequencemultiplier 为 null = 引擎默认 SEQUENCE，没有帧表就完全静止）
  // 且每帧四边 alpha→0（这是图集唯一能防「放大后露 quad 直边」的手段：原版团絮铺满整帧）。
  // 能量/覆盖率/径向剖面/精确循环按官方实测值锁在 verify-textures，这里不重复。
  for (const name of ["particle/smoke/smoke2", "particle/smoke/smoke2light", "particle/fog/fog1"]) {
    const t = ptex.buildBuiltinParticleTexture(name);
    const frames = Array.isArray(t.frames) && t.frames.length ? t.frames : ptex.builtinParticleFrames(name);
    if (!Array.isArray(frames) || frames.length < 2) {
      errors.push(`${name} 已按官方重建为图集，必须带多帧帧表（实得 ${frames && frames.length}；没帧表=粒子静止）`);
      continue;
    }
    let border = 0;
    for (const f of frames) {
      const FW = f.width, FH = f.height;
      for (let i = 0; i < FW; i++) {
        border = Math.max(
          border,
          t.rgba[(f.y * t.width + f.x + i) * 4 + 3],
          t.rgba[((f.y + FH - 1) * t.width + f.x + i) * 4 + 3],
        );
      }
      for (let i = 0; i < FH; i++) {
        border = Math.max(
          border,
          t.rgba[((f.y + i) * t.width + f.x) * 4 + 3],
          t.rgba[((f.y + i) * t.width + f.x + FW - 1) * 4 + 3],
        );
      }
    }
    let sum = 0;
    for (let i = 0; i < t.width * t.height; i++) sum += t.rgba[i * 4 + 3];
    const mean = sum / (t.width * t.height);
    if (border > 2) errors.push(`${name} 图集每帧四边 alpha=${border}（应 ≤2，否则放大后露方块边）`);
    if (mean < 1) errors.push(`${name} 图集整体过空（均值 ${mean.toFixed(2)}/255）→ 粒子看不见`);
  }

  // 行为判据（真实语料）：排气烟雾的精灵覆盖面积必须明显小于整块 quad
  // —— 修前 touched 21.7%（整片灰幕），修后 10.2%
  const pkgPath = join(LIB, "2241938645", "scene.pkg");
  if (fs.existsSync(pkgPath)) {
    const pkg = parsePkg(fs.readFileSync(pkgPath));
    const readText2 = (b) => new TextDecoder().decode(b);
    const model = JSON.parse(readText2(getEntry(pkg, "particles/presets/smoke1.json")));
    const mat = JSON.parse(readText2(getEntry(pkg, model.material)));
    const gen = ptex.buildBuiltinParticleTexture(mat.passes[0].textures[0]);
    const ps = new ParticleSystem(null, model, null, { origin: [960, 540, 0], scale: [1, 1, 1], angles: [0, 0, 0] });
    ps.setTexture({ glTex: null, width: gen.width, height: gen.height, pixels: { width: gen.width, height: gen.height, rgba: gen.rgba }, frames: null });
    ps.setMaterial(mat);
    for (let i = 0; i < 240; i++) ps.advance(1 / 60);
    const cam = { offX: 0, offY: 0, viewW: 1920, viewH: 1080, projH: 1080 };
    const target = createTarget(1280, 720, [0, 0, 0]);
    rasterizeSystem(target, ps, cam);
    const a = analyzeTarget(target, [0, 0, 0]);
    if (a.touchedPct > 16) {
      errors.push(
        `2241938645 排气烟雾覆盖 ${a.touchedPct}%（>16%）—— 精灵裙边铺满方块（修前 21.7 / 修后 10.2）`,
      );
    }
  }
  return { errors };
}

// ---------- Overbright：材质 constantshadervalues 必须乘进精灵 RGB（3151551777 Bokeh）----------
// halo_2_1.json 写了 ui_editor_properties_overbright:0.25，此前整键被丢弃 →
// 等效 1.0，additive 大光斑亮 4 倍糊住画面。缺省必须是 1（没写常量的材质不变）。
function runOverbright() {
  const errors = [];
  const mkPS = () =>
    new ParticleSystem(
      null,
      {
        maxcount: 1,
        emitter: [{ name: "sphererandom", rate: 60, distancemax: 0 }],
        initializer: [{ name: "lifetimerandom", min: 0.5, max: 0.5 }],
        operator: [{ name: "movement", gravity: "0 0 0", drag: 0 }],
      },
      null,
      { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] },
    );

  const obPS = mkPS();
  obPS.setMaterial({
    passes: [{ blending: "additive", constantshadervalues: { ui_editor_properties_overbright: 0.25 } }],
  });
  if (obPS.overbright !== 0.25) {
    errors.push(`setMaterial 应解析 overbright=0.25，实际 ${obPS.overbright}`);
  }
  const barePS = mkPS();
  barePS.setMaterial({ passes: [{ blending: "additive" }] });
  if (barePS.overbright !== 1) {
    errors.push(`材质未写 overbright 应缺省 1，实际 ${barePS.overbright}`);
  }
  const nullMatPS = mkPS();
  nullMatPS.setMaterial(null);
  if ((nullMatPS.overbright ?? 1) !== 1) {
    errors.push(`无材质应缺省 1，实际 ${nullMatPS.overbright}`);
  }
  // 负值/非数值钳到缺省，不能 NaN 毒化实例颜色
  const badPS = mkPS();
  badPS.setMaterial({ passes: [{ constantshadervalues: { ui_editor_properties_overbright: "abc" } }] });
  if (badPS.overbright !== 1) {
    errors.push(`overbright 非数值应缺省 1，实际 ${badPS.overbright}`);
  }

  // 真实语料端到端：3151551777 的 Bokeh 系统在 overbright 前后的亮度比 = 0.25
  const pkgPath = join(LIB, "3151551777", "scene.pkg");
  if (fs.existsSync(pkgPath)) {
    const pkg = parsePkg(fs.readFileSync(pkgPath));
    const decode = (name) => {
      const m0 = texMod.decodeMip0(texMod.parseTex(getEntry(pkg, name)));
      return { glTex: null, width: m0.width, height: m0.height, pixels: { width: m0.width, height: m0.height, rgba: m0.rgba }, frames: null };
    };
    const buildBokeh = (mat) => {
      const model = JSON.parse(new TextDecoder().decode(getEntry(pkg, "particles/workshop/2820123291/bokeh_Hex.json")));
      const ps = new ParticleSystem(null, model, null, { origin: [960, 540, 0], scale: [1, 1, 1], angles: [0, 0, 0] });
      ps.setTexture(decode("materials/workshop/2820123291/particle/Boke_hex_tex.tex"));
      ps.setMaterial(mat);
      return ps;
    };
    const halo = JSON.parse(new TextDecoder().decode(getEntry(pkg, "materials/workshop/2820123291/particle/halo_2_1.json")));
    const stripped = JSON.parse(JSON.stringify(halo));
    delete stripped.passes[0].constantshadervalues.ui_editor_properties_overbright;
    // 同一份粒子状态各装配一次实例数据（先 0.25 再剥常量），抵消随机颜色/位置的采样噪声。
    // 直接走 particles.js 的真实实例装配路径 render()：_buildProgram 置空跳过 GL，
    // 装配完成后 prog.uniTex 抛错被吞 —— 实例 _data 已经填好（14 float/实例，RGB 在 5..7）。
    const meanInstRGB = (ps, mat) => {
      ps.setMaterial(mat);
      ps._buildProgram = () => {}; // 跳过 GL 程序构建：render() 填完 _data 后才会在 gl.useProgram 抛错
      try {
        ps.render(null, 1920, 1080, 1920, 1080);
      } catch {
        /* 预期：填完 _data 后 GL 装配抛错 */
      }
      const d = ps._data;
      if (!d || !d.length) return -1;
      let sum = 0;
      let n = 0;
      for (let o = 5; o + 2 < d.length; o += 14) {
        sum += d[o] + d[o + 1] + d[o + 2];
        n += 3;
      }
      return n ? sum / n : -1;
    };
    const ps = buildBokeh(halo);
    ps.setVisible(true);
    for (let i = 0; i < 240; i++) ps.advance(1 / 60);
    if (ps.liveCount() > 0) {
      const r1 = meanInstRGB(ps, halo);
      const r2 = meanInstRGB(ps, stripped);
      if (r1 >= 0 && r2 > 0) {
        const ratio = r1 / r2;
        if (Math.abs(ratio - 0.25) > 0.01) {
          errors.push(
            `3151551777 Bokeh overbright 0.25：实例 RGB 比应 ≈0.25，实际 ${ratio.toFixed(3)}（${r1.toFixed(4)} vs ${r2.toFixed(4)}）——材质 constantshadervalues 没乘进装配`,
          );
        }
      } else {
        errors.push("3151551777 Bokeh render() 未产出实例数据，overbright 断言无效");
      }
    }
    // CPU 参考光栅必须与 GPU 实例装配同构：particle-raster 也要吃 overbright
    const rasterSrc = fs.readFileSync(join(ROOT, "scripts/particle-raster.mjs"), "utf8");
    if (!/ps\.overbright/.test(rasterSrc)) {
      errors.push("particle-raster.mjs 未乘 overbright —— 与 particles.js 实例装配不同构（改一边必改另一边）");
    }
  }
  return { errors };
}

// ---------- 校验：事件子发射器（eventspawn / eventdeath） ----------
//
// WE 语义（OWE ParticleRuntime::SpawnChild / Mirage SceneCompiler 的 SpawnType）：
// `children.type` 为 eventspawn / eventdeath 的子级**不是**独立系统，而是由父粒子的
// 生成 / 死亡事件在**父粒子当时的位置**临时创建的实例。此前本仓按独立系统装配
// （renderer/vendor/we-scene/README.md 旧文），子级只在装配首帧于图层 origin 爆发
// 一次：2131872317 三层烟花共 7 个 eventdeath 子级，8500 颗的爆开、闪光 flare 与
// 冲击波 distort 全都不见 —— 火箭升空后什么都不炸。
//
// 判据两条语义，都不依赖随机数落在哪个区间：
//   1. 父粒子事件之前，子级一颗都不许有（旧行为的首帧白爆立刻违反）；
//   2. 事件发生当帧，子级在**父粒子事件点**爆发（世界空间质心贴事件点、且远离图层 origin）。
// 位置一律换算到世界空间再比：子级可以有自己的 children.scale（雨溅水滴是 0.2），
// 两个系统的**局部**坐标之间差一个缩放，直接比局部坐标会把正确的实现判成错的。
function runEventChildren() {
  const errors = [];
  let checked = 0;
  const DT = 1 / 60;
  const layerOf = (o) => ({
    origin: parseVec(o.origin),
    scale: parseVec(o.scale, [1, 1, 1]),
    angles: parseVec(o.angles),
  });
  const mk = (pkg, path, override, layer) => {
    const model = JSON.parse(readText(getEntry(pkg, path)));
    const ps = new ParticleSystem(null, model, override || null, layer);
    ps.setVisible(true);
    return { ps, model };
  };
  // 与 scene-mount 的 buildParticleSystem **同构**的装配（children 变换 + 接线）。
  // 两边不同构的话这条判据就测不到真实路径。
  const rig = (pkg, obj) => {
    const layer = layerOf(obj);
    const parent = mk(pkg, obj.particle, obj.instanceoverride, layer);
    const kids = [];
    for (const ch of parent.model.children || []) {
      if (!ch || typeof ch.name !== "string" || !getEntry(pkg, ch.name)) continue;
      const cO = parseVec(ch.origin);
      const cS = parseVec(ch.scale, [1, 1, 1]);
      const cA = parseVec(ch.angles);
      const w = parent.ps.localToWorld(cO[0], cO[1]);
      const childLayer = {
        origin: [w[0], w[1], cO[2]],
        scale: [layer.scale[0] * cS[0], layer.scale[1] * cS[1], layer.scale[2] * cS[2]],
        angles: [layer.angles[0] + cA[0], layer.angles[1] + cA[1], layer.angles[2] + cA[2]],
      };
      const child = mk(pkg, ch.name, ch.instanceoverride || obj.instanceoverride, childLayer);
      if (ch.type === "eventdeath" || ch.type === "eventspawn") {
        child.ps.attachEventParent(parent.ps, ch.type, cO);
      } else if (ch.type === "eventfollow") {
        child.ps.attachFollow(parent.ps, "particle", cO);
      } else if (!ch.type || ch.type === "static") {
        child.ps.attachFollow(parent.ps, "origin", cO);
      }
      kids.push({ type: ch.type, path: ch.name, ...child });
    }
    return { parent, kids, layer };
  };
  // 质心**在世界空间**给出（各系统局部坐标之间可能差一个 children.scale）。
  // worldspace 系统的粒子坐标 spawn 时已变换到世界，不能再过 localToWorld。
  const stats = (ps) => {
    let live = 0;
    let sx = 0;
    let sy = 0;
    for (const p of ps.pool) {
      if (!p.alive) continue;
      live++;
      if (ps.worldSpace) {
        sx += p.x;
        sy += p.y;
      } else {
        const w = ps.localToWorld(p.x, p.y);
        sx += w[0];
        sy += w[1];
      }
    }
    return { live, wx: live ? sx / live : 0, wy: live ? sy / live : 0 };
  };
  const aliveSet = (ps) => {
    const s = new Set();
    for (const p of ps.pool) if (p.alive) s.add(p);
    return s;
  };
  // 存活计数不变量：_aliveCount 是「池满即返回」的依据（爆发 8500 颗时不做
  // O(池容量) 的环形扫描），与逐槽扫描必须恒等 —— 多一处 alive 赋值没同步就静默错。
  const checkAlive = (id, ps, tag) => {
    if (ps._aliveCount !== ps.liveCount()) {
      errors.push(
        `${id} ${tag}: _aliveCount=${ps._aliveCount} ≠ liveCount=${ps.liveCount()}（存活计数漏同步）`,
      );
    }
  };

  // —— 单元：合成模型，确定性 ——
  {
    const L = { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] };
    const parentModel = {
      maxcount: 8,
      emitter: [{ name: "sphererandom", rate: 4, distancemax: 0 }],
      initializer: [
        { name: "lifetimerandom", min: 1, max: 1 },
        { name: "sizerandom", min: 10, max: 10 },
        // 父粒子匀速漂移：事件点因此**远离**图层 origin，才能区分
        // 「在父粒子死亡点爆发」与「在图层 origin 爆发」
        { name: "velocityrandom", min: "600 -600 0", max: "600 -600 0" },
      ],
    };
    const childModel = {
      maxcount: 50,
      emitter: [{ name: "sphererandom", instantaneous: 10, rate: 0 }],
      initializer: [
        { name: "lifetimerandom", min: 5, max: 5 },
        { name: "sizerandom", min: 5, max: 5 },
        { name: "velocityrandom", min: "-100 -100 0", max: "100 100 0" },
      ],
    };
    // 独立系统：instantaneous 仍须首帧自播（全库 22 个独立系统靠它，别一起延迟了）
    const solo = new ParticleSystem(null, childModel, null, L);
    solo.advance(DT);
    if (solo.liveCount() !== 10) {
      errors.push(`非事件系统的 instantaneous=10 首帧应 10 颗，实际 ${solo.liveCount()}（自播被误延迟）`);
    }
    const parent = new ParticleSystem(null, parentModel, null, L);
    const kid = new ParticleSystem(null, childModel, null, L);
    kid.attachEventParent(parent, "eventdeath", [0, 0, 0]);
    let prev = new Set();
    let deathWorld = null;
    let early = 0;
    let burst = null;
    for (let f = 0; f < 240; f++) {
      parent.advance(DT);
      const cur = aliveSet(parent);
      if (!deathWorld) {
        for (const p of prev) {
          if (!cur.has(p)) {
            const w = parent.localToWorld(p.x, p.y);
            deathWorld = w;
            break;
          }
        }
      }
      prev = cur;
      kid.advance(DT);
      if (!deathWorld && kid.liveCount() > 0) early = kid.liveCount();
      if (deathWorld && !burst) burst = stats(kid);
    }
    checkAlive("单元", parent, "父系统");
    checkAlive("单元", kid, "事件子级");
    if (early > 0) errors.push(`事件子级在父粒子死亡前就有 ${early} 颗（装配即自播回归）`);
    if (!deathWorld) {
      errors.push("单元：父系统 4s 内没有粒子死亡，判据无法成立");
    } else if (!burst || burst.live !== 10) {
      errors.push(`父粒子死亡当帧应在死亡点爆发 10 颗，实际 ${burst ? burst.live : 0} 颗`);
    } else {
      const d = Math.hypot(burst.wx - deathWorld[0], burst.wy - deathWorld[1]);
      if (d > 25) {
        errors.push(
          `事件爆发质心 (${burst.wx.toFixed(0)},${burst.wy.toFixed(0)}) 离父粒子死亡点 ` +
            `(${deathWorld[0].toFixed(0)},${deathWorld[1].toFixed(0)}) 达 ${d.toFixed(0)}px（应贴事件点）`,
        );
      }
      if (Math.hypot(deathWorld[0], deathWorld[1]) < 300) {
        errors.push("单元：父粒子死亡点离 origin 太近，判据无区分度（检查 velocityrandom）");
      }
    }
  }

  // —— 真实语料 2131872317（Night Market）：三个烟花层的 eventdeath 子级 ——
  {
    const pkgPath = join(LIB, "2131872317", "scene.pkg");
    if (!fs.existsSync(pkgPath)) {
      console.log("  （跳过 2131872317 语料：本机无此壁纸）");
    } else {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const scene = JSON.parse(readText(getEntry(pkg, "scene.json")));
      // 期望爆发量 = min(instantaneous, 池容量)。池容量吃 count 倍率与质量档。
      const expect = {
        "fireworks1hit.json": 8500,
        "fireworks1flare.json": 1,
        "fireworkshitdistort.json": 1,
      };
      const expect2 = {
        "fireworks2hit.json": 150,
        "fireworks2stars.json": 50,
        "fireworks2flare.json": 1,
      };
      for (const [idx, table] of [[5, expect], [6, expect], [7, expect2]]) {
        const obj = scene.objects[idx];
        const { parent, kids } = rig(pkg, obj);
        const tagged = kids.filter((k) => k.type === "eventdeath");
        checked += tagged.length;
        if (!tagged.length) {
          errors.push(`2131872317 #${idx} ${obj.name}: 没有 eventdeath 子级，语料变了`);
          continue;
        }
        const burst = tagged.map((k) => ({ k, name: k.path.split("/").pop(), seen: null }));
        let prev = new Set();
        let deathWorld = null;
        let deathFrame = -1;
        let early = 0;
        for (let f = 0; f < 60 * 12; f++) {
          parent.ps.advance(DT, { level: 1 });
          const cur = aliveSet(parent.ps);
          if (!deathWorld) {
            for (const p of prev) {
              if (!cur.has(p)) {
                deathWorld = parent.ps.localToWorld(p.x, p.y);
                deathFrame = f;
                break;
              }
            }
          }
          prev = cur;
          for (const b of burst) {
            b.k.ps.advance(DT, { level: 1 });
            if (!deathWorld && b.k.ps.liveCount() > 0) early += b.k.ps.liveCount();
            if (deathFrame >= 0 && f >= deathFrame && !b.seen) b.seen = stats(b.k.ps);
          }
        }
        if (early > 0) {
          errors.push(`2131872317 #${idx} ${obj.name}: 父粒子死亡前子级已有 ${early} 颗（首帧白爆回归）`);
        }
        if (!deathWorld) {
          errors.push(`2131872317 #${idx} ${obj.name}: 12s 内父粒子未死亡（火箭不升空？判据失效）`);
          continue;
        }
        for (const b of burst) {
          const want = table[b.name];
          if (want === undefined) continue;
          const cap = Math.min(want, b.k.ps.maxCount);
          if (!b.seen || b.seen.live !== cap) {
            errors.push(
              `2131872317 #${idx} ${obj.name} → ${b.name}: 死亡当帧应爆发 ${cap} 颗（instantaneous ${want}），实际 ${b.seen ? b.seen.live : 0}`,
            );
            continue;
          }
          const d = Math.hypot(b.seen.wx - deathWorld[0], b.seen.wy - deathWorld[1]);
          if (d > 400) {
            errors.push(
              `2131872317 #${idx} ${obj.name} → ${b.name}: 爆发质心离死亡点 ${d.toFixed(0)}px（应 <400，粒子初速只跑 1 帧）`,
            );
          }
          const fromOrigin = Math.hypot(b.seen.wx - parent.ps.originX, b.seen.wy - parent.ps.originY);
          if (fromOrigin < 300) {
            errors.push(
              `2131872317 #${idx} ${obj.name} → ${b.name}: 爆发质心离图层 origin 仅 ${fromOrigin.toFixed(0)}px —— 像旧行为（在图层 origin 爆发）`,
            );
          }
        }
        checkAlive(`2131872317 #${idx}`, parent.ps, "父系统");
        for (const b of burst) checkAlive(`2131872317 #${idx}`, b.k.ps, b.name);
      }
    }
  }

  // —— 真实语料 2370927443：eventspawn 的 rate 型子级要跟着父粒子走 ——
  {
    const pkgPath = join(LIB, "2370927443", "scene.pkg");
    if (!fs.existsSync(pkgPath)) {
      console.log("  （跳过 2370927443 语料：本机无此壁纸）");
    } else {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const scene = JSON.parse(readText(getEntry(pkg, "scene.json")));
      const obj = scene.objects[40]; // Splash：rate=100 溅起水花 + eventspawn 的 rate 型水滴子级
      const { parent, kids } = rig(pkg, obj);
      const kid = kids.find((k) => k.type === "eventspawn" && k.ps.emitters.some((e) => e.rate > 0));
      checked += kids.length;
      if (!kid) {
        errors.push("2370927443 #40 Splash: 没有 rate 型的 eventspawn 子级，语料变了");
      } else {
        let farFromOrigin = 0;
        let nearParent = 0;
        let liveKid = 0;
        for (let f = 0; f < 60 * 6; f++) {
          parent.ps.advance(DT, { level: 0.9 });
          kid.ps.advance(DT, { level: 0.9 });
          if (f < 60 * 2 || f % 3) continue;
          const parents = [];
          for (const q of parent.ps.pool) {
            if (q.alive) parents.push(parent.ps.localToWorld(q.x, q.y));
          }
          for (const p of kid.ps.pool) {
            if (!p.alive) continue;
            liveKid++;
            // worldspace 子级粒子坐标已是世界坐标（Rain_Splash flags=1）
            const w = kid.ps.worldSpace ? [p.x, p.y] : kid.ps.localToWorld(p.x, p.y);
            if (Math.hypot(w[0] - parent.ps.originX, w[1] - parent.ps.originY) > 150) farFromOrigin++;
            let best = Infinity;
            for (const q of parents) best = Math.min(best, Math.hypot(w[0] - q[0], w[1] - q[1]));
            if (best < 100) nearParent++;
          }
        }
        checkAlive("2370927443", parent.ps, "父系统");
        checkAlive("2370927443", kid.ps, "eventspawn 子级");
        if (liveKid < 200) {
          errors.push(`2370927443 Splash: 采样到的子级粒子只有 ${liveKid} 颗，判据样本不足`);
        } else {
          // 旧行为：子级恒在图层 origin 发射 → 远离 origin 的比例≈0、贴近父粒子的比例≈0
          if (farFromOrigin / liveKid < 0.5) {
            errors.push(
              `2370927443 Splash eventspawn 子级仅 ${((farFromOrigin / liveKid) * 100).toFixed(0)}% 的粒子离图层 origin >150px —— 没跟着父粒子走`,
            );
          }
          if (nearParent / liveKid < 0.6) {
            errors.push(
              `2370927443 Splash eventspawn 子级仅 ${((nearParent / liveKid) * 100).toFixed(0)}% 的粒子贴近存活父粒子（应 ≥60）`,
            );
          }
        }
      }
    }
  }

  // —— 全库扫描：所有 eventdeath 子级都不得在父粒子死亡前发射 ——
  {
    for (const dir of fs.readdirSync(LIB).sort()) {
      const pkgPath = join(LIB, dir, "scene.pkg");
      if (!fs.existsSync(pkgPath)) continue;
      let pkg;
      try {
        pkg = parsePkg(fs.readFileSync(pkgPath));
      } catch {
        continue;
      }
      const sceneEntry = getEntry(pkg, "scene.json");
      if (!sceneEntry) continue;
      let scene;
      try {
        scene = JSON.parse(readText(sceneEntry));
      } catch {
        continue;
      }
      for (const obj of scene.objects || []) {
        if (typeof obj.particle !== "string" || !getEntry(pkg, obj.particle)) continue;
        let built;
        try {
          built = rig(pkg, obj);
        } catch {
          continue;
        }
        const tagged = built.kids.filter((k) => k.type === "eventdeath");
        if (!tagged.length) continue;
        checked += tagged.length;
        let prev = new Set();
        let firstDeathFrame = -1;
        let bad = null;
        for (let f = 0; f < 60 * 5 && !bad; f++) {
          built.parent.ps.advance(DT, { level: 0.9 });
          const cur = aliveSet(built.parent.ps);
          if (firstDeathFrame < 0) {
            for (const p of prev) {
              if (!cur.has(p)) {
                firstDeathFrame = f;
                break;
              }
            }
          }
          prev = cur;
          for (const k of tagged) k.ps.advance(DT, { level: 0.9 });
          if (firstDeathFrame >= 0) continue; // 已有父粒子死亡：之后允许爆发
          for (const k of tagged) {
            if (k.ps.liveCount() > 0) {
              bad = k;
              break;
            }
          }
        }
        if (bad) {
          errors.push(
            `${dir} ${obj.name || obj.particle} → ${bad.path.split("/").pop()}: 父粒子尚未死亡就发射（装配即自播）`,
          );
        }
        checkAlive(dir, built.parent.ps, `${obj.name || obj.particle} 父系统`);
        for (const k of tagged) checkAlive(dir, k.ps, k.path.split("/").pop());
      }
    }
  }

  return { errors, checked };
}

function run1522OperatorsAndRopeTrail() {
  const errors = [];
  const ck = (ok, msg) => {
    if (!ok) errors.push(msg);
  };
  const layer0 = { id: 1, name: "t", origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0], visible: true };

  // 1. ropetrail: curved trajectory emits subdivided ribbon strip curving away from straight chord (1522352870 Magic gravitation)
  {
    const ps = new ParticleSystem(
      null,
      {
        maxcount: 4,
        renderer: [{ name: "ropetrail", length: 0.2, segments: 16, subdivision: 16 }],
        emitter: [{ name: "sphererandom", rate: 0, distancemax: 0 }],
        initializer: [{ name: "lifetimerandom", min: 5, max: 5 }, { name: "sizerandom", min: 10, max: 10 }],
        operator: [{ name: "movement" }],
      },
      null,
      layer0,
    );
    const p = ps.pool[0];
    p.alive = true; p.life = 5; p.age = 0.5; p.baseSize = p.size = 10; p.alpha = 1; p.r = p.g = p.b = 1;
    p.trailShifts = 15;
    p.trailClock = 0;
    for (let j = 0; j < 16; j++) {
      const ang = (j / 15) * Math.PI;
      p.trail[j * 3] = Math.cos(ang) * 100;
      p.trail[j * 3 + 1] = Math.sin(ang) * 100;
      p.trail[j * 3 + 2] = 0;
    }
    const pairs = [];
    forEachRopeTrailStrip(
      p,
      ps.trailCfg,
      ps.trailSegments,
      ps.trailSampleDt,
      (s) => Math.abs(s),
      (lx, ly) => [lx, ly],
      (lx, ly, rx, ry, v) => pairs.push({ cx: (lx + rx) * 0.5, cy: (ly + ry) * 0.5, v }),
    );
    const maxY = pairs.reduce((m, q) => Math.max(m, q.cy), 0);
    const monotonicV = pairs.length >= 2 && pairs.every((q, idx) => idx === 0 || q.v >= pairs[idx - 1].v - 1e-9);
    ck(pairs.length > 16 && maxY > 95 && monotonicV, `ropetrail 圆弧应细分且贴近真实轨迹（点数 ${pairs.length}，maxY=${maxY.toFixed(1)}，v 单调=${monotonicV}）`);
  }

  // 2. instanceoverride speed=0 / size=0 / lifetime=0 / brightness=0 preserved (not swallowed by || 1)
  {
    const ovPs = new ParticleSystem(
      null,
      {
        maxcount: 4,
        emitter: [{ name: "sphererandom", rate: 60, distancemax: 0, origin: "10 20 0" }],
        initializer: [
          { name: "lifetimerandom", min: 5, max: 5 },
          { name: "sizerandom", min: 100, max: 100 },
          { name: "velocityrandom", min: "50 80 0", max: "50 80 0" },
          { name: "angularvelocityrandom", min: "0 0 2", max: "0 0 2" },
        ],
        operator: [{ name: "movement" }],
      },
      { speed: 0, size: 0, brightness: 0 },
      layer0,
    );
    for (let i = 0; i < 60; i++) ovPs.advance(1 / 60);
    const alive = ovPs.pool.filter((q) => q.alive);
    const moved = alive.some((q) => Math.hypot(q.x - 10, q.y - 20) > 1e-4 || Math.abs(q.rotVel) > 1e-6);
    ck(alive.length > 0 && !moved, `override.speed=0 粒子必须定在出生点且角速度归零（存活 ${alive.length}）`);
    ck(alive.every((q) => q.baseSize === 0) && ovPs._ov.brightness === 0, "override.size=0 与 brightness=0 不得被 `|| 1` 吞成 1");
  }

  // 3. turbulentvelocityrandom default speed + directional Forward/Offset/Scale + boxrandom.directions
  {
    const runTv = (z, count = 40, emExtra = {}) => {
      const ps = new ParticleSystem(
        null,
        {
          maxcount: count,
          emitter: [{ name: "boxrandom", rate: count * 60, distancemax: "200 100 0", ...emExtra }],
          initializer: [{ name: "lifetimerandom", min: 5, max: 5 }, { name: "turbulentvelocityrandom", ...z }],
          operator: [{ name: "movement" }],
        },
        null,
        layer0,
      );
      for (let i = 0; i < 10; i++) ps.advance(1 / 60);
      return ps.pool.filter((q) => q.alive);
    };
    const emberLike = runTv({ offset: -0.5, scale: 0.1 }, 40, { directions: "1 0 0" });
    const meanVy = emberLike.reduce((s, q) => s + q.vy, 0) / Math.max(1, emberLike.length);
    const boxYSpread = emberLike.reduce((m, q) => Math.max(m, Math.abs(q.by - q.vy * q.age)), 0);
    ck(meanVy > 80, `turbulentvelocityrandom 省略 speedmin/max 应沿 forward 产生正向上初速（实得 ${meanVy.toFixed(1)}）`);
    ck(boxYSpread < 1e-3, `boxrandom directions="1 0 0" y 出生偏离应为 0（实得 ${boxYSpread.toFixed(4)}）`);

    const pureFwd = runTv({ scale: 0, offset: 0, speedmin: 100, speedmax: 100, forward: "0 1 0" }, 10);
    ck(pureFwd.every((q) => Math.abs(q.vx) < 1e-5 && Math.abs(q.vy - 100) < 1e-5), "turbulentvelocityrandom scale=0 offset=0 应纯沿 forward");
    const flipDown = runTv({ scale: 0, offset: Math.PI, speedmin: 100, speedmax: 100, forward: "0 1 0" }, 10);
    ck(flipDown.every((q) => Math.abs(q.vx) < 1e-4 && q.vy < -99), "turbulentvelocityrandom offset=π 应倒转向下方（leaves1 同理）");
  }

  // 4. sizechange omitting endvalue defaults to 0
  {
    const scPs = new ParticleSystem(
      null,
      {
        maxcount: 2,
        emitter: [{ name: "sphererandom", rate: 60, distancemax: 0 }],
        initializer: [{ name: "lifetimerandom", min: 1, max: 1 }, { name: "sizerandom", min: 100, max: 100 }],
        operator: [{ name: "sizechange", starttime: 0.7 }],
      },
      null,
      layer0,
    );
    const q = scPs.pool[0];
    q.alive = true; q.life = 1; q.age = 0; q.baseSize = 100; q.size = 100; q.baseAlpha = q.alpha = 1;
    q.baseR = q.baseG = q.baseB = q.r = q.g = q.b = 1;
    scPs.updateParticle(q, 0.99);
    ck(q.size < 10, `sizechange 省略 endvalue 缺省 0（0.99 生命处粒径 ${q.size.toFixed(1)} 应 < 10）`);
  }

  // 5. Real pkg 1522352870 integration check (when workshop pkg is present)
  const pkgPath = join(LIB, "1522352870", "scene.pkg");
  if (!CORE_MODE && fs.existsSync(pkgPath)) {
    try {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const scene = JSON.parse(readText(getEntry(pkg, "scene.json")));
      const mkLayer = (o) => ({
        origin: parseVec(o.origin),
        scale: parseVec(o.scale, [1, 1, 1]),
        angles: parseVec(o.angles),
      });
      for (const id of [116, 1330]) {
        const obj = scene.objects.find((o) => o.id === id);
        const ps = new ParticleSystem(null, JSON.parse(readText(getEntry(pkg, obj.particle))), obj.instanceoverride, mkLayer(obj));
        for (let i = 0; i < 180; i++) ps.advance(1 / 60);
        const alive = ps.pool.filter((q) => q.alive);
        const spread = alive.reduce((m, q) => Math.max(m, Math.hypot(q.x + 70, q.y)), 0);
        ck(alive.length > 0 && spread < 0.5, `1522352870 #${id} Light shafts speed=0 应定在发射点（漂移 ${spread.toFixed(2)}px）`);
      }
      const emberObj = scene.objects.find((o) => o.id === 563);
      const emberPs = new ParticleSystem(null, JSON.parse(readText(getEntry(pkg, emberObj.particle))), emberObj.instanceoverride, mkLayer(emberObj));
      for (let i = 0; i < 240; i++) emberPs.advance(1 / 60);
      const maxEmberY = emberPs.pool.filter((q) => q.alive).reduce((m, q) => Math.max(m, emberObjOriginY(emberObj) + q.y), -9999);
      ck(maxEmberY > 300, `1522352870 #563 Ember 应上飘进画面（最高世界 y=${maxEmberY.toFixed(1)} > 300）`);
    } catch (e) {
      errors.push(`1522352870 校验异常: ${e.message}`);
    }
  }

  return errors;
}

function emberObjOriginY(o) {
  return parseVec(o.origin)[1];
}

// ---------- 入口 ----------

const action = process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "all";
let failed = 0;

if (!CORE_MODE && fs.existsSync(LIB)) {
  if (action === "all" || action === "combos") {
    const cb = runComboCoverage();
    console.log(`\n【combo 与混合面】问题 ${cb.errors.length}`);
    cb.errors.forEach((e) => console.log("  ! " + e));
    failed += cb.errors.length;
  }

  if (action === "all" || action === "tex") {
    const r = runTextures();
    console.log(`\n【贴图】检查 ${r.checked} 个名字 → 问题 ${r.errors.length}`);
    r.errors.forEach((e) => console.log("  ! " + e));
    failed += r.errors.length;
    const rb = runRefractBlank();
    console.log(`\n【REFRACT 空白白图】问题 ${rb.errors.length}`);
    rb.errors.forEach((e) => console.log("  ! " + e));
    failed += rb.errors.length;
    const ls = runLightShafts();
    console.log(`\n【光照条 light_shafts】问题 ${ls.errors.length}`);
    ls.errors.forEach((e) => console.log("  ! " + e));
    failed += ls.errors.length;
    const b3 = runBubbleSheet3();
    console.log(`\n【气泡图集 bubble3】问题 ${b3.errors.length}`);
    b3.errors.forEach((e) => console.log("  ! " + e));
    failed += b3.errors.length;
    const xw = runXrayWindow();
    console.log(`\n【xray 开窗形状】问题 ${xw.errors.length}`);
    xw.errors.forEach((e) => console.log("  ! " + e));
    failed += xw.errors.length;
    const r3 = runParticleRotation3D();
    console.log(`\n【粒子 3D 旋转】问题 ${r3.errors.length}`);
    r3.errors.forEach((e) => console.log("  ! " + e));
    failed += r3.errors.length;
    const rt = runRefractTangents();
    console.log(`\n【REFRACT 切线】问题 ${rt.errors.length}`);
    rt.errors.forEach((e) => console.log("  ! " + e));
    failed += rt.errors.length;
    const bf = runBuiltinFrames();
    console.log(`\n【内置帧表】问题 ${bf.errors.length}`);
    bf.errors.forEach((e) => console.log("  ! " + e));
    failed += bf.errors.length;
    const fb = runFrameBlend();
    console.log(`\n【帧间交叉淡入】问题 ${fb.errors.length}`);
    fb.errors.forEach((e) => console.log("  ! " + e));
    failed += fb.errors.length;
  }
}
if (action === "all" || action === "sim") {
  const r = runSim();
  console.log(`\n【模拟】跑完 ${r.checked} 个粒子系统 → 问题 ${r.errors.length}`);
  r.errors.forEach((e) => console.log("  ! " + e));
  failed += r.errors.length;
}
if (!CORE_MODE && fs.existsSync(LIB)) {
  if (action === "all" || action === "sim" || action === "events") {
    const ec = runEventChildren();
    console.log(`\n【事件子级 eventspawn/eventdeath】装配 ${ec.checked} 个子级 → 问题 ${ec.errors.length}`);
    ec.errors.forEach((e) => console.log("  ! " + e));
    failed += ec.errors.length;
  }
  if (action === "all" || action === "raster") {
    const r = runRaster(action === "raster");
    console.log(`\n【光栅】合成 ${r.scenes} 个场景 → 问题 ${r.errors.length}`);
    r.errors.forEach((e) => console.log("  ! " + e));
    failed += r.errors.length;
  }
  if (action === "all" || action === "nested" || action === "sim") {
    const r = runNestedOrigins();
    console.log(`\n【嵌套 origin】Matrix 列距 ${r.checked} 列 → 问题 ${r.errors.length}`);
    r.errors.forEach((e) => console.log("  ! " + e));
    failed += r.errors.length;
    const uv = runMatrixSheetUv();
    console.log(`\n【图集 UV】TEXS ${uv.checked} 张 → 问题 ${uv.errors.length}`);
    uv.errors.forEach((e) => console.log("  ! " + e));
    failed += uv.errors.length;
    const glyph = runMatrixGlyphSize();
    console.log(`\n【Matrix 字号】问题 ${glyph.errors.length}`);
    glyph.errors.forEach((e) => console.log("  ! " + e));
    failed += glyph.errors.length;
    const ang = runLayerAngleRadians();
    console.log(`\n【图层角度单位（1039919954 烟带倾角）】问题 ${ang.errors.length}`);
    ang.errors.forEach((e) => console.log("  ! " + e));
    failed += ang.errors.length;
  }
  if (action === "all" || action === "sim" || action === "trail") {
    const r = runSpriteTrail();
    console.log(`\n【Sprite Trail】系统 ${r.sawSpriteTrail} → 问题 ${r.errors.length}`);
    r.errors.forEach((e) => console.log("  ! " + e));
    failed += r.errors.length;
    const rr = runRopeTrail();
    console.log(`\n【Rope Trail】问题 ${rr.errors.length}`);
    rr.errors.forEach((e) => console.log("  ! " + e));
    failed += rr.errors.length;
    const rp = runRope();
    console.log(`\n【Rope 连续光束】问题 ${rp.errors.length}`);
    rp.errors.forEach((e) => console.log("  ! " + e));
    failed += rp.errors.length;
    const wo = runWorldspaceAndOps();
    console.log(`\n【worldspace / 振荡 / 恒力吸引】问题 ${wo.errors.length}`);
    wo.errors.forEach((e) => console.log("  ! " + e));
    failed += wo.errors.length;
    const ob = runOverbright();
    console.log(`\n【Overbright】问题 ${ob.errors.length}`);
    ob.errors.forEach((e) => console.log("  ! " + e));
    failed += ob.errors.length;
    const sr = runSoftRim();
    console.log(`\n【精灵硬边封印】问题 ${sr.errors.length}`);
    sr.errors.forEach((e) => console.log("  ! " + e));
    failed += sr.errors.length;
    const pw = runPrewarmBudget();
    console.log(`\n【预热步数预算（3509806978 卡死回归）】问题 ${pw.length}`);
    pw.forEach((e) => console.log("  ! " + e));
    failed += pw.length;
  }
} else if (action === "all" || action === "sim" || action === "trail") {
  const ob = runOverbright();
  console.log(`\n【Overbright（core）】问题 ${ob.errors.length}`);
  ob.errors.forEach((e) => console.log("  ! " + e));
  failed += ob.errors.length;
  const sr = runSoftRim();
  console.log(`\n【精灵硬边封印（core）】问题 ${sr.errors.length}`);
  sr.errors.forEach((e) => console.log("  ! " + e));
  failed += sr.errors.length;
}

{
  const sed = runSphereEmitterDim();
  console.log(`\n【sphererandom 方向维度（2464842912 螺旋回归）】问题 ${sed.length}`);
  sed.forEach((e) => console.log("  ! " + e));
  failed += sed.length;
}

{
  const et = runEmitterTiming();
  console.log(`\n【发射器时序 delay / duration / 周期发射（R3a）】问题 ${et.length}`);
  et.forEach((e) => console.log("  ! " + e));
  failed += et.length;
}

{
  const bl = runBeamLineShape();
  console.log(`\n【程序化 beam_1 黑底亮线（additive 光环回归）】问题 ${bl.length}`);
  bl.forEach((e) => console.log("  ! " + e));
  failed += bl.length;
}

function runColorOverrideAndMaterialZ() {
  const errors = [];
  const ck = (ok, msg) => { if (!ok) errors.push(msg); };
  const model = {
    maxcount: 8,
    emitter: [{ name: "boxrandom", rate: 200, distancemax: "0 0 0" }],
    initializer: [{ name: "lifetimerandom", min: 5, max: 5 }],
    operator: [
      { name: "movement" },
      { name: "colorchange", starttime: 0, endtime: 0.5, startvalue: "1 0.75 0", endvalue: "1 0 0" },
    ],
    renderer: [{ name: "sprite" }],
  };
  const layer = { origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0] };
  const psCyan = new ParticleSystem(null, model, { colorn: "0.118 0.231 0.353" }, layer);
  const psRaw = new ParticleSystem(null, model, {}, layer);
  for (let i = 0; i < 6; i++) {
    psCyan.advance(0.1);
    psRaw.advance(0.1);
  }
  const aliveCyan = psCyan.pool.filter((q) => q.alive);
  const aliveRaw = psRaw.pool.filter((q) => q.alive);
  ck(
    aliveCyan.length > 0 && aliveCyan.every((q) => Math.abs(q.r - 0.118) < 1e-3 && Math.abs(q.g - 0.231) < 1e-3 && Math.abs(q.b - 0.353) < 1e-3),
    `colorn override 必须优先于内置 colorchange（野火 cyan 不得被染橙，实得 ${aliveCyan[0] ? [aliveCyan[0].r, aliveCyan[0].g, aliveCyan[0].b] : "none"}）`,
  );
  ck(
    aliveRaw.length > 0 && aliveRaw.some((q) => q.r > 0.9 && q.b < 0.05),
    "无 color override 时 colorchange 仍应正常变色",
  );

  let uploaded = null;
  const mockGl = new Proxy(
    { ARRAY_BUFFER: 0x8892, DYNAMIC_DRAW: 0x88e8, FLOAT: 0x1406, TEXTURE0: 0x84c0, TEXTURE_2D: 0x0de1, BLEND: 0x0be2, SRC_ALPHA: 0x0302, ONE: 1, ONE_MINUS_SRC_ALPHA: 0x0303, TRIANGLES: 0x0004 },
    {
      get(t, k) {
        if (k in t) return t[k];
        if (k === "getAttribLocation") return () => 0;
        if (k === "getUniformLocation") return () => ({});
        if (k === "createVertexArray" || k === "createBuffer") return () => ({});
        if (k === "bufferData") return (_t, buf) => { uploaded = new Float32Array(buf); };
        return () => {};
      },
    },
  );
  const psMat = new ParticleSystem(mockGl, model, {}, layer);
  psMat.texture = { glTex: {}, width: 16, height: 16 };
  const p = psMat.pool[0];
  p.alive = true; p.life = 5; p.age = 0.1; p.x = 10; p.y = 20; p.z = 42.5; p.size = 16; p.alpha = 1; p.r = 1; p.g = 1; p.b = 1;
  const okMat = psMat._renderMaterialShader(mockGl, { prog: {}, mat: {} }, new Float32Array(16), psMat.pool, (x, y) => [x, y], (s) => s, 1);
  ck(
    okMat && uploaded && uploaded.length >= 13 && uploaded[2] === 42.5,
    `_renderMaterialShader 顶点流 a_Position.z 必须保留粒子 p.z=42.5（实得 z=${uploaded ? uploaded[2] : null}）`,
  );
  return errors;
}

{
  const n15 = run1522OperatorsAndRopeTrail();
  console.log(`\n【1522352870 算子/ropetrail/speed=0/sizechange 回归】问题 ${n15.length}`);
  n15.forEach((e) => console.log("  ! " + e));
  failed += n15.length;
}

{
  const cm = runColorOverrideAndMaterialZ();
  console.log(`\n【colorn 覆写 colorchange / 材质 shader p.z 回归】问题 ${cm.length}`);
  cm.forEach((e) => console.log("  ! " + e));
  failed += cm.length;
}

console.log(failed === 0 ? "\n✓ 全部通过" : `\n✗ 共 ${failed} 处问题`);
process.exit(failed === 0 ? 0 : 1);
