// Relative background travel, not metric distance. The foreground is the
// convergence plane. White moves most, black stays fixed.
function smooth(lo, hi, v) {
  const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
}

export function backgroundTravel(img, width, height, still = []) {
  const distance = new Float32Array(width * height);
  const unit = Math.max(width, height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width,
        v = (y + 0.5) / height;
      const k = (Math.floor(v * img.height) * img.width + Math.floor(u * img.width)) * img.channels;
      const r = img.data[k],
        g = img.data[k + 1],
        b = img.data[k + 2];
      // Protect near warm structures and the top canopy in daylight artwork.
      // A local vote below ignores tiny bright details in the distance.
      const near =
        (r > b + 43 && r > g + 8 && ((v < 0.14 && b < 172) || v > 0.63 || b < 136)) ||
        (v < 0.22 && g > b + 20 && b < 150) ||
        (v > 0.73 && Math.max(r, g, b) < 110);
      distance[y * width + x] = near ? 0 : unit;
    }
  const initial = distance.slice();
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width,
        v = (y + 0.5) / height;
      let near = 0;
      for (let j = -2; j <= 2; j++)
        for (let i = -2; i <= 2; i++) {
          if (x + i >= 0 && x + i < width && initial[(y + j) * width + x + i] === 0) near++;
        }
      distance[y * width + x] =
        near >= 13 || still.some(([l, t, w, h]) => u >= l && u <= l + w && v >= t && v <= t + h) ? 0 : unit;
    }
  // Chamfer distance keeps the UV derivative bounded near fixed geometry.
  for (const dir of [1, -1]) {
    for (let n = 0; n < distance.length; n++) {
      const i = dir === 1 ? n : distance.length - 1 - n;
      const x = i % width,
        above = i - dir * width;
      const prev = x - dir >= 0 && x - dir < width,
        next = x + dir >= 0 && x + dir < width;
      let d = distance[i];
      if (prev) d = Math.min(d, distance[i - dir] + 1);
      if (above >= 0 && above < distance.length) {
        d = Math.min(d, distance[above] + 1);
        if (prev) d = Math.min(d, distance[above - dir] + Math.SQRT2);
        if (next) d = Math.min(d, distance[above + dir] + Math.SQRT2);
      }
      distance[i] = d;
    }
  }
  return Uint8Array.from(distance, (d, i) => {
    const x = i % width,
      y = Math.floor(i / width),
      v = (y + 0.5) / height;
    const margin = Math.min(x, y, width - 1 - x, height - 1 - y);
    const inside = smooth(0, 0.075 * unit, margin) * smooth(0.01 * unit, 0.095 * unit, d);
    // Distant skyline, headland and receding water meet continuously.
    const far = 1 - 0.26 * smooth(0.23, 0.42, v) - 0.74 * smooth(0.56, 0.92, v);
    return Math.round(255 * inside * far);
  });
}

export function pinForeground(scene, ids, protectedPaths, check) {
  check(
    scene.general?.cameraparallax === true &&
      Array.isArray(ids) &&
      ids.length <= 64 &&
      ids.every((id) => Number.isSafeInteger(id) && id >= 0) &&
      new Set(ids).size === ids.length,
    "INVALID_PARALLAX",
    "背景视差需要开启相机视差，并明确要固定的图层 ID",
  );
  const changed = [];
  for (const layer of scene.objects) {
    const depth = layer.parallaxDepth;
    if (depth == null || depth === "0 0") continue;
    const id = layer.id;
    check(
      ids.includes(id) &&
        typeof depth === "string" &&
        depth.trim().split(/\s+/).length === 2 &&
        depth
          .trim()
          .split(/\s+/)
          .every((n) => Number.isFinite(Number(n))) &&
        !changed.includes(id),
      "INVALID_PARALLAX",
      "需要逐一指定有视差的图层，暂不支持动态深度",
      { id },
    );
    check(
      !protectedPaths.has("layers[" + id + "]") &&
        ![true, 1, "true", "1"].includes(layer.locktransforms?.value ?? layer.locktransforms),
      "PROTECTED_TARGET",
      "无法固定受保护或锁定的图层",
      { id },
    );
    layer.parallaxDepth = "0 0";
    changed.push(id);
  }
  check(ids.length === changed.length, "INVALID_PARALLAX", "固定图层列表与当前工程不一致");
  return changed;
}
