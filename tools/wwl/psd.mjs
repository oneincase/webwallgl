import { createRequire } from "node:module";
import { requireThat as check } from "./project.mjs";

const { writePsdUint8Array, readPsd, initializeCanvas } = createRequire(import.meta.url)("ag-psd");
const allocate = (width, height) => ({ width, height, data: new Uint8ClampedArray(4 * width * height) });
const pixels = ({ data }) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);
initializeCanvas(() => {
  throw Error("Pixel data expected");
}, allocate);

function opaque(width, height, rgb) {
  const image = allocate(width, height);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    image.data[j] = rgb[i];
    image.data[j + 1] = rgb[i + 1];
    image.data[j + 2] = rgb[i + 2];
    image.data[j + 3] = 255;
  }
  return image;
}

// Use the very same crop coordinates as the Scene and verify the individual
// channels. Checking only Photoshop's composite would hide broken layers.
export function layeredPsd(layout, width, height, source, plate, parts) {
  const [back, ...front] = layout.layers;
  const children = [
    { name: back.name, left: 0, top: 0, imageData: opaque(width, height, plate) },
    ...front.map(({ name, rect: [left, top, width, height] }, i) => ({
      name,
      left,
      top,
      imageData: { width, height, data: new Uint8ClampedArray(parts[i].subject) },
    })),
  ];
  const bytes = writePsdUint8Array({ width, height, imageData: opaque(width, height, source), children });
  const psd = readPsd(bytes, { useImageData: true, skipCompositeImageData: true });
  check(
    psd.width === width &&
      psd.height === height &&
      psd.children?.length === children.length &&
      children.every((expected, index) => {
        const layer = psd.children[index];
        return (
          layer.name === expected.name &&
          layer.left === expected.left &&
          layer.top === expected.top &&
          layer.imageData?.width === expected.imageData.width &&
          layer.imageData.height === expected.imageData.height &&
          pixels(layer.imageData).equals(pixels(expected.imageData))
        );
      }),
    "PSD_MISMATCH",
    "PSD 图层回读结果与拆图数据不符",
  );
  return bytes;
}

// Import a flat stack only. Reject unsupported compositing instead of silently
// flattening groups, adjustment layers or masks and changing the artwork.
export function readPartsPsd(bytes) {
  check(
    bytes.length >= 26 &&
      bytes.length <= 128 * 1024 * 1024 &&
      bytes.toString("ascii", 0, 4) === "8BPS" &&
      bytes.readUInt16BE(4) === 1 &&
      bytes.readUInt16BE(22) === 8 &&
      bytes.readUInt16BE(24) === 3,
    "INVALID_PSD",
    "需要 128 MiB 以内的 RGB 8 位 PSD",
  );
  const width = bytes.readUInt32BE(18),
    height = bytes.readUInt32BE(14);
  check(
    width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 16777216,
    "INVALID_PSD",
    "PSD 画布超出限制",
  );
  const opts = { useImageData: true, skipCompositeImageData: true, skipThumbnail: true };
  const meta = readPsd(bytes, { ...opts, skipLayerImageData: true });
  const layers = meta.children;
  check(layers?.length >= 2 && layers.length <= 64, "INVALID_PSD", "需要背景和独立的栅格部件");
  let total = 0;
  for (const [i, l] of layers.entries()) {
    const w = l.right - l.left,
      h = l.bottom - l.top;
    total += w * h;
    check(
      !l.children &&
        !l.hidden &&
        !l.clipping &&
        !l.mask &&
        !l.vectorMask &&
        !l.adjustment &&
        !l.effects &&
        !l.text &&
        !l.placedLayer &&
        l.blendMode === "normal" &&
        l.opacity === 1 &&
        (l.fillOpacity ?? 1) === 1 &&
        l.left >= 0 &&
        l.top >= 0 &&
        l.right <= width &&
        l.bottom <= height &&
        w > 0 &&
        h > 0 &&
        total <= 33554432 &&
        (i > 0 || (w === width && h === height)),
      "UNSUPPORTED_PSD",
      "需要画布内、可见、正常混合的栅格图层，首层铺满画布",
      { index: i },
    );
  }
  return readPsd(bytes, opts).children;
}
