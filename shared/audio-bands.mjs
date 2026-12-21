/**
 * Normalize raw 64-band FFT bins from upstream 16 kHz / 1024-pt analyzers (where
 * bands[0..3] collapse onto a single ~31 Hz sub-bass bin) by bridging adjacent
 * audible low-bass energy (47-63 Hz in bands[4..5]) idempotently.
 */
export function fillCollapsedSubBass(bands, sampleRate) {
  if (!(sampleRate > 0 && sampleRate <= 24_000) || bands.length !== 64) return bands;
  const audible = Math.max((bands[4] || 0) * 0.85, (bands[5] || 0) * 0.7);
  if (!(audible > 0)) return bands;
  const weights = [0.85, 0.9, 0.95, 1.0];
  for (let i = 0; i < 4; i++) {
    const floor = Math.min(255, Math.round(audible * weights[i]));
    if (floor > bands[i]) bands[i] = floor;
  }
  return bands;
}
