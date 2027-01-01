// Replaceable SceneScript host boundary (3.5.0 M2).
// Converges every SceneScript evaluation site onto three explicit trust modes:
//   - "off" (default): zero JS compilation or execution; fields remain at snapshot/bound values.
//   - "isolated": sandboxed Worker (or sandboxed null-origin iframe fallback) with hardened globals,
//     allowlisted message channels, hard execution timeouts (worker termination), and error budgets.
//   - "trusted": in-page wtext sandbox with full synchronous WE compatibility, duration watchdog,
//     and configurable error circuit breaker.

import type { DiagnosticLevel, ScriptTrustMode } from "./api/types";

export class ScriptTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly target: string;
  constructor(target: string, timeoutMs: number) {
    super(`SceneScript '${target}' timed out after ${timeoutMs}ms`);
    this.name = "ScriptTimeoutError";
    this.timeoutMs = timeoutMs;
    this.target = target;
  }
}

export type ScriptHostStats = {
  mode: ScriptTrustMode;
  skipped: number;
  compiled: number;
  evaluations: number;
  errors: number;
  timeouts: number;
  disabledSlots: number;
  workerRestarts: number;
  channelRejections: number;
};

export interface ScriptHost {
  readonly mode: ScriptTrustMode;
  readonly skippedCount: number;
  readonly timeoutMs: number;
  readonly maxErrors: number;
  evalObjectScript(script: string, scriptprops?: unknown, opts?: Record<string, unknown>): any;
  evalTextScript(script: string, scriptprops?: unknown, opts?: Record<string, unknown>): any;
  /** Wait for any pending isolated Worker compiles / initial steps (bounded by timeout). */
  whenReady(): Promise<void>;
  /** Wait for all currently queued isolated Worker calls (used by tests & deterministic renders). */
  flush(): Promise<void>;
  /** Direct async isolated evaluation for diagnostics and security verification. */
  evaluateIsolatedProbe?(
    kind: "object" | "text",
    script: string,
    scriptprops?: unknown,
    probeOpts?: {
      initArg?: unknown;
      updateArg?: unknown;
      userProperties?: Record<string, unknown>;
      layer?: Record<string, unknown>;
      shared?: Record<string, unknown>;
      storage?: unknown;
      cursorEvent?: { hook: string; worldPosition?: { x: number; y: number; z: number } };
      mediaEvent?: { hook: string; event: Record<string, unknown> };
      resizeEvent?: { width: number; height: number };
      animEvent?: { event: Record<string, unknown>; value?: unknown };
      waitMs?: number;
    },
  ): Promise<{
    compiled: boolean;
    disabled: boolean;
    timedOut: boolean;
    initResult: unknown;
    updateResult: unknown;
    resizeResult?: unknown;
    animEventResult?: unknown;
    layerPatch: Record<string, unknown>;
    shared?: Record<string, unknown>;
    errors: string[];
  }>;
  stats(): ScriptHostStats;
  dispose(): void;
}

export type ScriptHostOptions = {
  mode?: ScriptTrustMode;
  timeoutMs?: number;
  maxErrors?: number;
  wtext?: {
    evalObjectScript?: (...args: any[]) => any;
    evalTextScript?: (...args: any[]) => any;
  } | null;
  onDiagnostic?: (msg: string, level: DiagnosticLevel) => void;
  onError?: (err: Error, phase?: string) => void;
};

export const ALLOWED_SCRIPT_INPUT_KEYS = new Set([
  "runtime",
  "frametime",
  "timeOfDay",
  "canvasSize",
  "screenResolution",
  "userProperties",
  "layer",
  "value",
]);

export const ALLOWED_SCRIPT_LAYER_READ_KEYS = new Set([
  "id",
  "name",
  "visible",
  "alpha",
  "brightness",
  "origin",
  "scale",
  "angles",
  "size",
  "color",
  "text",
  "pointsize",
  "font",
]);

export const ALLOWED_SCRIPT_PATCH_KEYS = new Set([
  "text",
  "origin",
  "scale",
  "angles",
  "visible",
  "alpha",
  "brightness",
  "color",
  "pointsize",
  "font",
]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function cloneSafeValue(v: unknown, depth = 0): unknown {
  if (depth > 4) return undefined;
  if (v === null || v === undefined) return v;
  const t = typeof v;
  if (t === "boolean" || t === "string") return v;
  if (t === "number") return Number.isFinite(v) ? v : 0;
  if (t === "function" || t === "symbol" || t === "bigint") return undefined;
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (let i = 0; i < Math.min(v.length, 32); i++) {
      const c = cloneSafeValue(v[i], depth + 1);
      if (c !== undefined) out.push(c);
    }
    return out;
  }
  if (v instanceof Float32Array || v instanceof Float64Array || v instanceof Int32Array) {
    return Array.from(v.slice(0, 64));
  }
  if (t === "object") {
    const src = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const k of Object.keys(src)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
      if (++n > 128) break;
      const c = cloneSafeValue(src[k], depth + 1);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return undefined;
}

/** Allowlist-filter data sent into an isolated ScriptHost message channel. */
export function sanitizeScriptInput(
  raw: unknown,
  onReject?: (reason: string) => void,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(k) || !ALLOWED_SCRIPT_INPUT_KEYS.has(k)) {
      onReject?.(`rejected input key '${k}'`);
      continue;
    }
    if (k === "layer") {
      const l = obj.layer;
      if (l && typeof l === "object" && !Array.isArray(l)) {
        const safeLayer: Record<string, unknown> = {};
        for (const lk of Object.keys(l as Record<string, unknown>)) {
          if (FORBIDDEN_PROTO_KEYS.has(lk) || !ALLOWED_SCRIPT_LAYER_READ_KEYS.has(lk)) {
            onReject?.(`rejected layer read key '${lk}'`);
            continue;
          }
          const val = cloneSafeValue((l as Record<string, unknown>)[lk]);
          if (val !== undefined) safeLayer[lk] = val;
        }
        out.layer = safeLayer;
      }
      continue;
    }
    const val = cloneSafeValue(obj[k]);
    if (val !== undefined) out[k] = val;
  }
  return out;
}

/** Allowlist-filter layer patches returned from an isolated ScriptHost message channel. */
export function sanitizeScriptPatch(
  raw: unknown,
  onReject?: (reason: string) => void,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(k) || !ALLOWED_SCRIPT_PATCH_KEYS.has(k)) {
      onReject?.(`rejected patch key '${k}'`);
      continue;
    }
    const val = obj[k];
    if (k === "visible" && typeof val === "boolean") out.visible = val;
    else if ((k === "alpha" || k === "brightness" || k === "pointsize") && typeof val === "number" && Number.isFinite(val)) {
      out[k] = val;
    } else if ((k === "text" || k === "font") && typeof val === "string") {
      out[k] = val;
    } else if ((k === "origin" || k === "scale" || k === "angles" || k === "color") && Array.isArray(val) && val.length >= 3) {
      const nums = val.slice(0, 3).map((x) => Number(x));
      if (nums.every(Number.isFinite)) out[k] = nums;
    } else {
      onReject?.(`invalid patch value type for '${k}'`);
    }
  }
  return out;
}

function toVec3Arr(v: unknown): [number, number, number] | null {
  if (Array.isArray(v) && v.length >= 3) {
    const a = Number(v[0]);
    const b = Number(v[1]);
    const c = Number(v[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)) return [a, b, c];
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (o.x !== undefined || o.y !== undefined || o.z !== undefined) {
      const a = Number(o.x ?? 0);
      const b = Number(o.y ?? 0);
      const c = Number(o.z ?? 0);
      if (Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)) return [a, b, c];
    }
  }
  return null;
}

function applyLayerPatchToLayer(layer: any, patch: Record<string, unknown>): void {
  if (!layer || typeof layer !== "object") return;
  for (const [k, val] of Object.entries(patch)) {
    if (!ALLOWED_SCRIPT_PATCH_KEYS.has(k)) continue;
    if (k === "visible" && typeof val === "boolean") {
      layer.visibleSelf = val;
      layer.visible = val;
    } else if (k === "alpha" && typeof val === "number") {
      layer.alpha = val;
    } else if (k === "brightness" && typeof val === "number") {
      layer.brightness = val;
    } else if (k === "text" && typeof val === "string") {
      layer.text = val;
    } else if (k === "pointsize" && typeof val === "number") {
      layer.textPointsize = val;
    } else if (k === "font" && typeof val === "string") {
      layer.textFont = val;
    } else if (k === "color") {
      const arr = toVec3Arr(val);
      if (arr) layer.text !== undefined ? (layer.textColor = arr) : (layer.color = arr);
    } else if (k === "origin") {
      const arr = toVec3Arr(val);
      if (arr) layer.localOrigin = arr;
    } else if (k === "scale") {
      const arr = toVec3Arr(val);
      if (arr) layer.localScale = arr;
    } else if (k === "angles") {
      const arr = toVec3Arr(val);
      if (arr) layer.localAngles = arr;
    }
  }
}

