/**
 * 贴图烘焙缓存（B3）—— 内嵌 PNG/JPEG 贴图的**预缩放产物**缓存。
 *
 * 问题：内嵌图的运行时路径是 `createImageBitmap(blob, { resize })`，浏览器会**先把整张
 * 图解出来再缩**。实测（trace，3662790108）最大一张输出只有 614×307 的图花了 697ms；
 * 52 张内嵌图的整体对比（真浏览器 + 引擎自己的解析代码）：
 *   全尺寸解码+缩放 470ms → 直解预缩放小图 **94ms（−80%）**，
 *   而且缓存产物比原图还小（30.7MB → 18.7MB，**×0.61**）。
 *
 * 安全契约（这条是全部前提）：缓存里存的是**处理完 EXIF 方向回滚之后**的那张最终位图，
 * 所以命中路径只做一次 `createImageBitmap`，像素与现状路径**逐位一致**。
 * 判据两层：`scripts/verify-bake.mjs`（离线，键/判定逻辑）+
 * `scripts/bake/run.mjs` 的 FBO 读回比对（真浏览器，52/52 逐位一致）。
 *
 * 开关：`MountOptions.bake`（默认开）/ `?bake=0` 关闭。关掉就走现状路径，零副作用。
 *
 * 为什么键里带**档位而不是图层足迹**：目标尺寸 = min(档位上限, 图层足迹)，而足迹随窗口
 * 尺寸变 —— 按足迹做键会让窗口一缩放就全量重烘。按**档位上限**烘（足迹只会更小），
 * 键就只跟壁纸/贴图/档位有关。代价是命中后的贴图可能比足迹需要的大一点，但上传很便宜
 * （实测 100~170MB 的上传只要 36~98ms），贵的恰恰是解码。
 */

export const BAKE_VERSION = 2;

/** 缓存后端：get/set 一个 PNG Blob。宿主可换实现（例如存到自己的目录） */
export type BakeCache = {
  /** 后端名（诊断用：cache-api = 跨启动持久，memory = 仅本页） */
  backend: "cache-api" | "memory";
  get(key: string): Promise<Blob | null>;
  set(key: string, blob: Blob): Promise<void>;
};

/**
 * 烘焙的**正式统计字段**（单一来源）。
 *
 * 它同时喂两处：`__memStats().bake`（结构化台账）与 reportDiag 的文本行 ——
 * 两者各记各的迟早会漂，所以只留这一份。宿主读 `window.__memStats().bake`
 * 就能拿到「命中多少 / 补烘多少 / 产物多大 / 后台花多久」。
 */
export type BakeStats = {
  enabled: boolean;
  backend: "cache-api" | "memory" | "off";
  hits: number;
  misses: number;
  baked: number;
  failed: number;
  bytes: number;
  ms: number;
};

/** 单张贴图的烘焙判定（纯函数，离线判据直接测它） */
export type BakeDecision = { bake: boolean; reason: string };

/**
 * 该不该烘一张**内嵌图**。
 *
 * 只在「确实能省」的时候烘：目标尺寸必须比原图小（否则预缩放不省解码），原图还得够大
 * （小图解码本来就便宜，烘它只会增加缓存条目）。视频 / 原始格式（DXT 等）不走这里 ——
 * 它们各有自己的路径（视频不需要，原始格式走压缩直传/选级，见 docs/BAKE-PLAN.md §3）。
 */
export function shouldBakeEmbedded(opts: {
  enabled: boolean;
  scale: number; // 目标尺寸 / 原生尺寸（<1 才有得省）
  nativeLong: number;
  srcBytes: number;
}): BakeDecision {
  if (!opts.enabled) return { bake: false, reason: "开关关闭（bake:false / ?bake=0）" };
  if (!(opts.scale > 0) || opts.scale >= 0.999) return { bake: false, reason: "目标尺寸未小于原图（预缩放不省解码）" };
  if (!(opts.nativeLong >= 512)) return { bake: false, reason: `原图太小（${opts.nativeLong}px < 512）` };
  if (!(opts.srcBytes >= 32 * 1024)) return { bake: false, reason: `原字节太少（${opts.srcBytes}B < 32KB）` };
  return { bake: true, reason: `预缩放 ${opts.nativeLong}px → ${(opts.nativeLong * opts.scale).toFixed(0)}px` };
}

