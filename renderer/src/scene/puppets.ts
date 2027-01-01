// Stage 5: Puppet skeletal meshes, static 3D MDL meshes, attachment bind origins,
// scene light, scene fog, camera entities & camera paths, and dynamic/static text widgets.
import { fetchLocalAssetFile } from "../local-assets";
import { createContextLostError } from "../recover";
import { normalizeFit, readText, reportDiag } from "../shell";
import { SKIP_3D_MODELS, SKIP_TEXT, SYSTEM_FONT_FAMILIES, TEXT_EM_SCALE } from "../types";
import { camPath as camPathLib, eff, mdl, rnd, scn, wtext } from "../vendor";
import { fitWindow } from "../../vendor/we-scene/render/math.js";
import { sanitizeFontForBrowser } from "../../vendor/we-scene/render/font-sanitize.js";
import { fontFaceCache, fontKeyHash, releaseFontFaces, type AssetsStage } from "./assets";
import type { AudioMediaStage } from "./audio";
import type { ParticlesStage } from "./particles";
import {
  debugGlobals,
  isEditorAssetPath,
  type RuntimeLayer,
  type RuntimeMaterialDoc,
  type RuntimeMeshMaterialSpec,
  type RuntimeModelDoc,
  type RuntimePuppetMesh,
} from "./stage-types";
import { attachBuiltinMatTint, materialIgnoresLayerColor, type TexturesStage } from "./textures";

/** [we-scene patch 2026-09-28] 平行光强度 → 漫反射系数的标定常数。 */
export const SCENE_LIGHT_K = 0.4;

/** [we-scene patch 2026-10-09] 编辑器导入的 3D 网格在无灯场景里的默认主光。 */
export const DEFAULT_MESH_LIGHT: {
  dir: [number, number, number];
  base: [number, number, number];
  add: [number, number, number];
} = { dir: [-0.4, 0.5, 0.77], base: [0.68, 0.68, 0.68], add: [0.52, 0.52, 0.52] };

/**
 * [we-scene patch 2026-10-04] `anchor:"none"` 文字层在 layoutText 里的对齐参考点
 * （盒局部坐标，y 朝下）—— 与挂载期 origin 平移同源。
 */
export function anchorNoneRef(layer: RuntimeLayer, boxW: number, boxH: number): { refX: number; refY: number } {
  const { refX, refY } = wtext.anchorNonePlacement(layer.textHAlign, layer.textVAlign, boxW, boxH);
  return { refX, refY };
}

export type PuppetsAndTextStage = {
  mdlItems: { mdl: any; tex: any; layer: any; followName?: boolean }[];
  puppetPrevFrames: Map<any, Map<number, number>>;
  getBoneOverrides: (l: any) => Map<number, number[]> | null;
  attachFollows: any[];
  transformDirty: Set<unknown>;
  refreshRuntimeCamera: (tSec: number) => void;
  textWidgets: any[];
  textLayerText: Map<string, string>;
  textShared: Record<string, unknown>;
  deferredTextInits: Array<{ sandbox: any; layer: any }>;
  sceneFog: {
    dist: number[] | null;
    distColor: number[] | null;
    height: number[] | null;
    heightColor: number[] | null;
  } | null;
};

/**
 * Mount Stage 5: resolve puppet/mesh geometry, bone overrides, attachment origins,
 * camera paths, scene lighting/fog, fonts, and offscreen 2D text widgets.
 */
