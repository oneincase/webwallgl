/**
 * core-fixtures —— 可随仓库提交的小型合成场景夹具工厂（M1 确定性 CI 基线）。
 *
 * 不依赖本机 Steam / WE 素材库即可构建标准多图层壁纸：
 *   - 图像背景层 + 多 pass 自定义着色器效果
 *   - 蒙皮 puppet（MDLV0023：3 根骨骼、2 条动画含帧事件、1 个 MDAT 附着点）
 *   - 挂在附着点上的子图层（验证 parse / applyAttachmentBindOrigins / followAttachments）
 *   - 文本层（pointsize + script + scriptproperties + 用户属性绑定）
 *   - 粒子层（emitter / initializer / operator / renderer / controlpoint）
 *   - 用户属性（slider / bool / color / textinput）+ 相机缩放/视差参数
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { imp } from "./verify-kit.mjs";

const enc = new TextEncoder();

/** 生成合法的 RGBA PNG 字节（零外部图像库依赖） */
export function makeRgbaPng(width = 64, height = 64, pixelFn = null) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0; // filter type 0
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 4;
      const rgba = pixelFn
        ? pixelFn(x, y, width, height)
        : [
            Math.round((x / Math.max(1, width - 1)) * 220 + 20),
            Math.round((y / Math.max(1, height - 1)) * 200 + 30),
            160,
            255,
          ];
      raw[p] = rgba[0] & 255;
      raw[p + 1] = rgba[1] & 255;
      raw[p + 2] = rgba[2] & 255;
      raw[p + 3] = (rgba[3] ?? 255) & 255;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0, 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", zlib.deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

const matT = (x, y) => Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1);

function trsTrack(frames, fn) {
  const out = new Float32Array(frames * 9);
  for (let i = 0; i < frames; i++) out.set(fn(i), i * 9);
  return out;
}

