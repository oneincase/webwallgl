// JSON-only checks shared by the CLI, MCP server and browser. No filesystem or execution.
import { layerOps, mediaChecks, particleCheck, addComponents } from "./agent-layers.mjs";
import { refineAlpha } from "./agent-alpha.mjs";
import { rigCharacter } from "./agent-character.mjs";
import { rigImage } from "./agent-rig.mjs";
import { attachAtmosphere } from "./agent-atmosphere.mjs";
import { attachRegions } from "./agent-regions.mjs";
import { attachMask } from "./agent-mask.mjs";
import { boundUserName } from "../renderer/vendor/we-scene/scene/user-props.js";

function equal(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]));
}

export function requireThat(ok, code, message, details = {}) {
  if (!ok) throw Object.assign(new Error(message), { code, details });
}
const check = requireThat;
function visit(value, field, fn) {
  if (!value || typeof value !== "object") return;
  fn(value, field);
  for (const [k, v] of Object.entries(value))
    visit(v, Array.isArray(value) ? field + "[" + k + "]" : field ? field + "." + k : k, fn);
}

export function editable(key, p) {
  if (!/^[\p{L}\p{N}_-]+$/u.test(key)) return false;
  if (p.type === "bool") return typeof p.value === "boolean";
  return (
    p.type === "slider" &&
    [p.value, p.min, p.max].every(Number.isFinite) &&
    p.min <= p.max &&
    (p.step == null || (Number.isFinite(p.step) && p.step > 0))
  );
}

export function bindings({ project, scene }) {
  const props = project.general?.properties ?? {};
  const refs = new Map(),
    unresolved = [],
    scriptRefs = new Map();
  const keys = Object.keys(props);
  for (const o of scene.objects) {
    visit(o, "", (v, field) => {
      const key = boundUserName(v);
      if (key) {
        const ref = { layer: o.id, field, condition: v.user?.condition };
        if (!Object.hasOwn(props, key)) unresolved.push({ key, ...ref });
        else {
          if (!refs.has(key)) refs.set(key, []);
          refs.get(key).push(ref);
        }
      }
      if (typeof v.script === "string") {
        // Identifier mentions are candidates only. Never return script bodies.
        for (const token of new Set(v.script.match(/[\p{L}\p{N}_$]+/gu))) {
          if (!Object.hasOwn(props, token)) continue;
          if (!scriptRefs.has(token)) scriptRefs.set(token, new Set());
          scriptRefs.get(token).add(o.id);
        }
      }
    });
  }
  const parameters = keys.map((key) => {
    const p = props[key],
      direct = refs.get(key) ?? [];
    return {
      key,
      type: p.type,
      label: p.text,
      condition: p.condition,
      ...(editable(key, p)
        ? { path: "parameters[" + key + "].default", default: p.value, min: p.min, max: p.max, step: p.step }
        : {}),
      writable: editable(key, p),
      directLayers: [...new Set(direct.map((x) => x.layer))],
      scriptCandidates: [...(scriptRefs.get(key) ?? [])],
      direct,
    };
  });
  return { parameters, unresolved };
}

export const comparison = {
  kind: "compare",
  viewports: [
    [1280, 720],
    [1280, 800],
  ],
  inputs: ["quiet", "low12"],
  fixture: "eclipse-ring-v1",
};
export const characterComparison = {
  kind: "compare",
  fixture: "coast-character-v1",
  viewports: comparison.viewports,
  inputs: ["rest", "breath", "doze", "pat", "reset", "disabled"],
};
export const rigComparison = {
  kind: "compare",
  fixture: "coast-rig-v1",
  viewports: comparison.viewports,
  inputs: ["rest", "sway", "parallax"],
};
export const maskComparison = {
  kind: "compare",
  fixture: "eclipse-mask-v1",
  viewports: comparison.viewports,
  inputs: ["quiet"],
};
function protectedTarget(source, field) {
  const layer = /^layers\[(\d+)\]$/.exec(field);
  if (layer) return source.scene.objects.some((o) => String(o.id) === layer[1]);
  const prop = /^parameters\[([^\]]+)\]\.default$/.exec(field);
  return prop && Object.hasOwn(source.project.general?.properties ?? {}, prop[1]);
}
function checkValue(p, value) {
  const details = { path: p.path, value, min: p.min, max: p.max, step: p.step };
  check(
    p.type === "bool" ? typeof value === "boolean" : Number.isFinite(value),
    "INVALID_TYPE",
    "属性类型不匹配",
    details,
  );
  if (p.type !== "slider") return;
  check(value >= p.min && value <= p.max, "OUT_OF_RANGE", "超出滑杆范围", details);
  if (p.step != null) {
    const steps = (value - p.min) / p.step;
    check(
      Number.isFinite(steps) && Math.abs(steps - Math.round(steps)) < 1e-7,
      "INVALID_STEP",
      "不符合滑杆步长",
      details,
    );
  }
}

