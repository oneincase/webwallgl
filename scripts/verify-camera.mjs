/**
 * verify-camera.mjs —— 相机级动画的离线校验
 *
 * 覆盖三个 WE 相机特性（本仓库新实现，见 render/math.js / renderer.js）：
 *   1. camerafade  开场幕布。scene.json 只有 `camerafade` 开关、**无时长参数**。
 *      官方语义是「相机切换路径时的淡入」**不是挂载开场淡入** —— 幕布默认不播，
 *      仅宿主显式 fade:true 才接线（时长取 1.0s，可由 opts.fadeDuration 覆盖）。
 *   2. camerashake 相机抖动。三个参数齐全（amplitude / roughness / speed），
 *      无需猜测；但「amp → 像素」的比例（±2% 视宽）是观感近似、无数据出处。
 *   3. 透视相机。有 fov、无 orthogonalprojection 才走 lookAt + perspective
 *      （全库目前仅 3509243656）。2D 场景即使写了 fov 也必须仍走像素正交。
 *      天空盒必须包住相机（锁到 eye），作者盒在原点时相机常在盒外。
 *
 * 判据都不看渲染结果，只验**纯函数行为**与**库内数据分布**：
 *   - 淡入曲线必须单调、首帧全遮、到时归零（否则会出现「开场闪一下」或永久蒙层）；
 *   - 抖动必须逐帧连续（用 Math.random() 会抽帧，这是实现时最容易踩的坑）；
 *   - 库里 camerafade / camerashake 的开启数与参数范围没有跑偏。
 *
 * 退出码非 0 表示发现问题。
 */
import fs from "node:fs";
import { join } from "node:path";

import { LIB, ROOT, imp, createChecker, dec } from "./lib/verify-kit.mjs";
const { parsePkg, getEntry } = await imp("renderer/vendor/we-scene/pkg/container.js");
const { buildCamera } = await imp("renderer/vendor/we-scene/render/math.js");

const { check, errors } = createChecker();
const num = (v, d) => {
  const r = v !== null && typeof v === "object" ? v.value : v;
  if (r === true) return 1;
  if (r === false) return 0;
  return typeof r === "number" && Number.isFinite(r) ? r : d;
};

// ---------- 1. 淡入曲线（与 renderer.js 的实现逐字一致） ----------
{
  const dur = 1.0;
  const cover = (t) => {
    const k = Math.max(0, Math.min(1, t / dur));
    return 1 - k * k * (3 - 2 * k);
  };
  check(Math.abs(cover(0) - 1) < 1e-9, `淡入首帧必须全遮，实测 cover(0)=${cover(0)}`);
  check(Math.abs(cover(dur)) < 1e-9, `淡入到时必须归零，实测 cover(${dur})=${cover(dur)}`);
  check(Math.abs(cover(dur * 2)) < 1e-9, "超过时长后 cover 必须仍为 0（不能出现负值/回弹）");
  // 单调不增：任何回弹都会表现为「开场闪一下」
  let prev = Infinity;
  let mono = true;
  for (let i = 0; i <= 100; i++) {
    const c = cover((i / 100) * dur);
    if (c > prev + 1e-9) mono = false;
    prev = c;
  }
  check(mono, "淡入 cover 必须单调不增（否则开场会闪一下）");
  // 中点应接近 0.5：偏太多说明曲线被写错（例如漏了 smoothstep 或写成线性平方）
  check(Math.abs(cover(dur / 2) - 0.5) < 1e-6, `淡入中点应为 0.5，实测 ${cover(dur / 2)}`);
}

