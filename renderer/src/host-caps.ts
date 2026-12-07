/**
 * [P1 宿主能力探针]（PERF-PLAN §7.6）：一次性探测**生产宿主（WKWebView）**上 P1 各子项
 * 依赖的能力与开销，结果拼成一行 diag 上报。本机（Chrome/ANGLE Metal）验证不了 WebKit，
 * 这四个事实各决定一个子项的去留/收益：
 *
 *   khr         KHR_parallel_shader_compile 是否暴露          → P1-3 在 WebKit 上有无收益
 *   worker      Blob URL 的 Worker 能否创建（CSP worker-src blob:）→ P1-5/P1-6 的前提
 *   workerCib   Worker 内 createImageBitmap(带 resize)+transfer 墙钟 → P1-5 的收益路径
 *   mainCib/…Busy 主线程同款解码墙钟与期间主线程被占            → P1-5 在生产上的真实收益
 *   acCreate    new AudioContext() 墙钟                        → P1-4 在生产上的真实收益
 *
 * 全部测量安排在首帧 2s 后的独立任务里（解码合成的编码段 ~几十 ms），不占装载/首帧
 * 预算；任何一步失败都把字段记成 -1/0，**绝不抛出**。整页生命周期只跑一次（模块级缓存）。
 */

interface Caps {
  khr?: number;
  worker?: number;
  workerCib?: number;
  mainCib?: number;
  mainCibBusy?: number;
  acCreate?: number;
}

let cached: Promise<string> | null = null;

/** 主线程心跳：间隔超过一帧的部分 ≈ 被占（longtask 只有 ≥50ms 才报，这里要细粒度）。 */
function busyDuring(decode: () => Promise<unknown>): Promise<{ wall: number; busy: number }> {
  return new Promise((resolve) => {
    const ticks: number[] = [];
    const hb = setInterval(() => ticks.push(performance.now()), 2);
    const t0 = performance.now();
    void decode().then(
      () => {
        const t1 = performance.now();
        clearInterval(hb);
        let busy = 0;
        for (let i = 1; i < ticks.length; i++) {
          const a = Math.max(ticks[i - 1], t0);
          const b = Math.min(ticks[i], t1);
          if (b > a) busy += b - a - 2.5;
        }
        resolve({ wall: t1 - t0, busy: Math.max(0, busy) });
      },
      () => {
        clearInterval(hb);
        resolve({ wall: -1, busy: -1 });
      },
    );
  });
}

/** 造一张 2048² 的合成 JPEG（4MP 足以让解码尾巴显形，编码段几十 ms 可接受）。 */
async function makeSampleBlob(): Promise<Blob | null> {
  try {
    const cv = document.createElement("canvas");
    cv.width = 2048;
    cv.height = 2048;
    const ctx = cv.getContext("2d");
    if (!ctx) return null;
    // 填充高频渐变+噪声状内容，避免空白图被解码器快路径优化
    const g = ctx.createLinearGradient(0, 0, 2048, 2048);
    g.addColorStop(0, "#304a68");
    g.addColorStop(1, "#a2c4e0");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 2048, 2048);
    for (let i = 0; i < 400; i++) {
      ctx.fillStyle = `hsl(${(i * 37) % 360} 60% 50%)`;
      ctx.fillRect((i * 211) % 1900, (i * 149) % 1900, 140, 140);
    }
    return await new Promise<Blob | null>((r) => cv.toBlob((b) => r(b), "image/jpeg", 0.9));
  } catch {
    return null;
  }
}

function runProbe(): Promise<string> {
  return new Promise((resolveLine) => {
    // 双 rAF + 2s：等首帧统计/渐显/媒体起播都尘埃落定再占主线程
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        setTimeout(async () => {
          const caps: Caps = {};
          // ① KHR_parallel_shader_compile：独立小上下文，测完即弃
          try {
            const c = document.createElement("canvas");
            const gl = c.getContext("webgl2") as WebGL2RenderingContext | null;
            caps.khr = gl && gl.getExtension("KHR_parallel_shader_compile") ? 1 : 0;
            gl?.getExtension("WEBGL_lose_context")?.loseContext();
          } catch {
            caps.khr = -1;
          }
          // ②③ Blob Worker + Worker 内带 resize 的 createImageBitmap + transfer
          const blob = await makeSampleBlob();
          if (blob) {
            try {
              const src =
                "self.onmessage = (e) => { const { blob, id } = e.data; const t0 = performance.now();" +
                " createImageBitmap(blob, { resizeWidth: 1024, resizeHeight: 1024 }).then((bmp) => {" +
                " self.postMessage({ id, ok: true, ms: performance.now() - t0 }, [bmp]); }, (err) => {" +
                " self.postMessage({ id, ok: false, err: String(err) }); }); };";
              const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
              const w = new Worker(url);
              URL.revokeObjectURL(url);
              const workerMs = await new Promise<number>((resolve) => {
                const t0 = performance.now();
                const timer = setTimeout(() => resolve(-1), 4000);
                const onmsg = (e: MessageEvent) => {
                  clearTimeout(timer);
                  w.removeEventListener("message", onmsg);
                  resolve(e.data && e.data.ok ? performance.now() - t0 : -1);
                };
                w.addEventListener("message", onmsg);
                w.postMessage({ blob, id: 1 });
              });
              w.terminate();
              caps.worker = 1;
              caps.workerCib = Math.round(workerMs);
            } catch {
              caps.worker = 0;
            }
          // 主线程同款（WebKit 上这段包含解码收尾任务，是 P1-5 要消掉的部分）。
          // __hostCapsProbe 标记：perf-bench 的 trace 钩子据此把本探测的解码从
          // 「解码耗时」指标里剔除（探测发生在装载结束后，不剔会撑爆跨度和求和）。
          (globalThis as unknown as { __hostCapsProbe?: boolean }).__hostCapsProbe = true;
          const t = await busyDuring(() =>
            createImageBitmap(blob, { resizeWidth: 1024, resizeHeight: 1024 }),
          );
          (globalThis as unknown as { __hostCapsProbe?: boolean }).__hostCapsProbe = false;
          caps.mainCib = Math.round(t.wall);
          caps.mainCibBusy = Math.round(t.busy);
          }
          // ④ AudioContext 创建成本（测完即关；不影响 scene-mount 自己的实例）
          try {
            const AC =
              globalThis.AudioContext ??
              (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
            if (AC) {
              const t0 = performance.now();
              const ctx = new AC();
              caps.acCreate = Math.round(performance.now() - t0);
              void ctx.close().catch(() => {});
            } else {
              caps.acCreate = -1;
            }
          } catch {
            caps.acCreate = -1;
          }
          const fmt = (v: number | undefined) => (v === undefined ? "?" : String(v));
          resolveLine(
            `host caps(P1): khr=${fmt(caps.khr)} worker=${fmt(caps.worker)} ` +
              `workerCib=${fmt(caps.workerCib)}ms mainCib=${fmt(caps.mainCib)}ms(mainBusy=${fmt(caps.mainCibBusy)}ms) ` +
              `acCreate=${fmt(caps.acCreate)}ms`,
          );
        }, 2000),
      ),
    );
  });
}

export function probeHostCaps(): Promise<string> {
  if (!cached) cached = runProbe();
  return cached;
}
