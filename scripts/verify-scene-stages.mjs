#!/usr/bin/env node
/**
 * verify-scene-stages —— 3.5.0 M4 scene-mount 阶段拆分与统一回滚契约。
 *
 * 验证内容（100% 离线）：
 *   1. 纯模块 `renderer/src/scene/stage-types.ts` 可被 Node 直接加载（无 DOM、无 TS 扩展名导入）；
 *   2. `createStageCleanupStack`：LIFO 逆序执行、异常隔离（中途 throw 不阻断后续清理）、
 *      幂等性（runAll 二次无副作用）及已卸载后再 push 立即清理语义；
 *   3. `upsertRun`、`collectLayerSubtreeIds`、`applyLayerTransformPatch`、`isEditorAssetPath`、
 *      `matTintNum`、`scalarFieldSlot` 纯函数行为与边界；
 *   4. 结构边界：`scene-mount.ts` 只做 7 阶段编排（< 200 行）、失败统一走 `cleanup.runAll()`，
 *      9 个基础场景模块零静态导入 editor/* / editor-controls / fsr31 / video-webcodecs / tex-write。
 */
import fs from "node:fs";
import path from "node:path";
import { ROOT, createChecker, imp } from "./lib/verify-kit.mjs";

const { check, errors } = createChecker({ echo: true });

console.log("══ verify-scene-stages ══");

const stageTypesSrc = fs.readFileSync(path.join(ROOT, "renderer/src/scene/stage-types.ts"), "utf8");
check(
  !/^\s*import\s+/m.test(stageTypesSrc),
  "stage-types.ts 零导入（纯类型与纯函数，保证 Node 24 直接加载）",
);
check(
  !/\b(window|document)\s*\./.test(stageTypesSrc),
  "stage-types.ts 不触碰 window/document",
);

const st = await imp("renderer/src/scene/stage-types.ts");

// 1) createStageCleanupStack LIFO + throw isolation + idempotency + post-runAll push
{
  const log = [];
  const stack = st.createStageCleanupStack();
  stack.push(null);
  stack.push(undefined);
  stack.push(() => log.push("assets"));
  stack.push(() => {
    log.push("textures-throw");
    throw new Error("boom");
  });
  stack.push(() => log.push("loop"));
  check(stack.size() === 3, `忽略空钩子，有效清理钩子 3 项（实得 ${stack.size()}）`);

  stack.runAll();
  check(
    JSON.stringify(log) === JSON.stringify(["loop", "textures-throw", "assets"]),
    `runAll 按逆序执行且异常隔离（实得 ${JSON.stringify(log)}）`,
  );
  check(stack.size() === 0, "runAll 执行后清空队列 size=0");

  stack.runAll();
  check(log.length === 3, "runAll 二次调用幂等不重放");

  let postRan = false;
  stack.push(() => {
    postRan = true;
    throw new Error("late");
  });
  check(postRan && stack.size() === 0, "已卸载后再 push 立即清理且吞掉单点异常");
}

// 2) upsertRun 去重尾插
{
  const runs = [{ id: 1, v: "a" }, { id: 2, v: "b" }];
  const r1 = st.upsertRun(runs, (x) => x.id === 1, { id: 1, v: "a2" });
  const r2 = st.upsertRun(runs, (x) => x.id === 3, { id: 3, v: "c" });
  check(r1 === true && r2 === false, "upsertRun 命中返回 true、新增返回 false");
  check(
    JSON.stringify(runs) === JSON.stringify([{ id: 2, v: "b" }, { id: 1, v: "a2" }, { id: 3, v: "c" }]),
    "upsertRun 移除旧项并将新项追加至尾部",
  );
}

// 3) collectLayerSubtreeIds & applyLayerTransformPatch
{
  const layers = [
    { id: 1, parentId: null, localOrigin: [0, 0, 0], localScale: [1, 1, 1], localAngles: [0, 0, 0] },
    { id: 2, parentId: 1 },
    { id: 3, parentId: 2 },
    { id: 4, parentId: 99 },
    { id: 5, parentId: 5 },
  ];
  const sub = st.collectLayerSubtreeIds(layers, 1);
  check(
    sub.has(1) && sub.has(2) && sub.has(3) && !sub.has(4) && !sub.has(5),
    `collectLayerSubtreeIds 正确采集多级子孙（${JSON.stringify([...sub])}）`,
  );

  let recomposed = null;
  const ps1 = { name: "p1" };
  const byLayer = new Map([[2, [ps1]]]);
  const dirty = [ps1];
  st.applyLayerTransformPatch(
    layers,
    layers[0],
    { origin: [10, Number.NaN, 30], scale: [2, 2, 1] },
    (_ls, ids) => {
      recomposed = ids;
    },
    byLayer,
    dirty,
  );
  check(
    layers[0].localOrigin[0] === 10 &&
      layers[0].localOrigin[1] === 0 &&
      layers[0].localOrigin[2] === 30 &&
      layers[0].localScale[0] === 2,
    "applyLayerTransformPatch 忽略非有限值并写局部通道",
  );
  check(recomposed?.has(3) && dirty.length === 1, "触发子树重算并对粒子标脏去重");
}

