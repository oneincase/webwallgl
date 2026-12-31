// A branch rig in scene coordinates, projected into each part's local image space.
// Keep drawing order, texture ownership, visibility and layer IDs intact.
import { readLayer, silhouette } from "./agent-rig.mjs";
import { encodeMDL } from "../renderer/vendor/we-scene/pkg/mdl-write.js";
import { parseMDL } from "../renderer/vendor/we-scene/render/mdl-parse.js";
import { computeSkinMatrices, skinnedMeshes } from "../renderer/vendor/we-scene/render/mdl-skin.js";

const fps = 24;
const round = (x) => Math.round(x * 1e5) / 1e5;
const smooth = (x) => {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
};
const roles = ["body", "head", "farEar", "nearEar", "openEyes", "closedEyes"];
const hints = [
  /躯干|身体|胸腹|\b(?:torso|body|chest)\b/i,
  /头部|猫头|头与|脸部|^头$|\b(?:head|face)\b/i,
  /远耳|左耳|\b(?:far|left)[ _-]*ear\b/i,
  /近耳|右耳|\b(?:near|right)[ _-]*ear\b/i,
  /睁眼|\bopen[ _-]*eyes?\b/i,
  /闭眼|\bclosed[ _-]*eyes?\b/i,
];
export function suggestCharacter(objects) {
  const picks = {},
    candidates = {};
  for (const [i, role] of roles.entries()) {
    const ids = objects
      .filter(
        (o) =>
          o.image &&
          !o.animationlayers?.length &&
          !o.locktransforms?.value &&
          o.locktransforms !== true &&
          Number.isSafeInteger(o.id) &&
          hints[i].test(String(o.name ?? "").replaceAll("_", " ")),
      )
      .map((o) => o.id);
    candidates[role] = ids;
    if (ids.length === 1) picks[role] = ids[0];
  }
  if (picks.openEyes === undefined || picks.closedEyes === undefined) {
    delete picks.openEyes;
    delete picks.closedEyes;
  }
  const ok =
    picks.body !== undefined &&
    picks.head !== undefined &&
    new Set(Object.values(picks)).size === Object.keys(picks).length;
  return { method: "layerNames", candidates, proposal: ok ? { op: "rigCharacter", parts: picks } : null };
}

function collect(source, scene, parts, protectedPaths, check) {
  const out = {};
  for (const role of [...roles, ...Object.keys(parts).filter((k) => !roles.includes(k))]) {
    if (!Object.hasOwn(parts, role)) continue;
    const id = parts[role],
      matches = scene.objects.filter((o) => String(o.id) === String(id)),
      layer = matches[0];
    check(matches.length === 1 && typeof layer.image === "string", "INVALID_LAYER", "找不到唯一角色图层", { id });
    check(
      !protectedPaths.has("layers[" + id + "]") &&
        ![true, 1, "1", "true"].includes(layer.locktransforms?.value ?? layer.locktransforms),
      "PROTECTED_TARGET",
      "无法修改锁定或受保护的部件",
      { id },
    );
    const xyz = (v, fallback) =>
      String(v ?? fallback)
        .trim()
        .split(/\s+/)
        .map(Number);
    const origin = xyz(layer.origin, ""),
      scale = xyz(layer.scale, "1 1 1"),
      angles = xyz(layer.angles, "0 0 0");
    check(
      origin.length === 3 &&
        origin.every((v) => Number.isFinite(v) && Math.abs(v) <= 65536) &&
        scale.length === 3 &&
        scale.every((v) => v === 1) &&
        angles.length === 3 &&
        angles.every((v) => v === 0) &&
        !layer.animationlayers?.length &&
        layer.parent == null &&
        (!layer.anchor || layer.anchor === "none") &&
        (layer.alpha === undefined || layer.alpha === 1) &&
        layer.visible !== false &&
        layer.visible !== 0,
      "UNSUPPORTED_PART",
      "部件需为未旋转、未缩放且无父级、无既有动画或透明度控制的静态图层",
      { id },
    );
    const { model, img, material } = readLayer(source, layer, check);
    check(
      img.data.some((v, i) => i % 4 === 3 && v >= 8),
      "EMPTY_SELECTION",
      "部件完全透明",
      { id },
    );
    if (roles.includes(role) && !role.endsWith("Eyes")) silhouette(img, check);
    const [x, y, z] = origin;
    out[role] = { role, id, layer, model, material, x, y, z, w: model.width, h: model.height };
  }
  const ref = out.body;
  check(
    Object.values(out).every(
      (p) =>
        p.z === ref.z &&
        JSON.stringify(p.layer.parallaxDepth ?? null) === JSON.stringify(ref.layer.parallaxDepth ?? null),
    ),
    "DEPTH_CONFLICT",
    "角色部件必须在同一视差平面",
  );
  return out;
}

