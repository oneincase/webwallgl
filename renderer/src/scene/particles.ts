// Stage 4: Unified pointer source, engine timers, and particle system loading/simulation/rendering.
import { ensureLocalAsset, getLocalAssetPixel } from "../local-assets";
import { readText, reportDiag } from "../shell";
import { SKIP_PARTICLES } from "../types";
import { eff, particles, pointerLib, ptex, rnd, wtimers, wtext } from "../vendor";
import { layerParallaxOffset } from "../../vendor/we-scene/render/math.js";
import type { AssetsStage } from "./assets";
import type { AudioMediaStage } from "./audio";
import { rendererExtras } from "./stage-types";
import type { TexturesStage } from "./textures";

export type ParticlesStage = {
  pointerSrc: ReturnType<typeof pointerLib.createPointerSource>;
  inputView: ReturnType<typeof wtext.createInputView>;
  engineTimers: ReturnType<typeof wtimers.createEngineTimers>;
  timerOpts: {
    setTimeout: any;
    clearTimeout: any;
    setInterval: any;
    clearInterval: any;
  };
  particleSystems: any[];
  particleDirty: any[];
  particleSystemsByLayer: Map<number, any[]>;
  particleClock: { dt: number; t: number };
  setParticleQualityOff: (off: boolean) => void;
  buildParticleSystem: (particlePath: string, layer: any, override: any, depth: number) => Promise<any | null>;
};

/**
 * Initialize Stage 4: bind canvas/window pointer source & engine timers, build particle systems
 * (with child emitters and MSAA/refract providers), and register renderer particle callbacks.
 */
