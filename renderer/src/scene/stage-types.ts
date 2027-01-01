// Shared stage contracts and cleanup rollback helpers for modular scene loading (3.5.0 M4).

export type CleanupFn = () => void;

/**
 * Reverse-order idempotent cleanup stack shared across scene mount stages.
 * Guarantees stage failure rollback or disposal executes every registered hook
 * without short-circuiting if one cleanup throws.
 */
export type StageCleanupStack = {
  push(fn: CleanupFn | null | undefined): void;
  runAll(): void;
  size(): number;
};

export function createStageCleanupStack(): StageCleanupStack {
  const hooks: CleanupFn[] = [];
  let ran = false;
  return {
    push(fn) {
      if (typeof fn !== "function") return;
      if (ran) {
        try {
          fn();
        } catch {
          /* cleanup errors must not block disposal */
        }
        return;
      }
      hooks.push(fn);
    },
    runAll() {
      if (ran) return;
      ran = true;
      for (let i = hooks.length - 1; i >= 0; i--) {
        try {
          hooks[i]();
        } catch {
          /* individual cleanup failures do not halt remaining teardowns */
        }
      }
      hooks.length = 0;
    },
    size: () => hooks.length,
  };
}

/** Deduplicate run/hook entries by identity match, appending the replacement at the tail. */
export function upsertRun<T>(list: T[], match: (item: T) => boolean, entry: T): boolean {
  let replaced = false;
  for (let i = list.length - 1; i >= 0; i--) {
    if (match(list[i])) {
      list.splice(i, 1);
      replaced = true;
    }
  }
  list.push(entry);
  return replaced;
}

/** Collect a layer and all of its descendants by `parentId` so world transforms recompute together. */
export function collectLayerSubtreeIds(layers: any[], rootId: unknown): Set<unknown> {
  const ids = new Set<unknown>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const l of layers) {
      if (l && !ids.has(l.id) && l.parentId !== null && l.parentId !== undefined && ids.has(l.parentId)) {
        ids.add(l.id);
        grew = true;
      }
    }
  }
  return ids;
}

/** Write local transform channels onto a layer, recompute subtree world transforms, and dirty attached particle emitters. */
export function applyLayerTransformPatch(
  layers: any[],
  layer: any,
  patch: { origin?: [number, number, number]; scale?: [number, number, number]; angles?: [number, number, number] },
  recomposeWorld: (layers: any[], ids: Set<unknown>) => void,
  particleSystemsByLayer: Map<number, any[]>,
  particleDirty: any[],
): void {
  const hasLocal =
    Array.isArray(layer.localOrigin) && Array.isArray(layer.localScale) && Array.isArray(layer.localAngles);
  const put = (slot: string, worldSlot: string, v: [number, number, number] | undefined) => {
    if (!v) return;
    const target = hasLocal ? layer[slot] : layer[worldSlot];
    for (let i = 0; i < 3; i++) if (Number.isFinite(v[i])) target[i] = v[i];
  };
  put("localOrigin", "origin", patch.origin);
  put("localScale", "scale", patch.scale);
  put("localAngles", "angles", patch.angles);
  if (hasLocal) {
    const ids = collectLayerSubtreeIds(layers, layer.id);
    recomposeWorld(layers, ids);
    for (const lid of ids) {
      for (const ps of particleSystemsByLayer.get(lid as number) ?? []) {
        if (!particleDirty.includes(ps)) particleDirty.push(ps);
      }
    }
  }
}

/** 编辑器自己的资产命名空间：`editor/gltf.ts` 的导入产物都写在 models|materials/editor/ 下。 */
export function isEditorAssetPath(p: unknown): boolean {
  const s = typeof p === "string" ? p.replace(/\\/g, "/").toLowerCase() : "";
  return s.startsWith("models/editor/") || s.startsWith("materials/editor/");
}

/** Decode scalar or vector numeric constant values embedded on WE material passes. */
export function matTintNum(node: unknown, idx: number, dflt: number): number {
  const raw = node && typeof node === "object" && "value" in (node as object) ? (node as { value?: unknown }).value : node;
  if (raw === undefined || raw === null) return dflt;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : dflt;
  const parts = String(raw).trim().split(/[\s,]+/);
  const v = Number(parts[idx] !== undefined ? parts[idx] : parts[0]);
  return Number.isFinite(v) ? v : dflt;
}

