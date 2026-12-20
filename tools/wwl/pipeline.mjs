import { isDeepStrictEqual } from "node:util";
import { regionImage } from "../../shared/agent-regions.mjs";
import { plan } from "./draft.mjs";
import { effectTargetInfo } from "./effects.mjs";
import { planLayout } from "./layout.mjs";
import { previewFields, previewOptions } from "./preview.mjs";
import { analyzePlate, recommend, recommendTool } from "./recommend.mjs";
import { requireThat as check } from "./project.mjs";

const presets = {
  clock: { op: "addTextLayer", preset: "clock" },
  date: { op: "addTextLayer", preset: "date" },
  cover: { op: "addAlbumArt" },
  nowPlaying: { op: "addNowPlaying" },
  spectrum: { op: "addSpectrum", bands: 32 },
};
const { layerId, avoid, maxPasses } = recommendTool.inputSchema.properties;
const modes = ["analyze", "recommend", "finalize"];
export const pipelineTool = {
  name: "wwl_pipeline",
  description:
    "Read-only. Analyze a scene, suggest treatments, or dry-run a combined effects and layout proposal. Use components:[] for effects only. Review before wwl_propose. Does not render or export.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [],
    properties: {
      mode: { enum: modes, default: "finalize" },
      layerId,
      avoid,
      maxPasses,
      viewports: previewFields.viewports,
      audio: { type: "boolean", default: true },
      components: {
        type: "array",
        uniqueItems: true,
        maxItems: Object.keys(presets).length,
        items: { enum: Object.keys(presets) },
        default: ["clock", "date"],
      },
    },
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export async function runPipeline(source, args = {}, read = () => source) {
  const {
    mode = "finalize",
    layerId,
    audio = true,
    maxPasses = 3,
    avoid = [],
    components = ["clock", "date"],
    viewports = [
      [1280, 720],
      [1280, 800],
      [1920, 810],
    ],
  } = args;
  check(
    modes.includes(mode) &&
      typeof audio === "boolean" &&
      (layerId === undefined || (Number.isSafeInteger(layerId) && layerId >= 0)) &&
      Number.isInteger(maxPasses) &&
      maxPasses >= 1 &&
      maxPasses <= 4 &&
      Array.isArray(components) &&
      new Set(components).size === components.length &&
      components.every((k) => typeof k === "string" && Object.hasOwn(presets, k)),
    "INVALID_ARGS",
    "流水线模式、图层、音频、通道预算或组件无效",
  );
  previewOptions({ viewports });
  const stages = [];
  const result = { schema: "wwl.pipeline/1", mode, sourceBase: source.sha256, stages, requiresReview: true };
  const finish = () => {
    check(isDeepStrictEqual(read().sha256, source.sha256), "REVISION_CONFLICT", "流水线期间源工程改变");
    return result;
  };
  const options = { layerId, avoid, audio, maxPasses };
  if (mode === "analyze") {
    const { layer, exclude, obstacles, skipped } = effectTargetInfo(source, options);
    stages.push({
      id: "analyze",
      status: "pass",
      layerId: layer.id,
      analysis: analyzePlate(regionImage(source, layer, check), exclude),
      protectedLayers: obstacles.map((o) => o.layerId),
      skipped: skipped.filter((id) => id !== layer.id),
    });
    return finish();
  }
  const { analysis, protectedLayers, skipped, choices, rejected } = await recommend(source, options, read);
  const choice = choices[0];
  stages.push({
    id: "analyze",
    status: "pass",
    layerId: choice.proposal.operations[0].layerId,
    analysis,
    protectedLayers,
    skipped,
  });
  if (mode === "recommend") {
    Object.assign(result, { choices, rejected });
    return finish();
  }
  const layout = components.length
    ? planLayout(source, {
        operations: components.map((k) => ({ ...presets[k] })),
        viewports,
        avoid,
      })
    : null;
  const operations = [...choice.proposal.operations, ...(layout?.proposal.operations ?? [])];
  const proposal = { ...choice.proposal, intent: "pipeline/" + choice.id, operations };
  const { manifest, receipt } = plan(source, proposal);
  const bindings = Object.keys(JSON.parse(manifest).general?.properties ?? {}).filter(
    (k) => !Object.hasOwn(source.project.general?.properties ?? {}, k),
  );
  stages.push({
    id: "effects",
    status: "pass",
    selected: choice.id,
    reason: choice.reason,
    proposal: choice.proposal,
    regions: receipt.diff[0].regions,
  });
  stages.push(layout ? { ...layout, id: "layout", status: "pass" } : { id: "layout", status: "skipped" });
  stages.push({
    id: "wire",
    status: "pass",
    operations: operations.length,
    bindings,
    sha256: receipt.sha256,
  });
  stages.push({ id: "qa", status: "pending", preview: layout?.preview ?? { viewports, fit: "cover" } });
  stages.push({ id: "export", status: "pending", outputs: ["project.json", "scene.pkg"] });
  result.recommended = { id: choice.id, title: choice.title, proposal };
  return finish();
}
