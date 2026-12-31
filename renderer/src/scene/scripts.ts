// Stage 6: Keyframe animation controllers, SceneScript evaluation & two-phase init,
// debug globals ownership, cursor dispatch, animation event dispatch, clock, and live property updates.
import { mergeBgmBands } from "../bgm-analyser";
import { classifyDiag } from "../diag-level";
import { ownSceneDebugGlobals, readText, reportDiag } from "../shell";
import { anim, audioMod, cursorDispatch, hitTest, mdl, mediaButtons, pkg, rnd, scn, wtext } from "../vendor";
import { mergeUserPropertyValues, resolveUserProps, boundUserName } from "../../vendor/we-scene/scene/user-props.js";
import type { AssetsStage } from "./assets";
import { BGM_SPECTRUM_GAIN, type AudioMediaStage } from "./audio";
import type { ParticlesStage } from "./particles";
import type { PuppetsAndTextStage } from "./puppets";
import { applyLayerTransformPatch, scalarFieldSlot, upsertRun } from "./stage-types";
import { attachBuiltinMatTint, applyBuiltinMatTint, materialIgnoresLayerColor, type TexturesStage } from "./textures";

const foldVisibleRet = wtext.foldVisibleReturn as (ret: unknown) => boolean | undefined;

export type ScriptsStage = {
  applyLiveProps: (wire: Record<string, { value: unknown }>) => void;
  pausedTotal: (now: number) => number;
  getPauseAccum: () => number;
  hasPauseStarted: () => boolean;
  markPauseStarted: (now: number) => void;
  finishPause: (now: number) => void;
  sceneTimeAt: (now: number, paused: number) => number;
  rebaseClock: (t: number, now: number) => void;
  currentTime: () => number;
  stepFrameState: (now: number, t: number) => void;
  afterFrameRendered: (t: number) => void;
  markAnimSeekPending: () => void;
};

/**
 * Mount Stage 6: build animation controllers, evaluate object/effect/general scripts across two-phase
 * initialization (whenReady/flush barrier), register scene debug globals, and expose per-frame step & hot props.
 */
