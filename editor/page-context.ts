/**
 * editor/page-context —— 编辑器页面模块的共享状态容器与跨模块宿主回调表。
 *
 * 将原本集中于 `editor/main.ts` 顶层的可变状态、共用 DOM 句柄与跨区函数统一收敛至此，
 * 使 timeline / workspace / import / tree / model / fx / inspector / rigging
 * 各页面模块可独立维护、消除隐式全局耦合，并支持 `page-rigging` 按需懒加载。
 *
 * 约定：此文件只 `import type` 重模块类型（warp/geometry/limbs/skeleton/weights/gltf/vdir），
 * 不引入其运行时实现，避免基础编辑器入口包将其拉入首屏 chunk。
 */

import type {
  EditorControls,
  EditorLayerProps,
  MdlBoneDelta,
  MdlPart,
  SceneInstance,
  Source,
} from "../renderer/src/api/editor";
import type { OverlayAssets } from "./assets";
import type { ElementAudioSource } from "./audio-live";
import { unwrap, type EditorDoc, type LayerNode, type SceneObject } from "./doc";
import type { GeometrySpec, WarpSize } from "./geometry";
import type { Pt } from "./gizmo";
import { EditHistory, type Patch, type PropsCmd, type StructCmd } from "./history";
import { et } from "./i18n";
import type { PuppetGenerator } from "./inspector";
import type { AnimField } from "./keyframes";
import type { LimbMask, LimbsMeta, PaintMode, SheetImage, SheetSpec, SheetView } from "./limbs";
import type { BoneEdit } from "./model";
import type { LibraryItem, Opened } from "./open";
import type { DirHandle, SaveFile } from "./save";
import type { SkeletonSpec } from "./skeleton";
import type { Box, SnapTargets } from "./snap";
import type { ContentKind } from "./trust";
import type { LibraryPanel } from "./ui/library-panel";
import type { motionPanel } from "./ui/motion-panel";
import type { RenderSettings } from "./ui/render-settings";
import type { WarpLayout, WarpMesh } from "./warp";
import type { WeightSkin } from "./weights";

export type BoneVec = [number, number, number];

export type BonePickState = {
  layer: number | string;
  clip: number;
  bone: number;
  frame: number | null;
  radius: number;
  t: BoneVec;
  r: BoneVec;
  s: BoneVec;
};

export type BoneDragState = {
  pointerId: number;
  layer: number;
  bone: number;
  x0: number;
  y0: number;
  /** 骨点屏幕原点：旋转的支点 */
  o: [number, number];
  /** 抓取瞬间的增量基线（拖动在它之上累加：面板里先输入的值不会被吃掉） */
  t0: BoneVec;
  r0: BoneVec;
  /** 抓取瞬间指针相对骨点的局部向量（旋转用：与当前向量一起交给 boneSweepLocal） */
  v0: [number, number];
  /** 修饰键命中的模式：⌘/Ctrl = 旋转，否则平移 */
  rot: boolean;
  moved: boolean;
};

export type SheetState = {
  texture: string;
  image: SheetImage;
  spec: SheetSpec;
  limbs: LimbMask[];
  background: Uint8Array;
  view: SheetView;
  paint: PaintMode;
  maskEdit: boolean;
  active: number;
  radius: number;
  stroke: { erase: boolean; last: [number, number] } | null;
  polygon: Array<[number, number]>;
  rev: number;
};

export type WarpSession = {
  layer: number | string;
  modelPath: string;
  layout: WarpLayout;
  size: WarpSize;
  mesh: WarpMesh;
  deltas: Map<number, [number, number]>;
  drag: { pin: number; pointerId: number; x0: number; y0: number; base: [number, number]; moved: boolean } | null;
  geometry: GeometrySpec | null;
  limbs: LimbsMeta | null;
  sheet: SheetState | null;
  parts: MdlPart[] | null;
  partsFrom: "sheet" | "geometry" | null;
  skeleton: SkeletonSpec | null;
  skin: WeightSkin | null;
  skelVerts: Float32Array | null;
  skelIndices: Uint32Array | null;
  skelVertexCount: number;
  skelBoneCount: number;
  skelParts: MdlPart[] | null;
  wtLocked: boolean;
};

