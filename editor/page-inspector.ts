/**
 * editor/page-inspector —— 检视器与图层创建（面板渲染 / 变换与关键帧 / 文字与脚本属性 / 粒子 / 音频 / 光源与相机 / 用户属性与绑定）。
 */

import { tr } from "./ui/studio";
import { SYSTEM_FONT_FAMILIES, checkSceneScript, type EditorLayerProps } from "../renderer/src/api/editor";
import { getLang } from "../bench/i18n";
import { createElementAudioSource, type ElementAudioSource } from "./audio-live";
import { et, hasText } from "./i18n";
import { fieldTools, numberTools } from "./ui/field-tools";
import { type EditableField } from "./field-capabilities";
import { layerNameOf } from "./create";
import { textOf } from "./core";
import { createLayerOfKind } from "./layer-kinds";
import { objFieldNoteKey, objFieldStates, objFieldText, setObjField, setObjFieldText, type ObjFieldSpec } from "./objprops";
import { LIGHT_TYPES, getCameraFields, getLightFields, setCameraField, setLightField, type CameraField, type LightField } from "./objlayers";
import { DEFAULT_INSPECTOR_TAB, INFO_INSPECTOR_TAB, groupsFor, inspectorGroups, inspectorTabs, puppetTools, tabOf, type InspectorTab } from "./inspector";
import { createSettings } from "./services/settings";
import { SCRIPT_LIFECYCLES, addableTargets, removeScript, scriptSlots, scriptTemplate, setScript, type ScriptLifecycle } from "./scripts";
import { FONT_FILE_RE, H_ALIGNS, MAX_TEXT_PADDING, MAX_TEXT_ROWS, MAX_TEXT_SIZE, MAX_TEXT_WIDTH, SYSTEM_FONTS, V_ALIGNS, addTextLayer, fontLabel, fontPathOf, getTextFields, isBoundText, isFontFile, isScriptedText, isSystemFont, referencedFonts, refitTextBox, setTextField, setTextValue, textValue, type TextField, type TextFields, type TextPreset } from "./text";
import { addableTextScriptProps, declaredTextScriptProps, removeTextScriptProp, setTextScriptProp, textScriptPropRows } from "./text-script-props";
import { PARTICLE_PARAMS, PARTICLE_RANGES, addParticleLayer, getParticleParams, particleLayerFiles, particlePathOf, particleSlug, referencedParticles, setParticleColor, setParticleParam, type ParticleParam, type ParticlePreset } from "./particles";
import { MAX_SOUND_TIME, PLAYBACK_MODES, addSoundLayer, getSoundFields, isAudioFile, referencedSounds, replaceSoundFile, setSoundField, soundLabel, soundPathOf, type SoundField, type SoundFields } from "./sound";
import { ANIM_MODES, animFieldsForKind, baseValue, copyKeysAt, disableAnim, enableAnim, frameAt, getAnim, isAnimated, pasteKeysAt, removeKey, setAnimOption, setKey, setSmooth, type AnimField, type AnimMode, type KeyClip } from "./keyframes";
import { PROP_TYPES, bindProp, bindableFor, bindingOf, coerceValue, declareProp, formatComboOptions, isValidPropName, listProps, parseComboOptions, propOf, removeProp, setComboOptions, setPropText, setPropValue, setSliderRange, unbindProp, type PropType, type PropView } from "./userprops";
import { TRANSPARENT_LAYER_MAX, addContainerLayer, addTransparentLayer } from "./container";
import { findNode, sceneResolution, unwrap, type EditorDoc, type LayerNode } from "./doc";
import { pickProps, type Patch } from "./history";
import { canPickDirectory } from "./save";
import { virtualIdOf } from "./vdir";
import { $, RAD, colorCss, ed, fmtTime, fromHex, host, kvGroup, note, registerHost, toHex } from "./page-context";
import { isVideoNode, setProjectVideo, videoProjectGroup } from "./page-import";

function objEditOkAnim(node: LayerNode, field: string, name: string, mutate: (o: LayerNode["obj"]) => boolean): boolean {
  let ok = false;
  host.animLayerEdit(et("log.animLayerEdited", { layer: host.nodeName(node.id), name, field: et(field) }), node, (o) => (ok = mutate(o)));
  return ok;
}

function rawGroup(obj: unknown): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.raw");
  const pre = document.createElement("pre");
  pre.className = "ed-insp-raw";
  pre.textContent = JSON.stringify(obj, null, 2);
  group.append(h, pre);
  return group;
}

/**
 * 可编辑的变换 / 外观表单。数值框 input 时实时热改（不入栈），change 时以
 * 获得焦点那一刻的值为 before 入撤销栈 —— 拖滑条、连按方向键都只记一条。
 */
function decorateField(label: HTMLElement, node: LayerNode, field: EditableField) {
  const read = () => (field === "text" ? textValue(node.obj) : liveValue(node, field));
  fieldTools(label, node, field, {
    editable: !!ed.editor && !!ed.doc?.scene && !!ed.current?.assets && !host.isLocked(node.id),
    read,
    canKey: canAnimate(node),
    create() {
      const spec = bindableFor(node.kind).find((b) => b.field === field);
      if (!spec || !ed.doc) return;
      const name = window.prompt(et("field.name"), field + "_" + node.id)?.trim();
      if (!name) return;
      if (!isValidPropName(ed.doc, name)) {
        window.alert(et("field.invalid"));
        return;
      }
      const value = read();
      const type = spec.types[0];
      host.structEdit(et("field.create"), (d) => {
        const prop = declareProp(d, name, type);
        if (!prop) return;
        if (typeof value === "string") prop.value = value;
        else if (type === "color") prop.value = value.join(" ");
        else if (type === "bool") prop.value = !!value[0];
        else {
          prop.value = value[0];
          prop.min = field === "pointsize" ? 1 : Math.min(0, value[0]);
          prop.max = field === "pointsize" ? Math.max(120, value[0]) : Math.max(field === "scale" ? 2 : 1, value[0]);
          prop.step = field === "pointsize" ? 0.1 : 0.01;
        }
        if (!bindProp(d, node.obj, field, name)) {
          removeProp(d, name);
          return;
        }
        return node.id;
      });
    },
    applyClip(animation) {
      if (field === "text") return;
      host.objEdit(et("field.useClip"), node.id, (o) => {
        if (!isAnimated(o, field) && !enableAnim(o, field, baseValue(o, field))) return false;
        (o[field] as { animation: unknown }).animation = animation;
        return true;
      });
    },
    key() {
      if (field === "text" || !canAnimate(node)) return;
      const value = liveValue(node, field);
      if (isAnimated(node.obj, field)) return keyEdit(node, { [field]: value });
      const frame = Math.round(nowTime() * 30);
      host.objEdit(et("log.animOn", { layer: host.nodeName(node.id), field: et(ANIM_LABEL[field]) }), node.id, (o) => {
        if (!enableAnim(o, field, value, { length: Math.max(90, frame + 1) })) return false;
        if (frame > 0) setKey(o, field, frame, value);
        return true;
      });
    },
    write(value) {
      if (field === "text") {
        void textEdit(node, "tx.content", [getTextFields(node.obj).font], (o) => setTextValue(o, String(value ?? "")));
        return;
      }
      const v = Array.isArray(value) ? value : baseValue({}, field);
      if (isAnimated(node.obj, field)) return keyEdit(node, { [field]: v });
      if (field === "pointsize" || field === "maxwidth") {
        void textEdit(node, ANIM_LABEL[field], [getTextFields(node.obj).font], (o) => setTextField(o, field, v[0]));
        return;
      }
      host.edit(node.id, { [field]: field === "visible" ? !!v[0] : v.length === 1 ? v[0] : v });
      renderInspector();
      host.renderTree();
    },
    logic(script) {
      ed.inspTab = "logic";
      renderInspector();
      const target =
        ed.inspectorEl.querySelector<HTMLElement>(
          script ? `.ed-script[data-target="${field}"] textarea, #script-add` : `[data-bind="${field}"]`,
        ) ?? ed.inspectorEl.querySelector<HTMLElement>(".ed-bindings");
      if (script && target instanceof HTMLSelectElement) target.value = field;
      target?.scrollIntoView({ block: "center" });
      target?.focus();
    },
  });
}

function editGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.edit");
  group.appendChild(h);
  if (!ed.editor) {
    group.appendChild(note(et("insp.noEdit")));
    return group;
  }
  const id = node.id;
  const props = ed.editor.getLayerProps(Number(id));
  if (!props) {
    group.appendChild(note(et("insp.notLive")));
    return group;
  }
  const form = document.createElement("fieldset");
  form.className = "ed-form";
  form.disabled = host.isLocked(id);
  let before: EditorLayerProps | null = null;
  form.addEventListener("focusin", () => {
    before = ed.editor?.getLayerProps(Number(id)) ?? null;
  });
  const live = (patch: Patch) => void host.applyPatch(id, patch);
  const done = (keys: Array<keyof EditorLayerProps>) => {
    const after = ed.editor?.getLayerProps(Number(id));
    if (!before || !after) return;
    host.commit({ id, name: host.nodeName(id), before: pickProps(before, keys), after: pickProps(after, keys) });
    before = after;
  };
  const label = (key: string, field?: EditableField) => {
    const l = document.createElement("label");
    l.textContent = et(key);
    if (field) decorateField(l,node,field);
    form.appendChild(l);
  };
  label("f.name");
  const nameInp = document.createElement("input");
  nameInp.type = "text";
  nameInp.className = "span3";
  nameInp.dataset.field = "name";
  nameInp.value = node.name;
  nameInp.placeholder = `#${id}`;
  nameInp.disabled = !host.canRename(id);
  nameInp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") nameInp.blur();
    else if (e.key === "Escape") {
      nameInp.value = node.name;
      nameInp.blur();
    }
  });
  nameInp.addEventListener("change", () => {
    if (!host.renameLayer(id, nameInp.value)) nameInp.value = node.name;
  });
  form.appendChild(nameInp);
  const vecRow = (key: string, field: "origin" | "scale" | "angles", scale = 1, step = "1") => {
    label(key,field);
    const inputs: HTMLInputElement[] = [];
    for (let i = 0; i < 3; i++) {
      const inp = document.createElement("input");
      inp.type = "number";
      inp.step = step;
      inp.value = fmtNum(props[field][i] / scale);
      inp.title = ["x", "y", "z"][i];
      inp.addEventListener("input", () => {
        const v = inputs.map((x) => Number(x.value) * scale) as [number, number, number];
        if (v.every(Number.isFinite)) live({ [field]: v });
      });
      inp.addEventListener("change", () => done([field]));
      numberTools(inp);
      inputs.push(inp);
      form.appendChild(inp);
    }
  };
  vecRow("f.origin", "origin");
  vecRow("f.scale", "scale", 1, "0.01");
  vecRow("f.angleDeg", "angles", RAD, "1");

  label("f.alpha","alpha");
  const alphaBox = document.createElement("div");
  alphaBox.className = "span3";
  const alpha = document.createElement("input");
  alpha.type = "range";
  alpha.min = "0";
  alpha.max = "1";
  alpha.step = "0.01";
  alpha.value = String(props.alpha);
  const alphaVal = document.createElement("span");
  alphaVal.className = "ed-val";
  alphaVal.textContent = fmtNum(props.alpha);
  alpha.addEventListener("input", () => {
    alphaVal.textContent = fmtNum(Number(alpha.value));
    live({ alpha: Number(alpha.value) });
  });
  alpha.addEventListener("change", () => done(["alpha"]));
  alphaBox.append(alpha, alphaVal);
  form.appendChild(alphaBox);

  if (node.kind === "image") {
    label("f.brightness","brightness");
    const brightness = document.createElement("input");
    brightness.className = "span3";
    brightness.type = "number";
    brightness.min = "0";
    brightness.step = ".01";
    brightness.value = fmtNum(props.brightness);
    numberTools(brightness);
    brightness.oninput = () => {
      if (Number.isFinite(brightness.valueAsNumber) && brightness.valueAsNumber >= 0) live({brightness:brightness.valueAsNumber});
    };
    brightness.onchange = () => done(["brightness"]);
    form.append(brightness);
  }

  label("f.color","color");
  const colorBox = document.createElement("div");
  colorBox.className = "span3";
  const color = document.createElement("input");
  color.type = "color";
  color.value = toHex(props.color);
  const colorVal = document.createElement("span");
  colorVal.className = "ed-val";
  colorVal.textContent = props.color.map(fmtNum).join(" ");
  color.addEventListener("input", () => {
    const c = fromHex(color.value);
    colorVal.textContent = c.map(fmtNum).join(" ");
    live({ color: c });
  });
  color.addEventListener("change", () => done(["color"]));
  colorBox.append(color, colorVal);
  form.appendChild(colorBox);

  label("f.visible","visible");
  const visBox = document.createElement("div");
  visBox.className = "span3";
  const vis = document.createElement("input");
  vis.type = "checkbox";
  vis.checked = props.visible;
  vis.addEventListener("change", () => {
    host.edit(id, { visible: vis.checked });
    host.renderTree();
  });
  visBox.appendChild(vis);
  form.appendChild(visBox);

  group.appendChild(form);
  const hint = document.createElement("p");
  hint.className = "ed-hint";
  hint.textContent = et(host.isLocked(id) ? "insp.locked" : "insp.editHint");
  group.appendChild(hint);
  return group;
}


