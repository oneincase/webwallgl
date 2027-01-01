#!/usr/bin/env node
/**
 * WE 媒体集成 API 的离线校验（不依赖浏览器 / WebGL / 系统媒体会话）。
 *
 * 覆盖：
 *   1. 模拟媒体源（render/media.js）：确定性、周期、三种播放态齐全、
 *      曲目轮换、进度单调、歌词行跟随时间戳；
 *   2. 颜色必须是 **Vec3 实例**（语料脚本会 `.subtract().multiply().add()` 链式调用，
 *      给数组或字符串会 TypeError 熔断整个脚本）；
 *   3. diffMediaEvents 的事件语义：**只在变化时派发**，首次派发全量；
 *   4. 沙箱出口：两个沙箱（evalTextScript / evalObjectScript）都要能收媒体回调，
 *      MediaPlaybackEvent 枚举可用，纯回调脚本（无 update）不被门禁丢弃；
 *   5. 真实壁纸语料回归：把本机库里所有挂媒体回调的脚本抽出来，
 *      逐个喂真实事件，断言不熔断、且能观察到输出随事件变化；
 *   6. 图层声音 / 视频纹理：getVideoTexture 不得返回 null，thisLayer.play
 *      必须打到 soundCtl；startsilent 层挂载后不得自动 play。
 *
 * 用法：node scripts/verify-media.mjs
 */
import fs from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { LIB, ROOT, imp, createChecker, hasLibrary, skipCorpus, readSceneSources } from "./lib/verify-kit.mjs";
const {
  MEDIA_PLAYBACK,
  createSimulatedMedia,
  diffMediaEvents,
  cloneMediaSnapshot,
  renderThumbnail,
  mediaVec3,
} = await imp("renderer/vendor/we-scene/render/media.js");
const { createSimulatedWindowTitle, createSimulatedSystem } = await imp("renderer/vendor/we-scene/render/system.js");
const { evalTextScript, evalObjectScript, makeCursorEventVec, Vec3: ScriptVec3 } = await imp("renderer/vendor/we-scene/render/text.js");
const { parsePkg, getEntry } = await imp("renderer/vendor/we-scene/pkg/container.js");
const { parseScene } = await imp("renderer/vendor/we-scene/scene/parse.js");
const { flattenUserProperties } = await imp("renderer/vendor/we-scene/scene/user-props.js");
const {
  mediaButtonAction,
  mediaButtonActionForLayer,
  hasMediaControl,
  pickControlDriver,
} = await imp("renderer/vendor/we-scene/render/media-buttons.js");

const { check, errors } = createChecker();

// ---------- 1. 无媒体回落源（2f30107 起不再伪造品牌曲目） ----------
// 没有真实 Now Playing 时必须是恒定「无媒体」快照，壁纸回落到作者烘焙的占位。
{
  const sim = createSimulatedMedia();
  check(sim.cycle === 0 && Array.isArray(sim.tracks) && sim.tracks.length === 0, "回落源不应带播放列表");
  let leaked = 0;
  for (const t of [0, 13.5, 97, 210, 400, 777.25]) {
    sim.update(t);
    const s = sim.snapshot;
    if (s.hasMedia || s.title || s.artist || s.album || s.hasThumbnail || s.thumbnail ||
        s.state !== MEDIA_PLAYBACK.STOPPED || s.trackIndex !== -1) leaked++;
  }
  check(leaked === 0, `回落源应恒为无媒体快照，${leaked} 个时刻泄出了伪造数据`);
}

// ---------- 1b. 控制面在无媒体时是安全的 no-op ----------
{
  const sim = createSimulatedMedia();
  sim.update(10);
  let threw = null;
  try {
    sim.skipNext(); sim.skipPrevious(); sim.pause(); sim.play(); sim.playPause();
  } catch (e) { threw = e; }
  check(!threw, `无媒体时控制面不应抛错：${threw && threw.message}`);
  check(sim.snapshot.state === MEDIA_PLAYBACK.STOPPED && !sim.snapshot.title, "无媒体时控制面不应凭空造出曲目");
}

// ---------- 1c. 窗口标题回落源 ----------
{
  const w = createSimulatedWindowTitle();
  w.update(0);
  check(w.snapshot && w.snapshot.title === "", "无宿主时窗口标题应为空（不再轮换模拟标签）");
  const sys = createSimulatedSystem();
  check(sys.media && typeof sys.media.skipNext === "function", "createSimulatedSystem 应带媒体控制面");
  check(sys.windowTitle && sys.windowTitle.snapshot, "createSimulatedSystem 应带窗口标题源");
  sys.shortcuts.openUserShortcut("newproperty13");
  check(sys.shortcuts.last.name === "newproperty13", "openUserShortcut 应记下属性名");
}
// ---------- 2. 颜色必须是 Vec3 实例 ----------
{
  const sim = createSimulatedMedia();
  sim.update(30);
  const s = sim.snapshot;
  const colorKeys = [
    "primaryColor",
    "secondaryColor",
    "tertiaryColor",
    "textColor",
    "highContrastColor",
  ];
  for (const k of colorKeys) {
    const c = s[k];
    check(c && typeof c === "object", `${k} 应为对象`);
    if (!c || typeof c !== "object") continue;
    // 语料脚本的标准写法：newColor.subtract(oldColor).multiply(f).add(oldColor)
    // 缺任何一个方法都会 TypeError 熔断整个脚本（makeCursorEventVec 踩过同款坑）
    for (const m of ["add", "subtract", "multiply", "divide", "copy"]) {
      check(typeof c[m] === "function", `${k} 缺方法 ${m}（语料脚本会链式调用）`);
    }
    check(
      Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z),
      `${k} 的 xyz 应为有限数`,
    );
  }
  // 链式调用的数值正确性
  const A = mediaVec3(1, 2, 3);
  const B = mediaVec3(0.5, 0.5, 0.5);
  const r = A.subtract(B).multiply(2).add(B);
  check(
    Math.abs(r.x - 1.5) < 1e-9 && Math.abs(r.y - 3.5) < 1e-9 && Math.abs(r.z - 5.5) < 1e-9,
    `Vec3 链式运算结果错误：${JSON.stringify(r.toArray())}`,
  );
  // 链式调用不应就地改写源对象（语料把 oldColor 存着跨帧复用；
  // 就地改写会让「上一次的颜色」被悄悄污染，淡入淡出永远算不对）。
  // 四个运算符都要查：只测其中一个，另外三个改成就地写也照样全绿。
  const src0 = mediaVec3(1, 2, 3);
  const arg0 = mediaVec3(0.5, 0.5, 0.5);
  const snapshotOf = (v) => `${v.x},${v.y},${v.z}`;
  for (const [name, call] of [
    ["add", (v) => v.add(arg0)],
    ["subtract", (v) => v.subtract(arg0)],
    ["multiply", (v) => v.multiply(2)],
    ["multiply(vec)", (v) => v.multiply(arg0)],
    ["divide", (v) => v.divide(2)],
    ["copy", (v) => v.copy()],
  ]) {
    const v = mediaVec3(1, 2, 3);
    const beforeSelf = snapshotOf(v);
    const beforeArg = snapshotOf(arg0);
    const out = call(v);
    check(out !== v, `Vec3.${name} 应返回新实例而非 this`);
    check(snapshotOf(v) === beforeSelf, `Vec3.${name} 不应就地改写源对象`);
    check(snapshotOf(arg0) === beforeArg, `Vec3.${name} 不应改写入参`);
  }
  check(snapshotOf(src0) === "1,2,3", "Vec3 运算不应就地改写源对象");

  // 封面：程序化生成的 RGBA 位图
  const th = renderThumbnail(
    { colors: { primary: [1, 0, 0], secondary: [0, 0, 1], tertiary: [0, 1, 0] }, title: "x" },
    64,
  );
  check(th && th.width === 64 && th.height === 64, "封面尺寸应为请求的 size");
  check(th && th.rgba && th.rgba.length === 64 * 64 * 4, "封面应为 RGBA8 位图");
  if (th && th.rgba) {
    let nonZero = 0;
    for (let i = 0; i < th.rgba.length; i += 4) if (th.rgba[i] || th.rgba[i + 1] || th.rgba[i + 2]) nonZero++;
    check(nonZero > 64 * 64 * 0.5, "封面不应大面积全黑");
  }
}

// ---------- 3. diffMediaEvents 的事件语义 ----------
{
  const sim = createSimulatedMedia();
  sim.update(30);
  const first = diffMediaEvents(null, sim.snapshot);
  const names = first.map((e) => e.name);
  for (const want of [
    "mediaStatusChanged",
    "mediaPropertiesChanged",
    "mediaThumbnailChanged",
    "mediaPlaybackChanged",
    "mediaTimelineChanged",
    "mediaLyricsChanged",
  ]) {
    check(names.includes(want), `首次派发应包含 ${want}，实得 ${JSON.stringify(names)}`);
  }

  // 同一快照重复 diff 应**一个事件都不产生**：语料里
  // mediaThumbnailChanged 常写 `anim.stop(); anim.play();`，每帧广播会让动画
  // 永远卡在第 0 帧重放。
  const snap = cloneMediaSnapshot(sim.snapshot);
  const again = diffMediaEvents(snap, sim.snapshot);
  check(again.length === 0, `未变化时不应派发事件，实得 ${JSON.stringify(again.map((e) => e.name))}`);

  // 只改标题 ⇒ 只出 Properties（外加同帧的 timeline 不动）
  const onlyTitle = { ...snap, title: snap.title + "!" };
  const evTitle = diffMediaEvents(snap, onlyTitle).map((e) => e.name);
  check(
    evTitle.includes("mediaPropertiesChanged"),
    "标题变化应派发 mediaPropertiesChanged",
  );
  check(
    !evTitle.includes("mediaPlaybackChanged"),
    `只改标题不应派发 mediaPlaybackChanged，实得 ${JSON.stringify(evTitle)}`,
  );

  // 只改播放态 ⇒ 只出 Playback
  const onlyState = { ...snap, state: snap.state === 1 ? 2 : 1 };
  const evState = diffMediaEvents(snap, onlyState).map((e) => e.name);
  check(evState.includes("mediaPlaybackChanged"), "播放态变化应派发 mediaPlaybackChanged");
  check(
    !evState.includes("mediaPropertiesChanged"),
    `只改播放态不应派发 mediaPropertiesChanged，实得 ${JSON.stringify(evState)}`,
  );

  // 真实封面（宿主给的 snapshot.thumbnail）晚到也要派发：系统媒体接口普遍
  // 先给歌名再补封面，若只看 hasThumbnail/trackIndex，同一首歌补上的封面会被吞掉
  const withThumb = { ...snap, thumbnail: "data:image/jpeg;base64,AAAA" };
  const evThumb = diffMediaEvents(snap, withThumb).map((e) => e.name);
  check(
    evThumb.includes("mediaThumbnailChanged"),
    `thumbnail 变化应派发 mediaThumbnailChanged，实得 ${JSON.stringify(evThumb)}`,
  );
  // 同一首歌换图同样要派发
  const otherThumb = { ...withThumb, thumbnail: "data:image/jpeg;base64,BBBB" };
  check(
    diffMediaEvents(withThumb, otherThumb).map((e) => e.name).includes("mediaThumbnailChanged"),
    "换封面应派发 mediaThumbnailChanged",
  );
  // 事件里必须带 thumbnail 本体，否则 web 侧拿不到真图
  const thEv = diffMediaEvents(snap, withThumb).find((e) => e.name === "mediaThumbnailChanged");
  check(
    thEv && thEv.event.thumbnail === withThumb.thumbnail,
    `mediaThumbnailChanged 应透传 thumbnail，实得 ${thEv && thEv.event.thumbnail}`,
  );
  // clone 必须保留 thumbnail，否则下一帧 diff 会误判「又变了」而每帧重复派发
  const clonedThumb = cloneMediaSnapshot(withThumb);
  check(
    clonedThumb.thumbnail === withThumb.thumbnail,
    "cloneMediaSnapshot 应保留 thumbnail（否则每帧重复派发缩略图事件）",
  );
  check(
    diffMediaEvents(clonedThumb, withThumb).length === 0,
    "带 thumbnail 的快照 clone 后 diff 应为空",
  );

  // 播放态事件必须带 state，且取值在枚举内
  const pb = diffMediaEvents(null, sim.snapshot).find((e) => e.name === "mediaPlaybackChanged");
  check(
    pb && [0, 1, 2].includes(pb.event.state),
    `mediaPlaybackChanged.state 应在 {0,1,2}，实得 ${pb && pb.event.state}`,
  );
  // 缩略图事件必须带 Vec3 颜色（脚本直接拿去链式运算）
  const th = diffMediaEvents(null, sim.snapshot).find((e) => e.name === "mediaThumbnailChanged");
  check(
    th && th.event.primaryColor && typeof th.event.primaryColor.subtract === "function",
    "mediaThumbnailChanged.primaryColor 应为 Vec3 实例",
  );
  // 歌词事件（自定义扩展）应带行文本与索引
  const ly = diffMediaEvents(null, sim.snapshot).find((e) => e.name === "mediaLyricsChanged");
  check(ly && typeof ly.event.line === "string", "mediaLyricsChanged 应带 line 字符串");
}

// ---------- 4. 沙箱出口 ----------
{
  // 纯媒体回调脚本（**没有 update**）：门禁必须放行，否则 46+101 处
  // effect 上的纯回调脚本会被整片丢弃（README 记过同型错误）。
  const pureCallback = `
    'use strict';
    var lastTitle = '';
    var lastState = -1;
    export function mediaPropertiesChanged(event) { lastTitle = event.title; }
    export function mediaPlaybackChanged(event) { lastState = event.state; }
    export function probe() { return lastTitle + '|' + lastState; }
  `;
  for (const [label, fn] of [
    ["evalTextScript", evalTextScript],
    ["evalObjectScript", evalObjectScript],
  ]) {
    let sb = null;
    try {
      sb = fn(pureCallback, null, {});
    } catch (e) {
      errors.push(`${label} 求值纯回调脚本抛错: ${e && e.message}`);
      continue;
    }
    check(!!sb, `${label} 不应丢弃纯媒体回调脚本（没有 update 也要保留）`);
    if (!sb) continue;
    check(sb.hasMediaHook === true, `${label} 应标记 hasMediaHook`);
    check(typeof sb.callMedia === "function", `${label} 应导出 callMedia`);
    if (typeof sb.callMedia !== "function") continue;
    sb.callMedia("mediaPropertiesChanged", { title: "夜航星" });
    sb.callMedia("mediaPlaybackChanged", { state: 1 });
    // 回调确实改到了脚本内部状态
    const got = sb.exports && typeof sb.exports.probe === "function" ? sb.exports.probe() : null;
    if (got !== null) {
      check(got === "夜航星|1", `${label} 媒体回调未写入脚本状态，实得 ${got}`);
    }
  }

  // MediaPlaybackEvent 枚举必须注入沙箱：全库 149 处语料裸用
  // `MediaPlaybackEvent.PLAYBACK_PLAYING`（实测成员名带 PLAYBACK_ 前缀：
  // STOPPED 73 / PLAYING 55 / PAUSED 21），不注入会 ReferenceError 熔断整个脚本。
  const usesEnum = `
    'use strict';
    var seen = -1;
    export function mediaPlaybackChanged(event) {
      if (event.state == MediaPlaybackEvent.PLAYBACK_PLAYING) seen = 1;
      else if (event.state == MediaPlaybackEvent.PLAYBACK_PAUSED) seen = 2;
      else if (event.state == MediaPlaybackEvent.PLAYBACK_STOPPED) seen = 0;
      else seen = -9;
    }
    export function update(value) { return seen; }
  `;
  for (const [label, fn] of [
    ["evalTextScript", evalTextScript],
    ["evalObjectScript", evalObjectScript],
  ]) {
    const sb = fn(usesEnum, null, {});
    check(!!sb, `${label} 应能求值使用 MediaPlaybackEvent 的脚本`);
    if (!sb) continue;
    sb.callMedia("mediaPlaybackChanged", { state: 1 });
    // 注意：evalTextScript 的 update 用于**文字内容**，返回值会被字符串化；
    // evalObjectScript 保留原始类型。这里比较数值而非类型，两者都能覆盖。
    const v = Number(sb.callUpdate(0));
    check(v === 1, `${label} 中 MediaPlaybackEvent.PLAYBACK_PLAYING 未生效，update 返回 ${v}`);
    sb.callMedia("mediaPlaybackChanged", { state: 2 });
    check(
      Number(sb.callUpdate(0)) === 2,
      `${label} 中 MediaPlaybackEvent.PLAYBACK_PAUSED 未生效`,
    );
    // 未知枚举名会让脚本走 else 分支返回 -9 —— 上面两条已排除这种情况
    sb.callMedia("mediaPlaybackChanged", { state: 0 });
    check(
      Number(sb.callUpdate(0)) === 0,
      `${label} 中 MediaPlaybackEvent.PLAYBACK_STOPPED 未生效`,
    );
  }

  // 顶层同名 var 不应把脚本炸掉（SANDBOX_PARAM_NAMES 必须收录 MediaPlaybackEvent）
  const shadow = `
    'use strict';
    var MediaPlaybackEvent = { STOPPED: 0, PLAYING: 1, PAUSED: 2 };
    export function mediaPlaybackChanged(event) { }
    export function update(value) { return 7; }
  `;
  const sh = evalObjectScript(shadow, null, {});
  check(!!sh, "脚本顶层重声明 MediaPlaybackEvent 不应导致整段 SyntaxError");
  if (sh) check(sh.callUpdate(0) === 7, "重声明后脚本仍应正常工作");

  // 回调抛错不应冒泡（沙箱有三振熔断）
  const boom = `
    'use strict';
    export function mediaPlaybackChanged(event) { throw new Error('boom'); }
    export function update(value) { return 1; }
  `;
  const bs = evalObjectScript(boom, null, {});
  let threw = false;
  try {
    if (bs) for (let i = 0; i < 5; i++) bs.callMedia("mediaPlaybackChanged", { state: 1 });
  } catch {
    threw = true;
  }
  check(!threw, "媒体回调抛错不应冒泡到宿主");

  // 只挂 cursor 钩子的脚本不应被误标成 hasMediaHook
  const cursorOnly = `
    'use strict';
    export function cursorMove(event) { }
    export function update(value) { return value; }
  `;
  const cs = evalObjectScript(cursorOnly, null, {});
  check(cs && !cs.hasMediaHook, "只有 cursor 回调的脚本不应被标记 hasMediaHook");
}

