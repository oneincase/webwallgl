// Wallpaper Engine .tex 纹理容器解析与解码
// 格式依据：linux-wallpaperengine TextureParser / RePKG（实测 TEXV0005 + TEXI0001 + TEXB0001~0004）
// [we-scene patch] 模块结构（本仓库拆分，见 docs/ARCHITECTURE.md）：
//   tex-codecs.js  格式表 + mip 解码 + 像素编解码 + LZ4 + u32/i32/f32 原语
//   texture.js     本文件：.tex 容器解析（parseTex）+ 公共出口（re-export）
import { TEXTURE_FORMATS, FIF, decodeMip0, decodeMips, decodeMipLevel, cropDecodedMipToTex, decodePixels, cropBlocks, lz4Decompress, lazyLz4Mip, u32, i32, f32 } from './tex-codecs.js'
import { TEX_LIMITS, assertCount, assertDims, assertPayload, assertDecodeSize } from './limits.js'

/** FreeImage 容器的魔数（用于「变体布局」的载荷自校验，见 mip 记录那段注释） */
const FREE_IMAGE_MAGIC = {
  [FIF.PNG]: [0x89, 0x50, 0x4e, 0x47],
  [FIF.JPEG]: [0xff, 0xd8, 0xff],
  [FIF.GIF]: [0x47, 0x49, 0x46],
  [FIF.WEBP]: [0x52, 0x49, 0x46, 0x46],
}