/** Read/write descriptor for non-vector scripted layer scalar properties (maxwidth/pointsize/volume/etc.). */
export function scalarFieldSlot(layer: any, field: string): { get: () => number; set: (n: number) => void } {
  if (field === "maxwidth") {
    return {
      get: () => Number(layer.textMaxwidth) || 0,
      set: (n) => {
        layer.textMaxwidth = n;
        layer.lastKey = null;
      },
    };
  }
  if (field === "pointsize") {
    return {
      get: () => Number(layer.textPointsize) || 0,
      set: (n) => {
        layer.textPointsize = n;
        layer.lastKey = null;
      },
    };
  }
  if (field === "volume") {
    return {
      get: () => {
        if (layer.soundprops) return Number(layer.soundprops.volume) ?? 1;
        return Number(layer.volume) || 1;
      },
      set: (n) => {
        const v = Math.max(0, Math.min(1, n));
        if (layer.soundprops) layer.soundprops.volume = v;
        layer.volume = v;
        if (layer.soundCtl?.setVolume) layer.soundCtl.setVolume(v);
      },
    };
  }
  // alpha/brightness/intensity/exponent 等直接读写层字段
  return {
    get: () => Number(layer[field]) || 0,
    set: (n) => {
      layer[field] = n;
    },
  };
}

/** Cross-stage control hooks updated as later scene stages finish initializing. */
export type SceneMountBridge = {
  isDisposed: () => boolean;
  markDisposed: () => void;
  setPendingWire: (wire: Record<string, { value: unknown }> | null) => void;
  getPendingWire: () => Record<string, { value: unknown }> | null;
  setFadeRestore: (fn: (() => void) | null) => void;
  runFadeRestore: () => void;
  pauseImpl?: () => void;
  resumeImpl?: () => void;
  setOccludedImpl?: (on: boolean) => void;
  setQualityImpl?: (q: any) => void;
  applyVideoScaleImpl?: (v: number) => void;
  applyLiveImpl?: (wire: Record<string, { value: unknown }>) => void;
  requestUpscalingFrame?: () => void;
  getTimeImpl?: () => number;
  editorImpl?: any;
  editorReady: boolean;
};

/** Late-bound hooks populated by textures/particles/puppets/scripts/loop for the editor & assets bridges. */
export type SceneStageLateHooks = {
  getRenderInFlight: () => Promise<unknown> | null;
  renderLoop: (now: number, forced?: boolean) => void;
  renderOncePaused?: () => Promise<void>;
  currentTime: () => number;
  getClockScale: () => number;
  setClockScale: (scale: number) => void;
  rebaseClock: (t: number, now: number) => void;
  sceneTimeAt: (now: number, paused: number) => number;
  pausedTotal: (now: number) => number;
  setAnimSeekPending: (v: boolean) => void;
  setResetUpscalingHistory: (v: boolean) => void;
  applyLiveProps: (wire: Record<string, { value: unknown }>) => void;
  applyBuiltinMatTint: (layer: any) => void;
  getBoneOverrides: (l: any) => any;
  puppetPrevFrames: Map<any, Map<number, number>>;
  particleSystems: any[];
  particleSystemsByLayer: Map<number, any[]>;
  particleDirty: any[];
  animRuns: any[];
  mediaHooks: any[];
  resizeHooks: Set<any>;
  animEventSinks: Map<any, any[]>;
  cursorHooks: Map<any, any[]>;
  objectScriptRuns: any[];
  overrideScriptRuns: any[];
  animLayerScriptRuns: any[];
  animLayerFieldRuns: any[];
  generalScriptRuns: any[];
  effectVisibleRuns: any[];
};

/** Shared runtime scene/layer/renderer structural types used across mounting stages. */
export type RuntimeVec3Like = { x?: unknown; y?: unknown; z?: unknown };

export type RuntimeModelPass = {
  shader?: string;
  combos?: Record<string, unknown>;
  constantshadervalues?: Record<string, unknown>;
  blending?: string;
  depthtest?: string;
  depthwrite?: string;
  defaultlight?: boolean;
  textures?: unknown[];
};

export type RuntimeMaterialDoc = {
  passes?: RuntimeModelPass[];
};

export type RuntimeMeshMaterialSpec = {
  shader: string;
  combos: Record<string, unknown>;
  constants: Record<string, unknown>;
  blending: string | null;
  depthTest: boolean;
  depthWrite: boolean;
  textures: unknown[];
  needsReflection: boolean;
  texture?: unknown;
};

export type RuntimeModelDoc = {
  width?: unknown;
  height?: unknown;
  autosize?: unknown;
  puppet?: string;
  material?: string;
  skins?: unknown[];
  meshes?: unknown[];
  [k: string]: unknown;
};

