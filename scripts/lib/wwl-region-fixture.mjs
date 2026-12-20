import { encodeTexRgba } from "../../renderer/vendor/we-scene/pkg/tex-write.js";

export function coastPixels() {
  const width = 96,
    height = 54,
    rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const color =
        y > 30
          ? [56, 170, 220]
          : x < 12 && y < 14
            ? [90, 151, 52]
            : x > 44 && y < 10
              ? [246, 245, 238]
              : [141, 188, 248];
      rgba.set([...color, 255], 4 * (y * width + x));
    }
  return { width, height, rgba };
}

export function coastAssets(width, height) {
  return [
    {
      name: "models/coast.json",
      data: Buffer.from(JSON.stringify({ width, height, material: "materials/coast.json" })),
    },
    {
      name: "materials/coast.json",
      data: Buffer.from(JSON.stringify({ passes: [{ shader: "genericimage2", textures: ["coast"] }] })),
    },
    { name: "materials/coast.tex", data: encodeTexRgba({ ...coastPixels(), mips: false }) },
  ];
}
