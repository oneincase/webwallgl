import { defineConfig, type Plugin } from "vite";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { wallpaperHost } from "./host/wallpaper-host";
// scripts/lib/glsl-plugin.mjs：构建脚本（.mjs），JS API 装载（checkJs 未开，.mjs 不参与类型检查）
import { glslPlugin, embeddedGlslPlugin } from "./scripts/lib/glsl-plugin.mjs";
// `?raw` 的 web-shim 在构建期压掉注释（注入第三方页面的文本，不该带内部 JSDoc）
import { minRawJsPlugin } from "./scripts/lib/min-raw-plugin.mjs";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

const DIST = here("dist");
// scripts/build-lib.mjs 的三个 npm 包目录（webwallgl / @webwallgl/core / @webwallgl/editor）
const LIB_DIRS = new Set(["lib", "lib-core", "lib-editor"]);

/**
 * dist/ 是**共享目录**：站点产物写根（assets/ / index.html / renderer/…），库产物在
 * `dist/lib`（宿主项目 WallpaperEM 以 `file:../webwallgl-github/dist/lib` 依赖它）。
 *
 * Vite 默认会清空整个 outDir —— 那会把 `dist/lib` 一起删掉，宿主那边每条 pnpm 命令
 * 都停在 `ENOENT: ... scandir '.../dist/lib'`，而且看不出跟本仓有关（2026-10-01 踩过）。
 * 所以这里关掉自动清空，改成只删站点自己的产物、把 `lib/` 留下；
 * 边界由 scripts/verify-dist-layout.mjs 守着（在 pnpm check 的稳定集里）。
 */
function cleanSiteOutput(): Plugin {
  return {
    name: "we-clean-site-output",
    apply: "build",
    enforce: "pre",
    buildStart() {
      if (!existsSync(DIST)) return;
      for (const entry of readdirSync(DIST)) {
        if (LIB_DIRS.has(entry)) continue; // 库产物：lib 是宿主 file: 依赖的落点，不许碰
        rmSync(join(DIST, entry), { recursive: true, force: true });
      }
    },
  };
}

// 入口：/editor/ 工作台（壁纸库播放 + 编辑同一页，docs/EDITOR-PLAN.md §3A），
// /renderer/index.html 渲染器页（与主项目 WallpaperEM 同路径同 query 协议），/ 只是跳到 /editor/ 的旧入口
export default defineConfig({
  plugins: [glslPlugin(), embeddedGlslPlugin(), minRawJsPlugin(), wallpaperHost(), cleanSiteOutput()],
  clearScreen: false,
  server: {
    port: 1430,
    strictPort: true,
    open: "/editor/",
    host: true,
  },
  build: {
    target: "es2022",
    // 由 cleanSiteOutput 精确清（见上）—— Vite 的整目录清空会连 dist/lib 一起删
    emptyOutDir: false,
    rollupOptions: {
      input: {
        index: here("index.html"),
        renderer: here("renderer/index.html"),
        editor: here("editor/index.html"),
      },
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, "/");
          if (norm.includes("/node_modules/@lezer/")) {
            return "lezer";
          }
          if (norm.includes("/node_modules/@codemirror/") || norm.includes("/node_modules/codemirror/")) {
            return "codemirror";
          }
          if (
            /\/renderer\/vendor\/we-scene\/(?:render\/(?:math|gl-util|gl-registry|animation|camera-path|audio|media|hittest|cursor-dispatch|system-textures|gradient-textures|pattern-textures|storage|text|text-layout|particle-util|particle-shaders|shaders-builtin|hlsl-preprocessor|hlsl2glsl|effects|rng|mdl-math|mdl-parse|mdl-skin)|scene\/(?:parse|user-props|effects)|pkg\/(?:limits|container|texture|tex-codecs|lz4))\.js$/.test(
              norm,
            )
          ) {
            return "we-vendor-base";
          }
          if (
            /\/renderer\/vendor\/we-scene\/render\/renderer(?:-(?:glsl|fbo|lights|camera|fsr|materials|mesh|shadows))?\.js$/.test(
              norm,
            )
          ) {
            return "we-render";
          }
          if (
            norm.endsWith("/renderer/vendor/we-scene/render/particles.js") ||
            norm.endsWith("/renderer/vendor/we-scene/render/particle-textures.js") ||
            norm.endsWith("/renderer/vendor/we-scene/render/mdl.js")
          ) {
            return "we-particles-mdl";
          }
          if (
            (/\/renderer\/src\/scene\/[^/]+\.ts$/.test(norm) && !norm.endsWith("/scene/editor-controls.ts")) ||
            /\/renderer\/src\/(?:api\/(?:core|index|mount|source|types)|audio-calibrate|bake-cache|bgm-analyser|diag-level|dispatch|fade-in|gpu-probe|gpu-timer|live-system|local-assets|main|media|occlusion|pointer|quality|quality-auto|recover|res-scale|scene-mount|script-host|shell|tex-decode|types|vendor|video-loop|web|webcodecs-support)\.ts$/.test(
              norm,
            )
          ) {
            return "we-player";
          }
          if (norm.endsWith("/editor/i18n.ts")) {
            return "editor-i18n";
          }
          if (norm.includes("/editor/plugins/") || norm.includes("/shared/agent-")) {
            return "editor-plugins";
          }
          return undefined;
        },
      },
    },
  },
});
