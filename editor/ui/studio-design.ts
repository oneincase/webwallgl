import { el, button, row, layers, tr, type Page } from "./studio";
import { evalCondition } from "../../bench/we-condition";
import {
  addPropGroup,
  arrangeProps,
  propCondition,
  listProps,
  PROP_TYPES,
  declareProp,
  bindProp,
  bindingOf,
  bindableFor,
  setPropText,
  setSliderRange,
  type PropView,
  type PropType,
} from "../userprops";
import { serializeLayerClip, parseLayerClip, clipRefPaths, missingPasteResources, type LayerClip } from "../clipboard";
import type { EditorDoc, LayerNode } from "../doc";
type Host = {
  edit: (fn: (d: EditorDoc) => boolean) => void;
  selection: () => LayerNode[];
  locked: (id: LayerNode["id"]) => boolean;
  control: (v: PropView, test: (v: unknown) => void) => HTMLElement;
  preview: (v: PropView, value: unknown) => void;
  paste: (c: LayerClip) => void;
  add: (id: "clock" | "date") => void;
};
function input(value: string, hint: string) {
  const e = el("input");
  e.placeholder = e.title = hint;
  e.value = value;
  return e;
}
export function designPage(p: Page, h: Host) {
  const { doc, body } = p,
    props = listProps(doc),
    nodes = layers(doc),
    test = el("section"),
    author = el("section");
  let user = false;
  const values = Object.fromEntries(props.map((v) => [v.name, v.value])),
    changed = new Set<PropView>();
  const cond = (v: PropView) => String((v as PropView & { condition?: string }).condition ?? "");
  function reset() {
    for (const v of changed) {
      h.preview(v, v.value);
      values[v.name] = v.value;
    }
    changed.clear();
  }
  const dialog = p.body.closest("dialog");
  p.signal.addEventListener("abort", () => {
    reset();
    dialog?.classList.remove("studio-testing");
  });
  function render() {
    p.body.closest("dialog")?.classList.toggle("studio-testing", user);
    author.hidden = user;
    test.hidden = !user;
    test.replaceChildren();
    let group = true;
    for (const v of props) {
      const visible = evalCondition(cond(v), values);
      if (String(v.type) === "group") {
        group = visible;
        if (group) test.append(el("h3", v.text));
        continue;
      }
      if (!group || !visible || !PROP_TYPES.includes(v.type)) continue;
      const ctrl = h.control({ ...v, value: values[v.name] }, (val) => {
        changed.add(v);
        values[v.name] = val as PropView["value"];
        h.preview(v, val);
        render();
      });
      ctrl.addEventListener("input", () => changed.add(v));
      test.append(row(el("span", v.text || v.name), ctrl));
    }
  }
  body.append(
    row(
      button(tr("作者", "Author"), () => {
        reset();
        user = false;
        render();
      }),
      button(
        tr("用户试用", "Test as user"),
        () => {
          user = true;
          render();
        },
        true,
      ),
    ),
    author,
    test,
  );
  const key = input("", tr("属性键", "Key")),
    type = el("select");
  for (const t of PROP_TYPES) type.append(new Option(t, t));
  function edit(fn: (d: EditorDoc) => boolean) {
    h.edit(fn);
    p.refresh();
  }
  author.append(
    row(
      key,
      type,
      button(tr("新建属性", "New property"), () =>
        edit((d) => {
          if (!declareProp(d, key.value, type.value as PropType)) throw Error(tr("键名无效或已存在", "Invalid or duplicate key"));
          return true;
        }),
      ),
      button(tr("添加分组", "Add group"), () => {
        const name = prompt(tr("组名", "Section title"));
        if (name) edit((d) => addPropGroup(d, name));
      }),
    ),
  );
  author.append(
    el(
      "p",
      tr(
        "拖动排序。条件示例 showclock.value。默认值可在检视器中编辑。",
        "Drag to sort. Example condition: showclock.value. Edit defaults in the inspector.",
      ),
    ),
  );
  let moving = "";
  for (const v of props) {
    const label = input(v.text ?? "", tr("显示名", "Label")),
      condition = input(cond(v), tr("显示条件", "Visibility condition"));
    label.onchange = () => edit((d) => setPropText(d, v.name, label.value));
    condition.onchange = () => edit((d) => propCondition(d, v.name, condition.value));
    const r = row(el("span", "⠿ " + v.name), label, condition);
    r.draggable = true;
    r.ondragstart = (e) => {
      moving = v.name;
      e.dataTransfer?.setData("text/plain", v.name);
    };
    r.ondragend = () => (moving = "");
    r.ondragover = (e) => {
      if (moving) e.preventDefault();
    };
    r.ondrop = (e) => {
      e.preventDefault();
      if (moving) edit((d) => arrangeProps(d, moving, v.name));
    };
    if (v.type === "slider") {
      const range = input([v.min ?? 0, v.max ?? 1, v.step ?? 0.01].join(" "), "min max step");
      range.onchange = () => {
        const [a, b, c] = range.value.trim().split(/\s+/).map(Number);
        edit((d) => setSliderRange(d, v.name, a, b, c));
      };
      r.append(range);
    }
    for (const n of nodes)
      for (const k of Object.keys(n.obj))
        if (bindingOf(n.obj, k)?.name === v.name) r.append(button("↗ " + n.name + " · " + k, () => p.locate(n)));
    const sel = h.selection().filter((n) => !h.locked(n.id));
    if (sel.length)
      for (const f of bindableFor(sel[0].kind)) {
        if (
          !f.types.includes(v.type) ||
          !sel.every((n) => bindableFor(n.kind).some((x) => x.field === f.field)) ||
          sel.some((n) => bindingOf(n.obj, f.field))
        )
          continue;
        r.append(
          button("＋ " + f.field + " × " + sel.length, () =>
            edit((d) => sel.map((n) => bindProp(d, n.obj, f.field, v.name, v.options?.[0]?.value)).some(Boolean)),
          ),
        );
      }
    author.append(r);
  }
  render();
}
const store = "wwgl.studio.components.v1";
export function componentPage(p: Page, h: Host) {
  const saved = JSON.parse(localStorage.getItem(store) ?? "[]") as { name: string; clip: LayerClip }[];
  const save = () => {
    localStorage.setItem(store, JSON.stringify(saved));
    p.refresh();
  };
  p.body.append(
    row(
      ...(["clock", "date"] as const).map((id, i) =>
        button(i ? tr("日期", "Date") : tr("时钟", "Clock"), () => {
          h.add(id);
          p.close();
        }),
      ),
      button(
        tr("保存选中图层为组件", "Save selection"),
        () => {
          const objs = p.doc.scene?.objects,
            clip =
              Array.isArray(objs) &&
              serializeLayerClip(
                objs,
                h.selection().map((n) => n.id),
              );
          if (!clip) throw Error(tr("请先选择图层", "Select layers first"));
          const name = prompt(tr("组件名", "Component name"), p.node?.name);
          if (name) {
            saved.push({ name, clip });
            save();
          }
        },
        true,
      ),
    ),
    el(
      "p",
      tr(
        "组件保存在此浏览器，包含子层、脚本和动画。引用的资源需要在目标工程中存在。",
        "Stored in this browser with children, scripts and animations. Referenced files must exist in the destination.",
      ),
    ),
  );
  for (const [i, item] of saved.entries()) {
    const clip = parseLayerClip(item.clip);
    if (!clip) continue;
    const missing = missingPasteResources(clipRefPaths(clip), p.assets.list());
    const add = button(tr("插入", "Insert"), () => {
      h.paste(clip);
      p.close();
    });
    add.disabled = missing.length > 0;
    p.body.append(
      row(
        el("span", item.name + " × " + clip.objs.length),
        el("small", missing.join(", ")),
        add,
        button("×", () => {
          if (confirm(tr("删除组件？", "Delete component?"))) {
            saved.splice(i, 1);
            save();
          }
        }),
      ),
    );
  }
}
