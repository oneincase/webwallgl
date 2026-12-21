import { getLang, onChangeLang } from "../../bench/i18n";
import type { EditorDoc, LayerNode } from "../doc";
import type { SceneAssets } from "../open";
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
  images: (files: File[]) => void;
  relink: (n: LayerNode, key: string, path: string) => void;
  history: () => string[];
  undo: (dir: "undo" | "redo") => void;
  save: () => Promise<void>;
  restore: (id: string) => Promise<void>;
  select: (n: LayerNode) => void;
  tabs: Tab[];
};
function resources(p: Page, host: Host) {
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
  const categories = [
    tr("全部", "All"),
    tr("图像", "Images"),
    tr("视频", "Video"),
    tr("音频", "Audio"),
    tr("字体", "Fonts"),
    tr("模型", "Models"),
    tr("材质", "Materials"),
    tr("粒子", "Particles"),
    tr("效果", "Effects"),
    tr("脚本", "Scripts"),
    tr("其他", "Other"),
  ];
  const patterns = [
    /\.(png|tex|jpe?g|webp|gif|avif|bmp)$/i,
    /\.(mp4|webm|mov)$/i,
    /\.(mp3|wav|ogg|flac)$/i,
    /\.(ttf|woff2?|otf)$/i,
    /^(models\/)|\.mdl$/i,
    /^materials\//i,
    /^particles\//i,
    /^(effects|shaders)\//i,
    /\.m?js$/i,
  ];
  const category = el("select"),
    report = el("section"),
    count = el("small"),
    query = p.body.querySelector("input")!;
  categories.forEach((s, i) => category.append(new Option(s, String(i))));
  function filter() {
    let visible = 0;
    for (const item of list.querySelectorAll("details")) {
      item.hidden =
        (category.value !== "0" && item.dataset.category !== category.value) ||
        !item.textContent?.toLowerCase().includes(query.value.toLowerCase());
      if (!item.hidden) visible++;
    }
    count.textContent = visible + " / " + names.length;
  }
  category.onchange = query.oninput = filter;
  const upload = el("input");
  upload.type = "file";
  upload.multiple = true;
  upload.accept = "image/*";
  upload.hidden = true;
  const insert = (files: File[]) => {
    if (files.length) {
      p.close();
      host.images(files);
    }
  };
  upload.onchange = () => insert(Array.from(upload.files ?? []));
  p.body.ondragover = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };
  p.body.ondrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    insert(Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith("image/")));
  };
  p.body.prepend(
    row(
      category,
      count,
      upload,
      button(tr("添加图片 / 拖入", "Add or drop images"), () => upload.click()),
      button(tr("检查引用和重复文件", "Audit references and duplicates"), async () => {
        const hashes = new Map<string, string>(),
          used = new Set(refs.keys()),
          progress = el("p");
        report.replaceChildren(progress);
        for (const [i, path] of names.entries()) {
          if (p.signal.aborted) return;
          progress.textContent = i + 1 + " / " + names.length;
          const data = await p.assets.read(path).catch(() => null);
          if (!data) {
            report.append(el("p", tr("无法读取 ", "Unreadable ") + path));
            continue;
          }
          const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data.slice()))).join(".");
          const prev = hashes.get(hash);
          if (prev) report.append(el("p", tr("内容重复 ", "Duplicate ") + prev + " = " + path));
          else hashes.set(hash, path);
          if (/\.json$/i.test(path)) {
            for (const m of new TextDecoder().decode(data).matchAll(/"([^"\n]+)"/g)) {
              const s = m[1].toLowerCase();
              for (const candidate of [
                s,
                "materials/" + s + ".tex",
                "materials/" + s,
                "shaders/" + s + ".frag",
                "shaders/" + s + ".vert",
              ])
                used.add(candidate);
            }
          }
        }
        const unused = names.filter((n) => !used.has(n.toLowerCase()));
        const details = el("details");
        details.append(
          el(
            "summary",
            tr("未发现静态引用，动态引用需人工确认 · ", "No static references, check dynamic paths · ") + unused.length,
          ),
          ...unused.map((path) => el("div", path)),
        );
        report.append(details);
        progress.textContent = tr("检查完成", "Audit complete");
      }),
    ),
    report,
  );
  const have = new Set(names.map((n) => n.toLowerCase()));
  for (const n of layers(p.doc))
    for (const key of ["image", "model", "particle", "font"]) {
      const ref = n.obj[key];
      if (typeof ref !== "string" || !ref.includes("/") || have.has(ref.toLowerCase())) continue;
      const choices = names.filter(
        (path) =>
          path.toLowerCase().endsWith("." + ref.split(".").pop()!.toLowerCase()) &&
          (key === "font" || path.split("/")[0].toLowerCase() === ref.split("/")[0].toLowerCase()),
      );
      const select = el("select");
      select.append(new Option(tr("选择替代资源", "Choose replacement"), ""));
      choices.forEach((path) => select.append(new Option(path, path)));
      const fix = button(tr("重新关联", "Relink"), () => {
        if (select.value) {
          host.relink(n, key, select.value);
          p.refresh();
        }
      });
      fix.disabled = true;
      select.onchange = () => (fix.disabled = !select.value);
      p.body.insertBefore(
        row(
          el("span", tr("未列出 · ", "Unlisted · ") + ref),
          button("↗ " + n.name, () => p.locate(n)),
          select,
          fix,
        ),
        list,
      );
    }
  count.textContent = String(names.length);
  for (const path of names) {
    const r = el("details"),
      label = el("summary", path);
    const i = patterns.findIndex((pattern) => pattern.test(path));
    r.dataset.category = String(i < 0 ? categories.length - 1 : i + 1);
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
    ["资源", "Assets", (p) => resources(p, host)],
    [
      "版本",
      "History",
      async (p) => {
        p.body.append(
          row(
            button(
              tr("保存版本", "Save version"),
              async () => {
                if (!host.current()) throw Error(tr("请打开场景工程", "Open a scene project"));
                await host.save();
                if (!p.signal.aborted) refresh();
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
        const { versions, removeVersion } = await import("../versions");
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
  dlg.onclose = () => {
    if (!dlg.open) controller.abort();
  };
  dlg.onkeydown = (e) => e.stopPropagation();
  trigger.onclick = () => {
    refresh();
    dlg.showModal();
  };
  return close;
}