const MAX_EVENT_KEYS = 32;

function sanitizeScriptEvent(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  let n = 0;
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
    if (++n > MAX_EVENT_KEYS) break;
    const v = obj[k];
    if (typeof v === "boolean" || typeof v === "string") out[k] = v;
    else if (typeof v === "number") out[k] = Number.isFinite(v) ? v : 0;
    else if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as Record<string, unknown>).x === "number") {
      const vo = v as Record<string, unknown>;
      out[k] = {
        __vec3: true,
        x: Number.isFinite(Number(vo.x)) ? Number(vo.x) : 0,
        y: Number.isFinite(Number(vo.y)) ? Number(vo.y) : 0,
        z: Number.isFinite(Number(vo.z)) ? Number(vo.z) : 0,
      };
    } else {
      const cloned = cloneSafeValue(v);
      if (cloned !== undefined) out[k] = cloned;
    }
  }
  return out;
}

const WORKER_MEDIA_CALLBACKS = [
  "mediaPropertiesChanged",
  "mediaThumbnailChanged",
  "mediaPlaybackChanged",
  "mediaTimelineChanged",
  "mediaStatusChanged",
  "mediaLyricsChanged",
] as const;

function scanScriptExports(script: string) {
  const clean = script
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  return {
    hasUpdate: /\bexport\s+(?:async\s+)?function\s+update\b/.test(clean),
    hasCursorHook: /\bexport\s+(?:async\s+)?function\s+cursor(?:Click|Enter|Leave|Down|Up|Move)\b/.test(clean),
    hasMediaHook: /\bexport\s+(?:async\s+)?function\s+media(?:PropertiesChanged|ThumbnailChanged|PlaybackChanged|TimelineChanged|StatusChanged|LyricsChanged)\b/.test(clean),
    hasResizeHook: /\bexport\s+(?:async\s+)?function\s+resizeScreen\b/.test(clean),
    hasApplyHook: /\bexport\s+(?:async\s+)?function\s+applyUserProperties\b/.test(clean),
    hasAnimEventHook: /\bexport\s+(?:async\s+)?function\s+animationEvent\b/.test(clean),
  };
}