/** 生成一套确定性合成场景源文件清单 */
export async function buildCoreSyntheticFiles({
  title = "core-synthetic-scene",
  width = 1280,
  height = 720,
  textScript = "'use strict'; export function update(value) { return 'T:' + Math.floor(engine.runtime); }",
  objectScript = "'use strict'; export function update(value) { return value.add(vec3(0, 0, 0)); }",
  includeEffect = true,
  includePuppet = true,
  includeParticle = true,
  includeText = true,
} = {}) {
  const { encodeTexImage } = await imp("renderer/vendor/we-scene/pkg/tex-write.js");
  const { encodeMDL } = await imp("renderer/vendor/we-scene/pkg/mdl-write.js");

  const bgPng = makeRgbaPng(128, 72, (x, y, w, h) => [
    Math.round((x / w) * 180 + 30),
    Math.round((y / h) * 160 + 40),
    Math.round((((x + y) / (w + h)) * 180 + 60)),
    255,
  ]);
  const spritePng = makeRgbaPng(64, 64, (x, y, w, h) => {
    const dx = x - w / 2;
    const dy = y - h / 2;
    const inside = dx * dx + dy * dy <= (w * 0.42) ** 2;
    return inside ? [245, 200, 90, 255] : [0, 0, 0, 0];
  });
  const bgTex = encodeTexImage({ bytes: bgPng, width: 128, height: 72 });
  const spriteTex = encodeTexImage({ bytes: spritePng, width: 64, height: 64 });

  const mdlBytes = encodeMDL({
    meshes: [
      {
        material: "materials/synthetic/puppet.json",
        positions: Float32Array.of(-64, -64, 0, 64, -64, 0, 64, 64, 0, -64, 64, 0),
        uvs: Float32Array.of(0, 1, 1, 1, 1, 0, 0, 0),
        boneIdx: [0, 0, 0, 0, 1, 0, 0, 0, 2, 1, 0, 0, 1, 0, 0, 0],
        weights: Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 0.5, 0.5, 0, 0, 1, 0, 0, 0),
        indices: [0, 1, 2, 0, 2, 3],
        parts: [
          { id: 1, offset: 0, start: 0, size: 3 },
          { id: 2, offset: 100, start: 3, size: 3 },
        ],
      },
    ],
    bones: [
      { name: "root", parent: -1, matrix: matT(0, 0) },
      { name: "torso", parent: 0, matrix: matT(0, 24) },
      { name: "head", parent: 1, matrix: matT(0, 24) },
    ],
    animations: [
      {
        id: 101,
        name: "sway",
        mode: "loop",
        fps: 24,
        frameCount: 4,
        events: [{ frame: 2, name: "beat" }],
        tracks: [
          trsTrack(5, () => [0, 0, 0, 0, 0, 0, 1, 1, 1]),
          trsTrack(5, (i) => [0, 24, 0, 0, 0, i * 0.08, 1, 1, 1]),
          trsTrack(5, (i) => [0, 24, 0, 0, 0, -i * 0.05, 1, 1, 1]),
        ],
      },
    ],
    attachments: [{ name: "crest", bone: 2, matrix: matT(12, 16) }],
  });

  const objects = [
    {
      id: 1,
      name: "backdrop",
      image: "models/synthetic/bg.json",
      origin: `${width / 2} ${height / 2} 0`,
      scale: "1.0 1.0 1.0",
      angles: "0 0 0",
      size: `${width} ${height}`,
      visible: true,
      parallaxDepth: "0.2 0.2",
      effects: includeEffect
        ? [
            {
              file: "effects/synthetic_tint/effect.json",
              visible: true,
              passes: [
                {
                  constantshadervalues: {
                    g_TintStrength: { user: "tintstrength", value: 0.35 },
                  },
                },
              ],
            },
          ]
        : [],
    },
  ];

  if (includePuppet) {
    objects.push(
      {
        id: 2,
        name: "hero-puppet",
        image: "models/synthetic/puppet.json",
        origin: `${width / 2} ${height / 2} 0`,
        scale: "1 1 1",
        angles: "0 0 0",
        size: "128 128",
        visible: true,
        animationlayers: [{ animation: 101, blend: 1, rate: 1, visible: true }],
        originanimation: undefined,
      },
      {
        id: 3,
        name: "crest-badge",
        parent: 2,
        attachment: "crest",
        image: "models/synthetic/badge.json",
        origin: { user: "badgeoffset", value: "12.000 16.000 0.000", script: objectScript },
        scale: "1 1 1",
        angles: "0 0 0",
        size: "64 64",
        visible: true,
      },
    );
  }

  if (includeText) {
    objects.push({
      id: 4,
      name: "status-label",
      text: {
        value: "CORE",
        script: textScript,
        scriptproperties: {
          prefix: "T:",
        },
      },
      font: "system-ui",
      pointsize: 32,
      color: { user: "schemecolor", value: "0.95 0.9 0.75" },
      origin: `${width / 2} ${Math.round(height * 0.85)} 0`,
      scale: "1 1 1",
      angles: "0 0 0",
      size: "360 80",
      visible: { user: "showlabel", value: true },
      alignment: "center",
    });
  }

  if (includeParticle) {
    objects.push({
      id: 5,
      name: "motes",
      particle: "particles/synthetic/motes.json",
      origin: `${width / 2} ${height / 2} 0`,
      scale: "1 1 1",
      angles: "0 0 0",
      visible: { user: "showparticles", value: true },
      instanceoverride: {
        rate: 1,
        count: 1,
        colorn: { user: "schemecolor", value: "1 0.85 0.4" },
      },
    });
  }

  const scene = {
    camera: { center: "0 0 -1", eye: "0 0 0", up: "0 1 0" },
    general: {
      ambientcolor: "0.3 0.3 0.3",
      bloom: false,
      camerafade: false,
      cameraparallax: true,
      cameraparallaxamount: 0.4,
      camerashake: false,
      clearcolor: "0.05 0.08 0.14",
      orthogonalprojection: { width, height },
      skylightcolor: "0.3 0.3 0.3",
    },
    objects,
  };

  const project = {
    title,
    type: "scene",
    file: "scene.json",
    general: {
      properties: {
        schemecolor: { type: "color", value: "0.95 0.9 0.75", text: "Scheme Color" },
        tintstrength: { type: "slider", value: 0.6, min: 0, max: 1, editable: true, text: "Tint" },
        badgeoffset: { type: "textinput", value: "12.000 16.000 0.000", text: "Badge Offset" },
        showlabel: { type: "bool", value: true, text: "Show Label" },
        showparticles: { type: "bool", value: true, text: "Show Particles" },
      },
    },
  };

  const files = [
    { name: "scene.json", data: enc.encode(JSON.stringify(scene, null, 2)) },
    { name: "models/synthetic/bg.json", data: enc.encode(JSON.stringify({ material: "materials/synthetic/bg.json", width, height })) },
    { name: "materials/synthetic/bg.json", data: enc.encode(JSON.stringify({ passes: [{ shader: "genericimage2", textures: ["synthetic/bg"], blending: "normal" }] })) },
    { name: "materials/synthetic/bg.tex", data: bgTex },
    { name: "models/synthetic/puppet.json", data: enc.encode(JSON.stringify({ material: "materials/synthetic/puppet.json", puppet: "models/synthetic/puppet.mdl", width: 128, height: 128 })) },
    { name: "materials/synthetic/puppet.json", data: enc.encode(JSON.stringify({ passes: [{ shader: "genericimage2", textures: ["synthetic/sprite"], blending: "translucent" }] })) },
    { name: "models/synthetic/puppet.mdl", data: mdlBytes },
    { name: "models/synthetic/badge.json", data: enc.encode(JSON.stringify({ material: "materials/synthetic/badge.json", width: 64, height: 64 })) },
    { name: "materials/synthetic/badge.json", data: enc.encode(JSON.stringify({ passes: [{ shader: "genericimage2", textures: ["synthetic/sprite"], blending: "translucent" }] })) },
    { name: "materials/synthetic/sprite.tex", data: spriteTex },
    {
      name: "effects/synthetic_tint/effect.json",
      data: enc.encode(
        JSON.stringify({
          name: "Synthetic Tint",
          passes: [{ material: "materials/effects/synthetic_tint.json" }],
        }),
      ),
    },
    {
      name: "materials/effects/synthetic_tint.json",
      data: enc.encode(
        JSON.stringify({
          passes: [{ shader: "effects/synthetic_tint", blending: "normal", depthtest: "disabled", depthwrite: "disabled" }],
        }),
      ),
    },
    {
      name: "shaders/effects/synthetic_tint.vert",
      data: enc.encode(
        `uniform mat4 g_ModelViewProjectionMatrix;\nattribute vec3 a_Position;\nattribute vec2 a_TexCoord;\nvarying vec2 v_TexCoord;\nvoid main() {\n  gl_Position = mul(vec4(a_Position, 1.0), g_ModelViewProjectionMatrix);\n  v_TexCoord = a_TexCoord;\n}\n`,
      ),
    },
    {
      name: "shaders/effects/synthetic_tint.frag",
      data: enc.encode(
        `uniform sampler2D g_Texture0;\nuniform float g_TintStrength;\nvarying vec2 v_TexCoord;\nvoid main() {\n  vec4 c = texSample2D(g_Texture0, v_TexCoord);\n  gl_FragColor = vec4(mix(c.rgb, c.rgb * vec3(1.1, 0.98, 0.85), clamp(g_TintStrength, 0.0, 1.0)), c.a);\n}\n`,
      ),
    },
    {
      name: "particles/synthetic/motes.json",
      data: enc.encode(
        JSON.stringify({
          material: "materials/synthetic/particle.json",
          maxcount: 32,
          starttime: 0.5,
          emitter: [{ name: "sphererandom", rate: 6, directions: "1 1 0", distancemin: 0, distancemax: 120 }],
          initializer: [
            { name: "lifetimerandom", min: 2, max: 4 },
            { name: "sizerandom", min: 14, max: 28 },
            { name: "alpharandom", min: 0.4, max: 0.9 },
          ],
          operator: [
            { name: "movement", drag: 0.1, gravity: "0 -8 0" },
            { name: "alphafade", fadeintime: 0.2, fadeouttime: 0.8 },
          ],
          renderer: [{ name: "sprite" }],
          controlpoint: [{ id: 0, flags: 0, offset: "0 0 0" }],
        }),
      ),
    },
    {
      name: "materials/synthetic/particle.json",
      data: enc.encode(JSON.stringify({ passes: [{ shader: "genericparticle", textures: ["synthetic/sprite"], blending: "additive" }] })),
    },
  ];

  return { files, project, scene, mdlBytes };
}

