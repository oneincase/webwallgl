import { animFieldsForKind, isAnimated, type AnimField } from "./keyframes";
import { bindableFor, bindingOf } from "./userprops";
import { addableTargets, getScript } from "./scripts";
import type { LayerNode } from "./doc";

// Derive the inspector's actions from the same registries used by the three editors.
export function fieldCapabilities(node: LayerNode, field: string) {
  const animation = animFieldsForKind(node.kind).find((f) => f === field);
  const binding = bindableFor(node.kind).find((f) => f.field === field);
  const script = addableTargets(node.kind).includes(field);
  return {
    animation,
    binding,
    script,
    animated: isAnimated(node.obj, field),
    bound: bindingOf(node.obj, field),
    scripted: script && !!getScript(node.obj, field),
  };
}

export type EditableField = AnimField | "text";

// Tiny numeric grammar, no JavaScript evaluation. Limit nesting via total input length.
export function expression(source: string): number | null {
  if (source.length > 160) return null;
  const s = source.trim();
  let i = 0;
  function take(char: string) {
    while (/\s/.test(s.charAt(i))) i++;
    if (s[i] !== char) return false;
    i++;
    return true;
  }
  function atom(): number {
    if (take("-")) return -atom();
    if (take("+")) return atom();
    if (take("(")) {
      const n = sum();
      return take(")") ? n : NaN;
    }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(s.slice(i));
    if (!num) return NaN;
    i += num[0].length;
    return Number(num[0]);
  }
  function product() {
    let n = atom();
    while (true) {
      if (take("*")) n *= atom();
      else if (take("/")) n /= atom();
      else return n;
    }
  }
  function sum() {
    let n = product();
    while (true) {
      if (take("+")) n += product();
      else if (take("-")) n -= product();
      else return n;
    }
  }
  const n = sum();
  return i === s.length && Number.isFinite(n) ? n : null;
}