export function parseTex(buf, opts = {}) {
  // opts.name：装配层知道文件名，带上后越界报错能直接指到素材。缺省时错误里只有
  // 计数/尺寸与 img/mip 序号 —— 比原来那句没有上下文的 RangeError 强，但仍不如带名。
  const name = typeof opts.name === 'string' && opts.name ? opts.name : ''
  const at = (suffix) => (name ? name + (suffix || '') : (suffix || 'tex'))
  let p = 0
  const magic1 = asciiTex(buf, p, 9)
  p += 9
  if (magic1 === 'TEXV0004\0') return parseTexV4(buf, { name })
  if (magic1 !== 'TEXV0005\0') throw new Error('不是 .tex 文件: ' + magic1)
  const magic2 = asciiTex(buf, p, 9)
  p += 9
  if (magic2 !== 'TEXI0001\0') throw new Error('未知 TEXI 子容器: ' + magic2)

  const format = u32(buf, p)
  p += 4
  const flags = u32(buf, p)
  p += 4
  const textureWidth = u32(buf, p)
  p += 4
  const textureHeight = u32(buf, p)
  p += 4
  // [we-scene patch] TEXI 头之后到 TEXB 容器之间是「width / height / ignored」三个 u32，
  // 但**存在多一个 u32 的变体**：`flags & 0x40` 的导出器（实测 WE 自带颜色分级 LUT，
  // 28/28 个 `materials/lut/*.tex`）会在 width 之前多写一个 = 像素数的 u32
  // （32×32 的 LUT 写 1024）。按固定偏移读会把 TEXB magic 读成图像数据、抛
  // 「未知 TEXB 容器」，整张贴图作废（本地素材接入时 28 张 LUT 全灭）。
  // 两种布局的差别正好是 4 字节，且 TEXB magic 是 ASCII 唯一串，所以这里**扫 magic
  // 定位容器**，再按「容器前 12/8/4 字节 = width/height/ignored」反推：
  // 正常文件落在 46、变体落在 50，未来再出新前缀也不至于整张作废。
  // 全库 2011 张 .tex 均为 46（0 个 flags&0x40），改后逐字节结果不变（见 verify-textures）。
  let containerOffset = 46
  for (let off = 34; off <= 64; off++) {
    const m = asciiTex(buf, off, 9)
    if (m === 'TEXB0001\0' || m === 'TEXB0002\0' || m === 'TEXB0003\0' || m === 'TEXB0004\0') {
      containerOffset = off
      break
    }
  }
  const width = u32(buf, containerOffset - 12)
  const height = u32(buf, containerOffset - 8)
  p = containerOffset

  const containerMagic = asciiTex(buf, p, 9)
  p += 9
  const imageCount = u32(buf, p)
  p += 4
  // 闸门：imageCount 是纯 u32 字段（实测语料 7647 张 max 8）。没有它，截断文件会让
  // 这个 for 空转到 4e9 次 —— u32 越界读返回 0 ⇒ mipCount=0 ⇒ 每轮只 push 一个空数组，
  // 内存涨到 GB 级后进程被 OOM 杀掉（实测 4.6s，见 pkg/limits.js 头注）。
  assertCount('imageCount', imageCount, TEX_LIMITS.maxImages, at(''))

  let freeImageFormat = FIF.UNKNOWN
  let containerVersion = 0
  if (containerMagic === 'TEXB0004\0') {
    freeImageFormat = u32(buf, p) | 0
    p += 4
    // [we-scene patch] 这个 u32 是 **V4 逐 mip 扩展布局的开关**，不是「是不是 mp4」。
    //
    // 原实现读成 isMp4，于是只有 `freeImageFormat === MP4` 时才按 V4 布局解析，
    // 其余一律降级 V3。但 V4 的扩展块（param1/param2 + condition JSON + param3）
    // 与图像格式毫无关系 —— 它是编辑器给单张 mip 挂「显隐条件」用的：
    // 3789790717 的 BG/GIRL/HAIRS 三张贴图各带 `{"condition":"tvoff"}`，
    // 格式却分别是 JPEG(2) 和 PNG(13)。按 V3 读会少跳过 8+22+4 = 34 字节，
    // 于是 mw/mh 读成 1/0、图像数据从 JSON 中间开始截 —— createImageBitmap 失败，
    // 图层拿不到 textureName，画面只剩 clearcolor（0.7 灰）和唯一那张 mp4 贴图。
    //
    // 全库 1902 张 .tex / 824 张 TEXB0004 实测：这个字段取 0 的 820 张、取 1 的 4 张
    // （3789790717 三张 + 3791967416 一张），无其它取值。按本字段选布局时
    // 4 张的 mipCount/mw/mh 与头部 textureWidth/Height **全部吻合**（校验失败 0 张）；
    // 按原逻辑则 4 张全部错位。
    const hasMipExtension = u32(buf, p)
    p += 4
    if (freeImageFormat === FIF.UNKNOWN && hasMipExtension === 1) freeImageFormat = FIF.MP4
    // [we-scene patch 2026-11-13] **条件变体纹理**：这个字段取 >1 时是「变体数」，
    // 布局与 0/1 都不同（实测 3689709805 `materials/心 拷贝.tex` 取 3）。
    // 详见 parseConditionalTex —— 按载荷自证取基准图，不再让整张贴图作废。
    if (hasMipExtension > 1 && freeImageFormat !== FIF.MP4) {
      return parseConditionalTex(buf, {
        name,
        format,
        flags,
        textureWidth,
        textureHeight,
        containerMagic,
        freeImageFormat,
        start: p,
      })
    }
    containerVersion = hasMipExtension === 1 ? 4 : 3
  } else if (containerMagic === 'TEXB0003\0') {
    freeImageFormat = u32(buf, p) | 0
    p += 4
    containerVersion = 3
  } else if (containerMagic === 'TEXB0002\0') {
    containerVersion = 2
  } else if (containerMagic === 'TEXB0001\0') {
    containerVersion = 1
  } else {
    throw new Error('未知 TEXB 容器: ' + containerMagic)
  }

  const isVideo = (flags & 32) !== 0 || freeImageFormat === FIF.MP4
  const images = []
  for (let i = 0; i < imageCount; i++) {
    const mipCount = u32(buf, p)
    p += 4
    // 闸门：与 imageCount 同源（实测语料 max 12），无它同样会空转到 4e9 次
    assertCount('mipCount', mipCount, TEX_LIMITS.maxMips, at('[img' + i + ']'))
    const mips = []
    for (let m = 0; m < mipCount; m++) {
      if (containerVersion === 4) {
        p += 8 // param1/param2（编辑器参数）
        while (p < buf.length && buf[p] !== 0) p++
        p += 1 // conditionJson（null 结尾）
        p += 4 // param3
      }
      const mw = u32(buf, p)
      p += 4
      const mh = u32(buf, p)
      p += 4
      assertDims(mw, mh, at('[img' + i + '/mip' + m + ']'))
      // [we-scene patch] `flags & 0x40` 的导出器（WE 自带颜色分级 LUT，28/28 个
      // `materials/lut/*.tex`）**在每条 mip 记录前也多写一个 u32**（头部同样多一个，
      // 见上面的容器定位）。按标准布局读会把 `lz4_compressed` 读成 32、`src_size`
      // 读成 0 → 载荷长度为 0，整张 LUT 变成空图。判据不能只看位置：正常布局与
      // 变体布局都是 4 字节错位，所以这里**用载荷本身验证**（容器魔数 / 尺寸吻合 /
      // 不越界），只有变体通过、正常不通过才采用变体。全库 2011 张 .tex 无 0x40 标记，
      // 走不到这段（verify-textures 有真实语料 + 反例锁定）。
      let mipExtra = 0
      if (flags & 0x40 && containerVersion >= 2 && !isVideo) {
        const cmpA = u32(buf, p)
        const sizeA = i32(buf, p + 8)
        const cmpB = u32(buf, p + 4)
        const sizeB = i32(buf, p + 12)
        const startsAt = (off) => {
          if (!(sizeB >= 0)) return false
          if (off + sizeB > buf.length) return false
          const fm = FREE_IMAGE_MAGIC[freeImageFormat]
          if (fm) return fm.every((v, k) => buf[off + k] === v)
          return true
        }
        const okA = cmpA <= 1 && sizeA >= 0 && p + 12 + sizeA <= buf.length
        const okB = cmpB <= 1 && startsAt(p + 16)
        if (!okA && okB) mipExtra = 4
      }
      p += mipExtra
      let compression = 0
      let uncompressedSize = 0
      if (containerVersion >= 2) {
        compression = u32(buf, p)
        p += 4
        uncompressedSize = i32(buf, p)
        p += 4
      }
      const compressedSize = i32(buf, p)
      p += 4
      if (isVideo) {
        // 视频纹理：byteCount 字段不可信，直接取剩余全部字节（mp4 载荷）
        mips.push({ width: mw, height: mh, compression: 0, data: buf.subarray(p) })
        p = buf.length
        continue
      }
      // 载荷闸门：负的 compressedSize（i32 误读/畸形）旧实现会让 p 回退、subarray 静默变空，
      // 循环继续迭代到下一个垃圾记录。越界与负值这里一律抛，并带上文件名与 img/mip。
      const mipWhere = at('[img' + i + '/mip' + m + ']')
      if (containerVersion >= 2 && compression === 1) assertDecodeSize(uncompressedSize, mipWhere)
      assertPayload(p, compressedSize, buf.length, mipWhere)
      if (compression === 0) uncompressedSize = compressedSize
      const raw = buf.subarray(p, p + compressedSize)
      p += compressedSize
      // [we-scene patch 2026-09-25] LZ4 块**惰性解压**（见 lazyLz4Mip）：过去在这里
      // 把每一级 mip 都展开，而消费端通常只取「够用的最小一级」上传（pickMipLevel）
      // 或从 baseLevel 起截压缩链 —— 8K 贴图的 mip0 一张就是 33.5MB 解压产物，
      // 全库 269/277 张是多级贴图，解出来的大头直接进垃圾。
      mips.push(
        compression === 1
          ? lazyLz4Mip(mw, mh, raw, uncompressedSize)
          : { width: mw, height: mh, compression, data: raw },
      )
    }
    images.push(mips)
  }

  // [we-scene patch] TEXS 序列帧表（sprite sheet）。
  // 原版解析到 TEXB 图像数据就返回，序列帧信息被丢弃 —— 于是粒子只能按
  // `sequencemultiplier` 猜一个 N×N 方格来切图。实测这个猜测是错的：
  // 雨滴贴图 `particles 256x1280 blank` 是 1280×256、5 帧**横排**，
  // 按 3×3 方格采样会取到跨帧的错位图块（雨丝呈碎片而非连续水痕）。
  //
  // 实测布局（全库 34 张带 TEXS 的贴图逐张验证过）：
  //   "TEXS000x\0" + u32 frameCount
  //   TEXS0003 额外有 u32 frameWidth + u32 frameHeight（单帧尺寸）；
  //   **TEXS0002 没有这两个字段** —— 唯一样本 1444077782/20180720153036.tex
  //   在 q+8 处解释时 736 字节除不尽 23 帧，在 q 处才恰好 32 B/帧。
  //   每帧 32 字节 = 8 个 float32，是一组**仿射 UV 基**而非 (x,y,w,h)：
  //     [imageId, duration秒, originX, originY, uDirX, uDirY, vDirX, vDirY]
  //   轴对齐帧里 uDir=(w,0)、vDir=(0,h)，于是"取 f4 当 width、f7 当 height"
  //   在 33/34 张上恰好成立；但 2623473016/Raiden Friends.tex 末 3 帧是
  //   **旋转 90° 打包**的：uDir=(0,-600)、vDir=(338,0)，按旧解释 w=h=0
  //   → 整表被 sane 校验判非法 → 81 帧全丢，那层退化成整张 8192×2048 铺满。
  //
  // 越界校验的分母必须是 **mip0 的真实像素尺寸**，不是头部的 textureWidth/Height：
  // 1444077782 头部声明 316×214（那是**单帧**尺寸），mip0 实为 2048×1024，
  // 用头部值校验会让 22/23 帧被判越界而整表丢弃。
  const mip0 = images[0] && images[0][0]
  const atlasW = mip0 ? mip0.width : textureWidth
  const atlasH = mip0 ? mip0.height : textureHeight
  let frames = null
  if (p + 13 <= buf.length) {
    const texsMagic = asciiTex(buf, p, 9)
    if (texsMagic.indexOf('TEXS') === 0) {
      let q = p + 9
      const frameCount = u32(buf, q)
      q += 4
      let frameW = 0
      let frameH = 0
      if (texsMagic === 'TEXS0003\0') {
        frameW = u32(buf, q)
        q += 4
        frameH = u32(buf, q)
        q += 4
      }
      // 每帧字节数由剩余长度反推。必须**整除**（早期版本用 floor，会把 TEXS0002
      // 的 8 字节错位吸收成 stride=31.6→31 而读出全是噪声的帧表）
      const rem = buf.length - q
      const stride = frameCount > 0 && rem > 0 && rem % frameCount === 0 ? rem / frameCount : 0
      if (frameCount > 0 && frameCount <= 4096 && stride >= 32) {
        const list = []
        for (let i = 0; i < frameCount; i++) {
          const off = q + i * stride
          if (off + 32 > buf.length) break
          const ox = f32(buf, off + 8)
          const oy = f32(buf, off + 12)
          const uX = f32(buf, off + 16)
          const uY = f32(buf, off + 20)
          const vX = f32(buf, off + 24)
          const vY = f32(buf, off + 28)
          // 轴对齐时 (width,height) 就是 (|uDir|, |vDir|)；旋转帧则交换，
          // 故一律取两个基向量的长度，并保留原始基供渲染端做仿射采样。
          // [we-scene patch] 某些布局（GIF 导入模板 843532366）的 uDir/vDir 槽位
          // 存的是 **u32 尺寸**，整数位模式读成 f32 = 1e-43 量级的次正规数 ——
          // hypot 得到极小正数会骗过下面的 || frameW 回退，这里低于 1e-30 视为无效。
          const uLen = Math.hypot(uX, uY)
          const vLen = Math.hypot(vX, vY)
          // TEXS 的首字段是 u32 imageId（多页图集 0..imageCount-1），此前误按 f32|0 读把
          // 1/2/3... 当成次正规浮点的 0；若极少数非标文件写成了浮点 >=1.0，仍兼容转整。
          const rawImgId = u32(buf, off)
          const imageId = rawImgId >= 0x3f800000 ? (f32(buf, off) | 0) : rawImgId
          list.push({
            imageId,
            duration: f32(buf, off + 4),
            x: ox,
            y: oy,
            width: (uLen > 1e-30 ? uLen : 0) || frameW,
            height: (vLen > 1e-30 ? vLen : 0) || frameH,
            // 仿射基（像素单位）。rotated=true 时 u 不再沿 +x，渲染端必须走
            // 「origin + s·uDir + t·vDir」而不能退化成矩形。
            uDir: [uX, uY],
            vDir: [vX, vY],
            rotated: Math.abs(uY) > 0.5 || Math.abs(vX) > 0.5,
          })
        }
        // 仅在帧的**四个角**都落在对应页图集内时采用，否则宁可退回无序列帧
        const sane =
          list.length === frameCount &&
          list.every((f) => {
            if (!(f.width > 0 && f.height > 0)) return false
            if (f.imageId < 0 || f.imageId >= images.length) return false
            const pm0 = images[f.imageId] && images[f.imageId][0]
            const pw = pm0 ? pm0.width : atlasW
            const ph = pm0 ? pm0.height : atlasH
            const xs = [f.x, f.x + f.uDir[0], f.x + f.vDir[0], f.x + f.uDir[0] + f.vDir[0]]
            const ys = [f.y, f.y + f.uDir[1], f.y + f.vDir[1], f.y + f.uDir[1] + f.vDir[1]]
            return (
              Math.min(...xs) >= -1 &&
              Math.max(...xs) <= pw + 1 &&
              Math.min(...ys) >= -1 &&
              Math.max(...ys) <= ph + 1
            )
          })
        // WE 编译器偶发把均匀序列帧按 floor(pw / u0) 少算 1 列（如 512/85.334=5.9999→5），
        // 把最后一排挤出纹理底边导致全表被判越界（particle/nature/leaves1..10、rosepetals、
        // bubble1、jellyfish1 共 13 张官方图集全中）。仅在严格符合该单页均匀网格溢出模式时纠正列宽。
        let recovered = false
        if (!sane && list.length === frameCount && frameCount > 1) {
          const pm0 = images[0] && images[0][0]
          const pw = pm0 ? pm0.width : atlasW
          const ph = pm0 ? pm0.height : atlasH
          const f0 = list[0]
          const u0 = f0.uDir[0]
          const v0 = f0.vDir[1]
          const wrongCols = u0 > 1 ? Math.floor(pw / u0) : 0
          const cols = u0 > 1 ? Math.round(pw / u0) : 0
          const rows = cols > 0 ? Math.ceil(frameCount / cols) : 0
          const isUniformWrappedGrid =
            pw > 0 &&
            ph > 0 &&
            u0 > 1 &&
            v0 > 1 &&
            wrongCols >= 1 &&
            cols > wrongCols &&
            Math.abs(cols * u0 - pw) <= Math.max(2, cols * 0.5) &&
            rows * v0 <= ph + 1 &&
            list.every((f, idx) => {
              if (f.imageId !== 0 || f.rotated || !(f.duration >= 0)) return false
              if (Math.abs(f.uDir[1]) > 1e-4 || Math.abs(f.vDir[0]) > 1e-4) return false
              if (Math.abs(f.uDir[0] - u0) > 0.5 || Math.abs(f.vDir[1] - v0) > 0.5) return false
              const wx = (idx % wrongCols) * u0
              const wy = Math.floor(idx / wrongCols) * v0
              return Math.abs(f.x - wx) <= 1.5 && Math.abs(f.y - wy) <= 1.5
            })
          if (isUniformWrappedGrid) {
            const cellW = cols * u0 > pw ? pw / cols : u0
            const cellH = rows * v0 > ph ? ph / rows : v0
            for (let idx = 0; idx < list.length; idx++) {
              const f = list[idx]
              f.x = (idx % cols) * cellW
              f.y = Math.floor(idx / cols) * cellH
              f.uDir = [cellW, 0]
              f.vDir = [0, cellH]
              f.width = cellW
              f.height = cellH
            }
            recovered = true
          }
        }
        if (sane || recovered) {
          frames = {
            magic: texsMagic,
            frameWidth: frameW,
            frameHeight: frameH,
            // 帧矩形的归一化分母（渲染/粒子端都得用这个，别再用 textureWidth）
            atlasWidth: atlasW,
            atlasHeight: atlasH,
            list,
          }
        }
      }
    }
  }

  return {
    format,
    formatName: TEXTURE_FORMATS[format] || String(format),
    flags,
    textureWidth,
    textureHeight,
    width,
    height,
    freeImageFormat,
    containerMagic,
    containerVersion,
    isVideo,
    images,
    // 序列帧表；无 TEXS 段时为 null
    frames,
  }
}