export type RuntimeEffect = {
  visible?: boolean;
  passes?: Array<{
    textures?: unknown[];
    textureFallbacks?: unknown[];
    userTextureNames?: unknown[];
    [k: string]: unknown;
  }>;
  visibleScript?: { script: string; scriptproperties?: unknown } | null;
  [k: string]: unknown;
};

export type RuntimeAnimationLayer = {
  visible?: unknown;
  rate?: unknown;
  blend?: unknown;
  visibleScript?: { script: string; scriptproperties: unknown; value: unknown } | null;
  blendScript?: { script: string; scriptproperties?: unknown; value?: unknown } | null;
  rateScript?: { script: string; scriptproperties?: unknown; value?: unknown } | null;
  blendAnimation?: { animation?: unknown; value?: unknown } | null;
  playing?: boolean;
  play?: () => void;
  [k: string]: unknown;
};

export type RuntimeLayerSrcObject = {
  path?: string;
  queuemode?: string;
  reflected?: boolean;
  light?: string;
  color?: unknown;
  intensity?: unknown;
  visible?: unknown;
  alpha?: unknown;
  brightness?: unknown;
  text?: string | { value?: unknown };
  pointsize?: number | string | { value?: unknown };
  scale?: unknown;
  radius?: unknown;
  volume?: unknown;
  instance?: { textures?: Record<string | number, unknown>; usertextures?: Record<string, unknown> };
  animationlayers?: Array<{ visible?: unknown; rate?: unknown; blend?: unknown }>;
  effects?: Array<{ visible?: unknown }>;
  instanceoverride?: Record<string, unknown>;
  [k: string]: unknown;
};

export type RuntimePuppetMesh = {
  materialPath?: string;
  normals?: unknown;
};

export type RuntimePuppet = {
  vertexCount?: number;
  materialPath?: string;
  bones: unknown[];
  animations: Array<{ name: string; fps: number; frameCount: number }>;
  meshes?: RuntimePuppetMesh[];
};

export type RuntimeLayer = {
  id: number;
  name?: string;
  image?: string;
  model?: string;
  parent?: number | null;
  visible?: boolean;
  visibleSelf?: boolean;
  destroyed?: boolean;
  runtimeCreated?: boolean;
  origin: number[];
  scale: number[];
  angles: number[];
  size: number[];
  color: number[];
  alpha: number;
  brightness: number;
  parallaxDepth?: number[];
  cameraFov?: number;
  soundprops?: { playbackmode?: string; volume?: number; startsilent?: boolean };
  sound?: string[];
  soundCtl?: {
    play?: () => void;
    pause?: () => void;
    stop?: () => void;
    setVolume?: (v: number) => void;
    getVolume?: () => number;
    isPlaying?: () => boolean;
  };
  videoCtl?: { play: () => void };
  effects?: RuntimeEffect[];
  animationList?: Array<{
    field: string;
    name?: string;
    slot?: string;
    baseNumeric?: unknown;
    advance: (dt: number) => void;
    seekTime: (t: number) => void;
    applyTo: (base: unknown) => unknown;
    takeEvents: () => unknown[];
  }>;
  animationLayers?: RuntimeAnimationLayer[];
  animationlayers?: unknown[];
  animations?: Record<string, unknown>;
  animationsByField?: Record<string, unknown>;
  sizeAnimation?: unknown;
  scaleAnimation?: unknown;
  localOrigin?: number[];
  particle?: string | null;
  instanceoverride?: Record<string, unknown> | null;
  particleOverrideAnimations?: Record<string, { animation: unknown; value: unknown }> | null;
  particleOverrideScripts?: Record<string, { script: string; scriptproperties: unknown; value: unknown }> | null;
  puppet?: RuntimePuppet | null;
  isCamera?: boolean;
  isSkybox?: boolean;
  isText?: boolean;
  text?: string;
  textScript?: string | null;
  textAnchor?: string;
  textAnchorOffset?: [number, number];
  textOpaquebackground?: boolean;
  textBackgroundcolor?: number[];
  textBackgroundbrightness?: number;
  textSpacing?: number[];
  textPadding?: number;
  textLimitwidth?: boolean;
  textMaxrows?: number;
  textLimitrows?: boolean;
  textLimituseellipsis?: boolean;
  textFont?: string;
  textColor?: number[];
  textPointsize?: number;
  textMaxwidth?: number;
  textHAlign?: string;
  textVAlign?: string;
  textureName?: string | null;
  solid?: boolean;
  materialBlending?: string | null;
  ignoreLayerColor?: boolean;
  spriteSheet?: boolean;
  lightingEnabled?: boolean;
  lightShader?: string;
  lightMetallic?: number;
  lightRoughness?: number;
  lightRadius?: number;
  depthMesh?: boolean;
  defaultMeshLight?: boolean;
  particlesrc?: string | null;
  lockTransforms?: boolean;
  meshMaterial?: RuntimeMeshMaterialSpec | null;
  meshMaterials?: Array<RuntimeMeshMaterialSpec | null>;
  meshTextures?: Array<unknown | null>;
  meshCompositeNames?: Array<string | null> | null;
  maskTextures?: Array<unknown | null>;
  meshBlending?: Array<string | null>;
  reflected?: boolean;
  cameraPath?: {
    clips: unknown[];
    tick: (t: number, base?: unknown) => { eye: number[]; center: number[]; up?: number[]; fov?: number; zoom?: number } | null;
  };
  modelSrc?: { form: string; mdlPath: unknown; jsonPath: string | null; textures: Array<string | null> };
  srcObject?: RuntimeLayerSrcObject;
  matTint?: Record<string, unknown>;
  tintBase?: { color: number[]; alpha: number; brightness: number };
  [slot: string]: unknown;
};

