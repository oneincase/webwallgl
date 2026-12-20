import { previewScene } from "../../tools/wwl/render.mjs";
import { decode } from "fast-png";
import assert from "node:assert/strict";

// Isolate each material with all other WE sliders at zero. Same source, time and FBO path.
export async function isolateNodes(saved, reference, save) {
  const base = decode(reference),
    counts = {};
  const keys = Object.keys(saved.project.general.properties);
  for (const key of keys) {
    const project = structuredClone(saved.project);
    for (const other of keys) if (other !== key) project.general.properties[other].value = 0;
    const { images } = await previewScene(
      { ...saved, project },
      { viewports: [[base.width, base.height]], times: [0], fit: "cover", waitMs: 350 },
    );
    const frame = decode(images[0]);
    let count = 0;
    for (let i = 0; i < base.data.length; i += base.channels) {
      if (Math.max(...[0, 1, 2].map((c) => Math.abs(base.data[i + c] - frame.data[i + c]))) > 5) count++;
    }
    counts[key] = count;
    console.log("Isolated", key, count);
    assert(count > 40, "No standalone response for " + key);
    if (save) save(key, images[0]);
  }
  return counts;
}
