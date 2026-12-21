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
  const inflight: WebGLQuery[] = [];
  let activeQuery: WebGLQuery | null = null;
  let lastGpuMs: number | null = null;
  let disposed = false;

  const poll = () => {
    if (disposed || !inflight.length) return;
    const disjoint = !!gl.getParameter(gpuDisjoint);
    while (inflight.length > 0) {
      const q = inflight[0];
      const available = gl.getQueryParameter(q, QUERY_RESULT_AVAILABLE);
      if (!available) break;
      inflight.shift();
      const ns = gl.getQueryParameter(q, QUERY_RESULT);
      try {
        gl.deleteQuery(q);
      } catch { /* ignore */ }
      if (!disjoint && typeof ns === "number" && Number.isFinite(ns) && ns >= 0) {
        lastGpuMs = Math.round((ns / 1e6) * 100) / 100;
      }
    }
  };

  return {
    supported: true,
    beginFrame() {
      if (disposed || activeQuery) return;
      if (typeof gl.isContextLost === "function" && gl.isContextLost()) return;
      poll();
      // Cap queued queries to avoid leak if driver stalls query results
      if (inflight.length >= 6) return;
      const q = gl.createQuery();
      if (!q) return;
      try {
        gl.beginQuery(timeElapsed, q);
        activeQuery = q;
      } catch {
        try {
          gl.deleteQuery(q);
        } catch { /* ignore */ }
      }
    },
    endFrame() {
      if (!activeQuery) return;
      const q = activeQuery;
      activeQuery = null;
      try {
        gl.endQuery(timeElapsed);
        inflight.push(q);
      } catch {
        try {
          gl.deleteQuery(q);
        } catch { /* ignore */ }
      }
      poll();
    },
    lastMs: () => lastGpuMs,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (activeQuery) {
        try {
          gl.endQuery(timeElapsed);
        } catch { /* ignore */ }
        try {
          gl.deleteQuery(activeQuery);
        } catch { /* ignore */ }
        activeQuery = null;
      }
      for (const q of inflight.splice(0)) {
        try {
          gl.deleteQuery(q);
        } catch { /* ignore */ }
      }
    },
  };
}
