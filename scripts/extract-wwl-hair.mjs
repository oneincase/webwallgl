import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { decode, encode } from "fast-png";
import { snapshot } from "../tools/wwl/project.mjs";
import { parseTex, decodeMip0 } from "../renderer/vendor/we-scene/pkg/texture.js";
const [library, out] = process.argv.slice(2);
fs.mkdirSync(out);
const seen = new Set(),
  records = [];
for (const [id, k] of [
  [1197607981, 22],
  [2623473016, 36],
  [2887537617, 285],
  [2932157836, 143],
  [3212731906, 205],
  [3351179520, 1221],
  [3417957645, 683],
  [3448290956, 134],
  [3448290956, 289],
  [3448290956, 346],
]) {
  const s = snapshot(path.join(library, String(id))),
    layer = s.scene.objects.find((o) => o.id === k),
    key = s.json(s.json(layer.image).material).passes[0].textures[0],
    m = decodeMip0(parseTex(s.asset("materials/" + key + ".tex")));
  const im = m.png ? decode(m.png) : { ...m, data: m.rgba, channels: 4 };
  if (im.channels !== 4) continue;
  const data = encode({ width: im.width, height: im.height, data: im.data, channels: 4, depth: 8 });
  const sha = createHash("sha256").update(data).digest("hex");
  if (seen.has(sha)) continue;
  seen.add(sha);
  const file = id + "-" + k + ".png";
  fs.writeFileSync(path.join(out, file), data);
  records.push({ project: String(id), layer: k, name: layer.name, file, sha });
}
fs.writeFileSync(path.join(out, "records.json"), JSON.stringify(records, null, 2));