export type OpenOptions = {
  origin?: { kind: ContentKind } | null;
  docDriven?: boolean;
  after?: () => void;
  library?: LibraryItem;
  play?: boolean;
};

export type FxFileSnap = { path: string; before: Uint8Array; after: Uint8Array };
export type DragMode = "move" | "scale" | "rotate";
export type DirPurpose = "new" | "open";

export type DragState = {
  mode: DragMode;
  id: number | string;
  pointerId: number;
  x0: number;
  y0: number;
  props0: EditorLayerProps;
  anchor: Pt;
  ax: Pt;
  ay: Pt;
  moved: boolean;
  box: Box | null;
  snap: SnapTargets | null;
  others: Array<{ id: number | string; props0: EditorLayerProps }>;
};

export type AudioPreviewState = { path: string; au: HTMLAudioElement; url: string };

/** 全局共享常量：必须保留 `const SNAP_COLOR = "#ff3d9a";` 字面形式以匹配渲染与自动化对齐 */
export const SNAP_COLOR = "#ff3d9a";
export const DEG = 180 / Math.PI;
export const RAD = Math.PI / 180;
export const WARP_LAYOUT_TRIES = 3;

export const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;

export function setText(el: HTMLElement, text: string) {
  if (el.textContent !== text) el.textContent = text;
}

export const same = (a: unknown, b: unknown) => a !== undefined && a !== null && String(a) === String(b);

export function note(text: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "ed-insp-note";
  el.textContent = text;
  return el;
}

export const fmtNum = (v: number) => String(Math.round(v * 1000) / 1000);
export const fmtTime = (s: number) => `${s.toFixed(2)}s`;
export const toHex = (c: readonly number[]) =>
  `#${c.map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, "0")).join("")}`;
export const fromHex = (hex: string): [number, number, number] =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];

export function fmt(v: unknown): string {
  const raw = unwrap(v);
  if (raw === undefined || raw === null || raw === "") return "—";
  if (typeof raw === "object") return JSON.stringify(raw);
  return String(raw);
}

export function colorCss(v: unknown): string | null {
  const raw = unwrap(v);
  if (typeof raw !== "string") return null;
  const parts = raw.trim().split(/\s+/).map(Number);
  if (parts.length < 3 || parts.some((x) => !Number.isFinite(x))) return null;
  const [r, g, b] = parts.map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255));
  return `rgb(${r} ${g} ${b})`;
}

export function kvGroup(title: string, rows: Array<[string, unknown, ((dd: HTMLElement) => void)?]>): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = title;
  const dl = document.createElement("dl");
  dl.className = "ed-kv";
  for (const [key, value, decorate] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = et(key);
    const dd = document.createElement("dd");
    dd.textContent = typeof value === "string" ? value : fmt(value);
    decorate?.(dd);
    dl.append(dt, dd);
  }
  group.append(h, dl);
  return group;
}

export const boneDeltaOf = (p: BonePickState): MdlBoneDelta => ({
  t: [...p.t],
  r: p.r.map((v) => v * DEG) as BoneVec,
  s: [...p.s],
});

