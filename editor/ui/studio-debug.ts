import { basicSetup } from "codemirror";
import { javascript, javascriptLanguage } from "@codemirror/lang-javascript";
import { completeFromList } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView, hoverTooltip } from "@codemirror/view";
import { checkSceneScript, type EditorScriptIssue } from "../../renderer/src/api/editor";
import { el, button, row, layers, tr, search, type Page } from "./studio";
import { scriptSlots, scriptTemplate, SCRIPT_LIFECYCLES } from "../scripts";
import { effectViews } from "../effects";
import type { LayerNode } from "../doc";
import type { ExportResult } from "../export-pipeline";
import { bindingOf, listProps } from "../userprops";
import { animatedFields, getAnim } from "../keyframes";
type Host = {
  issues: () => EditorScriptIssue[];
  watch: (node: LayerNode) => unknown;
  fps: () => number;
  drafts: Map<string, string>;
  update: (n: LayerNode, k: string, code: string) => void;
  locked: (id: LayerNode["id"]) => boolean;
  check: () => Promise<ExportResult>;
  publish: () => void;
};
export function debug(p: Page, h: Host) {
  const nodes = layers(p.doc),
    slots = nodes.flatMap((n) => scriptSlots(n.obj).map((s) => ({ n, s })));
  const fps = el("strong"),
    watch = el("pre"),
    chart = el("canvas"),
    issues = el("section"),
    pick = el("select"),
    filter = el("input"),
    area = el("section");
  chart.width = 680;
  chart.height = 48;
  const ctx = chart.getContext("2d")!;
  filter.placeholder = tr("过滤图层 / 脚本", "Filter layer / script");
  const calls = nodes.map((n) => ({
    n,
    passes: effectViews(n.obj)
      .filter((v) => v.visible)
      .reduce((sum, v) => sum + Math.max(1, v.def?.passes?.length ?? 1), 0),
    scripts: scriptSlots(n.obj).length,
  }));
  const summary = el("details");
  summary.append(el("summary", tr("图层负载估算 · 效果通道 / 脚本", "Estimated layer load · passes / scripts")));
  for (const a of calls.sort((a, b) => b.passes - a.passes || b.scripts - a.scripts))
    if (a.passes + a.scripts)
      summary.append(
        row(
          button(a.n.name, () => p.locate(a.n)),
          el("span", a.passes + " / " + a.scripts),
        ),
      );
  p.body.append(
    row(fps, el("span", nodes.length + tr(" 层 · ", " layers · ") + slots.length + tr(" 个脚本", " scripts"))),
    chart,
    summary,
    row(filter, pick),
    issues,
    area,
    watch,
  );
  let view: EditorView | undefined;
  const hints = [
    ["engine", tr("引擎时间与用户属性", "Engine timing and user properties")],
    ["thisLayer", tr("当前图层", "Current layer")],
    ["thisScene", tr("场景对象", "Scene object")],
    ["userProperties", "engine.userProperties"],
    ["frametime", "engine.frametime"],
    ["update", "update(value)"],
    ["init", "init(value)"],
    ["applyUserProperties", "applyUserProperties(props)"],
    ["Vec3", "new Vec3(x, y, z)"],
  ].map(([label, detail]) => ({ label, detail }));
  function open(line?: number) {
    view?.destroy();
    view = undefined;
    area.replaceChildren();
    const entry = slots[Number(pick.value)];
    if (!entry || !pick.value) return;
    const { n, s } = entry,
      key = n.id + "|" + s.target,
      code = h.drafts.get(key) ?? s.script;
    const state = el("output"),
      parent = el("div", "", "studio-code");
    const apply = button(
      tr("应用脚本", "Apply script"),
      () => {
        const text = view!.state.doc.toString(),
          r = checkSceneScript(text);
        if (!r.ok || h.locked(n.id)) return;
        h.drafts.delete(key);
        h.update(n, s.target, text);
        p.close();
      },
      true,
    );
    const tpl = el("select");
    for (const t of SCRIPT_LIFECYCLES) tpl.append(new Option(t, t));
    area.append(
      parent,
      row(
        apply,
        state,
        tpl,
        button(tr("插入模板", "Insert template"), () =>
          view!.dispatch(view!.state.replaceSelection(scriptTemplate(s.target, tpl.value as (typeof SCRIPT_LIFECYCLES)[number]))),
        ),
      ),
    );
    const check = (text: string) => {
      const r = checkSceneScript(text);
      state.textContent = r.ok ? r.entries.join(", ") : "L" + (r.line ?? "?") + " " + r.message;
      apply.disabled = !r.ok || h.locked(n.id);
    };
    view = new EditorView({
      parent,
      state: EditorState.create({
        doc: code,
        extensions: [
          basicSetup,
          javascript(),
          javascriptLanguage.data.of({ autocomplete: completeFromList(hints) }),
          EditorView.theme(
            {
              "&": { height: "280px", backgroundColor: "#15191f", color: "#e1e7f0" },
              ".cm-gutters": { backgroundColor: "#202734", color: "#b0bdcc" },
            },
            { dark: true },
          ),
          hoverTooltip((v, pos) => {
            const w = v.state.wordAt(pos);
            if (!w) return null;
            const hint = hints.find((x) => x.label === v.state.sliceDoc(w.from, w.to));
            return hint ? { pos: w.from, end: w.to, create: () => ({ dom: el("div", hint.detail) }) } : null;
          }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              const text = u.state.doc.toString();
              if (text === s.script) h.drafts.delete(key);
              else h.drafts.set(key, text);
              check(text);
            }
          }),
        ],
      }),
    });
    check(code);
    if (line && line > 0 && line <= view.state.doc.lines) {
      view.dispatch({ selection: { anchor: view.state.doc.line(line).from }, scrollIntoView: true });
      view.focus();
    }
  }
  function populate() {
    pick.replaceChildren();
    slots.forEach(({ n, s }, i) => {
      const text = n.name + " · " + s.target;
      if (text.toLowerCase().includes(filter.value.toLowerCase())) pick.append(new Option(text, String(i)));
    });
    const first = slots.findIndex((a) => a.n === p.node);
    if ([...pick.options].some((o) => o.value === String(first))) pick.value = String(first);
    open();
  }
  filter.oninput = populate;
  pick.onchange = () => open();
  populate();
  let prev = "";
  function tick() {
    const rate = h.fps();
    fps.textContent = rate.toFixed(1) + " FPS";
    ctx.drawImage(chart, -4, 0);
    ctx.clearRect(676, 0, 4, 48);
    ctx.fillStyle = "#72d9c9";
    ctx.fillRect(676, 48, 3, -Math.min(48, rate * 0.75));
    const node = pick.value ? slots[Number(pick.value)]?.n : p.node;
    watch.textContent = node ? node.name + " · " + JSON.stringify(h.watch(node), null, 1) : "";
    const rows = h.issues().filter((x) => (x.layerName + " " + x.target).toLowerCase().includes(filter.value.toLowerCase()));
    const key = JSON.stringify(rows);
    if (prev === key) return;
    prev = key;
    issues.replaceChildren();
    for (const x of rows)
      issues.append(
        button(x.layerName + " · " + x.target + " · L" + (x.line ?? "?") + " × " + x.count + " " + x.message, () => {
          const i = slots.findIndex((a) => String(a.n.id) === String(x.layerId) && a.s.target === x.target);
          if (i >= 0) {
            pick.value = String(i);
            open(x.line ?? undefined);
          }
        }),
      );
  }
  tick();
  const timer = setInterval(tick, 500);
  p.signal.addEventListener("abort", () => {
    clearInterval(timer);
    view?.destroy();
  });
}
export async function publish(p: Page, h: Host) {
  const status = el("strong", tr("正在检查…", "Checking…"));
  p.body.append(status);
  const r = await h.check();
  if (p.signal.aborted) return;
  const names = new Set(listProps(p.doc).map((v) => v.name));
  const list = search(p.body);
  let errors = 0,
    warnings = 0;
  function report(level: string, message: string, n?: LayerNode) {
    if (level === "error") errors++;
    if (level === "warn") warnings++;
    list.append(
      row(
        el("strong", level === "error" ? "✕" : level === "warn" ? "⚠" : "ⓘ"),
        el("span", message),
        ...(n ? [button("↗ " + n.name, () => p.locate(n))] : []),
      ),
    );
  }
  for (const d of r.diags) report(d.level, [d.code, d.message, d.path].filter(Boolean).join(" · "));
  if (!r.files.length) report("error", r.message ?? tr("无文件", "No files"));
  for (const n of layers(p.doc)) {
    for (const key of Object.keys(n.obj)) {
      const b = bindingOf(n.obj, key);
      if (b && !names.has(b.name)) report("error", tr("缺少属性 ", "Missing property ") + b.name, n);
    }
    for (const s of scriptSlots(n.obj)) {
      const check = checkSceneScript(s.script);
      if (!check.ok) report("error", s.target + " · " + check.message, n);
    }
    for (const f of animatedFields(n.obj)) if (!getAnim(n.obj, f)) report("error", tr("动画无效 ", "Invalid animation ") + f, n);
  }
  for (const issue of h.issues())
    report(
      "warn",
      issue.target + " · " + issue.message,
      layers(p.doc).find((n) => String(n.id) === String(issue.layerId)),
    );
  status.textContent =
    "scene.pkg · " +
    (r.files.reduce((s, f) => s + f.data.byteLength, 0) / 1e6).toFixed(2) +
    " MB · " +
    errors +
    tr(" 错误 · ", " errors · ") +
    warnings +
    tr(" 警告", " warnings");
  const out = button(
    tr("导出 scene.pkg", "Export scene.pkg"),
    () => {
      p.close();
      h.publish();
    },
    true,
  );
  out.disabled = !!errors;
  p.body.prepend(row(button(tr("重新检查", "Check again"), p.refresh), out));
}