/** Hardened Worker bootstrap script evaluated inside isolated realm (Browser Worker / Node worker_threads / sandboxed iframe). */
function buildWorkerBootstrapSource(transport: "webworker" | "nodeworker" | "iframe"): string {
  const ipcSetup =
    transport === "nodeworker"
      ? `
const { parentPort } = await import("node:worker_threads");
const send = (msg) => parentPort.postMessage(msg);
const subscribe = (fn) => parentPort.on("message", fn);
`
      : transport === "iframe"
        ? `
const send = (msg) => parent.postMessage({ __wwglScriptBridge: true, payload: msg }, "*");
const subscribe = (fn) => window.addEventListener("message", (ev) => {
  if (ev.source === parent && ev.data && ev.data.__wwglScriptBridge) fn(ev.data.payload);
});
`
        : `
const postFn = self.postMessage.bind(self);
const addListener = self.addEventListener.bind(self);
const send = (msg) => postFn(msg);
const subscribe = (fn) => addListener("message", (ev) => fn(ev.data));
`;

  return `(async () => {
"use strict";
${ipcSetup}

// Lock down host-escape, network, DOM, and IPC primitives BEFORE compiling any untrusted SceneScript.
const BLOCKED_GLOBALS = [
  "self", "fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts",
  "navigator", "location", "indexedDB", "caches", "BroadcastChannel",
  "SharedWorker", "Worker", "localStorage", "sessionStorage",
  "window", "document", "parent", "top", "frames", "opener", "origin",
  "postMessage", "close", "process", "require", "module", "exports",
  "__dirname", "__filename", "global", "Buffer", "Deno", "Bun", "__wp",
  "alert", "confirm", "prompt", "open",
  "WebAssembly", "RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel",
  "FontFace", "FontFaceSet", "Image", "Audio", "OffscreenCanvas", "createImageBitmap",
  "FileReader", "FileReaderSync", "Blob", "URL", "URLSearchParams",
  "Request", "Response", "Headers", "AbortController", "ServiceWorker",
  "NavigationPreloadManager", "performance", "crypto", "SubtleCrypto",
  "Atomics", "SharedArrayBuffer", "MessageChannel", "MessagePort",
  "Notification", "Permissions", "StorageManager", "IDBFactory", "CacheStorage",
  "EventTarget", "WorkerGlobalScope", "DedicatedWorkerGlobalScope", "Window"
];
const lockTarget = (obj) => {
  for (const name of BLOCKED_GLOBALS) {
    try {
      Object.defineProperty(obj, name, {
        value: undefined,
        writable: false,
        configurable: false,
      });
    } catch {
      try { obj[name] = undefined; } catch {}
    }
  }
};
lockTarget(globalThis);
for (let proto = Object.getPrototypeOf(globalThis); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
  for (const name of BLOCKED_GLOBALS) {
    if (!Object.prototype.hasOwnProperty.call(proto, name)) continue;
    try {
      Object.defineProperty(proto, name, {
        value: undefined,
        writable: false,
        configurable: false,
      });
    } catch {
      try { delete proto[name]; } catch {}
    }
  }
}

const rawSetTimeout = globalThis.setTimeout.bind(globalThis);
const rawClearTimeout = globalThis.clearTimeout.bind(globalThis);
const rawSetInterval = globalThis.setInterval.bind(globalThis);
const rawClearInterval = globalThis.clearInterval.bind(globalThis);

const SHADOW_NAMES = [
  "window", "document", "self", "globalThis", "fetch", "XMLHttpRequest",
  "WebSocket", "EventSource", "importScripts", "navigator", "location",
  "indexedDB", "caches", "BroadcastChannel", "sessionStorage",
  "postMessage", "process", "require", "module", "exports", "global", "Buffer"
];

function wrapVec3(x, y, z) {
  if (x && typeof x === "object" && !Array.isArray(x)) return wrapVec3(x.x, x.y, x.z);
  if (Array.isArray(x)) return wrapVec3(x[0], x[1], x[2]);
  const scalar = typeof x === "number" && y === undefined && z === undefined;
  const vx = Number(x) || 0;
  const vy = scalar ? vx : Number(y) || 0;
  const vz = scalar ? vx : Number(z) || 0;
  return {
    x: vx, y: vy, z: vz,
    add(o) {
      if (typeof o === "number") return wrapVec3(this.x + o, this.y + o, this.z + o);
      const b = wrapVec3(o); return wrapVec3(this.x + b.x, this.y + b.y, this.z + b.z);
    },
    subtract(o) {
      if (typeof o === "number") return wrapVec3(this.x - o, this.y - o, this.z - o);
      const b = wrapVec3(o); return wrapVec3(this.x - b.x, this.y - b.y, this.z - b.z);
    },
    multiply(s) {
      if (typeof s === "number") return wrapVec3(this.x * s, this.y * s, this.z * s);
      const b = wrapVec3(s); return wrapVec3(this.x * b.x, this.y * b.y, this.z * b.z);
    },
    divide(s) {
      if (typeof s === "number") return wrapVec3(s ? this.x / s : 0, s ? this.y / s : 0, s ? this.z / s : 0);
      const b = wrapVec3(s); return wrapVec3(b.x ? this.x / b.x : 0, b.y ? this.y / b.y : 0, b.z ? this.z / b.z : 0);
    },
    length() { return Math.hypot(this.x, this.y, this.z); },
    lengthSqr() { return this.x * this.x + this.y * this.y + this.z * this.z; },
    normalize() { const l = this.length() || 1; return wrapVec3(this.x / l, this.y / l, this.z / l); },
    copy() { return wrapVec3(this.x, this.y, this.z); },
    mix(o, t) { const b = wrapVec3(o); return wrapVec3(this.x + (b.x - this.x) * t, this.y + (b.y - this.y) * t, this.z + (b.z - this.z) * t); },
    equals(o) { const b = wrapVec3(o); return this.x === b.x && this.y === b.y && this.z === b.z; },
    toString() { return this.x + " " + this.y + " " + this.z; },
  };
}

function wrapVec2(x, y) {
  if (x && typeof x === "object" && !Array.isArray(x)) return wrapVec2(x.x, x.y);
  if (Array.isArray(x)) return wrapVec2(x[0], x[1]);
  const scalar = typeof x === "number" && y === undefined;
  const vx = Number(x) || 0;
  const vy = scalar ? vx : Number(y) || 0;
  return {
    x: vx, y: vy,
    add(o) {
      if (typeof o === "number") return wrapVec2(this.x + o, this.y + o);
      const b = wrapVec2(o); return wrapVec2(this.x + b.x, this.y + b.y);
    },
    subtract(o) {
      if (typeof o === "number") return wrapVec2(this.x - o, this.y - o);
      const b = wrapVec2(o); return wrapVec2(this.x - b.x, this.y - b.y);
    },
    multiply(s) { return typeof s === "number" ? wrapVec2(this.x * s, this.y * s) : wrapVec2(this.x * s.x, this.y * s.y); },
    length() { return Math.hypot(this.x, this.y); },
  };
}

function transformScript(code) {
  const s = String(code || "")
    .replace(/\\uFEFF/g, "")
    .replace(/^\\s*['"]use strict['"]\\s*;?/gm, "")
    .replace(/\\bimport\\s+[^;\\n]+;/g, "");
  const exported = [];
  const body = s
    .replace(/export\\s+(?:async\\s+)?function\\s+([A-Za-z_$][\\w$]*)\\s*\\(/g, (_m, n) => {
      exported.push(n);
      return "function " + n + "(";
    })
    .replace(/export\\s+(?:var|let|const)\\s+([A-Za-z_$][\\w$]*)/g, (_m, n) => {
      exported.push(n);
      return "var " + n;
    })
    .replace(/export\\s*\\{[^}]*\\}\\s*;?/g, "");
  const ret = exported.map((n) => JSON.stringify(n) + ": typeof " + n + " !== 'undefined' ? " + n + " : undefined").join(", ");
  return "var localstorage = localStorage;\\n" + body + "\\nreturn { " + (ret ? ret + ", " : "") + "__getShared: function(){ return shared; }, __setShared: function(s){ shared = s; } };";
}

function makePropBuilder(initialProps) {
  const vals = Object.assign({}, initialProps || {});
  const builder = new Proxy(() => builder, {
    apply() { return builder; },
    get(_t, name) {
      if (name === "finish") return () => vals;
      if (typeof name === "string" && name.startsWith("add")) {
        return (def) => {
          if (def && typeof def === "object" && typeof def.name === "string" && !(def.name in vals)) {
            vals[def.name] = def.value;
          }
          return builder;
        };
      }
      return undefined;
    }
  });
  return { builder, vals };
}

const slots = new Map();
const shared = Object.create(null);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_PATCH = new Set(["text", "origin", "scale", "angles", "visible", "alpha", "brightness", "color", "pointsize", "font"]);
const MAX_SHARED_KEYS = 128;
const MAX_STORAGE_KEYS = 256;
const MAX_STORAGE_BYTES = 100 * 1024;
const MAX_SLOT_TIMERS = 32;
const MIN_TIMER_MS = 16;
const MAX_TIMER_MS = 60_000;

function syncWorkerShared(exportsObj) {
  if (!exportsObj || typeof exportsObj.__getShared !== "function") return;
  const cur = exportsObj.__getShared();
  if (cur !== shared) {
    if (cur && typeof cur === "object") applySharedSeed({ set: cur });
    if (typeof exportsObj.__setShared === "function") exportsObj.__setShared(shared);
  }
}

const storageState = [Object.create(null), Object.create(null)];
const pendingStorageOps = [];
let storageInitialized = false;

function storageLocOf(loc) {
  return loc === 1 ? 1 : 0;
}

function storageBytes(loc) {
  const rec = storageState[loc];
  let n = 0;
  for (const k of Object.keys(rec)) n += k.length + String(rec[k]).length;
  return n;
}

function initWorkerStorage(snap) {
  if (!snap || typeof snap !== "object") return;
  for (const loc of [0, 1]) {
    const src = snap[loc];
    if (!src || typeof src !== "object") continue;
    const dst = storageState[loc];
    let n = Object.keys(dst).length;
    for (const k of Object.keys(src)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (!Object.prototype.hasOwnProperty.call(dst, k)) {
        if (++n > MAX_STORAGE_KEYS) break;
        dst[k] = String(src[k]);
      }
    }
  }
}

function drainStorageOps() {
  if (!pendingStorageOps.length) return undefined;
  return pendingStorageOps.splice(0, pendingStorageOps.length);
}

const workerLocalStorage = {
  LOCATION_SCREEN: 0,
  LOCATION_GLOBAL: 1,
  getItem(key, location = 0) {
    const k = String(key);
    if (FORBIDDEN_KEYS.has(k)) return null;
    const rec = storageState[storageLocOf(location)];
    return Object.prototype.hasOwnProperty.call(rec, k) ? rec[k] : null;
  },
  setItem(key, value, location = 0) {
    const k = String(key);
    const v = String(value);
    if (FORBIDDEN_KEYS.has(k)) return;
    const loc = storageLocOf(location);
    const rec = storageState[loc];
    const had = Object.prototype.hasOwnProperty.call(rec, k);
    if (!had && Object.keys(rec).length >= MAX_STORAGE_KEYS) return;
    const prevLen = had ? String(rec[k]).length : 0;
    if (storageBytes(loc) - prevLen + k.length + v.length > MAX_STORAGE_BYTES) return;
    rec[k] = v;
    pendingStorageOps.push({ op: "set", loc, key: k, val: v });
  },
  delete(key, location = 0) {
    const k = String(key);
    if (FORBIDDEN_KEYS.has(k)) return;
    const loc = storageLocOf(location);
    const rec = storageState[loc];
    if (Object.prototype.hasOwnProperty.call(rec, k)) {
      delete rec[k];
      pendingStorageOps.push({ op: "remove", loc, key: k });
    }
  },
  removeItem(key, location = 0) {
    workerLocalStorage.delete(key, location);
  },
  clear(location = 0) {
    const loc = storageLocOf(location);
    const rec = storageState[loc];
    for (const k of Object.keys(rec)) delete rec[k];
    pendingStorageOps.push({ op: "clear", loc });
  },
  key(index, location = 0) {
    const keys = Object.keys(storageState[storageLocOf(location)]);
    return index >= 0 && index < keys.length ? keys[index] : null;
  },
};
workerLocalStorage.get = workerLocalStorage.getItem;
workerLocalStorage.set = workerLocalStorage.setItem;
workerLocalStorage.remove = workerLocalStorage.delete;
Object.defineProperty(workerLocalStorage, "length", {
  enumerable: false,
  get() {
    return Object.keys(storageState[0]).length;
  },
});

function serializeSafeVal(v, depth = 0) {
  if (depth > 4) return undefined;
  if (v === null || v === undefined) return v;
  const t = typeof v;
  if (t === "boolean" || t === "string") return v;
  if (t === "number") return Number.isFinite(v) ? v : 0;
  if (Array.isArray(v)) {
    const out = [];
    for (let i = 0; i < Math.min(v.length, 32); i++) {
      const c = serializeSafeVal(v[i], depth + 1);
      if (c !== undefined) out.push(c);
    }
    return out;
  }
  if (t === "object") {
    if (typeof v.x === "number") return { x: Number(v.x) || 0, y: Number(v.y) || 0, z: Number(v.z) || 0 };
    const out = {};
    let n = 0;
    for (const k of Object.keys(v)) {
      if (FORBIDDEN_KEYS.has(k) || ++n > 64) break;
      const c = serializeSafeVal(v[k], depth + 1);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return undefined;
}

function applySharedSeed(seed) {
  if (!seed || typeof seed !== "object") return;
  if (seed.set && typeof seed.set === "object") {
    let n = Object.keys(shared).length;
    for (const k of Object.keys(seed.set)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (!Object.prototype.hasOwnProperty.call(shared, k) && ++n > MAX_SHARED_KEYS) break;
      const val = serializeSafeVal(seed.set[k]);
      if (val !== undefined) shared[k] = val;
    }
  }
  if (Array.isArray(seed.del)) {
    for (const k of seed.del) {
      if (!FORBIDDEN_KEYS.has(k)) delete shared[k];
    }
  }
}

function snapshotShared() {
  const out = Object.create(null);
  let n = 0;
  for (const k of Object.keys(shared)) {
    if (FORBIDDEN_KEYS.has(k) || ++n > MAX_SHARED_KEYS) break;
    const c = serializeSafeVal(shared[k]);
    if (c !== undefined) out[k] = c;
  }
  return out;
}

function diffShared(before) {
  const after = snapshotShared();
  const set = {};
  const del = [];
  let changed = false;
  for (const k of Object.keys(after)) {
    const prev = before[k];
    if (!Object.prototype.hasOwnProperty.call(before, k) || JSON.stringify(prev) !== JSON.stringify(after[k])) {
      set[k] = after[k];
      changed = true;
    }
  }
  for (const k of Object.keys(before)) {
    if (!Object.prototype.hasOwnProperty.call(after, k)) {
      del.push(k);
      changed = true;
    }
  }
  return changed ? { set, del } : undefined;
}

function wrapEventObject(ev) {
  if (!ev || typeof ev !== "object") return {};
  const out = {};
  for (const k of Object.keys(ev)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    const v = ev[k];
    if (v && typeof v === "object" && !Array.isArray(v) && (v.__vec3 || typeof v.x === "number")) {
      out[k] = wrapVec3(v.x, v.y, v.z);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function sanitizePatchObj(layerProxy) {
  const patch = {};
  for (const k of ALLOWED_PATCH) {
    if (layerProxy && Object.prototype.hasOwnProperty.call(layerProxy, k)) {
      const v = layerProxy[k];
      if (v && typeof v === "object" && typeof v.x === "number") {
        patch[k] = [v.x, v.y, Number(v.z) || 0];
      } else if (Array.isArray(v)) {
        patch[k] = v.slice(0, 3);
      } else if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
        patch[k] = v;
      }
    }
  }
  return patch;
}

function serializeResult(v) {
  if (v === null || v === undefined) return v;
  if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") return v;
  if (Array.isArray(v)) return v.slice(0, 4).map(serializeResult);
  if (typeof v === "object" && typeof v.x === "number") return { x: v.x, y: v.y, z: Number(v.z) || 0 };
  return undefined;
}

function makeSlotTimers(slotId, getSlot) {
  const active = new Map();
  let nextTimerId = 1;
  const clampMs = (ms) => Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, Number.isFinite(Number(ms)) ? Number(ms) : MIN_TIMER_MS));
  const runCallback = (fn) => {
    const s = getSlot();
    if (!s) return;
    const beforeShared = snapshotShared();
    try {
      fn();
      send({
        asyncEvent: true,
        slotId,
        patch: sanitizePatchObj(s.layerProxy),
        sharedDelta: diffShared(beforeShared),
        storageOps: drainStorageOps(),
      });
    } catch (err) {
      send({
        asyncEvent: true,
        slotId,
        patch: sanitizePatchObj(s.layerProxy),
        sharedDelta: diffShared(beforeShared),
        storageOps: drainStorageOps(),
        error: String((err && err.message) || err),
      });
    }
  };
  const cancelBy = (handle) => {
    if (typeof handle === "function") {
      try { handle(); } catch {}
      return;
    }
    const rec = active.get(handle);
    if (!rec) return;
    active.delete(handle);
    if (rec.kind === "timeout") rawClearTimeout(rec.raw);
    else rawClearInterval(rec.raw);
  };
  const addTimer = (kind, fn, ms) => {
    if (typeof fn !== "function" || active.size >= MAX_SLOT_TIMERS) return () => {};
    const id = nextTimerId++;
    const delay = clampMs(ms);
    let raw;
    if (kind === "timeout") {
      raw = rawSetTimeout(() => {
        active.delete(id);
        runCallback(fn);
      }, delay);
    } else {
      raw = rawSetInterval(() => {
        if (!active.has(id)) return;
        runCallback(fn);
      }, delay);
    }
    active.set(id, { kind, raw });
    const cancel = () => cancelBy(id);
    return cancel;
  };
  const disposeAll = () => {
    for (const [, rec] of active) {
      if (rec.kind === "timeout") rawClearTimeout(rec.raw);
      else rawClearInterval(rec.raw);
    }
    active.clear();
  };
  return {
    setTimeout: (fn, ms) => addTimer("timeout", fn, ms),
    clearTimeout: cancelBy,
    setInterval: (fn, ms) => addTimer("interval", fn, ms),
    clearInterval: cancelBy,
    disposeAll,
  };
}

subscribe((msg) => {
  if (!msg || typeof msg !== "object") return;
  const { callId, op, slotId } = msg;
  try {
    if (msg.storageInit) initWorkerStorage(msg.storageInit);
    if (msg.sharedSeed) applySharedSeed(msg.sharedSeed);

    if (op === "compile") {
      const prevSlot = slots.get(slotId);
      if (prevSlot?.timers) prevSlot.timers.disposeAll();
      const body = transformScript(msg.code);
      const propInfo = makePropBuilder(msg.props);
      const beforeShared = snapshotShared();
      const timers = makeSlotTimers(slotId, () => slots.get(slotId));
      const engine = {
        frametime: 1 / 60,
        runtime: 0,
        timeOfDay: 0,
        canvasSize: wrapVec2(1280, 720),
        screenResolution: { x: 1920, y: 1080 },
        userProperties: {},
        isRunningInEditor: () => false,
        isScreensaver: () => false,
        isWallpaper: () => true,
        isDesktopDevice: () => true,
        isMobileDevice: () => false,
        isPortrait: () => Number(engine.screenResolution?.y || 0) > Number(engine.screenResolution?.x || 0),
        isLandscape: () => !engine.isPortrait(),
        registerAsset: (p) => p,
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
        setInterval: timers.setInterval,
        clearInterval: timers.clearInterval,
        openUserShortcut: () => {},
      };
      const layerProxy = {};
      if (msg.layer && typeof msg.layer === "object") Object.assign(layerProxy, msg.layer);
      const thisScene = {
        getLayer: () => null,
        enumerateLayers: () => [],
      };
      const inputObj = { cursorScreenPosition: wrapVec2(0, 0), cursorWorldPosition: wrapVec3(0, 0, 0), cursorLeftDown: false };
      const params = [
        "engine", "input", "thisLayer", "thisObject", "thisScene", "shared", "localStorage",
        "createScriptProperties", "scriptProperties", "vec2", "vec3",
        "setTimeout", "clearTimeout", "setInterval", "clearInterval",
        "console",
        ...SHADOW_NAMES
      ];
      const fn = new Function(...params, '"use strict";\\n' + body);
      const exportsObj = fn(
        engine, inputObj, layerProxy, layerProxy, thisScene, shared, workerLocalStorage,
        () => propInfo.builder, propInfo.vals, wrapVec2, wrapVec3,
        timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval,
        { log() {}, warn() {}, error() {}, info() {} },
        ...SHADOW_NAMES.map(() => undefined)
      ) || {};
      syncWorkerShared(exportsObj);
      slots.set(slotId, { kind: msg.kind || "object", exportsObj, engine, inputObj, layerProxy, propInfo, thisScene, timers });
      send({
        callId,
        slotId,
        ok: true,
        sharedDelta: diffShared(beforeShared),
        storageOps: drainStorageOps(),
        flags: {
          hasUpdate: typeof exportsObj.update === "function",
          hasCursorHook: ["cursorClick", "cursorEnter", "cursorLeave", "cursorDown", "cursorUp", "cursorMove"].some((n) => typeof exportsObj[n] === "function"),
          hasMediaHook: ${JSON.stringify(WORKER_MEDIA_CALLBACKS)}.some((n) => typeof exportsObj[n] === "function"),
          hasResizeHook: typeof exportsObj.resizeScreen === "function",
          hasApplyHook: typeof exportsObj.applyUserProperties === "function",
          hasAnimEventHook: typeof exportsObj.animationEvent === "function",
        }
      });
      return;
    }

    const s = slots.get(slotId);
    if (!s) {
      send({ callId, slotId, ok: true, value: undefined, patch: {} });
      return;
    }
    if (msg.input && typeof msg.input === "object") {
      if (typeof msg.input.runtime === "number") s.engine.runtime = msg.input.runtime;
      if (typeof msg.input.frametime === "number") s.engine.frametime = msg.input.frametime;
      if (typeof msg.input.timeOfDay === "number") s.engine.timeOfDay = msg.input.timeOfDay;
      if (msg.input.canvasSize) s.engine.canvasSize = wrapVec2(msg.input.canvasSize);
      if (msg.input.screenResolution) s.engine.screenResolution = Object.assign({ x: 1920, y: 1080 }, msg.input.screenResolution);
      if (msg.input.userProperties) {
        s.engine.userProperties = msg.input.userProperties;
        Object.assign(s.propInfo.vals, msg.input.userProperties);
      }
      if (msg.input.layer) Object.assign(s.layerProxy, msg.input.layer);
    }

    if (op === "disposeSlot") {
      s.timers?.disposeAll();
      slots.delete(slotId);
      send({ callId, slotId, ok: true });
      return;
    }

    const beforeShared = snapshotShared();
    let ret;
    if (op === "init" && typeof s.exportsObj.init === "function") {
      const arg = typeof msg.arg === "object" && msg.arg && "x" in msg.arg ? wrapVec3(msg.arg) : msg.arg;
      ret = s.exportsObj.init(arg);
    } else if (op === "applyUserProperties" && typeof s.exportsObj.applyUserProperties === "function") {
      ret = s.exportsObj.applyUserProperties(msg.props || s.engine.userProperties || {});
    } else if (op === "update" && typeof s.exportsObj.update === "function") {
      const arg = typeof msg.value === "object" && msg.value && "x" in msg.value ? wrapVec3(msg.value) : msg.value;
      ret = s.exportsObj.update(arg);
    } else if (op === "cursor" && typeof s.exportsObj[msg.hook] === "function") {
      const ev = msg.event && typeof msg.event === "object"
        ? { worldPosition: msg.event.worldPosition ? wrapVec3(msg.event.worldPosition) : wrapVec3(0, 0, 0) }
        : { worldPosition: wrapVec3(0, 0, 0) };
      ret = s.exportsObj[msg.hook](ev);
    } else if (op === "media" && typeof s.exportsObj[msg.hook] === "function") {
      ret = s.exportsObj[msg.hook](wrapEventObject(msg.event));
    } else if (op === "resize" && typeof s.exportsObj.resizeScreen === "function") {
      const w = Number(msg.width) || 0;
      const h = Number(msg.height) || 0;
      s.engine.screenResolution = { x: w, y: h };
      ret = s.exportsObj.resizeScreen({ x: w, y: h, width: w, height: h });
      if (s.kind === "text" && typeof ret === "string") s.layerProxy.text = ret;
    } else if (op === "animEvent" && typeof s.exportsObj.animationEvent === "function") {
      const arg = msg.value && typeof msg.value === "object" && "x" in msg.value ? wrapVec3(msg.value) : msg.value;
      ret = s.exportsObj.animationEvent(wrapEventObject(msg.event), arg);
    }
    syncWorkerShared(s.exportsObj);

    send({
      callId,
      slotId,
      ok: true,
      value: serializeResult(ret),
      patch: sanitizePatchObj(s.layerProxy),
      sharedDelta: diffShared(beforeShared),
      storageOps: drainStorageOps(),
    });
  } catch (err) {
    send({
      callId,
      slotId,
      ok: false,
      error: String((err && err.message) || err),
      storageOps: drainStorageOps(),
    });
  }
});
send({ ready: true });
})();`;
}

