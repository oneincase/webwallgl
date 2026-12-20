// An asymmetric synthetic shape with a small enclosed white highlight.
import { encodeTexRgba } from "../../renderer/vendor/we-scene/pkg/tex-write.js";
export function shape(background = 0) {
  const rgba = new Uint8Array(48 * 96 * 4);
  for (let y = 0; y < 96; y++)
    for (let x = 0; x < 48; x++) {
      const d = x - 24 - 6 * Math.sin(y / 14);
      const inside = y > 5 && y < 90 && Math.abs(d) < 10;
      rgba.set(inside && !(y === 24 && x === 30) ? [243, 96, 64, 255] : [255, 255, 255, background], 4 * (y * 48 + x));
    }
  return rgba;
}
export function fixtureAssets() {
  return [
    {
      name: "models/strip.json",
      data: Buffer.from(JSON.stringify({ width: 48, height: 96, material: "materials/strip.json" })),
    },
    {
      name: "materials/strip.json",
      data: Buffer.from(JSON.stringify({ passes: [{ shader: "genericimage2", textures: ["strip"] }] })),
    },
    {
      name: "materials/strip.tex",
      data: encodeTexRgba({ width: 48, height: 96, rgba: shape(), mips: false, lz4: false }),
    },
  ];
}
