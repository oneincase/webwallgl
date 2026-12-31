import { inspectParts } from "./parts.mjs";
import { suggestCharacter } from "../../shared/agent-character.mjs";
import { inspectRegions } from "../../shared/agent-regions.mjs";
import { inspectRig } from "../../shared/agent-rig.mjs";
import path from "node:path";
import { layerOps } from "../../shared/agent-layers.mjs";
import { bindings } from "../../shared/authoring.mjs";
import { boundUserName, resolveUserValue } from "../../renderer/vendor/we-scene/scene/user-props.js";
import { summarize } from "./census.mjs";
import { requireThat } from "./project.mjs";

// Property conditions determine the settings UI. Layer visibility follows its own
// direct binding and ancestors. A script or a broken parent leaves it unknown.
function defaultVisibility(visible, properties) {
  if (visible === undefined) return true;
  if (visible?.script || visible?.animation) return null;
  const key = boundUserName(visible);
  if (key && !Object.hasOwn(properties, key)) return null;
  const value = key ? resolveUserValue(visible, properties) : (visible?.value ?? visible);
  return typeof value === "boolean" ? value : null;
}
function variants(objects, props) {
  const byId = new Map(objects.map((o) => [o.id, o]));
  return objects.map((object) => {
    const chain = [],
      seen = new Set();
    let active = true;
    for (let o = object; o; ) {
      if (seen.has(o.id)) {
        active = null;
        break;
      }
      seen.add(o.id);
      const visible = o.visible,
        value = defaultVisibility(visible, props);
      chain.push({
        id: o.id,
        name: o.name,
        key: boundUserName(visible),
        condition: visible?.user?.condition,
        scripted: !!visible?.script,
        localDefault: value,
      });
      if (active !== false && value !== true) active = value;
      if (o.parent == null) break;
      o = byId.get(o.parent);
      if (!o) active = null;
    }
    return { id: object.id, defaultVisible: active, chain: chain.reverse() };
  });
}

function masks(objects) {
  const uses = new Map();
  for (const o of objects) {
    for (const [effect, e] of (o.effects ?? []).entries()) {
      for (const [pass, p] of (e.passes ?? []).entries()) {
        for (const [slot, v] of (p.textures ?? []).entries()) {
          const name = v?.value ?? v;
          if (typeof name !== "string" || !/^masks\//i.test(name)) continue;
          if (!uses.has(name)) uses.set(name, []);
          uses.get(name).push({ layer: o.id, effect, pass, slot });
        }
      }
    }
  }
  return [...uses].map(([path, slots]) => ({ path, shared: slots.length > 1, slots }));
}

export function inspect(source, scope = "summary") {
  requireThat(
    ["summary", "bindings", "variants", "masks", "rigs", "parts", "regions", "all"].includes(scope),
    "INVALID_SCOPE",
    "查询范围无效",
  );
  const { root, scene, project, sha256, extra } = source;
  const detail = (key) => scope === "all" || scope === key;
  const result = {
    schema: "wwl.inspect/1",
    base: { sha256 },
    extraFiles: extra,
    scope,
    scriptExecution: false,
    authoring: {
      canvas: scene.general?.orthogonalprojection ?? null,
      operations: [
        "setParameterDefault",
        "attachMaskedEffect",
        "animateRegions",
        "rigImageLayer",
        "rigCharacter",
        "refineAlpha",
        ...layerOps,
      ],
      effects: ["wave", "tint", "wind", "cloud"],
      textPresets: ["clock", "date"],
      particlePresets: ["dust", "snow"],
      bands: [16, 32, 64],
    },
    summary: summarize(source, path.basename(root)),
  };
  if (detail("bindings") || scope === "summary") {
    const { parameters, unresolved } = bindings(source);
    result.parameters = detail("bindings")
      ? parameters
      : parameters.filter((p) => p.writable).map(({ direct, ...p }) => p);
    result.unresolved = unresolved;
  }
  if (detail("variants")) result.variants = variants(scene.objects, project.general?.properties ?? {});
  if (detail("parts"))
    result.parts = inspectParts(
      source,
      result.variants ?? variants(scene.objects, project.general?.properties ?? {}),
      masks(scene.objects),
    );
  if (detail("rigs")) result.character = suggestCharacter(scene.objects);
  if (detail("rigs"))
    result.rigs = scene.objects
      .filter((o) => typeof o.image === "string")
      .map((o) => inspectRig(source, o, requireThat));
  if (detail("regions")) result.regions = inspectRegions(source, requireThat);
  if (detail("masks")) {
    result.masks = masks(scene.objects);
    result.imageLayers = scene.objects
      .filter((o) => typeof o.image === "string")
      .map((o) => {
        const m = source.json(o.image);
        return {
          layerId: o.id,
          name: o.name,
          width: m?.width,
          height: m?.height,
          expectedEffects: o.effects?.length ?? 0,
        };
      });
  }
  return result;
}
