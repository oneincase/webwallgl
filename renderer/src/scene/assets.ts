// Stage 1: Scene source acquisition, cache/storage, WebGL2 context, scene parsing,
// local shader resolution, script host boundary, and renderer initialization.
import { httpSource, workshopIdFromSourceKey } from "../api/source";
import type { EditorScriptIssue, SceneDirAssets, ScriptTrustMode, Source } from "../api/types";
import { createBakeQueue, defaultBakeCache, type BakeCache, type BakeStats } from "../bake-cache";
import { classifyDiag } from "../diag-level";
import { createGpuTimer, type GpuTimer } from "../gpu-timer";
import { fetchLocalAssetFile } from "../local-assets";
import { normalizeQuality } from "../quality";
import { createScriptHost, type ScriptHost } from "../script-host";
import {
  getSceneEditorFactory,
  readText,
  reportDiag,
  type Runtime,
  type SceneEditorExtensionHandle,
} from "../shell";
import { SKIP_COMPONENTS, SKIP_SCENE_EFFECTS } from "../types";
import type { WallpaperConfig } from "../types";
import { eff, pkg, rnd, scn, wtext } from "../vendor";
import { WE_SHADER_HEADERS } from "../../vendor/we-scene/headers";
import { WE_BUILTIN_SHADERS } from "../../vendor/we-scene/shaders-builtin";
import { flattenUserProperties, mergeUserPropertyValues, resolveUserProps } from "../../vendor/we-scene/scene/user-props.js";
import {
  debugGlobals,
  type RuntimeLayer,
  type RuntimeScene,
  type SceneMountBridge,
  type SceneStageLateHooks,
  type ScriptSandboxHandle,
  type StageCleanupStack,
} from "./stage-types";

/** 字体缓存：按 `${sourceKey}\0${fontFile}` 记家族名与引用计数，多实例共键共用、归零即删 */
export const fontFaceCache = new Map<string, { family: string; refs: number }>();

