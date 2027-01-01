import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** WE 安装目录候选（含外置 Steam 库的常见形态） */
export function locateDefaultProjects() {
  if (process.env.WE_DEFAULTPROJECTS) {
    try {
      if (fs.statSync(process.env.WE_DEFAULTPROJECTS).isDirectory()) return process.env.WE_DEFAULTPROJECTS;
    } catch {
      /* 显式指定但不存在（如 --core 用 /nonexistent 屏蔽）：直接关闭，不回落扫描本机 Steam */
    }
    return null;
  }
  if (process.env.WE_INSTALL) {
    const p = path.join(process.env.WE_INSTALL, "projects", "defaultprojects");
    try {
      if (fs.statSync(p).isDirectory()) return p;
    } catch {}
    return null;
  }
  const home = os.homedir();
  const candidates = [];
  const tails = ["steamapps/common/wallpaper_engine/projects/defaultprojects"];
  for (const h of ["Library/Application Support/Steam", ".steam/steam", ".local/share/Steam"]) {
    for (const t of tails) candidates.push(path.join(home, h, t));
  }
  candidates.push("C:/Program Files (x86)/Steam/steamapps/common/wallpaper_engine/projects/defaultprojects");
  // macOS 外置库：/Volumes/*/SteamLibrary/...（本机实测路径就在这类挂载点）
  if (process.platform === "darwin" && fs.existsSync("/Volumes")) {
    let vols = [];
    try {
      vols = fs.readdirSync("/Volumes");
    } catch {
      vols = [];
    }
    for (const v of vols) {
      for (const t of tails) candidates.push(path.join("/Volumes", v, "SteamLibrary", t));
    }
  }
  for (const c of candidates) {
    try {
      if (c && fs.statSync(c).isDirectory()) return c;
    } catch {
      /* 继续找 */
    }
  }
  return null;
}
