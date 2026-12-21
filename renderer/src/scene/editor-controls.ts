// Detached editor control surface, GL overlay pass, incremental layer ops, and hot-swap script slots.
// Loaded only via @webwallgl/editor (editor/controls.ts); excluded from base player bundles.
import {
  collectSubtreeIds,
  detachLayer,
  insertLayerAt,
  layerIndexOf,
  moveLayerToIndex,
} from "../editor/layer-order";
import {
  normalizeOverlayMode,
  overlaySegments as buildOverlaySegments,
  segmentCount,
  type OverlayMode,
} from "../editor/overlay";
import { createOverlayPass, type OverlayPass } from "../editor/overlay-gl";
import {
  createScriptSlot,
  type EditorScriptSlot,
  type ScriptSlotHost,
} from "../editor/script-slot";
import type {
  EditorAttachmentPoint,
  EditorBonePoint,
  EditorBonePose,
  EditorControls,
  EditorHotAddCheck,
  EditorLayer,
  EditorLayerAddSpec,
  EditorLayerKind,
  EditorLayerOutline,
  EditorLayerProps,
  EditorModelInfo,
  EditorOverlayMode,
  EditorOverlayStats,
  EditorScriptIssue,
  EditorUserPropertyDecl,
} from "../api/types";
import {
  normalizeFit,
  occlPaused,
  type Runtime,
  type SceneEditorExtensionFactory,
  type SceneEditorExtensionHandle,
} from "../shell";
import {
  applyLayerTransformPatch,
  type RuntimeLayer,
} from "./stage-types";
import {
  applyCameraZoom,
  cameraZoomOf,
  fitWindow,
  isPerspectiveScene,
} from "../../vendor/we-scene/render/math.js";
import { hitTest, mdl, rnd, scn } from "../vendor";

/** Object fields that hold raw SceneScript definitions in parse.js (`objectScripts` whitelist). */
export const OBJECT_SCRIPT_FIELDS = [
  "scale",
  "origin",
  "color",
  "alpha",
  "brightness",
  "angles",
  "visible",
  "maxwidth",
  "pointsize",
  "volume",
  "intensity",
  "exponent",
] as const;

/** Checks whether a raw scene.json object carries field-level scripts (`{ script: string }`). */
export function hasObjectFieldScript(obj: unknown): boolean {
  if (!obj || typeof obj !== "object") return false;
  const o = obj as Record<string, unknown>;
  for (const field of OBJECT_SCRIPT_FIELDS) {
    const v = o[field];
    if (v && typeof v === "object" && typeof (v as { script?: unknown }).script === "string" && (v as { script: string }).script) return true;
  }
  return false;
}

/** Pure feasibility check for hot-adding a raw `spec.obj` layer (shared with offline model tests). */
export function hotAddRejectForObject(obj: unknown, residentTexture: (image: string) => string | null): string | null {
  if (!obj || typeof obj !== "object") return "缺少 duplicateOf 或 obj";
  const o = obj as Record<string, unknown>;
  if (o.parent !== undefined && o.parent !== null) return "带父级的图层要等容器变换语义定案（M5），热增暂不支持";
  if (o.particle) return "粒子系统装配是异步的，热增暂不支持（走整场景重挂）";
  if (o.model) return "模型装配是异步的，热增暂不支持（走整场景重挂）";
  if (o.text !== undefined && o.text !== null) return "文字层装配要重建离屏画布与字体表，热增暂不支持（走整场景重挂）";
  if (o.image && !residentTexture(String(o.image))) return `贴图未驻留，热增拿不到 textureName（走整场景重挂）: ${o.image}`;
  if (o.objectScripts) return "带对象脚本的图层需要两阶段 init，热增暂不支持（走整场景重挂）";
  if (hasObjectFieldScript(o)) return "带对象脚本的图层需要两阶段 init，热增暂不支持（走整场景重挂）";
  return null;
}

