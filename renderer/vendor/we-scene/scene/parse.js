// 场景对象模型：scene.json + project.json → 归一化图层列表
// [we-scene patch] 用户属性解引用（resolveUserValue）
// scene.json 里受壁纸自定义属性控制的字段形如 `{"user": "bgcolor", "value": "0.1 0.2 0.3"}`：
// `user` 是 project.json `general.properties` 里的属性名，`value` 是场景保存时的快照。
// 也可以是 `{"user":{"name":"game","condition":"3"},"value":true}`：字段值 = (属性 == condition)。
// 快照与 project.json 默认值并非总是相等 —— 本机 78 个场景的 3117 处引用里有 381 处不等
// （作者改过属性默认值却没重存场景，或字段名与属性名撞车，如某场景的 visible 绑到一个
// color 属性上）。
// 规则：优先属性表（这是 WE 的运行时语义，判据见 resolveUserValue 上方的烘焙值统计），
// 但类型撞车（形状不符）时退回场景快照，避免把 color 塞进 visible 这种错乱。
// [we-scene patch] 用户属性解引用已拆至 ./user-props.js（本仓库拆分，见 docs/ARCHITECTURE.md）
import { resolveUserProps } from './user-props.js'
export function parseVec3(s) {
  if (typeof s === 'object' && s !== null) s = s.value
  const p = String(s ?? '').trim().split(/\s+/).map(Number)
  // WE 标量→向量广播：scale/angles 绑单个 slider 时属性值解为标量，需广播到全分量
  // （见 user-props.js「标量与向量按分量广播」注释）。实测 3264246690 父级 scale
  // 绑 newproperty6(slider=1.43)，不广播则 Y/Z 为 0 → 人物被压扁到不可见。
  if (p.length === 1) return [p[0] || 0, p[0] || 0, p[0] || 0]
  return [p[0] || 0, p[1] || 0, p[2] || 0]
}

export function parseVec2(s) {
  if (typeof s === 'object' && s !== null) s = s.value
  const p = String(s ?? '').trim().split(/\s+/).map(Number)
  if (p.length === 1) return [p[0] || 0, p[0] || 0]
  return [p[0] || 0, p[1] || 0]
}

export function parseColor(c) {
  if (c === undefined || c === null) return [1, 1, 1]
  if (typeof c === 'string') return parseVec3(c)
  if (typeof c === 'object' && c !== null) return parseVec3(c.value)
  return [1, 1, 1]
}

export function parseBool(v, dflt = false) {
  if (v === undefined || v === null) return dflt
  if (typeof v === 'boolean') return v
  // slider 当开关时会漏进 0/1：userOverridden 路径直接返回属性表数字，
  // 走默认值会把 0 解成 true（animationlayers.visible 的 dflt 就是 true）。
  if (typeof v === 'number') return v !== 0
  if (typeof v === 'object' && v !== null) {
    const inner = v.value
    if (typeof inner === 'number') return inner !== 0
    return !!inner
  }
  return dflt
}

// [we-scene patch] 数值字段：同样要拆 {user, value} 包装。
// 原版对 alpha / brightness / volume / pointsize / animationlayers.rate 一律用
// `typeof o.x === 'number'` 判定，包装对象直接落到默认值 —— 本机 78 个场景里
// alpha 有 188 处绑属性，其中 62 处快照值不是 1（含 2 处 alpha=0），被强制成 1 后
// 这些半透明层（水汽、光晕、暗角）画成了完全不透明，甚至该隐藏的层照样显示。
export function parseNum(v, dflt) {
  if (typeof v === 'number') return v
  if (v !== null && typeof v === 'object') {
    const n = Number(v.value)
    return Number.isFinite(n) ? n : dflt
  }
  return dflt
}

/**
 * 标量字段的「初值」读取：脚本/用户属性包装取快照 `.value`，纯数字直接解析。
 *
 * 与 `parseNum(v, dflt)` 的区别只在**纯数字列**：`parseNum` 只认 `number`（字符串
 * 数字退回 dflt），而官方 scene.json 的灯光标量两种写法都有（`"intensity": 1` 与
 * `"intensity": "1"`），所以标量读取要 `Number()` 一下再判有限。
 *
 * 用于 **[we-scene patch] 只解析不渲染** 的灯光阴影/体积字段（见下方灯光对象的
 * `lightParams` 注释）：它们只进解析结果，渲染侧零消费者，判据见
 * scripts/verify-props.mjs 的「灯光阴影/体积字段：只解析不渲染（D2）」一节。
 */
export function readLightNum(v, dflt) {
  const raw = v !== null && typeof v === 'object' ? v.value : v
  if (raw === undefined || raw === null) return dflt
  const n = Number(raw)
  return Number.isFinite(n) ? n : dflt
}

/**
 * 「渲染惰性纯容器」判据：无 image / model / particle / text 且无 size。
 * WE 只把这种「排版夹具」节点当分组用，**不把它的 scale 传给子层**
 * （3791354118 / 3264246690 的无名组 id 373，详见 composeChildTransform 内注释）。
 */
export function isRenderInert(o) {
  if (!o) return false
  return !o.image && !o.model && !o.particle && o.text == null && !o.size
}

/**
 * 父子变换合成：`(父 world, 子 local) → 子 world`。
 *
 * [we-scene patch] **这段数学是 parse 阶段的静态合并与运行时 recomposeWorld
 * 的唯一实现**。两边各写一份必然发散（改了一处忘另一处，画面错位且无报错），
 * 所以抽成纯函数由双方共用。改这里等于同时改两条路径，verify-transform
 * 的「静态场景上 recompose 必须与 parse 逐位相等」就是锁这一点的。
 *
 * 约定：WE 2D 层只用 z 旋转，**弧度**；Y 轴向下（与 parse 的世界系一致）。
 * scene.json 的 angles 官方就是弧度（Node.cpp："Static scene.json `angles`
 * are already radians"；库内实测值全是 π/2、π 这类弧度，没有 90/180 度值），
 * 脚本/动画写回经沙箱桥 scriptAnglesToRad 也落弧度 —— 此处曾 ×PI/180，
 * 等于把斜父组（如 3281559867 的 180°=3.1416）转成 3.14°，子层偏移几乎不转。
 *
 * @param {{origin:number[],scale:number[],angles:number[]}} parentWorld 父层世界变换
 * @param {{origin:number[],scale:number[],angles:number[]}} childLocal 子层局部变换
 * @param {boolean} parentScalePropagates 父 scale 是否传给子层（渲染惰性纯容器为 false）
 */
export function composeChildTransform(parentWorld, childLocal, parentScalePropagates) {
  const pscale = parentScalePropagates ? parentWorld.scale : [1, 1, 1]
  const ca = parentWorld.angles[2] || 0
  const cos = Math.cos(ca)
  const sin = Math.sin(ca)
  const ox = childLocal.origin[0] * pscale[0]
  const oy = childLocal.origin[1] * pscale[1]
  return {
    origin: [
      parentWorld.origin[0] + ox * cos - oy * sin,
      parentWorld.origin[1] + ox * sin + oy * cos,
      parentWorld.origin[2] + (childLocal.origin[2] || 0),
    ],
    scale: [
      pscale[0] * childLocal.scale[0],
      pscale[1] * childLocal.scale[1],
      pscale[2] * childLocal.scale[2],
    ],
    angles: [childLocal.angles[0], childLocal.angles[1], (parentWorld.angles[2] || 0) + childLocal.angles[2]],
  }
}

/**
 * [we-scene patch] `project.json.preset` → 与 general.properties 同形的属性表。
 *
 * WE 的**预设壁纸**（工坊模板类，如 3427522122）把用户配置整套存在
 * `project.json.preset`（`{属性名: 原始值}`），而 **scene.json 里只有作者导出时的
 * 默认快照、`general.properties` 为空** —— 之前只读 general.properties，于是所有
 * `{user: ...}` 绑定都回落到作者默认值：城市名、三个窗口标题、用户选的 GIF
 * （`files/*.gif`）等一概不生效（用户报「预设不生效」）。
 *
 * 两种表的形状不同：properties 的条目是 `{value, type, options…}`，preset 是原始值。
 * 这里按值的形状补出 type，使 resolveUserValue 的形状核对（文本/布尔/数值向量）
 * 与显式声明一致：'' 保持缺省（不覆盖快照）、bool→bool、数字/数值串→slider、
 * 纯数值向量串（"0 0 0" 这类颜色）→color、其余→textinput。
 */
export function presetToProperties(preset) {
  const out = {}
  if (!preset || typeof preset !== 'object') return out
  for (const [k, v] of Object.entries(preset)) {
    if (v === null || v === undefined) continue
    let type
    if (typeof v === 'boolean') type = 'bool'
    else if (typeof v === 'number') type = 'slider'
    else if (typeof v === 'string') {
      const parts = v.trim().split(/\s+/).filter(Boolean)
      if (parts.length > 0 && parts.every((x) => Number.isFinite(Number(x)))) {
        type = parts.length > 1 ? 'color' : 'slider'
      } else type = 'textinput'
    } else continue
    out[k] = { value: v, type }
  }
  return out
}

/**
 * 场景描述条目的候选名（按尝试顺序）。
 *
 * 工坊包恒为 `scene.json`，GIF 导入模板为 `gifscene.json`，少数放进 `scenes/` 子目录
 * （843532366 的编译产物）——这四条候选是历史行为，不认 project.json 也能命中。
 *
 * [we-scene patch] **源码工程（WE 编辑器工程 / 官方默认壁纸）另有一类**：场景文件由
 * `project.json` 的 `file` 指定，名字随意（defaultprojects 里就有 audiophile.json /
 * fantasticcar.json / ricepod.json / techno.json 四个）。只按四条候选找会报
 * 「pkg 中没有 scene.json（不是场景壁纸？）」而整场挂载失败 —— 与渲染能力无关的
 * 装载失败，排查时极易误判成「这个内置壁纸不支持」。
 *
 * 位置：`file` 优先（这是 WE 的权威声明），其余候选保持原顺序兜底。
 * 只收 `.json`：`file` 这个字段在 web/媒体壁纸里指向 index.html / scene.mp4，
 * 同一个字段多用途，不能一律当场景描述（本函数只在 scene 分支被调用，仍显式设闸）。
 *
 * @param {unknown} project project.json 解析结果（可为 null）
 * @returns {string[]} pkg 内的条目名，按尝试顺序
 */