function skeleton(parts, follow) {
  const { body: b, head: h } = parts;
  const joints = [
    { name: "root", parent: -1, at: [b.x, b.y - b.h * 0.48] },
    { name: "chest", parent: 0, at: [b.x + (h.x - b.x) * 0.6, b.y] },
    { name: "head", parent: 1, at: [h.x + (b.x - h.x) * 0.12, h.y - h.h * 0.29] },
  ];
  for (const role of ["farEar", "nearEar"]) {
    const p = parts[role];
    if (p) joints.push({ name: role, parent: 2, at: [p.x, p.y - p.h * 0.32] });
  }
  // Every mesh uses the same scene-space hierarchy. Convert each pivot to
  // local coordinates only when encoding that mesh. No second scene parent.
  const nodes = new Map([
    [b.id, 1],
    [h.id, 2],
  ]);
  for (const {
    layerId,
    parentId,
    anchor: [u, v],
    swing = 0,
    lag = 0,
    pin,
  } of follow) {
    const part = parts["part" + layerId];
    const parent = nodes.get(parentId);
    part.joint = joints.length;
    part.pin = pin;
    nodes.set(layerId, part.joint);
    joints.push({
      name: part.role,
      parent,
      at: [part.x + (u - 0.5) * part.w, part.y + (0.5 - v) * part.h],
      swing,
      lag,
    });
  }
  return joints;
}

function buildModel(part, parts, joints, mat, op) {
  const { role, w, h } = part;
  const bones = joints.map(({ name, parent, at: [x, y] }) => {
    const [px, py] = parent < 0 ? [part.x, part.y] : joints[parent].at;
    return { name, parent, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x - px, y - py, 0, 1] };
  });
  const mesh = { material: mat, positions: [], uvs: [], weights: [], boneIdx: [], indices: [] };
  const body = role === "body",
    ear = role.endsWith("Ear");
  const cols = body ? 22 : part.pin ? 12 : ear ? 6 : 1,
    rows = body ? 14 : part.pin ? 12 : ear ? 8 : 1;
  for (let row = 0; row <= rows; row++)
    for (let col = 0; col <= cols; col++) {
      const u = col / cols,
        v = row / rows;
      mesh.positions.push((u - 0.5) * w, (v - 0.5) * h, 0);
      mesh.uvs.push(u, 1 - v);
      let a = part.joint ?? 2,
        b = a,
        f = 0;
      if (body) {
        a = 0;
        b = 1;
        const towardHead = parts.head.x < parts.body.x ? 1 - u : u;
        f = smooth((v - 0.14) / 0.62) * (0.38 + 0.62 * smooth(towardHead * 1.65));
      } else if (part.pin) {
        // Root edge follows only the parent. Blend to the part's joint at the tip.
        a = joints[part.joint].parent;
        const distance = { top: 1 - v, bottom: v, left: u, right: 1 - u }[part.pin];
        f = smooth((distance - 0.1) / 0.8);
      } else if (ear) {
        b = joints.findIndex((j) => j.name === role);
        f = smooth((v - 0.12) / 0.42);
      }
      mesh.weights.push(1 - f, f, 0, 0);
      mesh.boneIdx.push(a, b, 0, 0);
      if (row && col) {
        const e = row * (cols + 1) + col,
          a = e - cols - 2;
        mesh.indices.push(a, a + 1, e, a, e, e - 1);
      }
    }
  const lift = parts.body.h * (op.lift ?? 0.018),
    sign = parts.head.x < parts.body.x ? -1 : 1;
  const radians = Math.PI / 180;
  const clips = [
    { name: "Breath", frames: Math.round((op.seconds ?? 4.5) * fps) },
    { name: "Doze", frames: 168 },
    { name: "Pat", frames: Math.round((op.patSeconds ?? 1.5) * fps) },
  ];
  const animations = clips.map(({ name, frames }, k) => ({
    id: k + 1,
    name,
    mode: k === 2 ? "single" : "loop",
    fps,
    frameCount: frames,
    tracks: bones.map(({ name: bone, matrix: m }, index) => {
      const values = [];
      for (let i = 0; i <= frames; i++) {
        const t = i / frames,
          phase = 2 * Math.PI * t;
        let dx = 0,
          dy = 0,
          z = 0;
        if (k === 0) {
          const inhale = (1 - Math.cos(phase)) * 0.5;
          if (bone === "chest") {
            dy = lift * inhale;
            dx = sign * 0.09 * dy;
          }
          if (bone === "head") z = sign * 0.46 * radians * Math.sin(phase);
        } else if (k === 1) {
          if (bone === "head") z = sign * radians * (1.95 * Math.sin(phase) + 0.38 * Math.sin(phase * 2));
          const joint = joints[index];
          if (joint.swing) {
            // Phase-shifted periodic rotation about the user-selected pin.
            const lag = joint.lag * 2 * Math.PI;
            z = (joint.swing * radians * (Math.sin(phase - lag) + Math.sin(lag))) / (1 + Math.abs(Math.sin(lag)));
          }
          const offset = bone === "farEar" ? 0.67 : 0.61;
          if (bone.endsWith("Ear"))
            z =
              sign *
              9 *
              radians *
              Math.sin((2 * Math.PI * (t - offset)) / 0.105) *
              Math.sin(Math.PI * Math.max(0, Math.min(1, (t - offset) / 0.105))) ** 2;
        } else {
          const pulse = smooth(t / 0.28) * (1 - smooth((t - 0.38) / 0.62));
          if (bone === "chest") dy = parts.body.h * 0.018 * pulse;
          if (bone === "head") {
            dy = parts.head.h * 0.043 * pulse;
            dx = sign * parts.head.w * 0.012 * pulse;
            z = sign * (op.tilt ?? 8) * radians * pulse;
          }
          if (bone.endsWith("Ear")) {
            const lag = bone === "farEar" ? 0.08 : 0.015;
            z =
              (bone === "farEar" ? 1 : -1) *
              radians *
              14 *
              smooth((t - lag) / 0.14) *
              (1 - smooth((t - lag - 0.17) / 0.45));
          }
        }
        // Two additive clips share a budget of one. Compensate their half weights
        // in the curves so starting Pat never halves the currently visible idle pose.
        if (k !== 0) {
          dx *= 2;
          dy *= 2;
          z *= 2;
        }
        if (i === 0 || i === frames) dx = dy = z = 0;
        values.push(m[12] + dx, m[13] + dy, 0, 0, 0, z, 1, 1, 1);
      }
      return values;
    }),
  }));
  return encodeMDL({ bones, meshes: [mesh], animations });
}

