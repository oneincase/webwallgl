import { requireThat as check } from "./project.mjs";

// Peel the frontmost layer first. An underplate depicts everything below this
// part, including the parts still to be extracted. Never sample a covered face
// from the original composite when processing a deeper mask.
export function splitParts(spec, src, width, height, load, split) {
  check(
    Array.isArray(spec) && spec.length > 0 && spec.length <= 32,
    "INVALID_PARTS",
    "请按从后到前的顺序提供 1 到 32 个部件",
  );
  const names = new Set(["背景"]);
  for (const p of spec) {
    check(
      p &&
        Object.keys(p).every((k) => ["name", "mask", "under", "anchor", "travel"].includes(k)) &&
        typeof p.name === "string" &&
        p.name.trim() &&
        !names.has(p.name) &&
        typeof p.mask === "string" &&
        (p.under === undefined || typeof p.under === "string") &&
        (p.anchor === undefined ||
          (Array.isArray(p.anchor) &&
            p.anchor.length === 2 &&
            p.anchor.every((n, i) => Number.isFinite(n) && n >= 0 && n <= [width, height][i]))) &&
        (p.travel === undefined || (Number.isInteger(p.travel) && p.travel >= 0 && p.travel <= 1024)),
      "INVALID_PARTS",
      "部件需要唯一名称、遮罩、可选的锚点和预计位移",
    );
    names.add(p.name);
  }
  const union = new Uint8Array(width * height),
    parts = [];
  let current = src,
    total = width * height;
  for (let i = spec.length - 1; i >= 0; i--) {
    const { name, mask, under, anchor, travel = 0 } = spec[i];
    const matte = load(mask, true);
    const { subject, plate, rect, corrected } = split(
      current,
      matte,
      width,
      height,
      under === undefined ? null : load(under, false),
      true,
    );
    const [x, y, w, h] = rect;
    total += w * h;
    check(total <= 33554432, "INVALID_LAYOUT", "部件裁切总像素超过工程预算");
    if (anchor)
      check(
        anchor[0] >= x && anchor[0] < x + w && anchor[1] >= y && anchor[1] < y + h,
        "INVALID_ANCHOR",
        "锚点在部件裁切外",
        { name },
      );
    const gap = new Uint8Array(w * h);
    let missing = 0,
      inherited = 0;
    for (let j = 0; j < w * h; j++) {
      const k = (y + Math.floor(j / w)) * width + x + (j % w);
      const a = subject[4 * j + 3];
      if (!a) continue;
      if (union[k] === 255) {
        inherited++;
        gap[j] = 128;
      }
      if (under === undefined) {
        gap[j] = 255;
        missing++;
      }
      union[k] = gap[j] ? 255 : Math.max(union[k], 1);
    }
    const band = travel ? exposure(subject, w, h, travel) : null;
    const anchorUV = anchor ? [(anchor[0] - x) / w, (anchor[1] - y) / h] : undefined;
    const review = {
      name,
      layerId: i + 2,
      rect,
      anchor,
      anchorUV,
      travel,
      ...(band
        ? { exposure: "exposure-" + (i + 1) + ".png", exposedPixels: band.reduce((n, v) => n + Number(v > 0), 0) }
        : {}),
      corrected,
      missing,
      inherited,
      fill: under === undefined ? "edge-extension" : "supplied",
      gap: "gap-" + (i + 1) + ".png",
      motion: missing || inherited ? "blocked" : "review",
    };
    parts.unshift({ subject, rect, name, gap, band, review });
    current = plate;
  }
  const composite = current.slice();
  for (const {
    subject,
    rect: [x, y, w, h],
  } of parts) {
    for (let j = 0; j < w * h; j++) {
      const k = ((y + Math.floor(j / w)) * width + x + (j % w)) * 3;
      for (let c = 0; c < 3; c++)
        composite[k + c] = Math.round(
          composite[k + c] + ((subject[j * 4 + c] - composite[k + c]) * subject[j * 4 + 3]) / 255,
        );
    }
  }
  let maxError = 0,
    changedPixels = 0;
  for (let i = 0; i < src.length; i += 3) {
    const d = Math.max(
      Math.abs(src[i] - composite[i]),
      Math.abs(src[i + 1] - composite[i + 1]),
      Math.abs(src[i + 2] - composite[i + 2]),
    );
    if (d) changedPixels++;
    maxError = Math.max(maxError, d);
  }
  check(maxError <= 1, "COMPOSITE_MISMATCH", "原位复合误差超过 1", { maxError, changedPixels });
  return {
    parts,
    plate: current,
    matte: union.map((v) => (v ? 255 : 0)),
    metrics: { maxError, changedPixels, parts: parts.map((p) => p.review) },
  };
}

// Conservative exposure band for any translation up to travel on either axis.
// The padded outside is empty, including when a crop meets a canvas edge.
function exposure(subject, w, h, travel) {
  const stride = w + 2,
    dist = new Uint16Array(stride * (h + 2));
  const band = new Uint8Array(w * h);
  for (let y = 1; y <= h; y++)
    for (let x = 1; x <= w; x++) {
      const i = y * stride + x;
      if (subject[((y - 1) * w + x - 1) * 4 + 3] === 255)
        dist[i] = 1 + Math.min(dist[i - 1], dist[i - stride - 1], dist[i - stride], dist[i - stride + 1]);
    }
  for (let y = h; y > 0; y--)
    for (let x = w; x > 0; x--) {
      const i = y * stride + x,
        j = (y - 1) * w + x - 1;
      dist[i] = Math.min(
        dist[i],
        1 + Math.min(dist[i + 1], dist[i + stride - 1], dist[i + stride], dist[i + stride + 1]),
      );
      if (dist[i] <= travel && subject[j * 4 + 3]) band[j] = 255;
    }
  return band;
}