// mip0 → { width, height, rgba } 或 { width, height, png } / { ..., image, fif } / { ..., video }
/**
 * [we-scene patch 2026-09-20] **旧容器 TEXV0004**（764162681 Jake 的五张贴图）。
 *
 * 与 TEXV0005 的差别（本机 5 张全部实测，2048²/512² 两组尺寸各自吻合）：
 *   · 魔数之后**没有 `TEXI0001` 子魔数**（TEXV0005 才有），条目也没有 `TEXB` 容器魔数；
 *   · 头之后直接是「imageCount + 单条 mip 记录」，mip 记录形如 TEXB0001：
 *     `{ u32 mipW, u32 mipH, u32 size, 原始像素 }` —— **没有 LZ4 的
 *     `compression / uncompressedSize` 两个 u32**（实测 payload 恰好 = W×H×1 字节：
 *     2048² 的 4194304、512² 的 262144，与「头 49 字节 + 原始载荷」逐字节吻合）。
 * 我们的解析器原来只认 `TEXV0005\0`，遇到这五张直接抛「不是 .tex 文件」→ 图层拿不到
 * textureName → 整张壁纸加载失败（用户报「直接无法加载」）。全库扫描：3491 张 TEXV0005、
 * **5 张 TEXV0004（全部在这一张壁纸里）**，所以这是一条只影响旧作品的窄路径。
 *
 * 头部字段布局（偏移相对文件头）：
 *   0  9B  "TEXV0004\0"
 *   9  u32 format（本例 4 = DXT5）
 *   13 u32 flags
 *   17 u32 textureWidth / 21 textureHeight / 25 width / 29 height
 *   33 u32 imageCount（本例 1）
 *   37 u32 mip0 width / 41 mip0 height / 45 u32 mip0 size
 *   49     mip0 原始像素
 * 判据：verify-textures【TEXV0004 旧容器】—— 合成文件按此布局打包必须解析出
 * 与 TEXV0005 路径相同的字段与像素；真实语料（本机这五张）必须解析出 2048²/512²。
 */
