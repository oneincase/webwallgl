// Controlled WebGL context loss detection & recovery helpers (3.5.0 M3).
// Shared across scene-mount, media, and public SceneInstance host recovery.

export const RECOVER_MAX = 3;
export const RECOVER_WINDOW_MS = 60_000;

export function createContextLostError(
  detail = "WebGL 上下文丢失：画面已冻结且不再更新，需要重挂载",
): Error {
  const err = new Error(detail);
  err.name = "ContextLostError";
  return err;
}

export function isContextLostError(err: unknown): boolean {
  return err instanceof Error && err.name === "ContextLostError";
}

/**
 * Rate limiter: allows at most `max` automatic recoveries within `windowMs`.
 * Prunes timestamps outside the active window and records `now` when allowed.
 */
export function allowRecover(
  stamps: number[],
  now: number,
  max = RECOVER_MAX,
  windowMs = DEFAULT_WINDOW_MS,
): boolean {
  if (!Number.isFinite(now)) return false;
  for (let i = stamps.length - 1; i >= 0; i--) {
    if (!(now - stamps[i] < windowMs)) stamps.splice(i, 1);
  }
  if (stamps.length >= max) return false;
  stamps.push(now);
  return true;
}

const DEFAULT_WINDOW_MS = RECOVER_WINDOW_MS;