export function sceneEntryCandidates(project) {
  const out = []
  const declared = project && typeof project === 'object' ? project.file : null
  if (typeof declared === 'string') {
    const name = declared.trim().replace(/^\.?\//, '')
    if (name && /\.json$/i.test(name) && !/^preview\./i.test(name) && !out.includes(name)) out.push(name)
  }
  for (const name of ['scene.json', 'gifscene.json', 'scenes/scene.json', 'scenes/gifscene.json']) {
    if (!out.includes(name)) out.push(name)
  }
  return out
}

/**
 * scene.json 对象的 `animationlayers` → 渲染侧动画层列表（puppet clip 混合，见 render/mdl-skin.js）。
 * 解析路径与编辑器热改（EditorControls.setAnimationLayers）共用这一份映射。
 */
export function parseAnimationLayers(list) {
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && typeof a.animation === 'number')
    .map((a) => ({
      animation: a.animation,
      // [we-scene patch] 层名：脚本经 thisLayer.getAnimationLayer(name)
      // 控制特定 clip（3396722575 的「错帧」机制：init 停掉错位层，收到
      // 帧事件后 play）。visible 是 {script} 时 parseBool 吃默认 true，
      // 脚本装配后逐帧决定（见 scene-mount animLayerScriptRuns）。
      name: typeof a.name === 'string' ? a.name : '',
      visibleScript: a.visible && typeof a.visible === 'object' && typeof a.visible.script === 'string' && a.visible.script
        ? { script: a.visible.script, scriptproperties: a.visible.scriptproperties || null, value: a.visible.value }
        : null,
      visible: parseBool(a.visible, true),
      additive: parseBool(a.additive, false),
      blend: parseNum(a.blend, 1),
      rate: parseNum(a.rate, 1),
      // [we-scene patch 2026-09-28] **blend / rate 的脚本与关键帧动画形态**。
      //
      // WE 的 animationlayers[] 三个字段（visible/blend/rate）都可以是
      // `{script}` 或 `{animation}`。此前只做了 visible，blend/rate 只取初始字面量 ——
      // 后果最严重的是 3281559867：Kirby「绊倒」时 `kirbystate = 2`，
      // 而**把它复位回 0 的 `end` 事件处理写在 Trip 层的 blend 脚本里**
      //（`export function animationEvent`），脚本没被编译 ⇒ 事件没人接 ⇒
      // 绊倒后状态永远回不去 ⇒ 角色定在原地不动（分数也停住）。
      // 同库 23 处 blend 脚本 / 20 处 blend 动画（另 3306942838 也用）/
      // 455 处 rate 脚本（5 张，调 clip 播放速度）。
      blendScript: a.blend && typeof a.blend === 'object' && typeof a.blend.script === 'string' && a.blend.script
        ? { script: a.blend.script, scriptproperties: a.blend.scriptproperties || null, value: a.blend.value }
        : null,
      blendAnimation: a.blend && typeof a.blend === 'object' && a.blend.animation && a.blend.animation.options
        ? { animation: a.blend.animation, value: a.blend.value }
        : null,
      rateScript: a.rate && typeof a.rate === 'object' && typeof a.rate.script === 'string' && a.rate.script
        ? { script: a.rate.script, scriptproperties: a.rate.scriptproperties || null, value: a.rate.value }
        : null,
      // 运行态：play()/pause()/stop()/setFrame() 控制（脚本），默认播放；不参与序列化。
      playing: true,
      paused: false,
      // [we-scene patch 2026-09-28] **每层自己的播放时钟**。
      //
      // null = 绝对时钟（历史行为）：采样时间 = 场景时间 × rate，装载即推进，
      // 与改动前逐位一致 —— 全库绝大多数 puppet 走这条。
      // 一旦脚本用 play()/pause()/setFrame() 接管（WE 的
      // `thisLayer.getAnimationLayer("Attack").getAnimation("go").play()`），
      // 改用本层自己的帧号推进：
      //   frame  = clip 自己的帧号（rate 只影响推进速度；与 WE setFrame 同口径）
      //   anchor = 上次采样的场景时间（-1 = 下一帧采样时重新锚定，不重置帧号）
      //   null 帧号 = 脚本只 pause 没 play：首次采样时按绝对时钟取当前帧接手，
      //              姿势不跳变
      // 为什么必须做：`single` clip 的采样在绝对时钟下会被 clamp 到**末帧**，
      // 于是 `play()`（作者语义 = 从头播这段入场/攻击动画）表现为「立刻停在收势」，
      // 3281559867 的跑动/撞击/攻击/受击全部退化成定格 → 「动画完全不对」。
      clock: null,
      play() {
        this.playing = true
        this.paused = false
        const c = this.clock || (this.clock = { frame: 0, anchor: -1 })
        c.frame = 0
        c.anchor = -1
      },
      pause() {
        this.paused = true
        if (!this.clock) this.clock = { frame: null, anchor: -1 }
      },
      stop() { this.playing = false; this.paused = false; this.clock = null },
      setFrame(f) {
        const c = this.clock || (this.clock = { frame: 0, anchor: -1 })
        c.frame = Math.max(0, Number(f) || 0)
        c.anchor = -1
      },
      isPlaying() { return this.playing !== false && this.paused !== true },
      // IAnimationLayer.getAnimation(name)：WE 里「动画层 → 该层内命名的动画」。
      // 本仓一条 animationlayer 就是一个 clip，子动画名（go/appear/fade…）即它本身，
      // 所以返回同一控制器：play/pause/stop/setFrame/isPlaying 语义完全一致
      // （3281559867 全库唯一用到，82 处调用）。
      getAnimation() { return this },
    }))
}

