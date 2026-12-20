#!/usr/bin/env node
import { parseArgs } from "node:util";
import { survey } from "./census.mjs";
import { inspect } from "./inspect.mjs";
import { propose, verify } from "./draft.mjs";
import { encode, regularFile, requireThat as check, snapshot } from "./project.mjs";

const usage = [
  "wwl decompose <原画.png> --out <新目录> [--mask <灰度遮罩.png>] [--plate <无主体底图.png>] [--psd] [--separate] [--title <名称>] [--still x,y,w,h]",
  "wwl init <原画.png 或分层清单.json> --out <新工程目录> [--remove-border 0..80]",
  "wwl inspect <工程目录> [--scope summary|bindings|variants|masks|rigs|regions|all]",
  "wwl inspect <工坊库目录> --library",
  "wwl propose <工程目录> <提案.json> --out <新草稿目录>",
  "wwl verify <工程目录> <提案.json> --draft <草稿目录> [--frames <新证据目录>]",
];
async function run() {
  const { positionals, values: v } = parseArgs({
    allowPositionals: true,
    options: {
      mask: { type: "string" },
      plate: { type: "string" },
      psd: { type: "boolean" },
      separate: { type: "boolean" },
      title: { type: "string" },
      still: { type: "string", multiple: true },
      scope: { type: "string" },
      library: { type: "boolean" },
      out: { type: "string" },
      draft: { type: "string" },
      frames: { type: "string" },
      "remove-border": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, root, file] = positionals;
  if (v.help || !command) return { usage };
  const only = (...flags) => Object.keys(v).every((k) => flags.includes(k));
  if (
    command === "decompose" &&
    positionals.length === 2 &&
    v.out &&
    only("out", "mask", "plate", "psd", "title", "still", "separate")
  ) {
    const { decompose } = await import("./decompose.mjs");
    return decompose(root, v);
  }
  if (command === "init" && positionals.length === 2 && v.out && only("out", "remove-border")) {
    const { createArt } = await import("./art.mjs");
    return createArt(root, v.out, v["remove-border"] === undefined ? undefined : Number(v["remove-border"]));
  }
  if (command === "inspect" && positionals.length === 2) {
    if (v.library && only("library")) return survey(root);
    if (only("scope")) return inspect(snapshot(root), v.scope);
  }
  const write = command === "propose" && v.out && only("out");
  const test = command === "verify" && v.draft && only("draft", "frames");
  check(positionals.length === 3 && (write || test), "INVALID_ARGS", "命令或参数不正确", { usage });
  const proposal = JSON.parse(
    regularFile(file)
      .toString("utf8")
      .replace(/^\uFEFF/, ""),
  );
  const source = snapshot(root);
  return write ? propose(source, proposal, v.out) : verify(source, proposal, v.draft, v.frames);
}
try {
  const result = await run();
  process.stdout.write(encode(result));
  if (result.status === "fail") process.exitCode = 1;
  if (result.status === "unverified" || result.skipped?.length) process.exitCode = 2;
} catch (error) {
  process.stderr.write(
    encode({ ok: false, code: error.code ?? "WWL_ERROR", message: error.message, ...error.details }),
  );
  process.exitCode = 1;
}