const pageFonts = new Map<string, Promise<string | null>>();
/** 工程字体路径 → 已就绪的族名（量字同步读） */
const pageFontFamily = new Map<string, string>();
const measureCtx = document.createElement("canvas").getContext("2d")!;

function bytesKey(b: Uint8Array): string {
  let h = 0x811c9dc5;
  const step = Math.max(1, b.length >> 10);
  for (let i = 0; i < b.length; i += step) h = Math.imul(h ^ b[i], 0x01000193);
  return `${b.length}:${(h >>> 0).toString(36)}`;
}

/** 工程字体装进页面（量盒用）；读不到 / 坏字体时量字回落 sans-serif */
async function ensurePageFont(path: string): Promise<void> {
  if (!path || isSystemFont(path) || !ed.overlay) return;
  const bytes = await ed.overlay.read(path).catch(() => null);
  if (!bytes) return;
  const key = `${path}|${bytesKey(bytes)}`;
  let p = pageFonts.get(key);
  if (!p) {
    p = (async () => {
      const fam = `wwgl-ed-font-${pageFonts.size}`;
      try {
        const ff = new FontFace(fam, bytes.slice().buffer);
        await ff.load();
        document.fonts.add(ff);
        return fam;
      } catch (e) {
        host.log(et("log.fontFailed", { name: path, msg: (e as Error).message }), "warn");
        return null;
      }
    })();
    pageFonts.set(key, p);
  }
  const fam = await p;
  if (fam) pageFontFamily.set(path, fam);
  else pageFontFamily.delete(path);
}

function measureText(text: string, font: string, px: number): number {
  const sys = SYSTEM_FONT_FAMILIES[font.toLowerCase()];
  const fam = sys ?? (pageFontFamily.has(font) ? `"${pageFontFamily.get(font)}"` : "");
  measureCtx.font = `${px}px ${fam ? `${fam}, ` : ""}sans-serif`;
  return measureCtx.measureText(text).width;
}

function addText(preset: TextPreset) {
  if (!ed.doc?.scene || !ed.overlay || ed.doc.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  const name = et(`text.${preset}`);
  host.structEdit(et("log.textAdded", { name }), (d) => addTextLayer(d, preset, name, et("text.defaultValue"), measureText) ?? undefined);
}

/**
 * 添加容器层 / 全屏后期层（M5 A12）：走结构编辑（可撤销、整场景重挂）。
 * 尺寸跟着画布走，但**写的是 `size` 而不是拿 `scale` 顶**（M5 补 A12b 修正）：
 *   · 容器 quad 的世界尺寸 = `size × scale`（renderer.js 的 layerModelMatrix），写
 *     `size: "W H"` + `scale: "1 1 1"` 与 WE 工程里那些内联容器同形；
 *   · 更要紧的是**两块 FBO 都只认 size**：子层合成图 `renderContainerGroup` 用
 *     `container.size` 开 FBO（此前 no-size ⇒ 1×1，挂在容器上的效果作用在 1 像素上），
 *     容器自己的效果画布也用 `layer.size`（renderer.js 的 contentW/H）。
 * 后期层由引擎按 general.orthogonalprojection 覆盖尺寸，这里的值只是工程里的可读初值。
 */
function addContainer(kind: "container" | "post" = "container") {
  if (!ed.doc?.scene || !ed.overlay || ed.doc.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  const res = sceneResolution(ed.doc.scene) ?? { w: 1920, h: 1080 };
  const name = et(`ctr.${kind}`);
  host.structEdit(et("log.containerAdded", { name }), (d) => {
    const r = sceneResolution(d.scene) ?? res;
    return (
      addContainerLayer(d, {
        kind,
        name,
        origin: `${Math.round(r.w / 2)} ${Math.round(r.h / 2)} 0`,
        size: `${Math.round(r.w)} ${Math.round(r.h)}`,
        scale: "1 1 1",
        // 空容器 + 效果要能读到已经渲染好的背板，直通默认开（引擎 layerWantsPreserveBackdrop 之外的第二重保险）
        passthrough: true,
      }) ?? undefined
    );
  });

}

/**
 * 透明层（M5 补 A12b）：自定义尺寸的空效果画布。
 *
 * 它的价值全在「尺寸」上：块本身透明（引擎 srcTex = transparentTex，没有任何纹理），
 * 所以加完在画面上是看不见的，必须接着挂效果 —— 也正因为看不见，尺寸只能在加层前问。
 * 默认值取当前画布尺寸（全屏效果画布是常见用法），对话框里的「取画布大小」用来回到全屏。
 */
const alphaDlgEl = $<HTMLDialogElement>("#alpha-dlg");
const alphaWEl = $<HTMLInputElement>("#alpha-w");
const alphaHEl = $<HTMLInputElement>("#alpha-h");
const alphaOkEl = $<HTMLButtonElement>("#alpha-ok");
const alphaSize = (): { w: number; h: number } | null => {
  const w = Math.round(Number(alphaWEl.value));
  const h = Math.round(Number(alphaHEl.value));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return null;
  return { w: Math.min(w, TRANSPARENT_LAYER_MAX), h: Math.min(h, TRANSPARENT_LAYER_MAX) };
};
const syncAlphaOk = () => {
  alphaOkEl.disabled = !alphaSize();
};
for (const el of [alphaWEl, alphaHEl]) el.addEventListener("input", syncAlphaOk);
const alphaCanvasSize = () => sceneResolution(ed.doc?.scene ?? null) ?? { w: 1920, h: 1080 };
$("#alpha-canvas").onclick = () => {
  const r = alphaCanvasSize();
  alphaWEl.value = String(Math.round(r.w));
  alphaHEl.value = String(Math.round(r.h));
  syncAlphaOk();
};
$("#alpha-cancel").onclick = () => alphaDlgEl.close();
alphaOkEl.onclick = () => {
  const s = alphaSize();
  if (!s) return;
  alphaDlgEl.close();
  addTransparent(s.w, s.h);
};
alphaDlgEl.addEventListener("click", (e) => {
  if (e.target === alphaDlgEl) alphaDlgEl.close();
});
alphaDlgEl.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.isComposing) return;
  e.preventDefault();
  if (!alphaOkEl.disabled) alphaOkEl.click();
});