export function parseScene(sceneJson, project) {
  const gp = (project && project.general && project.general.properties) || {}
  // 预设包（general.properties 为空、project.preset 有值）用 preset 当属性表；
  // 两者都在时以 general.properties 为准，preset 只补缺（后者是用户改动过的值）。
  const presetProps = presetToProperties(project && project.preset)
  const properties = Object.keys(gp).length
    ? { ...presetProps, ...gp }
    : presetProps
  const objects = sceneJson.objects || []
  // [we-scene patch] 先把所有 {user, value} 包装解成生效值（详见文件头注释），
  // 之后的字段读取一律拿到已解引用的值。
  resolveUserProps(objects, properties, 0)
  resolveUserProps(sceneJson.general || {}, properties, 0)

  // ---- 父子层级：子对象坐标是相对父级的局部坐标，需合并到世界坐标 ----
  // WE 语义：子 origin 相对父原点；父旋转/缩放作用于子。父级无动画时静态合并等价。
  // 带 `attachment` 的挂件还要再加上父 puppet 绑定姿势的附着点（MDL 装好后
  // 由 applyAttachmentBindOrigins 补，并传给该层子孙；这里仍然只做父 origin + local）。
  const byId = new Map()
  for (const o of objects) {
    if (o.id !== undefined) byId.set(o.id, o)
  }
  const local = objects.map((o) => ({
    id: o.id,
    parent: o.parent,
    origin: parseVec3(o.origin || '0 0 0'),
    scale: parseVec3(o.scale || '1 1 1'),
    angles: parseVec3(o.angles || '0 0 0'),
  }))
  // [we-scene patch] 局部变换必须原样留一份。脚本 / 关键帧动画绑在 origin/scale/angles
  // 上时，作者写的是**父级相对坐标**（3786330502 的 12 个气泡 scriptProperties.A
  // 就是 local y，气泡1 的 −433 作为世界 Y 根本不成立）。合并后只剩 world，
  // 逐帧把 world 喂进 update(value) 再把返回的 local 写回，图层会当场跳位；
  // 父组自己动时子层也无从跟随。运行时由 recomposeWorld 拿这份 local 重新合成。
  const localSnapshot = local.map((c) => ({
    origin: c.origin.slice(),
    scale: c.scale.slice(),
    angles: c.angles.slice(),
  }))
  // 自底向上迭代合并（层级深时循环至收敛）
  for (let pass = 0; pass < 8; pass++) {
    let changed = false
    for (const c of local) {
      if (c.parent === undefined || c.parent === null) continue
      const p = byId.get(c.parent)
      if (!p) continue
      const pIdx = local.findIndex((x) => x.id === c.parent)
      if (pIdx < 0) continue
      const pc = local[pIdx]
      if (pc.parent !== undefined && pc.parent !== null) continue // 父级还未合并完成，下一轮
      // [we-scene patch 2026-09-20] **父 scale 一律传播**（WE 场景图语义）。
      // 这里曾经有一条「渲染惰性纯容器（无 image/model/particle/text 且无 size）
      // 且 scale 运行时绑定时不传 scale 给子层」的守卫，依据是 3791354118 /
      // 3264246690 的工坊缩略图。该结论已被引擎原版渲染器推翻：
      //   `Mirage SceneWallpaper --resolution 1280x720` 出帧实测，3264246690 的
      //   人物剪影（阈值 r,g,b<50）宽 756px、暗像素 107953；关掉该守卫后本渲染器
      //   同为 756px（比值 1.45 ≈ 组 scale 1.43）——WE **确实**把无名组的 1.43
      //   乘进子层（0.54881×1.43=0.7848）。缩略图当时应是按 newproperty6=1.0 出图。
      // 同一守卫也让 3448845950 的媒体卡片少了 0.6（作者把整卡片的位移/尺寸都
      // 挂在无名组 189 上），卡片因此偏右 13% 且放大 1.67 倍（用户报「组件没居中」）。
      // 判据：verify-props【父 scale 一律传播】用真实整包（3264246690 / 3448845950）
      // 断言子层 world = 自身 local × 父 scale；recompose==parse 锁两条路径同构。
      const w = composeChildTransform(pc, c, true)
      c.origin = w.origin
      c.scale = w.scale
      c.angles = w.angles
      c.parent = null // 标记已合并
      changed = true
    }
    if (!changed) break
  }

  // [we-scene patch] 可见性沿父链继承：父级隐藏时其所有后代都不渲染。
  // WE 里 visible 常绑用户属性（如 language / clocklocation）来切换整组图层，
  // 只看自身 visible 会把 5 套隐藏的语言变体一起画出来——其中的半透明水面层
  // （ripple1440p）被反复叠加上百次，把画面糊成一片灰，看起来就像蒙了层蒙版。
  const visibleSelf = objects.map((o) => parseBool(o.visible, true))
  const idxById = new Map()
  objects.forEach((o, i) => {
    if (o.id !== undefined) idxById.set(o.id, i)
  })
  // 容器层的子层数（渲染器据此决定是否把「空容器 + 图层效果」当画布渲染：
  // WE 音频可视化的标准做法就是空 composelayer 挂示波器/音频条效果）
  const childCounts = new Map()
  const childIdsById = new Map()
  for (const o of objects) {
    if (o.parent !== undefined && o.parent !== null) {
      childCounts.set(o.parent, (childCounts.get(o.parent) || 0) + 1)
      const id = o.id !== undefined ? o.id : null
      if (id !== null) {
        const list = childIdsById.get(o.parent)
        if (list) list.push(id)
        else childIdsById.set(o.parent, [id])
      }
    }
  }
  const effVisible = objects.map(() => true)
  // [we-scene patch] 「祖先可见性」= 只沿父链、**不看自身**的可见性。命中判定用它的
  // 原因见 render/hittest.js 文件头（隐形 Solid 点击区 + 两个参考实现都不看自身）；
  // 这里与 effVisible 同一次上溯算出来，避免两处各走一遍父链走出去两种结果。
  const ancVisible = objects.map(() => true)
  for (let i = 0; i < objects.length; i++) {
    let vis = visibleSelf[i]
    let ancVis = true
    let p = objects[i].parent
    // 沿父链上溯，任一祖先隐藏则本层隐藏；深度设上限以防数据里存在环
    for (let guard = 0; (vis || ancVis) && p !== undefined && p !== null && guard < 64; guard++) {
      const pi = idxById.get(p)
      if (pi === undefined) break
      if (!visibleSelf[pi]) {
        vis = false
        ancVis = false
      }
      p = objects[pi].parent
    }
    effVisible[i] = vis
    ancVisible[i] = ancVis
  }

  const layers = objects.map((o, i) => {
    const world = local[i]
    // [we-scene patch] G4：本轮显式忽略的对象字段在此处提示一次（见 noteUnsupportedObjectFields）
    noteUnsupportedObjectFields(o)
    // projectlayer / fullscreenlayer 覆盖整个正交投影。作者常留编辑器预览框
    // （973101892：1248×702 @ origin 0）或 size 缺省 [0,0]；按作者矩形画
    // 只动左上角一小块，看起来还是「整张星云不会动」。
    const isPost =
      typeof o.image === 'string' &&
      (o.image.indexOf('models/util/projectlayer') === 0 || o.image.indexOf('models/util/fullscreenlayer') === 0)
    let layerSize = parseVec2(o.size || '0 0')
    let layerOrigin = world.origin
    if (isPost) {
      const ortho = (sceneJson.general || {}).orthogonalprojection
      const gw = ortho && Number(ortho.width)
      const gh = ortho && Number(ortho.height)
      if (gw > 0 && gh > 0) {
        layerSize = [gw, gh]
        layerOrigin = [gw / 2, gh / 2, world.origin[2] || 0]
      }
    }
    return {
      id: o.id !== undefined ? o.id : i,
      name: o.name || '',
      visible: effVisible[i],
      // 自身可见性（未沿父链折叠）。热更用户属性时据此重算继承，避免把脚本改过的
      // 子层 visible 和「父组开关」揉成一份后无法局部刷新。
      visibleSelf: visibleSelf[i],
      // 命中判定门槛（祖先可见性，自身 visible 不参与）：渲染照旧用 visible，
      // 两者只在这里分叉 —— 见 render/hittest.js 的「隐形 Solid 点击区」一节。
      ancestorsVisible: ancVisible[i],
      // 指向 scene.json 原对象（resolveUserProps 就地解 {user,value}）。
      // 自定义配置热更时只重解这棵树并回写绑定字段，不必整包重挂。
      srcObject: o,
      image: typeof o.image === 'string' ? o.image : null,
      // [we-scene patch] 真 3D 对象直接挂 `.mdl`（不经 models/*.json 的 puppet 字段）。
      // 全库目前只有 3509243656 的恒星/天空盒/地球。丢掉的话装配循环看不到模型。
      model: typeof o.model === 'string' ? o.model : null,
      isSkybox: typeof o.name === 'string' && o.name.indexOf('天空盒') >= 0,
      // [we-scene patch] 相机实体（scene.json 里带 "camera":"default" 的对象）：
      // 引擎在透视场景把运行时相机 attach 到它的世界节点（SceneObjectParsers.cpp
      // ParseCameraObj），顶层 scene.camera 只是编辑器视口快照、运行时不用。
      // 此前 buildCamera 只吃 scene.camera：3662790108 的视口位在场景侧下方，
      // 相机实体 origin（0 0 0.454）才是作者设计位，整屏看向空地 = 黑屏。
      isCamera: typeof o.camera === 'string' && o.camera !== '',
      cameraFov: parseNum(o.fov && typeof o.fov === 'object' ? o.fov.value : o.fov, 0),
      particle:
        (typeof o.particlesrc === 'string' && o.particlesrc ? o.particlesrc : null) ||
        (typeof o.particle === 'string' && o.particle ? o.particle : null),
      particlesrc: typeof o.particlesrc === 'string' && o.particlesrc ? o.particlesrc : null,
      // [we-scene patch] 粒子参数覆盖 + 声音 + 文字 + 组件
      instanceoverride: o.instanceoverride || null,
      // [we-scene patch] instanceoverride 里带 {animation, value} 的键是关键帧动画
      //（3233141951 龙烟 alpha：single/30fps/900f，帧 608-830 掉到 0.01 再回 1，
      // 快照 0.79 只是存盘瞬间值）。此前被当静态倍率读（opacityMul 恒 0.79），
      // 曲线整体丢失 —— 龙的烟雾不会在 20.3-27.7s 消散再回来。全库 4 处。
      particleOverrideAnimations: (() => {
        const ov = o.instanceoverride
        if (!ov || typeof ov !== 'object') return null
        const out = {}
        for (const [k, v] of Object.entries(ov)) {
          if (v && typeof v === 'object' && v.animation && typeof v.animation === 'object' && v.animation.options) {
            out[k] = { animation: v.animation, value: v.value }
          }
        }
        return Object.keys(out).length ? out : null
      })(),
      // [we-scene patch] instanceoverride 里带 {script} 的键由脚本每帧驱动
      //（音频响应粒子：rate 56 段 / colorn 18 / count 16 / size 8 / alpha 5，
      // 2026-09 全库 104 段 / 29 张）。典型形态 update() 读 registerAudioBuffers
      // 后 `return initialValue * (smooth*delta + min)`，宿主逐帧把返回值喂给
      // ParticleSystem.setOverrideValue（rate/count/size/alpha 是轻量写口，
      // 不重建 pool；colorn 见该写口的颜色处理）。controlpoint1 之类非倍率键
      // 落到 setOverrideValue 的兜底分支（_ov[key]），先原样保留。
      particleOverrideScripts: (() => {
        const ov = o.instanceoverride
        if (!ov || typeof ov !== 'object') return null
        const out = {}
        for (const [k, v] of Object.entries(ov)) {
          if (v && typeof v === 'object' && typeof v.script === 'string' && v.script) {
            out[k] = { script: v.script, scriptproperties: v.scriptproperties || null, value: v.value }
          }
        }
        return Object.keys(out).length ? out : null
      })(),
      sound: Array.isArray(o.sound) ? o.sound.filter((s) => typeof s === 'string') : [],
      soundprops: {
        volume: parseNum(o.volume, 1),
        playbackmode: o.playbackmode || 'single',
        startsilent: parseBool(o.startsilent, false),
        maxtime: parseNum(o.maxtime, 0),
        mintime: parseNum(o.mintime, 0),
        spatialization: parseBool(o.spatialization, false),
        muteineditor: parseBool(o.muteineditor, false),
      },
      text: typeof o.text === 'string' ? o.text : (o.text && typeof o.text === 'object' ? o.text.value : null),
      textScript: o.text && typeof o.text === 'object' ? (o.text.script || null) : null,
      textScriptProps: o.text && typeof o.text === 'object' ? (o.text.scriptproperties || null) : null,
      component: typeof o.component === 'string' ? o.component : null,
      isText: !!(o.text !== undefined && o.text !== null),
      // 文字布局属性（WE 文字对象 = size 尺寸的盒子，文字在盒内按对齐/内边距排版）
      textFont: typeof o.font === 'string' ? o.font : null,
      textPointsize: parseNum(o.pointsize, 24) || 24,
      textColor: parseColor(o.color),
      // anchor 是盒子相对 origin 的锚点（同 image alignment 枚举，外加 "none"）。
      // 本机 563 个文字层：none 237 / 缺省 301 / center 20 —— 缺省按 center 处理
      // （WE 对象缺省对齐就是 center；显式 center 的挂件与时钟层行为一致）。
      // 2780710296 实验过默认改 top：竖直阶梯对了，但会平移其它壁纸文字相对图元的位置，已回滚。
      // [we-scene patch] `none` **不等于** center，也不是写死的「左下角」：none = 没有
      // **固定**锚点，盒按**文字自己的** horizontalalign/verticalalign 贴 origin。
      //  · 3694771168 周几盒（left+bottom）：官方方框外沿 = [origin, origin+size]
      //    （84.6 = 141×0.6，左沿与组原点 3297.54 只差 2.5px、下沿与 2160−1783.18 = 376.8
      //    只差 0.2px）—— 这族与「左下角」不可区分；
      //  · 3509578940 时钟（center+center）：官方墨迹中心 ≈ 脚本 origin ⇒ 写死左下角
      //    会把整盒推 (−hw,−hh)，时钟因此落进剪贴蒙版的实心带里被抹掉。
      // 全库 2194 个 none 文字层里 left+bottom 只有 8 个、center/center 1750 个。
      // 实现（平移系数与对齐参考点同源）见 render/text-layout.js::anchorNonePlacement，
      // 判据见 verify-text【anchor:none 放置】。方向锚点（left/top/…）仍走 scene-mount
      // 的一次性 origin 平移，none 同样平移（系数由文字对齐给）。
      textAnchor: o.anchor === 'none' ? 'none' : typeof o.anchor === 'string' ? o.anchor : 'center',
      textMaxwidth: parseNum(o.maxwidth, 0),
      textMaxrows: parseNum(o.maxrows, 0),
      textLimitwidth: parseBool(o.limitwidth, false),
      textLimitrows: parseBool(o.limitrows, false),
      textLimituseellipsis: parseBool(o.limituseellipsis, false),
      textHAlign: o.horizontalalign || 'center',
      textVAlign: o.verticalalign || 'center',
      textSpacing: o.spacing ? parseVec2(o.spacing) : [0, 0],
      // padding 两种实测形态：标量 32（256 处）与 "32 32" 两分量字符串（307 处，
      // 分量在全部样本中相等，按 uniform 处理）。parseNum 对字符串会落 0，需先取分量。
      // 32 是编辑器默认，常写在比 64px 还小的盒子上；装不下时 layout 侧夹成 0，
      // 这里仍保留原值（2134765860 的 82 是作者按时钟盒算的真 inset）。
      textPadding: (() => {
        const p = o.padding
        if (typeof p === 'number') return p
        const n = String(p ?? '').trim().split(/\s+/).map(Number).filter((x) => Number.isFinite(x))
        return n.length ? n.reduce((a, b) => a + b, 0) / n.length : 0
      })(),
      textOpaquebackground: parseBool(o.opaquebackground, false),
      textBackgroundcolor: parseColor(o.backgroundcolor),
      textBackgroundbrightness: parseNum(o.backgroundbrightness, 1),
      textCastshadow: parseBool(o.castshadow, false),
      castShadow: (o.castshadow === undefined || o.castshadow === null) ? undefined : parseBool(o.castshadow, false),
      isSound: !!(o.sound && o.sound.length),
      isComponent: !!o.component,
      // [we-scene patch] 对象脚本：scale/origin/color/alpha/brightness/angles/visible 字段可绑
      // WE 脚本（音频条 scale 读 registerAudioBuffers 逐帧改写是经典用法，本场景 31 处）。
      // 解析保留脚本原文与静态快照，宿主逐帧求值后写回图层字段（见 main.ts）。
      // **visible 必须在列**：全库 180 个 visible 脚本（跨 40 个壁纸）承载了绝大多数
      // 指针交互 —— 266 个 cursor* 回调里有 115 个（43%）挂在这个字段上，包括全部
      // 3 个骨骼拖拽壁纸（2998757800 / 3790261114 / 3790389413）。
      // 白名单漏掉它时这些脚本**根本不会被 evalObjectScript 加载**，
      // 于是回调实现得再全也一处都不会派发。
      // 语义：value 快照全库 180/180 为 boolean；109 个含 update（逐帧决定显隐）、
      // 71 个纯 cursor 交互（无 update，靠回调改写别的图层）。
      objectScripts: (() => {
        const out = {}
        // [we-scene patch] 白名单扩到散字段（P2-1，2026-09 共 25 段/12 张）：
        // maxwidth/pointsize 是文字布局、volume 是声音层音量、intensity/exponent
        // 是灯光参数（灯光对象见下方 isLight/lightRadius，这两个字段就是它的
        // 逐帧写回槽）。写回槽见 scene-mount 的
        // fieldWriteSlot（maxwidth→textMaxwidth、pointsize→textPointsize、
        // volume→soundprops.volume）。
        for (const f of ['scale', 'origin', 'color', 'alpha', 'brightness', 'angles', 'visible',
          'maxwidth', 'pointsize', 'volume', 'intensity', 'exponent']) {
          const v = o[f]
          if (v && typeof v === 'object' && typeof v.script === 'string' && v.script) {
            out[f] = { script: v.script, scriptproperties: v.scriptproperties || null, value: v.value }
          }
        }
        return Object.keys(out).length ? out : null
      })(),
      // [we-scene patch] 场景**灯光对象**（`light: "point"/"lpoint"/"spot"/"lspot"/
      // "directional"/"ldirectional"）：官方 genericimage* 材质在 `combos.LIGHTING=1`
      // 时吃 4 盏灯的直接光照，而灯对象自身的几何**不参与渲染**（编辑器手柄只在
      // 编辑器里画）。此前本仓完全不认它：灯被当成 `solid:true`、size=[0,0] 的纯色层
      // 装配，既什么都不画，也不给 LIGHTING 材质任何直射光 —— 2890473419 的三个
      // 用户可见光源（「光源1/2/3」颜色·开关·亮度）因此整条链失效（用户报
      // 「光源效果不生效」）。
      //
      // 语义与坑：
      // - `color` 可能绑用户属性，已被 resolveUserProps 就地解成现值；
      // - `intensity`/`exponent` 可能带脚本（本仓对象脚本白名单已含这两项，
      //   逐帧写回 layer.intensity/layer.exponent，见 scene-mount 的
      //   scalarFieldSlot）——带脚本时快照在 `.value` 里，别当普通数字读；
      // - **灯类型串决定它进哪条 uniform 通道**（`lightLane`，2026-09-24 定）：
      //   `l` 前缀的 4 种（lpoint/lspot/ltube/ldirectional）是同一代 V1 灯，
      //   引擎按颜色×强度、半径、exponent 填 `g_L{Point,Spot,Tube,Directional}_*`
      //   并**按 `lightconfig` 限槽**；去掉前缀的 `point`（及未知串）是**另一条
      //   老通道**，填 4 槽的 `g_LightsPosition/g_LightsColorRadius(+/Premultiplied)`。
      //   两条通道的衰减公式也不同（见 renderer.js 的 lightModel 注释），所以这里
      //   必须把原始串留下来 —— 归一化成 'point' 会把 lpoint 的老通道身份丢掉。
      // - `visible` 已被沿父链折叠（effVisible），灯关掉时整槽留零。
      isLight: typeof o.light === 'string' && o.light !== '',
      lightType: (() => {
        const t = String(o.light || '').replace(/^l/, '')
        return t === 'spot' || t === 'directional' ? t : 'point'
      })(),
      lightLane: typeof o.light === 'string' && /^l/.test(o.light) ? 'v1' : 'legacy',
      // 标量字段的「初值」：脚本包装取快照 .value，纯数字/字符串直接解析。
      lightRadius: parseNum(o.radius && typeof o.radius === 'object' ? o.radius.value : o.radius, 1000),
      intensity: parseNum(o.intensity && typeof o.intensity === 'object' ? o.intensity.value : o.intensity, 1),
      // exponent 缺省 2.0，只有 V1 通道的灯用它（衰减指数），老通道不吃这个字段。
      // 该缺省与消费侧一致（见 render/renderer.js:502-505）；原生出处待补，对账口径见
      // docs/re/we-native-lighting-constants.md §3.1（未取到原生证据前不改常量）。
      exponent: parseNum(o.exponent && typeof o.exponent === 'object' ? o.exponent.value : o.exponent, 2),
      // [we-scene patch 2026-10-12] **只解析不渲染（D2）**：官方光照对象的阴影/体积
      // 字段。用户已拍板「只解析不渲染」——本仓不做阴影图集、不做体积光 RT、
      // 不新增任何 uniform/program/draw/pass/RT，这些值**只进解析结果供宿主读取**，
      // 唯一的消费判据是「渲染侧消费者为 0」（见 scripts/verify-props.mjs 的同名节，
      // 每次跑都会重扫真实源码，防止后人顺手接上）。
      //
      // 为什么不直接在解析结果里保留 `srcObject` 就算了：`srcObject` 是**原始**
      // JSON（字符串写 `"5"` 就是字符串、缺省键就是 undefined），宿主想读一个带
      // 官方默认值的标量得自己再判一遍类型。这里把「解析出的默认值与类型」一次性
      // 定死成下面这张表（全部 `number` / `boolean` / `string` 三种类型）：
      //
      //   键                     源字段           类型      官方缺省
      //   castshadow             castshadow       boolean   false
      //   cascadeDistance        cascadedistance0 number    0
      //                          （另有 cascadedistance1/2，语料与 0 同值）
      //   density                density          number    1
      //   volumetricsExponent    volumetricsexponent number 1
      //   castVolumetrics        castvolumetrics  boolean   false
      //   innerCone              innercone        number    0
      //   outerCone              outercone        number    0
      //   cookie                 cookie           string    ''（纹素路径，空串 = 无）
      //   cookieEnabled          usecookie        boolean   false
      //   sourceSize             lightsourcesize  number    0
      //
      // **不是这里解析的**（已有语义，别按「只解析」误判）：
      //   · `exponent` → 上方 `lightExponent`（V1 衰减指数，真消费：renderer 的
      //     lightExponentOf → u_LightExponent）；
      //   · `parent` → 下方 `parentId`（层级链接，已消费）；
      //   · `visible`/`solid`/`parallaxDepth` → 各自的解析字段，已消费（不是灯光参数）。
      lightParams: (typeof o.light === 'string' && o.light !== '') ? (() => {
        // 纯数值/纯布尔一律照读；缺省键（undefined/null）落官方缺省。**只在灯对象上
        // 装配**（非灯对象这里是 null）—— 非灯对象上的 `castshadow` 是文字层投影开关，
        // 另有 `textCastshadow`（上方 :519 附近）在管，绝不能在这里给它补默认值。
        const bool = (v, dflt) => (v === undefined || v === null ? dflt : parseBool(v, dflt))
        const num = (v, dflt) => (v === undefined || v === null ? dflt : readLightNum(v, dflt))
        const str = (v) => {
          const raw = v !== null && typeof v === 'object' ? v.value : v
          return typeof raw === 'string' ? raw : ''
        }
        return {
          castshadow: bool(o.castshadow, false),
          cascadeDistance: num(o.cascadedistance0, 0),
          cascadeDistance1: num(o.cascadedistance1, 0),
          cascadeDistance2: num(o.cascadedistance2, 0),
          density: num(o.density, 1),
          volumetricsExponent: num(o.volumetricsexponent, 1),
          castVolumetrics: bool(o.castvolumetrics, false),
          innerCone: num(o.innercone, 0),
          outerCone: num(o.outercone, 0),
          cookie: str(o.cookie),
          cookieEnabled: bool(o.usecookie, false),
          sourceSize: num(o.lightsourcesize, 0),
        }
      })() : null,
      // [we-scene patch] 字段关键帧动画（`animation: {c0:[...], options:{...}}`）。
      // 与 objectScripts 同理：不在这里留下来，渲染侧就只能读那份静态 `value` 快照。
      // 全库 126 处 / 25 张壁纸，三大挂载点是 effect 常量 `multiply`(32)、
      // 对象 `alpha`(32)、对象 `origin`(27)。求值见 render/animation.js。
      // 这里连 `value` 一起存：`relative:true`（34 处，仅 origin/angles/scale）
      // 的动画值是**相对基准的增量**，求值时要叠加回去。
      objectAnimations: (() => {
        const out = {}
        for (const f of ['scale', 'origin', 'color', 'alpha', 'brightness', 'angles', 'visible', 'volume', 'maxwidth', 'zoom', 'pointsize']) {
          const v = o[f]
          if (v && typeof v === 'object' && v.animation && typeof v.animation === 'object' && v.animation.options) {
            out[f] = { animation: v.animation, value: v.value }
          }
        }
        return Object.keys(out).length ? out : null
      })(),
      animationLayers: parseAnimationLayers(o.animationlayers),
      // WE 的 solid 层：无 image/particle，或 image 指向内置 models/util/*（纯色层，无纹理）
      // [we-scene patch] **composelayer 必须排除在外。** 它不是纯色层而是一块
      // 「效果画布」—— 层内容本该是**空白（全 0）**，让效果链自己往上画。
      // 而 solid 在渲染器里意味着「层内容 = whiteTex」（不透明纯白）。
      // 编辑器给 17 个 composelayer 也写了 `solid: true`（作者从 solidlayer 改过来
      // 时留下的残留），其中 12 个是「空容器 + 效果」，全部会被喂进一张纯白底：
      //   2872267921「音频」的 test_shader 写 ApplyBlending(31, albedo.rgb, color, 1.0)
      //   = albedo + color，albedo 是纯白 ⇒ 输出恒为 1，整块 2000×2000 quad 全白，
      //   且 alpha 直通 albedo.a = 1 ⇒ 不透明地盖住整个画面。
      // [we-scene patch] **solidlayer 不看 `solid` 旗标。** 编辑器给 image=
      // `models/util/solidlayer.json` 时经常不写 `solid: true`（全库约 300 层 /
      // 仅约 40 层带旗标）。渲染器无贴图且 solid=false 会喂 transparentTex，
      // 2983846453 的「底部」白天蓝底 alpha=1 也变成全黑。旗标缺失 ≠ 不是纯色层。
      solid: (() => {
        if ((typeof o.particle === 'string' && o.particle) || (typeof o.particlesrc === 'string' && o.particlesrc)) return false
        const img = typeof o.image === 'string' ? o.image : ''
        if (img.indexOf('models/util/composelayer') === 0) return false
        if (img.indexOf('models/util/solidlayer') === 0) return true
        if (!o.solid) return false
        return !img || img.indexOf('models/util/') === 0
      })(),
      // composelayer 是分组容器（子层已合并为世界坐标），容器自身不渲染。
      // hasChildren 供渲染器区分「真分组」与「空容器 + 效果画布」（后者要渲染，
      // 见 renderScene）。带子层的容器若挂了效果，渲染器会把子层先画进组 FBO
      // 再对整组跑效果链（组渲染目标，见 renderContainerGroup）。
      isContainer: typeof o.image === 'string' && o.image.indexOf('models/util/composelayer') === 0,
      hasChildren: (childCounts.get(o.id !== undefined ? o.id : i) || 0) > 0,
      // [we-scene patch] 直接子层 id 列表。组渲染目标需要按容器把子层聚起来：
      // 3264246690 的三条 DANGER 胶带是「容器挂 scroll + 子层出图」的结构，
      // 只看 hasChildren 跳过容器，scroll/tint 就整组失效（胶带静止不动）。
      childIds: (childIdsById.get(o.id !== undefined ? o.id : i) || null),
      parentId: o.parent !== undefined && o.parent !== null ? o.parent : null,
      // [we-scene patch] puppet 附着点名。WE 语义：`attachment: "头"` + `parent: <puppet id>`
      // = 该层 origin 相对 MDAT 附着点，并跟随那根骨（见 mdl-skin.js applyAttachmentBindOrigins）。
      // 附着点局部 z 旋转同样要进 world angles（3810943704 眼睛）。
      // 名字必须原样留下：全库有 "左头发1"/"左头发2" 这种只差末位数字的，前缀匹配会挂错骨。
      // 解析阶段还没有 MDL，这里只保留字段；绑定姿势偏移在 puppet 装好之后再加。
      attachment: typeof o.attachment === 'string' && o.attachment !== '' ? o.attachment : null,
      // [we-scene patch] `config.passthrough` —— WE 声明「本层的效果链输入 = 它**背后
      // 已渲染的画面**」，而不是一块空白画布。全库 120 处，**全部**是容器，
      // 其中 119 个是「空容器 + 效果」。
      // 不实现时空容器基底是 scene=(0,0,0,0)，而工坊音频可视化普遍写
      //   finalColor = ApplyBlending(MODE, lerp(barColor, scene.rgb, scene.a), barColor, bar*op)
      // scene.a=0 让那个 lerp 原样返回 barColor，两个混合参数相同 ⇒ **rgb 与 bar 无关**，
      // 形状只能落在 alpha 上。TRANSPARENCY=REPLACE 的还有 alpha 兜底，
      // 而 PRESERVE（alpha = scene.a = 0）连 alpha 都没有 —— 整块 quad 变成恒定纯色。
      // 3789131791 的「Green」就是这样糊出一块 1920×1080 的青色矩形（Bar Color
      // 恰是 0.31/0.94/0.94）。给它真实背景后 scene.a=1，bar=0 处输出精确等于原背景。
      passthrough: !!(o.config && o.config.passthrough === true),
      // [we-scene patch] projectlayer / fullscreenlayer 是 WE 的**全屏后期处理层**：
      // 层内容 = 当前已渲染的画面（copybackground），套效果后再合成回画布。
      // 回读已由 drawBackdropToFBO 实现；再整层跳过会让 973101892 的
      // waterripple/pulse/godrays 完全不跑，星云是静图。空画布 + compositecolor
      // 铺白（3113287126）是「当普通空层画」的后果，不是该继续跳过的理由。
      isPostProcess: isPost,
      origin: layerOrigin,
      scale: world.scale,
      angles: world.angles,
      // [we-scene patch] 父级相对变换（WE 场景图的真实语义）。origin/scale/angles
      // 上的脚本与关键帧动画一律在这层空间收发，再由 recomposeWorld 合成回上面的
      // world 三件套。渲染 / hittest / getTransformMatrix 仍只读 world，不受影响。
      // isPostProcess 层的 world 被强制成整幅画布，local 对它无意义（recompose 跳过）。
      localOrigin: localSnapshot[i].origin,
      localScale: localSnapshot[i].scale,
      localAngles: localSnapshot[i].angles,
      // [we-scene patch] 原始 local origin 快照（脚本 thisLayer.originalOrigin，
      // 7 处拖拽「恢复初始位置」：resetPosition 把拖走的 origin 复位）。
      // 必须是独立数组，不能与 localOrigin 同引用（否则拖拽写 localOrigin
      // 会连带改掉「初始值」，复位永远回到当前点）。
      originalOrigin: localSnapshot[i].origin.slice(),
      // 「渲染惰性纯容器」：父 scale 是否传给子层由父级这个标志决定，
      // 判据与 parse 合并阶段逐字相同（见 isRenderInert）。
      renderInert: isRenderInert(o),
      // 父 scale 绑了脚本/用户属性（运行时可变）。与 renderInert 一起决定传播闸门。
      scaleRuntimeBound: !!(
        o.scale !== null &&
        typeof o.scale === 'object' &&
        (typeof o.scale.script === 'string' || o.scale.user !== undefined)
      ),
      size: layerSize,
      alignment: o.alignment || 'center',
      color: parseColor(o.color),
      alpha: parseNum(o.alpha, 1),
      brightness: parseNum(o.brightness, 1),
      copybackground: !!o.copybackground,
      // 「作者显式关掉复制背景」与「scene.json 里根本没这个键」必须区分：
      // 空 composelayer + 效果链默认要回读身后画面（3798926489 的 crt/vhs/vignette
      // 就没写这个键），而作者显式写 copybackground:false 时层内容必须是自己的空画布
      // （3351179520 的 393/103：回读会把背景副本经 perspective 重映射成斜置大面板）。
      copybackgroundExplicit: o.copybackground !== undefined && o.copybackground !== null,
      colorBlendMode: o.colorBlendMode || 0,
      // 静态 perspective 旗标（全库 22 层 / 16 张，多为时钟/人物；3794216052 的
      // Audio/帧率显示带非零静态 X/Y 角 = 作者要固定 3D 倾斜）。脚本侧
      // thisLayer.perspective=true 是另一条写入路径（对象层代理 setter）。
      // 零角度的层在 z=0 上与正交逐像素重合，透传不改变它们的画面。
      perspective: o.perspective === true ? true : undefined,
      // 视差深度（vec2：x/y 方向分量；近景正值位移大、远景负值反向）
      parallaxDepth: o.parallaxDepth !== undefined ? parseVec2(o.parallaxDepth) : null,
      // [we-scene patch] 视差是**组级**属性：WE/引擎把「本节点 + 它下面的整棵子树」
      // 当成一个整体平移，锚点是**本节点自己的世界位置**，深度也是**本节点自己声明的
      // 值**（子层自己写 parallaxDepth 不参与，除非父链上有节点写了
      // `disablepropagation: true` 截断）。Mirage 原式见 math.js mirageParallaxOffset。
      // 这两个字段就是给那条路径用的：parallaxDepthOwn = 本层**自己写的**深度，
      // disablePropagation = 是否把视差拦在自己这一层、不向子层传播。
      parallaxDepthOwn: o.parallaxDepth !== undefined ? parseVec2(o.parallaxDepth) : null,
      disablePropagation: o.disablepropagation === true,
      lockTransforms: o.locktransforms === true,
      _lockedParentBasis: (() => {
        if (o.locktransforms !== true || o.parent === undefined || o.parent === null) return null
        const pIdx = idxById.get(o.parent)
        const pl = pIdx !== undefined ? local[pIdx] : null
        return pl ? { origin: pl.origin.slice(), scale: pl.scale.slice(), angles: pl.angles.slice() } : null
      })(),
      effects: (o.effects || []).map((e) => ({
        file: e.file || '',
        // [we-scene patch] 效果名要留着：对象脚本按名字取效果开关外观
        // （thisScene.getLayer('腿1').getEffect('白丝').visible = false，
        //  见 text.js 的 makeEffectHandle）。丢掉 name 就只能按索引取，
        //  而语料里 9 处调用有 8 处按名字。
        name: typeof e.name === 'string' ? e.name : '',
        visible: parseBool(e.visible, true),
        // [we-scene patch] 效果开关上的脚本要留原文。`parseBool` 只取 `.value`
        // 快照，`script` 字段被丢掉 —— 全库 46 处 `effect.visible` 脚本（媒体回调
        // 的第二大挂载点）因此**根本不会被加载**，回调实现得再全也一处不派发。
        // 这与 objectScripts 白名单曾漏掉 `visible` 是同一类错误（见上方注释）。
        visibleScript: e.visible && typeof e.visible === 'object' && typeof e.visible.script === 'string' && e.visible.script
          ? { script: e.visible.script, scriptproperties: e.visible.scriptproperties || null, value: !!e.visible.value }
          : null,
        passes: (e.passes || []).map((p) => {
          // [we-scene patch] pass 级 usertextures 合并（全库 122 处 / 33 张，清一色
          // $mediaThumbnail / $mediaPreviousThumbnail）：作者把封面绑在效果贴图槽时，
          // scene.json 的 textures 槽留的是默认占位图（workshop/.../500x500），真正的
          // 绑定在 usertextures[i].name。不合并封面永远停在占位灰块（3785267658 的
          // Vinyl Cover / Albuim Art、3786330502 的播放器封面）。
          const base = p.textures || [];
          const ut = p.usertextures;
          let textures = base;
          // [we-scene patch 2388299037] 被保留名覆盖掉的**原槽贴图**另存一份：
          // 封面显示优先级 = 外部真实封面 > 模拟/测试封面 > 壁纸内置封面。
          // 前两级都不可用（媒体被禁用 / 没有测试源）时，回落到作者内置的这张
          // （本壁纸是 workshop/2978738836/500x500 灰色占位）。只存不删，渲染端
          // 在保留名解析不到内容时才用它。
          let textureFallbacks = null;
          // [we-scene patch 3243449890] 被 `usertextures` 顶掉的槽名单独记一份：
          // 属性名（`custombackground` / `newproperty58`）与真贴图名在合并后的
          // `textures` 里**看不出区别**，装配期热更链路要靠这份表才知道「哪些槽是
          // 用户图片槽、改了值要重新加载贴图」（见 scene-mount 的 propTexSlots）。
          let userTextureNames = null;
          if (Array.isArray(ut)) {
            for (let i = 0; i < ut.length; i++) {
              const u = ut[i];
              const name = u && typeof u === 'object' && typeof u.name === 'string' ? u.name
                : typeof u === 'string' ? u : null;
              if (!name) continue;
              if (textures === base) textures = base.slice();
              if (base[i] !== undefined && base[i] !== null && base[i] !== name) {
                if (!textureFallbacks) textureFallbacks = []
                textureFallbacks[i] = base[i]
              }
              if (!userTextureNames) userTextureNames = []
              userTextureNames[i] = name
              textures[i] = name;
            }
          }
          return {
            combos: p.combos || {},
            constantshadervalues: p.constantshadervalues || {},
            textures,
            textureFallbacks,
            userTextureNames,
          };
        }),
      })),
    }
  })
  const general = sceneJson.general || {}
  // general 字段上的脚本（全库 3 处）：zoom / bloomstrength / cameraparallax。
  // 不在这里留下来，宿主就加载不到 —— 3151551777 的火车震动、3790527023
  // 的场景切换、2134765860 的 bloom 跟音频都绑在这上面，不是图层字段。
  const generalScripts = (() => {
    const out = {}
    for (const [k, v] of Object.entries(general)) {
      if (v && typeof v === 'object' && typeof v.script === 'string' && v.script) {
        out[k] = { script: v.script, scriptproperties: v.scriptproperties || null, value: v.value }
      }
    }
    return Object.keys(out).length ? out : null
  })()
  // general 字段上的关键帧（全库 2 处）：2887099508 zoom 3→1 开场拉远、
  // 3793152178 bloomstrength 循环。只抽 script 的话 zoom 永远停在快照 3，
  // 6080×3420 场景只看见中间 1/3，看起来像「只显示左上角一块」。
  const generalAnimations = (() => {
    const out = {}
    for (const [k, v] of Object.entries(general)) {
      if (v && typeof v === 'object' && v.animation && typeof v.animation === 'object' && v.animation.options) {
        out[k] = { animation: v.animation, value: v.value }
      }
    }
    return Object.keys(out).length ? out : null
  })()
  // [we-scene patch 2026-10-12] `general.lightconfig` 的**阴影/体积子开关**：只解析
  // 不渲染（D2，同层上的 `lightParams`）。语料里 12 个场景有 lightconfig，子开关
  // `pointshadow`/`directionalshadow`/`spotcookie` 各自出现（本机 358 场景语料实测）。
  //
  // 与 `general` 的关系：`general` 仍是**原始对象**（sceneJson.general 直传，下游
  // `renderer.js` / `scene-mount.ts` 直接读 `general.ambientcolor` 等原始键，语义一律
  // 不变）；这里是同一份的**归一化影子**，暴露为 `scene.lightconfig`，好让宿主不必
  // 自己判类型、也不必把原始 general 换掉。
  //
  // 值是**槽位数**（0/1/2）而不是布尔：见 renderer.js 顶部的通道注释 ——「引擎把
  // color×intensity 填 g_LPoint_Color[i].rgb、radius 填同一个 .w、exponent 填
  // g_LPoint_Origin[i].w，并**只按 lightconfig 给的槽位数装箱**」（本仓装配上限
  // 恒为 MAX_SCENE_LIGHTS=4，不读这个数）。缺省 1/1/0 与既有实现一致：
  //   · pointshadow       ← lightconfig.pointshadow，缺省 1
  //   · directionalshadow ← lightconfig.directionalshadow，缺省 1
  //   · spotcookie        ← lightconfig.spotcookie，缺省 0
  const lightconfig = (() => {
    const raw = general.lightconfig && typeof general.lightconfig === 'object' ? general.lightconfig : {}
    const intAt = (k, dflt) => {
      const n = Number(raw[k] !== undefined && raw[k] !== null ? raw[k] : dflt)
      return Number.isFinite(n) ? n : dflt
    }
    return {
      pointshadow: intAt('pointshadow', 1),
      directionalshadow: intAt('directionalshadow', 1),
      spotcookie: intAt('spotcookie', 0),
    }
  })()

  // 空组（无 image/particle/model）上的 parallaxDepth 不会自己画出来。
  // 子层没写视差时要继承，否则分组节点的深度等于没写：3233141951 的 576
  // 只挂了 origin + parallax 1.4，面具01（肩饰）/挂饰自己没有 parallaxDepth，
  // 人物头 1.3、发饰 1.4 会动，肩饰钉在世界坐标上，看起来像没绑在身上。
  // 作者 origin 就在胸口，不要拿 cropoffset 去「对齐头」。
  {
    const byId = new Map()
    for (const L of layers) if (L.id !== undefined) byId.set(L.id, L)
    for (let pass = 0; pass < 8; pass++) {
      let changed = false
      for (const L of layers) {
        if (L.parallaxDepth || L.parentId == null) continue
        const p = byId.get(L.parentId)
        if (!p || !p.parallaxDepth) continue
        if (p.image || p.particle || p.model) continue
        L.parallaxDepth = p.parallaxDepth.slice()
        changed = true
      }
      if (!changed) break
    }
  }

  // [we-scene patch] 视差锚点（mirage 路径专用，2026-09-19 用 Mirage 自渲染帧定案）。
  // WE 的视差是「节点级」的：从本层沿父链向上走，凡是没写 `disablepropagation: true`
  // 的祖先都会被**整体接管**——偏移用**最上层那个祖先的世界位置**算，深度也用
  // **那个祖先自己声明的**深度（子层自己写的被忽略）。语义就是「组视差带着整棵子树
  // 刚性平移」，所以同一组里的挂饰/面具必须挪一样多。
  // 3233141951 上一版没做这件事：它给每个子层用**自己的** origin 算静态项，于是
  // 面具01/挂饰1/挂饰2（父层是空组 576，视差 1.4）各自被挪了不同距离 —— 与 Mirage
  // 自渲染帧逐像素比对时该区域平均 |Δ亮度| 42.2（错）vs 25.6（按本规则）。
  // 锚点只存世界坐标两个数（不存对象引用，避免层对象出现环、JSON 化爆掉），
  // 上层节点自己动时由 recomposeWorld 刷新。
  {
    const byId = new Map()
    for (const L of layers) if (L.id !== undefined) byId.set(L.id, L)
    for (const L of layers) {
      let node = L
      for (let p = L.parentId != null ? byId.get(L.parentId) : null; p; p = p.parentId != null ? byId.get(p.parentId) : null) {
        if (p.disablePropagation === true) break
        node = p
      }
      L.parallaxNodeId = node === L ? null : node.id
      L.parallaxAnchor = [node.origin ? node.origin[0] : 0, node.origin ? node.origin[1] : 0]
      const d = node.parallaxDepthOwn
      L.parallaxDepthProp = d ? d.slice() : [0, 0]
    }
  }

  // 运行时相机实体（透视场景用）。
  // 存它的世界位姿与 fov —— buildCamera 据此构视图，而不是顶层编辑器视口快照。
  //
  // [we-scene patch 2026-09-28] **取当前可见的那一台**，不能取第一个。
  // 3281559867（Kirby Gourmet Race）有 11 台相机实体，作者在每台上写
  // `visible: {user:{name:"camerastyle", condition:"N"}}`，默认 camerastyle="4"
  // 只让「Cam Static Middle」可见。取第一个 = 用作者没选的机位（Cam Food：
  // eye y=11 / z=39.3 / fov 30，而设计位是 y=3.39 / z=29.3 / fov 50）——
  // 取景整个错位：地面/舞台/看台全在画面外，只剩零散模型浮在黑色里。
  // 参考引擎同一处也是「按可见性 attach 到相机节点」（SceneObjectParsers.cpp
  // ParseCameraObj：`if (cam.visible) camera_owner->AttatchNode(node)`，后
  // attach 的覆盖先 attach 的 ⇒ 等价于「最后一个可见相机」）。
  // 这里只做 parse 期的静态选择（用户属性 condition 已求出）；脚本驱动的可见性
  // （Alternating 那对 Alter 相机、切 camerastyle）由 scene-mount 每帧重选，
  // 见 refreshRuntimeCamera。
  const cameraNodes = layers.filter((l) => l.isCamera)
  const cameraNode = cameraNodes.filter((l) => l.visible).pop() || cameraNodes[0]
  const runtimeCamera = cameraNode
    ? {
        eye: cameraNode.origin.slice(),
        angles: cameraNode.angles.slice(),
        fov: cameraNode.cameraFov,
        zoom: parseNum(cameraNode.srcObject && cameraNode.srcObject.zoom, 1),
      }
    : null

  return {
    camera: sceneJson.camera || null,
    runtimeCamera,
    general,
    // [we-scene patch 2026-10-12] lightconfig 的归一化影子（只解析不渲染，见定义处注释）。
    lightconfig,
    generalScripts,
    generalAnimations,
    layers,
    properties,
  }
}

