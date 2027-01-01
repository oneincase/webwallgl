#!/usr/bin/env node
/**
 * puppet 附着点挂件的离线校验。
 *
 * 3790987854 头漂在身体右下方：parse 把子 origin 相对父图层中心合并，
 * 而 WE 的 attachment 语义是相对 MDAT 附着点。本脚本锁住：
 *
 *   1. parse.js 留下 attachment 字段（全等匹配，不要前缀）
 *   2. applyAttachmentBindOrigins 把挂件放到「父 origin + 绑定附着点 + local」
 *   3. 找不到附着点时退化成普通父子合并（不乱加）
 *   4. followAttachments 从 base 重写、不累加；接线存在于 scene-mount
 *
 * 对照壁纸：3790987854 头、3436945972 黑头/白发官、3786330502 头发、
 * 3790371777 眼睛/发簪、3791001607 主发（附着点层的子孙也要跟着挪）。
 */
import fs from "node:fs";
import path from "node:path";
import { LIB, ROOT, imp, createChecker, dec, hasLibrary, skipCorpus, readSceneSources } from "./lib/verify-kit.mjs";

const { check, fail, errors } = createChecker({ echo: true });
const { parsePkg, getEntry } = await imp("renderer/vendor/we-scene/pkg/container.js");
const { parseScene, recomposeWorld } = await imp("renderer/vendor/we-scene/scene/parse.js");
const {
  parseMDL,
  attachmentBind,
  parentMeshToWorldDelta,
  applyAttachmentBindOrigins,
  followAttachments,
  computeSkinMatrices,
  skinnedMeshes,
  attachmentWorld,
} = await imp("renderer/vendor/we-scene/render/mdl.js");

const hypot = (x, y) => Math.hypot(x, y);

// 对照壁纸按本机订阅情况跳过（与其它 verifier「本机无此壁纸」同约定）；
// 全部缺席时整条校验等于空跑，结尾判失败。
const FIXTURE_COUNT = 9;
const skipped = new Set();
function skipMissing(id) {
  skipped.add(id);
  console.log(`   （跳过 ${id}：本机无此壁纸）`);
}

function loadWallpaper(id) {
  const dir = path.join(LIB, String(id));
  const pkgPath = path.join(dir, "scene.pkg");
  const projPath = path.join(dir, "project.json");
  if (!fs.existsSync(pkgPath)) return null;
  const parsed = parsePkg(fs.readFileSync(pkgPath));
  const sceneJson = JSON.parse(dec.decode(getEntry(parsed, "scene.json")));
  const project = fs.existsSync(projPath) ? JSON.parse(fs.readFileSync(projPath, "utf8")) : {};
  const scene = parseScene(sceneJson, project);
  return { id, parsed, scene };
}

function attachPuppets(scene, parsedPkg) {
  let n = 0;
  for (const layer of scene.layers) {
    if (!layer.image) continue;
    const raw = getEntry(parsedPkg, layer.image);
    if (!raw) continue;
    let model;
    try {
      model = JSON.parse(dec.decode(raw));
    } catch {
      continue;
    }
    if (!model.puppet) continue;
    const mdlBuf = getEntry(parsedPkg, model.puppet);
    if (!mdlBuf) continue;
    layer.puppet = parseMDL(mdlBuf);
    n++;
  }
  return n;
}

function findLayer(scene, name, attachment) {
  return scene.layers.find((l) => l.name === name && (!attachment || l.attachment === attachment));
}

function neckOf(parent, attName) {
  const m = attachmentBind(parent.puppet, attName);
  if (!m) return null;
  const d = parentMeshToWorldDelta(parent, m[12], m[13]);
  return [parent.origin[0] + d[0], parent.origin[1] + d[1]];
}