export function openAlphaDialog() {
  if (!ed.doc?.scene || !ed.overlay || ed.doc.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  const r = alphaCanvasSize();
  alphaWEl.value = String(Math.round(r.w));
  alphaHEl.value = String(Math.round(r.h));
  syncAlphaOk();
  if (alphaDlgEl.open) return; // 防御：showModal 在已打开的 dialog 上会抛 InvalidStateError
  alphaDlgEl.showModal();
  alphaWEl.focus();
  alphaWEl.select();
}

/** 真正加层：走结构编辑（可撤销、整场景重挂），返回值即新层 id ⇒ 加完即选中，接着就能挂效果 */
function addTransparent(width: number, height: number) {
  if (!ed.doc?.scene || !ed.overlay || ed.doc.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  const name = et("alpha.defaultName");
  host.structEdit(et("log.alphaAdded", { name, w: width, h: height }), (d) => {
    const r = sceneResolution(d.scene) ?? { w: 1920, h: 1080 };
    return (
      addTransparentLayer(d, {
        name,
        width,
        height,
        origin: `${Math.round(r.w / 2)} ${Math.round(r.h / 2)} 0`,
      }) ?? undefined
    );
  });
}

/**
 * M4 A6：light / camera 图层的新建入口。
 * 唯一路径是 layer-kinds.ts 的 `createLayerOfKind` —— 也就是 `LayerKindDef.create`
 * 这个字段的生产消费点；工具条按钮因此让「create 被消费」成为可断言的事实，
 * 而不是另写一份构造逻辑（verify-editor 的 LIGHT-CAM 段用去掉 create 的变异源码做红测）。
 */
function addKindLayer(kind: "light" | "camera") {
  if (!ed.doc?.scene || !ed.overlay || ed.doc.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  const name = et(kind === "camera" ? "layer.defaultCamera" : "layer.defaultLight");
  const label = et(kind === "camera" ? "log.addedCamera" : "log.addedLight", { name });
  host.structEdit(label, (d) => createLayerOfKind(kind, d, { name }) ?? undefined);

}

/** 文字字段的一次可撤销编辑：先装好要量的字体，改完按内容回填盒子 */
async function textEdit(node: LayerNode, field: string, fonts: string[], mutate: (o: LayerNode["obj"]) => boolean) {
  const target = ed.doc;
  await Promise.all(fonts.map(ensurePageFont));
  if (ed.doc !== target) return;
  host.objEdit(et("log.textEdited", { layer: host.nodeName(node.id), field: et(field) }), node.id, (o) => {
    if (!mutate(o)) return false;
    refitTextBox(o, measureText);
    return true;
  });
}

/** 字体下拉里列出的工程字体：文档引用的 + 来源 / 叠加层里的 fonts/*.ttf|otf */
function projectFonts(cur: string): string[] {
  const out = new Set(referencedFonts(ed.doc));
  for (const n of ed.overlay?.list() ?? []) if (FONT_FILE_RE.test(n)) out.add(n);
  for (const f of ed.overlay?.added() ?? []) if (FONT_FILE_RE.test(f.name)) out.add(f.name);
  if (cur && !isSystemFont(cur)) out.add(cur);
  return [...out].sort();
}

const inFontEl = $<HTMLInputElement>("#in-font");
let fontPickFor: number | string | null = null;
inFontEl.onchange = async () => {
  const file = inFontEl.files?.[0];
  inFontEl.value = "";
  const id = fontPickFor;
  fontPickFor = null;
  const node = ed.doc && id !== null ? findNode(ed.doc.roots, id) : null;
  if (!file || !node || !ed.overlay || !isFontFile(file)) return;
  const listed = new Set(ed.overlay.list());
  const path = fontPathOf(file.name, (p) => ed.overlay!.has(p) || listed.has(p));
  if (!path) return;
  ed.overlay.put(path, new Uint8Array(await file.arrayBuffer()), path);
  host.log(et("log.fontImported", { path }));
  await textEdit(node, "tx.font", [path], (o) => setTextField(o, "font", path));
};

/** 该文字层的脚本源码（引擎 parse.js:492 读 `text.script`，只有字符串才算脚本） */
function textScriptOf(o: LayerNode["obj"]): string | null {
  const t = o.text;
  if (!t || typeof t !== "object" || Array.isArray(t)) return null;
  const s = (t as { script?: unknown }).script;
  return typeof s === "string" ? s : null;
}

/**
 * 颜色 / 向量属性的分量 **token（原样文本，不重排、不格式化）**。
 * 引擎 text.js:836-857 coerceVec3Prop：addColor / addVec* 的字符串按 2..4 个空格 / 逗号分隔的
 * 有限数强转 Vec3（缺位补 0）—— 所以这里收 2..4 个，多于 4 个 / 含非数一律不认（不猜）。
 */
const fmtNum = (v: number) => String(Math.round(v * 1000) / 1000);
function spPropColorTokens(v: unknown): string[] | null {
  if (typeof v !== "string") return null;
  const tokens = v
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  if (tokens.length < 2 || tokens.length > 4) return null;
  return tokens.every((t) => Number.isFinite(Number(t))) ? tokens : null;
}

/**
 * 控件可接管的 RGB（前 3 分量）。
 * **只有 3 / 4 分量的作者值才算可接管**：2 分量的含义（例如 xy、uv）引擎交给脚本解释，
 * 编辑器猜不出来 —— 硬按 hex 写回会把「2 分量」静默改成「3 分量」，属于改作者数据，
 * 所以 2 分量与不可解析值一样走「只读 + 不支持形状」。
 */
function spPropRgb(v: unknown): [number, number, number] | null {
  const tokens = spPropColorTokens(v);
  if (!tokens || tokens.length < 3) return null;
  return [Number(tokens[0] ?? 0), Number(tokens[1] ?? 0), Number(tokens[2] ?? 0)];
}

/**
 * 用控件产出的前 3 分量替换作者值的前 3 位，**其余分量逐字接回**（task-10）。
 * 例：`spColorWrite(["0.2","0.4","0.8","0.500"], [1,0,0]) === "1 0 0 0.500"`。
 * 分隔符统一空格（引擎两者都收），保留下来的第 4 个分量原小数位一字不改 —— 不丢作者数据。
 */
function spColorWrite(tokens: readonly string[], rgb: readonly number[]): string {
  return [fmtNum(rgb[0] ?? 0), fmtNum(rgb[1] ?? 0), fmtNum(rgb[2] ?? 0), ...tokens.slice(3)].join(" ");
}

const spAsBool = (v: unknown) => v === true || v === 1 || v === "true";
const spNumberText = (v: unknown) => (typeof v === "number" ? fmtNum(v) : String(v ?? ""));
/** 值的只读预览：字符串原样，其余走 JSON（对象 / null 也看得见形状） */
const spPreview = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (v === undefined) return "";
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
};

/**
 * 新增一条属性时的初值：脚本声明里的默认值优先 —— 与引擎 declaredDefault（text.js:820-832）
 * 同一口径（addCombo 省略 value 时取 options[0].value）；声明里没有默认值就按类型给中性值。
 */
function scriptPropSeed(ob: LayerNode["obj"], key: string): unknown {
  const decls = declaredTextScriptProps(textScriptOf(ob));
  const d = decls.find((x) => x.name === key) ?? decls.find((x) => x.name.toLowerCase() === key.toLowerCase());
  if (d && d.hasDefault) return d.defaultValue;
  if (!d) return "";
  if (d.kind === "number") return 0;
  if (d.kind === "bool") return false;
  if (d.kind === "color") return "1 1 1";
  if (d.kind === "combo") return d.options?.[0]?.value ?? "";
  return "";
}

/**
 * 文字脚本属性面板（task-7）：把 scene.json 的 `text.scriptproperties` 摆成可编辑行。
 *
 * 引擎读点（改口径时与这里同步）：
 *   · parse.js:493 `textScriptProps: o.text.scriptproperties || null` —— 容器键只认小写；
 *   · text.js:994 脚本 `addX({ name })` 用**精确 `in`** 判 spValues 有没有这个键 ——
 *     所以键名匹配交给 text-script-props.ts 的大小写不敏感命中、写回作者原拼写，
 *     绝不新建小写重复键（建了就落在引擎读的另一个槽位上）；
 *   · text.js:808 propValue 容错 `{ user, value }`：值可以带包装，只改 `.value`（铁律②）；
 *   · text.js:826-830 脚本省略 value 时用声明里的默认值（addCombo 取 options[0].value）；
 *   · text.js:836-857 颜色属性只认 2..4 个空格 / 逗号分隔的数（addColor / addVec* 的强转）。
 *
 * 读写判断一条都不在这里做：全部经 text-script-props.ts（纯数据层，独立判据 + 变异红测）。
 * 这里只负责「按 kind 选控件」「一条改动 = 一步撤销（textEdit → objEdit，同 A13 的 numRow）」
 * 与「脚本有默认值 / 引擎会读但脚本未声明」的标注。
 */
function textScriptSection(node: LayerNode, editable: boolean): HTMLElement | null {
  const o = node.obj;
  const rows = textScriptPropRows(o, textScriptOf);
  const addable = addableTextScriptProps(o, textScriptOf);
  if (!rows.length && !addable.length) return null;
  const box = document.createElement("div");
  box.className = "ed-inline-fx";
  box.dataset.scriptprops = String(node.id);
  const head = document.createElement("div");
  head.className = "ed-inline-fx-title";
  head.textContent = et("tx.scriptprops");
  box.appendChild(head);
  const form = document.createElement("div");
  form.className = "ed-fx-params";
  box.appendChild(form);

  const font = getTextFields(o).font;
  // 一条改动 = 一步撤销：textEdit → objEdit（与 A13 的 numRow / timeRow 同一条通道）。
  // field 传作者原键名 —— 属性名是作者数据而不是界面文案（et 对未知键回落键名本身）。
  const edit = (key: string, v: unknown) =>
    void textEdit(node, key, [font], (ob) => setTextScriptProp(ob, key, v));

  const spTag = (key: string, title?: string) => {
    const s = document.createElement("span");
    s.className = "ed-tag";
    s.textContent = et(key);
    if (title) s.title = title;
    return s;
  };

  for (const r of rows) {
    const label = document.createElement("label");
    label.textContent = r.key;
    const cell = document.createElement("div");
    cell.className = "ed-fx-param";
    cell.dataset.scriptprop = r.key;
    cell.dataset.kind = r.kind;
    let el: HTMLInputElement | HTMLSelectElement;

    if (r.kind === "bool") {
      const inp = document.createElement("input");
      inp.type = "checkbox";
      inp.checked = spAsBool(r.value);
      inp.addEventListener("change", () => edit(r.key, inp.checked));
      el = inp;
    } else if (r.kind === "number") {
      const inp = document.createElement("input");
      inp.type = "number";
      inp.step = "any";
      inp.value = spNumberText(r.value);
      inp.addEventListener("change", () => {
        const n = Number(inp.value);
        // 引擎（text.js:808）把值原样交给脚本，范围由脚本自己判：这里只挡「不是数」的输入
        if (inp.value.trim() === "" || !Number.isFinite(n)) inp.value = spNumberText(r.value);
        else edit(r.key, n);
      });
      el = inp;
    } else if (r.kind === "color") {
      const inp = document.createElement("input");
      inp.type = "color";
      // 3 / 4 分量才给控件接管；2 分量与不可解析值只读（理由见 spPropRgb 注释）
      const rgb = spPropRgb(r.value);
      const tokens = spPropColorTokens(r.value);
      inp.value = toHex(rgb ?? [1, 1, 1]);
      if (!rgb) {
        // 值不是引擎认得的 3 / 4 分量颜色串（text.js:836-857）：只读展示，免得一次点击把作者
        // 原值换成一个「看起来等价」的写法 —— 不认得就别写（铁律④的精神）
        inp.disabled = true;
        inp.title = et("tx.scriptprop.colorPartial");
      }
      inp.addEventListener("change", () => {
        const [cr, cg, cb] = fromHex(inp.value);
        // 第 4 个分量（alpha 等）逐字接回：引擎收 2..4 个分量，写回吃掉它 = 丢作者数据（task-10）
        edit(r.key, spColorWrite(tokens ?? [], [cr, cg, cb]));
      });
      el = inp;
    } else if (r.kind === "combo" && r.options && r.options.length > 0) {
      const opts = r.options;
      const sel = document.createElement("select");
      const hit = opts.findIndex((op) => op.value === r.value);
      if (hit < 0) {
        // 当前值不在脚本声明的选项里：原样列一条并选中 —— 不收敛、不谎报（数据层同口径）。
        // 合成项的 value 用 "-1"：下拉里真实选项的 value 是**下标字符串**（>= 0），不是脚本值，
        // 所以 "-1" 不可能撞车（task-10 第 4 条：查过之后判定不需要额外标记）。
        const cur = document.createElement("option");
        cur.value = "-1";
        cur.textContent = spPreview(r.value);
        sel.appendChild(cur);
      }
      opts.forEach((op, i) => {
        const op2 = document.createElement("option");
        op2.value = String(i);
        op2.textContent = op.label !== undefined ? op.label : spPreview(op.value);
        sel.appendChild(op2);
      });
      sel.value = hit < 0 ? "-1" : String(hit);
      sel.addEventListener("change", () => {
        const i = Number(sel.value);
        if (i < 0) return; // 选中「当前值」那条：什么也不改，撤销栈里不留空步
        edit(r.key, opts[i].value);
      });
      el = sel;
    } else if (r.kind === "string") {
      const inp = document.createElement("input");
      inp.type = "text";
      inp.value = typeof r.value === "string" ? r.value : spPreview(r.value);
      inp.addEventListener("change", () => edit(r.key, inp.value));
      el = inp;
    } else {
      // unknown：值的类型判不出来（既不是声明过的 5 种 add*，也不是 number/bool/string）。
      // 只读展示，不猜、不写 —— 猜一个形状写回去就是覆盖作者数据
      const inp = document.createElement("input");
      inp.type = "text";
      inp.value = spPreview(r.value);
      inp.readOnly = true;
      inp.title = et("tx.scriptprop.unknown");
      el = inp;
    }

    el.disabled = el.disabled || !editable;
    cell.appendChild(el);
    if (r.declared && r.hasDefault) cell.appendChild(spTag("tx.scriptprop.declared", et("tx.scriptprop.hint")));
    else if (!r.declared) cell.appendChild(spTag("tx.scriptprop.undeclared", et("tx.scriptprop.hint")));
    if (r.wrapped) cell.appendChild(spTag("tx.scriptprop.wrapped"));

    const del = document.createElement("button");
    del.type = "button";
    del.className = "ed-btn ed-btn-sm";
    del.textContent = et("tx.scriptprop.del");
    del.disabled = !editable;
    del.addEventListener("click", () =>
      host.objEdit(et("log.scriptPropRemoved", { layer: host.nodeName(node.id), key: r.key }), node.id, (ob) =>
        removeTextScriptProp(ob, r.key),
      ),
    );
    cell.appendChild(del);
    form.append(label, cell);
  }

  if (addable.length > 0) {
    if (rows.length === 0) box.appendChild(note(et("tx.scriptprop.none")));
    const addRow = document.createElement("div");
    addRow.className = "ed-fx-param";
    const sel = document.createElement("select");
    sel.dataset.scriptpropAdd = String(node.id);
    const ph = document.createElement("option");
    ph.value = "";
    ph.textContent = et("tx.scriptprop.pick");
    sel.appendChild(ph);
    for (const k of addable) {
      const op = document.createElement("option");
      op.value = k;
      op.textContent = k;
      sel.appendChild(op);
    }
    sel.disabled = !editable;
    const add = document.createElement("button");
    add.type = "button";
    add.className = "ed-btn ed-btn-sm";
    add.textContent = et("tx.scriptprop.add");
    add.disabled = !editable;
    add.addEventListener("click", () => {
      const key = sel.value;
      if (!key) return;
      host.objEdit(et("log.scriptPropAdded", { layer: host.nodeName(node.id), key }), node.id, (ob) =>
        setTextScriptProp(ob, key, scriptPropSeed(ob, key)),
      );
      sel.value = "";
    });
    addRow.append(sel, add);
    box.appendChild(addRow);
  }
  box.appendChild(note(et("tx.scriptprop.hint")));
  return box;
}

function textGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-text";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.text");
  group.appendChild(h);
  const editable = !!ed.doc?.scene && !!ed.overlay && !host.isLocked(node.id);
  const o = node.obj;
  const f = getTextFields(o);
  const scripted = isScriptedText(o);
  const form = document.createElement("div");
  form.className = "ed-fx-params";
  const row = (key: string, el: HTMLElement) => {
    const l = document.createElement("label");
    l.textContent = et(key);
    el.dataset.text = key.slice(3);
    if ("disabled" in el) (el as HTMLInputElement).disabled = !editable;
    const field = key === "tx.content" ? "text" : key === "tx.size" ? "pointsize" : key === "tx.maxwidth" ? "maxwidth" : null;
    if (field) decorateField(l,node,field);
    if (el instanceof HTMLInputElement && el.type === "number") numberTools(el);
    form.append(l, el);
  };
  const setField = <K extends TextField>(field: K, key: string, v: TextFields[K], fonts: string[] = [f.font]) =>
    void textEdit(node, key, fonts, (ob) => setTextField(ob, field, v));

  const content = document.createElement("textarea");
  content.className = "ed-text-content";
  content.value = textValue(o);
  content.rows = Math.min(8, Math.max(2, content.value.split("\n").length));
  content.readOnly = scripted;
  content.addEventListener("change", () => void textEdit(node, "tx.content", [f.font], (ob) => setTextValue(ob, content.value)));
  row("tx.content", content);

  const font = document.createElement("select");
  const optGroup = (label: string, fonts: readonly string[]) => {
    const g = document.createElement("optgroup");
    g.label = label;
    for (const v of fonts) {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = fontLabel(v);
      opt.title = v;
      g.appendChild(opt);
    }
    font.appendChild(g);
  };
  optGroup(et("tx.fontsSystem"), SYSTEM_FONTS.includes(f.font) || !isSystemFont(f.font) ? SYSTEM_FONTS : [...SYSTEM_FONTS, f.font]);
  const proj = projectFonts(f.font);
  if (proj.length) optGroup(et("tx.fontsProject"), proj);
  const stock = (host.stockFonts?.() ?? []).filter((s) => !proj.includes(s));
  if (stock.length) optGroup(et("tx.fontsWeStock"), stock);
  const imp = document.createElement("option");
  imp.value = "";
  imp.textContent = et("tx.importFont");
  font.appendChild(imp);
  font.value = f.font;
  font.addEventListener("change", () => {
    if (!font.value) {
      font.value = f.font;
      fontPickFor = node.id;
      inFontEl.click();
      return;
    }
    setField("font", "tx.font", font.value, [font.value]);
  });
  row("tx.font", font);

  const size = document.createElement("input");
  size.type = "number";
  size.min = "1";
  // 此前是字面量上限，与 text.ts 的校验各写一份 ⇒ 收成单一真源（编辑器侧输入护栏，不是引擎上限：
  // 读侧不夹（超上限照原样显示）、只拒写）
  size.max = String(MAX_TEXT_SIZE);
  size.step = "0.001";
  size.value = fmtNum(isAnimated(o,"pointsize") ? liveValue(node,"pointsize")[0] : f.pointsize);
  size.addEventListener("change", () => {
    if (!size.value || !size.checkValidity()) { size.value = fmtNum(f.pointsize); return; }
    if (isAnimated(o,"pointsize") || (host.motion.auto && !bindingOf(o,"pointsize") && !(o.pointsize as {script?:string})?.script && nowTime()<600)) keyEdit(node,{pointsize:[Number(size.value)]});
    else setField("pointsize", "tx.size", Number(size.value));
  });
  row("tx.size", size);

  const alignSel = (values: readonly string[], cur: string, field: "horizontalalign" | "verticalalign", key: string) => {
    const sel = document.createElement("select");
    for (const v of values) {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = et(`tx.align.${v}`);
      sel.appendChild(opt);
    }
    sel.value = cur;
    sel.addEventListener("change", () => setField(field, key, sel.value));
    row(key, sel);
  };
  alignSel(H_ALIGNS, f.horizontalalign, "horizontalalign", "tx.halign");
  alignSel(V_ALIGNS, f.verticalalign, "verticalalign", "tx.valign");

  const pad = document.createElement("input");
  pad.type = "number";
  pad.min = "0";
  // 编辑器侧输入护栏，不是引擎上限（padding 由引擎 parseNum 读，无范围）：读侧不夹（超上限照原样显示）、只拒写；
  // 上限单一真源 = text.ts 的 MAX_TEXT_PADDING（校验与输入框此前各写一份字面量）
  pad.max = String(MAX_TEXT_PADDING);
  pad.step = "1";
  pad.value = fmtNum(f.padding);
  pad.addEventListener("change", () => setField("padding", "tx.padding", Number(pad.value)));
  row("tx.padding", pad);

  // 文字布局（A13）：五个字段都是引擎真读（parse.js:516-520）。开关与限值的耦合按引擎口径照抄 ——
  // limitwidth 只在 maxwidth > 0 时换行、limitrows 只在 maxrows > 0 时截行（text-layout.js:41 / :77-80），
  // 所以限值为 0 时下面给一条提示，避免「勾了开关没反应」被当成 bug。
  const numRow = (field: "maxwidth" | "maxrows", key: string, value: number) => {
    const inp = document.createElement("input");
    inp.type = "number";
    inp.min = "0";
    // 编辑器侧输入护栏，不是引擎上限（parse.js:516-517 只做 parseNum，无范围）：读侧不夹（超上限照原样显示）、只拒写。
    // 上限挂在输入框上，让「填 200000 被拒」有可见的范围解释；单一真源 = text.ts 的 MAX_TEXT_WIDTH / MAX_TEXT_ROWS。
    inp.max = field === "maxwidth" ? String(MAX_TEXT_WIDTH) : String(MAX_TEXT_ROWS);
    inp.step = "1";
    inp.value = fmtNum(value);
    inp.addEventListener("change", () => {
      if (field === "maxwidth" && (isAnimated(o,field) || (host.motion.auto && !bindingOf(o,field) && !(o[field] as {script?:string})?.script)) && inp.value && inp.checkValidity()) keyEdit(node,{maxwidth:[Number(inp.value)]});
      else setField(field, key, Number(inp.value));
    });
    row(key, inp);
  };
  const boolRow = (field: "limitwidth" | "limitrows" | "limituseellipsis", key: string, checked: boolean) => {
    const box = document.createElement("div");
    box.className = "ed-fx-param";
    const inp = document.createElement("input");
    inp.type = "checkbox";
    inp.checked = checked;
    inp.disabled = !editable;
    inp.dataset.text = key.slice(3);
    inp.addEventListener("change", () => setField(field, key, inp.checked));
    box.appendChild(inp);
    const l = document.createElement("label");
    l.textContent = et(key);
    form.append(l, box);
  };
  numRow("maxwidth", "tx.maxwidth", f.maxwidth);
  numRow("maxrows", "tx.maxrows", f.maxrows);
  boolRow("limitwidth", "tx.limitwidth", f.limitwidth);
  boolRow("limitrows", "tx.limitrows", f.limitrows);
  boolRow("limituseellipsis", "tx.limituseellipsis", f.limituseellipsis);

  const bgBox = document.createElement("div");
  bgBox.className = "ed-fx-param";
  const bgOn = document.createElement("input");
  bgOn.type = "checkbox";
  bgOn.checked = f.opaquebackground;
  bgOn.disabled = !editable;
  bgOn.dataset.text = "bgOn";
  bgOn.addEventListener("change", () => setField("opaquebackground", "tx.bg", bgOn.checked));
  const bgColor = document.createElement("input");
  bgColor.type = "color";
  bgColor.value = toHex(f.backgroundcolor);
  bgColor.disabled = !editable;
  bgColor.dataset.text = "bgColor";
  bgColor.addEventListener("change", () => setField("backgroundcolor", "tx.bg", fromHex(bgColor.value)));
  bgBox.append(bgOn, bgColor);
  row("tx.bg", bgBox);

  group.appendChild(form);
  // 脚本属性面板（task-7）：值全部写进 text.scriptproperties，读写判断都在 text-script-props.ts
  const scriptSec = textScriptSection(node, editable);
  if (scriptSec) group.appendChild(scriptSec);
  if ((f.limitwidth && !(f.maxwidth > 0)) || (f.limitrows && !(f.maxrows > 0)) || (f.limituseellipsis && !f.limitrows)) {
    group.appendChild(note(et("tx.limitNote")));
  }
  if (scripted) group.appendChild(note(et("tx.scripted")));
  else if (isBoundText(o)) {
    const u = (o.text as { user?: unknown }).user;
    const name = u && typeof u === "object" ? (u as { name?: unknown }).name : u;
    group.appendChild(note(et("tx.bound", { name: String(name ?? "") })));
  }
  return group;
}

