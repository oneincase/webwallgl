import { kinds } from "../../shared/agent-graph.mjs";
import { reviewProposal } from "../../shared/authoring.mjs";
import { subjects } from "./layout.mjs";
import { requireThat as check } from "./project.mjs";
const layerId = { type: "integer", minimum: 0 },
  profile = { enum: ["subtle", "balanced", "cinematic"], default: "balanced" },
  audio = { type: "boolean", default: false };
const rects = {
  type: "array",
  maxItems: 32,
  items: { type: "array", minItems: 4, maxItems: 4, items: { type: "number", minimum: 0 } },
};
const chain = {
  type: "array",
  minItems: 1,
  maxItems: 6,
  description: "Optional ordered shader passes instead of automatic atmosphere. area is normalized top-left [x,y,w,h].",
  items: {
    type: "object",
    required: ["kind"],
    additionalProperties: false,
    properties: {
      kind: { type: "string", enum: kinds },
      area: { type: "array", minItems: 4, maxItems: 4, items: { type: "number", minimum: 0, maximum: 1 } },
      mask: { enum: ["all", "lights", "shadows"] },
      strength: { type: "number", exclusiveMinimum: 0, maximum: 1 },
    },
  },
};
export const atmosphereOperation = {
  type: "object",
  required: ["op", "layerId", "expectedEffects"],
  additionalProperties: false,
  properties: {
    op: { const: "addAtmosphere" },
    nodes: chain,
    layerId,
    profile,
    audio,
    expectedEffects: { enum: [0, 1] },
    exclude: { ...rects, description: "Normalized UV protection rectangles. Prefer wwl_effects to compute these." },
  },
};
export const effectsTool = {
  name: "wwl_effects",
  description:
    "Plan ordered masked shader nodes (rays, energy, rain, fire, smoke, bloom) or automatic ambient effects on a centered opaque background. Preserve existing WebWallGL region motion. Review detected areas, skipped layers and mask rows before wwl_propose. Does not modify files.",
  inputSchema: {
    type: "object",
    required: [],
    additionalProperties: false,
    properties: {
      layerId,
      profile,
      audio,
      nodes: chain,
      protectLayers: { type: "boolean", default: true },
      avoid: { ...rects, description: "Additional protected [left,top,width,height] in design pixels." },
    },
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};
export function effectTargetInfo(source, { layerId, protectLayers = true, avoid = [] }) {
  const { width: w, height: h } = source.scene.general?.orthogonalprojection ?? {};
  check(
    [w, h].every((n) => Number.isFinite(n) && n > 0),
    "INVALID_CANVAS",
    "需要正交设计画布",
  );
  check(
    typeof protectLayers === "boolean" &&
      Array.isArray(avoid) &&
      avoid.length <= 32 &&
      avoid.every(
        (a) =>
          Array.isArray(a) &&
          a.length === 4 &&
          a.every((n) => Number.isFinite(n) && n >= 0) &&
          a[2] > 0 &&
          a[3] > 0 &&
          a[0] + a[2] <= w &&
          a[1] + a[3] <= h,
      ),
    "INVALID_EXCLUSION",
    "画布保护区域无效",
  );
  const candidates = source.scene.objects.filter((o) => {
    if (typeof o.image !== "string" || o.visible === false || (layerId !== undefined && o.id !== layerId)) return false;
    const m = source.json(o.image);
    return m?.width === w && m.height === h;
  });
  check(candidates.length === 1, "SELECT_BACKGROUND", "需指定唯一的全幅背景层", { ids: candidates.map((o) => o.id) });
  const layer = candidates[0];
  const { obstacles, skipped } = protectLayers ? subjects(source, w, h) : { obstacles: [], skipped: [] };
  const exclude = [...avoid, ...obstacles.filter((o) => o.layerId !== layer.id).map((o) => o.rect)].map(
    ([x, y, a, b]) => {
      const l = Math.max(x, 0),
        t = Math.max(y, 0);
      return [l / w, t / h, (Math.min(x + a, w) - l) / w, (Math.min(y + b, h) - t) / h];
    },
  );
  check(exclude.length <= 32, "EXCLUSION_LIMIT", "超过 32 个保护区，请合并后关闭自动保护并指定 avoid");
  return { layer, exclude, obstacles, skipped };
}
export function planEffects(source, args) {
  const { nodes, profile = "balanced", audio = false } = args;
  const { layer, exclude, obstacles, skipped } = effectTargetInfo(source, args);
  const op = {
    op: "addAtmosphere",
    layerId: layer.id,
    expectedEffects: layer.effects?.length ?? 0,
    profile,
    audio,
    ...(nodes !== undefined ? { nodes } : {}),
    exclude,
  };
  const proposal = { schema: "wwl.proposal/0.1", base: { sha256: source.sha256 }, operations: [op] };
  const { regions } = reviewProposal(source, proposal).diff[0];
  return {
    schema: "wwl.effects/1",
    proposal,
    regions,
    protectedLayers: obstacles.map((o) => o.layerId),
    skipped: skipped.filter((id) => id !== layer.id),
    requiresReview: true,
    preview: {
      viewports: [
        [1280, 720],
        [1280, 720],
        [1280, 800],
        [1280, 800],
      ],
      times: [0, 1.4, 0, 1.4],
    },
  };
}
