#!/usr/bin/env node
/**
 * WE 关键帧动画的离线校验（不依赖浏览器 / WebGL）。
 *
 * 覆盖：
 *   1. 贝塞尔求值核（sampleChannel）：端点、单调、水平切线、enabled:false 退化线性；
 *   2. wrapFrame 的三种 mode（single / loop / mirror）；
 *   3. 控制器语义：startpaused、单次结束回调只触发一次、负 rate 倒放、
 *      小数 fps、relative 叠加；
 *   4. 真实壁纸数据全量回归：把本机库里 126 处动画逐帧跑一遍，
 *      断言取值有限、落在关键帧值域内（贝塞尔手柄会外扩，留出裕量）、
 *      通道数与字段语义匹配。
 *
 * 用法：node scripts/verify-animation.mjs
 */
import fs from "node:fs";
import { join } from "node:path";

import { LIB, ROOT, imp, createChecker, hasLibrary, skipCorpus, readSceneSources, readRendererSources } from "./lib/verify-kit.mjs";
const { sampleChannel, wrapFrame, createAnimation, createNeutralAnimation } = await imp(
  "renderer/vendor/we-scene/render/animation.js",
);
const { parsePkg, getEntry } = await imp("renderer/vendor/we-scene/pkg/container.js");
const { evalObjectScript, foldVisibleReturn } = await imp("renderer/vendor/we-scene/render/text.js");
const { linkAnimations, crossedEvents, INITIAL_PREV_FRAME } = await imp("renderer/vendor/we-scene/render/animation.js");
const { parseMDL } = await imp("renderer/vendor/we-scene/render/mdl-parse.js");

const { check, errors } = createChecker();
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

const kf = (frame, value, front, back) => ({
  frame,
  value,
  front: front || { enabled: false, x: 1, y: 0 },
  back: back || { enabled: false, x: 1, y: 0 },
  lockangle: true,
  locklength: true,
});

// ---------- 1. 贝塞尔求值核 ----------
{
  // 端点必须精确命中（否则整条动画会有半帧偏移）
  const keys = [kf(0, 10), kf(30, 40)];
  check(near(sampleChannel(keys, 0), 10), `端点 f=0 应为 10，实得 ${sampleChannel(keys, 0)}`);
  check(near(sampleChannel(keys, 30), 40), `端点 f=30 应为 40，实得 ${sampleChannel(keys, 30)}`);
  // 区间外钳制到端点（WE 的 length 常大于最后一帧，尾部是留白）。
  // 用**带手柄**的关键帧：enabled:false 时贝塞尔恰好也落在端点值上，
  // 那样即使删掉钳制短路也测不出来（实测过，是个假守卫）。
  const clampKeys = [
    kf(10, 100, { enabled: true, x: 1, y: 40 }, { enabled: true, x: -1, y: -30 }),
    kf(40, 200, { enabled: true, x: 1, y: 25 }, { enabled: true, x: -1, y: -55 }),
  ];
  check(near(sampleChannel(clampKeys, 10), 100), `左端点应精确命中 100，实得 ${sampleChannel(clampKeys, 10)}`);
  check(near(sampleChannel(clampKeys, 40), 200), `右端点应精确命中 200，实得 ${sampleChannel(clampKeys, 40)}`);
  check(
    near(sampleChannel(clampKeys, -100), 100),
    `左侧区间外应钳到首帧 100，实得 ${sampleChannel(clampKeys, -100)}`,
  );
  check(
    near(sampleChannel(clampKeys, 9999), 200),
    `右侧区间外应钳到末帧 200，实得 ${sampleChannel(clampKeys, 9999)}`,
  );
  // 单关键帧 / 空通道不能炸
  check(near(sampleChannel([kf(7, 3)], 100), 3), "单关键帧应恒为该值");
  check(sampleChannel([], 5) === 0, "空通道应返回 0");

  // enabled:false ⇒ 控制点落在弦上 ⇒ 严格线性
  const lin = sampleChannel(keys, 15);
  check(near(lin, 25, 1e-4), `enabled:false 应退化为线性（期望 25），实得 ${lin}`);

  // x=1,y=0 是**水平切线**（标准缓动），不是线性 —— 全库 456/535 段是这个形态。
  // 中点必须仍是 25（对称 ease 的对称性），但 1/4 处要明显慢于线性。
  const ease = [
    kf(0, 10, { enabled: true, x: 1, y: 0 }, null),
    kf(30, 40, null, { enabled: true, x: 1, y: 0 }),
  ];
  const eMid = sampleChannel(ease, 15);
  const eQ = sampleChannel(ease, 7.5);
  const linQ = 10 + (40 - 10) * 0.25;
  check(near(eMid, 25, 1e-3), `对称缓动中点应为 25，实得 ${eMid}`);
  check(
    eQ < linQ - 0.5,
    `x=1,y=0 应是水平切线（起步慢于线性）：1/4 处 ${eQ.toFixed(3)} 应显著小于 ${linQ}`,
  );

  // 手柄的 y 是**绝对增量**（不是斜率、不是归一化比例）。
  // front.y=+15 把左控制点抬到 v0+15=25 ⇒ 曲线在前半段应明显高于线性。
  const lift = [
    kf(0, 10, { enabled: true, x: 1, y: 15 }, null),
    kf(30, 40, null, { enabled: true, x: -1, y: 0 }),
  ];
  const liftQ = sampleChannel(lift, 7.5);
  const linQ2 = 10 + (40 - 10) * 0.25;
  check(
    liftQ > linQ2 + 1,
    `front.y=+15 应抬高前段（1/4 处 ${liftQ.toFixed(3)} 应高于线性 ${linQ2}）`,
  );
  // 反向：front.y 为负应压低前段
  const drop = [
    kf(0, 10, { enabled: true, x: 1, y: -8 }, null),
    kf(30, 40, null, { enabled: true, x: -1, y: 0 }),
  ];
  const dropQ = sampleChannel(drop, 7.5);
  check(dropQ < linQ2 - 1, `front.y=-8 应压低前段，实得 ${dropQ.toFixed(3)}`);

  // 手柄的 y 是绝对量纲：把两端的值整体放大 100 倍、y 也放大 100 倍，
  // 曲线应等比放大（若把 y 当成归一化比例，这条不成立）。
  const small = [
    kf(0, 0, { enabled: true, x: 1, y: 3 }, null),
    kf(30, 10, null, { enabled: true, x: -1, y: -2 }),
  ];
  const big = [
    kf(0, 0, { enabled: true, x: 1, y: 300 }, null),
    kf(30, 1000, null, { enabled: true, x: -1, y: -200 }),
  ];
  const sm = sampleChannel(small, 12);
  const bg = sampleChannel(big, 12);
  check(
    near(bg, sm * 100, Math.abs(sm) * 1e-6 + 1e-6),
    `y 应为绝对增量（等比放大 100 倍后期望 ${(sm * 100).toFixed(4)}，实得 ${bg.toFixed(4)}）`,
  );

  // 曲线不得越过端点包络太多：标准手柄下极值应落在 [min,max] 附近
  const env = [
    kf(0, 0, { enabled: true, x: 1, y: 0 }, null),
    kf(60, 1, null, { enabled: true, x: -1, y: 0 }),
  ];
  let eMin = Infinity;
  let eMax = -Infinity;
  for (let f = 0; f <= 60; f += 0.5) {
    const v = sampleChannel(env, f);
    if (v < eMin) eMin = v;
    if (v > eMax) eMax = v;
  }
  check(
    eMin >= -1e-6 && eMax <= 1 + 1e-6,
    `标准缓动不应超出端点包络，实得 [${eMin.toFixed(4)}, ${eMax.toFixed(4)}]`,
  );

  // `x` 是「段长的比例」，不是固定的 1/3：|x| 变短会把控制点拉近端点，
  // 曲线形状必须随之改变。全库 x ∈ [0.51, 1.12]，若实现里写死 1/3，
  // 这些非 1 的手柄就全部失效（表现为缓动节奏不对，但不会报错）。
  const xWide = [
    kf(0, 0, { enabled: true, x: 1, y: 20 }, null),
    kf(30, 100, null, { enabled: true, x: -1, y: 0 }),
  ];
  const xNarrow = [
    kf(0, 0, { enabled: true, x: 0.52, y: 20 }, null),
    kf(30, 100, null, { enabled: true, x: -1, y: 0 }),
  ];
  const wMid = sampleChannel(xWide, 10);
  const nMid = sampleChannel(xNarrow, 10);
  check(
    Math.abs(wMid - nMid) > 0.5,
    `front.x 的比例应影响曲线（x=1 得 ${wMid.toFixed(3)}，x=0.52 得 ${nMid.toFixed(3)}，几乎相同说明 x 被忽略）`,
  );
  // back.x 同理
  const bWide = [
    kf(0, 0, { enabled: true, x: 1, y: 0 }, null),
    kf(30, 100, null, { enabled: true, x: -1, y: -20 }),
  ];
  const bNarrow = [
    kf(0, 0, { enabled: true, x: 1, y: 0 }, null),
    kf(30, 100, null, { enabled: true, x: -0.52, y: -20 }),
  ];
  const bwMid = sampleChannel(bWide, 20);
  const bnMid = sampleChannel(bNarrow, 20);
  check(
    Math.abs(bwMid - bnMid) > 0.5,
    `back.x 的比例应影响曲线（${bwMid.toFixed(3)} vs ${bnMid.toFixed(3)}）`,
  );

  // back.y 的符号：控制点是 v1 + back.y。负的 back.y 把右控制点**压到端点下方**，
  // 曲线在后段应低于「back.y 为正」的同形曲线。符号弄反会让缓入变缓出，
  // 数值上仍然连续、仍在包络内 —— 只有拿两个符号对比才能抓住。
  const bNeg = [
    kf(0, 0, { enabled: true, x: 1, y: 0 }, null),
    kf(30, 100, null, { enabled: true, x: -1, y: -30 }),
  ];
  const bPos = [
    kf(0, 0, { enabled: true, x: 1, y: 0 }, null),
    kf(30, 100, null, { enabled: true, x: -1, y: 30 }),
  ];
  const negLate = sampleChannel(bNeg, 22);
  const posLate = sampleChannel(bPos, 22);
  check(
    negLate < posLate - 1,
    `back.y 为负应压低后段（negLate ${negLate.toFixed(3)} 应小于 posLate ${posLate.toFixed(3)}）`,
  );

  // 单调段不应出现回退（贝塞尔手柄合法时 x(t) 单调）
  let prev = -Infinity;
  let mono = true;
  for (let f = 0; f <= 30; f += 0.5) {
    const v = sampleChannel(ease, f);
    if (v < prev - 1e-6) mono = false;
    prev = v;
  }
  check(mono, "对称缓动应单调递增");
}