// ---------- 粒子层（P4）：模板新建 + instanceoverride 调参 ----------

function addParticle(preset: ParticlePreset) {
  if (!ed.doc?.scene || !ed.overlay || ed.doc.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  const name = et(`pt.${preset}`);
  host.structEdit(et("log.particleAdded", { name }), (d) => {
    const refs = referencedParticles(d);
    const listed = new Set(ed.overlay!.list());
    const slug = particleSlug(preset, (p) => ed.overlay!.has(p) || refs.has(p) || listed.has(p));
    for (const f of particleLayerFiles(d, preset, slug)) ed.overlay!.put(f.name, f.data, particlePathOf(slug));
    return addParticleLayer(d, preset, name, slug) ?? undefined;
  });
}

function particleGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-particle";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.particle");
  group.appendChild(h);
  const editable = !!ed.doc?.scene && !!ed.overlay && !host.isLocked(node.id);
  const p = getParticleParams(node.obj);
  const form = document.createElement("div");
  form.className = "ed-fx-params";
  const edit = (key: string, mutate: (o: LayerNode["obj"]) => boolean) =>
    host.objEdit(et("log.particleEdited", { layer: host.nodeName(node.id), field: et(key) }), node.id, mutate);

  for (const k of PARTICLE_PARAMS) {
    const r = PARTICLE_RANGES[k];
    const l = document.createElement("label");
    l.textContent = et(`pt.${k}`);
    const box = document.createElement("div");
    box.className = "ed-fx-param";
    const inp = document.createElement("input");
    inp.type = "range";
    inp.min = String(r.min);
    inp.max = String(r.max);
    inp.step = String(r.step);
    inp.value = String(p[k]);
    inp.disabled = !editable;
    inp.dataset.particle = k;
    const val = document.createElement("span");
    val.className = "ed-val";
    val.textContent = fmtNum(p[k]);
    inp.addEventListener("input", () => (val.textContent = fmtNum(Number(inp.value))));
    inp.addEventListener("change", () => edit(`pt.${k}`, (o) => setParticleParam(o, k as ParticleParam, Number(inp.value))));
    box.append(inp, val);
    form.append(l, box);
  }

  const l = document.createElement("label");
  l.textContent = et("pt.color");
  const box = document.createElement("div");
  box.className = "ed-fx-param";
  const on = document.createElement("input");
  on.type = "checkbox";
  on.checked = !!p.color;
  on.disabled = !editable;
  on.dataset.particle = "colorOn";
  on.title = et("pt.colorOn");
  const color = document.createElement("input");
  color.type = "color";
  color.value = toHex(p.color ?? [1, 1, 1]);
  color.disabled = !editable || !p.color;
  color.dataset.particle = "color";
  on.addEventListener("change", () => edit("pt.color", (o) => setParticleColor(o, on.checked ? fromHex(color.value) : null)));
  color.addEventListener("change", () => edit("pt.color", (o) => setParticleColor(o, fromHex(color.value))));
  box.append(on, color);
  form.append(l, box);

  group.appendChild(form);
  group.appendChild(host.particleFileSection(node, editable));
  group.appendChild(note(et("pt.hint")));
  return group;
}

// ---------- 声音层：导入音频成层 + 检视器（模式 / 音量 / 开始静音 / 试听） ----------

export const inSoundEl = $<HTMLInputElement>("#in-sound");
/** 音频选择框的用途：null = 新建声音层，否则 = 给这一层换音频 */
inSoundEl.onchange = () => {
  const files = Array.from(inSoundEl.files ?? []);
  inSoundEl.value = "";
  const id = ed.soundPickFor;
  ed.soundPickFor = null;
  if (!files.length) return;
  if (id === null) void addSoundFiles(files);
  else void replaceSound(id, files[0]);
};

/** 音频原字节写进叠加层（分组 = 自身路径），返回工程内路径 */
async function importSound(file: File): Promise<string | null> {
  if (!ed.overlay || !isAudioFile(file)) return null;
  const listed = new Set(ed.overlay.list());
  const refs = referencedSounds(ed.doc);
  const path = soundPathOf(file.name, (p) => ed.overlay!.has(p) || listed.has(p) || refs.has(p));
  if (!path) return null;
  ed.overlay.put(path, new Uint8Array(await file.arrayBuffer()), path);
  return path;
}

async function addSoundFiles(files: File[]) {
  if (!ed.doc?.scene || !ed.overlay || ed.doc.type !== "scene") {
    host.log(et("log.structUnavailable"), "warn");
    return;
  }
  const target = ed.doc;
  const audio = files.filter(isAudioFile);
  const items: Array<{ name: string; path: string }> = [];
  for (const f of audio) {
    const path = await importSound(f);
    if (path) items.push({ name: layerNameOf(f.name), path });
  }
  if (!items.length || ed.doc !== target) return;
  host.structEdit(et("log.soundAdded", { names: items.map((i) => i.name).join(", ") }), (d) => {
    let last: number | undefined;
    for (const it of items) last = addSoundLayer(d, it.name, it.path) ?? last;
    return last;
  });
}

async function replaceSound(id: number | string, file: File) {
  const target = ed.doc;
  const path = await importSound(file);
  if (!path || ed.doc !== target) return;
  host.objEdit(et("log.soundEdited", { layer: host.nodeName(id), field: et("snd.file") }), id, (o) => replaceSoundFile(o, path));
}

/**
 * 试听：页面自己的 audio 元素。
 * 引擎在编辑器里按音量滑杆挂载（默认 0 = 静音），试听这条不走引擎的声音层；但会给元素
 * 挂一个 AnalyserNode 当引擎的音频源 —— 于是「试听时频谱条跟着动」，
 * 不用开系统音频也能在编辑器里看音频反应层。
 */
function stopPreview() {
  if (!ed.preview) return;
  ed.preview.au.pause();
  // 释放系统「正在播放」槽位：Chromium/WebKit 的媒体元素只要还挂着 src（哪怕已
  // 暂停、哪怕 muted）页就一直占着系统媒体会话 —— 于是系统/媒体桥读到的是
  // 「WebWallGL 编辑器」（无封面），而不是用户真正的播放器，封面全丢。只有把
  // src 卸掉（removeAttribute + load()）才当场释放（Edge 实测，见 docs/CASEBOOK）。
  try {
    ed.preview.au.removeAttribute("src");
    ed.preview.au.load();
  } catch {
    /* 元素已销毁等情况忽略 */
  }
  URL.revokeObjectURL(ed.preview.url);
  ed.preview = null;
  ed.previewAudio?.dispose();
  ed.previewAudio = null;
  host.renderSettings.setPreviewAudio(null);
}

async function togglePreview(path: string, volume: number, loop: boolean, btn: HTMLButtonElement) {
  const was = ed.preview?.path;
  stopPreview();
  btn.dataset.playing = "0";
  btn.textContent = et("snd.preview");
  if (was === path || !ed.current?.assets) return;
  const bytes = await ed.current.assets.read(path);
  if (!bytes) {
    host.log(et("log.soundMissing", { path }), "warn");
    return;
  }
  const ext = path.split(".").pop()!.toLowerCase();
  const mime = ext === "mp3" ? "audio/mpeg" : ext === "ogg" ? "audio/ogg" : ext === "flac" ? "audio/flac" : "audio/wav";
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  const au = new Audio(url);
  au.volume = Math.max(0, Math.min(1, volume));
  au.loop = loop;
  const p = { path, au, url };
  ed.preview = p;
  ed.previewAudio?.dispose();
  ed.previewAudio = createElementAudioSource(au);
  host.renderSettings.setPreviewAudio(ed.previewAudio);
  au.onended = () => {
    if (ed.preview !== p) return;
    stopPreview();
    btn.dataset.playing = "0";
    btn.textContent = et("snd.preview");
  };
  try {
    await au.play();
    if (ed.preview !== p) return;
    btn.dataset.playing = "1";
    btn.textContent = et("snd.stop");
  } catch (e) {
    if (ed.preview === p) stopPreview();
    host.log(et("log.soundFailed", { path, msg: (e as Error).message }), "warn");
  }
}

function soundGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-sound";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.sound");
  group.appendChild(h);
  const editable = !!ed.doc?.scene && !!ed.overlay && !host.isLocked(node.id);
  const f = getSoundFields(node.obj);
  const path = f.files[0] ?? "";
  const form = document.createElement("div");
  form.className = "ed-fx-params";
  const row = (key: string, el: HTMLElement) => {
    const l = document.createElement("label");
    l.textContent = et(key);
    form.append(l, el);
  };
  const setField = <K extends SoundField>(field: K, key: string, v: SoundFields[K]) =>
    host.objEdit(et("log.soundEdited", { layer: host.nodeName(node.id), field: et(key) }), node.id, (o) => setSoundField(o, field, v));

  const fileBox = document.createElement("div");
  fileBox.className = "ed-fx-param";
  const name = document.createElement("span");
  name.className = "ed-snd-file";
  name.textContent = path ? soundLabel(path) : "—";
  name.title = path;
  const play = document.createElement("button");
  play.type = "button";
  play.className = "ed-btn";
  play.dataset.sound = "preview";
  const playing = !!path && ed.preview?.path === path;
  play.dataset.playing = playing ? "1" : "0";
  play.textContent = et(playing ? "snd.stop" : "snd.preview");
  play.disabled = !path;
  play.onclick = () => void togglePreview(path, f.volume, f.playbackmode === "loop", play);
  const swap = document.createElement("button");
  swap.type = "button";
  swap.className = "ed-btn";
  swap.dataset.sound = "replace";
  swap.textContent = et("snd.replace");
  swap.disabled = !editable;
  swap.onclick = () => {
    ed.soundPickFor = node.id;
    inSoundEl.click();
  };
  fileBox.append(name, play, swap);
  row("snd.file", fileBox);

  const mode = document.createElement("select");
  mode.dataset.sound = "playbackmode";
  for (const m of PLAYBACK_MODES) {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = et(`snd.mode.${m}`);
    mode.appendChild(opt);
  }
  mode.value = f.playbackmode;
  mode.disabled = !editable;
  mode.addEventListener("change", () => setField("playbackmode", "snd.mode", mode.value as SoundFields["playbackmode"]));
  row("snd.mode", mode);

  const volBox = document.createElement("div");
  volBox.className = "ed-fx-param";
  const vol = document.createElement("input");
  vol.type = "range";
  vol.min = "0";
  vol.max = "1";
  vol.step = "0.01";
  vol.value = String(f.volume);
  vol.disabled = !editable;
  vol.dataset.sound = "volume";
  const volVal = document.createElement("span");
  volVal.className = "ed-val";
  volVal.textContent = fmtNum(f.volume);
  vol.addEventListener("input", () => {
    volVal.textContent = fmtNum(Number(vol.value));
    if (ed.preview?.path === path) ed.preview.au.volume = Number(vol.value);
  });
  vol.addEventListener("change", () => setField("volume", "snd.volume", Number(vol.value)));
  volBox.append(vol, volVal);
  row("snd.volume", volBox);

  const silent = document.createElement("input");
  silent.type = "checkbox";
  silent.checked = f.startsilent;
  silent.disabled = !editable;
  silent.dataset.sound = "startsilent";
  silent.addEventListener("change", () => setField("startsilent", "snd.startsilent", silent.checked));
  const silentBox = document.createElement("div");
  silentBox.className = "ed-fx-param";
  silentBox.appendChild(silent);
  row("snd.startsilent", silentBox);

  // 播放参数（A13）：读点 parse.js:486-489。本机渲染侧还没接这四个字段（音频路径只消费
  // playbackmode / volume / startsilent，见 sound.ts 文件头），这里保证读写保真、不丢作者数据。
  const timeRow = (field: "maxtime" | "mintime", key: string, value: number) => {
    const inp = document.createElement("input");
    inp.type = "number";
    inp.min = "0";
    // 编辑器侧输入护栏，不是引擎上限（parse.js:486 只做 parseNum，无范围）：读侧不夹（超上限照原样显示）、只拒写。
    // 上限挂在输入框上，让「填 7200 被拒」有可见的范围解释；单一真源 = sound.ts 的 MAX_SOUND_TIME。
    inp.max = String(MAX_SOUND_TIME);
    inp.step = "0.1";
    inp.value = fmtNum(value);
    inp.disabled = !editable;
    inp.dataset.sound = field;
    inp.title = et("snd.timeTip");
    inp.addEventListener("change", () => setField(field, key, Number(inp.value)));
    row(key, inp);
  };
  const flagRow = (field: "spatialization" | "muteineditor", key: string, checked: boolean) => {
    const box = document.createElement("div");
    box.className = "ed-fx-param";
    const inp = document.createElement("input");
    inp.type = "checkbox";
    inp.checked = checked;
    inp.disabled = !editable;
    inp.dataset.sound = field;
    inp.addEventListener("change", () => setField(field, key, inp.checked));
    box.appendChild(inp);
    row(key, box);
  };
  timeRow("maxtime", "snd.maxtime", f.maxtime);
  timeRow("mintime", "snd.mintime", f.mintime);
  flagRow("spatialization", "snd.spatialization", f.spatialization);
  flagRow("muteineditor", "snd.muteineditor", f.muteineditor);

  group.appendChild(form);
  const notes = [et("snd.hint")];
  if (f.playbackmode === "random") notes.push(et("snd.randomNote"));
  if (f.files.length > 1) notes.push(et("snd.multi", { n: f.files.length }));
  for (const n of notes) group.appendChild(note(n));
  return group;
}

// ---------- 关键帧动画：字段开 / 关动画、当前帧打关键帧、改动自动落关键帧、时长 / 模式 / 插值 ----------

/**
 * 能放映「动画」分组的图层种类。除历史上这四种（image / text / particle / model）外，A13 加上：
 * - sound：引擎逐帧写回把 volume 曲线落到 layer.soundprops.volume（parse.js:663 白名单 +
 *   scene-mount.ts:6956），且声音层本来就能被位移 / 缩放曲线驱动；
 * - camera：zoom 曲线的语义消费方是 scene.cameraTransforms.zoom（parse.js:964 + scene-mount.ts:6990），
 *   语料里就挂在相机对象上（3521337568 相机路径对象开场 zoom 3→1）。
 * 某个字段对哪种层有意义由 keyframes.ts 的 ANIM_FIELD_KINDS 表决定（animFieldsForKind 查表），
 * 所以这里只管「层能不能动画」，不在这里散字段 if。
 */
const canAnimate = (n: LayerNode) =>
  n.kind === "image" || n.kind === "text" || n.kind === "particle" || n.kind === "model" || n.kind === "sound" || n.kind === "camera";
export const ANIM_LABEL: Record<AnimField, string> = {
  origin: "f.origin",
  scale: "f.scale",
  angles: "f.angles",
  alpha: "f.alpha",
  color: "f.color",
  brightness: "f.brightness",
  // 顺序与 keyframes.ts 的 ANIM_FIELDS / CHANNELS 一致；Record<AnimField, string>
  // 少一个键就编译不过，所以这张表也是「新字段一定进了 UI」的编译期判据。
  visible: "f.visible",
  volume: "f.volume",
  maxwidth: "f.maxwidth",
  zoom: "f.zoom",
  pointsize: "tx.size",
};

/** 画面上的当前值（动画字段 = 曲线在当前时刻的值）；没有引擎时退回静态值 */
function liveValue(node: LayerNode, f: AnimField): number[] {
  const p = ed.editor?.getLayerProps(Number(node.id));
  if (!p) return baseValue(node.obj, f);
  // 1 通道字段在 EditorLayerProps 上是裸值，不能展开：alpha / brightness 是数字，
  // visible 是布尔（曲线数据仍是 0/1，理由见 keyframes.ts 文件头）
  if (f === "alpha") return [p.alpha];
  if (f === "brightness") return [p.brightness];
  if (f === "pointsize" && p.pointsize !== undefined) return [p.pointsize];
  if (f === "visible") return [p.visible ? 1 : 0];
  if (f === "origin" || f === "scale" || f === "angles" || f === "color") return [...p[f]];
  // volume / maxwidth / zoom 不在 EditorLayerProps 里（引擎侧分别住在 layer.soundprops.volume /
  // layer.textMaxwidth / scene.cameraTransforms.zoom）⇒ 退回文档里的静态值
  return baseValue(node.obj, f);
}

const nowTime = () => ed.editor?.time ?? 0;

let keyClip: KeyClip | null = null;

/** 把改动写成各字段当前帧的关键帧（一次可撤销的结构编辑） */
function writePlayheadKeys(o: LayerNode["obj"], keyed: Partial<Record<AnimField,number[]>>, t: number) {
  let changed = false;
  for (const f of Object.keys(keyed) as AnimField[]) {
    if (!isAnimated(o, f) && host.motion.auto) {
      if (enableAnim(o, f, baseValue(o, f), { length: Math.max(90, Math.round(t * 30) + 1) })) changed = true;
    }
    const v = getAnim(o, f);
    if (v && setKey(o, f, frameAt(v, t), keyed[f]!)) changed = true;
  }
  return changed;
}

function keyEdit(node: LayerNode, keyed: Partial<Record<AnimField, number[]>>) {
  const t = nowTime();
  const fields = Object.keys(keyed) as AnimField[];
  const v0 = getAnim(node.obj, fields[0]);
  const frame = v0 ? frameAt(v0, t) : 0;
  host.objEdit(
    et("log.keySet", { layer: host.nodeName(node.id), fields: fields.map((f) => et(ANIM_LABEL[f])).join(" / "), frame }),
    node.id,
    (o) => writePlayheadKeys(o, keyed, t),
  );
}

/** 跳到关键帧：暂停后 seek，再刷新检视器（数值框要显示该时刻的值） */
async function seekToKey(t: number) {
  if (!ed.editor) return;
  host.pauseForStepping();
  await host.seekLogged(ed.editor.seek(t));
  renderInspector();
}

function animGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-anim";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.anim");
  group.appendChild(h);
  const editable = !!ed.doc?.scene && !!ed.current?.assets && !host.isLocked(node.id) && !!ed.editor;
  const t = nowTime();
  const layer = host.nodeName(node.id);
  const form = document.createElement("div");
  form.className = "ed-fx-params";
  // 只列该图层种类上有引擎消费点的字段（keyframes.ts 的 ANIM_FIELD_KINDS 表）：
  // 文字层多 maxwidth、声音层多 volume、相机层多 zoom，visible 所有种类都有
  for (const f of animFieldsForKind(node.kind)) {
    const view = getAnim(node.obj, f);
    const l = document.createElement("label");
    l.textContent = et(ANIM_LABEL[f]);
    // 可见性动画是 0 / 1 单通道（引擎逐帧折成布尔），给个口径提示
    if (f === "visible") l.title = et("anim.visibleHint");
    const head = document.createElement("div");
    head.className = "ed-fx-param ed-anim-head";
    head.dataset.field = f;
    const on = document.createElement("input");
    on.type = "checkbox";
    on.checked = !!view;
    on.disabled = !editable;
    on.dataset.animOn = f;
    on.title = et("anim.on");
    on.addEventListener("change", () =>
      host.objEdit(et(on.checked ? "log.animOn" : "log.animOff", { layer, field: et(ANIM_LABEL[f]) }), node.id, (o) =>
        on.checked ? enableAnim(o, f, liveValue(node, f)) : disableAnim(o, f, liveValue(node, f)),
      ),
    );
    head.appendChild(on);
    form.append(l, head);
    if (!view) continue;
    const cur = frameAt(view, t);
    const key = document.createElement("button");
    key.type = "button";
    key.className = "ed-btn";
    key.dataset.animKey = f;
    key.textContent = et("anim.key");
    key.title = et("anim.keyTitle", { frame: cur });
    key.disabled = !editable;
    key.onclick = () => keyEdit(node, { [f]: liveValue(node, f) });
    const at = document.createElement("span");
    at.className = "ed-val";
    at.textContent = et("anim.at", { frame: cur, len: view.length });
    head.append(key, at);

    const keysBox = document.createElement("div");
    keysBox.className = "ed-anim-keys";
    keysBox.dataset.field = f;
    for (const k of view.keys) {
      const chip = document.createElement("span");
      chip.className = "ed-anim-key";
      if (k.frame === cur) chip.classList.add("is-current");
      const go = document.createElement("button");
      go.type = "button";
      go.dataset.frame = String(k.frame);
      go.textContent = `${(k.frame / view.fps).toFixed(2)}s`;
      go.title = `#${k.frame} · ${k.value.map((v) => (Number.isFinite(v) ? fmtNum(f === "angles" ? v / RAD : v) : "—")).join(" ")}`;
      go.onclick = () => void seekToKey(k.frame / view.fps);
      const del = document.createElement("button");
      del.type = "button";
      del.className = "ed-anim-del";
      del.dataset.keyDel = String(k.frame);
      del.textContent = "×";
      del.title = et("anim.del");
      del.disabled = !editable || view.keys.length < 2;
      del.onclick = () =>
        host.objEdit(et("log.keyDel", { layer, field: et(ANIM_LABEL[f]), frame: k.frame }), node.id, (o) => removeKey(o, f, k.frame));
      chip.append(go, del);
      keysBox.appendChild(chip);
    }
    const kl = document.createElement("label");
    kl.textContent = et("anim.keys");
    form.append(kl, keysBox);

    const optBox = document.createElement("div");
    optBox.className = "ed-fx-param ed-anim-opts";
    const mode = document.createElement("select");
    mode.dataset.animMode = f;
    for (const m of ANIM_MODES) {
      const opt = document.createElement("option");
      opt.value = m;
      opt.textContent = et(`anim.mode.${m}`);
      mode.appendChild(opt);
    }
    mode.value = view.mode;
    mode.disabled = !editable;
    mode.addEventListener("change", () =>
      host.objEdit(et("log.animEdited", { layer, field: et(ANIM_LABEL[f]) }), node.id, (o) => setAnimOption(o, f, "mode", mode.value as AnimMode)),
    );
    const len = document.createElement("input");
    len.type = "number";
    len.min = "0.1";
    len.step = "0.1";
    len.value = fmtNum(view.length / view.fps);
    len.title = et("anim.length");
    len.disabled = !editable;
    len.dataset.animLength = f;
    len.addEventListener("change", () => {
      const frames = Math.round(Number(len.value) * view.fps);
      if (frames === view.length) return;
      if (!host.objEditOk(et("log.animEdited", { layer, field: et(ANIM_LABEL[f]) }), node.id, (o) => setAnimOption(o, f, "length", frames))) {
        len.value = fmtNum(view.length / view.fps);
        host.log(et("log.animLengthBad", { min: fmtNum((view.keys.at(-1)?.frame ?? 0) / view.fps) }), "warn");
      }
    });
    const sec = document.createElement("span");
    sec.className = "ed-val";
    sec.textContent = "s";
    const smoothLabel = document.createElement("label");
    smoothLabel.className = "ed-anim-smooth";
    const smooth = document.createElement("input");
    smooth.type = "checkbox";
    smooth.checked = view.smooth;
    smooth.disabled = !editable;
    smooth.dataset.animSmooth = f;
    smooth.addEventListener("change", () =>
      host.objEdit(et("log.animEdited", { layer, field: et(ANIM_LABEL[f]) }), node.id, (o) => setSmooth(o, f, smooth.checked)),
    );
    smoothLabel.append(smooth, document.createTextNode(et("anim.smooth")));
    optBox.append(mode, len, sec, smoothLabel);
    const ol = document.createElement("label");
    ol.textContent = et("anim.play");
    form.append(ol, optBox);
    if (view.relative) {
      form.append(document.createElement("span"), note(et("anim.relative")));
    }
  }
  group.appendChild(form);
  group.appendChild(keyClipBar(node, editable, t));
  group.appendChild(note(et("anim.hint")));
  return group;
}