export async function mountScriptsStage(
  assets: AssetsStage,
  audio: AudioMediaStage,
  texStage: TexturesStage,
  partStage: ParticlesStage,
  pupStage: PuppetsAndTextStage,
): Promise<ScriptsStage | null> {
  const {
    rt,
    cfg,
    canvas: c,
    bridge,
    hooksOn,
    parsedPkg,
    sceneDir,
    readAsset,
    scene,
    materialDocs,
    readMaterialDoc,
    liveUserProps,
    recomputeVisibility,
    setVisibilityDeferred,
    consumeVisibilityPending,
    markVisibilityDirty,
    propSandboxes,
    noteScriptIssue,
    sceneStorage,
    scriptHost,
    evalObjectScript,
    makeScriptSlot,
    renderer,
    lateHooks,
  } = assets;
  const {
    textures,
    loadTex,
    uploadThumbnailBitmap,
    propTexSlots,
    refreshPropTexture,
  } = texStage;
  const {
    pointerSrc,
    inputView,
    engineTimers,
    timerOpts,
    particleSystemsByLayer,
    particleDirty,
    particleClock,
    buildParticleSystem,
  } = partStage;
  const {
    audioSim,
    hostAudio,
    audioDriverRef,
    activeAudioSnapshot,
    setFrameAudioSnapshot,
    audioViews,
    animEventSinks,
    constAnimEventQueue,
    registerAnimEventSink,
    shortcuts,
    registerResizeHook,
    registerMediaHook,
    flushMediaReplay,
    mediaControl,
    pumpAudioAndMedia,
    bgm,
  } = audio;
  const {
    mdlItems,
    puppetPrevFrames,
    getBoneOverrides,
    attachFollows,
    transformDirty,
    refreshRuntimeCamera,
    textWidgets,
    textShared,
    deferredTextInits,
  } = pupStage;
  const tintEnabled = () => !(hooksOn() && (globalThis as { __noBuiltinMatTint?: boolean }).__noBuiltinMatTint);

  const deferredAnimLayerInits: Array<() => void> = [];
  const deferredObjectInits: Array<() => void> = [];

  const seedCameraTransforms = () => {
    const ct = scene.cameraTransforms;
    const rc = scene.runtimeCamera;
    if (!ct || !rc || !Array.isArray(rc.eye)) return;
    ct.eye = [rc.eye[0], rc.eye[1], rc.eye[2]];
    if (Array.isArray(rc.center) && rc.center.length >= 3) {
      ct.center = [rc.center[0], rc.center[1], rc.center[2]];
    } else {
      const a = rc.angles || [0, 0, 0];
      const yaw = Number(a[1]) || 0;
      const pitch = Number(a[0]) || 0;
      ct.center = [
        rc.eye[0] - Math.sin(yaw) * Math.cos(pitch),
        rc.eye[1] + pitch,
        rc.eye[2] - Math.cos(yaw) * Math.cos(pitch),
      ];
    }
  };

  const objectScriptRuns: Array<{ layer: any; field: string; slot: string; kind: "vec3" | "scalar" | "bool"; sandbox: any; last?: unknown }> = [];
  const scriptedTransformDirty = new Set<unknown>();
  const animRuns: Array<{ layer: any; field: string; slot: string; ctrl: any; held?: boolean }> = [];
  const overrideAnimRuns: Array<{ layer: any; key: string; ctrl: any }> = [];
  const overrideScriptRuns: Array<{ layer: any; key: string; sandbox: any }> = [];
  const animLayerScriptRuns: Array<{ layer: any; index: number; sandbox: any }> = [];
  const animLayerFieldRuns: Array<{ layer: any; index: number; field: "blend" | "rate"; sandbox: any }> = [];
  const animLayerBlendAnims: Array<{ layer: any; index: number; field: "blend"; ctrl: any }> = [];
  const generalAnimRuns: Array<{ field: string; ctrl: any; write: (v: unknown) => void }> = [];
  const sceneNamedAnims: Record<string, any> = {};
  const effectVisibleRuns: Array<{ effect: any; sandbox: any; last?: unknown }> = [];
  const generalScriptRuns: Array<{ field: string; sandbox: any; write: (v: unknown) => void }> = [];
  const cursorHooks = new Map<any, any[]>();

  lateHooks.animRuns = animRuns;
  lateHooks.cursorHooks = cursorHooks;
  lateHooks.objectScriptRuns = objectScriptRuns;
  lateHooks.overrideScriptRuns = overrideScriptRuns;
  lateHooks.animLayerScriptRuns = animLayerScriptRuns;
  lateHooks.animLayerFieldRuns = animLayerFieldRuns;
  lateHooks.generalScriptRuns = generalScriptRuns;
  lateHooks.effectVisibleRuns = effectVisibleRuns;

  const addCursorHook = (layer: any, sandbox: any) => {
    if (!sandbox || typeof sandbox.callCursor !== "function") return;
    if (!sandbox.hasCursorHook) return;
    const list = cursorHooks.get(layer);
    if (list) upsertRun(list, (s: any) => s === sandbox, sandbox);
    else cursorHooks.set(layer, [sandbox]);
  };

  for (const it of textWidgets) {
    if (it.sandbox) addCursorHook(it.layer, it.sandbox);
  }

  const writeGeneralField = (field: string, v: unknown) => {
    const g = scene.general || {};
    if (field === "zoom" && typeof v === "number" && Number.isFinite(v) && v > 0) {
      if (scene.cameraTransforms) scene.cameraTransforms.zoom = v;
      if (g.zoom && typeof g.zoom === "object") (g.zoom as { value?: unknown }).value = v;
      else g.zoom = v;
      return;
    }
    if (g[field] && typeof g[field] === "object" && "value" in (g[field] as object)) (g[field] as { value?: unknown }).value = v;
    else g[field] = v;
  };

  {
    const ortho = scene.general?.orthogonalprojection;
    const objProjW = ortho?.width || c.width;
    const objProjH = ortho?.height || c.height;
    const objUserProps = liveUserProps;
    let nextLayerId = 1 + Math.max(0, ...scene.layers.map((l) => Number(l.id) || 0));

    const sceneApi = {
      recomputeVisibility,
      markVisibilityDirty,
      markTransformDirty: (layer: any) => {
        if (layer && layer.id !== undefined && layer.id !== null) {
          scriptedTransformDirty.add(layer.id);
        }
      },
      getSceneLayer: (name: string) =>
        scene.layers.find((l) => l.name === name && !l.destroyed) || null,
      getSceneLayerById: (id: unknown) =>
        scene.layers.find((l) => l.id === id && !l.destroyed) || null,
      enumerateSceneLayers: () => scene.layers.filter((l) => !l.destroyed),
      getParticleSystems: (target: { id?: number }) =>
        (target && target.id !== undefined && particleSystemsByLayer.get(target.id)) || [],
      emitParticles: (target: { id?: number }, count: number) => {
        const list = target && target.id !== undefined ? particleSystemsByLayer.get(target.id) : null;
        if (!list) return 0;
        let made = 0;
        for (const ps of list) made += ps.emitBurst(count) | 0;
        return made;
      },
      getSceneAnimation: (name: string) => {
        if (name == null || name === "") return null;
        if (sceneNamedAnims[name]) return sceneNamedAnims[name];
        for (const l of scene.layers) {
          if (l.animations && l.animations[name]) return l.animations[name];
        }
        return null;
      },
      cameraTransforms: scene.cameraTransforms,
      getConstantAnimation: (def: unknown) => {
        const r = renderer as { getConstantAnimation?: (d: unknown) => unknown };
        return typeof r.getConstantAnimation === "function" ? r.getConstantAnimation(def) : null;
      },
      getInitialLayerConfig: (arg: { name?: unknown } | string) => {
        const name = arg && typeof arg === "object" ? String(arg.name ?? "") : String(arg || "");
        return scene.layers.find((l) => l.name === name) || null;
      },
      createSceneLayer: (layerCfg: unknown) => {
        let src: Record<string, unknown> | null = layerCfg && typeof layerCfg === "object" ? (layerCfg as Record<string, unknown>) : null;
        let assetToMount: { path: string; kind: "model" | "particle" } | null = null;
        if (typeof layerCfg === "string") {
          const imagePath = layerCfg;
          src =
            scene.layers.find(
              (l) => l && !l.destroyed && l.image === imagePath && l.textureName,
            ) ||
            scene.layers.find((l) => l && !l.destroyed && l.image === imagePath) ||
            null;
          if (!src) {
            const assetExists = (p: string): boolean => (sceneDir ? true : !!pkg.getEntry(parsedPkg, p));
            if (/^models\//.test(imagePath) && assetExists(imagePath)) {
              assetToMount = { path: imagePath, kind: "model" };
              src = {
                image: imagePath,
                origin: [0, 0, 0],
                scale: [1, 1, 1],
                angles: [0, 0, 0],
                size: [0, 0],
                color: [1, 1, 1],
                visible: true,
                alpha: 1,
                brightness: 1,
              };
            } else if (/^particles\//.test(imagePath) && assetExists(imagePath)) {
              assetToMount = { path: imagePath, kind: "particle" };
              src = {
                particle: imagePath,
                origin: [0, 0, 0],
                scale: [1, 1, 1],
                angles: [0, 0, 0],
                size: [0, 0],
                color: [1, 1, 1],
                visible: true,
                alpha: 1,
                brightness: 1,
              };
            } else {
              reportDiag(rt, cfg, `createLayer('${imagePath}') 找不到已加载的同模型层`, "warn");
              return null;
            }
          }
        }
        if (!src) src = {};
        const clone: any = {
          ...src,
          id: nextLayerId++,
          origin: Array.isArray(src.origin) ? src.origin.slice() : [0, 0, 0],
          scale: Array.isArray(src.scale) ? src.scale.slice() : [1, 1, 1],
          angles: Array.isArray(src.angles) ? src.angles.slice() : [0, 0, 0],
          size: Array.isArray(src.size) ? src.size.slice() : [0, 0],
          color: Array.isArray(src.color) ? src.color.slice() : [1, 1, 1],
          childIds: null,
          hasChildren: false,
          destroyed: false,
          animations: {},
          animationList: [],
          objectScripts: null,
        };
        delete clone.textureAnimation;
        delete clone.videoTextureApi;
        delete clone.soundCtl;
        delete clone.videoCtl;
        if (Array.isArray(src.effects)) {
          clone.effects = src.effects.map((e: any) => ({
            ...e,
            passes: Array.isArray(e.passes) ? e.passes.map((p: any) => ({ ...p })) : e.passes,
          }));
        }
        scene.layers.push(clone);
        clone.runtimeCreated = true;
        if (assetToMount && assetToMount.kind === "model") {
          const imagePath = assetToMount.path;
          void (async () => {
            try {
              const modelBytes = await readAsset(imagePath);
              if (!modelBytes) {
                reportDiag(rt, cfg, `createLayer('${imagePath}') 的模型不存在，已撤销该层`, "warn");
                clone.destroyed = true;
                const at = scene.layers.indexOf(clone);
                if (at >= 0) scene.layers.splice(at, 1);
                return;
              }
              const model = JSON.parse(readText(modelBytes));
              const mat = scn.resolveMaterial(model, scn.skinIndexOf(clone.srcObject));
              const matEntry = mat ? await readAsset(mat.materialPath) : null;
              const material = matEntry ? readMaterialDoc(matEntry) : null;
              const pass = material?.passes?.[0];
              if (material) {
                clone.ignoreLayerColor = materialIgnoresLayerColor(material);
                attachBuiltinMatTint(clone, material, tintEnabled());
              }
              if (pass?.combos) {
                for (const k of Object.keys(pass.combos)) {
                  if (k.toLowerCase() === "spritesheet" && Number(pass.combos[k]) === 1) {
                    clone.spriteSheet = true;
                    break;
                  }
                }
              }
              const tn = pass?.textures?.[0];
              if (typeof tn === "string" && tn && !tn.startsWith("util/") && !tn.startsWith("_rt_")) {
                if (clone.spriteSheet) texStage.markSpriteTex(tn);
                void loadTex(tn).then((entry) => {
                  if (!entry) return;
                  clone.textureName = tn;
                  if (clone.size[0] === 0 || clone.size[1] === 0) {
                    const gf = entry.geomFrame;
                    const fl = entry.frames && Array.isArray(entry.frames) ? entry.frames[0] : null;
                    clone.size = [
                      (gf && gf.width) || (fl && fl.width) || entry.declaredWidth || entry.width,
                      (gf && gf.height) || (fl && fl.height) || entry.declaredHeight || entry.height,
                    ];
                  }
                });
              }
            } catch (e) {
              reportDiag(rt, cfg, `createLayer('${imagePath}') 资产实例化失败: ${String((e as Error).message || e).slice(0, 120)}`, "warn");
            }
          })();
        } else if (assetToMount && assetToMount.kind === "particle") {
          const ppath = assetToMount.path;
          void buildParticleSystem(ppath, clone, null, 0).then((ps) => {
            if (!ps) reportDiag(rt, cfg, `createLayer('${ppath}') 粒子系统装配失败`, "warn");
          });
        }
        return clone;
      },
      mediaControl,
      windowTitle: audio.getWindowTitleSnapshot(),
      openUserShortcut: shortcuts.openUserShortcut,
      isScreensaver: false,
    };

    (renderer as { setConstantScriptRuntime?: (...a: unknown[]) => void }).setConstantScriptRuntime?.(evalObjectScript, {
      userProperties: objUserProps,
      audioViews,
      shared: textShared,
      storage: sceneStorage,
      inputView,
      timers: engineTimers,
      animEventQueue: constAnimEventQueue,
      ...sceneApi,
      onSandbox: (sb: any, info: any) => {
        if (sb && sb.hasMediaHook) registerMediaHook(sb);
        registerResizeHook(sb);
        if (sb && sb.hasAnimEventHook) registerAnimEventSink(info && info.layer, { sandbox: sb, kind: "const" });
      },
    });

    const LOCAL_SLOT: Record<string, string> = {
      origin: "localOrigin",
      scale: "localScale",
      angles: "localAngles",
    };
    const fieldSlot = (layer: any, field: string): string => {
      if (field === "pointsize") return "textPointsize";
      const slot = LOCAL_SLOT[field];
      return slot && layer && Array.isArray(layer[slot]) ? slot : field;
    };

    for (const layer of scene.layers) {
      const defs = layer.objectAnimations as Record<string, { animation: any; value: unknown }> | null;
      if (!defs) continue;
      layer.animations = layer.animations || {};
      layer.animationList = layer.animationList || [];
      for (const [field, def] of Object.entries(defs)) {
        try {
          const ctrl = anim.createAnimation(def.animation);
          ctrl.field = field;
          ctrl.baseValue = def.value;
          const slot = fieldSlot(layer, field);
          const live =
            field === "volume"
              ? layer.soundprops?.volume
              : field === "maxwidth"
                ? layer.textMaxwidth
                : field === "zoom"
                  ? scene.cameraTransforms?.zoom
                  : layer[slot];
          ctrl.baseNumeric = Array.isArray(live) ? live.slice() : live;
          ctrl.slot = slot;
          layer.animationList.push(ctrl);
          if (ctrl.name) layer.animations[ctrl.name] = ctrl;
          animRuns.push({ layer, field, slot, ctrl });
        } catch (e) {
          reportDiag(rt, cfg, `animation '${layer.name}.${field}' 建控制器失败: ${String((e as Error).message).slice(0, 80)}`, "warn");
        }
      }
      if (layer.animationList.length) {
        const siblings = new Map<string, any>();
        for (const ctrl of layer.animationList) siblings.set(ctrl.field, ctrl);
        anim.linkAnimations(siblings, (msg: string) => reportDiag(rt, cfg, `${layer.name}: ${msg}`, classifyDiag(msg)));
        layer.animationsByField = Object.fromEntries(siblings);
      }
    }

    for (const layer of scene.layers) {
      const defs = layer.particleOverrideAnimations as Record<string, { animation: any; value: unknown }> | null;
      if (!defs) continue;
      for (const [key, def] of Object.entries(defs)) {
        try {
          const ctrl = anim.createAnimation(def.animation);
          ctrl.baseNumeric = typeof def.value === "number" ? def.value : Number(def.value) || 0;
          overrideAnimRuns.push({ layer, key, ctrl });
        } catch (e) {
          reportDiag(rt, cfg, `override animation '${layer.name}.${key}' 建控制器失败: ${String((e as Error).message).slice(0, 80)}`, "warn");
        }
      }
    }

    for (const layer of scene.layers) {
      const als = Array.isArray(layer.animationLayers) ? layer.animationLayers : [];
      als.forEach((al, index: number) => {
        const vs = al.visibleScript as { script: string; scriptproperties: unknown; value: unknown } | null;
        if (!vs) return;
        try {
          const sandbox = evalObjectScript(vs.script, vs.scriptproperties, {
            canvasSize: { width: objProjW, height: objProjH },
            timeOfDay: audio.getTimeOfDay(),
            userProperties: objUserProps,
            audioViews,
            inputView,
            layer,
            ...timerOpts,
            ...sceneApi,
            shared: textShared,
            storage: sceneStorage,
            onError: (e: unknown) =>
              reportDiag(
                rt,
                cfg,
                `animationlayer visible script '${layer.name}[${index}]' 失败: ${String((e as Error).message || e).slice(0, 80)}`,
                "warn",
              ),
          });
          if (!sandbox) return;
          propSandboxes.push(sandbox);
          deferredAnimLayerInits.push(() => {
            try {
              const f = foldVisibleRet(sandbox.init(al.visible !== false));
              if (f !== undefined) al.visible = f;
              sandbox.applyUserProperties(objUserProps);
              if (sandbox.hasMediaHook) registerMediaHook(sandbox);
              registerResizeHook(sandbox);
              animLayerScriptRuns.push({ layer, index, sandbox });
              if (sandbox.hasAnimEventHook) {
                registerAnimEventSink(layer, { sandbox, kind: "animLayer", animLayerIndex: index });
              }
            } catch (e) {
              reportDiag(
                rt,
                cfg,
                `animationlayer visible script '${layer.name}[${index}]' init 失败: ${String((e as Error).message).slice(0, 80)}`,
                "warn",
              );
            }
          });
        } catch (e) {
          reportDiag(
            rt,
            cfg,
            `animationlayer script '${layer.name}[${index}]' 求值失败: ${String((e as Error).message).slice(0, 80)}`,
            "warn",
          );
        }
      });
    }

    for (const layer of scene.layers) {
      const als = Array.isArray(layer.animationLayers) ? layer.animationLayers : [];
      als.forEach((al, index: number) => {
        for (const field of ["blend", "rate"] as const) {
          const def = field === "blend" ? al.blendScript : al.rateScript;
          if (!def) continue;
          try {
            const sandbox = evalObjectScript(def.script, def.scriptproperties, {
              canvasSize: { width: objProjW, height: objProjH },
              timeOfDay: audio.getTimeOfDay(),
              userProperties: objUserProps,
              audioViews,
              inputView,
              layer,
              ...timerOpts,
              ...sceneApi,
              shared: textShared,
              storage: sceneStorage,
              onError: (e: unknown) =>
                reportDiag(
                  rt,
                  cfg,
                  `animationlayer ${field} script '${layer.name}[${index}]' 失败: ${String((e as Error).message || e).slice(0, 80)}`,
                  "warn",
                ),
            });
            if (!sandbox) continue;
            propSandboxes.push(sandbox);
            deferredObjectInits.push(() => {
              const cur = Number(al[field]);
              const ir = sandbox.init(Number.isFinite(cur) ? cur : 1);
              const f0 = typeof ir === "number" ? ir : Number((ir as { value?: unknown } | undefined)?.value);
              if (Number.isFinite(f0)) al[field] = f0;
              sandbox.applyUserProperties(objUserProps);
              if (sandbox.hasMediaHook) registerMediaHook(sandbox);
              registerResizeHook(sandbox);
              animLayerFieldRuns.push({ layer, index, field, sandbox });
              if (sandbox.hasAnimEventHook) {
                registerAnimEventSink(layer, { sandbox, kind: "animLayerField", animLayerIndex: index, field });
              }
            });
          } catch (e) {
            reportDiag(
              rt,
              cfg,
              `animationlayer ${field} script '${layer.name}[${index}]' 求值失败: ${String((e as Error).message).slice(0, 80)}`,
              "warn",
            );
          }
        }
        const ba = al.blendAnimation;
        if (ba && ba.animation) {
          try {
            const ctrl = anim.createAnimation(ba.animation);
            ctrl.baseNumeric = Number.isFinite(Number(ba.value)) ? Number(ba.value) : 0;
            animLayerBlendAnims.push({ layer, index, field: "blend", ctrl });
            const origPlay = al.play ? al.play.bind(al) : null;
            al.play = function () {
              if (origPlay) origPlay();
              try {
                if (typeof ctrl.setFrame === "function") ctrl.setFrame(0);
                if (typeof ctrl.play === "function") ctrl.play();
                else ctrl.playing = true;
              } catch {}
            };
            if (al.playing !== false && typeof ctrl.play === "function") {
              try {
                ctrl.play();
              } catch {}
            }
          } catch (e) {
            reportDiag(
              rt,
              cfg,
              `animationlayer blend animation '${layer.name}[${index}]' 建控制器失败: ${String((e as Error).message).slice(0, 80)}`,
              "warn",
            );
          }
        }
      });
    }

    for (const layer of scene.layers) {
      const defs = layer.particleOverrideScripts as
        | Record<string, { script: string; scriptproperties: unknown; value: unknown }>
        | null;
      if (!defs) continue;
      for (const [key, def] of Object.entries(defs)) {
        try {
          const sandbox = evalObjectScript(def.script, def.scriptproperties, {
            canvasSize: { width: objProjW, height: objProjH },
            timeOfDay: audio.getTimeOfDay(),
            userProperties: objUserProps,
            audioViews,
            inputView,
            layer,
            ...timerOpts,
            ...sceneApi,
            shared: textShared,
            storage: sceneStorage,
            onError: (e: unknown) =>
              reportDiag(rt, cfg, `override script '${layer.name}.${key}' 失败: ${String((e as Error).message || e).slice(0, 80)}`, "warn"),
          });
          if (!sandbox) continue;
          propSandboxes.push(sandbox);
          deferredObjectInits.push(() => {
            sandbox.init(def.value);
            sandbox.applyUserProperties(objUserProps);
            if (sandbox.hasMediaHook) registerMediaHook(sandbox);
            registerResizeHook(sandbox);
            if (sandbox.hasUpdate) overrideScriptRuns.push({ layer, key, sandbox });
          });
        } catch (e) {
          reportDiag(rt, cfg, `override script '${layer.name}.${key}' 求值失败: ${String((e as Error).message).slice(0, 80)}`, "warn");
        }
      }
    }

    let mountVisibilityDirty = false;
    for (const layer of scene.layers) {
      for (const [ei, effect] of (layer.effects || []).entries()) {
        const vs = effect.visibleScript;
        if (!vs) continue;
        try {
          const makeEnv = () => ({
            canvasSize: { width: objProjW, height: objProjH },
            timeOfDay: audio.getTimeOfDay(),
            userProperties: objUserProps,
            audioViews,
            inputView,
            ...timerOpts,
            layer,
            targetEffect: effect,
            ...sceneApi,
            shared: textShared,
            storage: sceneStorage,
            onError: (e: unknown, phase?: unknown) => {
              noteScriptIssue(layer, `effects[${ei}].visible`, e, phase);
              reportDiag(rt, cfg, `effect visible script '${layer.name}#${ei}' 失败: ${String((e as Error).message || e).slice(0, 80)}`, "warn");
            },
          });
          const activateEffectVisible = (sandbox: any) => {
            const ivRet = sandbox.init(effect.visible);
            const ivFold = foldVisibleRet(ivRet);
            if (ivFold !== undefined) effect.visible = ivFold;
            sandbox.applyUserProperties(objUserProps);
            if (sandbox.hasMediaHook) registerMediaHook(sandbox);
            registerResizeHook(sandbox);
            let animRun: any = null;
            if (sandbox.hasUpdate) {
              animRun = { effect, sandbox, last: ivRet };
              upsertRun(effectVisibleRuns, (r: any) => r?.effect === effect, animRun);
            }
            if (sandbox.hasAnimEventHook) registerAnimEventSink(layer, { sandbox, kind: "effectVisible", effect, run: animRun });
          };
          const slot = makeScriptSlot(
            layer,
            `effects[${ei}].visible`,
            (code) => evalObjectScript(code, vs.scriptproperties, makeEnv()),
            (sandbox, first) => {
              if (first) deferredObjectInits.push(() => activateEffectVisible(sandbox));
              else activateEffectVisible(sandbox);
            },
          );
          slot.swap(vs.script);
        } catch (e) {
          console.warn(`效果开关脚本 ${layer.name}#${ei} 求值失败: ${(e as Error).message}`);
        }
      }

      const scripts = layer.objectScripts as Record<string, { script: string; scriptproperties: any }> | null;
      if (!scripts) continue;
      for (const [field, def] of Object.entries(scripts)) {
        try {
          const makeEnv = () => ({
            canvasSize: { width: objProjW, height: objProjH },
            screenResolution: { x: c.clientWidth || window.innerWidth || 1, y: c.clientHeight || window.innerHeight || 1 },
            timeOfDay: audio.getTimeOfDay(),
            userProperties: objUserProps,
            audioViews,
            inputView,
            layer,
            getAnimationForProperty: () =>
              (layer.animationsByField && layer.animationsByField[field]) || null,
            ...sceneApi,
            getBoneOverrides,
            shared: textShared,
            storage: sceneStorage,
            ...timerOpts,
            onError: (e: unknown, phase?: unknown) => {
              noteScriptIssue(layer, field, e, phase);
              const loc = wtext.scriptErrorLine(e);
              reportDiag(
                rt,
                cfg,
                `object script '${layer.name}.${field}' 失败: ${String((e as Error).message || e).slice(0, 90)}${loc ? ` @line ${loc}` : ""}`,
                "warn",
              );
            },
          });
          const activateObjectScript = (sandbox: any) => {
            const initSlot = fieldSlot(layer, field);
            const fieldVal = layer[initSlot];
            const initArg =
              field === "angles" && Array.isArray(fieldVal)
                ? wtext.radToScriptAngles(fieldVal)
                : Array.isArray(fieldVal)
                  ? { x: fieldVal[0] ?? 0, y: fieldVal[1] ?? 0, z: fieldVal[2] ?? 0 }
                  : fieldVal;
            const ir = sandbox.init(initArg);
            if (ir !== undefined && ir !== null) {
              if (field === "visible") {
                const fb = foldVisibleRet(ir);
                if (fb !== undefined && layer.visibleSelf !== fb) {
                  layer.visibleSelf = fb;
                  mountVisibilityDirty = true;
                }
              } else if (typeof ir === "number" && Number.isFinite(ir)) {
                if (["alpha", "brightness", "maxwidth", "pointsize", "volume", "intensity", "exponent"].includes(field)) {
                  scalarFieldSlot(layer, field).set(ir);
                }
              } else if (typeof ir === "object" && "x" in (ir as object)) {
                const o = ir as { x?: unknown; y?: unknown; z?: unknown };
                if (Number.isFinite(Number(o.x)) && Number.isFinite(Number(o.y))) {
                  layer[initSlot] =
                    field === "angles"
                      ? wtext.scriptAnglesToRad(o)
                      : [Number(o.x) || 0, Number(o.y) || 0, Number(o.z) || 0];
                }
              }
            }
            sandbox.applyUserProperties(objUserProps);
            addCursorHook(layer, sandbox);
            if (sandbox.hasMediaHook) registerMediaHook(sandbox);
            registerResizeHook(sandbox);
            if (sandbox.hasUpdate) {
              upsertRun(
                objectScriptRuns,
                (r: any) => r?.layer === layer && r?.field === field,
                {
                  layer,
                  field,
                  slot: initSlot,
                  kind:
                    field === "visible"
                      ? "bool"
                      : ["alpha", "brightness", "maxwidth", "pointsize", "volume", "intensity", "exponent"].includes(field)
                        ? "scalar"
                        : "vec3",
                  sandbox,
                  last: field === "visible" ? ir : undefined,
                },
              );
            }
            if (sandbox.hasAnimEventHook) {
              registerAnimEventSink(layer, {
                sandbox,
                kind: field === "visible" ? "bool" : field === "alpha" || field === "brightness" ? "scalar" : "vec3",
                field,
                slot: initSlot,
              });
            }
          };
          const slot = makeScriptSlot(
            layer,
            field,
            (code) => evalObjectScript(code, def.scriptproperties, makeEnv()),
            (sandbox, first) => {
              if (first) deferredObjectInits.push(() => activateObjectScript(sandbox));
              else activateObjectScript(sandbox);
            },
          );
          slot.swap(def.script);
        } catch (e) {
          console.warn(`对象脚本 ${layer.name}.${field} 求值失败: ${(e as Error).message}`);
        }
      }
    }

    const generalScripts = scene.generalScripts;
    if (generalScripts) {
      for (const [field, def] of Object.entries(generalScripts)) {
        try {
          const sandbox = evalObjectScript(def.script, def.scriptproperties, {
            canvasSize: { width: objProjW, height: objProjH },
            timeOfDay: audio.getTimeOfDay(),
            userProperties: objUserProps,
            audioViews,
            inputView,
            ...timerOpts,
            ...sceneApi,
            shared: textShared,
            storage: sceneStorage,
            onError: (e: unknown, phase?: unknown) => {
              noteScriptIssue(null, `general.${field}`, e, phase);
              reportDiag(rt, cfg, `general script '${field}' 失败: ${String((e as Error).message || e).slice(0, 80)}`, "warn");
            },
          });
          if (!sandbox) continue;
          propSandboxes.push(sandbox);
          deferredObjectInits.push(() => {
            sandbox.init(def.value);
            sandbox.applyUserProperties(objUserProps);
            if (sandbox.hasMediaHook) registerMediaHook(sandbox);
            registerResizeHook(sandbox);
            const write = (v: unknown) => writeGeneralField(field, v);
            if (sandbox.hasUpdate) generalScriptRuns.push({ field, sandbox, write });
          });
        } catch (e) {
          console.warn(`general 脚本 ${field} 求值失败: ${(e as Error).message}`);
        }
      }
    }

    await scriptHost.whenReady();
    if (bridge.isDisposed()) return null;
    for (const run of deferredObjectInits) {
      try {
        run();
      } catch (e) {
        reportDiag(rt, cfg, `object script init 失败: ${String((e as Error).message).slice(0, 80)}`, "warn");
      }
    }
    for (const run of deferredAnimLayerInits) run();
    for (const d of deferredTextInits) {
      const tir = d.sandbox.init(d.layer.text ?? "");
      if (typeof tir === "string") d.layer.text = tir;
      d.sandbox.applyUserProperties(liveUserProps);
      if (d.sandbox.hasMediaHook) registerMediaHook(d.sandbox);
      registerResizeHook(d.sandbox);
      if (d.sandbox.hasAnimEventHook) registerAnimEventSink(d.layer, { sandbox: d.sandbox, kind: "text" });
    }
    if (scriptHost.mode === "isolated") {
      await scriptHost.flush();
      if (bridge.isDisposed()) return null;
    }
    if (generalScriptRuns.length) {
      reportDiag(rt, cfg, `general scripts: ${generalScriptRuns.map((r) => r.field).join(",")}`, "info");
    }
    if (mountVisibilityDirty) recomputeVisibility();
    flushMediaReplay();

    const generalAnims = scene.generalAnimations;
    if (generalAnims) {
      for (const [field, def] of Object.entries(generalAnims)) {
        try {
          const ctrl = anim.createAnimation(def.animation);
          ctrl.field = field;
          ctrl.baseValue = def.value;
          ctrl.baseNumeric = def.value;
          if (ctrl.name) sceneNamedAnims[ctrl.name] = ctrl;
          generalAnimRuns.push({ field, ctrl, write: (v) => writeGeneralField(field, v) });
        } catch (e) {
          reportDiag(rt, cfg, `general animation '${field}' 建控制器失败: ${String((e as Error).message).slice(0, 80)}`, "warn");
        }
      }
      if (generalAnimRuns.length) {
        reportDiag(rt, cfg, `general animations: ${generalAnimRuns.map((r) => r.field).join(",")}`, "info");
      }
    }
  }

  if (objectScriptRuns.length) {
    reportDiag(rt, cfg, `object scripts: ${objectScriptRuns.length}`, "info");
    (window as unknown as Record<string, unknown>).__objScripts = objectScriptRuns;
    (window as unknown as Record<string, unknown>).__shared = textShared;
    (window as unknown as Record<string, unknown>).__effectScripts = effectVisibleRuns;
  }
  (window as unknown as Record<string, unknown>).__mediaHooks = audio.mediaHooks;
  (window as unknown as Record<string, unknown>).__sceneLayers = scene.layers;
  (window as unknown as Record<string, unknown>).__compositeStats = () =>
    (renderer as { compositeStats?: () => unknown }).compositeStats?.() ?? null;
  (window as unknown as Record<string, unknown>).__compositeEnable = (on: boolean) =>
    (renderer as { setCompositeEnabled?: (v: boolean) => void }).setCompositeEnabled?.(on);
  (window as unknown as Record<string, unknown>).__scene = scene;
  (window as unknown as Record<string, unknown>).__textures = textures;
  (window as unknown as Record<string, unknown>).__scriptHostStats = () => scriptHost.stats();
  ownSceneDebugGlobals(rt);

  const cursorLayers = Array.from(cursorHooks.keys());
  if (cursorLayers.length) {
    reportDiag(rt, cfg, `cursor hooks: ${cursorLayers.length} layers`, "info");
  }
  let cursorState: any = { hovered: [], pressed: [], lastLeftDown: false };
  const makeCursorEvent = () => ({
    worldPosition: wtext.makeCursorEventVec(
      pointerSrc.state.wx,
      pointerSrc.state.originY != null ? pointerSrc.state.originY : pointerSrc.state.wy,
      0,
    ),
  });
  const fire = (layer: any, name: string, ev: any) => {
    const list = cursorHooks.get(layer);
    if (!list) return;
    for (const sb of list) sb.callCursor(name, ev);
  };
  const dispatchCursor = () => {
    if (cursorLayers.length === 0) return;
    const p = pointerSrc.state;
    if (!p.has) return;
    const par = renderer.getParallaxOffset ? renderer.getParallaxOffset() : null;
    const projH = scene.general?.orthogonalprojection?.height || c.height;
    const hits = hitTest.hitTestLayersAll(scene.layers, p.wx, p.wy, projH, {
      parallaxCtx: par,
      alignTable: rnd.ALIGN,
      perspEye: renderer.getPerspectiveEye ? renderer.getPerspectiveEye() : null,
      filter: (l: any) => cursorHooks.has(l),
    });
    const plan = cursorDispatch.planCursorDispatch(cursorState, hits, p.leftDown);
    cursorState = plan.next;
    const ev = makeCursorEvent();
    for (const l of plan.leave) fire(l, "cursorLeave", ev);
    for (const l of plan.enter) fire(l, "cursorEnter", ev);
    for (const l of plan.move) fire(l, "cursorMove", ev);
    for (const l of plan.down) fire(l, "cursorDown", ev);
    for (const l of plan.up) fire(l, "cursorUp", ev);
    for (const l of plan.click) {
      fire(l, "cursorClick", ev);
      const mediaAct = mediaButtons.mediaButtonActionForLayer(l);
      if (mediaAct) {
        reportDiag(rt, cfg, `media button: ${l.name} → ${mediaAct}`, "info");
        try {
          (mediaControl as unknown as Record<string, () => void>)[mediaAct]();
        } catch (e) {
          reportDiag(rt, cfg, `media button ${mediaAct} 失败: ${(e as Error)?.message}`, "warn");
        }
      }
    }
  };

  const start = performance.now();
  let pauseAccum = 0;
  let pauseStarted = 0;
  let clockBase = Number.isFinite(cfg.initialTime) ? Math.max(0, Number(cfg.initialTime)) : 0;
  let clockAnchor = start;
  let clockPauseAtAnchor = 0;
  let clockScale = 1;
  const pausedTotal = (now: number) => pauseAccum + (pauseStarted ? now - pauseStarted : 0);
  const sceneTimeAt = (now: number, paused: number) =>
    Math.max(0, clockBase + ((now - clockAnchor - (paused - clockPauseAtAnchor)) / 1000) * clockScale);
  const rebaseClock = (t: number, now: number) => {
    clockBase = Math.max(0, t);
    clockAnchor = now;
    clockPauseAtAnchor = pausedTotal(now);
  };
  const currentTime = () => {
    const now = performance.now();
    return sceneTimeAt(now, pausedTotal(now));
  };

  let lastAnimT = 0;
  let animSeekPending = false;
  const MAX_SCRIPT_FRAME_DT = 0.05;

  lateHooks.currentTime = currentTime;
  lateHooks.getClockScale = () => clockScale;
  lateHooks.setClockScale = (s: number) => {
    clockScale = s;
  };
  lateHooks.rebaseClock = rebaseClock;
  lateHooks.sceneTimeAt = sceneTimeAt;
  lateHooks.pausedTotal = pausedTotal;
  lateHooks.setAnimSeekPending = (v: boolean) => {
    animSeekPending = v;
  };

  let dispatchAnimEventsRef: ((layer: any, evs: Array<{ frame: number; name: string }>) => void) | null = null;

  const stepFrameState = (now: number, t: number) => {
    const cssW = c.clientWidth || window.innerWidth || 1;
    const cssH = c.clientHeight || window.innerHeight || 1;
    inputView.update(pointerSrc.state);
    pumpAudioAndMedia(t, uploadThumbnailBitmap);

    const rawDt = Math.max(0, t - lastAnimT);
    lastAnimT = t;
    const clockDt = rawDt;
    const animDt = Math.min(rawDt, MAX_SCRIPT_FRAME_DT);
    particleClock.dt = clockDt;
    particleClock.t = t;
    let visibilityDirty = false;
    setVisibilityDeferred(true);

    const dispatchAnimEvents = (layer: any, evs: Array<{ frame: number; name: string }>) => {
      const sinks = animEventSinks.get(layer);
      if (!sinks || !sinks.length) return;
      (window as unknown as Record<string, unknown>).__animEventsFired =
        (((window as unknown as Record<string, unknown>).__animEventsFired as number) || 0) + evs.length;
      {
        const w = window as unknown as Record<string, unknown>;
        const log = (w.__animEventLog as Array<{ l: string; f: number; n: string }>) || (w.__animEventLog = []);
        for (const ev of evs) {
          log.push({ l: String(layer && (layer.name || layer.id)), f: ev.frame, n: ev.name });
          if (log.length > 400) log.shift();
        }
      }
      for (const ev of evs) {
        for (const sink of sinks) {
          const sb = sink.sandbox;
          if (!sb || sb.disabled) continue;
          if (sink.kind === "text") {
            const ret = sb.callAnimationEvent(ev, String(layer.text ?? ""));
            if (typeof ret === "string") layer.text = ret;
          } else if (sink.kind === "effectVisible") {
            const cur = sink.run && sink.run.last !== undefined && sink.run.last !== null ? sink.run.last : !!sink.effect.visible;
            const ret = sb.callAnimationEvent(ev, cur);
            if (sink.run && (typeof ret === "boolean" || (typeof ret === "number" && Number.isFinite(ret)))) sink.run.last = ret;
            const folded = foldVisibleRet(ret);
            if (folded !== undefined) sink.effect.visible = folded;
          } else if (sink.kind === "animLayerField") {
            const al = layer.animationLayers?.[sink.animLayerIndex];
            if (!al) continue;
            const cur = Number(al[sink.field]);
            const ret = sb.callAnimationEvent(ev, Number.isFinite(cur) ? cur : 1);
            const n = typeof ret === "number" ? ret : Number(ret && ret.value);
            if (Number.isFinite(n)) al[sink.field] = sink.field === "blend" ? Math.max(0, Math.min(1, n)) : n;
          } else if (sink.kind === "const") {
            const holder = sb as { __lastConstValue?: unknown };
            const ret = sb.callAnimationEvent(ev, holder.__lastConstValue);
            if (typeof ret === "number" && Number.isFinite(ret)) holder.__lastConstValue = ret;
            else if (
              ret &&
              typeof ret === "object" &&
              Number.isFinite(Number((ret as { x?: unknown }).x)) &&
              Number.isFinite(Number((ret as { y?: unknown }).y))
            )
              holder.__lastConstValue = ret;
          } else if (sink.kind === "bool") {
            const ret = sb.callAnimationEvent(ev, !!layer.visible);
            const folded = foldVisibleRet(ret);
            if (folded !== undefined && layer.visibleSelf !== folded) {
              layer.visibleSelf = folded;
              visibilityDirty = true;
            }
          } else if (sink.kind === "scalar") {
            const ret = sb.callAnimationEvent(ev, Number(layer[sink.field]) || 0);
            const n = Number(ret);
            if (Number.isFinite(n)) layer[sink.field] = n;
          } else {
            const lcur = layer[sink.slot];
            const v =
              sink.field === "angles"
                ? wtext.radToScriptAngles(lcur)
                : { x: (lcur && lcur[0]) || 0, y: (lcur && lcur[1]) || 0, z: (lcur && lcur[2]) || 0 };
            const ret = sb.callAnimationEvent(ev, v);
            const o =
              ret && typeof ret === "object" && "x" in (ret as object)
                ? (ret as { x?: unknown; y?: unknown; z?: unknown })
                : v;
            layer[sink.slot] =
              sink.field === "angles"
                ? wtext.scriptAnglesToRad(o)
                : [Number(o.x) || 0, Number(o.y) || 0, Number(o.z) || 0];
          }
        }
      }
    };
    dispatchAnimEventsRef = dispatchAnimEvents;

    const seekAnims = animSeekPending;
    animSeekPending = false;
    for (const run of animRuns) {
      if (seekAnims) run.ctrl.seekTime(t);
      else run.ctrl.advance(clockDt);
      if (run.held) continue;
      const field = run.field;
      const slot = run.slot || field;
      const out = run.ctrl.applyTo(run.ctrl.baseNumeric);
      if (Array.isArray(out)) {
        anim.writeAnimSlot(run.layer, slot, out);
      } else if (Number.isFinite(out)) {
        if (field === "visible") {
          if (run.layer.visibleSelf !== !!out) {
            run.layer.visibleSelf = !!out;
            visibilityDirty = true;
          }
        } else if (field === "volume") {
          run.layer.soundprops.volume = out;
          run.layer.soundCtl?.setVolume?.(out);
        } else if (field === "pointsize") {
          if (Number.isFinite(out)) run.layer.textPointsize = Math.max(1, out);
        } else if (field === "maxwidth") {
          run.layer.textMaxwidth = out;
        } else if (field === "zoom") {
          if (out > 0 && scene.cameraTransforms) scene.cameraTransforms.zoom = out;
        } else if (field === "color" && run.layer.matTint && run.layer.tintBase) {
          anim.writeAnimSlot(run.layer.tintBase, "color", out);
          applyBuiltinMatTint(run.layer);
        } else {
          anim.writeAnimSlot(run.layer, slot, out);
          if (field === "color" && run.layer.isText) run.layer.textColor = run.layer.color;
        }
      }
    }

    for (const run of overrideAnimRuns) {
      if (seekAnims) run.ctrl.seekTime(t);
      else run.ctrl.advance(clockDt);
      const out = run.ctrl.applyTo(run.ctrl.baseNumeric);
      if (typeof out !== "number" || !Number.isFinite(out)) continue;
      const list = particleSystemsByLayer.get(run.layer.id);
      if (!list) continue;
      for (const ps of list) ps.setOverrideValue(run.key, out);
    }

    audio.refreshTimeOfDay(now);
    const tod = audio.getTimeOfDay();

    for (const run of animLayerScriptRuns) {
      if (run.sandbox.disabled) continue;
      run.sandbox.engine.frametime = animDt;
      run.sandbox.engine.runtime = t;
      run.sandbox.engine.timeOfDay = tod;
      const al = run.layer.animationLayers?.[run.index];
      if (!al) continue;
      const out = run.sandbox.callUpdate(al.visible !== false);
      const f = foldVisibleRet(out);
      if (f !== undefined) al.visible = f;
    }

    for (const run of animLayerFieldRuns) {
      if (run.sandbox.disabled) continue;
      run.sandbox.engine.frametime = animDt;
      run.sandbox.engine.runtime = t;
      run.sandbox.engine.timeOfDay = tod;
      const al = run.layer.animationLayers?.[run.index];
      if (!al) continue;
      const cur = Number(al[run.field]);
      const out = run.sandbox.callUpdate(Number.isFinite(cur) ? cur : 1);
      const n = typeof out === "number" ? out : Number((out as { value?: unknown } | undefined)?.value);
      if (!Number.isFinite(n)) continue;
      al[run.field] = run.field === "blend" ? Math.max(0, Math.min(1, n)) : n;
    }

    for (const run of animLayerBlendAnims) {
      const al = run.layer.animationLayers?.[run.index];
      if (!al) continue;
      run.ctrl.advance(clockDt);
      const out = run.ctrl.applyTo(run.ctrl.baseNumeric);
      const n = Array.isArray(out) ? Number(out[0]) : Number(out);
      if (Number.isFinite(n)) al.blend = Math.max(0, Math.min(1, n));
      const evs = run.ctrl.takeEvents();
      if (evs.length) dispatchAnimEvents(run.layer, evs);
    }

    for (const run of overrideScriptRuns) {
      if (run.sandbox.disabled) continue;
      run.sandbox.engine.frametime = animDt;
      run.sandbox.engine.runtime = t;
      run.sandbox.engine.screenResolution = { x: cssW, y: cssH };
      run.sandbox.engine.timeOfDay = tod;
      const out = run.sandbox.callUpdate(undefined);
      const list = particleSystemsByLayer.get(run.layer.id);
      if (!list) continue;
      let val: unknown = out;
      if (out && typeof out === "object") {
        const o = out as { x?: unknown; y?: unknown; z?: unknown };
        if (o.x !== undefined || o.y !== undefined) val = [Number(o.x) || 0, Number(o.y) || 0, Number(o.z) || 0];
      }
      for (const ps of list) {
        if (run.key === "colorn" && Array.isArray(val)) ps.setColorOverride(val);
        else ps.setOverrideValue(run.key, val as number);
      }
    }

    for (const run of animRuns) {
      const evs = run.ctrl.takeEvents();
      if (evs.length) dispatchAnimEvents(run.layer, evs);
    }
    for (const run of overrideAnimRuns) {
      const evs = run.ctrl.takeEvents();
      if (evs.length) dispatchAnimEvents(run.layer, evs);
    }
    for (const run of generalAnimRuns) run.ctrl.takeEvents();
    for (const run of generalAnimRuns) {
      run.ctrl.advance(clockDt);
      const out = run.ctrl.applyTo(run.ctrl.baseNumeric);
      if (typeof out === "number" && Number.isFinite(out)) run.write(out);
      else if (Array.isArray(out) && Number.isFinite(out[0])) run.write(out[0]);
    }

    for (const run of effectVisibleRuns) {
      if (run.sandbox.disabled) continue;
      run.sandbox.engine.frametime = animDt;
      run.sandbox.engine.runtime = t;
      run.sandbox.engine.timeOfDay = tod;
      const ret = run.sandbox.callUpdate(
        run.last !== undefined && run.last !== null ? run.last : !!run.effect.visible,
      );
      if (typeof ret === "boolean" || (typeof ret === "number" && Number.isFinite(ret))) run.last = ret;
      const folded = foldVisibleRet(ret);
      if (folded !== undefined) run.effect.visible = folded;
    }

    for (const run of generalScriptRuns) {
      if (run.sandbox.disabled) continue;
      run.sandbox.engine.frametime = animDt;
      run.sandbox.engine.runtime = t;
      run.sandbox.engine.timeOfDay = tod;
      const g = scene.general || {};
      const gVal = g[run.field];
      const cur =
        gVal && typeof gVal === "object" && "value" in (gVal as object)
          ? (gVal as { value?: unknown }).value
          : gVal;
      const ret = run.sandbox.callUpdate(cur);
      if (ret !== undefined) run.write(ret);
    }

    const screenRes = { x: cssW, y: cssH };
    for (const sb of propSandboxes) {
      if (!sb || sb.disabled) continue;
      sb.engine.frametime = animDt;
      sb.engine.runtime = t;
      sb.engine.screenResolution = screenRes;
      sb.engine.timeOfDay = tod;
    }
    seedCameraTransforms();

    for (const run of objectScriptRuns) {
      if (run.sandbox.disabled) continue;
      run.sandbox.engine.frametime = animDt;
      run.sandbox.engine.runtime = t;
      run.sandbox.engine.screenResolution = screenRes;
      run.sandbox.engine.timeOfDay = tod;
      const cur = run.layer[run.field];
      if (run.kind === "bool") {
        const cur2 = run.last !== undefined && run.last !== null ? run.last : !!cur;
        const ret = run.sandbox.callUpdate(cur2);
        if (typeof ret === "boolean" || (typeof ret === "number" && Number.isFinite(ret))) run.last = ret;
        const folded = foldVisibleRet(ret);
        if (folded !== undefined) {
          if (run.field === "visible") {
            if (run.layer.visibleSelf !== folded) {
              run.layer.visibleSelf = folded;
              visibilityDirty = true;
            }
          } else {
            run.layer[run.field] = folded;
          }
        }
      } else if (run.kind === "scalar") {
        const curSlot = scalarFieldSlot(run.layer, run.field);
        const ret = run.sandbox.callUpdate(Number(curSlot.get()) || 0);
        const n = Number(ret);
        if (Number.isFinite(n)) curSlot.set(n);
      } else {
        const slot = run.slot || run.field;
        const lcur = run.layer[slot];
        const v =
          run.field === "angles"
            ? wtext.radToScriptAngles(lcur)
            : { x: lcur[0] || 0, y: lcur[1] || 0, z: lcur[2] || 0 };
        const ret = run.sandbox.callUpdate(v);
        const o = ret && typeof ret === "object" && "x" in (ret as object) ? ret : v;
        run.layer[slot] =
          run.field === "angles"
            ? wtext.scriptAnglesToRad(o)
            : [o.x || 0, o.y || 0, o.z || 0];
        if (run.field === "color" && (run.layer as { isText?: boolean }).isText) {
          (run.layer as { textColor: number[] }).textColor = run.layer.color;
        }
      }
    }

    setVisibilityDeferred(false);
    if (consumeVisibilityPending()) visibilityDirty = true;
    if (visibilityDirty) recomputeVisibility();

    if (scriptedTransformDirty.size) {
      for (const id of scriptedTransformDirty) transformDirty.add(id);
      scriptedTransformDirty.clear();
    }
    if (transformDirty.size) scn.recomposeWorld(scene.layers, transformDirty);
    refreshRuntimeCamera(t);

    if (audioSim.enabled) {
      hostAudio.pump();
      if (!hostAudio.active) {
        if (audioDriverRef.current) audioDriverRef.current.pump();
        else audio.simAudio.update(t);
      }
      const bgmBands = bgm.readBands();
      const baseSnap = activeAudioSnapshot();
      if (bgmBands) {
        const merged: any = {
          left64: baseSnap.left64.slice(),
          right64: baseSnap.right64.slice(),
          left32: baseSnap.left32.slice(),
          right32: baseSnap.right32.slice(),
          left16: baseSnap.left16.slice(),
          right16: baseSnap.right16.slice(),
          level: baseSnap.level,
          silent: false,
        };
        mergeBgmBands(merged, bgmBands, BGM_SPECTRUM_GAIN);
        setFrameAudioSnapshot(merged);
        audioMod.fillAudioBuffers(audioViews, merged);
      } else {
        setFrameAudioSnapshot(baseSnap);
        audioMod.fillAudioBuffers(audioViews, baseSnap);
      }
    }

    if (attachFollows.length) {
      mdl.followAttachments(attachFollows, t, getBoneOverrides);
    }

    for (const item of mdlItems) {
      const mdlObj = item.mdl;
      const layer = item.layer;
      const anims = mdlObj.animations;
      if (!anims || !anims.length || !layer.animationLayers || !layer.visible) continue;
      if (!anims.some((a: any) => a.events && a.events.length)) continue;
      let prevMap = puppetPrevFrames.get(layer);
      if (!prevMap) {
        prevMap = new Map<number, number>();
        puppetPrevFrames.set(layer, prevMap);
      }
      for (let li = 0; li < layer.animationLayers.length; li++) {
        const al = layer.animationLayers[li];
        if (!al || al.visible === false || al.visible === 0) continue;
        const a = anims.find((x: any) => x.id === al.animation);
        if (!a || !a.events || !a.events.length) continue;
        const curFrame = t * (typeof al.rate === "number" ? al.rate : 1) * a.fps;
        const prev = prevMap.has(li) ? (prevMap.get(li) as number) : anim.INITIAL_PREV_FRAME;
        const crossed = anim.crossedEvents(
          a.events,
          prev,
          curFrame,
          a.frameCount,
          a.mode === "loop" ? "loop" : a.mode === "mirror" ? "mirror" : "single",
        );
        if (crossed.length) dispatchAnimEvents(layer, crossed);
        prevMap.set(li, curFrame);
      }
    }
  };

  const afterFrameRendered = (t: number) => {
    if (constAnimEventQueue.length) {
      for (const item of constAnimEventQueue) dispatchAnimEventsRef?.(item.layer, item.events);
      constAnimEventQueue.length = 0;
    }
    try {
      dispatchCursor();
    } catch {}
    pointerSrc.beginFrame();
    try {
      if (rt.sceneTextUpdate) rt.sceneTextUpdate(t);
    } catch {}
  };

  const applyLiveProps = (wire: Record<string, { value: unknown }>) => {
    if (bridge.isDisposed()) return;
    const properties = (scene.properties ||= {});
    const changed = mergeUserPropertyValues(properties, liveUserProps, wire) as Record<string, unknown>;
    if (!Object.keys(changed).length) return;
    for (const name of propTexSlots) {
      if (name in changed) void refreshPropTexture(name);
    }
    resolveUserProps(scene.general || {}, properties, 0);
    for (const doc of materialDocs) resolveUserProps(doc, properties, 0);
    for (const layer of scene.layers) {
      if (layer.matTint) applyBuiltinMatTint(layer);
    }
    for (const layer of scene.layers) {
      const src = layer.srcObject;
      if (!src) continue;
      resolveUserProps(src, properties, 0);
      const uVis = boundUserName(src.visible);
      if (uVis && uVis in changed) layer.visibleSelf = scn.parseBool(src.visible, true);
      const uCol = boundUserName(src.color);
      if (uCol && uCol in changed) {
        layer.color = scn.parseColor(src.color);
        if (layer.isText) layer.textColor = layer.color;
      }
      const uA = boundUserName(src.alpha);
      if (uA && uA in changed) layer.alpha = scn.parseNum(src.alpha, 1);
      const uB = boundUserName(src.brightness);
      if (uB && uB in changed) layer.brightness = scn.parseNum(src.brightness, 1);
      if (layer.isText) {
        const uTxt = boundUserName(src.text);
        if (uTxt && uTxt in changed) {
          const tv = src.text && typeof src.text === "object" ? (src.text as { value?: unknown }).value : src.text;
          layer.text = tv === null || tv === undefined ? "" : String(tv);
        }
        const uPt = boundUserName(src.pointsize);
        if (uPt && uPt in changed) {
          const pv =
            src.pointsize && typeof src.pointsize === "object"
              ? (src.pointsize as { value?: unknown }).value
              : src.pointsize;
          const n = Number(pv);
          if (Number.isFinite(n) && n > 0) layer.textPointsize = Math.max(1, n);
        }
      }
      const uS = boundUserName(src.scale);
      if (uS && uS in changed) {
        applyLayerTransformPatch(
          scene.layers,
          layer,
          { scale: scn.parseVec3(src.scale) as [number, number, number] },
          scn.recomposeWorld,
          particleSystemsByLayer,
          particleDirty,
        );
        if (rt.paused || (rt.occlusion?.band === "pause")) {
          void lateHooks.renderOncePaused?.().catch(() => {});
        }
      }
      const uRad = boundUserName(src.radius);
      if (uRad && uRad in changed) layer.lightRadius = scn.parseNum(src.radius, 1000);
      const uVol = boundUserName(src.volume);
      if (uVol && uVol in changed) {
        const vol = scn.parseNum(src.volume, 1);
        if (layer.soundprops) layer.soundprops.volume = vol;
        layer.soundCtl?.setVolume?.(vol);
      }
      const srcAl = src.animationlayers || [];
      for (let i = 0; i < srcAl.length; i++) {
        const a = srcAl[i];
        const al = layer.animationLayers?.[i];
        if (!a || !al) continue;
        const uv = boundUserName(a.visible);
        if (uv && uv in changed) al.visible = scn.parseBool(a.visible, true);
        const ur = boundUserName(a.rate);
        if (ur && ur in changed) al.rate = scn.parseNum(a.rate, 1);
        const ub = boundUserName(a.blend);
        if (ub && ub in changed) al.blend = scn.parseNum(a.blend, 1);
      }
      const srcFx = src.effects || [];
      for (let ei = 0; ei < srcFx.length; ei++) {
        const se = srcFx[ei];
        const le = layer.effects?.[ei];
        if (!se || !le) continue;
        const ue = boundUserName(se.visible);
        if (ue && ue in changed && !le.visibleScript) {
          le.visible = scn.parseBool(se.visible, true);
        }
      }
      const iov = src.instanceoverride;
      if (iov && typeof iov === "object" && layer.particle) {
        let ovHit = false;
        for (const k of Object.keys(iov)) {
          if (k === "id") continue;
          const un = boundUserName(iov[k]);
          if (un && un in changed) {
            ovHit = true;
            break;
          }
        }
        if (ovHit) {
          const list = particleSystemsByLayer.get(layer.id);
          if (list) for (const ps of list) ps.reapplyOverride?.();
        }
      }
    }
    for (const sb of propSandboxes) {
      if (!sb || sb.disabled) continue;
      try {
        sb.applyUserProperties(changed);
      } catch {}
    }
    recomputeVisibility();
    for (const layer of scene.layers) {
      if (!layer.particle) continue;
      const list = particleSystemsByLayer.get(layer.id);
      if (!list) continue;
      for (const ps of list) ps.setVisible(!!layer.visible);
    }
    (renderer as { applyConstUserProperties?: (c: Record<string, unknown>) => void }).applyConstUserProperties?.(changed);
    for (const it of textWidgets) it.lastKey = null;
    reportDiag(rt, cfg, `props hot: ${Object.keys(changed).join(",")}`, "info");
  };
  lateHooks.applyLiveProps = applyLiveProps;

  return {
    applyLiveProps,
    pausedTotal,
    getPauseAccum: () => pauseAccum,
    hasPauseStarted: () => pauseStarted !== 0,
    markPauseStarted: (now: number) => {
      pauseStarted = now;
    },
    finishPause: (now: number) => {
      if (pauseStarted) {
        pauseAccum += now - pauseStarted;
        pauseStarted = 0;
      }
    },
    sceneTimeAt,
    rebaseClock,
    currentTime,
    stepFrameState,
    afterFrameRendered,
    markAnimSeekPending: () => {
      animSeekPending = true;
    },
  };
}
