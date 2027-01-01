#!/usr/bin/env node
/**
 * verify-bundle-budget —— 3.5.0 M4 产物大小、chunk 预算（<500 kB）与基础包隔离门禁。
 *
 * 检查 dist/ 站点与 dist/lib* 包体体积：
 *   - Vite 站点每个 JS chunk 严格小于 Vite 500 kB 警告线（<= 500,000 B）
 *   - `/renderer/index.html` 预载与基础播放包（dist/lib/）零 editor / FSR31 / WebCodecs / tex-write 泄露
 *   - 库产物（含 ESM chunks 实装总量、UMD、@webwallgl/core）严格控制在 3.5.0 收紧预算内
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { ROOT, createChecker } from "./lib/verify-kit.mjs";

const { check, errors } = createChecker({ echo: true });

const LAZY_LIB_CHUNK = /^(?:fsr31|video-webcodecs|tex-write)(?:-|.)/;
const RENDERER_FORBIDDEN_REF = /(?:fsr31|video-webcodecs|tex-write|editor|codemirror|lezer|studio-|docs-|mediabunny|id3-)/i;

const BUDGETS = {
  lib: {
    "dist/lib/webwallgl.mjs": 1500 * 1024,
    "dist/lib/webwallgl.global.min.js": 1410 * 1024,
    "dist/lib-core/webwallgl-core.mjs": 35 * 1024,
    "dist/lib-editor/webwallgl-editor.mjs": 260 * 1024,
  },
  // 含 3.6.0 对账与壁纸修复（排版/脚本/粒子组 HDR / 3189665546 直通 PNG 烘焙 / 2292075934 TEXS 列宽恢复 / 3232289987 挂件刚体跟随），
  // 未压缩 eager ESM 实测 ~1551 kB、压缩 UMD ~1396 kB，对应放宽至 1568 / 1410 kB
  maxPlayerEagerBytes: 1568 * 1024,
  maxSingleAssetChunkBytes: 500 * 1000,
  maxTotalAssetJsBytes: 3600 * 1024,
  maxEditorEagerChunkBytes: 360 * 1024,
};

function fmtKb(bytes) {
  return `${(bytes / 1024).toFixed(2)} kB`;
}

function measurePackageEager(dirRel) {
  const absDir = path.join(ROOT, dirRel);
  const files = fs.readdirSync(absDir).filter((f) => f.endsWith(".mjs") && !f.endsWith(".d.mts"));
  let eager = 0;
  let lazy = 0;
  const eagerContents = [];
  const lazyNames = [];
  for (const f of files) {
    const p = path.join(absDir, f);
    const buf = fs.readFileSync(p);
    eager += buf.length;
    eagerContents.push({ rel: `${dirRel}/${f}`, text: buf.toString("utf8") });
  }
  const chunksDir = path.join(absDir, "chunks");
  if (fs.existsSync(chunksDir)) {
    for (const f of fs.readdirSync(chunksDir).filter((x) => x.endsWith(".mjs"))) {
      const buf = fs.readFileSync(path.join(chunksDir, f));
      if (LAZY_LIB_CHUNK.test(f)) {
        lazy += buf.length;
        lazyNames.push(f);
      } else {
        eager += buf.length;
        eagerContents.push({ rel: `${dirRel}/chunks/${f}`, text: buf.toString("utf8") });
      }
    }
  }
  return { eager, lazy, eagerContents, lazyNames };
}

console.log("══ verify-bundle-budget ══");

const distDir = path.join(ROOT, "dist");
check(fs.existsSync(distDir), "dist/ 目录存在（需先执行 build）");

if (fs.existsSync(distDir)) {
  for (const rel of ["dist/index.html", "dist/renderer/index.html", "dist/editor/index.html"]) {
    check(fs.existsSync(path.join(ROOT, rel)), `站点入口 ${rel} 存在`);
  }
  const assetsDir = path.join(distDir, "assets");
  check(fs.existsSync(assetsDir), "dist/assets 目录存在");
  if (fs.existsSync(assetsDir)) {
    const jsFiles = fs
      .readdirSync(assetsDir)
      .filter((f) => f.endsWith(".js"))
      .map((f) => {
        const full = path.join(assetsDir, f);
        const buf = fs.readFileSync(full);
        const gz = zlib.gzipSync(buf).length;
        return { name: f, bytes: buf.length, gz };
      })
      .sort((a, b) => b.bytes - a.bytes);

    let totalJs = 0;
    console.log("\n站点 JS chunks (top):");
    for (const c of jsFiles) {
      totalJs += c.bytes;
      console.log(`  - ${c.name.padEnd(36)} ${fmtKb(c.bytes).padStart(12)}  (gzip ${fmtKb(c.gz)})`);
      check(
        c.bytes <= BUDGETS.maxSingleAssetChunkBytes,
        `站点 chunk ${c.name} (${fmtKb(c.bytes)} / ${c.bytes} B) <= 单包 500 kB 上限 (${BUDGETS.maxSingleAssetChunkBytes} B)`,
      );
    }
    console.log(`  总计站点 JS (${jsFiles.length} 个): ${fmtKb(totalJs)}`);
    check(
      totalJs <= BUDGETS.maxTotalAssetJsBytes,
      `站点 JS 总体积 (${fmtKb(totalJs)}) <= 预算 (${fmtKb(BUDGETS.maxTotalAssetJsBytes)})`,
    );
    const editorMainChunk = fs
      .readdirSync(path.join(distDir, "assets"))
      .filter((f) => /^editor-(?!i18n-|plugins-)[A-Za-z0-9_-]+\.js$/.test(f))
      .map((f) => ({ f, bytes: fs.statSync(path.join(distDir, "assets", f)).size }));
    check(editorMainChunk.length === 1, `存在唯一编辑器首载 chunk（实得 ${editorMainChunk.map((x) => x.f).join(", ") || "无"}）`);
    for (const c of editorMainChunk) {
      check(
        c.bytes <= BUDGETS.maxEditorEagerChunkBytes,
        `编辑器首载 chunk ${c.f} (${fmtKb(c.bytes)}) <= 预算 (${fmtKb(BUDGETS.maxEditorEagerChunkBytes)})`,
      );
    }
  }

  // 基础 /renderer/ 入口隔离检验
  const rendererHtmlPath = path.join(distDir, "renderer/index.html");
  if (fs.existsSync(rendererHtmlPath)) {
    const html = fs.readFileSync(rendererHtmlPath, "utf8");
    const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
    check(refs.length > 0, `/renderer/index.html 包含脚本入口引用（${refs.length} 条）`);
    for (const r of refs) {
      const base = path.basename(r);
      check(!RENDERER_FORBIDDEN_REF.test(base), `/renderer/ 首屏不预载编辑器或懒加载 chunk：${base}`);
      const full = path.join(distDir, r.replace(/^\//, ""));
      if (fs.existsSync(full)) {
        const text = fs.readFileSync(full, "utf8");
        check(
          !/createSceneEditorFactory|createOverlayPass|FfxFsr3/.test(text),
          `/renderer/ 首屏 chunk ${base} 不含编辑器控制面或 FSR 3.1 内核代码`,
        );
      }
    }
  }
}

console.log("\nnpm / CDN 库产物:");
for (const [rel, limit] of Object.entries(BUDGETS.lib)) {
  const full = path.join(ROOT, rel);
  const exists = fs.existsSync(full);
  check(exists, `库产物 ${rel} 存在（需先执行 build:lib）`);
  if (exists) {
    const buf = fs.readFileSync(full);
    const gz = zlib.gzipSync(buf).length;
    console.log(`  - ${rel.padEnd(36)} ${fmtKb(buf.length).padStart(12)}  (gzip ${fmtKb(gz)}) / 预算 ${fmtKb(limit)}`);
    check(buf.length <= limit, `${rel} (${fmtKb(buf.length)}) <= 预算 (${fmtKb(limit)})`);
  }
}

if (fs.existsSync(path.join(ROOT, "dist/lib"))) {
  const playerPkg = measurePackageEager("dist/lib");
  console.log(
    `  - dist/lib (eager ESM 合计)          ${fmtKb(playerPkg.eager).padStart(12)}  (lazy=${fmtKb(playerPkg.lazy)}, chunks=${playerPkg.lazyNames.length}) / 预算 ${fmtKb(BUDGETS.maxPlayerEagerBytes)}`,
  );
  check(
    playerPkg.eager <= BUDGETS.maxPlayerEagerBytes,
    `webwallgl 基础播放包首载 ESM (${fmtKb(playerPkg.eager)}) <= 预算 (${fmtKb(BUDGETS.maxPlayerEagerBytes)})`,
  );
  check(
    playerPkg.lazyNames.some((n) => n.startsWith("fsr31")) &&
      playerPkg.lazyNames.some((n) => n.startsWith("video-webcodecs")) &&
      playerPkg.lazyNames.some((n) => n.startsWith("tex-write")),
    `基础包保持 FSR3.1 / WebCodecs / tex-write 懒加载分块（实得 ${playerPkg.lazyNames.join(", ")}）`,
  );
  for (const part of playerPkg.eagerContents) {
    check(
      !/createSceneEditorFactory|createOverlayPass|FfxFsr3/.test(part.text),
      `基础包首载模块 ${part.rel} 不包含编辑器扩展或 FSR 3.1 内核`,
    );
  }
}

if (errors.length) {
  console.error(`\nverify-bundle-budget: ${errors.length} 项超预算或隔离破坏`);
  process.exit(1);
}
console.log("\nverify-bundle-budget: 全部符合 M4 预算与隔离要求 ✓");