/** 关键帧复制 / 粘贴：复制当前时刻该层的关键帧，粘到任意可动画图层的当前时刻 */
function keyClipBar(node: LayerNode, editable: boolean, t: number): HTMLElement {
  const bar = document.createElement("div");
  bar.className = "ed-anim-clip";
  const here = copyKeysAt(node.obj, t);
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "ed-btn";
  copy.dataset.animCopy = "";
  copy.textContent = et("anim.copy");
  copy.title = here ? et("anim.copyTitle", { time: fmtTime(t) }) : et("anim.copyNone");
  copy.disabled = !here;
  copy.onclick = () => {
    keyClip = copyKeysAt(node.obj, nowTime());
    if (!keyClip) return;
    host.log(et("log.keyCopied", { layer: host.nodeName(node.id), fields: (Object.keys(keyClip) as AnimField[]).map((f) => et(ANIM_LABEL[f])).join(" / ") }));
    renderInspector();
  };
  const paste = document.createElement("button");
  paste.type = "button";
  paste.className = "ed-btn";
  paste.dataset.animPaste = "";
  paste.textContent = et("anim.paste");
  paste.title = keyClip ? et("anim.pasteTitle", { time: fmtTime(t) }) : et("anim.pasteNone");
  paste.disabled = !editable || !keyClip;
  paste.onclick = () => {
    const clip = keyClip;
    if (!clip) return;
    const at = nowTime();
    if (!host.objEditOk(et("log.keyPasted", { layer: host.nodeName(node.id), time: fmtTime(at) }), node.id, (o) => pasteKeysAt(o, clip, at))) {
      host.log(et("log.keyPasteBad", { time: fmtTime(at) }), "warn");
    }
  };
  bar.append(copy, paste);
  return bar;
}

// ---------- 脚本（W8）：语法预检 → 应用（结构编辑重挂）→ 运行期错误按挂点回显 ----------

/** 未应用的脚本改动（检视器重绘时不丢），键 = 图层 id | 挂点；换文档即清空 */
export const scriptDrafts = new Map<string, string>();

function showScriptCheck(el: HTMLElement, src: string): boolean {
  const r = checkSceneScript(src);
  el.classList.remove("ok", "warn", "err");
  if (!r.ok) {
    el.classList.add("err");
    el.textContent = et("sc.syntaxErr", { line: r.line ?? "?", msg: r.message });
  } else if (r.noEntry) {
    el.classList.add("warn");
    el.textContent = et("sc.noEntry");
  } else {
    el.classList.add("ok");
    el.textContent = et("sc.ok", { entries: r.entries.join(", ") });
  }
  return r.ok;
}

/** 运行期错误（引擎按「图层 + 挂点」登记），定时刷新到打开着的脚本面板 */
function refreshScriptIssues() {
  const boxes = ed.inspectorEl.querySelectorAll<HTMLElement>(".ed-script-issues");
  if (!boxes.length) return;
  const issues = ed.editor?.getScriptIssues() ?? [];
  for (const box of boxes) {
    const id = box.dataset.layer;
    const mine = issues.filter((x) => String(x.layerId) === id && x.target === box.dataset.target);
    const text = mine
      .map((x) => et("sc.issue", { phase: x.phase, line: x.line ?? "?", msg: x.message, n: x.count }))
      .join("\n");
    if (box.textContent !== text) box.textContent = text;
    box.hidden = !mine.length;
  }
  // 脚本报错时，即使不在那一页也在标签上亮个点
  for (const tab of ed.inspectorEl.querySelectorAll<HTMLElement>(".ed-insp-tab")) {
    const panel = ed.inspectorEl.querySelector(`.ed-insp-panel[data-tab="${tab.dataset.tab}"]`);
    tab.classList.toggle("has-alert", !!panel?.querySelector(".ed-script-issues:not([hidden])"));
  }
}

function scriptsGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-scripts";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.scripts");
  group.appendChild(h);
  const editable = !!ed.doc?.scene && !!ed.current?.assets && !host.isLocked(node.id);
  const slots = scriptSlots(node.obj);
  if (!slots.length) group.appendChild(note(et("sc.none")));
  for (const s of slots) {
    const item = document.createElement("div");
    item.className = "ed-script";
    item.dataset.target = s.target;
    const head = document.createElement("div");
    head.className = "ed-fx-head";
    const name = document.createElement("span");
    name.className = "ed-fx-name";
    name.textContent = s.target;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "ed-icon ed-script-del";
    del.textContent = "✕";
    del.title = et("sc.del");
    del.disabled = !editable;
    del.onclick = () => host.objEdit(et("log.scRemoved", { target: s.target, layer: host.nodeName(node.id) }), node.id, (o) => removeScript(o, s.target));
    head.append(name, del);
    const draftKey = `${node.id}|${s.target}`;
    const ta = document.createElement("textarea");
    ta.className = "ed-script-src";
    ta.spellcheck = false;
    ta.value = scriptDrafts.get(draftKey) ?? s.script;
    ta.readOnly = !editable;
    ta.rows = Math.min(16, Math.max(5, s.script.split("\n").length + 1));
    const status = document.createElement("div");
    status.className = "ed-script-status";
    const apply = document.createElement("button");
    apply.type = "button";
    apply.className = "ed-btn ed-script-apply";
    apply.textContent = et("sc.apply");
    const sync = () => {
      const ok = showScriptCheck(status, ta.value);
      apply.disabled = !editable || !ok || ta.value === s.script;
    };
    let timer = 0;
    ta.addEventListener("input", () => {
      if (ta.value === s.script) scriptDrafts.delete(draftKey);
      else scriptDrafts.set(draftKey, ta.value);
      clearTimeout(timer);
      timer = window.setTimeout(sync, 150);
    });
    const commit = () => {
      sync();
      if (apply.disabled) return;
      scriptDrafts.delete(draftKey);
      host.objEdit(et("log.scApplied", { target: s.target, layer: host.nodeName(node.id) }), node.id, (o) => setScript(o, s.target, ta.value));
    };
    apply.onclick = commit;
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Tab" && !e.shiftKey && !ta.readOnly) {
        e.preventDefault();
        ta.setRangeText("\t", ta.selectionStart, ta.selectionEnd, "end");
        ta.dispatchEvent(new Event("input"));
      } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        commit();
      }
    });
    const issues = document.createElement("pre");
    issues.className = "ed-script-issues";
    issues.dataset.layer = String(node.id);
    issues.dataset.target = s.target;
    issues.hidden = true;
    const foot = document.createElement("div");
    foot.className = "ed-script-foot";
    foot.append(status, apply);
    item.append(head, ta, foot, issues);
    group.appendChild(item);
    sync();
  }
  const taken = new Set(slots.map((s) => s.target));
  const free = addableTargets(node.kind).filter((t) => !taken.has(t));
  const add = document.createElement("select");
  add.id = "script-add";
  add.disabled = !editable || !free.length;
  const first = document.createElement("option");
  first.value = "";
  first.textContent = et("sc.add");
  add.appendChild(first);
  for (const t of free) {
    const o = document.createElement("option");
    o.value = t;
    o.textContent = t;
    add.appendChild(o);
  }
  // 生命周期模板下拉（B8）：入口名与派发口径见 editor/scripts.ts 的 SCRIPT_LIFECYCLES
  const tpl = document.createElement("select");
  tpl.id = "script-template";
  tpl.className = "ed-script-template";
  tpl.title = et("sc.tplTip");
  tpl.disabled = !editable;
  for (const life of SCRIPT_LIFECYCLES) {
    const o = document.createElement("option");
    o.value = life;
    o.textContent = et(`sc.tpl.${life}`);
    tpl.appendChild(o);
  }
  add.addEventListener("change", () => {
    const t = add.value;
    if (t) host.objEdit(et("log.scAdded", { target: t, layer: host.nodeName(node.id) }), node.id, (o) => setScript(o, t, scriptTemplate(t, tpl.value as ScriptLifecycle)));
  });
  const addRow = document.createElement("div");
  addRow.className = "ed-script-add";
  addRow.append(tpl, add);
  group.appendChild(addRow);
  queueMicrotask(refreshScriptIssues);
  return group;
}

// ---------- 用户属性（W9）：声明 / 改值（热更）/ 删除，图层字段绑定 ----------

/** 属性值改动的预览：只推给引擎，不进文档（拖滑条中） */
function previewProp(p: PropView, value: unknown) {
  const v = coerceValue(p, value);
  if (v === null || !ed.editor) return;
  void ed.editor.declareUserProperties({ [p.name]: { ...p, value: v } }).catch(() => {});
}

/** 属性表改动（声明 / 值 / 文案 / 范围 / 选项）：入栈，引擎按新声明热更 */
function propEdit(label: string, name: string, mutate: (d: EditorDoc) => boolean) {
  host.structEdit(
    label,
    (d) => (mutate(d) ? ed.selectedId : undefined),
    () => {
      const p = propOf(ed.doc, name);
      if (p) void ed.editor?.declareUserProperties({ [name]: p }).catch(() => {});
    },
  );
}

function propValueControl(p: PropView, editable: boolean, test?: (value: unknown) => void): HTMLElement {
  const box = document.createElement("div");
  box.className = "ed-fx-param";
  const commit = test ?? ((v: unknown) => propEdit(et("log.upValue", { name: p.name }), p.name, (d) => setPropValue(d, p.name, v)));
  if (p.type === "slider") {
    const inp = document.createElement("input");
    inp.type = "range";
    inp.min = String(p.min ?? 0);
    inp.max = String(p.max ?? 1);
    inp.step = String(p.step ?? 0.01);
    inp.value = String(p.value);
    const out = document.createElement("span");
    out.className = "ed-val";
    out.textContent = fmtNum(Number(p.value));
    inp.addEventListener("input", () => {
      out.textContent = fmtNum(Number(inp.value));
      previewProp(p, inp.value);
    });
    inp.addEventListener("change", () => commit(inp.value));
    inp.disabled = !editable;
    inp.dataset.prop = p.name;
    box.append(inp, out);
  } else if (p.type === "color") {
    const inp = document.createElement("input");
    inp.type = "color";
    inp.value = toHex(String(p.value).trim().split(/\s+/).map(Number));
    inp.addEventListener("input", () => previewProp(p, fromHex(inp.value)));
    inp.addEventListener("change", () => commit(fromHex(inp.value)));
    inp.disabled = !editable;
    inp.dataset.prop = p.name;
    box.appendChild(inp);
  } else if (p.type === "bool") {
    const inp = document.createElement("input");
    inp.type = "checkbox";
    inp.checked = p.value === true;
    inp.addEventListener("change", () => commit(inp.checked));
    inp.disabled = !editable;
    inp.dataset.prop = p.name;
    box.appendChild(inp);
  } else if (p.type === "combo") {
    const sel = document.createElement("select");
    for (const o of p.options ?? []) {
      const opt = document.createElement("option");
      opt.value = o.value;
      opt.textContent = o.label;
      sel.appendChild(opt);
    }
    sel.value = String(p.value);
    sel.addEventListener("change", () => commit(sel.value));
    sel.disabled = !editable;
    sel.dataset.prop = p.name;
    box.appendChild(sel);
  } else {
    const inp = document.createElement("input");
    inp.type = "text";
    inp.value = String(p.value ?? "");
    inp.addEventListener("change", () => commit(inp.value));
    inp.disabled = !editable;
    inp.dataset.prop = p.name;
    box.appendChild(inp);
  }
  return box;
}