/**
 * 按 visibleSelf + 父链重算每层的有效 visible（以及命中用的 ancestorsVisible）。
 *
 * 脚本写 `thisLayer.visible = true` 时必须先改 visibleSelf，再调本函数：
 * 否则子层仍停在 parse 期「父隐藏 → 子孙 visible=false」的快照上。
 * 3122339805 的 Eyes/Numbers 窗口绑 hide*=false，脚本翻成显示后若只改父层
 * `.visible`，画面上只剩 30px 粉条标题栏，内容/边框全无。
 *
 * 两个字段的差：`visible` = 自身 AND 祖先（渲染用）；`ancestorsVisible` = 只沿父链
 * （命中用，自身隐藏的隐形点击区仍可命中）。窗口类脚本把父层翻成显示/隐藏时，
 * 两者都要跟着刷新，漏掉 ancestorsVisible 会让「关掉的窗口」一直吃指针事件。
 */
export function recomputeLayerVisibility(layers) {
  if (!Array.isArray(layers)) return
  const byId = new Map()
  for (const l of layers) {
    if (l && l.id !== undefined && l.id !== null) byId.set(l.id, l)
  }
  for (const l of layers) {
    if (!l) continue
    if (l.destroyed) {
      l.visible = false
      l.ancestorsVisible = false
      continue
    }
    let vis = l.visibleSelf !== false
    let ancVis = true
    let p = l.parentId
    for (let g = 0; (vis || ancVis) && p != null && g < 64; g++) {
      const parent = byId.get(p)
      if (!parent) break
      if (parent.visibleSelf === false || parent.destroyed) {
        vis = false
        ancVis = false
      }
      p = parent.parentId
    }
    l.visible = vis
    l.ancestorsVisible = ancVis
  }
}

