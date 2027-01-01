#!/usr/bin/env node
/**
 * 文字对象（组件挂件）渲染的离线校验：不依赖浏览器、不依赖 Canvas。
 *
 * 校验两块可以纯数值验证的逻辑：
 *   1. 布局：wrap / 限行省略号 / 对齐 / padding 的盒内坐标（measure 注入等宽近似）；
 *   2. 脚本：本机壁纸库全部 text.script 跑沙箱求值 —— 解析失败必须为 0，
 *      时钟/日期类脚本的结果与真实时间对得上。
 *
 * 用法：
 *   node scripts/verify-text.mjs            两项都跑
 *   node scripts/verify-text.mjs layout     只跑布局
 *   node scripts/verify-text.mjs script     只跑脚本
 *   WE_LIBRARY=/path/to/wallpapers node scripts/verify-text.mjs
 *
 * 退出码非 0 表示发现问题，可直接用于 CI。
 */
import { parsePkg, getEntry } from "../renderer/vendor/we-scene/pkg/container.js";
import fs from "node:fs";
import { join } from "node:path";

import { LIB, ROOT, imp, hasLibrary, skipCorpus, readSceneSources, readRendererSources } from "./lib/verify-kit.mjs";
const wtext = await imp("renderer/vendor/we-scene/render/text.js");
const engTimers = await imp("renderer/vendor/we-scene/render/engine-timers.js");
const parseMod = await imp("renderer/vendor/we-scene/scene/parse.js");
const userPropsMod = await imp("renderer/vendor/we-scene/scene/user-props.js");
const pkgContainer = await imp("renderer/vendor/we-scene/pkg/container.js");
const fontSanMod = await imp("renderer/vendor/we-scene/render/font-sanitize.js");
const pkgMod = await imp("renderer/vendor/we-scene/pkg/container.js");

// ---------- scene.pkg 读取（container.js 的最小子集，避免拖入浏览器依赖） ----------

const readText = (b) => new TextDecoder().decode(b);

// ---------- 布局校验（等宽 measure：1 字符 = 10px） ----------

// ---------- anchor:"none" 的盒放置（2026-10-04，3509578940 文字时钟被回归） ----------
/**
 * 规则：`anchor:"none"` 的文字层按**文字自己的对齐**贴 origin —— 盒的
 * left/right/center × bottom/top/center 边（或中线）落在 origin 上，layoutText 的
 * 对齐参考点 = 盒内与 origin 重合的那一点。两张墙的官方截图钉死了它：
 *  · 3694771168 周几（left+bottom）方框 = [origin, origin+size]（盒左下角贴 origin）；
 *  · 3509578940 时钟（center+center）官方墨迹中心 ≈ 脚本 origin —— 写死「左下角」
 *    会把整盒推 (−hw,−hh)，时钟落进剪贴蒙版的实心带里被整块抹掉（用户报的回归）。
 *
 * 判据**不做自证**：期望的 (sx, sy, refX, refY) 由本文件按语义**独立列出**（不复算
 * 实现公式），再断言「墨迹的 (halign,valign) 对齐点落在作者给的 origin 上」这条
 * 不变量 —— 旧实现（平移写死左下角 + 参考点写死 (0, boxH)）在 center/center 上
 * 正好差 (−hw,−hh)，本节能当场逮住。
 */