// ---------- 源码接线 ----------
{
  const psrc = fs.readFileSync(path.join(ROOT, "renderer/vendor/we-scene/scene/parse.js"), "utf8");
  check(/attachment:\s*typeof o\.attachment === 'string'/.test(psrc),
    "parse.js 未把 scene.json 的 attachment 字段留到图层上");
  check(!/attachmentBind/.test(psrc),
    "parse.js 不应在没 MDL 时自己加附着点偏移");

  const ssrc = fs.readFileSync(path.join(ROOT, "renderer/vendor/we-scene/render/mdl-skin.js"), "utf8");
  check(/if \(at\.name !== name\) continue/.test(ssrc),
    "附着点名字必须全等匹配（左头发1 / 左头发2 只差末位数字）");
  check(/function applyAttachmentBindOrigins/.test(ssrc), "applyAttachmentBindOrigins 缺失");
  check(/function followAttachments/.test(ssrc), "followAttachments 缺失");
  check(/collectDesc/.test(ssrc) && /c\.origin\[0\] \+= d\[0\]/.test(ssrc),
    "applyAttachmentBindOrigins 必须把附着点位移传给子孙（空组头发/黍头下的眼睛）");
  check(/f\.subtree/.test(ssrc) && /s\.layer\.origin\[0\] = b\[0\]/.test(ssrc) && /attachBase/.test(ssrc),
    "followAttachments 必须从子孙绑定快照重写（attachBase 优先、退回挂载期 s.x/s.y），" +
    "不能只写 f.layer、也不能拿 layer.origin 当基准累加");

  const mount = readSceneSources({ includeEditorControls: false });
  check(/applyAttachmentBindOrigins\s*\(/.test(mount),
    "scene-mount 未调用 applyAttachmentBindOrigins（静态定位不会生效）");
  check(/followAttachments\s*\(/.test(mount),
    "scene-mount 未调用 followAttachments（挂件不会随骨摆）");
}

// ---------- 3790987854 头：父合并偏 2181px，加上附着点后应对准脖子 + local ----------
{
  const wp = loadWallpaper(3790987854);
  if (!wp) {
    skipMissing("3790987854");
  } else {
    const head = findLayer(wp.scene, "头", "头");
    check(!!head, "3790987854 解析后应有 attachment='头' 的「头」层");
    check(head && head.attachment === "头", "头层 attachment 必须是字符串「头」");
    const before = head ? [head.origin[0], head.origin[1]] : [0, 0];
    attachPuppets(wp.scene, wp.parsed);
    const parent = wp.scene.layers.find((l) => l.id === head.parentId);
    check(!!(parent && parent.puppet), "身体部件应装上 puppet");
    const neck = parent ? neckOf(parent, "头") : null;
    const follows = applyAttachmentBindOrigins(wp.scene.layers);
    const after = [head.origin[0], head.origin[1]];
    const dBefore = hypot(before[0] - neck[0], before[1] - neck[1]);
    const dAfter = hypot(after[0] - neck[0], after[1] - neck[1]);
    check(dBefore > 2000, `未加附着点时头应远离脖子（实测 ${dBefore.toFixed(0)}px），否则用例没有鉴别力`);
    check(Math.abs(dAfter - hypot(1297.48083, 221.27478)) < 1,
      `加上附着点后头中心相对脖子应等于 local (1297,221)，实测 Δ=${dAfter.toFixed(1)} origin=${after.map((n) => n.toFixed(0))}`);
    check(Math.abs(after[0] - 2105.4) < 1 && Math.abs(after[1] - 1745.9) < 1,
      `3790987854 头 origin 期望约 (2105,1746)，实得 (${after[0].toFixed(1)},${after[1].toFixed(1)})`);
    check(follows.some((f) => f.layer === head), "头层应进入 follow 表");

    const base = [head.origin[0], head.origin[1]];
    followAttachments(follows, 0, () => null);
    const t0 = [head.origin[0], head.origin[1]];
    check(Number.isFinite(t0[0]) && Number.isFinite(t0[1]), "follow t=0 origin 含 NaN");
    check(hypot(t0[0] - base[0], t0[1] - base[1]) < 50,
      `3790987854 附着点动画摆幅应是个位数像素，t=0 相对 base ${hypot(t0[0] - base[0], t0[1] - base[1]).toFixed(1)}px`);
    followAttachments(follows, 0, () => null);
    check(hypot(head.origin[0] - t0[0], head.origin[1] - t0[1]) < 1e-6,
      "followAttachments 调用两次必须得到同一 origin（从 base 重写，不是累加）");

    // 反向：名字对不上时不得移动
    const saved = [head.origin[0], head.origin[1]];
    head.attachment = "不存在的附着点";
    // 已经加过一次，再 apply 会用错误名字跳过 —— 另取一份干净场景
    const wp2 = loadWallpaper(3790987854);
    attachPuppets(wp2.scene, wp2.parsed);
    const head2 = findLayer(wp2.scene, "头", "头");
    head2.attachment = "不存在的附着点";
    const before2 = [head2.origin[0], head2.origin[1]];
    applyAttachmentBindOrigins(wp2.scene.layers);
    check(hypot(head2.origin[0] - before2[0], head2.origin[1] - before2[1]) < 1e-6,
      "找不到附着点时应保持普通父子合并，不得乱加偏移");
    void saved;
  }
}

// ---------- 3436945972 黑头 / 白发官：小图必须盖在脖子上 ----------
{
  const wp = loadWallpaper(3436945972);
  if (!wp) {
    skipMissing("3436945972");
  } else {
    attachPuppets(wp.scene, wp.parsed);
    applyAttachmentBindOrigins(wp.scene.layers);
    const cases = [
      { name: "黑头", att: "黑头", local: [1.93864, 79.26746] },
      { name: "白发官", att: "白头", local: [9.3, 70.9] },
    ];
    for (const c of cases) {
      const layer = wp.scene.layers.find((l) => l.name === c.name && l.attachment === c.att);
      check(!!layer, `3436945972 应有 ${c.name} (attachment=${c.att})`);
      if (!layer) continue;
      const parent = wp.scene.layers.find((l) => l.id === layer.parentId);
      const neck = neckOf(parent, c.att);
      const d = [layer.origin[0] - neck[0], layer.origin[1] - neck[1]];
      const want = parentMeshToWorldDelta(parent, c.local[0], c.local[1]);
      check(hypot(d[0] - want[0], d[1] - want[1]) < 1.5,
        `${c.name} 相对脖子应等于 scale/rotate(local)=(${want[0].toFixed(1)},${want[1].toFixed(1)})，实测 (${d[0].toFixed(1)},${d[1].toFixed(1)})`);
      const half = Math.hypot(layer.size[0] * (parent.scale?.[0] || 1), layer.size[1] * (parent.scale?.[1] || 1)) / 2;
      check(hypot(d[0], d[1]) < half,
        `${c.name} 中心离脖子 ${hypot(d[0], d[1]).toFixed(0)}px，半对角 ${half.toFixed(0)}px —— 父合并方案会盖不住脖子`);
    }
  }
}

// ---------- 3786330502 头发：大 local 的挂件同样是附着点相对 ----------
{
  const wp = loadWallpaper(3786330502);
  if (!wp) {
    skipMissing("3786330502");
  } else {
    const hair = wp.scene.layers.find((l) => l.name === "头发" && l.attachment === "头发");
    check(!!hair, "3786330502 应有 attachment='头发' 的「头发」层");
    if (hair) {
      attachPuppets(wp.scene, wp.parsed);
      const parent = wp.scene.layers.find((l) => l.id === hair.parentId);
      applyAttachmentBindOrigins(wp.scene.layers);
      const neck = neckOf(parent, "头发");
      const d = [hair.origin[0] - neck[0], hair.origin[1] - neck[1]];
      const want = parentMeshToWorldDelta(parent, 1281.70789, -384.96970);
      check(hypot(d[0] - want[0], d[1] - want[1]) < 1,
        `3786330502 头发相对脖子应等于 scale/rotate(local)=(${want[0].toFixed(1)},${want[1].toFixed(1)})，实测 (${d[0].toFixed(1)},${d[1].toFixed(1)})`);
    }
  }
}

// ---------- attachmentWorld 与 attachmentBind 在绑定姿势下应重合 ----------
{
  const wp = loadWallpaper(3790987854);
  if (wp) {
    attachPuppets(wp.scene, wp.parsed);
    const body = wp.scene.layers.find((l) => l.name === "身体部件" && l.puppet);
    if (body) {
      const bindM = attachmentBind(body.puppet, "头");
      // 不播动画：把所有层标成不可见，computeSkinMatrices 会退到第一条动画而不是绑定姿势。
      // 直接比 attachmentBind 与「零位移时 attachmentWorld 需要 _world」。
      // 这里改用：computeSkinMatrices 之后 attachmentWorld 必须能取到同名点。
      computeSkinMatrices(body.puppet, 0, body.animationLayers, null);
      const cur = attachmentWorld(body.puppet, "头");
      check(!!bindM && !!cur, "头附着点 bind/current 都应能取到");
      if (bindM && cur) {
        check(hypot(cur[12] - bindM[12], cur[13] - bindM[13]) < 50,
          `t=0 附着点相对绑定姿势应是小位移，实测 (${(cur[12] - bindM[12]).toFixed(1)},${(cur[13] - bindM[13]).toFixed(1)})`);
      }
      check(attachmentBind(body.puppet, "左头发1") === null, "不存在的附着点名必须返回 null（防前缀误匹配）");
    }
  }
}

// ---------- 3790371777 眼睛偏左 / 发簪悬空：黍头、长发加了附着点，子孙没跟 ----------
{
  const wp = loadWallpaper(3790371777);
  if (!wp) {
    skipMissing("3790371777");
  } else {
    attachPuppets(wp.scene, wp.parsed);
    const head = wp.scene.layers.find((l) => l.name === "黍头" && l.attachment === "黍头");
    const eye = wp.scene.layers.find((l) => l.name === "眼睛" && l.id === 40);
    const pin = wp.scene.layers.find((l) => l.name === "发簪");
    const hair = wp.scene.layers.find((l) => l.name === "长发" && l.attachment === "长发");
    check(!!(head && eye && pin && hair), "3790371777 应有 黍头/眼睛/发簪/长发");
    const eyeBefore = eye ? [eye.origin[0], eye.origin[1]] : [0, 0];
    const pinBefore = pin ? [pin.origin[0], pin.origin[1]] : [0, 0];
    const headBefore = head ? [head.origin[0], head.origin[1]] : [0, 0];
    const hairBefore = hair ? [hair.origin[0], hair.origin[1]] : [0, 0];
    applyAttachmentBindOrigins(wp.scene.layers);
    const dHead = [head.origin[0] - headBefore[0], head.origin[1] - headBefore[1]];
    const dEye = [eye.origin[0] - eyeBefore[0], eye.origin[1] - eyeBefore[1]];
    const dHair = [hair.origin[0] - hairBefore[0], hair.origin[1] - hairBefore[1]];
    const dPin = [pin.origin[0] - pinBefore[0], pin.origin[1] - pinBefore[1]];
    check(hypot(dHead[0], dHead[1]) > 100, `黍头附着点位移应明显（实测 ${hypot(dHead[0], dHead[1]).toFixed(0)}px）`);
    check(hypot(dEye[0] - dHead[0], dEye[1] - dHead[1]) < 1,
      `眼睛应跟上黍头位移 (${dHead[0].toFixed(1)},${dHead[1].toFixed(1)})，实测 (${dEye[0].toFixed(1)},${dEye[1].toFixed(1)})`);
    check(hypot(dPin[0] - dHair[0], dPin[1] - dHair[1]) < 1,
      `发簪应跟上长发位移 (${dHair[0].toFixed(1)},${dHair[1].toFixed(1)})，实测 (${dPin[0].toFixed(1)},${dPin[1].toFixed(1)})`);
  }
}

// ---------- 3791001607 头发掉在胸口：空组「头发」加了附着点，「主发」没跟 ----------
{
  const wp = loadWallpaper(3791001607);
  if (!wp) {
    skipMissing("3791001607");
  } else {
    attachPuppets(wp.scene, wp.parsed);
    const hair = wp.scene.layers.find((l) => l.name === "头发" && l.id === 2754);
    const main = wp.scene.layers.find((l) => l.name === "主发" && l.parentId === 2754);
    check(!!(hair && main), "3791001607 应有空组头发 2754 及其子层主发");
    const hairBefore = hair ? [hair.origin[0], hair.origin[1]] : [0, 0];
    const mainBefore = main ? [main.origin[0], main.origin[1]] : [0, 0];
    applyAttachmentBindOrigins(wp.scene.layers);
    const dHair = [hair.origin[0] - hairBefore[0], hair.origin[1] - hairBefore[1]];
    const dMain = [main.origin[0] - mainBefore[0], main.origin[1] - mainBefore[1]];
    check(hypot(dHair[0], dHair[1]) > 500, `头发空组应上移约 850px，实测 ${hypot(dHair[0], dHair[1]).toFixed(0)}px`);
    check(hypot(dMain[0] - dHair[0], dMain[1] - dHair[1]) < 1,
      `主发应跟上头发空组 (${dHair[0].toFixed(1)},${dHair[1].toFixed(1)})，实测 (${dMain[0].toFixed(1)},${dMain[1].toFixed(1)})`);
    const parent = wp.scene.layers.find((l) => l.id === hair.parentId);
    const neck = neckOf(parent, "头发");
    const d = [main.origin[0] - neck[0], main.origin[1] - neck[1]];
    const want = parentMeshToWorldDelta(parent, -1.12158 + 89.88184, -220.94214 + -31.72168);
    check(hypot(d[0] - want[0], d[1] - want[1]) < 2,
      `主发相对头发附着点应等于 头发local+主发local，期望 (${want[0].toFixed(1)},${want[1].toFixed(1)}) 实测 (${d[0].toFixed(1)},${d[1].toFixed(1)})`);
  }
}

// ---------- 3786330502：祖先带脚本变换时，挂件必须跟着整组走 ----------
// 人物组 550「主题1」的 origin 绑了脚本（点绿箭头后整组滑 700px）。它下面
// 隔一层挂着 7 个 attachment 层（眼睛 / 眼泪×4 / 头发 / 眼眉）。
//
// followAttachments 原先每帧把挂件 origin 拍回**挂载期**快照 f.baseX/baseY，
// 等于把祖先的位移整个撤销 —— 人物滑走、五官留在原地，人一分为二。
// 修法是 recomposeWorld 每帧重写 layer.attachBase（绑定姿势世界位），
// follow 从它重写再叠骨骼增量。
//
// 这条判据必须是**数值**的：只查 attachBase 出现在源码里抓不到「发布了但没接上」。
{
  const wp = loadWallpaper(3786330502);
  if (!wp) {
    skipMissing("3786330502");
  } else {
    const { recomposeWorld, collectTransformDirty } = await imp("renderer/vendor/we-scene/scene/parse.js");
    attachPuppets(wp.scene, wp.parsed);
    const follows = applyAttachmentBindOrigins(wp.scene.layers);
    const dirty = collectTransformDirty(wp.scene.layers, follows.map((f) => f.layer));
    // 人物组 550 的整棵子树里，挂件层应当被收进脏集合
    const eyes = wp.scene.layers.find((l) => l.id === 626 && l.attachment === "眼睛");
    check(!!eyes, "3786330502 应有 attachment='眼睛' 的眼睛层 (id=626)");
    if (eyes) {
      check(dirty.has(eyes.id), "眼睛（挂件）应进入 transform 脏集合，否则祖先动了它不会重算");
      followAttachments(follows, 0, () => null);
      const eyeBefore = [eyes.origin[0], eyes.origin[1]];
      // 人物组 550 滑 700px（作者脚本 ck=2 时 origin.x 1920→1220）
      const g550 = wp.scene.layers.find((l) => l.id === 550);
      check(!!g550 && !!g550.localOrigin, "550 主题1 应有 localOrigin");
      g550.localOrigin[0] -= 700;
      recomposeWorld(wp.scene.layers, dirty);
      followAttachments(follows, 0, () => null);
      const dEye = eyes.origin[0] - eyeBefore[0];
      check(Math.abs(dEye + 700) < 1,
        `人物组滑 -700px 后眼睛应同量位移，实测 ${dEye.toFixed(1)}px` +
        "（followAttachments 把 origin 拍回了挂载期快照，撤销了祖先位移 → 人物一分为二）");
      // 幂等：连调两次仍是同一位置
      const twice = [eyes.origin[0], eyes.origin[1]];
      followAttachments(follows, 0, () => null);
      check(hypot(eyes.origin[0] - twice[0], eyes.origin[1] - twice[1]) < 1e-6,
        "祖先移动后 followAttachments 仍须幂等（连调两次同一 origin）");
    }
  }
}

// ---------- 3463520581：MDLS 变长骨名把固定步进解析带错位 ----------
// 亚丝娜 asuna body bottom（7 骨）含命名骨 "legs"/"skirt"。旧 parseSkeleton 假定
// 「id@1 parent@5 matrix@13、名字在矩阵后」固定 77B 步进，在第一个命名骨处永久
// 错位：parent 读到 0x3F800000(=16256)，矩阵退化成 1e-43 垃圾 / 89° 假旋转 /
// z=2.1e18。无动画中间 puppet（70/134/16）当前姿势因此 ≠ 绑定姿势，
// followAttachments 算出 delta=0−bind 把挂件整组反向拽飞，亚丝娜后发/头身分离、
// 头顶浮出第二个身体。
{
  const wp = loadWallpaper(3463520581);
  if (!wp) {
    skipMissing("3463520581");
  } else {
    attachPuppets(wp.scene, wp.parsed);
    const byImage = (img) => wp.scene.layers.find((l) => l.image === img);

    // 1) 命名骨必须解析出来，且 parent 全合法
    const bottom = byImage("models/asuna body bottom.json");
    check(!!bottom && !!bottom.puppet, "3463520581 应有 asuna body bottom puppet");
    if (bottom) {
      const names = bottom.puppet.bones.map((b) => b.name || "");
      check(names.includes("legs") && names.includes("skirt"),
        `asuna body bottom 应解析出命名骨 legs/skirt，实得 ${JSON.stringify(names)}`);
      const badParent = bottom.puppet.bones.findIndex(
        (b) => !(b.parent === -1 || (b.parent >= 0 && b.parent < bottom.puppet.bones.length)),
      );
      check(badParent < 0, `asuna body bottom 存在越界 parent（旧解析错位），骨 ${badParent}`);
      // bone2 是 "Attachment bottom" 锚点骨；旧解析它是 z=2.1e18 + 89° 假旋转
      const m2 = bottom.puppet.bones[2].matrix;
      check(Math.abs(m2[14]) < 1e3 &&
            Math.abs(Math.hypot(m2[0], m2[1]) - 1) < 0.05,
        "asuna body bottom bone2 应是合法正交矩阵（旧解析为非规格化垃圾 + 89° 假旋转）");
    }

    // 2) 无动画 puppet：当前姿势必须等于绑定姿势（computeSkinMatrices 不得早退留零矩阵）
    for (const [img, att] of [
      ["models/hair back big chunk.json", "hair back"],
      ["models/main hair back c2.json", "hair back 2"],
      ["models/asuna body bottom.json", "Attachment bottom"],
    ]) {
      const l = byImage(img);
      if (!l || !l.puppet) { fail(`缺少 puppet ${img}`); continue; }
      computeSkinMatrices(l.puppet, 0, undefined, null);
      const bm = attachmentBind(l.puppet, att);
      const cm = attachmentWorld(l.puppet, att);
      check(!!bm && !!cm && hypot(bm[12] - cm[12], bm[13] - cm[13]) < 0.5,
        `${img} 无动画 puppet 附着点「${att}」当前姿势必须=绑定姿势，` +
        `bind(${bm ? bm[12].toFixed(1) : "-"},${bm ? bm[13].toFixed(1) : "-"}) ` +
        `cur(${cm ? cm[12].toFixed(1) : "-"},${cm ? cm[13].toFixed(1) : "-"})` +
        "（旧实现早退 → cur=(0,0) → 挂件被反向拽飞）");
    }

    // 3) 端到端：无动画中间 puppet 的自身 follow 增量必须为 0（cur≡bind）。
    //    main hair back c2(134) 自身无动画，旧实现 computeSkinMatrices 早退使
    //    cur=(0,0)，给它和整棵子树叠加 (−bindX,−bindY)=(+32,−248) → 整束后发飞到
    //    头顶上方形成第二个头/身体。注意它最终原点仍会因**祖先**根 puppet 的
    //    Animation 1 漂移 ~15px，那是合法骨骼运动，故这里只断言它自己的 follow
    //    记录增量，不把祖先动画误算进来。
    const follows = applyAttachmentBindOrigins(wp.scene.layers);
    followAttachments(follows, 0, () => null);
    const c2 = byImage("models/main hair back c2.json");
    check(!!c2 && !!c2.attachBase, "main hair back c2 应有 attachBase 快照");
    if (c2) {
      const self = follows.find((f) => f.layer === c2);
      check(!!self, "main hair back c2 应在 attachFollows 中");
      if (self) {
        computeSkinMatrices(self.parent.puppet, 0, self.parent.animationLayers, null);
        const cm = attachmentWorld(self.parent.puppet, self.name);
        const dx = cm[12] - self.bindX;
        const dy = cm[13] - self.bindY;
        check(hypot(dx, dy) < 0.5,
          `main hair back c2（无动画）自身 follow 增量必须为 0，实测 (${dx.toFixed(2)},${dy.toFixed(2)})；` +
          "旧实现 cur=(0,0) 给出 (+32,−248)，整束后发飞到头顶形成第二个身体");
      }
    }

    // 4) 图集散开位 hack（atlasBind）不得命中 MDLV0023 的**整图 sprite**。
    //    HAIR BACK (BIG) / main hair back c2 都是 MDLV0023、0 动画、无静态姿势，且
    //    顶点↔UV 是 1:1 的整块矩形（uvErr≈2e-8）—— 「UV≈网格布局」这条代理启发式
    //    因此把它们误判成 puppet-warp，26 个挂件层（c3 + c2 部件）的附着点位移被压成
    //    0，整片后发停在装配前的位置、缩在身体后面：Mirage 里那片宽发帘整片消失，
    //    用户实机报「女人物头发错位」。真正的判据是模型格式（MDLV0019 puppet-warp）。
    //    判据：这批层的 attachBindDelta 必须等于附着点算出的位移，且量级 > 100px。
    for (const [img, att] of [
      ["models/c2 part 1.json", "hair back 2"],
      ["models/c2 part 4.json", "hair back 2"],
      ["models/hair back c3.json", "hair back"],
    ]) {
      const l = byImage(img);
      if (!l) { fail(`缺少挂件层 ${img}`); continue; }
      const p = wp.scene.layers.find((x) => x.id === l.parentId);
      if (!p || !p.puppet) { fail(`${img} 的父层不是 puppet`); continue; }
      check(p.puppet.magic === "MDLV0023",
        `${img} 的父 puppet 应是 MDLV0023（整图 sprite，不是 puppet-warp），实得 ${p.puppet.magic}`);
      const bm = attachmentBind(p.puppet, att);
      if (!bm) { fail(`${p.image} 缺附着点「${att}」`); continue; }
      const exp = parentMeshToWorldDelta(p, bm[12], bm[13]);
      check(hypot(exp[0], exp[1]) > 100,
        `${img} 的附着点位移应 > 100px（否则判据无信息量），实得 ${hypot(exp[0], exp[1]).toFixed(1)}px`);
      const got = l.attachBindDelta;
      check(Array.isArray(got) && hypot(got[0] - exp[0], got[1] - exp[1]) < 1,
        `${img} 挂件位移必须等于附着点位移 (${exp[0].toFixed(1)},${exp[1].toFixed(1)})，` +
        `实得 ${Array.isArray(got) ? `(${got[0].toFixed(1)},${got[1].toFixed(1)})` : String(got)}` +
        " —— atlasBind 把 MDLV0023 整图 sprite 误当 puppet-warp，位移被压成 0，" +
        "整片后发停在装配前的位置（宽发帘消失）");
    }
  }
}

// ---------- 3479521040：布局 C（骨名前置 + 矩阵后变长 JSON 元数据）----------
// 「日向の幽霊」人物是 55 骨 puppet，记录形如 `[name cstr][id][parent][len=64]
// [64B 矩阵][JSON cstr 元数据]`，记录长 199~205B 不等；第 4 根骨带名「主」。
// 旧固定步进在「主」处失步（parent=−16777216、矩阵全零），绑定姿势串了 ——
// 消失/姿态动画的循环段一结束就露出错误绑定姿势，画面残留错乱残肢。
// 重扫若不跳过矩阵后的变长 JSON，会在 JSON 内部误命中假头，同样错位。
{
  const wp = loadWallpaper(3479521040);
  if (!wp) {
    skipMissing("3479521040");
  } else {
    attachPuppets(wp.scene, wp.parsed);
    const person = wp.scene.layers.find((l) => l.image === "models/人物.json");
    check(!!person && !!person.puppet, "3479521040 应有 人物 puppet（55 骨）");
    if (person && person.puppet) {
      const p = person.puppet;
      check(p.bones.length === 55, `人物应有 55 骨，实得 ${p.bones.length}`);
      // 命名骨（含中文「主」/「右眼」）应被解析
      const names = p.bones.map((b) => b.name || "");
      check(names.includes("主"), `应解析出命名骨「主」，实得 ${JSON.stringify(names.filter(Boolean).slice(0, 6))}`);
      // 所有 parent 合法、矩阵正交有限（旧解析从「主」起全坏）
      const badParent = p.bones.findIndex((b) => !(b.parent === -1 || (b.parent >= 0 && b.parent < 55)));
      check(badParent < 0, `存在越界 parent（旧解析 −16777216），骨 ${badParent}`);
      const badMatrix = p.bones.findIndex((b) => {
        const m = b.matrix;
        return !Number.isFinite(m[12]) || !Number.isFinite(m[13]) ||
          Math.abs(Math.hypot(m[0], m[1]) - 1) > 0.05 ||
          Math.abs(Math.hypot(m[4], m[5]) - 1) > 0.05;
      });
      check(badMatrix < 0, `存在非正交/非有限矩阵（旧解析全零），骨 ${badMatrix}`);
      // 整个动画周期（动画1 替换 + 动画2 加算，rate 0.9）网格顶点包围盒必须
      // 始终有限、尺寸稳定 —— 修复前错误绑定姿势会在动画段间露出错乱残肢。
      const layers = [
        { animation: 267, visible: true, additive: false, blend: 1, rate: 0.9 },
        { animation: 777, visible: true, additive: true, blend: 1, rate: 1 },
      ];
      const bboxAt = (t) => {
        const sk = computeSkinMatrices(p, t, layers, null);
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, bad = 0;
        for (let i = 0; i < p.vertexCount; i++) {
          const px = p.positions[i * 3], py = p.positions[i * 3 + 1];
          let sx = 0, sy = 0, tot = 0;
          for (let k = 0; k < 4; k++) {
            const bi = p.boneIdx[i * 4 + k], w = p.weights[i * 4 + k];
            if (w <= 0 || bi < 0 || bi >= p.bones.length) continue;
            const o = bi * 16;
            sx += (sk[o] * px + sk[o + 4] * py + sk[o + 12]) * w;
            sy += (sk[o + 1] * px + sk[o + 5] * py + sk[o + 13]) * w;
            tot += w;
          }
          if (tot > 0) { sx /= tot; sy /= tot; } else { sx = px; sy = py; }
          if (!Number.isFinite(sx) || !Number.isFinite(sy)) { bad++; continue; }
          if (sx < minX) minX = sx; if (sx > maxX) maxX = sx;
          if (sy < minY) minY = sy; if (sy > maxY) maxY = sy;
        }
        return { w: maxX - minX, h: maxY - minY, bad };
      };
      const samples = [0, 2, 5, 9, 12, 19].map(bboxAt);
      const anyBad = samples.some((s) => s.bad > 0);
      check(!anyBad, "动画周期内不应有非有限蒙皮顶点（错乱残肢）");
      const baseW = samples[0].w, baseH = samples[0].h;
      const stable = samples.every((s) => s.w > baseW * 0.5 && s.w < baseW * 1.6 &&
        s.h > baseH * 0.5 && s.h < baseH * 1.6);
      check(stable,
        `动画周期网格包围盒应稳定（消失动画是微摆/淡变，非爆开），实得 ` +
        samples.map((s) => `${s.w | 0}×${s.h | 0}`).join(" / "));
    }
  }
}

// ---------- 3226487183：同一具身体的两套脸，附着净位移必须同量级 ----------
// 「抬头身体背景」（jiaose=3）与「默认身体背景」（jiaose=1）是**同一个模型的两个实例**，
// 附着点同名（绑定姿势都在图集 (287,-672)、装配/静态姿势都在 (2.4,-108.8)）——静态姿势
// 实测等于动画 frame0。所以两侧脸的附着处理必须同款：净位移都只有两三百像素的校正，
// 而不是「一半叠一半不叠」。
//
// 历史：无动画 + UV≈布局 时曾把绑定位移整段压成 0（当时无动画 puppet 蒙皮恒等，渲染的
// 就是图集散开位，压 0 与 follow 增量恒 0 配对自洽）。现在无 MDLA 的模型渲染的是 MDLS
// 尾部的静态装配姿势，follow 增量不再为 0 —— 再把绑定位移压 0 就只剩半边，净位移从
// (7,-185) 变成 (-569,1126)（脸被推离身体 1262px，用户实机报「只有脸部不正确」）。
{
  const wp = loadWallpaper(3226487183);
  if (!wp) {
    console.log("   skip 3226487183：库中没有该壁纸");
  } else {
    attachPuppets(wp.scene, wp.parsed);
    const face = findLayer(wp.scene, "抬头拆分", "Attachment");
    const defFace = findLayer(wp.scene, "中间默认主体", "默认身体背景点");
    check(!!face && !!face.puppet, "3226487183 应有抬头拆分 puppet");
    check(!!defFace && !!defFace.puppet, "3226487183 应有中间默认主体 puppet");
    if (face && defFace) {
      const parseFace = [face.origin[0], face.origin[1]];
      const parseDef = [defFace.origin[0], defFace.origin[1]];
      const follows = applyAttachmentBindOrigins(wp.scene.layers);
      // 走完整链路（挂载期绑定偏移 + 逐帧 follow）才是「净位移」
      followAttachments(follows, 0, null);
      const dLook = hypot(face.origin[0] - parseFace[0], face.origin[1] - parseFace[1]);
      const dDef = hypot(defFace.origin[0] - parseDef[0], defFace.origin[1] - parseDef[1]);
      check(dLook > 50 && dLook < 300,
        `3226487183 抬头拆分净位移应在 50~300px，实得 ${dLook.toFixed(0)}px` +
        `（~0 = 静态姿势下又把绑定位移压成 0；~1262 = 只压了一半 → 脸离开身体）`);
      check(dDef > 150 && dDef < 300,
        `3226487183 中间默认主体净位移应在 150~300px，实得 ${dDef.toFixed(0)}px（误跳过则脸停在胸口）`);
      check(Math.abs(dLook - dDef) < 100,
        `3226487183 同身体两套脸的净位移必须同量级：抬头 ${dLook.toFixed(0)}px vs 默认 ${dDef.toFixed(0)}px`);
      console.log(`   3226487183: 抬头脸净位移 ${dLook.toFixed(1)}px / 默认脸净位移 ${dDef.toFixed(1)}px`);
    }
  }
}

// ---------- 无 MDLA 模型的「静态装配姿势」（3186328539 单车两轮脱离车架） ----------
//
// 现象：3186328539 的两个自行车车轮不在车架的轴位上（整辆车是拆散的）；3226487183
// 的抬头身体下半身落到画布外。
// 根因：这三个模型**没有任何 MDLA 动画轨道**（全库 80 个 puppet 里只有 3 个），而顶点
// 烘焙在**图集布局**上（`positions == uv×贴图尺寸` 残差恒 0）——作者把零件分散画在贴图
// 里、靠骨骼拼装，装配姿势**只写在 MDLS 尾部那张表里**（不解析就蒙皮恒等 = 画出散件）。
//
// 判据分三层（缺一层就是假绿）：
//   ① 语料结构：3 个无 MDLA 模型都要解析出 staticPoseTRS；解析位置与各段字节数自洽；
//   ② **几何（承重判据）**：真实现 computeSkinMatrices 出来的两个轮心必须同高
//      （Δy < 30px）且轮距落在 1200~1400px；把 staticPoseTRS 置空复现修复前，
//      Δy 必须 >> 300px。改坏任何一环即红。
//   ③ 反向：**带动画的模型一行都不能受影响** —— 同族模型（有 MDLA）在 t=0 的蒙皮
//      必须仍是恒等（零件停在图集位），否则 77 个动画模型会被这张表改坏。
{
  const { composeTRS, mat4Mul } = await imp("renderer/vendor/we-scene/render/mdl-math.js");
  const { parseTex } = await imp("renderer/vendor/we-scene/pkg/texture.js");
  const srcParse = fs.readFileSync(path.join(ROOT, "renderer/vendor/we-scene/render/mdl-parse.js"), "utf8");
  const srcSkin = fs.readFileSync(path.join(ROOT, "renderer/vendor/we-scene/render/mdl-skin.js"), "utf8");
  check(/function parseStaticPose/.test(srcParse), "mdl-parse 必须有 parseStaticPose（MDLS 尾部静态姿势表）");
  check(/staticPoseTRS/.test(srcParse), "parseMDL 必须把静态姿势以 TRS 暴露给蒙皮");
  check(/function staticPoseTRS/.test(srcSkin) && /useStaticPose/.test(srcSkin),
    "mdl-skin 必须把静态姿势接进 computeSkinMatrices");
  // 反向接线：只有在模型**自己没有动画轨道**时才准用它
  check(/const useStaticPose = !\(mdl\.animations && mdl\.animations\.length\)/.test(srcSkin),
    "静态姿势只能在 mdl.animations 为空时生效（否则 77 个动画模型会被改坏）");
  check(/identityEarlyOut = !hasOverride && !useStaticPose/.test(srcSkin),
    "套了静态姿势就不能走 identitySkin 早退（否则装配白算）");

  const wp = loadWallpaper(3186328539);
  if (!wp) {
    console.log("   skip 3186328539：库中没有该壁纸");
  } else {
    attachPuppets(wp.scene, wp.parsed);
    const bike = wp.scene.layers.find((l) => l.puppet && (l.image || "").indexOf("77773") >= 0);
    check(!!bike, "3186328539 应加载到 77773 单车 puppet");
    if (bike) {
      const mdl = bike.puppet;
      check(!!mdl.staticPoseTRS && mdl.staticPoseTRS.length === mdl.bones.length,
        `单车应解析出 ${mdl.bones.length} 根骨的静态姿势`);
      check(mdl.animations.length === 0, "单车模型不应有 MDLA 动画轨道（语料前提）");
      // 贴图尺寸（图集空间 = uv×尺寸）
      let W = 0, H = 0;
      try {
        const mj = JSON.parse(dec.decode(getEntry(wp.parsed, "models/77773.json")));
        const mat = JSON.parse(dec.decode(getEntry(wp.parsed, mj.material)));
        const t = parseTex(getEntry(wp.parsed, "materials/" + mat.passes[0].textures[0] + ".tex"));
        W = t.width; H = t.height;
      } catch { /* 落到下面覆盖度断言 */ }
      check(W > 0 && H > 0, "单车贴图尺寸应可读（图集空间换算要用它）");
      // 顶点是否烘焙在图集布局上（本模型的性质，先验一次）
      let lockMax = 0;
      for (let v = 0; v < mdl.vertexCount; v++) {
        lockMax = Math.max(lockMax, Math.hypot(
          mdl.positions[v * 3] - (mdl.uvs[v * 2] * W - W / 2),
          mdl.positions[v * 3 + 1] - (H / 2 - mdl.uvs[v * 2 + 1] * H)));
      }
      check(lockMax < 1, `单车顶点应烘焙在图集布局上（残差 ${lockMax.toFixed(1)}px，>1px 说明空间假设变了）`);
      // 骨 → 轮：按 uv 的主连通簇取「轮」顶点（1 号骨含少量非轮碎点）
      const CELL = 40;
      const groups = new Map();
      for (let v = 0; v < mdl.vertexCount; v++) {
        const b = mdl.boneIdx[v * 4];
        if (!groups.has(b)) groups.set(b, []);
        groups.get(b).push(v);
      }
      const wheelVerts = (b) => {
        const cells = new Map();
        for (const v of groups.get(b) || []) {
          const k = Math.floor((mdl.uvs[v * 2] * W) / CELL) + "," + Math.floor((mdl.uvs[v * 2 + 1] * H) / CELL);
          if (!cells.has(k)) cells.set(k, []);
          cells.get(k).push(v);
        }
        const seen = new Set();
        let best = [];
        for (const k of cells.keys()) {
          if (seen.has(k)) continue;
          const st = [k]; seen.add(k); const acc = [];
          while (st.length) {
            const cur = st.pop(); acc.push(...cells.get(cur));
            const [cx, cy] = cur.split(",").map(Number);
            for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
              const nk = (cx + dx) + "," + (cy + dy);
              if (cells.has(nk) && !seen.has(nk)) { seen.add(nk); st.push(nk); }
            }
          }
          if (acc.length > best.length) best = acc;
        }
        return best;
      };
      // 蒙皮后的「图集像素」包围盒中心（轮是环，取包围盒中心稳健）
      const wheelCenter = (skin, b) => {
        const verts = wheelVerts(b);
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const v of verts) {
          const x = mdl.positions[v * 3], y = mdl.positions[v * 3 + 1];
          let X = x, Y = y;
          if (skin) {
            const M = skin[b * 16] !== undefined ? skin.subarray(b * 16, b * 16 + 16) : skin[b];
            X = M[0] * x + M[4] * y + M[12];
            Y = M[1] * x + M[5] * y + M[13];
          }
          const px = X + W / 2, py = H / 2 - Y;
          x0 = Math.min(x0, px); x1 = Math.max(x1, px);
          y0 = Math.min(y0, py); y1 = Math.max(y1, py);
        }
        return { c: [(x0 + x1) / 2, (y0 + y1) / 2], n: verts.length, size: [x1 - x0, y1 - y0] };
      };
      const skinWith = computeSkinMatrices(mdl, 0, [], null);
      const a2 = wheelCenter(skinWith, 1), b2 = wheelCenter(skinWith, 3);
      check(a2.n > 800 && b2.n > 800, `两个轮的顶点数应足够（${a2.n} / ${b2.n}）`);
      const dy = Math.abs(a2.c[1] - b2.c[1]);
      const base = Math.hypot(a2.c[0] - b2.c[0], a2.c[1] - b2.c[1]);
      check(dy < 30, `套静态姿势后两轮必须同高：Δy ${dy.toFixed(1)}px（>30 说明没拼到车架轴位）`);
      check(base > 1200 && base < 1400, `轮距应落在 1200~1400px（实得 ${base.toFixed(0)}px）`);
      // 轮径保持（纯平移 → 环的直径不变，850×1000px 量级）
      check(a2.size[0] > 600 && a2.size[0] < 950 && b2.size[0] > 600 && b2.size[0] < 950,
        `套姿势后轮径应保持（${a2.size[0].toFixed(0)} / ${b2.size[0].toFixed(0)}px）`);
      console.log(`   3186328539 单车静态姿势：轮A(${a2.c[0].toFixed(0)},${a2.c[1].toFixed(0)}) 轮B(${b2.c[0].toFixed(0)},${b2.c[1].toFixed(0)}) Δy ${dy.toFixed(1)} 轮距 ${base.toFixed(0)}`);
      // 承重对照：把静态姿势表摘掉（复现修复前）必须散开
      const saved = mdl.staticPoseTRS;
      mdl.staticPoseTRS = null;
      mdl._skin = null;
      const skinOff = computeSkinMatrices(mdl, 0, [], null);
      mdl.staticPoseTRS = saved;
      mdl._skin = null;
      const a1 = wheelCenter(skinOff, 1), b1 = wheelCenter(skinOff, 3);
      const dyOff = Math.abs(a1.c[1] - b1.c[1]);
      check(dyOff > 300, `摘掉静态姿势必须复现「两轮错位」：Δy ${dyOff.toFixed(1)}px（>300 才算判据承重）`);
      console.log(`   对照（无静态姿势）：Δy ${dyOff.toFixed(1)}px`);
    }
    // 反向：同族**有动画**的模型在 t=0 必须是恒等（零件留在图集位）
    const animated = wp.scene.layers.find((l) => l.puppet && (l.puppet.animations || []).length > 0) ||
      (() => {
        const w2 = loadWallpaper(3226487183);
        if (!w2) return null;
        attachPuppets(w2.scene, w2.parsed);
        return w2.scene.layers.find((l) => l.puppet && (l.puppet.animations || []).length > 0) || null;
      })();
    if (animated) {
      const m2 = animated.puppet;
      // 差分判据：有没有静态姿势表，蒙皮结果必须**逐位相同**（有动画的模型不读它）。
      // 不能断言「t=0 恒等」：frame0 ≠ 绑定姿势的那 20 个模型本就不回原网格。
      const skA = Float32Array.from(computeSkinMatrices(m2, 0, [], null) || []);
      const keep = m2.staticPoseTRS;
      m2.staticPoseTRS = null;
      m2._skin = null;
      const skB = Float32Array.from(computeSkinMatrices(m2, 0, [], null) || []);
      m2.staticPoseTRS = keep;
      m2._skin = null;
      let maxD = Math.abs(skA.length - skB.length);
      for (let i = 0; i < Math.min(skA.length, skB.length); i++) maxD = Math.max(maxD, Math.abs(skA[i] - skB[i]));
      check(maxD < 1e-6,
        `有动画的 puppet 不得读静态姿势表（${animated.name} 差分 ${maxD.toExponential(1)}）`);
      console.log(`   反向：有动画模型（${animated.name}）静态姿势差分 ${maxD.toExponential(1)}`);
    } else {
      console.log("   （跳过带动画模型的反向断言：库内找不到）");
    }
  }
}