// [we-scene patch] 编辑器「实例化」的纯色层：模型 JSON 自带 `solidlayer: true`，
// 但 image 是 `models/solid_instance_model_<hash>.json`，场景对象也不写 `solid` 旗标。
// parseScene 只看 image=util/solidlayer / o.solid，这类层会 solid=false。
// 材质路径还是 `materials/util/solidlayer_instance*.json`，pkg 里没有（全库 78 层
// 全缺），装配循环 `if (!matEntry) continue` 连效果都不解析。
// 渲染器无贴图且 solid=false → transparentTex → 全透明，clearcolor 露出来。
// 3444535389 默认 bgcolor=黑，clearcolor=0.7 灰，全屏「纯色占位符」就是这么丢的。
export function applySolidFromModel(layer, modelJson) {
  if (!layer || !modelJson || typeof modelJson !== 'object') return
  if (layer.isContainer) return
  if (modelJson.solidlayer === true) layer.solid = true
}

/**
 * [we-scene patch] G4：本轮仍**显式忽略**的对象字段（`locktransforms` 与 `particlesrc` 已实现，
 * 剩余未实现字段保留在此表做一次性 info 诊断）。
 *
 * 语义：只有**真值**（true / 非 0 数字 / 非空字符串）才提示，且每个字段全进程只提示
 * 一次（跨场景热更不重复刷屏）。返回命中的字段名，便于判据直接断言。
 */
