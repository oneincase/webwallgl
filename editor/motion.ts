import { animatedFields, getAnim, type AnimField } from "./keyframes";
import type { LayerNode, SceneObject } from "./doc";

export type Tangent = { x: number; y: number; enabled: boolean };
export type MotionKey = { frame: number; value: number; front?: Tangent; back?: Tangent };
export type Track = {
  id: string;
  node: LayerNode;
  field: AnimField;
  fps: number;
  length: number;
  channels: MotionKey[][];
  locked: boolean;
};
export type KeyRef = { track: string; frame: number };
export type Fragment = KeyRef & { seconds: number; keys: (MotionKey | null)[] };
export type Preset = "linear" | "smooth" | "in" | "out";
export type Change =
  | { type: "delete" }
  | { type: "move"; seconds: number; scale: number }
  | { type: "paste"; seconds: number; clip: Fragment[] }
  | { type: "preset"; preset: Preset }
  | { type: "handle"; channel: number; side: "front" | "back"; handle: Tangent };

export function tracksOf(nodes: LayerNode[], locked: (n: LayerNode) => boolean): Track[] {
  const out: Track[] = [];
  function walk(n: LayerNode) {
    for (const field of animatedFields(n.obj)) {
      const view = getAnim(n.obj, field)!;
      if (!view.channels || !Number.isFinite(view.fps) || !Number.isFinite(view.length)) continue;
      const { animation } = n.obj[field] as { animation: Record<string, MotionKey[]> };
      const channels = Array.from({ length: view.channels }, (_, i) => animation["c" + i]);
      out.push({
        id: JSON.stringify([String(n.id), field]),
        node: n,
        field,
        fps: view.fps,
        length: view.length,
        channels,
        locked: locked(n),
      });
    }
    n.children.forEach(walk);
  }
  nodes.forEach(walk);
  return out;
}

export const keyId = (k: KeyRef) => JSON.stringify([k.track, k.frame]);
export function frames(track: Track) {
  return [...new Set(track.channels.flatMap((c) => c.map((k) => Number(k.frame))))]
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
}

export function copyFrames(tracks: Track[], selection: KeyRef[]): Fragment[] {
  const index = new Map(tracks.map((t) => [t.id, t]));
  return selection.flatMap((ref) => {
    const t = index.get(ref.track);
    if (!t) return [];
    const keys = t.channels.map((c) => c.find((k) => Number(k.frame) === ref.frame) ?? null);
    return keys.some(Boolean) ? [{ ...ref, seconds: ref.frame / t.fps, keys: structuredClone(keys) }] : [];
  });
}

// Stage all channels first. In particular, shifting adjacent keys is legal even if
// a destination is occupied by another key in the same move.
export function editFrames(tracks: Track[], selection: KeyRef[], change: Change): KeyRef[] | null {
  const clip = change.type === "paste" ? change.clip : copyFrames(tracks, selection);
  if (!clip.length || (change.type !== "paste" && clip.length !== selection.length)) return null;
  const start = Math.min(...clip.map((k) => k.seconds));
  const staged = new Map<Track, MotionKey[][]>();
  const result: KeyRef[] = [];
  for (const id of new Set(clip.map((k) => k.track))) {
    const track = tracks.find((t) => t.id === id);
    if (!track || track.locked) return null;
    const items = clip.filter((k) => k.track === id);
    const source = new Set(items.map((k) => k.frame));
    const channels = structuredClone(track.channels);
    const targets = new Set<number>();
    for (const item of items) {
      if (item.keys.length !== channels.length) return null;
      let target = item.frame;
      if (change.type === "move") {
        if (!(change.scale > 0)) return null;
        target = Math.round((start + (item.seconds - start) * change.scale + change.seconds) * track.fps);
      }
      if (change.type === "paste") target = Math.round((change.seconds + item.seconds - start) * track.fps);
      if (!Number.isInteger(target) || target < 0 || target > track.length || targets.has(target)) return null;
      targets.add(target);
      if (change.type !== "delete") result.push({ track: id, frame: target });
    }
    const dest = [...targets];
    for (const [i, ch] of channels.entries()) {
      if (change.type === "delete" || change.type === "move") {
        channels[i] = ch.filter((k) => !source.has(Number(k.frame)));
        if (change.type === "delete" && ch.length && !channels[i].length) return null;
      }
      if (change.type === "move" || change.type === "paste") {
        if (channels[i].some((k) => targets.has(Number(k.frame)))) return null;
        items.forEach((item, j) => {
          const key = item.keys[i];
          if (key) channels[i].push({ ...structuredClone(key), frame: dest[j] });
        });
        channels[i].sort((a, b) => a.frame - b.frame);
      }
      if (change.type === "preset" || change.type === "handle") {
        for (const key of ch) {
          if (!source.has(Number(key.frame))) continue;
          if (change.type === "preset") {
            key.front = { ...key.front, x: 1, y: 0, enabled: change.preset === "smooth" || change.preset === "out" };
            key.back = { ...key.back, x: -1, y: 0, enabled: change.preset === "smooth" || change.preset === "in" };
          } else if (change.channel === i) {
            const h = change.handle;
            if (![h.x, h.y].every(Number.isFinite)) return null;
            key[change.side] = { ...key[change.side], ...h };
          }
        }
      }
    }
    staged.set(track, channels);
  }
  for (const [t, channels] of staged) {
    const anim = (t.node.obj[t.field] as { animation: SceneObject }).animation;
    channels.forEach((c, i) => {
      anim["c" + i] = c;
    });
    t.channels = channels;
  }
  return result;
}