// ---------- 3810943704 眼睛：MDAT 附着点局部 z 旋转必须进 world angles ----------
// 贴图里的眼睛已经是斜的。图层角 +12.6°/+19.3° 是写来抵消附着点 −16°/−19.5° 的，
// 只加平移会让眼睛再被拧过去。判据是壁纸源数据，不是把 apply 的公式再算一遍：
// 可见眼的 world z 必须离开 local z 超过 0.2rad，并且等于 local + MDAT 局部 z。
// recompose 再跑两遍必须停在同一个角（attachBindAngle 漏加会回到纯 local）。
{
  const wp = loadWallpaper(3810943704);
  if (!wp) {
    skipMissing("3810943704");
  } else {
    attachPuppets(wp.scene, wp.parsed);
    const byId = new Map(wp.scene.layers.map((l) => [l.id, l]));
    const eyes = wp.scene.layers.filter((l) => l.visible && (l.name === "eyejade2" || l.name === "eyejade3") && l.attachment);
    check(eyes.length === 2, `可见眼睛应是 eyejade2 + eyejade3 两层（实得 ${eyes.length}）`);
    const localZ = new Map(eyes.map((l) => [l.id, l.localAngles[2]]));
    applyAttachmentBindOrigins(wp.scene.layers);
    for (const eye of eyes) {
      const parent = byId.get(eye.parentId);
      const at = parent && parent.puppet && parent.puppet.attachments &&
        parent.puppet.attachments.find((a) => a.name === eye.attachment);
      check(!!at, `${eye.name}#${eye.id} 找不到附着点 ${eye.attachment}`);
      if (!at) continue;
      const az = Math.atan2(at.matrix[1], at.matrix[0]);
      const expect = localZ.get(eye.id) + az;
      check(Math.abs(az) > 0.2, `${eye.name} 附着点局部 z 应明显非零（${az.toFixed(4)} rad）`);
      check(Math.abs(eye.angles[2] - localZ.get(eye.id)) > 0.2,
        `${eye.name} 的 world z 必须离开 local（现 ${eye.angles[2].toFixed(4)}，local ${localZ.get(eye.id).toFixed(4)}）——忘加附着点旋转时这条红`);
      check(Math.abs(eye.angles[2] - expect) < 1e-4,
        `${eye.name}#${eye.id} world z ${eye.angles[2].toFixed(5)} 应等于 local+MDAT ${expect.toFixed(5)}`);
    }
    const butterfly = wp.scene.layers.find((l) => l.attachment === "butterfly" && l.visible);
    if (butterfly) {
      const bz = butterfly.angles[2];
      check(Math.abs(bz - butterfly.localAngles[2]) < 1e-4,
        `butterfly 附着点 z≈0，world 角不该被改（Δ ${(bz - butterfly.localAngles[2]).toFixed(5)}）`);
    }
    recomposeWorld(wp.scene.layers, new Set(eyes.map((l) => l.id)));
    recomposeWorld(wp.scene.layers, new Set(eyes.map((l) => l.id)));
    for (const eye of eyes) {
      const parent = byId.get(eye.parentId);
      const at = parent.puppet.attachments.find((a) => a.name === eye.attachment);
      const expect = localZ.get(eye.id) + Math.atan2(at.matrix[1], at.matrix[0]);
      check(Math.abs(eye.angles[2] - expect) < 1e-4,
        `recompose 两遍后 ${eye.name} 的 z 被冲掉了（${eye.angles[2].toFixed(5)}，期望 ${expect.toFixed(5)}）`);
    }
    console.log("   3810943704 眼睛角度：附着点局部 z 已进入 world，recompose 不冲掉");
  }
}