/** 跨页面模块共享的可变编辑器状态与核心 DOM 引用 */
export interface EditorPageState {
  stageEl: HTMLElement;
  overlayCtx: CanvasRenderingContext2D;
  viewportEl: HTMLElement;
  dropEl: HTMLElement;
  inspectorEl: HTMLElement;
  treeEl: HTMLElement;
  layerCountEl: HTMLElement;
  filterClearEl: HTMLButtonElement;
  treeCollapseEl: HTMLButtonElement;
  treeExpandEl: HTMLButtonElement;
  treeIsolateEl: HTMLButtonElement;
  playEl: HTMLButtonElement;
  reloadEl: HTMLButtonElement;
  clearEl: HTMLButtonElement;
  exportEl: HTMLButtonElement;
  packEl: HTMLButtonElement;
  tlDockEl: HTMLElement;
  tlSpeedEl: HTMLSelectElement;
  stSaveEl: HTMLElement;
  docTitleEl: HTMLElement;
  emptyEl: HTMLElement;
  lyUpEl: HTMLButtonElement;
  lyDownEl: HTMLButtonElement;
  lyDupEl: HTMLButtonElement;
  lyDelEl: HTMLButtonElement;
  lyAddEl: HTMLButtonElement;
  lyAddTextEl: HTMLButtonElement;
  lyAddParticleEl: HTMLButtonElement;
  lyAddModelEl: HTMLButtonElement;
  lyAddVideoEl: HTMLButtonElement;
  lyAddSoundEl: HTMLButtonElement;
  lyAddContainerEl: HTMLButtonElement;
  lyAddPostEl: HTMLButtonElement;
  lyAddAlphaEl: HTMLButtonElement;
  lyAddLightEl: HTMLButtonElement;
  lyAddCameraEl: HTMLButtonElement;
  lyGroupEl: HTMLButtonElement;
  lyUngroupEl: HTMLButtonElement;

  doc: EditorDoc | null;
  current: Opened | null;
  instance: SceneInstance | null;
  editor: EditorControls | null;
  videoEl: HTMLVideoElement | null;
  trimIn: number | null;
  trimOut: number | null;
  openGen: number;
  selectedId: number | string | null;
  collapsed: Set<string | number>;
  extraSel: Set<string | number>;
  treeFocusId: string | null;
  docDriven: boolean;
  scriptsAllowed: boolean;
  overlay: OverlayAssets | null;
  origin: { kind: ContentKind } | null;
  mounting: boolean;
  animSolo: { id: number | string; index: number } | null;
  attachPick: { layer: number | string; model: number | string; name: string } | null;
  bonePick: BonePickState | null;
  boneHover: number;
  boneDrag: BoneDragState | null;
  warpSession: WarpSession | null;
  warpLayoutCache: Map<string, WarpLayout | null>;
  warpLoadingPaths: Set<string>;
  warpLayoutTries: Map<string, number>;
  geomMode: "geometry" | "sheet" | null;
  skelMode: "skeleton" | "weights" | null;
  userPlaying: boolean;
  tlSel: { layerId: string; field: AnimField | null; t: number } | null;
  tlGhostT: number | null;
  projectDir: DirHandle | null;
  libItem: LibraryItem | null;
  previewItem: LibraryItem | null;
  previewSource: Source | null;
  saving: boolean;
  saveAgain: boolean;
  saveTimer: number | null;
  dirty: boolean;
  drag: DragState | null;
  suppressClick: boolean;
  imagePickFor: "layer" | "template";
  modelFormPick: "puppet" | "mesh" | null;
  videoPickFor: "layer" | "template" | "wallpaper" | "replace";
  soundPickFor: number | string | null;
  preview: AudioPreviewState | null;
  previewAudio: ElementAudioSource | null;
  inspTab: string;
  hostUp: boolean;
  hostProbe: Promise<void>;
  mediaBase: string;
  webBase: string;
}