// ---------- 2. wrapFrame 三种 mode ----------
{
  check(wrapFrame(-5, 60, "single") === 0, "single 负帧应钳到 0");
  check(wrapFrame(80, 60, "single") === 60, "single 超长应钳到 length");
  check(near(wrapFrame(70, 60, "loop"), 10), `loop 70/60 应为 10，实得 ${wrapFrame(70, 60, "loop")}`);
  check(near(wrapFrame(-10, 60, "loop"), 50), `loop 负向应回绕到 50，实得 ${wrapFrame(-10, 60, "loop")}`);
  // mirror：一个来回是 2*length，70 落在回程 ⇒ 2*60-70 = 50
  check(near(wrapFrame(70, 60, "mirror"), 50), `mirror 70 应折返为 50，实得 ${wrapFrame(70, 60, "mirror")}`);
  check(near(wrapFrame(30, 60, "mirror"), 30), "mirror 去程应原样");
  check(wrapFrame(10, 0, "loop") === 0, "length=0 不应产生 NaN/除零");

  // wraploop：loop 时从末关键帧平滑接到首关键帧（官方 Wrap loop frames）。
  // 不做的话 length 大于末帧的那段会钳在末值，环绕瞬间跳回首帧。
  {
    const keys = [kf(0, 0), kf(60, 100)];
    const hold = sampleChannel(keys, 70);
    check(near(hold, 100), `无 wrap 时 70 应钳在末值 100，实得 ${hold}`);
    const mid = sampleChannel(keys, 70, { length: 80 });
    check(near(mid, 50, 1e-3), `wraploop 70/80 应是 100→0 的中点 50，实得 ${mid}`);
    // 控制器必须把 options.wraploop 传进 sampleChannel，只测核函数会漏接线
    const wrapped = createAnimation({
      c0: keys,
      options: { fps: 30, length: 80, mode: "loop", wraploop: true },
    });
    wrapped.setFrame(70);
    check(near(wrapped.value(), 50, 1e-3), `控制器 wraploop 70 应为 50，实得 ${wrapped.value()}`);
    const plain = createAnimation({
      c0: keys,
      options: { fps: 30, length: 80, mode: "loop" },
    });
    plain.setFrame(70);
    check(near(plain.value(), 100), `未开 wraploop 的 loop 70 应仍钳在 100，实得 ${plain.value()}`);
    // 首帧不在 0：wrap 只占末帧→length，开头仍钳在首值（火1 origin 首帧 191）
    const gap = [kf(20, 0), kf(60, 80)];
    const head = sampleChannel(gap, 10, { length: 100 });
    check(near(head, 0), `wraploop 不应改写首帧之前的钳制，f=10 应得 0，实得 ${head}`);
    const tail = sampleChannel(gap, 80, { length: 100 });
    check(near(tail, 40, 1e-3), `wraploop 尾段 80 应是 80→0 的中点 40，实得 ${tail}`);

    // 真实语料：3233141951「火1」origin 首帧 191、末帧 847=+64px、length=900
    const firePkg = join(LIB, "3233141951", "scene.pkg");
    if (fs.existsSync(firePkg)) {
      const fireScene = JSON.parse(
        Buffer.from(getEntry(parsePkg(fs.readFileSync(firePkg)), "scene.json")).toString("utf8"),
      );
      const fire = (fireScene.objects || []).find((o) => o.name === "火1");
      const origin = fire && fire.origin && fire.origin.animation;
      check(!!origin, "3233141951 火1 应有 origin 动画");
      if (origin) {
        check(origin.options && origin.options.wraploop === true, "火1 origin 应开 wraploop");
        const ctrl = createAnimation(origin);
        ctrl.setFrame(0);
        const x0 = Array.isArray(ctrl.value()) ? ctrl.value()[0] : ctrl.value();
        check(near(x0, 0, 0.5), `火1 origin 开头应钳在首值 0，实得 ${x0}`);
        ctrl.setFrame(847);
        const x847 = Array.isArray(ctrl.value()) ? ctrl.value()[0] : ctrl.value();
        check(x847 > 50, `火1 origin 末关键帧应得 +64px 左右，实得 ${x847}`);
        ctrl.setFrame(870);
        const x870 = Array.isArray(ctrl.value()) ? ctrl.value()[0] : ctrl.value();
        check(
          x870 < x847 - 1 && x870 > 1,
          `火1 origin wraploop 尾段应在 64→0 过渡中，实得 ${x870}`,
        );
      }
    }
  }

  // 效果常量关键帧必须接到 renderer：3233141951 剑音条 opacity 快照是 0，
  // 真正淡入在第 18 帧。只跑 {script} 的话武士刀音频条永远透明。
  {
    const rsrc = readRendererSources();
    check(/function animatedConstants/.test(rsrc),
      "renderer.js 缺少 animatedConstants：效果常量 {animation} 不会被采样");
    check(/(?:matRuntime\.)?animatedConstants\s*\(\s*(?:matRuntime\.)?scriptedConstants/.test(rsrc.replace(/\s+/g, " ")),
      "bindConstants 必须先 scriptedConstants 再 animatedConstants（常量动画接不到 pass）");
    const pkgPath = join(LIB, "3233141951", "scene.pkg");
    if (fs.existsSync(pkgPath)) {
      const scene = JSON.parse(
        Buffer.from(getEntry(parsePkg(fs.readFileSync(pkgPath)), "scene.json")).toString("utf8"),
      );
      const bar = (scene.objects || []).find((o) => o.name === "剑音条01");
      const op = bar && bar.effects && bar.effects[0] && bar.effects[0].passes
        && bar.effects[0].passes[0] && bar.effects[0].passes[0].constantshadervalues
        && bar.effects[0].passes[0].constantshadervalues.ui_editor_properties_opacity;
      check(!!(op && op.animation), "3233141951 剑音条01 应有 opacity 关键帧");
      if (op && op.animation) {
        const ctrl = createAnimation(op.animation);
        ctrl.setFrame(0);
        check(near(ctrl.value(), 0, 0.02), `剑音条01 t=0 opacity 应钳在 0，实得 ${ctrl.value()}`);
        ctrl.setFrame(56);
        check(ctrl.value() > 0.7, `剑音条01 第 56 帧应淡入到 ~0.78，实得 ${ctrl.value()}`);
        ctrl.setFrame(594);
        check(near(ctrl.value(), 0, 0.02), `剑音条01 刀飞走后 opacity 应回 0，实得 ${ctrl.value()}`);
      }
    }
  }
}

// ---------- 3. 控制器语义 ----------
{
  // startpaused:true ⇒ 初始不推进
  const paused = createAnimation({
    c0: [kf(0, 0), kf(60, 60)],
    options: { fps: 60, length: 60, mode: "single", startpaused: true },
  });
  paused.advance(0.5);
  check(paused.getFrame() === 0, `startpaused 不应自动推进，实得 ${paused.getFrame()}`);
  paused.play();
  paused.advance(0.5);
  check(near(paused.getFrame(), 30), `play 后 0.5s@60fps 应到 30 帧，实得 ${paused.getFrame()}`);

  // 缺省自动播放
  const auto = createAnimation({
    c0: [kf(0, 0), kf(60, 60)],
    options: { fps: 60, length: 60 },
  });
  auto.advance(0.25);
  check(near(auto.getFrame(), 15), `缺省应自动播放，实得 ${auto.getFrame()}`);

  // single 到头停住 + ended 回调**只触发一次**
  let endedCount = 0;
  const once = createAnimation({
    c0: [kf(0, 0), kf(30, 10)],
    options: { fps: 30, length: 30, mode: "single" },
  });
  once.addEndedCallback(() => endedCount++);
  for (let i = 0; i < 10; i++) once.advance(0.5);
  check(once.getFrame() === 30, `single 应停在 length，实得 ${once.getFrame()}`);
  check(!once.playing, "single 到头应停止播放");
  check(endedCount === 1, `ended 回调应只触发一次，实得 ${endedCount}`);
  // 重播后应能**再触发一次**（play() 要清 ended 标志）：语料里
  // `mediaThumbnailChanged` 常写 `anim.stop(); anim.play();`，若 ended 不复位，
  // 换歌后的「播完回调」就再也不来了。
  once.stop();
  once.play();
  for (let i = 0; i < 10; i++) once.advance(0.5);
  check(endedCount === 2, `重播后 ended 应再触发一次（累计 2），实得 ${endedCount}`);

  // [we-scene patch] 官方 Play() 语义：single **播完后**不 stop 直接再 play() 必须从 0 重播
  //（OWE Scene.cpp：`!loop && !mirror && End>0 && Frame() >= FrameCount()` → position=0）。
  // 3801397319 右上角切换按钮就是「play() 播完 → 脚本 pause()」的循环，
  // 缺这条复位时第二次之后每次 play() 下一帧即到 end ⇒ 永久切不动。
  const restart = createAnimation({
    c0: [kf(0, 0), kf(30, 10)],
    options: { fps: 30, length: 30, mode: "single", startpaused: true },
  });
  restart.play();
  for (let i = 0; i < 10; i++) restart.advance(0.5);
  check(
    restart.getFrame() === 30 && !restart.playing,
    `重播用例前置：应先播到 30 并停住，实得 ${restart.getFrame()}`,
  );
  restart.play(); // 不 stop，直接重播
  check(
    restart.getFrame() === 0,
    `single 播完后 play() 应复位到 0 帧（官方 Play 语义），实得 ${restart.getFrame()}`,
  );
  restart.pause();
  const midFrame = restart.getFrame();
  restart.play();
  check(
    restart.getFrame() === midFrame,
    `中途 play() 不应复位播放头（实得 ${restart.getFrame()}，期望 ${midFrame}）`,
  );

  // 回调抛错不能拖垮推进
  const boom = createAnimation({ c0: [kf(0, 0), kf(10, 1)], options: { fps: 10, length: 10 } });
  boom.addEndedCallback(() => {
    throw new Error("boom");
  });
  let threw = false;
  try {
    boom.advance(5);
  } catch {
    threw = true;
  }
  check(!threw, "ended 回调抛错不应冒泡到渲染循环");

  // 负 rate 倒放
  const rev = createAnimation({ c0: [kf(0, 0), kf(60, 60)], options: { fps: 60, length: 60 } });
  rev.setFrame(60).setRate(-1);
  rev.advance(0.5);
  check(near(rev.getFrame(), 30), "连续倒放应到 30");
  rev.stop().setFrame(60).setRate(-1).play();
  rev.advance(0.5);
  check(near(rev.getFrame(), 30), `负 rate 应倒放到 30，实得 ${rev.getFrame()}`);

  // 小数 fps（1.2 / 0.725 / 2.9 在库里真实存在）
  const slow = createAnimation({ c0: [kf(0, 0), kf(10, 1)], options: { fps: 1.2, length: 10 } });
  slow.advance(10);
  check(near(slow.getFrame(), 12, 1e-9) || slow.getFrame() === 10, `小数 fps 推进异常：${slow.getFrame()}`);

  // stop 回零、pause 保位
  const sp = createAnimation({ c0: [kf(0, 0), kf(60, 60)], options: { fps: 60, length: 60 } });
  sp.advance(0.5);
  sp.pause();
  const held = sp.getFrame();
  sp.advance(0.5);
  check(sp.getFrame() === held, "pause 后不应继续推进");
  sp.stop();
  check(sp.getFrame() === 0, "stop 应回到 0 帧");

  // relative：叠加基准而非替换（34 处，仅 origin/angles/scale）
  const rel = createAnimation({
    c0: [kf(0, 0), kf(30, 100)],
    c1: [kf(0, 0), kf(30, 200)],
    options: { fps: 30, length: 30 },
    relative: true,
  });
  rel.setFrame(30);
  const frozen = [5, 7];
  const out = rel.applyTo(frozen);
  check(
    Array.isArray(out) && near(out[0], 105) && near(out[1], 207),
    `relative 应叠加基准，期望 [105,207]，实得 ${JSON.stringify(out)}`,
  );
  const out2 = rel.applyTo(frozen);
  check(
    Array.isArray(out2) && near(out2[0], 105) && near(out2[1], 207),
    `relative 反复 applyTo 同一快照应得同一结果，实得 ${JSON.stringify(out2)}`,
  );
  check(frozen[0] === 5 && frozen[1] === 7, "applyTo 不应改写调用方传入的基准数组");
  // scene.json 的 value 是 `"x y z"` 字符串，也要能当基准
  const fromStr = rel.applyTo("5 7 0");
  check(
    Array.isArray(fromStr) && near(fromStr[0], 105) && near(fromStr[1], 207),
    `relative 应能解析字符串基准，实得 ${JSON.stringify(fromStr)}`,
  );
  // 接线：渲染循环必须喂冻结快照。把输出再当 base 会把曲线积分掉
  // （3233141951 头发 angles 0.14rad × 80 帧 ≈ 一整圈）。
  const mountSrc = readSceneSources({ includeEditorControls: false });
  check(
    /baseNumeric/.test(mountSrc) && /applyTo\(run\.ctrl\.baseNumeric\)/.test(mountSrc),
    "relative 动画必须叠加冻结基准，不能每帧把 layer.origin 当 base",
  );
  // 非 relative 直接取动画值
  const abs = createAnimation({
    c0: [kf(0, 0), kf(30, 100)],
    options: { fps: 30, length: 30 },
  });
  abs.setFrame(30);
  check(near(abs.applyTo(999), 100), "非 relative 不应叠加基准");

  // 多通道各自独立时间轴（4 处各通道帧数不同）
  const multi = createAnimation({
    c0: [kf(0, 0), kf(30, 30)],
    c1: [kf(0, 0), kf(10, 10), kf(30, 0)],
    options: { fps: 30, length: 30 },
  });
  multi.setFrame(10);
  const mv = multi.value();
  check(Array.isArray(mv) && mv.length === 2, "双通道应返回长度 2 的数组");
  check(near(mv[0], 10) && near(mv[1], 10), `各通道应独立求值，实得 ${JSON.stringify(mv)}`);

  // mode 必须**经过控制器**生效：只测 wrapFrame 会漏掉「createAnimation 把
  // mirror 误当 loop」这类错误（sampleChannel/wrapFrame 单测全绿也照样漏）。
  // 同一条通道、同一个超长帧号，三种 mode 的取值必须两两不同。
  const modeKeys = [kf(0, 0), kf(60, 60)];
  const at = (mode, f) => {
    const a = createAnimation({ c0: modeKeys, options: { fps: 60, length: 60, mode } });
    a.setFrame(f);
    return a.value();
  };
  const vSingle = at("single", 70);
  const vLoop = at("loop", 70);
  const vMirror = at("mirror", 70);
  check(near(vSingle, 60), `控制器 single 应钳到末值 60，实得 ${vSingle}`);
  check(near(vLoop, 10, 1e-3), `控制器 loop 应回绕到 10，实得 ${vLoop}`);
  check(near(vMirror, 50, 1e-3), `控制器 mirror 应折返到 50，实得 ${vMirror}`);
  check(
    !near(vLoop, vMirror, 1e-3),
    `loop 与 mirror 在同一帧不应相等（mirror 可能被当成了 loop）：${vLoop} vs ${vMirror}`,
  );

  // 中性控制器：链式调用不炸、值为 null
  const n = createNeutralAnimation();
  let neutralOk = true;
  try {
    n.play().stop().setFrame(5).setRate(2).addEndedCallback(() => {});
    n.advance(1);
  } catch {
    neutralOk = false;
  }
  check(neutralOk, "中性控制器的链式调用不应抛错");
}

// ---------- 4. 真实壁纸数据全量回归 ----------
{
  let libAnims = 0;
  let libWallpapers = 0;
  let libKeys = 0;
  let nonLinear = 0;
  let relativeCount = 0;
  const modeCount = { single: 0, loop: 0, mirror: 0 };
  const fieldCount = new Map();
  let badValue = 0;
  let outOfRange = 0;
  let worstOver = 0;
  let worstWhere = "";

  const ids = hasLibrary() ? fs.readdirSync(LIB) : [];
  for (const id of ids) {
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) continue;
    let scene;
    try {
      const parsed = parsePkg(fs.readFileSync(pkgPath));
      const e = getEntry(parsed, "scene.json");
      if (!e) continue;
      scene = JSON.parse(Buffer.from(e).toString("utf8"));
    } catch {
      continue;
    }
    if (!scene || !Array.isArray(scene.objects)) continue;
    let hit = false;

    // 通用遍历：`animation` 不只挂在对象字段上 —— 全库 125 处里有 55 处挂在
    // **效果常量**（multiply / amount / point0..3 / zoom / volume / maxwidth）。
    // 按固定字段白名单扫只能看到一半，会让另一半悄悄失去回归覆盖。
    const walk = (node, parentKey) => {
      if (Array.isArray(node)) {
        for (const x of node) walk(x, parentKey);
        return;
      }
      if (!node || typeof node !== "object") return;
      for (const [k, v] of Object.entries(node)) {
        if (k === "animation" && v && typeof v === "object" && !Array.isArray(v)) {
          hit = true;
          libAnims++;
          const field = parentKey || "?";
          fieldCount.set(field, (fieldCount.get(field) || 0) + 1);
          const ctrl = createAnimation(v);
          const opts = v.options || {};
          const mode = opts.mode === "loop" || opts.mode === "mirror" ? opts.mode : "single";
          modeCount[mode]++;
          if (v.relative) relativeCount++;

          const chans = [];
          for (let i = 0; ; i++) {
            const c = v["c" + i];
            if (!Array.isArray(c)) break;
            chans.push(c);
            libKeys += c.length;
            for (const kk of c) {
              if ((kk.front && kk.front.enabled) || (kk.back && kk.back.enabled)) nonLinear++;
            }
          }
          if (chans.length === 0) continue;

          // 每个通道的「自身量级」：端点值与手柄增量的最大绝对值。
          // 不能用 (hi-lo) 作分母 —— 全库 107 处是**平段**（v0==v1，跨度为 0），
          // 那样任何非零手柄都会被判成无穷倍越界，是度量本身的伪影而非错误。
          const scale = [];
          const lo = [];
          const hi = [];
          for (const c of chans) {
            let a = Infinity;
            let b = -Infinity;
            let mag = 1e-6;
            for (const kk of c) {
              const n = Number(kk.value);
              if (Number.isFinite(n)) {
                if (n < a) a = n;
                if (n > b) b = n;
                mag = Math.max(mag, Math.abs(n));
              }
              for (const h of [kk.front, kk.back]) {
                if (h && h.enabled) mag = Math.max(mag, Math.abs(Number(h.y) || 0));
              }
            }
            lo.push(a);
            hi.push(b);
            scale.push(mag);
          }
          // 空通道（`c2: []`，3163060610 小云1 的 z）：createAnimation 会把它
          // 收进 channels（[] 仍是数组），sampleChannel 对零关键帧恒返回 0。
          // 这里 lo/hi 保持 ±Infinity 是度量盲区，不能再拿它算越界 —— 否则 0
          // 被判 Infinity 倍越界（121 个假阳性）。空通道改走「必须恒 0」断言。
          // 非空但没有一个数值关键帧（deep-space-aurora 自制工程把 "0 0 -0.02" 整串塞进 c0，
          // 非 WE 格式，运行时按 0 求值）同属盲区，并入「必须恒 0」。
          const emptyChannel = chans.map((c, i) => c.length === 0 || !Number.isFinite(lo[i]));

          const len = Number(opts.length) > 0 ? Number(opts.length) : 60;
          for (let f = -5; f <= len + 5; f += Math.max(0.5, len / 120)) {
            ctrl.setFrame(f);
            const val = ctrl.value();
            const arr = Array.isArray(val) ? val : [val];
            for (let i = 0; i < arr.length; i++) {
              if (!Number.isFinite(arr[i])) {
                badValue++;
                continue;
              }
              if (emptyChannel[i]) {
                // 空通道恒为 0（sampleChannel 的零关键帧分支），任何非零
                // 都是运行时把空通道错误插值成了别的值。
                if (arr[i] !== 0) {
                  outOfRange++;
                  if (Math.abs(arr[i]) > worstOver) {
                    worstOver = Math.abs(arr[i]);
                    worstWhere = `${id}/${field} 空通道${i} 应为 0，实得 ${arr[i].toFixed(3)}`;
                  }
                }
                continue;
              }
              const over = Math.max(arr[i] - hi[i], lo[i] - arr[i]) / scale[i];
              if (over > 2) {
                outOfRange++;
                if (over > worstOver) {
                  worstOver = over;
                  worstWhere = `${id}/${field} 通道${i} 值 ${arr[i].toFixed(3)} 越出 [${lo[i]},${hi[i]}]`;
                }
              }
            }
          }
          continue;
        }
        walk(v, k);
      }
    };
    walk(scene.objects, null);
    if (hit) libWallpapers++;
  }

  if (libAnims > 0) {
    check(badValue === 0, `真实动画求值出现 ${badValue} 个非有限值（NaN/Infinity）`);
    check(
      outOfRange === 0,
      `真实动画有 ${outOfRange} 个采样超出自身量级 2 倍以上（手柄语义可能解释错了）；最坏：${worstWhere}`,
    );
    // 「数据面貌」断言：库或解析变了要人来看一眼，而不是悄悄放行
    check(nonLinear > 0, "库里应存在带切线手柄的关键帧（若为 0，说明 front/back 解析丢了）");
    check(relativeCount > 0, "库里应存在 relative:true 的动画（若为 0，说明 relative 字段丢了）");
    check(
      modeCount.loop > 0 && modeCount.mirror > 0,
      `库里应同时存在 loop 与 mirror（实得 ${JSON.stringify(modeCount)}）`,
    );
    // 效果常量上的动画必须被扫到：它们占全库近一半，早先按对象字段白名单
    // 遍历时整块漏掉（70 vs 125）。这条守住覆盖率不再退回去。
    const effectFields = ["multiply", "amount", "zoom", "point0", "point1", "point2", "point3"];
    const effectHits = effectFields.reduce((s, f) => s + (fieldCount.get(f) || 0), 0);
    check(
      effectHits > 0,
      `效果常量上的动画应被覆盖（multiply/amount/point*/zoom），实得 0；字段分布 ${JSON.stringify([...fieldCount])}`,
    );
    console.log(
      `  真实库：${libAnims} 处动画 / ${libWallpapers} 张壁纸 / ${libKeys} 关键帧` +
        `（非线性 ${nonLinear}，relative ${relativeCount}，${JSON.stringify(modeCount)}，` +
        `其中效果常量 ${effectHits} 处）`,
    );
  } else {
    console.log("  真实库：未找到壁纸库，跳过全量回归");
  }
}

