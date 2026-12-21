// Non-blocking WebGL2 GPU frame timer query helper (3.5.0 M4).
// Uses EXT_disjoint_timer_query_webgl2 when available; safely no-ops and returns null otherwise.

export type GpuTimer = {
  readonly supported: boolean;
  beginFrame(): void;
  endFrame(): void;
  lastMs(): number | null;
  dispose(): void;
};

const QUERY_RESULT_AVAILABLE = 0x8867;
const QUERY_RESULT = 0x8866;
const TIME_ELAPSED_EXT = 0x88bf;
const GPU_DISJOINT_EXT = 0x8fbb;
const CURRENT_QUERY = 0x8865;
const MAX_INFLIGHT = 6;
const MAX_QUERY_WAIT_FRAMES = 30;

type PendingQuery = { q: WebGLQuery; waitFrames: number };

export function createGpuTimer(gl: WebGL2RenderingContext | null | undefined): GpuTimer {
  if (!gl || typeof gl.getExtension !== "function" || typeof gl.createQuery !== "function") {
    return {
      supported: false,
      beginFrame() {},
      endFrame() {},
      lastMs: () => null,
      dispose() {},
    };
  }
  const ext = gl.getExtension("EXT_disjoint_timer_query_webgl2") as {
    TIME_ELAPSED_EXT?: number;
    GPU_DISJOINT_EXT?: number;
  } | null;
  if (!ext) {
    return {
      supported: false,
      beginFrame() {},
      endFrame() {},
      lastMs: () => null,
      dispose() {},
    };
  }

  const timeElapsed = ext.TIME_ELAPSED_EXT ?? TIME_ELAPSED_EXT;
  const gpuDisjoint = ext.GPU_DISJOINT_EXT ?? GPU_DISJOINT_EXT;
  const glEnums = gl as unknown as {
    CURRENT_QUERY?: number;
    QUERY_RESULT_AVAILABLE?: number;
    QUERY_RESULT?: number;
  };
  const currentQueryEnum = glEnums.CURRENT_QUERY ?? CURRENT_QUERY;
  const queryResultAvailableEnum = glEnums.QUERY_RESULT_AVAILABLE ?? QUERY_RESULT_AVAILABLE;
  const queryResultEnum = glEnums.QUERY_RESULT ?? QUERY_RESULT;
  const inflight: PendingQuery[] = [];
  let activeQuery: WebGLQuery | null = null;
  let lastGpuMs: number | null = null;
  let disposed = false;

  const isLost = () => typeof gl.isContextLost === "function" && gl.isContextLost();
  const deleteQueryQuietly = (q: WebGLQuery | null | undefined) => {
    if (!q) return;
    try {
      gl.deleteQuery(q);
    } catch { /* ignore */ }
  };
  const readCurrentQuery = (): WebGLQuery | null | undefined => {
    if (typeof gl.getQuery !== "function") return undefined;
    try {
      return gl.getQuery(timeElapsed, currentQueryEnum);
    } catch {
      return undefined;
    }
  };

  const poll = () => {
    if (disposed || !inflight.length) return;
    if (isLost()) {
      for (const item of inflight.splice(0)) deleteQueryQuietly(item.q);
      activeQuery = null;
      return;
    }
    let disjoint = false;
    try {
      disjoint = !!gl.getParameter(gpuDisjoint);
    } catch {
      for (const item of inflight.splice(0)) deleteQueryQuietly(item.q);
      return;
    }
    while (inflight.length > 0) {
      const item = inflight[0];
      let available: unknown;
      try {
        available = gl.getQueryParameter(item.q, queryResultAvailableEnum);
      } catch {
        inflight.shift();
        deleteQueryQuietly(item.q);
        continue;
      }
      // Chrome 在非法/未 beginQuery 的查询上返回 null 并抛 GL_INVALID_OPERATION；
      // 若不立即踢出队列，每帧都会卡在 inflight[0] 刷屏直到触发 WebGL: too many errors。
      if (typeof available !== "boolean") {
        inflight.shift();
        deleteQueryQuietly(item.q);
        continue;
      }
      if (!available) {
        if (++item.waitFrames > MAX_QUERY_WAIT_FRAMES) {
          inflight.shift();
          deleteQueryQuietly(item.q);
          continue;
        }
        break;
      }
      inflight.shift();
      let ns: unknown = null;
      try {
        ns = gl.getQueryParameter(item.q, queryResultEnum);
      } catch { /* ignore */ }
      deleteQueryQuietly(item.q);
      if (!disjoint && typeof ns === "number" && Number.isFinite(ns) && ns >= 0) {
        lastGpuMs = Math.round((ns / 1e6) * 100) / 100;
      }
    }
  };

  return {
    supported: true,
    beginFrame() {
      if (disposed || activeQuery || isLost()) return;
      poll();
      if (inflight.length >= MAX_INFLIGHT) return;
      // 同一 WebGL2 上下文同一时间只允许一个 TIME_ELAPSED_EXT 活跃查询（如 fsr31-budget 探测期）
      const curBefore = readCurrentQuery();
      if (curBefore !== undefined && curBefore !== null) return;
      const q = gl.createQuery();
      if (!q) return;
      try {
        gl.beginQuery(timeElapsed, q);
        const curAfter = readCurrentQuery();
        if (curAfter !== undefined && curAfter !== q) {
          deleteQueryQuietly(q);
          return;
        }
        activeQuery = q;
      } catch {
        deleteQueryQuietly(q);
      }
    },
    endFrame() {
      if (!activeQuery) return;
      const q = activeQuery;
      activeQuery = null;
      if (disposed || isLost()) {
        deleteQueryQuietly(q);
        return;
      }
      const cur = readCurrentQuery();
      if (cur !== undefined && cur !== q) {
        deleteQueryQuietly(q);
        return;
      }
      try {
        gl.endQuery(timeElapsed);
        inflight.push({ q, waitFrames: 0 });
      } catch {
        deleteQueryQuietly(q);
        return;
      }
      poll();
    },
    lastMs: () => lastGpuMs,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (activeQuery) {
        const cur = isLost() ? null : readCurrentQuery();
        if (cur === undefined || cur === activeQuery) {
          try {
            gl.endQuery(timeElapsed);
          } catch { /* ignore */ }
        }
        deleteQueryQuietly(activeQuery);
        activeQuery = null;
      }
      for (const item of inflight.splice(0)) deleteQueryQuietly(item.q);
    },
  };
}