export const ed: EditorPageState = {
  stageEl: null as unknown as HTMLElement,
  overlayCtx: null as unknown as CanvasRenderingContext2D,
  viewportEl: null as unknown as HTMLElement,
  dropEl: null as unknown as HTMLElement,
  inspectorEl: null as unknown as HTMLElement,
  treeEl: null as unknown as HTMLElement,
  layerCountEl: null as unknown as HTMLElement,
  filterClearEl: null as unknown as HTMLButtonElement,
  treeCollapseEl: null as unknown as HTMLButtonElement,
  treeExpandEl: null as unknown as HTMLButtonElement,
  treeIsolateEl: null as unknown as HTMLButtonElement,
  playEl: null as unknown as HTMLButtonElement,
  reloadEl: null as unknown as HTMLButtonElement,
  clearEl: null as unknown as HTMLButtonElement,
  exportEl: null as unknown as HTMLButtonElement,
  packEl: null as unknown as HTMLButtonElement,
  tlDockEl: null as unknown as HTMLElement,
  tlSpeedEl: null as unknown as HTMLSelectElement,
  stSaveEl: null as unknown as HTMLElement,
  docTitleEl: null as unknown as HTMLElement,
  emptyEl: null as unknown as HTMLElement,
  lyUpEl: null as unknown as HTMLButtonElement,
  lyDownEl: null as unknown as HTMLButtonElement,
  lyDupEl: null as unknown as HTMLButtonElement,
  lyDelEl: null as unknown as HTMLButtonElement,
  lyAddEl: null as unknown as HTMLButtonElement,
  lyAddTextEl: null as unknown as HTMLButtonElement,
  lyAddParticleEl: null as unknown as HTMLButtonElement,
  lyAddModelEl: null as unknown as HTMLButtonElement,
  lyAddVideoEl: null as unknown as HTMLButtonElement,
  lyAddSoundEl: null as unknown as HTMLButtonElement,
  lyAddContainerEl: null as unknown as HTMLButtonElement,
  lyAddPostEl: null as unknown as HTMLButtonElement,
  lyAddAlphaEl: null as unknown as HTMLButtonElement,
  lyAddLightEl: null as unknown as HTMLButtonElement,
  lyAddCameraEl: null as unknown as HTMLButtonElement,
  lyGroupEl: null as unknown as HTMLButtonElement,
  lyUngroupEl: null as unknown as HTMLButtonElement,

  doc: null,
  current: null,
  instance: null,
  editor: null,
  videoEl: null,
  trimIn: null,
  trimOut: null,
  openGen: 0,
  selectedId: null,
  collapsed: new Set<string | number>(),
  extraSel: new Set<string | number>(),
  treeFocusId: null,
  docDriven: false,
  scriptsAllowed: true,
  overlay: null,
  origin: null,
  mounting: false,
  animSolo: null,
  attachPick: null,
  bonePick: null,
  boneHover: -1,
  boneDrag: null,
  warpSession: null,
  warpLayoutCache: new Map<string, WarpLayout | null>(),
  warpLoadingPaths: new Set<string>(),
  warpLayoutTries: new Map<string, number>(),
  geomMode: null,
  skelMode: null,
  userPlaying: true,
  tlSel: null,
  tlGhostT: null,
  projectDir: null,
  libItem: null,
  previewItem: null,
  previewSource: null,
  saving: false,
  saveAgain: false,
  saveTimer: null,
  dirty: false,
  drag: null,
  suppressClick: false,
  imagePickFor: "layer",
  modelFormPick: null,
  videoPickFor: "layer",
  soundPickFor: null,
  preview: null,
  previewAudio: null,
  inspTab: "all",
  hostUp: false,
  hostProbe: Promise.resolve(),
  mediaBase: "",
  webBase: "",
};

/** 仅在浏览器中由 `page-context` 首次加载或 `editor/main.ts` 显式调用时绑定基础 DOM 句柄 */
export let overlayEl: HTMLCanvasElement = null as unknown as HTMLCanvasElement;

