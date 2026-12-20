// Static library survey. Never evaluate project scripts.
import { getEntry } from "../../renderer/vendor/we-scene/pkg/container.js";
import fs from "node:fs";
import path from "node:path";
import { openScene, digest } from "./project.mjs";
const unwrap = (v) => (v && typeof v === "object" && Object.hasOwn(v, "value") ? v.value : v);
const incr = (map, key, n = 1) => (map[key] = (map[key] || 0) + n);
const counter = () => Object.create(null);
function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  if (!Array.isArray(node)) visit(node);
  for (const v of Object.values(node)) walk(v, visit);
}
const controls = new Set([
  "bool",
  "slider",
  "color",
  "textinput",
  "combo",
  "scenetexture",
  "usershortcut",
  "file",
  "directory",
]);

export function summarize({ project, bytes, pkg, scene, json }, id) {
  const objs = scene.objects,
    g = scene.general || {},
    res = g.orthogonalprojection;
  const props = Object.entries(project.general?.properties || {}),
    types = counter(),
    target = new Map();
  const declared = new Set(props.map(([k]) => k)),
    unmatched = new Set();
  const active = props.filter(([k, p]) => k !== "schemecolor" && controls.has(p.type));
  for (const [, p] of props) incr(types, p.type || "untyped");
  const r = {
    id,
    title: String(project.title || id)
      .replace(/[\u0000-\u001f]/g, " ")
      .slice(0, 110),
    bytes: bytes.length,
    sha256: digest(bytes),
    entries: pkg.entries.length,
    size: res ? [res.width, res.height] : null,
    objects: objs.length,
    props: props.length,
    types,
    controls: active.length,
    conditions: props.filter(([, p]) => typeof p.condition === "string" && p.condition.trim()).length,
    genericKeys: active.filter(([k]) => /^newproperty\d*$/i.test(k)).length,
    audio: project.general?.supportsaudioprocessing === true,
    bloom: unwrap(g.bloom) === true,
    parallax: unwrap(g.cameraparallax) === true,
    hdr: unwrap(g.hdr) === true,
    images: 0,
    particles: 0,
    particleRender: counter(),
    childEmit: 0,
    sounds: 0,
    text: 0,
    scriptText: 0,
    puppets: 0,
    models: 0,
    animLayers: 0,
    nested: 0,
    visibilityBindings: 0,
    visibilityScripts: 0,
    instances: 0,
    fx: 0,
    effects: counter(),
    mask: 0,
    maskedFx: 0,
    fxOnObjects: 0,
    maxFxStack: 0,
    thirdPartyFx: 0,
    scripted: 0,
    bindings: 0,
    unmatchedRefs: 0,
    curveSlots: 0,
    maskSet: 0,
  };
  const masks = new Set(),
    scripts = [],
    textScripts = [],
    particleNames = new Set(),
    audioParticle = new Set();
  for (const o of objs) {
    if (o.parent != null) r.nested++;
    if (o.visible?.user) r.visibilityBindings++;
    if (o.visible?.script) r.visibilityScripts++;
    if (o.instance) r.instances++;

    if (o.image) {
      r.images++;
      const m = json(unwrap(o.image));
      if (m?.puppet) r.puppets++;
    }
    if (typeof o.model === "string" && o.model.toLowerCase().endsWith(".mdl")) r.models++;
    r.animLayers += (o.animationlayers || []).length;
    if (o.sound) r.sounds++;
    if (o.particle) {
      r.particles++;
      const f = unwrap(o.particle),
        d = json(f);
      if (d) {
        particleNames.add(f);
        if (d.children?.length) r.childEmit++;
        for (const p of d.renderer || []) incr(r.particleRender, p.name || "?");
        walk(d, (part) => {
          if (Number(unwrap(part.audioprocessingmode)) > 0) audioParticle.add(f);
        });
      }
    }
    if (o.text !== undefined) {
      r.text++;
      if (typeof o.text?.script === "string" && o.text.script.trim()) {
        r.scriptText++;
        textScripts.push(o.text.script);
      }
    }
    walk(o, (v) => {
      if (v.user) {
        const k = typeof v.user === "string" ? v.user : v.user.name;
        if (k && !declared.has(k)) {
          r.unmatchedRefs++;
          unmatched.add(k);
        } else if (k) {
          r.bindings++;
          if (!target.has(k)) target.set(k, new Set());
          target.get(k).add(o.id);
        }
      }
      if (v.animation && typeof v.animation === "object") r.curveSlots++;
    });
    const fx = o.effects || [];
    r.maxFxStack = Math.max(r.maxFxStack, fx.length);
    if (fx.length) r.fxOnObjects++;
    for (const e of fx) {
      r.fx++;
      const f = String(e.file || "").toLowerCase();
      if (f.includes("/workshop/")) r.thirdPartyFx++;
      const family = f.split("/").at(-2) || "unknown";
      incr(r.effects, family);
      let masked = false;
      for (const ps of e.passes || [])
        for (const tex of ps.textures || []) {
          const t = unwrap(tex);
          if (typeof t === "string" && /^masks\//i.test(t)) {
            r.mask++;
            masks.add(t);
            masked = true;
          }
        }
      if (masked) r.maskedFx++;
    }
  }
  r.maskSet = masks.size;
  r.particleFiles = particleNames.size;
  r.audioParticle = audioParticle.size;
  r.maxFanout = Math.max(0, ...Array.from(target.values(), (x) => x.size));
  r.boundKeys = target.size;
  r.unmatchedKeys = unmatched.size;
  walk(scene, (v) => {
    if (typeof v.script === "string" && v.script.trim()) scripts.push(v.script);
  });
  r.scripted = scripts.length;
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, "");
  const code = scripts.map(strip).join("\n"),
    txt = textScripts.map(strip).join("\n");
  r.clock = /\bgetHours\s*\(/.test(txt) && /\bgetMinutes\s*\(/.test(txt);
  r.date = /\bget(?:Day|Month|Date|FullYear)\s*\(/.test(txt);
  r.dayCycle = /\bengine\.timeOfDay\b/.test(code) || !!r.effects.time_switching;
  r.audioScript = /\bregisterAudioBuffers\s*\(/.test(code);
  r.audioCombo = objs.some((o) =>
    o.effects?.some((e) => e.passes?.some((v) => Number(unwrap(v.combos?.AUDIOPROCESSING)) > 0)),
  );
  r.barCount = Object.entries(r.effects).reduce((sum, [k, n]) => sum + (k.includes("simple_audio_bars") ? n : 0), 0);
  r.bars = !!r.barCount;
  // Group objects using a bars effect by the two immediate ancestors.
  // This counts the stored branches only, without evaluating visibility.
  if (r.bars) {
    const byId = new Map(objs.map((o) => [o.id, o])),
      parents = new Set(),
      grandparents = new Set();
    const layers = objs.filter((o) =>
      o.effects?.some((e) =>
        String(e.file || "")
          .toLowerCase()
          .split("/")
          .at(-2)
          ?.includes("simple_audio_bars"),
      ),
    );
    for (const o of layers) {
      const parent = byId.get(o.parent);
      if (parent) {
        parents.add(parent.id);
        if (byId.has(parent.parent)) grandparents.add(parent.parent);
      }
    }
    r.barHierarchy = {
      layers: layers.length,
      parents: parents.size,
      grandparents: grandparents.size,
      visibilityBindings: layers.filter((o) => o.visible?.user).length,
    };
  }
  r.water = ["waterwaves", "waterripple", "waterflow"].some((k) => r.effects[k] > 0);
  r.audioShader = pkg.entries.some(
    (e) =>
      /\.(frag|vert)$/i.test(e.name) &&
      /g_AudioSpectrum(?:16|32|64)(?:Left|Right)/.test(Buffer.from(getEntry(pkg, e.name)).toString("utf8")),
  );
  r.mediaCallbacks = [
    ...new Set(Array.from(code.matchAll(/\bfunction\s+(media\w+Changed)\s*\(/g), (m) => m[1])),
  ].sort();
  r.cover = /\$mediaThumbnail\b/i.test(JSON.stringify(scene));
  r.prevCover = /\$mediaPreviousThumbnail\b/i.test(JSON.stringify(scene));
  r.cursor = [
    ...new Set(Array.from(code.matchAll(/\bfunction\s+cursor(Enter|Leave|Move|Up|Down|Click)\s*\(/g), (m) => m[1])),
  ].sort();
  r.shared = /\bshared\s*[.[]/.test(code);
  r.usesProps = /\b(?:applyUserProperties|engine\.userProperties)\b/.test(code);
  r.boneScript = /\b(?:getBoneTransform|setBoneTransform|getBoneIndex|applyBonePhysicsImpulse)\s*\(/.test(code);
  r.workshop = !!r.thirdPartyFx;
  return r;
}
export function survey(root) {
  const rows = [],
    skipped = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory() || !/^\d+$/.test(ent.name)) continue;
    const dir = path.join(root, ent.name);
    try {
      rows.push(summarize(openScene(dir), ent.name));
    } catch (e) {
      skipped.push({ id: ent.name, reason: e.code || "无法解析工程" });
    }
  }
  return { schema: "wwl.scene-census/1", rows, skipped };
}
