// Convert one isolated, flexible silhouette into a native WE skinned image.
// Texture coordinates and user-facing anchors use the top-left of the image.
import { parseTex, decodeMip0 } from "../renderer/vendor/we-scene/pkg/texture.js";
import { encodeMDL } from "../renderer/vendor/we-scene/pkg/mdl-write.js";
import { parseMDL } from "../renderer/vendor/we-scene/render/mdl-parse.js";
import { computeSkinMatrices, skinnedMeshes } from "../renderer/vendor/we-scene/render/mdl-skin.js";
import { motionControls } from "./agent-motion.mjs";
import { readPixels } from "./agent-png.mjs";

const round = (x) => Math.round(x * 1e5) / 1e5;
const clamp = (x) => Math.max(0, Math.min(1, x));
export function textureFile(material) {
  const key = material?.passes?.[0]?.textures?.[0];
  return typeof key === "string" ? "materials/" + key + ".tex" : null;
}
export function readLayer(source, layer, check, allowRGB = false) {
  const model = source.json(layer.image);
  check(
    model && !model.puppet && [model.width, model.height].every((n) => Number.isFinite(n) && n >= 1 && n <= 8192),
    "INVALID_MODEL",
    "只支持有尺寸的静态图片模型",
  );
  const material = source.json(model.material),
    file = textureFile(material);
  check(
    file &&
      material.passes.length === 1 &&
      material.passes[0].shader === "genericimage2" &&
      material.passes[0].textures.length === 1 &&
      !layer.instance?.usertextures,
    "UNSUPPORTED_MATERIAL",
    "需要单张贴图的 genericimage2 材质",
  );
  const bytes = source.asset(file);
  check(bytes, "MISSING_TEXTURE", "未找到包内贴图", { file });
  const tex = parseTex(bytes);
  check(
    !tex.isVideo && !tex.frames?.list?.length && tex.width * tex.height <= 16777216,
    "INVALID_TEXTURE",
    "不支持图序列、视频或超大纹理",
  );
  const mip = decodeMip0(tex);
  const img = mip.png
    ? readPixels(mip.png, check)
    : { width: mip.width, height: mip.height, data: mip.rgba, channels: 4 };
  check(
    (img.channels === 4 || (allowRGB && img.channels === 3)) &&
      img.data &&
      img.width === tex.width &&
      img.height === tex.height,
    "NO_ALPHA",
    "请先分离为透明 PNG 图层",
  );
  return { model, material, img };
}

export function silhouette(img, check) {
  const { width: w, height: h, data } = img;
  let x0 = w,
    y0 = h,
    x1 = 0,
    y1 = 0,
    count = 0;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) {
    if (data[i * 4 + 3] < 8) continue;
    const x = i % w,
      y = Math.floor(i / w);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x + 1);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y + 1);
    mask[i] = 1;
    count++;
  }
  check(count >= 32 && count < w * h * 0.99, "NO_SILHOUETTE", "未找到可分离的透明轮廓");
  // Reject separate large islands. A single chain cannot move unrelated pieces independently.
  const queue = new Uint32Array(count);
  let largest = 0;
  for (let i = 0; i < mask.length; i++)
    if (mask[i]) {
      let tail = 0;
      const visit = (k) => {
        if (mask[k]) {
          mask[k] = 0;
          queue[tail++] = k;
        }
      };
      visit(i);
      for (let j = 0; j < tail; j++) {
        const k = queue[j],
          x = k % w;
        for (let dy = -1; dy <= 1; dy++) {
          const a = k + dy * w;
          if (x > 0) visit(a - 1);
          visit(a);
          if (x < w - 1) visit(a + 1);
        }
      }
      largest = Math.max(largest, tail);
    }
  check(largest >= 0.96 * count, "DISCONNECTED", "包含多个独立主体，请先拆到不同图层");
  return { bounds: [x0, y0, x1 - x0, y1 - y0], pixels: count, coverage: round(count / (w * h)) };
}

