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
