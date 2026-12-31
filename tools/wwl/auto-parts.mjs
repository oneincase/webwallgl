import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { splitParts } from "./part-split.mjs";
import { requireThat as check } from "./project.mjs";

function inferSemantic(python, input, tmp, checkpoint, hybrid) {
  const base = fileURLToPath(new URL("../../local-assets/wwl-research/", import.meta.url));
  const env = path.join(base, "st-env/bin/python");
  check(
    fs.existsSync(env) &&
      ["layer", "depth"].every((stage) =>
        fs.existsSync(path.join(base, "weights", stage, "unet/diffusion_pytorch_model.safetensors")),
      ),
    "AUTO_SETUP",
    "请先运行 python3 scripts/setup-wwl-see-through.py 安装 See-through",
  );
  const worker = fileURLToPath(new URL("./see-through.py", import.meta.url));
  const align = fileURLToPath(new URL("./see-through-parts.py", import.meta.url));
  const source = path.join(tmp, "source.png");
  const run = (exe, script, args, stdin) => {
    const result = spawnSync(exe, ["-I", script, ...args], {
      input: stdin,
      cwd: tmp,
      timeout: 1800000,
      maxBuffer: 8 * 1024 * 1024,
    });
    check(result.status === 0, "SEE_THROUGH_FAILED", "See-through 失败 · " + args[0], {
      reason: result.error?.message ?? result.stderr?.toString().slice(-1300),
    });
    return result;
  };
  if (hybrid.hairNet)
    check(
      fs.existsSync(path.resolve(base, "../wwl-auto/hair-net/model.safetensors")),
      "AUTO_SETUP",
      "请先训练本地发束网络，参见 tools/wwl/README.md",
    );
  run(python, align, ["prepare", tmp], input);
  if (checkpoint) {
    // Local evaluation only. A different foreground invalidates all predictions.
    check(
      fs.readFileSync(source).equals(fs.readFileSync(path.join(checkpoint, "source.png"))),
      "INPUT_CHANGED",
      "分层缓存与当前前景不一致",
    );
    const dest = path.join(tmp, "source");
    fs.mkdirSync(dest);
    for (const name of fs.readdirSync(path.join(checkpoint, "source"))) {
      if (/^[a-z_ ]+\.png$/.test(name)) fs.copyFileSync(path.join(checkpoint, "source", name), path.join(dest, name));
    }
  } else {
    run(env, worker, ["layer", source, "--steps", "10"]);
    run(env, worker, ["depth", source, "--steps", "4"]);
  }
  if (hybrid.hairNet) run(env, fileURLToPath(new URL("./strand-net.py", import.meta.url)), ["infer", tmp]);
  if (hybrid)
    return run(
      python,
      fileURLToPath(new URL("./auto-parts.py", import.meta.url)),
      [tmp, hybrid.legacy ? "hybrid-legacy" : "hybrid"],
      input,
    );
  return run(python, align, ["align", tmp]);
}

export function autoParts(input, src, width, height, load, split, seeThrough = false, hybrid = false) {
  const python = fileURLToPath(new URL("../../local-assets/wwl-auto/venv/bin/python", import.meta.url));
  check(fs.existsSync(python), "AUTO_SETUP", "请先运行 pnpm setup:wwl:auto 安装本地模型和运行环境");
  check(
    width * height <= 4194304 && Math.min(width, height) >= 96,
    "INVALID_SIZE",
    "自动拆图要求短边至少 96 像素，总像素不超过 4194304",
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wwl-predict-"));
  try {
    const worker = fileURLToPath(new URL("./auto-parts.py", import.meta.url));
    const result =
      seeThrough || hybrid
        ? inferSemantic(python, input, tmp, (seeThrough || hybrid).checkpoint, hybrid)
        : spawnSync(python, ["-I", worker, tmp], {
            input,
            timeout: 180000,
            maxBuffer: 1024 * 1024,
            cwd: tmp,
          });
    check(result.status === 0, "AUTO_PARTS_FAILED", "自动拆图失败，请检查模型、前景或改用人工遮罩", {
      reason: result.error?.message ?? result.stderr?.toString().slice(-700),
    });
    const { parts, ...automatic } = JSON.parse(result.stdout);
    const file = (i, key) => path.join(tmp, i + "-" + key + ".png");
    const spec = parts.map(({ name, index }) => ({
      name,
      mask: file(index, "mask"),
      under: file(index, "under"),
      travel: Math.max(1, Math.round(Math.min(width, height) * 0.01)),
    }));
    const output = splitParts(spec, src, width, height, load, split);
    for (const [i, part] of output.parts.entries()) {
      const { index, visible, inferred, supportScore, semantic, jointChain, parentLayerId, coveredBy, fillMethod } =
        parts[i];
      const fill = load(file(index, "fill"), true);
      const [x, y, w, h] = part.rect;
      for (let row = 0; row < h; row++)
        part.gap.set(fill.subarray((y + row) * width + x, (y + row) * width + x + w), row * w);
      Object.assign(part.review, {
        fill: "estimated",
        visible,
        inferred,
        supportScore,
        semantic,
        jointChain,
        parentLayerId,
        coveredBy,
        fillMethod,
        fillConfidence: parts[i].fillConfidence,
        depthMedian: parts[i].depthMedian,
        fusion: parts[i].fusion,
        motion: "review",
      });
    }
    if (seeThrough || hybrid) {
      const raw = path.join(tmp, "source");
      output.generated = fs
        .readdirSync(raw)
        .filter((name) => /^[a-z_ ]+\.png$/.test(name))
        .map((name) => [name, fs.readFileSync(path.join(raw, name))]);
      automatic.rawDirectory = "art/see-through";
      automatic.inference = {
        device: "mps",
        weightMode: "int8-linear-bf16",
        resolution: 384,
        layerSteps: 10,
        depthSteps: 4,
        seed: 42,
      };
    }
    if (automatic.granularity.sourceMap) output.fine = fs.readFileSync(path.join(tmp, "fine.png"));
    output.overview = fs.readFileSync(path.join(tmp, "overview.png"));
    output.metrics.automatic = { ...automatic, overview: "art/overview.png" };
    return output;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