// Build and validate the complete change in memory before creating any file.
export function reviewProposal(source, proposal) {
  check(
    proposal?.schema === "wwl.proposal/0.1" && Array.isArray(proposal.operations) && proposal.operations.length,
    "INVALID_PROPOSAL",
    "需要非空的 wwl.proposal/0.1 提案",
  );
  check(equal(source.sha256, proposal.base?.sha256), "REVISION_CONFLICT", "原工程摘要与提案不一致", {
    actual: source.sha256,
  });
  const { preserve = [], checks = [] } = proposal;
  check(Array.isArray(preserve) && Array.isArray(checks), "INVALID_PROPOSAL", "preserve 和 checks 必须是数组");
  const protectedPaths = new Set(preserve);
  const particleTest = equal(checks, [...mediaChecks, particleCheck]);
  const mediaTest = particleTest || equal(checks, mediaChecks);
  const components = proposal.operations.some((op) => layerOps.includes(op?.op));
  check(components || proposal.expose === undefined, "INVALID_EXPOSURE", "需通过新增组件声明属性映射");
  for (const test of mediaTest ? [] : checks) {
    if (test?.kind === "verifyUnchanged") protectedPaths.add(test.path);
    else
      check(
        equal(test, comparison) ||
          equal(test, maskComparison) ||
          equal(test, rigComparison) ||
          equal(test, characterComparison),
        "UNSUPPORTED_CHECK",
        "未知的验收用例",
      );
  }
  for (const field of protectedPaths)
    check(typeof field === "string" && protectedTarget(source, field), "INVALID_PROTECTION", "找不到保护目标", {
      path: field,
    });
  const project = structuredClone(source.project);
  const { parameters } = bindings(source);
  const seen = new Set(),
    diff = [];
  const files = [];
  const rigIds = new Set(proposal.operations.filter((o) => o?.op === "rigImageLayer").map((o) => o.layerId));
  for (const op of proposal.operations)
    if (op?.op === "rigCharacter" && op.parts) {
      const extra = Array.isArray(op.follow) ? op.follow.map((p) => p?.layerId) : [];
      for (const id of new Set([...Object.values(op.parts), ...extra])) {
        check(!rigIds.has(id), "DUPLICATE_TARGET", "多个动作占用同一图层", { id });
        rigIds.add(id);
      }
    }
  for (const op of proposal.operations)
    if (op?.op === "refineAlpha") {
      check(!rigIds.has(op.layerId), "DUPLICATE_TARGET", "请先单独修正透明轮廓，再为该层绑定骨骼");
      rigIds.add(op.layerId);
    }
  check(rigIds.size <= 16, "RIG_LIMIT", "一次最多处理 16 个木偶图层");
  if(proposal.operations.some(o=>o?.op==="animateRegions"&&o.disableCamera!==undefined)){
    check(!proposal.operations.some(o=>o?.path==="parameters[wwldepth].default"||o?.parallax!==undefined),"INVALID_PARALLAX","关闭视差时不能同时编辑视差或其属性");
  }
  let scene = components ? structuredClone(source.scene) : source.scene;
  for (const op of proposal.operations) {
    if (layerOps.includes(op?.op)) continue;
    if (op?.op === "refineAlpha") {
      if (scene === source.scene) scene = structuredClone(source.scene);
      const { files: resources, change } = refineAlpha(source, scene, op, protectedPaths, check);
      diff.push(change);
      files.push(...resources);
      continue;
    }
    if (op?.op === "rigCharacter") {
      if (scene === source.scene) scene = structuredClone(source.scene);
      const { files: resources, change } = rigCharacter(source, scene, project, op, protectedPaths, check);
      diff.push(change);
      files.push(...resources);
      continue;
    }
    if (op?.op === "rigImageLayer") {
      if (scene === source.scene) scene = structuredClone(source.scene);
      check(!seen.has("layers[" + op.layerId + "].image"), "DUPLICATE_TARGET", "不能重复绑定同一图层");
      const { change, files: resources } = rigImage(source, scene, project, op, protectedPaths, check);
      seen.add(change.path);
      diff.push(change);
      files.push(...resources);
      continue;
    }
    if (op?.op === "addAtmosphere" || op?.op === "attachMaskedEffect" || op?.op === "animateRegions") {
      check(!rigIds.has(op.layerId), "DUPLICATE_TARGET", "请分步验证同一层的木偶和局部效果");
      if (scene === source.scene) scene = structuredClone(source.scene);
      const { change, files: resources } =
        op.op === "addAtmosphere"
          ? attachAtmosphere(source, scene, project, op, protectedPaths, check)
          : op.op === "animateRegions"
          ? attachRegions(source, scene, project, op, protectedPaths, check)
          : attachMask(source, scene, op, protectedPaths, check);
      check(!seen.has(change.path), "DUPLICATE_TARGET", "同一图层只能追加一次局部效果");
      seen.add(change.path);
      diff.push(change);
      files.push(...resources);
      continue;
    }
    check(
      op?.op === "setParameterDefault" && Object.keys(op).every((k) => ["op", "path", "expected", "value"].includes(k)),
      "UNSUPPORTED_OPERATION",
      "未知的操作或参数",
    );
    const p = parameters.find((t) => t.writable && t.path === op.path);
    check(p, "READ_ONLY", "未知或不可写的属性", { path: op.path });
    check(!protectedPaths.has(op.path), "PROTECTED_TARGET", "不能修改被保护的属性", { path: op.path });
    const blocked = p.directLayers.filter((id) => protectedPaths.has("layers[" + id + "]"));
    check(!blocked.length, "PROTECTED_TARGET", "此属性直接绑定了受保护图层", { path: op.path, layers: blocked });
    check(!seen.has(op.path), "DUPLICATE_TARGET", "同一属性不能重复写入", { path: op.path });
    seen.add(op.path);
    check(op.expected === p.default, "VALUE_CONFLICT", "属性原值不符", {
      path: op.path,
      actual: p.default,
      expected: op.expected,
    });
    checkValue(p, op.value);
    check(op.value !== p.default, "NO_CHANGE", "新值与默认值相同", { path: op.path });
    project.general.properties[p.key].value = op.value;
    diff.push({
      path: op.path,
      before: p.default,
      after: op.value,
      directLayers: p.directLayers,
      scriptCandidates: p.scriptCandidates,
    });
  }
  if (components) {
    const result = addComponents(source, scene, project, proposal, check);
    check(result.diff.length, "NO_CHANGE", "复用驱动需搭配新增组件");
    files.push(...result.files);
    diff.push(...result.diff);
  }
  const sceneChanged = scene !== source.scene;
  if (mediaTest) {
    const targets = {
      time: [416, 158],
      calendar: [416, 230],
      track: [603, 918],
      cover: [227, 915],
      spectrum: [1434, 916],
    };
    const layout = particleTest ? { ...targets, dust: [960, 540], snow: [960, 540], trail: [960, 540] } : targets;
    check(
      diff.length === Object.keys(layout).length &&
        diff.every((d) => d.component && equal(d.component.center, layout[d.component.ref])) &&
        proposal.operations.every(
          (op) => (op.visible !== false || op.preset === "snow") && (!op.size || equal(op.size, [152, 152])),
        ),
      "UNSUPPORTED_CHECK",
      "媒体对照仅适用于默认五组件排版",
    );
  }
  const visual = checks.filter((c) => c.kind === "compare");
  check(visual.length <= 1, "UNSUPPORTED_CHECK", "每份提案最多指定一个画面对照用例");
  const compare = mediaTest || visual.length === 1;
  if (visual.length)
    check(
      visual[0].fixture === characterComparison.fixture
        ? diff.length === 1 && equal(diff[0].character?.parts, { body: 5, head: 8, farEar: 7, nearEar: 9 })
        : visual[0].fixture === rigComparison.fixture
          ? diff.length === 3 && [3, 4, 13].every((id) => diff.some((d) => d.rig?.layerId === id))
          : visual[0].fixture === maskComparison.fixture
            ? !!diff[0].mask && diff.length === 1
            : !sceneChanged,
      "UNSUPPORTED_CHECK",
      "对照用例与修改类型不符",
    );

  return {
    project,
    scene,
    sceneChanged,
    files,
    diff,
    preserve: [...protectedPaths],
    compare,
    fixture: mediaTest
      ? { fixture: "eclipse-media-v1", particles: particleTest, viewports: comparison.viewports }
      : visual[0],
  };
}