export function initEditorDom(existingCtx?: CanvasRenderingContext2D) {
  ed.stageEl = $("#ed-stage");
  if (existingCtx) {
    ed.overlayCtx = existingCtx;
  } else {
    overlayEl = (document.querySelector<HTMLCanvasElement>("#ed-overlay") ?? document.createElement("canvas"));
    overlayEl.id = "ed-overlay";
    ed.overlayCtx = overlayEl.getContext("2d")!;
  }
  ed.viewportEl = $("#ed-viewport");
  ed.dropEl = $("#ed-drop");
  ed.inspectorEl = $("#ed-inspector");
  ed.treeEl = $("#ed-tree");
  ed.layerCountEl = $("#ed-layer-count");
  ed.filterClearEl = $<HTMLButtonElement>("#ed-filter-clear");
  ed.treeCollapseEl = $<HTMLButtonElement>("#tree-collapse");
  ed.treeExpandEl = $<HTMLButtonElement>("#tree-expand");
  ed.treeIsolateEl = $<HTMLButtonElement>("#tree-isolate");
  ed.playEl = $<HTMLButtonElement>("#tb-play");
  ed.reloadEl = $<HTMLButtonElement>("#tb-reload");
  ed.clearEl = $<HTMLButtonElement>("#tb-clear");
  ed.exportEl = $<HTMLButtonElement>("#tb-export");
  ed.packEl = $<HTMLButtonElement>("#tb-pack");
  ed.tlDockEl = $("#tl-dock");
  ed.tlSpeedEl = $<HTMLSelectElement>("#tl-speed");
  ed.stSaveEl = $("#st-save");
  ed.docTitleEl = $("#ed-doc-title");
  ed.emptyEl = $("#ed-empty");
  ed.lyUpEl = $<HTMLButtonElement>("#ly-up");
  ed.lyDownEl = $<HTMLButtonElement>("#ly-down");
  ed.lyDupEl = $<HTMLButtonElement>("#ly-dup");
  ed.lyDelEl = $<HTMLButtonElement>("#ly-del");
  ed.lyAddEl = $<HTMLButtonElement>("#ly-add");
  ed.lyAddTextEl = $<HTMLButtonElement>("#ly-add-text");
  ed.lyAddParticleEl = $<HTMLButtonElement>("#ly-add-particle");
  ed.lyAddModelEl = $<HTMLButtonElement>("#ly-add-model");
  ed.lyAddVideoEl = $<HTMLButtonElement>("#ly-add-video");
  ed.lyAddSoundEl = $<HTMLButtonElement>("#ly-add-sound");
  ed.lyAddContainerEl = $<HTMLButtonElement>("#ly-add-container");
  ed.lyAddPostEl = $<HTMLButtonElement>("#ly-add-post");
  ed.lyAddAlphaEl = $<HTMLButtonElement>("#ly-add-alpha");
  ed.lyAddLightEl = $<HTMLButtonElement>("#ly-add-light");
  ed.lyAddCameraEl = $<HTMLButtonElement>("#ly-add-camera");
  ed.lyGroupEl = $<HTMLButtonElement>("#ly-group");
  ed.lyUngroupEl = $<HTMLButtonElement>("#ly-ungroup");
}

if (typeof document !== "undefined" && document.querySelector("#ed-stage")) {
  initEditorDom();
}

export const edits = new EditHistory();

export interface ModelModule {
  modelGroup(node: LayerNode): HTMLElement;
  animLayersGroup(node: LayerNode): HTMLElement;
  animLayerEdit(label: string, node: LayerNode, mutate: (o: LayerNode["obj"]) => boolean): void;
  endAnimSolo(): void;
  modelTexGroup(node: LayerNode): HTMLElement | null;
  modelTexFile(node: LayerNode, mesh: number): Promise<string | null>;
  boneGroup(node: LayerNode): HTMLElement | null;
  dropBonePick(): void;
  clipsGroup(node: LayerNode): HTMLElement | null;
  attachGroup(node: LayerNode): HTMLElement | null;
  boneViewportCorners(layer: number | string): boolean;
  commitMdlEdit(
    layerId: number | string,
    label: string,
    slugTag: string,
    fail: "bn" | "cl" | "wp",
    edit: (bytes: Uint8Array) => Uint8Array | null,
    mutate?: (obj: SceneObject) => void,
    jsonEdit?: (json: Record<string, unknown>) => void,
  ): Promise<boolean>;
  applyBoneEdit(layerId: number | string, e: BoneEdit, boneName: string, clipName: string): Promise<boolean>;
}