// ---------- 5. 真实壁纸语料回归 ----------
{
  const MEDIA_NAMES = [
    "mediaPropertiesChanged",
    "mediaThumbnailChanged",
    "mediaPlaybackChanged",
    "mediaTimelineChanged",
    "mediaStatusChanged",
  ];
  const sim = createSimulatedMedia();
  sim.update(30);
  const events = diffMediaEvents(null, sim.snapshot);
  sim.update(30 + sim.cycle / 3);
  const events2 = diffMediaEvents(null, sim.snapshot);

  let scripts = 0;
  let wallpapers = 0;
  let compiled = 0;
  let hooked = 0;
  let crashed = 0;
  let dynamic = 0;
  let withUpdate = 0;
  let skipped = 0;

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
    // engine.userProperties 在真实宿主里永远是**全量属性表**（无 project.json 才
    // 是 {}）。3163060610 的 init 直接读 engine.userProperties.m_auto_pick_color，
    // 给空表会抛 TypeError、连错两次 errCount=2，媒体回调再来一次就三振熔断 ——
    // 生产路径 scene-mount 恒传 flattenUserProperties(project.general.properties)，
    // verifier 必须喂同一份，否则测的是生产里不存在的环境。
    let liveUserProps = {};
    try {
      const project = JSON.parse(fs.readFileSync(join(LIB, id, "project.json"), "utf8"));
      liveUserProps = flattenUserProperties((project && project.general && project.general.properties) || {});
    } catch {
      liveUserProps = {};
    }
    let hit = false;
    // 框架预跑（priming）：CAniClass / EventDispatcher 一类壁纸（3163060610）
    // 由「引擎层」脚本在顶层把 helper 挂到共享 `shared`（eventDispatcher /
    // aniScheduler / CAniClass…），业务脚本在 init / applyUserProperties 里读
    // shared.eventDispatcher.registerListener。生产环境同场景**所有**沙箱共用
    // 一个 textShared 且按场景对象顺序全部先实例化（顶层副作用先跑），业务脚本
    // 后跑；离线只实例化媒体脚本时 helper 尚不存在 → registerListener of
    // undefined，连错后三振熔断，是 harness 顺序缺口而非沙箱缺陷。
    // 这里按场景顺序把全部脚本实例化一遍（顶层副作用即可，不驱动任何回调），
    // 与生产装配同构。同一份源码只跑一次（seen 去重，与生产共享 factory 缓存同理）。
    const wallShared = {};
    const primeSeen = new Set();
    const primeOpts = { shared: wallShared, userProperties: liveUserProps };
    const primeWalk = (node) => {
      if (Array.isArray(node)) {
        for (const x of node) primeWalk(x);
        return;
      }
      if (!node || typeof node !== "object") return;
      for (const [k, v] of Object.entries(node)) {
        if (k === "script" && typeof v === "string") {
          if (primeSeen.has(v)) continue;
          primeSeen.add(v);
          const props = node.scriptproperties || node.scriptProperties || null;
          try {
            if (node.text !== undefined && typeof node.text === "object") {
              evalTextScript(v, props, primeOpts);
            } else {
              evalObjectScript(v, props, primeOpts);
            }
          } catch {
            // 无 export 的引擎层脚本 evalObjectScript 返回 null（正常）；
            // 顶层 SyntaxError 等由后续真实统计路径计数，priming 不判失败。
          }
          continue;
        }
        primeWalk(v);
      }
    };
    primeWalk(scene.objects || []);
    // 通用遍历：媒体回调挂在对象字段、效果常量、effect.visible、文字层等多处，
    // 按固定路径找会漏掉大半。
    const seen = new Set();
    const walk = (node) => {
      if (Array.isArray(node)) {
        for (const x of node) walk(x);
        return;
      }
      if (!node || typeof node !== "object") return;
      for (const [k, v] of Object.entries(node)) {
        if (k === "script" && typeof v === "string" && MEDIA_NAMES.some((n) => v.includes(n))) {
          if (seen.has(v)) continue;
          seen.add(v);
          // 语料里有两类**本就不该求值成功**的脚本，不能算失败：
          //   a) 整段被注释掉（作者留的历史版本）—— 没有任何 export，
          //      2902406982 有 3 处，命中的只是注释文本里的回调名；
          //   b) 混淆过的代码（3078285611 是 _0x 系列的 obfuscator 产物），
          //      沙箱按 ES module 语法解析必然失败。
          // 判据：源码里存在真正的 `export function <媒体回调名>` 才计入统计。
          const hasRealExport = MEDIA_NAMES.some((n) =>
            new RegExp(`^\\s*export\\s+function\\s+${n}\\s*\\(`, "m").test(v),
          );
          if (!hasRealExport) {
            skipped++;
            continue;
          }
          hit = true;
          scripts++;
          let sb = null;
          try {
            sb = evalObjectScript(v, node.scriptproperties || node.scriptProperties || null, {
              shared: wallShared,
              userProperties: liveUserProps,
            });
          } catch {
            sb = null;
          }
          if (!sb) {
            crashed++;
            continue;
          }
          compiled++;
          if (sb.hasMediaHook) hooked++;
          if (sb.hasUpdate) withUpdate++;
          // WE 挂载顺序：init(字段当前值) → applyUserProperties → 逐帧 update。
          // 3791163858 悬停缩放在 applyUserProperties 里 `initScale.multiply(hoScale)`，
          // 不先 init 就会把「沙箱缺 Vec3 方法」和「verifier 没走完生命周期」混在一起。
          // init/update 的值必须是真 Vec3 实例（不是 {x,y,z} 字面量）：颜色脚本
          // 在 init 里直接 `value.multiply(...)`（3163060610 背景色），字面量没有
          // 链式方法会三振熔断 —— 真实宿主给 color 字段的就是 Vec3。
          const initVec = new ScriptVec3(1, 1, 1);
          try {
            sb.init(initVec);
            sb.applyUserProperties(liveUserProps);
          } catch {
            /* init 抛错由 errCount 记录，下面 disabled 检查会抓到熔断 */
          }
          // 喂两组真实事件，看 update 的输出是否随之变化
          const readOut = () => {
            if (!sb.hasUpdate) return null;
            try {
              const r = sb.callUpdate(new ScriptVec3(1, 1, 1));
              if (r === null || r === undefined) return null;
              if (typeof r === "number") return String(r.toFixed(4));
              if (typeof r === "object")
                return `${Number(r.x).toFixed(4)},${Number(r.y).toFixed(4)},${Number(r.z).toFixed(4)}`;
              return String(r);
            } catch {
              return "ERR";
            }
          };
          try {
            for (const { name, event } of events) sb.callMedia(name, event);
            const o1 = readOut();
            for (const { name, event } of events2) sb.callMedia(name, event);
            const o2 = readOut();
            if (o1 !== null && o2 !== null && o1 !== o2) dynamic++;
          } catch {
            crashed++;
          }
          if (sb.disabled) crashed++;
          continue;
        }
        walk(v);
      }
    };
    walk(scene.objects || []);
    if (hit) wallpapers++;
  }

  if (scripts > 0) {
    check(crashed === 0, `真实语料中 ${crashed}/${scripts} 个媒体脚本熔断或求值失败`);
    check(
      compiled === scripts,
      `真实语料应全部可求值，${scripts - compiled}/${scripts} 失败`,
    );
    check(
      hooked === scripts,
      `所有含媒体回调的脚本都应被标记 hasMediaHook，实得 ${hooked}/${scripts}`,
    );
    // 至少一部分脚本的输出要随事件变化 —— 否则说明回调根本没写进脚本状态
    check(
      dynamic > 0,
      `真实语料中无一脚本的输出随媒体事件变化（${withUpdate} 个带 update）—— 回调可能没派发进去`,
    );
    console.log(
      `  真实语料：${scripts} 个媒体脚本 / ${wallpapers} 张壁纸` +
        `（可求值 ${compiled}，带 update ${withUpdate}，输出随事件变化 ${dynamic}，` +
        `跳过注释/混淆 ${skipped}）`,
    );
  } else {
    console.log("  真实语料：未找到壁纸库，跳过回归");
  }
}

// ---------- 5b. pass 级 usertextures 合并（封面绑定的唯一通道） ----------
// scene.json 效果 pass 的 textures 槽留默认占位图，$mediaThumbnail /
// $mediaPreviousThumbnail 的真绑定在 usertextures[i].name（全库 122 处 / 33 张，
// 清一色保留名）。parse 不合并 → 封面永远停在作者打包时的占位灰块
// （3785267658 Vinyl Cover、3786330502 播放器封面实机证实）。
{
  let totalBound = 0;
  let mergedOk = 0;
  let niulaiCover = null;
  const ids5b = hasLibrary() ? fs.readdirSync(LIB) : [];
  for (const id of ids5b) {
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) continue;
    let sj;
    try {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      sj = JSON.parse(Buffer.from(getEntry(pkg, "scene.json")).toString("utf8").replace(/^﻿/, ""));
    } catch { continue; }
    // 先按结构数 scene.json 原文里 **pass 级**（效果 passes 槽下）usertextures 的
    // 保留名绑定——instance 级是另一条已支持的路径，不在此处统计。
    for (const o of sj.objects || []) {
      for (const e of o.effects || []) {
        for (const p of e.passes || []) {
          for (const u of p.usertextures || []) {
            if (u && typeof u.name === "string" && u.name.startsWith("$media")) totalBound++;
          }
        }
      }
    }
    // 再过 parseScene：合并后的 pass.textures 必须带上保留名
    const scene = parseScene(sj, null);
    for (const layer of scene.layers) {
      for (const e of layer.effects || []) {
        for (const p of e.passes || []) {
          const texArr = p.textures || [];
          // 按纹理数而非 pass 数：一个 pass 可同时绑 $mediaThumbnail 与 $mediaPreviousThumbnail
          mergedOk += texArr.filter((t) => typeof t === "string" && t.startsWith("$media")).length;
          if (id === "3785267658" && texArr.includes("$mediaThumbnail")) niulaiCover = layer.name;
        }
      }
    }
  }
  if (totalBound > 0) {
    check(mergedOk >= totalBound,
      `pass 级 usertextures 合并不完整：scene.json 绑定 ${totalBound} 处，parse 后仅 ${mergedOk} 处保留名`);
    if (fs.existsSync(join(LIB, "3785267658", "scene.pkg"))) {
      check(niulaiCover !== null, "3785267658 牛来的封面效果应在 parse 后绑定 $mediaThumbnail");
    } else {
      console.log("  （跳过牛来封面断言：库内无 3785267658）");
    }
    console.log(`  pass 级 usertextures：${totalBound} 处绑定全部合并（牛来封面层 = ${niulaiCover}）`);
  } else {
    console.log("  （跳过 usertextures 语料：库内无绑定）");
  }
}

// ---------- 5c. 实例层封面迟到绑定（3122339805 / 3151551777 / 3155776049） ----------
// instance.usertextures 绑 $mediaThumbnail 的层：真实封面由系统实况在装配期之后
// 才异步上传，装配循环那一刻纹素表里没有保留名 → 实例层留在 solid，封面位永远
// 是占位块。修法是把这些层登记成 pending，封面纹理一进表就 solid→texture 补绑。
// 功能判据在真 headless 上跑（真实封面到达后层 textureName=$mediaThumbnail、
// solid=false，画面出真封面）；本节钉住语料存在与三处接线，删任一接线都会红。
{
  const expected = {
    "3122339805": 2,   // Album Cover / Album Cover Hider
    "3151551777": 1,   // Solid Placeholder=Audio Album Cover
    "3155776049": 2,   // 两个 Album（200 / 300）
  };
  let totalPending = 0;
  const ids5c = hasLibrary() ? fs.readdirSync(LIB) : [];
  for (const id of ids5c) {
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) continue;
    let n = 0;
    try {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const sj = JSON.parse(Buffer.from(getEntry(pkg, "scene.json")).toString("utf8").replace(/^﻿/, ""));
      const scene = parseScene(sj, null);
      for (const l of scene.layers) {
        const ut = l.srcObject?.instance?.usertextures;
        if (Array.isArray(ut) && ut[0] && typeof ut[0].name === "string"
          && ut[0].name.startsWith("$media")) n++;
      }
    } catch { n = 0; }
    totalPending += n;
    if (expected[id] !== undefined) {
      check(n === expected[id],
        `${id} 应有 ${expected[id]} 个实例层绑 $media 保留名，实得 ${n}`);
    }
  }
  if (hasLibrary()) {
    check(totalPending >= 5,
      `全库应至少有 5 个实例层封面绑定（迟到绑定的语料前提），实得 ${totalPending}`);
  } else {
    skipCorpus("verify-media 实例层封面迟到绑定语料");
  }

  const smSrc = readSceneSources({ includeEditorControls: false });
  check(/const pendingInstanceMedia/.test(smSrc), "scene-mount 必须有 pendingInstanceMedia 登记表");
  // 装配循环：绑不到时必须登记（旧实现直接什么都不做）
  check(/else if \(instUtName\) \{\s*pendingInstanceMedia\.push/.test(smSrc),
    "实例层绑不到保留纹理时必须登记 pendingInstanceMedia");
  // 两个触发点：texJobs 完成（壁纸自带封面等）与真实封面上传进表（系统实况）。
  // 预热和渐显会改变代码长度，按加载完成与烘焙之间的调用顺序检查。
  const loaded = smSrc.indexOf("await Promise.all(texJobsSettled);");
  const bind = smSrc.indexOf("bindPendingInstanceMedia();", loaded);
  check(loaded >= 0 && bind > loaded && bind < smSrc.indexOf("if (bakeEnabled)", loaded),
    "texJobs 完成后必须补绑一次 pending 实例层");
  const uploadIdx5c = smSrc.indexOf("const uploadThumbnailBitmap");
  check(uploadIdx5c >= 0 &&
    /bindPendingInstanceMedia\(\)/.test(smSrc.slice(uploadIdx5c, uploadIdx5c + 2600)),
    "真实封面上传后必须在 uploadThumbnailBitmap 内补绑 pending 实例层");
  console.log(`  实例层迟到绑定：全库 ${totalPending} 层，3 张报障壁纸的 5 层全部在案`);
}