// 4) isEditorAssetPath / matTintNum / scalarFieldSlot
{
  check(st.isEditorAssetPath("Models\\Editor\\fox.mdl") === true, "isEditorAssetPath 规范化反斜杠与大小写");
  check(st.isEditorAssetPath("materials/editor/mat.json") === true, "识别 materials/editor/");
  check(st.isEditorAssetPath("models/workshop/fox.mdl") === false && st.isEditorAssetPath(null) === false, "不误命中工坊与空路径");

  check(st.matTintNum({ value: "0.25 0.5 0.75" }, 2, 1) === 0.75, "matTintNum 解析向量字符串下标 2");
  check(st.matTintNum({ value: "bad" }, 0, 0.42) === 0.42, "matTintNum 非数值回退默认值");

  let volSet = -1;
  const layer = {
    textMaxwidth: 100,
    textPointsize: 24,
    lastKey: "k",
    soundprops: { volume: 0.5 },
    soundCtl: { setVolume: (v) => { volSet = v; } },
    alpha: 0.8,
  };
  const mw = st.scalarFieldSlot(layer, "maxwidth");
  mw.set(320);
  check(mw.get() === 320 && layer.lastKey === null, "scalarFieldSlot(maxwidth) 清掉排版缓存 lastKey");

  const vol = st.scalarFieldSlot(layer, "volume");
  vol.set(1.5);
  check(vol.get() === 1 && layer.volume === 1 && volSet === 1, "scalarFieldSlot(volume) 钳位并双写 soundCtl");

  const al = st.scalarFieldSlot(layer, "alpha");
  al.set(0.35);
  check(al.get() === 0.35, "scalarFieldSlot(alpha) 直接读写层标量");
}

// 5) 模块化编排与隔离契约
{
  const mountSrc = fs.readFileSync(path.join(ROOT, "renderer/src/scene-mount.ts"), "utf8");
  const lines = mountSrc.split("\n").length;
  check(lines <= 200, `scene-mount.ts 只保留薄编排器（${lines} <= 200 行）`);
  for (const mod of ["assets", "audio", "textures", "particles", "puppets", "scripts", "loop"]) {
    check(mountSrc.includes(`from "./scene/${mod}"`), `scene-mount.ts 导入阶段模块 ./scene/${mod}`);
  }
  const catchIdx = mountSrc.indexOf("bridge.runFadeRestore();");
  const cleanupIdx = mountSrc.indexOf("cleanup.runAll();", catchIdx);
  const disposedIdx = mountSrc.indexOf("if (wasDisposed) return;", cleanupIdx);
  check(
    catchIdx > 0 && cleanupIdx > catchIdx && disposedIdx > cleanupIdx,
    "挂载异常时必须先恢复渐显与执行完整回滚栈，再判 wasDisposed 早退",
  );

  const baseFiles = [
    "renderer/src/scene-mount.ts",
    "renderer/src/scene/stage-types.ts",
    "renderer/src/scene/assets.ts",
    "renderer/src/scene/audio.ts",
    "renderer/src/scene/textures.ts",
    "renderer/src/scene/particles.ts",
    "renderer/src/scene/puppets.ts",
    "renderer/src/scene/scripts.ts",
    "renderer/src/scene/loop.ts",
  ];
  for (const rel of baseFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    check(
      !/from\s+["'][^"']*\/editor\//.test(src) &&
        !/from\s+["'][^"']*editor-controls["']/.test(src) &&
        !/^\s*import\s+[^;]*\b(fsr31|video-webcodecs|tex-write)\b/m.test(src),
      `基础场景模块 ${rel} 不含 editor / fsr31 / video-webcodecs / tex-write 静态依赖`,
    );
  }
}

if (errors.length) {
  console.error(`\nverify-scene-stages: ${errors.length} 处失败`);
  process.exit(1);
}
console.log("\nverify-scene-stages: 全部通过 ✓");