export type RuntimeCameraPose = {
  eye: number[];
  center?: number[] | null;
  up?: number[];
  fov?: number;
  zoom?: number;
  angles?: number[];
};

export type RuntimeCameraTransforms = {
  eye?: number[];
  center?: number[];
  zoom?: number;
  stamp?: number;
};

export type RuntimeOrthoProj = {
  width?: number;
  height?: number;
  auto?: boolean;
};

export type RuntimeGeneral = {
  orthogonalprojection?: RuntimeOrthoProj;
  lightconfig?: { directional?: unknown };
  ambientcolor?: unknown;
  bloom?: unknown;
  camerashake?: unknown;
  zoom?: unknown;
  [k: string]: unknown;
};

export type RuntimeScene = {
  layers: RuntimeLayer[];
  general?: RuntimeGeneral;
  properties?: Record<string, unknown>;
  camera?: { paths?: unknown[] };
  runtimeCamera?: RuntimeCameraPose;
  cameraTransforms?: RuntimeCameraTransforms;
  generalScripts?: Record<string, { script: string; scriptproperties?: unknown; value: unknown }> | null;
  generalAnimations?: Record<string, { animation: unknown; value: unknown }> | null;
  [k: string]: unknown;
};

export type ScriptSandboxHandle = {
  disabled?: boolean;
  errCount?: number;
  hasUpdate?: boolean;
  hasCursorHook?: boolean;
  hasMediaHook?: boolean;
  hasResizeHook?: boolean;
  hasApplyHook?: boolean;
  hasAnimEventHook?: boolean;
  engine: { frametime: number; runtime: number; screenResolution: { x: number; y: number }; timeOfDay: number };
  thisLayer: Record<string, unknown>;
  init: (arg?: unknown) => unknown;
  applyUserProperties: (props?: Record<string, unknown>) => unknown;
  callUpdate: (val?: unknown) => unknown;
  callCursor: (hook: string, ev?: unknown) => unknown;
  callMedia: (hook: string, ev?: unknown) => unknown;
  callResize: (w: number, h: number) => unknown;
  callAnimationEvent?: (ev: unknown, val?: unknown) => unknown;
  callAnimEvent?: (ev: unknown, val?: unknown) => unknown;
  __lastConstValue?: unknown;
  [k: string]: unknown;
};

export type RuntimeRendererExtras = {
  getConstantAnimation?: (def: unknown) => unknown;
  setConstantScriptRuntime?: (...args: unknown[]) => void;
  compositeStats?: () => unknown;
  setCompositeEnabled?: (on: boolean) => void;
  applyConstUserProperties?: (changed: Record<string, unknown>) => void;
  getParallaxOffset?: () => { active?: boolean; dx?: number; dy?: number; [k: string]: unknown } | null;
  getPerspectiveEye?: () => unknown;
};

export type DebugGlobalHooks = {
  __noBuiltinMatTint?: boolean;
  __noMaterialProps?: boolean;
  __noBuiltinShaders?: boolean;
  __wwglFadeTestJobDelayMs?: number;
};

export function debugGlobals(): DebugGlobalHooks {
  return globalThis as unknown as DebugGlobalHooks;
}

export function rendererExtras(r: unknown): RuntimeRendererExtras {
  return r as RuntimeRendererExtras;
}