// ---------- 5d. 图层自身材质 usertextures 保留名（3151551777 album 层；全库 24 处 / 19 张） ----------
// 与 5c 同属「装配期定死、真实封面异步到达」，但位置在**普通图层自身材质**：
// materials/*.json 的 textures[0]=作者内置封面（album2）、usertextures[0]=$mediaThumbnail。
// 旧路径只把它当用户图片槽（认属性文件路径），保留名被漏掉 → 真封面已就绪仍画内置
// 占位图。修法：槽 0 已就绪立刻切 textureName，没就绪登记同一张 pending 表迟到补绑。
{
  const expected3151 = "3151551777";
  let totalBaseReserved = 0;
  let wall3151 = 0;
  const ids5d = hasLibrary() ? fs.readdirSync(LIB) : [];
  for (const id of ids5d) {
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) continue;
    let pkg;
    try { pkg = parsePkg(fs.readFileSync(pkgPath)); } catch { continue; }
    const entryNames = pkg.entries.map((e) => e.name);
    let wall = 0;
    for (const en of entryNames) {
      if (!en.startsWith("models/") || !en.endsWith(".json")) continue;
      let model;
      try { model = JSON.parse(Buffer.from(getEntry(pkg, en)).toString("utf8")); } catch { continue; }
      if (typeof model.material !== "string" || !entryNames.includes(model.material)) continue;
      let mat;
      try { mat = JSON.parse(Buffer.from(getEntry(pkg, model.material)).toString("utf8")); } catch { continue; }
      for (const p of mat.passes || []) {
        for (const u of p.usertextures || []) {
          const nm = u && typeof u === "object" ? u.name : u;
          if (typeof nm === "string" && nm.startsWith("$media")) wall++;
        }
      }
    }
    totalBaseReserved += wall;
    if (id === expected3151) wall3151 = wall;
  }
  if (hasLibrary()) {
    check(totalBaseReserved >= 20,
      `全库应至少有 20 处图层自身材质的保留名绑定（5d 语料前提），实得 ${totalBaseReserved}`);
    check(wall3151 === 1,
      `3151551777 的 models/album.json 应有 1 处材质级 $mediaThumbnail，实得 ${wall3151}`);
  } else {
    skipCorpus("verify-media 图层自身材质 $media 保留名语料");
  }

  const smSrc = readSceneSources({ includeEditorControls: false });
  // 自身材质保留名：就绪即切 / 未就绪登记 pending，守卫要落在「!layer.solid」材质处理块
  check(/图层\*\*自身材质\*\*的 usertextures 保留名/.test(smSrc),
    "scene-mount 必须处理图层自身材质的 usertextures 保留名");
  check(/if \(!layer\.solid\) \{[\s\S]{0,600}textures\.has\(reserved\)[\s\S]{0,200}else \{[\s\S]{0,120}pendingInstanceMedia\.push/.test(smSrc),
    "自身材质保留名必须就绪即切 textureName、未就绪登记 pendingInstanceMedia");
  // 默认槽回写要避让**已绑上**的保留名（否则 album2 的异步 then 会把真封面覆盖回占位图），
  // 但保留名还在等时必须写占位图：2026-10-07 前守卫是「登记了就不写」，封面不来时
  // 层永远没有 textureName（3465215190 的 puppet「画」因此被整层跳过）。
  check(/const reservedBound = typeof layer\.textureName === "string" && layer\.textureName\.startsWith\("\$"\);\s*if \(si === 0 && !instUtName && !reservedBound\) \{/.test(smSrc),
    "模型默认贴图回写只避让已绑上的保留名 / 实例绑定；封面未到时先写作者内置贴图占位");
  check(!/!pendingInstanceMedia\.some\(\(p\) => p\.layer === layer\)/.test(smSrc),
    "默认贴图回写不再以「登记了迟到绑定」为拒绝条件（那会让封面不来的层永远无贴图）");
  console.log(`  自身材质保留名：全库 ${totalBaseReserved} 处 / 19 张，3151551777 album 层在案`);
}

// ---------- 6. 图层声音 / 视频纹理控制 ----------
{
  const spyCtl = () => {
    const log = [];
    const ctl = {
      log,
      _playing: false,
      play() {
        log.push("play");
        ctl._playing = true;
      },
      pause() {
        log.push("pause");
        ctl._playing = false;
      },
      stop() {
        log.push("stop");
        ctl._playing = false;
      },
      isPlaying: () => ctl._playing,
      duration: () => 12,
      getCurrentTime: () => 0,
      setCurrentTime() {},
      getRate: () => 1,
      setRate() {},
      getLoop: () => true,
      setLoop() {},
      addEndedCallback() {},
      getVolume: () => 0.8,
      setVolume() {},
    };
    return ctl;
  };

  // getVideoTexture 永不 null；play/stop 打到 layer.videoCtl
  {
    const layer = { name: "健康壁纸", visible: false, videoCtl: spyCtl() };
    const sb = evalObjectScript(
      "export function init() {\n" +
        "  var v = thisLayer.getVideoTexture();\n" +
        "  v.stop();\n" +
        "  v.play();\n" +
        "}\n" +
        "export function update(value) { return value; }\n",
      {},
      { layer },
    );
    check(!!sb, "getVideoTexture 单元沙箱应能构建");
    if (sb) {
      sb.init();
      check(sb.errCount === 0, `getVideoTexture().stop 不应熔断，errCount=${sb.errCount}`);
      check(
        layer.videoCtl.log.join(",") === "stop,play",
        `getVideoTexture 应转发 stop/play，实得 ${layer.videoCtl.log.join(",")}`,
      );
      const again = evalObjectScript(
        "export function init() { shared.handle = thisLayer.getVideoTexture(); }\n" +
          "export function update(value) { return thisLayer.getVideoTexture() === shared.handle; }\n",
        {},
        { layer, shared: {} },
      );
      again.init();
      check(again.callUpdate(true) === true, "同一图层多次 getVideoTexture 应返回同一句柄");
    }
  }

  // thisScene.getLayer(name).play() 打到声音层（2887099508 / 3292361861 点耳朵播语音）
  {
    const voice = {
      name: "语言1",
      soundCtl: spyCtl(),
      soundprops: { startsilent: true, volume: 1, playbackmode: "single" },
    };
    const btn = { name: "1语言" };
    const sb = evalObjectScript(
      "export function cursorClick() { thisScene.getLayer('语言1').play(); }\n",
      {},
      { layer: btn, getSceneLayer: (n) => (n === "语言1" ? voice : null) },
    );
    check(!!sb && sb.hasCursorHook, "声音层 play 沙箱应保留 cursorClick");
    if (sb) {
      sb.callCursor("cursorClick", makeCursorEventVec(0, 0, 0));
      check(
        voice.soundCtl.log.join(",") === "play",
        `getLayer('语言1').play 应打到 soundCtl，实得 ${voice.soundCtl.log.join(",")}`,
      );
    }
  }

  // ISoundLayer.isPlaying() 是方法（官方文档）；属性读走 valueOf，两种写法都不炸
  {
    const ctl = spyCtl();
    const st = evalObjectScript(
      "export function update(value) {\n" +
        "  return thisLayer.isPlaying() ? 1 : 0;\n" +
        "}\n",
      {},
      { layer: { soundCtl: ctl } },
    );
    check(st.callUpdate(0) === 0, `未在播 isPlaying() 应为 false，实得 ${st.callUpdate(0)}`);
    ctl.play();
    check(st.callUpdate(0) === 1, `在播 isPlaying() 应为 true，实得 ${st.callUpdate(0)}`);
  }

  // 宿主源码：startsilent 不得一律 au.play；getVideoTexture 不得恒 null
  {
    const mount = readSceneSources({ includeEditorControls: false });
    const textSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
    check(
      /soundprops\?\.startsilent/.test(mount),
      "scene-mount 必须按 startsilent 决定是否自动 play（2887099508 有 10 层静音起步）",
    );
    check(
      !/延迟启动（startsilent 或默认不立即响）[\s\S]{0,40}au\.play\(\)/.test(mount),
      "scene-mount 不得在注释「延迟启动」后仍一律 au.play（旧 stub 就是这样）",
    );
    check(
      !/getVideoTexture:\s*\(\)\s*=>\s*null/.test(textSrc),
      "getVideoTexture 不得恒返回 null（3292361861 init 里 video.stop() 会熔断）",
    );
    check(
      /AbortError/.test(mount),
      "scene-mount 必须提到 AbortError（切壁纸/预热打断 play 不是解码失败）",
    );
  }

  // 3292361861：真实脚本 init 里 getVideoTexture().stop()，不得熔断
  {
    const id = "3292361861";
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) {
      console.log("  （跳过 3292361861 语料：本机无此壁纸）");
    } else {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const sj = JSON.parse(Buffer.from(getEntry(pkg, "scene.json")).toString("utf8").replace(/^\uFEFF/, ""));
      const pjPath = join(LIB, id, "project.json");
      const pj = fs.existsSync(pjPath) ? JSON.parse(fs.readFileSync(pjPath, "utf8")) : null;
      const scene = parseScene(sj, pj);
      let hit = 0;
      let stopped = 0;
      let melted = 0;
      for (const layer of scene.layers) {
        const scripts = layer.objectScripts;
        if (!scripts) continue;
        for (const def of Object.values(scripts)) {
          if (!def || typeof def.script !== "string" || !def.script.includes("getVideoTexture")) continue;
          hit++;
          layer.videoCtl = spyCtl();
          const errs = [];
          const sb = evalObjectScript(def.script, def.scriptproperties || {}, {
            layer,
            userProperties: {},
            getSceneLayer: (n) => scene.layers.find((l) => l.name === n) || null,
            onError: (e) => errs.push(String(e && e.message)),
          });
          if (!sb) {
            melted++;
            continue;
          }
          sb.init(true);
          if (sb.errCount > 0 || errs.length) melted++;
          if (layer.videoCtl.log.includes("stop") || layer.videoCtl.log.includes("pause")) stopped++;
        }
      }
      check(hit > 0, "3292361861 应至少有一处 getVideoTexture 脚本（用例过期）");
      check(melted === 0, `3292361861 getVideoTexture().stop 熔断 ${melted}/${hit}：${"init TypeError"}`);
      check(stopped > 0, "3292361861 init 必须真正 stop/pause 视频（否则画面一加载就在播）");
    }
  }

  // 2887099508：startsilent 层数 + 点击交互会 play 声音/视频
  {
    const id = "2887099508";
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) {
      console.log("  （跳过 2887099508 语料：本机无此壁纸）");
    } else {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const sj = JSON.parse(Buffer.from(getEntry(pkg, "scene.json")).toString("utf8").replace(/^\uFEFF/, ""));
      const pjPath = join(LIB, id, "project.json");
      const pj = fs.existsSync(pjPath) ? JSON.parse(fs.readFileSync(pjPath, "utf8")) : null;
      const scene = parseScene(sj, pj);
      const silent = scene.layers.filter((l) => l.sound && l.sound.length && l.soundprops && l.soundprops.startsilent);
      check(silent.length >= 8, `2887099508 应有约 10 层 startsilent 声音，实得 ${silent.length}`);
      const byName = new Map(scene.layers.map((l) => [l.name, l]));
      for (const l of scene.layers) {
        if (l.sound && l.sound.length) l.soundCtl = spyCtl();
      }
      const health = byName.get("健康壁纸");
      if (health) health.videoCtl = spyCtl();
      const shared = {};
      const ev = makeCursorEventVec(3000, 1700, 0);
      const userProps = {};
      for (const [k, v] of Object.entries(scene.properties || {})) {
        if (v && typeof v === "object" && "value" in v) userProps[k] = v.value;
      }
      for (const layer of scene.layers) {
        const scripts = layer.objectScripts;
        if (!scripts) continue;
        for (const def of Object.values(scripts)) {
          if (!def || typeof def.script !== "string") continue;
          const sb = evalObjectScript(def.script, def.scriptproperties || {}, {
            layer,
            shared,
            userProperties: userProps,
            getSceneLayer: (n) => byName.get(String(n)) || null,
            onError: () => {},
          });
          if (!sb) continue;
          try {
            sb.init(true);
            sb.applyUserProperties(userProps);
            sb.applyUserProperties({ ...userProps, defaultbgm: 1 });
          } catch {
            /* 混淆反调试脚本可能主动炸掉，不算本项失败 */
          }
          if (!sb.hasCursorHook) continue;
          for (const hook of ["cursorClick", "cursorEnter", "cursorDown"]) {
            try {
              sb.callCursor(hook, ev);
            } catch {
              /* 忽略 */
            }
          }
        }
      }
      const soundPlays = scene.layers.filter(
        (l) => l.soundCtl && l.soundCtl.log && l.soundCtl.log.includes("play"),
      ).map((l) => l.name);
      const videoOps = health && health.videoCtl ? health.videoCtl.log : [];
      check(
        soundPlays.length > 0 || videoOps.length > 0,
        `2887099508 点击交互应触发声音 play 或视频控制，声音=${soundPlays.join(",") || "无"} 视频=${videoOps.join(",") || "无"}`,
      );
    }
  }
}