// Exercise the encoded tracks, including the single-shot action at four idle phases.
function validateModel(bytes, body, check) {
  const mdl = parseMDL(bytes),
    { indices, positions, weights, boneIdx, animations } = mdl;
  const area = (p, a, b, c) => (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[c] - p[a]) * (p[b + 1] - p[a + 1]);
  let minRatio = Infinity,
    maxTravel = 0,
    rootError = 0,
    samples = 0,
    resetError = 0;
  check(
    animations.length === 3 && indices.every((i) => i < mdl.vertexCount) && boneIdx.every((i) => i < mdl.bones.length),
    "INVALID_RIG",
    "骨骼或顶点索引无效",
  );
  for (let i = 0; i < weights.length; i += 4) {
    const ws = weights.slice(i, i + 4);
    check(ws.every((v) => v >= 0) && Math.abs(ws.reduce((a, b) => a + b, 0) - 1) < 1e-5, "INVALID_RIG", "权重未归一化");
  }
  function pose(frames) {
    const layers = frames.map((frame, i) => ({
      animation: i + 1,
      additive: i !== 0,
      blend: i === 0 ? 1 : 0.5,
      clock: { frame, anchor: -1 },
    }));
    const p = skinnedMeshes(mdl, computeSkinMatrices(mdl, 0, layers), false)[0].pos;
    samples++;
    for (let j = 0; j < p.length; j += 3) {
      const d = Math.hypot(p[j] - positions[j], p[j + 1] - positions[j + 1]);
      maxTravel = Math.max(d, maxTravel);
      if (body && weights[(4 * j) / 3] === 1) rootError = Math.max(rootError, d);
    }
    for (let j = 0; j < indices.length; j += 3) {
      const a = indices[j] * 3,
        b = indices[j + 1] * 3,
        c = indices[j + 2] * 3;
      minRatio = Math.min(minRatio, area(p, a, b, c) / area(positions, a, b, c));
    }
    return p;
  }
  function compare(a, b) {
    for (let j = 0; j < a.length; j++) resetError = Math.max(resetError, Math.abs(a[j] - b[j]));
  }
  const [breath, doze, pat] = animations.map((a) => a.frameCount);
  for (let i = 0; i <= Math.max(breath, doze); i++) pose([i % breath, i % doze]);
  for (const t of [0, 0.25, 0.5, 0.75]) {
    const a = breath * t,
      b = doze * t;
    compare(pose([a, b]), pose([a, b, 0]));
    compare(pose([a, b]), pose([a, b, pat]));
    for (let i = 1; i < pat; i++) pose([(i + a) % breath, (i + b) % doze, i]);
  }
  check(
    minRatio > 0.08 && rootError < 0.001 && resetError < 0.001 && maxTravel > 0.01,
    "UNSAFE_RIG",
    "混合动作发生翻面、根部漂移或复位误差",
    { body, minRatio, rootError, resetError, maxTravel },
  );
  return {
    vertices: mdl.vertexCount,
    triangles: indices.length / 3,
    minRatio: round(minRatio),
    maxTravel: round(maxTravel),
    samples,
    rootError: round(rootError),
    resetError: round(resetError),
  };
}