const G4_IGNORED_FIELDS = ['ledsource', 'blockalign']
const g4Noted = new Set()
export function noteUnsupportedObjectFields(o) {
  if (!o || typeof o !== 'object') return null
  for (const f of G4_IGNORED_FIELDS) {
    const v = o[f]
    if (v === undefined || v === null || v === false || v === 0 || v === '') continue
    if (!g4Noted.has(f)) {
      g4Noted.add(f)
      console.info(
        `[we-scene] 对象字段 ${f}=${JSON.stringify(v)} 本轮显式忽略（行为未实现，见 verify-defprojects 判据 10）：${o.name || o.id || ''}`,
      )
    }
    return f
  }
  return null
}

/**
 * [we-scene patch] G3 皮肤变体：对象侧闸门。
 *
 * 取场景对象（parseScene 存进 layer.srcObject）的 `skin` 字段。**只有对象显式写了
 * `skin` 才返回非 null** —— 调用方据此决定是否去读模型 sidecar、是否改写材质路径；
 * 没写就完全跳过（这是「工坊打包语料一个字节都不动」的闸门：本机打包库 348 张 pkg /
 * 14904 个场景对象里 `skin` 0 命中、模型 sidecar `skins` 0 命中）。
 *
 * 证据（官方源码工程 defaultprojects）：
 *   · `audiophile/audiophile.json:11` 对象 `{model:"models/grid/grid.mdl", skin:1}`
 *     （全语料**唯一**一处对象写 skin）；
 *   · techno 的 `sphere.mdl` 对象与 fantasticcar 的 `grid.mdl` 对象都**不写** skin。
 *
 * 语义：`skin: N` = 取 sidecar `skins[N]` 那一套（0 基）。数字与纯数字字符串都收
 * （WE 的 json 两栖），其余类型（含 null/false/字符串 "abc"）按「没写」处理。
 */