function parseTexV4(buf, opts = {}) {
  const name = typeof opts.name === 'string' && opts.name ? opts.name : ''
  const at = (suffix) => (name ? name + (suffix || '') : (suffix || 'tex'))
  let p = 9
  const format = u32(buf, p); p += 4
  const flags = u32(buf, p); p += 4
  const textureWidth = u32(buf, p); p += 4
  const textureHeight = u32(buf, p); p += 4
  const width = u32(buf, p); p += 4
  const height = u32(buf, p); p += 4
  const imageCount = u32(buf, p); p += 4
  // 闸门：与 V5 同源（V4 已有越界抛错，但计数本身仍无上界）
  assertCount('imageCount', imageCount, TEX_LIMITS.maxImages, at(''))
  const images = []
  for (let i = 0; i < imageCount; i++) {
    if (p + 12 > buf.length) throw new Error('TEXV0004 mip 记录越界 @' + i)
    const mw = u32(buf, p); p += 4
    const mh = u32(buf, p); p += 4
    const size = u32(buf, p); p += 4
    assertDims(mw, mh, at('[img' + i + ']'))
    if (p + size > buf.length) throw new Error('TEXV0004 载荷越界 @' + i)
    images.push([{ width: mw, height: mh, compression: 0, data: buf.subarray(p, p + size) }])
    p += size
  }
  return {
    format,
    formatName: TEXTURE_FORMATS[format] || String(format),
    flags,
    textureWidth,
    textureHeight,
    width,
    height,
    freeImageFormat: FIF.UNKNOWN,
    containerMagic: 'TEXV0004',
    containerVersion: 0,
    isVideo: false,
    images,
    frames: null,
  }
}