// ---------- 5. general.*.animation（2887099508 zoom 开场拉远）----------
// 图层 objectAnimations 进不了 general。zoom 快照是 3，不播这条轨
// 就永远只看见 6080×3420 的中间 1/3。
{
  const parseMod = await imp("renderer/vendor/we-scene/scene/parse.js");
  const psrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/scene/parse.js"), "utf8");
  check(/generalAnimations/.test(psrc), "parse.js 必须抽出 general.*.animation（否则 zoom 开场轨丢失）");
  const mount = readSceneSources({ includeEditorControls: false });
  check(/generalAnimations/.test(mount), "scene-mount 未加载 generalAnimations");
  check(/generalAnimRuns/.test(mount), "scene-mount 必须逐帧推进 generalAnimRuns");
  check(/writeGeneralField/.test(mount), "scene-mount 必须把 general 动画写回 cameraTransforms.zoom");

  const pkgPath = join(LIB, "2887099508", "scene.pkg");
  if (!fs.existsSync(pkgPath)) {
    console.log("  （跳过 2887099508 语料：本机无此壁纸）");
  } else {
    const scene = JSON.parse(
      Buffer.from(getEntry(parsePkg(fs.readFileSync(pkgPath)), "scene.json")).toString("utf8"),
    );
    const parsed = parseMod.parseScene(scene, null);
    check(!!(parsed.generalAnimations && parsed.generalAnimations.zoom),
      "2887099508 parseScene 应留下 generalAnimations.zoom");
    const def = parsed.generalAnimations && parsed.generalAnimations.zoom;
    if (def && def.animation) {
      const ctrl = createAnimation(def.animation);
      check(ctrl.playing, "2887099508 zoom 缺省应自动播放（没有 startpaused）");
      ctrl.setFrame(0);
      check(near(ctrl.value(), 3, 0.02), `zoom 第 0 帧应为 3，实得 ${ctrl.value()}`);
      ctrl.setFrame(300);
      check(near(ctrl.value(), 3, 0.02), `zoom 前 10 秒应停在 3，实得 ${ctrl.value()}`);
      ctrl.setFrame(450);
      check(near(ctrl.value(), 1, 0.02), `zoom 第 450 帧应拉到 1，实得 ${ctrl.value()}`);
      const auto = createAnimation(def.animation);
      auto.advance(10);
      check(near(auto.value(), 3, 0.05), `zoom 播 10 秒应仍是 3 倍特写，实得 ${auto.value()}`);
      auto.advance(5);
      check(near(auto.value(), 1, 0.05), `zoom 播 15 秒应拉到 1（整张 6080×3420），实得 ${auto.value()}`);
    }
  }
}

// ---------- 关键帧动画必须与骨骼动画同一时钟（3233141951 头发/头不同步、漏模）----------
//
// 骨骼动画（puppet）走渲染循环里的真实时钟 `t = (now - start - pauseAccum)/1000`；
// 关键帧动画（objectAnimations）曾按 `advance(interval / 1000)` 累加**目标**帧间隔。
// 渲染门是 `now - lastRender >= interval`，实际出帧周期总略大于 interval，
// 每帧只加 interval 就是系统性欠计 —— 两条时间轴持续发散。
//
// 3233141951 的头是唯一 puppet 层（骨骼动画 63，30fps/900 帧），头发0202 / 头发负形 /
// 发饰 / 补 都是 quad 靠 origin 关键帧位移（同样 30fps/900 帧，本该严格同步）。
// 漂移的表现就是用户报的「头发和头部运动轨迹不统一，出现漏模」。
{
  console.log("\n[时钟同步] 关键帧动画 vs 骨骼动画");

  // 1) 接线断言：渲染循环不得再用目标帧间隔喂 advance / frametime
  const mountSrc = readSceneSources({ includeEditorControls: false });
  check(
    !/\.advance\(interval \/ 1000\)/.test(mountSrc),
    "关键帧动画不得按目标帧间隔累加（与骨骼的真实时钟发散，3233141951 漏模）",
  );
  check(
    !/frametime = interval \/ 1000/.test(mountSrc),
    "engine.frametime 不得用目标帧间隔（须与同一行的 runtime 同时基）",
  );
  // [we-scene patch 3448845950 + 2026-09-20] 脚本 frametime 封顶，关键帧 advance 不封顶：
  // 骨骼吃绝对时间 t；关键帧若也封顶，卡顿后 lastAnimT=t 会把丢掉的时间永久吃掉
  // （3233141951 头发落后于头 → 漏模）。
  check(
    /const clockDt = rawDt/.test(mountSrc) &&
      /\.advance\(clockDt\)/.test(mountSrc) &&
      /const animDt = Math\.min\(rawDt, MAX_SCRIPT_FRAME_DT\)/.test(mountSrc),
    "关键帧 advance 必须用未封顶 clockDt；脚本 frametime 才用封顶后的 animDt",
  );
  // clockDt/animDt 都是**帧间增量**，算完必须立刻推进 lastAnimT。漏掉这一句 dt 会变成
  // 「从头到现在的累计时间」，播放头按 t 的平方增长 —— 动画瞬间飞出值域，
  // 而上面几条正则断言全都照过（正则只看形状，不看语义）。
  check(
    /const rawDt = Math\.max\(0, t - lastAnimT\);\s*\n\s*lastAnimT = t;\s*\n\s*const clockDt = rawDt;\s*\n\s*const animDt = Math\.min\(rawDt, MAX_SCRIPT_FRAME_DT\);/.test(mountSrc),
    "算出 rawDt 后必须立即推进 lastAnimT（否则 dt 变成累计时间，播放头按 t² 增长）",
  );
  // 第四处是「按沙箱回填」：对象脚本队列按 hasUpdate 筛过，漏掉无 export 的引擎层
  // 脚本（3786330502 id=885 往 shared 上装 helper）。那份 engine 不回填就冻结在 0，
  // helper 闭包读的正是它，依赖 runtime 的动画闸门永不开启。四处必须同时基。
  // [2026-09 P2-1] 新增粒子 instanceoverride 脚本、animationlayers.visible
  // 脚本两个逐帧队列，各补一处 frametime=animDt，共 6 处。
  // [2026-09-28] animationlayers blend / rate 脚本队列再补一处，共 7 处。
  check(
    (mountSrc.match(/frametime = animDt/g) || []).length === 7,
    "七处 engine.frametime（效果开关 / general / 对象脚本 / 按沙箱回填 / 粒子 override 脚本 / animLayer visible 脚本 / animLayer blend·rate 脚本）都应用 animDt",
  );

  // 2) 数值判据：模拟渲染循环，两种推进方式各跑一遍，比对与真实时钟的偏差。
  //    真实帧间隔取几档（含理想满帧）——重点是**即便满帧也会漂**，因为门限是 >=。
  const pkgPath = join(LIB, "3233141951", "scene.pkg");
  if (fs.existsSync(pkgPath)) {
    const pkg = parsePkg(new Uint8Array(fs.readFileSync(pkgPath)));
    const raw = JSON.parse(new TextDecoder().decode(getEntry(pkg, "scene.json")));
    const hair = (raw.objects || []).find((o) => o.name === "头发0202");
    check(!!hair?.origin?.animation, "3233141951 头发0202 应有 origin 关键帧动画");
    const head = (raw.objects || []).find((o) => o.name === "头");
    check(
      Array.isArray(head?.animationlayers) && head.animationlayers.length > 0,
      "3233141951 头应有骨骼 animationlayers（对照时钟的另一侧）",
    );

    if (hair?.origin?.animation) {
      /** 模拟渲染循环。mode=fixed 复现旧行为，real 是修复后的行为，
       *  noAdvance 复现「算了 animDt 却忘记推进 lastAnimT」这个改错方式。 */
      const simulate = (realFrameMs, seconds, mode, targetFps = 60) => {
        const ctrl = createAnimation(hair.origin.animation);
        const interval = 1000 / targetFps;
        let now = 0;
        let lastRender = -Infinity;
        let lastAnimT = 0;
        while (now < seconds * 1000) {
          now += realFrameMs;
          if (now - lastRender >= interval) {
            lastRender = now;
            const t = now / 1000;
            if (mode === "fixed") ctrl.advance(interval / 1000);
            else if (mode === "noAdvance") ctrl.advance(Math.max(0, t - lastAnimT));
            else {
              ctrl.advance(Math.max(0, t - lastAnimT));
              lastAnimT = t;
            }
          }
        }
        return ctrl.getFrame();
      };

      for (const [label, ms] of [
        ["理想满帧 60fps", 1000 / 60],
        ["120Hz 显示器", 1000 / 120],
        ["掉帧到 40fps", 25],
      ]) {
        const secs = 30;
        const truth = secs * 30; // 骨骼按真实时钟走到的帧（动画 fps=30）
        const fixed = simulate(ms, secs, "fixed");
        const real = simulate(ms, secs, "real");
        // 修复后必须紧跟真实时钟（容差 1 帧 ≈ 33ms）
        check(
          Math.abs(real - truth) <= 1,
          `${label}：真实 dt 推进应跟住骨骼时钟（期望 ${truth} 帧，实得 ${real.toFixed(1)}）`,
        );
        // 且必须明显优于旧行为，否则这条断言等于没测
        check(
          Math.abs(fixed - truth) > Math.abs(real - truth) + 10,
          `${label}：旧的固定累加应显著偏离（旧 ${fixed.toFixed(1)} / 新 ${real.toFixed(1)} / 真值 ${truth}）`,
        );
        console.log(
          `   ${label}: 旧 ${fixed.toFixed(1)} 帧 / 新 ${real.toFixed(1)} 帧 / 真值 ${truth} 帧`,
        );
      }

      // 「关键帧也封顶 + lastAnimT=t」是 3448845950 引入的回归：每次卡顿丢掉
      // (rawDt−0.05) 秒，骨骼仍走绝对 t → 头发永久落后。模拟器必须复现并证明
      // 当前实现不受影响。
      {
        const secs = 30;
        const truth = secs * 30;
        const CAP = 0.05;
        const simulateCappedAdvance = () => {
          const ctrl = createAnimation(hair.origin.animation);
          let now = 0;
          let lastAnimT = 0;
          // 穿插卡顿：多数帧 16ms，每秒一次 200ms 尖峰（≈ 30 次 × 0.15s 丢失）
          let i = 0;
          while (now < secs * 1000) {
            const step = i % 60 === 0 ? 200 : 1000 / 60;
            i++;
            now += step;
            const t = now / 1000;
            const raw = Math.max(0, t - lastAnimT);
            lastAnimT = t;
            ctrl.advance(Math.min(raw, CAP)); // 错误写法
          }
          return ctrl.getFrame();
        };
        const simulateClockAdvance = () => {
          const ctrl = createAnimation(hair.origin.animation);
          let now = 0;
          let lastAnimT = 0;
          let i = 0;
          while (now < secs * 1000) {
            const step = i % 60 === 0 ? 200 : 1000 / 60;
            i++;
            now += step;
            const t = now / 1000;
            const raw = Math.max(0, t - lastAnimT);
            lastAnimT = t;
            ctrl.advance(raw); // 正确写法（与骨骼同源）
          }
          return ctrl.getFrame();
        };
        const bad = simulateCappedAdvance();
        const good = simulateClockAdvance();
        check(
          Math.abs(good - truth) <= 1,
          `卡顿交错下未封顶 advance 应跟住骨骼（期望 ${truth}，实得 ${good.toFixed(1)}）`,
        );
        check(
          Math.abs(bad - truth) > 50,
          `卡顿交错下「关键帧也封顶」应显著落后（坏 ${bad.toFixed(1)} / 真值 ${truth}）—— ` +
            `若这条不成立，说明模拟没能复现该回归，判据失去意义`,
        );
        console.log(
          `   卡顿交错: 封顶 advance ${bad.toFixed(1)} 帧 / 未封顶 ${good.toFixed(1)} 帧 / 真值 ${truth} 帧`,
        );
      }

      // 「忘记推进 lastAnimT」是最容易写错的一步，且正则断言看不出来：
      // dt 变成累计时间后播放头按 t² 增长，30s 会冲到真值的几十倍。
      {
        const truth = 30 * 30;
        const broken = simulate(1000 / 60, 30, "noAdvance");
        check(
          broken > truth * 5,
          `漏推进 lastAnimT 应让播放头爆炸式增长（真值 ${truth}，实得 ${broken.toFixed(1)}）—— ` +
            `若这条不成立，说明模拟没能复现该错误，判据失去意义`,
        );
        console.log(`   （对照）漏推进 lastAnimT: ${broken.toFixed(0)} 帧 vs 真值 ${truth} 帧`);
      }

      // 3) 漂移换算成画面偏移：头发相对头顶错开几十像素就是肉眼可见的漏模
      const ctrl = createAnimation(hair.origin.animation);
      const base = hair.origin.value;
      const at = (f) => {
        ctrl.setFrame(f);
        return ctrl.applyTo(base);
      };
      let worst = 0;
      for (let f = 0; f < 900; f++) {
        const a = at(f);
        const b = at(f + 164); // 理想满帧下 30s 的实测漂移量
        worst = Math.max(worst, Math.hypot(a[0] - b[0], a[1] - b[1]));
      }
      check(
        worst > 20,
        `漂移 164 帧应造成显著位移（>20px），实得 ${worst.toFixed(1)}px —— 若变小说明语料换了，判据需重新标定`,
      );
      console.log(`   漂移 164 帧 → 头发0202 最大偏移 ${worst.toFixed(1)}px（漏模量级）`);
    }
  }
}