export async function mountPuppetsAndTextStage(
  assets: AssetsStage,
  audio: AudioMediaStage,
  texStage: TexturesStage,
  partStage: ParticlesStage,
): Promise<PuppetsAndTextStage | null> {
  const {
    rt,
    cfg,
    canvas: c,
    cleanup,
    bridge,
    hooksOn,
    parsedPkg,
    sceneDir,
    readAsset,
    readModelSkinTable,
    scene,
    readMaterialDoc,
    liveUserProps,
    layerTeardownHooks,
    noteScriptIssue,
    sceneStorage,
    evalTextScript,
    makeScriptSlot,
    renderer,
    lateHooks,
  } = assets;
  const { textures, loadTex } = texStage;
  const { particleSystemsByLayer, particleDirty, inputView, timerOpts } = partStage;
  const {
    audioViews,
    shortcuts,
    mediaControl,
    registerMediaHook,
    registerResizeHook,
    registerAnimEventSink,
    holdMediaReplay,
  } = audio;
  const tintEnabled = () => !(hooksOn() && debugGlobals().__noBuiltinMatTint);

  const mdlItems: { mdl: any; tex: any; layer: any; followName?: boolean }[] = [];
  const puppetPrevFrames = new Map<any, Map<number, number>>();
  const boneOverridesByLayer = new Map<any, Map<number, number[]>>();
  lateHooks.puppetPrevFrames = puppetPrevFrames;

  const isCompositeRtTex = (s: unknown): s is string =>
    typeof s === "string" && s.startsWith("_rt_imageLayerComposite_");

  const getBoneOverrides = (l: any) => {
    if (!l || !l.puppet) return null;
    let m = boneOverridesByLayer.get(l);
    if (!m) {
      m = new Map<number, number[]>();
      boneOverridesByLayer.set(l, m);
    }
    return m;
  };
  lateHooks.getBoneOverrides = getBoneOverrides;

  const wireMaskTextures = async (layer: any, mdlObj: any) => {
    const maskBlocks = mdlObj?.maskBlocks as Array<{ matPath?: string }> | null | undefined;
    if (!maskBlocks || maskBlocks.length === 0) return;
    const maskTexs: any[] = [];
    for (const blk of maskBlocks) {
      const name = typeof blk?.matPath === "string" ? blk.matPath : "";
      if (!name) {
        maskTexs.push(null);
        continue;
      }
      try {
        await loadTex(name);
        maskTexs.push(textures.get(name) || null);
      } catch {
        maskTexs.push(null);
      }
    }
    layer.maskTextures = maskTexs;
  };

  const markTextureChannelOverlays = async (layer: any, mdlObj: any) => {
    const meshes = mdlObj?.meshes;
    if (!meshes || meshes.length < 2) return;
    for (let mi = 1; mi < meshes.length; mi++) {
      const mp = meshes[mi]?.materialPath;
      if (typeof mp !== "string" || !mp) continue;
      const entry = await readAsset(mp);
      const shader = entry ? readMaterialDoc(entry)?.passes?.[0]?.shader : undefined;
      if (typeof shader === "string" && shader.toLowerCase() === "puppettexturechannels") {
        meshes[mi].textureChannelOverlay = true;
        reportDiag(rt, cfg, `model '${layer.name}' 跳过贴图通道子网格 mesh${mi}（${mp}）`, "info");
      }
    }
  };

  for (const layer of scene.layers) {
    if (!layer.image) continue;
    if (SKIP_3D_MODELS) continue;
    try {
      if (eff.BUILTIN_MODELS[layer.image]) continue;
      const modelEntry = await readAsset(layer.image);
      if (!modelEntry) continue;
      const model = JSON.parse(readText(modelEntry)) as RuntimeModelDoc;
      if (!model.puppet) continue;
      const mdlEntry = await readAsset(model.puppet);
      if (!mdlEntry) continue;
      const mdlObj = mdl.parseMDL(new Uint8Array(mdlEntry as ArrayBuffer));
      const skinIdxPuppet = scn.skinIndexOf(layer.srcObject);
      if (skinIdxPuppet !== null && Array.isArray(model.skins)) {
        const skins = model.skins;
        const skim = (p: string | null | undefined) => scn.applySkinToMaterialPath(p as string, skins, skinIdxPuppet);
        if (mdlObj.materialPath) mdlObj.materialPath = skim(mdlObj.materialPath);
        for (const mm of (mdlObj.meshes || []) as RuntimePuppetMesh[]) {
          if (mm.materialPath) mm.materialPath = skim(mm.materialPath);
        }
      }
      let ppass0Tex0: string | null = null;
      if (mdlObj.materialPath) {
        const pmatEntry = await readAsset(mdlObj.materialPath);
        const pmat = pmatEntry ? (readMaterialDoc(pmatEntry) as RuntimeMaterialDoc | null) : null;
        const ppass0 = pmat?.passes?.[0];
        if (typeof ppass0?.textures?.[0] === "string" && ppass0.textures[0]) ppass0Tex0 = ppass0.textures[0];
        if (String(ppass0?.depthtest ?? "").toLowerCase() === "enabled") layer.depthMesh = true;
        if (pmat && (layer.ignoreLayerColor === undefined || skinIdxPuppet !== null)) {
          layer.ignoreLayerColor = materialIgnoresLayerColor(pmat);
        }
        const dl = ppass0?.defaultlight;
        if (
          dl === true ||
          (dl !== false && (isEditorAssetPath(model.puppet) || isEditorAssetPath(mdlObj.materialPath)))
        ) {
          layer.defaultMeshLight = true;
        }
      }
      const puppetCompName = isCompositeRtTex(layer.textureName)
        ? layer.textureName
        : isCompositeRtTex(ppass0Tex0)
          ? ppass0Tex0
          : null;
      const texObj = !puppetCompName && layer.textureName ? textures.get(layer.textureName) : null;
      if (!texObj && !puppetCompName) {
        reportDiag(rt, cfg, `puppet '${layer.name}' 无贴图，跳过`, "warn");
        continue;
      }
      if (puppetCompName) {
        layer.textureName = puppetCompName;
        layer.meshCompositeNames = [puppetCompName];
      }
      layer.puppet = mdlObj;
      await wireMaskTextures(layer, mdlObj);
      await markTextureChannelOverlays(layer, mdlObj);
      layer.modelSrc = {
        form: "puppet",
        mdlPath: model.puppet,
        jsonPath: layer.image ?? null,
        textures: [layer.textureName ?? null],
      };
      mdlItems.push({ mdl: mdlObj, tex: texObj, layer, followName: true });
      const an = mdlObj.animations[0];
      reportDiag(
        rt,
        cfg,
        `puppet '${layer.name}' v=${mdlObj.vertexCount} bones=${mdlObj.bones.length}` +
          (an ? ` anim='${an.name}' ${an.fps}fps×${an.frameCount}` : " 无动画"),
        "info",
      );
    } catch (e) {
      console.warn(`puppet 图层 ${layer.name} 加载失败: ${(e as Error).message}`);
      reportDiag(rt, cfg, `puppet '${layer.name}' 失败: ${(e as Error).message}`, "warn");
    }
  }

  const meshTexPush = (arr: (unknown | null)[], mi: number, t: unknown | null, dflt: unknown | null) => {
    while (arr.length < mi) arr.push(dflt);
    arr[mi] = t;
  };

  for (const layer of scene.layers) {
    if (!layer.model) continue;
    if (SKIP_3D_MODELS) continue;
    if (layer.puppet) continue;
    try {
      const mdlEntry = await readAsset(layer.model);
      if (!mdlEntry) continue;
      const mdlObj = mdl.parseMDL(new Uint8Array(mdlEntry as ArrayBuffer));
      const skinIdx = scn.skinIndexOf(layer.srcObject);
      if (skinIdx !== null) {
        const skins = await readModelSkinTable(layer.model);
        if (skins) {
          const skim = (p: string | null | undefined) => scn.applySkinToMaterialPath(p as string, skins, skinIdx);
          if (mdlObj.materialPath) mdlObj.materialPath = skim(mdlObj.materialPath);
          for (const mm of (mdlObj.meshes || []) as RuntimePuppetMesh[]) {
            if (mm.materialPath) mm.materialPath = skim(mm.materialPath);
          }
        }
      }
      layer.reflected = layer.srcObject?.reflected === true;
      let texName: string | null = null;
      let firstBlending: string | null = null;
      if (mdlObj.materialPath) {
        const matEntry = await readAsset(mdlObj.materialPath);
        if (matEntry) {
          const material = readMaterialDoc(matEntry) as RuntimeMaterialDoc | null;
          const pass0 = material?.passes?.[0];
          firstBlending = typeof pass0?.blending === "string" ? pass0.blending : null;
          if (String(pass0?.depthtest ?? "").toLowerCase() === "enabled") layer.depthMesh = true;
          const dl0 = pass0?.defaultlight;
          if (
            dl0 === true ||
            (dl0 !== false && (isEditorAssetPath(layer.model) || isEditorAssetPath(mdlObj.materialPath)))
          ) {
            layer.defaultMeshLight = true;
          }
          const tname = pass0?.textures?.[0];
          if (typeof tname === "string" && tname) texName = tname;
          const L = pass0?.combos?.LIGHTING ?? pass0?.combos?.lighting;
          if (Number(L) === 1) layer.lightingEnabled = true;
          attachBuiltinMatTint(layer, material, tintEnabled());
          layer.ignoreLayerColor = materialIgnoresLayerColor(material);
          if (typeof pass0?.shader === "string" && pass0.shader && eff.canUseMaterialMeshPath(pass0.shader)) {
            const matSpec: RuntimeMeshMaterialSpec = {
              shader: pass0.shader,
              combos: pass0.combos || {},
              constants: pass0.constantshadervalues || {},
              blending: typeof pass0.blending === "string" ? pass0.blending : null,
              depthTest: pass0.depthtest !== "disabled",
              depthWrite: pass0.depthwrite !== "disabled",
              textures: [],
              needsReflection: false,
            };
            layer.meshMaterial = matSpec;
            for (const tn of pass0.textures || []) {
              if (typeof tn !== "string" || !tn) {
                matSpec.textures.push(null);
                continue;
              }
              if (tn.startsWith("_rt_")) {
                matSpec.textures.push({ rtName: tn });
                if (tn === "_rt_Reflection") matSpec.needsReflection = true;
                continue;
              }
              try {
                await loadTex(tn);
                matSpec.textures.push(textures.get(tn) || null);
              } catch {
                matSpec.textures.push(null);
              }
            }
          }
        }
      }
      const meshCompNames: (string | null)[] = [isCompositeRtTex(texName) ? texName : null];
      if (texName) {
        if (meshCompNames[0]) {
          layer.textureName = texName;
        } else {
          try {
            const loaded = await loadTex(texName);
            if (loaded) {
              layer.textureName = texName;
              if (layer.meshMaterial) layer.meshMaterial.texture = loaded;
            } else {
              reportDiag(rt, cfg, `model '${layer.name}' 的贴图 '${texName}' 加载失败，跳过该层`, "warn");
            }
          } catch (e) {
            reportDiag(rt, cfg, `model '${layer.name}' 的贴图 '${texName}' 加载失败，跳过该层：${(e as Error)?.message}`, "warn");
          }
        }
      }
      const texObj = texName && !meshCompNames[0] ? textures.get(texName) : null;
      if (!texObj && !layer.meshMaterial && !meshCompNames[0]) {
        reportDiag(rt, cfg, `model '${layer.name}' 无贴图，跳过`, "warn");
        continue;
      }
      const meshTexNames: (string | null)[] = [texObj ? texName : meshCompNames[0]];
      if (mdlObj.meshes && mdlObj.meshes.length > 1) {
        const meshTex: (unknown | null)[] = [texObj];
        const meshSpecs: Array<RuntimeMeshMaterialSpec | null> = [];
        const meshBlend: (string | null)[] = [firstBlending];
        for (let mi = 0; mi < mdlObj.meshes.length; mi++) {
          const mesh = mdlObj.meshes[mi];
          const mp: string | null = mesh.materialPath;
          if (mi === 0 || !mp) {
            meshSpecs.push(layer.meshMaterial || null);
            if (mi > 0) meshBlend.push(null);
            continue;
          }
          const matEntry = await readAsset(mp);
          if (!matEntry) {
            meshSpecs.push(null);
            meshBlend.push(null);
            continue;
          }
          const material = readMaterialDoc(matEntry) as RuntimeMaterialDoc | null;
          const pass0 = material?.passes?.[0];
          meshBlend.push(typeof pass0?.blending === "string" ? pass0.blending : null);
          let spec: RuntimeMeshMaterialSpec | null = null;
          if (pass0 && typeof pass0.shader === "string" && eff.canUseMaterialMeshPath(pass0.shader)) {
            spec = {
              shader: pass0.shader,
              combos: pass0.combos || {},
              constants: pass0.constantshadervalues || {},
              blending: typeof pass0.blending === "string" ? pass0.blending : null,
              depthTest: pass0.depthtest !== "disabled",
              depthWrite: pass0.depthwrite !== "disabled",
              textures: [],
              needsReflection: false,
            };
            for (const tn of pass0.textures || []) {
              if (typeof tn !== "string" || !tn) {
                spec.textures.push(null);
                continue;
              }
              if (tn.startsWith("_rt_")) {
                spec.textures.push({ rtName: tn });
                if (tn === "_rt_Reflection") spec.needsReflection = true;
                continue;
              }
              try {
                await loadTex(tn);
                spec.textures.push(textures.get(tn) || null);
              } catch {
                spec.textures.push(null);
              }
            }
          }
          const tn0 = pass0?.textures?.[0];
          if (typeof tn0 === "string" && tn0) {
            const gapDefault = spec ? null : texObj;
            if (isCompositeRtTex(tn0)) {
              meshCompNames[mi] = tn0;
              meshTexNames[mi] = tn0;
              meshTexPush(meshTex, mi, null, gapDefault);
            } else {
              try {
                await loadTex(tn0);
                meshTexPush(meshTex, mi, textures.get(tn0) ?? null, gapDefault);
                if (textures.get(tn0)) meshTexNames[mi] = tn0;
              } catch {
                meshTexPush(meshTex, mi, null, gapDefault);
              }
            }
          }
          const lightCombo = pass0?.combos?.LIGHTING ?? pass0?.combos?.lighting;
          if (Number(lightCombo) === 1) layer.lightingEnabled = true;
          meshSpecs.push(spec);
        }
        layer.meshTextures = meshTex;
        layer.meshMaterials = meshSpecs;
        layer.meshBlending = meshBlend;
      }
      if (meshCompNames.some(Boolean)) layer.meshCompositeNames = meshCompNames;
      await wireMaskTextures(layer, mdlObj);
      await markTextureChannelOverlays(layer, mdlObj);
      layer.puppet = mdlObj;
      layer.modelSrc = { form: "mesh", mdlPath: layer.model, jsonPath: null, textures: meshTexNames };
      mdlItems.push({ mdl: mdlObj, tex: texObj, layer });
      reportDiag(
        rt,
        cfg,
        `model '${layer.name}' v=${mdlObj.vertexCount} static ${mdlObj.materialPath || ""}` +
          (mdlObj.meshes && mdlObj.meshes.length > 1 ? ` meshes=${mdlObj.meshes.length}` : ""),
        "info",
      );
    } catch (e) {
      console.warn(`model 图层 ${layer.name} 加载失败: ${(e as Error).message}`);
      reportDiag(rt, cfg, `model '${layer.name}' 失败: ${(e as Error).message}`, "warn");
    }
  }

  for (const layer of scene.layers) {
    const src = layer && layer.srcObject;
    if (!src || typeof src.path !== "string" || !src.path) continue;
    try {
      const entry = await readAsset(src.path);
      if (!entry) {
        reportDiag(rt, cfg, `camera path '${src.path}' 不在场景资源里（图层 ${layer.name}）`, "warn");
        continue;
      }
      const doc = JSON.parse(readText(entry));
      const cpath = camPathLib.createCameraPath(doc, typeof src.queuemode === "string" ? src.queuemode : "sequential");
      if (!cpath.clips.length) {
        reportDiag(rt, cfg, `camera path '${src.path}' 没有 clip（图层 ${layer.name}）`, "warn");
        continue;
      }
      layer.cameraPath = cpath;
      reportDiag(rt, cfg, `camera path '${layer.name}': ${cpath.clips.length} 段（queuemode=${src.queuemode || "sequential"}）`, "info");
    } catch (e) {
      reportDiag(rt, cfg, `camera path '${src.path}' 解析失败: ${String((e as Error).message || e).slice(0, 80)}`, "warn");
    }
  }

  let sceneCamPath: any = null;
  {
    const declPaths = scene.camera?.paths;
    if (Array.isArray(declPaths) && declPaths.length) {
      const clips: any[] = [];
      let missing = 0;
      for (const rel of declPaths) {
        if (typeof rel !== "string" || !rel) continue;
        try {
          const entry = await readAsset(rel);
          if (!entry) {
            missing++;
            continue;
          }
          const doc = eff.parseJsonTolerant(readText(entry));
          for (const cl of (Array.isArray(doc) ? doc : doc?.paths) || []) clips.push(cl);
        } catch (e) {
          reportDiag(rt, cfg, `场景相机路径 '${rel}' 解析失败: ${String((e as Error).message || e).slice(0, 80)}`, "warn");
        }
      }
      const built = camPathLib.createSceneCameraPath(clips);
      if (built.clips.length) {
        sceneCamPath = built;
        if (!scene.runtimeCamera) {
          const first = built.tick(0);
          if (first) {
            scene.runtimeCamera = {
              eye: first.eye.slice(),
              center: first.center.slice(),
              up: first.up.slice(),
              fov: first.fov ?? 0,
              angles: [0, 0, 0],
            };
          }
        }
        reportDiag(
          rt,
          cfg,
          `场景相机路径: ${built.clips.length} 段 / ${Math.round(built.duration)}s（${declPaths.length} 个文件${missing ? `，${missing} 个不在包内` : ""}）`,
          missing ? "warn" : "info",
        );
      } else if (missing === declPaths.length) {
        reportDiag(rt, cfg, `场景相机路径: ${declPaths.length} 个文件都不在包内，回退静态相机`, "warn");
      }
    }
  }

  const lightLayer = scene.layers.find((l: any) => l.visible && l.srcObject && l.srcObject.light === "ldirectional");
  let sceneLight: { dir: [number, number, number]; base: [number, number, number]; add: [number, number, number] } | null = null;
  {
    const lightCfg = scene.general?.lightconfig;
    const dirOn = !lightCfg || lightCfg.directional === undefined || Number(lightCfg.directional) !== 0;
    if (lightLayer && dirOn) {
      const ang = lightLayer.angles || [0, 0, 0];
      const yaw = Number(ang[1]) || 0;
      const pitch = Number(ang[0]) || 0;
      const x = -Math.sin(yaw);
      let z = -Math.cos(yaw);
      let y = 0;
      const y2 = y * Math.cos(pitch) - z * Math.sin(pitch);
      z = y * Math.sin(pitch) + z * Math.cos(pitch);
      y = y2;
      const len = Math.hypot(x, y, z) || 1;
      const rgb = String((lightLayer.srcObject && lightLayer.srcObject.color) || "1 1 1")
        .split(/\s+/)
        .map((v: string) => Number(v) || 0);
      const intensity = Number((lightLayer.srcObject && lightLayer.srcObject.intensity) ?? 1) || 0;
      const amb = String(scene.general?.ambientcolor ?? "1 1 1")
        .split(/\s+/)
        .map((v: string) => Number(v) || 0);
      sceneLight = {
        dir: [x / len, y / len, z / len],
        base: [amb[0] ?? 1, amb[1] ?? 1, amb[2] ?? 1],
        add: [
          (rgb[0] ?? 1) * intensity * SCENE_LIGHT_K,
          (rgb[1] ?? 1) * intensity * SCENE_LIGHT_K,
          (rgb[2] ?? 1) * intensity * SCENE_LIGHT_K,
        ],
      };
    }
  }

  // [we-scene patch 2026-10-05] 场景雾（verify-fog.mjs 直接提取下面这段 IIFE，签名/常量不可随意改动）
  const sceneFog = (() => {
    const g = scene.general || {};
    const val = (v: any) => (v !== null && typeof v === "object" && "value" in v ? v.value : v);
    const on = (k: string) => {
      const v = val(g[k]);
      return v === true || v === 1 || v === "1" || v === "true";
    };
    const n = (k: string, d: number) => {
      const v = Number(val(g[k]));
      return Number.isFinite(v) ? v : d;
    };
    const col = (k: string) => {
      const p = String(val(g[k]) ?? "0 0 0").trim().split(/\s+/).map((x) => Number(x) || 0);
      return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];
    };
    const params = (pre: string) => {
      if (!on(pre)) return null;
      const s = n(pre + "start", 0);
      const e = n(pre + "end", s + 1);
      const ds = n(pre + "startdensity", 0);
      const de = n(pre + "enddensity", 1);
      return [s, e - s || 1e-4, ds, de - ds];
    };
    const dist = params("fogdistance");
    const height = params("fogheight");
    if (!dist && !height) return null;
    return {
      dist,
      distColor: dist ? col("fogdistancecolor") : null,
      height,
      heightColor: height ? col("fogheightcolor") : null,
    };
  })();
  if (sceneFog) {
    reportDiag(
      rt,
      cfg,
      `scene fog: dist=${sceneFog.dist ? sceneFog.dist.map((x) => +x.toFixed(3)).join(",") : "off"} height=${sceneFog.height ? sceneFog.height.map((x) => +x.toFixed(3)).join(",") : "off"}`,
      "info",
    );
  }
  const layersHaveNormals = (l: any) =>
    !!(l && l.puppet && l.puppet.meshes && l.puppet.meshes.some((m: any) => m && m.normals));

  let mdlRenderer: any = null;
  if (mdlItems.length > 0) {
    try {
      mdlRenderer = mdl.createMDLRenderer(renderer.gl, {
        onShadowFallback: (err: unknown) => {
          rt.recoverDisableShadows = true;
          const reason = (err as Error)?.message || String(err);
          reportDiag(rt, cfg, `MDL 阴影着色器不可用，已自动回退无阴影路径: ${reason}`, "warn");
        },
      });
      const thisMdl = mdlRenderer;
      cleanup.push(() => {
        try {
          thisMdl.dispose?.();
        } catch {}
      });
      for (const item of mdlItems) mdlRenderer.upload(item.mdl);
      const byLayer = new Map<any, (typeof mdlItems)[number]>();
      for (const item of mdlItems) byLayer.set(item.layer, item);
      renderer.setMeshProvider(mdlRenderer);
      renderer.setMeshMaterialEnabled(
        !(hooksOn() && (window as unknown as Record<string, unknown>).__noMeshMaterial === true),
      );
      for (const item of mdlItems) {
        const specs: Array<RuntimeMeshMaterialSpec | null | undefined> = [item.layer.meshMaterial];
        const perMesh = item.layer.meshMaterials || [];
        for (const sp of perMesh) if (sp && sp.shader && !specs.includes(sp)) specs.push(sp);
        for (const spec of specs) {
          if (!spec || !spec.shader) continue;
          const provided: Record<number, unknown> = {};
          (spec.textures || []).forEach((t, i) => {
            if (t) provided[i] = t;
          });
          await renderer.prepareMeshMaterial(spec.shader, spec.combos, provided);
        }
      }
      renderer.setPuppetRenderer((layer: RuntimeLayer, mvp: any, o: any) => {
        const item = byLayer.get(layer);
        if (!item) return;
        const defaultLight = layer.defaultMeshLight ? DEFAULT_MESH_LIGHT : null;
        const layerLight = sceneLight ?? defaultLight;
        const shaderLit = !!(o.sceneLight || defaultLight) && layersHaveNormals(layer);
        mdlRenderer.draw(
          mvp,
          item.mdl,
          {
            time: o.time,
            animLayers: layer.animationLayers,
            boneOverrides: boneOverridesByLayer.get(layer),
            overrideTex: o.overrideTex || null,
            meshTextures: o.meshTextures || layer.meshTextures || null,
            maskTextures: layer.maskTextures || null,
            meshBlending: layer.meshBlending || null,
            skybox: !!layer.isSkybox,
            sceneLight: layerLight && layersHaveNormals(layer) ? layerLight : null,
            normalMat: (() => {
              const m = o.model;
              if (!m || m.length !== 16) return null;
              return [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
            })(),
            keepZ: !!o.keepZ,
            model: o.model || null,
            shadow: o.shadow || null,
            fog:
              sceneFog && o.keepZ && o.eye && !layer.isSkybox &&
              !(hooksOn() && (window as unknown as Record<string, unknown>).__noSceneFog === true)
                ? { ...sceneFog, eye: o.eye }
                : null,
            color: (() => {
              const baseCol = layer.ignoreLayerColor ? [1, 1, 1] : layer.color;
              return [
                baseCol[0] * layer.brightness * (shaderLit ? 1 : (o.ambient?.[0] ?? 1)),
                baseCol[1] * layer.brightness * (shaderLit ? 1 : (o.ambient?.[1] ?? 1)),
                baseCol[2] * layer.brightness * (shaderLit ? 1 : (o.ambient?.[2] ?? 1)),
                layer.alpha,
              ];
            })(),
          },
          o.fallbackTex || (item.followName && layer.textureName && textures.get(layer.textureName)) || item.tex,
        );
      });
    } catch (e) {
      const msg = (e as Error)?.message || String(e);
      if (renderer.contextLost?.() || renderer.gl?.isContextLost?.()) {
        rt.recoverDisableShadows = true;
        reportDiag(rt, cfg, `puppet renderer 失败（WebGL 上下文已丢失）: ${msg}`, "error");
        throw createContextLostError(msg);
      }
      console.warn(`puppet 渲染器初始化失败: ${msg}`);
      reportDiag(rt, cfg, `puppet renderer 失败: ${msg}`, "warn");
      mdlRenderer = null;
      for (const item of mdlItems) item.layer.puppet = null;
    }
  }
  if (bridge.isDisposed()) return null;
  reportDiag(rt, cfg, `puppet: ${mdlItems.length} meshes`, "info");

  const attachFollows = mdl.applyAttachmentBindOrigins(scene.layers);
  if (attachFollows.length) {
    reportDiag(rt, cfg, `attachments: ${attachFollows.length} hanging layers`, "info");
  }
  const transformDirty: Set<unknown> = scn.collectTransformDirty(
    scene.layers,
    attachFollows.map((f: any) => f.layer),
  );
  if (transformDirty.size) {
    reportDiag(rt, cfg, `transform graph: ${transformDirty.size} live layers`, "info");
    for (const [lid, list] of particleSystemsByLayer) {
      if (!transformDirty.has(lid)) continue;
      for (const ps of list) particleDirty.push(ps);
    }
  }

  const cameraLayers = scene.layers.filter((l) => l.isCamera);
  const refreshRuntimeCamera = (tSec: number) => {
    const rcAny = scene.runtimeCamera;
    if (!rcAny) return;
    const ct = scene.cameraTransforms;
    if (
      ct &&
      typeof ct.stamp === "number" &&
      typeof performance !== "undefined" &&
      performance.now() - ct.stamp < 250 &&
      Array.isArray(ct.eye) &&
      Array.isArray(ct.center) &&
      ct.eye.every((v: unknown) => Number.isFinite(Number(v))) &&
      ct.center.every((v: unknown) => Number.isFinite(Number(v)))
    ) {
      rcAny.eye[0] = Number(ct.eye[0]);
      rcAny.eye[1] = Number(ct.eye[1]);
      rcAny.eye[2] = Number(ct.eye[2]);
      rcAny.center = [Number(ct.center[0]), Number(ct.center[1]), Number(ct.center[2])];
      return;
    }
    if (rcAny.center) rcAny.center = null;
    if (sceneCamPath && !cameraLayers.length) {
      const pose = sceneCamPath.tick(tSec);
      if (pose) {
        rcAny.eye[0] = pose.eye[0];
        rcAny.eye[1] = pose.eye[1];
        rcAny.eye[2] = pose.eye[2];
        rcAny.center = [pose.center[0], pose.center[1], pose.center[2]];
        if (Array.isArray(pose.up)) rcAny.up = [pose.up[0], pose.up[1], pose.up[2]];
        if (Number.isFinite(pose.fov) && pose.fov > 0) rcAny.fov = pose.fov;
        return;
      }
    }
    if (!cameraLayers.length) return;
    let active: any = null;
    for (const cam of cameraLayers) if (cam.visible) active = cam;
    if (!active) return;
    const rc = rcAny;
    const camPath = active.cameraPath;
    if (camPath) {
      const basePose = {
        eye: [rc.eye[0], rc.eye[1], rc.eye[2]],
        center:
          Array.isArray(rc.center) && rc.center.length >= 3
            ? [rc.center[0], rc.center[1], rc.center[2]]
            : undefined,
        up: [0, 1, 0],
        fov: Number(rc.fov) || 50,
        zoom: Number(rc.zoom) || 1,
      };
      if (!basePose.center) {
        const a = rc.angles || [0, 0, 0];
        const pitch = Number(a[0]) || 0;
        basePose.center = [rc.eye[0], rc.eye[1] + pitch, rc.eye[2] - 1];
      }
      const pose = camPath.tick(tSec, basePose);
      if (pose) {
        rc.eye[0] = pose.eye[0];
        rc.eye[1] = pose.eye[1];
        rc.eye[2] = pose.eye[2];
        rc.center = [pose.center[0], pose.center[1], pose.center[2]];
        if (Number.isFinite(pose.fov) && pose.fov > 0) rc.fov = pose.fov;
        const ct2 = scene.cameraTransforms;
        if (ct2 && Number.isFinite(pose.zoom) && pose.zoom > 0) ct2.zoom = pose.zoom;
        return;
      }
    }
    rc.eye[0] = active.origin[0];
    rc.eye[1] = active.origin[1];
    rc.eye[2] = active.origin[2];
    if (rc.angles) {
      rc.angles[0] = active.angles[0];
      rc.angles[1] = active.angles[1];
      rc.angles[2] = active.angles[2];
    }
    const f = Number(active.cameraFov);
    if (Number.isFinite(f) && f > 0) rc.fov = f;
  };

  // ---- 文字对象 / 组件挂件 ----
  const textWidgets: any[] = [];
  const textLayerText = new Map<string, string>();
  layerTeardownHooks.push((ids) => {
    for (let i = textWidgets.length - 1; i >= 0; i--) {
      if (ids.has(textWidgets[i]?.layer?.id)) textWidgets.splice(i, 1);
    }
    for (const k of [...textLayerText.keys()]) {
      const alive = scene.layers.some((l) => l && !l.destroyed && String(l.name ?? "") === k);
      if (!alive) textLayerText.delete(k);
    }
  });
  const deferredTextInits: Array<{ sandbox: any; layer: any }> = [];
  holdMediaReplay();
  const textShared: Record<string, unknown> = {};
  textShared.camera = wtext.makeSharedCamera(() => {
    const rc = scene.runtimeCamera;
    const ct = scene.cameraTransforms;
    if (ct && Array.isArray(ct.eye) && Array.isArray(ct.center)) {
      return { eye: ct.eye, center: ct.center, distance: 0 };
    }
    if (!rc || !Array.isArray(rc.eye)) return null;
    const a = rc.angles || [0, 0, 0];
    const yaw = Number(a[1]) || 0;
    const pitch = Number(a[0]) || 0;
    const fwd = [-Math.sin(yaw) * Math.cos(pitch), pitch, -Math.cos(yaw) * Math.cos(pitch)];
    return { eye: rc.eye, center: [rc.eye[0] + fwd[0], rc.eye[1] + fwd[1], rc.eye[2] + fwd[2]], distance: 0 };
  });

  let textCanvas: HTMLCanvasElement | null = null;
  let textCtx: CanvasRenderingContext2D | null = null;
  if (!SKIP_TEXT && scene.layers.some((l) => l.isText)) {
    const ortho = scene.general?.orthogonalprojection;
    const projW = ortho?.width || c.width;
    const projH = ortho?.height || c.height;
    const win0 = fitWindow(normalizeFit(rt.cfg.fit), projW, projH, c.width, c.height);
    const quality = Math.min(3, Math.max(0.5, c.width / Math.max(1, win0.viewW)));
    const fontFamilies = new Map<string, string>();
    const usedFontKeys: string[] = [];
    const missingFonts: string[] = [];
    const fontPaths = new Set<string>();
    for (const l of scene.layers) if (l.isText && l.textFont) fontPaths.add(l.textFont);
    if (!sceneDir) {
      for (const e of (parsedPkg as { entries?: Array<{ name: string }> }).entries || []) {
        if (typeof e.name === "string" && /^fonts\/.+\.(ttf|otf|woff2?)$/i.test(e.name)) fontPaths.add(e.name);
      }
    }
    for (const fp of fontPaths) {
      const key = `${cfg.src}|${fp}`;
      const cached = fontFaceCache.get(key);
      if (cached) {
        cached.refs++;
        usedFontKeys.push(key);
        fontFamilies.set(fp, cached.family);
        continue;
      }
      const sys = SYSTEM_FONT_FAMILIES[fp.toLowerCase()];
      if (sys) {
        fontFamilies.set(fp, sys);
        continue;
      }
      try {
        const fe = await readAsset(fp);
        const raw = fe
          ? fe instanceof Uint8Array
            ? fe
            : new Uint8Array(fe as ArrayBuffer)
          : await fetchLocalAssetFile(fp);
        if (!raw) {
          missingFonts.push(fp);
          reportDiag(
            rt,
            cfg,
            `字体缺失 ${fp}：pkg 内没有，本机 WE 素材（安装目录 assets/fonts，` +
              `/api/local-assets 端点或 localAssets:"fonts" 配置）也未取到，该字体回落 sans-serif`,
            "warn",
          );
          continue;
        }
        const bytes = sanitizeFontForBrowser(raw);
        const fam = "wefont_" + fontKeyHash(key) + "_" + fp.split("/").pop()!.replace(/[^a-zA-Z0-9]/g, "_");
        const url = URL.createObjectURL(new Blob([bytes as BlobPart]));
        const ff = new FontFace(fam, `url(${url})`);
        await ff.load();
        if (bridge.isDisposed()) {
          URL.revokeObjectURL(url);
          break;
        }
        document.fonts.add(ff);
        (rt.objectUrls ??= []).push(url);
        fontFamilies.set(fp, fam);
        fontFaceCache.set(key, { family: fam, refs: 1 });
        usedFontKeys.push(key);
      } catch (e) {
        reportDiag(rt, cfg, `字体加载失败 ${fp}：${(e as Error)?.message}（已回落 sans-serif）`, "warn");
      }
    }
    if (usedFontKeys.length) {
      cleanup.push(() => releaseFontFaces(usedFontKeys));
    }

    textCanvas = document.createElement("canvas");
    textCtx = textCanvas.getContext("2d");
    const MAX_TEX = 2048;
    for (const layer of scene.layers) {
      if (!layer.isText) continue;
      try {
        const item: any = {
          layer,
          sandbox: null,
          texName: "__wstext_" + layer.id,
          entry: null,
          lastKey: null as string | null,
          quality,
          hasVisibleEffects: false,
        };
        if (layer.textScript) {
          const textEnv = () => ({
            layer,
            text: layer.text ?? "",
            font: layer.textFont || "",
            pointsize: layer.textPointsize,
            color: layer.textColor,
            angles: layer.angles,
            origin: layer.origin,
            scale: layer.scale,
            visible: layer.visible,
            canvasSize: { width: projW, height: projH },
            timeOfDay: audio.getTimeOfDay(),
            userProperties: liveUserProps,
            shared: textShared,
            storage: sceneStorage,
            audioViews,
            inputView,
            ...timerOpts,
            mediaControl,
            windowTitle: audio.getWindowTitleSnapshot(),
            openUserShortcut: shortcuts.openUserShortcut,
            getLayerText: (name: string) => textLayerText.get(name),
            getSceneLayerById: (id: unknown) => scene.layers.find((l) => l.id === id && !l.destroyed) || null,
            getBoneOverrides,
            getParticleSystems: (target: { id?: number }) =>
              (target && target.id !== undefined && particleSystemsByLayer.get(target.id)) || [],
            onError: (e: unknown, phase?: unknown) => {
              noteScriptIssue(layer, "text", e, phase);
              reportDiag(rt, cfg, `text script '${layer.name}' 失败: ${String((e as Error).message || e).slice(0, 120)}`, "warn");
            },
          });
          const slot = makeScriptSlot(
            layer,
            "text",
            (code) => evalTextScript(code, layer.textScriptProps, textEnv()),
            (sandbox, first) => {
              item.sandbox = sandbox;
              if (first) {
                deferredTextInits.push({ sandbox, layer });
              } else {
                const tir = sandbox.init(layer.text ?? "");
                if (typeof tir === "string") layer.text = tir;
                sandbox.applyUserProperties(liveUserProps);
                if (sandbox.hasMediaHook) registerMediaHook(sandbox);
                registerResizeHook(sandbox);
                if (sandbox.hasAnimEventHook) registerAnimEventSink(layer, { sandbox, kind: "text" });
              }
            },
          );
          slot.swap(layer.textScript);
        }
        textLayerText.set(layer.name || "", String(layer.text ?? ""));
        if (layer.textAnchor !== "center" && layer.size[0] > 0 && layer.size[1] > 0) {
          const a = String(layer.textAnchor || "");
          let sx = 0;
          let sy = 0;
          if (a.includes("left")) sx += 1;
          if (a.includes("right")) sx -= 1;
          if (a.includes("top")) sy -= 1;
          if (a.includes("bottom")) sy += 1;
          if (a === "none") {
            const p = wtext.anchorNonePlacement(layer.textHAlign, layer.textVAlign, layer.size[0], layer.size[1]);
            sx += p.sx;
            sy += p.sy;
          }
          if (sx !== 0 || sy !== 0) {
            layer.textAnchorOffset = [(sx * layer.size[0]) / 2, (sy * layer.size[1]) / 2];
          }
        }
        const em0 = TEXT_EM_SCALE * Math.max(1, layer.textPointsize ?? 1);
        const isTintMask = wtext.textLayerHasTintMask(layer);
        const marginCap = isTintMask ? 8 : 256;
        const anchorSafe = !layer.textAnchor || layer.textAnchor === "center" || layer.textAnchor === "none";
        const hasVisibleEffects = ((layer.effects as Array<{ visible?: boolean }>) || []).some(
          (e) => e && e.visible !== false,
        );
        const hasSelfRefComposite = ((layer.effects as Array<{ visible?: boolean; passes?: Array<{ textures?: unknown[] }> }>) || []).some(
          (e) =>
            !!e &&
            e.visible !== false &&
            (e.passes || []).some((p) =>
              (p.textures || []).some((t) => typeof t === "string" && t.startsWith(`_rt_imageLayerComposite_${layer.id}_`)),
            ),
        );
        item.hasVisibleEffects = hasVisibleEffects;
        const FIXED_GEOMETRY_EFFECT = /hollow_out|geometric_transform|(^|\/)tint(\/|$)/i;
        const hasFixedGeometryEffect = ((layer.effects as Array<{ visible?: boolean; file?: string }>) || []).some(
          (e) => !!e && e.visible !== false && FIXED_GEOMETRY_EFFECT.test(String(e.file || "")),
        );
        item.blocksGeometry = hasFixedGeometryEffect && !hasSelfRefComposite;
        const baseMargin = hasVisibleEffects && !isTintMask ? 0 : Math.min(marginCap, wtext.textCanvasMargin(em0, 0));
        let margin = baseMargin;
        item.boxW = layer.size[0] > 0 ? layer.size[0] : em0 * 4;
        item.boxH = layer.size[1] > 0 ? layer.size[1] : em0 * 1.6;
        if (textCtx && !item.sandbox && anchorSafe && !isTintMask && !item.blocksGeometry) {
          const pts = Math.max(1, layer.textPointsize ?? 1);
          const em = TEXT_EM_SCALE * pts;
          const fontPath = layer.textFont || "";
          const fam = fontPath ? fontFamilies.get(fontPath) || fontPath : "sans-serif";
          textCtx.setTransform(1, 0, 0, 1, 0, 0);
          textCtx.font = `${em}px "${fam}", sans-serif`;
          const met = textCtx.measureText("");
          const fontH = (met.fontBoundingBoxAscent || 0) + (met.fontBoundingBoxDescent || 0);
          const spacing = layer.textSpacing || [0, 0];
          const layout = wtext.layoutText(
            String(layer.text ?? ""),
            {
              boxW: item.boxW,
              boxH: item.boxH,
              pointsize: em,
              lineHeight: (fontH > 0 ? fontH : em * 1.25) + spacing[1],
              spacing,
              padding: layer.textPadding || 0,
              maxwidth: layer.textMaxwidth || 0,
              limitwidth: !!layer.textLimitwidth,
              maxrows: layer.textMaxrows || 0,
              limitrows: !!layer.textLimitrows,
              limituseellipsis: !!layer.textLimituseellipsis,
              halign: layer.textHAlign,
              valign: layer.textVAlign,
              ...(layer.textAnchor === "none" ? anchorNoneRef(layer, item.boxW, item.boxH) : {}),
            },
            (s: string) => textCtx!.measureText(s).width,
          );
          margin = Math.max(margin, wtext.textCanvasMarginGrow(layout, item.boxW, item.boxH, margin));
        }
        item.margin = margin;
        layer.size = [item.boxW + margin * 2, item.boxH + margin * 2];
        item.entry = {
          glTex: rnd.makeTexture(renderer.gl, new Uint8Array([0, 0, 0, 0]), 1, 1),
          width: 1,
          height: 1,
          rg88: false,
        };
        textures.set(item.texName, item.entry);
        layer.textureName = item.texName;
        layer.solid = false;
        textWidgets.push(item);
      } catch (e) {
        console.warn(`文字对象 ${layer.name} 初始化失败: ${(e as Error).message}`);
      }
    }

    if (textWidgets.length > 0) {
      cleanup.push(() => {
        for (const it of textWidgets) {
          try {
            renderer.gl.deleteTexture(it.entry.glTex);
          } catch {}
        }
      });
    }

    const updateTexts = (t: number) => {
      if (!textCtx || !textCanvas) return;
      const tod = audio.getTimeOfDay();
      for (const it of textWidgets) {
        const layer = it.layer;
        let content = String(layer.text ?? "");
        if (it.sandbox) {
          it.sandbox.engine.runtime = t;
          it.sandbox.engine.timeOfDay = tod;
        }
        if (it.sandbox && it.sandbox.hasUpdate) {
          const r = it.sandbox.callUpdate(content);
          if (r !== null && r !== undefined) content = String(r);
          else if (it.sandbox.thisLayer.text) content = String(it.sandbox.thisLayer.text);
        } else if (it.sandbox && typeof it.sandbox.thisLayer?.text === "string") {
          content = String(it.sandbox.thisLayer.text);
        }
        textLayerText.set(layer.name || "", content);
        if (!layer.visible) continue;
        const pts = Math.max(1, it.sandbox ? it.sandbox.thisLayer.pointsize : layer.textPointsize);
        const fontPath = (it.sandbox && it.sandbox.thisLayer.font) || layer.textFont || "";
        const opq = !!layer.textOpaquebackground;
        const bgCol = opq ? (layer.textBackgroundcolor || [0, 0, 0]).join(",") : "";
        const fgKey = opq
          ? `${(layer.textColor || layer.color || []).join(",")}\u0000${layer.alpha}\u0000${bgCol}`
          : "";
        const key = `${content}\u0000${pts}\u0000${fontPath}\u0000${layer.textCastshadow}\u0000${layer.textMaxwidth || 0}\u0000${layer.textLimitwidth ? 1 : 0}\u0000${layer.textMaxrows || 0}\u0000${layer.textLimitrows ? 1 : 0}\u0000${layer.textLimituseellipsis ? 1 : 0}\u0000${fgKey}`;
        if (it.lastKey === key) continue;
        it.lastKey = key;
        try {
          if (!it.canvas) {
            it.canvas = document.createElement("canvas");
            it.ctx = it.canvas.getContext("2d");
          }
          const ctx = it.ctx;
          const twCanvas = it.canvas;
          const em = TEXT_EM_SCALE * pts;
          const bw = it.boxW;
          const bh = it.boxH;
          const sx = Math.abs(layer.scale[0] || 1);
          const sy = Math.abs(layer.scale[1] || 1);
          const fam = fontPath ? fontFamilies.get(fontPath) || fontPath : "sans-serif";
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.font = `${em}px "${fam}", sans-serif`;
          const met = ctx.measureText("");
          const fontH = (met.fontBoundingBoxAscent || 0) + (met.fontBoundingBoxDescent || 0);
          const spacing = layer.textSpacing || [0, 0];
          const layout = wtext.layoutText(
            content,
            {
              boxW: bw,
              boxH: bh,
              pointsize: em,
              lineHeight: (fontH > 0 ? fontH : em * 1.25) + spacing[1],
              spacing,
              padding: layer.textPadding || 0,
              maxwidth: layer.textMaxwidth || 0,
              limitwidth: !!layer.textLimitwidth,
              maxrows: layer.textMaxrows || 0,
              limitrows: !!layer.textLimitrows,
              limituseellipsis: !!layer.textLimituseellipsis,
              halign: layer.textHAlign,
              valign: layer.textVAlign,
              ...(layer.textAnchor === "none" ? anchorNoneRef(layer, bw, bh) : {}),
            },
            (s: string) => ctx.measureText(s).width,
          );
          let M: number = it.margin;
          const anchorSafe = !layer.textAnchor || layer.textAnchor === "center" || layer.textAnchor === "none";
          if (!wtext.textLayerHasTintMask(layer) && anchorSafe && !it.blocksGeometry) {
            const grow = wtext.textCanvasMarginGrow(layout, bw, bh, M);
            if (!!it.sandbox?.hasMediaHook && wtext.shouldGrowMediaPlaceholder(bw, bh, true)) {
              layer.size[0] = bw + grow * 2;
              layer.size[1] = bh + grow * 2;
            } else if (grow > M) {
              layer.size[0] = bw + grow * 2;
              layer.size[1] = bh + grow * 2;
            }
            if (grow !== M) {
              it.margin = grow;
              M = grow;
            }
          }
          if (!it.clipReported) {
            const ink = wtext.inkOverflow(layout, bw, bh);
            const over = Math.max(ink[0], ink[1], ink[2], ink[3]) - M;
            if (over > 2) {
              it.clipReported = true;
              const rec = {
                name: String(layer.name ?? ""),
                over: Math.round(over),
                text: String(content).slice(0, 24),
              };
              const list = ((rt as { textClip?: typeof rec[] }).textClip ??= []);
              list.push(rec);
              reportDiag(rt, cfg, `文字被画布裁切：${rec.name || "(无名)"} 溢出 ${rec.over}px：「${rec.text}」`, "warn");
            }
          }
          let cw = Math.max(1, Math.round(layer.size[0] * sx * it.quality));
          let ch = Math.max(1, Math.round(layer.size[1] * sy * it.quality));
          const shrink = Math.min(1, MAX_TEX / Math.max(cw, ch));
          cw = Math.max(1, Math.round(cw * shrink));
          ch = Math.max(1, Math.round(ch * shrink));
          if (twCanvas.width !== cw || twCanvas.height !== ch) {
            twCanvas.width = cw;
            twCanvas.height = ch;
          } else {
            ctx.clearRect(0, 0, cw, ch);
          }
          const fontCss = `${em}px "${fam}", sans-serif`;
          const k = Math.min(cw / layer.size[0], ch / layer.size[1]);
          ctx.setTransform(k, 0, 0, k, 0, 0);
          ctx.translate(M, M);
          wtext.drawTextLayer(ctx, layout, {
            font: fontCss,
            color: opq ? (layer.textColor || layer.color || [1, 1, 1]) : [1, 1, 1],
            alpha: opq ? layer.alpha : 1,
            brightness: 1,
            spacing,
            pointsize: em,
            opaquebackground: opq,
            backgroundcolor: layer.textBackgroundcolor,
            backgroundbrightness: 1,
            castshadow: !!layer.textCastshadow,
          });
          const entry = it.entry;
          renderer.gl.bindTexture(renderer.gl.TEXTURE_2D, entry.glTex);
          if (it.upW === cw && it.upH === ch) {
            renderer.gl.texSubImage2D(renderer.gl.TEXTURE_2D, 0, 0, 0, renderer.gl.RGBA, renderer.gl.UNSIGNED_BYTE, twCanvas);
          } else {
            renderer.gl.texImage2D(renderer.gl.TEXTURE_2D, 0, renderer.gl.RGBA, renderer.gl.RGBA, renderer.gl.UNSIGNED_BYTE, twCanvas);
            it.upW = cw;
            it.upH = ch;
          }
          entry.width = cw;
          entry.height = ch;
        } catch (e) {
          console.warn(`文字对象 ${layer.name} 绘制失败: ${(e as Error).message}`);
          it.lastKey = null;
        }
      }
    };

    rt.sceneTextUpdate = updateTexts;
    (window as unknown as Record<string, unknown>).__textWidgets = textWidgets;
    reportDiag(
      rt,
      cfg,
      `text widgets: ${textWidgets.length} (scripts ${textWidgets.filter((i) => i.sandbox).length}, ` +
        `fonts ${fontFamilies.size}, quality ${quality.toFixed(2)})` +
        (missingFonts.length ? ` —— 字体缺失 ${missingFonts.length} 个（已回落 sans-serif）：${missingFonts.join(", ")}` : ""),
      "info",
    );
  }
  if (bridge.isDisposed()) return null;

  return {
    mdlItems,
    puppetPrevFrames,
    getBoneOverrides,
    attachFollows,
    transformDirty,
    refreshRuntimeCamera,
    textWidgets,
    textLayerText,
    textShared,
    deferredTextInits,
    sceneFog,
  };
}