export function inspectRig(source, layer, check) {
  try {
    const model = source.json(layer.image);
    if (model?.puppet) return { layerId: layer.id, name: layer.name, ready: false, puppet: model.puppet };
    const { img } = readLayer(source, layer, check);
    const info = silhouette(img, check);
    return {
      layerId: layer.id,
      name: layer.name,
      ready: true,
      texture: [img.width, img.height],
      ...info,
      axis: info.bounds[2] > info.bounds[3] ? "horizontal" : "vertical",
    };
  } catch (e) {
    return { layerId: layer.id, name: layer.name, ready: false, reason: e.code ?? "INVALID_TEXTURE" };
  }
}

function generate(img, model, op, material, check) {
  const { width: w, height: h, data } = img,
    { width: W, height: H } = model;
  const info = silhouette(img, check);
  const [x0, y0, sw, sh] = info.bounds;
  const { pin, bones: n = 5, degrees = 12, seconds = 4 } = op;
  const controls = motionControls(op, n, check);
  const vertical = pin === "top" || pin === "bottom",
    reverse = pin === "bottom" || pin === "right";
  const span = vertical ? sh : sw,
    start = vertical ? y0 : x0;
  check(span >= n * 2, "SHORT_CHAIN", "主体长度不足以放置指定骨骼");
  const along = (x, y) => {
    const t = ((vertical ? y : x) - start) / span;
    return clamp(reverse ? 1 - t : t);
  };
  // Accumulate alpha-weighted transverse centroids around each joint, smoothing jagged contours.
  const totals = new Float64Array(n),
    centers = new Float64Array(n);
  for (let y = y0; y < y0 + sh; y++)
    for (let x = x0; x < x0 + sw; x++) {
      const a = data[4 * (y * w + x) + 3];
      if (a < 8) continue;
      const k = Math.min(n - 1, Math.round(along(x + 0.5, y + 0.5) * n));
      totals[k] += a;
      centers[k] += a * ((vertical ? x : y) + 0.5);
    }
  const anchors = Array.from(totals, (sum, i) => {
    check(sum > 0, "BROKEN_CHAIN", "关节之间缺少连续像素");
    const v = start + (reverse ? 1 - i / n : i / n) * span,
      c = centers[i] / sum;
    const cross = c / (vertical ? w : h) + (op.offsets?.[i] ?? 0);
    check(cross >= 0 && cross <= 1, "INVALID_JOINTS", "修正后的关节超出贴图范围", { joint: i });
    return vertical ? [round(cross), round(v / h)] : [round(v / w), round(cross)];
  });
  const bones = anchors.map(([u, v], i) => {
    const [p, q] = i ? anchors[i - 1] : [0.5, 0.5];
    return {
      name: i ? "joint_" + i : "anchor",
      parent: i - 1,
      matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, (u - p) * W, (q - v) * H, 0, 1],
    };
  });
  const cols = (vertical ? 2 : n) * controls.subdivisions,
    rows = (vertical ? n : 2) * controls.subdivisions;
  const mesh = { material, positions: [], indices: [], uvs: [], weights: [], boneIdx: [] };
  const index = new Map();
  function vertex(col, row) {
    const id = row * (cols + 1) + col;
    if (index.has(id)) return index.get(id);
    const u = col / cols,
      v = 1 - row / rows;
    const i = mesh.positions.length / 3;
    index.set(id, i);
    mesh.positions.push((u - 0.5) * W, (0.5 - v) * H, 0);
    mesh.uvs.push(u, v);
    // Keep the first half segment fixed. Neighbouring bones overlap smoothly.
    const t = Math.min(n - 1, Math.max(0, along(u * w, v * h) * n - 0.5)),
      a = Math.floor(t),
      f = t - a,
      s = f * f * (3 - 2 * f);
    mesh.weights.push(1 - s, s, 0, 0);
    mesh.boneIdx.push(a, Math.min(n - 1, a + 1), 0, 0);
    if (op.brushes?.length) controls.paint(mesh, u, v, w / h);
    return i;
  }
  // Bin non-zero alpha with a one-pixel sampling margin. Empty cells never become triangles.
  const cells = new Uint8Array(cols * rows);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (data[4 * (y * w + x) + 3]) {
        const r0 = Math.max(0, Math.floor(((h - y - 2) * rows) / h)),
          r1 = Math.min(rows - 1, Math.floor(((h - y + 1) * rows) / h));
        const c0 = Math.max(0, Math.floor(((x - 1) * cols) / w)),
          c1 = Math.min(cols - 1, Math.floor(((x + 2) * cols) / w));
        for (let r = r0; r <= r1; r++) cells.fill(1, r * cols + c0, r * cols + c1 + 1);
      }
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++)
      if (cells[r * cols + c]) {
        const a = vertex(c, r),
          b = vertex(c + 1, r),
          d = vertex(c, r + 1),
          e = vertex(c + 1, r + 1);
        mesh.indices.push(a, b, e, a, e, d);
      }
  const edits = controls.report();
  const fps = 24,
    frameCount = Math.round(seconds * fps);
  const tracks = bones.map(({ matrix: m }, i) => {
    const values = [];
    for (let f = 0; f <= frameCount; f++) {
      const phase = (2 * Math.PI * (f % frameCount)) / frameCount - i * 0.38;
      const amplitude =
        op.keyframes && i
          ? controls.sample((f % frameCount) / frameCount, i)
          : 0.86 * Math.sin(phase) + 0.14 * Math.sin(2 * phase);
      const z = i ? ((degrees * Math.PI) / 180 / (n - 1)) * amplitude : 0;
      values.push(m[12], m[13], 0, 0, 0, z, 1, 1, 1);
    }
    return values;
  });
  const bytes = encodeMDL({
    meshes: [mesh],
    bones,
    animations: [{ id: 1, name: "Sway", mode: "loop", fps, frameCount, tracks }],
  });
  const stats = verifyRig(bytes, check);
  return {
    bytes,
    rig: { ...info, pin, texture: [w, h], anchors, degrees, seconds: frameCount / fps, ...stats, ...edits },
  };
}

