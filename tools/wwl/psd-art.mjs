import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { encode } from "fast-png";
import { createArt } from "./art.mjs";
import { readPartsPsd } from "./psd.mjs";
import { regularFile, requireThat as check, writeNew } from "./project.mjs";

export function importPsd(input, out) {
  const layers = readPartsPsd(regularFile(input));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-psd-"));
  try {
    const names = new Set();
    const layout = {
      schema: "wwl.art/1",
      title: path.parse(input).name,
      layers: layers.map((layer, i) => {
        const { imageData, left, top } = layer;
        check(imageData?.data, "INVALID_PSD", "缺少栅格数据", { index: i });
        const { width, height, data } = imageData;
        if (!i) check(!data.some((v, j) => j % 4 === 3 && v !== 255), "INVALID_PSD", "底层必须不透明");
        const file = i + 1 + ".png";
        const base = layer.name?.trim() || "Layer " + (i + 1);
        let name = base;
        for (let suffix = 2; names.has(name); suffix++) name = base + " #" + suffix;
        names.add(name);
        writeNew(
          temp,
          file,
          encode({
            width,
            height,
            channels: 4,
            depth: 8,
            data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          }),
        );
        return { name, file, rect: [left, top, width, height] };
      }),
    };
    writeNew(temp, "layout.json", JSON.stringify(layout));
    return createArt(path.join(temp, "layout.json"), out);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