// ---------- 2. 抖动连续性 + 运动模型（对齐 linux-wallpaperengine 开源实现） ----------
{
  // 与 renderer.js 的 cameraShakeOffset 逐字一致（节拍模型，2026-09-27 重写）。
  // 模型来源：AzPepoze/linux-wallpaperengine src/wallpaper/2d/camera/parallax.cpp
  // camera_shake_update —— 8 方向表 + 基准系数 {0.8,1.0,0.45,0.6}，
  // 每 (π/2)/(2·speed) 秒一拍（奇数拍停中心），拍内 smoothstep 缓动 + 正弦旁弯。
  const DIRS = [[-1, 1], [1, -1], [-1, 1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, -1]];
  const BASE = [0.8, 1.0, 0.45, 0.6, 0.8, 1.0, 0.45, 0.6];
  const ROUGH = [6.0, 8.0, 1.0, 1.0, 6.0, 8.0, 1.0, 1.0];
  const shake = (amp, rough, speed, time) => {
    if (amp === 0) return { x: 0, y: 0 };
    const growSq = Math.max(0, rough - 1) ** 2;
    const beatPos = Math.max(0, time * speed * 2) / (Math.PI * 0.5);
    const beat = Math.floor(beatPos);
    const local = beatPos - beat;
    const sample = (i) => {
      if (i & 1) return [0, 0];
      const d = (i >> 1) % 8;
      const f = BASE[d] * (1 + (ROUGH[d] - 1) * growSq);
      return [DIRS[d][0] * f, DIRS[d][1] * f];
    };
    const [ax, ay] = sample(beat);
    const [bx, by] = sample(beat + 1);
    const dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy) || 1;
    const amount = local * local * (3 - 2 * local);
    const bend = Math.sin(local * Math.PI) * (0.09 + growSq * 0.04) * len;
    const scale = amp; // 与实现的 min(viewW,viewH)·0.01 分离：这里验证形状，幅度单测
    return {
      x: (ax * (1 - amount) + bx * amount + (-dy / len) * bend) * scale,
      y: (ay * (1 - amount) + by * amount + (dx / len) * bend) * scale,
    };
  };
  // 覆盖库里实际出现的三组参数（含 roughness 两端）
  for (const [amp, rough, speed] of [[0.35, 0, 1], [0.5, 1, 0.81], [0.2, 0, 0.9]]) {
    let px = null, py = null, maxJump = 0, maxAbs = 0;
    for (let i = 0; i <= 600; i++) {
      const s = shake(amp, rough, speed, i / 60);
      if (px !== null) maxJump = Math.max(maxJump, Math.abs(s.x - px), Math.abs(s.y - py));
      px = s.x; py = s.y;
      maxAbs = Math.max(maxAbs, Math.abs(s.x), Math.abs(s.y));
    }
    const tag = `amp=${amp} rough=${rough} speed=${speed}`;
    // 60fps 下相邻帧跳变超过振幅的 1/4 就是可见的抽帧感
    check(maxJump < amp * 0.25, `抖动不连续（${tag}）：相邻帧最大跳变 ${maxJump.toFixed(4)} ≥ amp/4`);
    // 幅度上界：方向系数 ≤1，插值不超出两端，旁弯 ≤0.09·len ≤ ~0.13 → |v| ≤ amp·1.05
    check(maxAbs <= amp * 1.05 + 1e-9, `抖动幅度越界（${tag}）：${maxAbs.toFixed(4)} > amp·1.05`);
    // 必须真的在动
    check(maxAbs > amp * 0.2, `抖动幅度过小（${tag}）：${maxAbs.toFixed(4)}，可能被写死成 0`);
  }
  // amp=0 必须完全静止（renderer.js 里提前 return null）
  const z = shake(0, 0, 1, 3.7);
  check(z.x === 0 && z.y === 0, "amp=0 时抖动必须恒为 0");

  // ---------- 2a-1. roughness 语义：[0,2]，≤1 全是基准档，>1 才放大 ----------
  {
    // ≤1 的任何取值输出完全一致（growSq=0 不进公式）—— 3463520581 roughness=1.0
    // 在旧实现里被当成「100% 高频」是语义反转，这里钉死新语义。
    for (const t of [0.3, 1.2, 2.7, 5.5]) {
      const a = shake(0.5, 0, 1, t), b = shake(0.5, 0.5, 1, t), c = shake(0.5, 1, 1, t);
      check(a.x === b.x && a.y === b.y && b.x === c.x && b.y === c.y,
        `roughness ≤1 必须同为基准档：rough=0/0.5/1 在 t=${t} 输出不一致`);
    }
    // >1 放大：rough=2（growSq=1）时方向系数 0.8→4.8，幅度至少翻 2.5 倍
    let m1 = 0, m2 = 0;
    for (let i = 0; i <= 600; i++) {
      m1 = Math.max(m1, Math.abs(shake(0.5, 1, 1, i / 60).x));
      m2 = Math.max(m2, Math.abs(shake(0.5, 2, 1, i / 60).x));
    }
    check(m2 > m1 * 2.5, `roughness>1 应放大抖动：rough=1 峰值 ${m1.toFixed(3)} vs rough=2 峰值 ${m2.toFixed(3)}（应 >2.5×）`);
  }

  // ---------- 2a-2. 幅度标定：amp=1 → ±1% 短边（min(viewW,viewH)·0.01） ----------
  {
    const scaleOf = (viewW, viewH) => Math.min(viewW, viewH) * 0.01;
    // 语料最猛的一组（3789602510 amp=0.5）在 4K 下不得超过 12px、1080p 不得超过 6px
    const p4k = 0.5 * 1.05 * scaleOf(3840, 2160);   // ≈ 11.3px（含旁弯余量）
    const p1080 = 0.5 * 1.05 * scaleOf(1920, 1080); // ≈ 5.7px
    check(p4k <= 12, `camerashake 4K 幅度超标：amp=0.5 → ±${p4k.toFixed(2)}px（应 ≤12，即轻微可感）`);
    check(p1080 <= 6, `camerashake 1080p 幅度超标：amp=0.5 → ±${p1080.toFixed(2)}px（应 ≤6）`);
    // 节拍节奏必须慢：speed=1 时每拍 ~0.785s，x 轴每拍最多一次过零 → 10s ≤ 30 次
    for (const [axis, key] of [["x", "x"], ["y", "y"]]) {
      let prev = null, zc = 0;
      for (let i = 0; i <= 600; i++) {
        const v = shake(1, 1, 1, i / 60)[key];
        if (prev !== null && Math.sign(v) !== Math.sign(prev)) zc++;
        prev = v;
      }
      check(zc <= 30, `节拍过快：${axis} 轴 10s 过零 ${zc} 次（>30 说明不是慢节拍模型）`);
    }
    // 源码守卫：节拍表 + 新幅度比例必须在场，旧正弦标定不得残留
    const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/renderer.js"), "utf8");
    const fnSrc = src.slice(src.indexOf("function cameraShakeOffset"), src.indexOf("function cameraShakeOffset") + 2000);
    check(/SHAKE_DIRS/.test(fnSrc), "cameraShakeOffset 必须是 8 方向节拍模型（SHAKE_DIRS 表）");
    check(/Math\.min\(viewW, viewH\) \* 0\.01/.test(fnSrc), "幅度必须是 amp·min(viewW,viewH)·0.01（±1% 短边）");
    check(/Math\.min\(2, numProp2\(general\.camerashakeroughness/.test(fnSrc), "roughness 必须按 [0,2] 夹取（≤1 基准档）");
    check(!/5\.65|3\.55/.test(fnSrc), "不得残留旧正弦乘积标定（5.65/3.55）");
    const appBlock = src.slice(src.indexOf("camerashake：相机整体抖动"));
    check(!/cam\.viewW \* 0\.0\d/.test(appBlock), "调用点不得残留按视宽百分比换算（比例已收进函数）");
  }
}

// ---------- 2b. 脚本 zoom 叠在 fit 窗口上（3151551777 火车震动 1.01）----------
{
  const scene = {
    general: { orthogonalprojection: { width: 1920, height: 1080 }, zoom: 1 },
    camera: { eye: "0 0 0", center: "0 0 -1", up: "0 1 0" },
    cameraTransforms: { zoom: 1 },
  };
  const a = buildCamera(scene, 1920, 1080, "cover");
  scene.cameraTransforms.zoom = 1.01;
  const b = buildCamera(scene, 1920, 1080, "cover");
  check(Math.abs(a.viewW - 1920) < 1e-6, `zoom=1 时 viewW 应为 1920，实得 ${a.viewW}`);
  check(b.viewW < a.viewW, `zoom=1.01 应缩小视口，${b.viewW} ≮ ${a.viewW}`);
  check(Math.abs(b.viewW - 1920 / 1.01) < 1e-4, `zoom=1.01 的 viewW 应为 ${1920 / 1.01}，实得 ${b.viewW}`);
  scene.cameraTransforms.zoom = 1;
  const c = buildCamera(scene, 1920, 1080, "cover");
  check(Math.abs(c.viewW - a.viewW) < 1e-9, "zoom 回到 1 后视口应复原（不得改 cover 本身）");
}

// ---------- 2c. 透视相机（3509243656 三体：fov 有、orthogonalprojection 无）----------
{
  const { mat4Multiply, mat4TransformPoint, isPerspectiveScene } = await imp("renderer/vendor/we-scene/render/math.js");
  const threeBody = {
    general: { fov: 50, nearz: 0.01, farz: 10000, orthogonalprojection: null, zoom: 1 },
    camera: {
      center: "-1.83970 0.51670 9.15603",
      eye: "-2.05772 0.85240 10.07242",
      up: "0.00000 1.00000 0.00000",
    },
  };
  check(isPerspectiveScene(threeBody), "fov=50 且无正交投影应判定为透视场景");
  const persp = buildCamera(threeBody, 1920, 1080, "cover");
  check(persp.perspective === true, "透视场景 cam.perspective 必须为 true");
  check(persp.projection[11] === -1, "透视投影必须是 mat4Perspective（m[11]=-1），不能再走像素正交");
  // 脚本把三星写到质心相对坐标 + zOffset=-9。走透视后必须落在 NDC 内；
  // 旧实现 lookAt × 像素正交会把它们钉在 NDC x≈-1（画布左缘外）。
  const vp = mat4Multiply(persp.projection, persp.view);
  const stars = [[0, 1, -9], [-0.866, -0.5, -9], [0.866, -0.5, -9]];
  let allIn = true;
  let worst = "";
  for (const p of stars) {
    const ndc = mat4TransformPoint(vp, p[0], p[1], p[2]);
    if (ndc.some((n) => !Number.isFinite(n)) || Math.abs(ndc[0]) > 0.95 || Math.abs(ndc[1]) > 0.95) {
      allIn = false;
      worst = `${p} → [${ndc.map((n) => n.toFixed(3)).join(", ")}]`;
    }
  }
  check(allIn, `三体默认三星经透视相机后必须落在画面内${worst ? "（" + worst + "）" : ""}`);
  const clock = mat4TransformPoint(vp, 0, 0.4, 4);
  check(Math.abs(clock[0]) < 0.95 && Math.abs(clock[1]) < 0.95, `时钟 (0,0.4,4) 应在画面内，NDC=[${clock.map((n) => n.toFixed(3)).join(", ")}]`);

  const twoD = {
    general: { orthogonalprojection: { width: 1920, height: 1080 }, zoom: 1, fov: 50 },
    camera: { eye: "0 0 0", center: "0 0 -1", up: "0 1 0" },
  };
  check(!isPerspectiveScene(twoD), "带 orthogonalprojection 的 2D 场景即使写了 fov 也不得走透视");
  const ortho = buildCamera(twoD, 1920, 1080, "cover");
  check(ortho.perspective === false, "2D 场景 cam.perspective 必须为 false");
  check(Math.abs(ortho.viewW - 1920) < 1e-6, `2D cover 视口不得被透视分支改掉，viewW=${ortho.viewW}`);

  // 2c-2. 「没有正交投影」必须含**空对象**这一种。
  // 三体 scene.json 写的是 `"orthogonalprojection": null`，装配期只要有人
  // `general.orthogonalprojection ??= {}`（GIF 模板 auto ortho 那段的旧写法），
  // 空对象就是真值 → 三体退回像素正交 → 世界单位 ≈1 的星星被当 1 像素画到角落，
  // 整屏全黑（实测 mean 0.00 / max 17）。空对象必须按「无投影」处理。
  check(
    isPerspectiveScene({ general: { fov: 50, orthogonalprojection: {} }, camera: {} }),
    "orthogonalprojection 是空对象时必须仍判定为透视（装配期补空对象不准改判）",
  );
  check(
    isPerspectiveScene({ general: { fov: 50, orthogonalprojection: undefined }, camera: {} }),
    "orthogonalprojection 缺失时必须判定为透视",
  );
  // 反例：真写过键的正交投影（含 GIF 模板的 auto 标记）必须仍是 2D
  check(
    !isPerspectiveScene({ general: { fov: 50, orthogonalprojection: { auto: true } }, camera: {} }),
    "带 auto 标记的正交投影（GIF 导入模板）必须走正交，不能被 fov 抢走",
  );
  check(
    !isPerspectiveScene({ general: { fov: 50, orthogonalprojection: { width: 0, height: 0, auto: true } }, camera: {} }),
    "auto 模板即使宽高没算出来也必须留在正交路径",
  );
  // 真实语料：scene.json 原文就是 null，装配期不得把它变成对象
  {
    const sceneJsonPath = join(LIB, "3509243656", "scene.pkg");
    if (fs.existsSync(sceneJsonPath)) {
      const buf = fs.readFileSync(sceneJsonPath);
      const pkg = parsePkg(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      const g = JSON.parse(dec.decode(getEntry(pkg, "scene.json"))).general;
      check(g.orthogonalprojection === null, `三体 scene.json 的 orthogonalprojection 应为 null，实得 ${JSON.stringify(g.orthogonalprojection)}`);
      const mountSrc = fs.readFileSync(join(ROOT, "renderer/src/scene-mount.ts"), "utf8");
      check(
        !/general\.orthogonalprojection\s*=(?!=)/.test(mountSrc) && !/\?\?\s*\(\s*general\.orthogonalprojection\s*=/.test(mountSrc),
        "装配期不得往 general.orthogonalprojection 写值（写空对象会让透视场景退回正交 = 全黑）",
      );
      check(
        /const ortho = \(general\.orthogonalprojection \?\? null\)/.test(mountSrc),
        "auto ortho 那段必须只读不建：`const ortho = (general.orthogonalprojection ?? null)`",
      );
    }
  }
}

// ---------- 2c-3. 相机实体的弧度与滚转（issue #36）----------
{
  const { parseScene } = await imp("renderer/vendor/we-scene/scene/parse.js");
  const { mat4TransformPoint } = await imp("renderer/vendor/we-scene/render/math.js");
  const scene = parseScene({
    general: { fov: 50 },
    camera: { up: "0 1 0" },
    objects: [{ id: 1, camera: "default", origin: "1 2 3", angles: "-2.72591 1.15095 -3.04867" }],
  }, {});
  const rc = scene.runtimeCamera;
  const camera = () => buildCamera(scene, 1920, 1080, "cover");
  const near = (actual, expected) => expected.every((v, i) => Math.abs(actual[i] - v) < 1e-5);

  const { center, view } = camera();
  // 报障机位的参考值，分别为 R·(0,0,-1) 与 R·(0,1,0)。
  check(near(center.map((v, i) => v - rc.eye[i]), [-0.869254, 0.324558, 0.372908]),
    `相机实体必须按弧度依次绕 X/Y/Z 旋转，实测 center=[${center}]`);
  check(near([view[1], view[5], view[9]], [0.282266, 0.945109, -0.164603]),
    "相机上方向必须与朝向使用同一旋转");

  rc.angles = [0, 0, Math.PI / 2];
  check(near(mat4TransformPoint(camera().view, 0, 2, 2), [0, 1, -1]),
    "仅绕 Z 轴旋转 90° 时，相机左侧的世界坐标应变为画面上方");
  rc.up = [0, 1, 0];
  check(near(mat4TransformPoint(camera().view, 0, 2, 2), [-1, 0, -1]),
    "显式 runtimeCamera.up 优先于实体滚转");
  rc.center = [1, 2, 4];
  check(near(mat4TransformPoint(camera().view, ...rc.center), [0, 0, -1]),
    "显式 runtimeCamera.center 优先于实体朝向");
  delete rc.up;
  check(near(mat4TransformPoint(camera().view, 1, 3, 4), [0, 1, -1]),
    "显式 center 未设置 up 时继续使用顶层相机 up");

  delete rc.center;
  rc.angles = [0, 0, 0];
  scene.camera.up = "1 0 0";
  check(near(mat4TransformPoint(camera().view, 2, 2, 2), [0, 1, -1]),
    "零旋转继续看向 -Z 并保留顶层相机 up");
}

// ---------- 2c-4. 真 3D 网格的顶点 z 必须保留（否则球体被压平在相机平面上）----------
// 顶点着色器曾是 `u_mvp * vec4(local.xy, 0.0, 1.0)`：z 恒 0 是 2D puppet 的正确行为
// （网格坐标是图层局部像素，z 只是建模残留），但透视场景里的真 3D 网格会被压成
// 过相机的一张薄片 —— 天空盒（球心就在相机上）只剩一条边、星空铺不满、星芒球变成
// 小点，整屏近黑（实测 mean 0.44 / 无天空盒）。修法：加 u_keepZ，透视才传 1。
{
  const mdlSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/mdl.js"), "utf8");
  const rndSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/renderer.js"), "utf8");
  const mountSrc = fs.readFileSync(join(ROOT, "renderer/src/scene-mount.ts"), "utf8");
  check(/uniform float u_keepZ;/.test(mdlSrc), "mdl 顶点着色器必须有 u_keepZ");
  check(
    /gl_Position = u_mvp \* vec4\(local\.xy, local\.z \* u_keepZ, 1\.0\)/.test(mdlSrc) ||
      /vec4 (\w+) = vec4\(local\.xy, local\.z \* u_keepZ, 1\.0\);\s*\n\s*gl_Position = u_mvp \* \1;/.test(mdlSrc),
    "mdl 顶点着色器必须写成 local.z * u_keepZ（直接写 local.z 会把 2D puppet 的建模 z 放进深度）",
  );
  check(/gl\.uniform1f\(uni\.keepZ, opts\.keepZ \? 1 : 0\)/.test(mdlSrc), "mdl.draw 必须按 opts.keepZ 设置 u_keepZ（缺省 = 压平）");
  check(/keepZ: gl\.getUniformLocation\(prog, 'u_keepZ'\)/.test(mdlSrc), "u_keepZ 的 uniform 位置必须缓存");
  check(
    /keepZ: !!\(cam && cam\.perspective\)/.test(rndSrc),
    "renderer 给 puppet 回调的 keepZ 必须由 cam.perspective 决定（透视场景才保留 z）",
  );
  check(/keepZ: !!o\.keepZ/.test(mountSrc), "宿主必须把 o.keepZ 透传给 mdlRenderer.draw");

  // 语料事实：2D 场景里确实存在 z 很深的 puppet 网格，所以「一律保留 z」是错的
  const deepZ = [];
  if (fs.existsSync(join(LIB, "3737267090", "scene.pkg"))) {
    const { parseMDL } = await imp("renderer/vendor/we-scene/render/mdl-parse.js");
    const buf = fs.readFileSync(join(LIB, "3737267090", "scene.pkg"));
    const pkg = parsePkg(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    const e = getEntry(pkg, "models/556_puppet.mdl");
    if (e) {
      const m = parseMDL(e);
      let zmax = 0;
      for (let i = 2; i < m.positions.length; i += 3) zmax = Math.max(zmax, Math.abs(m.positions[i]));
      deepZ.push({ id: "3737267090", zmax });
    }
  }
  check(deepZ.length > 0 && deepZ[0].zmax > 10, `2D 人物网格必须仍有深 z（否则 keepZ 的闸门没有意义）实得 ${JSON.stringify(deepZ)}`);
}

// ---------- 2d. 3509243656 真 3D mdl（直接挂 model，不经 puppet json）----------
if (fs.existsSync(join(LIB, "3509243656", "scene.pkg"))) {
  const { parseMDL } = await imp("renderer/vendor/we-scene/render/mdl-parse.js");
  const { parseScene } = await imp("renderer/vendor/we-scene/scene/parse.js");
  const buf = fs.readFileSync(join(LIB, "3509243656", "scene.pkg"));
  const pkg = parsePkg(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  const raw = JSON.parse(dec.decode(getEntry(pkg, "scene.json")));
  const parsed = parseScene(raw, {});
  const modeled = parsed.layers.filter((l) => l.model);
  check(modeled.length >= 7, `parse 必须留下 model 字段，实得 ${modeled.length}`);
  check(modeled.some((l) => l.isSkybox), "天空盒层必须标 isSkybox（透视时要先画）");
  let parsedOk = 0;
  for (const l of modeled) {
    const entry = getEntry(pkg, l.model);
    if (!entry) continue;
    let m;
    try { m = parseMDL(entry); } catch { continue; }
    if (m.vertexCount > 0 && m.indexCount > 0 && m.materialPath) parsedOk++;
    if (l.name.includes("天空盒")) {
      check(m.vertexCount > 1000, `天空盒顶点数异常: ${m.vertexCount}`);
    }
    if (l.name.startsWith("Star")) {
      check(m.vertexCount === 2143, `恒星网格应为 2143 顶点，实得 ${m.vertexCount}`);
    }
  }
  check(parsedOk >= 7, `3509243656 至少 7 个 mdl 必须能解析，实得 ${parsedOk}`);

  // 2e. 天空盒必须包住相机。作者盒在原点、半边长 8，相机 z≈10 在盒外；
  // 从外面看 +Z 外壁就是「左边一块暗球面、星空画在圆里」。锁到 eye 后才铺满。
  const { layerWorldOrigin } = await imp("renderer/vendor/we-scene/render/math.js");
  const cam3d = buildCamera(raw, 1920, 1080, "cover");
  const sky = modeled.find((l) => l.isSkybox);
  check(!!sky, "必须能找到天空盒层");
  const half = [Math.abs(sky.scale[0]), Math.abs(sky.scale[1]), Math.abs(sky.scale[2])];
  const eye = cam3d.eye;
  const inside = (origin) =>
    Math.abs(eye[0] - origin[0]) < half[0] &&
    Math.abs(eye[1] - origin[1]) < half[1] &&
    Math.abs(eye[2] - origin[2]) < half[2];
  check(!inside(sky.origin), `未锚定时相机应在盒外（eye z=${eye[2].toFixed(2)} vs 半边长 ${half[2]}）`);
  const locked = layerWorldOrigin(sky, cam3d);
  check(inside(locked), `天空盒锁到 eye 后相机必须在盒内，origin=[${locked.join(", ")}]`);
  check(locked === cam3d.eye, "透视天空盒的世界原点必须就是 cam.eye");
  const dummy = { origin: [0, 0, 0], isSkybox: false };
  check(layerWorldOrigin(dummy, cam3d) === dummy.origin, "非天空盒不得改 origin（恒星/地球仍走作者坐标）");
  check(layerWorldOrigin(sky, { perspective: false, eye: [9, 9, 9] }) === sky.origin, "2D 相机不得把天空盒锁到 eye");
  // FOV 50、16:9：从盒心看出去，半边长必须盖住视锥（否则锁了相机仍铺不满）。
  const tanHalf = Math.tan((50 * Math.PI) / 180 / 2);
  const nearWall = Math.min(half[0], half[2]);
  const needY = nearWall * tanHalf;
  const needX = needY * (1920 / 1080);
  check(half[1] > needY, `天空盒 Y 半边长 ${half[1]} 必须盖住垂直半视角（需 > ${needY.toFixed(2)}）`);
  check(nearWall > needX, `天空盒 XZ 半边长 ${nearWall} 必须盖住水平半视角（需 > ${needX.toFixed(2)}）`);
}

// ---------- 3. 库内数据分布（防止实现假设与真实数据脱节） ----------
if (fs.existsSync(LIB)) {
  const ids = fs.readdirSync(LIB).filter((d) => fs.existsSync(join(LIB, d, "scene.pkg")));
  let fadeOn = 0, fadeMissing = 0, shakeOn = 0, total = 0;
  const shakeParams = [];
  const perspIds = [];
  for (const id of ids) {
    let pkg, raw;
    try {
      const buf = fs.readFileSync(join(LIB, id, "scene.pkg"));
      pkg = parsePkg(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      raw = JSON.parse(dec.decode(getEntry(pkg, "scene.json")));
    } catch { continue; }
    total++;
    const g = raw.general || {};
    if (g.camerafade === undefined) fadeMissing++;
    else if (num(g.camerafade, 0) === 1) fadeOn++;
    if (g.fov && !g.orthogonalprojection) perspIds.push(id);
    if (num(g.camerashake, 0) === 1) {
      shakeOn++;
      shakeParams.push({
        id,
        amp: num(g.camerashakeamplitude, 0),
        rough: num(g.camerashakeroughness, 0),
        speed: num(g.camerashakespeed, 1),
      });
    }
  }
  console.log(`扫描 ${total} 个场景：camerafade 开启 ${fadeOn}，缺字段 ${fadeMissing}，camerashake 开启 ${shakeOn}，透视 ${perspIds.length}（${perspIds.join(",") || "无"}）`);
  check(perspIds.includes("3509243656"), `库内应有 3509243656 透视场景，实得 [${perspIds.join(", ")}]`);
  // [we-scene patch] 这条断言读的是**原始 scene.json**（fov 有 / orthogonalprojection 无），
  // 不经过本库解析代码 —— 它只能随壁纸库内容变化而变化（用户新下载透视场景壁纸就会
  // 多一个：2026-09-24 下载 3589454154 后由 3 变 4）。真正的守卫是「库内已知的透视
  // 场景必须在列」，计数上界放宽到不会因新下载误报、又能抓住成片翻转的量级。
  check(perspIds.length <= 12, `透视场景异常增多：${perspIds.length}（判定正交投影的条件可能被写反）`);
  // camerafade 字段本身绝大多数场景为 true（WE 编辑器默认值）；若骤降说明 parse
  // 或数据读取出了问题。字段分布与是否播放无关 —— 幕布默认不播（见第 4 组守卫）。
  check(fadeOn > total * 0.8, `camerafade 开启数异常偏低：${fadeOn}/${total}（预期 >80%）`);
  // 缺字段的场景**不该**淡入（默认关），这是 renderer.js 里 boolProp(...,false) 的依据
  // 按比例而非绝对数：库会长（2026-10-06：356 场景里 8 个缺字段，约 2%）
  check(fadeMissing <= total * 0.05, `camerafade 缺字段的场景数异常：${fadeMissing}/${total}（预期 ≤5%）`);
  check(shakeOn > 0, "库内应至少有 1 个 camerashake 场景（否则抖动实现无样本可依）");
  for (const p of shakeParams) {
    check(p.amp > 0 && p.amp <= 2, `${p.id} camerashakeamplitude 越界: ${p.amp}`);
    check(p.rough >= 0 && p.rough <= 1, `${p.id} camerashakeroughness 越界: ${p.rough}`);
    check(p.speed > 0 && p.speed <= 20, `${p.id} camerashakespeed 越界: ${p.speed}`);
    console.log(`   ${p.id}  amp=${p.amp} rough=${p.rough} speed=${p.speed}`);
  }
} else {
  console.log("（跳过库内分布检查：壁纸库目录不存在）");
}

// ---------- 4. renderer.js 必须真的接了这两个特性 ----------
{
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/renderer.js"), "utf8");
  check(/camerafade/.test(src), "renderer.js 未引用 camerafade");
  check(/camerashake/.test(src), "renderer.js 未引用 camerashake");
  check(/fadeEnabled\s*\(/.test(src), "renderer.js 未调用 fadeEnabled（淡入未接线）");
  // 幕布必须**默认不播**：官方语义 camerafade = 相机切换路径时的淡入，不是挂载
  // 开场淡入 —— 旧闸门（opts.fade !== false && 场景 true 就放行）曾让 127/128 个
  // 壁纸加载完成后先黑 1s，观感 = 加载变慢。必须保持「宿主显式 fade:true 才接线」。
  check(
    /fadeEnabled = \(general\) => opts\.fade === true && boolProp\(general\.camerafade, false\)/.test(src),
    "camerafade 幕布必须默认不播（opts.fade === true 显式接线），不得退回「场景写了 true 就淡入」",
  );
  check(/cameraShakeOffset\s*\(/.test(src), "renderer.js 未调用 cameraShakeOffset（抖动未接线）");
  // 抖动必须右乘 viewProj（左乘会落到 NDC 空间，画面跑飞）
  check(
    /viewProj\s*=\s*mat4Multiply\(viewProj,\s*(mat4Translate\(mat4Identity\(\),\s*px,\s*py,\s*0\)|shakeM)\)/.test(src),
    "抖动必须写成 mat4Multiply(viewProj, translate)（右乘=世界空间）",
  );
  // 抖动不得用随机数（会抽帧）
  const shakeFn = src.slice(src.indexOf("function cameraShakeOffset"), src.indexOf("function cameraShakeOffset") + 900);
  check(!/Math\.random/.test(shakeFn), "cameraShakeOffset 不得使用 Math.random（逐帧跳变=抽帧感）");
  check(/cam\.perspective/.test(src), "renderer.js 未引用 cam.perspective（透视层变换/裁剪未接线）");
  // 裁剪包围盒已抽成 layerCullBoundsOf（isLayerOffscreen / ROI 裁剪共用）：返回 null = 不裁
  const cullsViaBounds = /function isLayerOffscreen[\s\S]{0,120}layerCullBounds\(layer, cam\)[\s\S]{0,40}if \(!b\) return false/.test(src);
  check(/if\s*\(\s*cam\s*&&\s*cam\.perspective\s*\)\s*return false/.test(src) ||
    (cullsViaBounds && /function layerCullBoundsOf[\s\S]{0,200}if \(cam && cam\.perspective\) return null/.test(src)),
    "isLayerOffscreen 对透视场景必须停用像素 AABB 裁剪");
  check(/layerWorldOrigin/.test(src), "renderer.js 未调用 layerWorldOrigin（天空盒未锁到相机）");
}

// ---------- 5. perspective 图层（2890473419 3D 卡片倾斜）----------
// 2D 场景里脚本 thisLayer.perspective=true 的层换独立透视 VP（WE 编辑器
// Perspective 模板，全库 4 张 / 16 层）。语义照 open-wallpaper-engine 的
// global_perspective 相机：相机架在可见窗口中心正前方，z=0 与正交逐像素重合；
// distance = H/(2·tan(fovY/2))，fovY 取 perspectiveoverridefov（>0），缺省 dist=1000 反推。
{
  const { buildLayerPerspectiveVP } = await imp("renderer/vendor/we-scene/render/math.js");
  const { mat4Multiply, mat4TransformPoint } = await imp("renderer/vendor/we-scene/render/math.js");

  const scene = {
    general: {
      orthogonalprojection: { width: 3440, height: 1440 },
      fov: 50, perspectiveoverridefov: 95, zoom: 1,
    },
    camera: null,
  };
  const cam = buildCamera(scene, 2560, 1440, "cover", 0.5, 0.5);
  const lp = buildLayerPerspectiveVP(cam, scene.general);

  // 5a) 基本几何：相机在窗口中心正前方，距离 = (H/2)/tan(fovY/2)
  const distExp = cam.viewH / 2 / Math.tan(((95 * Math.PI) / 180) / 2);
  check(lp && Math.abs(lp.dist - distExp) < 1e-6, `透视层相机距离应为 (H/2)/tan(fovY/2)=${distExp.toFixed(3)}，got ${lp && lp.dist}`);
  check(lp && Math.abs(lp.eye[0] - (cam.offX + cam.viewW / 2)) < 1e-9 && Math.abs(lp.eye[1] - (cam.offY + cam.viewH / 2)) < 1e-9,
    "透视层相机必须架在可见窗口中心（否则 z=0 对不齐正交）");
  check(lp && lp.eye[2] > 0, "透视层相机必须在 z>0（屏幕外朝里看）");

  // 5b) z=0 平面上与正交**逐像素重合**（未旋转的透视层与普通层无缝对齐）
  {
    const orthoVP = mat4Multiply(cam.projection, cam.view);
    let maxErr = 0;
    const pts = [
      [cam.offX, cam.offY], [cam.offX + cam.viewW, cam.offY],
      [cam.offX, cam.offY + cam.viewH], [cam.offX + cam.viewW, cam.offY + cam.viewH],
      [1720, 720], [853, 1282],
    ];
    for (const [x, y] of pts) {
      const a = mat4TransformPoint(orthoVP, x, y, 0);
      const b = mat4TransformPoint(lp.viewProj, x, y, 0);
      maxErr = Math.max(maxErr, Math.hypot(a[0] - b[0], a[1] - b[1]));
    }
    check(maxErr < 1e-5, `z=0 平面透视 VP 与正交 VP 必须逐像素重合（maxErr=${maxErr.toExponential(2)}；x 镜像/未对齐会到 2.0 量级）`);
  }

  // 5c) 深度：z 越大（越朝相机）放大越多（3D 近大远小）
  {
    const cx = cam.offX + cam.viewW / 2, cy = cam.offY + cam.viewH / 2;
    const a = mat4TransformPoint(lp.viewProj, cx + 100, cy, 0);
    const b = mat4TransformPoint(lp.viewProj, cx + 100, cy, 500);
    check(b[0] > a[0] && b[0] / a[0] > 1.5, `z=500 的点应明显放大（近大远小），放大率=${(b[0] / a[0]).toFixed(2)}`);
    // 世界方向：+x 必须投到 NDC +x（修过的镜像坑：lookAt up 向量会镜像 x）
    check(a[0] > 0, `世界 +x 必须投到 NDC +x（lookAt 镜像会让它翻负），got ${a[0]}`);
  }

  // 5d) 无 override 时 distance=1000、fov 反推
  {
    const lp2 = buildLayerPerspectiveVP(cam, { ...scene.general, perspectiveoverridefov: 0 });
    check(lp2 && lp2.dist === 1000, `无 perspectiveoverridefov 时距离应为 1000，got ${lp2 && lp2.dist}`);
    const fovExp = (2 * Math.atan(cam.viewH / 2 / 1000) * 180) / Math.PI;
    check(lp2 && Math.abs(lp2.fovY - fovExp) < 1e-6, `无 override 时 fovY 应由 distance=1000 反推=${fovExp.toFixed(3)}，got ${lp2 && lp2.fovY}`);
  }

  // 5e) hit-test 射线-平面求交（render/hittest.js 真实现）：
  // 旋转层的边中点，经「眼点→边上点」射线在 z=0 的落点喂回 worldToLayerLocal，
  // 必须还原出 lx=-0.5。旋转/顺序错一个，lx 就偏。
  {
    const { worldToLayerLocal } = await imp("renderer/vendor/we-scene/render/hittest.js");
    const ALIGN = { center: [0.5, 0.5] };
    const ry = (30 * Math.PI) / 180;
    const layer = {
      origin: [1720, 716.4, 0], size: [800, 1000], scale: [1, 1, 1],
      angles: [0, ry, 0], alignment: "center", perspective: true,
    };
    const eye = lp.eye;
    const projH = 1440;
    // 层局部 (-0.5w, 0, 0) 经实现侧 R = Rz(-z)·Ry(-y)·Rx(x) 旋到世界
    // （T·R，无 z 旋/无视差/居中锚）：Ry(-30°) 作用于 (-400,0,0) → (c·x, 0, s·x)
    const c = Math.cos(ry), s = Math.sin(ry);
    const localEdge = [-400, 0, 0];
    const wx0 = 1720 + c * localEdge[0];
    const wy0 = projH - 716.4;
    const wz0 = s * localEdge[0];
    // 眼点→边点 的射线与 z=0 交点 = 该点在屏幕上对应的指针世界坐标
    const t = eye[2] / (eye[2] - wz0);
    const px = eye[0] + (wx0 - eye[0]) * t;
    const py = eye[1] + (wy0 - eye[1]) * t;
    const hit = worldToLayerLocal(layer, px, py, projH, 0, 0, ALIGN, eye);
    check(hit && Math.abs(hit.lx + 0.5) < 1e-3 && Math.abs(hit.ly) < 1e-3,
      `旋转 30° 的透视层左边中点命中应还原 lx=-0.5,ly=0，got ${hit && `lx=${hit.lx.toFixed(3)},ly=${hit.ly.toFixed(3)}`}`);
    // 锚点正对的指针必须命中中心（任意旋转角都成立）
    const hitC = worldToLayerLocal(layer, 1720, wy0, projH, 0, 0, ALIGN, eye);
    check(hitC && Math.abs(hitC.lx) < 1e-6 && Math.abs(hitC.ly) < 1e-6,
      `透视层锚点正对的指针应命中中心，got ${hitC && `lx=${hitC.lx.toFixed(4)},ly=${hitC.ly.toFixed(4)}`}`);
    // 未开 perspective 的层走原 2D 路径（回归面不受新分支影响）
    const flat = worldToLayerLocal({ ...layer, perspective: false, angles: [0, 0, 0] }, 1720 - 400, wy0, projH, 0, 0, ALIGN, eye);
    check(flat && Math.abs(flat.lx + 0.5) < 1e-9, "非透视层的 2D 命中路径必须保持原样");
  }

  // 5f) 接线断言（renderer.js / hittest.js / text.js / scene-mount.ts）
  {
    const src2 = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/renderer.js"), "utf8");
    check(/buildLayerPerspectiveVP/.test(src2), "renderer.js 未引用 buildLayerPerspectiveVP（透视 VP 未接线）");
    check(/layer\.perspective\s*&&\s*viewProjPersp/.test(src2), "renderer.js 主循环必须按层选透视 VP（layerVP）");
    // 旋转顺序必须与 WE 重实现一致：Rz 之后接 Ry 再接 Rx（M = T·Rz·Ry·Rx）。
    // 锚到 angles[1]/angles[0] 的具体语句，别搜 "if (layer.perspective)"
    // （isLayerOffscreen 里也有同样的前缀，会切错位置）。
    check(/if \(layer\.angles\[1\]\) m = mat4RotateY\(m, -layer\.angles\[1\]\)[\s\S]{0,120}if \(layer\.angles\[0\]\) m = mat4RotateX\(m, layer\.angles\[0\]\)/.test(src2),
      "layerModelMatrix 透视分支必须是 Rz → Ry(-y) → Rx(+x)（顺序/符号错=倾斜轴向错：+y 会让卡片背向指针左右反转）");
    check(/if \(layer\.perspective\) return false/.test(src2) ||
      /function layerCullBoundsOf[\s\S]{0,500}if \(layer\.perspective\) return null/.test(src2),
      "isLayerOffscreen 必须跳过 perspective 层");
    const hit = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/hittest.js"), "utf8");
    check(/perspLayerLocal/.test(hit) && /layer\.perspective && perspEye/.test(hit),
      "hittest.js 必须接 perspective 射线-平面求交分支");
    const txt = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
    check(/set perspective\(v\) \{ if \(layer\) layer\.perspective = !!v \}/.test(txt),
      "对象层代理必须有 perspective setter（脚本 thisLayer.perspective=true 才能落到图层）");
    const mnt = fs.readFileSync(join(ROOT, "renderer/src/scene-mount.ts"), "utf8");
    check(/getPerspectiveEye/.test(mnt), "scene-mount.ts 必须把 perspEye 传给 hitTestLayers");
  }
}

// ---------- 6. 相机路径（`path: scripts/camera_paths_*.json`，2026-09-29）----------
//
// WE 的相机对象可以带一条路径：文件里是若干 clip（eye/center/up/fov/zoom 的关键帧
// 曲线 + fps/length/mode），相机按 clip 依次飞行，`queuemode` 决定顺序还是随机。
// 语义对齐参考引擎 SceneCameraPath::TickQueue（见 render/camera-path.js 头注）。
//
// 判据用**合成路径**（自造帧值，不依赖被测实现的公式）+ **真实语料**两条：
//   ① 段内推进：t=0 在首帧、t=半个时长在中点（线性曲线 ⇒ 期望值可手算）；
//   ② 段尾换段：sequential 模式过段末必须换到下一段并从 frame 0 起；
//   ③ random 模式随 Math.random（打桩成定值验证它真的在抽，而不是顺序走）；
//   ④ 基准语义：relative 曲线叠加在「段开始时相机位姿」上，绝对曲线整段替换；
//   ⑤ **通道归一化**：fps/length/mode 写在 path 层、标量通道是扁平数组 —— 不归一化
//      会 length=0 ⇒ 曲线永远停在 frame 0（实测 Dynamic 档相机切段但段内不动）；
//   ⑥ 真实语料：3281559867 的 camera_paths_1129.json 能建出 9 段，且跨 10 秒 tick
//      时 eye 真的在动、fov 随段变化。
{
  const pErr = [];
  const { createCameraPath } = await imp("renderer/vendor/we-scene/render/camera-path.js");

  const kf = (frame, value) => ({
    frame,
    value,
    front: { enabled: false, x: 1, y: 0 },
    back: { enabled: false, x: 1, y: 0 },
    lockangle: true,
    locklength: true,
  });
  // 真实格式：向量通道是 c0/c1/c2 三条（本张 eye/center/up 都是），标量通道是扁平数组。
  const chan = (vals, frames) => ({
    c0: vals.map((v, i) => kf(frames[i], v)),
    c1: vals.map((_, i) => kf(frames[i], 0)),
    c2: vals.map((_, i) => kf(frames[i], 0)),
  });
  const doc = {
    paths: [
      { id: 1, name: "A", options: { fps: 10, length: 10, mode: "single" }, eye: chan([0, 10], [0, 10]), fov: [kf(0, 50), kf(10, 90)] },
      { id: 2, name: "B", options: { fps: 10, length: 10, mode: "single" }, eye: chan([0, -10], [0, 10]) },
    ],
  };
  const base = { eye: [0, 0, 0], center: [0, 0, -1], up: [0, 1, 0], fov: 50, zoom: 1 };

  const seq = createCameraPath(doc, "sequential");
  const p0 = seq.tick(100, base);
  if (!p0 || Math.abs(p0.eye[0] - 0) > 1e-6) pErr.push(`相机路径 t=0 应在首帧（eye.x=0），实得 ${p0 && p0.eye[0]}`);
  const pMid = seq.tick(100.5, base);
  if (!pMid || Math.abs(pMid.eye[0] - 5) > 1e-3) pErr.push(`相机路径段内应线性推进（t=0.5s ⇒ eye.x=5），实得 ${pMid && pMid.eye[0]}`);
  const pEnd = seq.tick(101.0, base);
  if (!pEnd || seq.index !== 1) pErr.push(`段末应换到下一段（sequential），实得 index=${seq.index}`);
  if (!pEnd || Math.abs(pEnd.eye[0] - 0) > 1e-3) pErr.push(`换段后应从 frame 0 起（eye.x=0），实得 ${pEnd && pEnd.eye[0]}`);
  // 标量通道（扁平数组）必须被归一化：fov 从 50 → 90
  const fovMid = createCameraPath(doc, "sequential");
  fovMid.tick(0, base);
  const fv = fovMid.tick(0.5, base);
  if (!fv || Math.abs(fv.fov - 70) > 1) pErr.push(`fov 标量通道未生效（扁平数组归一化回归）：t=0.5s 期望 ≈70，实得 ${fv && fv.fov}`);

  // random 模式：打桩 Math.random 到 0.9 → 恒选最后一段（index = 1）
  const rnd0 = Math.random;
  Math.random = () => 0.9;
  const rndPath = createCameraPath(doc, "random");
  rndPath.tick(0, base);
  Math.random = rnd0;
  if (rndPath.index !== 1) pErr.push(`random 队列没有随机抽段（桩 0.9 应选 index=1，实得 ${rndPath.index}）`);

  // relative 曲线：叠加在段基准上（基准 eye.x=100 ⇒ 到位 100+10）
  const relDoc = {
    paths: [{ id: 3, name: "rel", relative: true, options: { fps: 10, length: 10, mode: "single" }, eye: { ...chan([0, 10], [0, 10]), relative: true } }],
  };
  const relPath = createCameraPath(relDoc, "sequential");
  const relBase = { eye: [100, 0, 0], center: [100, 0, -1], up: [0, 1, 0], fov: 50, zoom: 1 };
  relPath.tick(0, relBase);
  // 注意采样点要落在段内：t = 时长（1s）正好是换段边界（单段路径环绕回 frame 0）
  const relMid = relPath.tick(0.5, relBase);
  if (!relMid || Math.abs(relMid.eye[0] - 105) > 1e-3) pErr.push(`relative 曲线应在段基准上叠加（t=0.5s 期望 eye.x=105），实得 ${relMid && relMid.eye[0]}`);
  const relStart = createCameraPath(relDoc, "sequential");
  const relAt0 = relStart.tick(0, relBase);
  if (!relAt0 || Math.abs(relAt0.eye[0] - 100) > 1e-3) pErr.push(`relative 曲线 t=0 应等于段基准（100），实得 ${relAt0 && relAt0.eye[0]}`);

  // 真实语料
  const pkgPath = join(LIB, "3281559867", "scene.pkg");
  if (fs.existsSync(pkgPath)) {
    const pkg = parsePkg(new Uint8Array(fs.readFileSync(pkgPath)));
    const doc2 = JSON.parse(dec.decode(getEntry(pkg, "scripts/camera_paths_1129.json")));
    const path2 = createCameraPath(doc2, "random");
    if (path2.clips.length !== 9) pErr.push(`Dynamic Cam 路径应有 9 段，实得 ${path2.clips.length}`);
    const rnd1 = Math.random;
    Math.random = () => 0; // 固定选第 0 段，保证可复现
    const q0 = path2.tick(0, base);
    const q1 = path2.tick(5, base);
    const q2 = path2.tick(9.9, base);
    Math.random = rnd1;
    const moved = q0 && q1 && Math.hypot(q1.eye[0] - q0.eye[0], q1.eye[1] - q0.eye[1], q1.eye[2] - q0.eye[2]);
    if (!(moved > 1)) pErr.push(`真实路径段内不动（5 秒位移 ${moved}）——通道归一化或时钟回归`);
    const moved2 = q1 && q2 && Math.hypot(q2.eye[0] - q1.eye[0], q2.eye[1] - q1.eye[1], q2.eye[2] - q1.eye[2]);
    if (!(moved2 > 0.5)) pErr.push(`真实路径后半段不动（位移 ${moved2}）`);
  } else {
    console.log("  （跳过相机路径真实语料：本机没有 3281559867）");
  }

  for (const e of pErr) errors.push(e);
}

// ---------- 7. 场景级相机路径（`scene.json` 的 `camera.paths[]`，2026-10-03）----------
//
// 与第 6 节是**两种不同的文件格式**（见 render/camera-path.js 的 createSceneCameraPath
// 头注）：对象级是动画通道格式，场景级是 `{duration, transforms:[{eye,center,up,timestamp}]}`
// 关键帧格式，挂在 `scene.camera.paths`。官方内置 6 个 3D 工程用它，工坊语料 0 个。
//
// 本节只判**合成路径的语义**（不依赖真实语料，任何机器都能跑）；真实语料那半在
// verify-defprojects（它已经负责定位 WE 安装目录）：
//   ① 段内线性插值：t=0 首帧、t=半段中点（可手算）；
//   ② 段末保持末帧（时间轴语义：关键帧摆在哪就何时到位），跨段后走下一段；
//   ③ 整圈回绕：t = Σduration 回到第 0 段首帧；
//   ④ eye/center/up 是**字符串**（"2.182 1.986 4.634"）—— 本模块既有的 vec3 只认
//      数组/对象，用它会静默得到 [0,0,0]（相机瞬移到原点），这条专门锁字符串解析；
//   ⑤ 坏数据（空文档 / 零时长）返回 null，宿主据此回落静态相机。
{
  const sErr = [];
  const { createSceneCameraPath } = await imp("renderer/vendor/we-scene/render/camera-path.js");
  const doc = {
    paths: [
      // 关键帧只摆到 ts=4、段时长 10 ⇒ t=5 之后是「保持末帧」那一支（时间轴语义）
      {
        duration: 10,
        name: "A",
        transforms: [
          { timestamp: 0, eye: "0 0 0", center: "0 0 -1", up: "0 1 0" },
          { timestamp: 4, eye: "1 2 3", center: "0 0 -1", up: "0 1 0" },
        ],
      },
      {
        duration: 20,
        name: "B",
        transforms: [
          { timestamp: 0, eye: "-5 -5 -5", center: "0 0 -1", up: "1 0 0" },
          { timestamp: 20, eye: "-6 -6 -6", center: "0 0 -1", up: "1 0 0" },
        ],
      },
    ],
  };
  const sp = createSceneCameraPath(doc);
  if (sp.clips.length !== 2 || Math.abs(sp.duration - 30) > 1e-6) {
    sErr.push(`场景路径应 2 段 / 30s，实得 ${sp.clips.length} 段 / ${sp.duration}s`);
  }
  const s0 = sp.tick(0);
  if (!s0 || Math.abs(s0.eye[0]) > 1e-6) sErr.push(`场景路径 t=0 应在首帧（eye.x=0），实得 ${s0 && s0.eye[0]}`);
  const sMid = sp.tick(2);
  if (!sMid || Math.abs(sMid.eye[0] - 0.5) > 1e-6 || Math.abs(sMid.eye[2] - 1.5) > 1e-6) {
    sErr.push(`场景路径段内应线性插值（t=2s = 半程 期望 eye=0.5/1/1.5），实得 ${sMid && sMid.eye.join("/")}`);
  }
  const sHold = sp.tick(9.9);
  if (!sHold || Math.abs(sHold.eye[0] - 1) > 1e-3) sErr.push(`关键帧之后应保持末帧（eye.x=1），实得 ${sHold && sHold.eye[0]}`);
  const sSwap = sp.tick(10.5);
  if (!sSwap || Math.abs(sSwap.eye[0] + 5.025) > 1e-3) sErr.push(`跨段后应走第 2 段（t=10.5s 期望 eye.x=-5.025），实得 ${sSwap && sSwap.eye[0]}`);
  if (!sSwap || Math.abs(sSwap.up[0] - 1) > 1e-6) sErr.push(`up 通道应随段走（第 2 段 up=(1,0,0)），实得 ${sSwap && sSwap.up.join("/")}`);
  const sWrap = sp.tick(30);
  if (!sWrap || Math.abs(sWrap.eye[0]) > 1e-6) sErr.push(`整圈回绕后应回到第 0 段首帧（eye.x=0），实得 ${sWrap && sWrap.eye[0]}`);
  if (createSceneCameraPath([]).tick(1) !== null) sErr.push("空路径文档应返回 null（宿主回退静态相机）");
  if (createSceneCameraPath([{ duration: 0, transforms: [] }]).tick(1) !== null) sErr.push("无关键帧/零时长应返回 null");
  // 乱序时间戳必须排序后插值（编辑器允许关键帧顺序与时间不一致）
  const shuffled = createSceneCameraPath({
    paths: [{ duration: 10, transforms: [
      { timestamp: 10, eye: "1 0 0", center: "0 0 -1", up: "0 1 0" },
      { timestamp: 0, eye: "0 0 0", center: "0 0 -1", up: "0 1 0" },
    ] }],
  });
  const shMid = shuffled.tick(5);
  if (!shMid || Math.abs(shMid.eye[0] - 0.5) > 1e-6) sErr.push(`乱序关键帧应按时戳排序（t=5s 期望 eye.x=0.5），实得 ${shMid && shMid.eye[0]}`);

  for (const e of sErr) errors.push(e);
}

// ---------- [M12/B7] 相机路径：编辑器侧读写面 + 全库语料体检（2026-11 补）----------
//
// 上面第 6 段验的是**引擎时钟**（TickQueue 语义 / 曲线 / 随机抽段）；这一段验 M12 新增的
// **编辑器侧读写面** `renderer/src/editor/camera-path.ts`（经 `renderer/src/api/editor.ts`
// 出口暴露给页面）：形态判定、逐段体检、queuemode 读改写、clip 重排 / 删除，以及这些
// 能力在**全库真实语料**上的结论。
//
// 为什么值得单独一段：对象级与场景级是两种文件格式，喂错解析器**不抛错**、只静默拿到
// 0 段（相机一动不动）—— 全库 48 个带 path 的相机对象里绝大多数正是空路径，界面必须能
// 把「这条路径放不出运镜」讲清楚，而不是显示一个空列表。
{
  const cpEdit = await imp("renderer/src/editor/camera-path.ts");
  const eErr = [];
  const want = [
    "normalizeQueueMode",
    "kindOfCameraPathDoc",
    "describeCameraPath",
    "sampleCameraPath",
    "resolveCameraFovZoom",
    "readQueueMode",
    "writeQueueMode",
    "moveCameraPathClip",
    "removeCameraPathClip",
  ];
  for (const n of want) if (typeof cpEdit[n] !== "function") eErr.push(`M12/B7 编辑器读写面缺导出 ${n}`);

  if (eErr.length) {
    for (const e of eErr) errors.push(e);
  } else {
    const {
      normalizeQueueMode,
      kindOfCameraPathDoc,
      describeCameraPath,
      sampleCameraPath,
      resolveCameraFovZoom,
      readQueueMode,
      writeQueueMode,
      moveCameraPathClip,
      removeCameraPathClip,
    } = cpEdit;

    // [低-8] 「缺失」与「合法 0」的分离口径（`camera-path.ts` 的 `num()`）。写成参数化
    // 函数（吃任意一个模块命名空间）是为了让第 10 节的变异红测复用同一批判据 —— 判据
    // 只有一份，被改坏的副本必须让**同一批**断言变红。
    //
    // 语义依据：引擎**故意**用 `null` 表示「这一段没有 fov/zoom 通道」
    // （`render/camera-path.js:242-243` 只把 `Number(k.fov) > 0` 记成数值，`:268-269`
    // 两端都是 null 时插值保持 null）。而 `Number(null) === 0`、`Number("") === 0`、
    // `Number(false) === 0`、`Number([]) === 0` 全是有限数 ⇒ 任何用 `Number(v)` + isFinite
    // 的写法都会把「没有通道」塌成合法的 0（面板显示 fov=0、采样读出 0）。
    const fovZoomFails = (m) => {
      const bad = [];
      const want = (pose, v, o, why) => {
        const r = m.resolveCameraFovZoom(pose, true);
        if (r.value !== v || r.other !== o) bad.push(`M12/B7 [低-8] ${why}应回落 ${v}/${o}，实得 ${JSON.stringify(r)}`);
      };
      want({ fov: null, zoom: null }, 50, 1, "引擎的「无通道」null");
      want({ fov: 0, zoom: 0 }, 0, 0, "作者写的合法 0（不能被当成缺失）");
      want({ fov: "0", zoom: "0" }, 0, 0, "字符串形式的合法 0（不能被当成缺失）");
      want({ fov: "72", zoom: "1.5" }, 72, 1.5, "字符串通道值");
      want({ fov: "", zoom: "" }, 50, 1, "空串");
      want({ fov: "  ", zoom: "  " }, 50, 1, "纯空白串");
      want({ fov: false, zoom: false }, 50, 1, "布尔 false");
      want({ fov: [], zoom: [] }, 50, 1, "数组");
      want({ fov: NaN, zoom: Infinity }, 50, 1, "NaN / Infinity");
      // 场景级采样同病：transform 里**没有 fov/zoom 键**时，采样出来的必须还是引擎缺省
      const noFov = [
        {
          duration: 2,
          name: "S",
          transforms: [
            { timestamp: 0, eye: "0 0 0", center: "0 0 -1", up: "0 1 0" },
            { timestamp: 2, eye: "2 0 0", center: "0 0 -1", up: "0 1 0" },
          ],
        },
      ];
      for (const p of m.sampleCameraPath(noFov, "sequential", [0, 1, 2])) {
        if (p.fov !== 50 || p.zoom !== 1) {
          bad.push(`M12/B7 [低-8] 场景级没有 fov/zoom 键时应采样出缺省 50/1，实得 ${p.fov}/${p.zoom}`);
          break;
        }
      }
      // 对照：显式 fov 关键帧必须透传真值（证明判据不是把所有值都拉回缺省）
      const withFov = [
        {
          duration: 4,
          name: "F",
          transforms: [
            { timestamp: 0, eye: "0 0 0", center: "0 0 -1", up: "0 1 0", fov: 70 },
            { timestamp: 4, eye: "4 0 0", center: "0 0 -1", up: "0 1 0", fov: 60 },
          ],
        },
      ];
      const s2 = m.sampleCameraPath(withFov, "sequential", [0, 2]);
      if (s2.length !== 2 || s2[0].fov !== 70 || Math.abs(s2[1].fov - 65) > 1e-6) {
        bad.push(`M12/B7 [低-8] 显式 fov 关键帧应透传真值（t=0 ⇒ 70、t=2 ⇒ 65），实得 ${s2.map((p) => p.fov).join("/")}`);
      }
      return bad;
    };

    // 1) queuemode 归一必须**跟着引擎的逐字比较**：引擎是 `queuemode === 'random'`，
    //    其余一律顺序；归一化若"宽容"（认 Random / 大小写不敏感）就成了第二套语义。
    if (normalizeQueueMode("random") !== "random") eErr.push("M12/B7 normalizeQueueMode 不认 random");
    if (normalizeQueueMode("sequential") !== "sequential") eErr.push("M12/B7 normalizeQueueMode 不认 sequential");
    if (normalizeQueueMode("Random") !== "sequential") eErr.push("M12/B7 normalizeQueueMode 对大小写宽容（引擎是逐字比较，必须一致）");
    if (normalizeQueueMode(1) !== "sequential") eErr.push("M12/B7 normalizeQueueMode 对非字符串宽容");
    if (normalizeQueueMode(undefined, "random") !== "random") eErr.push("M12/B7 normalizeQueueMode 缺省值未生效");

    // 2) 形态判定
    const objDoc = {
      paths: [{ id: 7, name: "A", options: { fps: 10, length: 10, mode: "single" }, eye: { c0: [], c1: [], c2: [] } }],
    };
    const sceneDoc = { paths: [{ duration: 4, name: "S", transforms: [{ timestamp: 0, eye: "0 0 0", center: "0 0 -1" }] }] };
    if (kindOfCameraPathDoc(objDoc) !== "object") eErr.push(`M12/B7 对象级路径被认成 ${kindOfCameraPathDoc(objDoc)}`);
    if (kindOfCameraPathDoc(sceneDoc) !== "scene") eErr.push(`M12/B7 场景级路径被认成 ${kindOfCameraPathDoc(sceneDoc)}`);
    if (kindOfCameraPathDoc([{ duration: 1, transforms: [] }]) !== "scene") eErr.push("M12/B7 数组形态的场景级路径未识别");
    if (kindOfCameraPathDoc({ paths: [] }) !== "unknown") eErr.push("M12/B7 空路径不该给出确定形态（两种格式都解释得通）");
    if (kindOfCameraPathDoc({}) !== "unknown") eErr.push("M12/B7 没有 paths 的文档应认不出形态");
    if (kindOfCameraPathDoc(null) !== "unknown") eErr.push("M12/B7 null 文档应认不出形态");

    // 3) 逐段体检：两段（第二段既无 fov/zoom，也是零时长）
    const kfi = (frame, value) => ({ frame, value, front: { enabled: false, x: 1, y: 0 }, back: { enabled: false, x: 1, y: 0 } });
    const chan3 = (vals, frames) => ({ c0: vals.map((v, i) => kfi(frames[i], v)), c1: vals.map((_, i) => kfi(frames[i], 0)), c2: vals.map((_, i) => kfi(frames[i], 0)) });
    const two = {
      paths: [
        { id: 1, name: "A", options: { fps: 10, length: 10, mode: "single" }, eye: chan3([0, 10], [0, 10]), fov: [kfi(0, 50), kfi(10, 90)] },
        { id: 2, name: "B", options: { fps: 10, length: 0, mode: "single" }, eye: chan3([0, -10], [0, 10]) },
      ],
    };
    const rep = describeCameraPath(two, "sequential");
    if (rep.kind !== "object") eErr.push(`M12/B7 体检报告形态应为 object，实得 ${rep.kind}`);
    if (rep.clipCount !== 2) eErr.push(`M12/B7 体检报告段数应为 2，实得 ${rep.clipCount}`);
    if (Math.abs(rep.clips[0].duration - 1) > 1e-9) eErr.push(`M12/B7 第 0 段时长应为 length/fps=1s，实得 ${rep.clips[0].duration}`);
    if (!rep.clips[0].channels.includes("eye") || !rep.clips[0].channels.includes("fov")) eErr.push(`M12/B7 第 0 段通道应为 eye/fov，实得 ${rep.clips[0].channels}`);
    if (!rep.issues.some((x) => /时长为 0/.test(x))) eErr.push("M12/B7 零时长段必须进 issues（队列会静默跳过它）");
    if (!rep.issues.some((x) => /既没有 fov 也没有 zoom/.test(x))) eErr.push("M12/B7 没有 fov/zoom 的段必须进 issues（透视与正交都没参数可驱动）");
    if (Math.abs(rep.totalDuration - 1) > 1e-9) eErr.push(`M12/B7 总时长应为 1s（第二段零时长），实得 ${rep.totalDuration}`);

    // 4) 空路径 / 认不出的文档：段数 0 且必须给出可显示的理由
    const emptyRep = describeCameraPath({ paths: [] });
    if (emptyRep.clipCount !== 0 || !emptyRep.issues.some((x) => /空的/.test(x))) eErr.push("M12/B7 空路径应报 0 段并给出「空的」理由");
    if (describeCameraPath({}).clipCount !== 0 || describeCameraPath({}).issues.length === 0) eErr.push("M12/B7 认不出的文档应报 0 段并给出理由");
    if (describeCameraPath(null).issues.length === 0) eErr.push("M12/B7 null 文档应给出理由");

    // 5) 采样：顺序队列真的换段、曲线真的插值；random 打桩后恒选最后一段
    const base = { eye: [0, 0, 0], center: [0, 0, -1], up: [0, 1, 0], fov: 50, zoom: 1 };
    const seqS = sampleCameraPath(two, "sequential", [0, 0.5, 1.0, 1.5], base);
    if (seqS.length !== 4) eErr.push(`M12/B7 采样应回 4 个位姿，实得 ${seqS.length}`);
    if (seqS.length === 4) {
      if (seqS[0].clipIndex !== 0) eErr.push(`M12/B7 首个采样应在第 0 段，实得 ${seqS[0].clipIndex}`);
      if (Math.abs(seqS[1].eye[0] - 5) > 1e-3) eErr.push(`M12/B7 段内应线性推进（0.5s ⇒ eye.x=5），实得 ${seqS[1].eye[0]}`);
      if (Math.abs(seqS[1].fov - 70) > 1) eErr.push(`M12/B7 fov 通道未透传（0.5s ⇒ ≈70），实得 ${seqS[1].fov}`);
      if (seqS[2].clipIndex !== 1) eErr.push(`M12/B7 段末应换到第 1 段，实得 ${seqS[2].clipIndex}`);
      if (seqS[3].clipIndex !== 0) eErr.push(`M12/B7 末段之后应环绕回第 0 段，实得 ${seqS[3].clipIndex}`);
    }
    const rnd0 = Math.random;
    Math.random = () => 0.9;
    const rndS = sampleCameraPath(two, "random", [0], base);
    Math.random = rnd0;
    if (rndS.length !== 1 || rndS[0].clipIndex !== 1) eErr.push(`M12/B7 random 队列没走引擎的随机抽段（桩 0.9 应选段 1，实得 ${rndS[0] && rndS[0].clipIndex}）`);
    if (sampleCameraPath({ paths: [] }, "sequential", [0, 1], base).length !== 0) eErr.push("M12/B7 空路径采样应回空数组");
    // 场景级：纯函数 tick，同一 t 的位姿唯一
    const sp2 = [{ duration: 4, name: "S", transforms: [{ timestamp: 0, eye: "0 0 0", center: "0 0 -1", up: "0 1 0" }, { timestamp: 4, eye: "4 0 0", center: "0 0 -1", up: "0 1 0" }] }];
    const spS = sampleCameraPath(sp2, "sequential", [0, 2, 4]);
    if (spS.length !== 3 || Math.abs(spS[1].eye[0] - 2) > 1e-6) eErr.push(`M12/B7 场景级段内插值应线性（t=2s ⇒ eye.x=2），实得 ${spS[1] && spS[1].eye[0]}`);
    if (spS.length === 3 && Math.abs(spS[2].eye[0]) > 1e-6) eErr.push(`M12/B7 场景级播完应回第 0 段首帧（t=4s ⇒ eye.x=0），实得 ${spS[2].eye[0]}`);
    if (spS.length === 3 && spS[2].clipIndex !== 0) eErr.push(`M12/B7 场景级应报出回绕后的段号 0，实得 ${spS[2].clipIndex}`);

    // 6) 透视用 fov、正交用 zoom（引擎把两者都求出来就是为了这个分支）
    const persp = resolveCameraFovZoom({ fov: 70, zoom: 1.5 }, true);
    const ortho = resolveCameraFovZoom({ fov: 70, zoom: 1.5 }, false);
    if (persp.use !== "fov" || persp.value !== 70 || persp.other !== 1.5) eErr.push(`M12/B7 透视应吃 fov=70（另一个通道 1.5），实得 ${JSON.stringify(persp)}`);
    if (ortho.use !== "zoom" || ortho.value !== 1.5 || ortho.other !== 70) eErr.push(`M12/B7 正交应吃 zoom=1.5（另一个通道 70），实得 ${JSON.stringify(ortho)}`);
    const fallback = resolveCameraFovZoom(null, true);
    if (fallback.value !== 50 || fallback.other !== 1) eErr.push(`M12/B7 位姿缺失应回落引擎缺省 fov50/zoom1，实得 ${JSON.stringify(fallback)}`);

    // 6b) [低-8] 「缺失」不得被塌成合法的 0：null / 空串 / 空白串 / false / [] / NaN 都是
    //     「这一段没有该通道」⇒ 回落引擎缺省；作者写 0 时必须原样读出（两向都断）。
    for (const f of fovZoomFails(cpEdit)) eErr.push(f);

    // 7) queuemode 读写：写回默认值必须删键（别在 scene.json 里留冗余）
    if (readQueueMode({ queuemode: "random" }) !== "random") eErr.push("M12/B7 readQueueMode 读不到 random");
    if (readQueueMode({}) !== "sequential" || readQueueMode(null) !== "sequential") eErr.push("M12/B7 readQueueMode 缺省应为 sequential");
    const q1 = {};
    if (writeQueueMode(q1, "sequential") !== false || "queuemode" in q1) eErr.push("M12/B7 已经是顺序时写回应无改动、且不得新增 queuemode 键");
    if (writeQueueMode(q1, "random") !== true || q1.queuemode !== "random") eErr.push("M12/B7 写 random 未落到文档");
    if (writeQueueMode(q1, "random") !== false) eErr.push("M12/B7 值未变化时应报「无改动」");
    if (writeQueueMode(q1, "sequential") !== true || "queuemode" in q1) eErr.push("M12/B7 写回默认值时应删键而不是留一个 sequential");
    if (readQueueMode(q1) !== "sequential") eErr.push("M12/B7 删键后读出来仍应是 sequential");

    // 8) 队列重排 / 删段：就地改 doc.paths（编辑器保存的就是这份文档）
    const doc3 = { paths: ["A", "B", "C"] };
    const listRef = doc3.paths;
    if (moveCameraPathClip(doc3, 0, 2) !== true || doc3.paths.join("") !== "BCA") eErr.push(`M12/B7 重排未生效：${doc3.paths.join("")}`);
    if (doc3.paths !== listRef) eErr.push("M12/B7 重排必须就地改数组（换数组会让文档持有点拿到旧引用）");
    if (moveCameraPathClip(doc3, 1, 1) !== false) eErr.push("M12/B7 原地重排应报「无改动」");
    if (moveCameraPathClip(doc3, 9, 0) !== false) eErr.push("M12/B7 越界重排应被拒");
    if (removeCameraPathClip(doc3, 0) !== true || doc3.paths.join("") !== "CA") eErr.push(`M12/B7 删段未生效：${doc3.paths.join("")}`);
    if (removeCameraPathClip(doc3, 5) !== false) eErr.push("M12/B7 越界删段应被拒");

    // 9) 全库语料体检
    let items = 0;
    let pathObjs = 0;
    let qmObjs = 0;
    let emptyDocs = 0;
    let claimedEmpty = 0;
    let solidDocs = 0;
    let solidClips = 0;
    let unknownSolid = 0;
    const qmHist = {};
    const solid = [];
    for (const d of fs.readdirSync(LIB)) {
      const pkgPath2 = join(LIB, d, "scene.pkg");
      if (!fs.existsSync(pkgPath2)) continue;
      let pkg2 = null;
      let j2 = null;
      try {
        pkg2 = parsePkg(new Uint8Array(fs.readFileSync(pkgPath2)));
        const e = getEntry(pkg2, "scene.json");
        if (e) j2 = JSON.parse(dec.decode(e));
      } catch {
        continue;
      }
      if (!j2) continue;
      items++;
      for (const o of j2.objects || []) {
        if (typeof o.path !== "string" || !o.path) continue;
        pathObjs++;
        if (o.queuemode !== undefined) {
          qmObjs++;
          qmHist[String(o.queuemode)] = (qmHist[String(o.queuemode)] || 0) + 1;
        }
        const e = getEntry(pkg2, o.path);
        let pdoc = null;
        if (e) {
          try {
            pdoc = JSON.parse(dec.decode(e));
          } catch {
            pdoc = null;
          }
        }
        const r2 = describeCameraPath(pdoc === null ? {} : pdoc, o.queuemode);
        if (r2.clipCount === 0) {
          emptyDocs++;
          if (!r2.issues.length) claimedEmpty++;
          if (sampleCameraPath(pdoc === null ? {} : pdoc, o.queuemode, [0, 1, 2], base).length !== 0) {
            eErr.push(`M12/B7 ${d}/${o.path} 报 0 段却采样出了位姿`);
          }
        } else {
          solidDocs++;
          solidClips += r2.clipCount;
          if (r2.kind === "unknown") unknownSolid++;
          if (solid.length < 4) solid.push(`${d}/${o.path} ${r2.clipCount}段/${r2.kind}`);
        }
      }
    }
    if (items > 0) {
      if (claimedEmpty) eErr.push(`M12/B7 ${claimedEmpty} 条空路径没有给出理由（面板会显示一个空列表）`);
      if (unknownSolid) eErr.push(`M12/B7 ${unknownSolid} 条非空路径形态认不出来`);
      // 阈值 48 是**下限**不是预期值：2026-10-15 本机实测 360 个场景 / **49** 个对象带
      // path（queuemode 49 处 {random:47, sequential:2}，非空仅 1 条
      // 3281559867/scripts/camera_paths_1129.json 9 段/object）。卡片调研时写 48，
      // 是同一库的早一次快照 ⇒ 别按 48 去「修正」语料，也别把阈值抬到 49。
      if (pathObjs < 48) eErr.push(`M12/B7 带 path 的相机对象实测 ${pathObjs}（< 48，语料回归）`);
      for (const k of Object.keys(qmHist)) {
        if (k !== "random" && k !== "sequential") eErr.push(`M12/B7 queuemode 出现第三种取值 "${k}"（引擎只认这两档）`);
      }
      console.log(
        `  M12/B7 相机路径语料：${items} 个场景 / ${pathObjs} 个对象带 path / queuemode ${qmObjs} 处 ${JSON.stringify(qmHist)}；` +
          `非空 ${solidDocs} 条（共 ${solidClips} 段：${solid.join(" | ")}），空 ${emptyDocs} 条`,
      );
    } else {
      console.log("  （跳过 M12/B7 相机路径语料：本机壁纸库没有 scene.pkg）");
    }

    // 10) [低-8] 变异红测：把 `num()` 改坏 ⇒ 6b 的判据必须变红。改坏只发生在**内存里**
    //     （esbuild 打内存源码到临时文件再 import），磁盘上的 `camera-path.ts` 全程不动 ——
    //     跑完断言 sha256 与跑前逐字节一致。锤子必须**唯一命中**（多行/单行都要数），
    //     否则变异会打到别处、红测变成假绿（task-8 踩过这个坑）。
    {
      const { createHash } = await import("node:crypto");
      const { tmpdir } = await import("node:os");
      const { pathToFileURL } = await import("node:url");
      const { build } = await import("esbuild");
      const srcPath = join(ROOT, "renderer/src/editor/camera-path.ts");
      const sha = () => createHash("sha256").update(fs.readFileSync(srcPath)).digest("hex");
      const shaBefore = sha();
      const MUT = [
        [
          "num 退回 Number()+isFinite 老写法",
          `  if (typeof v === "number") return Number.isFinite(v) ? v : dflt;\n` +
            `  if (typeof v === "string" && v.trim() !== "") {\n` +
            `    const n = Number(v);\n` +
            `    return Number.isFinite(n) ? n : dflt;\n` +
            `  }\n` +
            `  return dflt;`,
          `  const n = Number(v);\n  return Number.isFinite(n) ? n : dflt;`,
        ],
        [
          "number 分支拒 0",
          `if (typeof v === "number") return Number.isFinite(v) ? v : dflt;`,
          `if (typeof v === "number") return Number.isFinite(v) && v !== 0 ? v : dflt;`,
        ],
        [
          "字符串分支去掉 trim 判空",
          `if (typeof v === "string" && v.trim() !== "") {`,
          `if (typeof v === "string") {`,
        ],
      ];
      let mutNo = 0;
      for (const [name, from, to] of MUT) {
        const src = fs.readFileSync(srcPath, "utf8");
        const hits = src.split(from).length - 1;
        if (hits !== 1) {
          eErr.push(`M12/B7 [低-8] 变异锤「${name}」命中 ${hits} 次（要求恰好 1 次）：锤子与源码脱节`);
          continue;
        }
        const out = await build({
          stdin: { contents: src.split(from).join(to), resolveDir: join(ROOT, "renderer/src/editor"), loader: "ts" },
          bundle: true,
          format: "esm",
          platform: "neutral",
          write: false,
        });
        const tmp = join(tmpdir(), `verify-camera-mut-${process.pid}-${++mutNo}.mjs`);
        fs.writeFileSync(tmp, out.outputFiles[0].text);
        let fails = [];
        try {
          fails = fovZoomFails(await import(pathToFileURL(tmp).href));
        } finally {
          fs.rmSync(tmp, { force: true });
        }
        if (!fails.length) eErr.push(`M12/B7 [低-8] 变异红测「${name}」没变红：判据抓不到这个回归`);
        else console.log(`  M12/B7 [低-8] 变异「${name}」→ 变红 ${fails.length} 条（例：${fails[0]}）`);
      }
      if (sha() !== shaBefore) eErr.push("M12/B7 [低-8] 变异红测在磁盘上留下了改动（camera-path.ts sha256 前后不一致）");
    }

    for (const e of eErr) errors.push(e);
  }
}

if (errors.length) {
  console.error(`verify-camera: ${errors.length} 处失败`);
  for (const e of errors) console.error("  - " + e);
  process.exit(1);
}
console.log("verify-camera: all checks passed");