async function runAnchorNone() {
  const errors = [];
  const place = wtext.anchorNonePlacement;
  if (typeof place !== "function") {
    errors.push("text.js 未转出 anchorNonePlacement");
    return errors;
  }

  // 1) 9 组对齐的语义表（独立列出）+「墨迹对齐点 = origin」不变量
  const W = 324, H = 168, hw = W / 2, hh = H / 2;
  const TABLE = [
    // h          v         sx  sy   refX  refY
    ["left", "bottom", 1, 1, 0, H],
    ["left", "center", 1, 0, 0, hh],
    ["left", "top", 1, -1, 0, 0],
    ["center", "bottom", 0, 1, hw, H],
    ["center", "center", 0, 0, hw, hh],
    ["center", "top", 0, -1, hw, 0],
    ["right", "bottom", -1, 1, W, H],
    ["right", "center", -1, 0, W, hh],
    ["right", "top", -1, -1, W, 0],
  ];
  for (const [h, v, sx, sy, refX, refY] of TABLE) {
    const p = place(h, v, W, H);
    if (p.sx !== sx || p.sy !== sy)
      errors.push(`anchor:none ${h}/${v} 的半盒系数应是 (${sx},${sy})，实得 (${p.sx},${p.sy})`);
    if (Math.abs(p.refX - refX) > 1e-9 || Math.abs(p.refY - refY) > 1e-9)
      errors.push(`anchor:none ${h}/${v} 的参考点应是 (${refX},${refY})，实得 (${p.refX},${p.refY})`);
    // 不变量：把「盒（按系数平移后，以 origin 为心）内的 ref 点」映到世界，必须落在 origin。
    // 盒左缘（世界 x）= sx*hw − hw，加盒局部 refX；y 世界朝上、盒局部朝下，盒下缘 = sy*hh − hh。
    const worldX = sx * hw - hw + p.refX;
    const worldY = sy * hh - hh + (H - p.refY);
    if (Math.abs(worldX) > 1e-9 || Math.abs(worldY) > 1e-9)
      errors.push(`anchor:none ${h}/${v}: 墨迹对齐点世界坐标 (${worldX},${worldY}) 不在 origin 上（应 (0,0)）`);
  }

  // 2) 接线源码守卫：挂载期平移与两处布局参考点都必须走同一个出口
  const mount = readSceneSources({ includeEditorControls: false });
  const callSites = (mount.match(/wtext\.anchorNonePlacement/g) || []).length + (mount.match(/anchorNoneRef\(/g) || []).length;
  if (callSites < 3)
    errors.push(`anchor:none 的放置出口应有 3 处接线（挂载期 + 静态文字 + 媒体文字），实得 ${callSites}`);
  if (/if \(a === "none"\) \{\s*\n\s*adx \+= hw;/.test(mount))
    errors.push("anchor:none 的平移又写死了左下角（adx += hw / ady += hh），应走 anchorNonePlacement");

  // 3) 语料：anchor:none 必须真的存在，且 center/center 是多数派（规则就是按它定的）
  try {
    let noneTotal = 0, centerCenter = 0;
    for (const id of hasLibrary() ? fs.readdirSync(LIB) : []) {
      const pkgPath = join(LIB, id, "scene.pkg");
      if (!fs.existsSync(pkgPath)) continue;
      let pkg;
      try {
        pkg = parsePkg(fs.readFileSync(pkgPath));
      } catch {
        continue;
      }
      const sj = getEntry(pkg, "scene.json");
      if (!sj) continue;
      let scene;
      try {
        scene = JSON.parse(readText(sj));
      } catch {
        continue;
      }
      for (const o of scene.objects || []) {
        if (o.text === undefined || o.anchor !== "none") continue;
        noneTotal++;
        if ((o.horizontalalign || "center") === "center" && (o.verticalalign || "center") === "center") centerCenter++;
      }
    }
    if (noneTotal > 0) {
      if (noneTotal < 1000) errors.push(`anchor:none 语料只有 ${noneTotal} 层，夹具可疑（本机约 2194）`);
      if (centerCenter < noneTotal * 0.5)
        errors.push(`anchor:none 里 center/center 只占 ${centerCenter}/${noneTotal} —— 规则依据的多数派不成立，夹具/语料变了`);
    }
  } catch {
    /* 没装壁纸库：跳过语料项（与其它 verifier 同策略） */
  }

  // 4) anchor:"none" 的偏移走 textAnchorOffset（不改写 layer.origin / localOrigin）：
  //    3543723414 中 287 Clock（parent=286, valign=bottom, scale 脚本）曾因把半盒偏移写进
  //    layer.origin / localOrigin，在 recomposeWorld 后把子层 288 PM / 289 Date 一并拽跑，
  //    同时把 anchorRef(0,0) 再放大 scale 倍导致上下错位。
  try {
    const camMod = await imp("renderer/vendor/we-scene/render/renderer-camera.js");
    const hitMod = await imp("renderer/vendor/we-scene/render/hittest.js");
    const rndMod = await imp("renderer/vendor/we-scene/render/renderer.js");
    const { mat4Scale, mat4TransformPoint } = await imp("renderer/vendor/we-scene/render/math.js");
    const sc = parseMod.parseScene({
      general: { orthogonalprojection: { width: 1920, height: 1080 } },
      objects: [
        { id: 286, text: "Day", origin: "600 600 0", scale: "1 1 1", size: "120 40", horizontalalign: "center", verticalalign: "center" },
        { id: 287, text: "7:42", parent: 286, origin: "10 -20 0", scale: { value: "1.2 1.2 1", script: "export function update(v){ return v; }" }, size: "100 50", anchor: "none", horizontalalign: "center", verticalalign: "bottom" },
        { id: 289, text: "1 Jan", parent: 287, origin: "30 -10 0", scale: "1 1 1", size: "80 30", horizontalalign: "center", verticalalign: "center" },
      ],
    }, {});
    const clock = sc.layers.find((l) => l.id === 287);
    const date = sc.layers.find((l) => l.id === 289);
    const p = place(clock.textHAlign, clock.textVAlign, clock.size[0], clock.size[1]);
    clock.textAnchorOffset = [(p.sx * clock.size[0]) / 2, (p.sy * clock.size[1]) / 2];
    if (clock.textAnchorOffset[0] !== 0 || clock.textAnchorOffset[1] !== 25) {
      errors.push(`textAnchorOffset 计算偏差：应 (0,25)，实得 (${clock.textAnchorOffset.join(",")})`);
    }
    clock.localScale = [1.5, 1.5, 1];
    parseMod.recomposeWorld(sc.layers, parseMod.collectTransformDirty(sc.layers));
    // 关键不变量：Clock 自己的 origin 不被半盒偏移污染，子层 Date 仅跟随 Clock 原点 (610,580) + 1.5*(30,-10) = (655,565)
    if (Math.abs(clock.origin[0] - 610) > 1e-6 || Math.abs(clock.origin[1] - 580) > 1e-6) {
      errors.push(`recomposeWorld 后 parent origin 不应含半盒偏移：期望 (610,580)，实得 (${clock.origin[0]},${clock.origin[1]})`);
    }
    if (Math.abs(date.origin[0] - 655) > 1e-6 || Math.abs(date.origin[1] - 565) > 1e-6) {
      errors.push(`recomposeWorld 把半盒偏移传染给了子层：期望 Date origin (655,565)，实得 (${date.origin[0]},${date.origin[1]})`);
    }
    const cam = { perspective: false, projH: 1080, viewW: 1920, viewH: 1080, offX: 0, offY: 0 };
    const camCtrl = camMod.createCameraTransformController({ active: false });
    const m = camCtrl.layerModelMatrix(clock, cam);
    const quad = mat4Scale(m, clock.size[0] * clock.scale[0], clock.size[1] * clock.scale[1], 1);
    const qWorld = hitMod.layerQuadWorld(clock, 1080, rndMod.ALIGN);
    const want = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
    for (let i = 0; i < want.length; i++) {
      const [lx, ly] = want[i];
      const pt = mat4TransformPoint(quad, lx, ly, 0);
      const qc = qWorld.corners[i];
      if (Math.abs(pt[0] - qc[0]) > 1e-4 || Math.abs(pt[1] - qc[1]) > 1e-4) {
        errors.push(`layerModelMatrix 与 layerQuadWorld 角点 ${i} 不一致：model=(${pt[0]},${pt[1]}) quad=(${qc[0]},${qc[1]})`);
      }
      const inv = hitMod.worldToLayerLocal(clock, pt[0], pt[1], 1080, 0, 0, rndMod.ALIGN);
      if (Math.abs(inv.lx - lx) > 1e-5 || Math.abs(inv.ly - ly) > 1e-5) {
        errors.push(`textAnchorOffset 逆变换误差过大：期望 (${lx},${ly})，实得 (${inv.lx},${inv.ly})`);
      }
    }
    const cb = camMod.layerCullBoundsOf(clock, cam, { active: false });
    // origin=(610,580), projH=1080 -> 500; textAnchorOffset=(0,25), scale=1.5 -> cy = 500 - 25*1.5 = 462.5
    if (!cb || Math.abs(cb.cx - 610) > 1e-4 || Math.abs(cb.cy - 462.5) > 1e-4) {
      errors.push(`layerCullBoundsOf 未应用 textAnchorOffset：期望 (610,462.5)，实得 (${cb?.cx},${cb?.cy})`);
    }

    // 5) 文字 color/alpha 只乘一次，且忽略 layer.brightness / textBackgroundbrightness（3543723414 / 3855193145 官方实测）：
    //    Canvas2D 在非 opaquebackground 下以纯白 alpha=1 栅格化，renderer.js/renderer-fsr.js 单次乘 textCol 与 alpha，
    //    且 `bright = layer.isText ? 1 : layer.brightness`，避免 0.25 平方变 0.0625 或 brightness=2..6 触发误 bloom/白化。
    const rSrc = readRendererSources();
    const fsrSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/renderer-fsr.js"), "utf8");
    if (!/layer\.isText\s*\?\s*1\s*:\s*layer\.brightness/.test(rSrc)) {
      errors.push("renderer.js 文字层未屏蔽 layer.brightness（会把 3543723414 点击提示送进 HDR bloom 或把 3855193145 蓝字冲白）");
    }
    if (!/layer\.isText\s*\?\s*1\s*:\s*layer\.brightness/.test(fsrSrc)) {
      errors.push("renderer-fsr.js 文字层未同步屏蔽 layer.brightness 与 textOpaquebackground 单乘");
    }
    if (!/layer\.isText && layer\.textOpaquebackground[\s\S]{0,60}\?\s*\[1,\s*1,\s*1,\s*1\]/.test(rSrc)) {
      errors.push("renderer.js textOpaquebackground=true 时未绕开二次颜色/alpha 乘法");
    }
    if (!/color:\s*opq\s*\?\s*\(layer\.textColor \|\| layer\.color \|\| \[1, 1, 1\]\)\s*:\s*\[1, 1, 1\]/.test(mount) ||
        !/alpha:\s*opq\s*\?\s*layer\.alpha\s*:\s*1/.test(mount) ||
        !/brightness:\s*1,/.test(mount) ||
        !/backgroundbrightness:\s*1,/.test(mount)) {
      errors.push("puppets.ts drawTextLayer 参数未按透明底纯白掩码 / opaquebackground 单乘与 brightness=1 接线");
    }
    if (!/textLimitwidth \? 1 : 0/.test(mount) || !/textLimituseellipsis \? 1 : 0/.test(mount)) {
      errors.push("puppets.ts 文字重绘缓存 key 缺 limitwidth / maxrows / limitrows / limituseellipsis");
    }
  } catch (e) {
    errors.push(`textAnchorOffset / 单乘接线校验异常：${String(e.message || e)}`);
  }
  return errors;
}

function runLayout() {
  const errors = [];
  const CHAR_W = 10;
  const measure = (s) => s.length * CHAR_W;
  const eq = (a, b, msg) => {
    if (Math.abs(a - b) > 0.51) errors.push(`${msg}: 期望 ${b} 实得 ${a}`);
  };

  // 1) 单行居中：盒子 200×100，文本 5 字符（50px）→ x=(200-50)/2=75, y=(100-31.25)/2
  {
    const l = wtext.layoutText("hello", { boxW: 200, boxH: 100, pointsize: 25, lineHeight: 31.25, halign: "center", valign: "center" }, measure);
    eq(l.lines[0].x, 75, "单行居中 x");
    eq(l.lines[0].y, (100 - 31.25) / 2, "单行居中 y");
    if (l.lines.length !== 1) errors.push("单行应只有 1 行");
  }
  // 2) 左/顶对齐贴盒子中线（= 层 origin），不是贴盒边（WE 语义，见 text-layout 注释）
  {
    const l = wtext.layoutText("hi", { boxW: 200, boxH: 100, pointsize: 20, lineHeight: 25, padding: 12, halign: "left", valign: "top" }, measure);
    eq(l.lines[0].x, 100, "左对齐贴 origin（盒中线）x");
    eq(l.lines[0].y, 50, "顶对齐贴 origin（盒中线）y");
  }
  // 3) 右对齐：行右缘贴盒中线
  {
    const l = wtext.layoutText("abcd", { boxW: 200, boxH: 100, pointsize: 20, lineHeight: 25, padding: 10, halign: "right" }, measure);
    eq(l.lines[0].x, 100 - 40, "右对齐 x");
  }
  // 4) 限宽换行：40 字符 400px，盒内宽 150 → 每行 ≤15 字符，且空格处断行
  {
    const text = "aaa bbb ccc ddd eee fff ggg hhh iii jjj kkk lll mmm"; // 51 字符
    const l = wtext.layoutText(text, { boxW: 170, boxH: 500, pointsize: 20, lineHeight: 25, limitwidth: true, maxwidth: 150, halign: "left" }, measure);
    if (l.lines.length < 3) errors.push(`换行后应 ≥3 行，实得 ${l.lines.length}`);
    for (const ln of l.lines) {
      if (ln.width > 150 + 0.51) errors.push(`行宽超限: ${ln.width} (${ln.text})`);
    }
    // 空格断行：除最后一行外，行尾不应是空格、下一行行首不应是空格
    for (let i = 0; i < l.lines.length - 1; i++) {
      if (l.lines[i].text.endsWith(" ")) errors.push("断行点吃进了行尾空格");
      if (l.lines[i + 1].text.startsWith(" ")) errors.push("断行点吃进了行首空格");
    }
    // 拼回（去空格差异）应与原文等长 —— 无字符丢失
    const joined = l.lines.map((x) => x.text).join("").replace(/ /g, "");
    if (joined !== text.replace(/ /g, "")) errors.push("换行丢失字符");
  }
  // 5) 限行 + 省略号：6 行内容限 2 行 → 2 行且带 …，且 … 后宽度不超限
  {
    const text = "aaaa\nbbbb\ncccc\ndddd\neeee\nffff";
    const l = wtext.layoutText(text, { boxW: 300, boxH: 300, pointsize: 20, lineHeight: 25, limitrows: true, maxrows: 2, limituseellipsis: true }, measure);
    if (l.lines.length !== 2) errors.push(`限 2 行实得 ${l.lines.length}`);
    if (!l.truncated) errors.push("应标记 truncated");
    if (!l.lines[1].text.endsWith("…")) errors.push("截断行应以省略号结尾");
    if (l.lines[1].width > 300 + 0.51) errors.push("省略号行超宽");
    if (!l.lines[0].text.startsWith("aaaa")) errors.push("截断保留首行内容");
  }
  // 6) 多行垂直居中：3 行 × 行高 25 = 75，盒高 100 → y0 = 12.5
  {
    const l = wtext.layoutText("a\nb\nc", { boxW: 100, boxH: 100, pointsize: 20, lineHeight: 25, valign: "center" }, measure);
    eq(l.lines[0].y, 12.5, "多行垂直居中 y0");
    eq(l.lines[2].y, 12.5 + 50, "第三行 y");
  }
  // 7) CJK 无空格硬断
  {
    const text = "一二三四五六七八九十"; // 10 字 100px，限 40px
    const l = wtext.layoutText(text, { boxW: 60, boxH: 300, pointsize: 20, lineHeight: 25, limitwidth: true, maxwidth: 40, halign: "left" }, measure);
    if (l.lines.length !== 3) errors.push(`CJK 硬断应 3 行实得 ${l.lines.length}`);
    const joined = l.lines.map((x) => x.text).join("");
    if (joined !== text) errors.push("CJK 硬断丢字");
  }
  // 8) \n 显式换行与空行保留
  {
    const l = wtext.layoutText("a\n\nb", { boxW: 100, boxH: 300, pointsize: 20, lineHeight: 25 }, measure);
    if (l.lines.length !== 3) errors.push(`显式换行应 3 行（含空行）实得 ${l.lines.length}`);
  }
  // 9) 编辑器默认 padding=32 装不进小盒子时当 0（3122339805 日历格 36×42、标题 51×23）
  {
    if (typeof wtext.effectiveTextPadding !== "function") {
      errors.push("text.js 未导出 effectiveTextPadding");
    } else {
      eq(wtext.effectiveTextPadding(36, 42, 32), 0, "日历格 padding=32 应夹成 0");
      eq(wtext.effectiveTextPadding(51, 23, 32), 0, "标题条 padding=32 应夹成 0");
      eq(wtext.effectiveTextPadding(302, 226, 82), 82, "时钟 padding=82 装得下应保留");
      eq(wtext.effectiveTextPadding(592, 214, 32), 32, "世界时钟 592 盒 padding=32 应保留");
    }
    const cell = wtext.layoutText("01", { boxW: 36, boxH: 42, pointsize: 9, lineHeight: 12, padding: 32, halign: "center", valign: "center" }, measure);
    eq(cell.lines[0].x, (36 - 20) / 2, "小盒默认 padding 夹 0 后居中 x");
    const hdr = wtext.layoutText("CITY", { boxW: 51, boxH: 23, pointsize: 9, lineHeight: 12, padding: 32, halign: "left", valign: "center" }, measure);
    eq(hdr.lines[0].x, 51 / 2, "标题条左对齐贴盒中线（origin）");
  }
  // 10) 占位小盒（2×2）+ limitwidth：换行只认 maxwidth，不得 min(innerW)。
  //    3785267658 牛来的歌名/歌手层就是 2×2 占位盒 + maxwidth=450 —— 钳到 innerW=2
  //    会每字一行再被 maxrows=1 收成单独「…」，整层空白（实机画布像素 0 证实）。
  {
    const l = wtext.layoutText("相位迁移", { boxW: 2, boxH: 2, pointsize: 32, lineHeight: 50, limitwidth: true, maxwidth: 450, maxrows: 1, limitrows: true, limituseellipsis: true, halign: "left", valign: "center" }, measure);
    if (l.lines.length !== 1) errors.push(`占位小盒限宽应单行，实得 ${l.lines.length} 行`);
    if (l.lines[0].text !== "相位迁移") errors.push(`占位小盒内容应完整，实得 ${JSON.stringify(l.lines[0].text)}`);
    if (l.truncated) errors.push("占位小盒不应被截断（40px 内容远低于 maxwidth 450）");
    if (l.lines[0].text === "…") errors.push("限宽不得把内容收成单独省略号（旧 innerW 钳位回归）");
    // 11) 对称扩边：墨水右溢必须换算成边距（画布随内容长，盒中心=origin 不动）
    const m = wtext.textCanvasMarginGrow(l, 2, 2, 8);
    const need = 1 + 4 * CHAR_W - 2; // x=1 + 宽 40 − 盒宽 2
    if (m < need) errors.push(`扩边应覆盖墨水右溢 ${need}，实得 ${m}`);
    // 不溢出的常规盒：扩边退化为基础边距
    const l2 = wtext.layoutText("hi", { boxW: 200, boxH: 100, pointsize: 20, lineHeight: 25, halign: "center", valign: "center" }, measure);
    eq(wtext.textCanvasMarginGrow(l2, 200, 100, 32), 32, "不溢出时扩边 = 基础边距");
    if (typeof wtext.inkOverflow !== "function") errors.push("text.js 未导出 inkOverflow");

    // 12) shouldGrowMediaPlaceholder 两条件（缺一不扩）——曾因只看「盒子小」
    //     误伤三体 3509243656 的普通脚本 2×2 层（字忽大忽小/消失）。
    if (typeof wtext.shouldGrowMediaPlaceholder !== "function") {
      errors.push("text.js 未导出 shouldGrowMediaPlaceholder");
    } else {
      const grow = wtext.shouldGrowMediaPlaceholder;
      // 媒体钩子 + 2×2：允许扩（真正改不改 size 由 textCanvasMarginGrow 定）
      if (!grow(2, 2, true)) errors.push("媒体 2×2 歌名层应允许扩边");
      // 同 2×2 但非媒体层（三体 time/State）：不允许
      if (grow(2, 2, false)) errors.push("非媒体 2×2 脚本层不应扩边");
      // 正常大盒即使是媒体层：不允许（2938612768 标题几何不动）
      if (grow(200, 100, true)) errors.push("正常大盒媒体层不应扩边");
    }
    // textCanvasMarginGrow 在墨水装得下时退回基础边距（短词 Paused/Playing
    // 保持原布局），装不下才扩——这是「允许扩边」后真正改 size 的闸。
    {
      const lShort = wtext.layoutText("Playing", { boxW: 2, boxH: 2, pointsize: 12, lineHeight: 16, maxwidth: 500, halign: "left", valign: "center" }, (s) => s.length * 12 * 0.55);
      eq(wtext.textCanvasMarginGrow(lShort, 2, 2, 72), 72, "短词在基础边距内时 grow 退回基础边距");
      const grown = wtext.textCanvasMarginGrow(lShort, 2, 2, 4);
      if (grown <= 4) errors.push("短词超出小边距时 grow 必须 > 基础边距");
    }

    // 13) 静态文字层溢出：预设值常比作者导出时的快照长，必须按墨水扩边，否则
    //     画布右缘切字。3427522122 的城市名 "SÃO PAULO"（盒 150×113，pointsize 24
    //     → em 96，实测宽 432）从盒中线 x=75 起排到 507，基础边距只有 200 → 画布
    //     止于 550，屏幕上只剩 "SÃO P" + 半个 A（看着像 "SÃO PF"）。
    //     注意基础边距本身**小于** em（textCanvasMargin 内部封顶 256），所以
    //     「按字号估的边距」不可能覆盖长文本，扩边是唯一出路。
    {
      const em = 96;
      const city = wtext.layoutText("SÃO PAULO", { boxW: 150, boxH: 113, pointsize: em, lineHeight: em * 1.25, halign: "left", valign: "center" }, (s) => s.length * 48);
      const need = 150 / 2 + 9 * 48 - 150; // 盒中线 + 行宽 − 盒宽 = 357
      eq(need, 357, "城市名墨水右溢应为 357（本判据的算术自查）");
      const grow = wtext.textCanvasMarginGrow(city, 150, 113, 200);
      if (grow < need) errors.push(`城市名 "SÃO PAULO" 扩边应覆盖墨水右溢 ${need}，实得 ${grow}`);
      // 作者默认的 "TYO"（9 字缩到 3 字）在基础边距内：不扩边，原布局一字不动
      const tyo = wtext.layoutText("TYO", { boxW: 150, boxH: 113, pointsize: em, lineHeight: em * 1.25, halign: "left", valign: "center" }, (s) => s.length * 48);
      eq(wtext.textCanvasMarginGrow(tyo, 150, 113, 200), 200, "短城市名（TYO）应退回基础边距");
    }
  }
  // 14) 接线：挂载期必须对**静态**文字层调用上面的扩边，且护栏齐全
  //     （无脚本 / 无 tint 蒙版 / 锚点安全；有效果层只吃**墨水**、不吃基础边距）。
  //     纯函数的算术对不代表渲染路径用了它 —— 3427522122 的回归就是「函数在、没人调」。
  {
    const src = readSceneSources({ includeEditorControls: false });
    const at = src.indexOf("let margin = baseMargin");
    const block = at >= 0 ? src.slice(at, at + 4000) : "";
    if (!block) errors.push("scene-mount 找不到文字挂载边距段（textCanvasMarginGrow 的调用点）");
    const need = [
      ["textCanvasMarginGrow(layout, item.boxW, item.boxH, margin)", "挂载期必须按墨水扩边"],
      ["!item.sandbox", "扩边必须排除脚本层（脚本改 thisLayer.size，且命中区由脚本驱动）"],
      // 有效果层：链 FBO/合成 quad 都按 layer.size，基础边距（32 号字 +256×2）会把
      // 几何撑到盒子 4.6 倍 —— 3694771168 的 hollow_out 方块从 84.6px 长成 392px。
      ["hasVisibleEffects && !isTintMask", "带效果层不吃基础边距（效果链几何按盒归一）"],
      ["textLayerHasTintMask", "扩边必须排除 tint 蒙版层"],
      ["anchorSafe", "扩边必须排除方向锚点层（origin 在挂载期按原盒平移过）"],
    ];
    for (const [needle, why] of need) {
      if (!src.includes(needle)) errors.push(`${why}（缺 ${needle}）`);
    }
    // limitwidth 的层由作者显式要求换行，扩边同样按排版结果的墨水算，不能改用盒子
    if (!block.includes("limitwidth: !!layer.textLimitwidth")) {
      errors.push("挂载期排版入参必须与逐帧路径同源（limitwidth/maxwidth 等）");
    }
  }
  // 15) 逐帧扩边：内容变长的**脚本/媒体**文字层都要按墨水扩边，闸门只能挡三类
  //     「扩边会改效果几何」的层 —— tint 蒙版、方向锚点、**带可见效果的文字层**
  //     （效果链 FBO / 盒驱动效果如 hollow_out 的几何 = 层矩形，3815761795 周几盒
  //     126×141 被 2px 溢出扩成 256×271，黑框比字形还大）—— 不能再要求
  //     hasMediaHook，否则「脚本产出比作者快照长」的值全是静默截断：
  //     3155776049 日期 2003年2月16日 溢出 83px、3662790108 银河系公转速度
  //     溢出 465px、3509243656 的 2×2 占位横条 溢出 1801px。
  {
    const src = readSceneSources({ includeEditorControls: false });
    const perFrame = /if \(!wtext\.textLayerHasTintMask\(layer\) && anchorSafe && !it\.blocksGeometry\) \{\s*\n\s*const grow = wtext\.textCanvasMarginGrow\(layout, bw, bh, M\);/;
    if (!perFrame.test(src)) {
      errors.push("逐帧扩边闸门应只排除 tint 蒙版/方向锚点/真实盒驱动效果层（blocksGeometry，3815761795），不得再要求 hasMediaHook（脚本层长文本会静默截断）");
    }
    if (!/item\.blocksGeometry = hasFixedGeometryEffect && !hasSelfRefComposite;/.test(src)) {
      errors.push("挂载期必须把 blocksGeometry 存进 item：只有固定几何类效果（+ 非自引用）才阻挡墨水扩边（3556568863/3815761795）");
    }
    if (!/const FIXED_GEOMETRY_EFFECT = \/hollow_out\|geometric_transform\|\(\.\.\.\)/.test(src) && !/FIXED_GEOMETRY_EFFECT = \/hollow_out\|geometric_transform/.test(src)) {
      errors.push("固定几何类效果白名单必须存在（hollow_out / geometric_transform / tint）：普通滤镜不得锁盒，否则大字号文字被紧盒裁掉（3556568863）");
    }
    if (!/startsWith\(`_rt_imageLayerComposite_\$\{layer\.id\}_`\)/.test(src)) {
      errors.push("必须识别「pass 贴图槽 = 自己的合成 RT」的自引用层（3815761795）");
    }
    // 裁字诊断：扩边后仍装不下必须留痕（tint 蒙版层刻意不扩，以前只会静默少几个字）
    if (!src.includes("文字被画布裁切")) {
      errors.push("缺少裁字诊断（updateTexts 里应报告仍被画布切掉的文字层）");
    }
  }
  return errors;
}

// ---------- 脚本校验（全库 + 已知语义样例） ----------

function runScripts() {
  const errors = [];
  const stats = { total: 0, sandboxed: 0, noUpdate: 0, parseFail: 0, updateFail: 0, staticText: 0 };
  const updateFails = [];

  const userPropertiesFor = (project) => userPropsMod.flattenUserProperties(project?.general?.properties || {});
  // 求值期（update/init）脚本抛错：WE 本身也容忍（保留旧文本），不计失败，仅统计
  const runtimeErrs = [];

  for (const item of hasLibrary() ? fs.readdirSync(LIB) : []) {
    const dir = join(LIB, item);
    if (!fs.statSync(dir).isDirectory()) continue;
    let pkgPath = join(dir, "scenes/scene.pkg");
    if (!fs.existsSync(pkgPath)) pkgPath = join(dir, "scene.pkg");
    if (!fs.existsSync(pkgPath)) continue;
    let pkg;
    try {
      pkg = parsePkg(fs.readFileSync(pkgPath));
    } catch {
      continue;
    }
    const sj = getEntry(pkg, "scene.json");
    if (!sj) continue;
    const pj = getEntry(pkg, "project.json");
    let project = null;
    try {
      project = pj ? JSON.parse(readText(pj)) : null;
    } catch {
      /* 无属性表 */
    }
    const userProps = userPropertiesFor(project);
    let scene;
    try {
      scene = JSON.parse(readText(sj).replace(/^\uFEFF/, ""));
    } catch {
      continue;
    }
    const sceneShared = {}; // WE shared 全局：同场景文字脚本共享
    for (const o of scene.objects || []) {
      if (o.text === undefined || o.text === null) continue;
      stats.total++;
      const script = typeof o.text === "object" && o.text ? o.text.script || null : null;
      const staticText = typeof o.text === "object" && o.text ? String(o.text.value ?? "") : String(o.text);
      if (!script) {
        stats.staticText++;
        continue;
      }
      // 与渲染器同路径：先过 parseScene 的字段归一化（{user,value} 解引用等）
      const layer = parseMod.parseScene({ objects: [o] }, project).layers[0];
      const layerTextStore = new Map();
      const sandbox = wtext.evalTextScript(layer.textScript, layer.textScriptProps, {
        text: layer.text ?? "",
        font: layer.textFont || "",
        pointsize: layer.textPointsize,
        color: layer.textColor,
        angles: layer.angles,
        origin: layer.origin,
        scale: layer.scale,
        visible: layer.visible,
        canvasSize: { width: 1920, height: 1080 },
        userProperties: userProps,
        shared: sceneShared,
        getLayerText: (name) => layerTextStore.get(name),
        onError: (e, phase) => {
          if (phase === "parse") {
            stats.parseFail++;
            errors.push(`脚本解析失败 [${item} ${o.name}]: ${e.message?.slice(0, 120)}`);
          } else {
            stats.updateFail++;
            runtimeErrs.push(`运行期错误 ${phase} [${item} ${o.name}]: ${e.message?.slice(0, 100)}`);
          }
        },
      });
      if (!sandbox) {
        // 无 update/mediaPropertiesChanged（混淆脚本等）→ 渲染路径回退静态文本
        stats.noUpdate++;
        continue;
      }
      stats.sandboxed++;
      sandbox.init();
      sandbox.applyUserProperties(userProps);
      layerTextStore.set(o.name || "", String(layer.text ?? ""));
      try {
        const r = sandbox.callUpdate(String(layer.text ?? ""));
        if (r === null && !sandbox.hasUpdate) {
          // 纯回调脚本（无 update）的 store = 静态文本起步，是显示与回调读写
          // 的共同载体；首帧（回调未发）就被清空才算异常。
          // update 脚本不查这条：新语义下其 value 链以空串起步（WE 打字机前提，
          // 见下方「打字机模板」用例），起步即空是设计行为而非「内容被写没」。
          if (sandbox.thisLayer.text !== String(layer.text ?? "") && sandbox.thisLayer.text === "") {
            updateFails.push({ item, name: o.name });
          }
        }
      } catch (e) {
        stats.updateFail++;
        updateFails.push({ item, name: o.name, err: e.message });
      }
    }
  }
  if (updateFails.length > 0) {
    for (const f of updateFails.slice(0, 10)) {
      errors.push(`update() 抛错 [${f.item} ${f.name}]: ${String(f.err).slice(0, 120)}`);
    }
  }

  // ---- 已知语义样例：时钟脚本（2134765860）----
  // scriptproperties: 24h 制 + 显示秒 + ":" 分隔 → "HH:MM:SS" 且等于当前时刻
  {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const sb = wtext.evalTextScript(
      "export var scriptProperties = createScriptProperties().addCheckbox({ name: 'use24hFormat', value: true }).finish();\n" +
        "export function update(value) {\n" +
        "  let t = new Date();\n" +
        "  let h = t.getHours();\n" +
        "  if (!scriptProperties.use24hFormat) { h %= 12; if (h === 0) h = 12; }\n" +
        "  return pad(h) + scriptProperties.delimiter + pad(t.getMinutes()) + scriptProperties.delimiter + pad(t.getSeconds());\n" +
        "}\n" +
        "function pad(n) { return ('00' + n).slice(-2); }\n",
      { use24hFormat: true, delimiter: ":", showSeconds: { user: "x", value: true } }, // {user,value} 包装容错
      { text: "12:34" },
    );
    if (!sb || !sb.hasUpdate) errors.push("时钟样例沙箱构建失败");
    else {
      const r = sb.callUpdate("");
      const expect = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
      // 秒进位竞态：与两个相邻秒之一相符即可
      const d = new Date(now.getTime() + 1000);
      const expect2 = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      if (r !== expect && r !== expect2) errors.push(`时钟求值不符: 期望 ${expect} 实得 ${r}`);
    }
  }
  // ---- 声明默认值回落：scene 未提供属性时用 createScriptProperties 的声明值 ----
  {
    const sb = wtext.evalTextScript(
      "export var scriptProperties = createScriptProperties().addText({ name: 'delimiter', value: ';' }).finish();\n" +
        "export function update(v) { return 'a' + scriptProperties.delimiter + 'b'; }\n",
      {},
      { text: "" },
    );
    const r = sb.callUpdate("");
    if (r !== "a;b") errors.push(`声明默认值回落不符: ${r}`);
  }
  // ---- 打字机模板：value 链从空串起步（WE 语义，3786330502 实机曾卡死在
  //      「Wallpaper Music夜」；3395777145 官方预览图是干净完整歌名）----
  // 用麻匪的真实脚本（scene.pkg objects[99]）驱动完整打字流程：首帧 value 必须
  // 是空串，媒体事件到达后逐帧打出歌名，最终文本**不含静态占位前缀**。
  {
    const twId = "3786330502";
    const twPkg = join(LIB, twId, "scene.pkg");
    if (!hasLibrary() || !fs.existsSync(twPkg)) {
      console.log("  （跳过打字机语料：本机无 3786330502）");
    } else {
      const pkg = parsePkg(fs.readFileSync(twPkg));
      const sj = JSON.parse(Buffer.from(getEntry(pkg, "scene.json")).toString("utf8").replace(/^﻿/, ""));
      const obj = (sj.objects || []).find((o) => o && o.name === "歌曲名称");
      const script = obj?.text?.script;
      const staticText = String(obj?.text?.value ?? "");
      if (!script || !script.includes("addLastChar")) {
        errors.push("打字机语料结构变了（未找到 addLastChar 脚本），用例需更新");
      } else {
        const sb = wtext.evalTextScript(script, obj.text.scriptproperties || {}, {
          text: staticText,
          canvasSize: { width: 1920, height: 1080 },
          userProperties: {},
        });
        if (!sb || !sb.hasUpdate) {
          errors.push("打字机脚本沙箱构建失败");
        } else {
          // 断言 1：首帧 value 必须是空串（不是静态占位 "Wallpaper Music"）。
          // 旧实现把静态文本喂进 value 链，脚本「不删字直接打」→「Wallpaper Music夜」卡死
          const r0 = sb.callUpdate("");
          if (r0 !== "") errors.push(`打字机首帧 value 应为空串（静态文本只是显示占位），实得 ${JSON.stringify(r0)}`);
          // 断言 2：媒体事件 + 逐帧驱动 → 干净歌名
          sb.callMedia("mediaPropertiesChanged", { title: "夜航星", artist: "相位迁移", album: "", albumArtist: "" });
          let out = "";
          for (let i = 0; i < 600; i++) {
            sb.engine.frametime = 1 / 60;
            sb.engine.runtime = i / 60;
            const r = sb.callUpdate(out);
            if (typeof r === "string") out = r;
          }
          if (out !== "夜航星") {
            errors.push(`打字机最终应为干净歌名「夜航星」，实得 ${JSON.stringify(out)}（含占位前缀 = 旧卡死回归）`);
          }
        }
      }
    }
  }
  // ---- `value=...;return value` 时钟式脚本不得被误判成写回式 ----
  // 3379996991 的 Clock/Date：update 只写形参（value=新值）再 return value，
  // 从不读入参。写回式判据若只数 value 出现，会被函数签名/属性键/注释/return
  // 骗到而清空 store，时钟日期不显示。这类必须 updateIsWriteback=false。
  {
    const cases = [
      `export function update(value){ value = "14:30"; return value; }`,
      `export function update(value){ var h=14,m=5; value=h+":"+m; return value; }`,
      // 含 {value:false} 属性键与 //value 注释，形参仍只写不读
      `export function update(value){
        var o = { value: false };
        // value == true 时怎样
        value = "03:55PM";
        return value;
      }`,
    ];
    for (const src of cases) {
      const sb = wtext.evalTextScript(src, {}, { text: "STATIC" });
      if (sb?.updateIsWriteback !== false) errors.push(`时钟式 value=;return 脚本不得判为写回式: ${src.slice(0, 40)}`);
      const r = sb.callUpdate("STATIC");
      if (!r || r === "STATIC") errors.push(`时钟式脚本应返回计算值而非静态文本，实得 ${JSON.stringify(r)}`);
    }
    // 反向：真打字机（表达式里读 value）必须仍是写回式
    const tw = wtext.evalTextScript(
      "let n='';\nexport function update(value){ if(n.length<3) value=value+'x'; return value; }",
      {}, { text: "STATIC" },
    );
    if (tw?.updateIsWriteback !== true) errors.push("表达式读 value 的打字机脚本应判为写回式");
  }
  // ---- scene 值优先于声明默认值 ----
  {
    const sb = wtext.evalTextScript(
      "export var scriptProperties = createScriptProperties().addText({ name: 'delimiter', value: ';' }).finish();\n" +
        "export function update(v) { return 'a' + scriptProperties.delimiter + 'b'; }\n",
      { delimiter: "!" },
      { text: "" },
    );
    const r = sb.callUpdate("");
    if (r !== "a!b") errors.push(`scene 值优先不符: ${r}`);
  }
  // ---- 跨层读取（World Time 类：thisScene.getLayer('Time Difference 1').text）----
  {
    const store = new Map([["Time Difference 1", "-5"]]);
    const sb = wtext.evalTextScript(
      "export function update(v) {\n" +
        "  let diff = parseFloat(thisScene.getLayer('Time Difference 1').text);\n" +
        "  let t = new Date(Date.now() + diff * 3600000);\n" +
        "  return ('00' + t.getHours()).slice(-2) + ':' + ('00' + t.getMinutes()).slice(-2);\n" +
        "}\n",
      {},
      { text: "", getLayerText: (n) => store.get(n) },
    );
    const r = sb.callUpdate("");
    if (!/^\d{2}:\d{2}$/.test(r || "")) errors.push(`跨层读取求值异常: ${r}`);
  }
  // ---- update 不返回值但写 thisLayer.text → 采读写回 ----
  {
    const sb = wtext.evalTextScript(
      "export function update(v) { thisLayer.text = 'written'; }\n",
      {},
      { text: "static" },
    );
    const r = sb.callUpdate("");
    if (r !== "written") errors.push(`thisLayer.text 写回不符: ${r}`);
  }
  // ---- 连续出错熔断：第 3 次后 disabled，不再抛 ----
  {
    const sb = wtext.evalTextScript(
      "export function update(v) { throw new Error('boom'); }\n",
      {},
      { text: "x" },
    );
    for (let i = 0; i < 3; i++) sb.callUpdate("");
    if (!sb.disabled) errors.push("连续 3 次出错后应熔断");
  }
  // ---- WEMath 垫片 ----
  {
    const sb = wtext.evalTextScript(
      "import * as WEMath from 'WEMath';\nexport function update(v) { return String(WEMath.mix(0, 10, 0.25)); }\n",
      {},
      { text: "" },
    );
    const r = sb.callUpdate("");
    if (r !== "2.5") errors.push(`WEMath.mix 不符: ${r}`);
  }
  // ---- 混淆器压成 import*as _0x from'WEMath'（无空格、别名≠模块名）----
  {
    const sb = wtext.evalTextScript(
      "import*as _0xab from'WEMath';export function update(v) { return String(_0xab.mix(0, 10, 0.25)); }\n",
      {},
      { text: "" },
    );
    if (!sb) errors.push("minified import*as WEMath 沙箱构建失败（会报 Cannot use import statement outside a module）");
    else {
      const r = sb.callUpdate("");
      if (r !== "2.5") errors.push(`minified import*as 别名未绑到 WEMath：${r}`);
    }
    const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
    if (!src.includes("import\\s*\\*\\s*as") && !src.includes("import\\\\s*\\\\*\\\\s*as")) {
      errors.push("scriptToFunctionBody 必须匹配 import*as（无空格），否则混淆脚本 SyntaxError");
    }
  }

  // ---- Vec3.mix / 单标量广播 / init(value) 升成 Vec3 ----
  // 3790527023 按钮：`currentScale = new Vec3(ORIGINAL_SCALE); currentScale.mix(target, t)`
  // 3791163858 悬停：`initScale = value; new Vec3(initScale.multiply(hoScale))`
  {
    const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
    if (!/^\s+mix\(v, t\) \{/m.test(src)) {
      errors.push("Vec3 缺少 mix(v, t)（3790527023 按钮 currentScale.mix 会熔断）");
    }
    if (!/function asScriptVec3/.test(src) || !/fns\.init\(asScriptVec3\(value\)\)/.test(src)) {
      errors.push("evalObjectScript.init 未把 {x,y,z} 升成 Vec3（3791163858 initScale.multiply 会熔断）");
    }
    const btn = wtext.evalObjectScript(
      "let currentScale, targetScale;\n" +
        "export function init() {\n" +
        "  currentScale = new Vec3(0.2);\n" +
        "  targetScale = new Vec3(0.25);\n" +
        "}\n" +
        "export function update(value) {\n" +
        "  currentScale = currentScale.mix(targetScale, 0.5);\n" +
        "  return currentScale;\n" +
        "}\n",
      {},
      { layer: { name: "btn", scale: [0.2, 0.2, 0.2] } },
    );
    if (!btn) errors.push("按钮缩放样例沙箱构建失败");
    else {
      btn.init();
      const ret = btn.callUpdate({ x: 0.2, y: 0.2, z: 0.2 });
      const x = ret && typeof ret === "object" ? Number(ret.x) : NaN;
      const y = ret && typeof ret === "object" ? Number(ret.y) : NaN;
      if (!(Math.abs(x - 0.225) < 1e-9) || !(Math.abs(y - 0.225) < 1e-9)) {
        errors.push(`Vec3.mix + 单标量广播：期望 (0.225,0.225)，实得 (${x},${y})`);
      }
    }
    const hover = wtext.evalObjectScript(
      "let initScale, newScale;\n" +
        "export function init(value) { initScale = value; }\n" +
        "export function applyUserProperties() {\n" +
        "  newScale = new Vec3(initScale.multiply(1.5));\n" +
        "}\n" +
        "export function update(value) { return newScale; }\n",
      {},
      { layer: { name: "hover", scale: [0.4, 0.4, 0.4] } },
    );
    if (!hover) errors.push("悬停缩放样例沙箱构建失败");
    else {
      hover.init({ x: 0.4, y: 0.4, z: 0.4 });
      hover.applyUserProperties({});
      const ret = hover.callUpdate({ x: 0.4, y: 0.4, z: 0.4 });
      const x = ret && typeof ret === "object" ? Number(ret.x) : NaN;
      if (!(Math.abs(x - 0.6) < 1e-9)) {
        errors.push(`init(value) 升 Vec3 后 multiply：期望 0.6，实得 ${x}`);
      }
    }
  }

  // ---- sandbox Vec3 数学面：lengthSqr + subtract 不可变（1712475860 Dino Run 互动熔断）----
  // 脚本 3s 时生成首枚金币，`marioOrigin.subtract(origin).lengthSqr()` 缺方法 →
  // 三连错熔断 → 跟随/点击跳/金币互动全死。判据覆盖两类向量（makeVec3 与 class Vec3）。
  {
    const sb = wtext.evalObjectScript(
      "let a, b;\n" +
        "export function init(value) {\n" +
        "  a = thisLayer.origin;\n" +
        "  b = a.subtract(new Vec3(1, 0, 0));\n" +
        "}\n" +
        "export function update(value) { return [a.x, b.lengthSqr(), new Vec3(1, 2, 2).lengthSqr()]; }\n",
      {},
      { layer: { name: "vec", origin: [5, 2, 0] } },
    );
    if (!sb) errors.push("vec 语义样例沙箱构建失败");
    else {
      sb.init(true);
      const r = sb.callUpdate({});
      const ax = Array.isArray(r) ? Number(r[0]) : NaN;
      const ls = Array.isArray(r) ? Number(r[1]) : NaN;
      const cls = Array.isArray(r) ? Number(r[2]) : NaN;
      if (ax !== 5) errors.push(`subtract 变异左值：a.x 应恒 5，实得 ${ax}`);
      if (Math.abs(ls - 20) > 1e-9) errors.push(`makeVec3.lengthSqr：期望 (4)²+(2)²=20，实得 ${ls}`);
      if (Math.abs(cls - 9) > 1e-9) errors.push(`class Vec3.lengthSqr：期望 1+4+4=9，实得 ${cls}`);
    }
    const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
    if (!/lengthSqr\(\) \{/.test(src)) errors.push("makeVec3/Vec3 缺 lengthSqr（1712475860 互动熔断根因）");
    if (!/subtract\(o\) \{ const b = normVec\(o\); return makeVec3/.test(src)) {
      errors.push("makeVec3.subtract 必须返回新向量（变异实现会污染 marioOrigin）");
    }
  }

  // ---- 真实语料：1712475860 Dino Run 互动脚本整段驱动 ----
  // 不重建完整场景，靠 makeThisScene 的哑代理兜底：驱动 init + 5s+ 的 update
  // （金币生成/漂移/收集判定全路径）+ cursorDown 跳跃，断言零出错、零熔断。
  {
    const pkgPath = join(
      process.env.HOME || "",
      "Library/Application Support/io.github.oneincase.wallpaperem/wallpapers/1712475860/scene.pkg",
    );
    if (!hasLibrary() || !fs.existsSync(pkgPath)) {
      console.log("  （跳过 1712475860 语料：本机无此壁纸）");
    } else {
      const pkgBytes = new Uint8Array(fs.readFileSync(pkgPath));
      const sceneJson = JSON.parse(
        new TextDecoder().decode(pkgContainer.getEntry(pkgContainer.parsePkg(pkgBytes), "scene.json")),
      );
      const marioObj = (sceneJson.objects || []).find(
        (o) => o.name === "mario_walk_1" && o.visible && typeof o.visible === "object" && o.visible.script,
      );
      if (!marioObj) errors.push("语料缺 mario_walk_1.visible.script");
      else {
        const createdLayers = [];
        const createArgs = [];
        const marioLayer = { name: "mario_walk_1", origin: [107, 22.9, 0], size: [24, 24], visible: true };
        const sb = wtext.evalObjectScript(marioObj.visible.script, {}, {
          layer: marioLayer,
          inputView: { cursorWorldPosition: { x: 300, y: 0, z: 0 } },
          userProperties: { dino: "vita", level: "mountains", follow_cursor: true },
          createSceneLayer: (cfg) => {
            createArgs.push(cfg);
            // 与真实 createSceneLayer 同形态：**无名**克隆层（id 递增）——
            // destroyLayer 若只按名字查找必然落空（1712475860 金币不消失的根因）。
            const l = { id: 1000 + createdLayers.length, origin: [0, 0, 0], size: [24, 24], visible: true };
            createdLayers.push(l);
            return l;
          },
          getSceneLayer: (n) => ({ name: n, origin: [0, 0, 0], size: [24, 24], visible: false }),
          enumerateSceneLayers: () => [{ name: "postprocess" }, ...createdLayers],
        });
        if (!sb) errors.push("mario 脚本沙箱构建失败");
        else {
          sb.init(true);
          sb.applyUserProperties({ dino: "vita", level: "mountains", follow_cursor: true });
          // 驱动到首枚金币生成（coinTimer 3s → ~180 帧），再跑 300 帧过收集判定
          let frames = 0;
          while (createdLayers.length === 0 && frames < 600) {
            sb.engine.frametime = 1 / 60;
            sb.callUpdate(true);
            frames++;
          }
          // 金币 x=360 以 50/s 左移，出屏（x<-10）约需 7.4s = ~444 帧；
          // 跑 700 帧保证至少一枚完整飞出，覆盖销毁判定。
          for (let i = 0; i < 700; i++) {
            sb.engine.frametime = 1 / 60;
            sb.callUpdate(true);
          }
          if (sb.errCount > 0) errors.push(`mario 脚本 ${sb.errCount} 次出错（lengthSqr 缺口复现）`);
          if (sb.disabled) errors.push("mario 脚本被熔断（互动全停的根因复现）");
          if (createdLayers.length === 0) errors.push("mario 脚本未生成金币（createLayer 链路异常）");
          // 金币飞出左屏（x < -10）应被 destroyLayer 销毁——克隆层无名，
          // 只按名字查找必然落空（1712475860 金币「吃了不消失」的根因复现）。
          if (!createdLayers.some((l) => l.destroyed)) {
            errors.push(`出屏金币未被销毁（${createdLayers.length} 层存活），destroyLayer 身份解析失效`);
          }
          // registerAsset 的返回值必须能流进 createLayer 成为路径字符串：
          // 返回 undefined（旧 no-op）时 createLayer(undefined) 造出无贴图空层，金币不显示。
          const strArgs = createArgs.filter((a) => typeof a === "string");
          if (createArgs.length > 0 && strArgs.length !== createArgs.length) {
            errors.push(`registerAsset 返回值未进入 createLayer（收到非路径参数：${createArgs.map((a) => typeof a).join(",")}）`);
          }
          if (!createArgs.some((a) => /models\/coin_0\.json$/.test(String(a)))) {
            errors.push(`createLayer 未收到金币模型路径：${createArgs.map(String).slice(0, 3).join(", ")}`);
          }
          // 跟随光标：mario.x 应向 300 方向移动
          if (!(marioLayer.origin[0] > 107.5)) {
            errors.push(`跟随光标未生效：mario.x=${Number(marioLayer.origin[0]).toFixed(2)}（初值 107）`);
          }
          // 点击跳：cursorDown → jumpVelocity>0 → y 上升
          sb.callCursor("cursorDown", {});
          let jumped = false;
          for (let i = 0; i < 20; i++) {
            sb.engine.frametime = 1 / 60;
            sb.callUpdate(true);
            if (Number(marioLayer.origin[1]) > 23.5) { jumped = true; break; }
          }
          if (!jumped) errors.push("cursorDown 后 mario.y 未上升（点击跳失效）");
        }
      }
    }
  }

  // ---- registerAsset / createLayer 资产实例化接线（1712475860 金币不显示）----
  {
    const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
    if (!/registerAsset: \(p\) => p,/.test(src)) {
      errors.push("registerAsset 必须返回路径（返回值喂给 createLayer；返回 undefined 造无贴图空层）");
    }
    const mount = readSceneSources({ includeEditorControls: false });
    // canvas.width/height 重设会清空整个 2D 上下文状态（font/transform/textBaseline
    // 回默认 10px sans-serif）。measure 阶段设的 ctx.font 在「画布尺寸变化那帧」丢失，
    // drawTextLayer 若透传 ctx.font 会把大字按 10px 画、缩放后只剩几个像素
    // （2468489223 白色时钟整层不可见，纹理仅 43 不透明像素）。
    // 契约：drawTextLayer 的 font 必须用显式保存的 fontCss，不能读 ctx.font。
    if (!/font:\s*fontCss/.test(mount)) {
      errors.push("drawTextLayer 的 font 必须用显式 fontCss（canvas 尺寸重设会把 ctx.font 重置成 10px，透传 ctx.font 会让大字时钟不可见）");
    }
    if (!/assetToMount = \{ path: imagePath, kind: "model" \}/.test(mount)) {
      errors.push("createSceneLayer 缺少 models/ 资产实例化分支（无模板层时金币造不出来）");
    }
    if (!/assetToMount = \{ path: imagePath, kind: "particle" \}/.test(mount)) {
      errors.push("createSceneLayer 缺少 particles/ 资产实例化分支（coinget 特效造不出来）");
    }
    if (!/clone\.runtimeCreated = true;/.test(mount)) {
      errors.push("克隆层缺 runtimeCreated 标记（粒子系统无法识别运行期层，特效钉在 (0,0)）");
    }
    if (!/ps\.layer && ps\.layer\.runtimeCreated\) ps\.syncLayerTransform\(\)/.test(mount)) {
      errors.push("粒子推进缺 runtimeCreated 系统的逐帧变换重读（特效会钉在构造点 0,0）");
    }
  }

  // ---- 向量类/内置模块对齐官方 baseclasses.js + jsmodules（WEVector/WEMath/WEColor）----
  {
    const sb = wtext.evalObjectScript(
      "'use strict';\n" +
        "import * as WEVector from 'WEVector';\n" +
        "export function update(value) {\n" +
        "  const eq = (a, b) => { switch (a.constructor) { case Vec2: return 2; case Vec3: return 3; case Vec4: return 4; } return 0 };\n" +
        "  const v2 = new Vec2(3, 4);\n" +
        "  return {\n" +
        "    dims: [eq(new Vec2(1, 2)), eq(new Vec3(1, 2, 3)), eq(new Vec4(1, 2, 3, 4)), eq(v2.add(1))],\n" +
        "    reflect: new Vec3(1, -1).reflect(new Vec3(0, 1)).toString(),\n" +
        "    cross: new Vec3(1, 0, 0).cross(new Vec3(0, 1, 0)).toString(),\n" +
        "    v2str: v2.toString(), v2rot: v2.rotate(90).round().toString(),\n" +
        "    fromStr: new Vec3('1 2 3').toString(),\n" +
        "    ang: WEVector.vectorAngle2(new Vec2(0, 1)),\n" +
        "    av: new Vec3(WEVector.angleVector2(90)).round().toString(),\n" +
        "    d2r: WEMath.deg2rad, norm: WEColor.normalizeColor(new Vec3(255, 0, 51)).toString(),\n" +
        "    misc: [new Vec3(-1.5, 2.5, 7).clamp(0, 2).toString(), new Vec3(5, -7, 1).mod(3).toString(),\n" +
        "      new Vec3(1, 2, 3).equals(new Vec3(1, 2, 3.000001)), new Vec3(0.5).step(0.4).toString()],\n" +
        "    v4: new Vec4(1, 2, 3, 4).add(new Vec4(1)).toString(),\n" +
        "  };\n" +
        "}\n",
      {},
      {},
    );
    const r = sb && sb.callUpdate({ x: 0, y: 0, z: 0 });
    const want = {
      dims: [2, 3, 4, 2],
      reflect: "1 1 0", cross: "0 0 1", v2str: "3 4", v2rot: "-4 3", fromStr: "1 2 3",
      ang: 90, av: "0 1 0", d2r: Math.PI / 180, norm: "1 0 0.2",
      misc: ["0 2 2", "2 2 1", true, "1 1 1"],
      v4: "2 3 4 5",
    };
    if (!r || typeof r !== "object") errors.push("向量 API 用例沙箱构建/执行失败（Vec4/WEVector 未注入？）");
    else {
      for (const k of Object.keys(want)) {
        if (JSON.stringify(r[k]) !== JSON.stringify(want[k])) {
          errors.push(`向量 API ${k}：期望 ${JSON.stringify(want[k])}，实得 ${JSON.stringify(r[k])}`);
        }
      }
    }
  }

  // ---- ILayer 补全：getBoneIndex / getParticleSystem / 文字层 getParent / getMaterial 不判空 ----
  {
    const setCalls = [];
    const ps = { pool: [{ alive: true }], setOverrideValue: (k, v) => setCalls.push(`${k}=${v}`) };
    const parent = { id: 1, name: "box", visible: true };
    const layer = {
      id: 2, name: "stars", parentId: 1, origin: [0, 0, 0], scale: [1, 1, 1],
      puppet: { bones: [{ name: "root", parent: -1, matrix: new Array(16).fill(0) }, { name: "hair", parent: -1, matrix: new Array(16).fill(0) }] },
      effects: [{ name: "Hue", visible: true, passes: [] }],
    };
    const opts = {
      layer,
      getSceneLayerById: (id) => (id === 1 ? parent : null),
      getBoneOverrides: () => new Map(),
      getParticleSystems: (l) => (l === layer ? [ps] : []),
    };
    const sb = wtext.evalObjectScript(
      "export function update(v) {\n" +
        "  const p = thisLayer.getParticleSystem();\n" +
        "  p.instance.alpha = 0.5; p.rate = 3; p.pause(); const playing = p.isPlaying(); p.stop();\n" +
        "  thisLayer.getEffect('Hue').getMaterial(0).color = new Vec3(1, 0, 0);\n" +
        "  return { hair: thisLayer.getBoneIndex('hair'), miss: thisLayer.getBoneIndex('nope'), playing, a: p.instance.alpha };\n" +
        "}\n",
      {},
      opts,
    );
    const r = sb && sb.callUpdate(true);
    if (!r || r.hair !== 1 || r.miss !== 0) errors.push(`getBoneIndex 按名查下标/未命中 0，实得 ${JSON.stringify(r)}`);
    if (r && (r.playing !== false || r.a !== 0.5)) errors.push(`getParticleSystem pause/instance 读回不对：${JSON.stringify(r)}`);
    if (!setCalls.includes("alpha=0.5") || !setCalls.includes("count=0")) errors.push(`getParticleSystem 未落到粒子系统：${setCalls.join(",")}`);
    if (ps.pool[0].alive) errors.push("getParticleSystem().stop() 应清掉存活粒子");
    const tsb = wtext.evalTextScript(
      "export function update(v) { const p = thisLayer.getParent(); return p ? p.name : 'none'; }\n",
      {},
      { ...opts, text: "" },
    );
    const tr = tsb && tsb.callUpdate("");
    if (tr !== "box") errors.push(`文字脚本 thisLayer.getParent() 应返回父层 box，实得 ${tr}`);
  }

  // ---- Vec2 + 效果常量读指针（3791967416 聚光灯 delayedPointer）----
  {
    const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
    if (!/class Vec2 extends Vec3/.test(src) || !/'Vec2'/.test(src)) {
      errors.push("沙箱未注入 Vec2（3791967416 new Vec2(...) 会 ReferenceError 熔断）");
    }
    const iv = wtext.createInputView();
    iv.update({
      wx: 0, wy: 0, screenX: 384, screenY: 216,
      u: 0.2, v: 0.2, lastU: 0.2, lastV: 0.2, leftDown: false,
    });
    const sb = wtext.evalObjectScript(
      "'use strict';\n" +
        "export function update() {\n" +
        "  return new Vec2(\n" +
        "    input.cursorScreenPosition.x / engine.screenResolution.x,\n" +
        "    input.cursorScreenPosition.y / engine.screenResolution.y\n" +
        "  );\n" +
        "}\n",
      {},
      { inputView: iv, screenResolution: { x: 1920, y: 1080 } },
    );
    if (!sb) errors.push("Vec2 聚光灯样例沙箱构建失败");
    else {
      const ret = sb.callUpdate({ x: 0.5, y: 0.5, z: 0 });
      const x = ret && typeof ret === "object" ? Number(ret.x) : NaN;
      const y = ret && typeof ret === "object" ? Number(ret.y) : NaN;
      if (!(Math.abs(x - 0.2) < 1e-9) || !(Math.abs(y - 0.2) < 1e-9)) {
        errors.push(`Vec2 归一化光标：期望 (0.2,0.2)，实得 (${x},${y})`);
      }
    }

    const pkgPath = join(LIB, "3791967416", "scene.pkg");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = parsePkg(new Uint8Array(fs.readFileSync(pkgPath)));
        const raw = getEntry(pkg, "scene.json");
        const scene = JSON.parse(new TextDecoder().decode(raw));
        let script = null;
        for (const o of scene.objects || []) {
          if (o.name !== "后期处理层") continue;
          for (const e of o.effects || []) {
            if (e.name !== "蓝") continue;
            const v = e.passes && e.passes[0] && e.passes[0].constantshadervalues
              && e.passes[0].constantshadervalues.delayedPointer;
            if (v && typeof v.script === "string") script = v.script;
          }
        }
        if (!script) errors.push("3791967416 后期处理层/蓝 没有 delayedPointer 脚本（用例失效）");
        else {
          const iv2 = wtext.createInputView();
          iv2.update({
            wx: 0, wy: 0, screenX: 384, screenY: 216,
            u: 0.2, v: 0.2, lastU: 0.2, lastV: 0.2, leftDown: false,
          });
          const errs = [];
          const real = wtext.evalObjectScript(script, { delaySeconds: 0.3 }, {
            inputView: iv2,
            screenResolution: { x: 1920, y: 1080 },
            onError: (e, phase) => errs.push(`${phase}: ${(e && e.message) || e}`),
          });
          if (!real) errors.push("3791967416 delayedPointer 沙箱构建失败（Vec2 未注入）");
          else {
            real.engine.frametime = 1 / 60;
            real.init({ x: 0.5, y: 0.5, z: 0 });
            const first = real.callUpdate({ x: 0.5, y: 0.5, z: 0 });
            const fx = first && typeof first === "object" ? Number(first.x) : NaN;
            if (!Number.isFinite(fx)) {
              errors.push(`3791967416 delayedPointer 未返回 Vec2：${JSON.stringify(first)} ${errs.join(";")}`);
            } else {
              iv2.update({
                wx: 0, wy: 0, screenX: 1920, screenY: 0,
                u: 1, v: 0, lastU: 0.2, lastV: 0.2, leftDown: false,
              });
              let last = first;
              for (let i = 0; i < 12; i++) last = real.callUpdate(last);
              const lx = last && typeof last === "object" ? Number(last.x) : NaN;
              if (!(lx > fx + 0.05)) {
                errors.push(`3791967416 delayedPointer 应跟鼠标右移，x ${fx} → ${lx}`);
              }
            }
          }
        }
      } catch (e) {
        errors.push(`3791967416 delayedPointer 语料失败: ${(e && e.message) || e}`);
      }
    }
  }

  // ---- combo 整数字符串 ===（3791967416 聚光灯被切成「蓝固定」）----
  // flatten 把 combo "1" 收成 number 1（3396722575 case 21 需要）；作者按 JSON
  // 字面量写 `=== '1'`。挂载时 applyUserProperties 全量传入 → led=false →
  // 每帧打开钉在 0.5 0.5 的固定层。沙箱把对整数字符串的 === 降成 ==。
  {
    if (typeof wtext.rewriteComboStringEq !== "function") {
      errors.push("未导出 rewriteComboStringEq（1 === '1' 会把聚光灯切成固定层）");
    } else {
      const eq = wtext.rewriteComboStringEq("shared.led = (v === '1');");
      if (!/v == '1'/.test(eq) || /v === '1'/.test(eq)) {
        errors.push(`rewriteComboStringEq 未把 === '1' 降成 ==：${JSON.stringify(eq)}`);
      }
      const keep = wtext.rewriteComboStringEq("typeof x === 'number'");
      if (keep !== "typeof x === 'number'") {
        errors.push(`rewriteComboStringEq 不该动 === 'number'：${JSON.stringify(keep)}`);
      }
      const ne = wtext.rewriteComboStringEq("if (v !== '2') {}");
      if (!/v != '2'/.test(ne)) {
        errors.push(`rewriteComboStringEq 未把 !== '2' 降成 !=：${JSON.stringify(ne)}`);
      }
    }
    const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
    if (!/rewriteComboStringEq\(\s*script\s*\)/.test(src)) {
      errors.push("scriptToFunctionBody 未调用 rewriteComboStringEq（导出了函数但没接线）");
    }

    {
      const shared = {};
      const sb = wtext.evalObjectScript(
        "'use strict';\n" +
          "export function applyUserProperties(changed) {\n" +
          "  shared.led = (changed.newproperty16 === '1');\n" +
          "}\n" +
          "export function update(value) { return value; }\n",
        {},
        { shared },
      );
      if (!sb) errors.push("combo === '1' 样例沙箱构建失败");
      else {
        sb.applyUserProperties({ newproperty16: 1 });
        if (shared.led !== true) {
          errors.push(`combo 数字 1 === '1' 应为 true（跟鼠标层），实得 ${shared.led}`);
        }
        sb.applyUserProperties({ newproperty16: 2 });
        if (shared.led !== false) {
          errors.push(`combo 数字 2 === '1' 应为 false（固定层），实得 ${shared.led}`);
        }
      }
    }

    const pkgPath = join(LIB, "3791967416", "scene.pkg");
    const projPath = join(LIB, "3791967416", "project.json");
    if (fs.existsSync(pkgPath) && fs.existsSync(projPath)) {
      try {
        const pkg = parsePkg(new Uint8Array(fs.readFileSync(pkgPath)));
        const scene = JSON.parse(new TextDecoder().decode(getEntry(pkg, "scene.json")));
        const project = JSON.parse(fs.readFileSync(projPath, "utf8"));
        const parsed = parseMod.parseScene(scene, project);
        const post = parsed.layers.find((l) => l.name === "后期处理层");
        const btn = scene.objects.find((o) => o.name === "交互按钮");
        const vis = btn && btn.visible && btn.visible.script;
        if (!post || !vis) errors.push("3791967416 缺少 后期处理层 / 交互按钮.visible.script");
        else {
          const visOf = (n) => {
            const e = post.effects.find((x) => x.name === n);
            return e ? !!e.visible : null;
          };
          const shared = {};
          const flat = userPropsMod.flattenUserProperties(project.general.properties || {});
          if (flat.newproperty16 !== 1) {
            errors.push(`3791967416 flatten newproperty16 应为 1，实得 ${JSON.stringify(flat.newproperty16)}`);
          }
          const sb = wtext.evalObjectScript(vis, {}, {
            shared,
            userProperties: flat,
            getSceneLayer: (name) => parsed.layers.find((l) => l.name === name),
          });
          if (!sb) errors.push("3791967416 交互按钮 沙箱构建失败");
          else {
            sb.init(true);
            sb.applyUserProperties(flat);
            sb.callUpdate(true);
            if (shared.led !== true || visOf("蓝") !== true || visOf("蓝固定") !== false) {
              errors.push(
                `3791967416 默认开灯应走跟鼠标的蓝/黑，led=${shared.led} 蓝=${visOf("蓝")} 蓝固定=${visOf("蓝固定")}`,
              );
            }
            sb.applyUserProperties({ newproperty16: 2 });
            sb.callUpdate(true);
            if (shared.led !== false || visOf("蓝") !== false || visOf("蓝固定") !== true) {
              errors.push(
                `3791967416 combo=关 应切到蓝固定，led=${shared.led} 蓝=${visOf("蓝")} 蓝固定=${visOf("蓝固定")}`,
              );
            }
          }
        }
      } catch (e) {
        errors.push(`3791967416 交互按钮 语料失败: ${(e && e.message) || e}`);
      }
    }
  }

  console.log(
    `\n【脚本】文字对象 ${stats.total}：静态 ${stats.staticText}，带脚本 ${stats.sandboxed + stats.noUpdate}` +
      `（沙箱求值 ${stats.sandboxed}，无 update 回退静态 ${stats.noUpdate}），` +
      `解析失败 ${stats.parseFail}，运行期容错 ${stats.updateFail}（WE 同款：保留旧文本，不算失败）`,
  );
  if (stats.parseFail === 0 && runtimeErrs.length > 0) {
    console.log(`  （运行期容错样例: ${runtimeErrs.slice(0, 3).join(" | ")}）`);
  }
  return errors;
}

// ---------- parseScene 集成：新文字字段就位 ----------

function runParseIntegration() {
  const errors = [];
  const item = "2134765860";
  const dir = join(LIB, item);
  const pkgPath = fs.existsSync(join(dir, "scenes/scene.pkg"))
    ? join(dir, "scenes/scene.pkg")
    : join(dir, "scene.pkg");
  if (!fs.existsSync(pkgPath)) {
    if (!hasLibrary()) {
      skipCorpus(`verify-text ${item} 样例集成`);
      return errors;
    }
    errors.push(`校验样例壁纸缺失: ${item}`);
    return errors;
  }
  const pkg = parsePkg(fs.readFileSync(pkgPath));
  const sj = getEntry(pkg, "scene.json");
  const pj = getEntry(pkg, "project.json");
  const scene = JSON.parse(readText(sj).replace(/^\uFEFF/, ""));
  const project = pj ? JSON.parse(readText(pj)) : null;
  const parsed = parseMod.parseScene(scene, project);
  const clock = parsed.layers.find((l) => l.name === "Clock");
  if (!clock) {
    errors.push("样例场景中未找到 Clock 层");
    return errors;
  }
  const expect = {
    isText: true,
    textAnchor: "center",
    textPadding: 82,
    textLimitwidth: false,
    textCastshadow: false,
    textOpaquebackground: false,
  };
  for (const [k, v] of Object.entries(expect)) {
    if (clock[k] !== v) errors.push(`Clock.${k}: 期望 ${JSON.stringify(v)} 实得 ${JSON.stringify(clock[k])}`);
  }
  // scriptproperties 的 {user,value} 包装由 parseScene 解引用（改写包装的 .value，
  // 不拆包装）；渲染路径经 evalTextScript 的 propValue 再拆一层 → 生效值 true
  if (clock.textScriptProps?.showSeconds?.value !== true) {
    errors.push(`Clock.textScriptProps.showSeconds.value 应为 true，实得 ${JSON.stringify(clock.textScriptProps?.showSeconds)}`);
  }
  if (!clock.textScript || clock.textScript.indexOf("update") < 0) errors.push("Clock.textScript 未解析");
  if (!clock.textFont) errors.push("Clock.textFont 未解析");
  if (!parsed.generalScripts || !parsed.generalScripts.bloomstrength) {
    errors.push("2134765860 general.bloomstrength.script 应进 generalScripts（音频 bloom 否则不跑）");
  }
  if (clock.size[0] !== 302 || clock.size[1] !== 226) {
    errors.push(`Clock.size 应为 302×226，实得 ${clock.size}`);
  }
  return errors;
}

// ---------- 3396722575 圆环文字：边距 / combo / shared / 脚本角度 ----------
//
// 官方截图里绕颈胸的白字不是贝塞尔路径，是 4708×420 文字层 + geometric_transform。
// 下列判据锁住让它看起来像「一条不弯的细线 / 转出画面 / 字体切不换」的几个接线。

function runRibbonEffects() {
  const errors = [];
  const { coerceComboValue, flattenUserProperties } = userPropsMod;

  // 1) 边距按字号封顶 256，4708 宽的丝带不能被扩成近乎方形
  {
    if (typeof wtext.textCanvasMargin !== "function") {
      errors.push("text.js 未导出 textCanvasMargin");
    } else {
      const em = 4 * 32;
      const m = wtext.textCanvasMargin(em, 0);
      if (m > 256) errors.push(`textCanvasMargin 应 ≤256，实得 ${m}`);
      const h = 420 + m * 2;
      if (h >= 2468) errors.push(`丝带扩边后高度 ${h} 仍是旧公式（max(w,h)+1024）`);
      if ((m * 2) / 4708 > 0.2) errors.push(`丝带水平边距过大，会明显压扁圆环 UV: margin=${m}`);
      const clock = wtext.textCanvasMargin(4 * 24, 82);
      if (clock < 100) errors.push(`时钟边距过小会裁 "20:47:41": ${clock}`);
      const withPad = wtext.textCanvasMargin(128, 32);
      const noPad = wtext.textCanvasMargin(128, 0);
      if (withPad !== noPad) errors.push(`padding 不应撑大溢出边距: pad32=${withPad} pad0=${noPad}`);
    }
  }

  // 1b) 3122339805：tint 蒙版层边距必须压到原盒附近；小盒默认 padding 夹 0
  {
    if (typeof wtext.textLayerHasTintMask !== "function") {
      errors.push("text.js 未导出 textLayerHasTintMask");
    } else {
      const tinted = { effects: [{ file: "effects/tint/effect.json", visible: true, passes: [{ textures: [null, "masks/tint_mask_b88c8c27"] }] }] };
      if (!wtext.textLayerHasTintMask(tinted)) errors.push("挂 tint+mask 的层应判定 textLayerHasTintMask");
      if (wtext.textLayerHasTintMask({ effects: [] })) errors.push("无效果层不应判定 tint mask");
    }
    const dash = "3122339805";
    const dashDir = join(LIB, dash);
    const dashPkg = fs.existsSync(join(dashDir, "scene.pkg")) ? join(dashDir, "scene.pkg") : null;
    if (dashPkg) {
      const pkg = parsePkg(fs.readFileSync(dashPkg));
      const sj = getEntry(pkg, "scene.json");
      const pj = fs.readFileSync(join(dashDir, "project.json"));
      const parsed = parseMod.parseScene(JSON.parse(readText(sj)), JSON.parse(readText(pj)));
      const cell = parsed.layers.find((l) => l.name === "C1");
      const hdr = parsed.layers.find((l) => l.name === "GIF Window 2 Header");
      const time = parsed.layers.find((l) => l.name === "World Time 1 Time");
      const hours = parsed.layers.find((l) => l.name === "HOURS");
      if (!cell || !hdr || !time || !hours) {
        errors.push("3122339805 缺少 C1 / CITY Header / World Time 1 Time / HOURS");
      } else {
        if (wtext.effectiveTextPadding(cell.size[0], cell.size[1], cell.textPadding) !== 0) {
          errors.push(`C1 ${cell.size} pad=${cell.textPadding} 应夹成 0`);
        }
        if (wtext.effectiveTextPadding(hdr.size[0], hdr.size[1], hdr.textPadding) !== 0) {
          errors.push(`CITY Header ${hdr.size} pad=${hdr.textPadding} 应夹成 0`);
        }
        if (wtext.effectiveTextPadding(time.size[0], time.size[1], time.textPadding) !== 32) {
          errors.push(`World Time 1 Time 592 盒 pad=32 应保留，实得 size=${time.size} pad=${time.textPadding}`);
        }
        if (!wtext.textLayerHasTintMask(time) || !wtext.textLayerHasTintMask(hours)) {
          errors.push("World Time 1 Time / HOURS 应带 tint 蒙版");
        }
        const emTime = 4 * (time.textPointsize || 32);
        const cap = wtext.textLayerHasTintMask(time) ? 8 : 256;
        const m = Math.min(cap, wtext.textCanvasMargin(emTime, 0));
        if (m > 8) errors.push(`tint 层溢出边距应 ≤8（蒙版对齐），实得 ${m}`);
        const expandedW = time.size[0] + m * 2;
        if (expandedW > time.size[0] * 1.1) {
          errors.push(`World Time 扩边后 ${expandedW} 仍会把 296 宽蒙版拉变形`);
        }
      }
    }
  }

  // 2) combo "21" → 21（选项全是整数字符串时）
  {
    const opts = Array.from({ length: 21 }, (_, i) => ({ label: String(i + 1), value: String(i + 1) }));
    const n = coerceComboValue("21", opts);
    if (n !== 21) errors.push(`coerceComboValue("21") 应为 21，实得 ${JSON.stringify(n)}`);
    const lang = coerceComboValue("en-us", [
      { label: "English", value: "en-us" },
      { label: "中文", value: "zh-chs" },
    ]);
    if (lang !== "en-us") errors.push(`非数字 combo 不应被强制转 number: ${JSON.stringify(lang)}`);
    const flat = flattenUserProperties({
      text1: { type: "combo", value: "21", options: opts },
      title: { type: "textinput", value: "hello" },
    });
    if (flat.text1 !== 21) errors.push(`flattenUserProperties.text1 应为 21，实得 ${JSON.stringify(flat.text1)}`);
    if (flat.title !== "hello") errors.push("flattenUserProperties 不该动 textinput");
  }

  // 3) 本机有这张壁纸时：applyUserProperties(21) 必须写出 font 路径
  {
    const item = "3396722575";
    const dir = join(LIB, item);
    const pkgPath = fs.existsSync(join(dir, "scene.pkg"))
      ? join(dir, "scene.pkg")
      : join(dir, "scenes/scene.pkg");
    if (!hasLibrary() || !fs.existsSync(pkgPath)) {
      console.log("  （跳过 3396722575 语料：本机无此壁纸）");
    } else {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const scene = JSON.parse(readText(getEntry(pkg, "scene.json")).replace(/^\uFEFF/, ""));
      const project = JSON.parse(fs.readFileSync(join(dir, "project.json"), "utf8"));
      const o = scene.objects.find((x) => x.id === 843);
      const userProps = flattenUserProperties(project.general.properties || {});
      if (userProps.text1 !== 21) {
        errors.push(`3396722575 text1 默认应变为 21，实得 ${JSON.stringify(userProps.text1)}`);
      }
      const sb = wtext.evalTextScript(o.text.script, o.text.scriptproperties, {
        text: o.text.value,
        font: o.font,
        pointsize: 32,
        userProperties: userProps,
        shared: {},
        canvasSize: { width: 5120, height: 1440 },
      });
      if (!sb) errors.push("3396722575 旋转文字1 沙箱构建失败");
      else {
        sb.applyUserProperties(userProps);
        if (!sb.thisLayer.font || !String(sb.thisLayer.font).includes("SourceHanSans")) {
          errors.push(
            `applyUserProperties(text1=21) 应设置 SourceHanSans，实得 ${JSON.stringify(sb.thisLayer.font)}`,
          );
        }
      }
      const L = parseMod.parseScene(scene, project).layers.find((l) => l.name === "旋转文字1");
      if (!L) errors.push("parseScene 未找到 旋转文字1");
      else {
        if (L.size[0] !== 4708 || L.size[1] !== 420) {
          errors.push(`旋转文字1 解析尺寸应为 4708×420，实得 ${L.size}`);
        }
        const geo = (L.effects || []).find((e) => (e.file || "").includes("geometric_transform"));
        const csv = geo && geo.passes && geo.passes[0] && geo.passes[0].constantshadervalues;
        const str = csv && csv.Strength;
        if (!str || typeof str.script !== "string" || str.script.indexOf("shared.textz1") < 0) {
          errors.push("旋转文字1 的 Strength 脚本应读 shared.textz1（用例失效则场景被作者改过）");
        }
      }
    }
  }

  // 4) 效果常量脚本必须能读到对象脚本写入的 shared
  {
    const shared = {};
    const sbWrite = wtext.evalObjectScript(
      "export function update(){ shared.textz1 = 0.42; return false; }\n",
      {},
      { shared, layer: { visible: false, angles: [0, 0, 0] } },
    );
    sbWrite.callUpdate(false);
    const sbRead = wtext.evalObjectScript(
      "export function update(value){ value = shared.textz1; return value; }\n",
      {},
      { shared },
    );
    const ret = sbRead.callUpdate(0.5);
    if (ret !== 0.42) errors.push(`shared 跨沙箱应读到 0.42，实得 ${ret}`);
  }

  // 5) SceneScript 写 angles.z = -5 表示 -5°，不是 -5rad
  {
    if (typeof wtext.scriptAnglesToRad !== "function" || typeof wtext.radToScriptAngles !== "function") {
      errors.push("text.js 未导出 scriptAnglesToRad / radToScriptAngles");
    } else {
      const target = { name: "旋转文字1", angles: [0, 0, -0.20944] };
      const sb = wtext.evalObjectScript(
        "export function update(){ thisScene.getLayer('旋转文字1').angles.z = -5; }\n",
        {},
        { layer: { angles: [0, 0, 0] }, getSceneLayer: (n) => (n === "旋转文字1" ? target : null) },
      );
      sb.callUpdate();
      const expect = (-5 * Math.PI) / 180;
      if (Math.abs(target.angles[2] - expect) > 1e-6) {
        errors.push(`getLayer().angles.z = -5 应写成 ${expect} rad，实得 ${target.angles[2]}`);
      }
      const fan = { angles: [0, 0, 0] };
      const fanSb = wtext.evalObjectScript(
        "export function update(value){ value.z = 180; return value; }\n",
        {},
        { layer: fan },
      );
      const v = wtext.radToScriptAngles(fan.angles);
      const ret = fanSb.callUpdate(v);
      const out = wtext.scriptAnglesToRad(ret);
      if (Math.abs(out[2] - Math.PI) > 1e-6) {
        errors.push(`angles 脚本写 180° 应回成 π rad，实得 ${out[2]}`);
      }
    }
  }

  // 6) 源码守卫：装配路径真的用了这些出口，而不是只导出了函数
  {
    const mount = readSceneSources({ includeEditorControls: false });
    if (!/textCanvasMargin\(/.test(mount)) errors.push("scene-mount.ts 未调用 textCanvasMargin（边距公式在也不接线）");
    if (/Math\.max\(layer\.size\[0\], layer\.size\[1\]\)/.test(mount)) {
      errors.push("scene-mount.ts 仍按层长边扩文字边距");
    }
    if (!/shared:\s*textShared/.test(mount)) errors.push("scene-mount.ts 未把 textShared 注入 setConstantScriptRuntime");
    // 定位真正的调用点（`setConstantScriptRuntime?.(`），不能用 indexOf 锚
    // 字符串：前面的注释/注册代码也含这个名字，slice 窗口会落在无关代码上。
    {
      const callAt = mount.indexOf("setConstantScriptRuntime?.(");
      const win = callAt >= 0 ? mount.slice(callAt, callAt + 1200) : "";
      if (!/inputView/.test(win)) {
        errors.push("scene-mount.ts 未把 inputView 注入 setConstantScriptRuntime（聚光灯 delayedPointer 读不到光标）");
      }
    }
    if (!/flattenUserProperties\(/.test(mount)) {
      errors.push("scene-mount.ts 未用 flattenUserProperties 构建 userProperties");
    }
    if (!/generalScripts/.test(mount)) {
      errors.push("scene-mount.ts 未加载 general.*.script（火车震动 / 场景切换 / bloom 会丢）");
    }
    if (!/createSimulatedWindowTitle/.test(mount)) {
      errors.push("scene-mount.ts 未接入窗口标题模拟源");
    }
    if (!/mediaControl/.test(mount)) {
      errors.push("scene-mount.ts 未把媒体控制面注入沙箱");
    }
    if (!/scriptAnglesToRad\(/.test(mount)) errors.push("scene-mount.ts 对象脚本 angles 写回未走 scriptAnglesToRad");
    if (!/sanitizeFontForBrowser/.test(mount)) {
      errors.push("scene-mount.ts 未调用 sanitizeFontForBrowser（Tourner cmap 会被 OTS 拒载）");
    }
    const fontSan = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/font-sanitize.js"), "utf8");
    if (!/rangeShift/.test(fontSan) || !/cmap/.test(fontSan)) {
      errors.push("font-sanitize.js 必须修正 cmap format 4 的 rangeShift");
    }
    // hhea/vhea 的 version 归一：OTS 只认 1.0=0x00010000 / 1.1=0x00011000，
    // 写成 0x00010001（FreeType 只校验 version>>16==1，所以桌面 WE 照常渲染）时
    // FontFace 抛 "A network error occurred"，文字整体回落系统字体。
    if (!/\bvhea\b/.test(fontSan) || !/\bhhea\b/.test(fontSan)) {
      errors.push("font-sanitize.js 必须同时归一 hhea/vhea 的 version（OTS 拒载 0x00010001）");
    }
    if (!/0x00010000/.test(fontSan) || !/0x00011000/.test(fontSan)) {
      errors.push("font-sanitize.js 必须同时认合法的 0x00010000 与 0x00011000（不能见 vhea 就改）");
    }
    // PR#26（贡献者 L-IMz，main 已并入）字体名直通：作者把 textFont 写成系统字体名
    // （"Arial" 等）时 fontFamilies.get 必然落空，旧代码直接压成 sans-serif，作者
    // 声明的字体整个丢掉。修法 = `fontFamilies.get(fontPath) || fontPath`：未加载的
    // 路径串（fonts/x.otf）在 CSS 里匹配不到任何 @font-face，浏览器自然回落 sans-serif
    // ——与旧行为等价；系统字体名则按名命中。**measure/layout 两处必须同源**：
    // 只改一处会让测量与绘制用不同字体，墨水定界错位（文字裁切/偏移的万金油形态）。
    const smFontSrc = readSceneSources({ includeEditorControls: false });
    const passCount = (smFontSrc.match(/fontFamilies\.get\(fontPath\) \|\| fontPath/g) || []).length;
    if (passCount !== 2) {
      errors.push(`字体名直通必须恰好两处（measure+layout 同源），实得 ${passCount}（PR#26）`);
    }
    if (/fontFamilies\.get\(fontPath\) \|\| "sans-serif"/.test(smFontSrc)) {
      errors.push("字体名直通缺失：fontFamilies 落空不许退回 sans-serif（系统字体名会被压掉，PR#26）");
    }
    // 本机语料：3448845950 的 Aa后浪行楷 / Aa攒劲小楷 写的是 0x00010001，
    // 且它们的 cmap 本身是对的 —— 修完 cmap 才能 return 的实现会在这里漏修
    // （旧实现的 `if (!changed) return src` 就是这种形态）。
    const wp344 = join(LIB, "3448845950", "scene.pkg");
    if (fs.existsSync(wp344)) {
      const readFont = (name) => {
        const pkg = pkgMod.parsePkg(fs.readFileSync(wp344));
        const raw = pkgMod.getEntry(pkg, name);
        return raw ? (raw instanceof Uint8Array ? raw : new Uint8Array(raw)) : null;
      };
      const tableInfo = (u8, tag) => {
        const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        const n = dv.getUint16(4);
        for (let i = 0; i < n; i++) {
          const e = 12 + i * 16;
          const t = String.fromCharCode(u8[e], u8[e + 1], u8[e + 2], u8[e + 3]);
          if (t !== tag) continue;
          const off = dv.getUint32(e + 8);
          const len = dv.getUint32(e + 12);
          let sum = 0;
          for (let p = off; p < off + len; p += 4) {
            const b0 = u8[p] || 0, b1 = p + 1 < off + len ? u8[p + 1] : 0;
            const b2 = p + 2 < off + len ? u8[p + 2] : 0, b3 = p + 3 < off + len ? u8[p + 3] : 0;
            sum = (sum + ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3)) >>> 0;
          }
          return { entry: e, off, len, version: dv.getUint32(off), stored: dv.getUint32(e + 4), computed: sum };
        }
        return null;
      };
      for (const name of ["fonts/Aa后浪行楷.ttf", "fonts/Aa攒劲小楷.ttf"]) {
        const u8 = readFont(name);
        if (!u8) {
          errors.push(`3448845950 应含 ${name}`);
          continue;
        }
        const rawVhea = tableInfo(u8, "vhea");
        if (!rawVhea || rawVhea.version !== 0x00010001) {
          errors.push(`3448845950 ${name} 原件 vhea 应为 0x00010001（用例前提失效）`);
          continue;
        }
        const fixed = fontSanMod.sanitizeFontForBrowser(u8);
        if (fixed === u8) {
          errors.push(`3448845950 ${name} 未被修补（字体并未「找不到」，是 OTS 拒载 0x00010001）`);
          continue;
        }
        const fv = tableInfo(fixed, "vhea");
        if (fv.version !== 0x00010000) {
          errors.push(`3448845950 ${name} sanitize 后 vhea version=0x${fv.version.toString(16)}（应为 0x00010000）`);
        }
        if (fv.stored !== fv.computed) {
          errors.push(`3448845950 ${name} vhea 目录 checksum 未按表内容重算`);
        }
        const cv0 = tableInfo(u8, "cmap");
        const cv1 = tableInfo(fixed, "cmap");
        if (cv0 && cv1 && (cv0.stored !== cv1.stored || cv0.version !== cv1.version)) {
          errors.push(`3448845950 ${name} cmap 本来是对的，不得被动过`);
        }
      }
      // 反例：千图笔锋手写体的 vhea 是**合法**的 0x00011000，必须原样返回
      // （不许「见 vhea 就归一」，那会篡改作者写的 1.1）
      const okFont = readFont("fonts/千图笔锋手写体.ttf");
      if (okFont) {
        const vh = tableInfo(okFont, "vhea");
        if (vh && vh.version === 0x00011000) {
          if (fontSanMod.sanitizeFontForBrowser(okFont) !== okFont) {
            errors.push("合法 vhea 0x00011000 的字体必须原样返回（不得被归一）");
          }
        }
      }
    } else {
      console.log("  （跳过 3448845950 字体语料：本机无此壁纸）");
    }
    // 本机语料：2780710296 的 Tourner (588) 修前 rangeShift 错、修后应对。
    const wp278 = join(LIB, "2780710296", "scene.pkg");
    if (fs.existsSync(wp278)) {
      const pkg = pkgMod.parsePkg(fs.readFileSync(wp278));
      const raw = pkgMod.getEntry(pkg, "fonts/Tourner (588).TTF");
      if (!raw) {
        errors.push("2780710296 应含 fonts/Tourner (588).TTF");
      } else {
        const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        const fixed = fontSanMod.sanitizeFontForBrowser(u8);
        const dv = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength);
        const numTables = dv.getUint16(4);
        let cmapOff = 0;
        for (let i = 0; i < numTables; i++) {
          const e = 12 + i * 16;
          const tag = String.fromCharCode(fixed[e], fixed[e + 1], fixed[e + 2], fixed[e + 3]);
          if (tag === "cmap") {
            cmapOff = dv.getUint32(e + 8);
            break;
          }
        }
        const nEnc = dv.getUint16(cmapOff + 2);
        let ok = false;
        for (let i = 0; i < nEnc; i++) {
          const soff = dv.getUint32(cmapOff + 4 + i * 8 + 4);
          const abs = cmapOff + soff;
          if (dv.getUint16(abs) !== 4) continue;
          const segCountX2 = dv.getUint16(abs + 6);
          const segCount = segCountX2 >> 1;
          const expShift = segCountX2 - 2 * Math.pow(2, Math.floor(Math.log2(segCount)));
          ok = dv.getUint16(abs + 12) === expShift;
        }
        if (!ok) errors.push("2780710296 Tourner (588) sanitize 后 cmap rangeShift 仍不对");
        // 故意改坏：原件 rangeShift 必须是错的，否则本用例失去意义
        const dv0 = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        let cmap0 = 0;
        for (let i = 0; i < dv0.getUint16(4); i++) {
          const e = 12 + i * 16;
          const tag = String.fromCharCode(u8[e], u8[e + 1], u8[e + 2], u8[e + 3]);
          if (tag === "cmap") {
            cmap0 = dv0.getUint32(e + 8);
            break;
          }
        }
        let rawBad = false;
        for (let i = 0; i < dv0.getUint16(cmap0 + 2); i++) {
          const soff = dv0.getUint32(cmap0 + 4 + i * 8 + 4);
          const abs = cmap0 + soff;
          if (dv0.getUint16(abs) !== 4) continue;
          const segCountX2 = dv0.getUint16(abs + 6);
          const segCount = segCountX2 >> 1;
          const expShift = segCountX2 - 2 * Math.pow(2, Math.floor(Math.log2(segCount)));
          if (dv0.getUint16(abs + 12) !== expShift) rawBad = true;
        }
        if (!rawBad) errors.push("2780710296 Tourner (588) 原件 rangeShift 应变坏（用例失效）");
      }
    }
    const rsrc = readRendererSources();
    if (!/shared:\s*scriptShared/.test(rsrc)) errors.push("renderer.js scriptedConstants 未把 shared 传进沙箱");
    if (!/inputView:\s*scriptInputView/.test(rsrc)) {
      errors.push("renderer.js scriptedConstants 未把 inputView 传进常量沙箱（3791967416 聚光灯钉死）");
    }
  }

  return errors;
}

// ---------- thisScene.destroyLayer（开场盖屏层）----------
//
// 3786330502 关掉「开场 Logo」后应立刻拆掉全屏盖层，露出主体。
// 空 stub 时 applyUserProperties 走进 destroyLayer 分支什么都不做，
// 开场层 visible 快照仍是 true，画面永远停在开场第一帧。
function runDestroyLayer() {
  const errors = [];
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
  if (/destroyLayer:\s*\(\)\s*=>\s*\{\s*\}/.test(src)) {
    errors.push("text.js 的 thisScene.destroyLayer 仍是空 stub（关掉开场动画会停在第一帧）");
  }
  const mount = readSceneSources({ includeEditorControls: false });
  if (!/!l\.destroyed/.test(mount)) {
    errors.push("scene-mount getSceneLayer 未跳过已 destroy 的层（墓碑会被 getLayer 再次拿到）");
  }
  const rsrc = readRendererSources();
  if (!/layer\.destroyed/.test(rsrc)) {
    errors.push("renderer.js 未跳过 destroyed 层（visible 字段 return value 会把盖屏层救活）");
  }
  const hsrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/hittest.js"), "utf8");
  if (!/layer\.destroyed/.test(hsrc)) {
    errors.push("hittest.js 未跳过 destroyed 层（拆掉的盖屏层仍会吃掉点击）");
  }

  const intro = { name: "开场Logo", id: 1780, visible: true, alpha: 1, destroyed: false };
  const byName = new Map([[intro.name, intro]]);
  const opts = {
    layer: intro,
    getSceneLayer: (n) => {
      const l = byName.get(String(n));
      return l && !l.destroyed ? l : null;
    },
    shared: {},
    onError: (e) => errors.push(`destroyLayer 沙箱异常: ${e && e.message}`),
  };

  // 1) 按名字拆：visible=false、墓碑、之后 getLayer 写入打到哑代理
  {
    intro.visible = true;
    intro.destroyed = false;
    const sb = wtext.evalObjectScript(
      "export function applyUserProperties(){ thisScene.destroyLayer('开场Logo'); }\n" +
        "export function update(value){ thisScene.getLayer('开场Logo').visible = true; return value; }\n",
      {},
      opts,
    );
    if (!sb) errors.push("destroyLayer 名字用例沙箱构建失败");
    else {
      sb.applyUserProperties({});
      if (intro.visible !== false) errors.push("destroyLayer(name) 后 visible 应为 false");
      if (!intro.destroyed) errors.push("destroyLayer(name) 后应打 destroyed 墓碑");
      const ret = sb.callUpdate(true);
      if (typeof ret === "boolean") intro.visible = ret;
      if (!intro.destroyed) errors.push("update 不得清掉 destroyed 墓碑");
      // 宿主按 return value 写回 true 也必须仍是墓碑，渲染侧靠 destroyed 跳过
      if (!intro.destroyed) errors.push("return value 写回后墓碑丢失");
    }
  }

  // 2) 按图层代理拆（3791967416：destroyLayer(thisScene.getLayer(name))）
  {
    intro.visible = true;
    intro.destroyed = false;
    const sb = wtext.evalObjectScript(
      "export function applyUserProperties(){ var l = thisScene.getLayer('开场Logo'); thisScene.destroyLayer(l); }\n",
      {},
      opts,
    );
    sb.applyUserProperties({});
    if (intro.visible !== false || !intro.destroyed) {
      errors.push("destroyLayer(getLayer(name)) 应按代理拆掉真实层");
    }
  }

  // 3) 3786330502 真实脚本：logo1=false 时 applyUserProperties 必须拆掉开场层
  {
    const id = "3786330502";
    const dir = join(LIB, id);
    const pkgPath = fs.existsSync(join(dir, "scene.pkg")) ? join(dir, "scene.pkg") : "";
    if (!pkgPath) {
      console.log("  （跳过 3786330502 语料：本机无此壁纸）");
    } else {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const sj = JSON.parse(readText(getEntry(pkg, "scene.json")).replace(/^\uFEFF/, ""));
      const pjPath = join(dir, "project.json");
      const project = fs.existsSync(pjPath) ? JSON.parse(fs.readFileSync(pjPath, "utf8")) : null;
      const parsed = parseMod.parseScene(sj, project);
      const layer = parsed.layers.find((l) => l.name === "开场Logo");
      const def = layer && layer.objectScripts && layer.objectScripts.visible;
      if (!layer || !def || typeof def.script !== "string") {
        errors.push("3786330502 未找到「开场Logo」visible.script（用例过期）");
      } else if (!/destroyLayer\s*\(\s*['\"]开场Logo['\"]\s*\)/.test(def.script)) {
        errors.push("3786330502 开场脚本不再调用 destroyLayer('开场Logo')（用例过期）");
      } else {
        const live = parsed.layers.filter((l) => !l.destroyed);
        const sb = wtext.evalObjectScript(def.script, def.scriptproperties || {}, {
          layer,
          shared: {},
          userProperties: { logo1: false },
          getSceneLayer: (n) => live.find((l) => l.name === n && !l.destroyed) || null,
          onError: (e) => errors.push(`3786330502 脚本异常: ${e && e.message}`),
        });
        if (!sb) errors.push("3786330502 开场脚本沙箱构建失败");
        else {
          sb.init(true);
          sb.applyUserProperties({ logo1: false });
          const ret = sb.callUpdate(!!layer.visible);
          if (typeof ret === "boolean") layer.visible = ret;
          if (layer.visible !== false) {
            errors.push("3786330502 logo1=false 后「开场Logo」visible 应为 false（否则盖住主体）");
          }
          if (!layer.destroyed) {
            errors.push("3786330502 logo1=false 后「开场Logo」应被 destroyLayer 打墓碑");
          }
        }
      }
    }
  }

  return errors;
}

function runMinifiedImports() {
  const errors = [];
  const id = "2887099508";
  const dir = join(LIB, id);
  const pkgPath = fs.existsSync(join(dir, "scene.pkg")) ? join(dir, "scene.pkg") : "";
  if (!pkgPath) {
    console.log("  （跳过 2887099508 语料：本机无此壁纸）");
    return errors;
  }
  const pkg = parsePkg(fs.readFileSync(pkgPath));
  const sj = JSON.parse(readText(getEntry(pkg, "scene.json")).replace(/^\uFEFF/, ""));
  let hits = 0;
  let compiled = 0;
  const failNames = [];
  for (const o of sj.objects || []) {
    for (const f of ["scale", "origin", "color", "alpha", "brightness", "angles", "visible"]) {
      const v = o[f];
      if (!(v && typeof v === "object" && typeof v.script === "string")) continue;
      if (!/import\*as /.test(v.script) && !/import\s*\*\s*as /.test(v.script)) continue;
      hits++;
      const errs = [];
      const sb = wtext.evalObjectScript(v.script, v.scriptproperties || {}, {
        layer: { name: o.name, visible: true, origin: [0, 0, 0], scale: [1, 1, 1], alpha: 1 },
        shared: {},
        userProperties: {},
        getSceneLayer: () => null,
        setTimeout: () => () => {},
        onError: (e) => errs.push(String(e && e.message)),
      });
      if (!sb || errs.some((m) => /import statement/i.test(m))) {
        failNames.push(`${o.name}.${f}`);
        continue;
      }
      compiled++;
    }
  }
  if (hits < 10) errors.push(`2887099508 应有大量 import*as WEMath 脚本，实得 ${hits}（用例过期）`);
  if (failNames.length) {
    errors.push(`2887099508 minified import 仍失败 ${failNames.length}/${hits}：${failNames.slice(0, 8).join(", ")}`);
  }
  if (compiled < hits) {
    errors.push(`2887099508 minified import 可求值 ${compiled}/${hits}`);
  }
  return errors;
}

function runSceneApiGaps() {
  const errors = [];
  const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
  if (/enumerateLayers:\s*\(\)\s*=>\s*\[\s*\]/.test(src)) {
    errors.push("text.js 的 enumerateLayers 仍返回 []（3790527023 切场景 / 2847470774 收集 player 会空转）");
  }
  if (/getParent:\s*\(\)\s*=>\s*null/.test(src)) {
    errors.push("text.js 的 getParent 仍恒 null（mi 模板 parent.visible 会 TypeError）");
  }
  if (/getChildren:\s*\(\)\s*=>\s*\[\s*\]/.test(src)) {
    errors.push("text.js 的 getChildren 仍返回 []（3790527023 本地播放列表为零）");
  }
  if (/getTransformMatrix:\s*\(\)\s*=>\s*null/.test(src)) {
    errors.push("text.js 的 getTransformMatrix 仍返回 null（m[12]/m[13] 半屏判断会熔断）");
  }
  if (/getAnimation:\s*\(\)\s*=>\s*null/.test(src)) {
    errors.push("text.js thisScene.getAnimation 仍恒 null（3444535389 .play TypeError）");
  }

  const parent = { id: 1, name: "box", origin: [100, 200, 0], visible: true, childIds: [2], parentId: null };
  const child = { id: 2, name: "knob", origin: [140, 200, 0], visible: true, childIds: null, parentId: 1 };
  const bar = {
    id: 3, name: "playerbarsexception", origin: [10, 20, 0], scale: [1, 1, 1],
    size: [8, 40], color: [1, 1, 1], visible: true, alpha: 1, image: "x",
  };
  const layers = [parent, child, bar];
  const cameraTransforms = { zoom: 1 };
  const opts = {
    layer: parent,
    getSceneLayer: (n) => layers.find((l) => l.name === n && !l.destroyed) || null,
    getSceneLayerById: (id) => layers.find((l) => l.id === id && !l.destroyed) || null,
    enumerateSceneLayers: () => layers.filter((l) => !l.destroyed),
    cameraTransforms,
    getInitialLayerConfig: (arg) => {
      const name = arg && arg.name ? arg.name : String(arg);
      return layers.find((l) => l.name === name) || null;
    },
    createSceneLayer: (cfg) => {
      let src = cfg && typeof cfg === "object" ? cfg : null;
      if (typeof cfg === "string") {
        src = layers.find((l) => l.image === cfg) || null;
        if (!src) return null;
      }
      if (!src) src = {};
      const clone = {
        ...src,
        id: layers.length + 10,
        origin: Array.isArray(src.origin) ? src.origin.slice() : [0, 0, 0],
        scale: Array.isArray(src.scale) ? src.scale.slice() : [1, 1, 1],
        color: Array.isArray(src.color) ? src.color.slice() : [1, 1, 1],
        visible: true,
        objectScripts: null,
      };
      layers.push(clone);
      return clone;
    },
    onError: (e) => errors.push(`scene API 沙箱异常: ${e && e.message}`),
  };

  {
    const sh = { n: 0, names: "" };
    const sb = wtext.evalObjectScript(
      "export function init(){ shared.n = thisScene.enumerateLayers().length; shared.names = thisScene.enumerateLayers().map(l=>l.name).join(','); }\n" +
        "export function update(v){ return v; }\n",
      {},
      { ...opts, shared: sh },
    );
    if (!sb) errors.push("enumerateLayers 沙箱构建失败");
    else {
      sb.init();
      if (sh.n !== 3) errors.push(`enumerateLayers 应返回 3 层，实得 ${sh.n}`);
      if (!String(sh.names).includes("playerbarsexception")) {
        errors.push(`enumerateLayers 应含 playerbarsexception，实得 ${sh.names}`);
      }
    }
  }

  {
    const sh = {};
    const sb = wtext.evalObjectScript(
      "export function init(){\n" +
        "  var p = thisLayer.getParent();\n" +
        "  shared.hasParent = !!p;\n" +
        "  var kids = thisLayer.getChildren();\n" +
        "  shared.kidN = kids.length;\n" +
        "  shared.kidName = kids[0] && kids[0].name;\n" +
        "  var m = thisLayer.getTransformMatrix();\n" +
        "  shared.tx = m.m[12]; shared.ty = m.m[13];\n" +
        "}\nexport function update(v){ return v; }\n",
      {},
      { ...opts, layer: parent, shared: sh },
    );
    if (!sb) errors.push("getParent/getChildren 沙箱构建失败");
    else {
      sb.init();
      if (sh.hasParent) errors.push("根层 getParent 应为 null");
      if (sh.kidN !== 1) errors.push(`getChildren 应返回 1 个，实得 ${sh.kidN}`);
      if (sh.kidName !== "knob") errors.push(`getChildren[0].name 应为 knob，实得 ${sh.kidName}`);
      if (sh.tx !== 100) errors.push(`getTransformMatrix.m[12] 应为 100，实得 ${sh.tx}`);
      if (sh.ty !== 200) errors.push(`getTransformMatrix.m[13] 应为 200，实得 ${sh.ty}`);
    }
    const sh2 = {};
    const sb2 = wtext.evalObjectScript(
      "export function init(){ var p = thisLayer.getParent(); shared.ok = p && p.name === 'box' && p.visible; }\n" +
        "export function cursorClick(){ if (thisLayer.getParent().visible) shared.clicked = 1; }\n" +
        "export function update(v){ return v; }\n",
      {},
      { ...opts, layer: child, shared: sh2 },
    );
    sb2.init();
    sb2.callCursor("cursorClick", wtext.makeCursorEventVec(0, 0, 0));
    if (!sh2.ok) errors.push("子层 getParent 应返回可见的 box");
    if (sh2.clicked !== 1) errors.push("parent.visible 为 true 时 cursorClick 应能走进分支");
  }

  {
    cameraTransforms.zoom = 1;
    const sb = wtext.evalObjectScript(
      "export function applyUserProperties(c){ if (c.trainshake != undefined){ var t = thisScene.getCameraTransforms(); t.zoom = c.trainshake ? 1.01 : 1.0; thisScene.setCameraTransforms(t); } }\n" +
        "export function update(v){ return v; }\n",
      {},
      opts,
    );
    if (!sb) errors.push("getCameraTransforms 沙箱构建失败");
    else {
      sb.applyUserProperties({ trainshake: true });
      if (Math.abs(cameraTransforms.zoom - 1.01) > 1e-9) {
        errors.push(`setCameraTransforms zoom 应为 1.01，实得 ${cameraTransforms.zoom}`);
      }
      sb.applyUserProperties({ trainshake: false });
      if (Math.abs(cameraTransforms.zoom - 1) > 1e-9) {
        errors.push(`trainshake=false 后 zoom 应为 1，实得 ${cameraTransforms.zoom}`);
      }
    }
  }

  {
    const before = layers.length;
    const sh = {};
    const sb = wtext.evalObjectScript(
      "export function init(){\n" +
        "  var orig = thisScene.getLayer('playerbarsexception');\n" +
        "  var bar = thisScene.createLayer(thisScene.getInitialLayerConfig(orig));\n" +
        "  bar.origin = new Vec3(orig.origin.x+12, orig.origin.y, orig.origin.z);\n" +
        "  bar.alpha = 0.5;\n" +
        "  shared.n = thisScene.enumerateLayers().length;\n" +
        "  shared.x = bar.origin.x;\n" +
        "  shared.a = bar.alpha;\n" +
        "}\nexport function update(v){ return v; }\n",
      {},
      { ...opts, shared: sh },
    );
    if (!sb) errors.push("createLayer 沙箱构建失败");
    else {
      sb.init();
      if (layers.length !== before + 1) errors.push(`createLayer 应新增 1 层，层数 ${before} → ${layers.length}`);
      if (sh.n !== before + 1) errors.push(`enumerateLayers 在 createLayer 后应为 ${before + 1}，实得 ${sh.n}`);
      if (Math.abs(sh.x - 22) > 1e-6) errors.push(`克隆条 origin.x 应为 22，实得 ${sh.x}`);
      if (Math.abs(sh.a - 0.5) > 1e-6) errors.push(`克隆条 alpha 应为 0.5，实得 ${sh.a}`);
      const clone = layers[layers.length - 1];
      if (bar.origin[0] !== 10) errors.push("createLayer 不得改写模板层 origin");
      if (clone.origin === bar.origin) errors.push("克隆层 origin 应是新数组");
    }
  }

  {
    // 3789604238：createLayer('models/bar.json') + __workshopId → 克隆同模型层
    const viz = {
      id: 196,
      name: "Simple Visualizer",
      image: "models/workshop/2652493753/bar.json",
      textureName: "workshop/2652493753/bar",
      origin: [14, 526, 0],
      scale: [1.2, 0.4, 0.4],
      size: [4, 4],
      color: [0, 0, 0],
      visible: true,
      alpha: 1,
      alignment: "center",
      objectScripts: { visible: { script: "x" } },
      effects: [{ layerMaterial: true, name: "_layerMaterial", visible: true }],
    };
    layers.push(viz);
    const before = layers.length;
    const sh = {};
    const sb = wtext.evalObjectScript(
      "export let __workshopId = '2652493753';\n" +
        "export function init(){\n" +
        "  var bar = thisScene.createLayer('models/bar.json');\n" +
        "  bar.alignment = 'bottom';\n" +
        "  bar.scale = new Vec3(5, 20, 0);\n" +
        "  shared.img = bar && !!thisScene.getLayer('Simple Visualizer');\n" +
        "  shared.n = thisScene.enumerateLayers().length;\n" +
        "  shared.ok = !!bar && bar.alignment === 'bottom';\n" +
        "}\nexport function update(){}\n",
      {},
      { ...opts, layer: viz, shared: sh },
    );
    if (!sb) errors.push("createLayer(路径) 沙箱构建失败");
    else {
      sb.init();
      if (layers.length !== before + 1) {
        errors.push(`createLayer('models/bar.json') 应新增 1 层，层数 ${before} → ${layers.length}`);
      }
      const clone = layers[layers.length - 1];
      if (!clone || clone.image !== "models/workshop/2652493753/bar.json") {
        errors.push(`字符串路径应解析到 workshop 模型，实得 ${clone && clone.image}`);
      }
      if (clone && clone.objectScripts) {
        errors.push("路径克隆层不得带上模板 objectScripts（会递归造条）");
      }
      if (clone && clone.textureName !== "workshop/2652493753/bar") {
        errors.push("路径克隆层应继承 textureName");
      }
      if (sh.ok !== true) errors.push(`alignment 写回应为 bottom，shared.ok=${sh.ok}`);
      if (Math.abs((clone && clone.scale && clone.scale[1]) - 20) > 1e-6) {
        errors.push(`克隆条 scale.y 应为 20，实得 ${clone && clone.scale && clone.scale[1]}`);
      }
    }
    if (typeof wtext.resolveWorkshopAssetPath === "function") {
      const p = wtext.resolveWorkshopAssetPath("models/bar.json", "2652493753");
      if (p !== "models/workshop/2652493753/bar.json") {
        errors.push(`resolveWorkshopAssetPath 应为 models/workshop/…/bar.json，实得 ${p}`);
      }
    } else {
      errors.push("text.js 必须导出 resolveWorkshopAssetPath");
    }
    // thisLayer.origin.copy：Simple Visualizer 每帧 baseOrigin.copy()，没有就静默不动
    {
      const sh = {};
      const layer = {
        id: 7, name: "copyprobe", origin: [14, 526, 0], scale: [1, 1, 1],
        size: [4, 4], color: [1, 1, 1], visible: true, alpha: 1,
      };
      const sb = wtext.evalObjectScript(
        "export function init(){\n" +
          "  try {\n" +
          "    var c = thisLayer.origin.copy();\n" +
          "    c.x += 10;\n" +
          "    thisLayer.origin = c;\n" +
          "    shared.ok = true; shared.x = thisLayer.origin.x;\n" +
          "  } catch (e) { shared.err = e.message; }\n" +
          "}\nexport function update(v){ return v; }\n",
        {},
        { ...opts, layer, shared: sh },
      );
      sb.init();
      if (sh.ok !== true) errors.push(`thisLayer.origin.copy 必须可用，err=${sh.err}`);
      if (Math.abs(sh.x - 24) > 1e-6) errors.push(`origin.copy 写回后 x 应为 24，实得 ${sh.x}`);
      if (Math.abs(layer.origin[0] - 24) > 1e-6) errors.push(`图层 origin[0] 应为 24，实得 ${layer.origin[0]}`);
    }
  }

  {
    const sh = {};
    const snap = { title: "夜航星", artist: "相位迁移" };
    let skipped = 0;
    const sb = wtext.evalObjectScript(
      "export function init(){\n" +
        "  shared.ss = engine.isScreensaver();\n" +
        "  shared.title = engine.windowTitle;\n" +
        "  engine.media.skipNext();\n" +
        "}\nexport function update(v){ return v; }\n",
      {},
      {
        ...opts,
        shared: sh,
        isScreensaver: false,
        windowTitle: { title: "YouTube", app: "Chrome" },
        mediaControl: { skipNext: () => { skipped++; return snap; }, snapshot: snap },
      },
    );
    sb.init();
    if (sh.ss !== false) errors.push(`isScreensaver 应为 false，实得 ${sh.ss}`);
    if (sh.title !== "YouTube") errors.push(`engine.windowTitle 应为 YouTube，实得 ${sh.title}`);
    if (skipped !== 1) errors.push(`engine.media.skipNext 应调用 1 次，实得 ${skipped}`);
  }

  {
    const id = "3151551777";
    const pkgPath = join(LIB, id, "scene.pkg");
    if (fs.existsSync(pkgPath)) {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const raw = JSON.parse(readText(getEntry(pkg, "scene.json")).replace(/^\uFEFF/, ""));
      const def = raw.general && raw.general.zoom;
      if (!def || typeof def.script !== "string") {
        errors.push("3151551777 general.zoom.script 用例过期");
      } else {
        const cam = { zoom: 1 };
        const sb = wtext.evalObjectScript(def.script, def.scriptproperties || {}, {
          cameraTransforms: cam,
          onError: (e) => errors.push(`3151551777 zoom 脚本: ${e && e.message}`),
        });
        if (!sb) errors.push("3151551777 zoom 脚本沙箱构建失败");
        else {
          sb.applyUserProperties({ trainshake: true });
          if (Math.abs(cam.zoom - 1.01) > 1e-9) {
            errors.push(`3151551777 trainshake 开后 zoom 应为 1.01，实得 ${cam.zoom}`);
          }
        }
      }
    }
  }

  {
    const id = "2983846453";
    const pkgPath = join(LIB, id, "scene.pkg");
    if (fs.existsSync(pkgPath)) {
      const pkg = parsePkg(fs.readFileSync(pkgPath));
      const raw = JSON.parse(readText(getEntry(pkg, "scene.json")).replace(/^\uFEFF/, ""));
      const project = JSON.parse(fs.readFileSync(join(LIB, id, "project.json"), "utf8"));
      const o = (raw.objects || []).find((x) => x.name === "早");
      const vis = o && o.visible;
      if (!vis || typeof vis.script !== "string") {
        errors.push("2983846453「早」visible.script 用例过期");
      } else {
        const userProperties = userPropsMod.flattenUserProperties(project.general.properties || {});
        if (userProperties.newproperty5 !== 1) {
          errors.push(`2983846453 newproperty5 默认应为 1（白天），实得 ${JSON.stringify(userProperties.newproperty5)}`);
        }
        const shared = {};
        const sb = wtext.evalObjectScript(vis.script, vis.scriptproperties || {}, {
          userProperties,
          shared,
          canvasSize: { width: 3840, height: 2160 },
          onError: (e) => errors.push(`2983846453 早.visible: ${e && e.message}`),
        });
        if (!sb) errors.push("2983846453 早.visible 沙箱构建失败");
        else {
          sb.init(true);
          sb.applyUserProperties(userProperties);
          if (shared.hover !== true) {
            errors.push(`2983846453 默认白天 shared.hover 应为 true，实得 ${shared.hover}`);
          }
          sb.callCursor("cursorClick", { worldPosition: { x: 1773, y: 1072, z: 0 } });
          if (shared.hover !== false) {
            errors.push(`2983846453 点击后应变黑夜 hover=false，实得 ${shared.hover}`);
          }
          sb.callCursor("cursorClick", { worldPosition: { x: 1773, y: 1072, z: 0 } });
          if (shared.hover !== true) {
            errors.push(`2983846453 再点应回到白天 hover=true，实得 ${shared.hover}`);
          }
          const night = {};
          const sb2 = wtext.evalObjectScript(vis.script, vis.scriptproperties || {}, {
            userProperties: { ...userProperties, newproperty5: 2 },
            shared: night,
            canvasSize: { width: 3840, height: 2160 },
          });
          if (sb2) {
            sb2.init(true);
            sb2.applyUserProperties({ newproperty5: 2 });
            if (night.hover !== false) {
              errors.push(`2983846453 newproperty5=2 应为黑夜 hover=false，实得 ${night.hover}`);
            }
          }
        }
      }
    }
  }

  return errors;
}

// ---------- engine.setTimeout/setInterval 统一真定时器（SCENESCRIPT-PLAN P1-1）----------
//
// WE 语义：句柄是「可调用的取消函数」（3790189808 的 `lastHideEvent()` 直接调用
// 取消），混淆脚本又把句柄当数字做算术。此前只有对象字段 eval 点有真定时器，
// 效果开关(37 处)/效果常量(8 处)/general(1 处) 共 46 处 / 17 张拿 no-op stub，
// 延时显隐/回弹/轮换静默失效。
// 三组判据：句柄语义（fake 时钟）、五挂点接线（源码结构断言）、全库语料驱动。

function makeFakeClock() {
  let now = 0;
  let seq = 1;
  let firedCount = 0;
  const jobs = new Map(); // id -> { fn, at, every(毫秒|null) }
  return {
    setTimeout(fn, ms) {
      const id = seq++;
      jobs.set(id, { fn, at: now + (Number(ms) || 0), every: null });
      return id;
    },
    clearTimeout(id) {
      jobs.delete(id);
    },
    setInterval(fn, ms) {
      const id = seq++;
      jobs.set(id, { fn, at: now + (Number(ms) || 0), every: Number(ms) || 0 });
      return id;
    },
    clearInterval(id) {
      jobs.delete(id);
    },
    size: () => jobs.size,
    fired: () => firedCount,
    now: () => now,
    /** 推进 now 到 now+dt；期间到点的定时器按到点先后同步执行 */
    advance(dt) {
      const end = now + dt;
      for (;;) {
        let pick = null;
        for (const [id, j] of jobs) {
          if (j.at <= end && (pick === null || j.at < jobs.get(pick).at)) pick = id;
        }
        if (pick === null) break;
        const j = jobs.get(pick);
        now = Math.max(now, j.at);
        if (j.every !== null) j.at = now + j.every;
        else jobs.delete(pick);
        firedCount++;
        j.fn();
      }
      now = end;
    },
  };
}

function runEngineTimers() {
  const errors = [];

  // ---- 1) 句柄语义（fake 时钟） ----
  {
    const clock = makeFakeClock();
    const t = engTimers.createEngineTimers(clock);
    let hits = 0;
    const h = t.setTimeout(() => {
      hits++;
    }, 500);
    if (typeof h !== "function")
      errors.push("engine.setTimeout 应返回可调用的取消句柄（语料 lastHideEvent() 直接调用取消，3790189808）");
    if (h.valueOf() !== 1) errors.push("取消句柄 valueOf 应回数字 handle（混淆脚本把句柄当数字用）");
    clock.advance(499);
    if (hits !== 0) errors.push("setTimeout 延迟未到不应触发");
    clock.advance(1);
    if (hits !== 1) errors.push("setTimeout 到点应恰好触发一次");
    clock.advance(60000);
    if (hits !== 1) errors.push("setTimeout 不得重复触发");
    if (t.pendingCount() !== 0) errors.push("已触发的 setTimeout 应移出 pending");

    let hits2 = 0;
    t.setTimeout(
      () => {
        hits2++;
      },
      100,
    )();
    clock.advance(1000);
    if (hits2 !== 0) errors.push("句柄直接调用（取消）后的 setTimeout 不应触发");

    let hits3 = 0;
    const h3 = t.setTimeout(() => {
      hits3++;
    }, 100);
    t.clearTimeout(h3);
    clock.advance(1000);
    if (hits3 !== 0) errors.push("engine.clearRectTimeout(句柄) 应能取消未触发的定时器");

    let hits4 = 0;
    t.setTimeout(() => {
      hits4++;
    });
    t.setTimeout(() => {
      hits4++;
    }, -5);
    t.setTimeout(() => {
      hits4++;
    }, Number.NaN);
    clock.advance(0);
    if (hits4 !== 3) errors.push(`缺省/负数/NaN 延迟应归一为立即触发（期望 3 次全触发，实得 ${hits4}）`);

    let ticks = 0;
    const iv = t.setInterval(() => {
      ticks++;
    }, 100);
    // window.setInterval 语义：首拍在 100ms（不是 0）。350ms 内 100/200/300 共 3 拍
    clock.advance(350);
    if (ticks !== 3) errors.push(`setInterval 应按节拍触发（100/200/300ms 共 3 拍，实得 ${ticks}）`);
    t.clearInterval(iv);
    clock.advance(1000);
    if (ticks !== 3) errors.push("clearInterval 后不得继续触发");

    // 回调抛错：隔离上报、interval 不停表（window.setTimeout 同款语义）
    const cbErrs = [];
    const t2 = engTimers.createEngineTimers(clock, {
      onError: (e, kind) => {
        if (kind === "timer") cbErrs.push(String((e && e.message) || e));
      },
    });
    let ticks2 = 0;
    t2.setInterval(() => {
      ticks2++;
      if (ticks2 === 2) throw new Error("boom");
    }, 100);
    clock.advance(450);
    if (ticks2 !== 4) errors.push(`interval 回调抛错不得停表（100/200/300/400ms 共 4 拍，实得 ${ticks2}）`);
    if (cbErrs.length !== 1 || cbErrs[0] !== "boom")
      errors.push(`interval 回调抛错应经 onError(kind='timer') 上报一次（实得 ${JSON.stringify(cbErrs)}）`);

    // dispose：场景卸载撤销全部未触发回调（防延迟写穿死层）
    const t3 = engTimers.createEngineTimers(clock);
    let fired3 = 0;
    t3.setTimeout(() => {
      fired3++;
    }, 10);
    t3.setTimeout(() => {
      fired3++;
    }, 20);
    t3.dispose();
    if (t3.pendingCount() !== 0) errors.push("dispose 后 pending 应清空");
    clock.advance(1000);
    if (fired3 !== 0) errors.push("dispose 应撤销全部未触发回调");

    // ---- 1b) 正向控制：走真实沙箱链路（evalObjectScript opts → engine.setTimeout → 触发）----
    // WE 官方模板风格的合成脚本（update 里排定时器、回调改 shared）。
    // 全库 76 段定时器语料的调用点都藏在离线驱动到不了的分支里（cursor/media 回调、
    // 混淆 decoy、用户属性条件，实测驱动 0 排程），语料段只能做存在性 + 冒烟，
    // 「注入真的生效」由这条确定性用例守住。
    const TIMER_PROBE =
      "export function update(value) {" +
      " if (!shared.started) { shared.started = true; engine.setTimeout(function(){ shared.done = true; }, 500); }" +
      " return value; }";
    {
      const clock = makeFakeClock();
      const t = engTimers.createEngineTimers(clock);
      const shared = {};
      const sb = wtext.evalObjectScript(TIMER_PROBE, {}, {
        shared,
        setTimeout: t.setTimeout,
        clearTimeout: t.clearTimeout,
        setInterval: t.setInterval,
        clearInterval: t.clearInterval,
      });
      if (!sb) errors.push("定时器正向控制：沙箱构建失败");
      else {
        for (let i = 0; i < 5; i++) {
          clock.advance(16);
          sb.callUpdate(undefined);
        }
        clock.advance(1000);
        if (shared.done !== true)
          errors.push("正向控制失败：engine.setTimeout 的回调未触发（evalObjectScript → engineTimers 注入链路断了）");
      }
    }
    {
      // 反向：不注入宿主实现时，engine.setTimeout 保持 no-op stub（离线确定性不变）
      const shared2 = {};
      const sb2 = wtext.evalObjectScript(TIMER_PROBE, {}, { shared: shared2 });
      if (sb2) {
        for (let i = 0; i < 5; i++) sb2.callUpdate(undefined);
        if (shared2.done === true)
          errors.push("未注入宿主实现时 engine.setTimeout 应保持 no-op（不许偷用全局定时器）");
      }
    }
  }

  // ---- 2) 引擎默认保持 no-op + 零 DOM（ARCHITECTURE §三） ----
  {
    let fired = false;
    const t0 = engTimers.createEngineTimers({});
    t0.setTimeout(() => {
      fired = true;
    }, 1);
    if (fired) errors.push("无宿主注入时引擎默认定时器必须 no-op（不许偷用全局 setTimeout，保离线确定性）");
    const tsrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/engine-timers.js"), "utf8");
    if (/\bwindow\b|\bdocument\b/.test(tsrc))
      errors.push("engine-timers.js 不得直接引用 window/document（定时器实现由宿主注入）");
  }

  // ---- 3) 五挂点接线（源码结构断言） ----
  {
    const msrc = readSceneSources({ includeEditorControls: false });
    if (!msrc.includes("wtimers.createEngineTimers(")) errors.push("scene-mount 未创建 engineTimers（P1-1 接线被拆）");
    const spreadCount = (msrc.match(/\.\.\.timerOpts/g) || []).length;
    // 4 个直连 eval 点 + 粒子 override 脚本 + animLayer visible / blend·rate 脚本 = 7
    if (spreadCount !== 7)
      errors.push(`四个直连 eval 点 + 两个粒子脚本队列应各有一处 ...timerOpts，实得 ${spreadCount}`);
    if (!/timers:\s*engineTimers/.test(msrc))
      errors.push("setConstantScriptRuntime 未传 timers: engineTimers（效果常量定时器缺口，renderer 只提取白名单字段）");
    if (!/engineTimers\.dispose\(\)/.test(msrc)) errors.push("场景卸载未 engineTimers.dispose()（未触发回调会写穿死层）");
    if (/const h = window\.setTimeout\(fn, ms\)/.test(msrc))
      errors.push("对象 eval 点残留内联定时器包装（应统一走 engineTimers，否则卸载不 dispose）");
    const rsrc = readRendererSources();
    if (!/setTimeout:\s*scriptTimers \? scriptTimers\.setTimeout/.test(rsrc))
      errors.push("renderer.js 常量沙箱未把 scriptTimers 四件套传给 evalObjectScript");
  }

  // ---- 4) 全库语料：所有含 engine.setTimeout/setInterval 的字段脚本带真定时器驱动 ----
  //
  // 实测（2026-09-03）：76 段语料的定时器调用全部位于离线驱动不可达的分支
  // （cursor/media 回调、混淆 decoy、用户属性条件；喂音频也 0 排程）。
  // 所以本段只断言**存在性下限**与**冒烟不炸**；「注入生效」由 1b 正向控制守住。
  {
    const clock = makeFakeClock();
    const timerErrs = [];
    const timers = engTimers.createEngineTimers(clock, {
      onError: (e) => timerErrs.push(String((e && e.message) || e)),
    });
    let scanned = 0;
    const wpIds = new Set();
    for (const item of hasLibrary() ? fs.readdirSync(LIB) : []) {
      const dir = join(LIB, item);
      if (!fs.statSync(dir).isDirectory()) continue;
      let pkgPath = join(dir, "scenes/scene.pkg");
      if (!fs.existsSync(pkgPath)) pkgPath = join(dir, "scene.pkg");
      if (!fs.existsSync(pkgPath)) continue;
      let pkg;
      try {
        pkg = parsePkg(fs.readFileSync(pkgPath));
      } catch {
        continue;
      }
      const sj = getEntry(pkg, "scene.json");
      if (!sj) continue;
      let scene;
      try {
        scene = JSON.parse(readText(sj).replace(/^\uFEFF/, ""));
      } catch {
        continue;
      }
      const visit = (node) => {
        if (node === null || typeof node !== "object") return;
        if (Array.isArray(node)) {
          node.forEach(visit);
          return;
        }
        if (typeof node.script === "string" && /engine\s*\.\s*(setTimeout|setInterval)/.test(node.script)) {
          scanned++;
          wpIds.add(item);
          let sb = null;
          try {
            sb = wtext.evalObjectScript(node.script, node.scriptproperties || null, {
              userProperties: {},
              shared: {},
              setTimeout: timers.setTimeout,
              clearTimeout: timers.clearTimeout,
              setInterval: timers.setInterval,
              clearInterval: timers.clearInterval,
            });
          } catch {
            /* 语料解析失败由 runScripts 的统计口径负责，这里只关心定时器 */
          }
          if (sb) {
            sb.init(undefined);
            sb.applyUserProperties({});
            for (let i = 0; i < 20; i++) {
              clock.advance(16);
              sb.callUpdate(undefined);
            }
          }
          // 推进 10 分钟：万一脚本在 init/update 可达分支排了定时器，回调照常被驱动
          for (let i = 0; i < 1200; i++) clock.advance(500);
        }
        for (const v of Object.values(node)) visit(v);
      };
      visit(scene);
    }
    if (hasLibrary()) {
      if (scanned < 60)
        errors.push(`全库 engine.setTimeout/setInterval 语料应 ≥60 段（2026-09-03 实测 76），实得 ${scanned} —— 扫描正则或库路径回归`);
      if (wpIds.size < 20) errors.push(`含定时器脚本的壁纸应 ≥20 张（实测 26），实得 ${wpIds.size}`);
      if (timerErrs.length > 0) console.log(`  ℹ 定时器回调抛错（已隔离上报，脚本质量问题不计失败）：${timerErrs.length} 次`);
      console.log(`  ℹ 语料定时器脚本 ${scanned} 段 / ${wpIds.size} 张（调用点在离线不可达分支，冒烟通过）`);
    } else {
      skipCorpus("verify-text 定时器全库扫描");
    }
  }

  return errors;
}

/**
 * 3122339805 Eyes/Numbers：visible 绑 hide*=false 时 parse 成隐藏；
 * applyUserProperties 翻成显示必须写 visibleSelf 并重算子层，否则只剩粉条标题栏。
 * 同时文字 update 不得把 boolean false 写成字面量 "false"。
 */
function runHideWindowVisibility() {
  const errors = [];
  const recompute = parseMod.recomputeLayerVisibility;
  if (typeof recompute !== "function") {
    errors.push("parse.js 未导出 recomputeLayerVisibility");
    return errors;
  }
  // 布尔不得写进文字
  {
    const sb = wtext.evalTextScript(
      "export function update() { return false; }\n",
      {},
      { text: "ok" },
    );
    if (!sb) errors.push("boolean-return 文字沙箱构建失败");
    else {
      const r = sb.callUpdate("ok");
      if (r !== null) errors.push(`update() return false 应保留原文，实得 ${JSON.stringify(r)}`);
      if (sb.thisLayer && String(sb.thisLayer.text) === "false") {
        errors.push('update() return false 不得写成字面量 "false"');
      }
    }
  }
  // 代理 set text(false) 也应忽略
  {
    const layer = { text: "keep", name: "t2", visible: true, visibleSelf: true, origin: [0, 0, 0], scale: [1, 1, 1], size: [1, 1], color: [1, 1, 1], angles: [0, 0, 0] };
    const sb = wtext.evalObjectScript(
      "export function update() { thisLayer.text = false; return thisLayer.text; }\n",
      {},
      { layer },
    );
    if (sb) {
      sb.callUpdate("keep");
      if (String(layer.text) === "false") errors.push('thisLayer.text = false 不得写成 "false"');
    }
  }

  const dash = "3122339805";
  const dashDir = join(LIB, dash);
  const dashPkg = fs.existsSync(join(dashDir, "scene.pkg")) ? join(dashDir, "scene.pkg") : null;
  if (!dashPkg) {
    console.log("  （跳过 3122339805 Eyes/Numbers 可见性：本机无此壁纸）");
    return errors;
  }
  const pkg = parsePkg(fs.readFileSync(dashPkg));
  const sceneJson = JSON.parse(readText(getEntry(pkg, "scene.json")).replace(/^\uFEFF/, ""));
  const project = JSON.parse(fs.readFileSync(join(dashDir, "project.json"), "utf8"));
  const parsed = parseMod.parseScene(JSON.parse(JSON.stringify(sceneJson)), project);
  const props = userPropsMod.flattenUserProperties(project.general.properties || {});
  if (props.hideeyeswindow !== false || props.hidenumberswindow !== false) {
    errors.push(`默认 hideeyes/hidenumbers 应为 false，实得 ${props.hideeyeswindow}/${props.hidenumberswindow}`);
  }

  const eyes = parsed.layers.find((l) => l.name === "Eyes Window");
  const eyesGif = parsed.layers.find((l) => l.name === "Eyes");
  const nums = parsed.layers.find((l) => l.name === "Numbers Window");
  const n1 = parsed.layers.find((l) => l.name === "Numbers 1");
  if (!eyes || !eyesGif || !nums || !n1) {
    errors.push("3122339805 缺少 Eyes Window / Eyes / Numbers Window / Numbers 1");
    return errors;
  }
  if (eyes.visible !== false || eyes.visibleSelf !== false) {
    errors.push(`parse 后 Eyes Window 应因 hideeyeswindow=false 绑成隐藏，实得 v=${eyes.visible} vs=${eyes.visibleSelf}`);
  }
  if (eyesGif.visibleSelf !== true || eyesGif.visible !== false) {
    errors.push(`Eyes 子层应 visibleSelf=true 且继承隐藏，实得 v=${eyesGif.visible} vs=${eyesGif.visibleSelf}`);
  }

  const recomputeVisibility = () => recompute(parsed.layers);
  const eyesRaw = sceneJson.objects.find((o) => o.name === "Eyes Window");
  const numsRaw = sceneJson.objects.find((o) => o.name === "Numbers Window");

  // 旧 bug：只写 layer.visible、不写 visibleSelf、不重算 → 子层仍隐藏
  {
    const broken = parseMod.parseScene(JSON.parse(JSON.stringify(sceneJson)), project);
    const bEyes = broken.layers.find((l) => l.name === "Eyes Window");
    const bGif = broken.layers.find((l) => l.name === "Eyes");
    bEyes.visible = true; // 只改有效可见性，模拟旧 proxy
    if (bGif.visible !== false) errors.push("对照组：未重算时 Eyes 子层不应自己变可见");
  }

  for (const [layer, rawO, propKey] of [
    [eyes, eyesRaw, "hideeyeswindow"],
    [nums, numsRaw, "hidenumberswindow"],
  ]) {
    const sb = wtext.evalObjectScript(rawO.visible.script, {}, {
      layer,
      userProperties: props,
      canvasSize: { width: 1920, height: 1080 },
      recomputeVisibility,
    });
    if (!sb) {
      errors.push(`${layer.name} visible 脚本沙箱构建失败`);
      continue;
    }
    sb.init(false);
    sb.applyUserProperties(props);
    if (props[propKey] !== false) continue;
  }

  if (!eyes.visible || !eyes.visibleSelf) {
    errors.push(`applyUserProperties 后 Eyes Window 应显示，实得 v=${eyes.visible} vs=${eyes.visibleSelf}`);
  }
  if (!eyesGif.visible || !eyesGif.visibleSelf) {
    errors.push(`applyUserProperties 后 Eyes 子层应显示，实得 v=${eyesGif.visible} vs=${eyesGif.visibleSelf}`);
  }
  if (!nums.visible || !n1.visible) {
    errors.push(`applyUserProperties 后 Numbers 窗与 Numbers 1 应显示，实得 nums=${nums.visible} n1=${n1.visible}`);
  }

  // 再隐藏
  {
    const sb = wtext.evalObjectScript(eyesRaw.visible.script, {}, {
      layer: eyes, userProperties: props, canvasSize: { width: 1920, height: 1080 }, recomputeVisibility,
    });
    sb.applyUserProperties({ hideeyeswindow: true });
    if (eyes.visible !== false || eyesGif.visible !== false) {
      errors.push(`hideeyeswindow=true 后 Eyes 窗与子层应隐藏，实得 eyes=${eyes.visible} gif=${eyesGif.visible}`);
    }
  }

  // 源码闸门：proxy 必须写 visibleSelf
  {
    const src = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/text.js"), "utf8");
    if (!/layer\.visibleSelf = !!v/.test(src)) {
      errors.push("makeObjectLayerProxy.set visible 必须写 visibleSelf");
    }
    if (!/typeof ret === 'boolean'\) return null/.test(src) && !/typeof ret === \"boolean\"\) return null/.test(src)) {
      // also accept without escape
      if (!/typeof ret === .boolean.\) return null/.test(src)) {
        errors.push("callUpdate 必须忽略 boolean 返回值，防止 String(false)==='false'");
      }
    }
  }

  return errors;
}

// ---------- engine.canvasSize 形态（3790399458 三个文字层塌到左下角） ----------
//
// WE 的 engine.canvasSize 是带 .x/.y 的向量；宿主一律传 {width,height}（ortho）。
// 文字/对象脚本直接读 canvasSize.x/y 的语料（本地库 15 张）拿到 undefined
// → NaN → 宿主写回 `NaN || 0` 把 origin 塌成世界原点（左下角叠字、被底边裁掉）。
// 沙箱暴露的四键兼容对象必须同时保住：.x/.y 直接访问、new Vec3(canvasSize)
// 的 x||width 路径、divide/multiply 对象路径的 v.x（修复前同样是 NaN）。

function runEngineCanvasSize() {
  const errors = [];

  // ---- 1) 归一化：{width,height} → 四键；已带 .x/.y 原样透传 ----
  {
    const sb = wtext.evalObjectScript(
      "export function update(v){ return { x: engine.canvasSize.x, y: engine.canvasSize.y, w: engine.canvasSize.width, h: engine.canvasSize.height }; }",
      null,
      { canvasSize: { width: 3840, height: 2160 } },
    );
    const r = sb.callUpdate({});
    if (r.x !== 3840 || r.y !== 2160)
      errors.push(
        `engine.canvasSize.x/y 应等于 width/height（脚本直接读 .x/.y，3790399458），got ${JSON.stringify({ x: r.x, y: r.y })}`,
      );
    if (r.w !== 3840 || r.h !== 2160)
      errors.push("engine.canvasSize.width/height 应继续可用（new Vec3(canvasSize) 的 x||width 路径依赖）");

    const sb2 = wtext.evalObjectScript("export function update(v){ return engine.canvasSize.x; }", null, {
      canvasSize: { x: 100, y: 60 },
    });
    if (sb2.callUpdate({}) !== 100) errors.push("已带 .x/.y 的 canvasSize 应原样透传，不得二次改写");
  }

  // ---- 2) Vec3 路径：构造器与 divide/multiply 的对象实参读 v.x ----
  {
    const sb = wtext.evalObjectScript(
      "export function update(v){ return new Vec3(engine.canvasSize).divide(engine.canvasSize).toString(); }",
      null,
      { canvasSize: { width: 3840, height: 2160 } },
    );
    const s = sb.callUpdate();
    if (s !== "1 1 0")
      errors.push(`new Vec3(canvasSize).divide(canvasSize) 应为 "1 1 0"（修复前 v.x=undefined → NaN），got "${s}"`);
  }

  // ---- 2b) canvasSize 自身就是向量：方法调在它身上（2890473419 透视模板熔断根因） ----
  // WE 编辑器 Perspective 模板 `engine.canvasSize.divide(response)` —— 普通四键对象
  // 没有 .divide → 每帧 TypeError → errCount=3 熔断，10 个倾斜脚本全灭。
  {
    const sb = wtext.evalObjectScript(
      "export function update(v){ const d = engine.canvasSize.divide(2); return d.x + ',' + d.y + ',' + engine.canvasSize.width + ',' + engine.canvasSize.height; }",
      null,
      { canvasSize: { width: 3840, height: 2160 } },
    );
    const r = sb.callUpdate();
    if (r !== "1920,1080,3840,2160")
      errors.push(`engine.canvasSize.divide(2) 应为 (1920,1080) 且 width/height 别名仍在，got "${r}"（透视模板 canvasSize.divide 调用形态）`);
    if (sb.errCount !== 0) errors.push("canvasSize.divide 调用不得产生脚本错误");
  }

  // ---- 2c) 真实语料：2890473419 透视模板 origin 脚本（id=124 人物卡片）----
  // 端到端：init 写 thisLayer.perspective=true（代理 setter 必须落到图层），
  // update 读 input.cursorWorldPosition（默认 0,0）+ canvasSize.divide 不得抛错，
  // 且写回 thisLayer.angles 的 3D 旋转（度数→弧度由 makeScriptAngleVec 转换）。
  {
    const dir2 = join(LIB, "2890473419");
    const pkgPath2 = join(dir2, "scene.pkg");
    if (!fs.existsSync(pkgPath2)) {
      console.log("  （跳过 2890473419 语料：本机无此壁纸）");
    } else {
      const scene2 = JSON.parse(readText(getEntry(parsePkg(fs.readFileSync(pkgPath2)), "scene.json")));
      const obj124 = scene2.objects.find((x) => x.id === 124);
      if (!obj124 || !obj124.origin || typeof obj124.origin !== "object" || !obj124.origin.script) {
        errors.push("2890473419 对象 124 应有 origin 脚本（Perspective 模板）");
      } else {
        const fakeLayer = {
          id: 124, name: "101272156_p0",
          origin: [1720, 716.35864, 0], scale: [1, 1, 1], angles: [0, 0, 0], size: [800, 1000],
        };
        const sb3 = wtext.evalObjectScript(obj124.origin.script, obj124.origin.scriptproperties, {
          canvasSize: { width: 3440, height: 1440 },
          userProperties: {},
          layer: fakeLayer,
        });
        if (!sb3 || !sb3.hasUpdate) {
          errors.push("2890473419 透视脚本应加载且带 update");
        } else {
          sb3.init([1720, 716.35864, 0]);
          if (fakeLayer.perspective !== true)
            errors.push("init 后 layer.perspective 必须为 true（代理 setter 丢失则渲染器永远看不到透视旗标）");
          let ret;
          for (let i = 0; i < 3; i++) ret = sb3.callUpdate([1720, 716.35864, 0]);
          if (sb3.errCount !== 0 || sb3.disabled)
            errors.push(`透视脚本 update 不得抛错（修复前 canvasSize.divide is not a function 三振熔断），errCount=${sb3.errCount} disabled=${sb3.disabled}`);
          if (!ret || typeof ret !== "object")
            errors.push("透视脚本 update 应返回字段值（return value），got " + ret);
          // 指针在 (0,0)：delta = origin/（canvasSize/response）→ rotation.y = -delta.x*50°。
          // response 读 scene 保存的 scriptproperties（124 存的是 0.5，不是脚本默认 0.3）。
          const respRaw = (obj124.origin.scriptproperties || {}).response;
          const respNum = typeof respRaw === "object" && respRaw ? Number(respRaw.value) : Number(respRaw);
          const response = Number.isFinite(respNum) && respNum > 0 ? respNum : 0.3;
          const expY = (-(1720 / (3440 / response)) * 50 * Math.PI) / 180;
          const gotY = fakeLayer.angles[1];
          if (!(Math.abs(gotY - expY) < 1e-3))
            errors.push(`透视脚本应写回 angles.y≈${expY.toFixed(4)} rad（3D 倾斜），got ${gotY}`);
        }
      }
    }
  }

  // ---- 3) 真实语料：3790399458 三个文字层 origin 脚本 ----
  const dir = join(LIB, "3790399458");
  const pkgPath = join(dir, "scene.pkg");
  if (!fs.existsSync(pkgPath)) {
    console.log("  （跳过 3790399458 语料：本机无此壁纸）");
    return errors;
  }
  const scene = JSON.parse(readText(getEntry(parsePkg(fs.readFileSync(pkgPath)), "scene.json")));
  // scene-mount 的逐帧 vec3 写回判据：update() 返回值必须有限——
  // `NaN || 0` 会把 origin 静默兜底成 (0,0)（世界左下角），必须在这里红
  const expect = { 61: [3033.6, 1209.6], 62: [3033.6, 1080], 63: [3033.6, 972] };
  for (const id of [61, 62, 63]) {
    const o = scene.objects.find((x) => x.id === id);
    if (!o || !o.origin || typeof o.origin !== "object" || !o.origin.script) {
      errors.push(`3790399458 对象 ${id} 应有 origin 脚本（posX/posY% 画布定位）`);
      continue;
    }
    const sb = wtext.evalObjectScript(o.origin.script, o.origin.scriptproperties, {
      canvasSize: { width: 3840, height: 2160 },
      userProperties: {},
    });
    if (!sb || !sb.hasUpdate) {
      errors.push(`3790399458 对象 ${id} origin 脚本应加载且带 update`);
      continue;
    }
    const [ex, ey] = expect[id];
    const ret = sb.callUpdate({ x: 0, y: 0, z: 0 });
    const fx = Number(ret?.x);
    const fy = Number(ret?.y);
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) {
      errors.push(`3790399458 ${o.name} origin 算出非有限值 (${ret?.x}, ${ret?.y})——canvasSize 形态回归`);
      continue;
    }
    if (Math.abs(fx - ex) > 0.5 || Math.abs(fy - ey) > 0.5) {
      errors.push(
        `3790399458 ${o.name} origin 应为 (${ex}, ${ey})（posX/posY% × 3840×2160），got (${fx.toFixed(1)}, ${fy.toFixed(1)})`,
      );
    }
  }
  return errors;
}

// ---------- resizeScreen 生命周期 + engine.timeOfDay 逐秒回填 ----------
//
// resizeScreen 是官方第 8 个生命周期事件：`resizeScreen(size: Vec2)`，画布尺寸
// 变化时派发（3396722575 / 3405117965：横屏按 size.x/1920、竖屏按 size.y/1080
// 缩放常量）。此前沙箱不收集这个钩子，纯 resize 脚本（无 update/任何别的
// 导出）被闸门整个丢弃。
//
// timeOfDay 是一天中的时刻 [0,1)：2134765860 夜灯 / 2406282996 / 3151551777
// 的昼夜脚本读它，此前只在沙箱构造时算一次后冻结，壁纸挂几小时也不入夜。
function runResizeScreen() {
  const errors = [];
  const eq = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

  // ---- 1) 纯 resizeScreen 脚本必须被两个工厂保留（闸门第五族）----
  {
    const pure = `
var layout = [];
export function resizeScreen(size) {
  layout = [size.x, size.y, size.width, size.height];
}
export function getLayout() { return layout; }`;
    const objSb = wtext.evalObjectScript(pure, null, {});
    if (!objSb) errors.push("对象沙箱：纯 resizeScreen 脚本被闸门丢弃（应有第六族保留）");
    if (objSb && !objSb.hasResizeHook) errors.push("对象沙箱：hasResizeHook 应为 true");
    if (objSb && typeof objSb.callResize !== "function")
      errors.push("对象沙箱：callResize 应是函数");
    const textSb = wtext.evalTextScript(pure, null, {});
    if (!textSb) errors.push("文字沙箱：纯 resizeScreen 脚本被闸门丢弃");
    if (textSb && !textSb.hasResizeHook) errors.push("文字沙箱：hasResizeHook 应为 true");
  }

  // ---- 2) 官方签名是单个 Vec2；调用后 engine.screenResolution 同步刷新 ----
  {
    const sb = wtext.evalObjectScript(
      `var seen = null;
export function update() { return seen ? seen[0] + '/' + seen[1] : 'none'; }
export function resizeScreen(size) { seen = [size.x, size.y]; }`,
      null,
      { screenResolution: { x: 1920, y: 1080 } },
    );
    // 防御：两个参数的错误调用形态不得生效（实现里必须按 Vec2 传）
    sb.callResize(2560, 1440);
    if (sb.callUpdate() !== "2560/1440")
      errors.push("resizeScreen：size.x/size.y 未按单个 Vec2 收到（2560/1440）");
    if (!eq(sb.engine.screenResolution.x, 2560) || !eq(sb.engine.screenResolution.y, 1440))
      errors.push("resizeScreen：engine.screenResolution 未同步到新尺寸");
  }

  // ---- 3) canvasSize 不随 resize 变化（它是场景正交设计尺寸，不是屏幕）----
  {
    const sb = wtext.evalObjectScript(
      `var c = null;
export function update(){ return c ? c[0] + '/' + c[1] : 'none'; }
export function resizeScreen(size) { c = [engine.canvasSize.x, engine.canvasSize.y]; }`,
      null,
      { canvasSize: { width: 4096, height: 2296 }, screenResolution: { x: 1920, y: 1080 } },
    );
    sb.callResize(1280, 720);
    if (sb.callUpdate() !== "4096/2296")
      errors.push("resizeScreen 改动了 engine.canvasSize（设计尺寸必须保持 4096×2296）");
  }

  // ---- 4) 三振熔断：**按入口独立**（resize 抛错 3 次只熔断 resize）----
  // [we-scene patch] update 每帧抛错（WE 非严格模式下是静默 no-op 的写法）不该
  // 连带熔断 cursor*/resize 等入口，故熔断标记从 `disabled` 改为按入口的
  // `entryDisabled.<entry>`（`disabled` 仅由 update 熔断置位，供外部逐帧门控）。
  {
    // 带 update：避免依赖「纯 resize 脚本被闸门保留」（那个性质由第 1 组测），
    // 这里只测熔断本身。
    const sb = wtext.evalObjectScript(
      `export function update(){ return 1; }
export function resizeScreen() { throw new Error('boom'); }`,
      null,
      {},
    );
    if (!sb) {
      errors.push("resizeScreen：熔断用例沙箱创建失败");
    } else {
      sb.callResize(10, 10); sb.callResize(10, 10);
      if (sb.entryDisabled.resize) errors.push("resizeScreen：两次错误就熔断（应三振）");
      sb.callResize(10, 10);
      if (!sb.entryDisabled.resize) errors.push("resizeScreen：三次错误后未熔断");
      // 关键：resize 熔断不得牵连 update（同沙箱的 update 仍应正常返回）
      if (sb.disabled) errors.push("resizeScreen：熔断牵连了整个沙箱（update 也停摆）");
      if (sb.callUpdate(1) !== 1) errors.push("resizeScreen 熔断后 update 应继续工作（按入口独立）");
    }
  }

  // ---- 5) 真实语料：3396722575 / 3405117965 的 resize 模板必须按分辨率缩放 ----
  //
  // 模板（两份语料源码逐字相同）：
  //   init(value){ originalValue = value; resizeScreen(engine.screenResolution); }
  //   resizeScreen(size){ thisObject.scale = originalValue.multiply(
  //       size.x > size.y ? size.x/1920 : size.y/1080); }
  for (const id of ["3396722575", "3405117965"]) {
    const pkgPath = join(LIB, id, "scene.pkg");
    if (!fs.existsSync(pkgPath)) continue;
    let scene;
    try {
      const pkg = pkgContainer.parsePkg(new Uint8Array(fs.readFileSync(pkgPath)));
      scene = JSON.parse(new TextDecoder().decode(pkgContainer.getEntry(pkg, "scene.json")));
    } catch {
      continue;
    }
    // 找到那段 resize 模板（constantshadervalues.scale.script）
    let src = null;
    (function walk(n) {
      if (Array.isArray(n)) return n.forEach(walk);
      if (!n || typeof n !== "object") return;
      for (const [k, v] of Object.entries(n)) {
        if (k === "script" && typeof v === "string" && /export function resizeScreen/.test(v) && /originalValue/.test(v)) {
          if (!src) src = v;
        } else walk(v);
      }
    })(scene);
    if (!src) {
      errors.push(`${id}：resizeScreen 模板脚本未找到（结构变了？）`);
      continue;
    }
    // 模板的 originalValue.multiply(k) 是**原地变异**（Vec3.multiply 语义），
    // 横屏 / 竖屏两档各自用新沙箱 + 新 orig 测，不能连调。
    const make = (w, h) => {
      const l = { scale: [1, 1, 1], localScale: [1, 1, 1], origin: [0, 0, 0] };
      const sb = wtext.evalObjectScript(src, null, { layer: l, screenResolution: { x: w, y: h } });
      return { sb, l };
    };
    // 横屏：init 内手动 resize(3840×2160)，orig=1 → ×(3840/1920)=2.0
    {
      const { sb, l } = make(3840, 2160);
      if (!sb) {
        errors.push(`${id}：resize 模板沙箱创建失败`);
        continue;
      }
      sb.init(new wtext.Vec3(1, 1, 1));
      if (!eq(l.localScale[0], 2.0) || !eq(l.localScale[1], 2.0))
        errors.push(`${id}：init 内手动 resize(3840×2160) 后 scale 应 =2.0，实得 ${l.localScale[0]}`);
    }
    // 横屏挂着、窗口转成竖屏：init 按 1920×1080（×1），宿主派发 resize(1080,1920)
    // 后走 size.y/1080。orig 在 init 后仍是 1（×1 不变异），派发一次正好 ×k。
    {
      const { sb, l } = make(1920, 1080);
      sb.init(new wtext.Vec3(1, 1, 1));
      sb.callResize(1080, 1920);
      const k = 1920 / 1080;
      if (!eq(l.localScale[0], k, 1e-4) || !eq(l.localScale[1], k, 1e-4))
        errors.push(`${id}：竖屏 resize 后 scale 应 =${k.toFixed(4)}，实得 ${l.localScale[0]},${l.localScale[1]}`);
    }
  }

  // ---- 6) timeOfDay：沙箱能收到构造值，逐帧回填走 engine.timeOfDay 赋值 ----
  {
    const sb = wtext.evalObjectScript(
      `export function update(){ return engine.timeOfDay; }`,
      null,
      { timeOfDay: 0.25 },
    );
    if (!eq(sb.callUpdate(), 0.25)) errors.push("engine.timeOfDay 构造值未透传（应 0.25）");
    sb.engine.timeOfDay = 0.75;
    if (!eq(sb.callUpdate(), 0.75)) errors.push("engine.timeOfDay 回填不生效（模拟宿主每秒写入）");
  }

  // ---- 7) 接线断言：五个 eval 点 + 常量沙箱必须接到 resize / timeOfDay ----
  {
    const msrc = readSceneSources({ includeEditorControls: false });
    if (!/const resizeHooks = new Set/.test(msrc))
      errors.push("scene-mount 缺少 resizeHooks 注册表");
    const regCalls = (msrc.match(/registerResizeHook\(/g) || []).length;
    // 五个 eval 点各一处调用：文字 / 常量 onSandbox / 效果开关 / 对象字段 / general。
    // 定义形如 `const registerResizeHook = (sb)`（= 号隔开）不被本正则命中。
    // 5 个 eval 点 + 粒子 override 脚本 + animLayer visible / blend·rate 脚本（含 isolated 就绪补登记）≥ 8 处
    if (regCalls < 8)
      errors.push(`五个 eval 点 + 两个粒子脚本队列都应登记 resize 沙箱，实得 ${regCalls} 处调用`);
    if (!/(?:cssW !== lastResizeW|cssW !== prevResize\.w)[\s\S]{0,300}dispatchResize\(cssW, cssH\)/.test(msrc))
      errors.push("resize 必须按 CSS 尺寸变化派发（含首帧 lastResizeW=0 哨兵）");
    if (!/\.engine\.timeOfDay = (?:timeOfDayValue|tod)/.test(msrc))
      errors.push("scene-mount 未逐秒回填 engine.timeOfDay");
    if (!/let timeOfDayValue/.test(msrc))
      errors.push("scene-mount 缺少 timeOfDayValue 秒级缓存");
    const todOpts = (msrc.match(/timeOfDay:\s*(?:timeOfDayValue|audio\.getTimeOfDay\(\)|tod)/g) || []).length;
    // 对象字段 + 效果开关 + general + 文字 四个直连 eval 点
    if (todOpts < 4) errors.push(`四个直连 eval 点都应传 timeOfDay 初值，实得 ${todOpts}`);
    const rsrc = readRendererSources();
    if (!/sb\.engine\.timeOfDay = (?:deps\.)?daytimeFraction\(\)/.test(rsrc))
      errors.push("renderer.js 常量沙箱未逐帧回填 timeOfDay（daytimeFraction）");
    if (!/sb\.hasResizeHook\) && constScriptSink/.test(rsrc))
      errors.push("renderer.js onSandbox 未把 hasResizeHook 的惰性常量沙箱反向登记给宿主");
  }

  return errors;
}

// ---------- SceneScript localStorage：按壁纸共享 + 跨会话持久（P1-2） ----------
//
// WE 的 localStorage 不是浏览器 DOM storage：同一张壁纸的全部脚本（五个 eval
// 点）共享一份、跨重挂/重启保留，另有 LOCATION_GLOBAL 跨壁纸位置。此前是
// **每脚本一个进程内 Map**，脚本间互不可见、重挂即丢（3238423642 点击计数、
// 3292361861、3786330502 等 39 处 / 11 张）。
function runStorage() {
  const errors = [];
  const storageMod = wtext; // makeSandboxStorage 已 re-export

  // 内存 KV，模拟宿主文件后端（host 的 .we-state/<id>.json 是文件版同契约）
  const memProvider = (m = new Map()) => ({
    get: (k) => (m.has(k) ? m.get(k) : null),
    set: (k, v) => m.set(k, String(v)),
    remove: (k) => m.delete(k),
    clear: () => m.clear(),
    keys: () => [...m.keys()],
  });

  // ---- 1) 基础 API + 别名 + 字符串化 ----
  {
    const s = storageMod.makeSandboxStorage();
    s.setItem("k", 5);
    if (s.getItem("k") !== "5") errors.push("localStorage：setItem 必须字符串化");
    if (s.length !== 1 || s.key(0) !== "k") errors.push("localStorage：length/key 不对");
    s.set("a", "x"); // 非标准别名
    if (s.get("a") !== "x") errors.push("localStorage：set/get 别名缺失");
    s.remove("a");
    if (s.getItem("a") !== null) errors.push("localStorage：remove 别名无效");
    s.removeItem("k");
    if (s.length !== 0) errors.push("localStorage：removeItem 后应为空");
  }

  // ---- 2) 两个 storage 实例共享同一 screen provider → 跨脚本可见 ----
  {
    const p = memProvider();
    const a = storageMod.makeSandboxStorage(p);
    const b = storageMod.makeSandboxStorage(p);
    a.setItem("shared", "yes");
    if (b.getItem("shared") !== "yes")
      errors.push("localStorage：同壁纸脚本必须共享一份（provider 注入未生效）");
  }

  // ---- 3) WE 文档名 delete + LOCATION_GLOBAL ----
  {
    const sm = new Map(); const gm = new Map();
    const s = storageMod.makeSandboxStorage(memProvider(sm), memProvider(gm));
    if (s.LOCATION_SCREEN !== 0 || s.LOCATION_GLOBAL !== 1)
      errors.push("localStorage：LOCATION_SCREEN/GLOBAL 常量应为 0/1");
    s.setItem("g", "v", 1);
    if (gm.get("g") !== "v" || sm.has("g"))
      errors.push("localStorage：LOCATION_GLOBAL 必须落到全局后端而非 screen");
    if (s.getItem("g", 1) !== "v") errors.push("localStorage：getItem 带 LOCATION_GLOBAL 读取失败");
    s.delete("g", 1);
    if (gm.has("g")) errors.push("localStorage：delete(name, LOCATION_GLOBAL) 无效");
    s.setItem("s", "v", 0); s.clear(1);
    if (!sm.has("s")) errors.push("localStorage：clear(GLOBAL) 不得清掉 SCREEN 数据");
    s.clear(0);
    if (sm.size !== 0) errors.push("localStorage：clear(SCREEN) 未清空");
  }

  // ---- 4) 默认参数 = LOCATION_SCREEN ----
  {
    const sm = new Map(); const gm = new Map();
    const s = storageMod.makeSandboxStorage(memProvider(sm), memProvider(gm));
    s.setItem("d", "1");
    if (!sm.has("d") || gm.size !== 0) errors.push("localStorage：缺省位置必须是 SCREEN");
  }

  // ---- 5) 无 provider 时退化内存 Map（离线 verifier 环境），不抛 ----
  {
    let s;
    try { s = storageMod.makeSandboxStorage(null, null); }
    catch (e) { errors.push("localStorage：无 provider 时应退化内存 Map 而非抛错: " + e.message); }
    if (s) { s.setItem("x", "1"); if (s.getItem("x") !== "1") errors.push("localStorage：内存退化读写失败"); }
  }

  // ---- 6) 沙箱真能从脚本里读写：文字 + 对象两工厂，且共享 ----
  {
    const p = memProvider();
    const st = storageMod.makeSandboxStorage(p);
    const obj = wtext.evalObjectScript(
      `let n = parseInt(localStorage.getItem('clicks') || '0', 10);
export function cursorClick(){ n++; localStorage.setItem('clicks', String(n)); }
export function update(){ return n; }`,
      null, { storage: st });
    const reader = wtext.evalTextScript(
      `export function update(){ return 'r:' + (localStorage.getItem('clicks') || '0'); }`,
      null, { storage: st });
    obj.callCursor("cursorClick", { worldPosition: { x: 0, y: 0, z: 0 } });
    if (reader.callUpdate("") !== "r:1")
      errors.push("localStorage：对象脚本写入后文字脚本读不到（工厂未共享 opts.storage）");
  }

  // ---- 7) 接线断言：五个 eval 点 + renderer 常量点都传同一份 storage ----
  {
    const msrc = readSceneSources({ includeEditorControls: false });
    if (!/const sceneStorage = createSceneStorage/.test(msrc))
      errors.push("scene-mount 未创建按壁纸共享的 sceneStorage");
    const inj = (msrc.match(/storage: sceneStorage/g) || []).length;
    // 5 个 eval 点 + 粒子 instanceoverride 脚本 + animationlayers.visible
    // 脚本 + animationlayers.blend/rate 脚本（同样共享壁纸存储）= 8 处。
    if (inj !== 8) errors.push(`五个 eval 点 + 两个粒子脚本队列都应注入 storage: sceneStorage，实得 ${inj}`);
    if (!/cfg\.storageProvider/.test(msrc))
      errors.push("scene-mount 未支持 cfg.storageProvider（宿主文件后端入口）");
    const rsrc = readRendererSources();
    if (!/storage: scriptStorage \|\| undefined/.test(rsrc))
      errors.push("renderer.js 常量沙箱未透传 storage");
    // 引擎模块零 DOM：storage.js 不得 import 任何宿主模块
    const ssrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/storage.js"), "utf8");
    if (/^\s*import\s/m.test(ssrc))
      errors.push("storage.js 必须零 import（纯逻辑，Node 可载、verify-arch 契约）");
  }

  // ---- 8) 全库语料：含 localStorage 的脚本在共享 storage 下冒烟不炸 ----
  {
    let scanned = 0; const walls = new Set(); const bad = [];
    for (const item of hasLibrary() ? fs.readdirSync(LIB) : []) {
      const dir = join(LIB, item);
      if (!fs.statSync(dir).isDirectory()) continue;
      let pkgPath = join(dir, "scenes/scene.pkg");
      if (!fs.existsSync(pkgPath)) pkgPath = join(dir, "scene.pkg");
      if (!fs.existsSync(pkgPath)) continue;
      let pkg;
      try { pkg = parsePkg(fs.readFileSync(pkgPath)); } catch { continue; }
      const sj = getEntry(pkg, "scene.json");
      if (!sj) continue;
      let scene;
      try { scene = JSON.parse(readText(sj).replace(/^﻿/, "")); } catch { continue; }
      // 同壁纸共享一份 storage（模拟 scene-mount）
      const st = storageMod.makeSandboxStorage();
      const visit = (node, isText) => {
        if (node === null || typeof node !== "object") return;
        if (Array.isArray(node)) { node.forEach((x) => visit(x, isText)); return; }
        if (typeof node.script === "string" && /\blocalStorage\b/.test(node.script)) {
          scanned++; walls.add(item);
          try {
            const sb = isText
              ? wtext.evalTextScript(node.script, node.scriptproperties || null, { storage: st })
              : wtext.evalObjectScript(node.script, node.scriptproperties || null, { storage: st });
            if (sb) {
              sb.init(undefined);
              sb.applyUserProperties({});
              for (let i = 0; i < 5; i++) sb.callUpdate(isText ? "" : undefined);
            }
          } catch (e) {
            bad.push(`${item}: ${String((e && e.message) || e).slice(0, 80)}`);
          }
        }
        for (const [k, v] of Object.entries(node)) {
          if (k === "script") continue;
          visit(v, k === "text" || isText);
        }
      };
      visit(scene, false);
    }
    if (hasLibrary()) {
      // 语料下限（PLAN 台账：39 处 / 11 张）。库变小会提醒人看一眼。
      if (scanned < 30) errors.push(`localStorage 语料扫描仅 ${scanned} 段（台账 ≈39，解析/收集可能回退）`);
      if (walls.size < 10) errors.push(`localStorage 壁纸数仅 ${walls.size}（台账 ≈11）`);
      if (bad.length) errors.push(`localStorage 语料冒烟失败 ${bad.length} 段：${bad.slice(0, 3).join(" | ")}`);
    } else {
      skipCorpus("verify-text localStorage 全库扫描");
    }
  }

  return errors;
}

// ---------- P2-1 未装配挂点：粒子 override 脚本 / animLayer 脚本 / 散字段 ----------
async function runP21Scripts() {
  const errors = [];
  const parseScene = parseMod.parseScene;

  // ---- 1) instanceoverride 脚本被 parse 提取 ----
  {
    const scene = {
      objects: [{
        particle: "particles/p.json",
        instanceoverride: {
          rate: { value: 1, script: "export function update(){ return 1; }" },
          colorn: { value: "1 1 1", script: "export function update(){ return {x:1,y:0,z:0}; }" },
          alpha: { value: 1, animation: { options: { fps: 30, length: 10 }, c0: [] } }, // 动画，不应进 scripts
        },
      }],
    };
    const ps = parseScene(scene, null);
    const ov = ps.layers[0].particleOverrideScripts;
    if (!ov || !ov.rate || !ov.colorn) errors.push("particleOverrideScripts 未提取 rate/colorn 脚本");
    if (ov && ov.alpha) errors.push("particleOverrideScripts 误收了 {animation} 键（应只进 particleOverrideAnimations）");
    if (!ps.layers[0].particleOverrideAnimations?.alpha) errors.push("alpha 关键帧应仍进 particleOverrideAnimations");
  }

  // ---- 2) rate 脚本驱动粒子倍率（离线：沙箱返回值 → setOverrideValue）----
  {
    const mk = () => ({
      maxcount: 100,
      emitter: [{ name: "sphererandom", rate: 10, distancemin: 1, distancemax: 2 }],
      initializer: [{ name: "lifetimerandom", min: 5, max: 5 }],
      operator: [], renderer: [{ name: "billboard" }],
    });
    const { ParticleSystem } = await importParticle();
    const ps = new ParticleSystem(null, mk(), { rate: 1 }, {});
    // 模拟 scene-mount：update 返回 0（静音门）→ setOverrideValue('rate', 0)
    ps.setOverrideValue("rate", 0);
    // rate 在 WE 语义里是仿真时间缩放（timeScale）：设 0 即仿真停滞（静音门）。
    if (ps.timeScale !== 0) errors.push("setOverrideValue('rate',0) 未把 timeScale 置 0");
    const before = ps.pool.filter((p) => p.alive).length;
    for (let i = 0; i < 30; i++) ps.advance(1 / 30);
    const after = ps.pool.filter((p) => p.alive).length;
    if (after !== before) errors.push(`timeScale=0 仍在 spawn（${before} → ${after}）`);
  }

  // ---- 3) colorn 归一化颜色写口（新粒子不读旧色）----
  {
    const mk = () => ({
      maxcount: 10,
      emitter: [{ name: "sphererandom", rate: 0, distancemin: 1, distancemax: 2 }],
      initializer: [{ name: "lifetimerandom", min: 1, max: 1 }, { name: "sizerandom", min: 4, max: 4 }],
      operator: [], renderer: [{ name: "billboard" }],
    });
    const { ParticleSystem } = await importParticle();
    const ps = new ParticleSystem(null, mk(), null, {});
    ps.setColorOverride([0.2, 0.4, 0.8]);
    if (!ps._ov.color || Math.abs(ps._ov.color[0] - 0.2) > 1e-6 || Math.abs(ps._ov.color[2] - 0.8) > 1e-6)
      errors.push("setColorOverride 未写入归一化 _ov.color");
    // 不重建 pool（逐帧安全）
    const poolLen = ps.pool.length;
    ps.setColorOverride([1, 0, 0]);
    if (ps.pool.length !== poolLen) errors.push("setColorOverride 不应重建 pool");
  }

  // ---- 4) animationlayers 保留 name + visibleScript，play/stop 控制 ----
  {
    const scene = { objects: [{
      image: "models/x.json",
      animationlayers: [
        { animation: 1, name: "身体", visible: true },
        { animation: 2, name: "头部转动", visible: { value: true, script: "export function init(){ thisLayer.getAnimationLayer('头部转动').stop(); } export function animationEvent(){}" } },
      ],
    }] };
    const ps2 = parseScene(scene, null);
    const als = ps2.layers[0].animationLayers;
    if (als[1].name !== "头部转动") errors.push("animationLayers 未保留 name");
    if (!als[1].visibleScript?.script) errors.push("animationLayers.visible 脚本未提取");
    if (typeof als[0].play !== "function" || typeof als[0].stop !== "function")
      errors.push("animationLayer 缺 play/stop 运行态");
    als[1].stop();
    if (als[1].playing !== false) errors.push("stop() 未把 playing 置 false");
    als[1].play();
    if (als[1].playing !== true) errors.push("play() 未恢复 playing");
  }

  // ---- 5) getAnimationLayer(name) 返回真层控制器并能 stop（沙箱）----
  {
    const layer = {
      id: 1, name: "p", origin: [0, 0, 0], scale: [1, 1, 1],
      animationLayers: [
        { animation: 1, name: "身体", visible: true, playing: true, play() { this.playing = true; }, stop() { this.playing = false; } },
        { animation: 2, name: "头", visible: true, playing: true, play() { this.playing = true; }, stop() { this.playing = false; } },
      ],
    };
    const sb = wtext.evalObjectScript(
      "export function init(){ thisLayer.getAnimationLayer('头').stop(); }\nexport function animationEvent(){}",
      null, { layer });
    if (!sb) errors.push("getAnimationLayer 测试沙箱创建失败");
    else {
      sb.init();
      if (layer.animationLayers[1].playing !== false) errors.push("getAnimationLayer('头').stop() 未作用到具名层");
      if (layer.animationLayers[0].playing !== true) errors.push("stop 误伤了其它动画层");
    }
  }

  // ---- 6) 散字段白名单 + 真实槽位（maxwidth/pointsize/volume）----
  {
    const scene = { objects: [
      { image: "a.tex", maxwidth: { value: 100, script: "export function update(){ return 200; }" } },
      { text: "hi", pointsize: { value: 12, script: "export function update(){ return 24; }" } },
    ] };
    const ps3 = parseScene(scene, null);
    if (!ps3.layers[0].objectScripts?.maxwidth) errors.push("maxwidth 脚本未进 objectScripts 白名单");
    if (!ps3.layers[1].objectScripts?.pointsize) errors.push("pointsize 脚本未进 objectScripts 白名单");
  }

  // ---- 7) originalOrigin 快照独立 + 代理读取 ----
  {
    const layer = { id: 1, name: "l", origin: [5, 5, 0], localOrigin: [5, 5, 0], originalOrigin: [5, 5, 0], scale: [1, 1, 1] };
    layer.localOrigin[0] = 50; // 拖拽改了 local
    const sb = wtext.evalObjectScript("export function update(){ return thisLayer.originalOrigin.x; }", null, { layer });
    if (sb.callUpdate() !== 5) errors.push("originalOrigin 应返回初始 5（不随 localOrigin 拖拽变化）");
  }

  // ---- 8) getMaterial 不返回 null 且可写（Dino Run applyUserProperties 不熔断）----
  {
    const layer = { id: 1, name: "m", origin: [0, 0, 0], scale: [1, 1, 1], effects: [] };
    const sb = wtext.evalObjectScript(
      "export function applyUserProperties(p){ thisObject.getMaterial(0).raythreshold = 0.52; }", null, { layer });
    let threw = false;
    try { sb.applyUserProperties({ level: "mountains" }); } catch { threw = true; }
    if (threw) errors.push("getMaterial(0) 返回 null/不可写导致 applyUserProperties 熔断");
    if (layer.__dummyMaterialBags?.[0]?.raythreshold !== 0.52) errors.push("getMaterial 写入未落袋");
  }

  // ---- 9) 接线源码断言 ----
  {
    const msrc = readSceneSources({ includeEditorControls: false });
    if (!/particleOverrideScripts/.test(msrc)) errors.push("scene-mount 未消费 particleOverrideScripts");
    if (!/overrideScriptRuns/.test(msrc)) errors.push("scene-mount 缺粒子 override 脚本逐帧队列");
    if (!/animLayerScriptRuns/.test(msrc)) errors.push("scene-mount 缺 animationLayer 可见性脚本队列");
    if (!/setColorOverride/.test(msrc)) errors.push("colorn 脚本未走 setColorOverride");
    if (!/scalarFieldSlot/.test(msrc)) errors.push("散字段未走 scalarFieldSlot 真实槽位");
    const skinSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/render/mdl-skin.js"), "utf8");
    if (!/l\.playing === false/.test(skinSrc)) errors.push("mdl-skin 未尊重动画层 stop() 运行态");
    const parseSrc = fs.readFileSync(join(ROOT, "renderer/vendor/we-scene/scene/parse.js"), "utf8");
    if (!/originalOrigin: localSnapshot\[i\]\.origin\.slice\(\)/.test(parseSrc))
      errors.push("parse 未保留独立的 originalOrigin 快照");
    // BGM 频谱桥
    if (!/createBgmAnalyser|mergeBgmBands/.test(msrc)) errors.push("scene-mount 未接 BGM 频谱桥");
  }

  // ---- 10) 全库冒烟：粒子 override 脚本 / animLayer 脚本可加载不炸 ----
  {
    let ovScripts = 0, alScripts = 0;
    const ovWalls = new Set(), alWalls = new Set();
    for (const item of hasLibrary() ? fs.readdirSync(LIB) : []) {
      const dir = join(LIB, item);
      if (!fs.statSync(dir).isDirectory()) continue;
      let pkgPath = join(dir, "scenes/scene.pkg");
      if (!fs.existsSync(pkgPath)) pkgPath = join(dir, "scene.pkg");
      if (!fs.existsSync(pkgPath)) continue;
      let parsed;
      try {
        const pkg = parsePkg(fs.readFileSync(pkgPath));
        const sj = getEntry(pkg, "scene.json");
        if (!sj) continue;
        parsed = parseMod.parseScene(JSON.parse(new TextDecoder().decode(sj)), null);
      } catch { continue; }
      for (const l of parsed.layers) {
        for (const k of Object.keys(l.particleOverrideScripts || {})) {
          const def = l.particleOverrideScripts[k];
          try {
            const sb = wtext.evalObjectScript(def.script, def.scriptproperties, {});
            if (sb?.hasUpdate) { sb.init(def.value); sb.callUpdate(undefined); ovScripts++; ovWalls.add(item); }
          } catch (e) { errors.push(`${item} override ${k} 冒烟失败: ${String(e.message).slice(0, 60)}`); }
        }
        (l.animationLayers || []).forEach((al) => {
          if (!al.visibleScript) return;
          try {
            const sb = wtext.evalObjectScript(al.visibleScript.script, al.visibleScript.scriptproperties, { layer: l });
            if (sb) { sb.init(true); alScripts++; alWalls.add(item); }
          } catch (e) { errors.push(`${item} animLayer.visible 冒烟失败: ${String(e.message).slice(0, 60)}`); }
        });
      }
    }
    if (hasLibrary()) {
      // 语料下限（2026-09 实测：override 104 段 / animLayer 24 段；库收缩会提醒）
      if (ovWalls.size < 20) errors.push(`粒子 override 脚本壁纸仅 ${ovWalls.size}（台账 ≈29）`);
      if (alWalls.size < 6) errors.push(`animLayer 脚本壁纸仅 ${alWalls.size}（台账 8）`);
      console.log(`    [P2-1 冒烟] override 脚本 ${ovScripts} 段/${ovWalls.size} 张，animLayer 脚本 ${alScripts} 段/${alWalls.size} 张`);
    } else {
      skipCorpus("verify-text P2-1 override / animLayer 全库扫描");
    }
  }

  return errors;
}

// 懒加载粒子类（Node ESM），供上面的 runner 用
let _particleMod = null;
async function importParticle() {
  if (!_particleMod) _particleMod = await imp("renderer/vendor/we-scene/render/particles.js");
  return _particleMod;
}

// ---------- 字体通路（issue #24：localAssets 档位 + 懒探测 + 缺字体诊断） ----------
/**
 * 2684578755：时钟/日期层声明 `fonts/Segment7Standard.otf`，该字体只在 WE 安装目录
 * `assets/fonts`、不在壁纸 pkg 里。旧实现两个洞：
 *   ① 字体探测被贴图开关绑死 —— `installLocalAssets()` 被 `?localAssets=`（生产缺省 off）
 *      挡住，`fetchLocalAssetFile` 的 `if (!source) return null` 连探测都不发；
 *   ② 失败静默 —— `if (!raw) continue` 无任何诊断，用户只看到「数码管变细体」。
 * 修复：档位加 `"fonts"`（显式 cfg > URL 参数 > dev 缺省）、探测从贴图装载里拆出来
 * （fonts 只需根 id，不需要 materials/index.json）、fetchLocalAssetFile 懒探测 +
 * 失败缓存、缺字体报 warn。
 *
 * 判据形式：把 local-assets.ts 从 `const BASE` 起到文件尾整段抽出（去掉 import 行），
 * esbuild 转译后**真跑**——mock 全局 fetch 计数/应答，逐条断言网络行为；
 * 场景侧另加文本判据（scene-mount 的缺字体诊断）。
 */
async function runFontsChannel() {
  const errors = [];
  const fsMod = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const laSrc = fsMod.readFileSync(join(ROOT, "renderer/src/local-assets.ts"), "utf8");
  const sceneMountSrc = readSceneSources({ includeEditorControls: false });

  // 场景侧文本判据：缺字体必须出声 + 汇总行带缺失清单 + FontFace 抛错走诊断通道
  if (!/字体缺失 \$\{fp\}/.test(sceneMountSrc)) {
    errors.push("scene-mount 字体装配缺「字体缺失」诊断（if (!raw) 静默 continue 回潮）");
  }
  if (/if \(!raw\)\s*continue;/.test(sceneMountSrc)) {
    errors.push("scene-mount 字体装配出现了无诊断的 `if (!raw) continue;`（issue #24 回潮）");
  }
  if (!/missingFonts\.join\(", "\)/.test(sceneMountSrc)) {
    errors.push("text widgets 汇总诊断必须带缺失字体清单（missingFonts）");
  }
  if (!/字体加载失败 \$\{fp\}：\$\{\(e as Error\)/.test(sceneMountSrc)) {
    errors.push("FontFace 抛错必须走 reportDiag（npm 库形态 console.warn 是黑盒）");
  }

  // 抽 local-assets.ts 的状态 + 模式解析 + 探测 + 字体取字节。
  // 锚点 = 模块级状态块的第一行注释（pixels）：activeMode / source / probeFailed /
  // files 都在其后，缺了任何一个判据都跑不起来。类型声明与 import 行在锚点之前，
  // 类型标注由 esbuild 的 ts loader 剥掉，无运行时依赖。
  const sliceStart = laSrc.indexOf("/** 已解码像素缓存：跨挂载复用");
  const slice = sliceStart >= 0 ? laSrc.slice(sliceStart) : "";
  if (!slice.length) {
    errors.push("local-assets.ts 抽不到状态块起源码（切片锚点变了，本判据要同步改）");
    return errors;
  }

  // 构建 mock fetch 的可执行模块。注意：mock 必须盖住「模块函数运行」的整个时段
  // （probeRoot 是运行期才 fetch，不是 import 期），所以返回 done() 由调用方收尾，
  // 不能在 buildMod 的 finally 里还原。statePersistence：同一模块内 source/probeFailed
  // 跨用例保留，所以「失败缓存」用 A 模块（探测 404）、「成功通路」用 B 模块（探测 200）分开跑。
  const esbuild = await import("esbuild");
  const buildMod = async (fetchImpl) => {
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = (url, opts) => {
      calls.push(String(url));
      return fetchImpl(String(url), opts);
    };
    const out = await esbuild.transform(slice, {
      loader: "ts",
      format: "esm",
      target: "es2022",
    });
    const tmp = join(ROOT, "scripts", `.tmp-local-assets-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
    fsMod.writeFileSync(tmp, out.code);
    try {
      const mod = await import(pathToFileURL(tmp).href + `?t=${Date.now()}`);
      return { mod, calls, done() { globalThis.fetch = realFetch; } };
    } catch (e) {
      globalThis.fetch = realFetch;
      throw e;
    } finally {
      try { fsMod.unlinkSync(tmp); } catch { /* 忽略 */ }
    }
  };

  const FONT_BYTES = new Uint8Array([79, 84, 84, 79]); // "OTTO"

  // ---- A 模块：模式解析表 + off 零请求 + 探测失败缓存 ----
  {
    const root404 = async () => ({ ok: false, status: 404 });
    const { mod, calls, done } = await buildMod(root404);
    const savedLocation = globalThis.location;
    try {
      // ① URL 解析表（node 无 location 时 stub）
      globalThis.location = { search: "?localAssets=fonts" };
      if (mod.resolveLocalAssetsMode(undefined) !== "fonts") errors.push(`?localAssets=fonts 应解析为 fonts，实得 ${mod.resolveLocalAssetsMode(undefined)}`);
      for (const q of ["?localAssets=lazy", "?localAssets=1", "?localAssets=on", "?localAssets=true"]) {
        globalThis.location = { search: q };
        if (mod.resolveLocalAssetsMode(undefined) !== "lazy") errors.push(`${q} 应解析为 lazy，实得 ${mod.resolveLocalAssetsMode(undefined)}`);
      }
      globalThis.location = { search: "?fonts=1" };
      if (mod.resolveLocalAssetsMode(undefined) !== "fonts") errors.push("?fonts=1 应等价 localAssets=fonts");
      globalThis.location = { search: "?localAssets=0" };
      if (mod.resolveLocalAssetsMode(undefined) !== "off") errors.push("?localAssets=0 应解析为 off");
      globalThis.location = { search: "?localAssets=all" };
      if (mod.resolveLocalAssetsMode(undefined) !== "all") errors.push("?localAssets=all 应解析为 all");
      globalThis.location = { search: "?localAssets=all" };
      // ② 显式 cfg 优先于 URL 参数
      if (mod.resolveLocalAssetsMode("off") !== "off") errors.push("cfg localAssets:'off' 必须压过 ?localAssets=all");
      delete globalThis.location;
      // ③ off 档零网络：贴图装载返回 null、字体返回 null、fetch 0 次
      if ((await mod.installLocalAssets("off")) !== null) errors.push("installLocalAssets('off') 必须返回 null");
      const before = calls.length;
      if ((await mod.fetchLocalAssetFile("fonts/Segment7Standard.otf")) !== null) errors.push("off 档 fetchLocalAssetFile 必须返回 null");
      if (calls.length !== before) errors.push(`off 档不得发任何请求，实发 ${calls.length - before} 次`);
      // ④ fonts 档探测失败 → null；第二个字体不再重复探测（失败缓存）
      mod.resolveLocalAssetsMode("fonts");
      if ((await mod.fetchLocalAssetFile("fonts/a.otf")) !== null) errors.push("探测 404 时 fetchLocalAssetFile 必须返回 null");
      const afterFirst = calls.length;
      if ((await mod.fetchLocalAssetFile("fonts/b.otf")) !== null) errors.push("探测 404 时第二个字体也必须返回 null");
      if (calls.length !== afterFirst) errors.push(`探测失败必须缓存（同一次挂载缺 N 个字体只探测一次），实发 ${calls.length - afterFirst} 次冗余探测`);
    } finally {
      if (savedLocation === undefined) delete globalThis.location;
      else globalThis.location = savedLocation;
      done();
    }
  }

  // ---- B 模块：fonts 档只探测根（不拉贴图清单）+ 字体可达 ----
  {
    const root200 = async (url) => {
      if (url === "/api/local-assets") {
        return { ok: true, status: 200, json: async () => ({ ok: true, roots: [{ id: "we", dir: "/x" }] }) };
      }
      if (url === "/api/local-assets/we/fonts/Segment7Standard.otf") {
        return { ok: true, status: 200, arrayBuffer: async () => FONT_BYTES.buffer.slice(0, FONT_BYTES.length) };
      }
      return { ok: false, status: 404 };
    };
    const { mod, calls, done } = await buildMod(root200);
    try {
      // ⑤ 缺省（无 cfg、无 URL 参数、node 无 dev）= off：装载体返回 null 且零请求
      if ((await mod.installLocalAssets(undefined)) !== null) errors.push("无配置时 installLocalAssets 必须返回 null（生产缺省 off）");
      if (calls.length !== 0) errors.push(`无配置时不得发请求，实发 ${calls.length}`);
      // ⑥ fonts 档装载体：只探测根。materials/index.json 是贴图清单，fonts 不需要 ——
      //    没实现清单路由、只实现按名取文件的宿主也能供字体（issue #24 的解耦点）
      mod.resolveLocalAssetsMode("fonts");
      if ((await mod.installLocalAssets("fonts")) !== null) errors.push("installLocalAssets('fonts') 必须返回 null（不装贴图 provider）");
      if (calls.length !== 1) errors.push(`fonts 档装载体只应发 1 次探测请求，实发 ${calls.length}：${calls.join(", ")}`);
      if (calls.some((u) => u.includes("materials/index.json"))) errors.push("fonts 档不得拉 materials/index.json（那是贴图清单）");
      // ⑦ 字体按名可达 + 素材根可读
      const bytes = await mod.fetchLocalAssetFile("fonts/Segment7Standard.otf");
      if (!bytes || bytes[0] !== 79) errors.push("fonts 档下官方字体字节必须可达（探测根 → 按名取 fonts/*）");
      if (mod.localAssetsSourceId() !== "we") errors.push(`localAssetsSourceId() 应为素材根 id "we"，实得 ${mod.localAssetsSourceId()}`);
      // ⑧ 同一字体第二次走 files 缓存，不再发请求
      const n = calls.length;
      await mod.fetchLocalAssetFile("fonts/Segment7Standard.otf");
      if (calls.length !== n) errors.push("同一字体第二次必须命中 files 缓存（不发请求）");
    } finally {
      done();
    }
  }

  return errors;
}

// ---------- 入口 ----------

const action = process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "all";
let failed = 0;

if (action === "all" || action === "layout") {
  const errors = runLayout();
  console.log(`\n【布局】9 组用例 → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "script") {
  const errors = runScripts();
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "parse") {
  const errors = runParseIntegration();
  console.log(`\n【解析】parseScene 文字字段集成 → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "ribbon") {
  const errors = runRibbonEffects();
  console.log(`\n【圆环文字】3396722575 接线 → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "script" || action === "destroy") {
  const errors = runDestroyLayer();
  console.log(`\n【destroyLayer】开场盖屏层拆除 → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "script" || action === "import") {
  const errors = runMinifiedImports();
  console.log(`\n【minified import】import*as from'WEMath' → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "script" || action === "sceneapi") {
  const errors = runSceneApiGaps();
  console.log(`\n【场景 API】enumerateLayers/父子/建层/相机 → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "script" || action === "timers") {
  const errors = runEngineTimers();
  console.log(`\n【engine 定时器】setTimeout/setInterval 五挂点统一注入 → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "script" || action === "hidevis") {
  const errors = runHideWindowVisibility();
  console.log(`\n【hide* 窗口可见性】3122339805 Eyes/Numbers 子层继承 → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "script" || action === "canvas") {
  const errors = runEngineCanvasSize();
  console.log(`\n【engine.canvasSize】向量形态 .x/.y（3790399458 左下角叠字） → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "script" || action === "resize") {
  const errors = runResizeScreen();
  console.log(`\n【resizeScreen / timeOfDay】3396722575/3405117965 缩放 + 昼夜时钟回填 → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "script" || action === "storage") {
  const errors = runStorage();
  console.log(`\n【localStorage】按壁纸共享 + LOCATION_GLOBAL + 五 eval 点（P1-2） → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}
if (action === "all" || action === "script" || action === "p21") {
  const errors = await runP21Scripts();
  console.log(`\n【P2-1 未装配挂点】粒子 override/animLayer/散字段/originalOrigin/getMaterial/BGM → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}

if (action === "all" || action === "script" || action === "anchor") {
  const errors = await runAnchorNone();
  console.log(`\n【anchor:none 放置】按文字对齐贴 origin（3509578940 / 3543723414 时钟回归） → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}

if (action === "all" || action === "script" || action === "fonts") {
  const errors = await runFontsChannel();
  console.log(`\n【字体通路】localAssets 档位/懒探测/缺字体诊断（issue #24） → 问题 ${errors.length}`);
  errors.forEach((e) => console.log("  ! " + e));
  failed += errors.length;
}

console.log(failed === 0 ? "\n✓ 全部通过" : `\n✗ 共 ${failed} 处问题`);
process.exit(failed === 0 ? 0 : 1);
