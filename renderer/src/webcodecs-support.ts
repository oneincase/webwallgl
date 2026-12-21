// Lightweight WebCodecs video capability detection without pulling mediabunny into base player bundles.

function isWebKitGtk(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /Linux/.test(ua) && /AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg\//.test(ua);
}

export function supportsWebCodecsVideo(): boolean {
  if (isWebKitGtk()) return false;
  return typeof VideoDecoder === "function" && typeof VideoFrame === "function";
}
