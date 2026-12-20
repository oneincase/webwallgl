import { fitWindow, applyCameraZoom, cameraZoomOf } from "../../renderer/vendor/we-scene/render/math.js";
// Explicit viewports select composition previews. Fixture checks use a separate contract.
import { requireThat as check } from "./project.mjs";
const edge = { type: "integer", minimum: 64, maximum: 4096 };
const fits = ["cover", "contain", "stretch"];
const maxFrames = 4;
export const previewFields = {
  times: {
    type: "array",
    minItems: 1,
    maxItems: maxFrames,
    items: { type: "number", minimum: 0, maximum: 600 },
    description: "One scene time in seconds per viewport. Seek after settling. Repeat a viewport to sample a loop.",
  },
  viewports: {
    type: "array",
    minItems: 1,
    maxItems: maxFrames,
    items: { type: "array", minItems: 2, maxItems: 2, items: edge },
    description: "Ordered [width,height] pairs, up to 12 megapixels total. Selects script-free preview mode.",
  },
  fit: { type: "string", enum: fits, default: "cover" },
  waitMs: {
    type: "integer",
    minimum: 0,
    maximum: 3000,
    default: 650,
    description: "Settling time after mount for each preview. Not a seek time.",
  },
};
export function previewOptions({ viewports, fit = "cover", waitMs = 650, frameIndex, times }) {
  check(
    frameIndex === undefined &&
      Array.isArray(viewports) &&
      viewports.length > 0 &&
      viewports.length <= maxFrames &&
      viewports.every(
        (pair) =>
          Array.isArray(pair) &&
          pair.length === 2 &&
          pair.every((x) => Number.isSafeInteger(x) && x >= edge.minimum && x <= edge.maximum),
      ) &&
      viewports.reduce((sum, [w, h]) => sum + w * h, 0) <= 12000000,
    "INVALID_ARGS",
    "预览使用 1 到 4 组 [宽,高]，每边 64 到 4096，总计不超过 1200 万像素。不能同时传 frameIndex",
  );
  check(
    fits.includes(fit) && Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= 3000,
    "INVALID_ARGS",
    "画面适配方式或等待时间无效",
  );
  check(
    times === undefined ||
      (Array.isArray(times) &&
        times.length === viewports.length &&
        times.every((t) => Number.isFinite(t) && t >= 0 && t <= 600)),
    "INVALID_ARGS",
    "每个画幅需要一个 0 到 600 秒的时间点",
  );
  return { viewports, fit, waitMs, times };
}

// Nominal centered orthographic framing in design pixels, before per-layer motion.
export function framing(scene, { viewports, fit }) {
  const { width: w, height: h } = scene.general?.orthogonalprojection ?? {};
  if (![w, h].every((v) => Number.isFinite(v) && v > 0)) return null;
  let left = 0,
    top = 0,
    right = w,
    bottom = h;
  const windows = viewports.map(([width, height]) => {
    const window = fitWindow(fit, w, h, width, height);
    applyCameraZoom(window, cameraZoomOf(scene));
    const { offX, offY, viewW, viewH } = window;
    left = Math.max(left, offX);
    top = Math.max(top, offY);
    right = Math.min(right, offX + viewW);
    bottom = Math.min(bottom, offY + viewH);
    return window;
  });
  return { canvas: [w, h], windows, commonRect: [left, top, right - left, bottom - top] };
}
