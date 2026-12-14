import type { LayerNode, SceneObject } from "./doc";
import { baseValue, enableAnim, setKey } from "./keyframes";
import { fieldCapabilities } from "./field-capabilities";
export const actions = ["breathe", "float", "light", "wave", "snow", "rain", "embers", "bokeh"] as const;
export type Action = (typeof actions)[number];
export function recipe(input: unknown): Action[] {
  if (!Array.isArray(input)) return [];
  const out: Action[] = [];
  for (const key of input) {
    if (!actions.includes(key) || out.includes(key)) continue;
    if (actions.indexOf(key) >= 4 && out.some((k) => actions.indexOf(k) >= 4)) continue;
    out.push(key);
  }
  return out;
}
export function keywords(prompt: string) {
  const match = [
    /呼吸|缩放|zoom|breath/i,
    /浮|漂|float|hover/i,
    /光影|亮|闪|glow|light/i,
    /波|水|wave|ripple/i,
    /雪|snow/i,
    /雨|rain/i,
    /火|spark|ember/i,
    /光斑|bokeh/i,
  ];
  return actions.filter((_, i) => match[i].test(prompt));
}
export function motionField(key: Action) {
  return key === "breathe" ? "scale" : key === "float" ? "origin" : key === "light" ? "brightness" : null;
}
export function available(n: LayerNode, key: Action) {
  const field = motionField(key);
  if (!field) return true;
  const c = fieldCapabilities(n, field),
    value = n.obj[field];
  return (
    !!c.animation &&
    !c.bound &&
    !c.scripted &&
    !c.animated &&
    !(value && typeof value === "object" && ("script" in value || "user" in value || "animation" in value))
  );
}
export function animateObject(obj: SceneObject, action: Action, intensity: number, seconds: number) {
  const field = motionField(action);
  if (
    !field ||
    !Number.isFinite(intensity) ||
    intensity <= 0 ||
    intensity > 2 ||
    !Number.isInteger(seconds) ||
    seconds < 2 ||
    seconds > 30
  )
    return false;
  const from = baseValue(obj, field),
    to = from.slice(),
    length = seconds * 30;
  if (field === "origin") to[1] += 18 * intensity;
  else if (field === "scale") {
    to[0] *= 1 + 0.035 * intensity;
    to[1] *= 1 + 0.035 * intensity;
  } else to[0] *= 1 + 0.2 * intensity;
  return (
    enableAnim(obj, field, from, { length, mode: "loop" }) &&
    setKey(obj, field, length / 2, to) &&
    setKey(obj, field, length, from)
  );
}
type Session = { prompt: (text: string, opts: { signal: AbortSignal }) => Promise<string>; destroy: () => void };
type LocalModel = { availability: () => Promise<string>; create: (opts: { signal: AbortSignal }) => Promise<Session> };
export async function suggest(input: string, signal: AbortSignal) {
  const model = (window as Window & { LanguageModel?: LocalModel }).LanguageModel;
  try {
    if (model && (await model.availability()) === "available") {
      const session = await model.create({ signal });
      try {
        const raw = await session.prompt(
          "Choose animation actions for the wallpaper description. Reply with a JSON array of strings only from " +
            actions.join(", ") +
            ". Description: " +
            input,
          { signal },
        );
        const plan = recipe(JSON.parse(raw));
        if (plan.length) return { plan, ai: true };
      } finally {
        session.destroy();
      }
    }
  } catch (e) {
    if (signal.aborted) throw e;
  }
  return { plan: recipe(keywords(input)), ai: false };
}
