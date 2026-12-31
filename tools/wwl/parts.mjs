import { parseTex, decodeMip0 } from "../../renderer/vendor/we-scene/pkg/texture.js";
import { encode } from "fast-png";
import { parseMDL } from "../../renderer/vendor/we-scene/render/mdl-parse.js";
import { requireThat as check } from "./project.mjs";

const hints = [
  ["cursor", /指针|cursor/i],
  ["lid", /眼皮|眼睑|eyelid/i],
  ["brow", /眉|brow/i],
  ["eye", /眼|瞳|eye|iris/i],
  ["hair", /发|刘海|hair|bangs/i],
  ["face", /脸|头部|head|face/i],
  ["body", /躯干|身体|主体|body|torso/i],
  ["hand", /手|hand/i],
  ["cloth", /裙|衣|围巾|scarf|skirt/i],
  ["accessory", /耳环|耳坠|飘带|ribbon|earring/i],
];
const value = (v) => v?.value ?? v;

// Object order and transform ancestry are independent. Keep non-image drivers.
export function inspectParts(source, visibility, masks) {
  const objects = source.scene.objects,
    ids = new Map(),
    models = new Map(),
    issues = [];
  const byLayer = new Map();
  for (const m of masks)
    for (const { layer, ...slot } of m.slots) {
      if (!byLayer.has(layer)) byLayer.set(layer, []);
      byLayer.get(layer).push({ path: m.path, ...slot });
    }
  // masks() groups shared resources by path. Restore pass order for partView.index.
  for (const slots of byLayer.values())
    slots.sort((a, b) => a.effect - b.effect || a.pass - b.pass || a.slot - b.slot);
  const layers = objects.map((o, order) => {
    if (ids.has(o.id)) issues.push({ id: o.id, reason: "DUPLICATE_ID" });
    const image = value(o.image),
      model = source.json(image),
      material = model?.material;
    const puppet = value(model?.puppet);
    if (typeof puppet === "string" && puppet) {
      const key = puppet.toLowerCase();
      if (!models.has(key)) {
        const record = { file: puppet, instances: [] };
        models.set(key, record);
        try {
          const mdl = parseMDL(source.asset(puppet));
          record.bones = mdl.bones.map(({ name, parent }, index) => ({ index, name, parent }));
          record.attachments = mdl.attachments ?? [];
          record.clips = mdl.animations.map(({ id, name, frameCount, fps }) => ({ id, name, frameCount, fps }));
        } catch {
          issues.push({ file: puppet, reason: "UNREADABLE_MODEL" });
        }
      }
      models.get(key).instances.push(o.id);
    }
    const row = {
      id: o.id,
      name: o.name,
      order,
      parent: o.parent ?? null,
      attachment: o.attachment,
      children: [],
      locked: [true, 1, "1", "true"].includes(value(o.locktransforms)),
      origin: value(o.origin),
      size: value(o.size),
      hint: hints.find(([, re]) => re.test(o.name))?.[0] ?? null,
      image,
      material,
      textures: source.json(material)?.passes?.map((p) => p.textures),
      puppet,
      tracks: o.animationlayers?.map(({ id, animation, name }) => ({ id, animation, name })),
      visibility: visibility[order],
      masks: byLayer.get(o.id) ?? [],
      effects: o.effects?.map((e) => e.file),
    };
    ids.set(o.id, row);
    return row;
  });
  for (const layer of layers) {
    const parent = ids.get(layer.parent);
    if (layer.parent != null && !parent) issues.push({ id: layer.id, reason: "MISSING_PARENT" });
    parent?.children.push(layer.id);
    const seen = new Set();
    for (let p = layer; p; p = ids.get(p.parent)) {
      if (seen.has(p.id)) {
        issues.push({ id: layer.id, reason: "PARENT_CYCLE" });
        break;
      }
      seen.add(p.id);
      if (p.parent == null) break;
    }
  }
  return { schema: "wwl.parts/1", layers, models: [...models.values()], issues };
}

// Select review sets without touching the source or inferring display order from names.
export function partView(objects, id, mode) {
  const ids = new Map(objects.map((o) => [o.id, o]));
  check(
    ids.size === objects.length && ids.has(id) && ["solo", "chain", "omit", "masks"].includes(mode),
    "INVALID_VIEW",
    "请指定唯一图层和有效的查看方式",
  );
  const selected = new Set([id]);
  if (mode === "chain") {
    let o = ids.get(id);
    while (o.parent != null) {
      check(ids.has(o.parent) && !selected.has(o.parent), "INVALID_PARENT", "父链缺失或循环");
      selected.add(o.parent);
      o = ids.get(o.parent);
    }
  }
  return objects.filter((o) => (mode === "omit" ? !selected.has(o.id) : selected.has(o.id))).map((o) => o.id);
}

export function reviewParts(input, view) {
  check(
    view &&
      Object.keys(view).every((k) => ["layerId", "mode", "index"].includes(k)) &&
      Number.isSafeInteger(view.layerId),
    "INVALID_VIEW",
    "需要指定部件 ID",
  );
  const { layerId, mode, index = 0 } = view;
  const objects = input.scene.objects;
  const ids = partView(objects, layerId, mode);
  if (mode === "masks") {
    const layer = objects.find((o) => o.id === layerId);
    const paths = (layer.effects ?? [])
      .flatMap((e) => (e.passes ?? []).flatMap((p) => (p.textures ?? []).map(value)))
      .filter((v) => typeof v === "string" && /^masks\//i.test(v));
    check(Number.isSafeInteger(index) && index >= 0 && index < paths.length, "INVALID_VIEW", "没有对应的遮罩");
    const file = paths[index],
      bytes = input.asset("materials/" + file + ".tex");
    check(bytes, "MISSING_TEXTURE", "遮罩不在包内");
    const tex = parseTex(bytes);
    check(tex.width * tex.height <= 16777216 && !tex.isVideo, "INVALID_TEXTURE", "遮罩尺寸或格式不支持");
    const mip = decodeMip0(tex);
    check(mip.png || mip.rgba, "INVALID_TEXTURE", "无法解码遮罩");
    const png = mip.png ?? encode({ width: mip.width, height: mip.height, channels: 4, depth: 8, data: mip.rgba });
    return { mask: file, images: [Buffer.from(png)] };
  }
  // Do not detach the child. Its ancestors still provide transforms and skinning.
  const scene = structuredClone(input.scene),
    keep = new Set(ids);
  const ancestors = new Set(mode === "solo" ? partView(objects, layerId, "chain") : []);
  for (const o of scene.objects) {
    if (keep.has(o.id)) {
      if (mode !== "omit") o.visible = true;
    } else if (ancestors.has(o.id) || mode === "omit") {
      if (ancestors.has(o.id)) o.visible = true;
      o.alpha = 0;
    } else o.visible = false;
  }
  return { scene, ids };
}