// Only validated numeric IDs enter script text. Never interpolate layer names or input code.
export function reactionScript(id, role, duration = 1.5) {
  const enabled = "wwlpat" + id,
    key = "shared.wwlPatStart" + id;
  const eyes = role === "closedEyes" || role === "openEyes";
  return `let enabled=true,blink=true,seen=-10,active=false;
 export function applyUserProperties(d){
  if(d.${enabled}!==undefined)enabled=!!d.${enabled};
  if(!enabled)${key}=-10;
  ${eyes ? "if(d.wwlblink" + id + "!==undefined)blink=!!d.wwlblink" + id + ";" : ""}
 }
 ${
   role === "head"
     ? `export function cursorClick(event){
   if(!enabled)return;
   const t=engine.runtime;
   if(${key}!==undefined&&t-${key}<${duration})return;
   ${key}=t;
 }`
     : ""
 }
 export function update(){
   const start=${key};
   const next=enabled&&start!==undefined&&engine.runtime-start>=0&&engine.runtime-start<${duration};
   if(next&&seen!==start){
     const track=thisLayer.getAnimationLayer("Pat");
     track.visible=true;track.play();seen=start;active=true;
   }else if(active&&!next){
     const track=thisLayer.getAnimationLayer("Pat");
     track.visible=false;track.stop();active=false;
   }
   ${eyes ? `const t=engine.runtime%5.2;const shut=blink&&((t>3.02&&t<3.16)||(t>3.32&&t<3.42));return shut?${role === "closedEyes" ? "1:0" : "0:1"};` : "return 1;"}
 }`;
}

