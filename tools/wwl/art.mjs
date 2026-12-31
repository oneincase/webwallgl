import fs from "node:fs";
import path from "node:path";
import { encode } from "fast-png";
import { readPixels } from "../../shared/agent-png.mjs";
import { writePkg } from "../../renderer/vendor/we-scene/pkg/container.js";
import { encodeTexImage } from "../../renderer/vendor/we-scene/pkg/tex-write.js";
import { destination, regularFile, writeNew, requireThat as check, snapshot } from "./project.mjs";

// A four-connected flood fill only removes border-connected pixels of a plain backdrop.
// Enclosed highlights are part of the subject. Never key a busy or transparent background automatically.
function cutBorder(data, w, h, tolerance) {
  const queue = new Uint32Array(w * h);
  let head = 0,
    end = 0;
  const r = data[0],
    g = data[1],
    b = data[2];
  function match(i) {
    return (
      Math.max(Math.abs(r - data[i * 4]), Math.abs(g - data[i * 4 + 1]), Math.abs(b - data[i * 4 + 2])) <= tolerance
    );
  }
  function mark(i) {
    if (!data[i * 4 + 3] || !match(i)) return;
    data[i * 4 + 3] = 0;
    queue[end++] = i;
  }
  for (const i of [0, w - 1, w * (h - 1), w * h - 1])
    check(data[i * 4 + 3] === 255 && match(i), "AMBIGUOUS_BORDER", "四角底色不一致，请先拆图或提供透明底");
  for (let i = 0; i < w; i++) {
    mark(i);
    mark(i + w * (h - 1));
  }
  for (let i = 0; i < h; i++) {
    mark(i * w);
    mark(i * w + w - 1);
  }
  while (head < end) {
    const i = queue[head++];
    if (i % w > 0) mark(i - 1);
    if (i % w < w - 1) mark(i + 1);
    if (i >= w) mark(i - w);
    if (i < w * (h - 1)) mark(i + w);
  }
  check(end < w * h, "EMPTY_SELECTION", "去底后没有主体");
  return end;
}
export function createArt(input, out, removeBorder) {
  const filename = path.resolve(input),
    folder = path.dirname(filename);
  const root = destination(out);
  check(!fs.lstatSync(root, { throwIfNoEntry: false }), "OUTPUT_EXISTS", "请使用新工程目录");
  const png = /\.png$/i.test(filename);
  check(png || removeBorder === undefined, "INVALID_ARGS", "多图层请为每一层单独声明 removeBorder");
  const spec = png
    ? { schema: "wwl.art/1", layers: [{ file: path.basename(filename), removeBorder }] }
    : JSON.parse(regularFile(filename));
  check(
    spec?.schema === "wwl.art/1" && Array.isArray(spec.layers) && spec.layers.length > 0 && spec.layers.length <= 64,
    "INVALID_ART",
    "需要 PNG 或含 1 到 64 层的 wwl.art/1 清单",
  );
  const project = {
    type: "scene",
    file: "scene.json",
    title: spec.title ?? path.parse(filename).name,
    general: { properties: {} },
  };
  check(typeof project.title === "string", "INVALID_ART", "标题须为文字");
  const files = [],
    objects = [],
    summary = [];
  const put = (name, data) =>
    files.push({ name, data: data instanceof Uint8Array ? data : Buffer.from(JSON.stringify(data)) });
  let width,
    height,
    lastFile,
    img,
    original,
    total = 0;
  for (const [n, layer] of spec.layers.entries()) {
    check(
      layer &&
        typeof layer.file === "string" &&
        /^[^/\\\0]+\.png$/i.test(layer.file) &&
        Object.keys(layer).every((k) =>
          ["name", "file", "crop", "rect", "depth", "removeBorder", "lockTransforms"].includes(k),
        ),
      "INVALID_ART",
      "只接受清单同目录的 PNG 与已知图层字段",
    );
    if (lastFile !== layer.file) {
      original = regularFile(path.join(folder, layer.file));
      img = readPixels(original, check);
      lastFile = layer.file;
    }
    const crop = layer.crop ?? [0, 0, img.width, img.height];
    const rect = layer.rect ?? [0, 0, crop[2], crop[3]];
    const valid = (a) =>
      Array.isArray(a) &&
      a.length === 4 &&
      a.every(Number.isSafeInteger) &&
      a[0] >= 0 &&
      a[1] >= 0 &&
      a[2] > 0 &&
      a[3] > 0;
    check(
      valid(crop) && valid(rect) && crop[0] + crop[2] <= img.width && crop[1] + crop[3] <= img.height,
      "INVALID_CROP",
      "原始像素矩形无效",
    );
    const [cx, cy, w, h] = crop,
      [x, y, W, H] = rect,
      depth = layer.depth ?? 0;
    if (!n) {
      width = W;
      height = H;
    }
    total += w * h;
    check(
      total <= 33554432 &&
        width <= 8192 &&
        height <= 8192 &&
        x + W <= width &&
        y + H <= height &&
        Number.isFinite(depth) &&
        Math.abs(depth) <= 1 &&
        (!n ? depth === 0 : true),
      "INVALID_LAYOUT",
      "首层必须为固定画布，后续图层必须在画布内，视差深度为 -1 到 1",
    );
    let bytes,
      removed = 0;
    if (!layer.crop && layer.removeBorder === undefined) bytes = original;
    else {
      const data = new Uint8Array(w * h * 4);
      for (let j = 0; j < h; j++)
        for (let i = 0; i < w; i++) {
          const k = ((j + cy) * img.width + cx + i) * img.channels,
            d = (j * w + i) * 4;
          data[d] = img.data[k];
          data[d + 1] = img.data[k + 1];
          data[d + 2] = img.data[k + 2];
          data[d + 3] = img.channels === 4 ? img.data[k + 3] : 255;
        }
      if (layer.removeBorder !== undefined) {
        check(
          Number.isInteger(layer.removeBorder) && layer.removeBorder >= 0 && layer.removeBorder <= 80,
          "INVALID_TOLERANCE",
          "去底容差为 0 到 80 的整数",
        );
        removed = cutBorder(data, w, h, layer.removeBorder);
      }
      bytes = encode({ width: w, height: h, data, channels: 4, depth: 8 });
    }
    const id = n + 1,
      name = layer.name ?? "Layer " + id,
      key = "wwl_art/" + id;
    check(
      typeof name === "string" && name.trim().length > 0 && !objects.some((o) => o.name === name),
      "INVALID_NAME",
      "图层需要唯一名称",
    );
    const image = "models/" + key + ".json",
      material = "materials/" + key + ".json";
    put(image, { width: W, height: H, material });
    put(material, {
      passes: [
        {
          shader: "genericimage2",
          combos: { VERSION: 2 },
          blending: "translucent",
          cullmode: "nocull",
          depthtest: "disabled",
          depthwrite: "disabled",
          textures: [key],
        },
      ],
    });
    put("materials/" + key + ".tex", encodeTexImage({ bytes, width: w, height: h }));
    objects.push({
      id,
      name,
      image,
      ...(layer.lockTransforms === true ? { locktransforms: true } : {}),
      origin: [x + W / 2, height - y - H / 2, 0].join(" "),
      scale: "1 1 1",
      angles: "0 0 0",
      parallaxDepth: depth + " " + depth,
    });
    summary.push({ id, name, rect, crop, depth, removed });
  }
  const general = {
    orthogonalprojection: { width, height },
    ambientcolor: "0.3 0.3 0.3",
    bloom: false,
    clearcolor: "0 0 0",
  };
  if (summary.some((o) => o.depth)) {
    project.general.properties.wwldepth = {
      type: "slider",
      text: "鼠标视差",
      min: 0,
      max: 1,
      step: 0.01,
      value: 0.36,
      order: 0,
    };
    Object.assign(general, {
      cameraparallax: true,
      cameraparallaxamount: { value: 0.36, user: "wwldepth" },
      cameraparallaxmouseinfluence: Math.min(0.2, 56 / Math.max(width, height)),
      cameraparallaxdelay: 0.14,
    });
  }
  if (spec.backgroundParallax === true) {
    check(!summary.some((o) => o.depth), "INVALID_LAYOUT", "背景视差要求前景图层固定");
    // Only the smoothed pointer feeds the effect. No camera translation.
    Object.assign(general, {
      cameraparallax: true,
      cameraparallaxamount: 0,
      cameraparallaxmouseinfluence: 0,
      cameraparallaxdelay: 0.14,
    });
  }
  put("scene.json", { camera: { center: "0 0 -1", eye: "0 0 0", up: "0 1 0" }, general, objects });
  const pkg = writePkg(files);
  fs.mkdirSync(root);
  try {
    writeNew(root, "project.json", JSON.stringify(project, null, 2) + "\n");
    writeNew(root, "scene.pkg", pkg);
    return { root, base: { sha256: snapshot(root).sha256 }, width, height, layers: summary };
  } catch (e) {
    fs.rmSync(root, { recursive: true, force: true });
    throw e;
  }
}
