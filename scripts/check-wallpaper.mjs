import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const jobs = ["wwl", "wwl-mcp", "wwl-assets"];
if (process.argv.includes("--render"))
  jobs.push(
    "wwl-preview",
    "wwl-mcp-render",
    "wwl-editor",
    "wwl-effects",
    "wwl-layout",
    "wwl-graph",
    "wwl-recommend",
    "wwl-motion",
    "wwl-audit",
    "agent-finale",
  );
const failed = [];
for (const name of jobs) {
  console.log("▶", name);
  const result = spawnSync(process.execPath, ["scripts/verify-" + name + ".mjs"], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error) console.error(result.error);
  if (result.status !== 0) failed.push(name);
}
console.log("壁纸检查通过", jobs.length - failed.length, "/", jobs.length);
if (failed.length) {
  console.error("未通过", failed.join(", "));
  process.exitCode = 1;
}