/** 打包为 PKGV0012 scene.pkg + project.json */
export async function buildCoreSyntheticPackage(opts = {}) {
  const { writePkg } = await imp("renderer/vendor/we-scene/pkg/container.js");
  const built = await buildCoreSyntheticFiles(opts);
  const pkg = writePkg(built.files);
  return { ...built, pkg };
}

/** 把合成夹具落盘为可直接用 httpSource 挂载的壁纸目录 */
export async function writeCoreSyntheticDir(dir, { packed = true, loose = false, ...opts } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const built = await buildCoreSyntheticPackage(opts);
  fs.writeFileSync(path.join(dir, "project.json"), JSON.stringify(built.project, null, 2));
  if (packed) fs.writeFileSync(path.join(dir, "scene.pkg"), built.pkg);
  if (loose) {
    for (const f of built.files) {
      const p = path.join(dir, f.name);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, f.data);
    }
  }
  return built;
}

/**
 * 供 verify-editor 在无 WE_LIBRARY (--core) 环境下替代语料夹具跑通纯逻辑与变异红测。
 * 返回结构与 verify-editor-model.mjs 的 modelTruth() 完全同形：{ scene, objects, puppets, read }。
 */
export async function buildSyntheticModelTruthSet() {
  const { encodeMDL } = await imp("renderer/vendor/we-scene/pkg/mdl-write.js");
  const { parseMDL } = await imp("renderer/vendor/we-scene/render/mdl-parse.js");
  const { attachmentBind } = await imp("renderer/vendor/we-scene/render/mdl.js");

  // 1) 4 骨 3 片段（loop/mirror/single + frameCount=6 + 事件）带附着点的 puppet
  const puppetBytes = encodeMDL({
    meshes: [
      {
        material: "materials/synth/body.json",
        positions: Float32Array.of(-40, -40, 0, 40, -40, 0, 40, 40, 0, -40, 40, 0),
        uvs: Float32Array.of(0, 1, 1, 1, 1, 0, 0, 0),
        boneIdx: [0, 0, 0, 0, 1, 0, 0, 0, 2, 1, 0, 0, 3, 2, 0, 0],
        weights: Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 0.5, 0.5, 0, 0, 0.7, 0.3, 0, 0),
        indices: [0, 1, 2, 0, 2, 3],
      },
      {
        material: "materials/synth/acc.json",
        positions: Float32Array.of(-10, -10, 0, 10, -10, 0, 10, 10, 0),
        uvs: Float32Array.of(0, 1, 1, 1, 1, 0),
        boneIdx: [3, 0, 0, 0, 3, 0, 0, 0, 3, 0, 0, 0],
        weights: Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0),
        indices: [0, 1, 2],
      },
    ],
    bones: [
      { name: "root", parent: -1, matrix: matT(0, 0) },
      { name: "spine", parent: 0, matrix: matT(0, 20) },
      { name: "neck", parent: 1, matrix: matT(0, 16) },
      { name: "head", parent: 2, matrix: matT(0, 18) },
    ],
    animations: [
      {
        id: 201,
        name: "breathe",
        mode: "loop",
        fps: 24,
        frameCount: 6,
        events: [{ frame: 3, name: "exhale" }],
        // loop 首末帧相等，覆盖 closed-loop 判据
        tracks: [
          trsTrack(7, (i) => [0, i === 0 || i === 6 ? 0 : Math.sin((i / 6) * Math.PI) * 2, 0, 0, 0, 0, 1, 1, 1]),
          trsTrack(7, (i) => [0, 20, 0, 0, 0, i === 0 || i === 6 ? 0 : 0.1 * Math.sin((i / 6) * Math.PI), 1, 1, 1]),
          trsTrack(7, (i) => [0, 16, 0, 0, 0, 0, 1, 1, 1]),
          trsTrack(7, (i) => [0, 18, 0, 0, 0, i === 0 || i === 6 ? 0 : -0.08 * Math.sin((i / 6) * Math.PI), 1, 1, 1]),
        ],
      },
      {
        id: 202,
        name: "nod",
        mode: "mirror",
        fps: 30,
        frameCount: 5,
        tracks: [0, 1, 2, 3].map((b) =>
          trsTrack(6, (i) => [0, b === 0 ? 0 : b === 1 ? 20 : b === 2 ? 16 : 18, 0, 0, 0, b === 3 ? i * 0.05 : 0, 1, 1, 1]),
        ),
      },
      {
        id: 203,
        name: "pose",
        mode: "single",
        fps: 24,
        frameCount: 4,
        tracks: [0, 1, 2, 3].map((b) =>
          trsTrack(5, () => [0, b === 0 ? 0 : b === 1 ? 20 : b === 2 ? 16 : 18, 0, 0, 0, 0, 1, 1, 1]),
        ),
      },
    ],
    attachments: [{ name: "crown", bone: 3, matrix: matT(0, 12) }],
  });

  // 2) 无动画静态 3D mesh（触发无 MDLA 拒绝加/清片段测试）
  const staticMeshBytes = encodeMDL({
    meshes: [
      {
        material: "materials/synth/box.json",
        positions: Float32Array.of(0, 0, 0, 10, 0, 0, 0, 10, 0),
        uvs: Float32Array.of(0, 0, 1, 0, 0, 1),
        indices: [0, 1, 2],
      },
    ],
  });

  const puppetModelJson = { material: "materials/synth/body.json", puppet: "models/synth/puppet.mdl", autosize: true };
  const fileMap = new Map([
    ["models/synth/puppet.json", enc.encode(JSON.stringify(puppetModelJson))],
    ["models/synth/puppet.mdl", puppetBytes],
    ["models/synth/box.mdl", staticMeshBytes],
    ["materials/synth/body.json", enc.encode(JSON.stringify({ passes: [{ shader: "genericimage2", textures: ["synth/body"] }] }))],
    ["materials/synth/acc.json", enc.encode(JSON.stringify({ passes: [{ shader: "genericimage2", textures: ["synth/acc"] }] }))],
    ["materials/synth/box.json", enc.encode(JSON.stringify({ passes: [{ shader: "genericimage2", textures: ["synth/box"] }] }))],
  ]);

  const scene = {
    general: { orthogonalprojection: { width: 1280, height: 720 } },
    objects: [
      {
        id: 10,
        name: "synth-puppet",
        image: "models/synth/puppet.json",
        origin: "640 360 0",
        scale: "1 1 1",
        angles: "0 0 0",
        size: "80 80",
        animationlayers: [
          { animation: 201, name: "breathe", blend: 1, rate: 1, visible: true, additive: false },
          { animation: 202, name: "nod", blend: 0.5, rate: 1, visible: true, additive: false },
        ],
      },
      {
        id: 11,
        name: "synth-crown",
        parent: 10,
        attachment: "crown",
        origin: "0 4 0",
        scale: "1 1 1",
        angles: "0 0 0",
        size: "24 24",
      },
      {
        id: 12,
        name: "synth-static-mesh",
        model: "models/synth/box.mdl",
        origin: "200 200 0",
        scale: "1 1 1",
        angles: "0 0 0",
      },
    ],
  };

  const read = (name) => fileMap.get(name) ?? null;
  const infoOf = (form, mdlPath, modelJsonPath) => {
    const m = parseMDL(read(mdlPath));
    const meshes = m.meshes && m.meshes.length ? m.meshes : [m];
    return {
      form,
      mdlPath,
      modelJsonPath,
      version: m.magic,
      vertexCount: m.vertexCount,
      bones: m.bones.map((b) => ({ name: b.name, parent: b.parent })),
      animations: m.animations.map((a) => ({
        id: a.id,
        name: a.name,
        mode: a.mode,
        fps: a.fps,
        frameCount: a.frameCount,
        duration: a.fps > 0 ? a.frameCount / a.fps : 0,
        events: a.events.map((e) => ({ frame: e.frame, name: e.name })),
      })),
      attachments: (m.attachments || []).map((at) => {
        const bm = attachmentBind(m, at.name);
        return { name: at.name, bone: at.bone, bindOrigin: bm ? [bm[12], bm[13], bm[14]] : [0, 0, 0] };
      }),
      meshes: meshes.map((me) => ({ materialPath: me.materialPath ?? null, vertexCount: me.vertexCount })),
    };
  };

  return {
    scene,
    puppets: new Map([["models/synth/puppet.json", "models/synth/puppet.mdl"]]),
    read,
    objects: [
      { id: 10, name: "synth-puppet", info: infoOf("puppet", "models/synth/puppet.mdl", "models/synth/puppet.json") },
      { id: 12, name: "synth-static-mesh", info: infoOf("mesh", "models/synth/box.mdl", null) },
    ],
  };
}