// ---------- 3233141951 自带脚本 / 关键帧动画对齐 ----------
// S1 常量脚本值反馈 / S2 visible 数值折叠 / S3 init 返回值消费 / S4 sp 活视图 /
// A1 粒子 override 关键帧动画 / A2 粒子时钟统一 / A3 visible 动画槽。
// 接线断言只认形状不认语义，每条都配「在模拟器里复现该错误」的数值断言。
{
  console.log("\n[3233141951] 自带脚本与关键帧动画对齐");
  const mountSrc = readSceneSources({ includeEditorControls: false });
  const rendererSrc = readRendererSources();
  const textSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
  const particlesSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/particles.js"), "utf8");
  const parseSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/scene/parse.js"), "utf8");

  // ---- A1 接线：parse 抽取 → scene-mount 控制器队列 → particles 轻量写回 ----
  check(/particleOverrideAnimations/.test(parseSrc), "parse.js 必须抽取 instanceoverride 关键帧动画");
  check(
    /overrideAnimRuns/.test(mountSrc) && /setOverrideValue\(run\.key, out\)/.test(mountSrc),
    "scene-mount 必须逐帧推进 overrideAnimRuns 并写回粒子倍率",
  );
  check(
    /setOverrideValue\(key, v\)/.test(particlesSrc) && /key === 'alpha'\) this\.opacityMul = n/.test(particlesSrc),
    "particles.js 必须有轻量 setOverrideValue（alpha → opacityMul，不动 pool）",
  );
  check(
    /particleSystemsByLayer\.get\(run\.layer\.id\)/.test(mountSrc),
    "override 动画写回必须按 layer.id 分发到该层全部粒子系统",
  );

  // ---- A2 接线：粒子时钟统一到场景 t ----
  check(/particleClock\.dt = clockDt/.test(mountSrc), "帧循环必须每帧把场景 clockDt 写入 particleClock（与关键帧同源、未封顶）");
  check(
    /const pdt = Math\.min\(0\.05, Math\.max\(0, particleClock\.dt\)\)/.test(mountSrc),
    "粒子 advance 必须用场景时钟 dt（50ms 封顶保留）",
  );
  check(!/lastPt/.test(mountSrc), "粒子推进不得再用 performance.now() 墙钟差分（第三条时钟）");

  // ---- S3 接线：init 返回值全链路消费 ----
  check(
    (textSrc.match(/return fns\.init\(/g) || []).length === 2,
    "text.js 两个沙箱的 init 都必须透传脚本 init 的返回值",
  );
  check(
    /const ir = sb\.init\(initArg\)/.test(rendererSrc) &&
      /sb\.__lastConstValue = constShapeOk\(ir, scalar\) \? ir : initArg/.test(rendererSrc),
    "常量脚本 init 返回值必须种子反馈链（删一句就退回快照起步）",
  );
  check(/const ir = sandbox\.init\(initArg\)/.test(mountSrc), "对象字段脚本 init 返回值必须消费");
  check(/const ivRet = sandbox\.init\(effect\.visible\)/.test(mountSrc), "效果开关 init 返回值必须消费");
  check(/const tir = d\.sandbox\.init\(d\.layer\.text/.test(mountSrc), "文字脚本 init 返回值必须消费（延后补跑点）");

  // ---- S1 接线：常量脚本逐帧值反馈（写回必须在 update 之后）----
  check(/const arg = sb\.__lastConstValue/.test(rendererSrc), "常量脚本 update 入参必须来自上一帧输出");
  {
    const callIdx = rendererSrc.indexOf("ret = sb.callUpdate(arg)");
    const backIdx = rendererSrc.indexOf("sb.__lastConstValue = src");
    check(callIdx > 0 && backIdx > callIdx, "反馈写回必须在 callUpdate 之后（写反顺序 = 喂旧值）");
  }

  // ---- S2/A3/S4 接线 ----
  check(/export function foldVisibleReturn/.test(textSrc), "foldVisibleReturn 必须住在引擎 text.js");
  check(
    (mountSrc.match(/foldVisibleRet\(ret\)/g) || []).length >= 2,
    "效果开关与对象 visible 两处写回都必须经 foldVisibleRet 折叠",
  );
  check(
    /run\.layer\.visibleSelf = !!out/.test(mountSrc) && !/run\.layer\[field\] = !!out/.test(mountSrc),
    "visible 关键帧动画必须写 visibleSelf 而非有效可见性（A3）",
  );
  check(
    (textSrc.match(/defineLiveScriptProp\(spValues, k, v, opts\.userProperties\)/g) || []).length === 2,
    "对象/文字两条 eval 路径的 scriptProperties 都必须走 defineLiveScriptProp 活代理",
  );

  // ---- S2 数值：foldVisibleReturn 真实现 ----
  check(foldVisibleReturn(true) === true && foldVisibleReturn(false) === false, "bool 直通");
  check(
    foldVisibleReturn(1) === true && foldVisibleReturn(0.5) === true && foldVisibleReturn(0) === false,
    "number 折叠：≠0 = 可见（淡出脚本精确 0 的归宿）",
  );
  check(
    foldVisibleReturn(NaN) === undefined && foldVisibleReturn(undefined) === undefined && foldVisibleReturn("1") === undefined,
    "NaN/undefined/字符串 → undefined（宿主保持不变，防脏值隐藏图层）",
  );

  // ---- S1/S3 数值：真实沙箱跑 3233141951 中音条淡出计时器脚本 ----
  const pkgPath = join(LIB, "3233141951", "scene.pkg");
  if (fs.existsSync(pkgPath)) {
    const pkg = parsePkg(new Uint8Array(fs.readFileSync(pkgPath)));
    const raw = JSON.parse(new TextDecoder().decode(getEntry(pkg, "scene.json")));
    const bar = (raw.objects || []).find((o) => o.name === "中音条0下");
    const fadeScript = bar?.effects?.[0]?.visible?.script;
    check(typeof fadeScript === "string" && fadeScript.includes("fadeOutDur"), "3233141951 中音条0下应有淡出计时器脚本");

    if (fadeScript) {
      // S3 数值：init 返回值随音频状态变化（此前全链路丢弃 → 静音加载也恒显）
      {
        const silentViews = new Map([
          [16, { left: new Float32Array(16), right: new Float32Array(16), average: new Float32Array(16) }],
        ]);
        const sbSilent = evalObjectScript(fadeScript, null, { audioViews: silentViews });
        check(sbSilent.init(1) === 0, `静音加载 init 必须返回 0（实得 ${sbSilent.init(1)}）`);
        const musicAvg = new Float32Array(16).fill(0.5);
        const musicViews = new Map([[16, { left: musicAvg, right: musicAvg, average: musicAvg }]]);
        const sbMusic = evalObjectScript(fadeScript, null, { audioViews: musicViews });
        check(sbMusic.init(1) === 1, `放歌加载 init 必须返回初值 1（实得 ${sbMusic.init(1)}）`);
      }

      // S1 数值：反馈链收敛 vs 快照重建不收敛。脚本的淡出闸门用 Date.now()，
      // 仿真时钟接管它（测试后必须还原）。**单个会话连续跑**——每阶段重建沙箱
      // 会让 init 锚到错误的音频状态。
      const realNow = Date.now;
      let fakeNow = 0;
      Date.now = () => fakeNow;
      try {
        const avg = new Float32Array(16).fill(0.5);
        const views = new Map([[16, { left: avg, right: avg, average: avg }]]);
        const sb = evalObjectScript(fadeScript, null, { audioViews: views });
        let last = sb.init(1);
        check(last === 1, `放歌加载 init 应返回 1（实得 ${last}）`);
        const step = (frames) => {
          for (let i = 0; i < frames; i++) {
            fakeNow += 1000 / 60;
            sb.engine.frametime = 1 / 60;
            const ret = sb.callUpdate(last);
            if (typeof ret === "number" && Number.isFinite(ret)) last = ret;
          }
          return last;
        };
        // 阶段 1：放歌 60 帧 → 值保持 1
        check(near(step(60), 1, 1e-6), `放歌时 alpha 应保持 1（实得 ${last}）`);
        // 阶段 2：静音。timer=2s 内不动（119 帧 ≈ 1.98s），之后指数淡出收敛
        avg.fill(0);
        check(near(step(119), 1, 1e-6), `timer 2s 内 alpha 不应动（实得 ${last}）`);
        check(step(150) < 0.01, `静音 2s+淡出后 alpha 应收敛到 <0.01（实得 ${last}）—— 快照重建恒 ≈0.967`);
        // 对照：旧行为（每帧拿快照 1 重建入参）同样时长下**不得**收敛，
        // 否则这条仿真没有区分度（修的就是它）。
        {
          avg.fill(0.5);
          const sb2 = evalObjectScript(fadeScript, null, { audioViews: views });
          let l2 = sb2.init(1);
          check(l2 === 1, `（对照）放歌加载 init 应返回 1（实得 ${l2}）`);
          avg.fill(0);
          for (let i = 0; i < 269; i++) {
            fakeNow += 1000 / 60;
            sb2.engine.frametime = 1 / 60;
            const ret = sb2.callUpdate(1); // 旧语义：arg 恒为快照 1，不反馈
            if (typeof ret === "number" && Number.isFinite(ret)) l2 = ret;
          }
          check(l2 > 0.9, `（对照）快照重建应停在 ≈0.967 不收敛（实得 ${l2}）—— 若也变小说仿真失真`);
          console.log(`   中音条淡出：反馈链静音后收敛（对照快照重建停在 ${l2.toFixed(3)}）`);
        }
        // 阶段 3：放歌恢复 → 淡入回 1
        avg.fill(0.5);
        check(step(150) > 0.95, `放歌恢复后应淡入回 >0.95（实得 ${last}）`);
      } finally {
        Date.now = realNow;
      }

      // ---- S4 数值：scriptProperties 活代理 ----
      {
        const liveProps = { newproperty30: true };
        const spScript =
          "export var scriptProperties = createScriptProperties()" +
          ".addCheckbox({ name: 'pmztz', label: 'x', value: false })" +
          ".addSlider({ name: 'weizhix', label: 'x', value: 0, min: 0, max: 10 })" +
          ".finish();" +
          "export function update(value) { return scriptProperties.pmztz ? 1 : 0; }";
        const sp = evalObjectScript(
          spScript,
          { pmztz: { user: "newproperty30", value: true }, weizhix: 0 },
          { userProperties: liveProps },
        );
        check(sp && sp.callUpdate(0) === 1, "活代理：初始应读到用户属性 true");
        liveProps.newproperty30 = false; // 模拟 mergeUserPropertyValues 就地热更
        check(sp.callUpdate(0) === 0, "活代理：热更后必须读到新值（此前恒快照）");
        const dangling = evalObjectScript(
          "export var scriptProperties = createScriptProperties().addCheckbox({name:'use24hFormat',label:'x',value:true}).finish();" +
            "export function update(v){ return scriptProperties.use24hFormat ? 1 : 0; }",
          { use24hFormat: { user: "_24", value: true } },
          { userProperties: {} },
        );
        check(dangling.callUpdate(0) === 1, "悬空 user 引用（时钟 _24 类）必须退回场景快照");
        const w = evalObjectScript(
          "export var scriptProperties = createScriptProperties().addSlider({name:'weizhix',label:'x',value:0,min:0,max:10}).finish();" +
            "export function update(v){ scriptProperties.weizhix += 1; return scriptProperties.weizhix; }",
          { weizhix: 0 },
          {},
        );
        check(w.callUpdate(0) === 1 && w.callUpdate(0) === 2, "非绑定滑条必须可写回并逐帧累加（拖拽脚本 weizhix 形态）");
      }

      // ---- A1 数值：龙烟 override.alpha 曲线 ----
      const smoke = (raw.objects || []).find((o) => o.name === "龙烟");
      const ovAnim = smoke?.instanceoverride?.alpha?.animation;
      check(!!ovAnim?.options, "3233141951 龙烟应有 instanceoverride.alpha 关键帧");
      if (ovAnim) {
        const ctrl = createAnimation(ovAnim);
        const base = smoke.instanceoverride.alpha.value; // 0.79 快照
        const at = (f) => {
          ctrl.setFrame(f);
          return ctrl.applyTo(base);
        };
        check(near(at(0), 1, 0.05), `龙烟 f0 应≈1，实得 ${at(0)}`);
        check(near(at(300), 1, 0.05), `龙烟 f300 应≈1，实得 ${at(300)}`);
        check(near(at(608), 0.01, 0.05), `龙烟 f608 应≈0.01（烟雾消散），实得 ${at(608)}`);
        check(near(at(830), 0.01, 0.05), `龙烟 f830 应≈0.01，实得 ${at(830)}`);
        check(near(at(873), 1, 0.15), `龙烟 f873 应回≈1，实得 ${at(873)}`);
        check(near(at(899), 1, 0.15), `single 模式尾段应钳在末值，实得 ${at(899)}`);
        check(!near(at(0), 0.79 + 1, 0.01), "绝对曲线不得叠加快照基准");
      }
    }
  }

  // ---- A1 全库回归：4 处 override 动画逐帧跑，有限有界 ----
  if (!hasLibrary()) {
    skipCorpus("verify-animation override / 常量脚本 / 联动组全库扫描");
  } else {
    for (const id of ["3233141951", "3223543799", "3238423642"]) {
    const p = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(p)) continue;
    const raw = JSON.parse(new TextDecoder().decode(getEntry(parsePkg(new Uint8Array(fs.readFileSync(p))), "scene.json")));
    let count = 0;
    for (const o of raw.objects || []) {
      for (const [k, v] of Object.entries(o.instanceoverride || {})) {
        if (v && typeof v === "object" && v.animation && v.animation.options) {
          count++;
          const ctrl = createAnimation(v.animation);
          for (let f = 0; f <= 1200; f += 7) {
            ctrl.setFrame(f);
            const out = ctrl.applyTo(typeof v.value === "number" ? v.value : 0);
            const vals = Array.isArray(out) ? out : [out];
            check(vals.every((x) => Number.isFinite(x)), `${id} ${o.name}.${k} f=${f} 必须有限`);
          }
        }
      }
    }
    check(count > 0, `${id} 应有 override 关键帧动画语料（实得 ${count} 处）`);
    }
  }

  // ---- S1 全库回归：常量脚本真实沙箱 × 反馈链 300 帧，输出必须有限 ----
  {
    let total = 0;
    let evaluated = 0;
    let externalDep = 0;
    for (const id of (hasLibrary() ? fs.readdirSync(LIB) : [])) {
      const p = join(LIB, id, "scene.pkg");
      if (!fs.existsSync(p)) continue;
      let raw;
      try {
        raw = JSON.parse(new TextDecoder().decode(getEntry(parsePkg(new Uint8Array(fs.readFileSync(p))), "scene.json")));
      } catch {
        continue;
      }
      for (const o of raw.objects || []) {
        for (const eff of o.effects || []) {
          for (const pass of eff.passes || []) {
            const csv = pass.constantshadervalues || {};
            for (const [key, v] of Object.entries(csv)) {
              if (!v || typeof v !== "object" || typeof v.script !== "string") continue;
              total++;
              const sb = evalObjectScript(v.script, v.scriptproperties || v.scriptProperties || null, {});
              if (!sb || !sb.hasUpdate) continue;
              evaluated++;
              const isScalar = typeof v.value === "number";
              // 读 shared.X 却不自己写的脚本依赖别的图层脚本（3629379075 shared.minScale 由
              // applyUserProperties 写），单测孤立求值必然 NaN；renderer 对非有限输出不写回
              // 也不回流，只计数不判失败，自足脚本照旧严格。
              const sharedReads = [...v.script.matchAll(/\bshared\.(\w+)/g)].map((m) => m[1]);
              const externalShared = sharedReads.some(
                (n) => !new RegExp(`\\bshared\\.${n}\\s*=[^=]`).test(v.script),
              );
              let last = isScalar ? v.value : { x: 0, y: 0, z: 0 };
              const ir = sb.init(last);
              if (typeof ir === "number" && Number.isFinite(ir)) last = ir;
              let externalNaN = false;
              for (let f = 0; f < 300; f++) {
                sb.engine.runtime = f / 60;
                sb.engine.frametime = 1 / 60;
                const ret = sb.callUpdate(last);
                const out = ret !== undefined && ret !== null ? ret : last;
                if (typeof out === "number") {
                  if (!Number.isFinite(out) && externalShared) {
                    externalNaN = true;
                    continue;
                  }
                  check(Number.isFinite(out), `${id} ${o.name}.${key} 反馈链 f=${f} 输出必须有限（实得 ${out}）`);
                  if (Number.isFinite(out)) last = out;
                } else if (out && typeof out === "object") {
                  check(
                    Number.isFinite(Number(out.x)) && Number.isFinite(Number(out.y)),
                    `${id} ${o.name}.${key} 反馈链 f=${f} 向量分量必须有限`,
                  );
                  last = out;
                }
              }
              if (externalNaN) externalDep++;
            }
          }
        }
      }
    }
    if (hasLibrary()) {
      check(total > 150, `全库常量脚本语料应 >150 处（实得 ${total}）`);
      console.log(`   常量脚本反馈链回归：${evaluated}/${total} 个可求值脚本 × 300 帧，输出全部有限（${externalDep} 个依赖外部 shared，孤立求值跳过）`);
    } else {
      skipCorpus("verify-animation 全库常量脚本反馈链语料");
    }
  }
}