function userPropsGroup(): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-props";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.userProps");
  group.appendChild(h);
  const editable = !!ed.doc?.scene && !!ed.current?.assets;
  const props = listProps(ed.doc);
  if (!props.length) group.appendChild(note(et("up.none")));
  for (const p of props) {
    const item = document.createElement("div");
    item.className = "ed-fx-item ed-prop";
    item.dataset.prop = p.name;
    const head = document.createElement("div");
    head.className = "ed-fx-head";
    const name = document.createElement("span");
    name.className = "ed-fx-name";
    name.textContent = `${p.name} · ${String(p.type)==="group"?tr("分组","Group"):et(`up.type.${p.type}`)}`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "ed-icon ed-prop-del";
    del.textContent = "✕";
    del.title = et("up.del");
    del.disabled = !editable;
    del.onclick = () =>
      host.structEdit(et("log.upRemoved", { name: p.name }), (d) => (removeProp(d, p.name) >= 0 ? ed.selectedId : undefined));
    head.append(name, del);
    const form = document.createElement("div");
    form.className = "ed-fx-params";
    const textLabel = document.createElement("label");
    textLabel.textContent = et("up.text");
    const text = document.createElement("input");
    text.type = "text";
    text.className = "ed-prop-text";
    text.value = p.text ?? "";
    text.disabled = !editable;
    text.addEventListener("change", () => propEdit(et("log.upMeta", { name: p.name }), p.name, (d) => setPropText(d, p.name, text.value)));
    const valueLabel = document.createElement("label");
    valueLabel.textContent = et("up.value");
    form.append(textLabel, text);
    if(String(p.type)!=="group")form.append(valueLabel, propValueControl(p, editable));
    if (p.type === "slider") {
      const rl = document.createElement("label");
      rl.textContent = et("up.range");
      const range = document.createElement("input");
      range.type = "text";
      range.className = "ed-prop-range";
      range.value = `${p.min ?? 0} ${p.max ?? 1} ${p.step ?? 0.01}`;
      range.title = et("up.rangeHint");
      range.disabled = !editable;
      range.addEventListener("change", () => {
        const [a, b, c] = range.value.trim().split(/\s+/).map(Number);
        propEdit(et("log.upMeta", { name: p.name }), p.name, (d) => setSliderRange(d, p.name, a, b, c ?? 0.01));
      });
      form.append(rl, range);
    } else if (p.type === "combo") {
      const ol = document.createElement("label");
      ol.textContent = et("up.options");
      const opts = document.createElement("textarea");
      opts.className = "ed-prop-options";
      opts.rows = Math.max(2, (p.options ?? []).length);
      opts.value = formatComboOptions(p.options);
      opts.title = et("up.optionsHint");
      opts.disabled = !editable;
      opts.addEventListener("change", () =>
        propEdit(et("log.upMeta", { name: p.name }), p.name, (d) => setComboOptions(d, p.name, parseComboOptions(opts.value))),
      );
      form.append(ol, opts);
    }
    item.append(head, form);
    group.appendChild(item);
  }
  const add = document.createElement("div");
  add.className = "ed-prop-add";
  const nameIn = document.createElement("input");
  nameIn.type = "text";
  nameIn.id = "up-name";
  nameIn.placeholder = et("up.namePh");
  nameIn.disabled = !editable;
  const typeSel = document.createElement("select");
  typeSel.id = "up-type";
  typeSel.disabled = !editable;
  for (const t of PROP_TYPES) {
    const o = document.createElement("option");
    o.value = t;
    o.textContent = et(`up.type.${t}`);
    typeSel.appendChild(o);
  }
  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.id = "up-add";
  addBtn.className = "ed-btn";
  addBtn.textContent = et("up.add");
  const sync = () => (addBtn.disabled = !editable || !isValidPropName(ed.doc, nameIn.value.trim()));
  nameIn.addEventListener("input", sync);
  addBtn.onclick = () => {
    const n = nameIn.value.trim();
    const t = typeSel.value as PropType;
    propEdit(et("log.upAdded", { name: n }), n, (d) => !!declareProp(d, n, t));
  };
  sync();
  add.append(nameIn, typeSel, addBtn);
  group.appendChild(add);
  return group;
}

function bindingsGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-bindings";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.bindings");
  group.appendChild(h);
  const props = listProps(ed.doc);
  const editable = !!ed.doc?.scene && !!ed.current?.assets && !host.isLocked(node.id);
  if (!props.length) {
    group.appendChild(note(et("bind.noProps")));
    return group;
  }
  const form = document.createElement("div");
  form.className = "ed-fx-params";
  for (const f of bindableFor(node.kind)) {
    const l = document.createElement("label");
    l.textContent = f.field;
    const sel = document.createElement("select");
    sel.dataset.bind = f.field;
    sel.disabled = !editable;
    const none = document.createElement("option");
    none.value = "";
    none.textContent = et("bind.none");
    sel.appendChild(none);
    for (const p of props.filter((x) => f.types.includes(x.type))) {
      const opts = p.type === "combo" ? (p.options ?? []).map((o) => ({ v: `${p.name}=${o.value}`, t: `${p.name} = ${o.label}` })) : [{ v: p.name, t: p.name }];
      for (const o of opts) {
        const opt = document.createElement("option");
        opt.value = o.v;
        opt.textContent = o.t;
        sel.appendChild(opt);
      }
    }
    const b = bindingOf(node.obj, f.field);
    sel.value = b ? (b.condition !== undefined ? `${b.name}=${b.condition}` : b.name) : "";
    sel.addEventListener("change", () => {
      const v = sel.value;
      const i = v.indexOf("=");
      const name = i < 0 ? v : v.slice(0, i);
      const cond = i < 0 ? undefined : v.slice(i + 1);
      host.objEdit(
        v ? et("log.bound", { layer: host.nodeName(node.id), field: f.field, name }) : et("log.unbound", { layer: host.nodeName(node.id), field: f.field }),
        node.id,
        (o) => (v ? !!ed.doc && bindProp(ed.doc, o, f.field, name, cond) : unbindProp(o, f.field)),
      );
    });
    form.append(l, sel);
  }
  group.appendChild(form);
  return group;
}

function renderInspector() {
  if (ed.animSolo && ed.animSolo.id !== ed.selectedId) host.endAnimSolo();
  ed.inspectorEl.textContent = "";
  host.renderKeyMarks();
  if (!ed.doc) {
    ed.inspectorEl.appendChild(note(et(ed.previewItem ? "insp.previewOnly" : "insp.none")));
    return;
  }
  const node = ed.selectedId !== null ? findNode(ed.doc.roots, ed.selectedId) : null;
  if (!node) {
    host.dropBonePick();
    const p = ed.doc.project;
    const res = sceneResolution(ed.doc.scene);
    const props = (p?.general as Record<string, unknown> | undefined)?.properties;
    const card = kvGroup(et("insp.project"), [
      ["f.title", typeof p?.title === "string" ? p.title : ed.doc.title],
      ["f.type", ed.doc.type],
      ["f.file", p?.file],
      ["f.form", ed.doc.form ? et(`form.${ed.doc.form}`) : "—"],
      ["f.resolution", res ? `${res.w} × ${res.h}` : "—"],
      ["f.props", props && typeof props === "object" ? String(Object.keys(props).length) : "0"],
    ]);
    // 工程名可改：壁纸库条目名的来源是 project.json 的 title，所以按钮改的是它
    const renameBtn = document.createElement("button");
    renameBtn.type = "button";
    renameBtn.id = "proj-rename";
    renameBtn.className = "ed-btn";
    renameBtn.dataset.et = "proj.rename";
    renameBtn.textContent = et("proj.rename");
    renameBtn.addEventListener("click", () => host.beginRenameProject());
    card.appendChild(renameBtn);
    // 浏览器存储里的工程可以整份落到本机文件夹（此后自动保存跟着走）；已经绑真目录就不显示
    if (ed.projectDir && virtualIdOf(ed.projectDir) && canPickDirectory()) {
      const localBtn = document.createElement("button");
      localBtn.type = "button";
      localBtn.id = "proj-save-local";
      localBtn.className = "ed-btn";
      localBtn.dataset.et = "proj.saveLocal";
      localBtn.textContent = et("proj.saveLocal");
      localBtn.addEventListener("click", () => void host.saveProjectToLocalDir());
      card.appendChild(localBtn);
    }
    ed.inspectorEl.appendChild(card);
    if (ed.doc.type === "scene") {
      ed.inspectorEl.appendChild(userPropsGroup());
      ed.inspectorEl.appendChild(note(et("insp.none")));
    }
    if (ed.doc.video) ed.inspectorEl.appendChild(videoProjectGroup());
    return;
  }
  // 分组来自 inspector / puppet.tools 注册表（内置分组由 builtin-inspector 插件登记，插件分组按 order 插在中间），
  // 再按 tab 归到各标签页；非当前页只是 hidden，分组照常渲染（骨骼预览等副作用不随切页变化）
  const panels = new Map<string, HTMLElement>();
  const panelOf = (tab: string) => {
    let p = panels.get(tab);
    if (!p) {
      p = document.createElement("div");
      p.className = "ed-insp-panel";
      p.dataset.tab = tab;
      p.setAttribute("role", "tabpanel");
      panels.set(tab, p);
    }
    return p;
  };
  let bonesShown = false;
  for (const g of groupsFor(node)) {
    let el: HTMLElement | null = null;
    try {
      el = g.render(node);
    } catch (e) {
      host.reportPluginError(inspectorGroups.ownerOf(g.id) ?? puppetTools.ownerOf(g.id) ?? g.id, e, `inspector/${g.id}`);
    }
    if (!el) continue;
    el.dataset.group = g.id;
    panelOf(tabOf(g)).appendChild(el);
    if (g.id === "bones") bonesShown = true;
  }
  if (!bonesShown) host.dropBonePick();
  const info = panelOf(INFO_INSPECTOR_TAB);
  const o = node.obj;
  const effects = Array.isArray(o.effects)
    ? (o.effects as Array<Record<string, unknown>>)
        .map((e) => String(e?.name || e?.file || "?"))
        .join("\n")
    : "";
  const source = o.image ?? o.model ?? o.particle ?? (o.text !== undefined ? unwrap(o.text) : undefined);
  const color = colorCss(o.color);
  info.appendChild(
    kvGroup(node.name || `#${node.id}`, [
      ["f.id", String(node.id)],
      ["f.kind", et(`kind.${node.kind}`)],
      ["f.parent", o.parent],
      ["f.visible", node.visible ? "true" : "false"],
      ["f.origin", o.origin],
      ["f.scale", o.scale],
      ["f.angles", o.angles],
      ["f.size", o.size],
      ["f.alpha", o.alpha],
      [
        "f.color",
        o.color,
        color
          ? (dd) => {
              const sw = document.createElement("span");
              sw.className = "ed-swatch";
              sw.style.background = color;
              dd.prepend(sw);
            }
          : undefined,
      ],
      ["f.source", source],
      ["f.effects", effects || "—"],
    ]),
  );
  info.appendChild(note(et("insp.readonly")));
  info.appendChild(rawGroup(o));
  mountInspectorTabs(panels);
}

const uiPrefs = createSettings("webwallgl-editor.ui.");
/** 用户上次选的检视器标签；当前图层没有这一页时临时落到第一页，不覆盖偏好 */

function inspectorTabDef(id: string): InspectorTab {
  return inspectorTabs.get(id) ?? { id, order: 9000, title: id };
}

function mountInspectorTabs(panels: Map<string, HTMLElement>) {
  const tabs = [...panels.keys()].map(inspectorTabDef).sort((a, b) => a.order - b.order);
  const active = panels.has(ed.inspTab) ? ed.inspTab : tabs[0].id;
  const bar = document.createElement("div");
  bar.className = "ed-insp-tabs";
  bar.setAttribute("role", "tablist");
  bar.setAttribute("aria-label", et("sec.inspector"));
  const buttons: HTMLButtonElement[] = [];
  const show = (id: string, focus = false) => {
    for (const b of buttons) {
      const on = b.dataset.tab === id;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    }
    for (const [tab, p] of panels) p.hidden = tab !== id;
  };
  for (const t of tabs) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ed-insp-tab";
    b.dataset.tab = t.id;
    b.id = `insp-tab-${t.id}`;
    b.setAttribute("role", "tab");
    b.setAttribute("aria-controls", `insp-panel-${t.id}`);
    if (typeof t.title === "string" && hasText(t.title)) b.dataset.et = t.title;
    b.textContent = typeof t.title === "string" && hasText(t.title) ? et(t.title) : textOf(t.title, getLang(), t.id);
    b.addEventListener("click", () => {
      ed.inspTab = t.id;
      uiPrefs.set("inspectorTab", t.id);
      show(t.id);
    });
    buttons.push(b);
    bar.appendChild(b);
  }
  bar.addEventListener("keydown", (e) => {
    const i = buttons.findIndex((b) => b.classList.contains("active"));
    const n = buttons.length;
    const next = e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i - 1 + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    ed.inspTab = buttons[next].dataset.tab!;
    uiPrefs.set("inspectorTab", ed.inspTab);
    show(ed.inspTab, true);
  });
  ed.inspectorEl.appendChild(bar);
  for (const t of tabs) {
    const p = panels.get(t.id)!;
    p.id = `insp-panel-${t.id}`;
    p.setAttribute("aria-labelledby", `insp-tab-${t.id}`);
    ed.inspectorEl.appendChild(p);
  }
  show(active);
}

// ---------- M4 A5/A6：对象属性直通层 与 light / camera 分组 ----------

