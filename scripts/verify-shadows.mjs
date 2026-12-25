#!/usr/bin/env node
/**
 * verify-shadows —— Shadow Atlas (`_rt_shadowAtlas`) & 9-tap PCF 阴影渲染判据。
 *
 * 离线核心（--core / 默认，无 GPU，进 check:core）：
 *   1. 纯函数单元与数学核：质量档位 off/low/high、9-tap PCF WE 卷积核偏移、
 *      点光 3×2 立方体六面投影与真实 mat4Perspective(90)×mat4LookAt 对拍、
 *      castshadow / lightconfig.{pointshadow,directionalshadow,spotcookie} 槽位分配；
 *   2. 遮挡层分类语义：2D castshadow:true / 3D depthMesh / skybox / destroyed / hidden；
 *   3. hlsl2glsl comparison sampler 转译：sampler2DComparison → sampler2DShadow 与
 *      texSample2DCompare → vec4(texture(..., vec3(uv, cmp)))；
 *   4. GLSL / 渲染器接线与 glReg 守卫：COPY_LIT_FRAG / mdl.js / renderer-shadows.js；
 *   5. 变异红测：停用 castshadow / lightconfig 限槽=0 / off 档时槽位归零。
 *
 * 真 GPU headless（--headless，Chrome Metal WebGL2 + Vite）：
 *   A. directional shadow：倾斜平行光投下斜向阴影，受影区明显暗于同距非阴影区；
 *      `castshadow: false` 关断阴影（全亮）；
 *   B. point shadow：lpoint + pointshadow=1（3×2 立方体面）在对称两侧形成明暗反差；
 *   C. PCF 质量对比：off（全亮）/ low 1-tap（阶跃硬边）/ high 9-tap（柔边过渡层级）；
 *   D. glStats().total === 0（dispose 后零 GPU 资源泄漏）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawnSync } from "node:child_process";
import zlib from "node:zlib";
import { ROOT, createChecker, imp, readRendererSources } from "./lib/verify-kit.mjs";

const { check, errors } = createChecker({ echo: true });

const shadowsMod = await imp("renderer/vendor/we-scene/render/renderer-shadows.js");
const rendererMod = await imp("renderer/vendor/we-scene/render/renderer.js");
const mathMod = await imp("renderer/vendor/we-scene/render/math.js");
const { parseScene } = await imp("renderer/vendor/we-scene/scene/parse.js");
const { hlsl2glsl } = await imp("renderer/vendor/we-scene/render/hlsl2glsl.js");

const {
  SHADOW_QUALITY,
  SHADOW_TYPE,
  SHADOW_PCF_OFFSETS,
  POINT_CUBE_FACES,
  normalizeShadowQuality,
  lightForwardVector,
  computePointShadowFace,
  projectPointShadowJS,
  isShadowCasterLayer,
  buildDirectionalLightVP,
  buildSpotLightVP,
  buildPointFaceVPs,
  allocateShadowSlots,
} = shadowsMod;

const near = (a, b, eps = 1e-5) => Math.abs(a - b) <= eps;

console.log("\n[1] 质量档位 / PCF 卷积核 / 单一入口 re-export");
{
  check(SHADOW_QUALITY.OFF === 0 && SHADOW_QUALITY.LOW === 1 && SHADOW_QUALITY.HIGH === 2,
    "SHADOW_QUALITY 定义 off=0 / low=1 / high=2 三档");
  check(normalizeShadowQuality("off") === 0 && normalizeShadowQuality(false) === 0 && normalizeShadowQuality(0) === 0,
    "off/false/0 全部归一为 OFF (0)");
  check(normalizeShadowQuality("low") === 1 && normalizeShadowQuality(1) === 1 && normalizeShadowQuality("1tap") === 1,
    "low/1tap/1 归一为 LOW (1-tap)");
  check(normalizeShadowQuality("high") === 2 && normalizeShadowQuality(2) === 2 && normalizeShadowQuality(undefined) === 2,
    "high/2/缺省归一为 HIGH (9-tap PCF)");
  check(SHADOW_PCF_OFFSETS.length === 9 && SHADOW_PCF_OFFSETS[4][0] === 0 && SHADOW_PCF_OFFSETS[4][1] === 0,
    "WE 9-tap PCF 卷积核含 9 个采样偏移且中心为 (0,0)");
  const flatOffsets = SHADOW_PCF_OFFSETS.flat().map((v) => Math.abs(v));
  check(flatOffsets.some((v) => near(v, 0.81616)) && flatOffsets.some((v) => near(v, 1.02323)),
    "PCF 对角/正交半径对齐 WE common_pbr_2.h (0.81616 / 1.02323)");
  check(POINT_CUBE_FACES.length === 6, "point shadow 含 6 个立方体面（2×3 atlas 子网格）");
  check(
    typeof rendererMod.allocateShadowSlots === "function" &&
      typeof rendererMod.projectPointShadowJS === "function" &&
      rendererMod.SHADOW_QUALITY?.HIGH === 2,
    "renderer.js 正确 re-export shadow 纯函数，维持单一入口",
  );
}

console.log("\n[2] pointshadow 3×2 立方体投影与 mat4Perspective×mat4LookAt 对拍");
{
  const lightPos = [100, 200, 300];
  const nearZ = 1;
  const farZ = 1000;
  const rect = [0.5, 0.0, 0.5, 0.5];
  const faceVPs = buildPointFaceVPs(lightPos, nearZ, farZ);
  check(faceVPs.length === 6 && faceVPs.every((m) => m.length === 16), "生成 6 个 4×4 立方体面 VP 矩阵");

  const probes = [
    { delta: [180, 40, -60], expectFace: 0 },
    { delta: [-200, -30, 50], expectFace: 1 },
    { delta: [40, 220, 70], expectFace: 2 },
    { delta: [-50, -240, -40], expectFace: 3 },
    { delta: [60, -45, 210], expectFace: 4 },
    { delta: [-55, 35, -250], expectFace: 5 },
  ];
  for (const pr of probes) {
    const wp = [lightPos[0] + pr.delta[0], lightPos[1] + pr.delta[1], lightPos[2] + pr.delta[2]];
    const proj = projectPointShadowJS(wp, lightPos, nearZ, farZ, rect, [1 / 2048, 1 / 2048], 0);
    const fc = POINT_CUBE_FACES[pr.expectFace];
    const m = faceVPs[pr.expectFace];
    const cx = m[0] * wp[0] + m[4] * wp[1] + m[8] * wp[2] + m[12];
    const cy = m[1] * wp[0] + m[5] * wp[1] + m[9] * wp[2] + m[13];
    const cz = m[2] * wp[0] + m[6] * wp[1] + m[10] * wp[2] + m[14];
    const cw = m[3] * wp[0] + m[7] * wp[1] + m[11] * wp[2] + m[15];
    const expU = rect[0] + (fc.col + (cx / cw) * 0.5 + 0.5) * (rect[2] * 0.5);
    const expV = rect[1] + (fc.row + (cy / cw) * 0.5 + 0.5) * (rect[3] / 3);
    const expZ = (cz / cw) * 0.5 + 0.5;
    check(
      proj.hit &&
        proj.faceIdx === pr.expectFace &&
        near(proj.atlasU, expU, 1e-5) &&
        near(proj.atlasV, expV, 1e-5) &&
        near(proj.refZ, expZ, 1e-5),
      `face ${pr.expectFace} (${fc.col},${fc.row}) 矩阵变换与参考查找逐位重合`,
    );
  }
  const edge = projectPointShadowJS([lightPos[0] + 50, lightPos[1] + 50, lightPos[2] + 50], lightPos, nearZ, farZ, rect, [1 / 512, 1 / 512], 0);
  check(
    edge.atlasU >= rect[0] + 1.5 / 512 && edge.atlasU <= rect[0] + rect[2] * 0.5 - 1.5 / 512,
    "立方体面边界内缩 1.5 texel 防 PCF 跨面渗漏",
  );
  const faceSet = new Set(POINT_CUBE_FACES.map((f) => `${f.col},${f.row}`));
  check(faceSet.size === 6, "3×2 立方体六面子瓦片互不重叠");
}

console.log("\n[3] lightconfig 槽位限额 / castshadow / directional & spot 投影与变异红测");
{
  const parsed = parseScene({
    camera: { eye: "0 0 0", center: "0 0 -1", up: "0 1 0" },
    general: {
      clearcolor: "0 0 0",
      orthogonalprojection: { width: 1280, height: 720 },
      lightconfig: { pointshadow: 1, directionalshadow: 1, spotcookie: 1 },
    },
    objects: [
      { id: 1, name: "dir", light: "ldirectional", origin: "200 200 500", angles: "0 -0.5 0", castshadow: true, radius: 2000 },
      { id: 2, name: "pt1", light: "lpoint", origin: "400 300 200", castshadow: true, radius: 1000 },
      { id: 3, name: "pt2", light: "lpoint", origin: "600 300 200", castshadow: true, radius: 1000 },
      { id: 4, name: "sp1", light: "lspot", origin: "700 300 300", outercone: 0.6, castshadow: true, radius: 1200 },
      { id: 5, name: "spNoCast", light: "lspot", origin: "800 300 300", outercone: 0.6, castshadow: false, radius: 1200 },
      { id: 6, name: "caster2D", origin: "300 360 100", size: "100 100", solid: true, castshadow: true },
      { id: 7, name: "bg2D", origin: "640 360 0", size: "1280 720", solid: true },
      { id: 8, name: "sky", origin: "0 0 0", size: "10 10", solid: true, castshadow: true },
    ],
  }, {});
  parsed.layers.find((l) => l.name === "sky").isSkybox = true;
  const cam = { perspective: false, projW: 1280, projH: 720 };
  const v1Lights = rendererMod.collectSceneLights(parsed.layers, cam, "v1");
  const legacyLights = rendererMod.collectSceneLights(parsed.layers, cam, "legacy");
  // lspot falls into v1, MAX_SCENE_LIGHTS=4 covers slots 0..3
  const alloc = allocateShadowSlots({ v1: v1Lights, legacy: legacyLights }, parsed.lightconfig, SHADOW_QUALITY.HIGH, cam, null, 2048);
  check(alloc.activeCount === 3, `lightconfig(1,1,1) 应激活 3 个阴影槽位 (dir+pt1+sp1，跳过超额 pt2 与 castshadow=false)，实得 ${alloc.activeCount}`);
  check(alloc.v1.types[0] === SHADOW_TYPE.PROJ2D && alloc.v1.types[1] === SHADOW_TYPE.POINT_CUBE && alloc.v1.types[2] === 0 && alloc.v1.types[3] === SHADOW_TYPE.PROJ2D,
    "directional=PROJ2D, point1=POINT_CUBE, point2=0(被限额截断), spot=PROJ2D");
  check(alloc.passes.length === 1 + 6 + 1, `阴影绘制趟数应为 8 (dir 1 + point 6 + spot 1)，实得 ${alloc.passes.length}`);

  const rects = [alloc.v1.slots[0], alloc.v1.slots[1], alloc.v1.slots[3]].map((s) => s.rect.join(","));
  check(new Set(rects).size === 3, "三个阴影槽位占有互不重叠的 atlas 象限");

  // 变异红测：spotcookie=0 时 spot 必须停止分配；pointshadow=0 时 point 停止分配；quality=OFF 时全部归零
  const allocNoSpot = allocateShadowSlots({ v1: v1Lights, legacy: legacyLights }, { pointshadow: 1, directionalshadow: 1, spotcookie: 0 }, SHADOW_QUALITY.HIGH, cam, null, 2048);
  check(allocNoSpot.v1.types[3] === 0 && allocNoSpot.activeCount === 2, "变异红测：spotcookie=0 立即撤销聚光阴影槽");
  const allocNoPoint = allocateShadowSlots({ v1: v1Lights, legacy: legacyLights }, { pointshadow: 0, directionalshadow: 1, spotcookie: 1 }, SHADOW_QUALITY.HIGH, cam, null, 2048);
  check(allocNoPoint.v1.types[1] === 0 && allocNoPoint.activeCount === 2, "变异红测：pointshadow=0 立即撤销点光立方体阴影槽");
  const allocOff = allocateShadowSlots({ v1: v1Lights, legacy: legacyLights }, parsed.lightconfig, SHADOW_QUALITY.OFF, cam, null, 2048);
  check(allocOff.activeCount === 0 && allocOff.passes.length === 0, "变异红测：quality=OFF 时停用全部阴影渲染");

  // 遮挡层分类语义
  const caster2d = parsed.layers.find((l) => l.name === "caster2D");
  const bg2d = parsed.layers.find((l) => l.name === "bg2D");
  const sky = parsed.layers.find((l) => l.name === "sky");
  check(isShadowCasterLayer(caster2d, cam) === true, "2D castshadow:true 图层参与阴影投射");
  check(isShadowCasterLayer(bg2d, cam) === false, "未声明 castshadow 的 2D 背景层不误投自阴影");
  check(isShadowCasterLayer(sky, cam) === false, "isSkybox 层永不参与阴影投射");
  const mesh3d = { visible: true, destroyed: false, puppet: { meshes: [] }, castShadow: undefined };
  check(isShadowCasterLayer(mesh3d, { perspective: true }) === true, "透视 3D 模型默认参与投射");
  check(isShadowCasterLayer({ ...mesh3d, castShadow: false }, { perspective: true }) === false, "显式 castshadow:false 的 3D 模型不投射");

  // dir / spot 矩阵有限性
  const dVp = buildDirectionalLightVP(parsed.layers[0], cam);
  const sVp = buildSpotLightVP(parsed.layers[3], cam);
  check(dVp.every(Number.isFinite) && sVp.every(Number.isFinite), "directional / spot 阴影矩阵全部有限");
  check(lightForwardVector([0, 0, 0]).join(",") === "0,0,-1", "零旋转灯光朝向 -Z");
}

console.log("\n[4] hlsl2glsl 比较采样器转译与渲染器接线 / glReg 守卫");
{
  const srcHlsl = [
    "// [COMBO] {\"combo\":\"LIGHTS_SHADOW_MAPPING\",\"default\":1}",
    "#if LIGHTS_SHADOW_MAPPING",
    "uniform sampler2DComparison g_Texture6; // {\"hidden\":true,\"default\":\"_rt_shadowAtlas\"}",
    "#endif",
    "varying vec2 v_TexCoord;",
    "void main() {",
    "#if LIGHTS_SHADOW_MAPPING",
    "  float s = texSample2DCompare(g_Texture6, v_TexCoord, 0.5).r;",
    "#else",
    "  float s = 1.0;",
    "#endif",
    "  gl_FragColor = vec4(s, s, s, 1.0);",
    "}",
  ].join("\n");
  const translated = hlsl2glsl(srcHlsl, "frag", { LIGHTS_SHADOW_MAPPING: 1 }, null, "");
  check(/uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?sampler2DShadow\s+g_Texture6/.test(translated),
    "hlsl2glsl 将 sampler2DComparison 转为 GLSL ES 3.00 sampler2DShadow");
  check(/vec4\(texture\(g_Texture6,\s*vec3\(v_TexCoord,\s*0\.5\)\)\)\.r/.test(translated),
    "hlsl2glsl 将 texSample2DCompare(s, uv, cmp) 转为 vec4(texture(s, vec3(uv, cmp)))");

  const rsrc = readRendererSources();
  check(/u_ShadowAtlas/.test(rsrc) || /u_ShadowAtlas/.test(fs.readFileSync(path.join(ROOT, "renderer/vendor/we-scene/render/renderer-glsl.js"), "utf8")),
    "COPY_LIT_FRAG 包含 u_ShadowAtlas");
  check(/shadowSys\.prepareAndRender\(scene, textures, cam, lightCtrl\.getSceneLights\(\)/.test(rsrc),
    "renderScene 每帧在绘制前更新并渲染 Shadow Atlas");
  check(/deps\.bindShadowUniforms/.test(rsrc), "lightCtrl.bindLitUniforms 接入 shadow 统一绑定");
  check(/setShadowQuality:\s*function/.test(rsrc) && /shadowStats:\s*function/.test(rsrc),
    "renderer 暴露 setShadowQuality 与 shadowStats 接口");
  const glsl = fs.readFileSync(path.join(ROOT, "renderer/vendor/we-scene/render/renderer-glsl.js"), "utf8");
  check(/shadowTapPCF/.test(glsl) && /0\.81616/.test(glsl) && /1\.02323/.test(glsl),
    "COPY_LIT_FRAG 实现 WE 9-tap PCF 卷积与质量分支");
  const mdl = fs.readFileSync(path.join(ROOT, "renderer/vendor/we-scene/render/mdl.js"), "utf8");
  check(/sampleMdlShadowPCF/.test(mdl) && /uniform highp sampler2DShadow u_shadowAtlas/.test(mdl),
    "mdl.js 实现 3D 网格阴影接收与比较纹理采样");
}

console.log("\n[4b] MDL 惰性阴影着色器 / 无阴影基准 / 失败回退与真实报错保真");
{
  const { createMDLRenderer } = await imp("renderer/vendor/we-scene/render/mdl.js");
  function makeMdlMockGL(opts = {}) {
    const log = [];
    const compiled = [];
    const K = {
      MAX_VERTEX_UNIFORM_VECTORS: 0x8869,
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      DEPTH_TEST: 0x0b71,
      LEQUAL: 0x0203,
      BLEND: 0x0be2,
      FUNC_ADD: 0x8006,
      SRC_ALPHA: 0x0302,
      ONE_MINUS_SRC_ALPHA: 0x0303,
      ONE: 1,
      TEXTURE0: 0x84c0,
      TEXTURE_2D: 0x0de1,
      TEXTURE_BINDING_2D: 0x8069,
      ACTIVE_TEXTURE: 0x84e0,
      VIEWPORT: 0x0ba2,
      ARRAY_BUFFER: 0x8892,
      ELEMENT_ARRAY_BUFFER: 0x8893,
      FLOAT: 0x1406,
      STATIC_DRAW: 0x88e4,
      TRIANGLES: 0x0004,
      UNSIGNED_SHORT: 0x1403,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      NEAREST: 0x2600,
      CLAMP_TO_EDGE: 0x812f,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
    };
    const gl = { ...K, __log: log, __compiled: compiled };
    gl.isContextLost = () => !!opts.contextLost;
    gl.getParameter = (p) => {
      if (p === K.MAX_VERTEX_UNIFORM_VECTORS) return opts.maxVecs ?? 1024;
      if (p === K.VIEWPORT) return [0, 0, 256, 256];
      if (p === K.ACTIVE_TEXTURE) return K.TEXTURE0;
      return null;
    };
    gl.createShader = (type) => ({ type, src: "" });
    gl.shaderSource = (s, src) => { s.src = src; };
    gl.compileShader = (s) => { compiled.push({ type: s.type, src: s.src }); };
    gl.getShaderParameter = (s) => {
      if (opts.contextLost) return false;
      if (s.type === K.FRAGMENT_SHADER && opts.failBaseFrag && !/u_shadowAtlas/.test(s.src)) return false;
      if (s.type === K.FRAGMENT_SHADER && opts.failShadowFrag && /u_shadowAtlas/.test(s.src)) return false;
      return true;
    };
    gl.getShaderInfoLog = (s) => {
      if (opts.contextLost) return "";
      if (s.type === K.FRAGMENT_SHADER && opts.failBaseFrag && !/u_shadowAtlas/.test(s.src)) return opts.failBaseFrag;
      if (s.type === K.FRAGMENT_SHADER && opts.failShadowFrag && /u_shadowAtlas/.test(s.src)) return opts.failShadowFrag;
      return "";
    };
    gl.createProgram = () => ({ shaders: [] });
    gl.attachShader = (p, s) => { p.shaders.push(s); };
    gl.getProgramParameter = () => !opts.contextLost && !opts.failLink;
    gl.getProgramInfoLog = () => (opts.failLink ? String(opts.failLink) : "");
    gl.getUniformLocation = (p, name) => ({ p, name });
    gl.createVertexArray = () => ({});
    gl.createBuffer = () => ({});
    for (const m of [
      "bindAttribLocation", "linkProgram", "detachShader", "deleteShader", "deleteProgram",
      "deleteVertexArray", "deleteBuffer", "deleteTexture", "deleteFramebuffer",
      "bindVertexArray", "bindBuffer", "bufferData", "enableVertexAttribArray",
      "disableVertexAttribArray", "vertexAttribPointer", "vertexAttrib3f",
      "useProgram", "uniform1f", "uniform1i", "uniform1fv", "uniform2f", "uniform3f",
      "uniform4f", "uniform3fv", "uniform4fv", "uniformMatrix3fv", "uniformMatrix4fv",
      "activeTexture", "bindTexture", "enable", "disable", "blendEquation",
      "blendFuncSeparate", "depthMask", "depthFunc", "drawElements",
    ]) {
      gl[m] = (...a) => log.push({ name: m, args: a });
    }
    return gl;
  }
  const simpleMdl = {
    bones: [],
    meshes: null,
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    boneIdx: new Float32Array(12),
    weights: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
    normals: null,
    tangents: null,
    uv2: null,
    vertexCount: 3,
    indices: new Uint16Array([0, 1, 2]),
    indexCount: 3,
    indexType: "u16",
    parts: null,
  };
  const ID4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  // 1) 无阴影场景：仅编译无阴影 MDL_FRAG（不含 u_shadowAtlas），且惰性状态为 uninit
  {
    const gl = makeMdlMockGL();
    const r = createMDLRenderer(gl);
    const frags0 = gl.__compiled.filter((s) => s.type === gl.FRAGMENT_SHADER);
    check(frags0.length === 1 && !/u_shadowAtlas/.test(frags0[0].src),
      "createMDLRenderer 默认仅编译无阴影 MDL_FRAG（不含 u_shadowAtlas / sampler2DShadow）");
    check(r.shadowStats().state === "uninit", "构造期不预编阴影 shader（state=uninit）");

    r.draw(ID4, simpleMdl, {}, null);
    const fragsAfterNoShadow = gl.__compiled.filter((s) => s.type === gl.FRAGMENT_SHADER);
    check(fragsAfterNoShadow.length === 1 && r.shadowStats().state === "uninit",
      "无阴影绘制不触发 MDL_SHADOW_FRAG 编译");

    r.draw(ID4, simpleMdl, { shadow: { active: true, atlasTex: { id: "atlas" }, vp: ID4 } }, null);
    const fragsAfterShadow = gl.__compiled.filter((s) => s.type === gl.FRAGMENT_SHADER);
    check(fragsAfterShadow.length === 2 && /u_shadowAtlas/.test(fragsAfterShadow[1].src) && r.shadowStats().state === "ready",
      "首次 active shadow 绘制惰性编译 MDL_SHADOW_FRAG（state=ready）");
    r.dispose();
  }

  // 2) 阴影 shader 被驱动拒绝（如 ANGLE D3D11/FXC 报错）：不阻断 puppet，自动回退 MDL_FRAG 并保真 infoLog
  {
    const gl = makeMdlMockGL({ failShadowFrag: "ERROR: 0:42: SampleCmp gradient failure (X3570)" });
    const fallbackErrs = [];
    const r = createMDLRenderer(gl, { onShadowFallback: (e) => fallbackErrs.push(e) });
    check(r.shadowStats().state === "uninit", "阴影 shader 失败场景下 createMDLRenderer 正常完成");

    gl.__log.length = 0;
    r.draw(ID4, simpleMdl, { shadow: { active: true, atlasTex: { id: "atlas" }, vp: ID4 } }, null);
    const draws1 = gl.__log.filter((c) => c.name === "drawElements").length;
    const compilesAfterFirst = gl.__compiled.filter((s) => /u_shadowAtlas/.test(s.src)).length;
    r.draw(ID4, simpleMdl, { shadow: { active: true, atlasTex: { id: "atlas" }, vp: ID4 } }, null);
    const compilesAfterSecond = gl.__compiled.filter((s) => /u_shadowAtlas/.test(s.src)).length;
    check(draws1 === 1 && r.shadowStats().state === "failed" && fallbackErrs.length === 1,
      `阴影 shader 编译失败时回退无阴影基准仍完成 drawElements（draws=${draws1}, state=${r.shadowStats().state}）`);
    check(/X3570/.test(r.shadowStats().error || ""),
      `阴影回退保留真实 GLSL infoLog（实得 ${r.shadowStats().error}）`);
    check(compilesAfterFirst > 0 && compilesAfterSecond === compilesAfterFirst,
      `阴影 shader 失败后熔断，后续帧不再重复尝试编译（${compilesAfterFirst} → ${compilesAfterSecond}）`);
    r.dispose();
  }

  // 3) 基准片元编译失败或上下文丢失：立即终止骨数减半重试并暴露真实原因（不误导成「骨数降到 24」）
  {
    const glFragErr = makeMdlMockGL({ failBaseFrag: "ERROR: 0:9: simulated frag compile error" });
    let errFrag = null;
    try { createMDLRenderer(glFragErr); } catch (e) { errFrag = e; }
    const vertCompileCalls = glFragErr.__compiled.filter((s) => s.type === glFragErr.VERTEX_SHADER).length;
    check(errFrag && vertCompileCalls === 1 && /simulated frag compile error/.test(errFrag.message) && !/骨数已降到 24/.test(errFrag.message),
      `片元编译失败立即停止减半重试（vertex 仅编 ${vertCompileCalls} 次）并带上真实 infoLog：${errFrag?.message}`);

    const glLost = makeMdlMockGL({ contextLost: true });
    let errLost = null;
    try { createMDLRenderer(glLost); } catch (e) { errLost = e; }
    const lostCompileCalls = glLost.__compiled.filter((s) => s.type === glLost.VERTEX_SHADER).length;
    check(errLost && lostCompileCalls === 1 && /上下文已丢失|context lost/i.test(errLost.message),
      `WebGL 上下文已丢失时立即停止重试并准确上报：${errLost?.message}`);
  }
}

if (process.argv.includes("--headless")) {
  await runHeadless();
} else {
  console.log("\n（跳过真 GPU 阴影像素验收：加 --headless 运行 Chrome WebGL2 测试）");
}

console.log(errors.length === 0 ? "\nverify-shadows: 全部通过 ✓" : `\nverify-shadows: ${errors.length} 项失败 ✗`);
process.exit(errors.length === 0 ? 0 : 1);

function makePng(w, h, rgba = [255, 255, 255, 255]) {
  const row = 1 + w * 4;
  const raw = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) {
    raw[y * row] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * row + 1 + x * 4;
      raw[o] = rgba[0]; raw[o + 1] = rgba[1]; raw[o + 2] = rgba[2]; raw[o + 3] = rgba[3];
    }
  }
  const chunk = (tag, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(tag, 4, 4, "ascii");
    data.copy(out, 8);
    let c = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i++) {
      c ^= out[i];
      for (let b = 0; b < 8; b++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function decodePngPixels(pngBuf) {
  const tmpPy = `import zlib, struct, sys
d = sys.stdin.buffer.read()
assert d[:8] == b'\\x89PNG\\r\\n\\x1a\\n'
i = 8; w = h = ctype = 0; idat = bytearray()
while i < len(d):
    n = struct.unpack('>I', d[i:i+4])[0]; t = d[i+4:i+8]; c = d[i+8:i+8+n]; i += 12 + n
    if t == b'IHDR':
        w, h, bd, ctype = struct.unpack('>IIBB', c[:10])
    elif t == b'IDAT': idat.extend(c)
    elif t == b'IEND': break
bpp = 3 if ctype == 2 else (4 if ctype == 6 else (1 if ctype == 0 else 2))
raw = zlib.decompress(bytes(idat))
stride = w * bpp + 1
out = bytearray(w * h * 4)
def paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    return a if pa <= pb and pa <= pc else (b if pb <= pc else c)
prev = bytearray(w * bpp)
for y in range(h):
    ft = raw[y * stride]
    row = bytearray(raw[y * stride + 1 : y * stride + stride])
    for x in range(w * bpp):
        a = row[x - bpp] if x >= bpp else 0
        b = prev[x]
        c = prev[x - bpp] if x >= bpp else 0
        if ft == 1: row[x] = (row[x] + a) & 255
        elif ft == 2: row[x] = (row[x] + b) & 255
        elif ft == 3: row[x] = (row[x] + ((a + b) >> 1)) & 255
        elif ft == 4: row[x] = (row[x] + paeth(a, b, c)) & 255
    base = y * w * 4
    if bpp == 4:
        out[base : base + w * 4] = row
    elif bpp == 3:
        for px in range(w):
            o4 = base + px * 4; o3 = px * 3
            out[o4] = row[o3]; out[o4+1] = row[o3+1]; out[o4+2] = row[o3+2]; out[o4+3] = 255
    else:
        for px in range(w):
            o4 = base + px * 4; v = row[px * bpp]
            out[o4] = v; out[o4+1] = v; out[o4+2] = v; out[o4+3] = 255
    prev = row
sys.stdout.buffer.write(struct.pack('<II', w, h) + out)`;
  const r = spawnSync("python3", ["-c", tmpPy], { input: pngBuf });
  if (r.status !== 0) throw new Error("PNG decode failed: " + r.stderr?.toString());
  const buf = r.stdout;
  const w = buf.readUInt32LE(0);
  const h = buf.readUInt32LE(4);
  const px = buf.subarray(8);
  const lum = (nx, ny) => {
    const pxX = nx <= 1 ? nx * w : nx * (w / 640);
    const pxY = ny <= 1 ? ny * h : ny * (h / 360);
    const cx = Math.max(0, Math.min(w - 1, Math.round(pxX)));
    const cy = Math.max(0, Math.min(h - 1, Math.round(pxY)));
    const o = (cy * w + cx) * 4;
    return (px[o] + px[o + 1] + px[o + 2]) / 3;
  };
  return { w, h, px, lum };
}

async function runHeadless() {
  console.log("\n[5] 真 GPU WebGL2 headless 阴影图集与 PCF 像素验收");
  const { launchHeadless, instrument } = await imp("scripts/headless-gpu.mjs");
  const { createServer } = await import("vite");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wwgl-shadows-"));
  const cleanups = [];
  const prevLib = process.env.WE_LIBRARY;

  const writeWall = (id, sceneObj) => {
    const dir = path.join(tmpRoot, id);
    fs.mkdirSync(path.join(dir, "models"), { recursive: true });
    fs.mkdirSync(path.join(dir, "materials"), { recursive: true });
    fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify({ title: id, type: "scene", file: "scene.json" }));
    fs.writeFileSync(path.join(dir, "scene.json"), JSON.stringify(sceneObj));
    fs.writeFileSync(path.join(dir, "models/lit.json"), JSON.stringify({ material: "materials/lit.json", width: 640, height: 360 }));
    fs.writeFileSync(path.join(dir, "materials/lit.json"), JSON.stringify({
      passes: [{ shader: "genericimage4", combos: { LIGHTING: 1 }, constantshadervalues: { roughness: 0.85, metallic: 0 }, textures: ["white"] }],
    }));
    fs.writeFileSync(path.join(dir, "materials/white.png"), makePng(16, 16, [255, 255, 255, 255]));
  };

  try {
    const dirScene = (castshadow) => ({
      camera: { eye: "0 0 0", center: "0 0 -1", up: "0 1 0" },
      general: {
        orthogonalprojection: { width: 640, height: 360 },
        clearcolor: "0 0 0",
        ambientcolor: "0.04 0.04 0.04",
        lightconfig: { pointshadow: 1, directionalshadow: 1, spotcookie: 1 },
      },
      objects: [
        { id: 1, name: "receiver", image: "models/lit.json", origin: "320 180 0", size: "640 360", scale: "1 1 1", angles: "0 0 0" },
        { id: 2, name: "caster", origin: "140 180 180", size: "120 120", scale: "1 1 1", solid: true, castshadow: true, color: "0.2 0.2 0.2" },
        { id: 3, name: "sun", light: "ldirectional", origin: "340 180 1500", angles: "0 -0.785398 0", color: "1 1 1", radius: 6000, intensity: 6.5, exponent: 1, castshadow },
      ],
    });
    writeWall("shadow-dir-on", dirScene(true));
    writeWall("shadow-dir-off", dirScene(false));

    writeWall("shadow-point", {
      camera: { eye: "0 0 0", center: "0 0 -1", up: "0 1 0" },
      general: {
        orthogonalprojection: { width: 640, height: 360 },
        clearcolor: "0 0 0",
        ambientcolor: "0.04 0.04 0.04",
        lightconfig: { pointshadow: 1, directionalshadow: 1, spotcookie: 0 },
      },
      objects: [
        { id: 1, name: "receiver", image: "models/lit.json", origin: "320 180 0", size: "640 360", scale: "1 1 1", angles: "0 0 0" },
        { id: 2, name: "caster", origin: "420 180 110", size: "80 80", scale: "1 1 1", solid: true, castshadow: true, color: "0.2 0.2 0.2" },
        { id: 3, name: "pt", light: "lpoint", origin: "320 180 220", color: "1 1 1", radius: 1500, intensity: 6.5, exponent: 1, castshadow: true },
      ],
    });

    process.env.WE_LIBRARY = tmpRoot;
    cleanups.push(() => {
      if (prevLib === undefined) delete process.env.WE_LIBRARY;
      else process.env.WE_LIBRARY = prevLib;
    });

    const port = await new Promise((res) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => {
        const p = srv.address().port;
        srv.close(() => res(p));
      });
    });
    const server = await createServer({
      root: ROOT,
      configFile: path.join(ROOT, "vite.config.ts"),
      server: { port, host: "127.0.0.1", strictPort: true, open: false },
      logLevel: "error",
    });
    await server.listen();
    cleanups.push(() => server.close());
    const origin = `http://127.0.0.1:${port}`;

    const session = await launchHeadless({ url: "about:blank", task: "verify-shadows", width: 640, height: 360 });
    cleanups.push(() => session.close());
    instrument(session, { width: 640, height: 360 });

    const pageLogs = [];
    session.pageCdp.ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === "Runtime.exceptionThrown") {
          pageLogs.push("[exc] " + (msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text));
        } else if (msg.method === "Runtime.consoleAPICalled") {
          pageLogs.push("[" + msg.params.type + "] " + (msg.params.args || []).map((a) => a.value ?? a.description).join(" "));
        }
      } catch {}
    });

    // 5C 先跑：直接在真实 WebGL2 Context 验证 COPY_LIT_FRAG 编译 + PCF 三档 + glStats
    await session.pageCdp.send("Page.navigate", { url: `${origin}/renderer/index.html?type=canvas` });
    await session.waitFor("!!window.__wp", { timeoutMs: 25000 });
    const directRes = JSON.parse(await session.evaluate(`(async () => {
      const mod = await import('/renderer/vendor/we-scene/render/renderer.js');
      const cv = document.createElement('canvas');
      cv.width = 256; cv.height = 256;
      const r = mod.createRenderer(cv);
      const tex = mod.makeTexture(r.gl, new Uint8Array(64).fill(255), 4, 4);
      const textures = new Map([['white', { glTex: tex, width: 4, height: 4 }]]);
      const scene = {
        general: {
          clearcolor: '0 0 0',
          ambientcolor: '0.04 0.04 0.04',
          orthogonalprojection: { width: 256, height: 256 },
          lightconfig: { directionalshadow: 1, pointshadow: 1, spotcookie: 0 },
        },
        lightconfig: { directionalshadow: 1, pointshadow: 1, spotcookie: 0 },
        layers: [
          {
            id: 1, name: 'recv', visible: true, origin: [128, 128, 0], size: [256, 256], scale: [1, 1, 1],
            angles: [0, 0, 0], color: [1, 1, 1], alpha: 1, brightness: 1, alignment: 'center',
            textureName: 'white', lightingEnabled: true, lightShader: 'genericimage4',
            lightRoughness: 0.85, lightMetallic: 0.0, effects: [],
          },
          {
            id: 2, name: 'blk', visible: true, solid: true, castShadow: true,
            origin: [80.3, 128, 80], size: [64, 64], scale: [1, 1, 1], angles: [0, 0, 0.2],
            color: [0.1, 0.1, 0.1], alpha: 1, brightness: 1, alignment: 'center', effects: [],
          },
          {
            id: 3, name: 'sun', isLight: true, lightType: 'directional', lightLane: 'v1', visible: true,
            origin: [160, 128, 600], size: [0, 0], scale: [1, 1, 1], angles: [0, -0.785398, 0], color: [1, 1, 1],
            lightRadius: 4000, intensity: 6.5, exponent: 1,
            lightParams: { castshadow: true, cascadeDistance: 1200, outerCone: 0 },
          },
        ],
      };
      const readCol = async (q) => {
        r.setShadowQuality(q);
        await r.render(scene, textures, 256, 256, 0.1, 'contain');
        const row = new Uint8Array(256 * 4);
        r.gl.readPixels(0, 128, 256, 1, r.gl.RGBA, r.gl.UNSIGNED_BYTE, row);
        const vals = [];
        for (let x = 115; x <= 215; x++) vals.push(row[x * 4]);
        const st = r.shadowStats();
        const err = r.gl.getError();
        return { vals, umbra: row[160 * 4], lit: row[230 * 4], st, err };
      };
      const off = await readCol('off');
      const low = await readCol('low');
      const high = await readCol('high');
      // 5D: 3D 透视网格采样 _rt_imageLayerComposite_*（3509243656 #331/#436 同源链路）
      const mdlMod = await import('/renderer/vendor/we-scene/render/mdl.js');
      const mr = mdlMod.createMDLRenderer(r.gl);
      const quadMdl = {
        bones: [], animations: [],
        positions: new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]),
        uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
        boneIdx: new Uint8Array(16),
        weights: new Float32Array(16),
        vertexCount: 4,
        indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
        indexCount: 6,
        indexType: 'u16',
      };
      mr.upload(quadMdl);
      r.setMeshProvider(mr);
      r.setPuppetRenderer((l, mvp, o) => {
        mr.draw(mvp, quadMdl, {
          time: o.time,
          meshTextures: o.meshTextures || null,
          keepZ: !!o.keepZ,
          color: [l.color[0], l.color[1], l.color[2], l.alpha],
        }, o.fallbackTex || tex);
      });
      const scene3dComp = {
        camera: { eye: '0 0 2', center: '0 0 0', up: '0 1 0' },
        general: { clearcolor: '0 0 0', fov: 60, nearz: 0.01, farz: 100 },
        layers: [
          {
            id: 99, name: 'srcHidden', visible: false, solid: true,
            origin: [0, 0, -5], size: [64, 64], scale: [0.001, 0.001, 0.001], angles: [0, 0, 0],
            color: [0.05, 0.9, 0.15], alpha: 1, brightness: 1, alignment: 'center', effects: [],
          },
          {
            id: 100, name: 'meshComp', visible: true,
            origin: [0, 0, 0], size: [2, 2], scale: [2, 2, 2], angles: [0, 0, 0],
            color: [1, 1, 1], alpha: 1, brightness: 1, alignment: 'center',
            textureName: '_rt_imageLayerComposite_99_a',
            meshCompositeNames: ['_rt_imageLayerComposite_99_a'],
            puppet: quadMdl, effects: [],
          },
        ],
      };
      await r.render(scene3dComp, textures, 256, 256, 0.1, 'contain');
      const compPx = new Uint8Array(4);
      r.gl.readPixels(128, 128, 1, 1, r.gl.RGBA, r.gl.UNSIGNED_BYTE, compPx);
      const compErr = r.gl.getError();
      const compMdlShadowState = mr.shadowStats().state;

      // 5E: 3D MDL 网格真实阴影接收（触发 MDL_SHADOW_FRAG 惰性编译并验证明暗反差）
      const recvMdl = {
        bones: [], animations: [],
        positions: new Float32Array([0, 0, 0, 256, 0, 0, 256, 256, 0, 0, 256, 0]),
        uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
        boneIdx: new Uint8Array(16),
        weights: new Float32Array(16),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
        vertexCount: 4,
        indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
        indexCount: 6,
        indexType: 'u16',
      };
      mr.upload(recvMdl);
      r.setShadowQuality('high');
      r.setPuppetRenderer((l, mvp, o) => {
        const useRecv = l.name === 'mdlRecv';
        mr.draw(mvp, useRecv ? recvMdl : quadMdl, {
          time: o.time,
          meshTextures: o.meshTextures || null,
          keepZ: !!o.keepZ,
          model: o.model || null,
          shadow: o.shadow || null,
          color: [l.color[0], l.color[1], l.color[2], l.alpha],
        }, o.fallbackTex || tex);
      });
      const sceneMdlShadow = {
        general: {
          clearcolor: '0 0 0',
          ambientcolor: '0.1 0.1 0.1',
          orthogonalprojection: { width: 256, height: 256 },
          lightconfig: { directionalshadow: 1, pointshadow: 1, spotcookie: 0 },
        },
        lightconfig: { directionalshadow: 1, pointshadow: 1, spotcookie: 0 },
        layers: [
          {
            id: 201, name: 'mdlRecv', visible: true,
            origin: [128, 128, 0], size: [256, 256], scale: [1, 1, 1], angles: [0, 0, 0],
            color: [1, 1, 1], alpha: 1, brightness: 1, alignment: 'center',
            textureName: 'white', puppet: recvMdl, effects: [],
          },
          {
            id: 202, name: 'mdlBlk', visible: true, solid: true, castShadow: true,
            origin: [80, 128, 80], size: [64, 64], scale: [1, 1, 1], angles: [0, 0, 0],
            color: [0.1, 0.1, 0.1], alpha: 1, brightness: 1, alignment: 'center', effects: [],
          },
          {
            id: 203, name: 'sun', isLight: true, lightType: 'directional', lightLane: 'v1', visible: true,
            origin: [160, 128, 600], size: [0, 0], scale: [1, 1, 1], angles: [0, -0.785398, 0], color: [1, 1, 1],
            lightRadius: 4000, intensity: 6.5, exponent: 1,
            lightParams: { castshadow: true, cascadeDistance: 1200, outerCone: 0 },
          },
        ],
      };
      await r.render(sceneMdlShadow, textures, 256, 256, 0.1, 'contain');
      const mdlUmbraPx = new Uint8Array(4);
      const mdlLitPx = new Uint8Array(4);
      r.gl.readPixels(160, 128, 1, 1, r.gl.RGBA, r.gl.UNSIGNED_BYTE, mdlUmbraPx);
      r.gl.readPixels(230, 128, 1, 1, r.gl.RGBA, r.gl.UNSIGNED_BYTE, mdlLitPx);
      const mdlShadowErr = r.gl.getError();
      const mdlShadowStateAfter = mr.shadowStats().state;

      // 5F: 无阴影需求的 2D puppet 骨骼网格：完全不编译 MDL_SHADOW_FRAG，正常出像素且零 glError
      const mr2d = mdlMod.createMDLRenderer(r.gl);
      const ident4 = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
      const puppet2d = {
        bones: [{ id: 0, parent: -1, matrix: ident4 }],
        invBindWorld: [ident4],
        animations: [],
        positions: new Float32Array([-64, -64, 0, 64, -64, 0, 64, 64, 0, -64, 64, 0]),
        uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
        boneIdx: new Uint8Array(16),
        weights: new Float32Array([1,0,0,0, 1,0,0,0, 1,0,0,0, 1,0,0,0]),
        vertexCount: 4,
        indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
        indexCount: 6,
        indexType: 'u16',
      };
      mr2d.upload(puppet2d);
      r.setMeshProvider(mr2d);
      r.setPuppetRenderer((l, mvp, o) => {
        mr2d.draw(mvp, puppet2d, {
          time: o.time,
          keepZ: !!o.keepZ,
          model: o.model || null,
          shadow: o.shadow || null,
          color: [l.color[0], l.color[1], l.color[2], l.alpha],
        }, o.fallbackTex || tex);
      });
      const scene2dPuppet = {
        general: { clearcolor: '0 0 0', orthogonalprojection: { width: 256, height: 256 } },
        layers: [{
          id: 301, name: 'puppet2d', visible: true,
          origin: [128, 128, 0], size: [128, 128], scale: [1, 1, 1], angles: [0, 0, 0],
          color: [0.2, 0.85, 0.4], alpha: 1, brightness: 1, alignment: 'center',
          textureName: 'white', puppet: puppet2d, effects: [],
        }],
      };
      await r.render(scene2dPuppet, textures, 256, 256, 0.1, 'contain');
      const p2dPx = new Uint8Array(4);
      r.gl.readPixels(128, 128, 1, 1, r.gl.RGBA, r.gl.UNSIGNED_BYTE, p2dPx);
      const p2dErr = r.gl.getError();
      const p2dShadowState = mr2d.shadowStats().state;
      mr2d.dispose();

      mr.dispose();
      const beforeDispose = r.glStats();
      r.dispose();
      const afterDispose = r.glStats();
      return JSON.stringify({
        off, low, high,
        compPx: [...compPx], compErr, compMdlShadowState,
        mdlUmbra: mdlUmbraPx[0], mdlLit: mdlLitPx[0], mdlShadowErr, mdlShadowStateAfter,
        p2dPx: [...p2dPx], p2dErr, p2dShadowState,
        beforeDispose, afterDispose,
      });
    })()`, { awaitPromise: true }));

    const uniqLevels = (arr, u, l) => new Set(arr.filter((v) => v > u + 8 && v < l - 8)).size;
    check(directRes.off.err === 0 && directRes.low.err === 0 && directRes.high.err === 0,
      `WebGL2 阴影渲染三档均零 glError (${directRes.off.err}/${directRes.low.err}/${directRes.high.err})`);
    check(directRes.off.st.activeSlots === 0 && directRes.low.st.activeSlots === 1 && directRes.high.st.activeSlots === 1,
      `shadowStats 槽位门控正确 (off=${directRes.off.st.activeSlots}, low=${directRes.low.st.activeSlots}, high=${directRes.high.st.activeSlots})`);
    check(directRes.off.umbra > 140 && directRes.high.umbra < 60 && directRes.high.lit > 140,
      `三档质量明暗对比：off=${directRes.off.umbra}, high umbra=${directRes.high.umbra}, high lit=${directRes.high.lit}`);
    const pcfMid = uniqLevels(directRes.high.vals, directRes.high.umbra, directRes.high.lit);
    check(pcfMid >= 2, `9-tap PCF 在阴影边界产生柔和半影过渡色阶（中间灰阶数=${pcfMid}）`);
    check(directRes.beforeDispose.total > 0 && directRes.afterDispose.total === 0,
      `glReg 闭环：dispose 前 ${directRes.beforeDispose.total} 个 GL 资源，dispose 后归 ${directRes.afterDispose.total}`);
    check(directRes.compErr === 0 && directRes.compPx[1] > 180 && directRes.compPx[0] < 50 && directRes.compPx[2] < 80,
      `3D 透视网格 _rt_imageLayerComposite_* 合成源采样（tiny scale=${directRes.compPx.join(",")} err=${directRes.compErr}）`);
    check(directRes.compMdlShadowState === "uninit",
      `无阴影投射的 3D MDL 网格保持惰性未编译阴影 shader（state=${directRes.compMdlShadowState}）`);
    check(directRes.mdlShadowErr === 0 && directRes.mdlShadowStateAfter === "ready" && directRes.mdlLit > 200 && directRes.mdlUmbra < directRes.mdlLit * 0.55,
      `3D MDL 网格真实阴影接收正常（state=${directRes.mdlShadowStateAfter}, umbra=${directRes.mdlUmbra}, lit=${directRes.mdlLit}, err=${directRes.mdlShadowErr}）`);
    check(directRes.p2dErr === 0 && directRes.p2dShadowState === "uninit" && directRes.p2dPx[1] > 180 && directRes.p2dPx[0] < 80,
      `无阴影需求的 2D 骨骼 puppet 不编译阴影 shader 且正常出像素（state=${directRes.p2dShadowState}, px=${directRes.p2dPx.join(",")}, err=${directRes.p2dErr}）`);

    const renderShot = async (id) => {
      const url = `${origin}/renderer/index.html?type=scene&src=${id}&mediaBase=${origin}/media/dev&form=loose&fit=contain&renderDpr=1&sceneFps=60&muted=true&loop=true&autoq=0&bake=0`;
      await session.pageCdp.send("Page.navigate", { url });
      try {
        await session.waitFor("window.__wp && window.__sceneLayers", { timeoutMs: 25000 });
      } catch (e) {
        const st = await session.evaluate("JSON.stringify({ href: location.href, hasWp: !!window.__wp, st: window.__wp?.getState?.() })").catch(() => "?");
        throw new Error(`${e.message} state=${st} logs=${JSON.stringify(pageLogs.slice(-15))}`);
      }
      await new Promise((r) => setTimeout(r, 900));
      const shotB64 = await session.screenshot({ format: "png" });
      return decodePngPixels(Buffer.from(shotB64, "base64"));
    };

    // 5A. directional shadow + castshadow toggle
    const dirOn = await renderShot("shadow-dir-on");
    const dirOff = await renderShot("shadow-dir-off");
    const umbra = dirOn.lum(320, 180);
    const litSame = dirOn.lum(320, 50);
    const unshadowedCenter = dirOff.lum(320, 180);
    check(
      litSame > 140 && umbra < 60 && umbra < litSame * 0.45 && unshadowedCenter > 140,
      `directional 阴影：受影区=${umbra.toFixed(1)}, 同列非阴影区=${litSame.toFixed(1)}, castshadow=false 中心=${unshadowedCenter.toFixed(1)}`,
    );

    // 5B. point shadow (3x2 cube)
    const pt = await renderShot("shadow-point");
    const ptShadow = pt.lum(520, 180);
    const ptLit = pt.lum(120, 180);
    check(
      ptLit > 100 && ptShadow < ptLit * 0.55,
      `pointshadow 3×2 立方体阴影：受影区(520,180)=${ptShadow.toFixed(1)}, 对称亮区(120,180)=${ptLit.toFixed(1)}`,
    );

    // 5G. 公开 API QualityOptions.shadows 挂载即关闭 / 热更切换
    await session.pageCdp.send("Page.navigate", { url: `${origin}/renderer/index.html?type=canvas` });
    await session.waitFor("!!window.__wp", { timeoutMs: 25000 });
    const apiShadowRes = JSON.parse(await session.evaluate(`(async () => {
      const { mount, httpSource } = await import('/renderer/src/api/index.ts');
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:360px;';
      document.body.appendChild(box);
      const inst = await mount(box, {
        source: httpSource('${origin}/media/dev/shadow-dir-on'),
        fit: 'contain',
        renderDpr: 1,
        quality: { shadows: 'off' },
      });
      await new Promise((r) => setTimeout(r, 250));
      const readCenter = () => {
        const gl = inst.canvas.getContext('webgl2');
        const px = new Uint8Array(4);
        gl.readPixels(320, 180, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        return (px[0] + px[1] + px[2]) / 3;
      };
      const offCenter = readCenter();
      const qOff = inst.getQuality().shadows;
      inst.setQuality({ shadows: 'high' });
      await new Promise((r) => setTimeout(r, 250));
      const highCenter = readCenter();
      const qHigh = inst.getQuality().shadows;
      await inst.destroy({ releasePkgCache: true });
      box.remove();
      return JSON.stringify({ qOff, offCenter, qHigh, highCenter });
    })()`, { awaitPromise: true, timeoutMs: 25000 }));
    check(
      apiShadowRes.qOff === "off" && apiShadowRes.offCenter > 140 && apiShadowRes.qHigh === "high" && apiShadowRes.highCenter < 80,
      `QualityOptions.shadows 挂载禁用与热更开启生效（off=${apiShadowRes.qOff}/${apiShadowRes.offCenter.toFixed(1)}, high=${apiShadowRes.qHigh}/${apiShadowRes.highCenter.toFixed(1)}）`,
    );
  } finally {
    for (const fn of cleanups.reverse()) {
      try { await fn(); } catch {}
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