export interface FxModule {
  fxTitle(d: import("./effects").EffectDef): string;
  effectsGroup(node: LayerNode): HTMLElement;
  containerGroup(node: LayerNode): HTMLElement;
  particleFileSection(node: LayerNode, editable: boolean): HTMLElement;
  applyParticleBytes(path: string, bytes: Uint8Array): void;
  forgetDerivedOverlayCaches(): void;
  forgetFxFile(name: string): void;
}

/** 懒加载的 `page-rigging` 模块接口 */
export interface RiggingModule {
  warpGroup(node: LayerNode): HTMLElement | null;
  warpPanelOpen(node: LayerNode): boolean;
  warpLayoutOf(modelPath: string): WarpLayout | null;
  warpEnter(layer: number | string, known?: { modelPath: string; layout: WarpLayout; size: WarpSize }): Promise<boolean>;
  warpExit(): void;
  warpGrab(e: PointerEvent, x: number, y: number): boolean;
  warpDragMove(e: PointerEvent, x: number, y: number): boolean;
  warpDrop(e: PointerEvent): void;
  drawWarpPins(): void;
  geometryGroup(node: LayerNode): HTMLElement | null;
  sheetGroup(node: LayerNode): HTMLElement | null;
  skeletonGroup(node: LayerNode): HTMLElement | null;
  weightsGroup(node: LayerNode): HTMLElement | null;
  drawGeomOverlay(session: WarpSession): void;
  drawSkelOverlay(session: WarpSession): void;
  geomModal(): boolean;
  geomBusy(): boolean;
  geomPointerDown(e: PointerEvent): boolean;
  geomPointerMove(e: PointerEvent): boolean;
  geomPointerUp(e: PointerEvent): void;
  skelPointerDown(e: PointerEvent): boolean;
  skelPointerMove(e: PointerEvent): boolean;
  skelPointerUp(e: PointerEvent): boolean;
  drawBoneMarkers(): void;
  boneGrab(e: PointerEvent, x: number, y: number): boolean;
  boneDragMove(e: PointerEvent, x: number, y: number): boolean;
  boneDrop(e: PointerEvent): void;
  boneCancelDrag(): boolean;
  boneHoverAt(x: number, y: number): number;
}

/** 跨页面模块函数桥接表 */
export interface PageHost {
  // Core (main.ts)
  log(msg: string, level?: "info" | "warn" | "error"): void;
  markDirty(): void;
  commit(cmd: PropsCmd): void;
  commitMany(label: string, cmds: PropsCmd[]): void;
  applyPatch(id: number | string, patch: Patch, record?: boolean): Promise<void>;
  structEdit(
    label: string,
    mutate: (d: EditorDoc) => number | string | null | undefined,
    hot?: () => void,
    hotAlways?: boolean,
    files?: readonly FxFileSnap[],
  ): void;
  edit(id: number | string, patch: Patch): void;
  restoreObjects(json: string, sel: number | string | null, props?: string): void;
  applyFxBytes(path: string, bytes: Uint8Array): void;
  mountCurrent(keepTime?: boolean): Promise<void>;
  openWith(name: string, load: () => Promise<Opened>, opts?: OpenOptions): Promise<void>;
  openLibrary(it: LibraryItem, opts?: { forceEdit?: boolean }): Promise<void>;
  previewLibrary(it: LibraryItem): Promise<void>;
  clearWorkspace(): Promise<void>;
  destroyInstance(): void;
  drawOverlay(): void;
  layoutStage(): void;
  selectLayer(id: number | string | null): void;
  selectMany(primary: number | string | null, extra: ReadonlyArray<number | string>): void;
  toggleSelect(id: number | string): void;
  selectionNodes(): LayerNode[];
  selectedNode(): LayerNode | null;
  nodeName(id: number | string): string;
  isSelected(id: number | string): boolean;
  isLocked(id: number | string): boolean;
  canRename(id: number | string): boolean;
  renameLayer(id: number | string, raw: string): boolean;
  beginRename(id: number | string): void;
  beginRenameProject(): void;
  duplicateSelected(): void;
  deleteSelected(): void;
  undoRedo(dir: "undo" | "redo"): void;
  syncHistoryButtons(): void;
  syncDocTitle(): void;
  syncLibraryItem(): void;
  syncPanelTools(panel: HTMLElement, id: string): void;
  canvasPoint(e: PointerEvent | MouseEvent): { x: number; y: number } | null;
  overSelected(x: number, y: number): boolean;
  showDocs(kind?: "editor" | "plugins" | "library"): void;
  usedPlugins(): Array<{ id: string; version?: string }>;
  reportPluginError(name: string, e: unknown, where?: string, pluginId?: string): void;
  ensureRigging(rerender?: boolean): Promise<RiggingModule>;
  ensureModel(rerender?: boolean): Promise<ModelModule>;
  ensureFx(rerender?: boolean): Promise<FxModule>;
  rigging: RiggingModule | null;
  modelMod: ModelModule | null;
  fxMod: FxModule | null;
  selectLeftTab(id: string): void;
  renderParticleMenu(): void;
  renderGeneratorMenu(): void;
  addReferenceScanner(fn: (d: EditorDoc) => Iterable<string>): void;
  referencedGroups(d: EditorDoc | null): Set<string>;
  syncPointerState(): void;
  renderStatus(): void;
  libraryPanel: LibraryPanel;
  renderSettings: RenderSettings;
  motion: ReturnType<typeof motionPanel>;
  pointerStudioTick(): boolean;
  alphaCanvasSize(): { w: number; h: number };
  modeIsPro(): boolean;
  isPointerStudioRecording(): boolean;

