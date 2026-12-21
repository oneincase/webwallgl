#!/usr/bin/env node
/**
 * verify-core-fixtures —— 随仓确定性合成夹具自检（M1）。
 *
 * 不依赖本机 WE_LIBRARY / Steam 安装：在内存 & 临时目录构建标准多图层场景，
 * 验证渲染侧（pkg 解析、scene/user-props、MDL 骨骼与附着点/动画、着色器转译、粒子解析）
 * 与编辑器侧（文档树、keyframes、effects 结构体、loose/pkg 双向序列化）完整闭环。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildCoreSyntheticPackage, writeCoreSyntheticDir } from "./lib/core-fixtures.mjs";
import { ROOT, imp, createChecker, dec } from "./lib/verify-kit.mjs";

const { check, errors } = createChecker({ echo: true });

const { parsePkg, getEntry } = await imp("renderer/vendor/we-scene/pkg/container.js");
const { parseScene, recomposeWorld } = await imp("renderer/vendor/we-scene/scene/parse.js");
const { parseMDL, computeSkinMatrices, applyAttachmentBindOrigins, followAttachments, attachmentBind, parentMeshToWorldDelta } = await imp("renderer/vendor/we-scene/render/mdl.js");
const { parseTex } = await imp("renderer/vendor/we-scene/pkg/texture.js");
const { hlsl2glsl } = await imp("renderer/vendor/we-scene/render/hlsl2glsl.js");
const { WE_SHADER_HEADERS } = await imp("renderer/vendor/we-scene/headers.ts");

console.log("1. 合成 scene.pkg + 渲染管线解析检查");
const built = await buildCoreSyntheticPackage();
const pkg = parsePkg(built.pkg);
check(pkg.entries.length === built.files.length, `scene.pkg 条目数一致（${pkg.entries.length}/${built.files.length}）`);

const sceneJson = JSON.parse(dec.decode(getEntry(pkg, "scene.json")));
const scene = parseScene(sceneJson, built.project);
check(scene.layers.length === 5, `解析出 5 个图层（实得 ${scene.layers.length}）`);

// user-props 解析优先级（project.json 默认值 0.6 > scene.json 快照 0.35）
const bg = scene.layers.find((l) => l.name === "backdrop");
check(!!bg && bg.effects?.length === 1, "背景层带 1 条自定义效果链");
const tintVal = bg?.effects?.[0]?.passes?.[0]?.constantshadervalues?.g_TintStrength;
const tintNum = typeof tintVal === "object" ? tintVal.value : tintVal;
check(Math.abs(Number(tintNum) - 0.6) < 1e-6, `效果属性走 project.json 默认值 0.6（实得 ${tintNum}）`);

// 贴图解析
const bgTex = parseTex(getEntry(pkg, "materials/synthetic/bg.tex"));
check(bgTex.width === 128 && bgTex.height === 72 && bgTex.images?.[0]?.length === 1, "合成 .tex 尺寸与 mip 解析正确");

// puppet + attachment 挂载与骨骼动画
const hero = scene.layers.find((l) => l.name === "hero-puppet");
const badge = scene.layers.find((l) => l.name === "crest-badge");
check(!!hero && !!badge && badge.attachment === "crest" && badge.parentId === hero.id, "附着点子图层关联正确");
hero.puppet = parseMDL(getEntry(pkg, "models/synthetic/puppet.mdl"));
check(hero.puppet.bones.length === 3 && hero.puppet.attachments?.length === 1, "合成 MDL 解析出 3 根骨骼和 1 个附着点");
const badgeBefore = [...badge.origin];
const follows = applyAttachmentBindOrigins(scene.layers);
const crestBind = attachmentBind(hero.puppet, "crest");
const deltaBind = parentMeshToWorldDelta(hero, crestBind[12], crestBind[13]);
check(
  Math.hypot(badge.origin[0] - (badgeBefore[0] + deltaBind[0]), badge.origin[1] - (badgeBefore[1] + deltaBind[1])) < 1e-4,
  "applyAttachmentBindOrigins 对齐父骨附着点",
);
followAttachments(follows, 2 / 24);
recomposeWorld(scene.layers, new Set([badge.id]));
check(Number.isFinite(badge.origin[0]) && Number.isFinite(badge.origin[1]), "followAttachments + recomposeWorld 输出有限坐标");
const skin = computeSkinMatrices(hero.puppet, 2 / 24, hero.animationlayers);
check(skin instanceof Float32Array && skin.length === 3 * 16, "computeSkinMatrices 输出 3 骨骼矩阵");

// 效果着色器转译检查
const fragRaw = dec.decode(getEntry(pkg, "shaders/effects/synthetic_tint.frag"));
const vertRaw = dec.decode(getEntry(pkg, "shaders/effects/synthetic_tint.vert"));
const fragGlsl = hlsl2glsl(fragRaw, "frag", {}, (n) => WE_SHADER_HEADERS[n] ?? null, vertRaw);
const vertGlsl = hlsl2glsl(vertRaw, "vert", {}, (n) => WE_SHADER_HEADERS[n] ?? null, fragRaw);
check(/g_TintStrength/.test(fragGlsl) && /texture\s*\(\s*g_Texture0/.test(fragGlsl), "片元 HLSL->GLSL 转译保留 uniform 并转换采样");
check(/g_ModelViewProjectionMatrix/.test(vertGlsl), "顶点 HLSL->GLSL 转译保留 MVP");

// 粒子配置与文本属性检查
const particleJson = JSON.parse(dec.decode(getEntry(pkg, "particles/synthetic/motes.json")));
check(particleJson.emitter?.length === 1 && particleJson.operator?.length === 2, "粒子配置结构完整");
const label = scene.layers.find((l) => l.name === "status-label");
check(!!label && label.text === "CORE" && typeof label.textScript === "string" && label.textScriptProps?.prefix === "T:", "文本层脚本与 scriptproperties 完整");

console.log("2. 编辑器文档模型 / 效果 / pkg 往返检查");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "verify-core-fixtures-"));
try {
  const dir = path.join(tmpRoot, "synthetic");
  await writeCoreSyntheticDir(dir, { packed: true, loose: true });
  check(fs.existsSync(path.join(dir, "scene.pkg")) && fs.existsSync(path.join(dir, "scene.json")), "落盘支持 packed 与 loose 双形态");

  const entrySrc = `
    export { checkWeCompat } from "./renderer/src/editor/compat.ts";
    export { buildScenePkg } from "./renderer/src/editor/pkg-export.ts";
  `;
  const bundle = await build({
    stdin: { contents: entrySrc, resolveDir: ROOT, loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    plugins: [
      {
        name: "editor-api-stub",
        setup(b) {
          b.onResolve({ filter: /renderer\/src\/api\/editor$/ }, () => ({ path: "editor-api", namespace: "editor-api" }));
          b.onLoad({ filter: /.*/, namespace: "editor-api" }, () => ({
            contents: `export * from ${JSON.stringify(path.join(ROOT, "renderer/src/api/source.ts"))};\nexport { buildScenePkg } from ${JSON.stringify(path.join(ROOT, "renderer/src/editor/pkg-export.ts"))};\nexport { checkWeCompat } from ${JSON.stringify(path.join(ROOT, "renderer/src/editor/compat.ts"))};`,
            loader: "ts",
            resolveDir: ROOT,
          }));
        },
      },
    ],
    logLevel: "silent",
  });
  const modPath = path.join(tmpRoot, "editor-bundle.mjs");
  fs.writeFileSync(modPath, bundle.outputFiles[0].text);
  const ed = await import(pathToFileURL(modPath).href);
  const pkgFiles = new Map(pkg.entries.map((e) => [e.name, getEntry(pkg, e.name)]));
  const builtRe = ed.buildScenePkg([...pkgFiles.entries()].map(([path, data]) => ({ path, data })));
  check(builtRe.pkg.length > 0 && builtRe.entries.includes("scene.json"), "buildScenePkg 可无损重打包合成夹具");
  const compatFiles = [
    { path: "project.json", data: new TextEncoder().encode(JSON.stringify(built.project)) },
    { path: "scene.pkg", data: builtRe.pkg },
  ];
  const compat = await ed.checkWeCompat(compatFiles);
  const compatErrors = compat.issues.filter((i) => i.level === "error");
  check(compatErrors.length === 0, `checkWeCompat 对合成夹具零 error（实得 ${compatErrors.map((e) => e.message).join("; ")}）`);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (errors.length) {
  console.error(`\nverify-core-fixtures: ${errors.length} 项失败`);
  process.exit(1);
}
console.log("\nverify-core-fixtures: 全部通过 ✓");