/**
 * 便宜的指纹：够区分「同名但内容不同」即可（缓存键用，不做安全用途）。
 * 取首尾各 4KB + 长度做 FNV-1a —— 不必扫全字节，几百 MB 的 pkg 里逐字节 hash 不划算。
 */
export function quickHash(u8: Uint8Array): string {
  const h = (arr: Uint8Array, seed: number) => {
    let x = seed >>> 0;
    for (let i = 0; i < arr.length; i++) {
      x ^= arr[i];
      x = Math.imul(x, 0x01000193) >>> 0;
    }
    return x >>> 0;
  };
  const head = u8.subarray(0, Math.min(4096, u8.length));
  const tail = u8.subarray(Math.max(0, u8.length - 4096));
  const a = h(head, 0x811c9dc5);
  const b = h(tail, a);
  const c = h(new Uint8Array([u8.length & 255, (u8.length >>> 8) & 255, (u8.length >>> 16) & 255]), b);
  return (c >>> 0).toString(16).padStart(8, "0") + u8.length.toString(16);
}

/**
 * 缓存键：`bake3/v2/<壁纸指纹>/<贴图指纹>/<档位>`。
 *
 * 档位（资源倍率 R）进键；图层足迹不进键（同一档在小窗上烘出来会更小）。
 * 消费端只允许把缓存**缩小**到本次目标，比目标更小的条目必须当未命中重解，
 * 否则小窗先烘、大窗再开会把降采样结果放大，画面糊掉。
 * 版本号在路径里：改了烘焙产物格式就升 `BAKE_VERSION`，旧键自然失效。
 */
export function bakeCacheKey(parts: {
  wallKey: string;
  texName: string;
  srcBytes: Uint8Array;
  tier: number;
}): string {
  const wall = quickHash(new TextEncoder().encode(parts.wallKey));
  // 贴图身份 = 名字 + 内容：只用内容会撞（同字节不同名/不同声明尺寸的贴图会共用一份
  // 产物），名字必须参与键
  const tex = quickHash(
    new Uint8Array([
      ...new TextEncoder().encode(parts.texName),
      0,
      ...parts.srcBytes.subarray(0, 4096),
    ]),
  );
  const tier = Math.round(Math.max(0, Math.min(1, parts.tier)) * 100)
    .toString(16)
    .padStart(2, "0");
  return `bake3/v${BAKE_VERSION}/${wall}/${tex}/${tier}`;
}

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const PNG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function pngChunk(typeStr: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = typeStr.charCodeAt(i);
  out.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) c = PNG_CRC_TABLE[(c ^ out[i]) & 0xff] ^ (c >>> 8);
  dv.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
  return out;
}