export function verifyRig(bytes, check) {
  const mdl = parseMDL(bytes);
  const {
    weights,
    boneIdx,
    indices,
    vertexCount,
    animations: [clip],
  } = mdl;
  check(
    clip && indices.length > 0 && Array.from(indices).every((i) => i < vertexCount),
    "INVALID_RIG",
    "索引或动画无效",
  );
  let fixed = 0;
  for (let i = 0; i < vertexCount; i++) {
    let sum = 0;
    for (let k = 4 * i; k < 4 * i + 4; k++) {
      check(weights[k] >= 0 && boneIdx[k] < mdl.bones.length, "INVALID_RIG", "无效的权重或骨骼索引");
      sum += weights[k];
    }
    if (weights[4 * i] === 1 && boneIdx[4 * i] === 0) fixed++;
    check(Math.abs(sum - 1) < 0.00001, "INVALID_RIG", "顶点权重和不为 1");
  }
  let minRatio = Infinity,
    maxTravel = 0,
    first,
    loopError = 0,
    fixedError = 0;
  function area(p, a, b, c) {
    return (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[a]);
  }
  for (let f = 0; f <= clip.frameCount; f++) {
    const skin = computeSkinMatrices(mdl, f / clip.fps, [{ animation: clip.id, blend: 1 }]);
    const p = skinnedMeshes(mdl, skin, false)[0].pos;
    if (!f) first = p;
    for (let k = 0; k < p.length; k += 3) {
      const d = Math.hypot(p[k] - mdl.positions[k], p[k + 1] - mdl.positions[k + 1]);
      maxTravel = Math.max(maxTravel, d);
      if (weights[(k / 3) * 4] === 1 && boneIdx[(k / 3) * 4] === 0) fixedError = Math.max(fixedError, d);
      if (f === clip.frameCount) loopError = Math.max(loopError, Math.hypot(p[k] - first[k], p[k + 1] - first[k + 1]));
    }
    for (let k = 0; k < indices.length; k += 3) {
      const a = 3 * indices[k],
        b = 3 * indices[k + 1],
        c = 3 * indices[k + 2];
      minRatio = Math.min(minRatio, area(p, a, b, c) / area(mdl.positions, a, b, c));
    }
  }
  check(
    fixed && fixedError < 0.001 && loopError < 0.001 && minRatio > 0.05 && maxTravel > 0.01,
    "UNSAFE_RIG",
    "动作未通过固定端、接缝或翻面检查，请降低摆幅或更换固定边",
  );
  return {
    vertices: vertexCount,
    triangles: indices.length / 3,
    fixed,
    minRatio: round(minRatio),
    maxTravel: round(maxTravel),
    fixedError: round(fixedError),
    loopError: round(loopError),
    samples: clip.frameCount + 1,
  };
}