// ---------- 6b. 壁纸自带音频 → 媒体面板（3151551777） ----------
// 音乐壁纸的 MEDIA 面板显隐挂 mediaPlaybackChanged、歌名挂 mediaPropertiesChanged，
// 但 WE 官方语义自带音频不产生媒体事件 → 面板永久隐藏或停在品牌占位曲。
// createWallpaperAudioMedia 把「脚本显式 play() 的声音层」接成媒体快照。
{
  const {
    songTitleFromLayerName,
    createWallpaperAudioMedia,
  } = await imp("renderer/vendor/we-scene/render/media.js");

  // 层名 → 曲目名
  check(
    songTitleFromLayerName("1.16 Color Your Night.ogg") === "Color Your Night",
    `曲号前缀应剥掉，实际 ${songTitleFromLayerName("1.16 Color Your Night.ogg")}`,
  );
  check(
    songTitleFromLayerName("01. Disconnected.ogg") === "Disconnected",
    `两位曲号前缀应剥掉，实际 ${songTitleFromLayerName("01. Disconnected.ogg")}`,
  );
  check(
    songTitleFromLayerName("2.26 Memories of You -Reload-.ogg") === "Memories of You -Reload-",
    `实际 ${songTitleFromLayerName("2.26 Memories of You -Reload-.ogg")}`,
  );
  check(
    songTitleFromLayerName("Brand New Days -Reload-.ogg") === "Brand New Days -Reload-",
    `无曲号层名应原样保留，实际 ${songTitleFromLayerName("Brand New Days -Reload-.ogg")}`,
  );
  check(
    songTitleFromLayerName("7 clouds.ogg") === "7 clouds",
    `非曲号形态（数字后无分隔/无第二段）不能剥，实际 ${songTitleFromLayerName("7 clouds.ogg")}`,
  );

  const mkAu = () => ({
    paused: true,
    ended: false,
    currentTime: 42.5,
    duration: 213,
    play() {
      this.paused = false;
    },
    pause() {
      this.paused = true;
    },
  });
  const wa = createWallpaperAudioMedia(MEDIA_PLAYBACK, mediaVec3);

  // 未播放：不是当前媒体，回落 simMedia 由宿主 hasCurrent 判定
  const au1 = mkAu();
  const au2 = mkAu();
  wa.register(au1, "1.16 Color Your Night.ogg");
  wa.register(au2, "zapsplat_vehicles_train_metro.mp3");
  check(wa.snapshot.hasMedia === false, "未 markPlayed 前不能宣称 hasMedia");
  check(wa.snapshot.state === MEDIA_PLAYBACK.STOPPED, "未播放时 state 应为 STOPPED");
  check(wa.hasCurrent() === false, "hasCurrent 应为 false（宿主据此回落 simMedia）");

  // 脚本 play() → markPlayed：成为「正在播放」
  au1.play();
  wa.markPlayed(au1);
  check(wa.hasCurrent() === true, "markPlayed 后 hasCurrent 应为 true");
  check(wa.snapshot.hasMedia === true, "播放中 hasMedia 应为 true");
  check(wa.snapshot.title === "Color Your Night", `标题应取层名剥曲号，实际 ${wa.snapshot.title}`);
  check(wa.snapshot.state === MEDIA_PLAYBACK.PLAYING, "播放中 state 应为 PLAYING");
  check(Math.abs(wa.snapshot.position - 42.5) < 1e-9, "position 应读 au.currentTime");
  check(wa.snapshot.duration === 213, "duration 应读 au.duration");
  check(
    typeof wa.snapshot.primaryColor.subtract === "function" &&
      typeof wa.snapshot.primaryColor.multiply === "function",
    "颜色字段必须是带链式方法的 Vec3 实例（语料脚本会 subtract/multiply/add）",
  );
  check(wa.snapshot.thumbnail === "" && wa.snapshot.hasThumbnail === false, "无内嵌封面时 hasThumbnail 应为 false");

  // 首次 diff 派发全量事件：mediaPropertiesChanged.title 是面板歌名的唯一来源
  const firstEvts = diffMediaEvents(null, wa.snapshot);
  const propEvt = firstEvts.find((e) => e.name === "mediaPropertiesChanged");
  check(!!propEvt && propEvt.event.title === "Color Your Night", `首次 diff 应带歌名，实际 ${JSON.stringify(propEvt?.event)}`);
  const playEvt = firstEvts.find((e) => e.name === "mediaPlaybackChanged");
  check(!!playEvt && playEvt.event.state === MEDIA_PLAYBACK.PLAYING, "首次 diff 应带 PLAYING（面板显隐脚本靠它点亮）");

  // pause → PAUSED（保持 current，面板不收）
  au1.pause();
  check(wa.snapshot.state === MEDIA_PLAYBACK.PAUSED, "au.paused 应映射 PAUSED");
  // stop → 清空 current → STOPPED + hasMedia false（面板收起）
  wa.markStopped(au1);
  check(wa.snapshot.state === MEDIA_PLAYBACK.STOPPED && wa.snapshot.hasMedia === false, "markStopped 后应回 STOPPED");

  // skipNext 按登记顺序循环，停前一首播下一首
  au1.play();
  wa.markPlayed(au1);
  wa.skipNext();
  check(au1.paused === true, "skipNext 应停掉上一首");
  check(au2.paused === false, "skipNext 应播下一首");
  check(wa.snapshot.title === "zapsplat_vehicles_train_metro", `skipNext 后标题应切到下一首，实际 ${wa.snapshot.title}`);

  // 放完（playbackmode=single）→ STOPPED
  au2.ended = true;
  au2.paused = true;
  check(wa.snapshot.state === MEDIA_PLAYBACK.STOPPED, "ended 应映射 STOPPED（一次性曲目放完面板该收）");

  // duration NaN（元数据未到）必须落 0，不能 NaN 毒化 diff/进度条
  const au3 = mkAu();
  au3.duration = NaN;
  wa.register(au3, "x.ogg");
  wa.markPlayed(au3);
  check(wa.snapshot.duration === 0, `duration NaN 应落 0，实际 ${wa.snapshot.duration}`);

  // 接线：soundCtl.play/stop 必须带 markPlayed/markStopped；自动开播路径不得带；
  // currentMediaDriver 的回落链必须包含壁纸音频
  const smSrc = readSceneSources({ includeEditorControls: false });
  const shellSrc = fs.readFileSync(join(ROOT, "renderer/src/shell.ts"), "utf8");
  check(
    (smSrc.match(/wallpaperAudio\.markPlayed\(au\)/g) || []).length === 1,
    "soundCtl.play 应恰好调用一次 markPlayed（自动开播路径不得调用）",
  );
  check((smSrc.match(/wallpaperAudio\.markStopped\(au\)/g) || []).length === 1, "soundCtl.stop 应调用 markStopped");
  // 释放系统「正在播放」槽位：媒体元素只要还挂着 src 就占着系统媒体会话（暂停 /
  // muted / 增益归零都不放手），只有 removeAttribute("src") + load() 才当场释放。
  // 预览页占住槽位 → 媒体桥读到的是「WebWallGL 编辑器」而不是用户播放器 → 封面全丢。
  check(
    /const unloadSound = \(au: HTMLAudioElement\) => \{[\s\S]{0,700}?au\.removeAttribute\("src"\);[\s\S]{0,200}?au\.load\(\)/.test(smSrc),
    "声音层必须有 unloadSound（removeAttribute('src') + load()）来释放系统媒体会话",
  );
  check(
    /if \(soundArmed\.has\(au\)\) unloadSound\(au\)/.test(smSrc),
    "soundCtl.stop 必须对「可听过」的元素卸 src 释放槽位",
  );
  check(
    /else if \(soundArmed\.has\(au\)\) \{\s*unloadSound\(au\);/.test(smSrc) &&
      /if \(v > 0\) \{\s*soundArmed\.add\(au\);/.test(smSrc),
    "setSceneVolume：v>0 记 armed、转静音卸 src；从未可听过的元素不动（不打断自带播放面板）",
  );
  // 暂停同样要交还槽位：paused 的元素仍占着系统条目（实测只把状态写成 paused），
  // 所以 soundCtl.pause 与引擎 pauseImpl/resumeImpl 也必须 release/reclaim。
  check(
    /pause\(\) \{\s*soundWant\.delete\(au\);\s*au\.pause\(\);[\s\S]{0,300}?if \(soundArmed\.has\(au\)\) unloadSound\(au\);/.test(smSrc),
    "soundCtl.pause 也必须卸 src（暂停的元素仍占着系统「正在播放」槽位）",
  );
  check(
    /releaseSlots: \(\) => \{\s*for \(const au of soundAudios\) if \(soundArmed\.has\(au\)\) unloadSound\(au\);/.test(smSrc) &&
      /reclaimSlots: \(\) => \{[\s\S]{0,200}?reloadSound\(au\);/.test(smSrc),
    "sceneAudio 必须暴露 releaseSlots / reclaimSlots（暂停交还、恢复装回）",
  );
  check(
    /playingAudios\.push\(au\);[\s\S]{0,200}?au\.pause\(\);[\s\S]{0,200}?rt\.sceneAudio\?\.releaseSlots\?\.\(\)/.test(smSrc) &&
      /rt\.sceneAudio\?\.reclaimSlots\?\.\(\);[\s\S]{0,200}?for \(const au of playingAudios\) void au\.play\(\)/.test(smSrc),
    "引擎 pauseImpl 必须 releaseSlots、resumeImpl 必须在重新 play 前 reclaimSlots",
  );
  check(
    /releaseSlots\?: \(\) => void;/.test(shellSrc) && /reclaimSlots\?: \(\) => void;/.test(shellSrc),
    "shell.ts Runtime.sceneAudio 类型必须声明 releaseSlots/reclaimSlots",
  );
  check(/wallpaperAudio\.register\(au, layer\.name/.test(smSrc), "声音图层装配应登记进壁纸音频媒体源");
  check(
    /wallpaperAudio\.hasCurrent\(\) \? wallpaperAudio : null\) \?\? simMedia/.test(smSrc),
    "currentMediaDriver 回落链应为 liveMediaOverride ?? mediaSource ?? 壁纸音频 ?? simMedia",
  );
}

// ---------- 7. 媒体壁纸走公共库入口（video / gif / image） ----------
//
// 下游 wallpaperEM 报的缺口：库入口只产出 web/scene 两种 type，dispatch 里那条
// video 分支从 api/mount.ts 永远走不到。但**只加分流会让 mount() 永久挂起** ——
// api/mount.ts 等的是 Promise.race([onFirstFrame, onError])，而 media.ts 当时对
// 这两个钩子的引用数都是 0：成功不 resolve、失败也不 reject，调用方连
// 「还在加载」和「已经死了」都区分不了。所以这一节把四件事一起钉住。
{
  const mountTs = fs.readFileSync(join(ROOT, "renderer/src/api/mount.ts"), "utf8");
  const sourceTs = fs.readFileSync(join(ROOT, "renderer/src/api/source.ts"), "utf8");
  const typesTs = fs.readFileSync(join(ROOT, "renderer/src/api/types.ts"), "utf8");
  const mediaTs = fs.readFileSync(join(ROOT, "renderer/src/media.ts"), "utf8");
  const dispatchTs = fs.readFileSync(join(ROOT, "renderer/src/dispatch.ts"), "utf8");

  // --- 分流：库入口必须能产出 dispatch 认识的媒体 type ---
  check(
    /"video"/.test(dispatchTs) && /mountMedia/.test(dispatchTs),
    "dispatch.ts 应把 video/gif/image 路由到 mountMedia",
  );
  // **执行真实的 resolveMountConfig**，不是拿正则看形状。
  // 正则版本在故意改坏时不会红：把 `mediaProjectType(project)` 短路成 `null`
  // 之后，函数定义与 `type: mediaType` 那一行都还在源码里，断言照样匹配得到。
  // 这正是本仓库反复踩过的「断言只看形状不看语义」——所以这里抽真函数跑。
  {
    const esbuild = await import("esbuild");
    // 抽 resolveMountConfig 及其依赖（mediaProjectType / isWebProject /
    // ensureSceneCanvas / normalizeFit / MEDIA_TYPES），去掉 import 行后
    // 单独编译执行：这样跑的是真实现，改坏必红。
    const sliceStart = mountTs.indexOf("function isWebProject");
    const sliceEnd = mountTs.indexOf("/**\n * 同步创建实例");
    const slice = mountTs.slice(sliceStart, sliceEnd);
    check(slice.length > 0, "抽不到 resolveMountConfig 及其依赖的源码片段");
    // normalizeFit / workshopIdFromSourceKey / sniffMediaType 来自其它模块；抽离时内联同语义
    const shims = `
function normalizeFit(fit) {
  if (fit === "fit") return "contain";
  if (fit === "fill") return "cover";
  return fit === "contain" || fit === "stretch" ? fit : "cover";
}
function workshopIdFromSourceKey(key) {
  if (typeof key !== "string" || !key) return undefined;
  const seg = key.replace(/[?#].*$/, "").replace(/\\/+$/, "").split(/[/\\\\]/).pop() ?? "";
  return /^\\d+$/.test(seg) ? seg : undefined;
}
function sniffMediaType(url) {
  if (typeof url !== "string" || !url) return null;
  let path = url;
  const hash = path.indexOf("#");
  if (hash >= 0) path = path.slice(0, hash);
  const q = path.indexOf("?");
  if (q >= 0) path = path.slice(0, q);
  const seg = path.split("/").pop() || "";
  const dot = seg.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = seg.slice(dot + 1).toLowerCase();
  if (ext === "gif") return "gif";
  if (/^(mp4|webm|mov|m4v|mkv)$/.test(ext)) return "video";
  if (/^(png|jpe?g|webp|bmp|svg)$/.test(ext)) return "image";
  return null;
}
`;
    const out = await esbuild.transform(
      shims + slice + "\nexport { resolveMountConfig, mediaProjectType };\n",
      { loader: "ts", format: "esm", target: "es2022" },
    );
    const tmp = join(ROOT, "scripts", `.tmp-media-mount-${process.pid}.mjs`);
    fs.writeFileSync(tmp, out.code);
    let mod = null;
    try {
      mod = await import(pathToFileURL(tmp).href + `?t=${Date.now()}`);
    } catch (e) {
      check(false, `resolveMountConfig 片段无法执行: ${e && e.message}`);
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* 忽略 */
      }
    }
    if (mod?.resolveMountConfig) {
      // 极简 DOM 替身：只需要 ensureSceneCanvas 能走通
      const mkCanvas = () => ({
        __canvas: true,
        style: {},
        setAttribute() {},
        clientWidth: 300,
        clientHeight: 200,
      });
      const el = {
        style: {},
        appendChild() {},
        querySelector: () => null,
      };
      globalThis.HTMLCanvasElement = class {};
      globalThis.getComputedStyle = () => ({ position: "relative" });
      globalThis.document = { createElement: () => mkCanvas() };

      const srcOf = (project, extra) => ({
        key: "https://cdn.example/wp/3122339805",
        scenePkg: async () => new ArrayBuffer(0),
        project: async () => project,
        ...extra,
      });

      // ① project.type=video + mediaEntry → 必须产出 video 与该 URL
      const vcfg = await mod.resolveMountConfig(el, {
        source: srcOf({ type: "video", file: "scene.mp4" }, {
          mediaEntry: async () => ({ url: "https://cdn.example/wp/x/scene.mp4" }),
        }),
      });
      check(
        vcfg.type === "video" && vcfg.src === "https://cdn.example/wp/x/scene.mp4",
        `video 壁纸应产出 type=video 与 mediaEntry 的 URL，实得 type=${vcfg.type} src=${vcfg.src}`,
      );

      // ② 无 mediaEntry 时用 {key}/{project.file} 兜底
      const gcfg = await mod.resolveMountConfig(el, {
        source: srcOf({ type: "gif", file: "anim.gif" }),
      });
      check(
        gcfg.type === "gif" && gcfg.src === "https://cdn.example/wp/3122339805/anim.gif",
        `gif 应回退 {key}/{file}，实得 type=${gcfg.type} src=${gcfg.src}`,
      );

      // ③ 既无 mediaEntry 也无 file → 必须抛错，不能猜文件名发必然 404 的请求
      let threw = "";
      try {
        await mod.resolveMountConfig(el, { source: srcOf({ type: "video" }) });
      } catch (e) {
        threw = String(e && e.message);
      }
      check(
        /无法解析资源 URL/.test(threw),
        `缺 mediaEntry 与 project.file 时应抛「无法解析资源 URL」，实得: ${threw || "未抛错"}`,
      );

      // ④ 不能误伤既有两条路径
      const scfg = await mod.resolveMountConfig(el, { source: srcOf({ type: "scene" }) });
      check(scfg.type === "scene", `scene 壁纸仍应产出 type=scene，实得 ${scfg.type}`);
      // issue #20：autoQuality 是「自动降档」开关，必须原样穿过这个白名单；
      // 丢了它，scene-mount 的 `cfg.autoQuality !== false` 会恒真（调用方关不掉）。
      const acfg = await mod.resolveMountConfig(el, { source: srcOf({ type: "scene" }), autoQuality: false });
      check(acfg.autoQuality === false,
        `resolveMountConfig 必须原样透传 autoQuality:false（实得 ${JSON.stringify(acfg.autoQuality)}）`);
      const acfgOn = await mod.resolveMountConfig(el, { source: srcOf({ type: "scene" }), autoQuality: true });
      check(acfgOn.autoQuality === true,
        `resolveMountConfig 必须原样透传 autoQuality:true（实得 ${JSON.stringify(acfgOn.autoQuality)}）`);
      const wcfg = await mod.resolveMountConfig(el, {
        source: srcOf({ type: "web", file: "index.html" }, {
          webEntry: async () => ({ url: "https://cdn.example/wp/index.html" }),
        }),
      });
      check(wcfg.type === "web", `web 壁纸仍应产出 type=web，实得 ${wcfg.type}`);
      // issue #21：webSandbox 也必须穿过这个白名单 —— 丢了它，web.ts 的
      // `cfg.webSandbox !== "legacy"` 恒真，内层 iframe 永远严格档（Origin: null），
      // 显式 legacy 的同源素材一律 401。
      const legacyCfg = await mod.resolveMountConfig(el, {
        source: srcOf({ type: "web", file: "index.html" }),
        webSandbox: "legacy",
      });
      check(legacyCfg.webSandbox === "legacy",
        `resolveMountConfig 必须原样透传 webSandbox:"legacy"（实得 ${JSON.stringify(legacyCfg.webSandbox)}）`);
      const strictCfg = await mod.resolveMountConfig(el, {
        source: srcOf({ type: "web", file: "index.html" }),
        webSandbox: "strict",
      });
      check(strictCfg.webSandbox === "strict",
        `resolveMountConfig 必须原样透传 webSandbox:"strict"（实得 ${JSON.stringify(strictCfg.webSandbox)}）`);
      // issue #24：本机素材档位也必须穿过这个白名单 —— 丢了它，scene-mount →
      // installLocalAssets 拿到的恒 undefined → 生产缺省 off 绑死字体通路，
      // WE 内置字体（pkg 不内嵌、只在官方 assets/fonts）静默回落 sans-serif。
      const fontsCfg = await mod.resolveMountConfig(el, {
        source: srcOf({ type: "scene" }),
        localAssets: "fonts",
      });
      check(fontsCfg.localAssets === "fonts",
        `resolveMountConfig 必须原样透传 localAssets:"fonts"（实得 ${JSON.stringify(fontsCfg.localAssets)}）`);
      const offCfg = await mod.resolveMountConfig(el, {
        source: srcOf({ type: "scene" }),
        localAssets: "off",
      });
      check(offCfg.localAssets === "off",
        `resolveMountConfig 必须原样透传 localAssets:"off"（实得 ${JSON.stringify(offCfg.localAssets)}）`);
      // 无 project.json（大量真实壁纸如此）也不能被误判成媒体
      const ncfg = await mod.resolveMountConfig(el, { source: srcOf(null) });
      check(ncfg.type === "scene", `无 project.json 时应走 scene，实得 ${ncfg.type}`);
    }
  }

  // --- 取址：Source 要有媒体入口，httpSource 要实现它 ---
  check(/mediaEntry\?\(/.test(typesTs), "api/types.ts 的 Source 必须声明 mediaEntry");
  check(/async mediaEntry\(/.test(sourceTs), "httpSource 必须实现 mediaEntry");
  // 媒体没有 index.html 那样的惯例文件名：缺 file 必须返回 null 让 mount 如实报错，
  // 不能猜一个名字发必然 404 的请求，再把那个 404 当成根因写进错误里
  check(
    /return file \? \{ url: `\$\{base\}\/\$\{file\}` \} : null/.test(sourceTs),
    "httpSource.mediaEntry 缺 project.file 时必须返回 null（不得猜默认文件名）",
  );

  // --- 库化契约：四个钩子缺任一个，mount() 就落不了地 ---
  check(
    /rt\.onFirstFrame/.test(mediaTs),
    "media.ts 必须触发 rt.onFirstFrame（否则媒体壁纸 mount() 永久挂起、onReady 永不触发）",
  );
  check(
    /rt\.onError\?\.\(/.test(mediaTs),
    "media.ts 失败路径必须触发 rt.onError（否则失败时 mount() 也不 reject）",
  );
  check(
    /rt\.onSceneInfo/.test(mediaTs),
    "media.ts 必须报告 rt.onSceneInfo（否则 instance.info 恒为 null）",
  );
  check(
    /cfg\.canvas instanceof HTMLCanvasElement/.test(mediaTs),
    "media.ts 必须支持调用方传入的 canvas（只 appendChild 到 rt.wrap 时库形态下画布永不入 DOM）",
  );
  // 嵌入式画布的 backing store 必须按 CSS 尺寸折算：裸 innerWidth 会让
  // 300×200 的嵌入画布拿到 1920×1080 的缓冲区
  const mmStart = mediaTs.indexOf("export function mountMedia");
  const mmEnd = mediaTs.indexOf("function mountVideoDom");
  const mountMediaBody = mmStart >= 0 && mmEnd > mmStart ? mediaTs.slice(mmStart, mmEnd) : "";
  check(mountMediaBody.length > 0, "找不到 mountMedia 的函数体");
  check(
    !/Math\.round\(innerWidth \*/.test(mountMediaBody),
    "mountMedia 不得用裸 innerWidth 定 backing store（嵌入式画布会拿到窗口尺寸）",
  );
  check(
    /clientWidth \|\| window\.innerWidth/.test(mountMediaBody),
    "mountMedia 必须优先用 canvas 的 CSS 尺寸（clientWidth || window.innerWidth）",
  );
}

// ---------- 8. 音频与指针注入接到公共库 ----------
//
// 两者的运行时能力早就有、且在整页渲染器（window.__wp）里跑了很久，缺的只是
// 公共库入口没接出来：MountOptions.audio 在 1.0.0 就公开了却零引用，
// SceneInstance 上也没有任何指针注入方法。
{
  const mountTs = fs.readFileSync(join(ROOT, "renderer/src/api/mount.ts"), "utf8");
  const typesTs = fs.readFileSync(join(ROOT, "renderer/src/api/types.ts"), "utf8");
  const sceneTs = readSceneSources({ includeEditorControls: false });
  const mainTs = fs.readFileSync(join(ROOT, "renderer/src/main.ts"), "utf8");

  // --- 音频 ---
  check(
    /rt\.audioBridge\s*=/.test(mountTs),
    "api/mount.ts 必须把 MountOptions.audio 接到 rt.audioBridge（否则 audio 是死字段）",
  );
  check(
    /setAudio\(src: AudioSource \| null\)/.test(typesTs),
    "SceneInstance 必须声明 setAudio（宿主频谱通道常在 mount() 之后才就绪）",
  );
  check(/setAudio\(src: AudioSource \| null\)/.test(mountTs), "api/mount.ts 必须实现 setAudio");
  // 只在选项里显式出现 audio 时才覆盖：否则 load() 换场景会把 setAudio()
  // 装好的宿主源冲回 null（挂载选项里本来就没有 audio 这一项）
  check(
    /"audio" in o/.test(mountTs),
    'wireOptions 必须用 `"audio" in o` 判定（无条件覆盖会让 load() 冲掉 setAudio 装的源）',
  );
  // 消费端仍在（留给日后改 scene-mount 的人）
  check(/rt\.audioBridge\?\.\(\)/.test(sceneTs), "scene-mount.ts 必须每帧拉一次 rt.audioBridge");

  // --- 指针 ---
  // 1.3.9 起签名带滚轮修饰键 mods（可选第四位），断言要兼容超集签名
  check(
    /pushPointer\(u: number, v: number, buttons\?: number(, mods\?: number)?\)/.test(typesTs),
    "SceneInstance 必须声明 pushPointer（桌面壁纸在 underlay 层收不到鼠标，只能靠宿主推）",
  );
  check(/pointerLeave\(\): void/.test(typesTs), "SceneInstance 必须声明 pointerLeave");
  check(
    /rt\.pointerCtl\?\.push\(\{ u, v, buttons(, mods)? \}\)/.test(mountTs),
    "api/mount.ts 的 pushPointer 必须映射到 rt.pointerCtl.push",
  );
  check(
    /rt\.pointerCtl\?\.leave\(\)/.test(mountTs),
    "api/mount.ts 的 pointerLeave 必须映射到 rt.pointerCtl.leave",
  );
  // 与 __wp 同签名是刻意的：下游从整页渲染器迁到库时代码不用改
  check(
    /pushPointer\(u: number, v: number, buttons\?: number(, mods\?: number)?\)/.test(mainTs),
    "main.ts 的 __wp.pushPointer 签名应与 SceneInstance.pushPointer 保持一致",
  );
}

// ---------- 9. 媒体来源、类型嗅探、媒体流 API（1.3.0 四项） ----------
//
// 这一节全部**抽真函数执行**，不用正则看形状：上一轮的教训是把
// `mediaProjectType(project)` 短路成 null 之后，函数定义与 `type: mediaType`
// 那行都还在源码里，正则断言照绿而缺陷已复现。
{
  const esbuild = await import("esbuild");
  const tmpFiles = [];
  const bundleTo = async (entry, name) => {
    const out = await esbuild.build({
      entryPoints: [join(ROOT, entry)],
      bundle: true, write: false, format: "esm", platform: "neutral", target: "es2022",
    });
    const p = join(ROOT, "scripts", `.tmp-vm-${name}-${process.pid}.mjs`);
    fs.writeFileSync(p, out.outputFiles[0].text);
    tmpFiles.push(p);
    return pathToFileURL(p).href;
  };

  try {
    const srcUrl = await bundleTo("renderer/src/api/source.ts", "source");
    const src = await import(srcUrl + `?t=${Date.now()}`);

    // --- 9a. 扩展名嗅探真值表 ---
    const sniff = src.sniffMediaType;
    check(typeof sniff === "function", "source.ts 必须导出 sniffMediaType");
    if (typeof sniff === "function") {
      const T = [
        ["a.mp4", "video"], ["a.MP4", "video"], ["x/y/b.webm", "video"],
        ["clip.mov", "video"], ["c.gif", "gif"], ["d.png", "image"],
        ["e.jpeg", "image"], ["f.avif", "image"], ["/abs/pic.WEBP", "image"],
        // query / hash 必须先剥掉：签名 URL 在真实 CDN 上极常见，
        // 对整串取后缀会拿到 "mp4?token=…" 这种永远匹配不上的东西
        ["g.mp4?token=abc&Expires=1", "video"], ["h.png#frag", "image"],
        ["i.mp4?a=1#b", "video"],
        // 认不出的必须返回 null（宁可落回 scene，也不要嗅出一个必定黑屏的类型）
        ["no-ext", null], ["j.mkv", null], ["k.txt", null], ["", null],
      ];
      for (const [input, want] of T) {
        const got = sniff(input);
        check(got === want, `sniffMediaType(${JSON.stringify(input)}) 应为 ${want}，实得 ${got}`);
      }
    }

    // --- 9b. mediaSource 工厂 ---
    const mediaSource = src.mediaSource;
    check(typeof mediaSource === "function", "source.ts 必须导出 mediaSource");
    if (typeof mediaSource === "function") {
      const s1 = mediaSource("https://cdn/a.mp4");
      const p1 = await s1.project();
      check(p1 && p1.type === "video", `mediaSource(URL) 应嗅出 video，实得 ${JSON.stringify(p1)}`);
      const e1 = await s1.mediaEntry();
      check(e1 && e1.url === "https://cdn/a.mp4", "mediaSource.mediaEntry 应返回原 URL");
      // scenePkg 必须抛明确错误，不能返回空字节假装成功：那样失败会推迟到
      // pkg 解析阶段报成「魔数不对」，与真因（这压根不是场景壁纸）差太远
      let threw = "";
      try { await s1.scenePkg(); } catch (e) { threw = String(e && e.message); }
      check(/scene\.pkg/.test(threw), `mediaSource.scenePkg 应抛明确错误，实得: ${threw || "未抛错"}`);
      // 显式 type 跳过嗅探
      const s2 = mediaSource("https://cdn/whatever", { type: "image" });
      const p2 = await s2.project();
      check(p2 && p2.type === "image", "mediaSource 的显式 type 应生效");
      // 本地 File：objectURL 必须能被 dispose 回收，否则每换一次壁纸泄漏几十 MB
      const revoked = [];
      const created = [];
      globalThis.URL = globalThis.URL || {};
      const origCreate = globalThis.URL.createObjectURL;
      const origRevoke = globalThis.URL.revokeObjectURL;
      globalThis.URL.createObjectURL = (b) => { const u = "blob:fake/" + created.length; created.push(u); return u; };
      globalThis.URL.revokeObjectURL = (u) => revoked.push(u);
      try {
        const fakeFile = { name: "movie.mp4", size: 1234, lastModified: 42, type: "video/mp4" };
        const s3 = mediaSource(fakeFile);
        const p3 = await s3.project();
        check(p3 && p3.type === "video", `mediaSource(File) 应按 blob.type 判定 video，实得 ${JSON.stringify(p3)}`);
        const e3 = await s3.mediaEntry();
        check(created.length === 1 && e3.url === created[0], "mediaSource(File) 应走 createObjectURL");
        s3.dispose();
        check(revoked.length === 1 && revoked[0] === created[0],
          `mediaSource(File).dispose() 必须 revoke objectURL（否则每换一次壁纸泄漏一个 blob），实得 revoked=${revoked.length}`);
        check(typeof s3.key === "string" && /movie\.mp4/.test(s3.key), "mediaSource(File) 应有稳定 key");
      } finally {
        globalThis.URL.createObjectURL = origCreate;
        globalThis.URL.revokeObjectURL = origRevoke;
      }
    }

    // --- 9c. createMediaSource：补全 18 字段且颜色必须可链式调用 ---
    const msUrl = await bundleTo("renderer/src/api/media-source.ts", "mediasrc");
    const ms = await import(msUrl + `?t=${Date.now()}`);
    check(typeof ms.createMediaSource === "function", "必须导出 createMediaSource");
    if (typeof ms.createMediaSource === "function") {
      const m = ms.createMediaSource(
        { title: "夜航星", artist: "相位迁移", playing: true, position: 30, duration: 212,
          lyrics: [[0, "第一行"], [20, "第二行"], [60, "第三行"]] },
        { skipNext() { this.called = true; } },
      );
      const s = m.snapshot;
      const need = ["hasMedia","state","title","artist","album","albumArtist","position","duration",
        "hasThumbnail","primaryColor","secondaryColor","tertiaryColor","textColor",
        "highContrastColor","trackIndex","lyrics","lyricLine","lyricIndex"];
      const missing = need.filter((k) => !(k in s));
      check(missing.length === 0, `createMediaSource 快照缺字段: ${missing.join(",")}`);
      check(s.title === "夜航星" && s.state === 1, "createMediaSource 应保留传入字段");
      // 歌词行按 position 定位（30s → 第二行）
      check(s.lyricLine === "第二行" && s.lyricIndex === 1,
        `歌词行应按 position 定位，实得 ${s.lyricLine}/${s.lyricIndex}`);
      // **颜色必须能链式调用**：语料脚本写 c.subtract(o).multiply(t).add(o)，
      // 给普通数组会 TypeError 熔断整个脚本（症状是「换歌后整层不见了」）
      for (const key of ["primaryColor","secondaryColor","tertiaryColor","textColor","highContrastColor"]) {
        const c = s[key];
        check(c && typeof c.subtract === "function" && typeof c.multiply === "function"
          && typeof c.add === "function", `${key} 必须是可链式调用的颜色实例（不能是数组/字面量）`);
      }
      const mixed = s.primaryColor.subtract(s.secondaryColor).multiply(0.5).add(s.secondaryColor);
      check(mixed && Number.isFinite(mixed.x), "颜色链式运算应返回有限数值");
      // set() 后快照重建
      m.set({ title: "新歌", position: 65 });
      check(m.snapshot.title === "新歌" && m.snapshot.lyricLine === "第三行",
        "set() 后快照与歌词行应重算");
    }
  } finally {
    for (const p of tmpFiles) { try { fs.unlinkSync(p); } catch { /* 忽略 */ } }
  }

  // --- 9d. 接线面（这几条查的是「有没有接」，行为由上面的真执行覆盖）---
  const mountTs = fs.readFileSync(join(ROOT, "renderer/src/api/mount.ts"), "utf8");
  const typesTs = fs.readFileSync(join(ROOT, "renderer/src/api/types.ts"), "utf8");
  const sceneTs = readSceneSources({ includeEditorControls: false });
  const webTs = fs.readFileSync(join(ROOT, "renderer/src/web.ts"), "utf8");
  const mediaTs = fs.readFileSync(join(ROOT, "renderer/src/media.ts"), "utf8");

  // scene 与 web 必须读同一个 rt.mediaSource（"只维护一套 driver"），
  // 且必须**每次读取时重新选**——装配期定死会让 mount() 之后的 setMedia() 永不生效
  // （web 侧一直是逐帧 pick，scene 侧 1.3.3 才补上）。
  check(/const currentMediaDriver = \(\)(?::\s*any)?[\s\S]{0,160}rt\.mediaSource/.test(sceneTs),
    "scene-mount.ts 必须以「每次读取重新选」的方式取 rt.mediaSource（装配期定死会让 setMedia 在场景壁纸上无效）");
  check(!/let mediaDriver[^\n]*=[^\n]*rt\.mediaSource/.test(sceneTs),
    "scene-mount.ts 不得把 rt.mediaSource 一次性捕获进局部变量");
  check(/=[^\n]*rt\.mediaSource[^\n]*\?\?/.test(webTs) || /rt\.mediaSource as WebMediaDriver/.test(webTs),
    "web.ts 必须读 rt.mediaSource（两侧共用同一 driver）");
  check(/"media" in o/.test(mountTs),
    'wireOptions 必须用 `"media" in o` 判定（无条件覆盖会让 load() 冲掉 setMedia 装的源）');
  check(/setMedia\(src: MediaSource \| null\)/.test(typesTs), "SceneInstance 必须声明 setMedia");
  check(/readonly media: MediaControl/.test(typesTs), "SceneInstance 必须声明 media 控制面");

  // 真实封面：宿主给了 snapshot.thumbnail 就必须透传给网页壁纸，
  // 不能拿取色渐变块把它盖掉（那样壁纸永远显示不出真专辑图）
  check(/thumbnail\?: string/.test(typesTs),
    "MediaSnapshot 应声明可选 thumbnail（宿主传真实封面的通道）");
  check(/snap\.thumbnail/.test(webTs),
    "web.ts 的 thumbDataUrlFromSnap 必须优先用 snap.thumbnail（真实封面）");
  // 回落路径不能删：语料里 `img.src = e.thumbnail` 拿到空串会显示破图
  check(/createLinearGradient/.test(webTs),
    "web.ts 仍需保留渐变占位图作回落（宿主没有真封面时）");
  // 推进的必须是当前 driver，不能写死 simMedia（注入源就收不到 update）
  check(!/else simMedia\.update\(t\)/.test(sceneTs),
    "scene 渲染循环不得写死推进 simMedia（注入的 driver 会收不到 update）");
  check(/currentMediaDriver\(\)[\s\S]{0,120}\.update\(t\)/.test(sceneTs),
    "scene 渲染循环必须推进当前生效的 media driver（currentMediaDriver()）");

  // 媒体壁纸的音量控制
  check(/rt\.sceneAudio\s*=/.test(mediaTs),
    "media.ts 必须设 rt.sceneAudio（否则 setVolume 对视频壁纸完全无效）");
  check(/\.muted\s*=/.test(mediaTs) && /\.volume\s*=/.test(mediaTs),
    "media.ts 的音量控制必须同时写 volume 与 muted（<video muted> 下改 volume 无效）");

  // <video> 频谱自动接管：**必须 connect(destination)**，否则视频直接静音
  check(/createMediaElementSource/.test(mediaTs), "media.ts 应从 <video> 取频谱");
  const specStart = mediaTs.indexOf("function attachVideoSpectrum");
  const specBody = specStart >= 0 ? mediaTs.slice(specStart, mediaTs.indexOf("\n}", specStart)) : "";
  check(specBody.length > 0, "找不到 attachVideoSpectrum 函数体");
  check(/connect\(\s*ctx\.destination\s*\)/.test(specBody),
    "频谱接管必须 connect(ctx.destination)：createMediaElementSource 会把音频从默认输出摘走，不接回去视频就彻底没声了");
  check(/if \(rt\.audioBridge\) return/.test(specBody),
    "宿主已 setAudio 注入时不得抢占（显式注入优先）");

  // Source.dispose 要真的被调用
  check(/source\?\.dispose\?\.\(\)/.test(mountTs) || /prev\.dispose\?\.\(\)/.test(mountTs),
    "destroy()/load() 必须调用 Source.dispose（否则 mediaSource(File) 的 blob 泄漏）");
}

// ---------- 10. 生命周期：挂载语义与资源释放（1.3.3 审计） ----------
{
  const mountTs = fs.readFileSync(join(ROOT, "renderer/src/api/mount.ts"), "utf8");
  const shellTs = fs.readFileSync(join(ROOT, "renderer/src/shell.ts"), "utf8");
  const mediaTs = fs.readFileSync(join(ROOT, "renderer/src/media.ts"), "utf8");
  const sceneTs = fs.readFileSync(join(ROOT, "renderer/src/scene/loop.ts"), "utf8");
  const sceneAudioSrc = fs.readFileSync(join(ROOT, "renderer/src/scene/audio.ts"), "utf8");
  const webTs = fs.readFileSync(join(ROOT, "renderer/src/web.ts"), "utf8");

  // --- autoplay:false 不得在装配前置 paused ---
  // scene/media 的 kickLoop 遇 rt.paused 直接返回，渲染循环一帧不跑，
  // 唯一触发 onFirstFrame 的地方永远到不了 → mount() 既不 resolve 也不 reject，
  // **永久挂起**。正解是照常装配、出完首帧再 pause。
  check(!/rt\.paused = o\.autoplay === false/.test(mountTs),
    "applyOptions 不得在 mountWallpaper 之前把 autoplay:false 置成 paused（scene/media 会一帧不跑，mount() 永久挂起）");
  check(/if \(o\.autoplay === false\) instance\.pause\(\)/.test(mountTs),
    "autoplay:false 必须在首帧之后再 pause（拿到的是「已就绪但静止在第一帧」）");
  // onFirstFrame 必须在 render() **完成之后**触发：放在调用之前会早一帧落地，
  // 调用方拿到实例时画布还是空的；autoplay:false 紧接着 pause()，画面就永远
  // 停在一片 clearcolor（实测暂停时整幅读数是均匀的 178，没有任何内容）。
  // 还必须排在 `if (disposed || rt.paused) return` 早退之前，否则同样漏掉。
  for (const [name, src] of [["scene/loop.ts", sceneTs], ["media.ts", mediaTs]]) {
    const ff = src.indexOf("rt.onFirstFrame) {");
    // 从 ff 反查：包含它的那个 .then( 与其前置 .render( —— 不能正向 indexOf，
    // 装配区新增的异步 .then(（loadTex 等）会把「第一个 .then」抢走，让 early
    // 误命中渲染循环起始的那句早退（1.3.7 挂过一次）。
    const then = src.lastIndexOf(".then(", ff);
    const render = src.lastIndexOf(".render(", then);
    const earlyRe = /if \(!forced && \(rt\.paused \|\| occlPaused\(rt\)\)\)|if \(disposed \|\| rt\.paused[^)]*\)\) return;|if \(disposed \|\| rt\.paused\) return;/g;
    earlyRe.lastIndex = ff;
    const em = earlyRe.exec(src);
    const early = em ? em.index : -1;
    check(render > 0 && then > render && ff > then,
      `${name} 的 onFirstFrame 必须在 render().then 内触发（放在 render 之前会早一帧，autoplay:false 拿到空画布）`);
    check(early > 0 && ff < early,
      `${name} 的 onFirstFrame 必须排在 disposed/paused 早退之前（否则 autoplay:false 永远等不到）`);
  }

  // --- clear() 的三条纪律 ---
  const clearStart = shellTs.indexOf("export function clear(");
  const clearEnd = shellTs.indexOf("\n}", clearStart);
  const clearBody = clearStart >= 0 ? shellTs.slice(clearStart, clearEnd) : "";
  check(clearBody.length > 0, "找不到 clear() 函数体");
  // ① 链式清理抛出不得中断整条 teardown（否则漏一个 WebGL 上下文 + 一批 blob）
  check(/try \{\s*rt\.sceneCleanup\(\)/.test(clearBody),
    "clear() 调用 rt.sceneCleanup 必须包 try/catch（一环抛出会跳过 renderer.dispose 与 revokeObjectURL）");
  // ② 壁纸级释放必须在 clear 就排空，不能只在 destroyRuntime
  //    （换壁纸走的是 clear；不排 = 每换一次视频壁纸泄漏一个 AudioContext）
  //    断言要求**真的取出并置空**，不能只匹配名字：注释里也写这个词。
  check(/=\s*rt\.wallpaperDisposers\s*\?\?\s*\[\]/.test(clearBody)
    && /rt\.wallpaperDisposers = \[\]/.test(clearBody),
    "clear() 必须真正排空 wallpaperDisposers（换壁纸走 clear，不排就累积 AudioContext）");
  // ③ 媒体控制面属于刚拆掉的场景，不清会让 instance.media 指向已销毁的沙箱
  check(/rt\.mediaCtl = undefined/.test(clearBody), "clear() 必须重置 rt.mediaCtl");
  // 实例级监听（cover 窥视）必须活到 destroy，不能被 clear 一起排掉
  check(!/rt\.disposers = \[\]/.test(clearBody),
    "clear() 不得排空实例级 rt.disposers（cover 窥视监听要活到 destroy）");

  // --- 异步启动期间被拆掉：实况句柄必须仍被释放 ---
  // startLiveSystem 是异步的（首轮轮询 + SSE 建立），时长不可控；释放槽必须
  // **同步登记**，等 await 回来再挂的清理，在"启动期间换了壁纸"这一路上没人会调
  for (const [name, src] of [["scene/audio.ts", sceneAudioSrc], ["web.ts", webTs]]) {
    check(/liveSlot/.test(src),
      `${name} 的 liveSystem 释放必须同步登记（启动期间换壁纸会漏掉 dispose，句柄跨壁纸泄漏）`);
    check(/liveSlot\.dead/.test(src),
      `${name} 必须在 await 回来后检查 liveSlot.dead（已拆掉就立刻 dispose，不要接线）`);
  }

  // --- 视频频谱的 AudioContext 释放要幂等且不误伤宿主注入 ---
  check(/if \(rt\.audioBridge === bridge\) rt\.audioBridge = null/.test(mediaTs),
    "频谱释放只能撤「自己装的那个」bridge（宿主可能在此期间 setAudio 换了源）");
  check(/wallpaperDisposers/.test(mediaTs),
    "media.ts 的 AudioContext/监听必须登记到 wallpaperDisposers（挂 disposers 只有 destroy 才排）");

  // --- 调试出口不得跨场景残留 ---
  // __textures 持有每张贴图的 CPU 侧 RGBA 缓冲、__scene 持有全部已解析图层，
  // 不清就等于每种壁纸类型各钉住一份上一次的完整场景图
  check(/clearSceneDebugGlobals/.test(shellTs),
    "shell.ts 应有 clearSceneDebugGlobals（__scene/__textures 等持有整张场景图，必须随拆场景清掉）");
  const clearBody2 = (() => {
    const at = shellTs.indexOf("export function clear(");
    return at < 0 ? "" : shellTs.slice(at, shellTs.indexOf("\n}", at));
  })();
  check(/clearSceneDebugGlobals\((rt)?\)/.test(clearBody2),
    "clear() 必须调用 clearSceneDebugGlobals");
  for (const g of ["__scene", "__textures", "__sceneLayers"]) {
    check(shellTs.includes(`"${g}"`), `调试出口清理表应包含 ${g}`);
  }
}

// ---------- 6c. 封面/元数据优先级：外部真实 > 模拟测试 > 壁纸内置（2388299037） ----------
{
  const smSrc = readSceneSources({ includeEditorControls: false });
  // ① mip 链：真实封面上传只写 level 0 而 mipmap 不重建时，缩小的封面 quad 会
  // 三线性采到挂载期占位封面的旧 mip —— 真实封面已上传、画面却一直是占位图
  // （「歌曲封面不显示」的真身，实机手工 generateMipmap 后立刻显形）。
  const mipCount = (smSrc.match(/gl\.generateMipmap\(gl\.TEXTURE_2D\)/g) || []).length;
  check(
    mipCount >= 2,
    `封面上传必须重建 mip 链（当前/上一张各一次），实得 ${mipCount} 处 generateMipmap`,
  );
  const uploadIdx = smSrc.indexOf("const uploadThumbnailBitmap");
  const firstTexImage = smSrc.indexOf("gl.texImage2D(", uploadIdx);
  const firstMip = smSrc.indexOf("gl.generateMipmap(gl.TEXTURE_2D)", uploadIdx);
  check(
    uploadIdx >= 0 && firstMip > firstTexImage && firstMip - firstTexImage < 900,
    "generateMipmap 必须紧跟封面 texImage2D（间距 <900 字符）",
  );
  // ② 媒体源门槛：外部源没在播（hasMedia=false）时不占用驱动位 → 按优先级回落测试源
  check(/const hasLiveMedia = \(drv: any\)/.test(smSrc), "外部媒体源应按 hasMedia 门控");
  check(
    /hasLiveMedia\(liveMediaOverride\)\s*\?\s*liveMediaOverride/.test(smSrc),
    "currentMediaDriver 必须对 liveMediaOverride 做 hasMedia 门控",
  );
  check(
    /hasLiveMedia\(rt\.mediaSource\)\s*\?\s*\(rt\.mediaSource as [^)]+\)/.test(smSrc),
    "currentMediaDriver 必须对 rt.mediaSource 做 hasMedia 门控",
  );
  // ③ 测试封面只在媒体启用时注册：禁用媒体 → 保留名无内容 → 回落内置封面
  check(
    /tracks\.length && mediaSim\.enabled/.test(smSrc),
    "模拟测试封面只能在 mediaSim.enabled 时注册（否则内置封面不可达）",
  );
  // ④ 内置封面回落：parse 记录被覆盖的原槽贴图 → 预载 → 渲染端在保留名无内容时使用
  const parseSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/scene/parse.js"), "utf8");
  check(/textureFallbacks/.test(parseSrc), "parse 必须记录被保留名覆盖的原槽贴图");
  check(
    /textureFallbacks\[i\] = base\[i\]/.test(parseSrc),
    "parse 的 textureFallbacks 应存原槽名",
  );
  check(
    /p\.textureFallbacks \|\| \[\]/.test(smSrc),
    "效果贴图预载必须包含 textureFallbacks（否则回落名查不到纹理）",
  );
  const rSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/renderer.js"), "utf8");
  check(
    /ov\.textureFallbacks/.test(rSrc) && /textures\.get\(nm\)\) continue/.test(rSrc),
    "渲染端必须在保留名解析不到内容时回落到内置封面",
  );
  // 回落判定的是「纹素表里查不到这个名字」，**不是**「名字以 $ 开头」：
  // `usertextures` 同样能把槽绑到场景属性上（`{name:"custombackground"}`，
  // 属性类型 file/scenetexture），原槽贴图也在 textureFallbacks 里。
  // 只认 `$` 时属性槽落 resolveTextureName 的 whiteTex 兜底，而 blend 效果
  // 的 BLENDMODE 0 = Normal 会把它当**白色输入**整屏刷白（2067939514）。
  check(
    !/nm\.charCodeAt\(0\) !== 36/.test(rSrc),
    "回落不能只认 $ 保留名：usertextures 也可以绑场景属性（2067939514 custombackground）",
  );
  // 真正绑纹理的那一路必须直接用 mergedTex（回落就写在 mergedTex 上）。
  // 曾经的形状是「mergedTex 里回落、绑定循环按 mp/ov.textures 再推一遍」——
  // 回落对绑定完全无效（$ 保留名的第三级封面同样落不到画面上）。
  check(
    /let name = mergedTex\[ti\] !== undefined/.test(rSrc),
    "纹理绑定必须用 mergedTex 取槽名（回落只写进 mergedTex 时绑定这一路拿不到）",
  );
  // 真实语料：2067939514 的 blend 槽绑 custombackground，原槽是 pkg 内那张背景图
  {
    const id = "2067939514";
    const p = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(p)) {
      console.log("  （跳过 2067939514 语料：本机无此壁纸）");
    } else {
      const pkg = parsePkg(fs.readFileSync(p));
      const sj = JSON.parse(Buffer.from(getEntry(pkg, "scene.json")).toString("utf8"));
      const solid = (sj.objects || []).find((o) => o.name === "Solid" && (o.effects || []).length);
      const pass = solid && solid.effects[0].passes[0];
      check(
        !!pass && (pass.usertextures || []).some((u) => {
          const name = u && typeof u === "object" ? u.name : u;
          return name === "custombackground";
        }),
        "2067939514 的背景层必须把槽绑到 custombackground 属性（语料前提）",
      );
      check(
        !!pass && pass.textures[1] === "882671 (1)",
        "2067939514 原槽必须是包内那张自定义背景贴图（回落目标）",
      );
      const scene = parseScene(sj, null);
      const layer = scene.layers.find((l) => l.name === "Solid" && l.effects && l.effects.length);
      const parsedPass = layer && layer.effects[0].passes[0];
      check(
        parsedPass && parsedPass.textures[1] === "custombackground" &&
          parsedPass.textureFallbacks && parsedPass.textureFallbacks[1] === "882671 (1)",
        "parse 必须把属性名放进 textures、原槽贴图放进 textureFallbacks",
      );
      check(
        !!getEntry(pkg, "materials/882671 (1).tex"),
        "回落目标必须在包内真实存在（贴图名含空格与括号，别按路径解析）",
      );
    }
  }
}

// ---------- 6d. 用户图片槽：跨层合成回落 + 装配/热更取图（3243449890） ----------
// 场景壁纸的「选一张自定义图」属性（`type: "scenetexture"`）在 scene.json 里写成
// pass 级 `usertextures`，属性值是壁纸目录下的相对路径。两条链路此前都是断的：
//   ① 装配期预载读的是 liveUserProps（作者默认值，属性一律 ""），而宿主下发值
//      （pendingWire）要等装配末尾那一轮 applyLiveProps —— 带覆盖启动也按空值加载；
//   ② 热更链路只搬 visible/color/alpha/scale 那几类，**完全不碰贴图**：用户选完图
//      画面照旧是原槽贴图（3243449890 的四块三角选完图一动不动）。
{
  const parseSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/scene/parse.js"), "utf8");
  check(
    /userTextureNames\[i\] = name/.test(parseSrc),
    "parse 必须记录被 usertextures 顶掉的槽名（装配期靠它认用户图片槽）",
  );
  const smSrc = readSceneSources({ includeEditorControls: false });
  // ① 装配期：先把宿主已下发的值并进属性表，再排贴图预载任务
  const earlyMerge = smSrc.indexOf("if (pendingWire) {");
  const firstPreload = smSrc.indexOf("texJobs.push(loadTex(");
  check(
    earlyMerge >= 0 && /mergeUserPropertyValues\(\(scene as [^)]+\)\.properties/.test(smSrc),
    "装配期必须先把 pendingWire 并进属性表（否则带覆盖启动按空值加载贴图）",
  );
  check(
    earlyMerge >= 0 && firstPreload > 0 && earlyMerge < firstPreload,
    "属性合并必须早于贴图预载任务入队",
  );
  check(
    /const propTexSlots = new Set<string>\(\)/.test(smSrc) &&
      /propTexSlots\.add\(tn\)/.test(smSrc),
    "用户图片槽必须登记进 propTexSlots（供热更重取图）",
  );
  // ② 热更：数值没变不动、清空删条目回落原槽、新值重新取图
  check(
    /for \(const name of propTexSlots\) \{\s*\n\s*if \(name in changed\) void refreshPropTexture\(name\);/.test(smSrc),
    "applyLiveProps 必须对变化的用户图片槽调用 refreshPropTexture",
  );
  check(
    /if \(propTexLoadedValue\.get\(name\) === next\) return;/.test(smSrc),
    "热更重取图要带「值没变就返回」：宿主整表重发属性时不白删白建 GL 纹理",
  );
  check(
    /textures\.delete\(name\);/.test(smSrc) && /refs <= 1/.test(smSrc),
    "清空图片槽要删纹理表条目（回落作者原槽贴图），共用条目不得重复 deleteTexture",
  );
  // ③ 真实语料前提：3243449890 的四块三角绑同一个 scenetexture 属性，原槽是
  //    「背景蒙版」的跨层合成图 —— 用户没选图时那才是该显示的画面
  {
    const id = "3243449890";
    const p = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(p)) {
      console.log("  （跳过 3243449890 语料：本机无此壁纸）");
    } else {
      const pkg = parsePkg(fs.readFileSync(p));
      const sj = JSON.parse(Buffer.from(getEntry(pkg, "scene.json")).toString("utf8").replace(/^﻿/, ""));
      const bound = (sj.objects || []).filter((o) =>
        (o.effects || []).some((e) =>
          (e.passes || []).some((pp) =>
            (pp.usertextures || []).some((u) => (u && typeof u === "object" ? u.name : u) === "newproperty58"),
          ),
        ),
      );
      check(bound.length >= 4, `3243449890 应有 4 块三角绑 newproperty58，实得 ${bound.length}`);
      check(
        bound.every((o) => {
          const pp = o.effects[0].passes[0];
          return pp.textures[1] === "_rt_imageLayerComposite_16613_a";
        }),
        "3243449890 三角槽的原槽必须是背景蒙版的合成图（回落到它才是原版观感）",
      );
      const project = JSON.parse(fs.readFileSync(join(LIB, id, "project.json"), "utf8"));
      const def = project.general.properties.newproperty58;
      check(
        def && def.type === "scenetexture" && def.value === "",
        "newproperty58 应是默认值为空的 scenetexture 属性（空值即走合成图回落）",
      );
      const scene = parseScene(sj, project);
      const layer = scene.layers.find((l) => l.name === "主三角");
      const parsedPass = layer && layer.effects[0].passes[0];
      check(
        parsedPass && parsedPass.textures[1] === "newproperty58" &&
          parsedPass.textureFallbacks && parsedPass.textureFallbacks[1] === "_rt_imageLayerComposite_16613_a" &&
          parsedPass.userTextureNames && parsedPass.userTextureNames[1] === "newproperty58",
        "parse 必须把 newproperty58 放进 textures/userTextureNames、合成图放进 textureFallbacks",
      );
      console.log(
        `   用户图片槽：3243449890 的 ${bound.length} 块三角绑 newproperty58（scenetexture，默认空）→ 原槽为背景蒙版合成图`,
      );
    }
  }
}

// ---------- 11. 媒体按钮点击 → 播放控制（3794460976 音乐控制接入 / 控制反转） ----------
//
// 现象：3794460976「蓝屏大肥鱼」Now Playing 组件的 ▶/⏮/⏭ 点了没反应。根因是
// 内容级三重缺陷（详见 vendor/media-buttons.js 文件头）：组件按钮走
// `openUserShortcut("newproperty12/13/14")` 而本壁纸把属性建成 bool（同组件
// 3582294895/3584071721 是 usershortcut，默认空绑定）、暂停图标的调用被作者
// 注释、渲染器的快捷方式执行器没有宿主实现。修法 = 点击推断成播放控制 +
// 控制源与显示源分离（执行面走注入的 mediaControl：测试台 media-bridge /
// 宿主 setMedia 源 / 离线模拟）。
//
// 三条不变量：
//   ① 推断只认组件按钮：真实语料 4 键 → 4 动作，名字闸门 + openUserShortcut
//      锚点闸门各自能红（自带播放列表壁纸的 playerplay 绝不能被劫持）；
//   ② 控制源选择**不读 snapshot.hasMedia**（空播点播放要打到注入源）；
//   ③ scene-mount 真接线：click 派发循环调推断、callDriver 走 pickControlDriver，
//      注入候选覆盖两条路径（`setMedia` 源自带控制方法 / `__wp.setMediaControl`
//      单独注入 —— iframe 宿主的数据面与控制面生命周期不同，见 shell.ts 的说明）。
{
  const EXPECT_NAMES = {
    PlayerPlayBold2: "play",
    PlayerPauseBold2: "pause",
    "Previous song": "skipPrevious",
    "Next song": "skipNext",
  };
  const COMPONENT_IDS = ["3794460976", "3582294895", "3584071721"];

  // --- ①a 真实语料：同组件三张壁纸的按钮必须各推断出一个动作、四种动作齐 ---
  for (const id of COMPONENT_IDS) {
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) {
      console.log(`   媒体按钮：语料 ${id} 不在本机库，跳过（其余判据不受影响）`);
      continue;
    }
    let sj;
    try {
      const parsed = parsePkg(fs.readFileSync(pkgPath));
      const e = getEntry(parsed, "scene.json");
      if (!e) continue;
      sj = JSON.parse(Buffer.from(e).toString("utf8"));
    } catch {
      continue;
    }
    const found = {};
    for (const o of sj.objects || []) {
      // 走生产同一条路：名字 + srcObject 收集脚本源（layerScriptSources）
      const act = mediaButtonActionForLayer({ name: o.name, srcObject: o });
      if (act) found[o.name] = act;
    }
    const actions = Object.values(found).sort();
    check(
      actions.length === 4 &&
        actions.join(",") === "pause,play,skipNext,skipPrevious",
      `${id} 的媒体按钮应恰好推断出4个动作（play/pause/skipPrevious/skipNext），实得 ${JSON.stringify(found)}`,
    );
    check(
      Object.keys(found).every((n) => /^(player(play|pause)bold\d*|(previous|next)\s*song)$/i.test(n)),
      `${id} 不应认出组件之外的图层名：${Object.keys(found).join(",")}`,
    );
    if (id === "3794460976") {
      for (const [n, act] of Object.entries(EXPECT_NAMES)) {
        check(found[n] === act, `3794460976 的「${n}」应推断为 ${act}，实得 ${found[n]}`);
      }
      // 暂停图标的 cursorClick 被作者注释掉，锚点只在注释文本里 —— 必须照样认出，
      // 否则播放中可见的那个图标（唯一可点的）永远点不出暂停。
      check(found["PlayerPauseBold2"] === "pause", "3794460976 暂停图标（脚本被注释）必须仍推断出 pause");
      console.log(`   媒体按钮：3794460976 四键 → ${JSON.stringify(found)}`);
    }
  }

  // --- ①b 负例：两道闸门各自能红 ---
  const clickOnly = ["export function cursorClick(event) { playTrack(); }"].join("\n");
  const shortcutClick = ["export function cursorClick(event) {", "  engine.openUserShortcut('bplay');", "}"].join("\n");
  check(mediaButtonAction("playerplay", [shortcutClick]) === null, "名字不在组件模式内必须 null（自带播放列表壁纸不可劫持）");
  check(mediaButtonAction("Play Icon", [shortcutClick]) === null, "Play Icon（3219510589 展示组件）不得被认成控制");
  check(mediaButtonAction("Tnext+", [shortcutClick]) === null, "Tnext+（3662790108）不得被认成控制");
  check(mediaButtonAction("Next", [shortcutClick]) === null, "泛化短名 Next 不得被认成控制");
  check(mediaButtonAction("Next song", [clickOnly]) === null, "名字对但无 openUserShortcut 锚点必须 null");
  check(mediaButtonAction("PlayerPauseBold2", []) === null, "名字对但脚本源为空必须 null");
  check(mediaButtonAction(null, [shortcutClick]) === null, "无图层名必须 null");
  // 真实负例：另一套音乐播放器（自带播放列表，2847470774 的 playerplay 挂着
  // cursorClick → playTrack）—— 名字闸门必须把它挡在外面
  {
    const p = join(LIB, "2847470774", "scene.pkg");
    if (fs.existsSync(p)) {
      try {
        const parsed = parsePkg(fs.readFileSync(p));
        const e = getEntry(parsed, "scene.json");
        const sj = e ? JSON.parse(Buffer.from(e).toString("utf8")) : null;
        const pl = sj && (sj.objects || []).find((o) => o.name === "playerplay");
        if (pl) {
          check(
            mediaButtonActionForLayer({ name: pl.name, srcObject: pl }) === null,
            "2847470774 playerplay（自带播放列表）必须推断为 null",
          );
        }
      } catch {
        /* 语料解析失败不阻断（负例是加固不是主判据） */
      }
    }
  }

  // --- ② 控制源选择：不读 hasMedia、无控制方法的源不得当选 ---
  {
    const ctl = (tag) => ({
      __tag: tag,
      snapshot: { hasMedia: false },
      play() {},
      pause() {},
      playPause() {},
      skipNext() {},
      skipPrevious() {},
    });
    const live = ctl("live");
    check(pickControlDriver(live, null, "display") === live, "实况注入源必须是控制源首选");
    const injected = ctl("injected");
    check(pickControlDriver(null, injected, "display") === injected, "无实况时宿主注入源应成为控制源");
    const metaOnly = { snapshot: { hasMedia: true } };
    check(
      pickControlDriver(null, metaOnly, "display") === "display",
      "只有元数据（无控制方法）的注入源不得当控制源，应回落显示源",
    );
    check(pickControlDriver(null, null, "display") === "display", "两者皆缺时回落显示源（壁纸音频/模拟兜底）");
    check(pickControlDriver(null, null, null) === null, "全空返回 null");
    // 敌意对象：读到 snapshot 就抛 —— 钉死「控制源选择不得看 hasMedia」
    const hostile = {
      get snapshot() {
        throw new Error("pickControlDriver 不得读 snapshot（那是显示语义）");
      },
      playPause() {},
    };
    let threw = null;
    try {
      pickControlDriver(hostile, null, "display");
    } catch (e) {
      threw = e;
    }
    check(threw === null, `控制源选择不得读 snapshot.hasMedia：${threw && threw.message}`);
    check(hasMediaControl({ play() {} }) === true, "有 play 方法即算有控制能力");
    check(hasMediaControl({ snapshot: { hasMedia: true } }) === false, "只有快照不算控制能力");
    check(hasMediaControl(null) === false, "null 无控制能力");
  }

  // --- ③ 接线：scene-mount 真的把推断与控制源接上了 ---
  {
    const smSrc = readSceneSources({ includeEditorControls: false });
    check(
      /for \(const l of plan\.click\) \{/.test(smSrc) &&
        /mediaButtons\.mediaButtonActionForLayer\(l\)/.test(smSrc),
      "dispatchCursor 的 click 派发循环必须调用媒体按钮推断（音乐控制接入的落点）",
    );
    check(
      /mediaButtons\.pickControlDriver\(liveMediaOverride, injectedControlSource\(\), currentMediaDriver\(\)\)/.test(smSrc),
      "控制源必须走 pickControlDriver（控制反转：实况注入 > 宿主注入 > 显示源）",
    );
    // 宿主控制面两条注入路径都要认（iframe 宿主用 setMediaControl 单独注入 ——
    // setMedia(null) 之后控制仍在位是它的全部意义）：
    check(
      /mediaButtons\.hasMediaControl\(rt\.mediaSource\)/.test(smSrc) &&
        /mediaButtons\.hasMediaControl\(rt\.mediaHostCtl\)/.test(smSrc),
      "控制源候选必须覆盖 setMedia 源自带方法 + __wp.setMediaControl 单独注入两条路径",
    );
    check(
      /const drv = controlMediaDriver\(\);/.test(smSrc),
      "callDriver 必须用 controlMediaDriver —— 改回 currentMediaDriver 会让空播点播放去切模拟曲",
    );
    // 推断产出的四个动作必须都打得到 mediaControl 的方法
    for (const k of ["skipNext", "skipPrevious", "play", "pause"]) {
      check(
        new RegExp(`${k}: \\(\\) => callDriver\\("${k}"\\)`).test(smSrc),
        `mediaControl.${k} 必须存在（推断动作的执行落点）`,
      );
    }
    const vendorSrc = fs.readFileSync(join(ROOT, "renderer/src/vendor.ts"), "utf8");
    check(
      /mediaButtonsMod/.test(vendorSrc) && /, mediaButtons,/.test(vendorSrc),
      "vendor.ts 必须导出 mediaButtons（scene-mount 的取用点）",
    );
    // 控制面的宿主注入面（iframe 宿主靠它接后端；缺失时按名调用静默 no-op）：
    //   main.ts `__wp.setMediaControl` → web.ts `webSetMediaControl` → shell.ts `mediaHostCtl`。
    const wSrc = fs.readFileSync(join(ROOT, "renderer/src/web.ts"), "utf8");
    const mSrc = fs.readFileSync(join(ROOT, "renderer/src/main.ts"), "utf8");
    const shSrc = fs.readFileSync(join(ROOT, "renderer/src/shell.ts"), "utf8");
    check(
      /export function webSetMediaControl/.test(wSrc) && /rt\.mediaHostCtl =/.test(wSrc),
      "web.ts 必须提供 webSetMediaControl（写入 mediaHostCtl）",
    );
    check(
      /setMediaControl\(controls: Record<string, unknown> \| null\): void;/.test(mSrc) &&
        /setMediaControl\(controls: Record<string, unknown> \| null\) \{\s*webSetMediaControl\(rt, controls\);/.test(mSrc),
      "main.ts 必须暴露 __wp.setMediaControl（契约面，见 verify-arch 的 REQUIRED_WP）",
    );
    check(/mediaHostCtl\?:/.test(shSrc), "shell.ts 必须声明 Runtime.mediaHostCtl（控制面存档位）");
  }
}

// ---------- 12. 在线封面源：播放器不给封面时的兜底（host/artwork-online.ts） ----------
{
  // 实测：汽水音乐只写 Now Playing 的标题/歌手，不提供 ArtworkData（Chromium 的
  // mediaSession.metadata.artwork 也不会变成 MediaRemote 的封面）⇒ 只能按歌名+歌手
  // 去公开曲库补一张。这组判据锁三件事：默认开 / 可关、不匹配就不贴图、只缓存真图片。
  const { build } = await import("esbuild");
  const out = await build({
    entryPoints: [join(ROOT, "host/artwork-online.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  const tmp = join(ROOT, "scripts", `.tmp-artwork-${process.pid}.mjs`);
  fs.writeFileSync(tmp, out.outputFiles[0].text);
  let art;
  try {
    art = await import(pathToFileURL(tmp).href);
  } finally {
    fs.unlinkSync(tmp);
  }

  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2_000, 7)]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2_000, 3)]);
  const imgRes = (buf, mime = "image/jpeg") => ({
    ok: true,
    status: 200,
    headers: { get: (n) => (String(n).toLowerCase() === "content-type" ? mime : null) },
    json: async () => ({}),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  });
  const jsonRes = (payload) => ({
    ok: true,
    status: 200,
    headers: { get: (n) => (String(n).toLowerCase() === "content-type" ? "application/json" : null) },
    json: async () => payload,
    arrayBuffer: async () => new ArrayBuffer(0),
  });
  const badRes = { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
  const stub = () => {
    const calls = [];
    const reqs = [];
    const routes = new Map();
    return {
      calls,
      reqs,
      routes,
      f: async (url, init) => {
        calls.push(url);
        reqs.push({ url, method: init?.method, body: init?.body });
        if (!routes.has(url)) throw new Error(`未预期的请求：${url}`);
        return routes.get(url);
      },
    };
  };

  // 12a. 开关：默认开，显式关闭才关（照抄 forbidden 里的「不许用启发式代替作者意图」同理：兜底必须可关）
  check(art.onlineArtworkEnabled({}) === true, "在线封面默认开启（旧行为：播放器不给就永远没有封面）");
  for (const v of ["0", "off", "false", "no", "OFF"]) {
    check(art.onlineArtworkEnabled({ WE_ONLINE_ARTWORK: v }) === false, `WE_ONLINE_ARTWORK=${v} 必须关闭在线封面`);
  }
  check(art.onlineArtworkEnabled({ WE_ONLINE_ARTWORK: "1" }) === true, "WE_ONLINE_ARTWORK=1 保持开启");

  // 12b. 匹配：歌名相等 2 / 互为子串 1 / 歌手命中 +0.5；对不上一律 0
  check(art.matchScore("忘了", "AKA时空恋人", "忘了", "AKA时空恋人") === 2.5, "歌名+歌手全等 = 2.5 分");
  check(art.matchScore("忘了 (R&B氛围版)", "AKA时空恋人", "忘了", "AKA时空恋人") === 2.5, "歌名的括号注记必须先归一化掉再比对");
  check(art.matchScore("忘了", "", "忘了 (Live)", "") === 2, "无歌手信息时按歌名匹配即可");
  check(art.matchScore("忘了", "AKA时空恋人", "别的歌", "AKA时空恋人") === 0, "歌名不同 = 0 分");
  const picked = art.pickBest({ title: "忘了", artist: "AKA时空恋人" }, [
    { title: "忘了", artist: "别人", url: "u-noartist" },
    { title: "忘了", artist: "AKA时空恋人", url: "u-exact" },
    { title: "忘了你", artist: "AKA时空恋人", url: "u-prefix" },
  ]);
  check(picked && picked.url === "u-exact" && picked.score === 2.5, "pickBest 选歌名+歌手都命中的那张");
  check(
    art.pickBest({ title: "忘了", artist: "AKA" }, [{ title: "别的歌", artist: "AKA", url: "u" }]) === null,
    "歌名对不上就返回 null（宁可没封面，也不贴别首歌的图）",
  );

  // 12c. 字节校验：只认真图片
  check(art.sniffImageMime(jpeg) === "image/jpeg" && art.sniffImageMime(png) === "image/png", "JPEG / PNG 魔数识别");
  check(art.sniffImageMime(Buffer.from("<html>nope</html>".repeat(200))) === null, "HTML 错误页不得当封面");

  // 12d. 多店铺汇总：华语曲目只在 TW 店铺能查到（CN 实测返回空），且翻唱版歌手不同
  //      只能排在正版之后 —— 所以必须「全查 + 按分排序」，不能谁先返回就用谁。
  const term = encodeURIComponent("AKA时空恋人 忘了");
  const twUrl = `https://itunes.apple.com/search?term=${term}&entity=song&limit=8&country=TW`;
  const usUrl = `https://itunes.apple.com/search?term=${term}&entity=song&limit=8&country=US`;
  const bigUrl = "https://is1.mzstatic.com/image/thumb/x/600x600bb.jpg";
  const r1 = stub();
  r1.routes.set(
    twUrl,
    jsonRes({
      results: [
        { trackName: "忘了", artistName: "AKA时空恋人", artworkUrl100: "https://is1.mzstatic.com/image/thumb/x/100x100bb.jpg" },
        { trackName: "忘了 (Live)", artistName: "别人", artworkUrl100: "https://is1.mzstatic.com/image/thumb/y/100x100bb.jpg" },
      ],
    }),
  );
  r1.routes.set(usUrl, jsonRes({ resultCount: 0, results: [] }));
  r1.routes.set(`https://api.deezer.com/search?q=${term}&limit=8`, jsonRes({ data: [] }));
  r1.routes.set(bigUrl, imgRes(jpeg));
  const hit1 = await art.lookupOnlineArtwork({ title: "忘了", artist: "AKA时空恋人" }, { fetchImpl: r1.f });
  check(!!hit1 && hit1.provider === "itunes" && hit1.mime === "image/jpeg" && hit1.data.length === jpeg.length, "iTunes 命中：返回图片字节与 mime");
  check(r1.calls.includes(twUrl) && r1.calls.includes(usUrl), "iTunes 必须同时查 TW 与 US 店铺（CN 店铺查不到华语曲目）");
  check(!r1.calls.some((u) => u.includes("country=CN")), "不得再查实测返回空的 CN 店铺");
  check(r1.calls.filter((u) => u === bigUrl).length === 1 && !r1.calls.some((u) => u.includes("100x100bb")), "只下载 600x600 大图，且同一张不重复下载");

  // 12e. 首选候选的图下载失败 → 用次优候选 / Deezer 兜底
  const dzCover = "https://cdn-images.dzcdn.net/images/cover/x/1000x1000-000000-80-0-0.jpg";
  const r2 = stub();
  r2.routes.set(twUrl, jsonRes({ results: [{ trackName: "忘了", artistName: "AKA时空恋人", artworkUrl100: "https://is1.mzstatic.com/image/thumb/z/100x100bb.jpg" }] }));
  r2.routes.set(usUrl, jsonRes({ resultCount: 0, results: [] }));
  r2.routes.set("https://is1.mzstatic.com/image/thumb/z/600x600bb.jpg", badRes);
  r2.routes.set(
    `https://api.deezer.com/search?q=${term}&limit=8`,
    jsonRes({ data: [{ title: "忘了", artist: { name: "AKA时空恋人" }, album: { cover_xl: dzCover } }] }),
  );
  r2.routes.set(dzCover, imgRes(png, "image/png"));
  const hit2 = await art.lookupOnlineArtwork({ title: "忘了", artist: "AKA时空恋人" }, { fetchImpl: r2.f });
  check(!!hit2 && hit2.provider === "deezer" && hit2.mime === "image/png", "首选候选的图下不来时必须回落到下一个源");

  // 12e2. 华语独立音乐：iTunes / Deezer 全空时，网易云（POST cloudsearch）必须接住
  const neteaseUrl = "https://music.163.com/api/cloudsearch/pc";
  const neCover = "http://p2.music.126.net/0iDI54NMlaPIQN2QCppcCw==/109951173729227270.jpg";
  const neBig = "https://p2.music.126.net/0iDI54NMlaPIQN2QCppcCw==/109951173729227270.jpg?param=600y600";
  const r5 = stub();
  r5.routes.set(twUrl, jsonRes({ resultCount: 0, results: [] }));
  r5.routes.set(usUrl, jsonRes({ resultCount: 0, results: [] }));
  r5.routes.set(`https://api.deezer.com/search?q=${term}&limit=8`, jsonRes({ data: [] }));
  r5.routes.set(
    neteaseUrl,
    jsonRes({
      result: {
        songs: [
          { name: "忘了", ar: [{ name: "AKA时空恋人" }], al: { picUrl: neCover } },
          { name: "别的歌", ar: [{ name: "别人" }], al: { picUrl: "http://p2.music.126.net/other==/1.jpg" } },
        ],
      },
    }),
  );
  r5.routes.set(neBig, imgRes(png, "image/png"));
  const hit5 = await art.lookupOnlineArtwork({ title: "忘了", artist: "AKA时空恋人" }, { fetchImpl: r5.f });
  const neReq = r5.reqs.find((r) => r.url === neteaseUrl);
  check(!!hit5 && hit5.provider === "netease", "iTunes / Deezer 都查不到时必须由网易云接住（华语独立音乐覆盖率最好）");
  check(!!neReq && neReq.method === "POST" && String(neReq.body ?? "").includes(`s=${term}`), "网易云查询必须是 POST，且关键词在表单体里（含 type/limit）");
  check(r5.calls.includes(neBig) && !r5.calls.includes(neCover), "网易云封面必须换成 https + 600y600 再下载（原图是 120×120 缩略）");

  // 12f. 失败与边界：不抛异常、不伪造、空歌名不联网
  const down = { f: async () => { throw new Error("network down"); } };
  check((await art.lookupOnlineArtwork({ title: "忘了", artist: "A" }, { fetchImpl: down.f })) === null, "全部源失败 → null（不抛异常、不伪造封面）");
  let calledEmpty = 0;
  const emptyStub = { f: async () => { calledEmpty++; throw new Error("x"); } };
  check((await art.lookupOnlineArtwork({ title: "   " }, { fetchImpl: emptyStub.f })) === null && calledEmpty === 0, "空歌名不联网");

  // 12g. 磁盘缓存：往返 / 过期 / 损坏 / 假图片
  const cacheDir = join(ROOT, "scripts", `.tmp-artwork-cache-${process.pid}`);
  const env = { WE_ARTWORK_CACHE_DIR: cacheDir };
  const key = art.onlineArtworkCacheKey({ title: "忘了 (R&B氛围版)", artist: "AKA时空恋人", album: "X" });
  check(
    key === art.onlineArtworkCacheKey({ title: "忘了", artist: "AKA 时空恋人", album: "x" }),
    "缓存键按归一化歌名+歌手+专辑生成（同一首写成两种样子也命中同一张）",
  );
  await art.writeOnlineArtworkCache(key, { data: jpeg, mime: "image/jpeg", provider: "itunes", matched: "忘了 — AKA时空恋人", url: bigUrl }, { env });
  const back = await art.readOnlineArtworkCache(key, { env });
  check(!!back && back.data.equals(jpeg) && back.provider === "cache", "在线封面磁盘缓存往返（重启不再联网）");
  check((await art.readOnlineArtworkCache(key, { env, maxAgeMs: -1 })) === null, "缓存过期即视为未命中");
  await art.writeOnlineArtworkCache(key, { data: Buffer.alloc(2_000, 1), mime: "image/jpeg", provider: "itunes", matched: "", url: "" }, { env });
  check((await art.readOnlineArtworkCache(key, { env })) === null, "缓存里没有图片魔数 → 拒绝（不把错误页当封面）");
  fs.writeFileSync(art.onlineArtworkCacheFile(key, env), "{ not json");
  check((await art.readOnlineArtworkCache(key, { env })) === null, "缓存损坏不炸：当未命中重查");
  fs.rmSync(cacheDir, { recursive: true, force: true });

  // 12h. 宿主接线：system-live 必须在「播放器没给封面」这一支走在线源，并把标志翻起来
  const liveSrc = fs.readFileSync(join(ROOT, "host/system-live.ts"), "utf8");
  check(
    /\} else \{\s*\/\/ 播放器不给封面[\s\S]{0,160}?void refreshOnlineArtwork\(snap\);/.test(liveSrc),
    "system-live：播放器没给封面这一支必须发起在线封面查询",
  );
  check(/service\.media = \{ \.\.\.service\.media, hasArtwork: true \}/.test(liveSrc), "在线封面命中后必须把 hasArtwork 翻成 true（前端据此换 /api/system/artwork）");
  check(
    /if \(!onlineArtworkEnabled\(\)\) return;/.test(liveSrc) && /if \(onlineArtworkKey === key\) return;/.test(liveSrc),
    "在线封面必须可关（WE_ONLINE_ARTWORK=0）且同一首歌只查一次",
  );
  check(
    /readOnlineArtworkCache\(cacheKey\)/.test(liveSrc) && /writeOnlineArtworkCache\(cacheKey, art\)/.test(liveSrc),
    "在线封面必须走磁盘缓存（不在每首歌上反复联网）",
  );
  check(
    /serviceArtwork = null;\s*artworkReadPath = "";\s*onlineArtworkKey = "";/.test(liveSrc),
    "曲目清空时必须丢掉封面与「已查过」记号（换歌重新判定）",
  );
}

// ---------- 13. host/system-live：候选解析 + 原生音频阻塞 stdio 时的 --no-audio 回落 ----------
{
  const { build } = await import("esbuild");
  const out = await build({
    entryPoints: [join(ROOT, "host/system-live.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  const tmpMod = join(ROOT, "scripts", `.tmp-system-live-${process.pid}.mjs`);
  fs.writeFileSync(tmpMod, out.outputFiles[0].text);
  const liveDir = join(ROOT, "scripts", `.tmp-fake-bridge-${process.pid}`);
  fs.mkdirSync(liveDir, { recursive: true });
  const prevBridgeEnv = process.env.MEDIA_BRIDGE_BIN;
  const prevNoBridgeEnv = process.env.WWGL_NO_MEDIA_BRIDGE;
  try {
    const live = await import(pathToFileURL(tmpMod).href);

    // 13a. 候选列表包含 vendor/media-bridge 与 ../media-bridge/{target/release,dist,target/debug}
    const macCands = live.mediaBridgeCandidates([ROOT], "darwin", "arm64");
    check(
      macCands.some((p) => p.endsWith("/vendor/media-bridge/mac-arm64/media-bridge")),
      "macOS 候选路径必须包含 vendor/media-bridge/mac-arm64/media-bridge",
    );
    check(
      macCands.some((p) => p.endsWith("/media-bridge/dist/media-bridge-darwin-universal")),
      "macOS 候选路径必须包含 ../media-bridge/dist/media-bridge-darwin-universal",
    );

    // 13b. 模拟「CoreAudio 阻塞 spectrum 订阅但 --no-audio 正常」的假 bridge：必须自动回落并保留 Now Playing
    const hangBridge = join(liveDir, "hang-audio-bridge.cjs");
    fs.writeFileSync(
      hangBridge,
      `#!/usr/bin/env node
const readline = require("readline");
const noAudio = process.argv.includes("--no-audio");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (raw) => {
  const line = raw.trim();
  if (!line) return;
  const req = JSON.parse(line);
  if (req.method === "hello") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { version: "0.1.5" } }) + "\\n");
  } else if (req.method === "now") {
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      result: {
        hasMedia: true,
        track: { title: "Regression Track", artist: "Tester", album: "Suite", durationMs: 120000, source: { appName: "Music" } },
        playback: { state: "playing", positionMs: 12000, durationMs: 120000 },
      },
    }) + "\\n");
  } else if (req.method === "subscribe") {
    const events = Array.isArray(req.params?.events) ? req.params.events : [];
    if (!noAudio && events.includes("spectrum")) {
      // 模拟 macOS AudioDeviceCreateIOProcIDWithBlock 阻塞 stdio，不再应答
      return;
    }
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { events } }) + "\\n");
  } else if (req.method === "spectrum") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { bands: new Array(64).fill(0), peak: 0, rms: 0, sampleRate: 16000, tsMs: Date.now() } }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );

    delete process.env.WWGL_NO_MEDIA_BRIDGE;
    const res1 = await live.useBridgeBinary(hangBridge);
    const snap1 = live.getCachedMedia();
    check(
      res1.backend === "media-bridge" && res1.reason === "ready" && res1.bin === hangBridge,
      `spectrum 阻塞 stdio 时必须自动以 --no-audio 重启并连上 media-bridge（实际 ${JSON.stringify(res1)}）`,
    );
    check(
      snap1.hasMedia === true && snap1.title === "Regression Track" && snap1.source === "media-bridge",
      `--no-audio 回落后必须立即拿到 Now Playing 快照（实际 ${JSON.stringify(snap1)}）`,
    );
    check(
      live.getAudioStatus() === "unavailable",
      `--no-audio 回落后 audioStatus 必须为 unavailable（实际 ${live.getAudioStatus()}）`,
    );

    // 13c. 模拟损坏的二进制：返回 backend="none" + reason="failed" + resolved bin，不误报「未找到」
    live.stopLiveSystemService();
    const badBridge = join(liveDir, "bad-bridge.cjs");
    fs.writeFileSync(badBridge, "#!/usr/bin/env node\nprocess.exit(1);\n", { mode: 0o755 });
    const resBad = await live.useBridgeBinary(badBridge);
    check(
      resBad.backend === "none" && resBad.reason === "failed" && resBad.bin === badBridge,
      `找到二进制但启动失败时 reason 必须为 failed 并保留路径（实际 ${JSON.stringify(resBad)}）`,
    );

    // 13d. 显式禁用：WWGL_NO_MEDIA_BRIDGE=1 → reason="disabled"
    live.stopLiveSystemService();
    process.env.WWGL_NO_MEDIA_BRIDGE = "1";
    const tmpModDisabled = join(ROOT, "scripts", `.tmp-system-live-disabled-${process.pid}.mjs`);
    fs.writeFileSync(tmpModDisabled, out.outputFiles[0].text);
    try {
      const liveDisabled = await import(`${pathToFileURL(tmpModDisabled).href}?d=${Date.now()}`);
      const resDisabled = await liveDisabled.startLiveSystemService();
      check(
        resDisabled.backend === "none" && resDisabled.reason === "disabled" && resDisabled.bin === null,
        `WWGL_NO_MEDIA_BRIDGE=1 时 reason 必须为 disabled（实际 ${JSON.stringify(resDisabled)}）`,
      );
      liveDisabled.stopLiveSystemService();
    } finally {
      fs.unlinkSync(tmpModDisabled);
    }

    live.stopLiveSystemService();
  } finally {
    if (prevBridgeEnv === undefined) delete process.env.MEDIA_BRIDGE_BIN;
    else process.env.MEDIA_BRIDGE_BIN = prevBridgeEnv;
    if (prevNoBridgeEnv === undefined) delete process.env.WWGL_NO_MEDIA_BRIDGE;
    else process.env.WWGL_NO_MEDIA_BRIDGE = prevNoBridgeEnv;
    fs.unlinkSync(tmpMod);
    fs.rmSync(liveDir, { recursive: true, force: true });
  }
}

// ---------- 14. audio.ts 首次空闲不得误派 mediaPlaybackChanged（lastMediaSnap === null 守卫） ----------
{
  const { build } = await import("esbuild");
  const out = await build({
    entryPoints: [join(ROOT, "renderer/src/scene/audio.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
  });
  const tmpAudio = join(ROOT, "scripts", `.tmp-audio-guard-${process.pid}.mjs`);
  fs.writeFileSync(tmpAudio, out.outputFiles[0].text);
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  try {
    globalThis.window = Object.assign(globalThis.window || {}, { addEventListener: () => {}, removeEventListener: () => {} });
    globalThis.document = Object.assign(globalThis.document || {}, { addEventListener: () => {}, removeEventListener: () => {} });
    const { mountAudioMediaStage } = await import(`${pathToFileURL(tmpAudio).href}?t=${Date.now()}`);
    const mockAssets = {
      rt: { audioDisabled: false },
      cfg: {},
      renderer: { setAudioSnapshot: () => {}, setAudioProvider: () => {} },
      project: { general: { supportsaudioprocessing: false } },
      scene: { layers: [] },
      readAsset: async () => null,
      cleanup: [],
      lateHooks: {},
    };
    const stage = mountAudioMediaStage(mockAssets);
    const fired = [];
    stage.registerMediaHook({ hasMediaHook: true, callMedia(name, event) { fired.push({ name, event }); } });
    stage.pumpAudioAndMedia(0, () => null);
    stage.pumpAudioAndMedia(1, () => null);
    check(fired.length === 0, `无媒体空闲首泵不得误派 mediaPlaybackChanged（实得 ${JSON.stringify(fired.map((x) => x.name))}）`);
    mockAssets.rt.mediaSource = {
      snapshot: {
        hasMedia: true,
        state: MEDIA_PLAYBACK.PLAYING,
        title: "Real Song",
        artist: "Real Artist",
        album: "",
        duration: 120,
        position: 5,
        hasThumbnail: false,
        thumbnail: "",
        primaryColor: mediaVec3(1, 0, 0),
        secondaryColor: mediaVec3(0, 1, 0),
        tertiaryColor: mediaVec3(0, 0, 1),
        lyricLine: "",
      },
    };
    stage.pumpAudioAndMedia(2, () => null);
    check(
      fired.some((x) => x.name === "mediaPlaybackChanged") && fired.some((x) => x.name === "mediaPropertiesChanged"),
      `真实媒体到来后必须立即派发 mediaPlaybackChanged 与 mediaPropertiesChanged（实得 ${JSON.stringify(fired.map((x) => x.name))}）`,
    );
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    fs.unlinkSync(tmpAudio);
  }
}

if (errors.length) {
  console.error(`verify-media: ${errors.length} 处失败`);
  for (const e of errors) console.error("  - " + e);
  process.exit(1);
}
console.log("verify-media: all checks passed");
