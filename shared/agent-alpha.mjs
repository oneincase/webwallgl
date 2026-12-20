// Non-destructive alpha editing. The texture, model and material are local copies.
// A restoration never introduces visibility in pixels transparent in the source.
import { readLayer } from "./agent-rig.mjs";
import { encodeTexRgba } from "../renderer/vendor/we-scene/pkg/tex-write.js";

const unit = (n) => Number.isFinite(n) && n >= 0 && n <= 1;
export function refineAlpha(source, scene, op, protectedPaths, check) {
  const { layerId: id, strokes } = op;
  check(
    Object.keys(op).every((k) => ["op", "layerId", "strokes"].includes(k)) &&
      Number.isSafeInteger(id) &&
      id >= 0 &&
      Array.isArray(strokes) &&
      strokes.length >= 1 &&
      strokes.length <= 32 &&
      strokes.every(
        (s) =>
          s &&
          Object.keys(s).every((k) => ["mode", "center", "radius", "feather"].includes(k)) &&
          ["erase", "restore"].includes(s.mode) &&
          Array.isArray(s.center) &&
          s.center.length === 2 &&
          s.center.every(unit) &&
          unit(s.radius) &&
          s.radius >= 0.001 &&
          s.radius <= 0.5 &&
          unit(s.feather ?? 0.25),
      ),
    "INVALID_BRUSH",
    "需要 1 到 32 个有效的擦除或恢复笔触",
  );
  const matches = scene.objects.filter((o) => String(o.id) === String(id)),
    layer = matches[0];
  check(
    matches.length === 1 && typeof layer.image === "string" && !layer.animationlayers?.length,
    "INVALID_LAYER",
    "需要静态图片层",
  );
  check(
    !protectedPaths.has("layers[" + id + "]") &&
      ![true, 1, "true", "1"].includes(layer.locktransforms?.value ?? layer.locktransforms),
    "PROTECTED_TARGET",
    "部件已锁定或受保护",
  );
  const { model, material, img } = readLayer(source, layer, check);
  const { width: w, height: h, data } = img,
    rgba = new Uint8Array(data);
  const slug = "wwgl_alpha_" + id,
    owner = "models/" + slug + ".json",
    mat = "materials/" + slug + ".json",
    tex = "materials/" + slug + ".tex";
  const occupied = new Set(source.pkg.entries.map((e) => e.name.toLowerCase()));
  check(![owner, mat, tex].some((f) => occupied.has(f)), "RESOURCE_CONFLICT", "已存在同名资源");
  let visits = 0;
  for (const {
    center: [u, v],
    radius,
    mode,
    feather = 0.25,
  } of strokes) {
    const cx = u * w,
      cy = v * h,
      r = radius * h;
    const x0 = Math.max(0, Math.floor(cx - r)),
      x1 = Math.min(w, Math.ceil(cx + r)),
      y0 = Math.max(0, Math.floor(cy - r)),
      y1 = Math.min(h, Math.ceil(cy + r));
    visits += (x1 - x0) * (y1 - y0);
    check(visits <= 33554432, "BRUSH_LIMIT", "笔触面积过大，请缩小选区");
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (d > r) continue;
        const t = feather === 0 ? 1 : Math.min(1, (1 - d / r) / feather),
          a = t * t * (3 - 2 * t);
        const i = (y * w + x) * 4 + 3;
        rgba[i] = Math.round(rgba[i] * (1 - a) + (mode === "erase" ? 0 : data[i]) * a);
      }
  }
  let changed = 0,
    visible = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    if (data[i] !== rgba[i]) changed++;
    if (rgba[i] >= 8) visible++;
  }
  check(changed > 0, "NO_CHANGE", "遮罩没有产生变化");
  check(visible > 0, "EMPTY_SELECTION", "不能删除全部可见像素");
  const before = layer.image;
  layer.image = owner;
  const files = [
    [owner, { ...model, material: mat }],
    [mat, { ...material, passes: [{ ...material.passes[0], textures: [slug] }] }],
    [tex, encodeTexRgba({ width: w, height: h, rgba, mips: false, lz4: false })],
  ].map(([name, value]) => ({
    name,
    group: owner,
    data: value instanceof Uint8Array ? value : new TextEncoder().encode(JSON.stringify(value)),
  }));
  return {
    files,
    change: {
      path: "layers[" + id + "].image",
      before,
      after: owner,
      alphaEdit: { layerId: id, width: w, height: h, changed, visible, strokes },
      directLayers: [id],
      scriptCandidates: [],
      added: files.map((f) => f.name),
    },
  };
}
