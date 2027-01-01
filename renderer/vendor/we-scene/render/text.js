// [we-scene patch] WE 文字对象（时钟 / 日期 / 歌曲标题等挂件）渲染
// WE 的「组件」在 scene.json 里几乎都以文字对象实现：本机 84 个场景 0 个 component
// 对象、563 个文字对象（335 个带脚本）。动态文本 = 文字层 + text.script（ES module）：
//   'use strict';
//   export var scriptProperties = createScriptProperties()
//       .addCheckbox({ name: 'use24hFormat', value: true })
//       .addText({ name: 'delimiter', value: ':' })
//       .finish();
//   export function update(value) {
//       return hours + scriptProperties.delimiter + minutes;
//   }
// 全库 335 个脚本用到的宿主符号（本地语料统计）：
//   scriptProperties.<name>     脚本属性（scene.json text.scriptproperties 的值，
//                               缺省回落到 createScriptProperties 声明的默认值）
//   update(value) → string      每帧求值；value = 当前文本；返回 undefined 则保留原文本
//   engine.registerAsset()      资源引用登记（50 处，全部无返回值依赖，垫成 no-op）
//   engine.frametime / runtime  帧时长 / 运行秒数（宿主每帧回填）
//   engine.canvasSize           画布尺寸
//   engine.userProperties       project.json general.properties 的当前值
//   engine.registerAudioBuffers(n)  音频频谱 {left,right,average}[n]（31 个壁纸的
//                               节拍文本；宿主每帧重填，无音频时全 0）
//   thisLayer.text/pointsize/   读写本层属性（mediaPropertiesChanged 歌曲标题脚本会
//   font/angles/origin/scale      改 pointsize/text，排版每帧须重读）
//   thisScene.getLayer(name)    跨层读其它文字层的当前文本（World Time 读时差层）
//   init()                      挂载时调用一次
//   applyUserProperties(props)  用户属性变更（挂载时以全量属性调用一次）
//   mediaPropertiesChanged(evt) 媒体播放事件 —— 宿主无媒体源，不调用（歌曲标题
//                               类脚本退化为静态快照文本，属已知上限）
// 排版语义（563 个文字层实测）：文字画在 layer.size 尺寸的盒子内；
//   padding 内缩（装不下则当 0）；spacing 为字距/行距附加量；
//   horizontalalign/verticalalign 相对**图层 origin** 贴齐（left = 文字左缘在
//   origin.x，不是 CSS 式贴盒左缘；开发者确认过），层 quad 以 origin 为中心故
//   实现上对准盒子中线；
//   limitwidth + maxwidth 限宽换行，limitrows + maxrows 限行截断，limituseellipsis 加省略号；
//   opaquebackground + backgroundcolor(+brightness) 盒底色；castshadow 投影。
//   本机数据里 anchor 取值 none 237 / 缺省 301 / center 20，none 与缺省按 center 处理。

const ADD_METHOD_RE = /^add[A-Z]/

// 沙箱内的 console：no-op。真实语料中存在反调试脚本覆写宿主 console.log，
// 沙箱必须拿到自己的静音副本，而不是共享宿主的可变全局。
function makeSandboxConsole() {
  return { log: () => {}, warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }
}

/**
 * 混淆脚本会 `engine[_0x()](...)` 调未实现的 IEngine 方法。属性缺失或值为 null
 * （旧 stub 把 setInterval 写成 null）时调用会 TypeError「is not a function」，
 * 2887099508 的 ldfk.visible 就是这样熔断。未知名字给可调用空函数，与 getLayer
 * 找不到仍回哑代理同一策略：脚本跑完，只是那次调用没效果。
 */
function wrapEngine(engine) {
  return new Proxy(engine, {
    get(t, name, recv) {
      const v = Reflect.get(t, name, recv)
      if (v == null && typeof name === 'string' && name !== 'then') {
        const stub = () => undefined
        t[name] = stub
        return stub
      }
      return v
    },
  })
}

/** 宿主定时器缺省：返回可调用的取消函数（WE 的 setTimeout 不是数字 handle）。 */
function defaultEngineTimer(fn, ms) {
  void fn
  void ms
  const cancel = () => {}
  return cancel
}

/**
 * 把外部系统 provider 接到 engine 上。媒体控制 / 窗口标题 / 屏保 / 快捷方式
 * 都是可替换接口，未注入时给可调用空实现，避免 `is not a function`。
 */
function applyEngineHost(engine, opts) {
  // 官方 IEngine 的运行形态查询都是方法（全库调用形态 100% 是 `engine.isScreensaver()`）
  const screensaver = !!opts.isScreensaver
  engine.isScreensaver = () => screensaver
  engine.isWallpaper = () => !screensaver
  engine.isDesktopDevice = () => true
  engine.isMobileDevice = () => false
  // [we-scene patch] 官方 IEngine 声明的横竖屏查询（官方类型声明
  // lib.sceneScript.d.ts:2392 isPortrait(): Boolean / :2397 isLandscape(): Boolean）
  // 本仓此前两个成员都不存在：脚本写 `engine.isPortrait()` 会 TypeError，
  // 按入口三振熔断后整个 update/媒体链一起停摆。形态与上面四个同类查询一致
  // （都是方法，d.ts 也是方法签名），取值**实时**由 engine.screenResolution 推导
  // （宿主会在 resize 时就地改写该字段，见 scene-mount 的 screenRes 回填），
  // 宽高相等时算横屏。语料 0 处使用，属预留面补齐（docs/SCENESCRIPT-PLAN.md §P3）。
  engine.isPortrait = () => Number(engine.screenResolution?.y || 0) > Number(engine.screenResolution?.x || 0)
  engine.isLandscape = () => !engine.isPortrait()
  // WE 的 frametime 恒 > 0。宿主在首帧 / 同时间戳帧会写 0，Free Cam 的
  // `frametime * (1 / frametime)` 得 NaN，距离被污染后逐帧 TypeError（3281559867）——
  // 非正值忽略，保留上一帧的值。
  let frametime = Number(engine.frametime) > 0 ? Number(engine.frametime) : 1 / 60
  Object.defineProperty(engine, 'frametime', {
    get: () => frametime,
    set: (v) => {
      const n = Number(v)
      if (n > 0 && Number.isFinite(n)) frametime = n
    },
    enumerable: true,
    configurable: true,
  })
  if (typeof opts.isRunningInEditor === 'boolean') engine.isRunningInEditor = dualFlag(opts.isRunningInEditor)
  if (!engine.setInterval) engine.setInterval = opts.setInterval || defaultEngineTimer
  if (!engine.setTimeout) engine.setTimeout = opts.setTimeout || defaultEngineTimer
  if (!engine.clearTimeout) engine.clearTimeout = opts.clearTimeout || (() => {})
  if (!engine.clearInterval) engine.clearInterval = opts.clearInterval || (() => {})
  if (typeof opts.openUserShortcut === 'function') engine.openUserShortcut = opts.openUserShortcut

  const mediaCtl = opts.mediaControl || null
  engine.media = {
    skipNext: () => { if (mediaCtl && mediaCtl.skipNext) return mediaCtl.skipNext() },
    skipPrevious: () => { if (mediaCtl && mediaCtl.skipPrevious) return mediaCtl.skipPrevious() },
    play: () => { if (mediaCtl && mediaCtl.play) return mediaCtl.play() },
    pause: () => { if (mediaCtl && mediaCtl.pause) return mediaCtl.pause() },
    playPause: () => { if (mediaCtl && mediaCtl.playPause) return mediaCtl.playPause() },
    get snapshot() { return mediaCtl && mediaCtl.snapshot ? mediaCtl.snapshot : null },
  }

  const win = opts.windowTitle
  Object.defineProperty(engine, 'windowTitle', {
    configurable: true,
    enumerable: true,
    get() { return win && win.title ? String(win.title) : '' },
  })
  Object.defineProperty(engine, 'windowApp', {
    configurable: true,
    enumerable: true,
    get() { return win && win.app ? String(win.app) : '' },
  })
}

// WE 脚本 Vec3 类（官方 3D 时钟阴影脚本等使用）。构造器接受 (x,y,z) / (对象, z) /
// (数字)，对象按 x||width、y||height 取值（engine.canvasSize 会被直接传入做除法）。
//
// 方法面对齐官方 assets/scripts/jsclasses/baseclasses.js。所有运算结果经 `_new`
// 走 `this.constructor`，Vec2 上的运算仍得 Vec2（作者靠 `v.constructor` 分派维度）。
const VEC_EPS = 0.00001
const VEC_D2R = Math.PI / 180
const VEC_R2D = 180 / Math.PI
const vecComp = (v, k) => (typeof v === 'number' ? v : v[k])
const smooth01 = (lo, hi, x) => {
  const t = Math.max(0, Math.min(1, (x - lo) / (hi - lo)))
  return t * t * (3 - 2 * t)
}

class Vec3 {
  constructor(x, y, z) {
    if (typeof x === 'string') {
      // 官方允许 `new Vec3("1 2 3")`（属性默认值/配置串的写法）
      const p = x.trim().split(/\s+/)
      this.x = parseFloat(p[0]) || 0
      this.y = parseFloat(p[1]) || 0
      this.z = parseFloat(p[2]) || 0
    } else if (x !== null && typeof x === 'object') {
      this.x = x.x !== undefined ? x.x : x.width || 0
      // [we-scene patch] 首参是向量时**第二参是 z**（WE 的 `new Vec3(vec, z)` 形态）。
      // 2890473419 透视模板 `new Vec3(engine.canvasSize.divide(r), 1)` 要的是
      // (v.x, v.y, 1)；旧实现把 1 当 y → 除数成 (11467, 1, 1)，归一化 y 不生效，
      // 卡片上下方向倾斜角被放大 4800 倍（x 也按错误的 response 挡位算）。
      this.y = x.y !== undefined ? x.y : x.height || 0
      this.z = (y !== undefined ? y : z !== undefined ? z : x.z) || 0
    } else if (y === undefined && z === undefined) {
      // 单标量广播：`new Vec3(0.2)` → (0.2, 0.2, 0.2)。
      // 3790527023 按钮缩放模板写 `currentScale = new Vec3(ORIGINAL_SCALE)`，
      // 不广播会变成 (0.2, 0, 0)，按钮扁成一条线。
      const n = Number(x) || 0
      this.x = n
      this.y = n
      this.z = n
    } else {
      this.x = Number(x) || 0
      this.y = Number(y) || 0
      this.z = Number(z) || 0
    }
  }
  static fromSpherical(r, theta, phi) {
    const t = theta * VEC_D2R
    const p = phi * VEC_D2R
    const st = Math.sin(t)
    return new Vec3(r * st * Math.cos(p), r * Math.cos(t), r * st * Math.sin(p))
  }
  _new(x, y, z) { return new this.constructor(x, y, z) }
  add(v) { const o = new Vec3(v); return this._new(this.x + o.x, this.y + o.y, this.z + o.z) }
  subtract(v) { const o = new Vec3(v); return this._new(this.x - o.x, this.y - o.y, this.z - o.z) }
  multiply(v) {
    if (v && typeof v === 'object') return this._new(this.x * v.x, this.y * v.y, this.z * (v.z || 0))
    return this._new(this.x * v, this.y * v, this.z * v)
  }
  divide(v) {
    const safe = (a, b) => (b === 0 || b === undefined ? 0 : a / b)
    if (v && typeof v === 'object') return this._new(safe(this.x, v.x), safe(this.y, v.y), safe(this.z, v.z))
    return this._new(safe(this.x, v), safe(this.y, v), safe(this.z, v))
  }
  copy() { return this._new(this.x, this.y, this.z) }
  // 3790527023 按钮：`currentScale = currentScale.mix(targetScale, frametime)`。
  // t 不夹取：模板传的是 `frametime * SPEED`，经常 > 1。
  mix(v, t) {
    const o = new Vec3(v)
    if (t !== null && typeof t === 'object') {
      return this._new(
        this.x + (o.x - this.x) * (t.x || 0),
        this.y + (o.y - this.y) * (t.y || 0),
        this.z + (o.z - this.z) * (t.z || 0),
      )
    }
    const k = Number(t)
    const a = Number.isFinite(k) ? k : 0
    return this._new(
      this.x + (o.x - this.x) * a,
      this.y + (o.y - this.y) * a,
      this.z + (o.z - this.z) * a,
    )
  }
  length() { return Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z) }
  // [we-scene patch] WE Vec3 的平方长度（1712475860 金币距离判定在用；
  // makeVec3 同款缺口的另一处补齐）。
  lengthSqr() { return this.x * this.x + this.y * this.y + this.z * this.z }
  distance(v) { return Math.sqrt(this.distanceSqr(v)) }
  distanceSqr(v) {
    const dx = this.x - v.x, dy = this.y - v.y, dz = this.z - (v.z || 0)
    return dx * dx + dy * dy + dz * dz
  }
  normalize() {
    const l = this.length()
    return l === 0 ? this._new(0, 0, 0) : this._new(this.x / l, this.y / l, this.z / l)
  }
  equals(v) {
    if (!(v instanceof Vec3)) return false
    return Math.abs(this.x - v.x) < VEC_EPS && Math.abs(this.y - v.y) < VEC_EPS && Math.abs(this.z - v.z) < VEC_EPS
  }
  isFinite() { return Number.isFinite(this.x) && Number.isFinite(this.y) && Number.isFinite(this.z) }
  negate() { return this._new(-this.x, -this.y, -this.z) }
  dot(v) { const o = new Vec3(v); return this.x * o.x + this.y * o.y + this.z * o.z }
  cross(v) {
    const vz = v.z || 0
    return this._new(this.y * vz - this.z * v.y, this.z * v.x - this.x * vz, this.x * v.y - this.y * v.x)
  }
  // 2955378002 弹跳 logo：`direction = direction.reflect(new Vec3(1, 0))`
  reflect(n) { return this.subtract(new Vec3(n).multiply(2 * this.dot(n))) }
  refract(n, eta) {
    const ni = new Vec3(n).dot(this)
    const k = 1 - eta * eta * (1 - ni * ni)
    if (k < 0) return this._new(0, 0, 0)
    return this.multiply(eta).subtract(new Vec3(n).multiply(eta * ni + Math.sqrt(k)))
  }
  project(v) {
    const o = new Vec3(v)
    const d = o.lengthSqr()
    if (d === 0) return this._new(0, 0, 0)
    const k = this.dot(o) / d
    return this._new(o.x * k, o.y * k, o.z * k)
  }
  angleBetween(v) {
    const o = new Vec3(v)
    const den = Math.sqrt(this.lengthSqr() * o.lengthSqr())
    if (den === 0) return 0
    return Math.acos(Math.max(-1, Math.min(1, this.dot(o) / den))) * VEC_R2D
  }
  toSpherical() {
    const r = this.length()
    if (r === 0) return new Vec3(0, 0, 0)
    return new Vec3(r, Math.acos(this.y / r) * VEC_R2D, Math.atan2(this.z, this.x) * VEC_R2D)
  }
  _map(f) { return this._new(f(this.x), f(this.y), f(this.z)) }
  _zip(v, f) { return this._new(f(this.x, vecComp(v, 'x')), f(this.y, vecComp(v, 'y')), f(this.z, vecComp(v, 'z') || 0)) }
  min(v) { return this._zip(v, Math.min) }
  max(v) { return this._zip(v, Math.max) }
  clamp(lo, hi) {
    return this._new(
      Math.max(vecComp(lo, 'x'), Math.min(vecComp(hi, 'x'), this.x)),
      Math.max(vecComp(lo, 'y'), Math.min(vecComp(hi, 'y'), this.y)),
      Math.max(vecComp(lo, 'z') || 0, Math.min(vecComp(hi, 'z') || 0, this.z)),
    )
  }
  abs() { return this._map(Math.abs) }
  sign() { return this._map(Math.sign) }
  round() { return this._map(Math.round) }
  floor() { return this._map(Math.floor) }
  ceil() { return this._map(Math.ceil) }
  fract() { return this._map((a) => a - Math.floor(a)) }
  mod(v) { return this._zip(v, (a, b) => (b ? a - b * Math.floor(a / b) : 0)) }
  step(edge) { return this._zip(edge, (a, e) => (a < e ? 0 : 1)) }
  smoothStep(lo, hi) {
    return this._new(
      smooth01(vecComp(lo, 'x'), vecComp(hi, 'x'), this.x),
      smooth01(vecComp(lo, 'y'), vecComp(hi, 'y'), this.y),
      smooth01(vecComp(lo, 'z') || 0, vecComp(hi, 'z') || 0, this.z),
    )
  }
  toString() { return this.x + ' ' + this.y + ' ' + this.z }
  toConfigString() { return this.toString() }
}

// WE 的 Vec2 是独立类型。全库 17 处 / 13 张：3791967416 聚光灯
// `new Vec2(cursor/screenRes)`，音频条模板 `bar.parallaxDepth = new Vec2(0,0)`。
// 不能是 Vec3 的别名：3363252053 等 9 张的相等判断按 `switch (v.constructor)
// { case Vec2: …2 维; case Vec3: …3 维 }` 分派，别名会让所有 Vec3 只比 x/y。
// 继承 Vec3 是为了宿主侧 `instanceof Vec3` 与 asScriptVec3 照常放行；z 恒为 0。
class Vec2 extends Vec3 {
  constructor(x, y) {
    super(0, 0, 0)
    if (typeof x === 'string') {
      const p = x.trim().split(/\s+/)
      this.x = parseFloat(p[0]) || 0
      this.y = parseFloat(p[1]) || 0
    } else if (x !== null && typeof x === 'object') {
      this.x = x.x !== undefined ? Number(x.x) || 0 : x.width || 0
      this.y = x.y !== undefined ? Number(x.y) || 0 : x.height || 0
    } else if (x !== undefined) {
      this.x = Number(x) || 0
      this.y = typeof y === 'number' ? y || 0 : this.x
    }
  }
  _new(x, y) { return new Vec2(x, y) }
  equals(v) {
    if (!(v instanceof Vec2)) return false
    return Math.abs(this.x - v.x) < VEC_EPS && Math.abs(this.y - v.y) < VEC_EPS
  }
  perpendicular() { return new Vec2(this.y, -this.x) }
  angle() { return Math.atan2(this.y, this.x) * VEC_R2D }
  angleBetween(v) { return Math.atan2(this.x * v.y - this.y * v.x, this.x * v.x + this.y * v.y) * VEC_R2D }
  rotate(angle) {
    const r = angle * VEC_D2R
    const c = Math.cos(r), s = Math.sin(r)
    return new Vec2(c * this.x - s * this.y, s * this.x + c * this.y)
  }
  toString() { return this.x + ' ' + this.y }
}

class Vec4 {
  constructor(x, y, z, w) {
    if (typeof x === 'string') {
      const p = x.trim().split(/\s+/)
      this.x = parseFloat(p[0]) || 0
      this.y = parseFloat(p[1]) || 0
      this.z = parseFloat(p[2]) || 0
      this.w = parseFloat(p[3]) || 0
    } else if (x !== null && typeof x === 'object') {
      this.x = Number(x.x) || 0
      this.y = Number(x.y) || 0
      this.z = Number(x.z) || 0
      this.w = Number(x.w) || 0
    } else if (x !== undefined) {
      this.x = Number(x) || 0
      // NaN 一律落 0（与 Vec3 的 `Number(v) || 0` 一致），否则 NaN 会顺着反馈链传下去
      this.y = typeof y === 'number' ? y || 0 : this.x
      this.z = typeof z === 'number' ? z || 0 : typeof y === 'number' ? 0 : this.x
      this.w = typeof w === 'number' ? w || 0 : typeof z === 'number' ? this.z : typeof y === 'number' ? 0 : this.x
    } else {
      this.x = 0; this.y = 0; this.z = 0; this.w = 0
    }
  }
  _zip(v, f) {
    return new Vec4(
      f(this.x, vecComp(v, 'x') || 0), f(this.y, vecComp(v, 'y') || 0),
      f(this.z, vecComp(v, 'z') || 0), f(this.w, vecComp(v, 'w') || 0),
    )
  }
  _map(f) { return new Vec4(f(this.x), f(this.y), f(this.z), f(this.w)) }
  length() { return Math.sqrt(this.lengthSqr()) }
  lengthSqr() { return this.x * this.x + this.y * this.y + this.z * this.z + this.w * this.w }
  distance(v) { return this.subtract(v).length() }
  distanceSqr(v) { return this.subtract(v).lengthSqr() }
  normalize() { const l = this.length(); return l === 0 ? new Vec4(0, 0, 0, 0) : this.divide(l) }
  copy() { return new Vec4(this.x, this.y, this.z, this.w) }
  equals(v) {
    if (!(v instanceof Vec4)) return false
    return Math.abs(this.x - v.x) < VEC_EPS && Math.abs(this.y - v.y) < VEC_EPS &&
      Math.abs(this.z - v.z) < VEC_EPS && Math.abs(this.w - v.w) < VEC_EPS
  }
  isFinite() { return [this.x, this.y, this.z, this.w].every(Number.isFinite) }
  negate() { return this._map((a) => -a) }
  add(v) { return this._zip(v, (a, b) => a + b) }
  subtract(v) { return this._zip(v, (a, b) => a - b) }
  multiply(v) { return this._zip(v, (a, b) => a * b) }
  divide(v) { return this._zip(v, (a, b) => (b === 0 ? 0 : a / b)) }
  dot(v) { return this.x * v.x + this.y * v.y + this.z * (v.z || 0) + this.w * (v.w || 0) }
  reflect(n) { return this.subtract(new Vec4(n).multiply(2 * this.dot(n))) }
  project(v) {
    const o = new Vec4(v)
    const d = o.lengthSqr()
    return d === 0 ? new Vec4(0, 0, 0, 0) : o.multiply(this.dot(o) / d)
  }
  mix(v, t) {
    return new Vec4(
      this.x + ((v.x || 0) - this.x) * vecComp(t, 'x'), this.y + ((v.y || 0) - this.y) * vecComp(t, 'y'),
      this.z + ((v.z || 0) - this.z) * vecComp(t, 'z'), this.w + ((v.w || 0) - this.w) * vecComp(t, 'w'),
    )
  }
  min(v) { return this._zip(v, Math.min) }
  max(v) { return this._zip(v, Math.max) }
  clamp(lo, hi) { return this.max(lo).min(hi) }
  abs() { return this._map(Math.abs) }
  sign() { return this._map(Math.sign) }
  round() { return this._map(Math.round) }
  floor() { return this._map(Math.floor) }
  ceil() { return this._map(Math.ceil) }
  fract() { return this._map((a) => a - Math.floor(a)) }
  mod(v) { return this._zip(v, (a, b) => (b ? a - b * Math.floor(a / b) : 0)) }
  step(edge) { return this._zip(edge, (a, e) => (a < e ? 0 : 1)) }
  smoothStep(lo, hi) {
    const k = ['x', 'y', 'z', 'w'].map((c) => smooth01(vecComp(lo, c), vecComp(hi, c), this[c]))
    return new Vec4(k[0], k[1], k[2], k[3])
  }
  toString() { return this.x + ' ' + this.y + ' ' + this.z + ' ' + this.w }
  toConfigString() { return this.toString() }
}

/**
 * 把 `{x,y,z}` 字面量升到 Vec3 原型，保持**同一对象身份**。
 * WE 的 init/update 两种写法都要活：`initScale = value; initScale.multiply(k)`
 * （3791163858 悬停缩放）和 `value.y = audio; return value`（原地改写）。
 * 每次 new Vec3 拷一份会让「不 return、只改入参」的脚本写回空气。
 */
function asScriptVec3(value) {
  if (value instanceof Vec3) return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  if (!('x' in value) && !('y' in value) && !('z' in value)) return value
  if (Object.getPrototypeOf(value) === Vec3.prototype) return value
  try { Object.setPrototypeOf(value, Vec3.prototype) } catch { /* 冻结对象忽略 */ }
  return value
}

