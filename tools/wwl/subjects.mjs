import { requireThat as check } from "./project.mjs";

// Split disjoint silhouettes without thresholding soft edge pixels twice.
// Coordinate space is the union crop. Record bounds on the original canvas.
export function separateSubjects(subject, rect, canvasSize) {
  const [left, top, w, h] = rect;
  const labels = new Uint8Array(w * h),
    queue = new Uint32Array(w * h);
  const groups = [];
  for (let i = 0; i < labels.length; i++) {
    if (labels[i] || !subject[4 * i + 3]) continue;
    let size = 1,
      x0 = w,
      x1 = 0,
      y0 = h,
      y1 = 0;
    queue[0] = i;
    labels[i] = 255;
    for (let j = 0; j < size; j++) {
      const k = queue[j],
        x = k % w,
        y = Math.floor(k / w);
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      for (let b = Math.max(0, y - 1); b <= Math.min(h - 1, y + 1); b++) {
        for (let a = Math.max(0, x - 1); a <= Math.min(w - 1, x + 1); a++) {
          const next = b * w + a;
          if (!labels[next] && subject[4 * next + 3]) {
            labels[next] = 255;
            queue[size++] = next;
          }
        }
      }
    }
    if (size < 32) continue;
    check(groups.length < 32, "TOO_MANY_SUBJECTS", "最多分离 32 个独立主体，请先清理遮罩");
    groups.push({ x0, x1, y0, y1 });
    for (let j = 0; j < size; j++) labels[queue[j]] = groups.length;
  }
  if (groups.length < 2) return [{ subject, rect }];

  // Assign isolated antialiased flecks to the nearest substantial silhouette.
  // Keep the original bounds immutable so assignment is scan-order independent.
  const bounds = structuredClone(groups);
  for (let k = 0; k < labels.length; k++)
    if (labels[k] === 255) {
      const x = k % w,
        y = Math.floor(k / w);
      let nearest = 0,
        best = Infinity;
      for (const [id, b] of groups.entries()) {
        const distance = Math.max(b.x0 - x, 0, x - b.x1) ** 2 + Math.max(b.y0 - y, 0, y - b.y1) ** 2;
        if (distance < best) {
          best = distance;
          nearest = id;
        }
      }
      labels[k] = nearest + 1;
      const b = bounds[nearest];
      b.x0 = Math.min(b.x0, x);
      b.x1 = Math.max(b.x1, x);
      b.y0 = Math.min(b.y0, y);
      b.y1 = Math.max(b.y1, y);
    }
  let total = canvasSize;
  return bounds.map((b, id) => {
    const x = Math.max(0, b.x0 - 2),
      y = Math.max(0, b.y0 - 2);
    const width = Math.min(w, b.x1 + 3) - x,
      height = Math.min(h, b.y1 + 3) - y;
    total += width * height;
    check(total <= 33554432, "INVALID_LAYOUT", "各图层合计像素超过场景上限");
    const pixels = new Uint8Array(width * height * 4);
    for (let j = 0; j < height; j++)
      for (let i = 0; i < width; i++) {
        const k = (y + j) * w + x + i;
        if (labels[k] === id + 1) pixels.set(subject.subarray(k * 4, k * 4 + 4), 4 * (j * width + i));
      }
    return { subject: pixels, rect: [left + x, top + y, width, height] };
  });
}
