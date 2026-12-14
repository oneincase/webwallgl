import { type EditorControls, sampleAnimationChannel as sampleChannel } from "../../renderer/src/api/editor";
import type { MotionKey } from "../motion";
import { baseValue, getAnim } from "../keyframes";
import type { LayerNode } from "../doc";

// Show the local trajectory in the current parent's frame. Use the inverse of
// the drag conversion so parent rotation, scale, camera zoom and fit agree.
export function motionPath(ctx: CanvasRenderingContext2D, editor: EditorControls, n: LayerNode, anchor: readonly number[]) {
  const id = Number(n.id);
  const view = getAnim(n.obj, "origin");
  const p = editor.getLayerProps(id);
  if (!view || view.channels < 2 || !p) return;
  const u = editor.screenDeltaToLocal(id, 1, 0),
    v = editor.screenDeltaToLocal(id, 0, 1);
  if (!u || !v) return;
  const det = u[0] * v[1] - u[1] * v[0];
  if (!det) return;
  const anim = (n.obj.origin as { animation: { c0: MotionKey[]; c1: MotionKey[]; options: { wraploop?: boolean } } })
    .animation;
  const wrap = view.mode === "loop" && anim.options.wraploop ? { length: view.length } : null;
  const base = view.relative ? baseValue(n.obj, "origin") : [0, 0];
  function point(f: number): [number, number] {
    const x = sampleChannel(anim.c0, f, wrap) + base[0] - p!.origin[0];
    const y = sampleChannel(anim.c1, f, wrap) + base[1] - p!.origin[1];
    return [anchor[0] + (x * v![1] - y * v![0]) / det, anchor[1] + (y * u![0] - x * u![1]) / det];
  }
  ctx.save();
  ctx.strokeStyle = "#ffb554";
  ctx.fillStyle = "#ffb554";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let i = 0; i <= 96; i++) ctx.lineTo(...point((view.length * i) / 96));
  ctx.stroke();
  for (const k of view.keys) {
    const [x, y] = point(k.frame);
    ctx.fillRect(x - 3, y - 3, 6, 6);
  }
  ctx.restore();
}