type WorkerRpc = {
  ready: Promise<void>;
  call(msg: Record<string, unknown>, slotId: number, timeoutMs: number, phase: string): Promise<any>;
  terminate(): void;
};

async function createIsolatedTransport(
  onFatal: (err: Error, phase: string) => void,
  onAsyncEvent?: (msg: any) => void,
): Promise<WorkerRpc | null> {
  // 1) Browser dedicated Web Worker (Blob URL)
  if (typeof Worker === "function" && typeof Blob === "function" && typeof URL?.createObjectURL === "function") {
    try {
      const src = buildWorkerBootstrapSource("webworker");
      const blobUrl = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      const worker = new Worker(blobUrl, { name: "webwallgl-scripthost" });
      URL.revokeObjectURL(blobUrl);
      return wrapStandardMessageEndpoint(
        (m) => worker.postMessage(m),
        (fn, onBootErr) => {
          worker.addEventListener("message", (ev) => fn(ev.data));
          worker.addEventListener("error", (ev) => {
            const err = new Error(ev.message || "worker error");
            onBootErr?.(err);
            onFatal(err, "worker");
          });
        },
        () => worker.terminate(),
        onAsyncEvent,
      );
    } catch {
      // Fallback to sandboxed null-origin iframe if Blob Worker is blocked
    }
  }

  // 2) Sandboxed iframe fallback (only allow-scripts, NEVER allow-same-origin)
  if (typeof document !== "undefined" && document.body) {
    try {
      const iframe = document.createElement("iframe");
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.style.display = "none";
      const boot = buildWorkerBootstrapSource("iframe");
      iframe.srcdoc =
        '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\' \'unsafe-eval\';"></head>' +
        `<body><script>${boot.replace(/<\/script>/gi, "<\\/script>")}</script></body></html>`;
      document.body.appendChild(iframe);
      let onMessage: ((ev: MessageEvent) => void) | null = null;
      return wrapStandardMessageEndpoint(
        (m) => iframe.contentWindow?.postMessage({ __wwglScriptBridge: true, payload: m }, "*"),
        (fn) => {
          onMessage = (ev: MessageEvent) => {
            if (ev.source === iframe.contentWindow && ev.data && ev.data.__wwglScriptBridge) fn(ev.data.payload);
          };
          window.addEventListener("message", onMessage);
        },
        () => {
          if (onMessage) {
            window.removeEventListener("message", onMessage);
            onMessage = null;
          }
          iframe.remove();
        },
        onAsyncEvent,
      );
    } catch {
      return null;
    }
  }

  // 3) Node.js worker_threads for headless test verification & CLI safety checks
  if (typeof process !== "undefined" && process.versions?.node) {
    try {
      const modId = "node:" + "worker_threads";
      const wt = await import(/* @vite-ignore */ modId);
      const worker = new wt.Worker(buildWorkerBootstrapSource("nodeworker"), { eval: true });
      return wrapStandardMessageEndpoint(
        (m) => worker.postMessage(m),
        (fn, onBootErr) => {
          worker.on("message", fn);
          worker.on("error", (err: Error) => {
            onBootErr?.(err);
            onFatal(err, "worker_threads");
          });
        },
        () => {
          void worker.terminate();
        },
        onAsyncEvent,
      );
    } catch {
      return null;
    }
  }

  return null;
}