// ---------- 合成刚体附着点旋转（无库可跑：偏心挂件绕枢旋转 / t=0 非零基准 / 镜像缩放） ----------
{
  const matT = (tx, ty) => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, 0, 1]);
  const makeRig = ({ sx = 0.78, sy = 0.78, restZ = 0, dAng = -0.1162, withClock = false } = {}) => {
    const animLayer = {
      animation: 1,
      visible: true,
      blend: 1,
      rate: 1,
      additive: false,
      ...(withClock ? { clock: { frame: 0, paused: false, anchor: 0 } } : {}),
    };
    const parent = {
      id: 1,
      name: "body",
      parentId: null,
      origin: [2730, 911, 0],
      localOrigin: [2730, 911, 0],
      angles: [0, 0, 0],
      localAngles: [0, 0, 0],
      scale: [sx, sy, 1],
      localScale: [sx, sy, 1],
      parallaxDepth: [-1.06, -1.06],
      animationLayers: [animLayer],
      puppet: {
        bones: [
          { name: "root", parent: -1, matrix: matT(0, 0) },
          { name: "head", parent: 0, matrix: matT(0, 500) },
        ],
        invBindWorld: [matT(0, 0), matT(0, -500)],
        bindTRS: [
          new Float32Array([0, 0, 0, 0, 0, 0, 1, 1, 1]),
          new Float32Array([0, 500, 0, 0, 0, 0, 1, 1, 1]),
        ],
        attachments: [{ name: "face", bone: 1, matrix: matT(0, 700) }],
        animations: [{
          id: 1,
          fps: 1,
          mode: "single",
          frameCount: 2,
          tracks: [
            { frameCount: 2, keyframes: new Float32Array([0,0,0,0,0,0,1,1,1, 0,0,0,0,0,0,1,1,1]) },
            { frameCount: 2, keyframes: new Float32Array([0,500,0,0,0,restZ,1,1,1, 0,500,0,0,0,restZ + dAng,1,1,1]) },
          ],
        }],
      },
    };
    const localOrigin = [-20, -555, 0];
    const bangs = {
      id: 2,
      name: "bangs",
      parentId: 1,
      attachment: "face",
      origin: [2730 + sx * localOrigin[0], 911 + sy * localOrigin[1], 0],
      localOrigin: localOrigin.slice(),
      angles: [0, 0, 0.05],
      localAngles: [0, 0, 0.05],
      scale: [sx, sy, 1],
      localScale: [sx, sy, 1],
      parallaxDepth: null,
    };
    return { layers: [parent, bangs], parent, bangs, animLayer };
  };

  // 1) 正向缩放：附着点在骨上方 700px、挂件在附着点下方 555px → 旋转 -6.66° 时必须绕骨枢平移并转角
  {
    const { layers, bangs } = makeRig({ sx: 0.78, sy: 0.78, restZ: 0, dAng: -0.1162 });
    const follows = applyAttachmentBindOrigins(layers);
    check(
      bangs.parallaxDepth && Math.abs(bangs.parallaxDepth[0] - (-1.06)) < 1e-6,
      "合成刚体：挂件须继承父 puppet 的 parallaxDepth",
    );
    const base = bangs.origin.slice();
    followAttachments(follows, 1, null);
    // 网格空间里 (local=[-20, 645]) 绕骨枢 (0, 500) 旋转 dAng 的精确位移
    const rx = -20, ry = 145;
    const expX = 2730 + 0.78 * (rx * Math.cos(-0.1162) - ry * Math.sin(-0.1162));
    const expY = 911 + 0.78 * (500 + rx * Math.sin(-0.1162) + ry * Math.cos(-0.1162));
    check(
      hypot(bangs.origin[0] - expX, bangs.origin[1] - expY) < 1e-3,
      `合成刚体：t=1 位移应落在绕骨枢圆弧 (${expX.toFixed(2)},${expY.toFixed(2)})，实得 (${bangs.origin[0].toFixed(2)},${bangs.origin[1].toFixed(2)})` +
        `（纯平移误差 ~50px 时此条必红）`,
    );
    check(
      Math.abs(bangs.angles[2] - (0.05 - 0.1162)) < 1e-4,
      `合成刚体：angles[2] 应跟随骨骼转角 ${(0.05 - 0.1162).toFixed(4)}，实得 ${bangs.angles[2].toFixed(4)}`,
    );
    const snap = bangs.origin.slice();
    const snapAng = bangs.angles[2];
    followAttachments(follows, 1, null);
    check(
      hypot(bangs.origin[0] - snap[0], bangs.origin[1] - snap[1]) < 1e-6 &&
        Math.abs(bangs.angles[2] - snapAng) < 1e-6,
      "合成刚体：连调两次 followAttachments 必须幂等（origin 与 angles[2] 不累加）",
    );
    recomposeWorld(layers, new Set([2]));
    recomposeWorld(layers, new Set([2]));
    followAttachments(follows, 1, null);
    followAttachments(follows, 1, null);
    check(
      hypot(bangs.origin[0] - snap[0], bangs.origin[1] - snap[1]) < 1e-6 &&
        Math.abs(bangs.angles[2] - snapAng) < 1e-6,
      "合成刚体：recomposeWorld + 多次 followAttachments 仍须保持同一绕枢位置与旋转角",
    );
    followAttachments(follows, 0, null);
    check(
      hypot(bangs.origin[0] - base[0], bangs.origin[1] - base[1]) < 1e-6 &&
        Math.abs(bangs.angles[2] - 0.05) < 1e-6,
      "合成刚体：回到 t=0 时 origin 与 angles[2] 必须恢复基准姿势",
    );
  }

  // 2) 非零 t=0 初始姿态（3396722575 / 3363252053 / 3600333874 同款）+ clock 保护
  {
    const { layers, bangs, animLayer } = makeRig({ sx: 0.78, sy: 0.78, restZ: 0.5, dAng: 0.2, withClock: true });
    const follows = applyAttachmentBindOrigins(layers);
    check(
      animLayer.clock.frame === 0 && animLayer.clock.anchor === 0,
      "applyAttachmentBindOrigins 在 t=0 采样 restAngle 不得污染脚本 clip.clock",
    );
    followAttachments(follows, 0, null);
    // 在 t=0 处：平移相对 bindPos 来自 restZ=0.5 处附着点位置，但 dRot 必须为 0（不额外拧开）
    check(
      Math.abs(bangs.angles[2] - 0.05) < 1e-6,
      `t=0 非零 restAngle 基准下 follow(0) 不得额外旋转 angles[2]（实得 ${bangs.angles[2].toFixed(4)}）`,
    );
    followAttachments(follows, 1, null);
    check(
      Math.abs(bangs.angles[2] - (0.05 + 0.2)) < 1e-4,
      `t=0 基准之后再旋转 +0.2 rad 应准确叠加 dRot=+0.2（实得 ${(bangs.angles[2] - 0.05).toFixed(4)}）`,
    );
  }

  // 3) 负向镜像缩放：世界角方向反向，圆弧轨迹保持与镜像骨枢刚性贴合
  {
    const { layers, bangs } = makeRig({ sx: -0.78, sy: 0.78, restZ: 0, dAng: -0.1162 });
    const follows = applyAttachmentBindOrigins(layers);
    followAttachments(follows, 1, null);
    const rx = -20, ry = 145;
    const expX = 2730 - 0.78 * (rx * Math.cos(-0.1162) - ry * Math.sin(-0.1162));
    const expY = 911 + 0.78 * (500 + rx * Math.sin(-0.1162) + ry * Math.cos(-0.1162));
    check(
      hypot(bangs.origin[0] - expX, bangs.origin[1] - expY) < 1e-3,
      `合成镜像：origin 应落在镜像刚体弧 (${expX.toFixed(2)},${expY.toFixed(2)})，实得 (${bangs.origin[0].toFixed(2)},${bangs.origin[1].toFixed(2)})`,
    );
    check(
      Math.abs(bangs.angles[2] - (0.05 + 0.1162)) < 1e-4,
      `合成镜像：rotSign=-1 应使 angles[2] 变为 ${(0.05 + 0.1162).toFixed(4)}，实得 ${bangs.angles[2].toFixed(4)}`,
    );
  }
  console.log("   合成刚体附着点旋转（正向/t=0非零基准+clock保护/镜像缩放）：全部通过");
}

