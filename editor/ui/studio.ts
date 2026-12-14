import { getLang, onChangeLang } from "../../bench/i18n";
import type { EditorDoc, LayerNode } from "../doc";
import type { SceneAssets } from "../open";
import { versions, removeVersion } from "../versions";
export const tr = (zh: string, en: string) => (getLang() === "zh" ? zh : en);
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", cls = "") {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}
export function row(...children: HTMLElement[]) {
  const r = el("div", "", "studio-row");
  r.append(...children);
  return r;
}
export function button(text: string, action: () => unknown, primary = false) {
  const b = el("button", text, primary ? "ed-btn studio-primary" : "ed-btn");
  b.type = "button";
  b.onclick = async () => {
    b.disabled = true;
    try {
      await action();
    } catch (e) {
      alert(String(e));
    } finally {
      b.disabled = false;
    }
  };
  return b;
}
export function search(body: HTMLElement) {
  const q = el("input");
  q.type = "search";
  q.placeholder = tr("搜索…", "Search…");
  const list = el("section");
  q.oninput = () => {
    for (const item of Array.from(list.children) as HTMLElement[])
      item.hidden = !item.textContent?.toLowerCase().includes(q.value.toLowerCase());
  };
  body.append(q, list);
  return list;
}
export function layers(d: EditorDoc) {
  const all: LayerNode[] = [];
  function add(n: LayerNode) {
    all.push(n);
    n.children.forEach(add);
  }
  d.roots.forEach(add);
  return all;
}
export type Page = {
  body: HTMLElement;
  doc: EditorDoc;
  node: LayerNode | null;
  assets: SceneAssets;
  close: () => void;
  refresh: () => void;
  signal: AbortSignal;
  locate: (n: LayerNode) => void;
};
type Tab = [string, string, (p: Page) => unknown];
type Host = {
  current: () => { doc: EditorDoc; node: LayerNode | null; assets: SceneAssets; location: string } | null;
  history: () => string[];
  undo: (dir: "undo" | "redo") => void;
  save: () => Promise<void>;
  restore: (id: string) => Promise<void>;
  select: (n: LayerNode) => void;
  tabs: Tab[];
};
function resources(p: Page) {
  const list = search(p.body),
    refs = new Map<string, Set<LayerNode>>();
  function scan(v: unknown, n: LayerNode) {
    if (typeof v === "string") {
      const k = v.toLowerCase();
      if (!refs.has(k)) refs.set(k, new Set());
      refs.get(k)!.add(n);
    } else if (v && typeof v === "object") Object.values(v).forEach((x) => scan(x, n));
  }
  layers(p.doc).forEach((n) => scan(n.obj, n));
  const names = p.assets.list().slice().sort();
  list.append(el("h4", tr("资源 · 直接引用 ", "Files · direct references ") + names.length));
  for (const path of names) {
    const r = el("details"),
      label = el("summary", path);
    r.append(label);
    r.ontoggle = async () => {
      if (!r.open || r.children.length > 1) return;
      const info = el("div", "…");
      r.append(info);
      try {
        const data = await p.assets.read(path);
        if (p.signal.aborted) return;
        info.textContent = data ? data.byteLength.toLocaleString() + " B" : tr("无法读取", "Unavailable");
        if (data && /\.(png|jpe?g|webp|gif)$/i.test(path)) {
          const img = el("img");
          img.src = URL.createObjectURL(new Blob([data.slice()]));
          p.signal.addEventListener("abort", () => URL.revokeObjectURL(img.src));
          info.append(img);
        }
        for (const n of refs.get(path.toLowerCase()) ?? []) info.append(button("↗ " + n.name, () => p.locate(n)));
      } catch (e) {
        info.textContent = String(e);
      }
    };
    list.append(r);
  }
}
export function studio(host: Host) {
  const dlg = el("dialog", "", "studio"),
    trigger = el("button", "", "ed-btn");
  trigger.id = "tb-studio";
  document.getElementById("tb-export")!.before(trigger);
  document.body.append(dlg);
  const translate = () => (trigger.textContent = tr("工作室", "Studio"));
  translate();
  onChangeLang(translate);
  let active = 0,
    controller = new AbortController();
  const close = () => {
    controller.abort();
    dlg.close();
  };
  const tabs: Tab[] = [
    ["资源", "Assets", resources],
    [
      "版本",
      "History",
      async (p) => {
        p.body.append(
          row(
            button(
              tr("保存版本", "Save version"),
              async () => {
                await host.save();
                refresh();
              },
              true,
            ),
            ...(["undo", "redo"] as const).map((d, i) =>
              button(i ? "↷" : "↶", () => {
                host.undo(d);
                refresh();
              }),
            ),
          ),
        );
        const list = el("section");
        p.body.append(list);
        for (const v of await versions()) {
          if (p.signal.aborted) return;
          const img = el("img");
          if (v.image) {
            img.src = URL.createObjectURL(v.image);
            p.signal.addEventListener("abort", () => URL.revokeObjectURL(img.src));
          }
          const entry = row(
            img,
            el(
              "span",
              v.title +
                " · " +
                (v.auto ? tr("自动", "Auto") : tr("手动", "Manual")) +
                " · " +
                new Date(v.date).toLocaleString() +
                " · " +
                (v.bytes / 1e6).toFixed(2) +
                " MB",
            ),
            button(tr("打开副本", "Open copy"), async () => {
              await host.restore(v.id);
              close();
            }),
            button("×", async () => {
              if (confirm(tr("删除版本？", "Delete version?"))) {
                await removeVersion(v.id);
                refresh();
              }
            }),
          );
          list.append(entry);
        }
        p.body.append(el("h4", tr("操作记录", "Edit history")), ...host.history().map((x) => el("div", x)));
      },
    ],
    ...host.tabs,
  ];
  function refresh() {
    controller.abort();
    controller = new AbortController();
    const signal = controller.signal;
    const current = host.current(),
      body = el("div", "", "studio-body"),
      nav = el("nav");
    dlg.replaceChildren(
      row(el("strong", current?.doc.title ?? tr("工作室", "Studio")), el("small", current?.location), button("×", close)),
      nav,
      body,
    );
    tabs.forEach(([zh, en], i) =>
      nav.append(
        button(
          tr(zh, en),
          () => {
            active = i;
            refresh();
          },
          active === i,
        ),
      ),
    );
    if (!current && active !== 1) {
      body.textContent = tr("请打开场景工程", "Open a scene project");
      return;
    }
    const page = {
      ...current,
      body,
      signal,
      close,
      refresh,
      locate: (n: LayerNode) => {
        close();
        host.select(n);
      },
    } as Page;
    Promise.resolve()
      .then(() => {
        if (!signal.aborted) return tabs[active][2](page);
      })
      .catch((e) => body.append(el("p", String(e))));
  }
  dlg.onclose = () => controller.abort();
  dlg.onkeydown = (e) => e.stopPropagation();
  trigger.onclick = () => {
    refresh();
    dlg.showModal();
  };
  return close;
}
