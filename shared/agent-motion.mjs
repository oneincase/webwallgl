// Edits in texture UV space, shared by the editor, CLI and MCP.
const unit = (v) => Number.isFinite(v) && v >= 0 && v <= 1;
const smooth = (t) => t * t * (3 - 2 * t);

export function motionControls(op, n, check) {
  const { subdivisions = 6, offsets, brushes = [], keyframes, easing = "smooth", lag = 0 } = op;
  check(
    Number.isInteger(subdivisions) && subdivisions >= 3 && subdivisions <= 10,
    "INVALID_GRID",
    "每段细分数为 3 到 10",
  );
  check(
    offsets === undefined ||
      (Array.isArray(offsets) &&
        offsets.length === n &&
        offsets.every((x) => Number.isFinite(x) && Math.abs(x) <= 0.15)),
    "INVALID_JOINTS",
    "每根骨骼对应一个横向偏移，范围 ±0.15",
  );
  check(
    Array.isArray(brushes) &&
      brushes.length <= 24 &&
      brushes.every(
        (b) =>
          b &&
          Object.keys(b).every((k) => ["bone", "center", "radius", "strength"].includes(k)) &&
          Number.isInteger(b.bone) &&
          b.bone >= 0 &&
          b.bone < n &&
          Array.isArray(b.center) &&
          b.center.length === 2 &&
          b.center.every(unit) &&
          unit(b.strength) &&
          b.strength > 0 &&
          unit(b.radius) &&
          b.radius >= 0.005 &&
          b.radius <= 0.5,
      ),
    "INVALID_BRUSH",
    "权重笔触需指定骨骼编号、中心、半径和强度",
  );
  const count = Math.round((op.seconds ?? 4) * 24);
  if (keyframes !== undefined) {
    check(
      Array.isArray(keyframes) &&
        keyframes.length >= 3 &&
        keyframes.length <= 32 &&
        keyframes.every(
          (p, i) =>
            Array.isArray(p) &&
            p.length === 2 &&
            unit(p[0]) &&
            Number.isFinite(p[1]) &&
            Math.abs(p[1]) <= 1 &&
            (!i || (p[0] - keyframes[i - 1][0]) * count >= 1 - 1e-8),
        ) &&
        keyframes[0][0] === 0 &&
        keyframes.at(-1)[0] === 1 &&
        keyframes[0][1] === keyframes.at(-1)[1] &&
        keyframes.some((p) => p[1] !== keyframes[0][1]) &&
        ["smooth", "linear"].includes(easing) &&
        unit(lag) &&
        lag <= 0.35,
      "INVALID_CURVE",
      "循环曲线需要 3 到 32 个有序关键帧，首尾时间为 0 和 1、摆幅相同，相邻点至少间隔一帧",
    );
  } else check(op.lag === undefined && op.easing === undefined, "INVALID_CURVE", "延迟和缓动需要关键帧");
  const hits = brushes.map(() => 0);
  function sample(t, joint) {
    const phase = t - (lag * (joint - 1)) / Math.max(1, n - 2);
    const x = phase - Math.floor(phase);
    if (x === 1) return keyframes[0][1]; // Negative floating-point epsilon can wrap to exactly 1.
    const i = keyframes.findIndex((p) => p[0] > x);
    const [a, y] = keyframes[i - 1],
      [b, z] = keyframes[i];
    const f = (x - a) / (b - a);
    return y + (z - y) * (easing === "smooth" ? smooth(f) : f);
  }
  function paint(mesh, u, v, aspect) {
    const k = mesh.weights.length - 4;
    // Never move the automatically locked attachment band.
    if (mesh.boneIdx[k] === 0 && mesh.weights[k] === 1) return;
    for (const [i, b] of brushes.entries()) {
      const r = Math.hypot((u - b.center[0]) * aspect, v - b.center[1]) / b.radius;
      if (r >= 1) continue;
      const mix = b.strength * smooth(1 - r);
      const weights = new Map();
      for (let j = k; j < k + 4; j++) {
        const id = mesh.boneIdx[j];
        weights.set(id, (weights.get(id) ?? 0) + mesh.weights[j] * (1 - mix));
      }
      weights.set(b.bone, (weights.get(b.bone) ?? 0) + mix);
      const top = [...weights]
        .filter((p) => p[1] > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4);
      const sum = top.reduce((s, p) => s + p[1], 0);
      for (let j = 0; j < 4; j++) {
        mesh.boneIdx[k + j] = top[j]?.[0] ?? 0;
        mesh.weights[k + j] = (top[j]?.[1] ?? 0) / sum;
      }
      hits[i]++;
    }
  }
  function report() {
    check(hits.every(Boolean), "EMPTY_BRUSH", "权重笔触未覆盖可编辑顶点，请调整笔触位置、半径或细分数", { hits });
    if (!["subdivisions", "offsets", "brushes", "keyframes"].some((k) => Object.hasOwn(op, k))) return {};
    return {
      motion: {
        subdivisions,
        ...(offsets ? { offsets } : {}),
        brushes: brushes.map((b, i) => ({ ...b, hits: hits[i] })),
        ...(keyframes ? { keyframes, lag, easing } : {}),
      },
    };
  }
  return { subdivisions, sample, paint, report };
}