function wrapStandardMessageEndpoint(
  post: (msg: Record<string, unknown>) => void,
  listen: (onMsg: (data: any) => void, onFatalErr?: (err: Error) => void) => void,
  killFn: () => void,
  onAsyncEvent?: (msg: any) => void,
): WorkerRpc {
  let nextCallId = 1;
  let terminated = false;
  const pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  let settledReady = false;
  const ready = new Promise<void>((res, rej) => {
    resolveReady = () => {
      if (!settledReady) {
        settledReady = true;
        res();
      }
    };
    rejectReady = (err: Error) => {
      if (!settledReady) {
        settledReady = true;
        rej(err);
      }
    };
  });

  listen(
    (data) => {
      if (!data || typeof data !== "object") return;
      if (data.ready) {
        resolveReady();
        return;
      }
      if (data.asyncEvent) {
        onAsyncEvent?.(data);
        return;
      }
      const callId = Number(data.callId);
      const p = pending.get(callId);
      if (!p) return;
      pending.delete(callId);
      clearTimeout(p.timer);
      if (data.ok) p.resolve(data);
      else p.reject(new Error(String(data.error || "SceneScript execution error")));
    },
    (err) => {
      terminated = true;
      rejectReady(err);
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      pending.clear();
    },
  );

  const terminate = () => {
    if (terminated) return;
    terminated = true;
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error("ScriptHost terminated"));
    }
    pending.clear();
    killFn();
  };

  const call = async (msg: Record<string, unknown>, slotId: number, timeoutMs: number, phase: string) => {
    if (terminated) throw new Error("ScriptHost already terminated");
    const bootTimeoutMs = Math.max(timeoutMs, 2000);
    let bootTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ready,
        new Promise<never>((_, reject) => {
          bootTimer = setTimeout(
            () => reject(new ScriptTimeoutError(`slot#${slotId}.ready`, bootTimeoutMs)),
            bootTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (bootTimer !== undefined) clearTimeout(bootTimer);
    }
    if (terminated) throw new Error("ScriptHost terminated before call");
    const callId = nextCallId++;
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(callId);
        reject(new ScriptTimeoutError(`slot#${slotId}.${phase}`, timeoutMs));
      }, timeoutMs);
      pending.set(callId, { resolve, reject, timer });
      post({ ...msg, callId, slotId });
    });
  };

  return { ready, call, terminate };
}

