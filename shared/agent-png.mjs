import { decode } from "fast-png";

export function readPixels(bytes, check, grayscale = false) {
  check(bytes?.length >= 33 && bytes.length <= 64 * 1024 * 1024, "INVALID_PNG", "只支持 64 MiB 以内 PNG");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = dv.getUint32(16),
    h = dv.getUint32(20);
  check(
    dv.getUint32(0) === 0x89504e47 &&
      w > 0 &&
      h > 0 &&
      w <= 8192 &&
      h <= 8192 &&
      w * h <= 16777216 &&
      bytes[24] === 8 &&
      ([2, 6].includes(bytes[25]) || (grayscale && bytes[25] === 0)),
    "INVALID_PNG",
    (grayscale ? "需 8 位灰度、RGB 或 RGBA PNG" : "需 8 位 RGB 或 RGBA PNG") +
      "，最长边 8192 像素，总像素不超过 16777216",
  );
  const img = decode(bytes, { checkCrc: true });
  check(
    img.width === w &&
      img.height === h &&
      ([3, 4].includes(img.channels) || (grayscale && img.channels === 1)) &&
      img.data.length === w * h * img.channels,
    "INVALID_PNG",
    "PNG 数据不完整",
  );
  return img;
}
