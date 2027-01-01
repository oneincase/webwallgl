// Stage 3: Texture footprint planning, local/system/thumbnail textures, image & effect texture loading,
// builtin material tint folding, progressive fade-in preview, program prewarm, and auto-ortho bounds.
import { bakeCacheKey, bitmapToPngBlob, shouldBakeEmbedded } from "../bake-cache";
import { classifyDiag } from "../diag-level";
import { countJobSettle, fadeOpacityOf } from "../fade-in";
import { ensureLocalAsset, getLocalAssetPixel, installLocalAssets, localAssetsSourceId } from "../local-assets";
import { rasterizeArtwork, sampleArtworkPalette } from "../live-system";
import {
  footprintTarget,
  isSmallTexture,
  layerFootprintPx,
  looksOpaque as looksOpaquePure,
  pickMipLevel as pickMipLevelPure,
  resourcesOff,
  scaleFrames,
  targetLong,
  texResScale,
} from "../resource-scale";
import {
  effectiveDpr,
  normalizeFit,
  occlPaused,
  readText,
  reportDiag,
  resourceScaleFor,
  resourceScaleForNormal,
} from "../shell";
import { decodeTexImageBitmap, resampleRgba } from "../tex-decode";
import { SKIP_TEXT } from "../types";
import { createLoopingVideo } from "../video-loop";
import { eff, gtex, media, patTex, ptex, rnd, scn, sysTex, tex } from "../vendor";
import { WE_BUILTIN_SHADERS } from "../../vendor/we-scene/shaders-builtin";
import { coverContentBounds } from "../../vendor/we-scene/render/math.js";
import type { AssetsStage } from "./assets";
import type { AudioMediaStage } from "./audio";
import {
  debugGlobals,
  matTintNum,
  type RuntimeLayer,
  type RuntimeMaterialDoc,
  type RuntimeModelDoc,
} from "./stage-types";

/** 按当前材质常量值重算图层字段（装配期一次 + 每次热更） */
export function applyBuiltinMatTint(layer: RuntimeLayer): void {
  const mt = layer && layer.matTint;
  const base = layer && layer.tintBase;
  if (!mt || !base) return;
  const tr = matTintNum(mt.color, 0, 1);
  const tg = matTintNum(mt.color, 1, 1);
  const tb = matTintNum(mt.color, 2, 1);
  const tBright = matTintNum(mt.brightness, 0, 1);
  const tAlpha = matTintNum(mt.alpha, 0, 1);
  layer.color = [base.color[0] * tr, base.color[1] * tg, base.color[2] * tb];
  layer.brightness = base.brightness * tBright;
  layer.alpha = base.alpha * tAlpha;
}

/**
 * 官方 `genericimage.frag` 永不读取 `g_Color4`；`genericimage2.frag` 仅在定义 `VERSION`
 * combo（`>= 2`）时才乘 `g_Color4`，缺省走 `#ifndef VERSION` 分支（只乘 `g_Brightness`
 * 与 `g_UserAlpha`）。旧版场景若 `scene.json` 残留 `color: "0 0 0"`，官方 WE 不会变黑。
 */
export function materialIgnoresLayerColor(material: RuntimeMaterialDoc | null): boolean {
  const pass0 = material?.passes?.[0];
  if (!pass0) return false;
  const sh = typeof pass0.shader === "string" ? pass0.shader.toLowerCase() : "";
  if (sh === "genericimage") return true;
  if (sh !== "genericimage2") return false;
  const combos = pass0.combos;
  if (combos && typeof combos === "object") {
    for (const k of Object.keys(combos)) {
      if (k.toLowerCase() === "version") {
        const ver = Number(combos[k]);
        return !Number.isFinite(ver) || ver < 2;
      }
    }
  }
  return true;
}

/** 把 `generic4` / v1 `genericimage*` 材质常量折入图层自身字段（保留 `tintBase` 供热更重折） */
export function attachBuiltinMatTint(layer: RuntimeLayer, material: RuntimeMaterialDoc | null, allowTint = true): void {
  if (!allowTint) return;
  if (!layer || layer.matTint) return;
  const pass0 = material && material.passes && material.passes[0];
  if (!pass0) return;
  const cv = pass0.constantshadervalues;
  if (!cv || typeof cv !== "object") return;
  const sh = String(pass0.shader || "");
  let ver: number | null = null;
  const combos = pass0.combos || {};
  for (const k of Object.keys(combos)) {
    if (k.toLowerCase() === "version") ver = Number(combos[k]);
  }
  const v1 = ver === null || ver < 2;
  let allow: string[] = [];
  if (sh === "generic4") allow = ["color", "alpha", "brightness"];
  else if (v1 && /^generic(image)?[123]?$/i.test(sh)) allow = ["alpha", "brightness"];
  if (!allow.length) return;
  const nodes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cv)) {
    const kl = k.toLowerCase();
    if (allow.includes(kl)) nodes[kl] = v;
  }
  if (!Object.keys(nodes).length) return;
  layer.tintBase = {
    color: [layer.color?.[0] ?? 1, layer.color?.[1] ?? 1, layer.color?.[2] ?? 1],
    alpha: layer.alpha === undefined ? 1 : layer.alpha,
    brightness: layer.brightness === undefined ? 1 : layer.brightness,
  };
  layer.matTint = nodes;
  applyBuiltinMatTint(layer);
}

export type TexturesStage = {
  textures: Map<string, any>;
  markSpriteTex: (name: unknown) => void;
  loadTex: (name: string) => Promise<any | null>;
  uploadThumbnailBitmap: (bmp: ImageBitmap | HTMLImageElement, w: number, h: number) => any;
  propTexSlots: Set<string>;
  refreshPropTexture: (name: string) => Promise<void>;
  prewarmPrograms: Promise<void> | null;
  resScaleBase: number;
  resScaleNormal: number;
};

/**
 * Mount Stage 3: scan image footprints, install local assets & system util textures,
 * attach liveSystem thumbnails, decode/bake layer/effect textures, run optional fade-in preview,
 * and prewarm shader programs.
 */