/** djb2：family 名里嵌 key 哈希，防不同壁纸同文件名字体共族误删 */
export function fontKeyHash(key: string): string {
  let h = 5381;
  for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** 逐键减引用；归零才从 document.fonts 删除该族的全部 FontFace 并清缓存键 */
export function releaseFontFaces(keys: string[]): void {
  for (const key of keys) {
    const entry = fontFaceCache.get(key);
    if (!entry) continue;
    entry.refs--;
    if (entry.refs > 0) continue;
    fontFaceCache.delete(key);
    try {
      const dead: FontFace[] = [];
      document.fonts.forEach((f) => {
        if (f.family === entry.family) dead.push(f);
      });
      for (const f of dead) document.fonts.delete(f);
    } catch {
      /* document.fonts 不可用（老 WebView）就交给 GC */
    }
  }
}

/**
 * [we-scene patch] 构造本场景全部脚本共享的 localStorage（P1-2）。
 *
 * WE 语义：同壁纸所有脚本（五个 eval 点）一份、跨会话保留；LOCATION_GLOBAL
 * 跨壁纸共享。库在浏览器里默认把数据落到 window.localStorage，按 source.key
 * 加前缀隔离（不同壁纸互不串），无 window（Node verifier / SSR）时返回 null，
 * makeSandboxStorage 自己退化为进程内 Map。
 */
export function createSceneStorage(cfg: WallpaperConfig, sourceKey: string | undefined) {
  if (cfg.storageProvider) {
    return wtext.makeSandboxStorage(cfg.storageProvider.screen, cfg.storageProvider.global);
  }
  let dom: Storage | null = null;
  try {
    dom = typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    dom = null;
  }
  if (!dom) return wtext.makeSandboxStorage();
  const ns = "wst:" + (sourceKey ? encodeURIComponent(sourceKey) : "nokey") + ":";
  const gns = "wst:global:";
  const makeDom = (prefix: string) => ({
    get: (k: string) => {
      const v = dom!.getItem(prefix + k);
      return v === null ? null : v;
    },
    set: (k: string, v: string) => dom!.setItem(prefix + k, v),
    remove: (k: string) => dom!.removeItem(prefix + k),
    clear: () => {
      const dead: string[] = [];
      for (let i = 0; i < dom!.length; i++) {
        const k = dom!.key(i);
        if (k && k.startsWith(prefix)) dead.push(k);
      }
      for (const k of dead) dom!.removeItem(k);
    },
    keys: () => {
      const out: string[] = [];
      for (let i = 0; i < dom!.length; i++) {
        const k = dom!.key(i);
        if (k && k.startsWith(prefix)) out.push(k.slice(prefix.length));
      }
      return out;
    },
  });
  return wtext.makeSandboxStorage(makeDom(ns), makeDom(gns));
}

export type CachedSceneSource = {
  at: number;
  mode: "pkg" | "dir";
  /** mode=pkg：parsePkg 结果 */
  parsed?: any;
  /** mode=dir：松散目录读取器（自带按名缓存） */
  dir?: SceneDirAssets;
};

const sceneCache = new Map<string, CachedSceneSource>();
const SCENE_CACHE_MAX_BYTES = 512 * 1024 * 1024;

function cachedSourceBytes(e: CachedSceneSource): number {
  return e.mode === "pkg" ? Number(e.parsed?.fileSize || 0) : Number(e.dir?.bytes?.() ?? 0);
}

function sceneCacheBytesNow(): number {
  let n = 0;
  for (const e of sceneCache.values()) n += cachedSourceBytes(e);
  return n;
}

function sceneCacheEvict(currentKey: string) {
  while (sceneCache.size > 0 && (sceneCache.size > 2 || sceneCacheBytesNow() > SCENE_CACHE_MAX_BYTES)) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [k, v] of sceneCache) {
      if (k === currentKey) continue;
      if (v.at < oldestAt) {
        oldestAt = v.at;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    sceneCache.delete(oldestKey);
  }
}

/**
 * 显式淘汰指定 source.key 的场景缓存（配合实例 destroy 的 releasePkgCache）。
 */
export function dropPkgCache(key: string | undefined) {
  if (!key) return;
  sceneCache.delete(key);
}

/**
 * 取场景来源：**先试松散目录形态**（project.json 的 `file` 以 `.json` 结尾且
 * 入口 json 取得到），否则回退 scene.pkg。
 */
export async function loadSceneSource(
  rt: Runtime,
  cfg: WallpaperConfig,
  source: Source,
  signal: AbortSignal,
): Promise<CachedSceneSource> {
  const cacheKey = source.key;
  if (cacheKey) {
    const hit = sceneCache.get(cacheKey);
    if (hit) {
      hit.at = Date.now();
      reportDiag(rt, cfg, `scene cache hit: ${hit.mode} (${cachedSourceBytes(hit)} bytes)`, "info");
      return hit;
    }
  }
  const form = cfg.sceneForm ?? "auto";
  if (form === "loose" && !source.sceneDir) {
    throw new Error("松散形态不可用：当前 Source 没有 sceneDir（fileSource/bytesSource 只有单个包文件）");
  }
  if (form !== "pkg" && source.sceneDir) {
    let dir: SceneDirAssets | null = null;
    try {
      dir = (await source.sceneDir(signal)) ?? null;
    } catch (e) {
      if (signal.aborted) throw e;
      dir = null;
    }
    if (dir) {
      reportDiag(rt, cfg, `scene form: loose（入口 ${dir.entry}）`, "info");
      const entry: CachedSceneSource = { at: Date.now(), mode: "dir", dir };
      if (cacheKey) {
        sceneCache.set(cacheKey, entry);
        sceneCacheEvict(cacheKey);
      }
      return entry;
    }
    if (form === "loose") {
      throw new Error(
        "松散形态不可用：project.json 的 file 不是 .json 结尾，或入口 json 取不到" +
          "（?form=loose 是强制开关；去掉它即按 file 后缀自动判定并回退 scene.pkg）",
      );
    }
  }
  let pkgBytes: ArrayBuffer | Uint8Array;
  try {
    pkgBytes = await source.scenePkg(signal);
  } catch (e) {
    if (signal.aborted) throw e;
    throw e instanceof Error ? e : new Error(String(e));
  }
  reportDiag(rt, cfg, `scene form: pkg（body ${pkgBytes.byteLength} bytes）`, "info");
  const bytes = pkgBytes instanceof Uint8Array ? pkgBytes : new Uint8Array(pkgBytes);
  const parsed = pkg.parsePkg(bytes);
  const entry: CachedSceneSource = { at: Date.now(), mode: "pkg", parsed };
  if (cacheKey) {
    sceneCache.set(cacheKey, entry);
    sceneCacheEvict(cacheKey);
  }
  return entry;
}

export type AssetsStage = {
  rt: Runtime;
  cfg: WallpaperConfig;
  canvas: HTMLCanvasElement;
  cleanup: StageCleanupStack;
  bridge: SceneMountBridge;
  hooksOn: () => boolean;
  pkgAbort: AbortController;
  source: Source;
  bakeEnabled: boolean;
  bakeCache: BakeCache | null;
  bakeStats: BakeStats;
  bakeQueue: ReturnType<typeof createBakeQueue>;
  sceneSrc: CachedSceneSource;
  parsedPkg: any;
  sceneDir: SceneDirAssets | null;
  readAsset: (name: string) => Promise<Uint8Array | null>;
  readModelSkinTable: (mdlPath: string) => Promise<unknown[] | null>;
  project: unknown;
  sceneJsonRaw: Record<string, unknown>;
  scene: RuntimeScene;
  materialDocs: any[];
  noMaterialProps: boolean;
  registerMaterialDoc: (doc: any) => any;
  readMaterialDoc: (entry: Uint8Array) => any;
  liveUserProps: Record<string, unknown>;
  recomputeVisibility: () => void;
  setVisibilityDeferred: (v: boolean) => void;
  consumeVisibilityPending: () => boolean;
  markVisibilityDirty: () => void;
  trustMode: ScriptTrustMode;
  propSandboxes: any[];
  layerTeardownHooks: Array<(ids: Set<unknown>, effects: Set<unknown>) => void>;
  scriptIssues: Map<string, EditorScriptIssue>;
  noteScriptIssue: (layer: { id?: unknown; name?: unknown } | null, target: string, e: unknown, phase: unknown) => void;
  sceneStorage: ReturnType<typeof createSceneStorage>;
  scriptsOff: boolean;
  getSkippedScripts: () => number;
  addSkippedScript: () => void;
  scriptHost: ScriptHost;
  evalObjectScript: (script: string, scriptprops?: unknown, opts?: Record<string, unknown>) => any;
  evalTextScript: (script: string, scriptprops?: unknown, opts?: Record<string, unknown>) => any;
  makeScriptSlot: (
    layer: any,
    target: string,
    build: (code: string) => any,
    activate: (sb: any, first: boolean) => void,
  ) => { swap: (code: string) => boolean; current: any; sandbox: any };
  getEditorExt: () => SceneEditorExtensionHandle | null;
  renderer: any;
  gpuTimer: GpuTimer;
  ensureFsrBudgetGate: () => any;
  resetFsrBudgetScene: (scene: unknown) => void;
  getFsrBudgetGate: () => any;
  requestedQuality: () => ReturnType<typeof normalizeQuality>;
  lateHooks: SceneStageLateHooks;
};

/**
 * Initialize Stage 1: acquire source bytes/dir, validate WebGL2, parse scene & project metadata,
 * create ScriptHost isolation boundary, register editor extension hooks, and instantiate WebGL renderer.
 */
export async function mountAssetsStage(params: {
  rt: Runtime;
  cfg: WallpaperConfig;
  canvas: HTMLCanvasElement;
  cleanup: StageCleanupStack;
  bridge: SceneMountBridge;
  requestedQuality: () => ReturnType<typeof normalizeQuality>;
}): Promise<AssetsStage | null> {
  const { rt, cfg, canvas: c, cleanup, bridge, requestedQuality } = params;

  const hooksOn = () => (rt.debugHooks ?? rt.fullscreen) === true;

  // [we-scene patch] 挂载期 console.warn → diag 桥，可嵌套、可乱序卸载。
  const prevWarn = console.warn;
  const myWarn = (...args: unknown[]) => {
    if (bridge.isDisposed()) return prevWarn(...args);
    const s = args
      .map((a) => (typeof a === "string" ? a : String((a as Error)?.message ?? a)))
      .join(" ");
    if (s.includes("[we-scene]")) {
      try {
        reportDiag(rt, cfg, s.slice(0, 300), classifyDiag(s));
      } catch {
        /* 忽略 */
      }
    }
    prevWarn(...args);
  };
  console.warn = myWarn;
  const pkgAbort = new AbortController();
  cleanup.push(() => {
    bridge.markDisposed();
    if (console.warn === myWarn) console.warn = prevWarn;
    pkgAbort.abort();
    rt.sceneTextUpdate = undefined;
    if (rt.renderer) {
      rt.renderer.dispose?.();
      rt.renderer = undefined;
    }
  });

  const source = cfg.source ?? httpSource(`${cfg.mediaBase}/${cfg.src}`);
  const bakeEnabled = cfg.bake !== false;
  const bakeCache: BakeCache | null = bakeEnabled ? defaultBakeCache() : null;
  const bakeStats: BakeStats = {
    enabled: bakeEnabled,
    backend: bakeCache?.backend ?? "off",
    hits: 0,
    misses: 0,
    baked: 0,
    failed: 0,
    bytes: 0,
    ms: 0,
  };
  const bakeQueue = createBakeQueue({
    stats: bakeStats,
    onDrained: () =>
      reportDiag(
        rt,
        cfg,
        `bake: 后台补烘完成 ${bakeStats.baked} 张（失败 ${bakeStats.failed}，产物 ${(bakeStats.bytes / 1e6).toFixed(1)}MB，耗时 ${bakeStats.ms.toFixed(0)}ms）`,
        bakeStats.failed > 0 ? "warn" : "info",
      ),
  });
  if (!cfg.source && (!cfg.mediaBase || !cfg.src)) {
    throw new Error("场景壁纸缺少 mediaBase/src");
  }
  reportDiag(rt, cfg, "mountScene start", "info");
  const sceneSrc = await loadSceneSource(rt, cfg, source, pkgAbort.signal);
  if (bridge.isDisposed()) return null;

  const parsedPkg = sceneSrc.mode === "pkg" ? sceneSrc.parsed : null;
  const sceneDir = sceneSrc.mode === "dir" ? (sceneSrc.dir as SceneDirAssets) : null;

  const readAsset = async (name: string): Promise<Uint8Array | null> =>
    sceneDir ? await sceneDir.read(name, pkgAbort.signal) : pkg.getEntry(parsedPkg, name);

  const readModelSkinTable = async (mdlPath: string): Promise<unknown[] | null> => {
    if (!/\.mdl$/i.test(mdlPath)) return null;
    const entry = await readAsset(mdlPath.replace(/\.mdl$/i, ".json"));
    if (!entry) return null;
    try {
      const doc = JSON.parse(readText(entry)) as { skins?: unknown };
      return Array.isArray(doc?.skins) ? (doc.skins as unknown[]) : null;
    } catch {
      return null;
    }
  };

  let project: unknown = null;
  try {
    project = (await source.project?.(pkgAbort.signal)) ?? null;
  } catch {
    /* 忽略（含切壁纸 abort） */
  }

  // WebGL2 可用性预检
  const gl2 = c.getContext("webgl2", {
    premultipliedAlpha: false,
    antialias: false,
    alpha: false,
    preserveDrawingBuffer: true,
  });
  if (!gl2) throw new Error("WEBGL2_UNAVAILABLE");
  c.setAttribute("data-webwallgl-gl", "1");

  let sceneEntry: Uint8Array | null = null;
  if (sceneDir) {
    sceneEntry = await sceneDir.read(sceneDir.entry, pkgAbort.signal);
  } else {
    for (const name of scn.sceneEntryCandidates(project) as string[]) {
      const e = await readAsset(name);
      if (e) {
        sceneEntry = e;
        break;
      }
    }
  }
  if (!sceneEntry) {
    throw new Error(
      sceneDir
        ? `松散工程入口不存在（${sceneDir.entry}）`
        : "pkg 中没有 scene.json（不是场景壁纸？）",
    );
  }
  const sceneJsonRaw = JSON.parse(readText(sceneEntry)) as Record<string, unknown>;
  const scene = scn.parseScene(sceneJsonRaw, project);

  const materialDocs: any[] = [];
  const noMaterialProps = hooksOn() && debugGlobals().__noMaterialProps === true;
  const applyUserShaderValues = (doc: any): void => {
    const passes = Array.isArray(doc?.passes) ? doc.passes : [];
    for (const pass of passes) {
      const usv = pass && typeof pass === "object" ? pass.usershadervalues : null;
      if (!usv || typeof usv !== "object") continue;
      const csv = (pass.constantshadervalues = pass.constantshadervalues || {});
      const taken = new Set(Object.keys(csv).map((k) => k.toLowerCase()));
      for (const [propName, matName] of Object.entries(usv)) {
        if (typeof matName !== "string" || !matName) continue;
        if (taken.has(matName.toLowerCase())) continue;
        csv[matName] = { user: propName };
        taken.add(matName.toLowerCase());
      }
    }
  };
  const registerMaterialDoc = (doc: any) => {
    if (noMaterialProps || !doc || typeof doc !== "object") return doc;
    materialDocs.push(doc);
    applyUserShaderValues(doc);
    resolveUserProps(doc, (scene as RuntimeScene).properties || {}, 0);
    return doc;
  };
  const readMaterialDoc = (entry: Uint8Array) => registerMaterialDoc(eff.parseJsonTolerant(readText(entry)));

  if (cfg.clearColor) {
    const g = ((scene as RuntimeScene).general ??= {});
    g.clearcolor = cfg.clearColor;
    g.clearenabled = true;
  }
  {
    const zRaw = (scene as RuntimeScene).general?.zoom;
    const zVal =
      zRaw && typeof zRaw === "object" && "value" in (zRaw as object)
        ? Number((zRaw as { value?: unknown }).value)
        : Number(zRaw);
    (scene as RuntimeScene).cameraTransforms = {
      zoom: Number.isFinite(zVal) && zVal > 0 ? zVal : 1,
    };
  }

  const liveUserProps: Record<string, unknown> = flattenUserProperties(
    (scene as RuntimeScene).properties || {},
  ) as Record<string, unknown>;
  rt.liveUserProps = liveUserProps;
  const pendingWire = bridge.getPendingWire();
  if (pendingWire) {
    mergeUserPropertyValues((scene as RuntimeScene).properties || {}, liveUserProps, pendingWire);
  }

  const recomputeVisibility = () => scn.recomputeLayerVisibility(scene.layers);
  let visibilityDeferred = false;
  let visibilityPending = false;
  const markVisibilityDirty = () => {
    if (visibilityDeferred) visibilityPending = true;
    else recomputeVisibility();
  };

  const trustMode: ScriptTrustMode =
    cfg.scriptTrust === "off" || cfg.scriptTrust === "isolated" || cfg.scriptTrust === "trusted"
      ? cfg.scriptTrust
      : cfg.scripts === true
        ? "trusted"
        : "off";

  if (rt.onSceneInfo) {
    const ortho = (scene as RuntimeScene).general?.orthogonalprojection || {};
    const gw = Number(ortho.width) > 0 ? Number(ortho.width) : c.width;
    const gh = Number(ortho.height) > 0 ? Number(ortho.height) : c.height;
    const layers = (scene.layers as RuntimeLayer[]) || [];
    const info = {
      width: gw,
      height: gh,
      layerCount: layers.length,
      hasModels: layers.some((l) => !!l.model),
      hasParticles: layers.some((l) => !!l.particle),
      hasText: layers.some((l) => !!l.text),
      scriptTrust: trustMode,
    };
    const hook = rt.onSceneInfo;
    rt.onSceneInfo = undefined;
    hook(info);
  }

  const propSandboxes: any[] = [];
  const layerTeardownHooks: Array<(ids: Set<unknown>, effects: Set<unknown>) => void> = [];
  const scriptIssues = new Map<string, EditorScriptIssue>();
  const noteScriptIssue = (layer: { id?: unknown; name?: unknown } | null, target: string, e: unknown, phase: unknown) => {
    const message = String((e as Error)?.message || e).slice(0, 200);
    const ph = typeof phase === "string" ? phase : "update";
    const layerId = typeof layer?.id === "number" ? layer.id : null;
    const key = `${layerId}|${target}|${ph}|${message}`;
    const hit = scriptIssues.get(key);
    if (hit) hit.count++;
    else if (scriptIssues.size < 500)
      scriptIssues.set(key, {
        layerId,
        layerName: typeof layer?.name === "string" ? layer.name : "",
        target,
        phase: ph,
        message,
        line: wtext.scriptErrorLine(e) as number | null,
        count: 1,
      });
  };

  const sceneStorage = createSceneStorage(cfg, source.key);
  const scriptsOff = trustMode === "off";
  let skippedScripts = 0;
  const scriptHost: ScriptHost = createScriptHost({
    mode: trustMode,
    timeoutMs: cfg.scriptTimeoutMs,
    maxErrors: cfg.maxScriptErrors,
    wtext,
    onDiagnostic: (msg, level) =>
      reportDiag(rt, cfg, msg, level === "error" ? "error" : level === "warn" ? "warn" : "info"),
    onError: (err) => {
      rt.onError?.(err);
    },
  });
  cleanup.push(() => scriptHost.dispose());
  reportDiag(rt, cfg, `script trust: ${trustMode}`, "info");

  const evalObjectScript = (script: string, scriptprops?: unknown, opts?: Record<string, unknown>): any =>
    scriptHost.evalObjectScript(script, scriptprops, opts);
  const evalTextScript = (script: string, scriptprops?: unknown, opts?: Record<string, unknown>): any =>
    scriptHost.evalTextScript(script, scriptprops, opts);

  const scriptSlotHost = {
    register: (sb: any) => propSandboxes.push(sb),
    clearIssues: (layerId: number | null, target: string) => {
      const prefix = `${layerId}|${target}|`;
      for (const k of [...scriptIssues.keys()]) if (k.startsWith(prefix)) scriptIssues.delete(k);
    },
    countSkipped: () => {
      skippedScripts++;
    },
  };
  const slotHostNoCount = { ...scriptSlotHost, countSkipped: () => {} };

  if (SKIP_COMPONENTS) {
    scene.layers = scene.layers.filter((l: any) => {
      if (SKIP_COMPONENTS && l.isComponent) return false;
      return true;
    });
  }
  if (SKIP_SCENE_EFFECTS) {
    for (const l of scene.layers as RuntimeLayer[]) {
      l.effects = [];
    }
  }

  const shaderResolver = async (rel: string): Promise<string | null> => {
    const inner = rel.startsWith("shaders/") ? rel : "shaders/" + rel;
    const file = rel.startsWith("shaders/") ? rel.slice("shaders/".length) : rel;
    const e = await readAsset(inner);
    const builtinOff = hooksOn() && debugGlobals().__noBuiltinShaders === true;
    let src: string | null = e
      ? readText(e)
      : ((WE_SHADER_HEADERS[file] ?? (builtinOff ? undefined : WE_BUILTIN_SHADERS[file])) ?? null);
    if (src == null) {
      try {
        const bytes = await fetchLocalAssetFile(`shaders/${file}`);
        if (bytes && bytes.length) src = new TextDecoder().decode(bytes).replace(/^\uFEFF/, "");
      } catch {
        /* 忽略：拿不到官方素材时行为与本改动前一致 */
      }
    }
    const patch = hooksOn() ? (window as unknown as Record<string, any>).__shaderPatch : undefined;
    if (src && patch) {
      const key = file.replace(/\.(frag|vert|h)$/, "");
      const fn = patch[key] || patch[file];
      if (typeof fn === "function") {
        try {
          const r = fn(src, file);
          if (typeof r === "string") src = r;
        } catch {}
      }
    }
    return Promise.resolve(src);
  };

  const renderer = rnd.createRenderer(c, {
    shaderResolver,
    diag: (msg: string) => reportDiag(rt, cfg, `renderer: ${msg}`, classifyDiag(msg)),
    fboCapFactor: 0,
    workshopId: cfg.src ?? workshopIdFromSourceKey(cfg.source?.key),
    parallaxFormula: (cfg as { parallaxFormula?: string }).parallaxFormula,
  });
  rt.renderer = renderer;
  if (rt.mountStartedAt === undefined) rt.mountStartedAt = performance.now();

  const gpuTimer: GpuTimer = createGpuTimer(renderer.gl);
  let fsrBudgetGate: any = null;
  let fsrBudgetLoading: Promise<any> | null = null;
  let fsrBudgetScene: unknown = null;
  const ensureFsrBudgetGate = () => {
    if (fsrBudgetGate) return fsrBudgetGate;
    if (!fsrBudgetLoading && !bridge.isDisposed()) {
      fsrBudgetLoading = import("../../vendor/we-scene/render/fsr31-budget.js")
        .then((mod) => {
          if (!bridge.isDisposed()) fsrBudgetGate = mod.createFsr31Budget(renderer.gl);
          return fsrBudgetGate;
        })
        .catch(() => null);
    }
    return null;
  };
  cleanup.push(() => {
    try {
      gpuTimer.dispose();
    } catch {}
    fsrBudgetGate?.dispose();
  });

  const emptyHooksList: any[] = [];
  const lateHooks: SceneStageLateHooks = {
    getRenderInFlight: () => null,
    renderLoop: () => {},
    currentTime: () => 0,
    getClockScale: () => 1,
    setClockScale: () => {},
    rebaseClock: () => {},
    sceneTimeAt: () => 0,
    pausedTotal: () => 0,
    setAnimSeekPending: () => {},
    setResetUpscalingHistory: () => {},
    applyLiveProps: () => {},
    applyBuiltinMatTint: () => {},
    getBoneOverrides: () => null,
    puppetPrevFrames: new Map(),
    particleSystems: emptyHooksList,
    particleSystemsByLayer: new Map(),
    particleDirty: emptyHooksList,
    animRuns: emptyHooksList,
    mediaHooks: emptyHooksList,
    resizeHooks: new Set(),
    animEventSinks: new Map(),
    cursorHooks: new Map(),
    objectScriptRuns: emptyHooksList,
    overrideScriptRuns: emptyHooksList,
    animLayerScriptRuns: emptyHooksList,
    animLayerFieldRuns: emptyHooksList,
    generalScriptRuns: emptyHooksList,
    effectVisibleRuns: emptyHooksList,
  };

  let editorExt: SceneEditorExtensionHandle | null = null;
  const editorCtx: Record<string, any> = {
    rt,
    canvas: c,
    getDisposed: () => bridge.isDisposed(),
    getScene: () => scene,
    getSceneJsonRaw: () => sceneJsonRaw,
    getProject: () => project,
    getRenderer: () => renderer,
    getRenderInFlight: () => lateHooks.getRenderInFlight(),
    renderLoop: (now: number, forced?: boolean) => lateHooks.renderLoop(now, forced),
    currentTime: () => lateHooks.currentTime(),
    getClockScale: () => lateHooks.getClockScale(),
    setClockScale: (scale: number) => lateHooks.setClockScale(scale),
    rebaseClock: (t: number, now: number) => lateHooks.rebaseClock(t, now),
    sceneTimeAt: (now: number, paused: number) => lateHooks.sceneTimeAt(now, paused),
    pausedTotal: (now: number) => lateHooks.pausedTotal(now),
    setAnimSeekPending: (v: boolean) => lateHooks.setAnimSeekPending(v),
    setResetUpscalingHistory: (v: boolean) => lateHooks.setResetUpscalingHistory(v),
    applyLiveProps: (wire: Record<string, { value: unknown }>) => lateHooks.applyLiveProps(wire),
    recomputeVisibility: () => recomputeVisibility(),
    applyBuiltinMatTint: (layer: any) => lateHooks.applyBuiltinMatTint(layer),
    getBoneOverrides: (l: any) => lateHooks.getBoneOverrides(l),
    get puppetPrevFrames() {
      return lateHooks.puppetPrevFrames;
    },
    get particleSystems() {
      return lateHooks.particleSystems;
    },
    get particleSystemsByLayer() {
      return lateHooks.particleSystemsByLayer;
    },
    get particleDirty() {
      return lateHooks.particleDirty;
    },
    get animRuns() {
      return lateHooks.animRuns;
    },
    scriptIssues,
    getSkippedScripts: () => scriptHost.skippedCount + skippedScripts,
    layerTeardownHooks,
    scriptSlotHost,
    slotHostNoCount,
    isScriptsOff: () => scriptsOff,
    propSandboxes,
    get mediaHooks() {
      return lateHooks.mediaHooks;
    },
    get resizeHooks() {
      return lateHooks.resizeHooks;
    },
    get animEventSinks() {
      return lateHooks.animEventSinks;
    },
    get cursorHooks() {
      return lateHooks.cursorHooks;
    },
    get objectScriptRuns() {
      return lateHooks.objectScriptRuns;
    },
    get overrideScriptRuns() {
      return lateHooks.overrideScriptRuns;
    },
    get animLayerScriptRuns() {
      return lateHooks.animLayerScriptRuns;
    },
    get animLayerFieldRuns() {
      return lateHooks.animLayerFieldRuns;
    },
    get generalScriptRuns() {
      return lateHooks.generalScriptRuns;
    },
    get effectVisibleRuns() {
      return lateHooks.effectVisibleRuns;
    },
  };

  const attachEditorExtension = (ext: SceneEditorExtensionHandle) => {
    editorExt = ext;
    cleanup.push(() => ext.dispose?.());
    if (bridge.editorReady) bridge.editorImpl = ext.controls;
  };
  rt.attachSceneEditor = attachEditorExtension;
  rt.sceneEditorCtx = editorCtx;
  const editorFactory = getSceneEditorFactory();
  if (editorFactory) {
    attachEditorExtension(editorFactory.install(editorCtx));
  }

  /** M12 / W8：当编辑器扩展未挂载时走零依赖直通槽位，挂了扩展则委托给 scene/editor-controls 创建可热替换槽位。 */
  const makeScriptSlot = (
    layer: any,
    target: string,
    build: (code: string) => any,
    activate: (sb: any, first: boolean) => void,
  ): { swap: (code: string) => boolean; current: any; sandbox: any } => {
    if (editorExt?.makeScriptSlot) return editorExt.makeScriptSlot(layer, target, build, activate);
    const slot = {
      current: null as ScriptSandboxHandle | null,
      sandbox: null as ScriptSandboxHandle | null,
      swap(code: string) {
        const fresh = build(code);
        if (!fresh) {
          if (typeof code === "string" && code && !scriptsOff) skippedScripts++;
          return false;
        }
        const first = !slot.current;
        slot.current = fresh;
        slot.sandbox = fresh;
        if (first) propSandboxes.push(fresh);
        activate(fresh, first);
        return true;
      },
    };
    return slot;
  };

  return {
    rt,
    cfg,
    canvas: c,
    cleanup,
    bridge,
    hooksOn,
    pkgAbort,
    source,
    bakeEnabled,
    bakeCache,
    bakeStats,
    bakeQueue,
    sceneSrc,
    parsedPkg,
    sceneDir,
    readAsset,
    readModelSkinTable,
    project,
    sceneJsonRaw,
    scene: scene as unknown as RuntimeScene,
    materialDocs,
    noMaterialProps,
    registerMaterialDoc,
    readMaterialDoc,
    liveUserProps,
    recomputeVisibility,
    setVisibilityDeferred: (v: boolean) => {
      visibilityDeferred = v;
    },
    consumeVisibilityPending: () => {
      const p = visibilityPending;
      visibilityPending = false;
      return p;
    },
    markVisibilityDirty,
    trustMode,
    propSandboxes,
    layerTeardownHooks,
    scriptIssues,
    noteScriptIssue,
    sceneStorage,
    scriptsOff,
    getSkippedScripts: () => scriptHost.skippedCount + skippedScripts,
    addSkippedScript: () => {
      skippedScripts++;
    },
    scriptHost,
    evalObjectScript,
    evalTextScript,
    makeScriptSlot,
    getEditorExt: () => editorExt,
    renderer,
    gpuTimer,
    ensureFsrBudgetGate,
    resetFsrBudgetScene: (sc: unknown) => {
      if (fsrBudgetScene !== sc) {
        fsrBudgetGate?.reset();
        fsrBudgetScene = sc;
      }
    },
    getFsrBudgetGate: () => fsrBudgetGate,
    requestedQuality,
    lateHooks,
  };
}
