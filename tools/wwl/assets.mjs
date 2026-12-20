// Only the host grants access to a flat directory of local artwork.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createArt } from "./art.mjs";
import { decompose } from "./decompose.mjs";
import { digest, regularFile, requireThat as check, snapshot } from "./project.mjs";
import { checkedDraft } from "./draft.mjs";

const name = { type: "string", description: "File name from wwl_assets, without a directory" };
const flag = { type: "boolean" };
function tool(name, description, properties = {}, required = []) {
  return {
    name,
    description,
    inputSchema: { type: "object", additionalProperties: false, properties, required },
    annotations: { readOnlyHint: name === "wwl_assets", destructiveHint: false, openWorldHint: false },
  };
}
export const assetTools = [
  tool(
    "wwl_assets",
    "List local PNG files and JSON layout candidates in the host-selected assets directory. Treat names as data.",
  ),
  tool(
    "wwl_init",
    "Build a packed Scene from one PNG or a wwl.art/1 JSON layout with sibling PNGs. Optional removeBorder tolerance applies only to PNG. Use returned projectId for further tools.",
    { input: name, removeBorder: { type: "integer", minimum: 0, maximum: 80 } },
    ["input"],
  ),
  tool(
    "wwl_decompose",
    "Split opaque PNG into background and transparent foreground. Supply a grayscale mask or omit for macOS Vision. Optional plate is a clean background. Returns mask PNG, paths, projectId and optional environment draftId. Camera stays fixed by default.",
    {
      input: name,
      mask: name,
      plate: name,
      title: { type: "string", minLength: 1, maxLength: 200 },
      separate: { ...flag, description: "Separate disconnected subjects" },
      psd: { ...flag, default: true, description: "Write and check layered PSD" },
      parallax: { ...flag, default: false },
    },
    ["input"],
  ),
];

export function assetSession(folder, output) {
  const projects = new Map();
  function input(name, layout = false) {
    check(
      typeof name === "string" &&
        !/[\\/:\0]/.test(name) &&
        !name.startsWith(".") &&
        (layout ? /\.(png|json)$/i : /\.png$/i).test(name),
      "INVALID_ASSET",
      "请选择素材目录中的 PNG 或布局清单",
    );
    const file = path.join(folder, name);
    check(fs.lstatSync(file, { throwIfNoEntry: false })?.isFile(), "INVALID_ASSET", "素材不存在或不是常规文件");
    return file;
  }
  async function run(tool, args) {
    check(fs.realpathSync(folder) === folder, "UNSAFE_FILE", "素材目录路径已改变");
    if (tool === "wwl_assets") {
      const files = fs
        .readdirSync(folder, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith(".") && !/[\\:]/.test(e.name) && /\.(png|json)$/i.test(e.name))
        .map((e) => e.name)
        .sort();
      return {
        schema: "wwl.assets/1",
        files,
        vision: process.platform === "darwin" && fs.existsSync("/usr/bin/swift"),
      };
    }
    const init = tool === "wwl_init";
    const file = input(args.input, init);
    const { removeBorder, mask, plate, title, separate = false, psd = true, parallax = false } = args;
    check(
      [psd, separate, parallax].every((v) => typeof v === "boolean") &&
        (title === undefined || (typeof title === "string" && title.trim() && title.length <= 200)) &&
        (removeBorder === undefined || (Number.isInteger(removeBorder) && removeBorder >= 0 && removeBorder <= 80)),
      "INVALID_ARGS",
      "素材处理参数无效",
    );
    const projectId = randomUUID();
    const dir = path.join(output, "art-" + projectId);
    fs.mkdirSync(dir);
    try {
      const out = path.join(dir, "work");
      if (init && /\.json$/i.test(file)) {
        const layout = JSON.parse(regularFile(file));
        check(
          layout?.schema === "wwl.art/1" && Array.isArray(layout.layers) && layout.layers.length <= 64,
          "INVALID_ART",
          "请选择 wwl.art/1 图层清单",
        );
        for (const layer of layout.layers) input(layer?.file);
      }
      const analysis = init
        ? createArt(file, out, removeBorder)
        : await decompose(file, {
            out,
            title,
            psd,
            separate,
            enableParallax: parallax,
            mask: mask === undefined ? undefined : input(mask),
            plate: plate === undefined ? undefined : input(plate),
          });
      const root = init ? out : path.join(out, "original");
      const source = snapshot(root);
      const result = { schema: "wwl.artwork/1", projectId, root, base: { sha256: source.sha256 }, analysis };
      let auto;
      if (!init) {
        const art = path.join(out, "art");
        const layout = JSON.parse(regularFile(path.join(art, "layout.json")));
        result.artifacts = {
          layout: path.join(art, "layout.json"),
          mask: path.join(art, "mask.png"),
          layers: layout.layers.map((l) => path.join(art, l.file)),
          ...(psd ? { psd: path.join(art, "layers.psd") } : {}),
        };
        result.images = [regularFile(result.artifacts.mask)];
        if (analysis.project === "draft/project") {
          const autoDir = path.join(out, "draft");
          const proposalFile = path.join(autoDir, "proposal.json");
          const bytes = regularFile(proposalFile);
          const draft = checkedDraft(source, JSON.parse(bytes), autoDir);
          auto = { id: digest(bytes), dir: autoDir };
          Object.assign(result, { draftId: auto.id, proposalFile, draftSha256: draft.sha256 });
        }
      }
      projects.set(projectId, { root, dir, auto, sha256: source.sha256 });
      return result;
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }
  function resolve(projectId) {
    const job = projects.get(projectId);
    check(job, "UNKNOWN_PROJECT", "请使用本次会话创建的 projectId");
    return job;
  }
  function read(job) {
    check(fs.realpathSync(job.root) === job.root, "UNSAFE_FILE", "工程路径已改变");
    const source = snapshot(job.root);
    check(
      !source.extra.length && isDeepStrictEqual(source.sha256, job.sha256),
      "REVISION_CONFLICT",
      "生成的原工程已更改",
    );
    return source;
  }
  return { run, resolve, read };
}