export type SceneEditorContext = {
  rt: Runtime;
  canvas: HTMLCanvasElement;
  getDisposed: () => boolean;
  getScene: () => any;
  getSceneJsonRaw: () => Record<string, unknown> | undefined;
  getProject: () => unknown;
  getRenderer: () => any;
  getRenderInFlight: () => Promise<unknown> | null;
  renderLoop: (now: number, forced?: boolean) => void;
  currentTime: () => number;
  getClockScale: () => number;
  setClockScale: (scale: number) => void;
  rebaseClock: (t: number, now: number) => void;
  sceneTimeAt: (now: number, paused: number) => number;
  pausedTotal: (now: number) => number;
  setAnimSeekPending: (v: boolean) => void;
  setResetUpscalingHistory: (v: boolean) => void;
  applyLiveProps: (wire: Record<string, { value: unknown }>) => void;
  recomputeVisibility: () => void;
  applyBuiltinMatTint: (layer: any) => void;
  getBoneOverrides: (l: any) => any;
  puppetPrevFrames: Map<any, Map<number, number>>;
  particleSystems: any[];
  particleSystemsByLayer: Map<number, any[]>;
  particleDirty: any[];
  animRuns: any[];
  scriptIssues: Map<string, EditorScriptIssue>;
  getSkippedScripts: () => number;
  layerTeardownHooks: Array<(ids: Set<unknown>, effects: Set<unknown>) => void>;
  scriptSlotHost: ScriptSlotHost;
  slotHostNoCount: ScriptSlotHost;
  isScriptsOff: () => boolean;
  propSandboxes: any[];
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

/**
 * Factory installed by `@webwallgl/editor` (`editor/controls.ts`) to attach editor controls,
 * single-frame stepping/capture, GL overlay pass, incremental layer edits, and live script slots.
 */
export function createSceneEditorFactory(): SceneEditorExtensionFactory {
  return {
    install(rawCtx: Record<string, any>): SceneEditorExtensionHandle {
      const ctx = rawCtx as SceneEditorContext;
      const { rt, canvas: c } = ctx;
      const editorScriptSlots: EditorScriptSlot[] = [];

      let overlayMode: OverlayMode = "2d";
      let overlayTargetId: number | string | null = null;
      const overlayGizmo = true;
      let overlayPass: OverlayPass | null = null;
      let overlaySegCount = 0;
      let overlayDraws = 0;

      let forcedQueued = false;
      let captureReq: {
        w: number;
        h: number;
        armed: boolean;
        resolve: (canvas: HTMLCanvasElement) => void;
        reject: (e: Error) => void;
      } | null = null;
      const frameWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];

      const flushWaiters = () => {
        for (const w of frameWaiters.splice(0)) w.resolve();
      };

      const failWaiters = (err: Error) => {
        for (const w of frameWaiters.splice(0)) w.reject(err);
        if (captureReq) {
          const req = captureReq;
          captureReq = null;
          req.reject(err);
        }
      };

      const disposeOverlay = () => {
        if (overlayPass) {
          try {
            overlayPass.dispose();
          } catch {
            /* 上下文已丢 */
          }
          overlayPass = null;
        }
        overlaySegCount = 0;
      };

      const makeScriptSlot = (
        layer: any,
        target: string,
        build: (code: string) => any,
        activate: (sb: any, first: boolean) => void,
      ): EditorScriptSlot => {
        const slot = createScriptSlot({
          layer,
          target,
          build,
          activate,
          host: ctx.isScriptsOff() ? ctx.slotHostNoCount : ctx.scriptSlotHost,
        });
        editorScriptSlots.push(slot);
        return slot;
      };

      const nextFrame = () =>
        new Promise<void>((resolve, reject) => frameWaiters.push({ resolve, reject }));

      const renderOnce = (): Promise<void> => {
        if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
        const p = nextFrame();
        if ((rt.paused || occlPaused(rt)) && !forcedQueued) {
          forcedQueued = true;
          void (ctx.getRenderInFlight() ?? Promise.resolve())
            .catch(() => {})
            .then(() => {
              forcedQueued = false;
              if (!ctx.getDisposed()) ctx.renderLoop(performance.now(), true);
            });
        }
        return p;
      };

      const sceneLayers = () => (ctx.getScene()?.layers as RuntimeLayer[]) ?? [];
      const layerById = (id: number | string): any =>
        sceneLayers().find((l) => l && !l.destroyed && String(l.id) === String(id));

      const layerKindOf = (l: any): EditorLayerKind => {
        if (l.isText) return "text";
        if (l.particle) return "particle";
        if (l.isSound) return "sound";
        if (l.isLight) return "light";
        if (l.isContainer) return "container";
        if (l.puppet && l.modelSrc) return "model";
        return l.srcObject?.image || l.srcObject?.model ? "image" : "group";
      };

      const layerView = (l: any, index: number): EditorLayer => {
        const kind = layerKindOf(l);
        return {
          id: Number(l.id),
          name: String(l.name ?? ""),
          kind,
          ...(kind === "model" ? { modelForm: l.modelSrc.form } : {}),
          parentId: l.parentId ?? null,
          visible: l.visible !== false,
          index,
        };
      };

      const editorView = () => {
        const cssW = c.clientWidth || 1;
        const cssH = c.clientHeight || 1;
        const scene = ctx.getScene();
        const ortho = scene?.general?.orthogonalprojection || {};
        const projW = ortho.width || c.width;
        const projH = ortho.height || c.height;
        const peek = rt.coverAlign;
        const view = fitWindow(normalizeFit(rt.cfg.fit), projW, projH, cssW, cssH, peek.x, peek.y);
        applyCameraZoom(view, cameraZoomOf(scene));
        return { view, cssW, cssH, projH, perspective: !!isPerspectiveScene(scene) };
      };

      const screenMeshCache = new WeakMap<object, { mdl: unknown; key: Float64Array; val: any }>();
      const modelScreenMesh = (l: any) => {
        const renderer = ctx.getRenderer();
        const m = l?.puppet;
        if (!m || !l.modelSrc || l.destroyed || !renderer || typeof renderer.getModelMvp !== "function") return null;
        const mvp = renderer.getModelMvp(l);
        if (!mvp) return null;
        const ev = editorView();
        const skin = mdl.computeSkinMatrices(m, ctx.currentTime(), l.animationLayers, ctx.getBoneOverrides(l));
        const key = new Float64Array(3 + 16 + (skin ? skin.length : 0));
        key[0] = ev.cssW;
        key[1] = ev.cssH;
        key[2] = ev.perspective ? 1 : 0;
        key.set(mvp, 3);
        if (skin) key.set(skin, 19);
        const hit = screenMeshCache.get(l);
        if (hit && hit.mdl === m && hit.key.length === key.length && hit.key.every((v, i) => v === key[i])) return hit.val;
        const proj = hitTest.projectMeshesToScreen(mdl.skinnedMeshes(m, skin, ev.perspective), mvp, ev.cssW, ev.cssH);
        const o = hitTest.projectMeshesToScreen(
          [{ pos: new Float32Array(3), indices: [0, 0, 0], vertexCount: 1, indexCount: 3 }],
          mvp,
          ev.cssW,
          ev.cssH,
        )[0];
        const anchor: [number, number] | null = o.ok[0] ? [o.xy[0], o.xy[1]] : null;
        const val = { proj, hull: hitTest.screenMeshesHull(proj) as [number, number][] | null, anchor };
        screenMeshCache.set(l, { mdl: m, key, val });
        return val;
      };

      const centroidOf = (pts: [number, number][]): [number, number] => {
        let x = 0;
        let y = 0;
        for (const p of pts) {
          x += p[0];
          y += p[1];
        }
        return [x / pts.length, y / pts.length];
      };

      const vec3 = (v: unknown, d: number): [number, number, number] => {
        const a = Array.isArray(v) ? v : [];
        return [0, 1, 2].map((i) => (Number.isFinite(Number(a[i])) ? Number(a[i]) : d)) as [number, number, number];
      };

      const getLayerPropsImpl = (id: number): EditorLayerProps | null => {
        const l = layerById(id);
        if (!l) return null;
        const base = l.matTint && l.tintBase ? l.tintBase : l;
        return {
          origin: vec3(l.localOrigin ?? l.origin, 0),
          scale: vec3(l.localScale ?? l.scale, 1),
          angles: vec3(l.localAngles ?? l.angles, 0),
          visible: l.visibleSelf !== false,
          alpha: Number.isFinite(Number(base.alpha)) ? Number(base.alpha) : 1,
          color: vec3(base.color, 1),
          ...(l.isText ? { pointsize: l.textPointsize } : {}),
          brightness: Number.isFinite(Number(base.brightness)) ? Number(base.brightness) : 1,
        };
      };

      const setLayerPropsImpl = (id: number, patch: Partial<EditorLayerProps>): Promise<void> => {
        if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
        const l = layerById(id);
        if (!l) return Promise.reject(new Error(`setLayerProps: layer ${id} not found`));
        const p = patch ?? {};
        for (const run of ctx.animRuns) {
          if (run.layer === l && (p as Record<string, unknown>)[run.field] !== undefined) run.held = true;
        }
        if (p.origin || p.scale || p.angles) {
          applyLayerTransformPatch(
            sceneLayers(),
            l,
            { origin: p.origin, scale: p.scale, angles: p.angles },
            scn.recomposeWorld,
            ctx.particleSystemsByLayer,
            ctx.particleDirty,
          );
        }
        if (p.visible !== undefined) {
          l.visibleSelf = !!p.visible;
          ctx.recomputeVisibility();
          for (const layer of sceneLayers()) {
            if (!layer.particle) continue;
            for (const ps of ctx.particleSystemsByLayer.get(layer.id) ?? []) ps.setVisible(!!layer.visible);
          }
        }
        if (l.isText && p.pointsize !== undefined && Number.isFinite(p.pointsize) && p.pointsize > 0)
          l.textPointsize = Math.max(1, p.pointsize);
        if (p.alpha !== undefined || p.color || p.brightness !== undefined) {
          const tinted = l.matTint && l.tintBase;
          const base = tinted ? l.tintBase : l;
          if (p.alpha !== undefined && Number.isFinite(p.alpha)) base.alpha = p.alpha;
          if (p.color) {
            base.color = vec3(p.color, 1);
            if (l.isText && !tinted) l.textColor = base.color;
          }
          if (p.brightness !== undefined && Number.isFinite(p.brightness)) base.brightness = p.brightness;
          if (tinted) ctx.applyBuiltinMatTint(l);
        }
        return renderOnce();
      };

      const setAnimationLayersImpl = (id: number, raw: ReadonlyArray<Record<string, unknown>>): Promise<void> => {
        if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
        const l: any = layerById(id);
        if (!l) return Promise.reject(new Error(`setAnimationLayers: layer ${id} not found`));
        if (!l.puppet) return Promise.reject(new Error(`setAnimationLayers: layer ${id} is not a model layer`));
        const prev: any[] = Array.isArray(l.animationLayers) ? l.animationLayers : [];
        const next: any[] = scn.parseAnimationLayers(Array.isArray(raw) ? raw : []);
        next.forEach((al, i) => {
          const p = prev[i];
          if (!p || p.animation !== al.animation) return;
          al.playing = p.playing;
          al.paused = p.paused;
          al.clock = p.clock;
        });
        l.animationLayers = next;
        ctx.puppetPrevFrames.delete(l);
        return renderOnce();
      };

      const setEffectConstantsImpl = (
        id: number,
        effect: number,
        pass: number,
        values: Readonly<Record<string, unknown>>,
      ): Promise<void> => {
        if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
        const l: any = layerById(id);
        if (!l) return Promise.reject(new Error(`setEffectConstants: layer ${id} not found`));
        const all: any[] = Array.isArray(l.effects) ? l.effects : [];
        const entry = all.filter((e) => !e?.layerMaterial)[effect];
        if (!entry) return Promise.reject(new Error(`setEffectConstants: layer ${id} has no effect ${effect}`));
        const ps = Array.isArray(entry.passes) ? entry.passes : [];
        const target = ps[pass];
        if (!target) return Promise.reject(new Error(`setEffectConstants: effect ${effect} has no pass ${pass}`));
        const csv: Record<string, unknown> = (target.constantshadervalues ??= {});
        for (const [key, value] of Object.entries(values ?? {})) {
          const found = Object.keys(csv).find((k) => k.toLowerCase() === key.toLowerCase());
          if (found === undefined) continue;
          const cur = csv[found];
          if (cur && typeof cur === "object" && !Array.isArray(cur) && "value" in (cur as object)) {
            if ("user" in (cur as object) && !("script" in (cur as object)) && !("animation" in (cur as object))) {
              csv[found] = value;
            } else {
              if ("user" in (cur as object)) delete (cur as { user?: unknown }).user;
              (cur as { value: unknown }).value = value;
            }
          } else {
            csv[found] = value;
          }
        }
        return renderOnce();
      };

      const setParticleModelImpl = (path: string, model: Record<string, unknown>): Promise<void> => {
        if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
        const hit = ctx.particleSystems.filter((p) => (p as { particlePath?: string }).particlePath === path);
        if (!hit.length) return Promise.reject(new Error(`setParticleModel: no particle system for ${path}`));
        try {
          for (const p of hit) p.applyModel?.(model);
        } catch (e) {
          return Promise.reject(new Error(`setParticleModel: ${(e as Error)?.message ?? String(e)}`));
        }
        return renderOnce();
      };

      const seekImpl = (t: number, render = true): Promise<void> => {
        if (!Number.isFinite(t)) return Promise.reject(new Error(`seek: invalid time ${t}`));
        ctx.rebaseClock(t, performance.now());
        ctx.setResetUpscalingHistory(true);
        ctx.setAnimSeekPending(true);
        for (const run of ctx.animRuns) run.held = false;
        const pairs = rt.videoPairs ?? [];
        if (!pairs.length) return render ? renderOnce() : Promise.resolve();
        const ready = Promise.all(pairs.map((p) => p.seek(t)));
        return render ? ready.then(() => renderOnce()) : ready.then(() => undefined);
      };

      const captureFrameImpl = async (opts: {
        time?: number;
        width?: number;
        height?: number;
        keepSize?: boolean;
      }): Promise<HTMLCanvasElement> => {
        if (opts.time !== undefined) await seekImpl(opts.time, false);
        if (ctx.getDisposed()) throw new Error("scene disposed");
        const MAX = 8192;
        const baseW = c.width || 1;
        const baseH = c.height || 1;
        let w = opts.width && opts.width > 0 ? opts.width : 0;
        let h = opts.height && opts.height > 0 ? opts.height : 0;
        if (w && !h) h = (w * baseH) / baseW;
        else if (h && !w) w = (h * baseW) / baseH;
        else if (!w && !h) {
          w = baseW;
          h = baseH;
        }
        w = Math.max(1, Math.min(MAX, Math.round(w)));
        h = Math.max(1, Math.min(MAX, Math.round(h)));
        const resized = w !== baseW || h !== baseH;
        const shot = await new Promise<HTMLCanvasElement>((resolve, reject) => {
          if (captureReq) captureReq.reject(new Error("capture superseded"));
          captureReq = { w, h, armed: false, resolve, reject };
          renderOnce().catch(reject);
        });
        const restoreUpscaling = (rt.qualityEffective?.upscaling ?? "off") !== "off";
        if ((resized || restoreUpscaling) && rt.paused && !ctx.getDisposed() && !opts.keepSize) await renderOnce();
        return shot;
      };

      const allocLayerId = (): number => {
        let max = 0;
        for (const l of sceneLayers()) if (l && typeof l.id === "number" && l.id > max) max = l.id;
        return max + 1;
      };

      const residentTextureFor = (imagePath: string): string | null => {
        for (const l of sceneLayers()) {
          if (l && !l.destroyed && l.image === imagePath && l.textureName) return String(l.textureName);
        }
        return null;
      };

      const cloneLayerForHotAdd = (src: any): any => {
        const clone: any = {
          ...src,
          id: allocLayerId(),
          origin: Array.isArray(src.origin) ? src.origin.slice() : [0, 0, 0],
          scale: Array.isArray(src.scale) ? src.scale.slice() : [1, 1, 1],
          angles: Array.isArray(src.angles) ? src.angles.slice() : [0, 0, 0],
          size: Array.isArray(src.size) ? src.size.slice() : src.size,
          color: Array.isArray(src.color) ? src.color.slice() : src.color,
          childIds: null,
          hasChildren: false,
          destroyed: false,
          animations: {},
          animationList: [],
          objectScripts: null,
          runtimeCreated: true,
        };
        delete clone.textureAnimation;
        delete clone.videoTextureApi;
        delete clone.soundCtl;
        delete clone.videoCtl;
        if (Array.isArray(clone.effects)) {
          clone.effects = clone.effects.map((e: any) => ({
            ...e,
            passes: Array.isArray(e?.passes) ? e.passes.map((p: any) => ({ ...p })) : e?.passes,
          }));
        }
        return clone;
      };

      const hotAddReject = (spec: any): string | null => {
        if (!spec || typeof spec !== "object") return "spec 不是对象";
        if (spec.duplicateOf !== undefined && spec.duplicateOf !== null) {
          const src: any = layerById(spec.duplicateOf);
          if (!src) return `复制源不存在: ${spec.duplicateOf}`;
          if (src.isText) return "文字层带离屏画布与字体表，热增会漏装配（走整场景重挂）";
          if (src.particle) return "粒子系统装配是异步的，热增会漏装配（走整场景重挂）";
          if (src.puppet || src.modelSrc) return "模型装配是异步的，热增会漏装配（走整场景重挂）";
          if (src.parentId !== null && src.parentId !== undefined) return "带父级的图层要等容器变换语义定案（M5），热增暂不支持";
          if (src.objectScripts) return "带对象脚本的图层需要两阶段 init，热增暂不支持（走整场景重挂）";
          if (Array.isArray(src.effects) && src.effects.some((e: any) => e?.visibleScript)) {
            return "带效果开关脚本的图层需要重新求值，热增暂不支持（走整场景重挂）";
          }
          return null;
        }
        const obj: any = spec.obj;
        const objReason = hotAddRejectForObject(obj, residentTextureFor);
        if (objReason) return objReason;
        return null;
      };

      const teardownLayer = (ids: Set<unknown>, effects: Set<unknown>): void => {
        const deadSandboxes = new Set<any>();
        for (let i = editorScriptSlots.length - 1; i >= 0; i--) {
          const s = editorScriptSlots[i];
          if (ids.has(s.layer?.id)) {
            deadSandboxes.add(s.sandbox);
            s.current = null;
            editorScriptSlots.splice(i, 1);
          }
        }
        for (const arr of [
          ctx.objectScriptRuns,
          ctx.overrideScriptRuns,
          ctx.animLayerScriptRuns,
          ctx.animLayerFieldRuns,
          ctx.generalScriptRuns,
        ] as Array<Array<{ layer?: { id?: unknown } }>>) {
          for (let i = arr.length - 1; i >= 0; i--) if (ids.has(arr[i]?.layer?.id)) arr.splice(i, 1);
        }
        for (let i = ctx.effectVisibleRuns.length - 1; i >= 0; i--) {
          const evr = ctx.effectVisibleRuns[i] as { effect?: unknown } | undefined;
          if (effects.has(evr?.effect)) ctx.effectVisibleRuns.splice(i, 1);
        }
        for (const k of [...ctx.cursorHooks.keys()]) {
          if (ids.has((k as { id?: unknown } | undefined)?.id)) ctx.cursorHooks.delete(k);
        }
        for (const id of ids) {
          const list = ctx.particleSystemsByLayer.get(id as number);
          if (!list) continue;
          for (const ps of list) {
            try {
              ps?.setVisible?.(false);
            } catch {
              /* 已销毁的粒子系统 */
            }
          }
          ctx.particleSystemsByLayer.delete(id as number);
        }
        for (const k of [...ctx.scriptIssues.keys()]) {
          const lid = k.split("|")[0];
          if (ids.has(lid === "null" ? null : Number(lid))) ctx.scriptIssues.delete(k);
        }
        for (const hook of ctx.layerTeardownHooks) {
          try {
            hook(ids, effects);
          } catch {
            /* 单条清理失败不阻断删除 */
          }
        }
        if (deadSandboxes.size) {
          for (let i = ctx.propSandboxes.length - 1; i >= 0; i--) {
            if (deadSandboxes.has(ctx.propSandboxes[i])) ctx.propSandboxes.splice(i, 1);
          }
          for (let i = ctx.mediaHooks.length - 1; i >= 0; i--) {
            if (deadSandboxes.has(ctx.mediaHooks[i])) ctx.mediaHooks.splice(i, 1);
          }
          for (const sb of deadSandboxes) ctx.resizeHooks.delete(sb);
        }
        for (const k of [...ctx.animEventSinks.keys()]) {
          if (ids.has((k as { id?: unknown } | undefined)?.id)) ctx.animEventSinks.delete(k);
        }
      };

      const drawGlOverlay = (): void => {
        const renderer = ctx.getRenderer();
        const gl = renderer?.gl;
        if (!gl) {
          overlaySegCount = 0;
          return;
        }
        if (!overlayPass) overlayPass = createOverlayPass(gl);
        if (!overlayPass.ok) {
          overlaySegCount = 0;
          return;
        }
        const id = overlayTargetId;
        const outline = id === null || id === undefined ? null : controls.getLayerOutline(id as number) ?? null;
        const seg = buildOverlaySegments(outline, { gizmo: overlayGizmo });
        overlaySegCount = segmentCount(seg);
        if (!overlaySegCount) return;
        overlayDraws++;
        overlayPass.draw(seg, { width: c.clientWidth || c.width, height: c.clientHeight || c.height });
      };

      const controls: EditorControls = {
        get time() {
          return ctx.currentTime();
        },
        get timeScale() {
          return ctx.getClockScale();
        },
        seek: seekImpl,
        setTimeScale(scale: number) {
          const now = performance.now();
          ctx.rebaseClock(ctx.sceneTimeAt(now, ctx.pausedTotal(now)), now);
          const next = Number.isFinite(scale) && scale > 0 ? scale : 0;
          ctx.setClockScale(next);
          for (const p of rt.videoPairs ?? []) p.setRate(next);
        },
        async step(frames = 1, fps = 60) {
          const n = Math.max(1, Math.floor(frames));
          const dt = 1 / (fps > 0 ? fps : 60);
          if (!rt.paused) return seekImpl(ctx.currentTime() + n * dt);
          for (let i = 0; i < n; i++) await seekImpl(ctx.currentTime() + dt);
        },
        captureFrame: (opts = {}) => captureFrameImpl(opts),
        async capture(opts = {}) {
          const shot = await captureFrameImpl({ time: opts.time, width: opts.width, height: opts.height });
          return await new Promise<Blob>((resolve, reject) =>
            shot.toBlob(
              (b) => (b ? resolve(b) : reject(new Error("capture: toBlob failed"))),
              opts.type || "image/png",
              opts.quality,
            ),
          );
        },
        hitTestAt(x: number, y: number, opts = {}) {
          if (ctx.getDisposed()) return [];
          const renderer = ctx.getRenderer();
          const ev = editorView();
          const wx = ev.view.offX + (x / ev.cssW) * ev.view.viewW;
          const wy = ev.view.offY + (y / ev.cssH) * ev.view.viewH;
          const projH = ev.projH;
          const layers = sceneLayers();
          const hits: any[] = hitTest.hitTestLayersAll(layers, wx, wy, projH, {
            parallaxCtx: renderer?.getParallaxOffset ? renderer.getParallaxOffset() : null,
            alignTable: rnd.ALIGN,
            perspEye: renderer?.getPerspectiveEye ? renderer.getPerspectiveEye() : null,
            meshHit: (l: any) => {
              const g = modelScreenMesh(l);
              return g ? hitTest.screenMeshesContain(g.proj, x, y, g.hull) : undefined;
            },
            filter: opts.includeHidden
              ? undefined
              : (l: any) => l.visible !== false && !(typeof l.alpha === "number" && l.alpha <= 0),
          });
          const indexOf = new Map<any, number>();
          layers.forEach((l, i) => indexOf.set(l, i));
          return hits.map((l) => layerView(l, indexOf.get(l) ?? -1));
        },
        getLayers() {
          if (ctx.getDisposed()) return [];
          const out: EditorLayer[] = [];
          sceneLayers().forEach((l, i) => {
            if (l && !l.destroyed) out.push(layerView(l, i));
          });
          return out;
        },
        getLayerProps: getLayerPropsImpl,
        getModelInfo(id: number): EditorModelInfo | null {
          if (ctx.getDisposed()) return null;
          const l: any = layerById(id);
          const m = l?.puppet;
          const src = l?.modelSrc;
          if (!m || !src) return null;
          const meshes = m.meshes && m.meshes.length ? m.meshes : [m];
          return {
            form: src.form,
            mdlPath: String(src.mdlPath),
            modelJsonPath: src.jsonPath ?? null,
            version: String(m.magic ?? ""),
            vertexCount: Number(m.vertexCount) || 0,
            bones: (m.bones || []).map((b: any) => ({ name: String(b.name ?? ""), parent: b.parent })),
            animations: (m.animations || []).map((a: any) => ({
              id: a.id,
              name: String(a.name ?? ""),
              mode: String(a.mode ?? ""),
              fps: a.fps,
              frameCount: a.frameCount,
              frames: Math.max(0, ...(a.tracks || []).map((t: any) => Number(t?.frameCount) || 0)),
              duration: a.fps > 0 ? a.frameCount / a.fps : 0,
              events: (a.events || []).map((e: any) => ({ frame: e.frame, name: String(e.name ?? "") })),
            })),
            attachments: (m.attachments || []).map((at: any) => {
              const bm = mdl.attachmentBind(m, at.name);
              return {
                name: String(at.name ?? ""),
                bone: at.bone,
                bindOrigin: (bm ? [bm[12], bm[13], bm[14]] : [0, 0, 0]) as [number, number, number],
              };
            }),
            meshes: meshes.map((me: any, i: number) => ({
              materialPath: me.materialPath ?? null,
              vertexCount: Number(me.vertexCount) || 0,
              texture: src.textures[i] ?? null,
            })),
          };
        },
        setLayerProps: setLayerPropsImpl,
        setAnimationLayers: setAnimationLayersImpl,
        setEffectConstants: setEffectConstantsImpl,
        setParticleModel: setParticleModelImpl,
        getAttachmentPoints(id: number): EditorAttachmentPoint[] | null {
          if (ctx.getDisposed()) return null;
          const renderer = ctx.getRenderer();
          const l: any = layerById(id);
          const m = l?.puppet;
          if (!m || !l.modelSrc) return null;
          mdl.computeSkinMatrices(m, ctx.currentTime(), l.animationLayers, ctx.getBoneOverrides(l));
          const ev = editorView();
          const anchor = ev.perspective
            ? null
            : hitTest.layerQuadWorld(l, ev.projH, rnd.ALIGN, renderer?.getParallaxOffset ? renderer.getParallaxOffset() : null).anchor;
          return (m.attachments || []).flatMap((at: any) => {
            const name = String(at.name ?? "");
            const off = mdl.attachmentEffectiveOffset(l, name);
            if (!off) return [];
            let screen: [number, number] | null = null;
            if (anchor) {
              const d = mdl.parentMeshToWorldDelta(l, off[0], off[1]);
              screen = [
                ((anchor[0] + d[0] - ev.view.offX) / ev.view.viewW) * ev.cssW,
                ((anchor[1] - d[1] - ev.view.offY) / ev.view.viewH) * ev.cssH,
              ];
            }
            return [{ name, offset: [off[0], off[1]] as [number, number], screen }];
          });
        },
        setBonePose(id: number, bone: number, pose: EditorBonePose | null): Promise<void> {
          if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
          const l: any = layerById(id);
          const m = l?.puppet;
          if (!m || !l.modelSrc) return Promise.reject(new Error(`setBonePose: layer ${id} is not a model layer`));
          if (!(Number.isInteger(bone) && bone >= 0 && bone < m.bones.length)) {
            return Promise.reject(new Error(`setBonePose: bone ${bone} out of range`));
          }
          if (!m._editPose) m._editPose = new Map();
          if (!pose) m._editPose.delete(bone);
          else {
            const t = pose.t ?? [0, 0, 0];
            const r = pose.r ?? [0, 0, 0];
            const s = pose.s ?? [1, 1, 1];
            m._editPose.set(bone, Float32Array.of(t[0], t[1], t[2], r[0], r[1], r[2], s[0], s[1], s[2]));
          }
          return renderOnce();
        },
        getBonePoints(id: number): EditorBonePoint[] | null {
          if (ctx.getDisposed()) return null;
          const renderer = ctx.getRenderer();
          const l: any = layerById(id);
          const m = l?.puppet;
          if (!m || !l.modelSrc || !m.bones?.length || !renderer || typeof renderer.getModelMvp !== "function") return null;
          const mvp = renderer.getModelMvp(l);
          if (!mvp) return null;
          const ev = editorView();
          mdl.computeSkinMatrices(m, ctx.currentTime(), l.animationLayers, ctx.getBoneOverrides(l));
          const n = m.bones.length;
          const pos = new Float32Array(n * 3);
          for (let i = 0; i < n; i++) {
            const w = m._world?.[i];
            if (!w) continue;
            pos[i * 3] = w[12];
            pos[i * 3 + 1] = w[13];
            pos[i * 3 + 2] = ev.perspective ? w[14] : 0;
          }
          const p = hitTest.projectMeshesToScreen([{ pos, indices: [], vertexCount: n, indexCount: 0 }], mvp, ev.cssW, ev.cssH)[0];
          return m.bones.map((b: any, i: number) => ({
            name: String(b.name ?? ""),
            parent: Number.isInteger(b.parent) ? b.parent : -1,
            screen: p.ok[i] ? ([p.xy[i * 2], p.xy[i * 2 + 1]] as [number, number]) : null,
          }));
        },
        getLayerOutline(id: number): EditorLayerOutline | null {
          if (ctx.getDisposed()) return null;
          const renderer = ctx.getRenderer();
          const l = layerById(id);
          if (!l) return null;
          const ev = editorView();
          const g = modelScreenMesh(l);
          const hull = g?.hull && g.hull.length >= 3 ? (g.hull as [number, number][]) : null;
          if (ev.perspective) {
            if (!hull || !g) return null;
            return { anchor: g.anchor ?? centroidOf(hull), corners: null, hull };
          }
          const q = hitTest.layerQuadWorld(
            l,
            ev.projH,
            rnd.ALIGN,
            renderer?.getParallaxOffset ? renderer.getParallaxOffset() : null,
          );
          const toCss = (p: [number, number]): [number, number] => [
            ((p[0] - ev.view.offX) / ev.view.viewW) * ev.cssW,
            ((p[1] - ev.view.offY) / ev.view.viewH) * ev.cssH,
          ];
          const out: EditorLayerOutline = { anchor: toCss(q.anchor), corners: q.corners ? q.corners.map(toCss) : null };
          if (hull) out.hull = hull;
          return out;
        },
        screenDeltaToLocal(id: number, dx: number, dy: number) {
          if (ctx.getDisposed()) return null;
          const l = layerById(id);
          const ev = editorView();
          if (!l || ev.perspective) return null;
          const wx = (dx / ev.cssW) * ev.view.viewW;
          const wy = -(dy / ev.cssH) * ev.view.viewH;
          const parent = l.parentId !== null && l.parentId !== undefined ? layerById(l.parentId) : null;
          if (!parent || !Array.isArray(l.localOrigin)) return [wx, wy];
          const a = parent.angles?.[2] || 0;
          const cs = Math.cos(-a);
          const sn = Math.sin(-a);
          const rx = wx * cs - wy * sn;
          const ry = wx * sn + wy * cs;
          const sx = parent.scale?.[0] || 1;
          const sy = parent.scale?.[1] || 1;
          return [rx / sx, ry / sy];
        },
        getScriptIssues() {
          return [...ctx.scriptIssues.values()].map((x) => ({ ...x }));
        },
        getSkippedScripts() {
          return ctx.getSkippedScripts();
        },
        declareUserProperties(decls: Record<string, EditorUserPropertyDecl>) {
          if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
          ctx.applyLiveProps(decls as unknown as Record<string, { value: unknown }>);
          return renderOnce();
        },
        setOverlayMode(mode: EditorOverlayMode): Promise<EditorOverlayMode> {
          if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
          overlayMode = normalizeOverlayMode(mode, overlayMode);
          if (overlayMode !== "gl" && overlayPass) {
            try {
              overlayPass.dispose();
            } catch {
              /* 上下文已丢 */
            }
            overlayPass = null;
            overlaySegCount = 0;
          }
          return renderOnce().then(() => overlayMode);
        },
        getOverlayMode(): EditorOverlayMode {
          return overlayMode;
        },
        setOverlayTarget(id: number | string | null): Promise<void> {
          if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
          overlayTargetId = id === null || id === undefined ? null : id;
          if (overlayTargetId === null) overlaySegCount = 0;
          return renderOnce();
        },
        getOverlayStats(): EditorOverlayStats {
          return {
            mode: overlayMode,
            target: overlayTargetId,
            segments: overlaySegCount,
            draws: overlayDraws,
            glOk: overlayPass ? overlayPass.ok : false,
            reason: overlayPass ? overlayPass.reason : "",
          };
        },
        canHotAddLayer(spec: EditorLayerAddSpec): EditorHotAddCheck {
          const reason = hotAddReject(spec);
          return { ok: reason === null, reason: reason === null ? "" : reason };
        },
        addLayer(spec: EditorLayerAddSpec): Promise<EditorLayer> {
          if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
          const reason = hotAddReject(spec);
          if (reason) return Promise.reject(new Error(reason));
          let layer: any;
          try {
            if (spec.duplicateOf !== undefined && spec.duplicateOf !== null) {
              const src: any = layerById(spec.duplicateOf);
              if (!src) return Promise.reject(new Error(`复制源不存在: ${spec.duplicateOf}`));
              layer = cloneLayerForHotAdd(src);
            } else {
              const parsed = scn.parseScene(
                { ...((ctx.getSceneJsonRaw() ?? {}) as Record<string, unknown>), objects: [spec.obj] },
                ctx.getProject(),
              ) as { layers?: RuntimeLayer[] } | null;
              layer = parsed && Array.isArray(parsed.layers) ? parsed.layers[0] : null;
              if (!layer) return Promise.reject(new Error("parseScene 未产出图层"));
              layer.id = allocLayerId();
              layer.destroyed = false;
              layer.runtimeCreated = true;
              if (layer.image) {
                const tn = residentTextureFor(String(layer.image));
                if (!tn) return Promise.reject(new Error(`贴图未驻留，热增拿不到 textureName（走整场景重挂）: ${layer.image}`));
                layer.textureName = tn;
              }
            }
          } catch (e) {
            return Promise.reject(e instanceof Error ? e : new Error(String(e)));
          }
          const layers = sceneLayers();
          insertLayerAt(layers, layer, spec.toIndex === undefined ? layers.length : spec.toIndex);
          scn.recomputeLayerVisibility(layers);
          scn.recomposeWorld(layers, new Set<unknown>([layer.id]));
          const index = layerIndexOf(layers, layer.id);
          return renderOnce().then(() => layerView(layer, index));
        },
        removeLayer(id: number | string): Promise<void> {
          if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
          const l: any = layerById(id);
          if (!l) return Promise.reject(new Error(`图层不存在: ${id}`));
          const layers = sceneLayers();
          const ids = new Set<unknown>(collectSubtreeIds(layers, l.id));
          const effects = new Set<unknown>();
          for (const x of layers) {
            if (!x || !ids.has(x.id) || !Array.isArray(x.effects)) continue;
            for (const e of x.effects) effects.add(e);
          }
          for (const sid of ids) {
            const r = detachLayer(layers, sid);
            if (!r) continue;
            r.layer.destroyed = true;
            r.layer.visibleSelf = false;
          }
          teardownLayer(ids, effects);
          scn.recomputeLayerVisibility(layers);
          return renderOnce();
        },
        reorderLayer(id: number | string, toIndex: number): Promise<void> {
          if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
          const layers = sceneLayers();
          if (layerIndexOf(layers, id) < 0) return Promise.reject(new Error(`图层不存在: ${id}`));
          if (!Number.isFinite(toIndex)) return Promise.reject(new Error(`下标非法: ${id} → ${toIndex}`));
          if (moveLayerToIndex(layers, id, toIndex) === null) return Promise.resolve();
          return renderOnce();
        },
        setLayerScript(id: number | string, target: string, code: string): Promise<void> {
          if (ctx.getDisposed()) return Promise.reject(new Error("scene disposed"));
          const l: any = layerById(id);
          if (!l) return Promise.reject(new Error(`图层不存在: ${id}`));
          const slot = editorScriptSlots.find((s) => s.layer === l && s.target === target);
          if (!slot) return Promise.reject(new Error(`挂点不存在或不可热替换: ${target}`));
          const text = typeof code === "string" ? code : "";
          if (!text.trim()) {
            slot.current = null;
            slot.code = "";
            const prefix = `${l.id}|${target}|`;
            for (const k of [...ctx.scriptIssues.keys()]) if (k.startsWith(prefix)) ctx.scriptIssues.delete(k);
            return renderOnce();
          }
          if (!slot.swap(text)) {
            return Promise.reject(new Error(`脚本编译失败，旧沙箱保持不变: ${target}`));
          }
          return renderOnce();
        },
      };

      return {
        controls,
        makeScriptSlot,
        teardownLayer,
        hasCaptureReq: () => captureReq !== null,
        prepareCaptureSize(canvas: HTMLCanvasElement) {
          if (!captureReq) return false;
          if (canvas.width !== captureReq.w) canvas.width = captureReq.w;
          if (canvas.height !== captureReq.h) canvas.height = captureReq.h;
          captureReq.armed = true;
          return true;
        },
        onFrameRendered(canvas: HTMLCanvasElement) {
          if (captureReq?.armed) {
            const req = captureReq;
            captureReq = null;
            try {
              const out = document.createElement("canvas");
              out.width = canvas.width;
              out.height = canvas.height;
              const ctx2d = out.getContext("2d");
              if (!ctx2d) throw new Error("capture: 2d context unavailable");
              ctx2d.drawImage(canvas, 0, 0);
              req.resolve(out);
            } catch (e) {
              req.reject(e instanceof Error ? e : new Error(String(e)));
            }
          }
          if (overlayMode === "gl" && overlayTargetId !== null && overlayTargetId !== undefined) {
            drawGlOverlay();
          }
        },
        renderOnce,
        flushWaiters,
        failWaiters,
        dispose() {
          disposeOverlay();
          failWaiters(new Error("scene disposed"));
        },
      };
    },
  };
}