/**
 * WE 脚本 input 全局（指针状态）。
 *
 * [we-scene patch] 成员集按全库 18 个用到 input 的脚本**实测供需**校准过一轮，
 * 改动前是「供了没人用的、缺了有人用的」：
 *
 *   - `cursorWorldPosition`（25 处引用 / 12 壁纸）：**图层 origin 空间像素**。
 *     X 与渲染世界同号；Y 是 WE origin 的 Y-up（`projH - wy`），因为
 *     3292361861 直接 `value.y = input.cursorWorldPosition.y` 赋给 origin。
 *     喂渲染世界的 Y-down 会让鼠标跟随上下反着走。
 *     3786330502 拿它与图层 origin 算像素距离；2983846453 主动
 *     `.divide(engine.canvasSize)` 才得归一化 —— 反证是像素。
 *   - `cursorScreenPosition`（6 处 / 2 壁纸）：**屏幕像素**，原点在角。
 *     3791967416 除 engine.screenResolution 才得 [0,1]；3509243656 手动减半屏
 *     才得 [-1,1]。注意这与 cursorWorldPosition 是**两个不同空间**。
 *   - `cursorLeftDown`（2 处 / 1 壁纸）：布尔。改动前**完全缺失**，
 *     3791967416 的 `hovered && input.cursorLeftDown` 点击缩放永远不触发。
 *   - `cursorPosition` / `cursorPositionLast`：全库 **0 处**使用。改动前提供了
 *     它们却没提供 cursorLeftDown，属供需错配。仍保留（WE API 里存在，
 *     且成本为零），按归一化 [0,1] 语义填。
 *
 * 传入 pointerView 时**原地复用同一批 Vec3 实例**：Vec3 可变，宿主每帧写 x/y/z
 * 即可，无需重新绑定沙箱（与 audioViews 同一套路）。不传则退化为全 0，
 * 离线校验与无指针宿主下行为不变。
 */
function makeInput(pointerView) {
  if (pointerView && pointerView.cursorWorldPosition) return pointerView
  return {
    cursorWorldPosition: new Vec3(0, 0, 0),
    cursorScreenPosition: new Vec3(0, 0, 0),
    cursorPosition: new Vec3(0, 0, 0),
    cursorPositionLast: new Vec3(0, 0, 0),
    cursorLeftDown: false,
  }
}

/**
 * [we-scene patch] 创建可原地更新的 input 视图（宿主每帧调 update 重填）。
 * 与 audioViews 一样：一份实例、多脚本共享、就地重填，脚本闭包捕获的引用始终有效。
 */
/**
 * [we-scene patch] 构造 cursor* 回调的 event.worldPosition。
 *
 * **必须是 Vec3 而不是普通对象字面量。** 脚本会把它存下来再做向量运算：
 * 2998757800 的 cursorDown 写 `dragStart = event.worldPosition`，
 * update 里接着 `dragStart.add(...)` —— 传对象字面量会 TypeError
 * 「dragStart.add is not a function」，三振熔断后整个拖拽失效
 * （实测就是这个错让该壁纸一直不产生骨骼覆写）。
 *
 * 全库 51 处引用 event.worldPosition，无一处读 button/screenPosition/delta，
 * 所以事件对象只需这一个字段。
 */
export function makeCursorEventVec(x, y, z) {
  return new Vec3(x || 0, y || 0, z || 0)
}

export function createInputView() {
  const view = {
    cursorWorldPosition: new Vec3(0, 0, 0),
    cursorScreenPosition: new Vec3(0, 0, 0),
    cursorPosition: new Vec3(0, 0, 0),
    cursorPositionLast: new Vec3(0, 0, 0),
    cursorLeftDown: false,
  }
  /** @param {{wx:number,wy:number,originY?:number|null,screenX:number,screenY:number,u:number,v:number,lastU:number,lastV:number,leftDown:boolean}} p */
  view.update = function (p) {
    if (!p) return view
    view.cursorWorldPosition.x = p.wx
    // origin Y-up：有 originY 就用（syncWorld 用 projH - wy 算的），否则退回 wy
    view.cursorWorldPosition.y = p.originY != null ? p.originY : p.wy
    view.cursorWorldPosition.z = 0
    view.cursorScreenPosition.x = p.screenX
    view.cursorScreenPosition.y = p.screenY
    view.cursorScreenPosition.z = 0
    view.cursorPosition.x = p.u
    view.cursorPosition.y = p.v
    view.cursorPosition.z = 0
    view.cursorPositionLast.x = p.lastU
    view.cursorPositionLast.y = p.lastV
    view.cursorPositionLast.z = 0
    view.cursorLeftDown = !!p.leftDown
    return view
  }
  return view
}

// WE 内置脚本库 WEMath（`import * as WEMath from 'WEMath'`，import 行被剥掉后由
// 沙箱以同名全局提供）。全库 335 个脚本实际只用到 mix，其余按 WE 语义补常见项。
const WEMATH = {
  deg2rad: VEC_D2R,
  rad2deg: VEC_R2D,
  mix: (a, b, t) => a + (b - a) * t,
  lerp: (a, b, t) => a + (b - a) * t,
  clamp: (v, lo, hi) => Math.min(hi, Math.max(lo, v)),
  saturate: (v) => Math.min(1, Math.max(0, v)),
  smoothstep: (a, b, x) => {
    const t = Math.min(1, Math.max(0, (x - a) / ((b - a) || 1)))
    return t * t * (3 - 2 * t)
  },
  // [we-scene patch] WE 的实际拼写是 **smoothStep**（大写 S），全库调用 10 次。
  // 只提供小写别名等于没提供：`WEMath.smoothStep(...)` 是 undefined，
  // 一调用就 TypeError 熔断，整个脚本（连同它驱动的颜色/位移）静默失效。
  smoothStep: (a, b, x) => {
    const t = Math.min(1, Math.max(0, (x - a) / ((b - a) || 1)))
    return t * t * (3 - 2 * t)
  },
  random: (lo, hi) => (lo === undefined ? Math.random() : lo + Math.random() * ((hi === undefined ? 1 : hi) - lo)),
  randomInt: (lo, hi) => Math.floor((lo || 0) + Math.random() * ((hi === undefined ? 1 : hi) + 1 - (lo || 0))),
  degrees: (rad) => (rad * 180) / Math.PI,
  radians: (deg) => (deg * Math.PI) / 180,
}

// [we-scene patch] WE 内置脚本库 WEColor。沙箱此前只提供 WEMath，
// `import * as WEColor from 'WEColor'` 的 import 行被剥掉后 WEColor 成了未定义
// 标识符，脚本一调 WEColor.hsv2rgb 就 ReferenceError 熔断 —— 而这正是 WE 官方
// 「颜色循环」模板脚本的唯一动作（`value = WEColor.hsv2rgb({x: engine.runtime *
// speed, ...})`）。失败后颜色永远停在初值，表现为**整块固定色、不随时间变化**。
// h 取小数部分：engine.runtime 单调增长，不取模会让色相饱和在末端而不是循环。
const WECOLOR = {
  hsv2rgb: (c) => {
    const o = c && typeof c === 'object' ? c : { x: 0, y: 0, z: 0 }
    const h = (((Number(o.x) || 0) % 1) + 1) % 1
    const s = Math.min(1, Math.max(0, Number(o.y) || 0))
    const v = Math.min(1, Math.max(0, Number(o.z) || 0))
    const i = Math.floor(h * 6)
    const f = h * 6 - i
    const p = v * (1 - s)
    const q = v * (1 - f * s)
    const t = v * (1 - (1 - f) * s)
    const tbl = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]]
    const rgb = tbl[i % 6]
    // [we-scene patch] 必须给 Vec3（带方法）而不是裸 {x,y,z}：WE 里 WEColor
    // 的返回就是向量，作者的 `hsv2rgb(...).multiply(w)` / `.subtract(...)`
    // 直接链式调用（3163060610 背景.color 的 mixColor 就是 multiply+add 链）。
    return new Vec3(rgb[0], rgb[1], rgb[2])
  },
  rgb2hsv: (c) => {
    const o = c && typeof c === 'object' ? c : { x: 0, y: 0, z: 0 }
    const r = Number(o.x) || 0
    const g = Number(o.y) || 0
    const b = Number(o.z) || 0
    const mx = Math.max(r, g, b)
    const mn = Math.min(r, g, b)
    const d = mx - mn
    let h = 0
    if (d > 0) {
      if (mx === r) h = ((g - b) / d) / 6
      else if (mx === g) h = (2 + (b - r) / d) / 6
      else h = (4 + (r - g) / d) / 6
      if (h < 0) h += 1
    }
    return new Vec3(h, mx === 0 ? 0 : d / mx, mx)
  },
  normalizeColor: (c) => new Vec3((c.x || 0) / 255, (c.y || 0) / 255, (c.z || 0) / 255),
  expandColor: (c) => new Vec3((c.x || 0) * 255, (c.y || 0) * 255, (c.z || 0) * 255),
}

// [we-scene patch] WE 内置脚本库 WEVector（全库 22 张壁纸 import 它）。
// 缺失同样是 ReferenceError 熔断。add…mix 是早期按语料补的非官方扩展，保留无害。
const WEVECTOR = {
  add: (a, b) => ({ x: (a.x || 0) + (b.x || 0), y: (a.y || 0) + (b.y || 0), z: (a.z || 0) + (b.z || 0) }),
  subtract: (a, b) => ({ x: (a.x || 0) - (b.x || 0), y: (a.y || 0) - (b.y || 0), z: (a.z || 0) - (b.z || 0) }),
  scale: (a, s) => ({ x: (a.x || 0) * s, y: (a.y || 0) * s, z: (a.z || 0) * s }),
  length: (a) => Math.hypot(a.x || 0, a.y || 0, a.z || 0),
  dot: (a, b) => (a.x || 0) * (b.x || 0) + (a.y || 0) * (b.y || 0) + (a.z || 0) * (b.z || 0),
  normalize: (a) => {
    const l = Math.hypot(a.x || 0, a.y || 0, a.z || 0) || 1
    return { x: (a.x || 0) / l, y: (a.y || 0) / l, z: (a.z || 0) / l }
  },
  mix: (a, b, t) => ({
    x: (a.x || 0) + ((b.x || 0) - (a.x || 0)) * t,
    y: (a.y || 0) + ((b.y || 0) - (a.y || 0)) * t,
    z: (a.z || 0) + ((b.z || 0) - (a.z || 0)) * t,
  }),
  // 以下两个是官方 jsmodules/wevector.js 的全部导出，语义照抄（单位：度）。
  // Free Cam（3281559867）`180 + WEVector.vectorAngle2(new Vec2(dx, dz))` 是**单参**；
  // 圆周排布模板（21 张）`new Vec3(WEVector.angleVector2(angle)).multiply(r)`。
  vectorAngle2: (d) => Math.atan2(d.y || 0, d.x || 0) * VEC_R2D,
  angleVector2: (angle) => new Vec2(Math.cos(angle * VEC_D2R), Math.sin(angle * VEC_D2R)),
}

// [we-scene patch] WE 的媒体播放状态枚举。取值由语料反推确定：
// 2938612768 的 `碟盘.angles` 脚本写 `state==0 → 不转 / state==1 → 旋转`，
// 与 WE 文档的 STOPPED/PLAYING/PAUSED 顺序一致。
// 全库 111 处脚本直接裸用这个名字（`MediaPlaybackEvent.PLAYBACK_PLAYING`）。
const MEDIA_PLAYBACK_EVENT = Object.freeze({
  PLAYBACK_STOPPED: 0,
  PLAYBACK_PLAYING: 1,
  PLAYBACK_PAUSED: 2,
})

// 媒体事件进沙箱前把颜色等向量字段换成沙箱 Vec3。宿主侧颜色来自 media.js 的
// MediaVec3 / 公共 API 的 Color，方法面都不全：11 张壁纸的封面主色渐变写
// `oldColor.mix(event.primaryColor, t)`，拿到它们会 TypeError。
const scriptMediaEvents = new WeakMap()
function toScriptMediaEvent(event) {
  if (!event || typeof event !== 'object') return event
  let out = scriptMediaEvents.get(event)
  if (out) return out
  out = { ...event }
  for (const k of Object.keys(out)) {
    const v = out[k]
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Vec3) && typeof v.x === 'number') {
      out[k] = new Vec3(v.x, v.y, v.z)
    }
  }
  scriptMediaEvents.set(event, out)
  return out
}

// [we-scene patch] 媒体回调名。两个沙箱都要收集并暴露给宿主派发。
// 前四个是 WE 原生；mediaLyricsChanged 是本仓库的自定义扩展（见 render/media.js）。
const MEDIA_CALLBACKS = [
  'mediaPropertiesChanged', 'mediaThumbnailChanged', 'mediaPlaybackChanged',
  'mediaTimelineChanged', 'mediaStatusChanged', 'mediaLyricsChanged',
]

// [we-scene patch] 沙箱形参名。脚本顶层若用 var/let/const 声明同名标识符，
// 拼进 new Function 体后就是「形参已声明」的 SyntaxError，**整个脚本报废**。
// 全库实测撞名 389 份脚本（scriptProperties 386 / window 2 / self 1），
// 占 883 份脚本的 44%、涉及 68 个壁纸 —— 而 `export let scriptProperties =
// createScriptProperties()...` 正是 WE 官方模板的标准写法。
//
// [we-scene patch] P1-3：这是**沙箱形参的唯一真源**。三处入口全部由它展开 ——
//   ① `SANDBOX_PARAM_DECL_RE` 的名字串（顶层同名声明降级为赋值）；
//   ② `evalTextScript` 的 `new Function(...)` 形参；
//   ③ `evalObjectScript` 的 `new Function(...)` 形参。
// 此前是三份手抄清单 + 两份手抄实参表，历史上失同步产生过 44% 脚本 SyntaxError
// 事故；本轮实测到的真缺陷是文字侧漏了 `thisObject`（顶层 `var thisObject` 被
// DECL_RE 剥成对未声明标识符的赋值 → 严格模式 ReferenceError → 整段返回 null，
// 而 checkSceneScript 用 42 形参编译还说 ok）。新增名字只改这一处。
export const SANDBOX_PARAM_NAMES = [
  'scriptProperties', 'engine', 'WEMath', 'WEColor', 'WEVector', 'createScriptProperties', 'shared',
  'console', 'process', 'globalThis', 'self', 'window', 'document', 'require', 'module', 'exports',
  'fetch', 'XMLHttpRequest', 'Worker', 'importScripts', 'location', 'navigator',
  'alert', 'confirm', 'prompt', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  'requestAnimationFrame', 'cancelAnimationFrame', 'performance', 'Function',
  'Vec3', 'Vec2', 'Vec4', 'input', 'thisLayer', 'thisScene', 'thisObject', 'localStorage',
  // [we-scene patch] 媒体播放状态枚举。全库 111 处脚本裸用
  // `MediaPlaybackEvent.PLAYBACK_PLAYING` 之类做状态比较，不注入会 ReferenceError
  // 熔断（三振后整个 update 停摆）。既然进了形参表，就必须同时列在这里，
  // 否则脚本顶层若声明同名变量会 SyntaxError 报废整个脚本。
  'MediaPlaybackEvent',
]

/**
 * [we-scene patch] 把声明表排成某个沙箱的形参序列。
 *
 * 形参表的**顺序本身是一份数据**：实参表按位置对齐，一旦顺序不同而实参没跟着换，
 * 不会有任何语法错误 —— 只是静默绑错（例如 localStorage 拿到 MediaPlaybackEvent）。
 * 所以这里表达的是「本沙箱的形参序列」，而不是「从名字集合里筛出子集」：
 * `head` 里的名字提到第 3 位起（脚本惯用前几个位置），`tail` 里的名字沉到末位，
 * 其余保持声明表原序。两个数组都必须是声明表的子集（新增的名字只需进声明表）。
 */
function arrangeSandboxParams(head, tail) {
  const moved = new Set([...head, ...tail])
  const rest = SANDBOX_PARAM_NAMES.filter((n) => !moved.has(n))
  return [...rest.slice(0, 2), ...head, ...rest.slice(2), ...tail]
}

// 文字沙箱的形参序列：`thisLayer/thisScene` 提到第 3/4 位（紧跟 engine），
// `localStorage` 沉到末位。与声明表**名字集合相同、顺序不同**。
export const TEXT_SANDBOX_PARAM_NAMES = arrangeSandboxParams(['thisLayer', 'thisScene'], ['localStorage'])

// 行内空白：JS 把 NBSP/全角空格/BOM 都当空白，富文本编辑器粘贴来的脚本常带 NBSP
//（9 张壁纸的 `export\u00a0var scriptProperties` 因只认 [ \t] 而没被剥，整段 SyntaxError）。
const HWS = '[ \\t\\u00a0\\u3000\\ufeff]'
const SANDBOX_PARAM_DECL_RE = new RegExp(
  `(^${HWS}*|;|\\})${HWS}*(?:var|let|const)${HWS}+(?=(?:${SANDBOX_PARAM_NAMES.join('|')})\\b)`,
  'gm',
)
const IMPORT_STAR_RE = new RegExp(`\\bimport\\s*\\*\\s*as\\s+(\\w+)\\s+from\\s*['"]([^'"]+)['"]\\s*;?`, 'g')
const IMPORT_LINE_RE = new RegExp(`(^${HWS}*|;|\\})${HWS}*import\\s+(?:[^;'"]+\\s+from\\s+)?['"][^'"]*['"];?${HWS}*`, 'gm')
const EXPORT_DECL_RE = new RegExp(`(^${HWS}*|;|\\})${HWS}*export${HWS}+(?=(?:async${HWS}+)?function\\b|(?:var|let|const)\\b)`, 'gm')

const WE_IMPORT_MODULES = { WEMath: true, WEColor: true, WEVector: true }

/**
 * [we-scene patch] ES module → new Function 体：剥 import/export，并把「与沙箱形参
 * 撞名的顶层声明」降级为**赋值**（去掉 var/let/const）。降级而非改名的理由：
 * 脚本后续读的就是 `scriptProperties.xxx`，赋值到形参上语义完全正确 ——
 * 形参已由宿主传入 scene 侧的属性值，脚本的 createScriptProperties() 链只是补缺省，
 * 与既有「scene 值优先、add* 补缺省」的策略一致。
 *
 * `import * as WEMath from 'WEMath'` 剥掉后靠同名形参提供。混淆器会压成
 * `import*as _0xab from'WEMath'`（无空格、别名≠模块名）—— 旧正则要求 `import\s+`
 * 和 `from\s+'`，剥不掉就 SyntaxError「Cannot use import statement outside a module」。
 * 2887099508 菜单/安全模式/支持 Tim 等 20+ 段全是这个形态。别名必须绑到对应库，
 * 只删 import 的话 `_0xab.mix` 会 ReferenceError。
 *
 * combo 选项在 project.json 里是整数字符串（"1"/"21"），脚本可见值被收成
 * number（3396722575 `switch { case 21 }`）。作者按 JSON 字面量写 `=== '1'`
 * 时，挂载 applyUserProperties 全量传入会让 `1 === '1'` 失败。
 * 3791967416 因此关掉跟鼠标的「蓝/黑」，打开钉在 0.5 0.5 的「蓝固定」——
 * 光斑看起来永远停在脸中央。全库目前仅这一处 `=== '数字'`。
 * `rewriteComboStringEq` 把对整数字符串字面量的 ===/!== 降成 ==/!=：
 * `1 == '1'` 成立，`switch(case 21)` 不受影响。
 */