function asciiTex(buf, start, len) {
  let s = ''
  for (let i = start; i < start + len; i++) s += String.fromCharCode(buf[i])
  return s
}

/**
 * [we-scene patch 2026-11-13] **条件变体纹理** —— TEXB0004 的 `hasMipExtension`
 * 取 >1（实测 3689709805 `materials/心 拷贝.tex` 取 3）。
 *
 * 实测布局（相对条目起点）：容器头之后 3 条条件条目
 * `[u32 1][u32 序号][u32 0][{"condition":…}\0]`，随后每级 mip 依次是
 * 「基准图 + 3 张变体图」，记录前缀长度不一（20B/40B/32B/32B），变体记录里的
 * 整型字段语义未定型。按标准/V3/V4 任一已知布局读，尺寸都会落到 1x0，
 * assertDims 抛「素材字段越界」→ 整张贴图作废、挂载中断（用户报「无法预览」）。
 *
 * 变体只影响「按属性值切图」，对画面不是必需：取**基准图**（第一张载荷）当
 * mip0，画面正确、仅不走属性变体。按载荷自证恢复，尺寸优先取载荷自身
 * （PNG IHDR / GIF 逻辑屏），缺失时退回头部 textureWidth/Height。
 */
function parseConditionalTex(buf, opts) {
  const { name, format, flags, textureWidth, textureHeight, containerMagic, freeImageFormat, start } = opts
  const at = (suffix) => (name ? name + (suffix || '') : (suffix || 'tex'))
  const found = findFreeImagePayload(buf, start)
  if (!found) throw new Error('条件变体纹理内未找到图像载荷: ' + at(''))
  const width = found.width > 0 ? found.width : textureWidth
  const height = found.height > 0 ? found.height : textureHeight
  assertDims(width, height, at('[img0/mip0]'))
  return {
    format,
    formatName: TEXTURE_FORMATS[format] || String(format),
    flags,
    textureWidth,
    textureHeight,
    width,
    height,
    freeImageFormat,
    containerMagic,
    containerVersion: 3,
    isVideo: false,
    images: [[{ width, height, compression: 0, data: buf.subarray(found.offset, found.end) }]],
    frames: null,
  }
}