// ---------- 3232289987 流萤：点击入场动画旋转时前发/眼球须绕附着点枢轴刚体跟随 ----------
{
  const wp = loadWallpaper(3232289987);
  if (!wp) {
    skipMissing("3232289987");
  } else {
    attachPuppets(wp.scene, wp.parsed);
    const body = wp.scene.layers.find((l) => l.id === 409 && l.puppet);
    const bangs = wp.scene.layers.find((l) => l.id === 413 && l.attachment === "五官");
    const eyeR = wp.scene.layers.find((l) => l.id === 1619 && l.attachment === "五官");
    check(!!(body && bangs && eyeR), "3232289987 应包含 躯干#409、前发#413、右眼球#1619");
    if (body && bangs && eyeR) {
      const follows = applyAttachmentBindOrigins(wp.scene.layers);
      check(
        bangs.parallaxDepth && body.parallaxDepth &&
          Math.abs(bangs.parallaxDepth[0] - body.parallaxDepth[0]) < 1e-6,
        "3232289987 前发必须继承 躯干 的 parallaxDepth (-1.06)",
      );
      check(
        eyeR.parallaxDepth && body.parallaxDepth &&
          Math.abs(eyeR.parallaxDepth[0] - body.parallaxDepth[0]) < 1e-6,
        "3232289987 右眼球（原显式 0 0）必须覆盖为 躯干 的 parallaxDepth (-1.06)",
      );

      const bind = attachmentBind(body.puppet, "五官");
      const at = body.puppet.attachments.find((a) => a.name === "五官");
      const base = [bangs.origin[0], bangs.origin[1]];
      const eyeBase = [eyeR.origin[0], eyeR.origin[1]];
      const baseAng = bangs.angles[2];

      const skin = computeSkinMatrices(body.puppet, 1.5, body.animationLayers, null);
      const cur = attachmentWorld(body.puppet, "五官");
      followAttachments(follows, 1.5, () => null);

      // 真实现对照：用 躯干 头部同骨（bone 2）最靠近前发的真实蒙皮顶点位移当真值
      const m0 = skinnedMeshes(body.puppet, null, false);
      const m1 = skinnedMeshes(body.puppet, skin, false);
      const meshes = body.puppet.meshes && body.puppet.meshes.length > 1 ? body.puppet.meshes : [body.puppet];
      const targetX = bind[12] + bangs.localOrigin[0];
      const targetY = bind[13] + bangs.localOrigin[1];
      let best = { d: 1e9, dx: 0, dy: 0 };
      for (let mi = 0; mi < meshes.length; mi++) {
        const me = meshes[mi];
        if (!m0[mi] || !m1[mi]) continue;
        for (let i = 0; i < me.vertexCount; i++) {
          let wAt = 0;
          for (let k = 0; k < 4; k++) {
            if (me.boneIdx[i * 4 + k] === at.bone) wAt += me.weights[i * 4 + k];
          }
          if (wAt < 0.9) continue;
          const x0 = m0[mi].pos[i * 3];
          const y0 = m0[mi].pos[i * 3 + 1];
          const d = hypot(x0 - targetX, y0 - targetY);
          if (d < best.d) {
            best = {
              d,
              dx: (m1[mi].pos[i * 3] - x0) * body.scale[0],
              dy: (m1[mi].pos[i * 3 + 1] - y0) * body.scale[1],
            };
          }
        }
      }
      const bangsDx = bangs.origin[0] - base[0];
      const bangsDy = bangs.origin[1] - base[1];
      const attDx = (cur[12] - bind[12]) * body.scale[0];
      check(
        best.d < 50 && hypot(bangsDx - best.dx, bangsDy - best.dy) < 5,
        `3232289987 t=1.5s 前发位移 (${bangsDx.toFixed(1)},${bangsDy.toFixed(1)}) 应紧贴头部真实骨顶点 ` +
          `(${best.dx.toFixed(1)},${best.dy.toFixed(1)})，不得按五官远端仅平移 Δx=${attDx.toFixed(1)}`,
      );
      check(
        Math.abs(attDx - bangsDx) > 40,
        `3232289987 判别力守卫：纯平移与刚体旋转差值应 >40px（实测 ${Math.abs(attDx - bangsDx).toFixed(1)}px）`,
      );
      const boneRot = Math.atan2(cur[1], cur[0]) - Math.atan2(bind[1], bind[0]);
      check(
        Math.abs(boneRot) > 0.08 && Math.abs((bangs.angles[2] - baseAng) - boneRot) < 5e-3,
        `3232289987 t=1.5s 前发角度增量应等于头部骨骼旋转 ${boneRot.toFixed(4)}，实得 ${(bangs.angles[2] - baseAng).toFixed(4)}`,
      );
      check(
        hypot((eyeR.origin[0] - eyeBase[0]) - bangsDx, (eyeR.origin[1] - eyeBase[1]) - bangsDy) < 12 &&
          Math.abs(eyeR.angles[2] - bangs.angles[2]) < 1e-4,
        "3232289987 右眼球须与前发同角度、同轨迹跟随头部刚体运动",
      );

      // 幂等 + recompose 交互
      const snap = bangs.origin.slice();
      const snapAng = bangs.angles[2];
      const bangsRotDeg = (snapAng * 180 / Math.PI).toFixed(2);
      recomposeWorld(wp.scene.layers, new Set([413, 1619]));
      followAttachments(follows, 1.5, () => null);
      followAttachments(follows, 1.5, () => null);
      check(
        hypot(bangs.origin[0] - snap[0], bangs.origin[1] - snap[1]) < 1e-5 &&
          Math.abs(bangs.angles[2] - snapAng) < 1e-5,
        "3232289987 recomposeWorld + 连调 followAttachments 必须幂等",
      );

      followAttachments(follows, 7, () => null);
      check(
        hypot(bangs.origin[0] - base[0], bangs.origin[1] - base[1]) < 6 &&
          Math.abs(bangs.angles[2] - baseAng) < 0.01,
        `3232289987 t=7s 入场动画结束后前发应回到静息位（Δpos=${hypot(bangs.origin[0] - base[0], bangs.origin[1] - base[1]).toFixed(1)}px）`,
      );
      console.log(
        `   3232289987 前发/眼球 t=1.5s: 位移=(${bangsDx.toFixed(1)},${bangsDy.toFixed(1)}) ` +
          `vs 骨顶点=(${best.dx.toFixed(1)},${best.dy.toFixed(1)})（纯平移会甩偏 Δx=${attDx.toFixed(1)}），` +
          `转角=${bangsRotDeg}°`,
      );
    }
  }
}

if (skipped.size >= FIXTURE_COUNT - 1) {
  if (!hasLibrary()) skipCorpus("verify-attachments 对照壁纸", `${skipped.size} 张缺失`);
  else fail(`对照壁纸几乎全部缺席（跳过 ${skipped.size} 张），附着点语义未被实测`);
}
if (errors.length) {
  console.error(`\nverify-attachments：${errors.length} 项失败`);
  process.exit(1);
}
console.log("\nverify-attachments：全部通过");