  // Timeline (page-timeline.ts)
  syncPlayButton(): void;
  syncTimeline(): void;
  resetTimelineRange(): void;
  renderKeyMarks(): void;
  tickTimeline(): void;
  setTlDockH(h: number): void;
  clearTlSel(): void;
  closeRecMenu(): void;
  openRecMenu(): void;
  pauseForStepping(): void;
  afterSeek(p: Promise<void>): void;
  seekLogged(p: Promise<void>): Promise<void>;

  // Workspace (page-workspace.ts)
  adoptProject(dir: DirHandle): void;
  releaseProject(): void;
  probeDirWritable(dir: DirHandle): void;
  saveDocument(): Promise<void>;
  saveProjectToLocalDir(): Promise<void>;
  scheduleAutosave(): void;
  flushAutosave(): Promise<boolean>;
  flushDraftSnapshot(force?: boolean): Promise<void>;
  renderSaveStatus(): void;
  syncExportButton(): void;
  renderExportMenu(): void;
  closeExportMenu(): void;
  closeRenderMenu(): void;
  closeSceneMenu(): void;
  applySceneSnap(json: string): void;
  runExport(id: string): Promise<void>;
  capturePreview(): Promise<Blob | null>;
  collectCurrent(preview: Blob | null, unreadable?: Set<string>): Promise<SaveFile[] | null>;
  currentDraftSlot(): string;
  requireProjectDir(purpose?: DirPurpose): Promise<DirHandle | null>;
  checkVirtualResume(): Promise<void>;
  checkDraftRecovery(): Promise<void>;

  // Tree (page-tree.ts)
  renderTree(): void;
  syncLayerTools(): void;
  treeNodeOf(id: string): LayerNode | null;
  groupSelected(): void;
  ungroupSelected(): void;
  setTreeQuery(q: string): void;
  setAllCollapsed(all: boolean): void;
  toggleIsolate(): void;
  batchTransform(dx: number, dy: number, factor?: number, degrees?: number, pivot?: string, alpha?: number): void;
  multiGroup(): HTMLElement;