/** 大端 u32（PNG/GIF/WEBP 定界用） */
function u32be(buf, o) {
  return ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0
}

/** 该偏移是否是自由图魔数（PNG/JPEG/GIF/WEBP） */
function isFreeImageAt(buf, i) {
  return (
    (buf[i] === 0x89 && buf[i + 1] === 0x50 && buf[i + 2] === 0x4e && buf[i + 3] === 0x47) ||
    (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) ||
    (buf[i] === 0x47 && buf[i + 1] === 0x49 && buf[i + 2] === 0x46 && buf[i + 3] === 0x38) ||
    (buf[i] === 0x52 && buf[i + 1] === 0x49 && buf[i + 2] === 0x46 && buf[i + 3] === 0x46 &&
      buf[i + 8] === 0x57 && buf[i + 9] === 0x45 && buf[i + 10] === 0x42 && buf[i + 11] === 0x50)
  )
}

/**
 * 从 start 起找第一个自由图载荷并定界。定界按格式：
 * PNG 走到 IEND；WEBP 用 RIFF 长度；JPEG 走到 FFD9；GIF 走到下一个载荷魔数（或条目尾）。
 * 返回 { offset, end, width, height }；找不到返回 null。
 */
function findFreeImagePayload(buf, start) {
  const n = buf.length
  for (let i = Math.max(0, start); i + 12 < n; i++) {
    if (!isFreeImageAt(buf, i)) continue
    // PNG
    if (buf[i] === 0x89 && buf[i + 1] === 0x50 && buf[i + 2] === 0x4e && buf[i + 3] === 0x47) {
      const w = u32be(buf, i + 16)
      const h = u32be(buf, i + 20)
      let q = i + 8
      while (q + 8 <= n) {
        const len = u32be(buf, q)
        const isIend = buf[q + 4] === 0x49 && buf[q + 5] === 0x45 && buf[q + 6] === 0x4e && buf[q + 7] === 0x44
        if (len > n || q + 12 + len > n) break
        q += 12 + len
        if (isIend) break
      }
      return { offset: i, end: Math.min(q, n), width: w, height: h }
    }
    // WEBP
    if (buf[i] === 0x52 && buf[i + 1] === 0x49 && buf[i + 2] === 0x46 && buf[i + 3] === 0x46) {
      const size = buf[i + 4] | (buf[i + 5] << 8) | (buf[i + 6] << 16) | (buf[i + 7] << 24)
      return { offset: i, end: Math.min(i + 8 + size, n), width: 0, height: 0 }
    }
    // GIF：逻辑屏宽高 + 下一载荷/条目尾定界
    if (buf[i] === 0x47 && buf[i + 1] === 0x49 && buf[i + 2] === 0x46) {
      const w = buf[i + 6] | (buf[i + 7] << 8)
      const h = buf[i + 8] | (buf[i + 9] << 8)
      let end = n
      for (let j = i + 10; j + 4 < n; j++) {
        if (isFreeImageAt(buf, j)) { end = j; break }
      }
      return { offset: i, end, width: w, height: h }
    }
    // JPEG：走到 FFD9（首个；缩略图嵌套的极端情况接受截断风险）
    let q = i + 2
    while (q + 1 < n) {
      if (buf[q] === 0xff && buf[q + 1] === 0xd9) { q += 2; break }
      q++
    }
    return { offset: i, end: Math.min(q, n), width: 0, height: 0 }
  }
  return null
}

export { TEXTURE_FORMATS, FIF, decodeMip0, decodeMips, decodeMipLevel, cropDecodedMipToTex, decodePixels, cropBlocks, lz4Decompress, lazyLz4Mip }