export function skinIndexOf(srcObject) {
  if (!srcObject || typeof srcObject !== 'object') return null
  const raw = srcObject.skin
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw)
  if (typeof raw === 'string' && /^\s*-?\d+\s*$/.test(raw)) return parseInt(raw, 10)
  return null
}

/**
 * [we-scene patch] G3 皮肤变体：把 MDL 自带的材质路径按 `skins[N]` 映射成变体材质。
 *
 * sidecar `models/<名>.json` 的 `skins` 是「材质目录名 → 材质基名」的映射表：
 *   · `audiophile/models/grid/grid.json` = `{"skins":[{"grid":"grid"},{"grid":"grid2"}]}`
 *     配 `grid.mdl` 头里的 materialPath = `materials/grid/grid.json`
 *     （parseMDL 读 0x15 cstring，见 render/mdl-parse.js:544）⇒ `skin:1` 得到
 *     `materials/grid/grid2.json`（该材质与 grid2.tex 都在工程里）。
 *   · `techno/models/techno/sphere.json` = `{"skins":[{"techno":"technohex"}]}`
 *     配 sphere.mdl 的 materialPath = `materials/techno/technohex.json`
 *     ⇒ **键 `techno` 是材质目录名、值 `technohex` 是材质基名**，不是模型名
 *     （模型叫 sphere，这条把「键 = 模型 stem」的读法排除掉）；0 号皮是恒等映射。
 *   · `fantasticcar/models/grid/grid.json` = `{"skins":[{"grid":"grid"}]}`（恒等）。
 *
 * 生效条件（同时满足才改写，否则**原样返回**）：
 *   ① 路径形如 `materials/<目录>/<基名>.json`；② 第 N 套里键 `<目录>` 有非空字符串值；
 *   ③ 值不含路径分隔符或相对段（皮肤值只能是基名，防越权跳到别处）。
 *
 * 回落口径：`skins` 缺失/非数组、第 N 套不是对象、键不命中 ⇒ 原样返回（等价 0 号套）；
 * N 越界/负数 ⇒ 按第 0 套处理。`skinIndex` 为 null/undefined ⇒ 恒等（零回归路径）。
 */
export function applySkinToMaterialPath(materialPath, skins, skinIndex) {
  if (typeof materialPath !== 'string' || !materialPath) return materialPath
  if (skinIndex === undefined || skinIndex === null) return materialPath
  if (!Array.isArray(skins)) return materialPath
  const n = Number.isInteger(skinIndex) && skinIndex >= 0 && skinIndex < skins.length ? skinIndex : 0
  const set = skins[n]
  if (!set || typeof set !== 'object') return materialPath
  const seg = materialPath.split('/')
  if (seg.length < 3 || seg[0] !== 'materials') return materialPath
  const file = seg[seg.length - 1]
  if (!/\.json$/i.test(file)) return materialPath
  const next = set[seg[seg.length - 2]]
  if (typeof next !== 'string' || !next) return materialPath
  if (/[\\/]/.test(next) || next === '.' || next === '..') return materialPath
  seg[seg.length - 1] = next + file.slice(file.length - 5)
  return seg.join('/')
}

// 从对象模型解析材质链：object.image → models/x.json → materials/y.json → passes
// 第三参 = 对象 `skin: N`（G3）；省略/传 null 时行为与历史完全一致（恒等）。
export function resolveMaterial(modelJson, skinIndex = null) {
  if (!modelJson || typeof modelJson.material !== 'string') return null
  return {
    materialPath: applySkinToMaterialPath(modelJson.material, modelJson.skins, skinIndex),
    autosize: !!modelJson.autosize,
    cropoffset: modelJson.cropoffset ? parseVec2(modelJson.cropoffset) : null,
  }
}