export function rigCharacter(source, scene, project, op, protectedPaths, check) {
  const { parts: baseParts, follow = [], seconds = 4.5, patSeconds = 1.5, lift = 0.018, tilt = 8 } = op;
  const parts = { ...baseParts };
  check(
    Array.isArray(follow) &&
      follow.length <= 14 &&
      baseParts &&
      typeof baseParts === "object" &&
      !Array.isArray(baseParts),
    "INVALID_CHARACTER",
    "部件列表无效",
  );
  const parents = new Set([baseParts.body, baseParts.head]);
  for (const p of follow) {
    check(
      p &&
        Object.keys(p).every((k) => ["layerId", "parentId", "anchor", "swing", "lag", "pin"].includes(k)) &&
        Number.isSafeInteger(p.layerId) &&
        p.layerId >= 0 &&
        (p.pin === undefined || ["top", "bottom", "left", "right"].includes(p.pin)) &&
        Number.isSafeInteger(p.parentId) &&
        parents.has(p.parentId) &&
        !parents.has(p.layerId) &&
        Array.isArray(p.anchor) &&
        p.anchor.length === 2 &&
        p.anchor.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) &&
        (p.swing === undefined || (Number.isFinite(p.swing) && Math.abs(p.swing) <= 15)) &&
        (p.lag === undefined || (Number.isFinite(p.lag) && p.lag >= 0 && p.lag <= 1)),
      "INVALID_CHARACTER",
      "挂接需按父级优先排列，锚点为图层 UV，摆幅 ±15 度以内，延迟 0 到 1 周期",
    );
    check(!Object.hasOwn(parts, "part" + p.layerId), "DUPLICATE_TARGET", "部件重复");
    if (!p.pin) parents.add(p.layerId);
    parts["part" + p.layerId] = p.layerId;
  }
  check(
    Object.keys(op).every((k) => ["op", "parts", "follow", "seconds", "patSeconds", "lift", "tilt"].includes(k)) &&
      Object.keys(baseParts).every((k) => roles.includes(k)) &&
      Object.hasOwn(parts, "body") &&
      Object.hasOwn(parts, "head") &&
      Object.hasOwn(parts, "openEyes") === Object.hasOwn(parts, "closedEyes") &&
      Object.values(parts).every((n) => Number.isSafeInteger(n) && n >= 0) &&
      new Set(Object.values(parts)).size === Object.keys(parts).length &&
      Number.isFinite(seconds) &&
      seconds >= 2 &&
      seconds <= 10 &&
      Number.isFinite(patSeconds) &&
      patSeconds >= 0.75 &&
      patSeconds <= 3 &&
      Number.isFinite(lift) &&
      lift >= 0.005 &&
      lift <= 0.04 &&
      Number.isFinite(tilt) &&
      tilt >= 2 &&
      tilt <= 14,
    "INVALID_CHARACTER",
    "需指定独立的躯干和头部，可选双耳及配对眼部，呼吸 2 到 10 秒，起伏 0.005 到 0.04，抬头 2 到 14 度",
  );
  const targets = collect(source, scene, parts, protectedPaths, check),
    joints = skeleton(targets, follow);
  const id = parts.head,
    props = ((project.general ??= {}).properties ??= {}),
    properties = [];
  let order = Math.max(0, ...Object.values(props).map((p) => (Number.isFinite(p?.order) ? p.order : 0)));
  function expose(key, text, flag = false) {
    key += id;
    check(!Object.keys(props).some((k) => k.toLowerCase() === key), "PROPERTY_CONFLICT", "角色属性已存在", { key });
    props[key] = {
      text,
      type: flag ? "bool" : "slider",
      value: flag ? true : 1,
      order: ++order,
      ...(flag ? {} : { min: 0, max: 1, step: 0.01 }),
    };
    properties.push(key);
  }
  expose("wwlbreath", "呼吸幅度");
  expose("wwldoze", follow.length ? "摇头与部件摆动" : "摇头与动耳");
  expose("wwlpat", "点击头部回应", true);
  props[properties[1]].max = 0.5;
  props[properties[1]].value = 0.5;
  if (targets.closedEyes) expose("wwlblink", "自动眨眼", true);
  const occupied = new Set(source.pkg.entries.map((e) => e.name.toLowerCase())),
    files = [],
    metrics = [];
  for (const target of Object.values(targets)) {
    const { role, layer, model, material } = target;
    const slug = "wwgl_actor_" + target.id,
      owner = "models/" + slug + ".json",
      mdl = "models/" + slug + ".mdl",
      mat = "materials/" + slug + ".json";
    check(
      [owner, mdl, mat].every((s) => !occupied.has(s)),
      "RESOURCE_CONFLICT",
      "同名角色资源已存在",
    );
    const bytes = buildModel(target, targets, joints, mat, op);
    metrics.push({ role, layerId: target.id, ...validateModel(bytes, role === "body", check) });
    layer.image = owner;
    layer.animationlayers = [
      {
        id: 1,
        animation: 1,
        name: "Breath",
        rate: 1,
        blend: { value: 1, user: properties[0] },
        visible: true,
        additive: false,
      },
      {
        id: 2,
        animation: 2,
        name: "Doze",
        rate: 1,
        blend: { value: 0.5, user: properties[1] },
        visible: true,
        additive: true,
      },
      { id: 3, animation: 3, name: "Pat", rate: 1, blend: 0.5, visible: false, additive: true },
    ];
    layer.alpha = {
      value: role === "closedEyes" ? 0 : 1,
      script: reactionScript(id, role, Math.round(patSeconds * fps) / fps),
    };
    for (const [name, value] of [
      [owner, { ...model, material: mat, puppet: mdl, autosize: true }],
      [mat, { ...material, passes: [{ ...material.passes[0], shader: "genericimage4" }] }],
      [mdl, bytes],
    ]) {
      files.push({
        name,
        group: owner,
        data: value instanceof Uint8Array ? value : new TextEncoder().encode(JSON.stringify(value)),
      });
    }
  }
  return {
    files,
    change: {
      path: "characters[" + id + "]",
      character: {
        parts,
        joints,
        metrics,
        properties,
        ...(op.patSeconds !== undefined ? { patSeconds: Math.round(patSeconds * fps) / fps } : {}),
        seconds: Math.round(seconds * fps) / fps,
        lift,
        tilt,
      },
      added: files.map((f) => f.name),
      directLayers: Object.values(parts),
      scriptCandidates: Object.values(parts),
    },
  };
}