function adler32(buf: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length; ) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) {
      a += buf[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function deflateZlibStored(raw: Uint8Array): Uint8Array {
  const maxBlock = 65535;
  const blocks = Math.max(1, Math.ceil(raw.length / maxBlock));
  const out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let p = 2;
  let off = 0;
  for (let b = 0; b < blocks; b++) {
    const len = Math.min(maxBlock, raw.length - off);
    const last = b === blocks - 1 ? 1 : 0;
    out[p++] = last;
    out[p++] = len & 0xff;
    out[p++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[p++] = nlen & 0xff;
    out[p++] = (nlen >>> 8) & 0xff;
    out.set(raw.subarray(off, off + len), p);
    p += len;
    off += len;
  }
  new DataView(out.buffer, p, 4).setUint32(0, adler32(raw));
  return out;
}

async function deflateZlib(raw: Uint8Array): Promise<Uint8Array> {
  const CS = (globalThis as { CompressionStream?: new (fmt: string) => TransformStream<Uint8Array, Uint8Array> }).CompressionStream;
  if (typeof CS === "function") {
    const cs = new CS("deflate");
    const writer = cs.writable.getWriter();
    const readBuf = new Response(cs.readable).arrayBuffer();
    await writer.write(raw);
    await writer.close();
    return new Uint8Array(await readBuf);
  }
  return deflateZlibStored(raw);
}

/**
 * 把直通 RGBA8 像素无损编成 PNG Blob。
 * 不经过 2D `<canvas>`（2D 上下文强制预乘并抹掉 `A=0` 像素的 RGB，3189665546 剑光在第二次加载命中缓存时撕出黑边与白块）。
 */
export async function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Promise<Blob> {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const srcOff = y * stride;
    const dstOff = y * (stride + 1);
    raw[dstOff] = 1; // Sub filter（无损减左邻，字节模 256）
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? rgba[srcOff + x - 4] : 0;
      raw[dstOff + 1 + x] = (rgba[srcOff + x] - left) & 0xff;
    }
  }
  const idat = await deflateZlib(raw);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return new Blob(
    [
      PNG_SIG as BlobPart,
      pngChunk("IHDR", ihdr) as BlobPart,
      pngChunk("IDAT", idat) as BlobPart,
      pngChunk("IEND", new Uint8Array(0)) as BlobPart,
    ],
    { type: "image/png" },
  );
}

function readBitmapStraightRgba(
  bmp: ImageBitmap,
  gl?: WebGL2RenderingContext | WebGLRenderingContext | null,
  glTex?: WebGLTexture | null,
): Uint8Array | null {
  let ctx = gl && !gl.isContextLost() ? gl : null;
  let ownedLose: { loseContext?: () => void } | null = null;
  if (!ctx) {
    try {
      const cv = document.createElement("canvas");
      cv.width = 1;
      cv.height = 1;
      ctx =
        (cv.getContext("webgl2", { premultipliedAlpha: false }) as WebGL2RenderingContext | null) ??
        (cv.getContext("webgl", { premultipliedAlpha: false }) as WebGLRenderingContext | null);
      ownedLose = ctx?.getExtension("WEBGL_lose_context") as { loseContext?: () => void } | null;
    } catch {
      ctx = null;
    }
  }
  if (!ctx) return null;

  const w = bmp.width;
  const h = bmp.height;
  const prevFbo = ctx.getParameter(ctx.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const prevTex = ctx.getParameter(ctx.TEXTURE_BINDING_2D) as WebGLTexture | null;
  const prevPackAlign = ctx.getParameter(ctx.PACK_ALIGNMENT) as number;
  const prevUnpackPremul = ctx.getParameter(ctx.UNPACK_PREMULTIPLY_ALPHA_WEBGL) as boolean;
  let fbo: WebGLFramebuffer | null = null;
  let tempTex: WebGLTexture | null = null;

  const tryReadTex = (tex: WebGLTexture): Uint8Array | null => {
    ctx!.bindFramebuffer(ctx!.FRAMEBUFFER, fbo);
    ctx!.framebufferTexture2D(ctx!.FRAMEBUFFER, ctx!.COLOR_ATTACHMENT0, ctx!.TEXTURE_2D, tex, 0);
    if (ctx!.checkFramebufferStatus(ctx!.FRAMEBUFFER) !== ctx!.FRAMEBUFFER_COMPLETE) return null;
    ctx!.pixelStorei(ctx!.PACK_ALIGNMENT, 1);
    const out = new Uint8Array(w * h * 4);
    ctx!.readPixels(0, 0, w, h, ctx!.RGBA, ctx!.UNSIGNED_BYTE, out);
    return out;
  };

  try {
    fbo = ctx.createFramebuffer();
    if (!fbo) return null;
    if (glTex && ctx.isTexture(glTex)) {
      const direct = tryReadTex(glTex);
      if (direct) return direct;
    }
    tempTex = ctx.createTexture();
    if (!tempTex) return null;
    ctx.bindTexture(ctx.TEXTURE_2D, tempTex);
    ctx.pixelStorei(ctx.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA, ctx.RGBA, ctx.UNSIGNED_BYTE, bmp);
    return tryReadTex(tempTex);
  } catch {
    return null;
  } finally {
    try {
      ctx.bindFramebuffer(ctx.FRAMEBUFFER, prevFbo);
      ctx.bindTexture(ctx.TEXTURE_2D, prevTex);
      ctx.pixelStorei(ctx.PACK_ALIGNMENT, prevPackAlign);
      ctx.pixelStorei(ctx.UNPACK_PREMULTIPLY_ALPHA_WEBGL, prevUnpackPremul);
      if (tempTex) ctx.deleteTexture(tempTex);
      if (fbo) ctx.deleteFramebuffer(fbo);
      ownedLose?.loseContext?.();
    } catch {
      /* 清理尽力即可 */
    }
  }
}

/** 把最终位图编成无损直通 RGBA PNG（不经 premultiplied 2D canvas，逐位保真） */
export async function bitmapToPngBlob(
  bmp: ImageBitmap,
  gl?: WebGL2RenderingContext | WebGLRenderingContext | null,
  glTex?: WebGLTexture | null,
): Promise<Blob | null> {
  try {
    const rgba = readBitmapStraightRgba(bmp, gl, glTex);
    if (!rgba) return null;
    return await encodeRgbaPng(bmp.width, bmp.height, rgba);
  } catch {
    return null;
  }
}

/**
 * 默认缓存后端：优先 Cache API（跨页面/跨启动持久，127.0.0.1 也算安全上下文），
 * 不可用时退回内存 Map（同页面内重复挂载仍受益）。
 */
export function defaultBakeCache(): BakeCache {
  const memory = new Map<string, Blob>();
  const cacheName = `webwallgl-bake-v${BAKE_VERSION}`;
  const hasCacheApi = typeof caches !== "undefined";
  return {
    backend: hasCacheApi ? "cache-api" : "memory",
    async get(key) {
      if (!hasCacheApi) return memory.get(key) ?? null;
      try {
        const c = await caches.open(cacheName);
        const hit = await c.match(key);
        return hit ? await hit.blob() : null;
      } catch {
        return memory.get(key) ?? null;
      }
    },
    async set(key, blob) {
      memory.set(key, blob); // 先进内存：同页面立刻可用
      if (!hasCacheApi) return;
      try {
        const c = await caches.open(cacheName);
        await c.put(key, new Response(blob));
      } catch {
        /* 存不下就只留在内存里 */
      }
    },
  };
}

/**
 * 烘焙队列：**首帧之后**才开跑（arm()），串行、逐条让出（条间 setTimeout），
 * 这样编码 PNG 的开销不会拖住加载期 —— 它只服务"下一次加载"，不服务当前这一次。
 */
export function createBakeQueue(opts: { stats: BakeStats; onDrained?: () => void }) {
  const stats = opts.stats;
  const jobs: Array<() => Promise<void>> = [];
  let armed = false;
  let running = false;
  const drain = async () => {
    if (running) return;
    running = true;
    while (jobs.length) {
      const job = jobs.shift()!;
      const t0 = performance.now();
      try {
        await job();
      } catch {
        stats.failed++;
      } finally {
        stats.ms += performance.now() - t0;
      }
      await new Promise((r) => setTimeout(r, 8)); // 逐条让出，别连着吃一整段主线程
    }
    running = false;
    try {
      opts.onDrained?.();
    } catch {
      /* 诊断回调不许影响烘焙 */
    }
  };
  return {
    enqueue(job: () => Promise<void>) {
      jobs.push(job);
      if (armed) void drain();
    },
    /** 首帧之后调用一次：从这以后才开始消化队列 */
    arm() {
      if (armed) return;
      armed = true;
      void drain();
    },
  };
}

export type BakeQueue = ReturnType<typeof createBakeQueue>;