export async function mountTexturesStage(assets: AssetsStage, audio: AudioMediaStage): Promise<TexturesStage> {
  const {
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
    scene,
    registerMaterialDoc,
    readMaterialDoc,
    liveUserProps,
    renderer,
    lateHooks,
  } = assets;
  const { simMedia, mediaSim } = audio;

  const tintEnabled = () => !(hooksOn() && debugGlobals().__noBuiltinMatTint);
  lateHooks.applyBuiltinMatTint = applyBuiltinMatTint;

  // [S4] 图层足迹表
  const FOOTPRINT_SAFETY = 1.15;
  const texFootprint = new Map<string, number>();
  {
    const general = scene.general ?? null;
    const ortho = general?.orthogonalprojection ?? null;
    const viewW = Number(ortho?.width) || 0;
    const viewH = Number(ortho?.height) || 0;
    const explicitOrtho = viewW > 0 && viewH > 0 && ortho?.auto !== true;
    const dpr = effectiveDpr(rt, cfg) || 1;
    const canvasDeviceW = (c.clientWidth || window.innerWidth || 1280) * dpr;
    const canvasDeviceH = (c.clientHeight || window.innerHeight || 720) * dpr;
    if (explicitOrtho) {
      const fctx = { canvasDeviceW, canvasDeviceH, viewW, viewH, safety: FOOTPRINT_SAFETY };
      for (const layer of scene.layers) {
        if (!layer || layer.destroyed || !layer.visible) continue;
        const img = layer.image || layer.model;
        if (!img) continue;
        let model: RuntimeModelDoc | null = null;
        try {
          if (eff.BUILTIN_MODELS[img]) model = eff.BUILTIN_MODELS[img] as RuntimeModelDoc;
          else {
            const me = await readAsset(img);
            if (me) model = JSON.parse(readText(me)) as RuntimeModelDoc;
          }
        } catch {
          model = null;
        }
        if (!model || model.meshes || model.puppet) continue;
        const matPath = model.material;
        if (!matPath) continue;
        const matEntry = await readAsset(matPath);
        if (!matEntry) continue;
        let names: string[] = [];
        try {
          const mat = readMaterialDoc(matEntry) as RuntimeMaterialDoc | null;
          names = (mat?.passes || []).flatMap((p) => (Array.isArray(p?.textures) ? p.textures.map(String) : []));
        } catch {
          names = [];
        }
        const szRaw = (layer.size || [0, 0]) as [number, number];
        const sz: [number, number] =
          Math.abs(Number(szRaw[0])) > 0 && Math.abs(Number(szRaw[1])) > 0
            ? [Number(szRaw[0]), Number(szRaw[1])]
            : [Number(model.width || 0), Number(model.height || 0)];
        if (!(Math.abs(sz[0]) > 0) || !(Math.abs(sz[1]) > 0)) continue;
        const sc = (layer.scale || [1, 1, 1]) as [number, number, number];
        const animated = !!(layer.sizeAnimation || layer.scaleAnimation || layer.animationlayers?.length);
        const need = layerFootprintPx(
          sz,
          [Number(sc[0] ?? 1), Number(sc[1] ?? 1)],
          Number((layer.angles || [0, 0, 0])[2] || 0),
          { ...fctx, safety: FOOTPRINT_SAFETY * (animated ? 1.4 : 1) },
        );
        if (!(need > 0)) continue;
        for (const nm of names) {
          if (typeof nm !== "string" || !nm || nm.startsWith("util/") || nm.startsWith("_rt_")) continue;
          const prev = texFootprint.get(nm) || 0;
          if (need > prev) texFootprint.set(nm, need);
        }
      }
      reportDiag(
        rt,
        cfg,
        `[S4] 图层足迹表 ${texFootprint.size} 个贴图（视口 ${viewW}x${viewH} 世界 → 画布 ${Math.round(canvasDeviceW)}x${Math.round(canvasDeviceH)} 设备像素，safety=${FOOTPRINT_SAFETY}）`,
        "info",
      );
    } else {
      reportDiag(rt, cfg, "[S4] 正交投影非显式（auto/透视）：跳过图层足迹模型，回退到全局档位", "warn");
    }
  }

  const textures = new Map<string, any>();
  cleanup.push(() => {
    for (const entry of textures.values()) {
      try {
        entry?.videoCtl?.stop?.();
      } catch {}
    }
  });

  const resOff = resourcesOff();
  const resScaleBase = resourceScaleFor(rt, cfg);
  const resScaleNormal = resourceScaleForNormal(rt, cfg);
  const mem = {
    texCount: 0,
    cpuDecoded: 0,
    cpuReleased: 0,
    gpuUploaded: 0,
    compressed: 0,
    r8Native: 0,
    framesScaled: [] as string[],
    scaled: [] as Array<{ name: string; how: string; from: string; to: string }>,
    textures: [] as Array<{ name: string; size: string; scale: number; level: number; native?: number; need?: number; target?: number }>,
    pkgBytes: 0,
  };
  const texR8On = (() => {
    if (typeof location === "undefined") return true;
    const q = new URLSearchParams(location.search).get("texr8");
    return !(q === "0" || q === "off" || q === "native");
  })();
  const texCompressOn = (() => {
    if (typeof location === "undefined") return true;
    const q = new URLSearchParams(location.search).get("texcompress");
    return !(q === "0" || q === "off" || q === "native");
  })();
  const screenLongEdge = (): number => {
    const dpr = effectiveDpr(rt, cfg) || 1;
    const w = (c.clientWidth || window.innerWidth || 1280) * dpr;
    const h = (c.clientHeight || window.innerHeight || 720) * dpr;
    return Math.max(w, h);
  };
  const spriteTexNames = new Set<string>();
  const markSpriteTex = (name: unknown): void => {
    if (typeof name === "string" && name && !name.startsWith("util/") && !name.startsWith("_rt_")) {
      spriteTexNames.add(name);
    }
  };
  const hasSpriteTexFrames = (parsedTex: any, texName?: string): boolean => {
    if (!parsedTex?.frames?.list?.length) return false;
    return !texName || spriteTexNames.has(texName);
  };
  const normalizedResScale = (name: string): number => texResScale(name, resScaleBase, resScaleNormal);
  const texNativeLong = (parsedTex: any, texName?: string): number => {
    const im0 = parsedTex?.images?.[0]?.[0];
    const hasFrames = hasSpriteTexFrames(parsedTex, texName);
    return hasFrames
      ? Math.max(Number(im0?.width || 0), Number(im0?.height || 0))
      : Math.max(Number(parsedTex?.width || 0), Number(parsedTex?.height || 0), 0) ||
          Math.max(Number(im0?.width || 0), Number(im0?.height || 0));
  };
  const classifyTexHeader = (parsedTex: any): any => {
    const im = parsedTex?.images?.[0]?.[0];
    if (!im) throw new Error("无图像数据");
    const w = Number(im.width || 0);
    const h = Number(im.height || 0);
    if (parsedTex?.isVideo) return { width: w, height: h, video: im.data };
    const fif = parsedTex?.freeImageFormat;
    if (fif === tex.FIF.PNG) return { width: w, height: h, png: im.data };
    if (fif !== tex.FIF.UNKNOWN) return { width: w, height: h, image: im.data, fif };
    return { width: Number(parsedTex?.width || w), height: Number(parsedTex?.height || h) };
  };
  const texTargetLong = (R: number, parsedTex: any, texName: string, noScale: boolean): number => {
    const native = texNativeLong(parsedTex, texName);
    if (resOff || noScale) return native;
    const cap = targetLong(native, R);
    const need = texFootprint.get(texName) || 0;
    return footprintTarget(cap, native, need);
  };
  const pickMipLevel = (parsedTex: any, target: number, _R: number, texName: string, noScale: boolean): number => {
    if (resOff || noScale) return 0;
    const image = parsedTex?.images?.[0];
    if (!image) return 0;
    const im0 = image[0];
    const hasFrames = hasSpriteTexFrames(parsedTex, texName);
    const contentLong = hasFrames
      ? Math.max(Number(im0?.width || 0), Number(im0?.height || 0))
      : Math.max(Number(parsedTex?.width || 0), Number(parsedTex?.height || 0), 0) ||
          Math.max(Number(im0?.width || 0), Number(im0?.height || 0));
    const sizes = image.map((m: any, i: number) =>
      hasFrames ? Math.max(Number(m.width || 0), Number(m.height || 0)) : Math.max(1, Math.round(contentLong / 2 ** i)),
    );
    const fp = texFootprint.get(texName) || 0;
    const needFloor = fp > 0 ? Math.round(fp) : Math.max(64, Math.round(screenLongEdge()));
    return pickMipLevelPure(sizes, target, needFloor);
  };
  const shrinkDecoded = (m: any, target: number): any => {
    const long = Math.max(Number(m.width || 0), Number(m.height || 0));
    if (!target || long <= target * 1.1) return m;
    const k = target / long;
    return resampleRgba(m, Math.max(1, Math.round(m.width * k)), Math.max(1, Math.round(m.height * k)));
  };
  const scaleViaBitmap = async (m: { width: number; height: number; rgba: Uint8Array }, w: number, h: number) => {
    const cv = document.createElement("canvas");
    cv.width = m.width;
    cv.height = m.height;
    const ctx = cv.getContext("2d", { alpha: true, willReadFrequently: false });
    if (!ctx) return null;
    ctx.putImageData(new ImageData(new Uint8ClampedArray(m.rgba.buffer, m.rgba.byteOffset, m.rgba.length), m.width, m.height), 0, 0);
    const cv2 = document.createElement("canvas");
    cv2.width = w;
    cv2.height = h;
    const ctx2 = cv2.getContext("2d", { alpha: true });
    if (!ctx2) return null;
    ctx2.imageSmoothingEnabled = true;
    ctx2.imageSmoothingQuality = "high";
    ctx2.drawImage(cv, 0, 0, w, h);
    try {
      return await createImageBitmap(cv2, { premultiplyAlpha: "none" });
    } catch {
      return null;
    }
  };
  mem.pkgBytes =
    sceneSrc.mode === "pkg"
      ? Number((parsedPkg as { fileSize?: number })?.fileSize || 0)
      : Number(sceneDir?.bytes?.() ?? 0);

  {
    let st: Awaited<ReturnType<typeof installLocalAssets>> = null;
    try {
      st = await installLocalAssets(cfg.localAssets);
    } catch (e) {
      reportDiag(rt, cfg, `local assets 装载失败（忽略）：${(e as Error)?.message}`, "warn");
    }
    if (st) {
      reportDiag(
        rt,
        cfg,
        `local assets: ${st.loaded}/${st.requested} tex（util ${st.util} / particle ${st.particle}）` +
          ` ${(st.bytes / 1e6).toFixed(1)}MB ${st.ms}ms source=${st.source} mode=${st.mode}` +
          (st.failed ? ` failed=${st.failed}` : ""),
        "info",
      );
    } else if (localAssetsSourceId()) {
      reportDiag(
        rt,
        cfg,
        `local assets: fonts-only source=${localAssetsSourceId()}（贴图通路未启用，公共贴图走程序化复刻）`,
        "info",
      );
    }
  }

  for (const sysName of sysTex.SYSTEM_UTIL_TEXTURES) {
    const t = sysTex.buildSystemUtilTexture(sysName);
    if (!t) continue;
    const opts = { wrap: "repeat" };
    textures.set(
      sysName,
      sysTex.isNomipSystemTexture(sysName)
        ? {
            glTex: rnd.makeTexture(renderer.gl, t.rgba, t.width, t.height, null, opts),
            width: t.width,
            height: t.height,
            rg88: false,
            mips: null,
            clampUvs: t.clampUvs === true,
          }
        : {
            glTex: rnd.makeTextureMip(renderer.gl, [t], false, opts),
            width: t.width,
            height: t.height,
            rg88: false,
            mips: [t],
            clampUvs: t.clampUvs === true,
          },
    );
  }

  const pendingInstanceMedia: Array<{ layer: any; name: string }> = [];
  const bindPendingInstanceMedia = () => {
    for (let i = pendingInstanceMedia.length - 1; i >= 0; i--) {
      const { layer, name } = pendingInstanceMedia[i];
      if (!textures.has(name)) continue;
      layer.textureName = name;
      layer.solid = false;
      pendingInstanceMedia.splice(i, 1);
    }
  };

  {
    const mkThumb = (track: any) => {
      const img = media.renderThumbnail(track, 512);
      return {
        glTex: rnd.makeTextureMip(renderer.gl, [img], false),
        width: img.width,
        height: img.height,
        rg88: false,
        mips: [img],
        generated: true,
      };
    };
    const tracks = simMedia.tracks || [];
    if (tracks.length && mediaSim.enabled) {
      textures.set("$mediaThumbnail", mkThumb(tracks[0]));
      textures.set("$mediaPreviousThumbnail", mkThumb(tracks[tracks.length - 1]));
    }
  }

  const uploadThumbnailBitmap = (bmp: ImageBitmap | HTMLImageElement, w: number, h: number) => {
    const raster = rasterizeArtwork(bmp, w, h, 512);
    const palette = sampleArtworkPalette(bmp, w, h);
    const gl = renderer.gl as WebGL2RenderingContext;

    const cur = textures.get("$mediaThumbnail");
    const curIsPlaceholder = !!cur?.generated;
    if (cur && !curIsPlaceholder) textures.set("$mediaPreviousThumbnail", cur);

    const existing = textures.get("$mediaThumbnail");
    if (existing?.glTex) {
      gl.bindTexture(gl.TEXTURE_2D, existing.glTex);
      gl.texImage2D(
        gl.TEXTURE_2D, 0, gl.RGBA, raster.width, raster.height, 0,
        gl.RGBA, gl.UNSIGNED_BYTE, raster.rgba,
      );
      gl.generateMipmap(gl.TEXTURE_2D);
      existing.width = raster.width;
      existing.height = raster.height;
      existing.mips = [raster];
      existing.generated = false;
    } else {
      textures.set("$mediaThumbnail", {
        glTex: rnd.makeTextureMip(gl, [raster], false),
        width: raster.width,
        height: raster.height,
        rg88: false,
        mips: [raster],
        generated: false,
      });
    }
    if (curIsPlaceholder) {
      const prev = textures.get("$mediaPreviousThumbnail");
      if (prev?.glTex) {
        gl.bindTexture(gl.TEXTURE_2D, prev.glTex);
        gl.texImage2D(
          gl.TEXTURE_2D, 0, gl.RGBA, raster.width, raster.height, 0,
          gl.RGBA, gl.UNSIGNED_BYTE, raster.rgba,
        );
        gl.generateMipmap(gl.TEXTURE_2D);
        prev.width = raster.width;
        prev.height = raster.height;
        prev.mips = [raster];
        prev.generated = false;
      }
    }
    bindPendingInstanceMedia();
    return palette;
  };

  await audio.attachLiveSystem({ textures, uploadThumbnailBitmap, bindPendingInstanceMedia });

  const texInflight = new Map<string, Promise<any | null>>();
  const propTexSlots = new Set<string>();
  const propTexLoadedValue = new Map<string, string>();

  const loadWallpaperFile = async (relPath: string): Promise<any | null> => {
    const rel = String(relPath || "").replace(/^\/+/, "");
    if (!rel || /\.\.\//.test(rel)) return null;
    const url = `${source.key}/${rel.split("/").map(encodeURIComponent).join("/")}`;
    const isGif = /\.gif(\?|$)/i.test(rel);
    try {
      if (isGif) {
        const img = new Image();
        img.decoding = "async";
        const ready = new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("decode fail"));
        });
        img.src = url;
        await ready;
        const w = img.naturalWidth || 1;
        const h = img.naturalHeight || 1;
        const entry = {
          glTex: rnd.makeTexture(renderer.gl, new Uint8Array([0, 0, 0, 0]), 1, 1),
          width: w,
          height: h,
          rg88: false,
          animatedImage: img,
          generated: false,
        };
        reportDiag(rt, cfg, `user file tex '${rel}': ${w}x${h} (gif, animated)`, "info");
        return entry;
      }
      const res = await fetch(url, { signal: pkgAbort?.signal });
      if (!res.ok) return null;
      const bmp = await decodeTexImageBitmap(await res.blob(), null, 0, 0, 1);
      if (!bmp) return null;
      const entry = {
        glTex: rnd.makeTexture(renderer.gl, null, 0, 0, bmp),
        width: bmp.width,
        height: bmp.height,
        rg88: false,
        generated: false,
      };
      reportDiag(rt, cfg, `user file tex '${rel}': ${bmp.width}x${bmp.height}`, "info");
      return entry;
    } catch (e) {
      reportDiag(rt, cfg, `user file tex '${rel}' 失败：${(e as Error)?.message}`, "warn");
      return null;
    }
  };

  const loadTexInner = async (name: string): Promise<any | null> => {
    let noScale = false;
    if (textures.has(name)) return textures.get(name);
    {
      const uv = (liveUserProps as Record<string, unknown> | null)?.[name];
      if (typeof uv === "string" && uv && /\.[a-z0-9]{2,5}$/i.test(uv) && uv.includes("/")) {
        const fileEntry = await loadWallpaperFile(uv);
        if (fileEntry) {
          textures.set(name, fileEntry);
          return fileEntry;
        }
      }
    }
    let texEntry = await readAsset(`materials/${name}.tex`);
    if (!texEntry && !/^(particle|util|gradient|pattern|lut|cookie)\//.test(name)) {
      const mp4 = await readAsset(`materials/${name}.mp4`);
      if (mp4) {
        const { mp4Size, encodeTexVideo } = await import("../../vendor/we-scene/pkg/tex-write.js");
        const size = mp4Size(mp4);
        if (size) {
          texEntry = encodeTexVideo({ bytes: mp4, width: size.width, height: size.height });
          reportDiag(rt, cfg, `tex '${name}': 包内无 .tex，回退源视频 materials/${name}.mp4（${size.width}x${size.height}）`, "info");
        }
      }
    }
    if (!texEntry) {
      if (!/^(particle|util|gradient|pattern|lut|cookie)\//.test(name)) {
        for (const ext of ["png", "jpg", "jpeg"]) {
          const imgEntry = await readAsset(`materials/${name}.${ext}`);
          if (!imgEntry) continue;
          try {
            const bmp = await decodeTexImageBitmap(new Blob([imgEntry]), null, 0, 0, 1);
            if (bmp) {
              const entry = {
                glTex: rnd.makeTexture(renderer.gl, null, 0, 0, bmp),
                width: bmp.width,
                height: bmp.height,
                rg88: false,
                generated: false,
              };
              reportDiag(
                rt,
                cfg,
                `tex '${name}': 包内无 .tex，回退源图 materials/${name}.${ext}（${bmp.width}x${bmp.height}）`,
                "info",
              );
              textures.set(name, entry);
              return entry;
            }
          } catch (e) {
            reportDiag(rt, cfg, `tex '${name}' 源图回退失败：${(e as Error)?.message}`, "warn");
          }
        }
      }
      await ensureLocalAsset(name);
      if (
        !ptex.isBuiltinParticleTextureName(name) &&
        !patTex.isBuiltinPatternTextureName(name) &&
        !gtex.isBuiltinGradientTextureName(name)
      ) {
        const localPx = getLocalAssetPixel(name);
        if (localPx) {
          const clampUvs = localPx.clampUvs === true || ptex.isBuiltinClampUvsName(name);
          const localEntry: any = {
            glTex: rnd.makeTextureMip(
              renderer.gl,
              [{ width: localPx.width, height: localPx.height, rgba: localPx.rgba }],
              false,
              clampUvs ? undefined : { wrap: "repeat" },
            ),
            width: localPx.width,
            height: localPx.height,
            rg88: false,
            albedoR8: localPx.format === 9,
            mips: [{ width: localPx.width, height: localPx.height, rgba: localPx.rgba }],
            clampUvs,
            packedNormal: ptex.isPackedNormalTexture(localPx),
            frames: localPx.frames,
          };
          textures.set(name, localEntry);
          return localEntry;
        }
      }
      if (ptex.isBuiltinParticleTextureName(name)) {
        const gen = ptex.buildBuiltinParticleTexture(name);
        if (gen) {
          const genEntry = {
            glTex: rnd.makeTextureMip(renderer.gl, [gen], false),
            width: gen.width,
            height: gen.height,
            rg88: false,
            mips: [gen],
            generated: true,
            clampUvs: gen.clampUvs === true || ptex.isBuiltinClampUvsName(name),
          };
          textures.set(name, genEntry);
          return genEntry;
        }
      }
      if (!textures.has(name) && patTex.isBuiltinPatternTextureName(name)) {
        const gen = patTex.buildBuiltinPatternTexture(name);
        if (gen) {
          const genEntry = {
            glTex: rnd.makeTextureMip(renderer.gl, [gen], false, { wrap: "repeat" }),
            width: gen.width,
            height: gen.height,
            rg88: false,
            mips: [gen],
            generated: true,
            clampUvs: false,
          };
          textures.set(name, genEntry);
          return genEntry;
        }
      }
      if (!textures.has(name) && gtex.isBuiltinGradientTextureName(name)) {
        const gen = gtex.buildBuiltinGradientTexture(name);
        if (gen) {
          const genEntry = {
            glTex: rnd.makeTextureMip(renderer.gl, [gen], false, { wrap: "repeat" }),
            width: gen.width,
            height: gen.height,
            rg88: false,
            mips: [gen],
            generated: true,
          };
          textures.set(name, genEntry);
          return genEntry;
        }
      }
      return null;
    }

    const parsedTex = tex.parseTex(texEntry, { name: `materials/${name}.tex` });
    if (!parsedTex.isVideo && parsedTex.images && parsedTex.images.length > 1 && !hasSpriteTexFrames(parsedTex, name)) {
      const contentW = parsedTex.textureWidth || parsedTex.width;
      const contentH = parsedTex.textureHeight || parsedTex.height;
      if (contentW > 0 && contentH > 0 && contentW * contentH <= 4096 * 4096) {
        const gl = renderer.gl as WebGL2RenderingContext;
        const frameData: Uint8Array[] = [];
        try {
          for (const img of parsedTex.images) {
            const m0 = img[0];
            if (!m0 || m0.data === undefined || m0.compression !== 0) throw new Error("skip");
            const rowBytes = m0.width * 4;
            const cropped = new Uint8Array(contentW * contentH * 4);
            for (let y = 0; y < contentH; y++) {
              cropped.set(
                m0.data.subarray(y * rowBytes, y * rowBytes + contentW * 4),
                y * contentW * 4,
              );
            }
            frameData.push(cropped);
          }
        } catch {
          frameData.length = 0;
        }
        if (frameData.length > 1) {
          const glTex = rnd.makeTexture(gl, frameData[0], contentW, contentH, null);
          let idx = 0;
          const timer = window.setInterval(() => {
            if (bridge.isDisposed() || rt.paused) return;
            idx = (idx + 1) % frameData.length;
            gl.bindTexture(gl.TEXTURE_2D, glTex);
            gl.texSubImage2D(
              gl.TEXTURE_2D,
              0,
              0,
              0,
              contentW,
              contentH,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              frameData[idx],
            );
          }, 100);
          (rt.wallpaperDisposers ??= []).push(() => window.clearInterval(timer));
          cleanup.push(() => window.clearInterval(timer));
          const entry: any = {
            glTex,
            width: contentW,
            height: contentH,
            rg88: false,
            generated: true,
          };
          entry.declaredWidth = parsedTex.textureWidth;
          entry.declaredHeight = parsedTex.textureHeight;
          textures.set(name, entry);
          reportDiag(
            rt,
            cfg,
            `tex '${name}': animated multi-image, ${frameData.length} frames @ ${contentW}x${contentH}`,
            "info",
          );
          return entry;
        }
      }
    }

    const m = classifyTexHeader(parsedTex);
    const rg88 = parsedTex.format === 8;
    let entry: any = null;
    if (m.video !== undefined) {
      const url = URL.createObjectURL(new Blob([m.video], { type: "video/mp4" }));
      const pair = createLoopingVideo(url, {
        muted: true,
        renderDpr: effectiveDpr(rt, cfg),
        maxW: c.clientWidth || window.innerWidth || 1,
        maxH: c.clientHeight || window.innerHeight || 1,
      });
      for (const v of [pair.active, pair.standby]) {
        v.style.cssText =
          "position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0;pointer-events:none";
        document.body.appendChild(v);
        (rt.videoTextures ??= []).push(v);
      }
      (rt.objectUrls ??= []).push(url);
      (rt.videoPairs ??= []).push(pair);
      pair.active.addEventListener("loadedmetadata", () => {
        reportDiag(rt, cfg, `video tex '${name}': ${pair.active.videoWidth}x${pair.active.videoHeight}`, "info");
      });
      pair.active.addEventListener("error", () => {
        reportDiag(rt, cfg, `video tex '${name}' ERROR: ${pair.active.error?.code}`, "warn");
      });
      const endedCbs: Array<() => void> = [];
      const bindEnded = (el: HTMLVideoElement) => {
        for (const cb of endedCbs) el.addEventListener("ended", cb);
      };
      const videoCtl = {
        play: () => {
          if (bridge.isDisposed()) return;
          pair.resume();
        },
        pause: () => pair.pause(),
        stop: () => {
          pair.pause();
          try {
            pair.active.currentTime = 0;
          } catch {}
        },
        isPlaying: () => !pair.active.paused && !pair.active.ended,
        duration: () => (Number.isFinite(pair.active.duration) ? pair.active.duration : 0),
        getCurrentTime: () => pair.active.currentTime || 0,
        setCurrentTime: (t: number) => {
          try {
            pair.active.currentTime = t;
          } catch {}
        },
        getRate: () => pair.active.playbackRate || 1,
        setRate: (r: number) => {
          pair.active.playbackRate = r;
          pair.standby.playbackRate = r;
        },
        getLoop: () => pair.active.loop,
        setLoop: (v: boolean) => {
          pair.active.loop = v;
          pair.standby.loop = v;
        },
        addEndedCallback: (cb: () => void) => {
          endedCbs.push(cb);
          pair.active.addEventListener("ended", cb);
        },
      };
      const vEntry = {
        get video() {
          return pair.active;
        },
        glTex: rnd.makeTexture(renderer.gl, new Uint8Array([0, 0, 0, 0]), 1, 1),
        width: m.width,
        height: m.height,
        rg88: false,
        lastUploaded: -1,
        videoCtl,
      };
      let texSwapCount = 0;
      pair.onSwap = (el) => {
        vEntry.lastUploaded = -1;
        bindEnded(el);
        texSwapCount++;
        if (texSwapCount === 1 || texSwapCount === 10 || texSwapCount === 100) {
          reportDiag(rt, cfg, `video tex '${name}' loop swap ok x${texSwapCount}`, "info");
        }
      };
      pair.onFallback = () => {
        reportDiag(rt, cfg, `video tex '${name}' loop fallback (native loop used)`, "warn");
      };
      textures.set(name, vEntry);
      return vEntry;
    } else if (m.png !== undefined || (m.image !== undefined && m.fif === tex.FIF.JPEG)) {
      const blob = new Blob([(m.png || m.image) as BlobPart], {
        type: m.png ? "image/png" : "image/jpeg",
      });
      const pngNative = Math.max(Number(m.width || 0), Number(m.height || 0)) || 1;
      const pngSkip =
        (!!parsedTex?.frames?.list?.length && spriteTexNames.has(name)) ||
        isSmallTexture(Number(m.width || 0), Number(m.height || 0));
      noScale = pngSkip;
      const pngTarget = pngSkip ? pngNative : texTargetLong(normalizedResScale(name), parsedTex, name, noScale) || pngNative;
      const pngScale = Math.min(1, pngTarget / pngNative);
      const bakeKey = bakeCache
        ? bakeCacheKey({
            wallKey: source.key ?? `${cfg.mediaBase}/${cfg.src}`,
            texName: name,
            srcBytes: (m.png ?? (m.image as Uint8Array)) as Uint8Array,
            tier: normalizedResScale(name),
          })
        : null;
      const bakeDecision = shouldBakeEmbedded({
        enabled: !!bakeCache,
        scale: pngScale,
        nativeLong: pngNative,
        srcBytes: ((m.png ?? m.image) as Uint8Array)?.length ?? 0,
      });
      const cachedBlob = bakeKey && bakeDecision.bake ? await bakeCache!.get(bakeKey) : null;
      const wantW = Math.max(1, Math.round(Number(m.width || 0) * pngScale));
      const wantH = Math.max(1, Math.round(Number(m.height || 0) * pngScale));
      let bmp: ImageBitmap | undefined;
      let cacheHit = false;
      if (cachedBlob) {
        let got = await createImageBitmap(cachedBlob, { imageOrientation: "none", premultiplyAlpha: "none" });
        if (got.width < wantW || got.height < wantH) {
          got.close?.();
        } else {
          bakeStats.hits++;
          cacheHit = true;
          if (got.width !== wantW || got.height !== wantH) {
            const small = await createImageBitmap(got, {
              resizeWidth: wantW,
              resizeHeight: wantH,
              resizeQuality: "high",
              imageOrientation: "none",
              premultiplyAlpha: "none",
            });
            got.close?.();
            got = small;
          }
          bmp = got;
        }
      }
      if (!bmp) {
        if (bakeKey && bakeDecision.bake) bakeStats.misses++;
        bmp = await decodeTexImageBitmap(
          blob,
          m.png ? null : (m.image as Uint8Array),
          m.width,
          m.height,
          pngScale,
        );
      }
      if (pngScale < 0.999) {
        mem.scaled.push({
          name,
          how: "decode-resize",
          from: `${m.width}x${m.height}`,
          to: `${bmp.width}x${bmp.height}`,
        });
      }
      entry = {
        glTex: rnd.makeTexture(renderer.gl, null, 0, 0, bmp),
        width: bmp.width,
        height: bmp.height,
        rg88,
      };
      if (!cacheHit && bakeKey && bakeDecision.bake) {
        const key = bakeKey;
        const src = bmp;
        const glTex = entry.glTex;
        bakeQueue.enqueue(async () => {
          try {
            const png = await bitmapToPngBlob(src, renderer.gl, glTex);
            if (!png) return;
            await bakeCache!.set(key, png);
            bakeStats.bytes += png.size;
            bakeStats.baked++;
          } finally {
            src.close?.();
          }
        });
      }
    } else if (m.image !== undefined) {
      return null;
    } else {
      const gl = renderer.gl as WebGL2RenderingContext;
      const rawPix = parsedTex?.images?.[0]?.[0];
      const keepFrames = hasSpriteTexFrames(parsedTex, name);
      const hasFrames = !!parsedTex?.frames?.list?.length && keepFrames;
      const smallTex = isSmallTexture(Number(rawPix?.width || 0), Number(rawPix?.height || 0));
      const rawSkip = hasFrames || smallTex;
      noScale = rawSkip;
      const R = rawSkip ? 1 : normalizedResScale(name);
      const target = texTargetLong(R, parsedTex, name, noScale);
      const outerBaseLevel = pickMipLevel(parsedTex, target, R, name, noScale);
      const glMaxTex = (typeof gl?.getParameter === "function" ? Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) : 0) || 4096;

      const uploadPage = async (pageIndex: number): Promise<any | null> => {
        const cMips = parsedTex?.images?.[pageIndex];
        if (!cMips || !cMips.length) return null;
        const baseLevel = Math.min(outerBaseLevel, cMips.length - 1);
        let entry: any = null;
        const cInfo = texCompressOn ? rnd.compressedFormatFor(gl, parsedTex?.format) : null;
        if (cInfo && cMips && cMips.length && !(Number(parsedTex?.flags) & 0x40) && !smallTex) {
          const cLevels: Array<{ width: number; height: number; data: Uint8Array }> = [];
          let cOk = true;
          const srcW = hasFrames ? cMips[0].width : Number(parsedTex?.width || cMips[0].width);
          const srcH = hasFrames ? cMips[0].height : Number(parsedTex?.height || cMips[0].height);
          const cW0raw = Math.max(1, Math.floor(srcW / 2 ** baseLevel));
          const cH0raw = Math.max(1, Math.floor(srcH / 2 ** baseLevel));
          const cW0 = Math.min(cMips[baseLevel].width, Math.ceil(cW0raw / 4) * 4);
          const cH0 = Math.min(cMips[baseLevel].height, Math.ceil(cH0raw / 4) * 4);
          if (Math.max(cW0, cH0) > glMaxTex) cOk = false;
          for (let i = 0; cOk && i < cMips.length - baseLevel; i++) {
            const cm = cMips[baseLevel + i];
            const bw = Math.max(1, Math.floor(cW0 / 2 ** i));
            const bh = Math.max(1, Math.floor(cH0 / 2 ** i));
            if (bw > cm.width || bh > cm.height) break;
            if (bw % 4 !== 0 || bh % 4 !== 0) {
              if (cLevels.length === 0) cOk = false;
              break;
            }
            const data =
              bw === cm.width && bh === cm.height
                ? cm.data
                : tex.cropBlocks(cm.data, cm.width, bw, bh, cInfo.blockBytes);
            if (data.length !== Math.ceil(bw / 4) * Math.ceil(bh / 4) * cInfo.blockBytes) {
              cOk = false;
              break;
            }
            cLevels.push({ width: bw, height: bh, data });
          }
          if (cOk && cLevels.length) {
            const lv0 = cLevels[0];
            entry = {
              glTex: rnd.makeCompressedTextureMip(gl, cLevels, cInfo.internalFormat),
              width: lv0.width,
              height: lv0.height,
              rg88: false,
              compressed: true,
              cpuMips: null,
              looksAlbedo: false,
              packedNormal: true,
              mipLevel: baseLevel,
            };
            mem.compressed += lv0.width * lv0.height * (parsedTex.format === 7 ? 0.5 : 1);
            mem.scaled.push({ name: pageIndex > 0 ? `${name}[${pageIndex}]` : name, how: `compressed-${parsedTex.format}${baseLevel ? `+mip${baseLevel}` : ""}`, from: `${cMips[0].width}x${cMips[0].height}`, to: `${lv0.width}x${lv0.height}` });
          }
        }
        const rawM0 = (entry
          ? null
          : pageIndex === 0
            ? tex.decodeMipLevel(parsedTex, baseLevel)
            : tex.decodeMipLevel(parsedTex, baseLevel, pageIndex)) as { width: number; height: number; rgba?: Uint8Array; png?: unknown; image?: unknown; video?: unknown; level?: number } | null;
        const m0 =
          rawM0 && !keepFrames && parsedTex.frames?.list?.length && rawM0.rgba !== undefined
            ? (tex.cropDecodedMipToTex(parsedTex, rawM0) as typeof rawM0)
            : rawM0;
        const r8Native =
          !entry &&
          texR8On &&
          Number(parsedTex?.format) === 9 &&
          !rawSkip &&
          !(Number(parsedTex?.flags) & 0x40) &&
          m0 != null &&
          m0.png === undefined && m0.image === undefined && m0.video === undefined;
        if (!entry && m0 && (m0.png !== undefined || m0.image !== undefined || m0.video !== undefined)) {
          const rawM00 = (pageIndex === 0
            ? tex.decodeMip0(parsedTex)
            : tex.decodeMipLevel(parsedTex, 0, pageIndex)) as { width: number; height: number; rgba?: Uint8Array; png?: Uint8Array; image?: Uint8Array; fif?: number };
          const m00 = (
            !keepFrames && parsedTex.frames?.list?.length && rawM00.rgba !== undefined
              ? tex.cropDecodedMipToTex(parsedTex, rawM00)
              : rawM00
          ) as { width: number; height: number; rgba?: Uint8Array; png?: Uint8Array; image?: Uint8Array; fif?: number };
          if (m00.rgba !== undefined) {
            entry = {
              glTex: rnd.makeTextureMip(gl, [m00], rg88),
              width: m00.width,
              height: m00.height,
              rg88,
              cpuMips: [m00],
            };
            mem.cpuDecoded += m00.rgba.byteLength;
          } else if (m00.png !== undefined || (m00.image !== undefined && m00.fif === tex.FIF.JPEG)) {
            const bytes = (m00.png || m00.image) as Uint8Array;
            const blob = new Blob([bytes as BlobPart], { type: m00.png ? "image/png" : "image/jpeg" });
            const bmp = await decodeTexImageBitmap(blob, m00.png ? null : bytes, m00.width, m00.height, 1);
            entry = {
              glTex: rnd.makeTexture(gl, null, 0, 0, bmp),
              width: bmp.width,
              height: bmp.height,
              rg88,
            };
          } else {
            return null;
          }
        } else if (!entry && r8Native && m0) {
          const a0 = m0 as { width: number; height: number; rgba: Uint8Array };
          const n = a0.width * a0.height;
          const r8 = new Uint8Array(n);
          for (let i = 0; i < n; i++) r8[i] = a0.rgba[i * 4];
          entry = {
            glTex: rnd.makeR8TextureMip(gl, [{ width: a0.width, height: a0.height, data: r8 }]),
            width: a0.width,
            height: a0.height,
            rg88: false,
            r8: true,
            albedoR8: true,
            cpuMips: null,
            looksAlbedo: false,
            packedNormal: false,
            mipLevel: baseLevel,
          };
          mem.r8Native += n;
          mem.scaled.push({ name: pageIndex > 0 ? `${name}[${pageIndex}]` : name, how: `r8${baseLevel ? `+mip${baseLevel}` : ""}`, from: `${cMips[0].width}x${cMips[0].height}`, to: `${a0.width}x${a0.height}` });
        } else if (!entry) {
          if (m0) {
            const m0r = m0 as { width: number; height: number; rgba: Uint8Array };
            const long0 = Math.max(m0r.width, m0r.height);
            const mips = cMips.length || 1;
            const effTarget = target > 0 ? Math.min(target, glMaxTex) : glMaxTex;
            const needShrink = (baseLevel === 0 && mips === 1 && ((target > 0 && long0 > target) || long0 > glMaxTex)) || long0 > glMaxTex;
            const tw = Math.max(1, Math.round((m0r.width * effTarget) / long0));
            const th = Math.max(1, Math.round((m0r.height * effTarget) / long0));
            let shrunk: { width: number; height: number; rgba: Uint8Array } = m0r;
            let bmp: ImageBitmap | null = null;
            let how = baseLevel > 0 ? `mip${baseLevel}` : "";
            if (needShrink && long0 > effTarget) {
              if (rg88 || looksOpaquePure(m0r.rgba)) {
                const viaBitmap = !rg88 ? await scaleViaBitmap(m0r, tw, th) : null;
                if (viaBitmap) {
                  bmp = viaBitmap;
                  shrunk = { width: viaBitmap.width, height: viaBitmap.height, rgba: m0r.rgba };
                  how = "resample-native";
                } else if (m0r.width * m0r.height <= 16e6 || rg88 || long0 > glMaxTex || hasFrames) {
                  shrunk = shrinkDecoded(m0r, effTarget);
                  how = "resample";
                } else {
                  how = "skip-big-alpha";
                }
              } else if (m0r.width * m0r.height <= 16e6 || long0 > glMaxTex || hasFrames) {
                shrunk = shrinkDecoded(m0r, effTarget);
                how = "resample";
              } else {
                how = "skip-big-alpha";
              }
            }
            const albedoLike = ptex.rgbaLooksLikeAlbedo(m0r.rgba);
            entry = {
              glTex: bmp
                ? rnd.makeTexture(gl, null, 0, 0, bmp)
                : rnd.makeTextureMip(gl, [shrunk], rg88),
              width: shrunk.width,
              height: shrunk.height,
              rg88: bmp ? false : rg88,
              cpuMips: albedoLike ? [shrunk] : null,
              looksAlbedo: albedoLike,
              packedNormal: ptex.isPackedNormalTexture(m0r),
              mipLevel: baseLevel,
            };
            mem.cpuDecoded += m0r.rgba.byteLength;
            if (!albedoLike) mem.cpuReleased += m0r.rgba.byteLength;
            if (how) {
              mem.scaled.push({ name: pageIndex > 0 ? `${name}[${pageIndex}]` : name, how, from: `${cMips[0].width}x${cMips[0].height}`, to: `${shrunk.width}x${shrunk.height}` });
            }
          }
        }
        return entry;
      };

      entry = await uploadPage(0);
      if (entry && hasFrames && parsedTex.images.length > 1) {
        const pages = [entry];
        for (let pi = 1; pi < parsedTex.images.length; pi++) {
          const pg = await uploadPage(pi);
          pages.push(pg || entry);
        }
        entry.pages = pages;
      }
    }
    if (!entry) return null;
    const activeFrames = hasSpriteTexFrames(parsedTex, name) ? (parsedTex.frames.list as unknown[]) : null;
    const ignoredFrames = !!parsedTex.frames?.list?.length && !activeFrames;
    entry.clampUvs = (Number(parsedTex.flags) & 2) !== 0;
    entry.declaredWidth = ignoredFrames ? (parsedTex.width || parsedTex.textureWidth) : parsedTex.textureWidth;
    entry.declaredHeight = ignoredFrames ? (parsedTex.height || parsedTex.textureHeight) : parsedTex.textureHeight;
    if (activeFrames) {
      const fl = activeFrames;
      (fl as unknown as Record<string, unknown>).atlasWidth = entry.width;
      (fl as unknown as Record<string, unknown>).atlasHeight = entry.height;
      const fr0 = fl[0] as { width?: number; height?: number } | undefined;
      entry.geomFrame = {
        width: Math.abs(Number(fr0?.width ?? entry.declaredWidth ?? 0)),
        height: Math.abs(Number(fr0?.height ?? entry.declaredHeight ?? 0)),
      };
      if (Array.isArray(entry.pages) && entry.pages.length > 1) {
        for (const item of fl as Array<{ imageId?: number; x: number; y: number; width: number; height: number; uDir?: number[]; vDir?: number[] }>) {
          const iid = item.imageId || 0;
          const pg = entry.pages[iid] || entry;
          const pgRawW = Number(parsedTex.images?.[iid]?.[0]?.width || pg.width) || pg.width;
          const k = pgRawW > 0 ? pg.width / pgRawW : 1;
          if (k < 0.999) {
            scaleFrames([item], k);
          }
        }
      } else {
        const nativeW =
          Number((fl as unknown as Record<string, unknown>).nativeAtlasWidth) ||
          Number(parsedTex.images?.[0]?.[0]?.width || 0) ||
          entry.width;
        (fl as unknown as Record<string, unknown>).nativeAtlasWidth = nativeW;
        const k = nativeW > 0 ? entry.width / nativeW : 1;
        if (k < 0.999) {
          scaleFrames(fl as unknown as Array<{ x: number; y: number; width: number; height: number }>, k);
          mem.framesScaled.push(`${name} x${k.toFixed(3)}`);
        }
      }
      entry.frames = fl;
    }
    {
      if (entry.looksAlbedo === undefined && entry.glTex) {
        const cpu = entry.cpuMips && entry.cpuMips[0];
        entry.looksAlbedo = cpu?.rgba ? ptex.rgbaLooksLikeAlbedo(cpu.rgba) : false;
        if (entry.packedNormal === undefined) entry.packedNormal = cpu?.rgba ? ptex.isPackedNormalTexture(cpu) : false;
        if (!entry.looksAlbedo && entry.cpuMips) {
          mem.cpuReleased += cpu?.rgba ? cpu.rgba.byteLength : 0;
          entry.cpuMips = null;
        }
      }
    }
    entry.resourceScale = normalizedResScale(name);
    mem.texCount++;
    {
      const fmt = Number(parsedTex?.format);
      const perPx = entry.compressed
        ? fmt === 7 || fmt === 3 ? 0.5 : 1
        : entry.r8 ? 1 : entry.rg88 ? 2 : 4;
      mem.gpuUploaded += Math.round(entry.width * entry.height * perPx * (4 / 3));
    }
    mem.textures.push({
      name,
      size: `${entry.width}x${entry.height}`,
      scale: entry.resourceScale,
      level: entry.mipLevel ?? 0,
      native: texNativeLong(parsedTex, name),
      need: Math.round(texFootprint.get(name) || 0),
      target: texTargetLong(entry.resourceScale, parsedTex, name, noScale),
    });
    textures.set(name, entry);
    reportDiag(
      rt,
      cfg,
      `tex '${name}': ${entry.width}x${entry.height} declared=${entry.declaredWidth}x${entry.declaredHeight} R=${entry.resourceScale} lvl=${entry.mipLevel ?? 0} frames=${Array.isArray(entry.frames) ? entry.frames.length : ignoredFrames ? `ignored(${parsedTex.frames.list.length})` : "none"} video=${!!entry.videoCtl}`,
      "info",
    );
    return entry;
  };

  const loadTex = (name: string): Promise<any | null> => {
        if (textures.has(name)) return Promise.resolve(textures.get(name));
        const hit = texInflight.get(name);
        if (hit) return hit;
        const p = loadTexInner(name).catch((e) => {
          reportDiag(
            rt,
            cfg,
            `贴图 '${name}' 加载失败（跳过该贴图，不影响其它层）：${(e as Error)?.message}`,
            "warn",
          );
          return null;
        });
        texInflight.set(name, p);
        void p.finally(() => {
          if (texInflight.get(name) === p) texInflight.delete(name);
        });
        return p;
      };

  const refreshPropTexture = async (name: string) => {
    const val = (liveUserProps as Record<string, unknown> | null)?.[name];
    const next = typeof val === "string" && val.includes("/") && /\.[a-z0-9]{2,5}$/i.test(val) ? val : "";
    if (propTexLoadedValue.get(name) === next) return;
    propTexLoadedValue.set(name, next);
    const prev = textures.get(name);
    if (prev) {
      let refs = 0;
      for (const e of textures.values()) if (e === prev) refs++;
      if (refs <= 1) {
        try {
          prev.videoCtl?.stop?.();
        } catch {}
        if (prev.glTex) (renderer.gl as WebGL2RenderingContext).deleteTexture(prev.glTex);
      }
      textures.delete(name);
    }
    if (!next) {
      reportDiag(rt, cfg, `prop tex '${name}' → 空，回落作者原槽贴图`, "warn");
      return;
    }
    const entry = await loadTex(name);
    reportDiag(
      rt,
      cfg,
      `prop tex '${name}' → ${next}${entry ? ` ${entry.width}x${entry.height}` : "（取图失败，回落原槽贴图）"}`,
      "warn",
    );
  };

  const SAMPLER_DEFAULT_RE = /uniform\s+sampler2D\s+g_Texture\d+\s*;\s*\/\/[^\n]*"default"\s*:\s*"([^"]+)"/g;
  const preloadSamplerDefaults = async (effect: any) => {
    for (const mp of effect.materialPasses || []) {
      if (!mp.shader) continue;
      for (const stage of ["frag", "vert"]) {
        const bytes = await readAsset(`shaders/${mp.shader}.${stage}`);
        if (!bytes) continue;
        const src = readText(bytes);
        SAMPLER_DEFAULT_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = SAMPLER_DEFAULT_RE.exec(src)) !== null) {
          const name = m[1];
          if (!name || name.startsWith("util/") || name.startsWith("_rt_")) continue;
          if (textures.has(name)) continue;
          await loadTex(name);
        }
      }
    }
  };

  (window as unknown as Record<string, unknown>).__memStats = () => ({
    resourceScale: resScaleBase,
    resourceScaleNormal: resScaleNormal,
    texCount: mem.texCount,
    cpuDecodedMB: +(mem.cpuDecoded / 1e6).toFixed(1),
    cpuReleasedMB: +(mem.cpuReleased / 1e6).toFixed(1),
    gpuUploadedMB: +(mem.gpuUploaded / 1e6).toFixed(1),
    compressedMB: +(mem.compressed / 1e6).toFixed(1),
    r8NativeMB: +(mem.r8Native / 1e6).toFixed(1),
    pkgBytes: sceneSrc.mode === "pkg" ? mem.pkgBytes || 0 : Number(sceneDir?.bytes?.() ?? 0),
    framesScaled: mem.framesScaled.slice(0, 20),
    scaledCount: mem.scaled.length,
    scaled: mem.scaled.slice(0, 40),
    textures: mem.textures.slice(0, 60),
    bake: {
      enabled: bakeStats.enabled,
      backend: bakeStats.backend,
      hits: bakeStats.hits,
      misses: bakeStats.misses,
      baked: bakeStats.baked,
      failed: bakeStats.failed,
      bytesMB: +(bakeStats.bytes / 1e6).toFixed(2),
      ms: Math.round(bakeStats.ms),
    },
  });

  const hasTextureAnimScript = (val: unknown, depth = 0): boolean => {
    if (depth > 6 || !val || typeof val !== "object") return false;
    if (Array.isArray(val)) return val.some((item) => hasTextureAnimScript(item, depth + 1));
    const rec = val as Record<string, unknown>;
    if (typeof rec.script === "string" && /getTextureAnimation/.test(rec.script)) return true;
    for (const child of Object.values(rec)) {
      if (hasTextureAnimScript(child, depth + 1)) return true;
    }
    return false;
  };
  const collectParticleSpriteTex = async (
    particlePath: string,
    depth = 0,
    seen = new Set<string>(),
  ): Promise<void> => {
    if (depth > 3 || !particlePath || seen.has(particlePath)) return;
    seen.add(particlePath);
    const entry = await readAsset(particlePath);
    if (!entry) return;
    try {
      const part = JSON.parse(readText(entry)) as { material?: string; children?: Array<{ name?: string }> };
      if (part?.material) {
        const matEntry = await readAsset(part.material);
        const mat = matEntry ? (readMaterialDoc(matEntry) as RuntimeMaterialDoc | null) : null;
        for (const tn of mat?.passes?.[0]?.textures || []) markSpriteTex(tn);
      }
      for (const ch of part?.children || []) {
        if (typeof ch?.name === "string" && ch.name) await collectParticleSpriteTex(ch.name, depth + 1, seen);
      }
    } catch {}
  };
  const resolveImageLayerSpec = async (layer: RuntimeLayer) => {
    if (!layer.image) return null;
    let model: unknown;
    if (eff.BUILTIN_MODELS[layer.image]) {
      model = eff.BUILTIN_MODELS[layer.image];
    } else {
      const modelEntry = await readAsset(layer.image);
      if (!modelEntry) return null;
      model = JSON.parse(readText(modelEntry));
    }
    scn.applySolidFromModel(layer, model);
    if (model && typeof model === "object" && (model as { fullscreen?: unknown }).fullscreen === true) {
      layer.isPostProcess = true;
      const ortho = scene.general?.orthogonalprojection as { width?: number; height?: number } | undefined;
      const gw = Number(ortho?.width || 0);
      const gh = Number(ortho?.height || 0);
      if (gw > 0 && gh > 0) {
        layer.size = [gw, gh];
        layer.origin = [gw / 2, gh / 2, layer.origin?.[2] || 0];
      }
    }
    const mat = scn.resolveMaterial(model, scn.skinIndexOf(layer.srcObject));
    if (!mat) return null;
    let material: RuntimeMaterialDoc | null = null;
    if (eff.BUILTIN_MATERIALS[mat.materialPath]) {
      material = eff.BUILTIN_MATERIALS[mat.materialPath] as RuntimeMaterialDoc;
    } else {
      const matEntry = await readAsset(mat.materialPath);
      if (!matEntry) {
        if (layer.solid && eff.BUILTIN_MATERIALS["materials/util/solidlayer.json"]) {
          material = eff.BUILTIN_MATERIALS["materials/util/solidlayer.json"] as RuntimeMaterialDoc;
        } else {
          return null;
        }
      } else {
        material = readMaterialDoc(matEntry) as RuntimeMaterialDoc | null;
      }
    }
    return { model, material };
  };
  const imageLayerSpecs = new Map<number, { model: unknown; material: RuntimeMaterialDoc | null }>();
  for (let li = 0; li < scene.layers.length; li++) {
    const layer = scene.layers[li];
    if (!layer) continue;
    if (typeof layer.particle === "string" && layer.particle) {
      await collectParticleSpriteTex(layer.particle);
    }
    if (!layer.image) continue;
    try {
      const spec = await resolveImageLayerSpec(layer);
      if (!spec) continue;
      imageLayerSpecs.set(li, spec);
      const pass0 = spec.material?.passes?.[0];
      const spriteByCombo = Object.entries(pass0?.combos || {}).some(
        ([k, v]) => k.toLowerCase() === "spritesheet" && Number(v) === 1,
      );
      if (!spriteByCombo && !hasTextureAnimScript(layer.srcObject)) continue;
      const instTexSlots = layer.srcObject?.instance?.textures as Array<string | null> | undefined;
      const inst0 = typeof instTexSlots?.[0] === "string" ? instTexSlots[0] : null;
      markSpriteTex(inst0 && !inst0.startsWith("util/") && !inst0.startsWith("_rt_") ? inst0 : pass0?.textures?.[0]);
    } catch {}
  }

  let loadedTex = 0;
  const texJobs: Promise<unknown>[] = [];
  for (let li = 0; li < scene.layers.length; li++) {
    const layer = scene.layers[li];
    if (!layer.image) continue;
    try {
      const spec = imageLayerSpecs.get(li) ?? (await resolveImageLayerSpec(layer));
      if (!spec) continue;
      const { model, material } = spec;
      const instUt = layer.srcObject?.instance?.usertextures as
        | Array<{ name?: string; type?: string } | null>
        | undefined;
      const instUtName =
        instUt?.[0] && typeof instUt[0].name === "string" && instUt[0].name.startsWith("$")
          ? instUt[0].name
          : null;
      const instBoundTex = instUtName && textures.has(instUtName) ? instUtName : null;
      if (instBoundTex) {
        layer.textureName = instBoundTex;
        layer.solid = false;
      } else if (instUtName) {
        pendingInstanceMedia.push({ layer, name: instUtName });
      }
      if (model && typeof model === "object" && "width" in (model as object) && "height" in (model as object)) {
        const m = model as { width: number; height: number };
        if ((layer.size?.[0] || 0) === 0 && (layer.size?.[1] || 0) === 0 && m.width > 0 && m.height > 0) {
          layer.size = [m.width, m.height];
        }
      }
      const pass = (material as {
        passes?: Array<{
          textures?: string[];
          combos?: Record<string, unknown>;
          shader?: string;
          blending?: string;
          constantshadervalues?: Record<string, unknown>;
        }>;
      } | null)?.passes?.[0];
      const matTexSlots = pass?.textures || [];
      const instTexSlots = layer.srcObject?.instance?.textures as
        | Array<string | null>
        | undefined;
      let texSlots = matTexSlots;
      const instTexSlotsOverride = new Set<number>();
      if (Array.isArray(instTexSlots) && instTexSlots.length) {
        const merged = matTexSlots.slice();
        for (let i = 0; i < instTexSlots.length; i++) {
          const t = instTexSlots[i];
          if (typeof t !== "string" || !t || t.startsWith("util/") || t.startsWith("_rt_"))
            continue;
          merged[i] = t;
          instTexSlotsOverride.add(i);
        }
        if (instTexSlotsOverride.size) texSlots = merged;
      }
      const texName = texSlots[0];
      layer.materialBlending = typeof pass?.blending === "string" ? pass.blending : null;
      layer.ignoreLayerColor = materialIgnoresLayerColor(material);
      if (pass?.combos) {
        for (const k of Object.keys(pass.combos)) {
          const kl = k.toLowerCase();
          if (kl === "spritesheet" && Number(pass.combos[k]) === 1) {
            layer.spriteSheet = true;
          }
          if (kl === "lighting" && Number(pass.combos[k]) === 1) {
            layer.lightingEnabled = true;
          }
        }
      }
      if (!layer.spriteSheet && hasTextureAnimScript(layer.srcObject)) {
        layer.spriteSheet = true;
      }
      if (layer.lightingEnabled && typeof pass?.shader === "string") {
        layer.lightShader = pass.shader;
      }
      {
        const csv = (pass as { constantshadervalues?: Record<string, unknown> } | undefined)?.constantshadervalues;
        const num = (v: unknown, d: number): number => {
          const raw = v && typeof v === "object" && "value" in (v as object) ? (v as { value?: unknown }).value : v;
          const n = Number(raw);
          return Number.isFinite(n) ? n : d;
        };
        if (layer.lightingEnabled && csv && (csv.metallic !== undefined || csv.roughness !== undefined)) {
          layer.lightMetallic = num(csv.metallic, 0.5);
          layer.lightRoughness = num(csv.roughness, 0.5);
        }
      }
      const layerUts = (pass as { usertextures?: Array<string | { name?: string } | null> } | undefined)?.usertextures;
      const utNameAt = (i: number): string | null => {
        const u = layerUts?.[i];
        if (typeof u === "string" && u) return u;
        if (u && typeof u === "object" && typeof u.name === "string" && u.name) return u.name;
        return null;
      };
      for (let si = 0; si < Math.max(texSlots.length, layerUts?.length || 0); si++) {
        const propName = utNameAt(si);
        if (!propName) continue;
        if (!propName.startsWith("$")) {
          propTexSlots.add(propName);
          propTexLoadedValue.set(
            propName,
            typeof liveUserProps[propName] === "string" && liveUserProps[propName]
              ? String(liveUserProps[propName])
              : "",
          );
        }
        const pv = (liveUserProps as Record<string, unknown> | null)?.[propName];
        if (typeof pv !== "string" || !pv || !pv.includes("/") || !/\.[a-z0-9]{2,5}$/i.test(pv)) continue;
        texJobs.push(
          loadTex(propName).then((entry) => {
            if (entry && si === 0) layer.textureName = propName;
          }),
        );
      }
      // 图层**自身材质**的 usertextures 保留名（$mediaThumbnail 等）：就绪即切，未就绪登记 pending。
      if (!layer.solid) {
        for (let si = 0; si < (layerUts?.length || 0); si++) {
          const reserved = utNameAt(si);
          if (!reserved || !reserved.startsWith("$")) continue;
          if (si === 0) {
            if (textures.has(reserved)) {
              layer.textureName = reserved;
            } else {
              pendingInstanceMedia.push({ layer, name: reserved });
            }
          }
        }
      }
      for (let si = 0; si < texSlots.length; si++) {
        const tn = texSlots[si];
        if (typeof tn !== "string" || !tn || tn.startsWith("util/") || tn.startsWith("_rt_")) continue;
        texJobs.push(
          loadTex(tn).then((entry) => {
            if (!entry) return;
            const reservedBound = typeof layer.textureName === "string" && layer.textureName.startsWith("$");
            if (si === 0 && !instUtName && !reservedBound) {
              layer.textureName = tn;
              if (instTexSlotsOverride.has(si)) layer.solid = false;
              loadedTex++;
              if (entry.videoCtl) layer.videoCtl = entry.videoCtl;
              reportDiag(
                rt,
                cfg,
                `autosize gate: model.autosize=${(model as RuntimeModelDoc | null)?.autosize} size=${layer.size?.[0]}x${layer.size?.[1]}`,
                "info",
              );
              if (
                (model as RuntimeModelDoc | null)?.autosize &&
                layer.size &&
                (layer.size[0] === 0 || layer.size[1] === 0)
              ) {
                const f0 = Array.isArray(entry.frames) && entry.frames.length ? entry.frames[0] : null;
                const fw = Math.abs(Number(f0?.width ?? 0));
                const fh = Math.abs(Number(f0?.height ?? 0));
                const gw = Math.abs(Number(entry.geomFrame?.width || 0));
                const gh = Math.abs(Number(entry.geomFrame?.height || 0));
                const w = gw > 0 ? gw : fw > 0 ? fw : Number(entry.declaredWidth || 0);
                const h = gh > 0 ? gh : fh > 0 ? fh : Number(entry.declaredHeight || 0);
                if (w > 0 && h > 0) {
                  layer.size = [w, h];
                  reportDiag(rt, cfg, `autosize applied: layer.size=${w}x${h}`, "info");
                } else {
                  reportDiag(rt, cfg, `autosize skipped: fw=${fw} fh=${fh} declared=${entry.declaredWidth}x${entry.declaredHeight}`, "info");
                }
              }
            }
          }),
        );
      }
      if (pass?.shader && ((await readAsset(`shaders/${pass.shader}.frag`)) || WE_BUILTIN_SHADERS[`${pass.shader}.frag`])) {
        eff.attachLayerMaterialEffect(layer, pass);
      }
      attachBuiltinMatTint(layer, material, tintEnabled());
      for (const e of layer.effects || []) {
        await eff.resolveEffectChain(
          readAsset,
          e,
          readText,
          registerMaterialDoc,
          (m: string) => reportDiag(rt, cfg, m, classifyDiag(m)),
          sceneDir ? "场景目录内" : "包内",
        );
      }
      for (const e of layer.effects || []) {
        for (const p of e.passes || []) {
          for (const tn of p.textures || []) {
            if (typeof tn === "string" && tn !== "" && !tn.startsWith("util/") && !tn.startsWith("_rt_")) {
              texJobs.push(loadTex(tn));
            }
          }
          for (const tn of p.textureFallbacks || []) {
            if (typeof tn === "string" && tn !== "" && !tn.startsWith("util/") && !tn.startsWith("_rt_")) {
              texJobs.push(loadTex(tn));
            }
          }
          for (const tn of p.userTextureNames || []) {
            if (typeof tn === "string" && tn !== "" && !tn.startsWith("$")) {
              propTexSlots.add(tn);
              propTexLoadedValue.set(
                tn,
                typeof liveUserProps[tn] === "string" && liveUserProps[tn] ? String(liveUserProps[tn]) : "",
              );
            }
          }
        }
        texJobs.push(preloadSamplerDefaults(e));
      }
      void texName;
    } catch (e) {
      console.warn(`图层 ${layer.name || li} 加载失败: ${(e as Error).message}`);
    }
  }

  if (!SKIP_TEXT) {
    for (const layer of scene.layers) {
      if (!layer.isText || !(layer.effects || []).length) continue;
      try {
        for (const e of layer.effects || []) {
          await eff.resolveEffectChain(
            readAsset,
            e,
            readText,
            registerMaterialDoc,
            (m: string) => reportDiag(rt, cfg, m, classifyDiag(m)),
            sceneDir ? "场景目录内" : "包内",
          );
        }
        for (const e of layer.effects || []) {
          for (const p of e.passes || []) {
            for (const tn of p.textures || []) {
              if (typeof tn === "string" && tn !== "" && !tn.startsWith("util/") && !tn.startsWith("_rt_")) {
                texJobs.push(loadTex(tn));
              }
            }
          }
        }
      } catch (e) {
        console.warn(`文字层效果 ${layer.name} 解析失败: ${(e as Error).message}`);
      }
    }
  }

  const fadeOn = cfg.fadeIn === true;
  let fadeDone = 0;
  let fadeStop: (() => void) | null = null;
  const fadeTestDelayMs = Number(debugGlobals().__wwglFadeTestJobDelayMs || 0);
  const fadeStaged = fadeTestDelayMs > 0
    ? texJobs.map((pj, i) => pj.then((pv) => new Promise<unknown>((r) => setTimeout(() => r(pv), (i + 1) * fadeTestDelayMs))))
    : texJobs;
  const texJobsSettled = fadeOn ? countJobSettle(fadeStaged, () => { fadeDone++; }) : texJobs;
  if (fadeOn) {
    const fadeTotal = texJobs.length;
    c.style.transition = "none";
    c.style.opacity = "0";
    let rafId = 0;
    let busy = false;
    let stopped = false;
    const t0 = performance.now();
    const frame = () => {
      rafId = 0;
      if (stopped || bridge.isDisposed()) return;
      c.style.opacity = String(fadeOpacityOf(fadeDone, fadeTotal));
      if (!busy && !rt.paused && !occlPaused(rt)) {
        busy = true;
        Promise.resolve()
          .then(() =>
            renderer.render(
              scene,
              textures,
              c.width,
              c.height,
              (performance.now() - t0) / 1000,
              normalizeFit(rt.cfg.fit),
              0,
              0,
              undefined,
            ),
          )
          .catch(() => {})
          .then(() => {
            busy = false;
          });
      }
      rafId = requestAnimationFrame(frame);
    };
    rafId = requestAnimationFrame(frame);
    fadeStop = () => {
      stopped = true;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    };
    bridge.setFadeRestore(() => {
      fadeStop?.();
      c.style.opacity = "";
      c.style.transition = "";
    });
  }
  await Promise.all(texJobsSettled);

  const prewarmPrograms: Promise<void> | null =
    typeof renderer.prewarmPrograms === "function" ? renderer.prewarmPrograms(scene.layers, textures) : null;
  if (fadeOn) {
    fadeStop?.();
    c.style.opacity = "1";
    const fadeFirst = rt.onFirstFrame;
    rt.onFirstFrame = () => {
      c.style.opacity = "";
      c.style.transition = "";
      fadeFirst?.();
    };
  }
  bindPendingInstanceMedia();
  if (bakeEnabled) {
    reportDiag(
      rt,
      cfg,
      `bake: 内嵌图缓存命中 ${bakeStats.hits} / 待后台补烘 ${bakeStats.misses}` +
        (bakeStats.misses ? "（首帧后开始，不影响本次加载）" : ""),
      "info",
    );
  }

  {
    const general = scene.general ?? (scene.general = {});
    const ortho = general.orthogonalprojection ?? null;
    const explicit = Number(ortho?.width) > 0 && Number(ortho?.height) > 0;
    if (ortho) {
      const b0 = coverContentBounds(scene.layers);
      reportDiag(
        rt,
        cfg,
        `auto ortho probe: auto=${ortho.auto} explicit=${explicit} bounds=${Math.round(b0.minX)},${Math.round(b0.minY)}..${Math.round(b0.maxX)},${Math.round(b0.maxY)} sizes=${scene.layers.map((l) => `${l.size?.[0]}x${l.size?.[1]}`).join("|")}`,
        "info",
      );
    }
    if (ortho && ortho.auto === true && !explicit) {
      const b = coverContentBounds(scene.layers);
      const w = b.maxX - b.minX;
      const h = b.maxY - b.minY;
      const anchored = Math.abs(b.minX) < 0.5 && Math.abs(b.minY) < 0.5;
      if (anchored && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        ortho.width = w;
        ortho.height = h;
        reportDiag(rt, cfg, `auto ortho: content ${Math.round(w)}x${Math.round(h)}（orthogonalprojection.auto）`, "info");
      }
    }
  }

  reportDiag(
    rt,
    cfg,
    `resources R=${resScaleBase}${resScaleNormal !== resScaleBase ? ` (normal R=${resScaleNormal})` : ""}` +
      ` tex=${mem.texCount} gpu≈${(mem.gpuUploaded / 1e6).toFixed(1)}MB` +
      ` cpuDecoded=${(mem.cpuDecoded / 1e6).toFixed(1)}MB released=${(mem.cpuReleased / 1e6).toFixed(1)}MB` +
      ` scaled=${mem.scaled.length}` +
      (mem.scaled.length ? ` 例: ${mem.scaled.slice(0, 3).map((x) => `${x.name}(${x.how} ${x.from}→${x.to})`).join(" ")}` : "") +
      (mem.framesScaled.length ? ` 帧图集缩放: ${mem.framesScaled.slice(0, 3).join(" ")}` : ""),
    "info",
  );
  for (const [texName, texEntry] of textures) {
    if (!texEntry?.videoCtl) continue;
    const usedVisible = scene.layers.some(
      (l) => l.textureName === texName && l.visible && !l.destroyed,
    );
    if (usedVisible && !rt.paused) texEntry.videoCtl.play();
  }
  void loadedTex;

  return {
    textures,
    markSpriteTex,
    loadTex,
    uploadThumbnailBitmap,
    propTexSlots,
    refreshPropTexture,
    prewarmPrograms,
    resScaleBase,
    resScaleNormal,
  };
}