const isLockedNode = (id: number | string) => host.isLocked(id);
/** objp.<key> 的说明文案：唯一真源是 objprops.ts 的规格表，i18n 键由 objFieldNoteKey 派生 */
const objFieldTip = (key: string) => et(objFieldNoteKey(key));
/** 侧栏一行的字段中文名（objp.l.<小写键>）；没配词条时退回引擎键名，绝不显示空白 */
const objFieldLabelKey = (key: string) => `objp.l.${key.toLowerCase()}`;
const objFieldLabelText = (key: string) => (hasText(objFieldLabelKey(key)) ? et(objFieldLabelKey(key)) : key);
/** 侧栏一行的字段标签：中文名 + 引擎原键（tooltip 里带上语义说明），引擎不读的加角标 */
function objFieldLabel(spec: ObjFieldSpec): HTMLElement {
  const lab = document.createElement("label");
  lab.textContent = objFieldLabelText(spec.key);
  lab.dataset.fieldKey = spec.key;
  lab.title = `${spec.key} — ${objFieldTip(spec.key)}`;
  if (spec.engine === "unread") {
    const tag = document.createElement("span");
    tag.className = "ed-tag ed-tag-dim";
    tag.textContent = et("objp.engineUnread");
    tag.title = objFieldTip(spec.key);
    lab.appendChild(tag);
  }
  return lab;
}

/**
 * 「对象属性」分组（M4 A5）：由 editor/objprops.ts 的十六项规格表驱动。
 * 所有写回都走 objEdit → setObjField，于是天然满足：命中原名大小写、不新增歧义键、
 * 只碰这一个字段、`{user|script|animation, value}` 包装只改 .value。
 */
/** 十六项引擎原始字段默认收起（本次会话内记住展开状态） */
let objPropsOpen = false;

function objPropsGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-objprops";
  // 折叠壳：十六项引擎原始字段默认收起（展开状态在本次会话内记住）
  const det = document.createElement("details");
  det.className = "ed-insp-fold";
  det.open = objPropsOpen;
  const sum = document.createElement("summary");
  sum.className = "ed-insp-fold-head";
  sum.textContent = et("objp.title");
  det.appendChild(sum);
  det.appendChild(note(et("objp.hint")));
  det.addEventListener("toggle", () => {
    objPropsOpen = det.open;
  });
  group.appendChild(det);
  if (!ed.doc?.scene || ed.doc.type !== "scene") {
    det.appendChild(note(et("insp.notLive")));
    return group;
  }
  const id = node.id;
  const form = document.createElement("fieldset");
  form.className = "ed-form ed-objprops-form";
  form.disabled = isLockedNode(id);
  const edit = (spec: ObjFieldSpec, mutate: (o: LayerNode["obj"]) => boolean) =>
    host.objEditOk(et("objp.edit", { field: spec.key }), id, mutate);
  const num = (v: number | null, step: string): HTMLInputElement => {
    const inp = document.createElement("input");
    inp.type = "number";
    inp.step = String(step);
    if (v === null) inp.placeholder = et("objp.unset");
    else inp.value = String(v);
    return inp;
  };
  const numberRow = (spec: ObjFieldSpec, st: ReturnType<typeof objFieldStates>[number]) => {
    const v = typeof st.value === "number" ? st.value : null;
    const inp = num(v, String(spec.step ?? (spec.type === "int" ? 1 : 0.01)));
    inp.dataset.field = spec.key;
    if (spec.min !== undefined) inp.min = String(spec.min);
    if (spec.max !== undefined) inp.max = String(spec.max);
    inp.addEventListener("change", () => {
      const t = inp.value.trim();
      if (t === "" || !edit(spec, (o) => setObjField(o, spec.key, Number(t)))) inp.value = v === null ? "" : String(v);
    });
    form.append(objFieldLabel(spec), inp);
  };
  const vec2Row = (spec: ObjFieldSpec, st: ReturnType<typeof objFieldStates>[number]) => {
    const cur = Array.isArray(st.value) ? (st.value as number[]) : null;
    const box = document.createElement("div");
    box.className = "span3";
    box.dataset.field = spec.key;
    const ins: HTMLInputElement[] = [];
    for (let i = 0; i < 2; i++) {
      const inp = num(cur ? cur[i] : null, String(spec.step ?? 1));
      inp.title = ["x", "y"][i];
      inp.addEventListener("change", () => {
        const vals = ins.map((x) => Number(x.value || 0));
        if (!vals.every(Number.isFinite) || !edit(spec, (o) => setObjField(o, spec.key, vals))) {
          for (let k = 0; k < 2; k++) ins[k].value = cur ? String(cur[k]) : "";
        }
      });
      ins.push(inp);
      box.appendChild(inp);
    }
    form.append(objFieldLabel(spec), box);
  };
  const boolRow = (spec: ObjFieldSpec, st: ReturnType<typeof objFieldStates>[number]) => {
    const inp = document.createElement("input");
    inp.type = "checkbox";
    inp.checked = st.value === true;
    inp.dataset.field = spec.key;
    inp.addEventListener("change", () => {
      if (!edit(spec, (o) => setObjField(o, spec.key, inp.checked))) inp.checked = st.value === true;
    });
    form.append(objFieldLabel(spec), inp);
  };
  const enumRow = (spec: ObjFieldSpec, st: ReturnType<typeof objFieldStates>[number]) => {
    const sel = document.createElement("select");
    sel.dataset.field = spec.key;
    const opts = ["", ...(spec.options ?? [])];
    const cur = typeof st.value === "string" ? st.value : "";
    if (cur && !opts.includes(cur)) opts.push(cur);
    for (const o of opts) {
      const op = document.createElement("option");
      op.value = o;
      op.textContent = o === "" ? et("objp.unset") : o;
      sel.appendChild(op);
    }
    sel.value = cur;
    sel.addEventListener("change", () => {
      if (sel.value === "") return;
      if (!edit(spec, (o) => setObjField(o, spec.key, sel.value))) sel.value = cur;
    });
    form.append(objFieldLabel(spec), sel);
  };
  const textRow = (spec: ObjFieldSpec, st: ReturnType<typeof objFieldStates>[number]) => {
    const ta = document.createElement("textarea");
    ta.className = "span3";
    ta.rows = spec.type === "json" ? 4 : 1;
    ta.dataset.field = spec.key;
    const cur = objFieldText(spec, st.value);
    ta.value = cur;
    if (st.value === undefined) ta.placeholder = et("objp.unset");
    ta.addEventListener("change", () => {
      if (!edit(spec, (o) => setObjFieldText(o, spec.key, ta.value))) {
        host.log(et("objp.rawBad", { field: spec.key }), "warn");
        ta.value = cur;
      }
    });
    form.append(objFieldLabel(spec), ta);
  };

  for (const st of objFieldStates(node.obj)) {
    if (st.wrapped) {
      const lab = objFieldLabel(st.spec);
      lab.dataset.wrapped = "1";
      lab.title = `${objFieldTip(st.spec.key)} — ${et("objp.wrapped")}`;
      form.appendChild(lab);
      switch (st.spec.type) {
        case "bool":
          boolRow(st.spec, st);
          break;
        case "enum":
          enumRow(st.spec, st);
          break;
        case "json":
        case "raw":
          textRow(st.spec, st);
          break;
        case "vec2":
          vec2Row(st.spec, st);
          break;
        default:
          numberRow(st.spec, st);
      }
      continue;
    }
    switch (st.spec.type) {
      case "bool":
        boolRow(st.spec, st);
        break;
      case "enum":
        enumRow(st.spec, st);
        break;
      case "json":
      case "raw":
        textRow(st.spec, st);
        break;
      case "vec2":
        vec2Row(st.spec, st);
        break;
      default:
        numberRow(st.spec, st);
    }
  }
  det.appendChild(form);
  return group;
}

/** light 分组（M4 A6）：类型串 / 通道 / 强度 / 半径 / 衰减指数 / 颜色 */
function lightGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-light";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.light");
  group.appendChild(h);
  const f = getLightFields(node.obj);
  if (!f) {
    group.appendChild(note(et("light.bad")));
    return group;
  }
  // 通道是**派生**事实，不是可编辑字段：^l 前缀走 V1 通道、按 lightconfig 限槽；
  // 无前缀走 4 槽老通道，两条衰减公式不同 ⇒ 这里只读，改通道请改类型串。
  const lane = document.createElement("p");
  lane.className = "ed-note";
  lane.textContent = f.lane === "v1" ? et("light.lane.v1") : et("light.lane.legacy");
  group.appendChild(lane);
  const form = document.createElement("fieldset");
  form.className = "ed-form";
  form.disabled = isLockedNode(node.id);
  const id = node.id;
  const edit = (label: string, mutate: (o: LayerNode["obj"]) => boolean) =>
    host.objEditOk(et("objp.edit", { field: et(label) }), id, mutate);
  const reset = (inp: HTMLInputElement, v: number) => {
    inp.value = String(v);
  };

  const lab1 = document.createElement("label");
  lab1.textContent = et("light.type");
  lab1.title = et("light.typeTip");
  const sel = document.createElement("select");
  const types = [...LIGHT_TYPES];
  if (!types.includes(f.light as (typeof LIGHT_TYPES)[number])) types.push(f.light as (typeof LIGHT_TYPES)[number]);
  for (const t of types) {
    const op = document.createElement("option");
    op.value = t;
    op.textContent = t;
    sel.appendChild(op);
  }
  sel.value = f.light;
  sel.addEventListener("change", () => {
    if (!edit("light.type", (o) => setLightField(o, "light", sel.value))) sel.value = f.light;
  });
  form.append(lab1, sel);

  const numRow = (key: LightField & ("intensity" | "radius" | "exponent"), label: string, step: string, tip?: string) => {
    const lab = document.createElement("label");
    lab.textContent = et(label);
    if (tip) lab.title = tip;
    const inp = document.createElement("input");
    inp.type = "number";
    inp.step = step;
    inp.value = String(f[key]);
    inp.addEventListener("change", () => {
      const n = Number(inp.value);
      if (!Number.isFinite(n) || !edit(label, (o) => setLightField(o, key, n))) reset(inp, f[key]);
    });
    form.append(lab, inp);
  };
  numRow("intensity", "light.intensity", "0.05");
  numRow("radius", "light.radius", "10");
  numRow("exponent", "light.exponent", "0.1", et("light.exponentTip"));

  const labC = document.createElement("label");
  labC.textContent = et("light.color");
  const box = document.createElement("div");
  box.className = "span3";
  const ins: HTMLInputElement[] = [];
  for (let i = 0; i < 3; i++) {
    const inp = document.createElement("input");
    inp.type = "number";
    inp.step = "0.05";
    inp.min = "0";
    inp.value = String(f.color[i]);
    inp.title = ["r", "g", "b"][i];
    inp.addEventListener("change", () => {
      const v = ins.map((x) => Number(x.value || 0));
      if (!v.every(Number.isFinite) || !edit("light.color", (o) => setLightField(o, "color", v))) {
        for (let k = 0; k < 3; k++) ins[k].value = String(f.color[k]);
      }
    });
    ins.push(inp);
    box.appendChild(inp);
  }
  form.append(labC, box);
  group.appendChild(form);
  return group;
}

/** camera 分组（M4 A6）：相机对象本体（fov / zoom）。相机路径运镜属 M12，这里不做 */
function cameraGroup(node: LayerNode): HTMLElement {
  const group = document.createElement("div");
  group.className = "ed-insp-group ed-camera";
  const h = document.createElement("div");
  h.className = "ed-insp-title";
  h.textContent = et("insp.camera");
  group.appendChild(h);
  const f = getCameraFields(node.obj);
  if (!f) {
    group.appendChild(note(et("camera.bad")));
    return group;
  }
  group.appendChild(note(et("camera.hint")));
  const form = document.createElement("fieldset");
  form.className = "ed-form";
  form.disabled = isLockedNode(node.id);
  const id = node.id;
  const edit = (label: string, mutate: (o: LayerNode["obj"]) => boolean) =>
    host.objEditOk(et("objp.edit", { field: et(label) }), id, mutate);
  const row = (field: CameraField & ("fov" | "zoom"), label: string, step: string, tip: string) => {
    const lab = document.createElement("label");
    lab.textContent = et(label);
    lab.title = tip;
    const inp = document.createElement("input");
    inp.type = "number";
    inp.step = step;
    inp.value = String(f[field]);
    inp.addEventListener("change", () => {
      const n = Number(inp.value);
      if (!Number.isFinite(n) || !edit(label, (o) => setCameraField(o, field, n))) inp.value = String(f[field]);
    });
    form.append(lab, inp);
  };
  row("fov", "camera.fov", "1", et("camera.fovTip"));
  row("zoom", "camera.zoom", "0.05", et("camera.zoomTip"));
  group.appendChild(form);
  return group;
}

export { renderInspector, editGroup, objPropsGroup, animGroup, textGroup, lightGroup, cameraGroup, particleGroup, soundGroup, bindingsGroup, scriptsGroup, addText, addContainer, addTransparent, addKindLayer, addParticle, addSoundFiles, textEdit, objEditOkAnim, stopPreview, refreshScriptIssues, seekToKey, writePlayheadKeys, keyEdit, canAnimate, nowTime, previewProp, propValueControl };
registerHost({
  renderInspector, editGroup, objPropsGroup, animGroup, textGroup, lightGroup, cameraGroup,
  particleGroup, soundGroup, bindingsGroup, scriptsGroup, addText, addContainer, addTransparent,
  addKindLayer, addParticle, addSoundFiles, textEdit, objEditOkAnim, stopPreview, refreshScriptIssues,
  seekToKey, writePlayheadKeys, keyEdit, canAnimate, nowTime, previewProp, propValueControl, scriptDrafts,
});