export function rigImage(source, scene, project, op, protectedPaths, check) {
  const { layerId: id, bones = 5, degrees = 12, seconds = 4 } = op;
  check(
    Object.keys(op).every((k) =>
      [
        "op",
        "layerId",
        "pin",
        "bones",
        "degrees",
        "seconds",
        "subdivisions",
        "offsets",
        "brushes",
        "keyframes",
        "lag",
        "easing",
      ].includes(k),
    ) &&
      Number.isSafeInteger(id) &&
      id >= 0 &&
      ["top", "bottom", "left", "right"].includes(op.pin) &&
      Number.isInteger(bones) &&
      bones >= 2 &&
      bones <= 10 &&
      Number.isFinite(degrees) &&
      degrees >= 1 &&
      degrees <= 30 &&
      Number.isFinite(seconds) &&
      seconds >= 1 &&
      seconds <= 12,
    "INVALID_RIG",
    "需要固定边、2 到 10 根骨、1 到 30 度和 1 到 12 秒的循环",
  );
  const matches = scene.objects.filter((o) => String(o.id) === String(id)),
    layer = matches[0];
  check(
    matches.length === 1 && typeof layer.image === "string" && !layer.animationlayers?.length,
    "INVALID_LAYER",
    "必须指定唯一且未挂动画的图片图层",
  );
  check(
    !protectedPaths.has("layers[" + id + "]") &&
      ![true, 1, "true", "1"].includes(layer.locktransforms?.value ?? layer.locktransforms),
    "PROTECTED_TARGET",
    "无法修改锁定或受保护的图层",
  );
  const { model, material, img } = readLayer(source, layer, check);
  const key = "wwlrig" + id,
    slug = "wwgl_agent_rig_" + id,
    owner = "models/" + slug + ".json",
    mdl = "models/" + slug + ".mdl",
    mat = "materials/" + slug + ".json";
  const names = new Set(source.pkg.entries.map((e) => e.name.toLowerCase()));
  check(![owner, mdl, mat].some((s) => names.has(s)), "RESOURCE_CONFLICT", "同名资源已存在");
  const props = ((project.general ??= {}).properties ??= {});
  check(!Object.keys(props).some((k) => k.toLowerCase() === key), "PROPERTY_CONFLICT", "已有同名摆动属性");
  const { bytes, rig } = generate(img, model, op, mat, check);
  props[key] = {
    type: "slider",
    text: (layer.name || "#" + id) + " · 摆动",
    min: 0,
    max: 1,
    step: 0.01,
    value: 1,
    order: 1 + Math.max(0, ...Object.values(props).map((p) => (Number.isFinite(p.order) ? p.order : 0))),
  };
  const before = layer.image;
  layer.image = owner;
  layer.animationlayers = [
    { id: 1, animation: 1, name: "Sway", rate: 1, blend: { value: 1, user: key }, visible: true, additive: false },
  ];
  const files = [
    [owner, { ...model, material: mat, puppet: mdl, autosize: true }],
    [mat, { ...material, passes: [{ ...material.passes[0], shader: "genericimage4" }] }],
    [mdl, bytes],
  ].map(([name, value]) => ({
    name,
    group: owner,
    data: value instanceof Uint8Array ? value : new TextEncoder().encode(JSON.stringify(value)),
  }));
  return {
    files,
    change: {
      path: "layers[" + id + "].image",
      rig: { ...rig, layerId: id, property: key },
      before,
      after: owner,
      added: files.map((f) => f.name),
      directLayers: [id],
      scriptCandidates: [],
    },
  };
}
