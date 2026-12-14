import { actions, available, recipe, suggest, type Action } from "../animate";
import { button, tr, row, el, type Page } from "./studio";
export function animatePage(p: Page, locked: boolean, apply: (plan: Action[], strength: number, seconds: number) => void) {
  const n = p.node;
  if (!n || locked || !["image", "text", "model"].includes(n.kind)) {
    p.body.append(el("p", tr("请选中未锁定的图片或文字图层", "Select an unlocked image or text layer")));
    return;
  }
  const labels = [
    tr("呼吸", "Breathe"),
    tr("漂浮", "Float"),
    tr("光影", "Light"),
    tr("波纹", "Wave"),
    tr("雪", "Snow"),
    tr("雨", "Rain"),
    tr("火星", "Embers"),
    tr("光斑", "Bokeh"),
  ];
  const controls = el("section"),
    text = el("textarea"),
    note = el("p"),
    strength = el("input"),
    seconds = el("input");
  text.placeholder = tr("试试「缓慢呼吸，飘雪」", "Try “breathe with snow”");
  text.maxLength = 600;
  strength.type = "range";
  strength.min = "10";
  strength.max = "200";
  strength.value = "100";
  seconds.type = "number";
  seconds.min = "2";
  seconds.max = "30";
  seconds.value = "6";
  let plan: Action[] = [];
  const execute = button(
    tr("应用到选中层", "Apply to selection"),
    () => {
      if (!seconds.reportValidity()) return;
      apply(plan, +strength.value / 100, +seconds.value);
      p.close();
    },
    true,
  );
  seconds.required = true;
  function draw(next: Action[]) {
    plan = recipe(next).filter((id) => available(n!, id));
    execute.disabled = !plan.length;
    controls.replaceChildren(
      row(
        ...actions.map((id, i) => {
          const b = button(
            labels[i],
            () => draw(plan.includes(id) ? plan.filter((x) => x !== id) : [id, ...plan]),
            plan.includes(id),
          );
          b.disabled = !available(n!, id);
          b.setAttribute("aria-pressed", String(plan.includes(id)));
          return b;
        }),
      ),
    );
  }
  const quick = (keys: Action[]) => {
    const next = keys.filter((id) => available(n, id));
    if (!next.length) return;
    apply(next, 1, 6);
    p.close();
  };
  p.body.append(
    el("h3", n.name),
    row(
      el("strong", tr("一键动态化", "Quick animation")),
      button(tr("冬日飘雪", "Winter"), () => quick(["breathe", "snow"])),
      button(tr("暖光微尘", "Warm glow"), () => quick(["light", "bokeh"])),
      button(tr("水面细雨", "Ripple rain"), () => quick(["wave", "rain"])),
    ),
    el("h4", tr("自定义组合", "Custom mix")),
    controls,
    row(el("span", tr("关键帧强度", "Keyframe intensity")), strength, el("span", tr("循环秒数", "Cycle (s)")), seconds, execute),
    el(
      "p",
      tr(
        "保留已有动画、脚本和绑定。粒子将作为独立图层添加。",
        "Existing animation, scripts and bindings are preserved. Particles use a new layer.",
      ),
    ),
    el("h4", tr("本地创作助手", "Local assistant")),
    text,
    row(
      button(tr("生成建议", "Suggest"), async () => {
        const r = await suggest(text.value, p.signal);
        if (p.signal.aborted) return;
        draw(r.plan);
        note.textContent =
          (r.ai ? tr("本机 AI", "On-device AI") : tr("关键词匹配", "Keyword match")) +
          " · " +
          (plan.map((k) => labels[actions.indexOf(k)]).join(" + ") || tr("未匹配到可用动作", "No available actions"));
      }),
      note,
    ),
  );
  draw(["breathe"]);
}