/**
 * [we-scene patch] 运行时父子变换重算（WE 场景图语义）。
 *
 * parse 阶段把父变换烘进子层得到 world，这在**静态**场景上是等价的；一旦
 * origin/scale/angles 绑了脚本或关键帧动画就不成立了：
 *   ① 作者写的目标是 local（3786330502 的 12 个气泡 `scriptProperties.A` 就是
 *      local y，气泡1 的 −433 当 world Y 讲不通；全库 68 个 local≠world 的非根
 *      脚本 origin 层里 30 个匹配 local、**0 个**匹配 world）；
 *   ② 父组自己动时，子层的 world 早已拍平，动了也没人跟。3786330502 的
 *      550/1061/1027 三个无贴图容器共 50 个后代的位移全被丢弃。
 *
 * 做法：脚本/动画在 local 三件套上收发，这里自顶向下把 local 合成回 world，
 * 渲染 / hittest / getTransformMatrix 继续只读 world。
 *
 * **只重算 dirty 集合**（挂载期算出「变换绑了脚本/动画的层」及其整棵子树）。
 * 其余图层保持 parse 时的 world，一个字节都不碰 —— 全库 187 张里 126 张不含
 * 任何脚本化变换，从机制上不可能回归。dirty 为 null 时重算全部（供 verifier
 * 做「静态场景上 recompose 必须与 parse 逐位相等」的一致性断言）。
 *
 * 挂件（attachment）：绑定姿势偏移由 mdl-skin 存成 `attachBindDelta` 留在图层上，
 * 这里合成完 world 之后再加回去。否则重算会把它抹掉，人物一动五官就留在原地。
 *
 * @param {object[]} layers parseScene 产出的图层数组（就地改写 origin/scale/angles）
 * @param {Set<any>|null} dirty 需要重算的 layer.id 集合；null = 全部
 */
const TRANSFORM_FIELDS = ['origin', 'scale', 'angles']

function hasRuntimeTransformAncestor(layer, byId) {
  let cur = layer.parentId !== undefined && layer.parentId !== null ? byId.get(layer.parentId) : null
  for (let guard = 0; cur && guard < 64; guard++) {
    const scripts = cur.objectScripts || null
    const anims = cur.objectAnimations || null
    if (TRANSFORM_FIELDS.some((f) => (scripts && scripts[f]) || (anims && anims[f]))) return true
    cur = cur.parentId !== undefined && cur.parentId !== null ? byId.get(cur.parentId) : null
  }
  return false
}

export function recomposeWorld(layers, dirty) {
  if (!layers || layers.length === 0) return
  const byId = new Map()
  for (const l of layers) {
    if (l && l.id !== undefined && l.id !== null) byId.set(l.id, l)
  }
  // 自顶向下：父必须先于子算完。按父链深度排序即可（层级最深 3～4 层）。
  const depthOf = (l) => {
    let d = 0
    let p = l.parentId
    for (let guard = 0; p !== undefined && p !== null && guard < 64; guard++) {
      const parent = byId.get(p)
      if (!parent) break
      d++
      p = parent.parentId
    }
    return d
  }
  const targets = []
  for (const l of layers) {
    if (!l) continue
    // isPostProcess 的 world 被强制成整幅画布（见上方 isPost 分支），local 对它无意义。
    if (l.isPostProcess) continue
    if (dirty && !dirty.has(l.id)) continue
    // [we-scene patch issue #9] local 三件套**必须同时是数组**才参与重算。
    // 此前只查 `!l.localOrigin`：上游若把 localAngles / localScale 写成标量
    // （畸形关键帧动画，标量直写向量槽），本函数末尾的 `l.localAngles.slice()`
    // 就在 rAF 回调里抛 TypeError；异常逃出 renderLoop ⇒ 下一帧永不排 ⇒
    // 渲染循环无声死亡、mount() 既不 resolve 也不 reject。缺任一槽按
    // 「无 local 变换的合成层」跳过（世界值保持 parse 结果）——与 localOrigin
    // 缺失时完全同一条既有路径，也就与 origin 变体今天的表现一致。
    // 本函数是逐帧调用点，**不许抛**：它的异常代价是整个渲染循环。
    if (!Array.isArray(l.localOrigin) || !Array.isArray(l.localScale) || !Array.isArray(l.localAngles)) continue
    targets.push(l)
  }
  targets.sort((a, b) => depthOf(a) - depthOf(b))
  // 后处理父层的 origin 只为渲染被强制成画布中心；parse 合并子层用的是它**强制前**的
  // 世界变换。这里同口径，否则一重算，挂在 fullscreenlayer 下的子层整体偏移半幅画布
  //（2955378002「MANUAL」下的播放器控件：+1920,+1080）。
  const basisOf = (p, guard = 0) => {
    if (!p.isPostProcess || guard > 64) return { origin: p.origin, scale: p.scale, angles: p.angles }
    const lo = Array.isArray(p.localOrigin) ? p.localOrigin : [0, 0, 0]
    const ls = Array.isArray(p.localScale) ? p.localScale : p.scale
    const la = Array.isArray(p.localAngles) ? p.localAngles : p.angles
    const gp = p.parentId !== undefined && p.parentId !== null ? byId.get(p.parentId) : null
    if (!gp) return { origin: lo, scale: ls, angles: la }
    return composeChildTransform(basisOf(gp, guard + 1), { origin: lo, scale: ls, angles: la }, true)
  }
  for (const l of targets) {
    const parent = l.parentId !== undefined && l.parentId !== null ? byId.get(l.parentId) : null
    let w
    if (l.lockTransforms && !hasRuntimeTransformAncestor(l, byId)) {
      // lockTransforms 锁住不跟随静态父级漂移，但父级有显式变换动画/脚本时仍需跟随（3163060610 255→379/429/228），
      // 同时也允许自身 local 动画/脚本（如 3163060610 135 缩放到 0）。
      w = l._lockedParentBasis
        ? composeChildTransform(l._lockedParentBasis, { origin: l.localOrigin, scale: l.localScale, angles: l.localAngles }, true)
        : { origin: l.localOrigin.slice(), scale: l.localScale.slice(), angles: l.localAngles.slice() }
    } else if (!parent) {
      w = { origin: l.localOrigin.slice(), scale: l.localScale.slice(), angles: l.localAngles.slice() }
    } else {
      // 传播闸门与 parse 合并阶段逐字相同（父 scale 一律传播，见合并阶段的注释：
      // 2026-09-20 用 Mirage 出帧推翻了旧的「渲染惰性纯容器不传 scale」守卫）。
      const propagateScale = true
      w = composeChildTransform(
        basisOf(parent),
        { origin: l.localOrigin, scale: l.localScale, angles: l.localAngles },
        propagateScale,
      )
    }
    // 挂件绑定姿势偏移：world 合成之后再叠，逐帧的骨骼增量由 followAttachments 叠。
    // attachBindAngle 是 MDAT 附着点的局部 z 旋转，同样只能加在挂件层自己身上。
    const d = l.attachBindDelta
    if (d) {
      w.origin[0] += d[0]
      w.origin[1] += d[1]
    }
    if (l.attachBindAngle) w.angles[2] += l.attachBindAngle
    l.origin[0] = w.origin[0]
    l.origin[1] = w.origin[1]
    l.origin[2] = w.origin[2]
    l.scale[0] = w.scale[0]
    l.scale[1] = w.scale[1]
    l.scale[2] = w.scale[2]
    l.angles[0] = w.angles[0]
    l.angles[1] = w.angles[1]
    l.angles[2] = w.angles[2]
    // 挂件子树的**绑定姿势基准**：followAttachments 每帧从它重写再叠骨骼增量。
    // 必须由本函数发布（follow 自己读 layer.origin 当基准会把上一帧的增量
    // 累加进来，连调两次结果就不同了）。只有进入过 follow 子树的层才有这个标记。
    if (l.attachBase) {
      l.attachBase[0] = w.origin[0]
      l.attachBase[1] = w.origin[1]
    }
    if (l.attachBaseAngle !== undefined) {
      l.attachBaseAngle = w.angles[2]
    }
  }
  // [we-scene patch] 视差锚点跟着动：视差节点的世界 origin 变了（组自己绑了脚本/
  // 关键帧动画），它后代层缓存的 parallaxAnchor 要刷新，否则偏移还按旧锚点算。
  if (byId.size) {
    for (const l of layers) {
      if (l.parallaxNodeId == null) continue
      if (dirty && !dirty.has(l.parallaxNodeId)) continue
      const n = byId.get(l.parallaxNodeId)
      if (n && l.parallaxAnchor) {
        l.parallaxAnchor[0] = n.origin[0]
        l.parallaxAnchor[1] = n.origin[1]
      }
    }
  }
}

/**
 * [we-scene patch] 算出需要逐帧重算的图层集合（dirty 子树）。
 *
 * 种子 = 变换字段（origin/scale/angles）上绑了脚本或关键帧动画的层，
 * 外加调用方补充的种子（如 mdl 挂件层：骨骼一动整棵子树都要跟）。
 * 然后沿 childIds 把整棵子树收进来 —— 父动子必须跟，这正是缺陷 B。
 */
export function collectTransformDirty(layers, extraSeeds) {
  const dirty = new Set()
  if (!layers || layers.length === 0) return dirty
  const childrenOf = new Map()
  for (const l of layers) {
    if (!l || l.parentId === undefined || l.parentId === null) continue
    const list = childrenOf.get(l.parentId)
    if (list) list.push(l)
    else childrenOf.set(l.parentId, [l])
  }
  const seeds = []
  for (const l of layers) {
    if (!l || l.id === undefined || l.id === null) continue
    const scripts = l.objectScripts || null
    const anims = l.objectAnimations || null
    const bound = TRANSFORM_FIELDS.some((f) => (scripts && scripts[f]) || (anims && anims[f]))
    if (bound) seeds.push(l)
  }
  if (extraSeeds) {
    for (const l of extraSeeds) if (l && l.id !== undefined && l.id !== null) seeds.push(l)
  }
  const stack = seeds.slice()
  for (let guard = 0; stack.length > 0 && guard < 100000; guard++) {
    const l = stack.pop()
    if (!l || l.id === undefined || l.id === null) continue
    if (dirty.has(l.id)) continue
    dirty.add(l.id)
    const kids = childrenOf.get(l.id)
    if (kids) for (const c of kids) stack.push(c)
  }
  return dirty
}