export async function mountParticlesStage(
  assets: AssetsStage,
  audio: AudioMediaStage,
  texStage: TexturesStage,
): Promise<ParticlesStage> {
  const { rt, cfg, cleanup, readAsset, readMaterialDoc, scene, renderer, lateHooks } = assets;
  const { textures, loadTex } = texStage;
  const { audioSim, activeAudioSnapshot } = audio;

  const pointerSrc = pointerLib.createPointerSource(
    cfg.canvas
      ? {
          target: cfg.canvas,
          viewport: () => ({
            w: cfg.canvas!.clientWidth || window.innerWidth || 1,
            h: cfg.canvas!.clientHeight || window.innerHeight || 1,
          }),
        }
      : {},
  );
  renderer.setPointerProvider(() => pointerSrc);
  rt.pointerCtl = {
    push: (p) => pointerSrc.pushExternal(p),
    leave: () => pointerSrc.pushExternalLeave(),
  };
  cleanup.push(() => pointerSrc.dispose());

  const inputView = wtext.createInputView();
  const engineTimers = wtimers.createEngineTimers(
    {
      setTimeout: (fn: () => void, ms: number) => window.setTimeout(fn, ms),
      clearTimeout: (h: number) => window.clearTimeout(h),
      setInterval: (fn: () => void, ms: number) => window.setInterval(fn, ms),
      clearInterval: (h: number) => window.clearInterval(h),
    },
    {
      onError: (() => {
        let reported = false;
        return (e: unknown) => {
          if (reported) return;
          reported = true;
          reportDiag(rt, cfg, `engine 定时器回调抛错（此后同类静默）: ${String((e as Error)?.message || e).slice(0, 90)}`, "warn");
        };
      })(),
    },
  );
  const timerOpts = {
    setTimeout: engineTimers.setTimeout,
    clearTimeout: engineTimers.clearTimeout,
    setInterval: engineTimers.setInterval,
    clearInterval: engineTimers.clearInterval,
  };
  cleanup.push(() => engineTimers.dispose());

  (window as unknown as Record<string, unknown>).__pointerStats = () => {
    const p = pointerSrc.state;
    const r = (v: number) => Math.round(v * 1000) / 1000;
    return {
      normalized: { u: r(p.u), v: r(p.v) },
      last: { u: r(p.lastU), v: r(p.lastV) },
      world: { x: Math.round(p.wx), y: Math.round(p.wy) },
      originY: p.originY != null ? Math.round(p.originY as number) : null,
      screen: { x: p.screenX, y: p.screenY, w: p.screenW, h: p.screenH },
      leftDown: p.leftDown,
      has: p.has,
      delta: r(pointerSrc.normalizedDelta()),
      counts: { move: p.moveCount, down: p.downCount, up: p.upCount },
    };
  };

  particles.setParticleFrameTargetProvider(() => renderer.getFrameTarget?.() ?? null);
  particles.setParticleSceneCapture((w: number, h: number) => renderer.captureSceneTexture?.(w, h) ?? null);
  cleanup.push(() => {
    particles.setParticleFrameTargetProvider(null);
    particles.setParticleSceneCapture(null);
  });

  const particleSystems: any[] = [];
  const particleDirty: any[] = [];
  const particleSystemsByLayer = new Map<number, any[]>();
  lateHooks.particleSystems = particleSystems;
  lateHooks.particleSystemsByLayer = particleSystemsByLayer;
  lateHooks.particleDirty = particleDirty;

  let builtinTexCount = 0;

  const loadParticleTex = async (name: string, purpose: "albedo" | "normal" = "albedo"): Promise<any | null> => {
    texStage.markSpriteTex(name);
    const inPkg = (await readAsset(`materials/${name}.tex`)) ? await loadTex(name) : null;
    if (inPkg) return inPkg;
    await ensureLocalAsset(name);
    let gen: any = ptex.buildBuiltinParticleTexture(name);
    if (!gen) {
      const px = getLocalAssetPixel(name);
      if (px) {
        gen = {
          width: px.width,
          height: px.height,
          rgba: px.rgba,
          format: px.format,
          clampUvs: px.clampUvs,
          frames: px.frames,
        };
      }
    }
    if (!gen) return null;
    gen =
      purpose === "normal"
        ? ptex.convertParticleNormalFormat(gen, gen.format)
        : ptex.convertParticleTexFormat(gen, gen.format);
    const entry = {
      glTex: rnd.makeTextureMip(renderer.gl, [gen], false),
      width: gen.width,
      height: gen.height,
      rg88: false,
      mips: [gen],
      generated: true,
      clampUvs: gen.clampUvs === true || ptex.isBuiltinClampUvsName(name),
      frames: gen.frames && gen.frames.length ? gen.frames : ptex.builtinParticleFrames(name) ?? undefined,
    };
    textures.set(name, entry);
    builtinTexCount++;
    return entry;
  };

  const asParticleNormal = (entry: any) => {
    if (!entry) return null;
    if (entry.looksAlbedo === false) return entry;
    const pix = (entry.cpuMips && entry.cpuMips[0]) || (entry.mips && entry.mips[0]);
    if (pix?.rgba && typeof ptex.prepareParticleNormalTexture === "function") {
      const n = ptex.prepareParticleNormalTexture(pix);
      if (n && n !== pix) {
        return {
          glTex: rnd.makeTextureMip(renderer.gl, [n], false),
          width: n.width,
          height: n.height,
          rg88: false,
          mips: [n],
          generated: true,
        };
      }
    }
    return entry;
  };

  const buildParticleSystem = async (
    particlePath: string,
    layer: any,
    override: any,
    depth: number,
  ): Promise<any | null> => {
    if (depth > 3) return null;
    const modelEntry = await readAsset(particlePath);
    if (!modelEntry) {
      reportDiag(rt, cfg, `particle '${particlePath}' 不在场景资源里，跳过`, "warn");
      return null;
    }
    const model = JSON.parse(readText(modelEntry));
    const ps = new particles.ParticleSystem(renderer.gl, model, override, layer);
    let texName: string | null = null;
    let texName1: string | null = null;
    if (model.material) {
      const matEntry = await readAsset(model.material);
      if (matEntry) {
        const mat = readMaterialDoc(matEntry);
        ps.setMaterial(mat);
        const pass0 = mat?.passes?.[0];
        const slots = pass0?.textures || [];
        texName = slots[0] || null;
        texName1 = slots[1] || null;
        if (
          pass0 &&
          typeof pass0.shader === "string" &&
          pass0.shader &&
          particles &&
          (await readAsset(`shaders/${pass0.shader}.frag`)) &&
          (await readAsset(`shaders/${pass0.shader}.vert`))
        ) {
          // 粒子自定义着色器判定与原 eff.canUseMaterialMeshPath 保持一致
          if (eff.canUseMaterialMeshPath(pass0.shader)) {
            const pShader = pass0.shader;
            const pCombos = pass0.combos || {};
            const pConstants = pass0.constantshadervalues || {};
            ps.setMaterialShader(
              () => renderer.getEffectProgram(pShader, pCombos, {}),
              { name: pShader, constants: pConstants },
            );
          }
        }
      }
    }
    const te = await loadParticleTex(texName || "particle/halo");
    if (!te) {
      reportDiag(rt, cfg, `particle '${particlePath}' 无贴图可用，跳过`, "warn");
      return null;
    }
    ps.setTexture({ glTex: te.glTex, width: te.width, height: te.height, frames: te.frames });
    const nrmName = texName1 || (ps.refract ? ptex.particleNormalNameForAlbedo(texName || "particle/halo") : null);
    if (nrmName) {
      const nrm = asParticleNormal(await loadParticleTex(nrmName, "normal"));
      if (nrm) {
        (nrm as { packed?: boolean }).packed = nrm.packedNormal === true;
        ps.setNormalTexture({
          glTex: nrm.glTex,
          width: nrm.width,
          height: nrm.height,
          packed: !!(nrm as { packed?: boolean }).packed,
        });
      }
    }
    ps.setVisible(!!layer.visible);
    particleSystems.push(ps);
    (ps as { particlePath?: string }).particlePath = particlePath;
    const lid = layer.id;
    if (lid !== undefined) {
      let list = particleSystemsByLayer.get(lid);
      if (!list) {
        list = [];
        particleSystemsByLayer.set(lid, list);
      }
      list.push(ps);
    }

    for (const ch of model.children || []) {
      if (!ch || typeof ch.name !== "string") continue;
      const cOrigin = String(ch.origin ?? "0 0 0").trim().split(/\s+/).map(Number);
      const cScale = String(ch.scale ?? "1 1 1").trim().split(/\s+/).map(Number);
      const cAngles = String(ch.angles ?? "0 0 0").trim().split(/\s+/).map(Number);
      const followMode =
        ch.type === "eventfollow"
          ? "particle"
          : !ch.type || ch.type === "static"
            ? "origin"
            : null;
      const wOrigin = ps.localToWorld(cOrigin[0] || 0, cOrigin[1] || 0);
      const childLayer = {
        ...layer,
        origin: [
          wOrigin[0],
          wOrigin[1],
          (layer.origin?.[2] || 0) + (cOrigin[2] || 0),
        ],
        scale: [
          (layer.scale?.[0] ?? 1) * (cScale[0] || 1),
          (layer.scale?.[1] ?? 1) * (cScale[1] || 1),
          (layer.scale?.[2] ?? 1) * (cScale[2] || 1),
        ],
        angles: [
          (layer.angles?.[0] || 0) + (cAngles[0] || 0),
          (layer.angles?.[1] || 0) + (cAngles[1] || 0),
          (layer.angles?.[2] || 0) + (cAngles[2] || 0),
        ],
      };
      const eventChild = ch.type === "eventdeath" || ch.type === "eventspawn";
      const childPs = await buildParticleSystem(
        ch.name,
        childLayer,
        eventChild ? ch.instanceoverride || null : ch.instanceoverride || override,
        depth + 1,
      );
      if (childPs && followMode) {
        childPs.attachFollow(ps, followMode, [
          cOrigin[0] || 0,
          cOrigin[1] || 0,
          cOrigin[2] || 0,
        ]);
      } else if (childPs && (ch.type === "eventdeath" || ch.type === "eventspawn")) {
        childPs.attachEventParent(ps, ch.type, [
          cOrigin[0] || 0,
          cOrigin[1] || 0,
          cOrigin[2] || 0,
        ]);
      }
    }
    return ps;
  };

  if (!SKIP_PARTICLES) {
    for (const layer of scene.layers) {
      const particleSrc = layer.particlesrc || layer.particle;
      if (!particleSrc) continue;
      try {
        await buildParticleSystem(particleSrc, layer, layer.instanceoverride, 0);
      } catch (e) {
        console.warn(`粒子图层 ${layer.name} 加载失败: ${(e as Error).message}`);
        reportDiag(rt, cfg, `particle '${layer.name}' FAIL: ${(e as Error).message.slice(0, 80)}`, "warn");
      }
    }
  }
  cleanup.push(() => {
    for (const ps of particleSystems) {
      try {
        ps.dispose();
      } catch {}
    }
  });

  const particleClock = { dt: 1 / 60, t: 0 };
  let particleDiagFrame = 0;
  let particleQualityOff = false;

  renderer.setParticleRenderer(
    () => {
      if (particleQualityOff) return;
      const pdt = Math.min(0.05, Math.max(0, particleClock.dt));
      if (pointerSrc.state.has) {
        const { wx, wy, originY } = pointerSrc.state;
        const py = originY != null ? originY : wy;
        for (const ps of particleSystems) ps.setPointer(wx, py);
      }
      if (particleDirty.length) {
        for (const ps of particleDirty) ps.syncLayerTransform();
      }
      for (const ps of particleSystems) {
        if (ps.layer && ps.layer.runtimeCreated) ps.syncLayerTransform();
      }
      {
        const pctx = rendererExtras(renderer).getParallaxOffset?.() ?? null;
        for (const ps of particleSystems) {
          if (!pctx || !pctx.active || !ps.layer || !ps.layer.parallaxDepth) {
            ps.setParallaxOffset(0, 0);
          } else {
            const off = layerParallaxOffset(ps.layer, pctx);
            ps.setParallaxOffset(off[0], off[1]);
          }
        }
      }
      for (const ps of particleSystems) ps.advance(pdt, audioSim.enabled ? activeAudioSnapshot() : null);
      if (particleDiagFrame < 2) {
        particleDiagFrame++;
        if (particleDiagFrame === 2) {
          const liveCount = particleSystems.reduce((s, ps) => s + ps.liveCount(), 0);
          reportDiag(rt, cfg, `particles live: ${liveCount} across ${particleSystems.length} systems`, "info");
        }
      }
    },
    (layerId: number, cam: any, viewProj: any, w: number, h: number, groupXform?: { cx: number; cy: number; csx: number; csy: number; cang: number; gw: number; gh: number }) => {
      if (particleQualityOff) return;
      if (layerId === undefined) return;
      const list = particleSystemsByLayer.get(layerId);
      if (!list) return;
      if (groupXform) {
        const cx = groupXform.cx;
        const cy = groupXform.cy;
        const csx = groupXform.csx || 1;
        const csy = groupXform.csy || 1;
        const cang = groupXform.cang || 0;
        const gw = groupXform.gw;
        const gh = groupXform.gh;
        const cos = Math.cos(-cang);
        const sin = Math.sin(-cang);
        for (const ps of list) {
          if (ps.worldSpace) {
            ps._groupXform = groupXform;
            try {
              ps.render(viewProj, w, h, cam.projW, cam.projH);
            } finally {
              ps._groupXform = null;
            }
            continue;
          }
          const prev = {
            ox: ps.originX, oy: ps.originY, sx: ps.scaleX, sy: ps.scaleY,
            az: ps.angleZ, ss: ps.sysScale, stx: ps.spriteStretchX, sty: ps.spriteStretchY,
          };
          const dx = prev.ox - cx;
          const dy = prev.oy - cy;
          ps.originX = gw / 2 + (dx * cos - dy * sin) / csx;
          ps.originY = gh / 2 + (dx * sin + dy * cos) / csy;
          ps.scaleX = prev.sx / csx;
          ps.scaleY = prev.sy / csy;
          ps.angleZ = prev.az - cang;
          const asx = Math.abs(ps.scaleX);
          const asy = Math.abs(ps.scaleY);
          ps.sysScale = Math.min(asx, asy) || 1;
          ps.spriteStretchX = asx / ps.sysScale;
          ps.spriteStretchY = asy / ps.sysScale;
          try {
            ps.render(viewProj, w, h, cam.projW, cam.projH);
          } finally {
            ps.originX = prev.ox; ps.originY = prev.oy;
            ps.scaleX = prev.sx; ps.scaleY = prev.sy;
            ps.angleZ = prev.az; ps.sysScale = prev.ss;
            ps.spriteStretchX = prev.stx; ps.spriteStretchY = prev.sty;
          }
        }
        return;
      }
      for (const ps of list) ps.render(viewProj, w, h, cam.projW, cam.projH);
    },
  );

  reportDiag(rt, cfg, `particles: ${particleSystems.length} systems, ${builtinTexCount} builtin tex generated`, "info");

  (window as unknown as Record<string, unknown>).__particleStats = () => ({
    t: particleClock.t,
    systems: particleSystems.map((ps) => {
      let live = 0;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let minS = Infinity;
      let maxS = -Infinity;
      let frameMixMax = 0;
      for (const p of ps.pool) {
        if (!p.alive) continue;
        live++;
        if ((p.frameMix || 0) > frameMixMax) frameMixMax = p.frameMix;
        const px = ps.originX + p.x * ps.scaleX;
        const py = ps.originY + p.y * ps.scaleY;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        const s = Math.abs(p.size) * ps.sysScale;
        if (s < minS) minS = s;
        if (s > maxS) maxS = s;
      }
      return {
        layer: ps.layer && ps.layer.name,
        opacityMul: Math.round(ps.opacityMul * 10000) / 10000,
        live,
        max: ps.maxCount,
        blend: ps.blend,
        renderer: ps.renderers.map((r: any) => r.kind).join("+"),
        origin: [Math.round(ps.originX), Math.round(ps.originY)],
        bbox: live ? [Math.round(minX), Math.round(minY), Math.round(maxX), Math.round(maxY)] : null,
        size: live ? [Math.round(minS), Math.round(maxS)] : null,
        frameCount: ps.frameCount,
        frameMixMax: Math.round(frameMixMax * 1000) / 1000,
        refract: !!ps.refract,
        refractAmount: Math.round((Number.isFinite(ps.refractAmount) ? ps.refractAmount : 0.05) * 1000) / 1000,
      };
    }),
  });

  (window as unknown as Record<string, unknown>).__particleToggle = (on: boolean, onlyIndex?: number) => {
    for (let i = 0; i < particleSystems.length; i++) {
      particleSystems[i].setVisible(onlyIndex === undefined ? on : i === onlyIndex);
    }
    return particleSystems.length;
  };

  return {
    pointerSrc,
    inputView,
    engineTimers,
    timerOpts,
    particleSystems,
    particleDirty,
    particleSystemsByLayer,
    particleClock,
    setParticleQualityOff: (off: boolean) => {
      particleQualityOff = off;
    },
    buildParticleSystem,
  };
}