// ---------- 时间轴联动组 / 帧事件 / 死槽动画 / 骨骼事件（缓修批，2026-09-09）----------
{
  console.log("\n[缓修] 联动组 / 帧事件 / 死槽 / 骨骼事件");
  const mountSrc = readSceneSources({ includeEditorControls: false });
  const animSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/animation.js"), "utf8");
  const rendererSrc = readRendererSources();
  const textSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
  const mdlParseSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/mdl-parse.js"), "utf8");

  // ---- 接线断言（每条都要能抓「删一句/写反」）----
  check(/linkAnimations\(siblings/.test(mountSrc) && /animationsByField/.test(mountSrc),
    "scene-mount 必须按层接联动组并建 animationsByField");
  check(/constAnimLinkedCache/.test(rendererSrc) && !/setFrame\(time \*/.test(rendererSrc),
    "animatedConstants 必须接联动组且改 advance 语义（不得再用场景时间钉播放头）");
  check(/rec\.ctrl\.advance\(Math\.max\(0, dt\)\)/.test(rendererSrc), "常量动画必须用 advance(dt) 推进");
  check(/getAnimationForProperty/.test(textSrc) && /getAnimationForProperty/.test(rendererSrc) && /getAnimationForProperty/.test(mountSrc),
    "thisObject.getAnimation() 无参调用必须按属性取（text.js 分支 + 常量/对象两处注入）");
  check((textSrc.match(/animationEvent: typeof animationEvent === "function" \? animationEvent : null/g) || []).length === 2,
    "text.js 两个工厂表都必须收 animationEvent 导出");
  check((textSrc.match(/hasAnimEventHook/g) || []).length >= 4, "text.js 必须有 hasAnimEventHook 闸门与沙箱标记");
  check((textSrc.match(/callAnimationEvent/g) || []).length >= 2, "text.js 两个沙箱都要有 callAnimationEvent");
  check(/registerAnimEventSink/.test(mountSrc) && /dispatchAnimEvents/.test(mountSrc),
    "scene-mount 必须有图层级广播表与派发函数");
  check(/constAnimEventQueue\.push\(\{ layer, events: evs \}\)/.test(rendererSrc),
    "常量动画事件必须推入共享队列");
  check(/run\.ctrl\.takeEvents\(\)/.test(mountSrc), "对象/override 动画必须逐帧 drain 事件队列");
  check(/puppetPrevFrames/.test(mountSrc) && /anim\.crossedEvents\(/.test(mountSrc),
    "scene-mount 必须跟踪骨骼播放头并用 crossedEvents 检测跨帧");
  check(/findNextAnimHeader/.test(mdlParseSrc) && !/o \+= 35 \/\/ 动画条目末尾填充/.test(mdlParseSrc),
    "mdl-parse 必须锚扫下一条动画头（固定 o+=35 会在有事件时错位丢动画）");

  // 死槽接线
  check(/run\.layer\.soundprops\.volume = out;\s*\n\s*run\.layer\.soundCtl\?\.setVolume\?\.\(out\);/.test(mountSrc),
    "volume 动画必须双写 soundprops.volume + setVolume");
  check(/run\.layer\.textMaxwidth = out/.test(mountSrc), "maxwidth 动画必须写 textMaxwidth");
  check(/\$\{layer\.textMaxwidth \|\| 0\}/.test(mountSrc), "updateTexts 的 lastKey 必须含 textMaxwidth（否则写了不重排）");
  check(/scene\.cameraTransforms\.zoom = out/.test(mountSrc), "对象级 zoom 动画必须写 cameraTransforms.zoom");
  check(/field === "volume"\s*\?\s*(?:\(layer as [^)]+\)|layer)\.soundprops\?\.volume/.test(mountSrc.replace(/\s+/g, " ")) ||
    /soundprops\?\.volume/.test(mountSrc), "volume 动画基准必须取 soundprops.volume");

  // ---- 联动组数值：合成组全行为 ----
  {
    const kf = (f, v) => ({ frame: f, value: v, front: { enabled: false, x: 1, y: 0 }, back: { enabled: false, x: 1, y: 0 }, lockangle: true, locklength: true });
    const leader = createAnimation({ c0: [kf(0, 0), kf(10, 100)], options: { fps: 10, length: 10, mode: "single", startpaused: true, name: "L", children: [{ key: "angles" }] } });
    const child = createAnimation({ c0: [kf(0, 0), kf(10, 50)], options: { fps: 10, length: 10, mode: "single", parent: { key: "origin" } } });
    const diag = [];
    linkAnimations(new Map([["origin", leader], ["angles", child]]), (m) => diag.push(m));
    check(child.parent === leader, "child 必须链接到 leader");
    child.advance(0.5);
    check(child.frame === 0, `linked child 不得自播（实得 frame=${child.frame}）—— 此前 children 加载即自播`);
    child.play();
    check(leader.playing === true && child.playing === true, "child.play() 必须委托 leader 且 playing 镜像");
    leader.advance(0.5);
    check(near(child.value(), 25), `child 必须用 leader 播放头采样（期望 25，实得 ${child.value()}）`);
    child.rate = -2;
    check(leader.rate === -2, "child.rate 赋值必须委托 leader（语料实证作者直接写 ani.rate）");
    child.stop();
    check(leader.frame === 0 && leader.playing === false, "child.stop() 必须委托 leader");
    // 悬空 parent 退化独立 + 诊断
    const orphan = createAnimation({ c0: [kf(0, 1)], options: { fps: 10, length: 10, mode: "single", parent: { key: "ghost" } } });
    const diag2 = [];
    linkAnimations(new Map([["x", orphan]]), (m) => diag2.push(m));
    check(orphan.parent === null && diag2.length === 1, "悬空 parent 必须退化为独立并记一条诊断");
    orphan.advance(0.5);
    check(orphan.frame === 5, "退化独立后必须照常自播");
    // 多级 parent（R2c）：A ← B ← C，C 挂到根 A；播放头 / play / rate 全走 A
    const mk = (opts) => createAnimation({ c0: [kf(0, 0), kf(10, 100)], options: { fps: 10, length: 10, mode: "single", ...opts } });
    const A = mk({ startpaused: true });
    const B = mk({ parent: { key: "a" } });
    const C = mk({ parent: { key: "b" } });
    const diag3 = [];
    linkAnimations(new Map([["c", C], ["b", B], ["a", A]]), (m) => diag3.push(m));
    check(B.parent === A && C.parent === A && diag3.length === 0, `多级 parent：B、C 都挂到根 leader A，无诊断（${diag3.join(" / ")}）`);
    C.play();
    A.advance(0.3);
    C.advance(0.3);
    B.advance(0.3);
    check(A.playing && near(B.value(), 30) && near(C.value(), 30) && A.frame === 3, `★ 孙级 play 委托到根，三者同一播放头（B ${B.value()} / C ${C.value()}）`);
    C.rate = 2;
    check(A.rate === 2 && B.rate === 2, "孙级 rate 赋值落到根");
    // 中间级悬空：C → B → ghost，B 退化独立、C 挂 B
    const B2 = mk({ parent: { key: "ghost" } });
    const C2 = mk({ parent: { key: "b" } });
    const diag4 = [];
    linkAnimations(new Map([["b", B2], ["c", C2]]), (m) => diag4.push(m));
    check(B2.parent === null && C2.parent === B2 && diag4.length === 1, "中间级悬空：它退化独立（一条诊断），孙级挂到它");
    // 成环：X ↔ Y
    const X = mk({ parent: { key: "y" } });
    const Y = mk({ parent: { key: "x" } });
    const diag5 = [];
    linkAnimations(new Map([["x", X], ["y", Y]]), (m) => diag5.push(m));
    check(X.parent === null && Y.parent === null && diag5.length === 2 && diag5.every((m) => /成环/.test(m)), "成环：两条都退化独立、各记一条诊断（不死循环）");
    X.advance(0.5);
    check(X.frame === 5, "成环退化后照常自播");
  }

  // ---- 联动组真实语料 A/B：自治组联动前后视觉必须逐位一致 ----
  {
    const pkgPath = join(LIB, "3233141951", "scene.pkg");
    if (fs.existsSync(pkgPath)) {
      const raw = JSON.parse(new TextDecoder().decode(getEntry(parsePkg(new Uint8Array(fs.readFileSync(pkgPath))), "scene.json")));
      const fire = (raw.objects || []).find((o) => o.name === "火1");
      check(!!fire?.origin?.animation && !!fire?.scale?.animation && !!fire?.alpha?.animation, "3233141951 火1 应有 origin/scale/alpha 联动组");
      if (fire?.origin?.animation) {
        // A：各自独立推进（旧行为）；B：链接后 leader 推进（新行为）。自治组必须逐位一致。
        const mk = () => ({
          origin: createAnimation(fire.origin.animation),
          scale: createAnimation(fire.scale.animation),
          alpha: createAnimation(fire.alpha.animation),
        });
        const A = mk();
        const B = mk();
        linkAnimations(new Map([["origin", B.origin], ["scale", B.scale], ["alpha", B.alpha]]));
        check(B.scale.parent === B.origin && B.alpha.parent === B.origin, "火1 scale/alpha 必须挂到 origin leader");
        const bO = fire.origin.value, bS = fire.scale.value, bA = fire.alpha.value;
        let worst = 0;
        for (let f = 0; f < 60; f++) {
          const dt = 1 / 60;
          A.origin.advance(dt); A.scale.advance(dt); A.alpha.advance(dt);
          B.origin.advance(dt); B.scale.advance(dt); B.alpha.advance(dt);
          const ao = A.origin.applyTo(bO), bo = B.origin.applyTo(bO);
          const as = A.scale.applyTo(bS), bs = B.scale.applyTo(bS);
          const aa = A.alpha.applyTo(bA), ba = B.alpha.applyTo(bA);
          worst = Math.max(worst,
            Math.abs(ao[0] - bo[0]), Math.abs(ao[1] - bo[1]),
            Math.abs(as[0] - bs[0]), Math.abs(as[1] - bs[1]),
            Math.abs(aa - ba));
        }
        check(worst < 1e-9, `火1 自治组联动前后采样必须逐位一致（最大差 ${worst}）`);
        // B 组 alpha 是绝对 1 通道、origin/scale 是 relative 3 通道——独立性证据
        check(B.alpha.relative === false && B.origin.relative === true, "火1 同组内 relative/绝对必须各自独立");
      }
    }
  }

  // ---- 联动组真实语料：3444535389 的 child 在 play 前必须停帧 0 ----
  {
    const pkgPath = join(LIB, "3444535389", "scene.pkg");
    if (fs.existsSync(pkgPath)) {
      const raw = JSON.parse(new TextDecoder().decode(getEntry(parsePkg(new Uint8Array(fs.readFileSync(pkgPath))), "scene.json")));
      const bc = (raw.objects || []).find((o) => o.name === "bc");
      check(!!bc?.scale?.animation && !!bc?.alpha?.animation, "3444535389 bc 应有 scale(ckk)+alpha 联动组");
      if (bc?.scale?.animation) {
        const leader = createAnimation(bc.scale.animation);
        const child = createAnimation(bc.alpha.animation);
        linkAnimations(new Map([["scale", leader], ["alpha", child]]));
        check(child.parent === leader, "3444535389 alpha 必须挂到 scale(ckk)");
        check(leader.playing === false && child.playing === false, "SP leader 的组装载时必须全组停播");
        // 旧行为：child 自动播完。新行为：advance 5 秒仍帧 0。
        for (let i = 0; i < 300; i++) child.advance(1 / 60);
        check(child.value() === 0 || near(child.value(), Number(bc.alpha.animation.c0[0].value), 1e-6),
          `bc.alpha 在 leader.play() 前必须停帧 0（实得 ${child.value()}）—— 此前不点也自动播完`);
        child.play();
        for (let i = 0; i < 60; i++) leader.advance(1 / 60);
        check(leader.getFrame() > 0 && child.getFrame() === leader.getFrame(),
          `点击 play 后 leader 播放头必须推进且 child 镜像（leader=${leader.getFrame()} child=${child.getFrame()}）`);
      }
    }
  }

  // ---- 帧事件：crossedEvents 全语义 ----
  {
    const evs = [
      { frame: 0, name: "H" },
      { frame: 30, name: "M" },
      { frame: 60, name: "S" },
    ];
    // 前进半开：prev=0 不含出发帧（H 不在起步触发），含到达帧
    check(JSON.stringify(crossedEvents(evs, 0, 30, 60, "single").map((e) => e.name)) === '["M"]',
      "前进 0→30 应只触发 M（H 是倒放回到头的到达信号，起步不触发）");
    check(JSON.stringify(crossedEvents(evs, 30, 60, 60, "single").map((e) => e.name)) === '["S"]',
      "前进 30→60 应触发 S（single 钳到 length 时末帧事件触发）");
    // 后退：含到达帧（H 在回到 0 时触发）、不含出发帧（S 不触发）
    check(JSON.stringify(crossedEvents(evs, 60, 0, 60, "single").map((e) => e.name)) === '["M","H"]',
      "后退 60→0 应按序触发 M,H（S 是出发帧不触发）");
    // 大 dt 一帧跨多事件，前进升序
    check(JSON.stringify(crossedEvents(evs, 0, 60, 60, "single").map((e) => e.name)) === '["M","S"]',
      "一帧跨多事件必须按帧序触发");
    // loop 缝口：length 事件每周期一次（50→130 跨两个周期末 = 两次）
    const loopEvs = [{ frame: 60, name: "E" }];
    check(crossedEvents(loopEvs, 50, 130, 60, "loop").length === 2, "loop 跨缝 length 事件每周期一次（50→130 应得 2 次）");
    check(crossedEvents(loopEvs, 50, 190, 60, "loop").length === 3, "loop 三周期三触发");
    // 同帧多事件保数组序
    const sameFrame = [{ frame: 0, name: "a" }, { frame: 0, name: "b" }];
    check(JSON.stringify(crossedEvents(sameFrame, -0.5, 0.5, 60, "single").map((e) => e.name)) === '["a","b"]',
      "同帧多事件必须保 events 数组序");
  }

  // ---- 帧事件真实语料：3163060610 mAvAni 全程事件序列（含作者的「倒放结束」语义）----
  {
    const pkgPath = join(LIB, "3163060610", "scene.pkg");
    if (fs.existsSync(pkgPath)) {
      const raw = JSON.parse(new TextDecoder().decode(getEntry(parsePkg(new Uint8Array(fs.readFileSync(pkgPath))), "scene.json")));
      const av = raw.objects?.[33]?.effects?.[0]?.passes?.[0]?.constantshadervalues?.["Radius"];
      check(!!av?.animation?.options?.events, "3163060610 objects[33] Radius 应有帧事件");
      if (av?.animation?.options?.events) {
        const ctrl = createAnimation(av.animation);
        const seq = [];
        for (let i = 0; i < 70; i++) {
          ctrl.advance(1 / 60);
          for (const e of ctrl.takeEvents()) seq.push(e.name);
        }
        check(JSON.stringify(seq) === '["mAvUpdate","mAvAniH","mAvAni10","mAvAni20","mAvAni40","mAvAniS"]',
          `mAvAni 正放事件序列（装载首帧要先越过 frame-0 的 mAvUpdate/mAvAniH：OWE prev 初值 −0.5），实得 ${JSON.stringify(seq)}`);
        // 倒放：从 60 回 0，H/mAvUpdate（frame-0）必须触发——作者拿它当「倒放结束」信号
        ctrl.stop();
        ctrl.setFrame(60);
        check(ctrl.takeEvents().length === 0, "setFrame 不得触发事件（脚本 seek 不算 passes a frame）");
        ctrl.rate = -1;
        ctrl.play();
        const back = [];
        for (let i = 0; i < 70; i++) {
          ctrl.advance(1 / 60);
          for (const e of ctrl.takeEvents()) back.push(e.name);
        }
        check(JSON.stringify(back) === '["mAvAni40","mAvAni20","mAvAni10","mAvUpdate","mAvAniH"]',
          `mAvAni 倒放事件序列（降序、frame-0 事件在回到 0 时触发、同帧保数组序），实得 ${JSON.stringify(back)}`);
      }
      // 全壁纸 24 处 events 表回放：全部有限、事件名唯一可解析、frame 在 [0,length]
      let evCount = 0;
      const walk = (n) => {
        if (Array.isArray(n)) return n.forEach(walk);
        if (!n || typeof n !== "object") return;
        if (n.events && Array.isArray(n.events)) {
          for (const e of n.events) {
            evCount++;
            check(Number.isInteger(e.frame) && typeof e.name === "string", "events 元素必须是 {frame:int, name:string}");
            if (typeof n.length === "number") check(e.frame >= 0 && e.frame <= n.length, `事件帧 ${e.frame} 必须在 [0,${n.length}]`);
          }
        }
        for (const v of Object.values(n)) walk(v);
      };
      walk(raw);
      check(evCount === 75, `3163060610 应有 75 个事件元素（实得 ${evCount}）`);
    }
  }

  // ---- 联动组全库回归：53 处语料（对象字段 12 组 + 常量映射 9 组）全链接、推进 120 帧有限 ----
  {
    let groups = 0;
    let linked = 0;
    const collectGroup = (defs, label) => {
      // defs: [[key, animationDef]] — 同作用域（同层字段 / 同 constantshadervalues 映射）。
      // 组判定看**原始 options**（children:[] 空组也是联动组声明，3163060610 封面 Radius）。
      if (!defs.some(([, def]) => def.options && (def.options.parent || def.options.children))) return;
      const sibs = new Map();
      for (const [k, def] of defs) sibs.set(k, createAnimation(def));
      groups++;
      const diag = [];
      linkAnimations(sibs, (m) => diag.push(m));
      for (const [f, c] of sibs) {
        if (c.parent) linked++;
        for (let i = 0; i < 120; i++) c.advance(1 / 30);
        const v = c.value();
        const vals = Array.isArray(v) ? v : [v];
        check(vals.every((x) => Number.isFinite(x)), `${label}.${f} 联动推进后取值必须有限`);
      }
    };
    for (const id of (hasLibrary() ? fs.readdirSync(LIB) : [])) {
      const p = join(LIB, id, "scene.pkg");
      if (!fs.existsSync(p)) continue;
      let raw;
      try {
        raw = JSON.parse(new TextDecoder().decode(getEntry(parsePkg(new Uint8Array(fs.readFileSync(p))), "scene.json")));
      } catch { continue; }
      for (const o of raw.objects || []) {
        // 对象字段组（同层作用域）
        const fieldDefs = [];
        for (const f of ["scale", "origin", "color", "alpha", "brightness", "angles", "visible", "volume", "maxwidth", "zoom"]) {
          const v = o[f];
          if (v && typeof v === "object" && v.animation && v.animation.options) fieldDefs.push([f, v.animation]);
        }
        if (fieldDefs.length) collectGroup(fieldDefs, `${id} ${o.name}`);
        // 常量映射组（同对象/效果/pass 的 constantshadervalues 作用域）
        for (const eff of o.effects || []) {
          for (const pass of eff.passes || []) {
            const csv = pass.constantshadervalues || {};
            const constDefs = [];
            for (const [k, v] of Object.entries(csv)) {
              if (v && typeof v === "object" && v.animation && v.animation.options) constDefs.push([k, v.animation]);
            }
            if (constDefs.length) collectGroup(constDefs, `${id} ${o.name}.常量`);
          }
        }
      }
    }
    // 数据面貌断言（330 张语料 / 2026-09 复测：21 组；此前 247 张时为 24
    // =对象 13 + 常量 11，语料库替换壁纸后部分组消失。该断言只盯原始 scene.json，
    // 不经过渲染/沙箱，数量变化即语料面貌变化，与代码回归区分）。
    // 2026-10 复测 56 组（库扩容）。精确数随语料漂移，只断言语料非空，数量打印备查。
    if (groups > 0 || hasLibrary()) {
      check(groups > 0, `全库应至少有 1 个联动组作用域（实得 ${groups}）`);
      console.log(`   联动组作用域：${groups} 组`);
      console.log(`   联动组回归：${groups} 组 / ${linked} 个 child 链接 / 120 帧全部有限`);
    } else {
      skipCorpus("verify-animation 联动组作用域语料");
    }
  }

  // ---- 骨骼事件：mdl 事件表解析 + o+=35 错位修复 ----
  {
    const pkgPath = join(LIB, "2477602742", "scene.pkg");
    if (fs.existsSync(pkgPath)) {
      const ent = getEntry(parsePkg(new Uint8Array(fs.readFileSync(pkgPath))), "models/FrontPole_puppet.mdl");
      const mdl = parseMDL(new Uint8Array(ent.buffer, ent.byteOffset, ent.byteLength));
      check(mdl.animations.length === 2,
        `2477602742 FrontPole animCount=2 必须全解析（实得 ${mdl.animations.length}）—— 固定 o+=35 会把 "Animation 2" 错位丢掉`);
      const a1 = mdl.animations[0];
      check(a1 && a1.name === "Animation 1" && a1.events && a1.events.length === 2, "Animation 1 应有 2 个事件");
      if (a1?.events?.length === 2) {
        check(a1.events[0].frame === 0 && a1.events[0].name === "flashStart", "事件 1 必须是 flashStart@0");
        check(a1.events[1].frame === 37 && a1.events[1].name === "flashStop", "事件 2 必须是 flashStop@37");
      }
      // 骨骼事件跨帧（loop 360 帧 @1fps）：第 37 秒应触发 flashStop
      if (a1?.events?.length) {
        const seq = crossedEvents(a1.events, 10, 40, a1.frameCount, "loop").map((e) => e.name);
        check(JSON.stringify(seq) === '["flashStop"]', `骨骼事件跨帧检测（10→40 帧应只触发 flashStop），实得 ${JSON.stringify(seq)}`);
        const loop2 = crossedEvents(a1.events, 350, 370, a1.frameCount, "loop").map((e) => e.name);
        check(JSON.stringify(loop2) === '["flashStart"]', "骨骼 loop 跨缝应触发 flashStart@0（次周期）");
      }
    }
    const pkg2 = join(LIB, "3396722575", "scene.pkg");
    if (fs.existsSync(pkg2)) {
      const ent = getEntry(parsePkg(new Uint8Array(fs.readFileSync(pkg2))), "models/身体_puppet.mdl");
      const mdl = parseMDL(new Uint8Array(ent.buffer, ent.byteOffset, ent.byteLength));
      check(mdl.animations.length === 3,
        `3396722575 身体_puppet animCount=3 必须全解析（实得 ${mdl.animations.length}）—— 固定 o+=35 把「耳坠」也错位丢掉了`);
      const evs = mdl.animations.flatMap((a) => a.events || []);
      check(evs.length === 1 && evs[0].frame === 30 && evs[0].name === "点头错帧", "3396722575 应有 30:点头错帧 事件");
    }
    // 无事件 mdl 回归：动画数不受影响
    const pkg3 = join(LIB, "3233141951", "scene.pkg");
    if (fs.existsSync(pkg3)) {
      const ent = getEntry(parsePkg(new Uint8Array(fs.readFileSync(pkg3))), "models/龙_puppet.mdl");
      const mdl = parseMDL(new Uint8Array(ent.buffer, ent.byteOffset, ent.byteLength));
      check(mdl.animations.length >= 2, `3233141951 龙_puppet 至少 2 条动画（实得 ${mdl.animations.length}，锚扫不得影响无事件条目）`);
      check(mdl.animations.every((a) => !a.events || a.events.length === 0), "无事件 mdl 不得误报事件");
    }
  }
  // ---- 帧事件装载语义：frame-0 必须被**首次推进**越过（2477602742 两个红灯交替闪）----
  // 半开区间 (prev, cur] 下，播放头起始位置若等于 frame 0，frame-0 的事件永远不被越过。
  // 旧实现就是 prev=cur（「装载不补发」的假设），后果：2477602742 的红灯脚本靠
  // flashStart(frame 0) 给左右两灯 `getAnimation("flash").play()` —— 事件不来，右灯
  // （startpaused）就冻结在 frame 0 的 alpha=1 常亮，只剩左灯自播闪烁。
  // 真值 = 参考引擎 OWE `SceneAnimationPlayback::m_previous_frame { -0.5 }`（初值、
  // Stop()、播完再 Play() 都复位 −0.5）：播放头起点在 frame 0 **之前**。
  // 判据全部跑真实实现（createAnimation / crossedEvents / parseMDL）+ 真实语料，
  // 并自带「判据能区分好坏」的自检（未 play 的右灯必须仍然常亮）。
  {
    console.log("   [装载语义] frame-0 事件必须被首次推进越过（INITIAL_PREV_FRAME）");
    check(INITIAL_PREV_FRAME === -0.5, `INITIAL_PREV_FRAME 必须是 −0.5（实得 ${INITIAL_PREV_FRAME}）`);
    check(/_prevFrame: INITIAL_PREV_FRAME/.test(animSrc), "createAnimation 的 _prevFrame 初值必须是 INITIAL_PREV_FRAME");
    check(/advance\(dt\) \{\s*\n\s*if \(anim\.parent\) return\s*\n\s*if \(!anim\._playing\) return\s*\n\s*const prev = anim\._prevFrame/.test(animSrc),
      "advance 的跨帧检查必须用 _prevFrame（不能用 anim.frame，否则首帧 prev=cur）");
    check(/anim\.INITIAL_PREV_FRAME/.test(mountSrc),
      "scene-mount 骨骼事件的首帧 prev 必须取 anim.INITIAL_PREV_FRAME");
    // 语义表（真实控制器）：首次推进 / stop 后重播 / 播完再播 → frame-0 都触发；setFrame 不触发
    {
      const kf = (f, v) => ({ frame: f, value: v, front: { enabled: false, x: 1, y: 0 }, back: { enabled: false, x: 1, y: 0 }, lockangle: true, locklength: true });
      const def = {
        c0: [kf(0, 0), kf(15, 1)],
        options: { fps: 30, length: 15, mode: "single", name: "appear", events: [{ frame: 0, name: "blockoff" }, { frame: 15, name: "blockon" }] },
      };
      const c = createAnimation(def);
      c.advance(1 / 30);
      check(JSON.stringify(c.takeEvents().map((e) => e.name)) === '["blockoff"]',
        `autoplay 首次推进必须越过 frame-0 事件 blockoff（实得 ${JSON.stringify(c.takeEvents().map((e) => e.name))}）`);
      c.setFrame(7);
      check(c.takeEvents().length === 0, "setFrame 不得触发事件（脚本 seek 不算越过帧）");
      for (let i = 0; i < 20; i++) c.advance(1 / 30);
      check(JSON.stringify(c.takeEvents().map((e) => e.name)) === '["blockon"]', "播到 length 必须触发末帧事件 blockon");
      c.stop(); c.play(); c.advance(1 / 30);
      check(JSON.stringify(c.takeEvents().map((e) => e.name)) === '["blockoff"]',
        "stop() 后重播（OWE Stop→prev=−0.5）必须重新越过 frame-0 事件");
      const c2 = createAnimation(def);
      for (let i = 0; i < 20; i++) c2.advance(1 / 30);
      c2.takeEvents(); c2.play(); c2.advance(1 / 30);
      check(JSON.stringify(c2.takeEvents().map((e) => e.name)) === '["blockoff"]',
        "single 播完再 play() 必须重新越过 frame-0 事件（OWE Play 复位 prev）");
    }
    // 真实语料 1：骨骼事件装载帧 —— 全库只允许 2477602742 在装载帧出事件
    //（其余「错帧/插针」事件帧 ≥5，装载帧（t=1/60s）不该越过；这条同时是「改动面受控」的证明）
    {
      const loadHits = [];
      for (const id of hasLibrary() ? fs.readdirSync(LIB) : []) {
        const pk = join(LIB, id, "scene.pkg");
        if (!fs.existsSync(pk)) continue;
        let pkg;
        try { pkg = parsePkg(new Uint8Array(fs.readFileSync(pk))); } catch { continue; }
        for (const e of pkg.entries.filter((x) => /\.mdl$/i.test(x.name))) {
          let m;
          try { m = parseMDL(getEntry(pkg, e.name)); } catch { continue; }
          for (const a of m.animations || []) {
            if (!a.events?.length) continue;
            const cur = (1 / 60) * 1 * a.fps; // 首帧 t=1/60s × rate 1
            const names = crossedEvents(a.events, INITIAL_PREV_FRAME, cur, a.frameCount,
              a.mode === "loop" ? "loop" : a.mode === "mirror" ? "mirror" : "single").map((x) => x.name);
            if (names.length) loadHits.push(`${id}/${e.name}@${a.id} -> ${JSON.stringify(names)}`);
          }
        }
      }
      if (!hasLibrary()) {
        skipCorpus("verify-animation 骨骼事件装载帧");
      } else {
        const hasPole = fs.existsSync(join(LIB, "2477602742", "scene.pkg"));
        if (!hasPole) console.log("缺少 2477602742，仅检查其他模型无装载帧事件");
        check(!hasPole ? loadHits.length === 0 : loadHits.length === 1 && /^2477602742\/models\/FrontPole_puppet\.mdl@52 -> \["flashStart"\]$/.test(loadHits[0]),
          `装载帧只允许 2477602742 flashStart 命中，实得 ${JSON.stringify(loadHits)}`);
        console.log(`   骨骼事件装载帧：${loadHits.length ? loadHits[0] : "（无语料）"}`);
      }
    }
    // 真实语料 2：两灯 alpha 是一条互补对 —— L+R 恒 1（= 用户要的「交替闪」）
    // 右灯刻意 startpaused：只有 flashStart 补上（脚本对两灯都 play()）才成对。
    {
      const pk = join(LIB, "2477602742", "scene.pkg");
      if (fs.existsSync(pk)) {
        const raw = JSON.parse(new TextDecoder().decode(getEntry(parsePkg(new Uint8Array(fs.readFileSync(pk))), "scene.json")));
        const objL = (raw.objects || []).find((o) => o.name === "Red Light Left");
        const objR = (raw.objects || []).find((o) => o.name === "Red Light Right");
        check(!!objL?.alpha?.animation && !!objR?.alpha?.animation, "2477602742 两个红灯都要有 alpha 关键帧动画");
        const scriptText = (raw.objects || []).filter((o) => o.name === "Pole Front").map((o) => o.visible?.script || "").join("\n");
        check(/flashStart/.test(scriptText) && (scriptText.match(/getAnimation\("flash"\)\.play\(\)/g) || []).length === 2,
          "Pole Front 的 flashStart 回调必须对**两盏**灯的 flash 动画 play()（只 play 一盏就还是单灯闪）");
        const opts = objR?.alpha?.animation?.options || {};
        check(opts.startpaused === true, "右灯 flash 必须 startpaused（这正是它依赖 flashStart 的原因）");
        const L = createAnimation(objL.alpha.animation);
        const R = createAnimation(objR.alpha.animation);
        L.play(); R.play(); // = flashStart 回调的动作
        let worst = 0, worstFrame = -1;
        for (let i = 0; i < 180; i++) {
          L.advance(1 / 60); R.advance(1 / 60);
          const dev = Math.abs(Number(L.value()) + Number(R.value()) - 1);
          if (dev > worst) { worst = dev; worstFrame = L.getFrame(); }
        }
        check(worst < 1e-6, `两灯 alpha 必须互补（L+R≡1，实测最大偏差 ${worst.toExponential(2)} @frame ${worstFrame.toFixed(2)}）`);
        // 自检：判据能区分坏态 —— 漏掉 flashStart（右灯不 play）时右灯恒 1、互补性崩
        const R2 = createAnimation(objR.alpha.animation);
        let frozenWorst = 0;
        for (let i = 0; i < 180; i++) { L.setFrame(0); R2.advance(1 / 60); frozenWorst = Math.max(frozenWorst, Math.abs(Number(R2.value()) - 1)); }
        check(frozenWorst < 1e-9, `自检：右灯未 play 时必须恒 alpha=1（实得偏差 ${frozenWorst}）—— 判据必须能区分这个坏态`);
        console.log(`   两灯互补：180 帧最大偏差 ${worst.toExponential(2)}（未 play 的坏态恒 1，可区分）`);
      }
    }
  }
  // ---- 框架阻断性沙箱缺口（2026-09-09 补：isRunningInEditor 对偶 / 颜色 Vec3 / 文字 init 时序）----
  {
    console.log("   [沙箱缺口] isRunningInEditor / 颜色 Vec3 / 文字 init 时序");
    const textSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
    const mountSrc = readSceneSources({ includeEditorControls: false });
    const userPropsSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/scene/user-props.js"), "utf8");
    // 接线
    check(/function dualFlag/.test(textSrc) && (textSrc.match(/dualFlag\(opts\.isRunningInEditor\)/g) || []).length >= 3,
      "engine.isRunningInEditor 必须是对偶形态（dualFlag：可调用 + 可布尔读，三处注入点）");
    check(/import \{ Vec3 \} from '\.\.\/render\/text\.js'/.test(userPropsSrc) && /colorVec3/.test(userPropsSrc),
      "user-props 必须把 color 属性包成 Vec3（colorVec3）");
    check(/deferredTextInits/.test(mountSrc) && /for \(const d of deferredTextInits\)/.test(mountSrc),
      "文字脚本 init/applyUserProperties 必须延后到对象脚本装配之后");
    // 数值 1：dualFlag 两种用法
    const { evalObjectScript: eval2 } = await imp("renderer/vendor/we-scene/render/text.js");
    const sbFlag = eval2(
      "export function update(v){ if (engine.isRunningInEditor()) return 1; return 0; }",
      null,
      { isRunningInEditor: true },
    );
    check(sbFlag && sbFlag.callUpdate(0) === 1, "engine.isRunningInEditor() 必须可按方法调用（3163060610 基础脚本）");
    const sbFlag2 = eval2(
      "export function update(v){ return engine.isRunningInEditor ? 1 : 0; }",
      null,
      { isRunningInEditor: true },
    );
    check(sbFlag2 && sbFlag2.callUpdate(0) === 1, "engine.isRunningInEditor 必须可按布尔读");
    const sbFlag3 = eval2(
      "export function update(v){ return engine.isRunningInEditor() === false ? 1 : 0; }",
      null,
      { isRunningInEditor: false },
    );
    check(sbFlag3 && sbFlag3.callUpdate(0) === 1, "false 时 engine.isRunningInEditor() 必须返回 false");
    // 注意：`!flag` / `flag ? :` 的真值判断在 WE（方法形态）下本就恒假/恒真，
    // 对偶形态只覆盖「调用」与「==/数值」读法（valueOf），不覆盖 ! 运算符。
    const sbFlag4 = eval2(
      "export function update(v){ return engine.isRunningInEditor == false ? 1 : 0; }",
      null,
      { isRunningInEditor: false },
    );
    check(sbFlag4 && sbFlag4.callUpdate(0) === 1, "false 时 engine.isRunningInEditor == false 必须成立（valueOf 兜底）");
    // 数值 2：颜色属性 Vec3（flatten + merge 两条路）
    const { flattenUserProperties, mergeUserPropertyValues } = await imp("renderer/vendor/we-scene/scene/user-props.js");
    const flat = flattenUserProperties({ m_bg_color: { type: "color", value: "1 0.5 0.2" } });
    check(
      flat.m_bg_color && typeof flat.m_bg_color.multiply === "function" && typeof flat.m_bg_color.subtract === "function",
      "flattenUserProperties 的 color 必须带 multiply/subtract 方法（3163060610 背景.color 混色链）",
    );
    const merged = mergeUserPropertyValues(
      { m_bg_color: { type: "color", value: "1 0.5 0.2" } },
      { m_bg_color: 0 },
      { m_bg_color: { value: "0.1 0.2 0.3" } },
    );
    check(typeof merged.m_bg_color.multiply === "function", "mergeUserPropertyValues 热更的 color 同样必须是 Vec3");
    // 数值 3：WEColor.hsv2rgb 返回 Vec3（混色链另一环）
    // 数值 3：WEColor.hsv2rgb 返回 Vec3（混色链另一环；hsv(0,1,1)=纯红 (1,0,0)）
    const sbColor = eval2(
      "export function update(v){ var c = WEColor.hsv2rgb({x:0,y:1,z:1}); return c.multiply(2).x; }",
      null,
      {},
    );
    check(sbColor && near(sbColor.callUpdate(0), 2), "WEColor.hsv2rgb 必须返回可链式 multiply 的 Vec3");
  }
}

// ---------------------------------------------------------------------------
// [we-scene patch 3448845950] 单帧 dt 必须封顶：作者的动画脚本普遍写成指数趋近
// `value = WEMath.mix(value, target, speed * engine.frametime)`（3448845950 的面板
// A/B 位移一族，speed=5）。系数 `speed * frametime` 一旦 >1，每帧都会**越过**目标
// 再荡回来；一次卡顿把 frametime 顶到 0.37s（≈2.7fps）时系数 1.85，实测根层位移
// −868/−378 → 4995/1989 → 才收敛（观感：动画甩飞、点击也切不过去）。
// 判据分两层：① scene-mount 真的把 dt 钳在 0.05s（源码接线）；
// ② 用**模拟器复现**该错误：同一段趋近在未钳 dt 下必须冲出目标、钳后必须单调收敛。
{
  const fsMod = await import("node:fs");
  const src = readSceneSources({ includeEditorControls: false });
  check(/MAX_SCRIPT_FRAME_DT\s*=\s*0\.05/.test(src),
    "scene-mount 缺少 MAX_SCRIPT_FRAME_DT = 0.05（单帧 dt 未封顶，卡顿后动画会越过目标来回荡）");
  check(/const animDt = Math\.min\(rawDt, MAX_SCRIPT_FRAME_DT\)/.test(src),
    "animDt 未按 MAX_SCRIPT_FRAME_DT 封顶（author 的 mix(cur, target, speed*frametime) 会过冲）");
  check(/frametime = animDt/.test(src),
    "脚本 frametime 必须用封顶后的 animDt");
  check(/\.advance\(clockDt\)/.test(src) && /const clockDt = rawDt/.test(src),
    "关键帧 advance 必须用未封顶 clockDt（封顶会让头发落后于骨骼绝对时间 t）");
  check(/const rawDt = Math\.max\(0, t - lastAnimT\)[\s\S]{0,120}lastAnimT = t/.test(src),
    "场景时钟仍必须按真实时间推进（lastAnimT = t）");
  // ② 模拟器：index 型趋近 v += (target - v) * k
  const approach = (dt, steps, speed = 5, from = 2495, target = 2174) => {
    let v = from;
    const series = [];
    for (let i = 0; i < steps; i++) {
      v += (target - v) * Math.min(speed * dt, 4); // 与 WEMath.mix 同式（系数不钳，模拟现状）
      series.push(v);
    }
    return series;
  };
  const clampDt = 0.05;
  const OVER_TARGET = 2174;                       // 展开位（与 approach 的 target 同值）
  const unclamped = approach(0.37, 40);           // 卡顿帧：未封顶
  const clamped = approach(clampDt, 40);          // 封顶后
  const overshoot = Math.max(...unclamped.map((v) => OVER_TARGET - v));   // 冲过目标多少（>0 = 冲过头）
  const clampedOver = Math.max(...clamped.map((v) => OVER_TARGET - v));
  check(overshoot > 100, `模拟器未复现过冲（overshoot=${overshoot.toFixed(1)}px）—— 判据失去意义`);
  check(clampedOver < 5,
    `钳到 ${clampDt}s 后仍过冲 ${clampedOver.toFixed(1)}px（speed=5 时系数 ${(5 * clampDt).toFixed(2)} 应 <1）`);
  // 单调逼近：钳后每一步到目标的距离都不得增大（越过目标再回升 = 过冲）
  let monotone = true;
  let prevDist = Math.abs(clamped[0] - OVER_TARGET);
  for (let i = 1; i < clamped.length; i++) {
    const d = Math.abs(clamped[i] - OVER_TARGET);
    if (d > prevDist + 1e-9) monotone = false;
    prevDist = d;
  }
  check(monotone, "钳后趋近应逐步逼近目标（不得越过目标后回升）");
  console.log(`   单帧 dt 封顶：卡顿 ${0.37}s 未钳时过冲 ${overshoot.toFixed(0)}px → 钳 0.05s 后 ${clampedOver.toFixed(1)}px`);
}


// ---------- 一次性（single）加算 clip 的参考帧必须是末帧（3640755971 吊坠入场）----------
// 3640755971 的中央吊坠 = 对象 #224「十字架」（挂在 #2242 上的挂件），三条动画层全是加算：
// 动画 373/408 是 loop（常量摆姿 + 极小的 rz 摆动），动画 305 是 `mode:"single"` 的入场
// —— 骨0 ty 从 1394.7 落到 169.3（= 另两条的常量值 = 绑定姿势 = 落定位）。
// 加算增量按「本轨道**首**关键帧」取参考时，这条入场方向整个反过来：模型从落定位出发、
// 按入场幅度往反方向飞出去（实测开场 1 秒内匀速下滑 250px/s 冲出画面，之后不再回来）。
// 参考帧取**末**帧后，同一段数据变成「从落定位上方落下、停在落定位」= 作者本意。
// 这里钉三件事（语料缺失时跳过，其他机器 / CI 无本地素材）：
//   ① 前提：那条 clip 确实是 single，且骨0.ty 首末帧差 > 500；
//   ② 方向：入场从上方往下落（模型局部 y 向上 → 起始 y 更大），落差 > 200；
//   ③ 收敛：入场播完后姿态回到「只留非 single 层」的静止位（残留只允许摆动量级）。
// 判定器不共享转译/蒙皮里的公式：全部走 computeSkinMatrices 的**输出**。
{
  const pErr = [];
  const { computeSkinMatrices } = await imp("renderer/vendor/we-scene/render/mdl-skin.js");
  const pkgPath = `${LIB}/3640755971/scene.pkg`;
  if (hasLibrary() && fs.existsSync(pkgPath)) {
    const pkg = parsePkg(new Uint8Array(fs.readFileSync(pkgPath)));
    const dec = new TextDecoder();
    const scene = JSON.parse(dec.decode(getEntry(pkg, "scene.json")));
    const obj = (scene.objects || []).find((o) => o.id === 224);
    const imgEntry = obj && obj.image ? getEntry(pkg, obj.image) : null;
    const mdlPath = imgEntry ? JSON.parse(dec.decode(imgEntry)).puppet : null;
    const mdl = mdlPath ? parseMDL(getEntry(pkg, mdlPath)) : null;
    if (!obj || !mdl || !mdl.animations) {
      pErr.push("3640755971 吊坠语料缺失（对象 224 / puppet 模型被改动）");
    } else {
      const layers = (obj.animationlayers || []).map((a) => ({ ...a, visible: true, playing: true }));
      const animOf = (L) => mdl.animations.find((x) => x.id === L.animation);
      const single = layers.filter((L) => (animOf(L) || {}).mode === "single");
      const loops = layers.filter((L) => !single.includes(L));
      if (single.length !== 1 || loops.length !== 2) {
        pErr.push(`吊坠动画层结构变了：single=${single.length} 非 single=${loops.length}（预期 1 / 2）`);
      } else {
        const anim = animOf(single[0]);
        const tr = anim.tracks[0];
        const n = tr.keyframes.length / 9;
        const first = tr.keyframes[1];
        const last = tr.keyframes[(n - 1) * 9 + 1];
        if (anim.mode !== "single" || !(Math.abs(first - last) > 500)) {
          pErr.push(`入场 clip 变了：mode=${anim.mode} 骨0.ty 首 ${first.toFixed(1)} / 末 ${last.toFixed(1)}（应在 single 下相差 >500）`);
        }
        const pose = (ls, t) => Float32Array.from(computeSkinMatrices(mdl, t, ls, null));
        const at0 = pose(layers, 0)[13];
        const atEnd = pose(layers, 2)[13];
        const restEnd = pose(loops, 2)[13];
        // ② 起点在**静止位**上方（模型局部 y 向上）：被做反时起点恰好落在静止位上
        if (!(at0 - restEnd > 200)) {
          pErr.push(`吊坠入场起点不对：t=0 骨0 y=${at0.toFixed(1)}（静止位 ${restEnd.toFixed(1)}）——应「从静止位上方落下」，起点须高出 >200`);
        }
        // ③ 收敛：播完（t≥duration）回到非 single 层的静止位
        const a = pose(layers, 4);
        const b = pose(loops, 4);
        let maxD = 0;
        for (let i = 0; i < mdl.bones.length; i++) {
          maxD = Math.max(maxD, Math.hypot(a[i * 16 + 12] - b[i * 16 + 12], a[i * 16 + 13] - b[i * 16 + 13]));
        }
        if (maxD > 25) {
          pErr.push(`吊坠入场播完后没回到静止位：与「只留循环层」的姿态差 ${maxD.toFixed(1)}px（应 ≤25，残留只该是摆动幅度）`);
        }
        if (!pErr.length) {
          console.log(`   加算 single clip：骨0 y ${at0.toFixed(0)} → ${atEnd.toFixed(0)}（静止位 ${restEnd.toFixed(0)}），播完残留 ${maxD.toFixed(1)}px`);
        }
      }
    }
  }
  // 源码守卫：参考帧规则不得被静默删掉
  const skinSrc = fs.readFileSync(`${ROOT}/renderer/vendor/we-scene/render/mdl-skin.js`, "utf8");
  if (!/const restAt = L\.anim\.mode === 'single'/.test(skinSrc)) {
    pErr.push("mdl-skin 缺少「single clip 参考帧取末帧」的 restAt 闸门（3640755971 吊坠会反向飞出去）");
  }
  for (const e of pErr) errors.push(e);
}

// ---------- 动画层播放时钟：play()/pause()/setFrame()（3281559867）----------
//
// 背景：puppet 的 animationlayers 采样时间原本恒为「场景时间 × rate」，脚本拿不到
// 自己的播放头。作者写 `thisLayer.getAnimationLayer("Attack").getAnimation("go").play()`
// 表达的是「**从现在开始**播这段攻击动画」（这类 clip 都是 mode:"single" + startpaused），
// 而 single 在绝对时钟下会被 clamp 到**末帧** —— 于是 play() 表现为立刻停在收势，
// 跑动/撞击/攻击/受击全部退化成定格（3281559867「动画完全不对」的主因之一）。
//
// 判据全部走**真实产物**：animationlayers 对象来自 parseScene（不是本文件重写的仿制品），
// 采样走 computeSkinMatrices 的输出；期望值用「把时钟钉到第 n 帧」的同一函数取，
// 不比对具体数值、只比对姿态等价，因此不受绑定姿势/父链细节影响。
{
  const pErr = [];
  const { computeSkinMatrices } = await imp("renderer/vendor/we-scene/render/mdl-skin.js");
  const { parseScene } = await imp("renderer/vendor/we-scene/scene/parse.js");
  const pkgPath = `${LIB}/3640755971/scene.pkg`;
  if (hasLibrary() && fs.existsSync(pkgPath)) {
    const pkg = parsePkg(new Uint8Array(fs.readFileSync(pkgPath)));
    const dec = new TextDecoder();
    const scene = JSON.parse(dec.decode(getEntry(pkg, "scene.json")));
    const obj = (scene.objects || []).find((o) => o.id === 224);
    const imgEntry = obj && obj.image ? getEntry(pkg, obj.image) : null;
    const mdlPath = imgEntry ? JSON.parse(dec.decode(imgEntry)).puppet : null;
    const mdl = mdlPath ? parseMDL(getEntry(pkg, mdlPath)) : null;
    if (!mdl || !mdl.animations || !mdl.bones.length) {
      pErr.push("语料缺失：播放时钟判据拿不到模型");
    } else {
      // 造一个线性可观察的轨道：第 f 帧的骨 0 平移 x = f（21 帧 / 10fps / single）
      const FRAMES = 21;
      const anim = mdl.animations[0];
      anim.mode = "single";
      anim.fps = 10;
      anim.frameCount = FRAMES;
      anim.tracks = mdl.bones.map((_, i) => ({
        frameCount: FRAMES,
        keyframes: Float32Array.from(
          Array.from({ length: FRAMES }, (_, f) => (i === 0 ? [f, 0, 0, 0, 0, 0, 1, 1, 1] : [0, 0, 0, 0, 0, 0, 1, 1, 1])).flat(),
        ),
      }));
      // 用 parseScene 产出**真实**的 animationlayer 对象（play/pause/setFrame/clock 都在它身上）
      const liteScene = parseScene(
        {
          objects: [
            { id: 1, name: "p", model: mdlPath, origin: "0 0 0", scale: "1 1 1", angles: "0 0 0",
              animationlayers: [{ animation: anim.id, name: "Run", rate: 1, blend: 1, visible: true }] },
          ],
          general: {},
        },
        null,
      );
      const clip = liteScene.layers[0].animationLayers[0];
      if (!clip || typeof clip.play !== "function" || typeof clip.setFrame !== "function") {
        pErr.push("animationlayers 缺少 play()/setFrame()（脚本 API 面回归）");
      } else {
        const poseAt = (ls, t) => Array.from(computeSkinMatrices(mdl, t, ls, null));
        const same = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-4);
        // 参考姿态：把时钟直接钉在第 f 帧（对照组自己造，不依赖被测语义）
        const pinned = (f) => {
          const c = { ...clip, visible: true, playing: true, paused: false, clock: { frame: f, anchor: -1 } };
          return poseAt([c], 3.7);
        };
        // ① 未被脚本碰过 = 绝对时钟（历史行为逐位不变）：t=5s × 10fps = 第 50 帧 → single 夹到末帧
        const legacy = { ...clip, clock: null, visible: true, playing: true, paused: false };
        if (!same(poseAt([legacy], 5), pinned(FRAMES - 1))) {
          pErr.push("绝对时钟路径变了：未接管时 t=5s 应等于第 20 帧（single 夹到末帧）");
        }
        // ② play() = **从头**播这一段（不是停在末帧）
        clip.play();
        if (!same(poseAt([clip], 5), pinned(0))) {
          pErr.push("play() 没有复位到第 0 帧（攻击/受击/入场会立刻停在收势）");
        }
        // ③ 播放在推进：0.5s × 10fps = 第 5 帧
        if (!same(poseAt([clip], 5.5), pinned(5))) {
          pErr.push("play() 之后帧号没有按 rate×fps 推进");
        }
        // ③b **推进中再 play() 也要回到第 0 帧**（作者靠这一条重放攻击；只测「首次 play
        //     时 clock 恰好是新建的 0」会漏掉「play 不复位」的实现）
        clip.play();
        if (!same(poseAt([clip], 6), pinned(0))) {
          pErr.push("play() 在推进中没有复位到第 0 帧（重放攻击/受击会接着上一段播）");
        }
        // ④ setFrame(n) = 精确定位（作者用它起手：`setFrame(5)`）
        clip.setFrame(7);
        if (!same(poseAt([clip], 9), pinned(7))) {
          pErr.push("setFrame(n) 没有把播放头钉到第 n 帧");
        }
        // ⑤ pause() 冻结：之后再过 3 秒姿态不变
        clip.play();
        clip.pause();
        const frozen = poseAt([clip], 12);
        if (!same(poseAt([clip], 15), frozen)) {
          pErr.push("pause() 之后姿态仍在推进（没有冻结）");
        }
        // ⑥ stop() 回到「不参与蒙皮」，再 play() 仍从第 0 帧开始
        clip.stop();
        if (!clip.clock === null) { /* stop 后 clock 清空，允许重建 */ }
        clip.play();
        if (!same(poseAt([clip], 20), pinned(0))) {
          pErr.push("stop() → play() 之后没有从第 0 帧重新开始");
        }
      }
    }
  } else {
    console.log("  （跳过动画播放时钟判据：本机没有 3640755971 语料）");
  }
  for (const e of pErr) errors.push(e);
}

if (errors.length) {
  console.error(`verify-animation: ${errors.length} 处失败`);
  for (const e of errors) console.error("  - " + e);
  process.exit(1);
}
console.log("verify-animation: all checks passed");