  // Model (page-model.ts)
  modelGroup(node: LayerNode): HTMLElement;
  animLayersGroup(node: LayerNode): HTMLElement;
  animLayerEdit(label: string, node: LayerNode, mutate: (o: LayerNode["obj"]) => boolean): void;
  endAnimSolo(): void;
  modelTexGroup(node: LayerNode): HTMLElement | null;
  modelTexFile(node: LayerNode, mesh: number): Promise<string | null>;
  boneGroup(node: LayerNode): HTMLElement | null;
  dropBonePick(): void;
  clipsGroup(node: LayerNode): HTMLElement | null;
  attachGroup(node: LayerNode): HTMLElement | null;
  boneViewportCorners(layer: number | string): boolean;
  commitMdlEdit(
    layerId: number | string,
    label: string,
    slugTag: string,
    fail: "bn" | "cl" | "wp",
    edit: (bytes: Uint8Array) => Uint8Array | null,
    mutate?: (obj: SceneObject) => void,
    jsonEdit?: (json: Record<string, unknown>) => void,
  ): Promise<boolean>;
  applyBoneEdit(layerId: number | string, e: BoneEdit, boneName: string, clipName: string): Promise<boolean>;

  // FX (page-fx.ts)
  fxTitle(d: import("./effects").EffectDef): string;
  canHaveEffects(n: LayerNode): boolean;
  objEdit(label: string, id: number | string, mutate: (o: LayerNode["obj"]) => boolean): void;
  objEditOk(label: string, id: number | string, mutate: (o: LayerNode["obj"]) => boolean): boolean;
  effectsGroup(node: LayerNode): HTMLElement;
  containerGroup(node: LayerNode): HTMLElement;
  particleFileSection(node: LayerNode, editable: boolean): HTMLElement;
  applyParticleBytes(path: string, bytes: Uint8Array): void;
  forgetDerivedOverlayCaches(): void;
  forgetFxFile(name: string): void;

  // Inspector (page-inspector.ts)
  renderInspector(): void;
  editGroup(node: LayerNode): HTMLElement;
  objPropsGroup(node: LayerNode): HTMLElement;
  animGroup(node: LayerNode): HTMLElement;
  textGroup(node: LayerNode): HTMLElement;
  lightGroup(node: LayerNode): HTMLElement;
  cameraGroup(node: LayerNode): HTMLElement;
  particleGroup(node: LayerNode): HTMLElement;
  soundGroup(node: LayerNode): HTMLElement;
  bindingsGroup(node: LayerNode): HTMLElement;
  scriptsGroup(node: LayerNode): HTMLElement;
  addText(preset: string): void;
  addContainer(kind?: "container" | "post"): void;
  addTransparent(width: number, height: number): void;
  addKindLayer(kind: "light" | "camera"): void;
  addParticle(preset: string): void;
  addSoundFiles(files: File[]): Promise<void>;
  textEdit(node: LayerNode, field: string, fonts: string[], mutate: (o: LayerNode["obj"]) => boolean): Promise<void>;
  objEditOkAnim(node: LayerNode, field: string, name: string, mutate: (o: LayerNode["obj"]) => boolean): boolean;
  stopPreview(): void;
  refreshScriptIssues(): void;
  seekToKey(t: number): Promise<void>;
  writePlayheadKeys(o: LayerNode["obj"], keyed: Partial<Record<AnimField, number[]>>, t: number): void;
  keyEdit(node: LayerNode, keyed: Partial<Record<AnimField, number[]>>): void;
  canAnimate(n: LayerNode): boolean;
  nowTime(): number;
  previewProp(p: import("./userprops").PropView, value: unknown): void;
  propValueControl(p: import("./userprops").PropView, editable: boolean, test?: (value: unknown) => void): HTMLElement;
  scriptDrafts: Map<string, string>;
  clearUiDock(): void;
  kvGroup?: typeof kvGroup;
  stockFonts?(): string[];
}

const noop = () => {};

export const host: PageHost = Object.assign(
  {
    rigging: null,
    modelMod: null,
    fxMod: null,
  } as PageHost,
  {
    dropBonePick: noop,
    endAnimSolo: noop,
    animLayerEdit: noop,
  },
);

export function registerHost<K extends keyof PageHost>(entries: Pick<PageHost, K>): void {
  Object.assign(host, entries);
}
