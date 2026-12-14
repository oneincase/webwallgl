import { et } from "../i18n";
import { expression, fieldCapabilities, type EditableField } from "../field-capabilities";
import type { LayerNode } from "../doc";

type Value = number[] | string;
let clip: { field: EditableField; animation: unknown } | null = null;
let clipboard: { field: EditableField; value: Value } | null = null;

export function fieldTools(
  label: HTMLElement,
  node: LayerNode,
  field: EditableField,
  actions: {
    editable: boolean;
    key: () => void;
    canKey: boolean;
    create: () => void;
    applyClip: (animation: unknown) => void;
    read: () => Value;
    write: (v: Value | null) => void;
    logic: (script: boolean) => void;
  },
) {
  const caps = fieldCapabilities(node, field);
  const buttons = document.createElement("span");
  buttons.className = "ed-field-tools";
  buttons.dataset.property = field;
  const drivers = [caps.animated && et("insp.tab.anim"), caps.bound?.name, caps.scripted && et("insp.scripts")].filter(
    Boolean,
  );
  if (drivers.length) {
    const summary = document.createElement("small");
    summary.textContent = drivers.join(" · ");
    summary.title = et("field.driven") + " " + summary.textContent;
    if (drivers.length > 1) {
      summary.title += " — " + et("field.conflict");
      summary.className = "ed-conflict";
    }
    label.append(summary);
  }
  function button(parent: HTMLElement, title: string, symbol: string, fn: () => void, disabled = false) {
    const b = document.createElement("button");
    b.type = "button";
    b.title = et(title);
    b.setAttribute("aria-label", b.title);
    b.textContent = symbol || b.title;
    b.disabled = disabled || !actions.editable;
    b.onclick = (e) => {
      e.preventDefault();
      fn();
    };
    parent.append(b);
    return b;
  }
  if (caps.animation && actions.canKey) button(buttons, "field.key", caps.animated ? "◆" : "◇", actions.key);
  if (caps.binding) button(buttons, "field.link", caps.bound ? "⛓" : "↗", () => actions.logic(false));
  function menu() {
    const dialog = document.createElement("dialog");
    dialog.className = "ed-field-menu";
    dialog.setAttribute("aria-label", et("field.more"));
    const add = (key: string, fn: () => void, disabled = false) =>
      button(
        dialog,
        key,
        "",
        () => {
          dialog.close();
          fn();
        },
        disabled,
      );
    add("field.copy", () => {
      clipboard = { field, value: actions.read() };
    });
    add("field.paste", () => actions.write(clipboard!.value), clipboard?.field !== field);
    if (caps.animation && actions.canKey) {
      add(
        "field.clip",
        () => {
          clip = { field, animation: structuredClone((node.obj[field] as { animation: unknown }).animation) };
        },
        !caps.animated,
      );
      add(
        "field.useClip",
        () => {
          if (clip && (!caps.animated || window.confirm(et("field.replace"))))
            actions.applyClip(structuredClone(clip.animation));
        },
        clip?.field !== field,
      );
    }
    if (caps.binding) add("field.create", actions.create);
    add("field.reset", () => actions.write(null));
    if (caps.script) add("field.script", () => actions.logic(true));
    dialog.onclose = () => dialog.remove();
    dialog.onclick = (e) => {
      if (e.target === dialog) dialog.close();
    };
    document.body.append(dialog);
    dialog.showModal();
    const r = label.getBoundingClientRect();
    dialog.style.left = Math.max(4, Math.min(r.right, innerWidth - dialog.offsetWidth - 8)) + "px";
    dialog.style.top = Math.max(4, Math.min(r.top, innerHeight - dialog.offsetHeight - 8)) + "px";
  }
  button(buttons, "field.more", "⋯", menu);
  label.oncontextmenu = (ev) => {
    if (!actions.editable) return;
    ev.preventDefault();
    menu();
  };
  label.append(buttons);
}

export function numberTools(input: HTMLInputElement) {
  input.title = [input.title, et("field.hint")].filter(Boolean).join(" · ");
  const set = (n: number) => {
    if (!Number.isFinite(n)) return;
    input.value = String(
      Number(
        Math.min(input.max ? Number(input.max) : Infinity, Math.max(input.min ? Number(input.min) : -Infinity, n)).toFixed(
          6,
        ),
      ),
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const commit = () => input.dispatchEvent(new Event("change", { bubbles: true }));
  input.addEventListener("keydown", (e) => {
    if (e.key !== "=") return;
    e.preventDefault();
    const source = window.prompt(et("field.calc"), input.value);
    if (source === null) return;
    const n = expression(source);
    if (n !== null) {
      set(n);
      commit();
    } else {
      input.setCustomValidity(et("field.calc"));
      input.reportValidity();
      input.setCustomValidity("");
    }
  });
  input.addEventListener("pointerdown", (e) => {
    if (!e.altKey || e.button || input.matches(":disabled")) return;
    e.preventDefault();
    input.focus();
    const v = input.valueAsNumber;
    const step = input.dataset.text === "size" ? 0.25 : Math.max(0.01, Number(input.step) || 1);
    input.setPointerCapture(e.pointerId);
    input.onpointermove = (ev) => set(v + (ev.clientX - e.clientX) * step * (ev.shiftKey ? 10 : 1));
    input.onlostpointercapture = () => {
      input.onpointermove = null;
      input.onlostpointercapture = null;
      if (input.valueAsNumber !== v) commit();
    };
  });
}