export function createScriptHost(opts: ScriptHostOptions = {}): ScriptHost {
  const mode: ScriptTrustMode =
    opts.mode === "isolated" || opts.mode === "trusted" || opts.mode === "off" ? opts.mode : "off";
  const timeoutMs = typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : 120;
  const maxErrors = typeof opts.maxErrors === "number" && opts.maxErrors >= 1 ? Math.floor(opts.maxErrors) : 5;
  const onDiag = opts.onDiagnostic;
  const onError = opts.onError;

  const counters: ScriptHostStats = {
    mode,
    skipped: 0,
    compiled: 0,
    evaluations: 0,
    errors: 0,
    timeouts: 0,
    disabledSlots: 0,
    workerRestarts: 0,
    channelRejections: 0,
  };

  if (mode === "off") {
    const skip = (script: string) => {
      if (typeof script === "string" && script) counters.skipped++;
      return null;
    };
    return {
      mode: "off",
      get skippedCount() {
        return counters.skipped;
      },
      timeoutMs,
      maxErrors,
      evalObjectScript: skip,
      evalTextScript: skip,
      whenReady: async () => {},
      flush: async () => {},
      stats: () => ({ ...counters }),
      dispose: () => {},
    };
  }

  if (mode === "trusted") {
    const wt = opts.wtext;
    const evalObjFn = wt?.evalObjectScript;
    const evalTxtFn = wt?.evalTextScript;
    if (!evalObjFn || !evalTxtFn) {
      return createScriptHost({ ...opts, mode: "off" });
    }
    const wrapTrusted = (raw: any, slotOpts: Record<string, unknown> = {}) => {
      if (!raw) return null;
      counters.compiled++;
      let wrappedErrs = 0;
      let tripped = false;
      const slotOnError = typeof slotOpts.onError === "function" ? (slotOpts.onError as (e: unknown, phase?: string) => void) : null;
      const runWithGuard = (phase: string, fn: (...a: any[]) => any, args: any[]) => {
        if (raw.disabled || tripped) return undefined;
        counters.evaluations++;
        const prevErr = Number(raw.errCount || 0);
        const t0 = performance.now();
        try {
          const res = fn.apply(raw, args);
          const dt = performance.now() - t0;
          if (dt > timeoutMs) {
            counters.timeouts++;
            const err = new ScriptTimeoutError(String((slotOpts.layer as { name?: unknown } | undefined)?.name || phase), timeoutMs);
            wrappedErrs++;
            counters.errors++;
            slotOnError?.(err, phase);
            onError?.(err, phase);
            onDiag?.(err.message, "error");
            if (wrappedErrs >= maxErrors) {
              raw.disabled = true;
              tripped = true;
              counters.disabledSlots++;
            }
          }
          const newErr = Number(raw.errCount || 0);
          if (newErr > prevErr) {
            counters.errors += newErr - prevErr;
            if (newErr >= maxErrors && !tripped) {
              raw.disabled = true;
              tripped = true;
              counters.disabledSlots++;
              const breakErr = new Error(
                `SceneScript '${String((slotOpts.layer as { name?: unknown } | undefined)?.name || phase)}' disabled after ${newErr} errors (max=${maxErrors})`,
              );
              onError?.(breakErr, phase);
              onDiag?.(breakErr.message, "error");
            }
          }
          return res;
        } catch (e) {
          wrappedErrs++;
          counters.errors++;
          const err = e instanceof Error ? e : new Error(String(e));
          slotOnError?.(err, phase);
          onError?.(err, phase);
          if (!slotOnError) onDiag?.(err.message, "warn");
          if (wrappedErrs >= maxErrors && !tripped) {
            raw.disabled = true;
            tripped = true;
            counters.disabledSlots++;
          }
          return undefined;
        }
      };

      const proxyTarget = raw;
      return new Proxy(proxyTarget, {
        get(t, k) {
          if (k === "init") return (...a: any[]) => runWithGuard("init", t.init, a);
          if (k === "applyUserProperties") return (...a: any[]) => runWithGuard("applyUserProperties", t.applyUserProperties, a);
          if (k === "callUpdate") return (...a: any[]) => runWithGuard("update", t.callUpdate, a);
          if (k === "callCursor") return (...a: any[]) => runWithGuard("cursor", t.callCursor, a);
          if (k === "callMedia") return (...a: any[]) => runWithGuard("media", t.callMedia, a);
          if (k === "callResize") return (...a: any[]) => runWithGuard("resize", t.callResize, a);
          if (k === "callAnimationEvent") return (...a: any[]) => runWithGuard("animEvent", t.callAnimationEvent || t.callAnimEvent, a);
          if (k === "callAnimEvent") return (...a: any[]) => runWithGuard("animEvent", t.callAnimationEvent || t.callAnimEvent, a);
          return Reflect.get(t as object, k);
        },
        set(t, k, v) {
          Reflect.set(t as object, k, v);
          return true;
        },
      });
    };

    return {
      mode: "trusted",
      get skippedCount() {
        return counters.skipped;
      },
      timeoutMs,
      maxErrors,
      evalObjectScript: (s, props, o) => wrapTrusted(evalObjFn(s, props, o), o),
      evalTextScript: (s, props, o) => wrapTrusted(evalTxtFn(s, props, o), o),
      whenReady: async () => {},
      flush: async () => {},
      stats: () => ({ ...counters }),
      dispose: () => {},
    };
  }

  // ---- mode === "isolated" ----
  let disposed = false;
  let nextSlotId = 1;
  let transportPromise: Promise<WorkerRpc | null> | null = null;
  let currentRpc: WorkerRpc | null = null;
  let bootstrappedRpc: WorkerRpc | null = null;
  const activeOps = new Set<Promise<void>>();
  type StorageLike = {
    getItem(key: string, location?: number): string | null;
    setItem(key: string, value: string, location?: number): void;
    removeItem?(key: string, location?: number): void;
    delete?(key: string, location?: number): void;
    clear(location?: number): void;
    key(index: number, location?: number): string | null;
    readonly length?: number;
  };
  const sharedState: Record<string, unknown> = Object.create(null);
  const sharedTargets = new Set<Record<string, unknown>>();
  const fallbackStores = [new Map<string, string>(), new Map<string, string>()];
  const storageTargets = new Set<StorageLike>();
  const slotDefs = new Map<
    number,
    {
      kind: "object" | "text";
      code: string;
      props: Record<string, unknown>;
      layer: any;
      disabled: boolean;
      compilePromise?: Promise<void>;
      handleState?: {
        disabled: boolean;
        errCount: number;
        layer: any;
        onSlotError?: (e: unknown, p?: string) => void;
      };
    }
  >();

  const seedSharedFromHost = (obj: unknown): { set: Record<string, unknown>; del: string[] } | undefined => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
    const rec = obj as Record<string, unknown>;
    sharedTargets.add(rec);
    const set: Record<string, unknown> = {};
    let changed = false;
    for (const k of Object.keys(rec)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
      const val = cloneSafeValue(rec[k]);
      if (val === undefined) continue;
      if (!Object.prototype.hasOwnProperty.call(sharedState, k) || JSON.stringify(sharedState[k]) !== JSON.stringify(val)) {
        sharedState[k] = val;
        set[k] = val;
        changed = true;
      }
    }
    // Mirror existing host shared state onto newly registered targets.
    for (const k of Object.keys(sharedState)) {
      if (!Object.prototype.hasOwnProperty.call(rec, k)) {
        rec[k] = cloneSafeValue(sharedState[k]);
      }
    }
    return changed ? { set, del: [] } : undefined;
  };

  const applyWorkerSharedDelta = (delta: unknown) => {
    if (!delta || typeof delta !== "object") return;
    const d = delta as { set?: Record<string, unknown>; del?: string[] };
    if (d.set && typeof d.set === "object") {
      for (const k of Object.keys(d.set)) {
        if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
        const val = cloneSafeValue(d.set[k]);
        if (val === undefined) continue;
        sharedState[k] = val;
        for (const t of sharedTargets) t[k] = cloneSafeValue(val);
      }
    }
    if (Array.isArray(d.del)) {
      for (const k of d.del) {
        if (typeof k !== "string" || FORBIDDEN_PROTO_KEYS.has(k)) continue;
        delete sharedState[k];
        for (const t of sharedTargets) delete t[k];
      }
    }
  };

  const isStorageLike = (raw: unknown): raw is StorageLike => {
    if (!raw || typeof raw !== "object") return false;
    const s = raw as StorageLike;
    return (
      typeof s.getItem === "function" &&
      typeof s.setItem === "function" &&
      typeof s.clear === "function" &&
      typeof s.key === "function"
    );
  };

  const registerHostStorage = (raw: unknown) => {
    if (!isStorageLike(raw)) return;
    storageTargets.add(raw);
    for (const loc of [0, 1] as const) {
      let n = 0;
      for (let i = 0; i < 256; i++) {
        let k: string | null = null;
        try {
          k = raw.key(i, loc);
        } catch {
          break;
        }
        if (k === null || k === undefined) break;
        if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
        const v = raw.getItem(k, loc);
        if (v !== null && v !== undefined && !fallbackStores[loc].has(k)) {
          fallbackStores[loc].set(k, String(v));
        }
        if (++n >= 256) break;
      }
    }
  };

  const snapshotStorageForWorker = (): [Record<string, string>, Record<string, string>] => {
    const out: [Record<string, string>, Record<string, string>] = [Object.create(null), Object.create(null)];
    for (const loc of [0, 1] as const) {
      for (const [k, v] of fallbackStores[loc]) {
        if (!FORBIDDEN_PROTO_KEYS.has(k)) out[loc][k] = v;
      }
    }
    return out;
  };

  const applyWorkerStorageOps = (ops: unknown) => {
    if (!Array.isArray(ops)) return;
    for (const item of ops) {
      if (!item || typeof item !== "object") continue;
      const opRec = item as { op?: string; loc?: number; key?: string; val?: string };
      const loc = opRec.loc === 1 ? 1 : 0;
      if (opRec.op === "set" && typeof opRec.key === "string" && !FORBIDDEN_PROTO_KEYS.has(opRec.key)) {
        const val = String(opRec.val ?? "");
        fallbackStores[loc].set(opRec.key, val);
        for (const s of storageTargets) s.setItem(opRec.key, val, loc);
      } else if (opRec.op === "remove" && typeof opRec.key === "string" && !FORBIDDEN_PROTO_KEYS.has(opRec.key)) {
        fallbackStores[loc].delete(opRec.key);
        for (const s of storageTargets) {
          if (typeof s.removeItem === "function") s.removeItem(opRec.key, loc);
          else if (typeof s.delete === "function") s.delete(opRec.key, loc);
        }
      } else if (opRec.op === "clear") {
        fallbackStores[loc].clear();
        for (const s of storageTargets) s.clear(loc);
      }
    }
  };

  const recordSlotError = (
    slotId: number,
    slotState: { disabled: boolean; errCount: number; onSlotError?: (e: unknown, p?: string) => void },
    err: Error,
    phase: string,
  ) => {
    counters.errors++;
    slotState.errCount++;
    slotState.onSlotError?.(err, phase);
    onError?.(err, phase);
    onDiag?.(`[isolated-script] ${phase} error: ${err.message}`, "warn");
    if (slotState.errCount >= maxErrors && !slotState.disabled) {
      slotState.disabled = true;
      counters.disabledSlots++;
      const def = slotDefs.get(slotId);
      if (def) def.disabled = true;
    }
  };

  const handleWorkerResponseData = (res: any) => {
    if (!res || typeof res !== "object") return;
    if (res.sharedDelta) applyWorkerSharedDelta(res.sharedDelta);
    if (res.storageOps) applyWorkerStorageOps(res.storageOps);
  };

  const handleAsyncWorkerEvent = (msg: any) => {
    if (disposed || !msg || typeof msg !== "object") return;
    const sid = Number(msg.slotId);
    const def = slotDefs.get(sid);
    const st = def?.handleState;
    if (!st || st.disabled) return;
    handleWorkerResponseData(msg);
    if (msg.patch && st.layer) {
      const cleanPatch = sanitizeScriptPatch(msg.patch, (reason) => {
        counters.channelRejections++;
        onDiag?.(`[isolated-script] ${reason}`, "warn");
      });
      applyLayerPatchToLayer(st.layer, cleanPatch);
    }
    if (msg.error) {
      recordSlotError(sid, st, new Error(String(msg.error)), "timer");
    }
  };

  const getTransport = async (): Promise<WorkerRpc | null> => {
    if (disposed) return null;
    if (currentRpc) return currentRpc;
    if (!transportPromise) {
      transportPromise = createIsolatedTransport((err, phase) => {
        counters.errors++;
        onError?.(err, phase);
        onDiag?.(`[isolated-script] ${err.message}`, "error");
      }, handleAsyncWorkerEvent).then((rpc) => {
        if (!rpc && !disposed) {
          onDiag?.("[isolated-script] Worker and sandboxed iframe unavailable; keeping scripts disabled (fail-closed)", "error");
        }
        currentRpc = rpc;
        return rpc;
      });
    }
    return transportPromise;
  };

  const track = (p: Promise<void>) => {
    activeOps.add(p);
    p.finally(() => activeOps.delete(p));
    return p;
  };

  const respawnAfterTimeout = () => {
    if (disposed) return;
    currentRpc?.terminate();
    currentRpc = null;
    bootstrappedRpc = null;
    transportPromise = null;
    counters.workerRestarts++;
  };

  const runRpc = async (
    slotId: number,
    phase: string,
    msg: Record<string, unknown>,
    slotState: {
      disabled: boolean;
      errCount: number;
      layer: any;
      sharedObj?: unknown;
      onSlotError?: (e: unknown, p?: string) => void;
    },
  ) => {
    if (disposed || slotState.disabled) return undefined;
    const rpc = await getTransport();
    if (!rpc || disposed || slotState.disabled) return undefined;
    const payload: Record<string, unknown> = { ...msg };
    let hostSharedDelta = seedSharedFromHost(slotState.sharedObj);
    if (bootstrappedRpc !== rpc) {
      bootstrappedRpc = rpc;
      payload.storageInit = snapshotStorageForWorker();
      const fullSet: Record<string, unknown> = {};
      for (const k of Object.keys(sharedState)) fullSet[k] = cloneSafeValue(sharedState[k]);
      if (Object.keys(fullSet).length) hostSharedDelta = { set: fullSet, del: [] };
    }
    if (hostSharedDelta) payload.sharedSeed = hostSharedDelta;
    try {
      counters.evaluations++;
      const res = await rpc.call(payload, slotId, timeoutMs, phase);
      if (disposed || slotState.disabled) return undefined;
      handleWorkerResponseData(res);
      if (res.patch && slotState.layer) {
        const cleanPatch = sanitizeScriptPatch(res.patch, (reason) => {
          counters.channelRejections++;
          onDiag?.(`[isolated-script] ${reason}`, "warn");
        });
        applyLayerPatchToLayer(slotState.layer, cleanPatch);
      }
      return res;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (err instanceof ScriptTimeoutError) {
        counters.timeouts++;
        counters.errors++;
        slotState.errCount = maxErrors;
        slotState.disabled = true;
        counters.disabledSlots++;
        const def = slotDefs.get(slotId);
        if (def) def.disabled = true;
        respawnAfterTimeout();
        slotState.onSlotError?.(err, phase);
        onError?.(err, phase);
        onDiag?.(err.message, "error");
      } else {
        recordSlotError(slotId, slotState, err, phase);
      }
      return undefined;
    }
  };

  const makeIsolatedSandbox = (kind: "object" | "text", script: string, scriptprops?: unknown, slotOpts: Record<string, unknown> = {}) => {
    if (typeof script !== "string" || !script) return null;
    counters.compiled++;
    const slotId = nextSlotId++;
    const flags = scanScriptExports(script);
    const propsObj = (cloneSafeValue(scriptprops) as Record<string, unknown>) || {};
    const slotOnError = typeof slotOpts.onError === "function" ? (slotOpts.onError as (e: unknown, p?: string) => void) : undefined;
    registerHostStorage(slotOpts.storage);
    const initSharedSeed = seedSharedFromHost(slotOpts.shared);
    const cs = slotOpts.canvasSize as { width?: number; height?: number; x?: number; y?: number } | undefined;
    const sr = slotOpts.screenResolution as { x?: number; y?: number } | undefined;
    const engine = {
      frametime: 1 / 60,
      runtime: 0,
      timeOfDay: 0,
      canvasSize: { x: cs?.width || cs?.x || 1280, y: cs?.height || cs?.y || 720 },
      screenResolution: { x: Number(sr?.x) || 1920, y: Number(sr?.y) || 1080 },
      userProperties: cloneSafeValue(slotOpts.userProperties) || {},
    };
    const initLayer = sanitizeScriptInput({ layer: slotOpts.layer }).layer || {};

    let latestValue: unknown = slotOpts.text ?? undefined;
    let latestInitValue: unknown = undefined;
    let latestResizeValue: unknown = undefined;
    let latestAnimEventValue: unknown = undefined;
    let inFlight = false;

    const handleStateSync = {
      get disabled() {
        return handle.disabled;
      },
      set disabled(v: boolean) {
        handle.disabled = v;
      },
      get errCount() {
        return handle.errCount;
      },
      set errCount(v: number) {
        handle.errCount = v;
      },
      layer: slotOpts.layer,
      sharedObj: slotOpts.shared,
      onSlotError: slotOnError,
    };

    const currentCleanInput = () =>
      sanitizeScriptInput({
        runtime: engine.runtime,
        frametime: engine.frametime,
        timeOfDay: engine.timeOfDay,
        canvasSize: engine.canvasSize,
        screenResolution: engine.screenResolution,
        userProperties: engine.userProperties,
        layer: slotOpts.layer,
      });

    const handle: any = {
      disabled: false,
      errCount: 0,
      ...flags,
      engine,
      thisLayer: slotOpts.layer || {},
      getLatestValue: () => latestValue,
      getLatestInitValue: () => latestInitValue,
      getLatestResizeValue: () => latestResizeValue,
      getLatestAnimEventValue: () => latestAnimEventValue,
      init(arg?: unknown) {
        if (handle.disabled) return undefined;
        const cleanInput = currentCleanInput();
        void track(
          (async () => {
            await handle.ready;
            const res = await runRpc(
              slotId,
              "init",
              { op: "init", arg: cloneSafeValue(arg), input: cleanInput },
              handleStateSync,
            );
            if (res && res.value !== undefined) {
              latestInitValue = res.value;
              latestValue = res.value;
            }
          })(),
        );
        return undefined;
      },
      applyUserProperties(props?: Record<string, unknown>) {
        if (handle.disabled) return undefined;
        const safeProps = cloneSafeValue(props) || {};
        engine.userProperties = safeProps;
        void track(
          (async () => {
            await handle.ready;
            await runRpc(
              slotId,
              "applyUserProperties",
              { op: "applyUserProperties", props: safeProps, input: sanitizeScriptInput({ userProperties: safeProps }) },
              handleStateSync,
            );
          })(),
        );
        return undefined;
      },
      callUpdate(value?: unknown) {
        if (handle.disabled) return undefined;
        if (!inFlight) {
          inFlight = true;
          const cleanInput = currentCleanInput();
          void track(
            (async () => {
              try {
                await handle.ready;
                const res = await runRpc(
                  slotId,
                  "update",
                  { op: "update", value: cloneSafeValue(value), input: cleanInput },
                  handleStateSync,
                );
                if (res && res.value !== undefined) latestValue = res.value;
              } finally {
                inFlight = false;
              }
            })(),
          );
        }
        return latestValue;
      },
      callCursor(hook: string, ev?: unknown) {
        if (handle.disabled) return undefined;
        const wp = (ev as { worldPosition?: { x?: unknown; y?: unknown; z?: unknown } } | undefined)?.worldPosition;
        const safeWp = wp && typeof wp === "object"
          ? { x: Number(wp.x) || 0, y: Number(wp.y) || 0, z: Number(wp.z) || 0 }
          : { x: 0, y: 0, z: 0 };
        void track(
          (async () => {
            await handle.ready;
            await runRpc(
              slotId,
              hook,
              { op: "cursor", hook, event: { worldPosition: safeWp } },
              handleStateSync,
            );
          })(),
        );
        return undefined;
      },
      callMedia(hook: string, event?: unknown) {
        if (handle.disabled || typeof hook !== "string" || !hook) return undefined;
        const safeEvent = sanitizeScriptEvent(event);
        const cleanInput = currentCleanInput();
        void track(
          (async () => {
            await handle.ready;
            await runRpc(
              slotId,
              hook,
              { op: "media", hook, event: safeEvent, input: cleanInput },
              handleStateSync,
            );
          })(),
        );
        return undefined;
      },
      callResize(width: number, height: number) {
        if (handle.disabled) return undefined;
        const w = Number(width) || 0;
        const h = Number(height) || 0;
        engine.screenResolution = { x: w, y: h };
        const cleanInput = currentCleanInput();
        void track(
          (async () => {
            await handle.ready;
            const res = await runRpc(
              slotId,
              "resizeScreen",
              { op: "resize", width: w, height: h, input: cleanInput },
              handleStateSync,
            );
            if (res && res.value !== undefined) {
              latestResizeValue = res.value;
              if (kind === "text" && typeof res.value === "string") latestValue = res.value;
            }
          })(),
        );
        return latestResizeValue;
      },
      callAnimationEvent(event?: unknown, value?: unknown) {
        if (handle.disabled) return undefined;
        const safeEvent = sanitizeScriptEvent(event);
        const cleanInput = currentCleanInput();
        void track(
          (async () => {
            await handle.ready;
            const res = await runRpc(
              slotId,
              "animationEvent",
              { op: "animEvent", event: safeEvent, value: cloneSafeValue(value), input: cleanInput },
              handleStateSync,
            );
            if (res && res.value !== undefined) {
              latestAnimEventValue = res.value;
              latestValue = res.value;
            }
          })(),
        );
        return latestAnimEventValue;
      },
      callAnimEvent(event?: unknown, value?: unknown) {
        return handle.callAnimationEvent(event, value);
      },
      dispose() {
        handle.disabled = true;
        if (!disposed && currentRpc) {
          void track(
            (async () => {
              await handle.ready.catch(() => {});
              await currentRpc?.call({ op: "disposeSlot" }, slotId, timeoutMs, "disposeSlot").catch(() => {});
            })(),
          );
        }
      },
    };

    const compilePromise = track(
      (async () => {
        const res = await runRpc(
          slotId,
          "compile",
          {
            op: "compile",
            kind,
            code: script,
            props: propsObj,
            layer: initLayer,
            storageInit: snapshotStorageForWorker(),
            ...(initSharedSeed ? { sharedSeed: initSharedSeed } : {}),
          },
          handleStateSync,
        );
        if (res?.flags) {
          handle.hasUpdate = !!res.flags.hasUpdate;
          handle.hasCursorHook = !!res.flags.hasCursorHook;
          handle.hasMediaHook = !!res.flags.hasMediaHook;
          handle.hasResizeHook = !!res.flags.hasResizeHook;
          handle.hasApplyHook = !!res.flags.hasApplyHook;
          handle.hasAnimEventHook = !!res.flags.hasAnimEventHook;
        }
      })(),
    );

    handle.ready = compilePromise;
    handle.flush = () => flush();
    slotDefs.set(slotId, { kind, code: script, props: propsObj, layer: slotOpts.layer, disabled: false, compilePromise, handleState: handleStateSync });
    return handle;
  };

  const whenReady = async () => {
    const ops = [...slotDefs.values()].map((d) => d.compilePromise).filter(Boolean) as Promise<void>[];
    if (ops.length) await Promise.allSettled(ops);
  };

  const flush = async () => {
    while (activeOps.size > 0) {
      await Promise.allSettled([...activeOps]);
    }
  };

  const evaluateIsolatedProbe: ScriptHost["evaluateIsolatedProbe"] = async (kind, script, scriptprops, probeOpts = {}) => {
    const errorsCaptured: string[] = [];
    const layerTarget: Record<string, unknown> = { ...(probeOpts.layer || {}) };
    const sb = makeIsolatedSandbox(kind, script, scriptprops, {
      userProperties: probeOpts.userProperties,
      layer: layerTarget,
      shared: probeOpts.shared,
      storage: probeOpts.storage,
      onError: (e: unknown) => errorsCaptured.push(String((e as Error)?.message || e)),
    });
    if (!sb) {
      return { compiled: false, disabled: true, timedOut: false, initResult: undefined, updateResult: undefined, layerPatch: {}, errors: ["empty script"] };
    }
    const beforeTo = counters.timeouts;
    await sb.ready;
    if (!sb.disabled) {
      if (probeOpts.userProperties) sb.applyUserProperties(probeOpts.userProperties);
      sb.init(probeOpts.initArg);
      await flush();
      if (!sb.disabled && probeOpts.cursorEvent) {
        sb.callCursor(probeOpts.cursorEvent.hook, { worldPosition: probeOpts.cursorEvent.worldPosition });
        await flush();
      }
      if (!sb.disabled && probeOpts.mediaEvent) {
        sb.callMedia(probeOpts.mediaEvent.hook, probeOpts.mediaEvent.event);
        await flush();
      }
      if (!sb.disabled && probeOpts.resizeEvent) {
        sb.callResize(probeOpts.resizeEvent.width, probeOpts.resizeEvent.height);
        await flush();
      }
      if (!sb.disabled && probeOpts.animEvent) {
        sb.callAnimationEvent(probeOpts.animEvent.event, probeOpts.animEvent.value);
        await flush();
      }
      if (!sb.disabled) {
        sb.callUpdate(probeOpts.updateArg);
        await flush();
      }
      if (!sb.disabled && typeof probeOpts.waitMs === "number" && probeOpts.waitMs > 0) {
        await new Promise<void>((r) => setTimeout(r, probeOpts.waitMs));
        await flush();
      }
    }
    const afterTo = counters.timeouts;
    return {
      compiled: true,
      disabled: !!sb.disabled,
      timedOut: afterTo > beforeTo,
      initResult: sb.getLatestInitValue(),
      updateResult: sb.getLatestValue(),
      resizeResult: sb.getLatestResizeValue(),
      animEventResult: sb.getLatestAnimEventValue(),
      layerPatch: layerTarget,
      shared: { ...sharedState },
      errors: errorsCaptured,
    };
  };

  return {
    mode: "isolated",
    get skippedCount() {
      return counters.skipped;
    },
    timeoutMs,
    maxErrors,
    evalObjectScript: (s, props, o) => makeIsolatedSandbox("object", s, props, o),
    evalTextScript: (s, props, o) => makeIsolatedSandbox("text", s, props, o),
    whenReady,
    flush,
    evaluateIsolatedProbe,
    stats: () => ({ ...counters }),
    dispose: () => {
      disposed = true;
      currentRpc?.terminate();
      currentRpc = null;
      bootstrappedRpc = null;
      slotDefs.clear();
    },
  };
}