export function rewriteComboStringEq(src) {
  if (typeof src !== 'string') return src
  return src.replace(/([!=])==(\s*)(['"])(-?\d+)\3/g, '$1=$2$3$4$3')
}

function scriptToFunctionBody(script) {
  return rewriteComboStringEq(script)
    .replace(IMPORT_STAR_RE, (_, alias, spec) => {
      // 混淆器把模块名写成转义串（3463692991：'\x57\x45\x4d\x61\x74\x68' = WEMath）
      const mod = String(spec).replace(/\\x([0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})/g, (_m, h, u) =>
        String.fromCharCode(parseInt(h || u, 16)))
      if (WE_IMPORT_MODULES[mod]) {
        return alias === mod ? '' : `var ${alias} = ${mod};`
      }
      return `var ${alias} = {};`
    })
    .replace(IMPORT_LINE_RE, '$1')
    .replace(EXPORT_DECL_RE, '$1')
    .replace(SANDBOX_PARAM_DECL_RE, '$1')
}

// [we-scene patch] 两个沙箱拼进 new Function 的前缀（与 evalTextScript / evalObjectScript 一致）。
const SANDBOX_PRELUDE = '"use strict";\nvar localstorage = localStorage;\n'
// V8 给 new Function 体加 2 行函数头，再加 SANDBOX_PRELUDE 的 2 行：
// 运行期栈里 `<anonymous>:N` 的 N - 4 = 脚本源码行号（transform 不增删行）。
const SANDBOX_LINE_OFFSET = 4

/** 可被宿主派发的脚本入口（判据同 evalObjectScript 的闸门） */
export const SCRIPT_ENTRY_NAMES = Object.freeze([
  'update', 'init', 'applyUserProperties',
  'cursorClick', 'cursorEnter', 'cursorLeave', 'cursorDown', 'cursorUp', 'cursorMove',
  ...MEDIA_CALLBACKS, 'animationEvent', 'resizeScreen',
])

/** 运行期错误 → 脚本源码行号（取不到返回 null） */
export function scriptErrorLine(err) {
  const stack = err && err.stack ? String(err.stack).split('\n') : []
  const where = stack.find((l) => /<anonymous>:\d+/.test(l)) || ''
  const n = Number((where.match(/<anonymous>:(\d+)/) || [])[1])
  return Number.isFinite(n) && n > SANDBOX_LINE_OFFSET ? n - SANDBOX_LINE_OFFSET : null
}

function compileSandboxBody(script) {
  // 只编译不调用：顶层代码一行都不执行
  // eslint-disable-next-line no-new-func
  new Function(...SANDBOX_PARAM_NAMES, SANDBOX_PRELUDE + scriptToFunctionBody(script))
}

/**
 * [we-scene patch] 编辑器脚本面板（EDITOR-PLAN W8）的语法预检：与沙箱同一 transform、
 * 同一形参表、同为严格模式，**只编译不执行**。V8 的 SyntaxError 不带位置，
 * 出错行靠「报同一条错误的最短行前缀」二分得到（前缀也走 transform，行号即作者原文行号）。
 * entries = 能被宿主派发的入口；为空且不读 engine 时钟时脚本会被闸门丢弃（noEntry）。
 */
export function checkSceneScript(script) {
  if (typeof script !== 'string') return { ok: false, message: 'script must be a string', line: null, entries: [], noEntry: true }
  try {
    compileSandboxBody(script)
  } catch (e) {
    const message = String((e && e.message) || e)
    const lines = script.split('\n')
    const same = (k) => {
      try {
        compileSandboxBody(lines.slice(0, k).join('\n'))
        return false
      } catch (x) {
        return String((x && x.message) || x) === message
      }
    }
    let lo = 1
    let hi = lines.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (same(mid)) hi = mid
      else lo = mid + 1
    }
    return { ok: false, message, line: lo, entries: [], noEntry: false }
  }
  const body = scriptToFunctionBody(script)
  const entries = SCRIPT_ENTRY_NAMES.filter((n) =>
    new RegExp(`\\bfunction\\s*\\*?\\s*${n}\\s*\\(|\\b(?:var|let|const)\\s+${n}\\s*=`).test(body))
  const usesClock = /\bengine\s*\.\s*(runtime|frametime)\b/.test(body)
  return { ok: true, message: '', line: null, entries, noEntry: !entries.length && !usesClock }
}

/**
 * [we-scene patch] WE 语义：visible 属性脚本返回 **number 时折叠成 bool**
 *（≠ 0 = 可见）。淡出计时器脚本把同一份 `update(value) → mix(value, 0, …)`
 * 同时挂在效果 visible 与 alpha 常量上（3233141951 中音条0上/下），
 * 淡出完成时返回精确 0 —— 作者意图明确是「淡完后隐藏」。
 * undefined / NaN / 其它形状返回 undefined（宿主保持不变，防止脏值隐藏图层）。
 */
export function foldVisibleReturn(ret) {
  if (typeof ret === 'boolean') return ret
  if (typeof ret === 'number' && Number.isFinite(ret)) return ret !== 0
  return undefined
}

/**
 * [we-scene patch] registerAudioBuffers 的分辨率入参：正数取 1..64 钳位；
 * 无效（undefined/NaN/0，如 3163060610 作者脚本的混淆残留
 * `engine.AUDIO_RESOtime_switchingION_16` = undefined）按 WE 缺省给 64 ——
 * 钳到 1 会让 `average[4]` 越界成 undefined，smoothValue 积分出 NaN，
 * 整条音频响应链静默死（封面 strength 常量永远被拒收，停在快照 1）。
 */
function audioBufferSize(n) {
  const raw = Math.floor(Number(n))
  return Number.isFinite(raw) && raw >= 1 ? Math.min(64, raw) : 64
}

/** 从 text.scriptproperties 取属性值：容错 {user,value} 包装（离线校验路径未经 parseScene 解引用） */function propValue(v) {
  if (v !== null && typeof v === 'object' && 'value' in v) return v.value
  return v
}

/**
 * [we-scene patch] `add*` 声明的属性缺省值。除 addCombo 外都是「取 options.value」
 * —— 官方 createScriptProperties 的实现（仓内 `local-assets/scripts/jsclasses/
 * baseclasses.js:1443`，与随包 `assets/scripts/jsclasses/baseclasses.js` 逐字节相同）
 * 每个 addXxx 都写 `vars[options.name] = options.value`，**只有 addCombo 例外**：
 *   addCombo: function(options){ vars[options.name] = options.options[0].value; … }
 * 即「脚本声明里没写 value 时，combo 的初值是第一个选项」。此前本仓对 combo 也读
 * `def.value`，作者按官方写法省略 value 时脚本拿到 undefined（`switch(scriptProperties.x)`
 * 落到 default 分支、显示态与 WE 不一致），且用户属性面板的首项并未被选中过。
 * 只对 addCombo 生效：addText/addSlider/addColor 的缺省值就是 options.value，
 * 按首项猜测会误伤（addText 的 options 是标签不是选项）。
 */
function declaredDefault(methodName, def) {
  if (methodName === 'addCombo' && def.value === undefined) {
    const opts = Array.isArray(def.options) ? def.options : []
    const first = opts[0]
    if (first !== null && typeof first === 'object' && 'value' in first) return first.value
    if (first !== undefined && first !== null && typeof first !== 'object') return first
  }
  return propValue(def.value)
}

/**
 * [we-scene patch] `addColor({...})` / `addVec*(...)` 声明的脚本属性，scene.json 里
 * 存的是**颜色字符串**（"0.96 0.96 0.63"，与图层 color 字段同形态），而 WE 运行时
 * 交给脚本的是 Vec3。此前原样透传，3694771168 的时钟组脚本
 * `shared.jpTime_color = scriptProperties.textColor_jpTime` 拿到字符串后：
 *   - 对象字段 color 的回写只收带 .x/.y 的对象，字符串被打回 scene.json 快照
 *     "0 0 0" ⇒ 整块时钟文字恒黑；
 *   - 效果常量 Hole Color 同样被 constShapeOk 打回 "0 0 0" ⇒ 方块是纯黑。
 * 按声明类型就地转成 Vec3，与 WE 对齐（颜色字符串只在这两个 addXxx 通道里出现，
 * 不做全局猜测，避免误伤 addText 的普通文本属性）。
 */
function coerceVec3Prop(methodName, cur) {
  if (!/^add(?:Vec\d*|Color|Vector)/.test(methodName)) return cur
  if (typeof cur !== 'string') return cur
  const parts = cur.trim().split(/[\s,]+/).filter(Boolean)
  if (parts.length < 2 || parts.length > 4) return cur
  const n = parts.map(Number)
  if (n.some((x) => !Number.isFinite(x))) return cur
  return makeVec3([n[0], n[1], n[2] || 0])
}

/** 声明类型落在 Vec/Color 上的属性：scene 字符串 → Vec3（活属性保留读现值语义）。 */
function applyDeclaredType(spValues, methodName, name) {
  const cur = spValues[name]
  const next = coerceVec3Prop(methodName, cur)
  if (next === cur) return
  const desc = Object.getOwnPropertyDescriptor(spValues, name)
  if (desc && desc.get) {
    const raw = desc.get
    Object.defineProperty(spValues, name, {
      enumerable: true,
      configurable: true,
      get() {
        return coerceVec3Prop(methodName, raw.call(spValues))
      },
      set: desc.set,
    })
  } else {
    spValues[name] = next
  }
}

/**
 * [we-scene patch] WE 的 engine.isRunningInEditor：官方语料里既有按布尔读的，
 * 也有按方法调的 —— 3163060610 的「基础脚本」写 `engine.isRunningInEditor()`，
 * 它 TypeError 后 shared.CAniClass / CAniTaskListClass / eventDispatcher 全部
 * 装不上，整张壁纸 155 个脚本连锁失败（调度框架从没活过）。
 * 对偶形态：可当函数调，也可当布尔读（!flag / flag && x / flag === true 都成立）。
 */
function dualFlag(v) {
  const b = !!v
  return Object.assign(() => b, {
    valueOf() {
      return b
    },
    toString() {
      return b ? 'true' : 'false'
    },
  })
}

/**
 * [we-scene patch] WE 的 scriptProperties 是活代理，永远读用户属性现值：
 * `{user: 属性名, value: 快照}` 包装定义成活属性（getter 读 userProps[v.user]，
 * getter 读 userProps[v.user]，缺失或悬空（作者漏发属性，如 3233141951
 * 时钟的 `_24`，WE 同样吃快照）退回场景快照；setter 存会话级覆写（脚本
 * 会写回自己声明的滑条，如拖拽脚本 `scriptProperties.weizhix = …`）。
 *
 * 此前对象路径只在 eval 时解一次（热更失效）、文字路径根本不解（恒快照）：
 * 拖拽边界开关 newproperty30 热更后脚本读到旧值。非绑定键仍是普通数据属性。
 */
function defineLiveScriptProp(spValues, key, v, userProps) {
  if (v !== null && typeof v === 'object' && typeof v.user === 'string') {
    const fallback = propValue(v)
    let override
    let hasOverride = false
    Object.defineProperty(spValues, key, {
      enumerable: true,
      configurable: true,
      get() {
        if (hasOverride) return override
        const live = userProps ? userProps[v.user] : undefined
        return live !== undefined ? live : fallback
      },
      set(nv) {
        override = nv
        hasOverride = true
      },
    })
  } else {
    spValues[key] = propValue(v)
  }
}

/**
 * engine.canvasSize 统一成 WE 的向量形态（.x/.y）。
 *
 * WE 的 engine.canvasSize 是带 .x/.y 的向量；本仓宿主一律传 {width,height}
 * （scene.json 的 orthogonalprojection）。直接成员访问 `canvasSize.x` 拿到
 * undefined → 脚本算出 NaN → 宿主写回 `NaN || 0` 把字段塌成 0：
 * 3790399458 三个文字层 origin 全部塌到世界原点（左下角叠字、被底边裁掉）。
 * 本地库 167 张里 15 张含此访问形态。四键并存，.x/.y 直接访问、
 * new Vec3(canvasSize) 的 x||width、divide/multiply 的 v.x 路径全部兼容
 * ——divide/multiply 读 v.x，修复前同样是 NaN，此处一并修好。
 *
 * 2026-09-15 补：光有四键还不够——WE 的 canvasSize 本身就是向量，作者会把
 * **方法调用在它自己身上**：2890473419 透视模板 `engine.canvasSize.divide(response)`
 * （10 个图层共用），普通对象没有 .divide → 每帧 TypeError → errCount=3 熔断，
 * 整组 3D 倾斜动画全灭。改成返回真正的 Vec3，再补 width/height 别名键。
 */
function engineCanvasSize(cs) {
  const src = cs || { width: 1920, height: 1080 }
  if (typeof src.divide === 'function' && src.x !== undefined) return src
  const v = new Vec3(
    src.x !== undefined ? src.x : src.width || 0,
    src.y !== undefined ? src.y : src.height || 0,
    0,
  )
  v.width = v.x
  v.height = v.y
  return v
}

/**
 * 求值 WE 文字脚本，返回沙箱；脚本解析/执行失败返回 null（调用方回退静态文本）。
 * @param script text.script 源码
 * @param scriptprops scene.json 的 text.scriptproperties（值或 {user,value} 包装）
 * @param opts { text, font, pointsize, color, angles, origin, scale,
 *               canvasSize, userProperties, getLayerText(name): string }
 */
const SANDBOX_ACTIVE_CTX_STACK = Symbol.for('we.sandbox.ctxStack')
const SANDBOX_CTX_POSTLUDE =
  '\nfunction __wwgl_ctx_layer__(){return (shared&&shared.__wwglCtx&&shared.__wwglCtx.layer)||thisLayer}' +
  '\nfunction __wwgl_ctx_obj__(){return (shared&&shared.__wwglCtx&&shared.__wwglCtx.obj)||thisObject}'

function ensureSharedCtxGetter(shared) {
  if (!shared || typeof shared !== 'object') return null
  if (!Object.isExtensible(shared)) {
    return Array.isArray(shared[SANDBOX_ACTIVE_CTX_STACK]) ? shared[SANDBOX_ACTIVE_CTX_STACK] : null
  }
  if (!Array.isArray(shared[SANDBOX_ACTIVE_CTX_STACK])) {
    Object.defineProperty(shared, SANDBOX_ACTIVE_CTX_STACK, {
      enumerable: false,
      configurable: true,
      writable: true,
      value: [],
    })
  }
  if (!Object.prototype.hasOwnProperty.call(shared, '__wwglCtx')) {
    Object.defineProperty(shared, '__wwglCtx', {
      enumerable: false,
      configurable: true,
      get() {
        const st = shared[SANDBOX_ACTIVE_CTX_STACK]
        return st && st.length ? st[st.length - 1] : null
      },
    })
  }
  return shared[SANDBOX_ACTIVE_CTX_STACK]
}

function withSandboxCtx(shared, layer, obj, fn) {
  const stack = ensureSharedCtxGetter(shared)
  if (!stack) return fn()
  stack.push({ layer, obj })
  try {
    return fn()
  } finally {
    stack.pop()
  }
}

function syncSandboxShared(fns, hostShared) {
  if (!fns || typeof fns.__getShared !== 'function' || !hostShared || typeof hostShared !== 'object') return
  const cur = fns.__getShared()
  if (cur !== hostShared) {
    if (cur && typeof cur === 'object' && Object.isExtensible(hostShared)) Object.assign(hostShared, cur)
    if (typeof fns.__setShared === 'function') fns.__setShared(hostShared)
  }
}

function makeConstantObjectProxy(layerProxy, ct) {
  if (!ct || typeof ct.key !== 'string' || typeof ct.set !== 'function') return layerProxy
  return new Proxy(layerProxy, {
    get(t, prop) {
      if (prop === ct.key) return typeof ct.get === 'function' ? ct.get() : undefined
      const v = Reflect.get(t, prop)
      return typeof v === 'function' ? v.bind(t) : v
    },
    set(t, prop, val) {
      if (prop === ct.key) {
        ct.set(val)
        return true
      }
      return Reflect.set(t, prop, val)
    },
  })
}

/**
 * Rewrite bare read references to `thisLayer` / `thisObject` to follow the active
 * caller's dynamic context (`shared.__wwglCtx`) unless the script locally reassigns
 * or binds that identifier (preserving `D1` `var thisObject = ...` semantics).
 */
function rewriteDynamicSandboxRefs(body) {
  if (!body || (!body.includes('thisLayer') && !body.includes('thisObject'))) return body
  const tokens = []
  let q = null
  let tplDepth = 0
  const tplBraceStack = []
  const bracketStack = []
  let prevSig = ''
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (q) {
      if (c === '\\') { i++; continue }
      if (q === '`' && c === '$' && body[i + 1] === '{') {
        q = null
        tplBraceStack.push(tplDepth)
        tplDepth++
        bracketStack.push('{')
        i++
        prevSig = '{'
        continue
      }
      if (c === q) { q = null; prevSig = '"' }
      continue
    }
    if (tplDepth > 0 && c === '}') {
      if (bracketStack.length) bracketStack.pop()
      if (tplDepth - 1 === tplBraceStack[tplBraceStack.length - 1]) {
        tplBraceStack.pop()
        tplDepth--
        q = '`'
        continue
      }
      tplDepth--
      prevSig = '}'
      continue
    }
    if (tplDepth > 0 && c === '{') {
      tplDepth++
      bracketStack.push('{')
      prevSig = '{'
      continue
    }
    if (c === "'" || c === '"' || c === '`') { q = c; continue }
    if (c === '/' && body[i + 1] === '/') {
      while (i < body.length && body[i] !== '\n') i++
      continue
    }
    if (c === '/' && body[i + 1] === '*') {
      i += 2
      while (i < body.length && !(body[i] === '*' && body[i + 1] === '/')) i++
      i++
      continue
    }
    if (c === '/' && /[(,=:[!&|?{};\n]|^$/.test(prevSig)) {
      let j = i + 1
      let inClass = false
      for (; j < body.length; j++) {
        const d = body[j]
        if (d === '\\') { j++; continue }
        if (d === '[') inClass = true
        else if (d === ']') inClass = false
        else if (d === '/' && !inClass) break
        else if (d === '\n') break
      }
      i = j
      prevSig = '/'
      continue
    }
    if (c === '(' || c === '[' || c === '{') {
      bracketStack.push(c)
      prevSig = c
      continue
    }
    if (c === ')' || c === ']' || c === '}') {
      if (bracketStack.length) bracketStack.pop()
      prevSig = c
      continue
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1
      while (j < body.length && /[\w$]/.test(body[j])) j++
      const id = body.slice(i, j)
      if (id === 'thisLayer' || id === 'thisObject') {
        let p = i - 1
        while (p >= 0 && /\s/.test(body[p])) p--
        const chP = p >= 0 ? body[p] : ''
        const isDot = chP === '.'
        let a = j
        while (a < body.length && /\s/.test(body[a])) a++
        const chA = a < body.length ? body[a] : ''
        const isKey = chA === ':'
        const isDeclKw = /\b(?:var|let|const)$/.test(body.slice(Math.max(0, i - 16), p + 1))
        const topBr = bracketStack[bracketStack.length - 1]
        const isObjShorthand = topBr === '{' && (
          (chP === '{' && (chA === ',' || chA === '}' || chA === '=')) ||
          (chP === ',' && (chA === ',' || chA === '}'))
        )
        const isAssign = isDeclKw || (chA === '=' && body[a + 1] !== '=' && body[a + 1] !== '>')
        if (!isDot && !isKey && !isObjShorthand) tokens.push({ start: i, end: j, id, isAssign })
      }
      i = j - 1
      prevSig = id === 'return' || id === 'case' || id === 'typeof' ? '(' : 'a'
      continue
    }
    if (!/\s/.test(c)) prevSig = c
  }
  if (!tokens.length) return body
  const skipLayer = tokens.some((t) => t.id === 'thisLayer' && t.isAssign)
  const skipObject = tokens.some((t) => t.id === 'thisObject' && t.isAssign)
  let out = ''
  let last = 0
  for (const t of tokens) {
    if (t.isAssign || (t.id === 'thisLayer' && skipLayer) || (t.id === 'thisObject' && skipObject)) continue
    out += body.slice(last, t.start)
    out += t.id === 'thisLayer'
      ? '__wwgl_ctx_layer__()'
      : '__wwgl_ctx_obj__()'
    last = t.end
  }
  return out + body.slice(last)
}

function wrapSandboxTimers(engine, shared, layer, obj, onAfterCall) {
  const wrap = (rawFn) => (cb, ms, ...args) => {
    if (typeof cb !== 'function') return rawFn(cb, ms)
    return rawFn(() => withSandboxCtx(shared, layer, obj, () => {
      try {
        return cb(...args)
      } finally {
        if (onAfterCall) onAfterCall()
      }
    }), ms)
  }
  engine.setTimeout = wrap(engine.setTimeout)
  engine.setInterval = wrap(engine.setInterval)
}

export function evalTextScript(script, scriptprops, opts = {}) {
  if (typeof script !== 'string' || script.length === 0) return null
  // ES module → 函数体：剥 import / export 声明符。export 不总在行首（压缩过的脚本
  // 形如 `"use strict";export var ...`），故按「前导符 + export + 声明关键字」全局匹配，
  // 前导符保留。import 按完整语法剥（import 'x' / import * as X from 'x'）。
  const body = scriptToFunctionBody(script)
  // [we-scene patch] 「引擎层」脚本判据：无 export、只在顶层往 shared 上装 helper，
  // 而 helper 里读 engine.runtime/frametime（3786330502 的 createAnimation/
  // updateAnimation 就是这种形态）。正则与对象侧（evalObjectScript 的
  // `usesEngineClock`）**逐字相同**，两侧要一起对读。该族必须同时出现在下面两处：
  //   ① 快速短路（否则 body===script 且无 update/resizeScreen 的这类脚本在这里就被丢，
  //      后面的闸门根本收不到它）；
  //   ② 闸门族（否则即使过了短路，也会在建沙箱那一步被整个丢弃）。
  // 光有这两处还不算修好：宿主 scene-mount.ts 的 updateTexts 必须**按沙箱**回填
  // engine.runtime（此前嵌在 hasUpdate 分支内 ⇒ 这类脚本 runtime 恒 0 ⇒ helper 里
  // `engine.runtime - stateChangeTime >= delay` 恒不成立 ⇒ 画面不动，且无任何报错）。
  const usesEngineClock = /\bengine\s*\.\s*(runtime|frametime)\b/.test(body)
  // 快速短路：scriptToFunctionBody 未剥掉任何 export（body===script）时，只有
  // 含 update 的才可能是有效脚本——但 resizeScreen 纯钩子脚本（无 update，
  // 3396722575 自适应缩放模板）也要放行，否则下面的第五闸门族永远收不到它。
  // usesEngineClock 同理放行（引擎层脚本，见上）。
  if (body === script && script.indexOf('update') < 0 && script.indexOf('resizeScreen') < 0 && !usesEngineClock) return null

  // scriptProperties：scene 值优先，createScriptProperties 的 add* 只补缺省。
  // 声明链在模块体执行时立刻跑完并 finish()，返回的就是这个对象 —— update() 闭包
  // 捕获的是参数绑定，此后对它的原地增补对脚本可见。
  const spValues = {}
  if (scriptprops && typeof scriptprops === 'object') {
    // 文字路径此前只 unwrap .value（恒快照）：user 绑定键同样走活代理。
    for (const [k, v] of Object.entries(scriptprops)) defineLiveScriptProp(spValues, k, v, opts.userProperties)
  }
  // builder 目标必须是函数：createScriptProperties() 是调用（apply 返回自身），
  // .addXxx(...) 走 get 陷阱。add* 只补声明默认值，scene 传入的值优先。
  const builder = new Proxy(() => builder, {
    apply() {
      return builder
    },
    get(_t, name) {
      if (name === 'finish') return () => spValues
      if (typeof name === 'string' && ADD_METHOD_RE.test(name)) {
        return (def) => {
          if (def && typeof def === 'object' && typeof def.name === 'string') {
            if (!(def.name in spValues)) {
              spValues[def.name] = declaredDefault(name, def)
            } else {
              // scene 值已存在（含 {user,value} 包装解出的快照）：按声明类型补转换
              applyDeclaredType(spValues, name, def.name)
            }
          }
          return builder
        }
      }
      return undefined
    },
  })

  const thisLayer = {
    // [we-scene patch] update 的 value 链从**空串**起步（脚本有 update 时才如此，
    // 见下方 fns 解析后的回填）：场景静态文本只是脚本产出前的占位显示，不进
    // value 链。打字机模板（全库 3 张 / 7 处脚本，3786330502 / 3395777145 /
    // 3789617659）隐含「index===0 时 value 必为空」的前提做「不删字直接打」，
    // 给它静态占位文本会打出「Wallpaper Music夜」并永久卡死 —— 3395777145 的
    // 官方预览图里是干干净净的完整歌名，证明 WE 的 value 链就是空串起步。
    // init(value) 仍由宿主传静态文本（scene-mount deferredTextInits），不受影响。
    text: opts.text !== undefined && opts.text !== null ? String(opts.text) : '',
    font: opts.font || '',
    pointsize: opts.pointsize || 24,
    color: (opts.color || [1, 1, 1]).slice(),
    angles: (opts.angles || [0, 0, 0]).slice(),
    scale: (opts.scale || [1, 1, 1]).slice(),
    visible: opts.visible !== false,
    // origin 需支持 add/subtract 链式向量运算（歌曲标题脚本等 2 处用到）
    origin: makeVec3(opts.origin || [0, 0, 0]),
  }
  // [we-scene patch] text/pointsize/font 三字段在宿主给了 opts.layer 时**写穿到
  // 真图层**（2938612768 时钟缩字）：pointsize 等字段脚本走对象沙箱代理，写的是
  // layer.textPointsize；而绘制 key 读的是本沙箱快照 —— 两边不同源，缩字脚本
  // （shared.a 展开时 30→21）永远画不上去，时钟保持 30 号宽出 535px 间隙、压上
  // 署名。写穿后两条通道同源，媒体回调（mediaPropertiesChanged 改 pointsize/font，
  // 见文件头第 22 行注释）也落到真图层，与 WE 单一图层属性语义一致。
  // 离线 verifier 不传 layer，保持原快照行为。
  if (opts.layer && typeof opts.layer === 'object') {
    const L = opts.layer
    const snap = { text: thisLayer.text, pointsize: thisLayer.pointsize, font: thisLayer.font }
    Object.defineProperty(thisLayer, 'text', {
      get: () => (L.text !== undefined && L.text !== null ? String(L.text) : snap.text),
      set: (v) => {
        if (typeof v === 'boolean') return // 与对象代理同款：bool 不是文本
        const s = v == null ? '' : String(v)
        L.text = s
        snap.text = s
      },
      enumerable: true,
      configurable: true,
    })
    Object.defineProperty(thisLayer, 'pointsize', {
      get: () => Number(L.textPointsize) || snap.pointsize,
      set: (v) => {
        const n = Number(v) || 24
        L.textPointsize = n
        snap.pointsize = n
      },
      enumerable: true,
      configurable: true,
    })
    Object.defineProperty(thisLayer, 'font', {
      get: () => (L.textFont ? String(L.textFont) : snap.font),
      set: (v) => {
        const s = String(v || '')
        L.textFont = s
        snap.font = s
      },
      enumerable: true,
      configurable: true,
    })
    // 文字层同为 ILayer：getParent/getChildren/getEffect/getAnimation… 借对象代理的实现
    // （3802432712 的 Song Title 在 text 脚本里 `thisLayer.getParent()`）。只补方法，
    // 不覆盖上面的快照/写穿字段。
    const objProxy = makeObjectLayerProxy(L, opts)
    for (const k of Object.getOwnPropertyNames(objProxy)) {
      if (k in thisLayer) continue
      const d = Object.getOwnPropertyDescriptor(objProxy, k)
      if (d && typeof d.value === 'function') thisLayer[k] = d.value
    }
  }
  const engine = {
    // [we-scene patch] registerAsset 必须把路径**原样返回**：脚本拿到的返回值
    // 会直接喂给 thisScene.createLayer（1712475860 的金币 coinget）。
    // 旧 no-op 返回 undefined → createLayer(undefined) 造出无贴图空层，金币永远不显示。
    registerAsset: (p) => p,
    frametime: 1 / 60,
    runtime: 0,
    canvasSize: engineCanvasSize(opts.canvasSize),
    // [we-scene patch] engine.screenResolution（全库 10 处 / 2 壁纸）：
    // 屏幕**像素**尺寸，脚本用它把 input.cursorScreenPosition 归一化
    // （3791967416 除它得 [0,1]；3509243656 减半屏得 [-1,1]）。
    // 缺它则那两个壁纸的指针换算全部除以 undefined → NaN。
    screenResolution: opts.screenResolution || { x: 1920, y: 1080 },
    // [we-scene patch] engine.timeOfDay（全库 14 处）：一天中的时刻 [0,1)，
    // 与 shader 侧的 g_Daytime 同源。
    timeOfDay: typeof opts.timeOfDay === 'number' ? opts.timeOfDay : 0,
    userProperties: opts.userProperties || {},
    // [we-scene patch] WE 音频分辨率常量（对象脚本 audio 条用
    // engine.AUDIO_RESOLUTION_16 作 registerAudioBuffers 的实参）
    AUDIO_RESOLUTION_16: 16,
    AUDIO_RESOLUTION_32: 32,
    AUDIO_RESOLUTION_64: 64,
    // [we-scene patch] engine.setTimeout / clearTimeout（全库 38 / 2 处）：
    // 3791967416 的点击缩放动画靠它做延时回弹。宿主可注入自己的实现（把回调挂到
    // 帧循环上，避免标签页节流时定时器与渲染脱节）；未注入时用宿主环境的原生实现。
    // 注意**不能**把宿主全局 setTimeout 直接暴露给脚本作用域（沙箱把它遮成
    // undefined），只能经 engine 这个受控出口给。
    setTimeout: opts.setTimeout || defaultEngineTimer,
    clearTimeout: opts.clearTimeout || (() => {}),
    setInterval: opts.setInterval || defaultEngineTimer,
    clearInterval: opts.clearInterval || (() => {}),
    openUserShortcut: opts.openUserShortcut || (() => {}),
    isRunningInEditor: dualFlag(opts.isRunningInEditor),
    isScreensaver: !!opts.isScreensaver,
  }
  applyEngineHost(engine, opts)
  // [we-scene patch] WE 音频接口：engine.registerAudioBuffers(n) → { left, right, average }。
  // 语料 31 个壁纸的脚本用它做文本随节拍缩放/变色（"Must be 16, 32 or 64 per channel"）。
  // 返回的数组由宿主每帧就地重填（audioViews 注册表按 n 共享一份），脚本求值时读到的
  // 即最新频谱快照。宿主未提供音频时保持全 0（与 WE 无音乐播放时的表现一致）。
  const audioViews = opts.audioViews
  engine.registerAudioBuffers = (n) => {
    const k = audioBufferSize(n)
    let v = audioViews ? audioViews.get(k) : undefined
    if (!v) {
      v = {
        left: new Float32Array(k),
        right: new Float32Array(k),
        average: new Float32Array(k),
      }
      if (audioViews) audioViews.set(k, v)
    }
    return v
  }
  const thisScene = {
    getLayer(name) {
      const t = opts.getLayerText ? opts.getLayerText(String(name)) : undefined
      return { text: t !== undefined && t !== null ? String(t) : '' }
    },
    // WE 支持脚本运行时建层（官方 3D 时钟阴影脚本用它造影子层）。渲染器不支持
    // 动态建层：返回一个可写属性的哑层，脚本逻辑照常走完，影子层内容被忽略 ——
    // 主文本正确，动态影子降级为无。
    createLayer(def) {
      void def
      return {
        text: '', visible: false, color: [0, 0, 0], alpha: 1,
        pointsize: opts.pointsize || 24, font: opts.font || '',
        origin: makeVec3(opts.origin || [0, 0, 0]),
        angles: [0, 0, 0], scale: [1, 1, 1],
      }
    },
    sortLayer: () => {},
    getLayerIndex: () => 0,
  }
  // shared：WE 的跨脚本共享状态对象（同场景全部文字脚本共用一份，一脚本写、其它读）
  const shared = opts.shared || {}
  ensureSharedCtxGetter(shared)
  let fns
  wrapSandboxTimers(engine, shared, thisLayer, thisLayer, () => syncSandboxShared(fns, shared))
  // 消毒全局对象：globalThis/self/window 都指向它。语料里的反调试脚本会
  // `(function(){return this})()` 或 `window` 找全局再覆写 console —— 拿到的是这份
  // 每次求值独立的 sterile 对象，宿主全局不可达、覆写也不外泄。
  const sandboxGlobal = { console: makeSandboxConsole() }
  // [we-scene patch] input 由宿主注入共享视图（每帧就地重填），未注入时退化为全 0
  const input = makeInput(opts.inputView)

  const execBody = rewriteDynamicSandboxRefs(body)
  const ctxStack = ensureSharedCtxGetter(shared)
  if (ctxStack) ctxStack.push({ layer: thisLayer, obj: thisLayer })
  try {
    // 宿主全局一律用参数遮蔽：脚本跑在 new Function 的全局作用域里，能摸到
    // window/document/console/process 等。实测语料里有反调试脚本把 console.log
    // 整个换成 no-op，污染宿主；这里除 console（给静音副本）外全部遮成 undefined。
    // Function/eval 无法遮蔽（保留字语义），属已知边界：WE 本身也是全信任执行脚本。
    const factory = new Function(
      // [we-scene patch] P1-3：形参不再手抄。名字与顺序都来自单一真源
      // TEXT_SANDBOX_PARAM_NAMES（= 声明表把 thisLayer/thisScene 提到第 3/4 位、
      // localStorage 沉到末位），实参表必须逐位对齐下面这 42 个位置。
      ...TEXT_SANDBOX_PARAM_NAMES,
      // [we-scene patch] 别名注入：2955378002 的脚本把 localStorage 写成小写
      // `localstorage`（作者笔误），WE 侧可运行而这里会 ReferenceError 熔断该入口。
      '"use strict";\nvar localstorage = localStorage;\n' + execBody +
      '\n;return {' +
      'update: typeof update === "function" ? update : null,' +
      'init: typeof init === "function" ? init : null,' +
      'applyUserProperties: typeof applyUserProperties === "function" ? applyUserProperties : null,' +
      // [we-scene patch] WE 的 6 个指针回调。全库 267 处挂钩（Click 89 / Enter 52 /
      // Leave 52 / Down 26 / Up 26 / Move 22，跨 19 个壁纸）—— 这是 WE 场景互动的
      // **主入口**，比 input.cursor*（仅 18 个脚本）大一个数量级。
      // 事件对象只需 { worldPosition: Vec3 }：全库 51 处引用 event.worldPosition，
      // 无一处读 event.button / screenPosition / delta。
      'cursorClick: typeof cursorClick === "function" ? cursorClick : null,' +
      'cursorEnter: typeof cursorEnter === "function" ? cursorEnter : null,' +
      'cursorLeave: typeof cursorLeave === "function" ? cursorLeave : null,' +
      'cursorDown: typeof cursorDown === "function" ? cursorDown : null,' +
      'cursorUp: typeof cursorUp === "function" ? cursorUp : null,' +
      'cursorMove: typeof cursorMove === "function" ? cursorMove : null,' +
      // [we-scene patch] 媒体回调。此前只收了 mediaPropertiesChanged，且收完
      // 没有出口（只在「脚本是否为空」的判据里出现过一次），等于没实现。
      // 歌名/歌手文字层就靠这一条：`export function mediaPropertiesChanged(e){ mediaData = e.title }`
      // 是全库 44 处文字脚本的标准形态。
      MEDIA_CALLBACKS.map((n) => `${n}: typeof ${n} === "function" ? ${n} : null,`).join('') +
      // [we-scene patch] 官方 AnimationEvent 消费口（同对象路径，见那里的注释）。
      'animationEvent: typeof animationEvent === "function" ? animationEvent : null,' +
      // [we-scene patch] resizeScreen(size)（同对象路径；3396722575 自适应缩放）。
      'resizeScreen: typeof resizeScreen === "function" ? resizeScreen : null,' +
      '__getShared: function(){ return shared; },' +
      '__setShared: function(s){ shared = s; },' +
      'dummy_: 0' +
      '};' + SANDBOX_CTX_POSTLUDE,
    )
    fns = factory(
      spValues, wrapEngine(engine), thisLayer, thisScene, WEMATH, WECOLOR, WEVECTOR, builder, shared,
      sandboxGlobal.console, undefined, sandboxGlobal, sandboxGlobal, sandboxGlobal,
      undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      // 裸 setTimeout 系列走引擎计时器（宿主管理、卸载即清）：2955378002 音量条
      // init 里 `setTimeout(() => bar.visible = true, 10)`，遮成 undefined 会熔断
      undefined, undefined, undefined, engine.setTimeout, engine.setInterval, engine.clearTimeout, engine.clearInterval,
      undefined, undefined, undefined, undefined,
      Vec3, Vec2, Vec4, input,
      // [we-scene patch] thisObject ← thisLayer（与对象沙箱同口径：脚本顶层
      // `var thisObject` 在 WE 里就是文字层自身）。此前文字形参表漏了这个名字，
      // 而 SANDBOX_PARAM_DECL_RE 会把它从声明里剥掉 → 严格模式下对未声明标识符
      // 赋值 → ReferenceError → 整段脚本返回 null（checkSceneScript 却还说 ok）。
      thisLayer,
      MEDIA_PLAYBACK_EVENT,
      // [we-scene patch] 文字沙箱也拿按壁纸共享的 localStorage（P1-2）：
      // 此前形参表里没有 localStorage，脚本读它得到的是消毒全局上的 undefined，
      // 「记住状态」类文字脚本（时钟制式记忆）ReferenceError 熔断。
      opts.storage || makeSandboxStorage(),
    )
    syncSandboxShared(fns, shared)
  } catch (e) {
    if (opts.onError) opts.onError(e, 'parse')
    return null
  } finally {
    if (ctxStack) ctxStack.pop()
  }
  const hasMediaHook = !!(fns && MEDIA_CALLBACKS.some((n) => fns[n]))
  // [we-scene patch] 纯 applyUserProperties 脚本也没有 update：2847470774 的颜色常量
  // 只导出 `applyUserProperties(changed){ thisObject.color = shared.accentColor }`，
  // 是属性驱动而非时间驱动。不把它计入判据会在闸门被整个丢弃。
  const hasApplyHook = !!(fns && typeof fns.applyUserProperties === 'function')
  // [we-scene patch] 纯 animationEvent 转发脚本同样没有 update（动画事件是唯一
  // 消费口的官方机制，闸门外丢弃 = 事件到了没人接）。
  const hasAnimEventHook = !!(fns && typeof fns.animationEvent === 'function')
  // [we-scene patch] 第五闸门族：resizeScreen（画布尺寸变化；3396722575 /
  // 3405117965 的 LED 矩阵按画布重排）。首帧也派发一次，因此纯 resize 脚本
  // 没有任何逐帧消费者，不进 update 队列，只在尺寸变化时由宿主调 callResize。
  const hasResizeHook = !!(fns && typeof fns.resizeScreen === 'function')
  // [we-scene patch] 第六闸门族：cursor*（鼠标悬停/按下/拖拽）。文字脚本同样有
  // cursor 回调——3786330502 的悬停显隐按钮就挂在文字层上——而宿主确实会为文字沙箱
  // 登记并派发指针事件：scene-mount.ts 对 textWidgets 逐个 addCursorHook（守卫读的
  // 正是 sandbox.hasCursorHook），派发点在同一文件。此前这一族不在闸门里，纯 cursor
  // 文字脚本（无 update）在建沙箱这一步就被整个丢弃，宿主拿不到句柄，登记表为空，
  // 该层的指针交互整体不存在——且没有任何报错。
  const hasCursorHook = !!(fns && (fns.cursorClick || fns.cursorEnter || fns.cursorLeave ||
    fns.cursorDown || fns.cursorUp || fns.cursorMove))
  // [we-scene patch] 第七闸门族：init（只导出 init 的启动副作用）。宿主对**文字**沙箱
  // 真调 init：装配期 deferredTextInits 末端与热替换路径都会调，返回值是字符串就写回
  // layer.text（scene-mount.ts 两处）。闸门丢弃则这两条路径永远等不到沙箱。
  const hasInitHook = !!(fns && typeof fns.init === 'function')
  // [we-scene patch] 第八闸门族：usesEngineClock（引擎层脚本，见上面快速短路处的定义）。
  // 位置与对象侧闸门**逐字相同**（夹在 apply 与 anim 之间），方便两侧对读。
  // 这一族曾是声明缺口（HOOK_GAP）——task-20 时刻意不放行，因为只修闸门不修宿主回填
  // 等于静默错值；本轮把宿主 scene-mount.ts 的 updateTexts 改成**按沙箱回填**
  // （遍历 textWidgets 而非按 hasUpdate 筛），三处同批修齐才具备放行条件。
  if (!fns || (!fns.update && !hasCursorHook && !hasMediaHook && !hasApplyHook && !usesEngineClock && !hasAnimEventHook && !hasResizeHook && !hasInitHook)) return null
  // [we-scene patch] update 的首帧 value 语义按脚本形态区分：
  //  - 写回式（打字机模板）：update 把入参 value 当作**累积中的当前文本读入**
  //    （addLastChar(value) / handleBlinker(value) / queuedWord===value），返回值
  //    依赖入参；隐含「index===0 时 value 必为空」的前提，store 必须从空串起步，
  //    否则打出「静态占位+新歌名」永久卡死（3786330502）。
  //  - 返回式（时钟/日期 `value=hours+':'+minutes; return value`、麻匪
  //    `return mediaData`）：返回值不读入参，store 保留静态文本由返回值覆盖。
  // 判据是词法分析「形参有没有被**读**」，不是有没有被赋值（两类都会 value=）。
  // 必须先剥注释/字符串/属性键，否则时钟脚本里的 `{value:false}`、`//value==`
  // 会误判（3379996991 的 Clock/Date 曾因此被清空不显示）。
  const updateIsWriteback = (() => {
    if (!fns.update) return false
    const src = Function.prototype.toString.call(fns.update)
    // 只分析函数体（首个 { 到末尾 }），形参声明在签名里、不算「读」
    const bodyStart = src.indexOf('{')
    if (bodyStart < 0) return false
    const params = /\(([^)]*)\)/.exec(src.slice(0, bodyStart))?.[1] || ''
    const paramNames = params.split(',').map((p) => p.trim().split(/[=\s]/)[0]).filter(Boolean)
    if (!paramNames.length) return false
    let code = src.slice(bodyStart + 1, src.lastIndexOf('}'))
    // 词法清洗：去注释/字符串/模板串 → 再去对象属性键（标识符后跟 :，三元的 : 前是表达式不匹配）
    code = code
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/[^\n]*/g, ' ')
      .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""')
      .replace(/([A-Za-z_$][\w$]*)\s*:/g, (m, id) => (paramNames.includes(id) ? ' :' : m))
    // 去掉赋值左值与 `return 形参`（只回传刚赋的值，不算读）
    for (const p of paramNames) {
      code = code.replace(new RegExp(`\\b${p}\\s*(\\+\\+|--|=(?!=)|\\+=|-=|\\*=|\\/=)`, 'g'), ' ')
      code = code.replace(new RegExp(`return\\s+${p}\\s*;?`, 'g'), ' ')
    }
    return paramNames.some((p) => new RegExp(`\\b${p}\\b`).test(code))
  })()
  if (fns.update && updateIsWriteback) thisLayer.text = ''

  const sandbox = {
    engine,
    thisLayer,
    scriptProperties: spValues,
    hasUpdate: !!fns.update,
    // [we-scene patch] 是否挂了指针回调（宿主据此建 hit-test 索引）。
    // 与上面的闸门族同源：表达式只写一遍，闸门与句柄不可能再失同步。
    hasCursorHook,
    // [we-scene patch] 是否挂了媒体回调（宿主据此建广播表）
    hasMediaHook,
    hasApplyHook,
    // [we-scene patch] 是否导出 animationEvent（宿主按图层级广播派发帧事件）
    hasAnimEventHook,
    // [we-scene patch] 是否导出 resizeScreen（画布尺寸变化时宿主派发）
    hasResizeHook,
    errCount: 0,
    disabled: false,
    // [we-scene patch] 错误预算按**入口独立**：update 每帧抛错（WE 非严格模式
    // 下是静默 no-op 的写法，如对 boolean 原始值赋属性）不该把 cursor*/媒体/
    // 动画/resize 回调一起熔断 —— 3444812600 的「双击时间可自由拖动」脚本正是
    // 因为 update 把 visible 的布尔入参当 origin 用（`value = weizhi; value.x=…`）
    // 每帧 TypeError，三次后整沙箱 disabled，拖拽回调全部失效。
    errByEntry: {},
    entryDisabled: {},
    init(value) {
      if (!fns.init) return undefined
      // [we-scene patch] init(value) 的返回值是属性的**新初值**（WE 官方语义：
      // 淡出脚本 `return oldState ? initValue : 0`、拖拽预设 `return value`）。
      // 此前返回值被丢弃 —— 静音加载时 alpha 恒快照值、visible 恒 true。
      try {
        return withSandboxCtx(shared, thisLayer, thisLayer, () => { return fns.init(value) })
      } catch (e) { sandbox.errCount++; if (opts.onError) opts.onError(e, 'init') }
      finally { syncSandboxShared(fns, shared) }
      return undefined
    },
    applyUserProperties(props) {
      if (!fns.applyUserProperties) return
      try {
        withSandboxCtx(shared, thisLayer, thisLayer, () => fns.applyUserProperties(props || {}))
      } catch (e) { sandbox.errCount++; if (opts.onError) opts.onError(e, 'applyUserProperties') }
      finally { syncSandboxShared(fns, shared) }
    },
    /** 直调 update 不做文本加工：层可见性脚本（visible.script）要拿原始返回值
     *  ——布尔控可见，callUpdate 会把它吞成 null（防画到画面上的文字版语义）。 */
    callUpdateRaw(value) {
      if (!fns.update || sandbox.entryDisabled.update) return undefined
      try {
        return withSandboxCtx(shared, thisLayer, thisLayer, () => fns.update(value))
      } catch (e) {
        noteEntryErr('update', e)
        return undefined
      } finally { syncSandboxShared(fns, shared) }
    },
    /** 求值当前文本：返回新文本；undefined/null 保留原值；连续出错 3 次熔断回退静态文本 */
    callUpdate(value) {
      void value // 保留签名兼容调用方；value 链只走沙箱 store（见 thisLayer 声明处注释）
      if (!fns.update || sandbox.entryDisabled.update) return null
      const before = thisLayer.text
      let ret
      try {
        ret = withSandboxCtx(shared, thisLayer, thisLayer, () => fns.update(before))
      } catch (e) {
        noteEntryErr('update', e)
        return null
      } finally { syncSandboxShared(fns, shared) }
      if (typeof ret === 'string') {
        thisLayer.text = ret
        return ret
      }
      // 布尔不能 String()：String(false)==="false" 会画到画面上（3122339805）。
      // 数字仍转成文本（倒计时/序号类脚本会 return number）。
      if (typeof ret === 'boolean') return null
      if (ret !== undefined && ret !== null) {
        thisLayer.text = String(ret)
        return thisLayer.text
      }
      // 脚本不返回值但改写了 thisLayer.text（歌曲标题类）：采读写回
      if (thisLayer.text !== before) return thisLayer.text
      return null
    },
    // [we-scene patch] 文字脚本也有 cursor* 回调（3786330502 的鼠标悬停/显隐
    // 交互按钮挂在文字层上）。语义同对象脚本的 callCursor。
    callCursor(name, event) {
      if (sandbox.entryDisabled.cursor) return undefined
      const fn = fns[name]
      if (typeof fn !== 'function') return undefined
      try {
        return withSandboxCtx(shared, thisLayer, thisLayer, () => fn(event))
      } catch (e) {
        noteEntryErr('cursor', e)
        return undefined
      } finally { syncSandboxShared(fns, shared) }
    },
    /**
     * [we-scene patch] 派发媒体回调（歌名/歌手文字层的唯一数据入口）。
     * 与 callCursor 同构；宿主只在快照变化时调用。
     */
    callMedia(name, event) {
      if (sandbox.entryDisabled.media) return undefined
      const fn = fns[name]
      if (typeof fn !== 'function') return undefined
      try {
        return withSandboxCtx(shared, thisLayer, thisLayer, () => fn(toScriptMediaEvent(event)))
      } catch (e) {
        noteEntryErr('cursor', e)
        return undefined
      } finally { syncSandboxShared(fns, shared) }
    },
    // [we-scene patch] 官方 AnimationEvent 消费口：value 是当前文本，返回
    // 字符串成为新文本（undefined = 保持不变，宿主按 update 同构规则写回）。
    callAnimationEvent(event, value) {
      if (sandbox.entryDisabled.anim) return undefined
      if (typeof fns.animationEvent !== 'function') return undefined
      try {
        return withSandboxCtx(shared, thisLayer, thisLayer, () => fns.animationEvent(event, value))
      } catch (e) {
        noteEntryErr('anim', e)
        return undefined
      } finally { syncSandboxShared(fns, shared) }
    },
    /**
     * [we-scene patch] 派发 resizeScreen（官方第 8 个生命周期事件）。
     * 官方签名是**单个 Vec2**：`resizeScreen(size)`，脚本读 `size.x/size.y`
     * （3396722575 / 3405117965：`if (size.x > size.y) scale = orig *
     * size.x / 1920`），不是两个数。宿主在画布 backing store 尺寸变化（含
     * 首帧——init 里会手动调一次 resizeScreen(engine.screenResolution)，没有
     * 首帧派发它拿到的是构造默认值）时调用，参数为屏幕像素尺寸。
     * 只刷新 engine.screenResolution：engine.canvasSize 是场景正交**设计**
     * 尺寸（orthogonalprojection），不随窗口变化，resize 模板读的也是
     * screenResolution。
     * 与 callCursor 同构：三振熔断 + onError。返回字符串时按文字写回处理。
     */
    callResize(width, height) {
      if (sandbox.entryDisabled.resize) return undefined
      if (typeof fns.resizeScreen !== 'function') return undefined
      const w = Number(width) || 0
      const h = Number(height) || 0
      engine.screenResolution = { x: w, y: h }
      const size = { x: w, y: h, width: w, height: h }
      try {
        const ret = withSandboxCtx(shared, thisLayer, thisLayer, () => fns.resizeScreen(size))
        if (typeof ret === 'string') thisLayer.text = ret
        return ret
      } catch (e) {
        noteEntryErr('resize', e)
        return undefined
      } finally { syncSandboxShared(fns, shared) }
    },
    // [we-scene patch] 脚本是写回式 update（无 return，打字机模板）：value 链从
    // 空串起步，沙箱创建时 store 已清空。
    updateIsWriteback,
  }
  // [we-scene patch] 按入口记错误并熔断该入口（见 sandbox.errByEntry 注释）。
  // update 熔断时同步置 disabled：外部逐帧循环都以 callUpdate 为门控。
  const noteEntryErr = (entry, err) => {
    sandbox.errCount++
    const n = (sandbox.errByEntry[entry] || 0) + 1
    sandbox.errByEntry[entry] = n
    if (err && opts.onError) opts.onError(err, entry)
    if (n >= 3) {
      sandbox.entryDisabled[entry] = true
      // 外部门控语义：update 熔断后逐帧循环不再调用本沙箱（其余入口照常）。
      if (entry === 'update') sandbox.disabled = true
    }
  }
  return sandbox
}

/**
 * [we-scene patch] 中性动画对象：所有方法可链式调用、取值返回合理默认。
 * 用途见 makeObjectLayerProxy 的 getAnimation 注释 —— 拿 null 会让脚本 TypeError 熔断。
 */
function makeNeutralAnimation() {
  const self = {
    play: () => self,
    pause: () => self,
    stop: () => self,
    setFrame: () => self,
    setRate: () => self,
    setBlend: () => self,
    setVisible: () => self,
    // isPlaying 两种调用形态都有：属性读（`if (a.isPlaying)`）与方法调
    // （`if (a.isPlaying())`）。用函数并挂 valueOf/toString，两种写法都不炸。
    isPlaying: Object.assign(() => false, { valueOf: () => false, toString: () => 'false' }),
    getFrame: () => 0,
    get frame() { return 0 },
    get frameCount() { return 0 },
    get duration() { return 0 },
    get rate() { return 1 },
    set rate(_) {},
  }
  return self
}

/**
 * [we-scene patch] 序列帧动画控制器（thisLayer.getTextureAnimation()）。
 *
 * 全库 52 个 sprite sheet 图层里 **37 层靠脚本钉帧**，不实现就只能按时间自动播：
 *   - 3299228616 的 30 个 AM/PM 数字：`setFrame(hours >= 12 ? 1 : 0)`，帧
 *     duration=1.0s，自动播会让 AM/PM 每秒来回闪。
 *   - 3292361861 的 4 个开关按钮：init 里先 `stop()` 再 `setFrame(状态)`，
 *     cursorClick 时改帧 —— 自动播会让按钮图标一直乱跳。
 *   - 3790527023 的 3 个播放器按钮：`pause()` + 按 mediaState 选帧。
 *
 * 状态挂在图层对象上（layer.textureAnimation），渲染端 spriteFrameBasis 读它：
 * frame 非 null 即「钉住这一格」，playing===false 则停在第 0 帧。
 * 没有图层时给中性对象，让脚本逻辑跑完而不是崩掉。
 */
function makeTextureAnimation(layer) {
  if (!layer) return makeNeutralAnimation()
  // 同一图层多次调用 getTextureAnimation() 必须拿到同一个状态：语料里
  // init 存 `animation = thisLayer.getTextureAnimation()` 后在 cursorClick 里复用，
  // 而 3790527023 的 update 每帧重新取一次 —— 两种写法都得看到同一份 frame。
  if (layer.textureAnimation) return layer.textureAnimation.api
  const state = {
    frame: null, // null = 未被脚本钉帧（走时间自动播）
    playing: true,
    rate: 1,
    // 渲染端推进的播放相位（秒）；stop() 置 restart，渲染端归零后 play() 从头播
    restart: false,
    phase: 0,
  }
  const api = {
    play: () => { state.playing = true; return api },
    pause: () => { state.playing = false; return api },
    // stop = 停并回到起点。3363252053 烟花：播到末帧 stop()，延时后 play() 重放
    stop: () => { state.playing = false; state.restart = true; return api },
    setFrame: (n) => {
      // 语料里传布尔（`setFrame(shared.x * 1)` 里 x 可能是布尔）、越界数都有，
      // 一律转数字，夹取交给渲染端（它才知道帧总数）
      const v = Number(n)
      state.frame = Number.isFinite(v) ? v : 0
      return api
    },
    setRate: (r) => { const v = Number(r); if (Number.isFinite(v)) state.rate = v; return api },
    setBlend: () => api,
    setVisible: (v) => { layer.visible = !!v; return api },
    isPlaying: Object.assign(() => state.playing, {
      valueOf: () => state.playing,
      toString: () => String(state.playing),
    }),
    // 官方 ITextureAnimation.getFrame()：当前显示帧。自动播放时由渲染端回写
    getFrame: () => (state.frame !== null ? state.frame : layer.spriteFrameIndex || 0),
    get frame() { return state.frame === null ? 0 : state.frame },
    get frameCount() { return layer.spriteFrameCount || 0 },
    get duration() { return layer.spriteDuration || 0 },
    get rate() { return state.rate },
    set rate(r) { const v = Number(r); if (Number.isFinite(v)) state.rate = v },
  }
  state.api = api
  layer.textureAnimation = state
  return api
}

/**
 * [we-scene patch] thisLayer.getVideoTexture()（IVideoTexture）。
 *
 * 全库明文 10 处 / 4 张壁纸（3292361861、3470764447、3790527023、3792589370），
 * 另有 2887099508 混淆脚本对「健康壁纸」层取视频。语料普遍不判空：
 * `video = thisLayer.getVideoTexture(); video.stop()` —— 返回 null 会 TypeError
 * 熔断整个对象脚本（含点击播语音、安全模式）。
 *
 * 真实解码器由宿主挂到 layer.videoCtl；没挂时仍给中性句柄，方法可调用、取值给默认。
 */
function makeVideoTextureHandle(layer) {
  if (layer && layer.videoTextureApi) return layer.videoTextureApi
  const ctl = () => (layer && layer.videoCtl) || null
  const api = {
    get duration() {
      const c = ctl()
      const n = c && typeof c.duration === 'function' ? c.duration() : 0
      return Number.isFinite(n) ? n : 0
    },
    get rate() {
      const c = ctl()
      const n = c && typeof c.getRate === 'function' ? c.getRate() : 1
      return Number.isFinite(n) && n > 0 ? n : 1
    },
    set rate(v) {
      const c = ctl()
      const n = Number(v)
      if (c && typeof c.setRate === 'function' && Number.isFinite(n)) c.setRate(n)
    },
    get loop() {
      const c = ctl()
      return c && typeof c.getLoop === 'function' ? !!c.getLoop() : true
    },
    set loop(v) {
      const c = ctl()
      if (c && typeof c.setLoop === 'function') c.setLoop(!!v)
    },
    play: () => { const c = ctl(); if (c && c.play) c.play() },
    pause: () => { const c = ctl(); if (c && c.pause) c.pause() },
    stop: () => { const c = ctl(); if (c && c.stop) c.stop() },
    isPlaying: Object.assign(() => {
      const c = ctl()
      return !!(c && typeof c.isPlaying === 'function' && c.isPlaying())
    }, {
      valueOf() {
        const c = ctl()
        return !!(c && typeof c.isPlaying === 'function' && c.isPlaying())
      },
      toString() {
        const c = ctl()
        return String(!!(c && typeof c.isPlaying === 'function' && c.isPlaying()))
      },
    }),
    getCurrentTime: () => {
      const c = ctl()
      const n = c && typeof c.getCurrentTime === 'function' ? c.getCurrentTime() : 0
      return Number.isFinite(n) ? n : 0
    },
    setCurrentTime: (t) => {
      const c = ctl()
      const n = Number(t)
      if (c && typeof c.setCurrentTime === 'function' && Number.isFinite(n)) c.setCurrentTime(n)
    },
    addEndedCallback: (cb) => {
      const c = ctl()
      if (typeof cb === 'function' && c && typeof c.addEndedCallback === 'function') c.addEndedCallback(cb)
    },
  }
  if (layer) layer.videoTextureApi = api
  return api
}

// [we-scene patch] localStorage 实现拆到独立的纯逻辑模块 storage.js：
// 按壁纸共享 + 跨会话持久（provider 注入）+ LOCATION_SCREEN/GLOBAL 两级位置。
// 无 provider 时退化为进程内 Map（离线 verifier）。re-export 供装配层使用。
import { makeSandboxStorage, LOCATION_SCREEN, LOCATION_GLOBAL } from './storage.js'
export { makeSandboxStorage, LOCATION_SCREEN, LOCATION_GLOBAL }

/**
 * [we-scene patch] 骨骼 API 桥接（thisLayer.getBoneCount / getBoneTransform /
 * setBoneTransform / applyBonePhysicsImpulse）。
 *
 * 用途：WE 的 puppet 骨骼拖拽。全库 3 个壁纸在用
 * （2998757800 / 3790261114 / 3790389413），共 2 份不同源码。
 *
 * ---- API 面按全库调用点实测，比想象中小得多 ----
 *
 * `getBoneTransform(i)` 返回的 Transform **只有 `translation` 一个成员**
 * （全库 19 次调用；`rotation`/`scale`/`position`/`quaternion` 等**零调用**）：
 *   - `translation()` 无参 → getter，返回 Vec3（14 次，之后常接
 *     `.copy()`/`.subtract()`/`.length()`/`.add()`/`.multiply()`）；
 *   - `translation(v)` 有参 → setter，**必须返回 Transform 自身**，
 *     因为语料的唯一写法是
 *     `setBoneTransform(i, getBoneTransform(i).translation(vec))`
 *     —— 返回 Vec3 会让 setBoneTransform 收到错误类型。
 *
 * `setBoneTransform` 的语义是**绝对覆盖**而非累加：脚本每帧从 dragStart 重算绝对
 * 位置再写入（`drag = dragStart.add(dir.multiply(min(MAX, dist)))`）。
 * 唯一看起来像累加的 `translation(translation().add(CLICK_BOUNCE))` 是脚本自己
 * 先读后加再绝对写。若实现成累加，拖拽时骨骼会每帧叠加、瞬间飞出画面。
 *
 * ---- 坐标空间：脚本要世界像素，MDL 存图层局部像素（Y 朝上）----
 *
 * 脚本把骨骼平移与 `event.worldPosition` / `input.cursorWorldPosition` 放在同一次
 * 减法里比距离，并用 `DRAG_MAX_DISTANCE=80` / `DRAG_MAX_RADIUS=200` 当**像素**阈值
 * —— 所以对外必须是世界像素。而 MDL 的 `bones[i].matrix` 第 4 列是**图层局部像素、
 * Y 朝上**（与网格顶点同空间，见 mdl.js 顶部「网格坐标 = 图层局部像素、Y 轴朝上」）。
 *
 * 故双向换算：
 *   world.x = origin.x + localX * scaleX
 *   world.y = origin.y - localY * scaleY      ← Y 翻转（世界 y 向下、骨骼 y 向上）
 * 逆变换同理。实测本机 3 个模型的骨骼 `parent` 全为 -1（无层级），
 * 因此不需要父链累乘；但仍按 parent 累加以防将来遇到有层级的模型。
 *
 * 已知边界：`applyBonePhysicsImpulse` 为 no-op。它只出现在松手回调里（3 次），
 * 影响释放后的回弹表现，不影响拖拽主路径；真实实现需要 MDLS 元数据里的
 * 弹簧参数与逐帧积分，属独立课题。
 *
 * @param {object} layer parse.js 的图层对象（需 puppet/origin/scale）
 * @param {Map<number, number[]>} overrides 宿主持有的覆写表（骨骼**局部**空间），
 *   与 computeSkinMatrices 的第 4 参是同一个对象引用
 */
function makeBoneApi(layer, overrides) {
  const mdl = layer && layer.puppet
  const bones = (mdl && mdl.bones) || null
  const count = bones ? bones.length : 0
  const origin = (layer && layer.origin) || [0, 0, 0]
  const scale = (layer && layer.scale) || [1, 1, 1]
  const sx = scale[0] || 1
  const sy = scale[1] || 1

  // 骨骼局部（y-up）→ 世界像素（y-down）
  const toWorld = (lx, ly) => [origin[0] + lx * sx, origin[1] - ly * sy]
  // 世界像素（y-down）→ 骨骼局部（y-up）
  const toLocal = (wx, wy) => [(wx - origin[0]) / sx, -(wy - origin[1]) / sy]

  // 该骨当前的局部平移：优先取覆写（脚本同帧内先写后读），否则取绑定矩阵
  const localT = (i) => {
    const ov = overrides.get(i)
    if (ov) return [ov[0], ov[1], ov[2]]
    const m = bones[i].matrix
    return [m[12], m[13], m[14]]
  }
  // 沿 parent 链累加到世界（本机模型 parent 恒为 -1，保留以防有层级的模型）
  const worldT = (i) => {
    let x = 0, y = 0
    let cur = i
    for (let guard = 0; cur >= 0 && cur < count && guard < 64; guard++) {
      const t = localT(cur)
      x += t[0]; y += t[1]
      cur = bones[cur].parent
    }
    return toWorld(x, y)
  }

  const makeTransform = (i) => {
    const tf = {
      /** 无参 = getter（返回世界像素 Vec3）；有参 = setter（**返回自身**） */
      translation(v) {
        if (v === undefined) {
          const w = worldT(i)
          return new Vec3(w[0], w[1], 0)
        }
        const a = normVec(v)
        // 世界 → 局部；父链有平移时减去父的世界量（本机模型 parent=-1，等价于直接换算）
        let px = 0, py = 0
        if (bones[i].parent >= 0) {
          const pw = worldT(bones[i].parent)
          const pl = toLocal(pw[0], pw[1])
          px = pl[0]; py = pl[1]
        }
        const l = toLocal(a[0], a[1])
        overrides.set(i, [l[0] - px, l[1] - py, 0])
        return tf
      },
      // 语料零调用，保留链式以防混淆脚本按名访问
      rotation() { return tf },
      scale() { return tf },
    }
    return tf
  }

  return {
    getBoneCount: () => count,
    // 按骨骼名查下标；找不到返回 0（根骨）——Gariam 父子脚本（3509578940）以 `== 0` 判未命中
    getBoneIndex: (name) => {
      if (!bones) return 0
      const s = String(name ?? '')
      const k = bones.findIndex((b) => b && b.name === s)
      return k > 0 ? k : 0
    },
    getBoneTransform: (i) => {
      const k = Math.floor(Number(i))
      if (!bones || !(k >= 0) || k >= count) {
        // 越界时给一个安全的哑 Transform：语料的 cursorDown 会遍历
        // getBoneCount() 次，正常不越界；但混淆脚本可能传非法下标。
        const dummy = {
          translation(v) { return v === undefined ? new Vec3(0, 0, 0) : dummy },
          rotation() { return dummy },
          scale() { return dummy },
        }
        return dummy
      }
      return makeTransform(k)
    },
    setBoneTransform: (i, tf) => {
      // translation(v) 已经把覆写写进表里了，这里只做下标校验。
      // WE 的这个调用是「提交」语义，实参就是刚被 translation(v) 改过的 Transform。
      const k = Math.floor(Number(i))
      if (!bones || !(k >= 0) || k >= count) return
      void tf
    },
    // 见函数头「已知边界」
    applyBonePhysicsImpulse: () => {},
  }
}

/**
 * 官方 IParticleSystem（thisLayer.getParticleSystem()）：`instance` 是
 * IParticleSystemInstance 的倍率（写入即落到该层全部粒子系统），play/pause/stop
 * 控制发射。非粒子层也返回句柄（全部空操作）——3448877775 直接对返回值写 `.rate`。
 * 宿主经 opts.getParticleSystems(layer) 提供该层的系统列表。
 */
const PS_INSTANCE_KEYS = ['alpha', 'size', 'count', 'speed', 'lifetime', 'rate', 'brightness']
function makeParticleSystemHandle(layer, opts) {
  const list = () => {
    try {
      const fn = opts && opts.getParticleSystems
      const l = typeof fn === 'function' && layer ? fn(layer) : null
      return Array.isArray(l) ? l : []
    } catch {
      return []
    }
  }
  const vals = {}
  let paused = false
  let stopped = false
  const instance = {}
  for (const k of PS_INSTANCE_KEYS) {
    Object.defineProperty(instance, k, {
      enumerable: true,
      get: () => (vals[k] === undefined ? 1 : vals[k]),
      set: (v) => {
        const n = Number(v)
        if (!Number.isFinite(n)) return
        vals[k] = n
        if (k === 'count' && (paused || stopped)) return
        for (const ps of list()) ps.setOverrideValue(k, n)
      },
    })
  }
  // colorn / controlpointN：只存值（本仓粒子侧尚无逐帧写入口）
  const resumeEmission = () => {
    const n = vals.count === undefined ? 1 : vals.count
    for (const ps of list()) ps.setOverrideValue('count', n)
  }
  return {
    instance,
    play() {
      paused = false
      stopped = false
      resumeEmission()
    },
    pause() {
      paused = true
      for (const ps of list()) ps.setOverrideValue('count', 0)
    },
    stop() {
      stopped = true
      for (const ps of list()) {
        ps.setOverrideValue('count', 0)
        if (Array.isArray(ps.pool)) for (const p of ps.pool) if (p) p.alive = false
      }
    },
    isPlaying: () => !paused && !stopped && list().length > 0,
    emitParticles(count) {
      try {
        const fn = opts && opts.emitParticles
        if (typeof fn !== 'function' || !layer) return 0
        return fn(layer, count) | 0
      } catch {
        return 0
      }
    },
  }
}

/**
 * [we-scene patch] 对象脚本的 thisLayer / thisScene.getLayer 代理。
 *
 * 指针交互脚本靠它读写图层：3299228616 的 cursorMove 读 scale/size 再写 origin，
 * 2998757800 的 cursorDown 走 getBoneCount/getBoneTransform。改动前对象脚本沙箱
 * 里根本没有 thisLayer/thisScene，这类回调一进来就 ReferenceError（实测 66 次）。
 *
 * 传入真实图层（parse.js 的 layer 对象）时**双向**打通：读取取实时值，
 * 写 origin/scale/angles/color 直接落到图层数组上，下一帧渲染即生效
 * （与 main.ts 逐帧写回对象脚本字段的既有路径一致）。
 * 未传图层时给一份可读可写的哑层，让脚本逻辑跑完而不是崩掉。
 *
 * 骨骼相关方法返回中性值：MDL 蒙皮目前纯时间驱动，脚本写回骨骼变换是另一个
 * 独立课题（见 README「已知边界」）。这里保证脚本能跑完而不是熔断。
 */
/**
 * [we-scene patch] 图层效果句柄（thisLayer / thisScene.getLayer(x) 的 getEffect）。
 *
 * WE 的「切换外观」互动几乎都靠它：作者把两套外观做成同一图层上的两个 blend 效果，
 * 点击时开一个关一个 —— 3148125112 的丝袜（`getEffect('白丝').visible = false`）、
 * 3791967416 的蓝/黑配色、3351179520 的红色、2887099508 的三处设置开关都是这形态。
 *
 * 索引与名字两种取法都有：3122339805 写 `thisLayer.getEffect(0).visible = false`，
 * 其余按名字。名字对不上时**仍返回句柄**而不是 null —— 语料里一律写成
 * `getEffect(x).visible = y` 不做判空，返回 null 会 TypeError，
 * 沙箱连错 3 次熔断，整个交互脚本失效（这正是丝袜点不动的原因）。
 *
 * 写 visible 直接落到 layer.effects[i].visible，渲染端每帧 `filter(e => e.visible)`
 * 读它，下一帧即生效。
 */
/**
 * [we-scene patch 2026-09-28] 效果 pass 的「材质常量袋」。
 *
 * `IThisSceneObject.getEffect(i).getMaterial(j)` 在 WE 里返回该 pass 的材质句柄：
 * 既读写材质常量，也能按**动画名**取到材质上的关键帧动画
 * （3281559867 的越界保险丝：
 *   `thisScene.getLayer("Fade").getEffect(0).getMaterial(0).getAnimation("fade").play()`）。
 *
 * 旧实现 `getMaterial: () => null` —— 全库 5 处调用全在这一张，每帧 TypeError，
 * **三次就把 `kirby.origin`/`dedede.origin` 熔断**：两个角色跑出场地后保险丝一响，
 * 整场比赛的脚本就永久死了（分数停在那一刻、两人定在原地）。
 *
 * 读回写成 `{value}` 解包（与脚本 API 的单值语义一致），写回落到同一处，
 * 渲染侧 `bindConstants` 当帧读到；找不到的动画名返回中性对象（**永不返回 null**）。
 */
function makeMaterialBag(constants, opts) {
  if (!constants) return null
  return new Proxy(constants, {
    get(target, prop) {
      if (prop === 'getAnimation') {
        return (name) => {
          const want = String(name)
          for (const [key, v] of Object.entries(target)) {
            if (!v || typeof v !== 'object' || !v.animation) continue
            const an = v.animation.options && v.animation.options.name
            if (key !== want && an !== want) continue
            const ctrl = opts && typeof opts.getConstantAnimation === 'function'
              ? opts.getConstantAnimation(v.animation)
              : null
            if (ctrl) return ctrl
            // 定义有了但渲染侧还没建控制器（当帧未绘制到）：退中性对象，别抛
            return makeNeutralAnimation()
          }
          return makeNeutralAnimation()
        }
      }
      if (typeof prop === 'symbol') return target[prop]
      const v = target[prop]
      if (v && typeof v === 'object' && !Array.isArray(v) && 'value' in v) {
        const raw = v.value
        // Vec3 常量（color 之类）在 WE 里是对象；保持对象形态交给脚本
        return raw != null && typeof raw === 'object' ? raw : raw
      }
      return v
    },
    set(target, prop, value) {
      if (typeof prop === 'symbol') { target[prop] = value; return true }
      const cur = target[prop]
      if (cur && typeof cur === 'object' && !Array.isArray(cur) && 'value' in cur) cur.value = value
      else target[prop] = value
      return true
    },
  })
}

function makeEffectHandle(eff, opts) {
  return {
    get visible() { return eff ? !!eff.visible : false },
    set visible(v) { if (eff) eff.visible = !!v },
    get name() { return (eff && eff.name) || '' },
    /**
     * IMaterial getMaterial(index)：该效果的**第 index 个 pass** 的常量袋。
     * pass 列表按 `eff.materialPasses`（渲染侧解析出的实际 pass）；取不到时给
     * 一个可读写的临时袋（脚本不判空，返回 null 会 TypeError 熔断整段脚本）。
     */
    getMaterial(index) {
      const passes = eff && Array.isArray(eff.materialPasses) ? eff.materialPasses : null
      let mp = passes ? passes[Number(index)] : null
      // 还没解析出 materialPasses（或该效果没有 pass 记录）时，退化到
      // 场景数据里那条 pass 的 constantshadervalues —— 脚本读写的就是它。
      if (!mp && eff && Array.isArray(eff.passes)) mp = eff.passes[Number(index)] || null
      // 取不到 pass 也给可读写临时袋：2922240701 的 `getMaterial(0).color = c` 不判空
      if (!mp) mp = {}
      mp.constantshadervalues = mp.constantshadervalues || {}
      const bag = makeMaterialBag(mp.constantshadervalues, opts)
      return bag || mp.constantshadervalues
    },
  }
}

/**
 * [we-scene patch] thisScene.destroyLayer。
 *
 * 此前是空 stub。全库 7 张壁纸调用它，典型形态是开场 Logo 盖住整屏
 * （3786330502「开场Logo」2560×1440×1.51），用户关掉「开场动画」属性时
 * applyUserProperties 里 `destroyLayer('开场Logo')`。stub 什么都不做，
 * 盖屏层 visible 快照仍是 true，壁纸永远停在开场第一帧。
 *
 * WE 语义：按名字或图层对象拆掉该层。本仓不真的 splice `scene.layers`
 * （装配期的脚本/粒子引用还指着原对象），而是 `visible=false` + `destroyed`
 * 墓碑：渲染/命中跳过，后续 getLayer 对该名返回哑代理，缓存的代理再写
 * visible 也打不到活层上——否则 3786330502 的 update 在 logo1=true 时
 * 每帧 `getLayer('开场Logo').visible = true` 会把刚拆掉的盖屏层救活。
 *
 * 形参两种：字符串名（3264246690 / 3786330502）和图层代理
 * （3791967416 `destroyLayer(thisScene.getLayer(name))`）。
 */
function resolveDestroyTarget(arg, opts) {
  if (arg == null) return null
  const lookup = (name) => {
    if (!name) return null
    if (opts && typeof opts.getSceneLayer === 'function') {
      const l = opts.getSceneLayer(String(name))
      if (l) return l
    }
    if (opts && opts.layer && opts.layer.name === name) return opts.layer
    return null
  }
  if (typeof arg === 'object') {
    // [we-scene patch] 先按 id 做身份解析：运行期 createLayer 出来的克隆层
    // **没有名字**（1712475860 的金币），只按名字 lookup 必然落空 ——
    // destroyLayer(coin) 静默无效，金币被「收集」后照样在天上飞，
    // 还会每帧重复触发收集特效（一张壁纸上 20 个特效系统）。
    const id = Number(arg.id)
    if (id > 0 && opts && typeof opts.enumerateSceneLayers === 'function') {
      const list = opts.enumerateSceneLayers()
      for (const l of list) if (l && l.id === id) return l
    }
    return lookup(arg.name)
  }
  return lookup(String(arg))
}

function markLayerDestroyed(layer, opts) {
  if (!layer) return
  layer.visibleSelf = false
  layer.visible = false
  layer.destroyed = true
  if (opts && typeof opts.recomputeVisibility === 'function') opts.recomputeVisibility()
}

/**
 * WE 工坊脚本 `export let __workshopId = '…'`：把 `models/bar.json` 之类的
 * 包内相对路径解析成 `models/workshop/<id>/bar.json`。
 * 已带 `/workshop/` 的路径原样返回。
 */
export function resolveWorkshopAssetPath(assetPath, workshopId) {
  if (typeof assetPath !== 'string' || !assetPath) return assetPath
  if (/\/workshop\//.test(assetPath)) return assetPath
  const id = workshopId != null && workshopId !== '' ? String(workshopId) : ''
  if (!id) return assetPath
  const m = assetPath.match(/^(models|materials|shaders|particles|effects)\/(.+)$/)
  if (!m) return assetPath
  return `${m[1]}/workshop/${id}/${m[2]}`
}

function extractWorkshopId(script) {
  if (typeof script !== 'string') return null
  const m = script.match(/export\s+let\s+__workshopId\s*=\s*['"](\d+)['"]/)
  return m ? m[1] : null
}

/** 对象脚本 thisLayer 与 thisScene.getLayer 共用的代理出口。
 * 模块私有 Symbol，不进脚本可见面（Symbol 键不会被 for-in / Object.keys 列出）。
 * 语义说明见 makeThisScene 末尾。 */
const LAYER_PROXY_KEY = Symbol('we-scene.thisScene.layerProxy')

/** [issue #19] 按名未命中的运行期兜底预算 / 入口重置出口。
 * 模块私有 Symbol，不进脚本可见面；evalObjectScript 用它把「本入口内连续未命中」
 * 计数清零，但**不清** runaway 锁存（见 makeThisScene 的 getLayerState 注释）。 */
const GETLAYER_MISS_STATE_KEY = Symbol('we-scene.thisScene.getLayerMissState')
/** 同一入口内连续按名未命中的上限。本机 426 目录 / 109 张含 getLayer 壁纸实测
 * 单入口最大连续未命中 = 27（3302695207 的 27 个天气层探测），64 留足余量；
 * 超过即视为失控枚举，开始返回 null 并锁存（否则每帧再跑 64 次，内存只是增长变慢）。 */
const GETLAYER_MISS_BUDGET = 64

/**
 * 对象脚本的 thisScene。getLayer 找不到仍回哑代理（语料不判空）。
 *
 * 2026-09 全库扫出来、此前是 stub 的：
 *   enumerateLayers  3 处 / 2 张（2847470774 收集 player 层、3790527023 切场景）
 *   getCameraTransforms / setCameraTransforms  1 张（3151551777 火车震动 zoom）
 *   getInitialLayerConfig + createLayer  3791163858 克隆音频条
 *   getAnimation(name)  3444535389 场景级命名动画（此前恒 null → .play TypeError）
 *
 * 2026-11-04：getLayerCount() / getLayer(数字下标)（2732362906 黑屏）；
 * thisLayer 与 getLayer 同代理身份（同批）。
 *
 * 2026-09-04：createLayer('models/bar.json') 字符串路径 + __workshopId
 * （3789604238 等 7 张 Simple Visualizer；此前 typeof 非 object → 空层）
 */
function makeThisScene(opts) {
  // [we-scene patch] 按图层缓存代理：对象脚本常按名反复取同一批图层。
  // 3662790108（847 层 / 672 脚本）的 update 里 `thisScene.getLayer(name)` 数百次/帧，
  // 每次调用都重建一份带十余个闭包的代理 —— 稳态剖面里 makeObjectLayerProxy 自时间
  // 3.2%、getLayer 1.2%、GC 1.7%（调用链 renderLoop → callUpdate → update → getLayer）。
  //
  // 复用是**等价语义**，不是放宽：代理的 getter 一律从 layer 读实时值，代理内部没有
  // 「每次调用」的状态（store 只作 setter 的落笔暂存、从不被读回；boneOverrides 由
  // getBoneOverrides 按图层返回同一份表）。官方 IThisSceneObject.getLayer 返回的也是
  // 稳定对象，缓存后反而更贴近官方。
  //
  // 缓存作用域 = 一个 sandbox（opts 每 sandbox 一份常量，含 targetEffect，不能跨
  // sandbox 共享）。WeakMap 键图层对象本身：createLayer 造出的新层、destroyLayer
  // 销毁的层都跟着对象生命周期走，不需要手动失效。
  // A/B 钩子：__noProxyCache=true 关掉缓存跑基线（对照跑法见提交说明）。每 sandbox
  // 只解析一次，稳态零额外开销。
  const proxyCacheOff = globalThis.__noProxyCache === true
  const proxyCache = new WeakMap()
  const layerProxy = (layer) => {
    if (proxyCacheOff || !layer) return makeObjectLayerProxy(layer || null, opts)
    let p = proxyCache.get(layer)
    if (p === undefined) {
      p = makeObjectLayerProxy(layer, opts)
      proxyCache.set(layer, p)
    }
    return p
  }
  /** 活层列表（enumerate 顺序 = 脚本 getLayer 下标空间）。 */
  const liveLayers = () => (typeof opts.enumerateSceneLayers === 'function' ? opts.enumerateSceneLayers() : [])
  // [issue #19] 按名未命中语义：默认哑代理（存量兼容），但两类情况返回 null：
  //   ① strictNameMiss —— 脚本自己把 getLayer 结果用于条件/真值（while 枚举、if(layer)
  //      守卫、变量赋值后 if(child)），这类脚本期望 null 语义；否则 while(getLayer(...))
  //      永远为真（3819697503 的 CSAV 脚本，renderer 内存 897→2607MB 后崩溃）。
  //   ② runaway 兜底 —— 静态判定漏掉/混淆的动态键枚举，连续未命中达 GETLAYER_MISS_BUDGET
  //      后锁存为 null。锁存是**永久**的：只在单入口内返回 null 的话，下一帧还会再跑 64 次
  //      未命中并继续往数组里写，内存只是增长变慢。
  // 数字下标分支不动：越界仍回哑代理（2732362906 的层索引表与 thisLayer 身份语义依赖它）。
  const getLayerState = {
    strict: opts.strictNameMiss === true,
    // 链式访问型脚本（getLayer(...).origin/.visible/[...]）不能走 null：null.prop 会
    // 直接 TypeError。这类脚本连预算兜底也不开（离线夹具里常见「只给脚本、不给图层表」
    // 的写法，一次 init 就有上百次未命中；2983846453 的混淆脚本 init 实测 108 次）。
    budget: opts.budgetEnabled !== false,
    streak: 0,
    runaway: false,
  }
  const thisScene = {
    // [we-scene patch 2026-11-04] **getLayer 必须接受数字下标**。
    // 作者脚本遍历层的标准写法是
    //   `for (i = 0; i < thisScene.getLayerCount(); ++i) thisScene.getLayer(i).name …`
    // （2732362906 的 visible 脚本靠它把「左/Big/Fix」层索引装进数组，再按索引
    // 置 visible）。旧实现只有按名查 `getSceneLayer(String(name))`，数字被串成
    // "0"/"1" 去撞名字，全部落哑代理 → 数组装满 undefined、`thisLayer ==
    // getLayer(idx)` 恒 false → 三层 visible 全被脚本改成 false，整屏纯黑。
    getLayer(name) {
      if (typeof name === 'number' && Number.isFinite(name)) {
        // 与官方逆向实现同口径：下标取整（`order[Math.floor(n)]`），
        // 越界 → undefined → 哑代理（官方对越界返回值无明文）。
        const l = liveLayers()[Math.floor(name)]
        return layerProxy(l && !l.destroyed ? l : null)
      }
      if (opts.getSceneLayer) {
        const l = opts.getSceneLayer(String(name))
        if (l && !l.destroyed) {
          getLayerState.streak = 0
          return layerProxy(l)
        }
      }
      // [issue #19] 条件型脚本：未命中直接 null（枚举/守卫终止）。
      if (getLayerState.strict || getLayerState.runaway) return null
      // 存量兼容：默认仍回哑代理；只在连续未命中失控时锁存为 null（见上方注释）。
      // 链式访问型脚本不开预算（null.prop 会 TypeError，兼容优先；见 getLayerState）。
      if (getLayerState.budget) {
        getLayerState.streak++
        if (getLayerState.streak >= GETLAYER_MISS_BUDGET) {
          getLayerState.runaway = true
          return null
        }
      }
      return layerProxy(null)
    },
    // [we-scene patch 2026-11-04] 官方 IScene.getLayerCount()：本仓此前**完全没有**，
    // 全库唯一作者写法的第一行就 TypeError → init 整个熔断（数组不建、层不显示）。
    // 与 getLayer(数字) 共用同一份 liveLayers()，保证 0..count-1 与 getLayer 下标一致。
    getLayerCount() {
      return liveLayers().length
    },
    createLayer(cfg) {
      if (typeof opts.createSceneLayer !== 'function') return layerProxy(null)
      let arg = cfg
      if (typeof cfg === 'string') {
        const wid = typeof opts.getWorkshopId === 'function'
          ? opts.getWorkshopId()
          : opts.workshopId
        arg = resolveWorkshopAssetPath(cfg, wid)
      }
      const created = opts.createSceneLayer(arg)
      if (created) return layerProxy(created)
      return layerProxy(null)
    },
    destroyLayer(arg) { markLayerDestroyed(resolveDestroyTarget(arg, opts), opts) },
    sortLayer: () => {},
    getLayerIndex(arg) {
      const list = typeof opts.enumerateSceneLayers === 'function' ? opts.enumerateSceneLayers() : []
      const name = arg && typeof arg === 'object' ? arg.name : String(arg || '')
      const i = list.findIndex((l) => l && l.name === name)
      return i < 0 ? 0 : i
    },
    enumerateLayers() {
      const list = typeof opts.enumerateSceneLayers === 'function' ? opts.enumerateSceneLayers() : []
      const out = []
      for (const l of list) {
        if (l && !l.destroyed) out.push(layerProxy(l))
      }
      return out
    },
    getAnimation(name) {
      if (typeof opts.getSceneAnimation === 'function') {
        const a = opts.getSceneAnimation(name)
        if (a) return a
      }
      // 语料不判空：`thisScene.getAnimation("ckk").play()`
      return makeNeutralAnimation()
    },
    getCameraTransforms() {
      const c = opts.cameraTransforms || { zoom: 1 }
      // [we-scene patch 2026-09-28] **必须返回 Vec3 实例，不能是裸数组/null**。
      // WE 的 `ICameraTransforms.eye/center` 是向量对象，作者脚本按
      // `initValue instanceof Vec2/Vec3` 分流（Free Cam 的 mixValue：不是向量就走
      // `result = 0` 再 `result.x = …` → `Cannot create property 'x' on number '0'`），
      // 也会直接 `.subtract()/.add()`（裸数组/null 立刻 TypeError，3281559867 实测
      // 两条错误都出在这里）。eye/center 缺省取“当前相机”，不留 null。
      const eye = c.eye && c.eye.length !== undefined ? c.eye : null
      const center = c.center && c.center.length !== undefined ? c.center : null
      const e = eye
        ? new Vec3(Number(eye[0]) || 0, Number(eye[1]) || 0, Number(eye[2]) || 0)
        : new Vec3(0, 0, 0)
      const ct = center
        ? new Vec3(Number(center[0]) || 0, Number(center[1]) || 0, Number(center[2]) || 0)
        : new Vec3(e.x, e.y, e.z - 1)
      return {
        zoom: typeof c.zoom === 'number' ? c.zoom : 1,
        center: ct,
        eye: e,
        parallaxAmount: typeof c.parallaxAmount === 'number' ? c.parallaxAmount : 0,
      }
    },
    setCameraTransforms(t) {
      const c = opts.cameraTransforms
      if (!c || !t || typeof t !== 'object') return
      // 向量字段归一到 [x,y,z] 数组（渲染侧 buildCamera 读的是数组）
      const toArr = (v) => {
        if (!v) return undefined
        if (Array.isArray(v)) return v.length >= 3 ? [Number(v[0]), Number(v[1]), Number(v[2])] : undefined
        if (typeof v === 'object' && Number.isFinite(Number(v.x)) && Number.isFinite(Number(v.y))) {
          return [Number(v.x), Number(v.y), Number(v.z) || 0]
        }
        return undefined
      }
      if (typeof t.zoom === 'number' && Number.isFinite(t.zoom) && t.zoom > 0) c.zoom = t.zoom
      const ce = toArr(t.center)
      if (ce) c.center = ce
      const ey = toArr(t.eye)
      if (ey) c.eye = ey
      if (typeof t.parallaxAmount === 'number') c.parallaxAmount = t.parallaxAmount
      // [we-scene patch 2026-09-28] 写入时间戳：宿主每帧只在**最近写过的**情况下
      // 才让脚本位姿接管相机（见 scene-mount 的 refreshRuntimeCamera）。
      // 没有它，Free Cam 脚本停止运行（切回其它机位）后，残留的 eye/center 会
      // 永久钉住相机。用 performance.now()（沙箱内可用；离线 verifier 也有）。
      try { c.stamp = (typeof performance !== 'undefined' ? performance.now() : Date.now()) } catch { /* 忽略 */ }
    },
    getInitialLayerConfig(arg) {
      if (typeof opts.getInitialLayerConfig === 'function') return opts.getInitialLayerConfig(arg)
      const layer = resolveDestroyTarget(arg, opts)
      return layer || null
    },
  }
  // [we-scene patch 2026-11-04] 内部出口：对象脚本的 `thisLayer` 必须与
  // `thisScene.getLayer(...)` 返回**同一个代理对象**。作者脚本用身份比较判定
  // 「我是不是当前该显示的那层」——2732362906 的 visible 脚本末行就是
  //   `value = (thisLayer == thisScene.getLayer(arrayIndexesLeftLayers[currentIndexLeft])) || …`
  // 此前 thisLayer 由 evalObjectScript 直接 makeObjectLayerProxy() 新建、而 getLayer 走
  // 本函数的 proxyCache，同一真实图层得到**两个不同对象** ⇒ 比较恒 false ⇒
  // 三层 visible 全被脚本写成 false（整屏纯黑）。官方 getLayer 返回稳定对象、
  // thisLayer 即其自身，这里把 thisLayer 也接到同一份缓存上，身份语义才对。
  Object.defineProperty(thisScene, LAYER_PROXY_KEY, { value: layerProxy })
  // [issue #19] 入口边界出口：每个 init/update/cursor/media/... 入口开始时清零「本入口
  // 连续未命中」计数；runaway 锁存不清（它代表这个脚本已经失控过，后续入口保持严格）。
  Object.defineProperty(thisScene, GETLAYER_MISS_STATE_KEY, {
    value: {
      beginEntry() {
        if (!getLayerState.runaway) getLayerState.streak = 0
      },
      get runaway() { return getLayerState.runaway },
      get strict() { return getLayerState.strict },
    },
  })
  return thisScene
}

/**
 * [we-scene patch 2026-09-28] WE 文档化的相机控制面 `shared.camera`。
 *
 * 官方脚本模板（本机 3281559867 的 Free Cam by Gariam）头部就写着这几个字段：
 *   targetPosition [Vec3] / targetAngles [Vec2] / targetDistance [number] —— 可写；
 *   currentPosition [Vec3] / currentAngles [Vec2] / currentDistance [number] —— 只读镜像；
 *   isDragging / mouseInput / mode('firstPerson'|'thirdPerson')。
 *
 * 缺它的后果：脚本顶层 `shared.camera.targetAngles.subtract(new Vec2(0, 90))`
 * 立刻 `Cannot read properties of null (reading 'subtract')` → 三振熔断 →
 * 作者写的「Free Camera mode 可用鼠标拖拽」整段消失（全库 28 处调用都在这张）。
 *
 * current* 必须是**活的**（每次读都取当前相机），否则脚本的拖拽增量算在快照上，
 * 相机纹丝不动 —— 所以用 getter，不用快照字段。
 */
export function makeSharedCamera(getLive) {
  const live = () => {
    const l = typeof getLive === 'function' ? getLive() : null
    return l && typeof l === 'object' ? l : null
  }
  const radToDeg = (r) => (r * 180) / Math.PI
  const cam = {
    targetPosition: new Vec3(0, 0, 0),
    targetAngles: new Vec2(0, 0),
    targetDistance: 0,
    mode: 'thirdPerson',
    mouseInput: true,
    isDragging: false,
    get currentPosition() {
      const l = live()
      const e = l && l.eye
      return e ? new Vec3(e[0], e[1], e[2]) : new Vec3(0, 0, 0)
    },
    get currentAngles() {
      const l = live()
      const e = l && l.eye
      const c = l && l.center
      if (!e || !c) return new Vec2(0, 0)
      const dx = c[0] - e[0]
      const dy = c[1] - e[1]
      const dz = c[2] - e[2]
      const heading = radToDeg(Math.atan2(dx, dz))
      const elevation = radToDeg(Math.atan2(dy, Math.hypot(dx, dz)))
      return new Vec2(heading, elevation)
    },
    get currentDistance() {
      const l = live()
      return l && Number.isFinite(Number(l.distance)) ? Number(l.distance) : 0
    },
  }
  return cam
}

function makeObjectLayerProxy(layer, opts) {
  // 骨骼覆写表：宿主按图层持有一份（与 computeSkinMatrices 第 4 参同一引用）。
  // getBoneOverrides 是函数，因为 thisScene.getLayer(name) 拿到的是**别的**图层，
  // 各层的覆写表互不相同。
  const boneOverrides = opts && typeof opts.getBoneOverrides === 'function' && layer
    ? opts.getBoneOverrides(layer)
    : null
  // [we-scene patch 2026-09-25] **惰性 store**：这几个 Vec3 只被 setter 当落笔前的暂存
  // （向量 getter 一律从图层读实时值并返回新快照，见下面 accessor 的注释），所以
  // 「以读为主」的访问（thisLayer / thisScene.getLayer / getParent / getChildren）
  // 过去为每次构造白建 5 个 Vec3 + 一个 angles 代理 —— 每个 Vec3 是对象 + getter/setter
  // 闭包共十余个分配。847 层 / 672 脚本的场景实测：makeObjectLayerProxy 自时间 3.1%、
  // makeVec3 2.2%（占 busy 时间约一成），其中大头就是这批没人读的 store。
  // 契约不变：store 里的值**从不被读回**（angles 除外，它按设计就是共享引用）。
  const store = {}
  const storeVec = (key) =>
    (store[key] ??= makeVec3(key === 'scale' || key === 'color' ? [1, 1, 1] : [0, 0, 0]))
  const storeAngles = () => (store.angles ??= makeScriptAngleVec(layer, opts))
  const proxy = {
    get name() { return (layer && layer.name) || '' },
    get id() { return (layer && layer.id) || 0 },
    // [we-scene patch] ITransform.originalOrigin：图层未被脚本/动画改动前的
    // 初始 origin（local 空间）。7 处拖拽脚本 resetPosition 用它复位
    // （`thisLayer.origin = thisLayer.originalOrigin`）。返回 Vec3 快照，
    // 缺省退回当前 localOrigin（无快照的动态建层场景）。
    get originalOrigin() {
      const a = (layer && (layer.originalOrigin || layer.localOrigin)) || [0, 0, 0]
      return makeVec3(a)
    },
    // [we-scene patch] 效果开关脚本（`effects[i].visible.script`）里的
    // `thisObject.visible` 指的是**那个效果**，不是整个图层。宿主通过
    // opts.targetEffect 指明重定向目标；不给则照旧写图层。
    // 写错对象的后果是整层被隐藏，而作者只想关掉一个效果。
    get visible() {
      const te = opts && opts.targetEffect
      if (te) return !!te.visible
      // 脚本读的是自身开关（visibleSelf），不是折叠后的有效可见性。
      // hide* 窗口脚本写完再读，应看到刚赋的值。
      if (!layer) return false
      return layer.visibleSelf !== undefined ? !!layer.visibleSelf : !!layer.visible
    },
    set visible(v) {
      const te = opts && opts.targetEffect
      if (te) { te.visible = !!v; return }
      if (!layer) return
      // 必须写 visibleSelf：parse 把「父隐藏」折进了子孙的 .visible，
      // 只改父层 .visible 不会让子层复活（3122339805 Eyes/Numbers 粉条）。
      layer.visibleSelf = !!v
      // [we-scene patch 2026-09-25] 宿主给了 markVisibilityDirty 就走**合并通道**：
      // 帧内脚本批量写 visible 时逐次全树重算会把 O(层数) 变成 O(层数×写次数)
      // （847 层场景实测近三成稳态 CPU 在这条链上，见 scene-mount 的同名注释）。
      // 没有这个通道时行为不变（立即重算，或退化成直接写 .visible）。
      if (typeof opts.markVisibilityDirty === 'function') {
        opts.markVisibilityDirty()
      } else if (typeof opts.recomputeVisibility === 'function') {
        opts.recomputeVisibility()
      } else {
        layer.visible = !!v
      }
    },
    get alpha() { return layer && typeof layer.alpha === 'number' ? layer.alpha : 1 },
    set alpha(v) { if (layer) layer.alpha = Number(v) || 0 },
    // [we-scene patch] 透视层开关（2890473419 等 4 张 / 16 层，WE 编辑器 Perspective
    // 模板 init 里 `thisLayer.perspective = true`）。以前代理没有这栏，赋值只落在
    // 代理对象的 expando 上，渲染器永远看不到 → 3D 卡片倾斜静默退化成 2D。
    // createLayer({perspective:true}) 的阴影克隆层则经 createSceneLayer 展开早已带旗标。
    get perspective() { return !!(layer && layer.perspective) },
    set perspective(v) { if (layer) layer.perspective = !!v },
    get brightness() { return layer && typeof layer.brightness === 'number' ? layer.brightness : 1 },
    set brightness(v) { if (layer) layer.brightness = Number(v) || 0 },
    get text() { return layer && layer.text !== undefined ? String(layer.text) : '' },
    set text(v) {
      if (!layer) return
      if (typeof v === 'boolean') return
      layer.text = v == null ? '' : String(v)
    },
    get pointsize() { return (layer && layer.textPointsize) || 24 },
    set pointsize(v) { if (layer) layer.textPointsize = Number(v) || 24 },
    // 文字脚本 `thisLayer.font = 'fonts/….otf'`：对象代理也要能写回，否则
    // getLayer('旋转文字1').font 的赋值进空气，21 档字体切不换。
    get font() { return (layer && layer.textFont) || '' },
    set font(v) { if (layer) layer.textFont = String(v || '') },
    // 音频条模板写 `bar.alignment = 'bottom'|'centre'|'top'`（2652493753）
    get alignment() { return (layer && layer.alignment) || 'center' },
    set alignment(v) {
      if (!layer) return
      const s = String(v || 'center').toLowerCase()
      layer.alignment = s === 'centre' ? 'center' : s
    },
    // 骨骼：有 puppet 且宿主给了覆写表就接真实 MDL，否则退回中性值
    // （见 makeBoneApi 的说明；中性 getBoneCount()=0 会让拖拽脚本的
    // cursorDown 循环一次都不跑，从而整段逻辑安全地不生效）
    ...(layer && layer.puppet && boneOverrides
      ? makeBoneApi(layer, boneOverrides)
      : {
          getBoneCount: () => 0,
          getBoneIndex: () => 0,
          getBoneTransform: () => {
            // 注意 translation 必须支持**无参 getter**：语料里 14 次这样用，
            // 返回 undefined 会让紧接的 .copy()/.subtract() 立刻 TypeError。
            const d = {
              translation(v) { return v === undefined ? new Vec3(0, 0, 0) : d },
              rotation() { return d },
              scale() { return d },
            }
            return d
          },
          setBoneTransform: () => {},
          applyBonePhysicsImpulse: () => {},
        }),
    getParent: () => {
      // 全库 70 处 / 6 张。mi 模板用 parent.visible 决定点击是否生效
      // （3238423642 等）；getParent()===null 时 `parent.visible` TypeError 熔断。
      // parse 已把子 origin 合并进世界坐标，但 parentId 仍在：这里只返回父层
      // 代理，不改 origin 空间。
      if (!layer || layer.parentId == null) return null
      const p = opts && typeof opts.getSceneLayerById === 'function'
        ? opts.getSceneLayerById(layer.parentId)
        : null
      if (!p || p.destroyed) return null
      return makeObjectLayerProxy(p, opts)
    },
    getChildren: () => {
      // 3790527023 媒体播放器：init 里 thisLayer.getChildren() 按层名解析
      // `"Artist $ Title * mm:ss"` 作为本地播放列表。空数组 = 零首歌。
      const ids = (layer && layer.childIds) || []
      if (!ids.length) return []
      const lookup = opts && typeof opts.getSceneLayerById === 'function'
        ? opts.getSceneLayerById
        : null
      if (!lookup) return []
      const out = []
      for (const id of ids) {
        const c = lookup(id)
        if (c && !c.destroyed) out.push(makeObjectLayerProxy(c, opts))
      }
      return out
    },
    // [we-scene patch] 关键帧动画：改为返回**真实控制器**。
    // 此前一律返回 makeNeutralAnimation() —— 纯 no-op，`play()` 什么也不做。
    // 于是 2938612768 的封面淡入（mediaThumbnailChanged 里 `anim.stop(); anim.play()`）
    // 表现为「封面瞬切、没有过渡」。全库 126 处动画 / 25 张壁纸。
    // 控制器由宿主在解析阶段建好挂到 layer.animations（名字 → 控制器）与
    // layer.animationList（声明顺序）。取不到时仍回退中性对象：语料不判空，
    // 拿 null 会 TypeError 熔断。
    getAnimation: (key) => {
      const map = layer && layer.animations
      const list = (layer && layer.animationList) || []
      // [we-scene patch] 官方 IThisPropertyObject 语义：无参 = **当前属性自己的**
      // 动画（宿主按挂载点经 opts.getAnimationForProperty 提供）。此前一律给
      // animationList[0] —— 3163060610 的 21 个常量脚本拿到同层 origin 动画
      //（frameCount 都对不上），CAniClass 包错对象，折叠/展开交互整体瘫痪。
      if (key === undefined || key === null || key === '') {
        if (typeof opts.getAnimationForProperty === 'function') {
          const own = opts.getAnimationForProperty()
          if (own) return own
        }
        return list[0] || makeNeutralAnimation()
      }
      if (map && map[key]) return map[key]
      if (typeof key === 'number' && list[key]) return list[key]
      if (typeof key === 'string' && /^\d+$/.test(key) && list[Number(key)]) return list[Number(key)]
      return makeNeutralAnimation()
    },
    getAnimationLayer: (key) => {
      // [we-scene patch] IAnimationLayer（puppet 的 MDL clip 层，区别于属性动画
      // IAnimation）：按层名/索引取，返回该层自己的播放控制器。3396722575 的
      // 「错帧」机制 `thisLayer.getAnimationLayer('头部转动').stop()`、帧事件后
      // play() 全靠它。旧实现只查属性动画表，名字查不到 → 中性对象，stop/play 空转。
      const al = (layer && layer.animationLayers) || []
      let target = null
      if (typeof key === "number") target = al[key] || null
      else if (typeof key === "string" && /^\d+$/.test(key)) target = al[Number(key)] || null
      else if (typeof key === "string") target = al.find((x) => x && x.name === key) || null
      if (target) {
        // [we-scene patch 2026-09-28] IAnimationLayer 的完整面：
        //   · setFrame(n)：把该 clip 的播放头钉到第 n 帧（WE 攻击/受击脚本常用
        //     `getAnimationLayer("Attack Hammer").setFrame(5)` 起手）；
        //   · getAnimation(name)：返回该层里**命名的动画**控制器（"go"/"appear"/
        //     "fade"…）。本仓一条 animationlayer 就是一个 clip，子动画名即它本身，
        //     所以直接返回同一个包装器 —— play/pause/setFrame/isPlaying 语义一致。
        //   缺这两条时 3281559867 的 `getAnimationLayer("Trip").getAnimation("go").play()`
        //   每帧 TypeError（全库 82 处调用，全都在这张），主控脚本三振熔断 ⇒ 两个角色
        //   永远不动。
        const ctrl = {
          play: () => target.play?.(),
          pause: () => target.pause?.(),
          stop: () => target.stop?.(),
          setFrame: (f) => target.setFrame?.(f),
          isPlaying: () => target.playing !== false && !target.paused,
          get frame() { return target.clock && typeof target.clock.frame === "number" ? target.clock.frame : null },
          get visible() { return target.visible !== false },
          set visible(v) { target.visible = !!v },
          get rate() { return target.rate ?? 1 },
          set rate(v) { target.rate = Number(v) || 1 },
          get name() { return target.name || "" },
        }
        ctrl.getAnimation = () => ctrl
        return ctrl
      }
      // 回落到属性动画控制器（旧调用方：数字索引的字段动画）
      const map = layer && layer.animations
      const list = (layer && layer.animationList) || []
      if (map && map[key]) return map[key]
      if (typeof key === "number" && list[key]) return list[key]
      if (typeof key === "string" && /^\d+$/.test(key) && list[Number(key)]) return list[Number(key)]
      return makeNeutralAnimation()
    },
    getAnimationLayerCount: () => {
      // 优先 puppet 动画层数（脚本多数字索引针对它）；无则回落属性动画列表。
      const al = (layer && layer.animationLayers) || []
      return al.length || ((layer && layer.animationList) || []).length
    },
    getTextureAnimation: () => makeTextureAnimation(layer),
    // [we-scene patch] ISoundLayer / IVideoTexture 播放控制。
    // 此前 play/pause/stop 是空 stub、getVideoTexture 恒 null：
    //   - 3292361861 `init` 里 `thisLayer.getVideoTexture().stop()` —— 拿 null
    //     立刻 TypeError，整段交互（含点耳朵播语音）三振熔断；
    //   - 2887099508 点书本/耳朵/切 BGM 走 `getLayer('语言1').play()`，stub
    //     什么都不做；宿主还把 startsilent 的语音一律 au.play()，一加载就抢播。
    // 句柄挂在图层的 soundCtl / videoCtl 上，由宿主把 HTMLAudio/Video 接进来。
    // 没有媒体时仍返回可调用对象（语料不判空），写入落到空气。
    play: () => { layer && layer.soundCtl && layer.soundCtl.play && layer.soundCtl.play(); layer && layer.videoCtl && layer.videoCtl.play && layer.videoCtl.play() },
    pause: () => { layer && layer.soundCtl && layer.soundCtl.pause && layer.soundCtl.pause(); layer && layer.videoCtl && layer.videoCtl.pause && layer.videoCtl.pause() },
    stop: () => { layer && layer.soundCtl && layer.soundCtl.stop && layer.soundCtl.stop(); layer && layer.videoCtl && layer.videoCtl.stop && layer.videoCtl.stop() },
    isPlaying: Object.assign(() => {
      const s = layer && layer.soundCtl && typeof layer.soundCtl.isPlaying === 'function' && layer.soundCtl.isPlaying()
      const v = layer && layer.videoCtl && typeof layer.videoCtl.isPlaying === 'function' && layer.videoCtl.isPlaying()
      return !!(s || v)
    }, {
      valueOf() {
        const s = layer && layer.soundCtl && typeof layer.soundCtl.isPlaying === 'function' && layer.soundCtl.isPlaying()
        const v = layer && layer.videoCtl && typeof layer.videoCtl.isPlaying === 'function' && layer.videoCtl.isPlaying()
        return !!(s || v)
      },
      toString() {
        const s = layer && layer.soundCtl && typeof layer.soundCtl.isPlaying === 'function' && layer.soundCtl.isPlaying()
        const v = layer && layer.videoCtl && typeof layer.videoCtl.isPlaying === 'function' && layer.videoCtl.isPlaying()
        return String(!!(s || v))
      },
    }),
    get volume() {
      if (layer && layer.soundCtl && typeof layer.soundCtl.getVolume === 'function') return layer.soundCtl.getVolume()
      const n = layer && layer.soundprops && layer.soundprops.volume
      return typeof n === 'number' ? n : 1
    },
    set volume(v) {
      const n = Number(v)
      if (!Number.isFinite(n) || !layer) return
      const c = Math.max(0, Math.min(1, n))
      if (layer.soundprops) layer.soundprops.volume = c
      if (layer.soundCtl && typeof layer.soundCtl.setVolume === 'function') layer.soundCtl.setVolume(c)
    },
    getVideoTexture: () => makeVideoTextureHandle(layer),
    getTransformMatrix: () => {
      // 全库 12 处 / 4 张。列主序 4×4，m[12]/m[13] = 世界 origin x/y
      // （WE origin 空间，Y-up）。3238423642 用 `m[12] > canvasSize.x/2`
      // 判断左右半屏。返回 null 会在 `.m` 上 TypeError。
      const o = (layer && layer.origin) || [0, 0, 0]
      const m = new Float32Array(16)
      m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1
      m[12] = o[0] || 0
      m[13] = o[1] || 0
      m[14] = o[2] || 0
      return { m }
    },
    // 见 makeEffectHandle：名字或索引取效果，取不到也返回句柄（脚本不判空）
    /**
     * [we-scene patch 2026-09-28] `ILayer.emitParticles(count)`（WE 官方 API，
     * IThisSceneObject 也有）：在粒子层上一次性爆发 count 颗。
     *
     * 为什么必须实现：3281559867 的比赛主控脚本（kirby/dedede/Food 的 origin）
     * 每次吃食物/撞块都调它 —— 缺失时 `thisScene.getLayer("Food_Sparkles_K")
     * .emitParticles is not a function` 每帧 TypeError，三振之后**整个 update 熔断**，
     * 于是两个角色永远停在原地、状态机永不推进（「动画完全不对」的真根因）。
     * 宿主经 opts.emitParticles 提供实现（scene-mount 里按 layer.id 找粒子系统）；
     * 没接上时静默 0 —— 与其它"未接线 API"同约定，绝不抛。
     */
    emitParticles: (count) => {
      try {
        const fn = opts && opts.emitParticles
        if (typeof fn !== 'function' || !layer) return 0
        return fn(layer, count) | 0
      } catch {
        return 0
      }
    },
    getParticleSystem: () => makeParticleSystemHandle(layer, opts),
    getEffect: (key) => {
      const list = (layer && layer.effects) || null
      if (!list || list.length === 0) return makeEffectHandle(null, opts)
      if (typeof key === 'number' || (typeof key === 'string' && /^\d+$/.test(key))) {
        return makeEffectHandle(list[Number(key)] || null, opts)
      }
      const name = String(key)
      return makeEffectHandle(list.find((e) => e && e.name === name) || null, opts)
    },
    // [we-scene patch] IMaterial getMaterial(index)（1712475860 Dino Run：
    // applyUserProperties 按关卡改 godrays pass 的 raythreshold/rayintensity）。
    // 返回该层第 index 个效果 pass 的可写常量袋：写入落到
    // materialPasses[index].constantshadervalues，bindConstants 当帧读到。
    // 取不到（无效果/越界）仍给一个可读写的临时袋（脚本不判空，赋 null 会
    // TypeError 熔断整个 applyUserProperties），值至少能回读。
    getMaterial(index) {
      const eff = layer && Array.isArray(layer.effects) ? layer.effects : null
      let bag = null
      if (eff) {
        const flat = []
        for (const e of eff) for (const mp of (e.materialPasses || [])) flat.push(mp)
        const mp = flat[Number(index)]
        if (mp) {
          mp.constantshadervalues = mp.constantshadervalues || {}
          bag = mp.constantshadervalues
        }
      }
      if (!bag) bag = (layer && layer.__dummyMaterialBags?.[Number(index)]) || null
      if (!bag) {
        bag = {}
        if (layer) {
          (layer.__dummyMaterialBags ||= {})[Number(index)] = bag
        }
      }
      return bag
    },
  }
  Object.defineProperty(proxy, 'angles', {
    enumerable: true,
    get() { return storeAngles() },
    set(v) {
      if (layer && Array.isArray(layer.angles)) {
        const r = scriptAnglesToRad(v)
        // 与分量写入同一条 localAngles 通道（makeScriptAngleVec 注释）：
        // 只写 world 会被同帧 recomposeWorld 冲掉（2890473419 透视模板）。
        if (Array.isArray(layer.localAngles)) {
          layer.localAngles[0] = r[0]; layer.localAngles[1] = r[1]; layer.localAngles[2] = r[2]
        }
        const isTopLevel = layer.parentId === undefined || layer.parentId === null
        if (isTopLevel) {
          layer.angles[0] = r[0]
          layer.angles[1] = r[1]
          layer.angles[2] = r[2]
        } else if (opts && typeof opts.markTransformDirty === 'function') {
          opts.markTransformDirty(layer)
        }
      }
    },
  })
  // 向量字段：读回实时值、写回图层数组。
  // getter 必须返回**新快照**而非共享 store：官方 thisLayer.origin 是值语义，
  // 脚本常把引用长期持有（2315163178 Simple Visualizer：init 里
  // `baseOrigin = thisLayer.origin`，bars[0] 就是 thisLayer，update 每帧
  // `bar.origin = base+30` 会经 setter 写回模板层数组——getter 若回填同一 store，
  // baseOrigin 下一帧跟着涨，64 根条每帧 +30 跑出屏幕）。全库语料 0 处
  // `thisLayer.<vec>.<member> =` 成员直写，快照语义无回归面。
  // [we-scene patch] origin/scale 经 thisLayer / thisScene.getLayer() 写回时必须落
  // **local 槽**（localOrigin/localScale），与对象脚本 update 返回值的写回空间一致
  //（见 scene-mount 的 LOCAL_SLOT）：作者坐标是父级相对空间，world 三件套每帧由
  // recomposeWorld 从 local 合成。
  // 2983846453 昼夜开关：visible 字段脚本在 update 里用
  // `thisScene.getLayer('yuan1').origin = new Vec3(…)` 移动开关圆片（副作用不在
  // click 里，在每帧 update 里 lerp）。旧 setter 只写 world origin，而这些圆片层
  // 的 origin 字段绑了脚本（哪怕整段被注释）→ collectTransformDirty 把它们收进
  // 脏集合 → 同一帧稍后的 recomposeWorld 用没变的 localOrigin 覆盖 world，滑动
  // 每帧被冲掉（手动只调 update 不 recompose 时能移到 2061，真实帧循环里恒在
  // 1773）。写 local 后：顶层层 local===world 立即同步，子层标脏由 recompose 合成。
  // size/color 没有父子空间问题，仍写 world（size 且故意不回写，避免 FBO 抖动）。
  const LOCAL_VEC_SLOT = { origin: 'localOrigin', scale: 'localScale' }
  for (const key of ['origin', 'scale', 'size', 'color']) {
    Object.defineProperty(proxy, key, {
      enumerable: true,
      get() {
        // 变换字段读 local 槽（作者坐标空间，刚写入即可读回）；缺 local 的合成层
        // 退回 world；scale 缺省 1、origin 缺省 0。
        const localSlot = LOCAL_VEC_SLOT[key]
        const fallback = key === 'scale' ? [1, 1, 1] : [0, 0, 0]
        const a = layer && localSlot && Array.isArray(layer[localSlot])
          ? layer[localSlot]
          : (layer && Array.isArray(layer[key]) ? layer[key] : null)
        return makeVec3(a || fallback)
      },
      set(v) {
        const a = normVec(v)
        const sv = storeVec(key)
        sv.x = a[0]; sv.y = a[1]; sv.z = a[2]
        const localSlot = LOCAL_VEC_SLOT[key]
        if (!layer) return
        if (localSlot) {
          if (Array.isArray(layer[localSlot])) {
            layer[localSlot][0] = a[0]; layer[localSlot][1] = a[1]; layer[localSlot][2] = a[2]
          }
          // 顶层层层 local===world，立即同步 world，本帧渲染 / hit-test / 脚本紧接
          // 读回都拿到新值；子层 world 含父变换，不能直接填 local，标记为脏让宿主
          // 在本帧 recompose 阶段从父链合成（sceneApi.markTransformDirty）。
          const isTopLevel = layer.parentId === undefined || layer.parentId === null
          if (isTopLevel && Array.isArray(layer[key])) {
            layer[key][0] = a[0]; layer[key][1] = a[1]; layer[key][2] = a[2]
          } else if (!isTopLevel && typeof opts.markTransformDirty === 'function') {
            opts.markTransformDirty(layer)
          }
        } else if (Array.isArray(layer[key]) && key !== 'size') {
          // size 是渲染几何的输入，脚本改它会让效果链 FBO 尺寸抖动，不回写
          layer[key][0] = a[0]; layer[key][1] = a[1]; layer[key][2] = a[2]
        }
      },
    })
  }
  void opts
  return proxy
}

/** `/` 前是否处于「期望表达式」位置（用于把正则字面量整体挖空，见 source-scan 同款启发式）。 */
function regexAllowedForGetLayerScan(prevSignificant) {
  if (prevSignificant === '') return true
  return '([{,;:!&|?+-*/%<>^~='.includes(prevSignificant)
}

/**
 * [issue #19] 把注释、字符串、模板字面量与正则字面量挖成空格，只留代码结构。
 * 为什么要这么麻烦：`// while (getLayer(...))` 这类注释/文档字符串在 426 目录语料里
 * 很常见；直接正则会把「直接写不存在图层」的存量脚本误判成条件型脚本，切到严格
 * null 后变成 TypeError（issue #19 的一行补丁就是这样打爆 7 张壁纸的）。
 * 保留换行以维持行号无关的可读性；分类只看结构，不需要精确偏移。
 */
function sanitizeForGetLayerScan(scriptBody) {
  // 混淆写法 `thisScene['getLayer'](...)` 归一成 `thisScene.getLayer(...)` 再扫；
  // 字符串挖空后键名会消失，所以必须在挖空之前归一。
  const src = String(scriptBody).replace(/\[\s*(['"])getLayer\1\s*\]/g, '.getLayer')
  let out = ''
  let i = 0
  let prev = ''
  const n = src.length
  while (i < n) {
    const c = src[i]
    const c2 = src[i + 1]
    if (c === '/' && c2 === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i++ }
      continue
    }
    if (c === '/' && c2 === '*') {
      out += '  '
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' '
        i++
      }
      if (i < n) { out += '  '; i += 2 }
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c
      out += ' '
      i++
      while (i < n) {
        const d = src[i]
        if (d === '\\') { out += '  '; i += 2; continue }
        if (d === quote) { out += ' '; i++; break }
        out += d === '\n' ? '\n' : ' '
        i++
      }
      prev = ' '
      continue
    }
    if (c === '/' && regexAllowedForGetLayerScan(prev)) {
      // 正则字面量：整体挖空（含字符类里的 / 与转义）；换行视为不是正则，退化除号。
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < n) {
        const d = src[j]
        if (d === '\\') { j += 2; continue }
        if (d === '[') inClass = true
        else if (d === ']') inClass = false
        else if (d === '/' && !inClass) { closed = true; break }
        else if (d === '\n') break
        j++
      }
      if (closed) {
        for (let k = i; k <= j; k++) out += src[k] === '\n' ? '\n' : ' '
        i = j + 1
        prev = ' '
        continue
      }
    }
    out += c
    if (!/\s/.test(c)) prev = c
    i++
  }
  return out
}

/** getLayer 调用所在的最近未闭合 `(` 是否属于 if/while/for 头（保守近似）。 */
function getLayerCallInControlHeader(code, callStart) {
  let depth = 0
  for (let i = callStart - 1; i >= 0; i--) {
    const c = code[i]
    if (c === ')') depth++
    else if (c === '(') {
      if (depth === 0) {
        const head = code.slice(Math.max(0, i - 24), i)
        return /(?:if|while|for)\s*$/.test(head)
      }
      depth--
    }
  }
  return false
}

/**
 * [issue #19] 脚本是否把 getLayer 结果当作**条件/真值**使用。
 *
 * 只对这类脚本切「按名未命中返回 null」：它们本来就需要 null 才能终止枚举/守卫；
 * 直接 `getLayer(name).visible = …` 的存量脚本继续拿哑代理（CASEBOOK:1096 的兼容契约）。
 * 判定刻意保守（漏判由 GETLAYER_MISS_BUDGET 兜底，误判会打爆存量脚本）：
 *   - `while/if/for (… getLayer(…) …)` 且调用结果没有后续 `.`/`[` 链式访问；
 *   - `!getLayer(…)` / `getLayer(…) && …` / `… || getLayer(…)`；
 *   - `let x = getLayer(…)` 之后 `if (x)` / `while (x)` / `!x` / `x && …` / `x || …`。
 * 注释/字符串先挖空，避免把文档里的示例当成代码。
 */
function classifyGetLayerScript(scriptBody) {
  const result = { strict: false, chained: false }
  if (!/\bgetLayer\b/.test(scriptBody)) return result
  const code = sanitizeForGetLayerScan(scriptBody)
  for (const m of code.matchAll(/\bgetLayer\s*\(/g)) {
    const open = m.index + m[0].lastIndexOf('(')
    let depth = 0
    let end = -1
    for (let i = open; i < code.length; i++) {
      const c = code[i]
      if (c === '(') depth++
      else if (c === ')') {
        depth--
        if (depth === 0) { end = i; break }
      }
    }
    if (end < 0) continue
    const after = code.slice(end + 1)
    const first = (after.match(/^\s*(\S)/) || [])[1] || ''
    // 调用结果被链式取属性/下标：不是「结果本身作条件」，保持哑代理（否则 null.prop 会 TypeError）。
    if (first === '.' || first === '[') { result.chained = true; continue }
    const before = code.slice(0, m.index)
    if (getLayerCallInControlHeader(code, m.index)) result.strict = true
    if (/(?:&&|\|\||!)\s*$/.test(before)) result.strict = true
    if (/^\s*(?:&&|\|\||\?|===|!==|==|!=)/.test(after)) result.strict = true
    if (/(?:===|!==|==|!=)\s*$/.test(before)) result.strict = true
  }
  // `let child = thisScene.getLayer(layerName); if (child) …`（3819697503 的 CSAV 枚举写法）。
  for (const m of code.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;{}]{0,400}\bgetLayer\s*\(/g)) {
    const id = m[1]
    const esc = id.replace(/\$/g, '\\$')
    if (new RegExp(`(?:if|while|for)\\s*\\(\\s*!?\\s*${esc}\\s*\\)`).test(code)) result.strict = true
    if (new RegExp(`(?:&&|\\|\\|)\\s*!?\\s*${esc}\\b`).test(code)) result.strict = true
    if (new RegExp(`!\\s*${esc}\\b`).test(code)) result.strict = true
  }
  return result
}

/**
 * [we-scene patch] 求值 WE **对象脚本**（绑在 scale/origin/color/alpha/brightness/angles
 * 等 scene.json 字段上的脚本，区别于文字对象的 text.script）。经典用法：音频条的
 * scale 脚本读 engine.registerAudioBuffers(...)[频段] 逐帧改写 scale.y（3078285611
 * 底部 11 根音条即此）。
 *
 * 语义与文字脚本同族：createScriptProperties()/engine/thisScene 缺省提供，
 * update(value) 每帧调用——value 是字段的当前值（vec3 字段传可变 {x,y,z}，
 * **入参会升到 Vec3 原型**，标量字段传数字），脚本原地改写或返回新值，
 * **不做字符串化**（文字脚本专用）。
 * 解析/执行失败返回 null（调用方回退字段静态快照）；连续出错 3 次熔断。
 */
export function evalObjectScript(script, scriptprops, opts = {}) {
  if (typeof script !== 'string' || script.length === 0) return null
  const body = scriptToFunctionBody(script)
  // [issue #19] 条件型脚本（枚举/守卫）按名未命中返回 null；链式访问型脚本保持
  // 哑代理且不启用预算兜底（null.prop 会 TypeError）。允许宿主显式覆盖 strict。
  const getLayerUsage = classifyGetLayerScript(body)
  const strictNameMiss = opts.strictNameMiss === true || getLayerUsage.strict
  const budgetEnabled = opts.budgetEnabled !== false && !getLayerUsage.chained

  const spValues = {}
  if (scriptprops && typeof scriptprops === 'object') {
    // [we-scene patch] scriptProperties 的 {user: 属性名, value: 快照} 包装定义成
    // **活属性**（WE 的 scriptProperties 是活代理，永远读现值）：
    // 3078285611 的音频球位置脚本快照是 50/50，用户实际滑到了 1720/105——
    // 按快照求值会把整组均衡器甩到画面左外。此前只在 eval 时解一次，
    // 热更后读到的还是旧值（3233141951 拖拽边界 newproperty30）。
    for (const [k, v] of Object.entries(scriptprops)) defineLiveScriptProp(spValues, k, v, opts.userProperties)
  }
  const builder = new Proxy(() => builder, {
    apply() {
      return builder
    },
    get(_t, name) {
      if (name === 'finish') return () => spValues
      if (typeof name === 'string' && ADD_METHOD_RE.test(name)) {
        return (def) => {
          if (def && typeof def === 'object' && typeof def.name === 'string') {
            if (!(def.name in spValues)) {
              spValues[def.name] = declaredDefault(name, def)
            } else {
              // scene 值已存在（含 {user,value} 包装解出的快照）：按声明类型补转换
              applyDeclaredType(spValues, name, def.name)
            }
          }
          return builder
        }
      }
      return undefined
    },
  })

  const engine = {
    // [we-scene patch] registerAsset 必须把路径**原样返回**：脚本拿到的返回值
    // 会直接喂给 thisScene.createLayer（1712475860 的金币 coinget）。
    // 旧 no-op 返回 undefined → createLayer(undefined) 造出无贴图空层，金币永远不显示。
    registerAsset: (p) => p,
    frametime: 1 / 60,
    runtime: 0,
    canvasSize: engineCanvasSize(opts.canvasSize),
    screenResolution: opts.screenResolution || { x: 1920, y: 1080 },
    timeOfDay: typeof opts.timeOfDay === 'number' ? opts.timeOfDay : 0,
    userProperties: opts.userProperties || {},
    AUDIO_RESOLUTION_16: 16,
    AUDIO_RESOLUTION_32: 32,
    AUDIO_RESOLUTION_64: 64,
    setTimeout: opts.setTimeout || defaultEngineTimer,
    clearTimeout: opts.clearTimeout || (() => {}),
    setInterval: opts.setInterval || defaultEngineTimer,
    clearInterval: opts.clearInterval || (() => {}),
    openUserShortcut: opts.openUserShortcut || (() => {}),
    isRunningInEditor: dualFlag(opts.isRunningInEditor),
    isScreensaver: !!opts.isScreensaver,
  }
  applyEngineHost(engine, opts)
  const audioViews = opts.audioViews
  engine.registerAudioBuffers = (n) => {
    const k = audioBufferSize(n)
    let v = audioViews ? audioViews.get(k) : undefined
    if (!v) {
      v = {
        left: new Float32Array(k),
        right: new Float32Array(k),
        average: new Float32Array(k),
      }
      if (audioViews) audioViews.set(k, v)
    }
    return v
  }

  const shared = opts.shared || {}
  ensureSharedCtxGetter(shared)
  const sandboxGlobal = { console: makeSandboxConsole() }
  // [we-scene patch] input 由宿主注入共享视图（每帧就地重填），未注入时退化为全 0
  const input = makeInput(opts.inputView)

  // [we-scene patch] thisLayer / thisScene：对象脚本沙箱改动前**完全没有**这两个全局，
  // 于是拖拽/悬停类 cursor* 回调一进来就 ReferenceError 熔断（实测 66 次，
  // 是 cursor 回调最大的单一失败原因）。它们恰恰是互动的核心：
  //   - 3299228616 的 cursorMove 拖拽猫：读 thisLayer.scale/size、写 thisLayer.origin；
  //   - 2998757800 的 cursorDown 抓骨骼：thisLayer.getBoneCount/getBoneTransform；
  //   - 3292361861：thisScene.getLayer(name) 跨层联动。
  // 宿主注入真实图层对象（opts.layer）时直接给脚本；未注入则给一份哑层，
  // 让脚本逻辑跑完而不是崩掉（与 thisScene.createLayer 的既有降级策略一致）。
  const layerRef = opts.layer || null
  const workshopId = opts.workshopId != null ? opts.workshopId : extractWorkshopId(script)
  const thisScene = makeThisScene({
    ...opts,
    workshopId,
    getWorkshopId: () => workshopId,
    strictNameMiss,
    budgetEnabled,
  })
  // [issue #19] 入口边界：每次 init/update/cursor/media/... 开始清零「本入口连续未命中」
  // 计数（runaway 锁存不在此清）。
  const beginGetLayerEntry = () => {
    const state = thisScene[GETLAYER_MISS_STATE_KEY]
    if (state) state.beginEntry()
  }
  // [we-scene patch 2026-11-04] thisLayer 必须与 thisScene.getLayer(...) 同代理身份：
  // 作者脚本用 `thisLayer == thisScene.getLayer(idx)` 判定「当前该显示的层」
  // （2732362906 的 visible 脚本末行）。此前这里另起一个 makeObjectLayerProxy，
  // 与 getLayer 的缓存代理是两个对象，`==` 恒 false ⇒ 层被脚本隐藏到整屏纯黑。
  const thisLayer = thisScene[LAYER_PROXY_KEY](layerRef)
  const effectiveThisObject = makeConstantObjectProxy(thisLayer, opts.constantTarget)
  let fns
  wrapSandboxTimers(engine, shared, thisLayer, effectiveThisObject, () => syncSandboxShared(fns, shared))

  const execBody = rewriteDynamicSandboxRefs(body)
  const ctxStack = ensureSharedCtxGetter(shared)
  if (ctxStack) ctxStack.push({ layer: thisLayer, obj: effectiveThisObject })
  try {
    const factory = new Function(
      // [we-scene patch] P1-3：形参不再手抄。对象沙箱的形参序列**就是声明表原序**
      // （与 evalTextScript 的排列不同：那里 thisLayer/thisScene 在第 3/4 位、
      // localStorage 在末位）。实参表逐位对齐下面的 42 个位置。
      ...SANDBOX_PARAM_NAMES,
      // [we-scene patch] 别名注入：2955378002 的脚本把 localStorage 写成小写
      // `localstorage`（作者笔误），WE 侧可运行而这里会 ReferenceError 熔断该入口。
      '"use strict";\nvar localstorage = localStorage;\n' + execBody +
      '\n;return {' +
      'update: typeof update === "function" ? update : null,' +
      'init: typeof init === "function" ? init : null,' +
      'applyUserProperties: typeof applyUserProperties === "function" ? applyUserProperties : null,' +
      // [we-scene patch] 6 个指针回调（同 evalTextScript，见那里的说明）。
      // 字段脚本里 cursor* 同样常见：3299228616 的 visible.script 用 cursorMove
      // 拖拽猫、2998757800 的 visible.script 用 cursorDown 抓骨骼 —— 都挂在
      // `visible` 字段上，靠回调做互动而不是靠 update 返回值。
      'cursorClick: typeof cursorClick === "function" ? cursorClick : null,' +
      'cursorEnter: typeof cursorEnter === "function" ? cursorEnter : null,' +
      'cursorLeave: typeof cursorLeave === "function" ? cursorLeave : null,' +
      'cursorDown: typeof cursorDown === "function" ? cursorDown : null,' +
      'cursorUp: typeof cursorUp === "function" ? cursorUp : null,' +
      'cursorMove: typeof cursorMove === "function" ? cursorMove : null,' +
      // [we-scene patch] 媒体回调此前**一个都没收集**（evalTextScript 至少收了
      // mediaPropertiesChanged，这里是零）。全库 308 处声明里 264 处挂在对象字段与
      // 效果常量上，全部落在这个函数 —— 不收集就等于媒体集成整体不存在。
      MEDIA_CALLBACKS.map((n) => `${n}: typeof ${n} === "function" ? ${n} : null,`).join('') +
      // [we-scene patch] 官方 AnimationEvent：播放头越过某帧时同层脚本的
      // animationEvent(event, value) 回调（24 处帧事件全在 3163060610，
      // 骨骼事件另 4 张；IAnimation 上没有任何注册 API，这是唯一消费口）。
      'animationEvent: typeof animationEvent === "function" ? animationEvent : null,' +
      // [we-scene patch] resizeScreen(size: Vec2)：画布尺寸变化（含首帧）回调，
      // 3396722575 / 3405117965 的自适应缩放模板唯一的钩子。
      'resizeScreen: typeof resizeScreen === "function" ? resizeScreen : null,' +
      '__getShared: function(){ return shared; },' +
      '__setShared: function(s){ shared = s; },' +
      'dummy_: 0' +
      '};' + SANDBOX_CTX_POSTLUDE,
    )
    fns = factory(
      spValues, wrapEngine(engine), WEMATH, WECOLOR, WEVECTOR, builder, shared,
      sandboxGlobal.console, undefined, sandboxGlobal, sandboxGlobal, sandboxGlobal,
      undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      // 裸 setTimeout 系列走引擎计时器（宿主管理、卸载即清）：2955378002 音量条
      // init 里 `setTimeout(() => bar.visible = true, 10)`，遮成 undefined 会熔断
      undefined, undefined, undefined, engine.setTimeout, engine.setInterval, engine.clearTimeout, engine.clearInterval,
      undefined, undefined, undefined, undefined,
      Vec3, Vec2, Vec4, input, thisLayer, thisScene, thisLayer,
      // [we-scene patch] 按壁纸共享的同一份存储（opts.storage，P1-2）：
      // 五 eval 点注入同一实例，脚本间互相可见；未注入时 makeSandboxStorage
      // 内部退化为进程内 Map（离线 verifier 路径）。
      opts.storage || makeSandboxStorage(),
      MEDIA_PLAYBACK_EVENT,
    )
    syncSandboxShared(fns, shared)
  } catch (e) {
    if (opts.onError) opts.onError(e, 'parse')
    return null
  } finally {
    if (ctxStack) ctxStack.pop()
  }
  // [we-scene patch] 放宽「必须有 update」：纯指针交互脚本没有 update，
  // 只导出 cursorMove / cursorDown 等（3299228616 的拖拽猫、2998757800 的骨骼拖拽
  // 都是这种形态，挂在 visible 字段上）。改动前这类脚本在这里被整个丢弃，
  // 回调再多也永远不会被派发。
  const hasCursorHook = !!(fns && (fns.cursorClick || fns.cursorEnter || fns.cursorLeave ||
    fns.cursorDown || fns.cursorUp || fns.cursorMove))
  // 同理：**纯媒体回调脚本也没有 update**（`mediaThumbnailChanged(e){ thisObject.visible = e.hasThumbnail }`
  // 是全库最常见的形态之一）。不把它计入判据，这类脚本会在下一行当场被丢弃。
  const hasMediaHook = !!(fns && MEDIA_CALLBACKS.some((n) => fns[n]))
  // 同理：**纯 applyUserProperties 脚本也没有 update**（2847470774 的两个颜色常量
  // 只导出 `applyUserProperties(changed){ thisObject.color = shared.accentColor }`，
  // 属性驱动而非时间驱动）。此前被闸门整个丢弃，两个常量的脚本色全部丢失。
  const hasApplyHook = !!(fns && typeof fns.applyUserProperties === 'function')
  // 同理（第四种）：**「引擎层」脚本一个 export 都没有**，只在顶层往 `shared` 上装
  // helper（3786330502 的 id=885 装 createAnimation/updateAnimation，供另外两层的
  // update 调用）。丢掉它不会丢副作用——顶层代码在上面 factory() 里已经跑完了——丢掉的
  // 是**它自己的 `engine`**：宿主只逐帧回填拿得到句柄的沙箱，这个 engine 的 runtime
  // 就永远停在 0。而 helper 是在这个沙箱里定义的闭包，读的正是这份冻结时钟，于是
  // `engine.runtime - stateChangeTime = 0 - 0 < delay` 恒成立，动画闸门永不开启，
  // 表现为点击绿色箭头后 shared.ck 确实翻了但图层一动不动。
  // 判据取「读时钟」而非「写 shared」：全库 5 个无 export 脚本里另外 4 个分别是整体
  // 赋值 `shared = {...}`（打在形参上，本就是空操作）、纯文本属性说明、以及用了不存在
  // 的 `scene.on` API，都不需要逐帧时钟，放它们进来只会白占一个每帧回填位。
  const usesEngineClock = /\bengine\s*\.\s*(runtime|frametime)\b/.test(body)
  // 同理（第五种）：**纯 animationEvent 转发脚本也没有 update**（3163060610 的
  // 调度框架：init 里包 CAniClass + 导出 animationEvent 转派给调度器）。
  // 丢了这个脚本，事件到了也没人接，整张壁纸的折叠/展开状态机停摆。
  const hasAnimEventHook = !!(fns && typeof fns.animationEvent === 'function')
  // 同理（第六种）：**纯 resizeScreen 脚本**（3396722575 / 3405117965 的 LED
  // 矩阵只在画布尺寸变化时重排列距，没有 update / 任何别的钩子）。不放进闸门
  // 就被 evalObjectScript 丢弃，宿主派 resize 时无人接收。
  const hasResizeHook = !!(fns && typeof fns.resizeScreen === 'function')
  // 同理（第七种）：**纯 init 脚本**（3521337568 Lucy 的多个 animationlayers
  // 只导出 init，里面 `shared.offsetedStartAni(...)` 装启动副作用）。WE 装载时
  // init 必执行，闸门丢弃则初始进度/回调全部丢失。
  const hasInitHook = !!(fns && typeof fns.init === 'function')
  if (!fns || (!fns.update && !hasCursorHook && !hasMediaHook && !hasApplyHook && !usesEngineClock && !hasAnimEventHook && !hasResizeHook && !hasInitHook)) return null

  const sandbox = {
    engine,
    scriptProperties: spValues,
    // [we-scene patch] 供宿主区分「字段求值脚本」与「纯指针交互脚本」：
    // 后者没有 update（3299228616 的拖拽猫、2998757800 的骨骼拖拽都只导出
    // cursorMove / cursorDown），进逐帧字段求值队列只会每帧白跑。
    hasUpdate: !!fns.update,
    hasCursorHook,
    hasApplyHook,
    errCount: 0,
    disabled: false,
    // [we-scene patch] 错误预算按**入口独立**：update 每帧抛错（WE 非严格模式
    // 下是静默 no-op 的写法，如对 boolean 原始值赋属性）不该把 cursor*/媒体/
    // 动画/resize 回调一起熔断 —— 3444812600 的「双击时间可自由拖动」脚本正是
    // 因为 update 把 visible 的布尔入参当 origin 用（`value = weizhi; value.x=…`）
    // 每帧 TypeError，三次后整沙箱 disabled，拖拽回调全部失效。
    errByEntry: {},
    entryDisabled: {},
    init(value) {
      beginGetLayerEntry()
      if (!fns.init) return undefined
      // [we-scene patch] 同对象沙箱：init 返回值是属性新初值，透传给宿主消费。
      try {
        return withSandboxCtx(shared, thisLayer, effectiveThisObject, () => { return fns.init(asScriptVec3(value)) })
      } catch (e) { sandbox.errCount++; if (opts.onError) opts.onError(e, 'init') }
      finally { syncSandboxShared(fns, shared) }
      return undefined
    },
    applyUserProperties(props) {
      beginGetLayerEntry()
      if (!fns.applyUserProperties) return
      try {
        withSandboxCtx(shared, thisLayer, effectiveThisObject, () => fns.applyUserProperties(props || {}))
      } catch (e) { sandbox.errCount++; if (opts.onError) opts.onError(e, 'applyUserProperties') }
      finally { syncSandboxShared(fns, shared) }
    },
    /** 求值：value 为字段当前值（可变对象/数字），返回脚本的原始返回值（可能 undefined） */
    callUpdate(value) {
      beginGetLayerEntry()
      if (sandbox.entryDisabled.update) return undefined
      if (!fns.update) return undefined
      let ret
      try {
        ret = withSandboxCtx(shared, thisLayer, effectiveThisObject, () => fns.update(asScriptVec3(value)))
      } catch (e) {
        noteEntryErr('update', e)
        return undefined
      } finally { syncSandboxShared(fns, shared) }
      return ret
    },
    /**
     * [we-scene patch] 派发指针回调。name ∈ cursorClick / cursorEnter /
     * cursorLeave / cursorDown / cursorUp / cursorMove。
     * event 只需 { worldPosition }（全库 51 处只读这一个字段）。
     * 与 callUpdate 共用三振熔断：坏脚本不会每帧刷错误日志。
     */
    callCursor(name, event) {
      beginGetLayerEntry()
      if (sandbox.entryDisabled.cursor) return undefined
      const fn = fns[name]
      if (typeof fn !== 'function') return undefined
      try {
        return withSandboxCtx(shared, thisLayer, effectiveThisObject, () => fn(event))
      } catch (e) {
        noteEntryErr('cursor', e)
        return undefined
      } finally { syncSandboxShared(fns, shared) }
    },
    hasMediaHook,
    /**
     * [we-scene patch] 派发媒体回调。name ∈ MEDIA_CALLBACKS。
     * 与 callCursor 同构（三振熔断 + onError 上报）。
     *
     * 宿主**只在快照变化时**调这里，不要每帧广播 —— 语料里
     * `mediaThumbnailChanged` 常写 `anim.stop(); anim.play();`，
     * 每帧调用会让动画永远卡在第 0 帧重放。
     */
    callMedia(name, event) {
      beginGetLayerEntry()
      if (sandbox.entryDisabled.media) return undefined
      const fn = fns[name]
      if (typeof fn !== 'function') return undefined
      try {
        return withSandboxCtx(shared, thisLayer, effectiveThisObject, () => fn(toScriptMediaEvent(event)))
      } catch (e) {
        noteEntryErr('cursor', e)
        return undefined
      } finally { syncSandboxShared(fns, shared) }
    },
    // [we-scene patch] 官方 AnimationEvent 消费口（见工厂表注释）：
    // 宿主按「图层级广播」派发——该层任一动画出事件，这层所有带 animationEvent
    // 的沙箱都被叫到，value 是各自属性的当前值，返回值可覆盖属性值
    //（undefined = 保持不变，与 update 的写回规则同构）。
    hasAnimEventHook,
    callAnimationEvent(event, value) {
      beginGetLayerEntry()
      if (sandbox.entryDisabled.anim) return undefined
      if (typeof fns.animationEvent !== 'function') return undefined
      try {
        return withSandboxCtx(shared, thisLayer, effectiveThisObject, () => fns.animationEvent(event, asScriptVec3(value)))
      } catch (e) {
        noteEntryErr('anim', e)
        return undefined
      } finally { syncSandboxShared(fns, shared) }
    },
    // [we-scene patch] 是否导出 resizeScreen（画布尺寸变化时宿主派发，含首帧）。
    hasResizeHook,
    /**
     * 派发 resizeScreen(size)，官方签名是单个 Vec2（脚本读 size.x/size.y）。
     * 参数为屏幕像素尺寸；只同步 engine.screenResolution —— engine.canvasSize
     * 是场景正交**设计**尺寸，不随窗口变化（resize 模板读的也是 screenResolution）。
     * 返回脚本原值（可能改写 thisLayer / thisObject）。
     */
    callResize(width, height) {
      beginGetLayerEntry()
      if (sandbox.entryDisabled.resize) return undefined
      if (typeof fns.resizeScreen !== 'function') return undefined
      const w = Number(width) || 0
      const h = Number(height) || 0
      engine.screenResolution = { x: w, y: h }
      const size = { x: w, y: h, width: w, height: h }
      try {
        return withSandboxCtx(shared, thisLayer, effectiveThisObject, () => fns.resizeScreen(size))
      } catch (e) {
        noteEntryErr('resize', e)
        return undefined
      } finally { syncSandboxShared(fns, shared) }
    },
  }
  // [we-scene patch] 按入口记错误并熔断该入口（见 sandbox.errByEntry 注释）。
  // update 熔断时同步置 disabled：外部逐帧循环都以 callUpdate 为门控。
  const noteEntryErr = (entry, err) => {
    sandbox.errCount++
    const n = (sandbox.errByEntry[entry] || 0) + 1
    sandbox.errByEntry[entry] = n
    if (err && opts.onError) opts.onError(err, entry)
    if (n >= 3) {
      sandbox.entryDisabled[entry] = true
      // 外部门控语义：update 熔断后逐帧循环不再调用本沙箱（其余入口照常）。
      if (entry === 'update') sandbox.disabled = true
    }
  }
  return sandbox
}

/** 带运算方法的 vec3（thisLayer.origin.add/subtract 链式调用用） */
function makeVec3(v) {
  const a = Array.isArray(v) ? v : [0, 0, 0]
  const base = { x: a[0] || 0, y: a[1] || 0, z: a[2] || 0 }
  const api = {
    get x() { return base.x }, set x(n) { base.x = Number(n) || 0 },
    get y() { return base.y }, set y(n) { base.y = Number(n) || 0 },
    get z() { return base.z }, set z(n) { base.z = Number(n) || 0 },
    add(o) { const b = normVec(o); base.x += b[0]; base.y += b[1]; base.z += b[2]; return api },
    // [we-scene patch] subtract 必须返回**新向量**（WE 语义：纯运算不变异左值）。
    // 旧实现就地变异 base：1712475860 Dino Run 每帧
    // `marioOrigin.subtract(origin).lengthSqr()` —— base 被逐帧减 origin.x，
    // 角色坐标被污染得越来越远；加 lengthSqr 后才会暴露这个漂移。
    subtract(o) { const b = normVec(o); return makeVec3([base.x - b[0], base.y - b[1], base.z - b[2]]) },
    // [we-scene patch] divide 同 subtract 返回新向量（WE 纯运算语义）。
    // 2890473419 透视模板 `delta = delta.divide(new Vec3(engine.canvasSize.divide(r), 1))`
    // —— 缺它是三振熔断链的第二环（canvasSize.divide 修好后的下一个 TypeError）。
    divide(o) {
      const b = normVec(o)
      const safe = (a, d) => (d === 0 ? 0 : a / d)
      return makeVec3([safe(base.x, b[0]), safe(base.y, b[1]), safe(base.z, b[2])])
    },
    multiply(k) {
      if (k && typeof k === 'object') {
        const b = normVec(k)
        base.x *= b[0]; base.y *= b[1]; base.z *= b[2]
      } else {
        const n = Number(k) || 0
        base.x *= n; base.y *= n; base.z *= n
      }
      return api
    },
    // 3789604238 Simple Visualizer：`baseOrigin = thisLayer.origin` 再 `baseOrigin.copy()`。
    // 旧 api 没有 copy，update 被 try/catch 吃掉 → 64 根条 origin/scale 永不更新。
    copy() { return new Vec3(base.x, base.y, base.z) },
    length() { return Math.sqrt(base.x * base.x + base.y * base.y + base.z * base.z) },
    // [we-scene patch] WE Vec3 有 lengthSqr（平方长度，省一次 sqrt）：
    // 缺它 → `a.subtract(b).lengthSqr()` 直接 TypeError → 连错 3 次熔断，
    // 1712475860 Dino Run 的金币距离判定让整张互动死掉。
    lengthSqr() { return base.x * base.x + base.y * base.y + base.z * base.z },
    toArray() { return [base.x, base.y, base.z] },
  }
  return api
}
function normVec(o) {
  if (Array.isArray(o)) return [o[0] || 0, o[1] || 0, o[2] || 0]
  if (o && typeof o === 'object') return [o.x || 0, o.y || 0, o.z || 0]
  const n = Number(o) || 0
  return [n, n, n]
}

// SceneScript 的 `layer.angles` 是角度（风扇脚本写 `(runtime*speed)%1*360`，
// 旋转滑条 min/max 是 ±180/360）。scene.json 快照与 layerModelMatrix 是弧度
// （-0.20944 ≈ -12°）。读写两侧必须互转，否则 3396722575 的控制器把 start_angle=-5
// 写进 angles.z，会被当成 -5rad 把丝带甩出画面。
const ANGLE_RAD = Math.PI / 180
const ANGLE_DEG = 180 / Math.PI

export function radToScriptAngles(arr) {
  const a = Array.isArray(arr) ? arr : [0, 0, 0]
  return { x: (a[0] || 0) * ANGLE_DEG, y: (a[1] || 0) * ANGLE_DEG, z: (a[2] || 0) * ANGLE_DEG }
}
export function scriptAnglesToRad(v) {
  const a = normVec(v)
  return [a[0] * ANGLE_RAD, a[1] * ANGLE_RAD, a[2] * ANGLE_RAD]
}

function makeScriptAngleVec(layer, opts) {
  const idx = { x: 0, y: 1, z: 2 }
  // [we-scene patch] 写 angles 必须落 **localAngles**（与 origin/scale 的
  // LOCAL_VEC_SLOT 同族，2983846453）：目标层的 origin/scale 字段绑了脚本时，
  // recomposeWorld 每帧从 local 三件套重算 world，只写 world angles 会在同帧
  // 被冲掉 —— 2890473419 透视模板 `thisLayer.angles = rotation`（副作用写回）
  // 因此恒为 0，3D 卡片倾斜看着「脚本在跑但画面不动」。
  const writeBack = (i, rad) => {
    if (!layer || !Array.isArray(layer.angles)) return
    if (Array.isArray(layer.localAngles)) layer.localAngles[i] = rad
    const isTopLevel = layer.parentId === undefined || layer.parentId === null
    if (isTopLevel) {
      layer.angles[i] = rad
    } else if (opts && typeof opts.markTransformDirty === 'function') {
      opts.markTransformDirty(layer)
    }
  }
  const api = {
    add(o) { const a = normVec(o); api.x += a[0]; api.y += a[1]; api.z += a[2]; return api },
    subtract(o) { const a = normVec(o); api.x -= a[0]; api.y -= a[1]; api.z -= a[2]; return api },
    multiply(k) { api.x *= k; api.y *= k; api.z *= k; return api },
    toArray() { return [api.x, api.y, api.z] },
  }
  for (const k of ['x', 'y', 'z']) {
    Object.defineProperty(api, k, {
      enumerable: true,
      get() {
        // 读回优先 local 槽（与 origin/scale getter 一致：作者坐标空间，刚写入即可读回）
        const a = layer && Array.isArray(layer.localAngles)
          ? layer.localAngles
          : (layer && Array.isArray(layer.angles) ? layer.angles : null)
        if (!a) return 0
        return (a[idx[k]] || 0) * ANGLE_DEG
      },
      set(v) {
        writeBack(idx[k], (Number(v) || 0) * ANGLE_RAD)
      },
    })
  }
  return api
}

/**
 * 文字层溢出边距：按字号估，禁止按层的长边扩。
 * 3396722575 的 4708×420 丝带若按 `min(1024, max(w,h)+…)` 扩，会变成 6756×2468，
 * geometric_transform 在整层 UV 上画圆，字带只占中间一条，圆环塌成直线。
 */
export function textCanvasMargin(em, _padding) {
  // padding 是盒内 inset，不是溢出。曾把 pad 加进边距：3122339805 世界时钟
  // 592×214 扩成 1104×726，tint 蒙版（按原盒 296×107 画）被拉到整张透明画布上，
  // 时间该粉不粉、邻层叠出色块。签名保留 padding 以免旧调用方拆参。
  return Math.min(256, Math.ceil(Math.max(1, Number(em) || 1) * 2 + 8))
}

/** 层上挂了带蒙版的 tint 时，画布必须接近原盒，否则蒙版 UV 对不上字形。 */
export function textLayerHasTintMask(layer) {
  for (const e of layer && layer.effects ? layer.effects : []) {
    if (e && e.visible === false) continue
    const file = String((e && (e.file || e.name)) || '')
    if (file.includes('tint')) return true
    for (const p of (e && e.passes) || []) {
      for (const t of (p && p.textures) || []) {
        if (t && String(t).toLowerCase().includes('mask')) return true
      }
    }
  }
  return false
}
// [we-scene patch] 脚本沙箱与排版是两类依赖：沙箱吃 engine/属性/媒体视图，
// 排版只吃 measure 回调与 Canvas2D。拆开后 Node 侧可只加载排版做布局判据，
// 未来 WE 脚本兼容性扩展（见 docs/SCRIPT-COMPAT.md）只改沙箱一半。
import { layoutText, drawTextLayer, effectiveTextPadding, inkOverflow, textCanvasMarginGrow, shouldGrowMediaPlaceholder, anchorNonePlacement } from './text-layout.js'
export { layoutText, drawTextLayer, effectiveTextPadding, inkOverflow, textCanvasMarginGrow, shouldGrowMediaPlaceholder, anchorNonePlacement, Vec3 }
