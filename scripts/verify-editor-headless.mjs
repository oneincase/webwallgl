/**
 * verify-editor 的真浏览器部分（`node scripts/verify-editor.mjs --headless` 调用）。
 *
 * 自起 vite（WE_LIBRARY 指向临时库，保存产物不落进真实壁纸库），真 GPU Chrome：
 *   K. 引擎编辑器控制面：在页面里经公开出口 `api/editor` 另挂一个实例（pkg 形态），
 *      逐个 API 断言数值语义（时钟 / 出图 / 拾取 / 活层 / 热改 / 轮廓 / 位移换算）。
 *   L. 编辑器页端到端（松散形态）：真鼠标 / 键盘事件（CDP Input）驱动 —— 树选中、
 *      检视器热改、旋转柄 / 角点 / 平移拖拽、点选与 Alt 轮换、锁定、复制 / 重排 / 删除、
 *      撤销重做、逐帧、导出 PNG、下载 zip、自动保存到项目文件夹、重新打开、⌘S 覆盖。
 *   Q. 新建端到端：空白 / 纯色 / 图片背景模板，选图与拖入（含 webp 转码）加层，撤销重做，
 *      自动保存到项目文件夹，编辑器重新打开与预览渲染页播放 —— 判据是 CDP 截图的真实像素。
 *   R. 自动保存：刷新没有草稿横幅；再打开同一项目文件夹，图层还在。
 *
 * 编辑器页本身不暴露任何调试探针（verify-arch 断言），所以 L 只看 DOM 状态与盘上产物；
 * 需要的几何（手柄位置）由 K 那个同尺寸的旁挂实例经公开 API 算出 —— 两者同一套 fit 数学。
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ROOT, imp, readEditorSources } from "./lib/verify-kit.mjs";

const FIXTURE = process.env.WE_EDITOR_ITEM || "beach";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, eps) => Math.abs(a - b) <= eps;
/** 页内片段：元素在检视器未选中的标签页里就先点开那一页（hidden 的输入框 focus 不上） */
const REVEAL = `const reveal = (el) => { const p = el?.closest('.ed-insp-panel[hidden]'); if (p) document.querySelector('.ed-insp-tab[data-tab="' + p.dataset.tab + '"]').click(); return el; };`;
/** 内置粒子预设（editor/particles.ts PARTICLE_PRESETS）；插件还能再贡献，故只断言这四个都在。 */
const BUILTIN_PRESETS = ["snow", "rain", "embers", "bokeh"];

export async function runEditorHeadless({ check, section, tmpRoot, cleanups, LIB }) {
  var src = path.join(LIB, FIXTURE);
  if (!fs.existsSync(path.join(src, "scene.json")) || !fs.existsSync(path.join(src, "scene.pkg"))) {
    check(false, `夹具 ${FIXTURE} 需要同时有 scene.json 与 scene.pkg（WE_EDITOR_ITEM 可换）`);
    return;
  }
  // 临时库：<fixture> = 完整目录（松散形态优先）；<fixture>-pkg = 只留包（走 pkg 形态）
  var lib = path.join(tmpRoot, "lib-headless");
  fs.cpSync(src, path.join(lib, FIXTURE), { recursive: true });
  var pkgItem = `${FIXTURE}-pkg`;
  fs.mkdirSync(path.join(lib, pkgItem), { recursive: true });
  for (const f of ["project.json", "scene.pkg"]) fs.copyFileSync(path.join(src, f), path.join(lib, pkgItem, f));
  var sceneJson = JSON.parse(fs.readFileSync(path.join(src, "scene.json"), "utf8"));
  var objects = sceneJson.objects;

  var prevLib = process.env.WE_LIBRARY;
  process.env.WE_LIBRARY = lib;
  cleanups.push(() => {
    if (prevLib === undefined) delete process.env.WE_LIBRARY;
    else process.env.WE_LIBRARY = prevLib;
  });
  var port = await new Promise((res) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
  var { createServer } = await import("vite");
  var server = await createServer({
    root: ROOT,
    configFile: path.join(ROOT, "vite.config.ts"),
    server: { port, host: "127.0.0.1", strictPort: true, open: false },
    logLevel: "error",
  });
  await server.listen();
  cleanups.push(() => server.close());
  var origin = `http://127.0.0.1:${port}`;
  // 假目录保存竞态的确定性复现：真宿主 + 假目录源码，在 Chrome 起来之前跑完（不把页面自己的请求卷进来）。
  await runPickerRaceCheck({ check, origin, lib });

  var { launchHeadless, instrument } = await imp("scripts/headless-gpu.mjs");
  var session = await launchHeadless({ url: "about:blank", task: "verify-editor", width: 1440, height: 900 });
  cleanups.push(() => session.close());
  instrument(session, { width: 1440, height: 900 });
  var cdp = session.pageCdp;
  // 假目录的保存纪律（守卫先咬，坏了就不用等真机轮才发现「少一个文件」）：
  // 真机轮 409 的根因在这个假目录里，不在页面也不在产品侧（见 pickerGuardBad 的注释与 /tmp/repro409/）。
  var pickerSrc = fs.readFileSync(path.join(ROOT, "scripts/e2e-dir-picker.js"), "utf8");
  var hostSrc = fs.readFileSync(path.join(ROOT, "host/wallpaper-host.ts"), "utf8");
  var pickerBad = pickerGuardBad(pickerSrc, fs.readFileSync(fileURLToPath(import.meta.url), "utf8"), hostSrc);
  check(
    pickerBad.length === 0,
    `e2e 假目录保存纪律（save-begin 单飞 + 成功后才置 begun + 宿主写请求串行 + 宿主按 itemId 串行/P2 + save-begin 原子换名/P1 + 409 换新 id 重试 + run 内 id 唯一 + 存盘失败现场）：${
      pickerBad.join("；") || "OK"
    }`,
  );
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: pickerSrc,
  });
  var walkRel = (dir, base, out = []) => {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(".")) continue;
      const abs = path.join(dir, name);
      if (fs.statSync(abs).isDirectory()) walkRel(abs, base, out);
      else out.push(path.relative(base, abs).split(path.sep).join("/"));
    }
    return out;
  };
  var beachFiles = walkRel(path.join(lib, FIXTURE), path.join(lib, FIXTURE));
  var ev = (expr, timeoutMs = 60000) => session.evaluate(expr, { awaitPromise: true, timeoutMs });
  var waitFor = (expr, timeoutMs = 60000) => session.waitFor(expr, { timeoutMs });

  // ---- 真输入（CDP Input：产生可信的 pointer / mouse / key 事件，含指针捕获） ----
  var MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
  var mouse = (type, x, y, { buttons = 0, modifiers = 0 } = {}) =>
    cdp.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: 1, modifiers });
  var click = async ([x, y], modifiers = 0) => {
    await mouse("mouseMoved", x, y, { modifiers });
    await mouse("mousePressed", x, y, { buttons: 1, modifiers });
    await mouse("mouseReleased", x, y, { modifiers });
    await sleep(60);
  };
  var drag = async ([x0, y0], [x1, y1], modifiers = 0, steps = 10) => {
    await mouse("mouseMoved", x0, y0, { modifiers });
    await sleep(50);
    await mouse("mousePressed", x0, y0, { buttons: 1, modifiers });
    for (let i = 1; i <= steps; i++) {
      await mouse("mouseMoved", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, { buttons: 1, modifiers });
      await sleep(16);
    }
    await mouse("mouseReleased", x1, y1, { modifiers });
    await sleep(120);
  };
  var KEYS = { z: [90, "KeyZ"], y: [89, "KeyY"], d: [68, "KeyD"], s: [83, "KeyS"], Delete: [46, "Delete"], Backspace: [8, "Backspace"], Escape: [27, "Escape"], a: [65, "KeyA"], c: [67, "KeyC"], v: [86, "KeyV"], x: [88, "KeyX"] };
  var key = async (k, modifiers = 0) => {
    const [vk, code] = KEYS[k];
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await sleep(60);
  };
  var clickSel = async (sel) => {
    // 目标在检视器未选中的标签页里：先像用户一样点开那一页
    const tab = await ev(`(() => { const p = document.querySelector(${JSON.stringify(sel)})?.closest('.ed-insp-panel[hidden]'); if (!p) return null; const r = document.querySelector('.ed-insp-tab[data-tab="' + p.dataset.tab + '"]').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    if (tab) await click(tab);
    // 目标在滚动容器（检视器 / 图层树）的视口之外时，真鼠标点不到（elementFromPoint 是 null）：
    // 先像用户一样滚到可见处。block:"nearest" 对已经完整可见的元素不动滚动位置。
    await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el) el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); return true; })()`);
    await sleep(80);
    const r = await ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await click(r);
  };

  // ---- 项目保存位置：默认浏览器存储，真目录必须显式选 ----
  /** 「打开项目」对话框 →「打开本地文件夹…」：只有明确选本机文件夹才走真目录（e2e 假选择器） */
  var openLocal = async () => {
    await clickSel("#tb-open-dir");
    await waitFor(`!!document.querySelector('#vdir-dlg')?.open`, 30000);
    await clickSel("#vdir-local");
  };
  /** 等盘上文件出现（真目录由 e2e 假目录异步镜像到 lib/） */
  var waitFileOnDisk = async (p, ms = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (fs.existsSync(p)) return true;
      await sleep(120);
    }
    return fs.existsSync(p);
  };
  /** 浏览器存储里的工程整份落到本机文件夹（状态栏 / 工程卡那颗按钮）；已经是真目录就直接返回 */
  var saveToLocal = async () => {
    if (!(await ev(`!!localStorage.getItem('webwallgl-vdir-last')`))) return null;
    // task-22：真因窗口只在「已经有一个 flush 过了 dir 检查、正在写盘」时才打开（editor/main.ts
    // flushAutosave 的 :2452 dir 检查 → :2458 记账之间）。状态栏 #st-save 在 saving 期间显示 st.saving
    // （renderSaveStatus()），等它出现再点，是页面外能做到的最强逼近；没等到也照点（页面干净时本来就
    // 没有在飞的 flush），上限 1.2s、20ms 轮询，不影响别的段。
    const SAVING = `/保存中|Saving/.test(document.querySelector('#st-save')?.textContent || '')`;
    if (!(await ev(SAVING))) await waitFor(SAVING, { timeoutMs: 1200, pollMs: 20 }).catch(() => false);
    await clickSel("#st-save");
    await waitFor(`!localStorage.getItem('webwallgl-vdir-last')`, 30000);
    const id = await ev(`sessionStorage.getItem("wwgl-e2e-project")`);
    // task-22 判据的读法（Lead 修 harness 竞态）：账本必须**等到**写盘落定后再快照。
    // `#st-save` 的完成条件是 `webwallgl-vdir-last` 被清（adoptProject 里那一步），而 flushAutosave 的
    // save-file 请求是 adoptProject 之后才发的 ⇒ 此前单次快照只会看到探针写的 `.webwallgl-write-test`，
    // 盘上 project.json 却会在随后 15s 轮询里出现（U / AJ 两处调用点必红，且是判据自身的时序错，
    // 不是产品缺陷）。这里改成有界等账本出现 project.json：真的没走真目录（changed=[] 那条路）时
    // 等满就红，判据的判别力不变。
    const ioOf = async () => await ev(`(window.__e2eIo || {})[${JSON.stringify(String(id))}] || null`);
    const wrote = await waitFileOnDisk(path.join(lib, String(id), "project.json"));
    let io = await ioOf();
    for (let i = 0; i < 100 && !(io && Array.isArray(io.paths) && io.paths.includes("project.json")); i++) {
      await sleep(120);
      io = await ioOf();
    }
    if (!wrote) {
      // 真机轮就在这里红过，而原来只有一句「少 project.json」，真因（宿主 409 被假目录原样抛成 保存失败）看不到。
      // 现场：页面最后几条与「写到哪个目录」有关的日志（log.autosaved 带目录名）/ 假目录 I/O 账本
      // （哪个 id 收到过哪几个文件 —— changed=[] 那条路是真目录一个 project.json 都没有）/ 宿主冲突 / 换 id 重试。
      const errs = await ev(
        `[...document.querySelectorAll('#ed-con-body > div')].map((d) => d.textContent).filter((t) => /保存失败|保存用时|Save failed|Save took|Error|已自动保存|Autosaved|已存到本机文件夹|Saved to the local|项目文件夹|Project folder|正在保存|Saving: collecting/.test(t)).slice(-12)`,
      );
      const conflicts = await ev(`JSON.stringify(window.__e2eConflicts || [])`);
      const retries = await ev(`JSON.stringify(window.__e2eRetries || [])`);
      const dirPath = path.join(lib, String(id));
      const exists = fs.existsSync(dirPath);
      const marked = exists && fs.existsSync(path.join(dirPath, ".webwallgl-editor"));
      const listed = exists ? fs.readdirSync(dirPath).sort().join(",") || "(空目录)" : "(目录不存在)";
      console.log(
        `  · 存到本机文件夹失败现场：id=${id} 目录=${exists ? "存在" : "不存在"} 编辑标记=${marked ? "有" : "无"} 盘上=[${listed}]\n    页面报错=${JSON.stringify(errs)}\n    假目录 I/O=${JSON.stringify(io)}\n    宿主冲突=${conflicts}\n    假目录换 id 重试=${retries}`,
      );
    }
    check(
      typeof id === "string" && /^editor-/.test(id) && fs.existsSync(path.join(lib, id, "project.json")),
      `「存到本机文件夹…」：浏览器存储里的工程整份落到真目录（${id}${wrote ? "" : "；失败现场见上一行"}）`,
    );
    // task-22 判据：健康的存盘**一定**会在真目录上发出 project.json 的 save-file 请求（adoptProject 清空
    // 指纹后 changed 必然含它）。真目录一次都没收到 ⇒ flushAutosave 走了 changed=[] 那条路（在飞 flush 把
    // 旧目录的指纹记到了新目录头上，而它同时把 dirty 置回 false ⇒ 之后不再有 flush），现场就是
    // 「只剩 .webwallgl-editor」+ 保存用时 0.0s + 0 条 保存失败。这条与盘上文件断言互补：盘上可能被
    // 「写了别的名字 / 写晚了」掩盖，账本不会被掩盖。
    check(
      !!io && Array.isArray(io.paths) && io.paths.includes("project.json"),
      `存到本机文件夹：真目录收到过 project.json 的写请求（${id}；假目录 I/O=${JSON.stringify(io)}）`,
    );
    return id;
  };

  /** 清掉编辑器自己的 IndexedDB（草稿 + 虚拟工程）与「上次打开」，让 e2e 从干净状态开始 */
  var clearLocalStore = () =>
    ev(`(async () => {
      for (const n of ['webwallgl-editor', 'webwallgl-vdir']) {
        await new Promise((ok) => { const r = indexedDB.deleteDatabase(n); r.onsuccess = r.onerror = r.onblocked = () => ok(true); });
      }
      try { localStorage.removeItem('webwallgl-vdir-last'); } catch (e) { /* 无痕 */ }
      return true;
    })()`);

  // ---- 编辑器页 DOM 状态 ----
  var READY = "/首帧就绪|First frame ready/";
  var SAVED = "/保存用时|Save took/";
  var savedCount = () => ev(`[...document.querySelectorAll('#ed-con-body > div')].filter((d) => ${SAVED}.test(d.textContent)).length`);
  var waitSaved = async (before) => {
    await waitFor(`[...document.querySelectorAll('#ed-con-body > div')].filter((d) => ${SAVED}.test(d.textContent)).length > ${before}`, 120000);
    await sleep(200);
  };
  var readyCount = () => ev(`[...document.querySelectorAll('#ed-con-body > div')].filter((d) => ${READY}.test(d.textContent)).length`);
  var errorLines = () => ev(`[...document.querySelectorAll('#ed-con-body > div.error')].map((d) => d.textContent)`);
  var treeNames = () => ev(`[...document.querySelectorAll('#ed-tree .ed-node .ed-node-name')].map((n) => n.textContent)`);
  var selectedName = () => ev(`document.querySelector('#ed-tree .ed-node.selected .ed-node-name')?.textContent ?? null`);
  var numInputs = () => ev(`[...document.querySelectorAll('#ed-inspector fieldset.ed-form input[type=number]')].map((i) => Number(i.value))`);
  var dirtyTitle = () => ev(`document.querySelector('#ed-doc-title').textContent.startsWith('● ')`);
  var canvasRect = () => ev(`(() => { const r = document.querySelector('#ed-stage canvas:not(#ed-overlay)').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
  /** 等一次整场景重挂完成（结构编辑 / 撤销重做 / 重新加载） */
  var waitRemount = async (before) => {
    await waitFor(`[...document.querySelectorAll('#ed-con-body > div')].filter((d) => ${READY}.test(d.textContent)).length > ${before}`);
    await waitFor(`!document.querySelector('#tb-export').disabled`);
    await sleep(150);
  };
  var rowCenter = (name) =>
    ev(`(() => { const n = [...document.querySelectorAll('#ed-tree .ed-node')].find((r) => r.querySelector('.ed-node-name').textContent === ${JSON.stringify(name)}); if (!n) return null; const r = n.getBoundingClientRect(); return [r.left + 40, r.top + r.height / 2]; })()`);
  var rowButton = (name, cls) =>
    ev(`(() => { const n = [...document.querySelectorAll('#ed-tree .ed-node')].find((r) => r.querySelector('.ed-node-name').textContent === ${JSON.stringify(name)}); const b = n?.querySelector(${JSON.stringify(cls)}); if (!b) return null; const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  /** 检视器数值框：focus（记 before）→ 改值 → input（热改）→ change（入栈） */
  var setInputs = (values) =>
    ev(`(() => {
      ${REVEAL}
      const ins = [...document.querySelectorAll('#ed-inspector fieldset.ed-form input[type=number]')];
      const v = ${JSON.stringify(values)};
      reveal(ins[0]).focus();
      for (const [i, x] of Object.entries(v)) { ins[i].value = String(x); ins[i].dispatchEvent(new Event('input', { bubbles: true })); }
      for (const i of Object.keys(v)) ins[i].dispatchEvent(new Event('change', { bubbles: true }));
      ins[0].blur();
      return true;
    })()`);
  /** 拦截页面的 <a download>.click()：返回 { name, base64 } */
  var captureDownload = async (trigger) => {
    await ev(`(() => {
      window.__dl = null;
      const orig = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (!this.download) return orig.call(this);
        const name = this.download;
        window.__dl = fetch(this.href).then((r) => r.arrayBuffer()).then((b) => {
          let s = ''; const u = new Uint8Array(b);
          for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
          return { name, base64: btoa(s) };
        });
        HTMLAnchorElement.prototype.click = orig;
      };
      return true;
    })()`);
    await trigger();
    await waitFor(`!!window.__dl`, 60000);
    return ev(`window.__dl`, 120000);
  };

  // ════════════════════════════════════════════════════════════════════════
  // 打开编辑器页（松散形态）
  // ════════════════════════════════════════════════════════════════════════
  var editorReady = `(document.querySelector('#ed-empty .ed-empty-hint')?.textContent || '').length > 8`;
  await cdp.send("Page.navigate", { url: `${origin}/editor/index.html` });
  await waitFor(editorReady, 90000);
  await ev(`(() => { window.__e2eMode = 'seed'; window.__e2eSeed = ${JSON.stringify({ base: `${origin}/media/dev/${FIXTURE}/`, paths: beachFiles })}; return true; })()`);
  await openLocal();
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${objects.length}`, 90000);
  await waitFor(`!document.querySelector('#tb-export').disabled`, 90000);
  await waitFor(`${READY}.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  await sleep(500);
  var cr = await canvasRect();

  // ════════════════════════════════════════════════════════════════════════
  // K. 引擎编辑器控制面（同页旁挂 pkg 形态实例，尺寸与编辑器画布一致）
  // ════════════════════════════════════════════════════════════════════════
  section(`K. 引擎编辑器控制面（${pkgItem}，pkg 形态，${Math.round(cr.w)}×${Math.round(cr.h)}）`);
  var k = await ev(`(async () => {
    const api = await import('/renderer/src/api/editor.ts');
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-6000px;top:0;width:${cr.w}px;height:${cr.h}px';
    document.body.appendChild(host);
    const inst = await api.mount(host, { source: api.httpSource('${origin}/media/dev/${pkgItem}'), fit: 'cover', renderDpr: 1, volume: 0 });
    const ed = api.editorOf(inst);
    window.__verifyK = { api, inst, ed, host };
    const out = { hasEd: !!ed, info: inst.info };
    out.layers = ed.getLayers();
    inst.pause();
    await ed.seek(2.5);
    out.tSeek = ed.time;
    await new Promise((r) => setTimeout(r, 200));
    out.tPausedLater = ed.time;
    await ed.step(3, 60);
    out.tStep = ed.time;
    let seekErr = '';
    try { await ed.seek(NaN); } catch (e) { seekErr = e.message; }
    out.seekErr = seekErr;
    ed.setTimeScale(0.5);
    out.scale = ed.timeScale;
    inst.resume();
    const t0 = ed.time, w0 = performance.now();
    await new Promise((r) => setTimeout(r, 600));
    out.rate = (ed.time - t0) / ((performance.now() - w0) / 1000);
    ed.setTimeScale(1);
    inst.pause();
    const dims = async (b) => { const bmp = await createImageBitmap(b); const d = [bmp.width, bmp.height]; bmp.close(); return d; };
    const png = await ed.capture({ width: 320 });
    out.png = { type: png.type, dims: await dims(png) };
    const jpg = await ed.capture({ width: 640, height: 360, type: 'image/jpeg', quality: 0.8 });
    out.jpg = { type: jpg.type, dims: await dims(jpg) };
    out.full = await dims(await ed.capture({ width: 1920, height: 1080 }));
    await ed.capture({ time: 1, width: 64 });
    out.tCapture = ed.time;
    const pix = async () => {
      const b = await ed.capture({ width: 160, height: 90 });
      const bmp = await createImageBitmap(b);
      const c = new OffscreenCanvas(160, 90); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
      return g.getImageData(0, 0, 160, 90).data;
    };
    const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return s / (a.length / 4 * 3); };
    out.props = Object.fromEntries(out.layers.map((l) => [l.id, ed.getLayerProps(l.id)]));
    out.outline = Object.fromEntries(out.layers.map((l) => [l.id, ed.getLayerOutline(l.id)]));
    out.missing = { props: ed.getLayerProps(9999), outline: ed.getLayerOutline(9999) };
    let setErr = '';
    try { await ed.setLayerProps(9999, { alpha: 0 }); } catch (e) { setErr = e.message; }
    out.setErr = setErr;
    const top = out.layers[out.layers.length - 1].id;
    const a = out.outline[top].anchor;
    out.hitAnchor = ed.hitTestAt(a[0], a[1]).map((h) => h.id);
    out.hitOutside = ed.hitTestAt(-50, -50).map((h) => h.id);
    out.delta = ed.screenDeltaToLocal(top, 10, 10);
    await ed.setLayerProps(top, { origin: [960, 540, 0], scale: [0.3, 0.3, 1], angles: [0, 0, 0] });
    out.afterSet = ed.getLayerProps(top);
    out.outlineSet = ed.getLayerOutline(top);
    await ed.setLayerProps(top, { visible: false });
    out.hitHidden = ed.hitTestAt(${cr.w / 2}, ${cr.h / 2}).map((h) => h.id);
    out.hitHiddenIncl = ed.hitTestAt(${cr.w / 2}, ${cr.h / 2}, { includeHidden: true }).map((h) => h.id);
    out.visAfter = ed.getLayerProps(top).visible;
    await ed.setLayerProps(top, { visible: true, alpha: 0.25, color: [1, 0.5, 0] });
    out.tint = ed.getLayerProps(top);
    const base = await pix();
    for (const l of out.layers) await ed.setLayerProps(l.id, { visible: false });
    out.diffHidden = diff(base, await pix());
    for (const l of out.layers) await ed.setLayerProps(l.id, { visible: true });
    out.diffBack = diff(base, await pix());
    out.top = top;
    return out;
  })()`, 120000);

  check(k.hasEd, "editorOf：场景实例给出控制面");
  check(k.layers.length === objects.length, `getLayers：图层数与 scene.json 一致（${k.layers.length}）`);
  check(k.layers.every((l, i) => l.id === objects[i].id && l.name === (objects[i].name ?? "") && l.index === i), "getLayers：id / 名称 / 绘制序号与文档对应");
  check(near(k.tSeek, 2.5, 1e-3) && near(k.tPausedLater, 2.5, 1e-3), `seek：暂停中定格到目标时间且不走（${k.tSeek.toFixed(3)} → ${k.tPausedLater.toFixed(3)}）`);
  check(near(k.tStep, 2.55, 2e-3), `step(3, 60)：暂停中逐帧推进 3/60s（${k.tStep.toFixed(4)}）`);
  check(/invalid time/.test(k.seekErr), "seek(NaN) 拒绝");
  check(k.scale === 0.5 && near(k.rate, 0.5, 0.15), `setTimeScale(0.5)：时钟按半速走（实测 ${k.rate.toFixed(2)}×）`);
  check(k.png.type === "image/png" && k.png.dims.join("x") === `320x${Math.round((320 * cr.h) / cr.w)}`, `capture：只给宽按画布比例出图（${k.png.dims.join("x")}）`);
  check(k.jpg.type === "image/jpeg" && k.jpg.dims.join("x") === "640x360", "capture：指定 jpeg 与尺寸");
  check(k.full.join("x") === "1920x1080", "capture：可出超过画布的场景原生分辨率");
  check(near(k.tCapture, 1, 1e-3), "capture({time})：先 seek 再出图");
  var top = k.top;
  var topObj = objects.find((o) => o.id === top);
  var vec = (s) => String(s).trim().split(/\s+/).map(Number);
  var [ox, oy] = vec(topObj.origin);
  var [sx] = vec(topObj.scale);
  check(near(k.props[top].origin[0], ox, 1e-3) && near(k.props[top].origin[1], oy, 1e-3) && near(k.props[top].scale[0], sx, 1e-3), "getLayerProps：变换与 scene.json 一致");
  var cssPerWorld = cr.w / 1920;
  var anchorTop = k.outline[top].anchor;
  check(near(anchorTop[0], ox * cssPerWorld, 1.5) && near(anchorTop[1], (1080 - oy) * cssPerWorld, 1.5), `getLayerOutline：锚点 = 世界坐标按 cover 换算到画布 CSS（${anchorTop.map((v) => v.toFixed(1))}）`);
  check(k.missing.props === null && k.missing.outline === null && /not found/.test(k.setErr), "不存在的图层：读返回 null、写拒绝");
  check(k.hitAnchor[0] === top, `hitTestAt：锚点处最上层命中（${JSON.stringify(k.hitAnchor)}）`);
  check(k.hitOutside.length === 0, "hitTestAt：画布外无命中");
  check(near(k.delta[0], 10 / cssPerWorld, 1e-3) && near(k.delta[1], -10 / cssPerWorld, 1e-3), `screenDeltaToLocal：CSS 位移 → 世界位移（y 翻转，${k.delta.map((v) => v.toFixed(2))}）`);
  check(near(k.afterSet.origin[0], 960, 1e-6) && near(k.afterSet.scale[0], 0.3, 1e-6), "setLayerProps → getLayerProps 读回一致");
  check(near(k.outlineSet.anchor[0], cr.w / 2, 1) && near(k.outlineSet.anchor[1], cr.h / 2, 1), "setLayerProps 后轮廓跟着走（锚点到画布中心）");
  check(!k.hitHidden.includes(top) && k.hitHiddenIncl.includes(top) && k.visAfter === false, "隐藏层：缺省不参与拾取，includeHidden 时参与");
  check(near(k.tint.alpha, 0.25, 1e-6) && k.tint.color.join(",") === "1,0.5,0", "alpha / color 热改读回一致");
  check(k.diffHidden > 10 && k.diffBack < 2, `可见性热改真的改了画面（全隐藏逐像素差 ${k.diffHidden.toFixed(1)}，恢复后差 ${k.diffBack.toFixed(2)}）`);
  {
    const r = await ev(`(async () => { const { inst, ed } = window.__verifyK; inst.destroy({ releasePkgCache: true }); let err = ''; try { await ed.seek(1); } catch (e) { err = e.message; } return { layers: ed.getLayers().length, hit: ed.hitTestAt(1, 1).length, props: ed.getLayerProps(1), err }; })()`);
    check(r.layers === 0 && r.hit === 0 && r.props === null && !!r.err, "销毁后：读接口返回空、写接口报错");
  }

  // ════════════════════════════════════════════════════════════════════════
  // M12. 引擎写测（真浏览器）：增量装配 / GL overlay 的「出帧 A/B」
  //
  // A/B 口径：同一夹具、同一暂停帧号（pause + seek 2.5 + 两个 rAF），
  // 只差**一个**引擎操作；每次都走同一个 ed.capture({width:160,height:90})，
  // 再按逐像素三通道绝对差均值比。四组对照：
  //   - 负对照：同一状态连出两张 → 差 = 这个夹具的**帧间噪声底**；
  //   - 正对照：隐藏最上层 → 必须显著高于噪声底（画面确实由引擎操作决定）；
  //   - 复原对照：热增删 / 热重排做完反向操作 → 必须落回噪声带；
  //   - 增量对照：单步操作（热增挪位 / 热重排）必须高出噪声带。
  // GL overlay 的 A/B 是「切换后端不影响编辑器出图」（overlay 画在 capture 之后）。
  //
  // 为什么不判「逐位 0」：夹具 beach 的 palms / clouds 是**模型动画层**，引擎的模型 /
  // 关键帧推进吃渲染循环的实时 dt，`pause()` + `seek()` 只冻住场景时钟、冻不住它，
  // 于是同一状态连出两张本身就有 ~0.75 的逐像素差（K 段对同一现象用的口径是
  // `diffBack < 2`）。所以 M12 的 A/B 判据统一落在噪声带内 = 「没有可归因于本次操作的
  // 变化」，分辨力交给正 / 增量对照。AB_BAND 取 3 = 实测噪声底的 4 倍。
  // ════════════════════════════════════════════════════════════════════════
  section(`M12. 引擎写测：增量装配 / GL overlay 出帧 A/B（${pkgItem}）`);
  var m12 = await ev(
    `(async () => {
    const api = await import('/renderer/src/api/editor.ts');
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-6000px;top:0;width:${cr.w}px;height:${cr.h}px';
    document.body.appendChild(host);
    const inst = await api.mount(host, { source: api.httpSource('${origin}/media/dev/${pkgItem}'), fit: 'cover', renderDpr: 1, volume: 0 });
    const ed = api.editorOf(inst);
    const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const pix = async () => {
      const b = await ed.capture({ width: 160, height: 90 });
      const bmp = await createImageBitmap(b);
      const c = new OffscreenCanvas(160, 90); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
      return Array.from(g.getImageData(0, 0, 160, 90).data);
    };
    const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i+1] - b[i+1]) + Math.abs(a[i+2] - b[i+2]); return s / (a.length / 4 * 3); };
    const out = {};
    inst.pause();
    await ed.seek(2.5);
    await raf();
    const layers0 = ed.getLayers();
    const n0 = layers0.length;
    const idTop = layers0[n0 - 1].id;
    const idBottom = layers0[0].id;
    out.n0 = n0; out.idTop = idTop; out.idBottom = idBottom;
    const f0 = await pix();
    out.diffRepeat = diff(f0, await pix());
    out.outlineTop = ed.getLayerOutline(idTop) || { anchor: [0, 0], corners: null };
    out.anchorTop = out.outlineTop.anchor;
    await ed.setLayerProps(idTop, { visible: false });
    out.diffHide = diff(f0, await pix());
    await ed.setLayerProps(idTop, { visible: true });
    out.diffShowBack = diff(f0, await pix());
    // ---- B1 热增：复制最上层（不重建场景）----
    out.hotCheck = ed.canHotAddLayer({ duplicateOf: idTop });
    const added = await ed.addLayer({ duplicateOf: idTop });
    out.added = { id: added.id, name: added.name, kind: added.kind, index: added.index };
    out.src = { id: idTop, name: layers0[n0 - 1].name, kind: layers0[n0 - 1].kind };
    out.nAfterAdd = ed.getLayers().length;
    out.orderAfterAdd = ed.getLayers().map((l) => l.id);
    out.outlineDup = ed.getLayerOutline(added.id);
    out.hitAfterAdd = ed.hitTestAt(out.anchorTop[0], out.anchorTop[1]).map((h) => h.id);
    out.frameAfterAdd = diff(f0, await pix());
    // 复制层与源层同位同纹：只改 alpha 是「同色叠同色」，画面可能逐位不变。
    // 改成把它挪走 + 缩小，合成结果必然可用作「新层确实参与了这一帧」的证据。
    await ed.setLayerProps(added.id, { origin: [480, 270, 0], scale: [0.3, 0.3, 1] });
    out.frameAfterAddMove = diff(f0, await pix());
    await ed.removeLayer(added.id);
    out.nAfterRemove = ed.getLayers().length;
    out.frameAfterRemove = diff(f0, await pix());
    out.propsAfterRemove = ed.getLayerProps(added.id);
    out.hitAfterRemove = ed.hitTestAt(out.anchorTop[0], out.anchorTop[1]).map((h) => h.id);
    // 新层插到底（toIndex=0）
    const addedBottom = await ed.addLayer({ duplicateOf: idTop, toIndex: 0 });
    out.orderAfterAddBottom = ed.getLayers()[0].id === addedBottom.id;
    await ed.removeLayer(addedBottom.id);
    out.frameAfterRemoveBottom = diff(f0, await pix());
    // ---- B1 热重排：底 → 顶，再搬回来 ----
    await ed.reorderLayer(idBottom, n0 - 1);
    out.orderAfterReorder = ed.getLayers().map((l) => l.id);
    out.frameAfterReorder = diff(f0, await pix());
    await ed.reorderLayer(idBottom, 0);
    out.orderReorderBack = ed.getLayers().map((l) => l.id);
    out.frameReorderBack = diff(f0, await pix());
    // 契约（renderer/src/api/types.ts reorderLayer）：toIndex = 目标下标、越界夹到端点；
    // 目标即原位 = 空操作 **resolve**（不报失败），只有「层不存在」「下标非有限数」才 reject。
    const orderBeforeNoop = ed.getLayers().map((l) => l.id).join(',');
    let noopErr = '';
    try { await ed.reorderLayer(idTop, n0); } catch (e) { noopErr = e.message; }
    out.noopErr = noopErr;
    out.orderBeforeNoop = orderBeforeNoop;
    out.orderAfterNoop = ed.getLayers().map((l) => l.id).join(',');
    let badIndexErr = '';
    try { await ed.reorderLayer(idTop, NaN); } catch (e) { badIndexErr = e.message; }
    out.badIndexErr = badIndexErr;
    let missingErr = '';
    try { await ed.removeLayer(99999); } catch (e) { missingErr = e.message; }
    out.missingErr = missingErr;
    // ---- B3 边界：装配期没有脚本的挂点不能凭空热增（这一步仍走整场景重挂）----
    let scriptErr = '';
    try { await ed.setLayerScript(idTop, 'origin', 'export function update(v) { return v; }'); } catch (e) { scriptErr = e.message; }
    out.scriptErr = scriptErr;
    // ---- B2 overlay：默认 2d，显式切 gl ----
    out.modeDefault = ed.getOverlayMode();
    out.statsDefault = ed.getOverlayStats();
    out.modeGl = await ed.setOverlayMode('gl');
    await ed.setOverlayTarget(idTop);
    await raf(); await raf();
    out.statsGl = ed.getOverlayStats();
    out.frameGl = diff(f0, await pix());
    out.drawsBeforeNull = ed.getOverlayStats().draws;
    await ed.setOverlayTarget(null);
    await raf();
    out.statsNoTarget = ed.getOverlayStats();
    out.modeBack = await ed.setOverlayMode('2d');
    out.statsBack = ed.getOverlayStats();
    out.frameAfter2d = diff(f0, await pix());
    out.layersEnd = ed.getLayers().length;
    inst.destroy({ releasePkgCache: true });
    host.remove();
    return out;
  })()`,
    180000,
  );

  var AB_BAND = 3;
  check(m12.diffRepeat < AB_BAND, `M12/A-B 负对照：同一暂停帧号连出两张 = 夹具噪声底（逐像素差 ${m12.diffRepeat.toFixed(2)} < ${AB_BAND}）`);
  check(m12.diffHide > 10, `M12/A-B 正对照：隐藏最上层画面真的变（逐像素差 ${m12.diffHide.toFixed(1)}）`);
  check(m12.diffShowBack < AB_BAND, `M12/A-B 复原对照：显示回来落回噪声带（差 ${m12.diffShowBack.toFixed(2)}）`);
  check(m12.hotCheck.ok === true && m12.hotCheck.reason === "", `M12/B1 canHotAddLayer：复制一个普通图片层可热增（${m12.hotCheck.reason || "ok"}）`);
  check(
    m12.nAfterAdd === m12.n0 + 1 && m12.orderAfterAdd[m12.n0] === m12.added.id,
    `M12/B1 addLayer(duplicateOf)：不重建场景就多一层，且落在末尾（${m12.nAfterAdd} 层）`,
  );
  check(
    m12.added.name === m12.src.name && m12.added.kind === m12.src.kind && m12.added.id !== m12.src.id,
    `M12/B1 addLayer：新层是源层的副本但换了 id（${m12.src.name} #${m12.src.id} → #${m12.added.id}）`,
  );
  check(
    m12.hitAfterAdd.includes(m12.added.id) &&
      !!m12.outlineDup &&
      near(m12.outlineDup ? m12.outlineDup.anchor[0] : NaN, m12.anchorTop[0], 1) &&
      near(m12.outlineDup ? m12.outlineDup.anchor[1] : NaN, m12.anchorTop[1], 1),
    `M12/B1 热增的层真的进了渲染与拾取集合（锚点 ${(m12.outlineDup ? m12.outlineDup.anchor : []).map((v) => v.toFixed(1))}）`,
  );
  check(
    m12.frameAfterAddMove > 1,
    `M12/B1 热增层参与合成：把它挪到左上角缩小后画面跟着变（逐像素差 ${m12.frameAfterAddMove.toFixed(1)}）`,
  );
  check(
    m12.nAfterRemove === m12.n0 && m12.propsAfterRemove === null && !m12.hitAfterRemove.includes(m12.added.id),
    "M12/B1 removeLayer：层从活层表、拾取集合里整体消失",
  );
  check(
    m12.frameAfterRemove < AB_BAND && m12.frameAfterRemoveBottom < AB_BAND,
    `M12/B1 出帧 A/B：热增删反向做完落回原帧噪声带（末位删差 ${m12.frameAfterRemove.toFixed(2)}，底位删差 ${m12.frameAfterRemoveBottom.toFixed(2)}）`,
  );
  check(m12.orderAfterAddBottom === true, "M12/B1 addLayer(toIndex:0)：插到数组首位 = 最先画");
  check(
    m12.orderAfterReorder[m12.n0 - 1] === m12.idBottom && m12.orderAfterReorder[0] !== m12.idBottom,
    `M12/B1 reorderLayer：底层搬到末位 = 绘制序最上（${m12.orderAfterReorder.join(",")}，画面差 ${m12.frameAfterReorder.toFixed(1)}）`,
  );
  check(
    m12.orderReorderBack.join(",") === m12.orderAfterAdd.slice(0, m12.n0).join(",") && m12.frameReorderBack < AB_BAND,
    `M12/B1 出帧 A/B：热重排反向做完顺序与画面都复原（差 ${m12.frameReorderBack.toFixed(2)}）`,
  );
  check(
    m12.noopErr === '' && m12.orderAfterNoop === m12.orderBeforeNoop && /下标非法/.test(m12.badIndexErr) && /不存在/.test(m12.missingErr),
    `M12/B1 同位重排 = 空操作（resolve 且顺序不变）；非有限下标 / 不存在的层被拒绝（${m12.badIndexErr} / ${m12.missingErr}）`,
  );
  check(
    /挂点不存在或不可热替换/.test(m12.scriptErr),
    "M12/B3 边界：装配期没有脚本的挂点热替换被显式拒绝（给新挂点加脚本仍走整场景重挂）",
  );
  check(
    m12.modeDefault === "2d" && m12.statsDefault.glOk === false && m12.statsDefault.draws === 0,
    `M12/B2 缺省后端是 2d（页面现有行为不变）：${m12.modeDefault} / glOk=${m12.statsDefault.glOk}`,
  );
  check(
    m12.modeGl === "gl" && m12.statsGl.mode === "gl" && m12.statsGl.glOk === true && m12.statsGl.target === m12.idTop,
    `M12/B2 setOverlayMode("gl") 后 GL pass 真的建起来了（reason=${JSON.stringify(m12.statsGl.reason)}）`,
  );
  check(
    m12.statsGl.segments > 0 && m12.statsGl.draws >= 1,
    `M12/B2 GL overlay 在出帧时提交线段（每出一帧交一次）：segments=${m12.statsGl.segments} draws=${m12.statsGl.draws}`,
  );
  check(
    m12.frameGl < AB_BAND,
    `M12/B2 出帧 A/B：切到 GL 后端不影响编辑器出图（overlay 画在 capture 之后，差 ${m12.frameGl.toFixed(2)}）`,
  );
  check(
    m12.statsNoTarget.segments === 0 && m12.statsNoTarget.draws === m12.drawsBeforeNull,
    "M12/B2 取消选中后不再提交线段（没有目标就不画）",
  );
  check(
    m12.modeBack === "2d" && m12.statsBack.mode === "2d" && m12.statsBack.glOk === false && m12.frameAfter2d < AB_BAND,
    `M12/B2 切回 2d 时 GL pass 被释放，画面仍落回噪声带（差 ${m12.frameAfter2d.toFixed(2)}，回退路径可用）`,
  );
  check(m12.layersEnd === m12.n0, "M12/B1 整段 A/B 结束后图层数与开局一致（没有留下热增层）");

  // ════════════════════════════════════════════════════════════════════════
  // L. 编辑器页端到端
  // ════════════════════════════════════════════════════════════════════════
  section(`L. 编辑器页端到端（${FIXTURE}，松散形态）`);
  check(JSON.stringify(await treeNames()) === JSON.stringify(objects.map((o) => o.name)), "图层树与 scene.json 一致");
  check(/松散|loose/i.test(await ev(`document.querySelector('#st-form').textContent`)), "状态栏显示松散形态");
  var topName = topObj.name;
  var toPage = ([x, y]) => [cr.x + x, cr.y + y];

  // 树选中 + 检视器热改（把顶层挪到画布中心、缩到 0.3，手柄全部落在画面内）
  await click(await rowCenter(topName));
  check((await selectedName()) === topName, "点树行选中图层");
  check(!(await dirtyTitle()), "未编辑时标题无脏标记");
  await setInputs({ 0: 960, 1: 540, 3: 0.3, 4: 0.3 });
  await sleep(200);
  var v = await numInputs();
  check(v[0] === 960 && v[1] === 540 && v[3] === 0.3, "检视器数值框热改");
  check(await dirtyTitle(), "编辑后标题出现脏标记");
  check(!(await ev(`document.querySelector('#tb-undo').disabled`)), "编辑后撤销可用");

  // 手柄几何：旁挂实例同尺寸、同 fit，同样的属性 → 同样的轮廓
  var geo = await ev(`(async () => {
    const api = window.__verifyK.api;
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-6000px;top:0;width:${cr.w}px;height:${cr.h}px';
    document.body.appendChild(host);
    const inst = await api.mount(host, { source: api.httpSource('${origin}/media/dev/${pkgItem}'), fit: 'cover', renderDpr: 1, volume: 0 });
    const ed = api.editorOf(inst);
    await ed.setLayerProps(${top}, { origin: [960, 540, 0], scale: [0.3, 0.3, 1] });
    const o = ed.getLayerOutline(${top});
    window.__verifyK = { api, inst, ed, host };
    return o;
  })()`, 120000);
  var c = geo.corners;
  var anchor = geo.anchor;
  var mid = [(c[0][0] + c[1][0]) / 2, (c[0][1] + c[1][1]) / 2];
  var ctr = [c.reduce((s, p) => s + p[0], 0) / 4, c.reduce((s, p) => s + p[1], 0) / 4];
  var len = Math.hypot(mid[0] - ctr[0], mid[1] - ctr[1]) || 1;
  var rotHandle = [mid[0] + ((mid[0] - ctr[0]) / len) * 22, mid[1] + ((mid[1] - ctr[1]) / len) * 22];

  // 悬停光标
  await mouse("mouseMoved", ...toPage(rotHandle));
  await sleep(120);
  check((await ev(`document.querySelector('#ed-stage').dataset.cursor`)) === "rotate", "悬停旋转柄：光标切到旋转");
  await mouse("mouseMoved", ...toPage(c[2]));
  await sleep(120);
  check((await ev(`document.querySelector('#ed-stage').dataset.cursor`)) === "scale", "悬停角点：光标切到缩放");

  // 旋转柄：绕锚点顺时针拖 90°
  var r0 = [rotHandle[0] - anchor[0], rotHandle[1] - anchor[1]];
  await drag(toPage(rotHandle), toPage([anchor[0] - r0[1], anchor[1] + r0[0]]));
  v = await numInputs();
  check(near(v[8], -90, 1.5), `旋转柄顺时针拖 90° → 角度 ${v[8]}°`);
  await clickSel("#tb-undo");
  await sleep(150);
  v = await numInputs();
  check(near(v[8], 0, 1e-6), "撤销旋转 → 角度回 0");
  await key("z", MOD.meta | MOD.shift);
  await sleep(150);
  v = await numInputs();
  check(near(v[8], -90, 1.5), "⇧⌘Z 重做旋转");
  await key("z", MOD.meta);
  await sleep(150);

  // 角点缩放：右下角外拖到锚点距离的两倍（Shift 等比）
  var to2 = [anchor[0] + (c[2][0] - anchor[0]) * 2, anchor[1] + (c[2][1] - anchor[1]) * 2];
  await drag(toPage(c[2]), toPage(to2), MOD.shift);
  v = await numInputs();
  check(near(v[3], 0.6, 0.02) && near(v[4], 0.6, 0.02), `角点 Shift 外拖一倍 → 缩放 ${v[3]} / ${v[4]}`);

  // 平移：从层内部拖 (+60, +30) CSS 像素
  var before = await numInputs();
  var inside = [anchor[0] + 5, anchor[1] + 5];
  await drag(toPage(inside), toPage([inside[0] + 60, inside[1] + 30]));
  v = await numInputs();
  check(near(v[0] - before[0], 60 / cssPerWorld, 2) && near(v[1] - before[1], -30 / cssPerWorld, 2), `平移拖拽 → origin Δ(${(v[0] - before[0]).toFixed(1)}, ${(v[1] - before[1]).toFixed(1)})`);
  var movedAnchor = [anchor[0] + 60, anchor[1] + 30];

  // 画面点选 + Alt 轮换
  await click(toPage([cr.w - 3, 3]));
  var picked1 = await selectedName();
  await click(toPage(movedAnchor));
  check((await selectedName()) === topName, "点画面选中最上层");
  await click(toPage(movedAnchor), MOD.alt);
  var altPicked = await selectedName();
  check(altPicked !== topName && altPicked !== null, `Alt+点击同一位置轮换到下一层（${altPicked}）`);
  check(picked1 !== topName, "点别处不会误选到被移走的层");

  // 锁定：不可点选、不可拖、检视器只读
  await click(await rowCenter(topName));
  await click(await rowButton(topName, ".ed-lock"));
  check(await ev(`document.querySelector('#ed-inspector fieldset.ed-form').disabled`), "锁定后检视器只读");
  var lockedBefore = await numInputs();
  await drag(toPage(movedAnchor), toPage([movedAnchor[0] + 80, movedAnchor[1]]));
  await click(await rowCenter(topName));
  check(JSON.stringify(await numInputs()) === JSON.stringify(lockedBefore), "锁定层拖不动");
  await click(toPage(movedAnchor));
  check((await selectedName()) !== topName, "锁定层不参与画面点选");
  await click(await rowCenter(topName));
  await click(await rowButton(topName, ".ed-lock"));
  check(!(await ev(`document.querySelector('#ed-inspector fieldset.ed-form').disabled`)), "解锁后恢复可编辑");

  var hiddenTools = await ev(`[...document.querySelectorAll('.ed-layer-tools button')].filter((b) => { const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !(hit === b || b.contains(hit)); }).map((b) => b.id)`);
  check(hiddenTools.length === 0, `图层工具条按钮都在可视区内、点得到${hiddenTools.length ? `（被挤掉：${hiddenTools.join(", ")}）` : ""}`);

  // 结构编辑：复制 / 重排 / 删除 + 撤销重做（整场景重挂）
  var n0 = objects.length;
  var rc = await readyCount();
  await clickSel("#ly-dup");
  await waitRemount(rc);
  var names = await treeNames();
  check(names.length === n0 + 1 && names.some((n) => n.startsWith(topName) && n !== topName), `复制图层：树多一行（${names.at(-1)}）`);
  check(new RegExp(`${n0 + 1}`).test(await ev(`document.querySelector('#st-layers').textContent`)), "复制后引擎重挂出的图层数 +1");
  var copyName = await selectedName();
  check(copyName !== topName && copyName.startsWith(topName), "复制后选中副本");
  rc = await readyCount();
  await clickSel("#ly-up");
  await waitRemount(rc);
  names = await treeNames();
  check(names.indexOf(copyName) === names.indexOf(topName) - 1, "前移一层：副本挪到原层之前");
  rc = await readyCount();
  await key("z", MOD.meta);
  await waitRemount(rc);
  names = await treeNames();
  check(names.indexOf(copyName) === names.indexOf(topName) + 1, "撤销重排：顺序复原");
  rc = await readyCount();
  await key("Delete");
  await waitRemount(rc);
  check((await treeNames()).length === n0, "Delete 键删除选中层");
  rc = await readyCount();
  await key("z", MOD.meta);
  await waitRemount(rc);
  check((await treeNames()).length === n0 + 1, "撤销删除：副本回来");
  rc = await readyCount();
  await key("d", MOD.meta);
  await waitRemount(rc);
  check((await treeNames()).length === n0 + 2, "⌘D 再复制一层");
  rc = await readyCount();
  await clickSel("#tb-undo");
  await waitRemount(rc);
  check((await treeNames()).length === n0 + 1, "撤销按钮撤掉结构编辑");
  await click(await rowCenter(topName));
  v = await numInputs();
  check(near(v[3], 0.6, 0.02) && near(v[0] - before[0], 60 / cssPerWorld, 2), "结构编辑重挂后，先前的属性热改仍在（文档驱动）");

  // 逐帧
  var t0 = await ev(`parseFloat(document.querySelector('#tl-time').textContent)`);
  await clickSel("#tl-next");
  await sleep(200);
  var t1 = await ev(`parseFloat(document.querySelector('#tl-time').textContent)`);
  check(await ev(`!document.querySelector('#tb-play .ic-play').hasAttribute('hidden')`), "逐帧时自动暂停");
  check(t1 > t0 || near(t1, t0 + 1 / 60, 0.02), `下一帧推进时钟（${t0} → ${t1}）`);

  // 导出 PNG（场景原生分辨率）
  var png = await captureDownload(() => clickSel("#tb-export"));
  var pngBuf = Buffer.from(png.base64, "base64");
  check(/\.png$/.test(png.name) && pngBuf.readUInt32BE(16) === 1920 && pngBuf.readUInt32BE(20) === 1080, `导出 PNG：1920×1080（${png.name}）`);

  // 下载 zip
  var zipDl = await captureDownload(async () => {
    await clickSel("#tb-pack");
    await clickSel("#export-zip");
  });
  var zipPath = path.join(tmpRoot, "e2e.zip");
  fs.writeFileSync(zipPath, Buffer.from(zipDl.base64, "base64"));
  var ut = spawnSync("unzip", ["-t", zipPath], { encoding: "utf8" });
  var ul = spawnSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
  var zipNames = (ul.stdout || "").trim().split("\n");
  check(ut.status === 0, "下载的 zip 通过 unzip -t");
  check(["scene.json", "project.json", "preview.jpg"].every((n) => zipNames.includes(n)) && zipNames.some((n) => n.startsWith("materials/")), `zip 内含入口 / 工程 / 封面 / 资源（${zipNames.length} 个）`);
  await waitFor(`!document.querySelector('#tb-pack').disabled`);

  // 自动保存进项目文件夹（⌘S 立刻再写一次）
  var sc = await savedCount();
  await key("s", MOD.meta);
  await waitSaved(sc);
  var savedId = await ev(`sessionStorage.getItem('wwgl-e2e-project')`);
  var saved = [savedId];
  check(typeof savedId === "string" && /^editor-/.test(savedId), `项目文件夹（${savedId}）`);
  var itemDir = path.join(lib, saved[0]);
  var sScene = JSON.parse(fs.readFileSync(path.join(itemDir, "scene.json"), "utf8"));
  var sProject = JSON.parse(fs.readFileSync(path.join(itemDir, "project.json"), "utf8"));
  check(fs.existsSync(path.join(itemDir, ".webwallgl-editor")), "条目带编辑器标记");
  check(sScene.objects.length === n0 + 1, "盘上 scene.json 含副本层");
  var sTop = sScene.objects.find((o) => o.name === topName);
  var [sx1, , ] = vec(typeof sTop.scale === "object" ? sTop.scale.value : sTop.scale);
  var [ox1] = vec(typeof sTop.origin === "object" ? sTop.origin.value : sTop.origin);
  check(near(sx1, 0.6, 0.02) && near(ox1, before[0] + 60 / cssPerWorld, 2), "盘上 scene.json 含拖拽 / 缩放结果");
  check(sProject.type === "scene" && sProject.file === "scene.json" && sProject.preview === "preview.jpg", "project.json 指向文档与新封面");
  var jpg = fs.readFileSync(path.join(itemDir, "preview.jpg"));
  check(jpg[0] === 0xff && jpg[1] === 0xd8 && jpg.length > 2000, `封面是有效 JPEG（${(jpg.length / 1024).toFixed(0)} KB）`);
  check(!(await dirtyTitle()) && /已保存|Saved/.test(await ev(`document.querySelector('#st-save').textContent`)), "保存后脏标记清除，状态栏显示已保存");

  // ⌘S：重复上次目标，覆盖同一条目
  await click(await rowCenter(copyName));
  rc = await readyCount();
  await key("Delete");
  await waitRemount(rc);
  sc = await savedCount();
  await key("s", MOD.meta);
  await waitSaved(sc);
  var afterCmdS = fs.readdirSync(lib).filter((n) => /^editor-/.test(n));
  var sScene2 = JSON.parse(fs.readFileSync(path.join(itemDir, "scene.json"), "utf8"));
  check(afterCmdS.includes(saved[0]) && (await ev(`sessionStorage.getItem('wwgl-e2e-project')`)) === saved[0] && sScene2.objects.length === n0, "⌘S 覆盖同一项目文件夹（不新建）");

  var errs1 = await errorLines();
  check(errs1.length === 0, `编辑全程控制台无错误${errs1.length ? `：${errs1.slice(0, 2).join(" / ")}` : ""}`);

  // 重新打开保存产物
  await cdp.send("Page.navigate", { url: `${origin}/editor/index.html` });
  await waitFor(editorReady, 90000);
  await ev(`(() => { window.__e2eMode = 'open'; window.__e2eOpen = ${JSON.stringify(saved[0])}; return true; })()`);
  await openLocal();
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${n0}`, 90000);
  await waitFor(`${READY}.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  check(JSON.stringify(await treeNames()) === JSON.stringify(sScene2.objects.map((o) => o.name)), "重新打开：图层树与盘上 scene.json 一致");
  await click(await rowCenter(topName));
  v = await numInputs();
  check(near(v[3], 0.6, 0.02) && near(v[0], ox1, 0.01), "重新打开：引擎读到保存的变换");
  var errs2 = await errorLines();
  check(errs2.length === 0, `重新打开无错误${errs2.length ? `：${errs2.slice(0, 2).join(" / ")}` : ""}`);

  await session.screenshot({ out: path.join(ROOT, "scripts/.tmp-editor-e2e/reopened.jpg") });
  console.log(`  截图：scripts/.tmp-editor-e2e/reopened.jpg`);

  await runCreateAndDraft({ check, section, tmpRoot, lib, origin, cdp, ev, waitFor, click, drag, mouse, key, clickSel, MOD, captureDownload, openLocal, saveToLocal, waitFileOnDisk, clearLocalStore, helpers: { readyCount, waitRemount, savedCount, waitSaved, treeNames, selectedName, numInputs, setInputs, dirtyTitle, canvasRect, rowCenter, rowButton, errorLines }, objects, session });

  await session.close();
  await server.close();
}

/** RGB 行缓冲 → PNG（无依赖编码：IHDR + 单块 IDAT + IEND） */
/** RGB 行缓冲 → PNG（无依赖编码：IHDR + 单块 IDAT + IEND）。AQ 段的「外圈纯色 + 内部棋盘格」夹具用它现编 */
function rgbPng(w, h, raw) {
  var chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  var ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 上半 top、下半 bottom 的 RGB PNG */
export function stripePng(w, h, top, bottom) {
  var stride = w * 3 + 1;
  var raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const c = y < h / 2 ? top : bottom;
    for (let x = 0; x < w; x++) raw.set(c, y * stride + 1 + x * 3);
  }
  return rgbPng(w, h, raw);
}

/**
 * AR 段的静态接线守卫（纯函数，不做任何 IO，可离线单独跑）：真机断言的前提是
 * 「结构编辑只有一条重挂路径」—— `editor/main.ts` 的 `structEdit` 先把 effect.json 字节写进
 * 叠加层、再 `restoreObjects` → `mountCurrent(true)` 让引擎重读 pass 链；撤销分支必须
 * **先**把文件字节换回叠加层、**再** `restoreObjects`。谁把重挂删掉 / 换成
 * `setEffectConstants` 热更，AR 段第一步就红，而不是等到像素断言才失败。
 *
 * 与 `scripts/verify-editor.mjs` 的 FX-STRUCT 段（wireBad）同源：同一件事在两处各咬一遍，
 * 是为了让「真机段失败」与「离线段失败」指向同一条接线。
 */
export function fxStructWireBad(mainSrc, structSrc) {
  const bad = [];
  const is = (c, m) => {
    if (!c) bad.push(m);
  };
  const at = (n, from = 0) => mainSrc.indexOf(n, from);
  const st = at("function structEdit(");
  const put = at("overlay.put(f.path, f.after, f.path)", st);
  const ro = at("restoreObjects(cmd.after", st);
  is(st > 0 && put > st && ro > put, "接线：structEdit 先把 effect.json 字节落叠加层、再 restoreObjects 重挂（重挂才会重读 pass 链）");
  const br = at("if (isStruct(cmd))");
  const jr = at("fxFileJournal.get(cmd)");
  is(br > 0 && jr > br && at("restoreObjects(", jr) > jr, "接线：撤销分支先换回文件字节、再 restoreObjects（顺序反了 = 文档与引擎不同步）");
  const commit = mainSrc.slice(at("function commitFxStruct("), at("function fxStructControls("));
  is(at("function commitFxStruct(") > 0 && !/setEffectConstants/.test(commit), "接线：结构编辑不走 setEffectConstants 热更（那条只写常量值；pass 数/序/material/target/bind 都是挂载时解析的）");
  is(at("{ path: plan.file, before: enc.encode(cur), after: enc.encode(plan.text) }") > 0, "接线：文件字节与文档快照进同一条 StructCmd（一次 ⌘Z 只回一半就是这里漏了）");
  is(
    at("isStructEditable(f, projectFiles)") > 0 && at("fxStructControls(node, v, structText, editable)") > 0 && at("fxStructLocked = file") > 0,
    "接线：库引用效果只留禁用原因、不生成结构控件（COMPLIANCE：素材库不改）",
  );
  for (const fn of ["planPassAdd", "planPassRemove", "planPassMove", "planMaterial", "planTarget", "planBind", "applyDocSync", "isStructEditable", "serializeEffectDoc"]) {
    // 纯函数模块里既有 `export function f(` 也有 `export const f = (`（序列化那条是箭头函数）
    is(
      structSrc.includes(`export function ${fn}(`) || new RegExp(`export const ${fn}\\s*[=:]`).test(structSrc),
      `editor/effects-struct.ts 导出 ${fn}()`,
    );
  }
  return bad;
}

/**
 * AR 段的「等待纪律」守卫（纯函数，不做 IO，可离线单独跑）：AR 里两类控件都是**异步补画**的 ——
 * 结构控件等 `loadFxText` 读到 effect.json 原文（main.ts inlineFxSection 尾），参数行等
 * `externalPasses` 那套按文件的解析缓存（effect.json → 每个 pass 的材质 → shader 的 uniform 注释，
 * main.ts loadExternalParams；结构编辑落地时 `structEdit` 会 `forgetFxFile` 作废它再重读）。
 * ⇒ 任何一次 `querySelector` 都必须走**有界等待**，赌一次取到就是真机偶发中断。
 *
 * 真机终轮（/tmp/hl-final2.log）正是在这里红的：`arSetParam` 直接查 pass 1 的
 * `input[data-param="color"]`，null 就抛「找不到 pass 1 的参数 color」；pass 0 之所以过，
 * 是它早前已被读过、缓存热着。谁把等待去掉，AR 第一步（本守卫）就红，而不是跑到第 17 条才神秘中断。
 */
export function arHarnessBad(src) {
  const bad = [];
  const is = (c, m) => {
    if (!c) bad.push(m);
  };
  // 全部只看 AR 段函数体：本守卫自己的字符串里也有同样的标记（不锚定就会拿守卫自身当被测代码）。
  // 段函数声明在列 0，守卫里的同名字面量都是缩进的字符串 ⇒ 用行首匹配定位真身。
  const A = src.search(/^async function fxStructE2E\(\)/m);
  const at = (n, from) => src.indexOf(n, from === undefined ? A : from);
  const seg = (from, to) => {
    const a = at(from);
    const b = at(to, a);
    return a > A && b > a ? src.slice(a, b) : "";
  };
  is(A > 0, "AR 段函数 fxStructE2E() 存在");
  is(at("var arWaitSel = async (sel, what, ms = 30000)") > A, "AR：有界等待器 arWaitSel 存在");
  const waiter = seg("var arWaitSel = async (sel, what, ms = 30000)", "var arWaitParam = (pass, param");
  is(/throw new Error\(/.test(waiter) && /DOM 现场/.test(waiter), "AR：等待超时的报错要带 DOM 现场（不然真机中断只剩一句 null）");
  is(/await arWaitParam\(pass, param\)/.test(seg("var arSetParam = async (pass, param, value)", "var arSetMat = async (pass, value)")), "AR：arSetParam 先有界等参数行再写值（终验中断点）");
  is(/await arWaitSel\(/.test(seg("var arSetMat = async (pass, value)", "var arSetTarget = async (pass, value)")), "AR：arSetMat 先等 material 选择器");
  is(/await arWaitSel\(/.test(seg("var arSetTarget = async (pass, value)", "var arMatVal = async (pass)")), "AR：arSetTarget 先等 target 输入框");
  is(/await arWaitSel\(/.test(seg("var arMatVal = async (pass)", "var arDisabled = async (pass, action)")), "AR：arMatVal 先等 material 选择器");
  is(/await arWaitSel\(/.test(seg("var arBtn = async (pass, action)", "var arSetParam = async (pass, param, value)")), "AR：结构按钮点击前先等按钮出现");
  is(at('arWaitParam(1, "color")') > A, "AR：有「结构改动后新 pass 的参数表单最终出现」的正向断言");
  is(at('"no_such_param"') > A, "AR：等待器有判别力（不存在的参数等 1.5s 必须超时 = 负控）");
  // ── 15. FX-CACHE 的确定性复现（库文本遮蔽工程新字节）也要守：等库列表真的读回来、有确定性前提断言、
  // 正向断言在 —— 不然这条复现被一次静默删减就变成空跑（「库里有旧字节」这个条件没建立起来也不会有红）。
  const fx15 = seg("// ── 15. FX-CACHE", "var arErrs = await h.errorLines();");
  is(fx15.length > 0, "AR：FX-CACHE 的 A→B 确定性复现段存在");
  is(/await arWaitSel\("\[data-fx-lib-stats\]"/.test(fx15), "AR：FX-CACHE 复现要等「效果库」读完库列表（fxLibraryFiles 已填）再动结构");
  is(/arXLibOwners\.length === 1/.test(fx15), "AR：FX-CACHE 复现有确定性前提断言（库目录里只有 A 一个条目带那个路径）");
  is(/await arBtn\(0, "add"\)/.test(fx15) && /await arWaitParam\(1, AR_X_P2\)/.test(fx15), "AR：FX-CACHE 的 A→B 正向断言：加 pass 后第 2 条 pass 的参数格必须补上");
  return bad;
}

/**
 * e2e 假目录的「保存原子性」守卫（纯函数，不做 IO，可离线单独跑）。
 *
 * 真机轮（/tmp/hl-final4.log:2744/2747）就是这样红的：页面「存到本机文件夹」之后盘上没有
 * project.json（✗ 项目写入文件夹），控制台一条 `保存失败：{"error":"目标不是编辑器创建的目录，拒绝覆盖：editor-…"}`。
 * 根因不在页面也不在产品侧，而在这个假目录：页面会**不 await 地**探活（editor/main.ts adoptProject →
 * probeDirWritable 的 `void probeWritable(...)`：探针 write→close 触发 save-begin，紧接着
 * removeEntry→mirrorAll 又无条件发第二条 save-begin），而 flushAutosave 的写盘同一时刻也在 postFile。
 * 假目录原来的 begin() 在请求成功**之前**就置 `root.begun = true`，三条宿主请求又互不排队 ⇒
 * 同 id 的 save-file 会落在宿主 rm→mkdir→写编辑标记（host/wallpaper-host.ts:1106-1108）的中间态上，
 * 被守卫判成「存在但没有编辑标记」⇒ 409，当次 flush 整个失败；begun 已为 true 之后写盘继续失败（级联）。
 *
 * 离线复现（真宿主 + 本文件源码，/tmp/repro409/e2-pattern.mjs）：坏版本 80 轮里 10 轮命中，
 * 修好后 80 轮 0 命中。谁把单飞 / 串行 / 成功后才置 begun / 409 换 id 重试 / run 内 id 唯一改回去，
 * 本守卫立刻红，而不是等到真机轮再出现「少一个文件」。最后一条咬 harness 自己：存盘失败必须留下
 * 现场（页面报错 + 宿主冲突 + 假目录重试），只报「少文件」等于把真因埋掉。
 */
export function pickerGuardBad(pickerSrc, harnessSrc, hostSrc = "") {
  const bad = [];
  const is = (c, m) => {
    if (!c) bad.push(m);
  };
  const at = (n, from = 0) => pickerSrc.indexOf(n, from);
  const slice = (from, to) => {
    const a = at(from);
    if (a < 0) return "";
    const b = to === undefined ? pickerSrc.length : pickerSrc.indexOf(to, a);
    return b > a ? pickerSrc.slice(a, b) : "";
  };
  is(at("let ioChain = Promise.resolve();") > 0 && at("const hostSeq = (fn) =>") > 0, "假目录：同一 root 的宿主写请求走一条串行链");
  const post = slice("const postFile = (path, data) =>", "let beginInFlight = null;");
  is(post.length > 0 && post.includes("hostSeq(async () => {") && post.includes("save-file"), "假目录：save-file 在串行链上");
  const once = slice("const beginOnce = () =>", "// 单飞：");
  is(once.length > 0 && once.includes("hostSeq(async () => {") && once.includes("save-begin"), "假目录：save-begin 也在同一条串行链上（漏了它 = 宿主的 rm/mkdir 会被同 id 的写看见）");
  is(!/root\.begun = true/.test(once), "假目录：beginOnce 里不许置 begun（要等响应成功）");
  const begin = slice("const begin = () => {", "const mirrorAll = async () => {");
  const first = begin.indexOf("const first = await beginOnce();");
  const okAt = begin.indexOf("if (first.res.ok)");
  const setAt = begin.indexOf("root.begun = true;");
  is(first > 0 && okAt > first && setAt > okAt, "假目录：begin() 只有 save-begin **成功**之后才置 root.begun（提前置位 ⇒ 一次 409 之后所有写盘跳过 begin，级联失败）");
  is(begin.includes("if (beginInFlight) return beginInFlight;"), "假目录：begin() 单飞（页面探针与写盘会并发调进来，不能同时发两条 save-begin）");
  is(begin.includes("first.res.status !== 409") && begin.includes("root.itemId = freshItemId();") && begin.includes("window.__e2eRetries"), "假目录：save-begin 收 409 要换新 id 重试一次并留证据");
  is(
    /const second = await beginOnce\(\);[\s\S]*?for \(const f of collect\(root, "", \[\]\)\) await postFile/.test(begin),
    "假目录：换 id 重试成功后把整棵树重新镜像过去（先写过的文件不能留在被弃用的旧目录里）",
  );
  const idFn = slice("const freshItemId = () =>", "function createRoot(");
  is(idFn.includes("RUN_TAG") && idFn.includes("idSeq++"), "假目录：itemId 在 run 内单调唯一（随机 id 会撞上一轮跑剩的目录，而那种目录一律 409）");
  is(!/itemId: `editor-e2e\$\{Math\.random\(\)/.test(pickerSrc), "假目录：createRoot 不再用随机 id 前缀");
  const pick = slice("window.showDirectoryPicker = async () => {");
  is(pick.includes('sessionStorage.setItem("wwgl-e2e-project", root.itemId)'), "假目录：空白/种子模式仍然登记 wwgl-e2e-project（harness 靠它取 id）");
  is(/root\.begun = true;/.test(pick), "假目录：打开已有工程沿用宿主的编辑标记（不再 save-begin，那会 rm 掉它）");
  const hs = harnessSrc.indexOf("var saveToLocal = async () => {");
  const hb = harnessSrc.indexOf("var clearLocalStore", hs);
  const dump = hs > 0 && hb > hs ? harnessSrc.slice(hs, hb) : "";
  is(
    dump.includes("存到本机文件夹失败现场") && dump.includes(".webwallgl-editor") && dump.includes("__e2eRetries") && dump.includes("__e2eIo") && dump.includes("已自动保存"),
    "harness：存到本机文件夹失败要打出页面报错（含 autosaved 的目录名）+ 编辑标记 + 假目录 I/O 账本 + 换 id 重试的现场（只报「少文件」= 把真因埋掉）",
  );
  // ── task-22：真机 AJ 段的「存到本机文件夹之后真目录只剩编辑标记」──
  // 真因不是宿主 409，而是产品侧 flushAutosave 算出 changed=[]（一次写请求都不发）：
  // writtenSig 是按**路径**记的全局表，adoptProject() 的 clear() 与「已经在飞的旧目录 flush」
  // 在 flushAutosave 的 dir 检查与记账之间交错 —— 旧 flush 在 clear 之后把（写进旧目录的）指纹
  // 记回来，新目录的 flush 就一路 changed=[]，且它同时把 dirty 置回 false ⇒ 之后不再有 flush。
  // 现场签名：真目录 0 次 project.json 的 save-file + 保存用时 0.0s ×N + 0 条 保存失败 + 盘上只有
  // .webwallgl-editor（换 id 重试与宿主 409 都干净）。判据落在两处：假目录的 I/O 账本（能证「一次都没写」）
  // 与点 #st-save 之前等「保存中」（有 flush 在飞 = 那个窗口唯一开着的时候，把概率抬到最高）。
  is(
    dump.includes('io.paths.includes("project.json")') && dump.includes("真目录收到过 project.json 的写请求"),
    "harness：存到本机文件夹必须断言真目录收到过 project.json 的写请求（changed=[] 那条路 = 0 次 save-file，盘上文件断言会把它说成「少文件」）",
  );
  // Lead 修掉的判据自身时序错：账本快照必须发生在 waitFileOnDisk 之后、且要有界等 project.json 出现。
  // 单次快照会稳定误报（U/AJ 两处调用点都红，而盘上文件齐全）——因为 #st-save 的完成条件
  // （webwallgl-vdir-last 被清）早于 flushAutosave 发 save-file。判别力不变：真的走 changed=[] 时等满即红。
  is(
    /const wrote = await waitFileOnDisk\([\s\S]{0,600}?paths\.includes\("project\.json"\)/.test(dump),
    "harness：真目录 I/O 账本必须在写盘落定后**有界等待**再断言（单次早读会稳定误报为「没收到 project.json」）",
  );
  is(
    !/const io = await ev\(`\(window\.__e2eIo/.test(dump),
    "harness：不得保留「点完 #st-save 立刻单次快照账本」的老读法（判据时序错，会误报）",
  );
  is(
    dump.includes("document.querySelector('#st-save')?.textContent") && /timeoutMs: 1200, pollMs: 20/.test(dump),
    "harness：点 #st-save 之前先等状态栏进「保存中」（有 flush 在飞才是竞态窗口开着的时刻，20ms 轮询把命中率抬到最高）",
  );
  is(pickerSrc.includes("const noteIo =") && pickerSrc.includes("window.__e2eIo"), "假目录：每个 itemId 的宿主 I/O 账本（哪条路径被真写过，失败现场靠它定位）");
  is(post.includes('noteIo("file"') && post.includes('noteIo("failed"'), "假目录：save-file 无论成败都记账（失败时这本账就是真因证据）");
  is(once.includes('noteIo("begin")'), "假目录：save-begin 也记账（区分「目录被建出来」与「内容被写进去」）");
  is(/var pickerBad = pickerGuardBad\(pickerSrc/.test(harnessSrc), "harness：注入假目录**之前**先跑本守卫（删掉调用 = 守卫形同虚设）");
  is(/await runPickerRaceCheck\(\{ check, origin, lib \}\)/.test(harnessSrc), "harness：真机轮里带着那次竞态的确定性复现（删掉它 = 只剩静态守卫、跑不出先红）");
  // ── 宿主侧（host/wallpaper-host.ts 的 P2 串行 + P1 原子化，task-19）──
  // 这四类改动任何一条被改回去，409 的中间态就重新可见（且真机现场是「少一个文件」，很难回查）：
  const hostA = hostSrc.indexOf('if (path === "/api/editor/save-begin" || path === "/api/editor/save-file") {');
  const hostB = hostSrc.indexOf("// --- 网页壁纸工程相对资源解析", hostA);
  const host = hostA > 0 && hostB > hostA ? hostSrc.slice(hostA, hostB) : "";
  const lockAt = host.indexOf("await withEditorSaveLock(itemId, async () => {");
  const existsAt = host.indexOf("const exists = !!(await asDirectory(dir));");
  const lockFnAt = hostSrc.indexOf("function withEditorSaveLock<T>(");
  const lockFn = lockFnAt > 0 ? hostSrc.slice(lockFnAt, hostSrc.indexOf("\n}", lockFnAt)) : "";
  is(lockAt > 0, "宿主：save-begin/save-file 整条处理链按 itemId 串行（守卫求值也在里面）");
  is(existsAt > lockAt && lockAt > 0, "宿主：守卫求值必须在串行段**之内**（挪到锁外 ⇒ 同 id 请求又看得见中间态）");
  is(host.includes("if (exists && !marked)") && host.includes("拒绝覆盖"), "宿主：守卫语义未被放宽（存在但没有编辑标记仍然 409）");
  is(host.includes("先调 save-begin"), "宿主：save-file 分支仍在同一段串行链里（只锁 save-begin 等于没锁）");
  is(
    host.includes("const tmp = ") && host.includes("join(tmp, EDITOR_MARK)") && host.includes("await fs.rename(tmp, dir);"),
    "宿主：save-begin 先建同级临时目录、写好标记再原子换名（断在中间只留 tmp 残迹，不会留下此后永远 409 的无标记目录）",
  );
  is(!host.includes("await fs.mkdir(dir, { recursive: true });"), "宿主：save-begin 不再原地 mkdir 目标目录（那是非原子的旧写法）");
  is(lockFn.includes("prev.then(fn, fn)"), "宿主：串行链异常不破坏链（prev.then(fn, fn)：一个请求失败不卡死同 id 后续请求）");
  is(
    /pickerGuardBad\(pickerSrc,[\s\S]{0,160}?hostSrc\)/.test(harnessSrc),
    "harness：守卫必须真的拿到宿主源码（漏传 ⇒ 上面 7 条宿主判据被静默跳过，等于没守）",
  );
  return bad;
}

/**
 * 假目录保存竞态的**确定性复现**（真宿主 + `scripts/e2e-dir-picker.js` 源码，在页面起来之前跑完）。
 *
 * 复刻页面的真实交错：`adoptProject()` 的 fire-and-forget 探针（`write → close` 触发 save-begin，
 * `removeEntry → mirrorAll` 又无条件发第二条 save-begin）+ `flushAutosave()` 同一时刻的写盘。
 * 宿主的守卫（host/wallpaper-host.ts:1098-1103）在它自己 `rm → mkdir → 写编辑标记`（:1106-1108）
 * 的中间态被同 id 的 save-file 看见时会 409（`目标不是编辑器创建的目录，拒绝覆盖` / rm 与 mkdir
 * 之间还会 `先调 save-begin`）—— 现场就是「存到本机文件夹之后少 project.json」。
 *
 * 实测（同一份代码，只换 picker 源码）：坏版本 80 轮 10 轮命中（约 12.5%/轮），修好后 80 轮 0 命中；
 * 40 轮时「坏版本一次都不命中」的概率约 0.5%。跟着真机轮一起跑，谁把假目录的串行/单飞改回去，这里先红。
 * 用掉的临时目录在本函数里删干净（后面的真机段会把 `lib` 当壁纸库枚举，不能留下 `editor-e2e*` 残渣）。
 */
export async function runPickerRaceCheck({ check, origin, lib, rounds = 40 }) {
  const vm = await import("node:vm");
  const before = new Set(fs.readdirSync(lib));
  const store = new Map();
  const conflicts = [];
  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    Uint8Array,
    Blob,
    File,
    encodeURIComponent,
    setTimeout,
    sessionStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    fetch: async (url, init) => {
      const res = await fetch(origin + url, init);
      if (!res.ok) {
        const body = await res.clone().text();
        if (conflicts.length < 6) conflicts.push({ url, status: res.status, body: body.slice(0, 200) });
      }
      return res;
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  new vm.Script(fs.readFileSync(path.join(ROOT, "scripts/e2e-dir-picker.js"), "utf8"), { filename: "e2e-dir-picker.js" }).runInContext(sandbox);
  const writeThrough = async (root, rel, byte) => {
    const fh = await root.getFileHandle(rel, { create: true });
    const w = await fh.createWritable();
    await w.write(new Uint8Array([byte]));
    await w.close();
  };
  let errors = 0;
  try {
    for (let i = 0; i < rounds; i++) {
      sandbox.window.__e2eMode = "empty";
      sandbox.window.__e2eOpen = null;
      const root = await sandbox.window.showDirectoryPicker();
      const probe = (async () => {
        await writeThrough(root, ".webwallgl-write-test", 1);
        await root.removeEntry(".webwallgl-write-test");
      })().catch(() => {
        errors++;
      });
      await sleep(0); // 让探针先走到它的第一条 save-begin 上，再说页面的下一次写盘
      await writeThrough(root, "project.json", 2).catch(() => {
        errors++;
      });
      await probe;
    }
  } finally {
    for (const name of fs.readdirSync(lib)) {
      if (!before.has(name) && /^editor-e2e/.test(name)) fs.rmSync(path.join(lib, name), { recursive: true, force: true });
    }
  }
  const bad = conflicts.length > 0 || errors > 0;
  check(
    !bad,
    `假目录保存竞态：${rounds} 轮真宿主交错（页面探针 + 立刻写盘）没有一次落在宿主「目录已存在、编辑标记还没写上」的窗口里（冲突 ${conflicts.length} 次 / 写失败 ${errors} 次）${
      bad ? ` —— 首个现场：${JSON.stringify(conflicts[0] || "写盘直接抛错")}` : ""
    }`,
  );
  return { conflicts, errors };
}

/**
 * Q. 新建端到端 + R. 草稿。判据只看 DOM、盘上产物与真实像素（CDP 截图），
 * 不读编辑器页任何内部状态。
 */
async function runCreateAndDraft(ctx) {
  // ---- 真机容错（本机 headless 有环境级抖动：页面/CDP 偶发卡死；一条断言的等待失败不该带走整轮）----
  // 每段独立 try/catch：一段中断只记一条 ✗，后面的段照跑。只有「探针也打不通」连续两次才判页面失效、剩余段快速跳过
  //（普通「等条件超时」时页面往往还活着 —— 用探针区分，避免把一条判据失败误判成页面失效而跳过几十段）。
  const HL_TRANSPORT = /连接已关闭|Not attached to an active page|Target closed|Session closed|ECONNREFUSED|Chrome 沙箱|Cdp/;
  const hlState = { aborts: [], dead: false, streak: 0, skipped: 0 };
  /** 页面还活着吗：一次 5s 的 evaluate 探针。 */
  async function hlAlive() {
    try {
      await ctx.ev("1 + 1", 5000);
      return true;
    } catch {
      return false;
    }
  }
  async function hlAbort(tag, name, err) {
    const msg = err && err.message ? err.message : String(err);
    hlState.aborts.push({ tag, name, msg });
    check(false, `真机段中断：${name} —— ${msg}（该段余下步骤跳过，后续段继续跑）`);
    hlState.streak = (await hlAlive()) ? 0 : hlState.streak + 1;
    if (hlState.streak >= 2 && !hlState.dead) {
      hlState.dead = true;
      console.log(`  — 页面已连续 ${hlState.streak} 段无响应（最近：${name}${HL_TRANSPORT.test(msg) ? `；传输级：${msg}` : ""}），剩余段快速跳过`);
    }
  }
  function hlSkip(tag, name) {
    if (hlState.skipped++ === 0) check(false, `页面 / 传输已失效，后续真机段未执行（首个：${name}）`);
    else console.log(`  — 跳过（页面 / 传输已失效）：${name}`);
  }

  var { check, section, tmpRoot, lib, origin, cdp, ev, waitFor, click, drag, mouse, key, clickSel, MOD, captureDownload, openLocal, saveToLocal, waitFileOnDisk, clearLocalStore, helpers: h, objects } = ctx;
  var RED = [220, 30, 30];
  var BLUE = [30, 30, 220];
  var BG = "#336699";
  var BG_RGB = [0x33, 0x66, 0x99];
  var stripePath = path.join(tmpRoot, "stripe.png");
  fs.writeFileSync(stripePath, stripePng(400, 200, RED, BLUE));

  await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });
  var setFiles = async (sel, files) => {
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: sel });
    await cdp.send("DOM.setFileInputFiles", { nodeId, files });
  };
  /** 页面坐标处 4×4 平均色（真实合成结果，经 CDP 截图） */
  var pixelAt = async ([x, y]) => {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: x - 2, y: y - 2, width: 4, height: 4, scale: 1 } });
    return ev(`(async () => {
      const bmp = await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob());
      const c = new OffscreenCanvas(bmp.width, bmp.height); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
      const d = g.getImageData(0, 0, bmp.width, bmp.height).data; const s = [0, 0, 0];
      for (let i = 0; i < d.length; i += 4) { s[0] += d[i]; s[1] += d[i + 1]; s[2] += d[i + 2]; }
      return s.map((v) => Math.round(v / (d.length / 4)));
    })()`);
  };
  var close = (a, b, eps) => a.every((v, i) => Math.abs(v - b[i]) <= eps);
  var isRed = (c) => c[0] > 170 && c[1] < 80 && c[2] < 80;
  var isBlue = (c) => c[2] > 170 && c[0] < 80 && c[1] < 80;
  var isGreen = (c) => c[1] > 170 && c[0] < 80 && c[2] < 80;
  var bannerShown = () => ev(`!document.querySelector('#ed-draft').hidden`);
  var EDITOR = `${origin}/editor/index.html`;
  var gotoEditor = async (query = "") => {
    await cdp.send("Page.navigate", { url: `${EDITOR}${query}` });
    await waitFor(`(document.querySelector('#ed-empty .ed-empty-hint')?.textContent || '').length > 8`, 90000);
  };
  /** 再打开某个已经自动保存过的项目文件夹（不靠 ?item=） */
  var reopen = async (id, query = "") => {
    await gotoEditor(query);
    await ev(`(() => { window.__e2eMode = 'open'; window.__e2eOpen = ${JSON.stringify(id)}; return true; })()`);
    await openLocal();
  };
  /**
   * ⌘S 落盘，返回条目 id。
   * 新建工程默认落在浏览器存储里，所以先「存到本机文件夹…」绑到真目录（这一段要断言盘上文件）；
   * 已经绑在真目录上时这一步是空操作。
   */
  var saveLoose = async () => {
    await saveToLocal();
    const sc = await h.savedCount();
    await key("s", MOD.meta);
    await h.waitSaved(sc);
    const id = await ev(`sessionStorage.getItem('wwgl-e2e-project')`);
    // 写入是「浏览器 → 宿主」的 HTTP 往返，落盘可能有几毫秒延迟：与 saveToLocal 一样轮询等，
    // 失败时把目录内容打进消息，便于区分「真的没写」与「写晚了 / 写了别的名字」。
    const scenePath = path.join(lib, String(id), "scene.json");
    await waitFileOnDisk(scenePath);
    const dirPath = path.join(lib, String(id));
    const listed = fs.existsSync(dirPath) ? fs.readdirSync(dirPath).sort().join(",") || "(空)" : "(目录不存在)";
    check(typeof id === "string" && /^editor-/.test(id) && fs.existsSync(scenePath), `项目写入文件夹（${id}；盘上：${listed}）`);
    return id;
  };
  /** 加一层文字预设（文字菜单里三项之一）。task-33 的 AU/AV 段也用，所以与 saveLoose 同层；
   *  留在下面「文字预设」那段嵌套块里时，兄弟函数（AU/AV）看不到那个 var。 */
  var addTextPreset = async (preset) => {
    // 原先这里等的是 h.waitRemount(r0)：控制台里匹配 READY（「首帧就绪」）的行数 +1。
    // 那个计数按开箱 / 重挂次数漂，AU 段里 before=2 时怎么都等不到第 3 条（60s 超时、整段中断）。
    // 改成直接等这次动作的效果：树里多一行；再用 #tb-export 的可用性确认引擎重挂完成（原来 waitRemount 的第二半）。
    const before = (await h.treeNames()).length;
    await clickSel("#ly-add-text");
    await clickSel(`#text-menu button[data-preset="${preset}"]`);
    try {
      await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length > ${before}`, 30000);
    } catch (e) {
      console.log(`· 加文字层现场：${await task33LayerSite("text:" + preset)}`);
      throw e;
    }
    await waitFor(`!document.querySelector('#tb-export').disabled`, 15000);
  };
  /** task-33 四段的等待（各自不共享 runCreateAndDraft 内层块里的 settle：那是兄弟函数看不到的 var） */
  var task33Settle = () => new Promise((r) => setTimeout(r, 400));
  /**
   * 打开库条目（`?item=<id>`）后等场景装配。
   * 主量是「树行数到位」，但装配慢时允许先用「库条目态」的保存状态栏文案（`#st-save` 含「壁纸库」）
   * 当到达信号——两者都只由这一次真实导航产生；并打印一次现场便于对账。
   */
  /**
   * 库条目态的 title 真身是 i18n `st.saveAsTitle`：「壁纸库里的原文件不会被改写：按 ⌘S 选一个文件夹，
   * 另存为可编辑的项目」——里面**没有**「另存为项目」这个连串（是「另存为可编辑的项目」），
   * 拿 `/另存为项目/` 去判 title 会永远 false（AW #42 就是这样白等 90s 的）。
   */
  var TASK33_LIB_TITLE = "壁纸库里的原文件不会被改写";
  var task33WaitLibOpened = async (want, ms = 30000) => {
    await waitFor(`(() => { const n = document.querySelectorAll('#ed-tree .ed-node').length; const el = document.querySelector('#st-save'); const lib = !!el && (/壁纸库/.test(el.textContent) || String(el.getAttribute('title') || '').includes('${TASK33_LIB_TITLE}') || /Library/.test(el.getAttribute('title') || '')); return n === ${want} || lib; })()`, ms);
    const site = String(await ev(`(() => { const el = document.querySelector('#st-save'); return JSON.stringify({ nodes: document.querySelectorAll('#ed-tree .ed-node').length, stSave: el ? el.textContent : null, title: el ? el.getAttribute('title') : null, href: location.href }); })()`));
    console.log(`· 库条目装配现场（期望 ${want} 层）：${site}`);
    return site;
  };

  /**
   * 把左面板切到「图层」页：`#ly-add-*` 全在 `[data-pane="layers"]` 里（editor/index.html:276-356）。
   * task-33 的 AT #41 会点同一面板的 library 标签，而 tab 选择写 localStorage（shared/workbench/tabs.ts 的
   * storageKey "we-editor-tab-left"）⇒ 之后的段重载仍停在 library，那些按钮 offsetParent 是 null、
   * clickSel 的真鼠标落在 (0,0)，点了等于没点（现场表现为「按钮 enabled 但树不涨」）。
   */
  var task33LayersPane = async () => {
    await clickSel('.wb-tab[data-tab="layers"]');
    await waitFor(`(() => { const p = document.querySelector('[data-pane="layers"]'); return !!p && !p.hidden && p.offsetParent !== null; })()`, 8000);
  };
  /** 加层类动作失败时的现场：按钮态 / 图层页可见性 / 树数 / 控制台末两行 */
  var task33LayerSite = async (tag) => String(await ev(`(() => {
    const b = document.querySelector('#ly-add-container');
    const p = document.querySelector('[data-pane="layers"]');
    const L = [...document.querySelectorAll('#ed-con-body > div')].slice(-2).map((d) => d.textContent);
    return JSON.stringify({ tag: ${JSON.stringify(tag)}, addContainerDisabled: b ? b.disabled : null, btnVisible: b ? b.offsetParent !== null : null, layersPaneVisible: p ? (!p.hidden && p.offsetParent !== null) : null, nodes: document.querySelectorAll('#ed-tree .ed-node').length, log: L });
  })()`));
  /** 编辑器画布上世界坐标（y 朝上）→ 页面坐标；场景 16:9 与舞台同比例 */
  var worldToPage = (cr, [wx, wy], W = 1920, H = 1080) => {
    const k = Math.max(cr.w / W, cr.h / H);
    return [cr.x + cr.w / 2 + (wx - W / 2) * k, cr.y + cr.h / 2 - (wy - H / 2) * k];
  };
  var newBlank = async (color) => {
    await clickSel("#tb-new");
    await ev(`(() => { document.querySelector('#new-res').value = '1920x1080'; document.querySelector('#new-color').value = '${color}'; return true; })()`);
    const rc = await h.readyCount();
    await clickSel("#new-blank");
    await h.waitRemount(rc);
  };
  var addImage = async (file) => {
    const rc = await h.readyCount();
    await clickSel("#ly-add");
    await setFiles("#in-image", [file]);
    await h.waitRemount(rc);
  };

  // 调试闸门：WE_E2E_FROM=AP 时只从 AP 段开始跑（前面各段走「已跳过」；页面没坏，是闸门 —— 改 AP 判据时省一次十几分钟全量）
  if (process.env.WE_E2E_FROM) {
    hlState.dead = true;
    console.log(`  · 调试闸门 WE_E2E_FROM=${process.env.WE_E2E_FROM}：从该段开始跑，之前的真机段按跳过处理`);
  }
  section("Q. 新建端到端（模板 → 图片层 → 自动保存 → 编辑器与预览播放）");
  if (hlState.dead) hlSkip("Q", "Q. 新建端到端（模板 → 图片层 → 自动保存 → 编辑器与预览播放）"); else try {
  await gotoEditor();
  await ev(`new Promise((ok) => { const r = indexedDB.deleteDatabase('webwallgl-editor'); r.onsuccess = r.onerror = r.onblocked = () => ok(true); })`);
  await clearLocalStore();
  await gotoEditor();
  check(!(await ev(`document.querySelector('#tb-new').disabled`)), "「新建」按钮可用");
  // 中间空态的「新建项目」按钮（用户报过「点了没反应」）：真实点击会冒泡到 document 上「点到菜单外就关」的
  // 监听，而 #empty-new 不在 #new-menu 里 —— 修法是先 stopPropagation 再 openNewMenu。这里用真点击锁住它。
  var emptyBtn = await ev(`(() => { const b = document.querySelector('#empty-new'); return !!b && b.offsetParent !== null; })()`);
  check(emptyBtn, "没有项目时中间是空态，「新建项目」按钮可见");
  await clickSel("#empty-new");
  check(await ev(`!document.querySelector('#new-menu').hidden`), "点空态「新建项目」真的弹出模板菜单（不再被 document 的关闭监听当场关掉）");
  await ev(`document.body.click()`);
  check(await ev(`document.querySelector('#new-menu').hidden`), "点菜单外面照旧收起（菜单自己的关闭语义没被改坏）");
  await clickSel("#tb-new");
  check(await ev(`!document.querySelector('#new-menu').hidden`), "点「新建」弹出模板菜单");
  check((await ev(`[...document.querySelectorAll('#new-res option')].map((o) => o.value)`)).join() === "1920x1080,2560x1440,3840x2160,1080x1920", "分辨率预设齐全");
  await clickSel("#tb-new");
  check(await ev(`document.querySelector('#new-menu').hidden`), "再点一次收起菜单");

  await newBlank(BG);
  var cr = await h.canvasRect();
  check((await h.treeNames()).length === 0 && /0/.test(await ev(`document.querySelector('#st-layers').textContent`)), "空白模板：图层树为空、引擎 0 层");
  check(/1920×1080/.test(await ev(`document.querySelector('#st-res').textContent`)) && /松散|loose/i.test(await ev(`document.querySelector('#st-form').textContent`)), "状态栏：1920×1080、松散形态");
  check(/未命名|Untitled/.test(await ev(`document.querySelector('#ed-doc-title').textContent`)) && !(await h.dirtyTitle()), "标题 = 未命名壁纸，新建即干净（无脏标记）");
  var bg0 = await pixelAt(worldToPage(cr, [960, 540]));
  check(close(bg0, BG_RGB, 10), `画面 = 所选背景色（期望 ${BG_RGB}，实得 ${bg0}）`);
  check(!(await ev(`document.querySelector('#ly-add').disabled`)) && !(await ev(`document.querySelector('#tb-pack').disabled`)), "新建后「添加图片」「导出」可用");

  // 选图加层：400×200，上红下蓝，放在中心、不缩放
  await addImage(stripePath);
  check(JSON.stringify(await h.treeNames()) === JSON.stringify(["stripe"]) && (await h.selectedName()) === "stripe", "选图后树里多一层「stripe」并选中");
  // addImage 里的 waitRemount 可能已跨过 AUTOSAVE_MS=400ms（机器忙时），此时脏标记已被自动保存清掉；
  // 两者都是「编辑已生效」的合法终态，故二者取一。
  var dirtyAfterImage = await h.dirtyTitle();
  var savedAfterImage = /已保存|Saved/.test(await ev(`document.querySelector('#st-save').textContent`));
  check(dirtyAfterImage || savedAfterImage, `加图后出现脏标记（或 400ms 内已自动保存落盘：dirty=${dirtyAfterImage} saved=${savedAfterImage}）`);
  var v = await h.numInputs();
  check(v[0] === 960 && v[1] === 540 && v[3] === 1, `新图层在场景中心、原尺寸（origin ${v[0]},${v[1]} scale ${v[3]}）`);
  var topPt = worldToPage(cr, [960 + 150, 540 + 50]);
  var botPt = worldToPage(cr, [960 + 150, 540 - 50]);
  var outPt = worldToPage(cr, [200, 200]);
  var cTop = await pixelAt(topPt);
  var cBot = await pixelAt(botPt);
  check(isRed(cTop) && isBlue(cBot), `引擎真画出图片且不上下颠倒（上 ${cTop} / 下 ${cBot}）`);
  check(close(await pixelAt(outPt), BG_RGB, 10), "图片外仍是背景色");

  // 撤销 / 重做加层
  var rc = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rc);
  check((await h.treeNames()).length === 0 && close(await pixelAt(topPt), BG_RGB, 10), "撤销添加：图层与画面都回到空白");
  rc = await h.readyCount();
  await key("z", MOD.meta | MOD.shift);
  await h.waitRemount(rc);
  check((await h.treeNames()).length === 1 && isRed(await pixelAt(topPt)), "重做添加：图片回来");

  // 拖入 webp（页面里现做），验证非 png/jpg 转码 + 拖放加层
  rc = await h.readyCount();
  await ev(`(async () => {
    const c = new OffscreenCanvas(200, 200); const g = c.getContext('2d'); g.fillStyle = 'rgb(30,220,30)'; g.fillRect(0, 0, 200, 200);
    const file = new File([await c.convertToBlob({ type: 'image/webp', quality: 1 })], 'green.webp', { type: 'image/webp' });
    const dt = new DataTransfer(); dt.items.add(file);
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return true;
  })()`);
  await h.waitRemount(rc);
  check(JSON.stringify(await h.treeNames()) === JSON.stringify(["stripe", "green"]), "拖入图片 → 追加为最上层");
  // 避开锚点十字（新层自动选中，叠加层在锚点画准星）
  var cMid = await pixelAt(worldToPage(cr, [1000, 500]));
  cTop = await pixelAt(topPt);
  check(isGreen(cMid) && isRed(cTop), `新层盖在上面，旧层未被遮住的部分照常显示（中 ${cMid} / 旁 ${cTop}）`);

  var saved = [await saveLoose()];
  var dir = path.join(lib, saved[0]);
  var scene = JSON.parse(fs.readFileSync(path.join(dir, "scene.json"), "utf8"));
  check(scene.general.clearcolor === "0.200 0.400 0.600" && scene.objects.length === 2, "盘上 scene.json：背景色 + 两个图片层");
  var need = ["models/editor/stripe.json", "materials/editor/stripe.json", "materials/editor/stripe.png", "models/editor/green.json", "materials/editor/green.json", "materials/editor/green.png", "preview.jpg", "project.json"];
  check(need.every((f) => fs.existsSync(path.join(dir, f))), "盘上资源齐全（两组模型 / 材质 / 源图 + 封面 + 工程）");
  check(Buffer.compare(fs.readFileSync(path.join(dir, "materials/editor/stripe.png")), fs.readFileSync(stripePath)) === 0, "png 源图逐字节原样保存");
  var g = fs.readFileSync(path.join(dir, "materials/editor/green.png"));
  check(g.readUInt32BE(0) === 0x89504e47 && g.readUInt32BE(16) === 200, "webp 转成 png 保存（200×200）");
  check(!fs.readdirSync(path.join(dir, "materials/editor")).some((n) => n.endsWith(".webp")), "不留引擎读不了的 webp");
  var errsQ = await h.errorLines();
  check(errsQ.length === 0, `新建全程控制台无错误${errsQ.length ? `：${errsQ.slice(0, 2).join(" / ")}` : ""}`);

  // 编辑器重新打开
  await reopen(saved[0]);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 2`, 90000);
  await waitFor(`${"/首帧就绪|First frame ready/"}.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  await new Promise((r) => setTimeout(r, 400));
  var cr2 = await h.canvasRect();
  check(isRed(await pixelAt(worldToPage(cr2, [1110, 590]))) && isGreen(await pixelAt(worldToPage(cr2, [960, 540]))), "编辑器重新打开：画面与保存前一致");

  // 测试台渲染页播放（与资源管理器同一条加载链）
  await cdp.send("Page.navigate", {
    url: `${origin}/renderer/index.html?type=scene&src=${saved[0]}&mediaBase=${origin}/media/dev&fit=cover&renderDpr=1&muted=true&loop=true`,
  });
  await waitFor(`window.__wp && window.__sceneLayers && window.__sceneLayers.length === 2`, 90000);
  await new Promise((r) => setTimeout(r, 1500));
  var vp = await ev(`({ w: innerWidth, h: innerHeight })`);
  var benchRect = { x: 0, y: 0, w: vp.w, h: vp.h };
  var layerNames = await ev(`window.__sceneLayers.map((l) => l.name)`);
  check(JSON.stringify(layerNames) === JSON.stringify(["stripe", "green"]), "测试台渲染页：两层都装配出来");
  var bTop = await pixelAt(worldToPage(benchRect, [1110, 590]));
  var bBot = await pixelAt(worldToPage(benchRect, [1110, 490]));
  var bMid = await pixelAt(worldToPage(benchRect, [960, 540]));
  var bOut = await pixelAt(worldToPage(benchRect, [300, 540]));
  check(isRed(bTop) && isBlue(bBot) && isGreen(bMid), `测试台渲染页：图片内容与位置正确（上 ${bTop} / 下 ${bBot} / 中 ${bMid}）`);
  check(close(bOut, BG_RGB, 10), `测试台渲染页：背景色正确（${bOut}）`);
  await ctx.session.screenshot({ out: path.join(ROOT, "scripts/.tmp-editor-e2e/new-in-bench.jpg") });
  console.log(`  截图：scripts/.tmp-editor-e2e/new-in-bench.jpg`);

  // 「以图片为背景」模板：铺满（cover），新建即带内容
  await gotoEditor();
  await clickSel("#tb-new");
  var rcBg = await h.readyCount();
  await clickSel("#new-image");
  await setFiles("#in-image", [stripePath]);
  await h.waitRemount(rcBg);
  check(await ev(`document.querySelector('#new-menu').hidden`), "选完图片后模板菜单自动收起");
  var crBg = await h.canvasRect();
  var bgUp = await pixelAt(worldToPage(crBg, [150, 900]));
  var bgDown = await pixelAt(worldToPage(crBg, [150, 150]));
  check(JSON.stringify(await h.treeNames()) === JSON.stringify(["stripe"]) && (await h.dirtyTitle()), "图片背景模板：一层背景图、带脏标记（有内容可丢）");
  check(isRed(bgUp) && isBlue(bgDown), `图片背景铺满整个场景（左上 ${bgUp} / 左下 ${bgDown}）`);
  // 这个临时工程默认也落在浏览器存储里：清干净，免得下面刷新时弹出「上次的工程」恢复横幅
  await clearLocalStore();

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("Q", "Q. 新建端到端（模板 → 图片层 → 自动保存 → 编辑器与预览播放）", err); }
  section("R. 项目自动保存（刷新不靠草稿；再打开文件夹图层还在）");
  if (hlState.dead) hlSkip("R", "R. 项目自动保存（刷新不靠草稿；再打开文件夹图层还在）"); else try {
  await gotoEditor();
  check(!(await bannerShown()), "打开编辑器没有草稿横幅");
  {
    const rcE = await h.readyCount();
    await openLocal();
    await h.waitRemount(rcE);
    check((await h.treeNames()).length === 0 && /1920×1080/.test(await ev(`document.querySelector('#st-res').textContent`)), "「打开项目」选空文件夹：在里面新建空白项目");
    const idE = await saveLoose();
    check(fs.existsSync(path.join(lib, idE, "project.json")), "空文件夹项目写出 scene.json / project.json");
    await gotoEditor();
  }
  await newBlank("#202020");
  await addImage(stripePath);
  var idR = await saveLoose();
  check(!(await h.dirtyTitle()) && !(await bannerShown()), "写入文件夹后脏标记清除，仍然没有草稿横幅");
  await gotoEditor();
  await new Promise((r) => setTimeout(r, 400));
  check(!(await bannerShown()), "刷新后没有草稿横幅");
  await reopen(idR);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 1`, 90000);
  await waitFor(`!document.querySelector('#tb-export').disabled`, 90000);
  var cr3 = await h.canvasRect();
  check(JSON.stringify(await h.treeNames()) === JSON.stringify(["stripe"]) && !(await h.dirtyTitle()), "再打开项目文件夹：图层还在，已是保存态");
  check(isRed(await pixelAt(worldToPage(cr3, [1110, 590]))) && close(await pixelAt(worldToPage(cr3, [200, 200])), [0x20, 0x20, 0x20], 10), "再打开后画面一致（图片与背景色都在文件夹里）");
  await click(await h.rowCenter("stripe"));
  await h.setInputs({ 0: 777, 1: 333 });
  var idR2 = await saveLoose();
  check(idR2 === idR, "继续编辑仍写回同一文件夹");
  await reopen(idR);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 1`, 90000);
  await waitFor(`!document.querySelector('#tb-export').disabled`, 90000);
  await click(await h.rowCenter("stripe"));
  var vR = await h.numInputs();
  check(near(vR[0], 777, 1e-6) && near(vR[1], 333, 1e-6), `再打开读到刚保存的变换（origin ${vR[0]},${vR[1]}）`);
  var errsR = await h.errorLines();
  check(errsR.length === 0, `自动保存流程无错误${errsR.length ? `：${errsR.slice(0, 2).join(" / ")}` : ""}`);

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("R", "R. 项目自动保存（刷新不靠草稿；再打开文件夹图层还在）", err); }
  section("R2. 新建默认落浏览器存储（真目录只在明确选本机文件夹时才用）");
  if (hlState.dead) hlSkip("R2", "R2. 新建默认落浏览器存储（真目录只在明确选本机文件夹时才用）"); else try {
  await gotoEditor();
  await newBlank("#123456");
  check(
    await ev(
      `document.querySelector('#st-save').classList.contains('is-clickable') && /浏览器存储/.test(document.querySelector('#st-save').title)`,
    ),
    "新建后状态栏写「浏览器存储 · 自动保存」，并提示点它可存到本机文件夹",
  );
  check(await ev(`document.querySelector('#proj-save-local') !== null`), "工程卡给出「存到本机文件夹…」按钮");
  await addImage(stripePath);
  {
    const sc = await h.savedCount();
    await key("s", MOD.meta);
    await h.waitSaved(sc);
  }
  var vdirId = await ev(`localStorage.getItem('webwallgl-vdir-last')`);
  check(typeof vdirId === "string" && /^vdir-/.test(vdirId), `⌘S 直接写进浏览器存储（${vdirId}）`);
  check(!fs.existsSync(path.join(lib, String(vdirId))), "没有落进任何本机文件夹（真目录必须显式选）");
  check(!(await bannerShown()), "正在编辑时没有恢复横幅");
  await gotoEditor();
  await waitFor(`!document.querySelector('#ed-draft').hidden`, 30000);
  var bannerText = await ev(`document.querySelector('#ed-draft-text').textContent`);
  check(/未命名|Untitled/.test(bannerText), `刷新后给出「上次的工程…还在」恢复横幅（${bannerText}）`);
  await clickSel("#draft-restore");
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 1`, 90000);
  await waitFor(`!document.querySelector('#tb-export').disabled`, 90000);
  check(JSON.stringify(await h.treeNames()) === JSON.stringify(["stripe"]), "点「恢复」后图层还在（浏览器存储里的工程刷新能找回）");
  check(
    await ev(`/浏览器存储/.test(document.querySelector('#st-save').title)`),
    "恢复后仍然绑定浏览器存储（没有悄悄改成真目录）",
  );
  var idLocal = await saveToLocal();
  check(
    typeof idLocal === "string" && idLocal !== vdirId && fs.existsSync(path.join(lib, idLocal, "scene.json")),
    `「存到本机文件夹…」把整份另存为真目录（${idLocal}）`,
  );
  await gotoEditor();
  await new Promise((r) => setTimeout(r, 600));
  check(!(await bannerShown()), "存到本机文件夹后刷新不再提示浏览器存储里的旧工程");

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("R2", "R2. 新建默认落浏览器存储（真目录只在明确选本机文件夹时才用）", err); }
  section("T. 效果库端到端（空白 → 图片层 + 2 个内置效果 → 存库 → 测试台出帧一致）");
  if (hlState.dead) hlSkip("T", "T. 效果库端到端（空白 → 图片层 + 2 个内置效果 → 存库 → 测试台出帧一致）"); else try {
  var fxNames = () => ev(`[...document.querySelectorAll('.ed-fx-item')].map((e) => e.dataset.fxId)`);
  var fxAct = async (js) => {
    const r0 = await h.readyCount();
    await ev(`(() => { ${js}; return true; })()`);
    await h.waitRemount(r0);
  };
  var fxAdd = (id) => fxAct(`const s = document.querySelector('#fx-add'); s.value = '${id}'; s.dispatchEvent(new Event('change', { bubbles: true }))`);
  var fxSet = (i, param, value) =>
    fxAct(`const el = document.querySelector('.ed-fx-item[data-fx-index="${i}"] input[data-param="${param}"]'); el.value = '${value}'; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  var fxBtn = (i, cls) => fxAct(`document.querySelector('.ed-fx-item[data-fx-index="${i}"] .${cls}').click()`);
  var undoRedo = async (shift) => {
    const r0 = await h.readyCount();
    await key("z", shift ? MOD.meta | MOD.shift : MOD.meta);
    await h.waitRemount(r0);
  };

  await gotoEditor();
  await ev(`new Promise((ok) => { const r = indexedDB.deleteDatabase('webwallgl-editor'); r.onsuccess = r.onerror = r.onblocked = () => ok(true); })`);
  await gotoEditor();
  await newBlank("#000000");
  await addImage(stripePath);
  var crT = await h.canvasRect();
  var tTop = worldToPage(crT, [1110, 590]);
  var tBot = worldToPage(crT, [1110, 490]);
  var tOut = worldToPage(crT, [300, 540]);
  // 选项数 = 1 个占位 + effectCatalog.list()（内置 14 个 + examples/plugins 贡献的 fx-crt / fx-glow）
  // ⇒ 断言「内置 14 个一个不少」，不锁死总数，插件多寡不影响这条。
  var fxOpts = await ev(`[...document.querySelectorAll('#fx-add option')].map((o) => o.value)`);
  var BUILTIN_FX = ["tint", "adjust", "vignette", "blur", "wave", "scroll", "pulse", "outline", "glow", "chroma", "pixelate", "shine", "fade", "audiobars"];
  check(
    (await ev(`!!document.querySelector('.ed-fx') && !document.querySelector('#fx-add').disabled`)) &&
      fxOpts[0] === "" &&
      BUILTIN_FX.every((id) => fxOpts.includes(id)),
    `选中图片层：检视器有「效果」分组，下拉列出全部 14 个内置效果（实得 ${fxOpts.length} 项：${fxOpts.join(",")}）`,
  );
  check((await fxNames()).length === 0, "初始无效果");
  // 下拉不是一长条平铺：每个效果都落进自己那一类的 optgroup，且组序 = 分类表的固定次序
  // （颜色 < 模糊 < 变形 < 风格化 < 动态 < 转场 < 模拟 < 音频 < 互动）。占位项留在 select 直属。
  // 只按「已断言存在」的 7 个内置效果比组序，插件多寡 / 分类不走 i18n 都不影响这条。
  var fxGroupOrder = await ev(`(() => {
    var opts = [...document.querySelectorAll('#fx-add option')];
    var groups = [...document.querySelectorAll('#fx-add optgroup')];
    var at = (id) => { var o = opts.find((x) => x.value === id); return o ? groups.indexOf(o.parentElement) : -1; };
    return ['tint', 'blur', 'wave', 'outline', 'pulse', 'fade', 'audiobars'].map(at);
  })()`);
  check(
    (await ev(`[...document.querySelectorAll('#fx-add option')].slice(1).every((o) => o.parentElement.tagName === 'OPTGROUP')`)) &&
      fxGroupOrder.every((g, i) => g >= 0 && (i === 0 || fxGroupOrder[i - 1] < g)),
    `效果按分类分组且组序固定：颜色 < 模糊 < 变形 < 风格化 < 动态 < 转场 < 音频（组序 ${JSON.stringify(fxGroupOrder)}）`,
  );

  await fxAdd("tint");
  check(JSON.stringify(await fxNames()) === JSON.stringify(["tint"]) && (await h.selectedName()) === "stripe", "添加「颜色叠加」：列表一项，选中仍是该层");
  var tint0 = await pixelAt(tTop);
  var tintWant = RED.map((c, i) => Math.round(c * 0.5 + [255, 115, 51][i] * 0.5));
  check(close(tint0, tintWant, 6), `缺省橙色 50% 叠在红色上（期望 ${tintWant}，实得 ${tint0}）`);
  await fxSet(0, "color", "#00ff00");
  await fxSet(0, "amount", "1");
  var g1 = await pixelAt(tTop);
  var g2 = await pixelAt(tBot);
  check(isGreen(g1) && isGreen(g2), `改成绿色、强度 1：上下两半都变绿（上 ${g1} / 下 ${g2}）`);
  check(await ev(`document.querySelector('.ed-fx-item[data-fx-index="0"] input[data-param="amount"]').value === '1' && document.querySelector('.ed-fx-item[data-fx-index="0"] input[data-param="color"]').value === '#00ff00'`), "重挂后面板显示改后的参数");

  await fxAdd("adjust");
  await fxSet(1, "brightness", "-0.5");
  check(JSON.stringify(await fxNames()) === JSON.stringify(["tint", "adjust"]), "第二个效果「色彩调整」排在后面");
  var dim = await pixelAt(tTop);
  check(dim[0] < 30 && dim[2] < 30 && dim[1] > 100 && dim[1] < 160, `效果链串联：先绿再压暗一半（实得 ${dim}）`);
  check(close(await pixelAt(tOut), [0, 0, 0], 8), "效果只作用在图层上，背景不受影响");

  await fxBtn(1, "ed-fx-up");
  check(JSON.stringify(await fxNames()) === JSON.stringify(["adjust", "tint"]), "上移：顺序对调");
  var swapped = await pixelAt(tTop);
  check(isGreen(swapped) && swapped[1] > 200, `先压暗再整色替换成绿 → 纯绿（实得 ${swapped}），顺序真的影响出帧`);
  await undoRedo(false);
  check(JSON.stringify(await fxNames()) === JSON.stringify(["tint", "adjust"]) && close(await pixelAt(tTop), dim, 12), "撤销上移：顺序与画面复原");

  await fxBtn(1, "ed-fx-eye");
  var off = await pixelAt(tTop);
  check(await ev(`document.querySelector('.ed-fx-item[data-fx-index="1"]').classList.contains('hidden-layer')`) && isGreen(off) && off[1] > 200, `停用「色彩调整」：画面回到亮绿（${off}）`);
  await undoRedo(false);
  check(close(await pixelAt(tTop), dim, 12), "撤销停用：压暗回来");

  await fxBtn(1, "ed-fx-del");
  check((await fxNames()).length === 1 && isGreen(await pixelAt(tTop)), "移除第二个效果");
  await undoRedo(false);
  check((await fxNames()).length === 2 && close(await pixelAt(tTop), dim, 12), "撤销移除：效果与参数一并回来");
  var editorTop = await pixelAt(tTop);
  var editorBot = await pixelAt(tBot);

  var savedT = [await saveLoose()];
  var dirT = path.join(lib, savedT[0]);
  var sceneT = JSON.parse(fs.readFileSync(path.join(dirT, "scene.json"), "utf8"));
  var effs = sceneT.objects[0]?.effects ?? [];
  check(effs.length === 2 && effs[0].file === "effects/wwgl_tint/effect.json" && effs[1].file === "effects/wwgl_adjust/effect.json", "盘上 scene.json：图层带两条效果，顺序正确");
  check(effs[0].passes[0].constantshadervalues.color === "0 1 0" && effs[0].passes[0].constantshadervalues.amount === 1 && effs[1].passes[0].constantshadervalues.brightness === -0.5, "盘上参数：颜色 \"0 1 0\"、强度 1、亮度 -0.5");
  var fxFiles = ["tint", "adjust"].flatMap((id) => [`effects/wwgl_${id}/effect.json`, `materials/effects/wwgl_${id}.json`, `shaders/effects/wwgl_${id}.frag`, `shaders/effects/wwgl_${id}.vert`]);
  check(fxFiles.every((f) => fs.existsSync(path.join(dirT, f))), "盘上效果文件齐全（两个效果各四件，产物自包含）");
  check(!fs.existsSync(path.join(dirT, "effects")) || fs.readdirSync(path.join(dirT, "effects")).length === 2, "没用到的效果不进产物");
  var errsT = await h.errorLines();
  check(errsT.length === 0, `效果编辑全程控制台无错误${errsT.length ? `：${errsT.slice(0, 2).join(" / ")}` : ""}`);

  await reopen(savedT[0]);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 1`, 90000);
  await waitFor(`${"/首帧就绪|First frame ready/"}.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  await click(await h.rowCenter("stripe"));
  await waitFor(`document.querySelectorAll('.ed-fx-item').length === 2`, 20000);
  check(JSON.stringify(await fxNames()) === JSON.stringify(["tint", "adjust"]) && (await ev(`document.querySelector('.ed-fx-item[data-fx-index="1"] input[data-param="brightness"]').value`)) === "-0.5", "编辑器重新打开：面板认回两个效果与参数");

  await cdp.send("Page.navigate", {
    url: `${origin}/renderer/index.html?type=scene&src=${savedT[0]}&mediaBase=${origin}/media/dev&fit=cover&renderDpr=1&muted=true&loop=true`,
  });
  await waitFor(`window.__wp && window.__sceneLayers && window.__sceneLayers.length === 1`, 90000);
  await new Promise((r) => setTimeout(r, 1500));
  var vpT = await ev(`({ w: innerWidth, h: innerHeight })`);
  var benchT = { x: 0, y: 0, w: vpT.w, h: vpT.h };
  var bTopT = await pixelAt(worldToPage(benchT, [1110, 590]));
  var bBotT = await pixelAt(worldToPage(benchT, [1110, 490]));
  var bOutT = await pixelAt(worldToPage(benchT, [300, 540]));
  check(close(bTopT, editorTop, 12) && close(bBotT, editorBot, 12), `★ 测试台出帧与编辑器预览一致（测试台 ${bTopT} / ${bBotT}，编辑器 ${editorTop} / ${editorBot}）`);
  check(close(bOutT, [0, 0, 0], 8), "测试台：背景不受效果影响");
  await ctx.session.screenshot({ out: path.join(ROOT, "scripts/.tmp-editor-e2e/effects-in-bench.jpg") });
  console.log(`  截图：scripts/.tmp-editor-e2e/effects-in-bench.jpg`);

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("T", "T. 效果库端到端（空白 → 图片层 + 2 个内置效果 → 存库 → 测试台出帧一致）", err); }
  section("U. 脚本面板端到端（预检 → 应用 → 运行期错误回显 → 撤销 → 存库 → 测试台）");
  if (hlState.dead) hlSkip("U", "U. 脚本面板端到端（预检 → 应用 → 运行期错误回显 → 撤销 → 存库 → 测试台）"); else try {
  var scSel = (target) => `.ed-script[data-target="${target}"]`;
  var scType = async (target, src) => {
    await ev(`(() => { const ta = document.querySelector('${scSel(target)} .ed-script-src'); ta.value = ${JSON.stringify(src)}; ta.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await new Promise((r) => setTimeout(r, 300));
  };
  var scStatus = (target) => ev(`(() => { const s = document.querySelector('${scSel(target)} .ed-script-status'); return { cls: s.className, text: s.textContent }; })()`);
  var scApply = async (target) => {
    const r0 = await h.readyCount();
    await ev(`(() => { document.querySelector('${scSel(target)} .ed-script-apply').click(); return true; })()`);
    await h.waitRemount(r0);
  };
  var BGU = [0x20, 0x20, 0x20];
  await gotoEditor();
  await ev(`new Promise((ok) => { const r = indexedDB.deleteDatabase('webwallgl-editor'); r.onsuccess = r.onerror = r.onblocked = () => ok(true); })`);
  await gotoEditor();
  await newBlank("#202020");
  await addImage(stripePath);
  var crU = await h.canvasRect();
  var uTop = worldToPage(crU, [1110, 590]);
  check(await ev(`!!document.querySelector('.ed-scripts') && document.querySelectorAll('.ed-script').length === 0 && !document.querySelector('#script-add').disabled`), "检视器有「脚本」分组，图片层初始无脚本、可添加");
  check((await ev(`[...document.querySelectorAll('#script-add option')].map((o) => o.value).filter(Boolean)`)).join() === "origin,scale,angles,visible,alpha,color,brightness", "图片层可加脚本的字段列表");

  await fxAct(`const s = document.querySelector('#script-add'); s.value = 'alpha'; s.dispatchEvent(new Event('change', { bubbles: true }))`);
  check(await ev(`!!document.querySelector('${scSel("alpha")}') && /export function update\\(value\\)/.test(document.querySelector('${scSel("alpha")} .ed-script-src').value)`), "添加 alpha 脚本：出现编辑框，内容为 update(value) 模板");
  var st = await scStatus("alpha");
  check(/ok/.test(st.cls) && /update/.test(st.text) && (await ev(`document.querySelector('${scSel("alpha")} .ed-script-apply').disabled`)), `模板预检通过、未改动时「应用」不可点（${st.text}）`);
  check(isRed(await pixelAt(uTop)), "模板原样返回 value：画面不变");

  await scType("alpha", "export function update(value) {\n\treturn value +;\n}\n");
  st = await scStatus("alpha");
  check(/err/.test(st.cls) && /第 2 行|Line 2/.test(st.text) && (await ev(`document.querySelector('${scSel("alpha")} .ed-script-apply').disabled`)), `语法错误：实时标红并定位第 2 行，「应用」不可点（${st.text}）`);
  await scType("alpha", "let x = 1;\n");
  check(/warn/.test((await scStatus("alpha")).cls), "没有入口：黄色提醒引擎会忽略");

  await scType("alpha", "export function update(value) {\n\treturn 0;\n}\n");
  await scApply("alpha");
  check(close(await pixelAt(uTop), BGU, 10), "应用 `return 0`：图层隐去，露出背景（新脚本当帧生效）");
  check((await h.dirtyTitle()) && (await ev(`document.querySelector('${scSel("alpha")} .ed-script-apply').disabled`)), "应用后带脏标记，编辑框与文档一致（「应用」回到不可点）");
  await undoRedo(false);
  check(isRed(await pixelAt(uTop)) && /return value;/.test(await ev(`document.querySelector('${scSel("alpha")} .ed-script-src').value`)), "撤销：画面与脚本源码都回到模板");
  await undoRedo(true);
  check(close(await pixelAt(uTop), BGU, 10), "重做：脚本再次生效");

  await scType("alpha", "export function update(value) {\n\tconst o = null;\n\treturn o.x;\n}\n");
  await scApply("alpha");
  await waitFor(`!document.querySelector('${scSel("alpha")} .ed-script-issues').hidden`, 10000);
  var issueText = await ev(`document.querySelector('${scSel("alpha")} .ed-script-issues').textContent`);
  check(/\[update\]/.test(issueText) && /第 3 行|line 3/.test(issueText) && /×\d+/.test(issueText), `运行期错误回显在该挂点下：阶段 / 源码行 / 次数（${issueText.split("\n")[0]}）`);
  check(isRed(await pixelAt(uTop)), "脚本出错时字段保持快照值（图层照常显示）");
  check((await ev(`document.querySelector('#ed-con-body').textContent`)).includes("alpha' 失败"), "诊断流（控制台）同时有文案");

  // 未应用的改动在切换选中后保留
  rc = await h.readyCount();
  await ev(`(async () => {
    const c = new OffscreenCanvas(100, 100); const g = c.getContext('2d'); g.fillStyle = 'rgb(30,220,30)'; g.fillRect(0, 0, 100, 100);
    const file = new File([await c.convertToBlob({ type: 'image/png' })], 'dot.png', { type: 'image/png' });
    const dt = new DataTransfer(); dt.items.add(file);
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return true;
  })()`);
  await h.waitRemount(rc);
  await click(await h.rowCenter("stripe"));
  await waitFor(`!!document.querySelector('${scSel("alpha")}')`, 10000);
  await scType("alpha", "export function update(value) {\n\treturn 0.5;\n}\n");
  await click(await h.rowCenter("dot"));
  await waitFor(`!document.querySelector('${scSel("alpha")}')`, 10000);
  await click(await h.rowCenter("stripe"));
  await waitFor(`!!document.querySelector('${scSel("alpha")}')`, 10000);
  check(/return 0\.5;/.test(await ev(`document.querySelector('${scSel("alpha")} .ed-script-src').value`)) && !(await ev(`document.querySelector('${scSel("alpha")} .ed-script-apply').disabled`)), "未应用的改动：切换选中再回来仍在，「应用」可点");
  await scApply("alpha");
  var half = await pixelAt(uTop);
  var halfWant = RED.map((c, i) => Math.round(c * 0.5 + BGU[i] * 0.5));
  check(close(half, halfWant, 14), `return 0.5：半透明叠在背景上（期望 ≈${halfWant}，实得 ${half}）`);
  check(await ev(`document.querySelector('${scSel("alpha")} .ed-script-issues').hidden`), "重挂后旧错误清空（登记表随装配重建）");

  var savedU = [await saveLoose()];
  var sceneU = JSON.parse(fs.readFileSync(path.join(lib, savedU[0], "scene.json"), "utf8"));
  var alphaU = sceneU.objects.find((o) => o.name === "stripe")?.alpha;
  check(alphaU && /return 0\.5;/.test(alphaU.script) && alphaU.value === 1, `盘上 scene.json：alpha 包装为 {script, value: 1}（${JSON.stringify(alphaU)?.slice(0, 60)}）`);
  var errsU = (await h.errorLines()).filter((l) => !/alpha' 失败/.test(l));
  check(errsU.length === 0, `脚本流程除故意制造的错误外无错误${errsU.length ? `：${errsU.slice(0, 2).join(" / ")}` : ""}`);

  await cdp.send("Page.navigate", {
    url: `${origin}/renderer/index.html?type=scene&src=${savedU[0]}&mediaBase=${origin}/media/dev&fit=cover&renderDpr=1&muted=true&loop=true&scriptTrust=trusted`,
  });
  await waitFor(`window.__wp && window.__sceneLayers && window.__sceneLayers.length === 2`, 90000);
  await new Promise((r) => setTimeout(r, 1500));
  var vpU = await ev(`({ w: innerWidth, h: innerHeight })`);
  var bHalf = await pixelAt(worldToPage({ x: 0, y: 0, w: vpU.w, h: vpU.h }, [1110, 590]));
  check(close(bHalf, half, 12), `测试台：脚本照样运行，出帧与编辑器一致（测试台 ${bHalf} / 编辑器 ${half}）`);

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("U", "U. 脚本面板端到端（预检 → 应用 → 运行期错误回显 → 撤销 → 存库 → 测试台）", err); }
  section("V. 用户属性端到端（声明 → 绑定 → 拖值热更 → 撤销 → combo 显隐 → 删除解绑 → 存库 → 测试台）");
  if (hlState.dead) hlSkip("V", "V. 用户属性端到端（声明 → 绑定 → 拖值热更 → 撤销 → combo 显隐 → 删除解绑 → 存库 → 测试台）"); else try {
  var BGV = [0x20, 0x20, 0x20];
  var settle = () => new Promise((r) => setTimeout(r, 400));
  var ctl = (name) => `.ed-prop[data-prop="${name}"] .ed-fx-param [data-prop="${name}"]`;
  var upDeclare = async (name, type) => {
    await ev(`(() => {
      const n = document.querySelector('#up-name'); n.value = '${name}'; n.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#up-type').value = '${type}';
      document.querySelector('#up-add').click(); return true; })()`);
    await waitFor(`!!document.querySelector('.ed-prop[data-prop="${name}"]')`, 10000);
    await settle();
  };
  var upFire = (name, value, type) =>
    ev(`(() => { const el = document.querySelector('${ctl(name)}'); el.value = '${value}'; el.dispatchEvent(new Event('${type}', { bubbles: true })); return true; })()`);
  var deselect = async (cr) => {
    await click(worldToPage(cr, [300, 540]));
    await waitFor(`!!document.querySelector('.ed-props')`, 10000);
  };
  var bindSel = async (field, value) => {
    const r0 = await h.readyCount();
    await ev(`(() => { const s = document.querySelector('.ed-bindings select[data-bind="${field}"]'); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await h.waitRemount(r0);
  };
  var mix = (a, k) => RED.map((c, i) => Math.round(c * k + BGV[i] * (1 - k)));

  await gotoEditor();
  await ev(`new Promise((ok) => { const r = indexedDB.deleteDatabase('webwallgl-editor'); r.onsuccess = r.onerror = r.onblocked = () => ok(true); })`);
  await gotoEditor();
  await newBlank("#202020");
  await addImage(stripePath);
  var crV = await h.canvasRect();
  var vTop = worldToPage(crV, [1110, 590]);
  check(await ev(`!!document.querySelector('.ed-bindings') && /用户属性|user properties/i.test(document.querySelector('.ed-bindings').textContent)`), "图层检视器有「属性绑定」分组，没有属性时提示先去场景级声明");
  await deselect(crV);
  check(await ev(`document.querySelector('#up-add').disabled && document.querySelectorAll('#up-type option').length === 5`), "不选图层：出现「用户属性」面板，五种类型，名字为空时「声明」不可点");
  await ev(`(() => { const n = document.querySelector('#up-name'); n.value = '1bad'; n.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  check(await ev(`document.querySelector('#up-add').disabled`), "非标识符名字：「声明」不可点");

  var rDecl = await h.readyCount();
  await upDeclare("op", "slider");
  check((await h.readyCount()) === rDecl && (await h.dirtyTitle()), "声明 slider「op」：热更不重挂，带脏标记");
  check(await ev(`document.querySelector('${ctl("op")}').value === '0.5' && document.querySelector('.ed-prop[data-prop="op"] .ed-prop-range').value === '0 1 0.01'`), "新属性默认 0.5、范围 0 1 0.01");

  await click(await h.rowCenter("stripe"));
  await waitFor(`!!document.querySelector('.ed-bindings select[data-bind="alpha"]')`, 10000);
  check((await ev(`[...document.querySelectorAll('.ed-bindings select')].map((s) => s.dataset.bind)`)).join() === "visible,alpha,brightness,scale,color", "图片层可绑字段：visible / alpha / brightness / scale / color");
  check((await ev(`[...document.querySelectorAll('.ed-bindings select[data-bind="alpha"] option')].map((o) => o.value)`)).join() === ",op" && (await ev(`[...document.querySelectorAll('.ed-bindings select[data-bind="color"] option')].length`)) === 1, "只列类型兼容的属性（alpha 可选 op，color 无可选）");
  await bindSel("alpha", "op");
  var vHalf = await pixelAt(vTop);
  check(close(vHalf, mix(RED, 0.5), 14), `★ alpha 绑 op(0.5)：图层半透明（期望 ≈${mix(RED, 0.5)}，实得 ${vHalf}）`);
  check(await ev(`document.querySelector('.ed-bindings select[data-bind="alpha"]').value === 'op'`), "重挂后绑定下拉显示 op");

  await deselect(crV);
  var rDrag = await h.readyCount();
  await upFire("op", "0", "input");
  await settle();
  var vPrev = await pixelAt(vTop);
  check(close(vPrev, BGV, 10), `★ 拖滑条到 0（input）：画面实时热更、图层隐去（实得 ${vPrev}）`);
  await upFire("op", "0", "change");
  await settle();
  await upFire("op", "1", "change");
  await settle();
  check((await h.readyCount()) === rDrag && isRed(await pixelAt(vTop)), "松手提交（change）：值 0 → 1，全程不重挂、画面跟随");
  await undoRedo(false);
  check(close(await pixelAt(vTop), BGV, 10) && (await ev(`document.querySelector('${ctl("op")}').value`)) === "0", "撤销：值回到 0（面板与画面）");
  await undoRedo(true);
  check(isRed(await pixelAt(vTop)), "重做：值回到 1");

  await upDeclare("mode", "combo");
  check((await ev(`[...document.querySelectorAll('${ctl("mode")} option')].map((o) => o.value)`)).join() === "0,1", "combo 默认两个选项 0 / 1");
  await click(await h.rowCenter("stripe"));
  await waitFor(`!!document.querySelector('.ed-bindings select[data-bind="visible"]')`, 10000);
  check((await ev(`[...document.querySelectorAll('.ed-bindings select[data-bind="visible"] option')].map((o) => o.value)`)).join() === ",op,mode=0,mode=1", "visible 可选 slider（0 / 非 0）与 combo 的每个条件");
  await bindSel("visible", "mode=1");
  check(close(await pixelAt(vTop), BGV, 10), "visible 绑 mode=1、当前值 0：图层隐藏");
  await deselect(crV);
  var rCombo = await h.readyCount();
  await upFire("mode", "1", "change");
  await settle();
  check((await h.readyCount()) === rCombo && isRed(await pixelAt(vTop)), "★ combo 切到 1：图层显示（热更，不重挂）");

  await upFire("op", "0.3", "change");
  await settle();
  var v03 = await pixelAt(vTop);
  check(close(v03, mix(RED, 0.3), 14), `op = 0.3：图层 30% 不透明（实得 ${v03}）`);
  var rDel = await h.readyCount();
  await ev(`(() => { document.querySelector('.ed-prop[data-prop="op"] .ed-prop-del').click(); return true; })()`);
  await h.waitRemount(rDel);
  check(!(await ev(`!!document.querySelector('.ed-prop[data-prop="op"]')`)) && isRed(await pixelAt(vTop)), "删除 op：alpha 解绑回快照 1，图层全不透明");
  await undoRedo(false);
  check(close(await pixelAt(vTop), mix(RED, 0.3), 14) && (await ev(`!!document.querySelector('.ed-prop[data-prop="op"]')`)), "撤销删除：属性与绑定一并回来");
  await undoRedo(true);
  var editorV = await pixelAt(vTop);
  check(isRed(editorV), "重做删除");

  var savedV = [await saveLoose()];
  var sceneV = JSON.parse(fs.readFileSync(path.join(lib, savedV[0], "scene.json"), "utf8"));
  var projV = JSON.parse(fs.readFileSync(path.join(lib, savedV[0], "project.json"), "utf8"));
  var stripeV = sceneV.objects.find((o) => o.name === "stripe");
  check(JSON.stringify(stripeV?.visible?.user) === JSON.stringify({ name: "mode", condition: "1" }) && typeof stripeV.alpha !== "object", `盘上 scene.json：visible 条件绑定保留，alpha 已解绑（${JSON.stringify({ visible: stripeV?.visible, alpha: stripeV?.alpha })}）`);
  var propsV = projV.general?.properties ?? {};
  check(propsV.mode?.type === "combo" && propsV.mode.value === "1" && !("op" in propsV), `盘上 project.json：general.properties 有 mode=1、无 op（${JSON.stringify(propsV).slice(0, 90)}）`);
  var errsV = await h.errorLines();
  check(errsV.filter((l) => !/alpha' 失败/.test(l)).length === 0, `用户属性流程无错误${errsV.length ? `：${errsV.slice(0, 2).join(" / ")}` : ""}`);

  await cdp.send("Page.navigate", {
    url: `${origin}/renderer/index.html?type=scene&src=${savedV[0]}&mediaBase=${origin}/media/dev&fit=cover&renderDpr=1&muted=true&loop=true`,
  });
  await waitFor(`window.__wp && window.__sceneLayers && window.__sceneLayers.length === 1`, 90000);
  await new Promise((r) => setTimeout(r, 1500));
  var vpV = await ev(`({ w: innerWidth, h: innerHeight })`);
  var bV = await pixelAt(worldToPage({ x: 0, y: 0, w: vpV.w, h: vpV.h }, [1110, 590]));
  check(close(bV, editorV, 12), `测试台：按存盘属性值出帧，与编辑器一致（测试台 ${bV} / 编辑器 ${editorV}）`);

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("V", "V. 用户属性端到端（声明 → 绑定 → 拖值热更 → 撤销 → combo 显隐 → 删除解绑 → 存库 → 测试台）", err); }
  section("W. 外来脚本拦截（W10 过渡：在线版默认不执行，逐文档放行）");
  if (hlState.dead) hlSkip("W", "W. 外来脚本拦截（W10 过渡：在线版默认不执行，逐文档放行）"); else try {
  var firstFrame = `${"/首帧就绪|First frame ready/"}.test(document.querySelector('#ed-con-body').textContent)`;
  var bannerOn = () => ev(`!document.querySelector('#ed-scripts-off').hidden`);
  // U 段存进库的条目：stripe 的 alpha 脚本 `return 0.5`
  await reopen(savedU[0], "?scripts=off");
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 2`, 90000);
  await waitFor(firstFrame, 90000);
  await settle();
  var crW = await h.canvasRect();
  var wTop = worldToPage(crW, [1110, 590]);
  var blocked = await pixelAt(wTop);
  check(isRed(blocked), `?scripts=off 打开带脚本的库条目：脚本不执行，alpha 停在快照 1（实得 ${blocked}）`);
  // 拦截提示与诊断流是在首帧之后异步补上的：等一会儿再断言（超时就按当时的实际值报红）
  await waitFor(`!document.querySelector('#ed-scripts-off').hidden && /1/.test(document.querySelector('#ed-scripts-off-text').textContent)`, 8000).catch(() => {});
  check((await bannerOn()) && /1/.test(await ev(`document.querySelector('#ed-scripts-off-text').textContent`)), `视口底部提示「已拦截 1 段脚本」并给「仍然执行」（实得「${(await ev(`document.querySelector('#ed-scripts-off-text').textContent`)).trim()}」，提示${(await bannerOn()) ? "在" : "不在"}）`);
  await waitFor(`document.querySelector('#ed-con-body').textContent.includes('scripts disabled: skipped 1')`, 8000).catch(() => {});
  check((await ev(`document.querySelector('#ed-con-body').textContent`)).includes("scripts disabled: skipped 1"), `诊断流记一条拦截计数（实得 ${JSON.stringify((await ev(`document.querySelector('#ed-con-body').textContent`)).split("\n").filter((l) => /script/i.test(l)).slice(-2).join(" | "))}）`);
  var rAllow = await h.readyCount();
  await clickSel("#scripts-allow");
  await h.waitRemount(rAllow);
  await settle();
  var allowed = await pixelAt(wTop);
  check(close(allowed, half, 14) && !(await bannerOn()), `「仍然执行」：原地重挂，脚本生效（半透明 ${allowed}），提示收起`);

  await reopen(savedU[0]);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 2`, 90000);
  await waitFor(firstFrame, 90000);
  await settle();
  check(close(await pixelAt(worldToPage(await h.canvasRect(), [1110, 590])), half, 14) && !(await bannerOn()), "dev 宿主默认（无覆盖）：照常执行，无提示");

  await gotoEditor(`?scripts=off`);
  await ev(`new Promise((ok) => { const r = indexedDB.deleteDatabase('webwallgl-editor'); r.onsuccess = r.onerror = r.onblocked = () => ok(true); })`);
  await gotoEditor(`?scripts=off`);
  await newBlank("#202020");
  await addImage(stripePath);
  await fxAct(`const s = document.querySelector('#script-add'); s.value = 'alpha'; s.dispatchEvent(new Event('change', { bubbles: true }))`);
  await scType("alpha", "export function update(value) {\n\treturn 0;\n}\n");
  await scApply("alpha");
  await settle();
  var crW2 = await h.canvasRect();
  check(close(await pixelAt(worldToPage(crW2, [1110, 590])), BGV, 10) && !(await bannerOn()), "安全模式下新建的工程：用户自己写的脚本照常执行");

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("W", "W. 外来脚本拦截（W10 过渡：在线版默认不执行，逐文档放行）", err); }
  section("X. 导出 WE 原生 scene.pkg（空白 → 图片层 + 效果 → 勾选原生格式存库 → 测试台 / 重新打开出帧一致）");
  if (hlState.dead) hlSkip("X", "X. 导出 WE 原生 scene.pkg（空白 → 图片层 + 效果 → 勾选原生格式存库 → 测试台 / 重新打开出帧一致）"); else try {
  var { parsePkg, getEntry } = await imp("renderer/vendor/we-scene/pkg/container.js");
  var { parseTex, decodeMip0 } = await imp("renderer/vendor/we-scene/pkg/texture.js");
  await gotoEditor();
  await ev(`new Promise((ok) => { const r = indexedDB.deleteDatabase('webwallgl-editor'); r.onsuccess = r.onerror = r.onblocked = () => ok(true); })`);
  await gotoEditor();
  await newBlank("#000000");
  await addImage(stripePath);
  await fxAdd("tint");
  await settle();
  var crX = await h.canvasRect();
  var xTop = await pixelAt(worldToPage(crX, [1110, 590]));
  var xBot = await pixelAt(worldToPage(crX, [1110, 490]));
  check(close(xTop, tintWant, 6), `编辑器：红色图层叠上缺省橙色 50%（期望 ${tintWant}，实得 ${xTop}）`);

  var idX = await saveLoose();
  var dirLoose = path.join(lib, idX);
  check(fs.existsSync(path.join(dirLoose, "scene.json")) && fs.existsSync(path.join(dirLoose, "materials/editor/stripe.png")) && !fs.existsSync(path.join(dirLoose, "scene.pkg")), "项目文件夹保持松散文件，不含 scene.pkg");
  var pkgDl = await captureDownload(async () => {
    await clickSel("#tb-pack");
    await clickSel("#export-pkg");
  });
  check(/-pkg\.zip$/.test(pkgDl.name), `打包导出是 zip 下载（${pkgDl.name}）`);
  var pkgZip = path.join(tmpRoot, "e2e-pkg.zip");
  fs.writeFileSync(pkgZip, Buffer.from(pkgDl.base64, "base64"));
  var pkgOut = path.join(tmpRoot, "e2e-pkg-out");
  fs.rmSync(pkgOut, { recursive: true, force: true });
  fs.mkdirSync(pkgOut, { recursive: true });
  var uzX = spawnSync("unzip", ["-o", pkgZip, "-d", pkgOut], { encoding: "utf8" });
  check(uzX.status === 0, "打包 zip 能解开");
  var filesX = fs.readdirSync(pkgOut).filter((n) => !n.startsWith(".")).sort();
  check(JSON.stringify(filesX) === JSON.stringify(["preview.jpg", "project.json", "scene.pkg"]), `压缩包内 = project.json + scene.pkg + 封面，无散装资源（${JSON.stringify(filesX)}）`);
  var projX = JSON.parse(fs.readFileSync(path.join(pkgOut, "project.json"), "utf8"));
  check(projX.file === "scene.json" && projX.type === "scene", "project.json：file 指包内 scene.json");
  var pkX = parsePkg(new Uint8Array(fs.readFileSync(path.join(pkgOut, "scene.pkg"))));
  var namesX = pkX.entries.map((e) => e.name);
  check(namesX.includes("scene.json") && namesX.includes("materials/editor/stripe.tex") && !namesX.some((n) => /\.(png|jpe?g)$/i.test(n)) && namesX.includes("shaders/effects/wwgl_tint.frag"), `包内：入口 + .tex 贴图 + 效果四件，无源图（${namesX.length} 项）`);
  var texX = decodeMip0(parseTex(getEntry(pkX, "materials/editor/stripe.tex")));
  check(texX.png && Buffer.compare(Buffer.from(texX.png), fs.readFileSync(stripePath)) === 0 && texX.width === 400 && texX.height === 200, ".tex 内嵌的就是拖进来的 PNG 原字节（400×200，零重编码）");
  check(/已打包 scene\.pkg|Packed scene\.pkg/.test(await ev(`document.querySelector('#ed-con-body').textContent`)), "控制台记一条打包摘要");
  var errsX = await h.errorLines();
  check(errsX.length === 0, `导出全程无错误${errsX.length ? `：${errsX.slice(0, 2).join(" / ")}` : ""}`);

  var playId = "editor-e2e-pkgplay";
  fs.rmSync(path.join(lib, playId), { recursive: true, force: true });
  fs.cpSync(pkgOut, path.join(lib, playId), { recursive: true });
  await cdp.send("Page.navigate", {
    url: `${origin}/renderer/index.html?type=scene&src=${playId}&mediaBase=${origin}/media/dev&fit=cover&renderDpr=1&muted=true&loop=true`,
  });
  await waitFor(`window.__wp && window.__sceneLayers && window.__sceneLayers.length === 1`, 90000);
  await new Promise((r) => setTimeout(r, 1500));
  var vpX = await ev(`({ w: innerWidth, h: innerHeight })`);
  var benchX = { x: 0, y: 0, w: vpX.w, h: vpX.h };
  var bTopX = await pixelAt(worldToPage(benchX, [1110, 590]));
  var bBotX = await pixelAt(worldToPage(benchX, [1110, 490]));
  check(close(bTopX, xTop, 12) && close(bBotX, xBot, 12), `★ 测试台按 scene.pkg 出帧，与编辑器一致（测试台 ${bTopX} / ${bBotX}，编辑器 ${xTop} / ${xBot}）`);
  await ctx.session.screenshot({ out: path.join(ROOT, "scripts/.tmp-editor-e2e/pkg-in-bench.jpg") });
  console.log(`  截图：scripts/.tmp-editor-e2e/pkg-in-bench.jpg`);

  await gotoEditor();
  await ev(`(() => { window.__e2eMode = 'seed'; window.__e2eSeed = ${JSON.stringify({ base: `${origin}/media/dev/${playId}/`, paths: ["preview.jpg", "project.json", "scene.pkg"] })}; return true; })()`);
  await openLocal();
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 1`, 90000);
  await waitFor(firstFrame, 90000);
  await settle();
  check(close(await pixelAt(worldToPage(await h.canvasRect(), [1110, 590])), xTop, 12), "编辑器重新打开导出的包条目：画面一致");

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("X", "X. 导出 WE 原生 scene.pkg（空白 → 图片层 + 效果 → 勾选原生格式存库 → 测试台 / 重新打开出帧一致）", err); }
  section("Y. 文字层端到端（空白 → 文字 / 时钟层 → 改内容 / 字号 / 颜色 / 导入字体 → 撤销 → 存库 → 测试台出帧一致）");
  if (hlState.dead) hlSkip("Y", "Y. 文字层端到端（空白 → 文字 / 时钟层 → 改内容 / 字号 / 颜色 / 导入字体 → 撤销 → 存库 → 测试台出帧一致）"); else try {
  /** 页面矩形内的墨水：亮像素占比 + 亮像素平均色（黑底） */
  var inkIn = async ([x0, y0], [x1, y1], thr = 200) => {
    const clip = { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.max(2, Math.abs(x1 - x0)), height: Math.max(2, Math.abs(y1 - y0)), scale: 1 };
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip });
    return ev(`(async () => {
      const bmp = await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob());
      const c = new OffscreenCanvas(bmp.width, bmp.height); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
      const d = g.getImageData(0, 0, bmp.width, bmp.height).data; let n = 0; const s = [0, 0, 0];
      for (let i = 0; i < d.length; i += 4) { if (d[i] + d[i + 1] + d[i + 2] > ${thr}) { n++; s[0] += d[i]; s[1] += d[i + 1]; s[2] += d[i + 2]; } }
      return { frac: n / (d.length / 4), color: n ? s.map((v) => Math.round(v / n)) : [0, 0, 0] };
    })()`);
  };
  var worldBox = (cr, [cx, cy], [hw, hh]) => [worldToPage(cr, [cx - hw, cy + hh]), worldToPage(cr, [cx + hw, cy - hh])];
  var rawObj = () => ev(`JSON.parse(document.querySelector('.ed-insp-raw').textContent)`);
  var textAct = (js) => fxAct(js);
  var setText = (name, value) =>
    textAct(`const el = document.querySelector('.ed-text [data-text="${name}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  /** 页面里按引擎同一字体栈量宽度（Arial 系统字体） */
  var arialWidth = (s, px) => ev(`(() => { const c = document.createElement('canvas').getContext('2d'); c.font = '${px}px Arial, \\'Helvetica Neue\\', sans-serif, sans-serif'; return c.measureText(${JSON.stringify(s)}).width; })()`);
  var sizeOf = (o) => String(o.size).split(/\s+/).map(Number);

  await gotoEditor();
  await ev(`new Promise((ok) => { const r = indexedDB.deleteDatabase('webwallgl-editor'); r.onsuccess = r.onerror = r.onblocked = () => ok(true); })`);
  await gotoEditor();
  check(await ev(`document.querySelector('#ly-add-text').disabled`), "未打开场景时「添加文字层」不可用");
  await newBlank("#000000");
  check(!(await ev(`document.querySelector('#ly-add-text').disabled`)), "新建后「添加文字层」可用");
  await clickSel("#ly-add-text");
  check(await ev(`!document.querySelector('#text-menu').hidden && document.querySelectorAll('#text-menu button[data-preset]').length === 3`), "点开文字菜单：文字 / 时钟 / 日期三项");
  await clickSel("#ly-add-text");
  check(await ev(`document.querySelector('#text-menu').hidden`), "再点收起");

  await addTextPreset("plain");
  var plainName = (await h.treeNames())[0];
  check((await h.treeNames()).length === 1 && (await h.selectedName()) === plainName && /文字|Text/.test(plainName), `添加文字层：树里一层「${plainName}」并选中`);
  check(await ev(`!!document.querySelector('.ed-text') && !document.querySelector('.ed-text [data-text="content"]').readOnly`), "检视器有「文字」分组，内容可编辑");
  check(await ev(`document.querySelector('.ed-text [data-text="font"]').value === 'systemfont_arial' && document.querySelector('.ed-text [data-text="size"]').value === '32'`), "缺省字体 Arial、字号 32");

  await setText("content", "MMM");
  var o = await rawObj();
  var wantW = await arialWidth("MMM", 128);
  check(o.text === "MMM" && Math.abs(sizeOf(o)[0] - wantW) < 0.01 && Math.abs(sizeOf(o)[1] - 153.6) < 0.01, `改内容后盒按页面实测宽度回填（size ${o.size}，Arial 实测 ${wantW.toFixed(3)}）`);
  await setText("size", "60");
  o = await rawObj();
  check(o.pointsize === 60 && Math.abs(sizeOf(o)[1] - 288) < 0.01 && Math.abs(sizeOf(o)[0] - (await arialWidth("MMM", 240))) < 0.01, `改字号 60：盒跟着重量（${o.size}）`);
  await h.setInputs({ 0: 960, 1: 800 });
  await settle();
  var crY = await h.canvasRect();
  var boxW = sizeOf(o)[0] / 2;
  var ink = await inkIn(...worldBox(crY, [960, 800], [boxW, 110]));
  check(ink.frac > 0.12 && ink.color.every((c) => c > 200), `画面真画出白色文字（墨水占比 ${ink.frac.toFixed(3)}，色 ${ink.color}）`);
  check((await inkIn(...worldBox(crY, [960, 540], [boxW, 110]))).frac < 0.01, "挪到 y=800 后原位置没有残影");

  await ev(`(() => { ${REVEAL} const c = reveal(document.querySelector('#ed-inspector fieldset.ed-form input[type=color]')); c.focus(); c.value = '#ff0000'; c.dispatchEvent(new Event('input', { bubbles: true })); c.dispatchEvent(new Event('change', { bubbles: true })); c.blur(); return true; })()`);
  await settle();
  ink = await inkIn(...worldBox(crY, [960, 800], [boxW, 110]));
  check(ink.frac > 0.12 && ink.color[0] > 200 && ink.color[1] < 60 && ink.color[2] < 60, `颜色改红：文字变红（${ink.color}）`);

  await setText("halign", "right");
  o = await rawObj();
  check(o.horizontalalign === "right" && (await ev(`document.querySelector('.ed-text [data-text="halign"]').value`)) === "right", "水平对齐改右：文档与控件一致");
  await setText("halign", "center");

  var fontPath = "/System/Library/Fonts/Supplemental/Arial Black.ttf";
  if (fs.existsSync(fontPath)) {
    const wBefore = sizeOf(await rawObj())[0];
    const r0 = await h.readyCount();
    await ev(`(() => { const s = document.querySelector('.ed-text [data-text="font"]'); s.value = ''; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await setFiles("#in-font", [fontPath]);
    await h.waitRemount(r0);
    o = await rawObj();
    check(o.font === "fonts/arial-black.ttf", `导入字体：字体字段指向工程内 fonts/arial-black.ttf（${o.font}）`);
    check(sizeOf(o)[0] > wBefore * 1.1, `页面装上导入的字体再量盒：Arial Black 更宽（${wBefore.toFixed(1)} → ${sizeOf(o)[0].toFixed(1)}）`);
    check(await ev(`(() => { const s = document.querySelector('.ed-text [data-text="font"]'); return s.value === 'fonts/arial-black.ttf' && [...s.querySelectorAll('optgroup')].length === 2; })()`), "字体下拉：选中导入的字体，分「系统 / 工程」两组");
    check(/fonts\/arial-black\.ttf/.test(await ev(`document.querySelector('#ed-con-body').textContent`)), "控制台记一条导入字体");
  } else {
    console.log("  （本机没有 Arial Black.ttf，跳过导入字体）");
  }

  await addTextPreset("clock");
  var names = await h.treeNames();
  check(names.length === 2 && /时钟|Clock/.test(names[1]) && (await h.selectedName()) === names[1], `添加时钟层：第二层「${names[1]}」并选中`);
  check(await ev(`document.querySelector('.ed-text [data-text="content"]').readOnly && !!document.querySelector('.ed-script[data-target="text"]')`), "时钟内容只读，脚本分组里有 text 脚本");
  await settle();
  var clockInk = await inkIn(...worldBox(crY, [960, 540], [300, 70]));
  check(clockInk.frac > 0.05, `时钟在画面中心画出时间（墨水占比 ${clockInk.frac.toFixed(3)}）`);
  check(await ev(`(() => { const L = document.querySelector('#ed-con-body').textContent; return !/脚本.*错误|script.*error/i.test(L); })()`), "时钟脚本运行无错误");

  var r1 = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(r1);
  check((await h.treeNames()).length === 1, "撤销添加时钟：回到一层");
  r1 = await h.readyCount();
  await key("z", MOD.meta | MOD.shift);
  await h.waitRemount(r1);
  check((await h.treeNames()).length === 2, "重做：时钟回来");

  var savedY = [await saveLoose()];
  var dirY = path.join(lib, savedY[0]);
  var sceneY = JSON.parse(fs.readFileSync(path.join(dirY, "scene.json"), "utf8"));
  var [tPlain, tClock] = sceneY.objects;
  var plainColor = String(tPlain.color).trim().split(/\s+/).map(Number);
  check(sceneY.objects.length === 2 && tPlain.text === "MMM" && tPlain.pointsize === 60 && close(plainColor, [1, 0, 0], 1e-3), `盘上 scene.json：文字层内容 / 字号 / 颜色（${JSON.stringify({ text: tPlain.text, pointsize: tPlain.pointsize, color: tPlain.color })}）`);
  check(typeof tClock.text === "object" && /getHours/.test(tClock.text.script) && tClock.text.scriptproperties?.use24h === true, "盘上时钟层：{ script, scriptproperties, value } 原样");
  if (fs.existsSync(fontPath)) {
    check(fs.existsSync(path.join(dirY, "fonts/arial-black.ttf")) && Buffer.compare(fs.readFileSync(path.join(dirY, "fonts/arial-black.ttf")), fs.readFileSync(fontPath)) === 0, "盘上字体文件逐字节原样");
  }
  var errsY = await h.errorLines();
  check(errsY.length === 0, `文字层编辑全程无错误${errsY.length ? `：${errsY.slice(0, 2).join(" / ")}` : ""}`);

  await reopen(savedY[0]);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 2`, 90000);
  await waitFor(firstFrame, 90000);
  await new Promise((r) => setTimeout(r, 800));
  var crY2 = await h.canvasRect();
  var edPlain = await inkIn(...worldBox(crY2, [960, 800], [boxW * 1.4, 110]));
  check(edPlain.frac > 0.12 && edPlain.color[0] > 200 && edPlain.color[1] < 60, `编辑器重新打开：红字在原位（${edPlain.frac.toFixed(3)} / ${edPlain.color}）`);

  await cdp.send("Page.navigate", {
    url: `${origin}/renderer/index.html?type=scene&src=${savedY[0]}&mediaBase=${origin}/media/dev&fit=cover&renderDpr=1&muted=true&loop=true&scriptTrust=trusted`,
  });
  await waitFor(`window.__wp && window.__sceneLayers && window.__sceneLayers.length === 2`, 90000);
  await new Promise((r) => setTimeout(r, 1500));
  var vpY = await ev(`({ w: innerWidth, h: innerHeight })`);
  var benchY = { x: 0, y: 0, w: vpY.w, h: vpY.h };
  var bPlain = await inkIn(...worldBox(benchY, [960, 800], [boxW * 1.4, 110]));
  var bClock = await inkIn(...worldBox(benchY, [960, 540], [300, 70]));
  check(Math.abs(bPlain.frac - edPlain.frac) < 0.04 && close(bPlain.color, edPlain.color, 25), `★ 测试台文字出帧与编辑器一致（墨水 ${bPlain.frac.toFixed(3)} vs ${edPlain.frac.toFixed(3)}，色 ${bPlain.color} vs ${edPlain.color}）`);
  check(bClock.frac > 0.05, `★ 测试台时钟层画出时间（墨水占比 ${bClock.frac.toFixed(3)}）`);
  await ctx.session.screenshot({ out: path.join(ROOT, "scripts/.tmp-editor-e2e/text-in-bench.jpg") });
  console.log(`  截图：scripts/.tmp-editor-e2e/text-in-bench.jpg`);

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("Y", "Y. 文字层端到端（空白 → 文字 / 时钟层 → 改内容 / 字号 / 颜色 / 导入字体 → 撤销 → 存库 → 测试台出帧一致）", err); }
  section("Z. 粒子层端到端（空白 → 雪 → 调数量 / 颜色 → 撤销 → 火花 → 存库 → 测试台出帧）");
  if (hlState.dead) hlSkip("Z", "Z. 粒子层端到端（空白 → 雪 → 调数量 / 颜色 → 撤销 → 火花 → 存库 → 测试台出帧）"); else try {
  var ptSet = (name, value) =>
    fxAct(`const el = document.querySelector('.ed-particle [data-particle="${name}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  var ptCheck = (name, on) =>
    fxAct(`const el = document.querySelector('.ed-particle [data-particle="${name}"]'); el.checked = ${on}; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  var addParticlePreset = async (preset) => {
    const r0 = await h.readyCount();
    await clickSel("#ly-add-particle");
    await clickSel(`#particle-menu button[data-preset="${preset}"]`);
    await h.waitRemount(r0);
  };
  /** 整个画面的墨水（粒子随机，取全屏统计；halo 边缘很软，门槛放低） */
  var fullInk = async (cr) => {
    await new Promise((r) => setTimeout(r, 900));
    return inkIn(...worldBox(cr, [960, 540], [956, 536]), 60);
  };
  var whitish = (c) => Math.min(...c) > 40 && Math.max(...c) - Math.min(...c) < 25;
  var reddish = (c) => c[0] > 80 && c[0] > 2 * c[1] && c[0] > 2 * c[2];

  await gotoEditor();
  check(await ev(`document.querySelector('#ly-add-particle').disabled`), "未打开场景时「添加粒子层」不可用");
  await newBlank("#000000");
  check(!(await ev(`document.querySelector('#ly-add-particle').disabled`)), "新建后「添加粒子层」可用");
  await clickSel("#ly-add-particle");
  // examples/plugins/particle-fireflies 会多贡献一个预设 ⇒ 断言四个内置预设都在，不锁死总数。
  var presetVals = await ev(`[...document.querySelectorAll('#particle-menu button[data-preset]')].map((b) => b.dataset.preset)`);
  check(
    (await ev(`!document.querySelector('#particle-menu').hidden`)) && BUILTIN_PRESETS.every((p) => presetVals.includes(p)),
    `点开粒子菜单：雪 / 雨 / 火花 / 光点四项（实得 ${presetVals.length} 项：${presetVals.join(",")}）`,
  );
  await clickSel("#ly-add-text");
  check(await ev(`document.querySelector('#particle-menu').hidden && !document.querySelector('#text-menu').hidden`), "点文字按钮：粒子菜单收起、文字菜单打开（同时只开一个）");
  await clickSel("#ly-add-text");

  await addParticlePreset("snow");
  var snowName = (await h.treeNames())[0];
  check((await h.treeNames()).length === 1 && (await h.selectedName()) === snowName && /雪|Snow/.test(snowName), `添加雪：树里一层「${snowName}」并选中`);
  check(await ev(`document.querySelectorAll('.ed-particle input[type=range][data-particle]').length === 6 && !!document.querySelector('.ed-particle [data-particle="color"]')`), "检视器有「粒子」分组：6 个倍率滑条 + 颜色");
  check(await ev(`!document.querySelector('.ed-particle [data-particle="colorOn"]').checked && document.querySelector('.ed-particle [data-particle="color"]').disabled`), "缺省不覆盖颜色（颜色框灰掉）");
  var po = await rawObj();
  check(po.particle === "particles/editor/snow.json" && po.instanceoverride?.count === 1, "文档：particle 指向 particles/editor/snow.json，倍率初始 1");
  var crZ = await h.canvasRect();
  var snowInk = await fullInk(crZ);
  check(snowInk.frac > 0.002 && whitish(snowInk.color), `画面真画出白色雪花（墨水占比 ${snowInk.frac.toFixed(4)}，色 ${snowInk.color}）`);

  await ptSet("count", "0");
  po = await rawObj();
  var noneInk = await fullInk(crZ);
  check(po.instanceoverride.count === 0 && noneInk.frac < snowInk.frac * 0.2, `数量拖到 0：instanceoverride.count = 0，画面几乎没有雪（${noneInk.frac.toFixed(4)}）`);
  var rz = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rz);
  po = await rawObj();
  var backInk = await fullInk(crZ);
  check(po.instanceoverride.count === 1 && backInk.frac > snowInk.frac * 0.5, `撤销：数量回到 1，雪回来（${backInk.frac.toFixed(4)}）`);

  await ptSet("size", "3");
  await ptCheck("colorOn", true);
  await ptSet("color", "#ff0000");
  po = await rawObj();
  check(po.instanceoverride.size === 3 && po.instanceoverride.colorn === "1.000 0.000 0.000", `大小 3 + 颜色覆盖红：instanceoverride ${JSON.stringify(po.instanceoverride)}`);
  check(await ev(`document.querySelector('.ed-particle [data-particle="colorOn"]').checked && document.querySelector('.ed-particle [data-particle="color"]').value === '#ff0000'`), "检视器重绘后控件与文档一致");
  var redInk = await fullInk(crZ);
  check(redInk.frac > snowInk.frac * 1.5 && reddish(redInk.color), `画面：雪花变大变红（墨水 ${redInk.frac.toFixed(4)}，色 ${redInk.color}）`);

  await addParticlePreset("embers");
  var namesZ = await h.treeNames();
  check(namesZ.length === 2 && /火花|Embers/.test(namesZ[1]), `添加火花：第二层「${namesZ[1]}」`);
  var errsZ = await h.errorLines();
  check(errsZ.length === 0, `粒子层编辑全程无错误${errsZ.length ? `：${errsZ.slice(0, 2).join(" / ")}` : ""}`);

  var savedZ = [await saveLoose()];
  var dirZ = path.join(lib, savedZ[0]);
  var sceneZ = JSON.parse(fs.readFileSync(path.join(dirZ, "scene.json"), "utf8"));
  var [zSnow, zEmbers] = sceneZ.objects;
  check(sceneZ.objects.length === 2 && zSnow.instanceoverride?.colorn === "1.000 0.000 0.000" && zSnow.instanceoverride?.size === 3 && zEmbers.particle === "particles/editor/embers.json", "盘上 scene.json：雪的调参与火花层");
  var onDisk = ["particles/editor/snow.json", "materials/editor/particles/snow.json", "particles/editor/embers.json", "materials/editor/particles/embers.json"];
  check(onDisk.every((f) => fs.existsSync(path.join(dirZ, f))), "盘上两层各自的粒子 / 材质文件都在");
  check(JSON.parse(fs.readFileSync(path.join(dirZ, "materials/editor/particles/embers.json"), "utf8")).passes[0].textures[0] === "particle/halo" && !fs.existsSync(path.join(dirZ, "materials/particle")), "材质只引用内置名，没有拷贝贴图文件");

  await cdp.send("Page.navigate", {
    url: `${origin}/renderer/index.html?type=scene&src=${savedZ[0]}&mediaBase=${origin}/media/dev&fit=cover&renderDpr=1&muted=true&loop=true`,
  });
  await waitFor(`window.__wp && window.__sceneLayers && window.__sceneLayers.length === 2`, 90000);
  await new Promise((r) => setTimeout(r, 1500));
  var vpZ = await ev(`({ w: innerWidth, h: innerHeight })`);
  var benchZ = await inkIn(...worldBox({ x: 0, y: 0, w: vpZ.w, h: vpZ.h }, [960, 540], [956, 536]), 60);
  var top = await inkIn(...worldBox({ x: 0, y: 0, w: vpZ.w, h: vpZ.h }, [960, 800], [956, 270]), 60);
  check(benchZ.frac > snowInk.frac && top.color[0] > 80 && top.color[0] > top.color[2] + 30, `★ 测试台出帧：红色大雪花 + 火花（墨水 ${benchZ.frac.toFixed(4)}，上半屏色 ${top.color}）`);
  await ctx.session.screenshot({ out: path.join(ROOT, "scripts/.tmp-editor-e2e/particles-in-bench.jpg") });
  console.log(`  截图：scripts/.tmp-editor-e2e/particles-in-bench.jpg`);

  } catch (err) { await hlAbort("Z", "Z. 粒子层端到端（空白 → 雪 → 调数量 / 颜色 → 撤销 → 火花 → 存库 → 测试台出帧）", err); }
  section("AA. 声音层端到端（空白 → 导入 WAV → 试听 → 音量 / 模式 / 开始静音 → 撤销 → 替换 → 存库 → 测试台装上音频）");
  if (hlState.dead) hlSkip("AA", "AA. 声音层端到端（空白 → 导入 WAV → 试听 → 音量 / 模式 / 开始静音 → 撤销 → 替换 → 存库 → 测试台装上音频）"); else try {
  var wavBytes = (sec, freq, rate = 8000) => {
    const n = Math.round(sec * rate);
    const b = Buffer.alloc(44 + n * 2);
    b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
    b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 8000), 44 + i * 2);
    return b;
  };
  var rainWav = path.join(tmpRoot, "rain.wav");
  var birdWav = path.join(tmpRoot, "bird.wav");
  fs.writeFileSync(rainWav, wavBytes(1.5, 330));
  fs.writeFileSync(birdWav, wavBytes(0.8, 880));
  var sndSet = (name, value) =>
    fxAct(`const el = document.querySelector('.ed-sound [data-sound="${name}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  var sndCheck = (name, on) =>
    fxAct(`const el = document.querySelector('.ed-sound [data-sound="${name}"]'); el.checked = ${on}; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  var playing = () => ev(`document.querySelector('.ed-sound [data-sound="preview"]')?.dataset.playing`);

  await gotoEditor();
  check(await ev(`document.querySelector('#ly-add-sound').disabled`), "未打开场景时「添加声音层」不可用");
  await newBlank("#000000");
  check(!(await ev(`document.querySelector('#ly-add-sound').disabled`)), "新建后「添加声音层」可用");
  var rs = await h.readyCount();
  await clickSel("#ly-add-sound");
  await setFiles("#in-sound", [rainWav]);
  await h.waitRemount(rs);
  check((await h.treeNames()).length === 1 && (await h.selectedName()) === "rain", `导入 rain.wav：树里一层「${await h.selectedName()}」并选中`);
  check(await ev(`!!document.querySelector('.ed-sound') && document.querySelector('.ed-sound [data-sound="playbackmode"]').value === 'loop' && document.querySelector('.ed-sound [data-sound="volume"]').value === '1' && !document.querySelector('.ed-sound [data-sound="startsilent"]').checked && document.querySelector('.ed-snd-file').textContent === 'rain.wav'`), "检视器有「声音」分组：文件名、循环、音量 1、不静音开始");
  check(await ev(`!!document.querySelector('.ed-bindings')`), "声音层也有「属性绑定」分组（音量可绑用户滑条，离线单测覆盖绑定本身）");
  var so = await rawObj();
  check(so.sound?.[0] === "sounds/rain.wav" && so.playbackmode === "loop" && so.volume === 1 && so.startsilent === false, `文档：${JSON.stringify({ sound: so.sound, playbackmode: so.playbackmode, volume: so.volume })}`);

  await clickSel('.ed-sound [data-sound="preview"]');
  await waitFor(`document.querySelector('.ed-sound [data-sound="preview"]').dataset.playing === '1'`, 8000).catch(() => {});
  check((await playing()) === "1", "点「试听」：按钮进入播放态");
  // 停止前装钩子：试听停了必须卸掉元素 src，才放得开系统「正在播放」槽位
  // （暂停 / muted 都不释放，媒体桥会一直读到本页 → 用户播放器的封面全丢）
  await ev(`(() => {
    window.__relPreview = { rm: 0, ld: 0 };
    const origRm = Element.prototype.removeAttribute;
    Element.prototype.removeAttribute = function (n) {
      if (n === "src" && this instanceof HTMLMediaElement) window.__relPreview.rm++;
      return origRm.apply(this, arguments);
    };
    const origLd = HTMLMediaElement.prototype.load;
    HTMLMediaElement.prototype.load = function () {
      window.__relPreview.ld++;
      return origLd.apply(this, arguments);
    };
    return true;
  })()`);
  await clickSel('.ed-sound [data-sound="preview"]');
  check((await playing()) === "0", "再点：停止试听");
  var relPreview = await ev(`(() => { const r = window.__relPreview || {}; return { rm: r.rm, ld: r.ld }; })()`);
  check(
    relPreview.rm >= 1 && relPreview.ld >= 1,
    `★ 停止试听卸掉 src（removeAttribute('src')×${relPreview.rm} / load()×${relPreview.ld}）→ 释放系统「正在播放」槽位，媒体桥才读得到用户播放器`,
  );

  await sndSet("volume", "0.5");
  await sndSet("playbackmode", "single");
  await sndCheck("startsilent", true);
  so = await rawObj();
  check(so.volume === 0.5 && so.playbackmode === "single" && so.startsilent === true, `音量 0.5 / 单次 / 开始静音写进文档：${JSON.stringify({ volume: so.volume, playbackmode: so.playbackmode, startsilent: so.startsilent })}`);
  check(await ev(`document.querySelector('.ed-sound [data-sound="volume"]').value === '0.5' && document.querySelector('.ed-sound [data-sound="playbackmode"]').value === 'single' && document.querySelector('.ed-sound [data-sound="startsilent"]').checked`), "检视器重绘后控件与文档一致");
  rs = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rs);
  so = await rawObj();
  check(so.startsilent === false && so.playbackmode === "single", "撤销：开始静音撤回，模式仍是单次");
  rs = await h.readyCount();
  await key("z", MOD.meta | MOD.shift);
  await h.waitRemount(rs);
  so = await rawObj();
  check(so.startsilent === true, "重做：开始静音回来");
  await sndSet("playbackmode", "loop");

  rs = await h.readyCount();
  await clickSel('.ed-sound [data-sound="replace"]');
  await setFiles("#in-sound", [birdWav]);
  await h.waitRemount(rs);
  so = await rawObj();
  check((await h.treeNames()).length === 1 && so.sound?.[0] === "sounds/bird.wav" && so.volume === 0.5, `替换音频：仍一层，sound → ${so.sound?.[0]}，音量保留`);
  var errsAA = await h.errorLines();
  check(errsAA.length === 0, `声音层编辑全程无错误${errsAA.length ? `：${errsAA.slice(0, 2).join(" / ")}` : ""}`);

  var savedAA = [await saveLoose()];
  var dirAA = path.join(lib, savedAA[0]);
  var sceneAA = JSON.parse(fs.readFileSync(path.join(dirAA, "scene.json"), "utf8"));
  var sAA = sceneAA.objects[0];
  check(sceneAA.objects.length === 1 && sAA.sound?.[0] === "sounds/bird.wav" && sAA.volume === 0.5 && sAA.playbackmode === "loop" && sAA.startsilent === true, "盘上 scene.json：声音层字段齐全");
  var birdOnDisk = path.join(dirAA, "sounds/bird.wav");
  check(fs.existsSync(birdOnDisk) && Buffer.compare(fs.readFileSync(birdOnDisk), fs.readFileSync(birdWav)) === 0, "盘上 sounds/bird.wav 与导入的原文件逐字节相同");
  check(!fs.existsSync(path.join(dirAA, "sounds/rain.wav")), "被替换掉的 rain.wav 不再引用，不写盘");

  await cdp.send("Page.navigate", {
    url: `${origin}/renderer/index.html?type=scene&src=${savedAA[0]}&mediaBase=${origin}/media/dev&fit=cover&renderDpr=1&muted=true&loop=true`,
  });
  await waitFor(`window.__wp && window.__sceneLayers && window.__sceneLayers.some((l) => l.soundCtl)`, 90000);
  var benchAA = await ev(`(() => { const l = window.__sceneLayers.find((x) => x.soundCtl); return { vol: l.soundCtl.getVolume(), playing: l.soundCtl.isPlaying(), mode: l.soundprops?.playbackmode, silent: !!l.soundprops?.startsilent }; })()`);
  check(Math.abs(benchAA.vol - 0.5) < 1e-6 && benchAA.mode === "loop" && benchAA.silent && !benchAA.playing, `★ 测试台装上声音层：音量 ${benchAA.vol}、模式 ${benchAA.mode}、开始静音 → 未自动播放`);
  await click([20, 20]);
  var auAA = await ev(`(async () => {
    const orig = HTMLMediaElement.prototype.play;
    let el = null, res = null;
    HTMLMediaElement.prototype.play = function () { el = this; const p = orig.call(this); p.then(() => (res = 'ok'), (e) => (res = e.name)); return p; };
    window.__sceneLayers.find((x) => x.soundCtl).soundCtl.play();
    for (let i = 0; i < 40 && !res; i++) await new Promise((r) => setTimeout(r, 100));
    HTMLMediaElement.prototype.play = orig;
    return { res, playing: window.__sceneLayers.find((x) => x.soundCtl).soundCtl.isPlaying(), rs: el?.readyState, dur: el?.duration, loop: el?.loop };
  })()`);
  check(auAA.res === "ok" && auAA.playing && auAA.rs >= 2 && Math.abs(auAA.dur - 0.8) < 0.05 && auAA.loop, `★ 脚本侧 play() 后真的在播：解码出 ${auAA.dur?.toFixed(2)}s（bird.wav），循环 ${auAA.loop}，结果 ${auAA.res}`);

  // ★ 音量归零必须卸 src（释放系统「正在播放」槽位），音量回来要装回并续播
  var relBench = await ev(`(async () => {
    const inst = window.__wp;
    const l = window.__sceneLayers.find((x) => x.soundCtl);
    const orig = HTMLMediaElement.prototype.play;
    let el = null;
    HTMLMediaElement.prototype.play = function () { el = this; return orig.apply(this, arguments); };
    l.soundCtl.play();
    for (let i = 0; i < 40 && !el; i++) await new Promise((r) => setTimeout(r, 100));
    HTMLMediaElement.prototype.play = orig;
    if (!el) return { ok: false, why: "no element" };
    const snap = () => ({ src: el.hasAttribute("src"), paused: el.paused, t: +el.currentTime.toFixed(2) });
    inst.setVolume(0.5);
    await new Promise((r) => setTimeout(r, 400));
    const at05 = { ...snap(), playing: l.soundCtl.isPlaying() };
    inst.setVolume(0);
    await new Promise((r) => setTimeout(r, 400));
    const at00 = snap();
    inst.setVolume(0.5);
    for (let i = 0; i < 40 && el.paused; i++) await new Promise((r) => setTimeout(r, 100));
    const back = { ...snap(), playing: l.soundCtl.isPlaying() };
    return { ok: true, at05, at00, back };
  })()`);
  check(
    relBench.ok && relBench.at05.src && relBench.at05.playing && relBench.at00.src === false && relBench.at00.paused && relBench.back.src && relBench.back.playing,
    `★ 音量归零卸 src 释放系统「正在播放」槽位、回来后续播：0.5 → ${JSON.stringify(relBench.at05)} / 0 → ${JSON.stringify(relBench.at00)} / 回 0.5 → ${JSON.stringify(relBench.back)}`,
  );

  } catch (err) { await hlAbort("AA", "AA. 声音层端到端（空白 → 导入 WAV → 试听 → 音量 / 模式 / 开始静音 → 撤销 → 替换 → 存库 → 测试台装上音频）", err); }
  section("AB. 关键帧动画端到端（文字层 → 开位置动画 → 2s 处改 x 自动落关键帧 → 跳关键帧 → 1s 处拖拽 → 撤销 → 删帧 / 模式 / 时长 / 插值 → 存库 → 测试台在动）");
  if (hlState.dead) hlSkip("AB", "AB. 关键帧动画端到端（文字层 → 开位置动画 → 2s 处改 x 自动落关键帧 → 跳关键帧 → 1s 处拖拽 → 撤销 → 删帧 / 模式 / 时长 / 插值 → 存库 → 测试台在动）"); else try {
  var animOn = (f, on) =>
    fxAct(`const el = document.querySelector('.ed-anim [data-anim-on="${f}"]'); el.checked = ${on}; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  var animSet = (attr, f, value) =>
    fxAct(`const el = document.querySelector('.ed-anim [data-anim-${attr}="${f}"]'); ${typeof value === "boolean" ? `el.checked = ${value}` : `el.value = ${JSON.stringify(value)}`}; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  var seekTo = async (t) => {
    await ev(`(() => { const r = document.querySelector('#tl-range'); r.value = '${t}'; r.dispatchEvent(new Event('input', { bubbles: true })); r.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await settle();
  };
  var json = JSON.stringify;
  var keysOf = (o, c = 0) => o.origin.animation[`c${c}`].map((k) => [k.frame, Math.round(k.value * 100) / 100]);

  await gotoEditor();
  await newBlank("#000000");
  await addTextPreset("plain");
  await setText("content", "MMM");
  await setText("size", "60");
  var ao = await rawObj();
  var abW = sizeOf(ao)[0] / 2;
  var origin0 = ao.origin;
  // 开关集合 = editor/keyframes.ts 的 ANIM_FIELDS 按图层种类过滤（A13：文字层拿到 visible 与 maxwidth，
  // 判据与离线段 A13 的 animFieldsForKind("text") 同一口径）
  check(await ev(`(() => { const on = [...document.querySelectorAll('.ed-anim [data-anim-on]')]; return on.length === 9 && on.map((c) => c.dataset.animOn).join() === 'origin,scale,angles,alpha,color,brightness,visible,maxwidth,pointsize' && on.every((c) => !c.checked); })()`), "检视器有「动画」分组：文字层九个开关（位置 / 缩放 / 旋转 / 不透明度 / 颜色 / 亮度 / 可见 / 限宽 / 字号），缺省全关");
  if (await ev(`document.querySelector('#tb-play .ic-play').hasAttribute('hidden')`)) await clickSel("#tb-play");
  await seekTo(0);

  await animOn("origin", true);
  ao = await rawObj();
  check(ao.origin.value === origin0 && json(keysOf(ao)) === json([[0, 960]]) && ao.origin.animation.options.mode === "loop", `开位置动画：第 0 帧关键帧 = 当前值，静态值保留（${json(keysOf(ao))}）`);
  check(await ev(`!!document.querySelector('.ed-anim [data-anim-key="origin"]') && document.querySelectorAll('.ed-anim-keys[data-field="origin"] .ed-anim-key').length === 1`), "出现「◆ 关键帧」按钮与关键帧列表");

  await seekTo(2);
  var ra = await h.readyCount();
  await h.setInputs({ 0: 1260 });
  await h.waitRemount(ra);
  ao = await rawObj();
  check(json(keysOf(ao)) === json([[0, 960], [60, 1260]]) && ao.origin.value === origin0, `★ 2s 处改 x = 1260：自动落第 60 帧关键帧，静态值不动（${json(keysOf(ao))}）`);
  check(Math.abs((await h.numInputs())[0] - 1260) < 0.5 && (await ev(`document.querySelector('#tl-time').textContent`)) === "2.00s", "重挂后仍停在 2s，检视器显示该时刻的值");
  check((await ev(`document.querySelectorAll('#tl-keys .tl-key').length`)) === 2, "时间轴上两枚关键帧标记");
  var crA = await h.canvasRect();
  var inkR = await inkIn(...worldBox(crA, [1260, 540], [abW, 110]));
  var inkL = await inkIn(...worldBox(crA, [830, 540], [110, 110]));
  check(inkR.frac > 0.1 && inkL.frac < 0.02, `画面：2s 时文字在 x=1260（右框墨水 ${inkR.frac.toFixed(3)}，原位左半 ${inkL.frac.toFixed(3)}）`);

  var inspTabs = () => ev(`(() => { const tabs = [...document.querySelectorAll('#ed-inspector .ed-insp-tab')]; return { ids: tabs.map((b) => b.dataset.tab), active: tabs.filter((b) => b.getAttribute('aria-selected') === 'true').map((b) => b.dataset.tab), shown: [...document.querySelectorAll('#ed-inspector .ed-insp-panel')].filter((p) => !p.hidden).map((p) => p.dataset.tab), animIn: document.querySelector('.ed-anim')?.closest('.ed-insp-panel')?.dataset.tab, fxIn: document.querySelector('.ed-fx')?.closest('.ed-insp-panel')?.dataset.tab }; })()`);
  await clickSel('.ed-insp-tab[data-tab="props"]');
  var tb = await inspTabs();
  // examples/plugins/inspector-layer-stats 会贡献一个 "stats" 标签 ⇒ 只锁内置五个都在，额外标签放行。
  check(
    json(tb.active) === json(["props"]) &&
      json(tb.shown) === json(["props"]) &&
      tb.animIn === "anim" &&
      ["props", "anim", "fx", "logic", "info"].every((t) => tb.ids.includes(t)),
    `文字层检视器分标签：属性 / 动画 / 效果 / 逻辑 / 信息，只显示当前页（${json(tb)}）`,
  );
  await clickSel('.ed-anim-keys[data-field="origin"] button[data-frame="0"]');
  await settle();
  tb = await inspTabs();
  check(json(tb.active) === json(["anim"]) && json(tb.shown) === json(["anim"]), `点「动画」页里的关键帧：切到动画页（${json(tb)}）`);
  inkL = await inkIn(...worldBox(crA, [830, 540], [110, 110]));
  check(Math.abs((await h.numInputs())[0] - 960) < 0.5 && inkL.frac > 0.1, `点关键帧「0.00s」：跳回 0s，文字回到 x=960（墨水 ${inkL.frac.toFixed(3)}）`);

  await seekTo(1);
  var mid = await h.numInputs();
  check(Math.abs(mid[0] - 1110) < 1, `★ 往回 / 往前拖时间轴都按绝对时间定位：1s 时 x = ${mid[0]}（平滑插值的段中点 1110）`);
  ra = await h.readyCount();
  var from = worldToPage(crA, [1110, 540]);
  await drag(from, [from[0], from[1] - 60]);
  await h.waitRemount(ra);
  ao = await rawObj();
  var y30 = ao.origin.animation.c1.find((k) => k.frame === 30)?.value;
  check(json(keysOf(ao).map((k) => k[0])) === json([0, 30, 60]) && y30 > 560 && Math.abs(ao.origin.animation.c0[1].value - 1110) < 1, `★ 1s 处拖拽：落第 30 帧关键帧（x ${ao.origin.animation.c0[1].value}，y ${y30}）`);
  ra = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(ra);
  check((await rawObj()).origin.animation.c0.length === 2, "撤销：第 30 帧关键帧撤回");
  ra = await h.readyCount();
  await key("z", MOD.meta | MOD.shift);
  await h.waitRemount(ra);
  check((await rawObj()).origin.animation.c0.length === 3, "重做：回来");
  await fxAct(`document.querySelector('.ed-anim-keys[data-field="origin"] [data-key-del="30"]').click()`);
  check(json(keysOf(await rawObj()).map((k) => k[0])) === json([0, 60]), "× 删掉第 30 帧");

  } catch (err) { await hlAbort("AB", "AB. 关键帧动画端到端（文字层 → 开位置动画 → 2s 处改 x 自动落关键帧 → 跳关键帧 → 1s 处拖拽 → 撤销 → 删帧 / 模式 / 时长 / 插值 → 存库 → 测试台在动）", err); }
  section("AC. 关键帧补完（暂停时改动画字段画面跟手 → 时间轴拖关键帧改时刻 / 冲突拒绝 → 颜色动画）");
  if (hlState.dead) hlSkip("AC", "AC. 关键帧补完（暂停时改动画字段画面跟手 → 时间轴拖关键帧改时刻 / 冲突拒绝 → 颜色动画）"); else try {
  await seekTo(1);
  await ev(`(() => { ${REVEAL} const el = reveal(document.querySelectorAll('#ed-inspector fieldset.ed-form input[type=number]')[0]); el.focus(); el.value = '1500'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await settle();
  inkR = await inkIn(...worldBox(crA, [1500, 540], [abW, 110]));
  inkL = await inkIn(...worldBox(crA, [830, 540], [110, 110]));
  check(inkR.frac > 0.1 && inkL.frac < 0.02, `★ 暂停在 1s 改动画层 x（只 input 未提交）：画面跟手到 1500，不被曲线拉回（新位置墨水 ${inkR.frac.toFixed(3)}，原位 ${inkL.frac.toFixed(3)}）`);
  ra = await h.readyCount();
  await ev(`(() => { const el = document.activeElement; el.dispatchEvent(new Event('change', { bubbles: true })); el.blur(); return true; })()`);
  await h.waitRemount(ra);
  check(json(keysOf(await rawObj())) === json([[0, 960], [30, 1500], [60, 1260]]), "提交后落第 30 帧关键帧 x = 1500");

  var markAt = (t) =>
    ev(`(() => { const box = document.querySelector('#tl-keys').getBoundingClientRect(); const m = [...document.querySelectorAll('#tl-keys .tl-key')].find((e) => Math.abs(Number(e.dataset.t) - ${t}) < 1e-3); if (!m) return null; const r = m.getBoundingClientRect(); return { y: r.top + r.height / 2, x: r.left + r.width / 2, left: box.left, width: box.width, max: Number(document.querySelector('#tl-range').max), drag: m.classList.contains('is-draggable') }; })()`);
  var m1 = await markAt(1);
  check(!!m1 && m1.drag, "时间轴关键帧标记可拖（is-draggable）");
  var xOf = (mk, t) => mk.left + (t / mk.max) * mk.width;
  ra = await h.readyCount();
  await drag([m1.x, m1.y], [xOf(m1, 1.5), m1.y]);
  await h.waitRemount(ra);
  var fr = (await rawObj()).origin.animation.c0.map((k) => k.frame);
  check(fr.length === 3 && fr[0] === 0 && fr[2] === 60 && Math.abs(fr[1] - 45) <= 1 && (await rawObj()).origin.animation.c0[1].value === 1500, `★ 把 1s 的关键帧拖到 1.5s：帧号 ${json(fr)}，值不变`);
  var tMid = fr[1] / 30;
  var m2 = await markAt(tMid);
  var rb = await h.readyCount();
  await drag([m2.x, m2.y], [xOf(m2, 2), m2.y]);
  await settle();
  check((await h.readyCount()) === rb && json((await rawObj()).origin.animation.c0.map((k) => k.frame)) === json(fr) && (await ev(`document.querySelectorAll('#tl-keys .tl-key').length`)) === 3, "拖到已有关键帧的 2s：拒绝（不重挂、帧号不变、标记复原）");
  ra = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(ra);
  check(json((await rawObj()).origin.animation.c0.map((k) => k.frame)) === json([0, 30, 60]), "撤销：关键帧回到 1s");
  await fxAct(`document.querySelector('.ed-anim-keys[data-field="origin"] [data-key-del="30"]').click()`);
  check(json(keysOf(await rawObj()).map((k) => k[0])) === json([0, 60]), "删掉 1s 关键帧，回到两帧");

  await seekTo(0);
  await animOn("color", true);
  await seekTo(2);
  ra = await h.readyCount();
  await ev(`(() => { ${REVEAL} const el = reveal(document.querySelector('#ed-inspector fieldset.ed-form input[type=color]')); el.focus(); el.value = '#ff0000'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); el.blur(); return true; })()`);
  await h.waitRemount(ra);
  ao = await rawObj();
  check(ao.color?.animation?.c0?.length === 2 && ao.color.animation.c1.at(-1).frame === 60 && ao.color.animation.c1.at(-1).value === 0, `颜色开动画、2s 处改红：自动落第 60 帧颜色关键帧（${json(ao.color?.animation?.c1?.map((k) => [k.frame, k.value]))}）`);
  var inkRed = await inkIn(...worldBox(crA, [1260, 540], [abW, 110]));
  await seekTo(0);
  var inkWhite = await inkIn(...worldBox(crA, [960, 540], [abW, 110]));
  check(inkRed.color[0] > 180 && inkRed.color[1] < 80 && inkWhite.color.every((v) => v > 200), `★ 画面：2s 文字红 ${json(inkRed.color)}，0s 白 ${json(inkWhite.color)}（文字层颜色曲线真的写到绘制色）`);
  await seekTo(1);
  var inkPink = await inkIn(...worldBox(crA, [1110, 540], [abW, 110]), 120);
  check(inkPink.color[0] > 180 && inkPink.color[1] > 60 && inkPink.color[1] < 200, `1s 颜色在白与红之间（${json(inkPink.color)}）`);

  await animSet("mode", "origin", "mirror");
  await animSet("length", "origin", "4");
  await animSet("smooth", "origin", false);
  ao = await rawObj();
  check(ao.origin.animation.options.mode === "mirror" && ao.origin.animation.options.length === 120 && ao.origin.animation.c0.every((k) => !k.front.enabled && !k.back.enabled), `模式往返 / 时长 4s（120 帧）/ 线性：${json(ao.origin.animation.options)}`);
  var lenBefore = (await h.readyCount());
  await ev(`(() => { const el = document.querySelector('.ed-anim [data-anim-length="origin"]'); el.value = '1'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await settle();
  check((await h.readyCount()) === lenBefore && (await ev(`document.querySelector('.ed-anim [data-anim-length="origin"]').value`)) === "4" && (await rawObj()).origin.animation.options.length === 120, "时长短于最后关键帧（2s）：拒绝并复原输入框");
  var errsAB = (await h.errorLines()).filter((l) => !/时长不能短于|shorter than the last/.test(l));
  check(errsAB.length === 0, `关键帧编辑全程无错误${errsAB.length ? `：${errsAB.slice(0, 2).join(" / ")}` : ""}`);

  var savedAB = [await saveLoose()];
  var oAB = JSON.parse(fs.readFileSync(path.join(lib, savedAB[0], "scene.json"), "utf8")).objects[0];
  check(json(oAB.origin.animation.options) === json({ fps: 30, length: 120, mode: "mirror", wraploop: false }) && json(keysOf(oAB)) === json([[0, 960], [60, 1260]]), "盘上 scene.json：WE 原生动画格式、关键帧齐全");
  check(oAB.color?.animation?.c0?.length === 2 && typeof oAB.color.value === "string", "盘上 scene.json：颜色动画也按 WE 格式落盘");

  await cdp.send("Page.navigate", {
    url: `${origin}/renderer/index.html?type=scene&src=${savedAB[0]}&mediaBase=${origin}/media/dev&fit=cover&renderDpr=1&muted=true&loop=true`,
  });
  await waitFor(`window.__wp && window.__sceneLayers && window.__sceneLayers.some((l) => l.animationsByField?.origin)`, 90000);
  var xs = [];
  for (let i = 0; i < 4; i++) {
    xs.push(await ev(`window.__sceneLayers.find((l) => l.animationsByField?.origin).localOrigin[0]`));
    await new Promise((r) => setTimeout(r, 400));
  }
  check(new Set(xs.map((x) => Math.round(x))).size >= 3 && xs.every((x) => x >= 959 && x <= 1261), `★ 测试台：文字沿关键帧来回移动（x 采样 ${xs.map((x) => x.toFixed(0)).join(" → ")}）`);

  } catch (err) { await hlAbort("AC", "AC. 关键帧补完（暂停时改动画字段画面跟手 → 时间轴拖关键帧改时刻 / 冲突拒绝 → 颜色动画）", err); }
  section("AD. 图层树拖拽改父级 / 成组 / 锁定写入文档（成组 → 移动组子层跟随 → 拖进组画面不动 → 拖出 → 成环拒绝 → 撤销 → 锁定 → 存库 → 重开）");
  if (hlState.dead) hlSkip("AD", "AD. 图层树拖拽改父级 / 成组 / 锁定写入文档（成组 → 移动组子层跟随 → 拖进组画面不动 → 拖出 → 成环拒绝 → 撤销 → 锁定 → 存库 → 重开）"); else try {
  var rowAt = (id, f = 0.5) =>
    ev(`(() => { const n = document.querySelector('#ed-tree .ed-node[data-id="${id}"]'); if (!n) return null; const r = n.getBoundingClientRect(); return [r.left + 60, r.top + r.height * ${f}]; })()`);
  var depthOf = () => ev(`Object.fromEntries([...document.querySelectorAll('#ed-tree .ed-node')].map((n) => [n.dataset.id, (parseInt(n.style.paddingLeft) - 6) / 14]))`);
  var treeIds = () => ev(`[...document.querySelectorAll('#ed-tree .ed-node')].map((n) => n.dataset.id)`);
  var clickRow = async (id) => {
    await click(await rowAt(id));
    await settle();
  };
  var dragRow = async (id, targetId, f) => {
    const r0 = await h.readyCount();
    await drag(await rowAt(id), await rowAt(targetId, f));
    return r0;
  };
  await gotoEditor();
  await newBlank("#000000");
  await addTextPreset("plain");
  await setText("content", "MMM");
  await setText("size", "60");
  var id1 = String((await rawObj()).id);
  await h.setInputs({ 0: 400 });
  await addTextPreset("plain");
  await setText("content", "WWW");
  await setText("size", "60");
  var id2 = String((await rawObj()).id);
  await h.setInputs({ 0: 1100 });
  await settle();
  var crD = await h.canvasRect();
  var inkX = async (x) => (await inkIn(...worldBox(crD, [x, 540], [50, 30]))).frac;
  check((await inkX(400)) > 0.05 && (await inkX(1100)) > 0.05 && (await ev(`document.querySelectorAll('#ed-tree .ed-node[data-id="${id1}"]').length === 1`)), `两个文字层（#${id1} 在 x=400，#${id2} 在 x=1100），树行带 data-id`);

  var rd = await h.readyCount();
  await clickSel("#ly-group");
  await h.waitRemount(rd);
  var gid = String((await rawObj()).id);
  var dep = await depthOf();
  check(gid !== id1 && gid !== id2 && dep[gid] === 0 && dep[id2] === 1 && json(await treeIds()) === json([id1, gid, id2]), `成组：新组 #${gid} 在原位，#${id2} 进组（树 ${json(await treeIds())}）`);
  check((await inkX(1100)) > 0.05 && (await ev(`document.querySelector('#ed-tree .ed-node[data-id="${gid}"] .ed-kind').dataset.kind`)) === "group", "成组后画面不变；行标「组」");
  await h.setInputs({ 0: 600 });
  await settle();
  check((await inkX(1700)) > 0.05 && (await inkX(1100)) < 0.01, "★ 移动组 x=600：组里的文字跟着到 1700（引擎父子合成生效）");

  rd = await dragRow(id1, gid, 0.5);
  await h.waitRemount(rd);
  dep = await depthOf();
  await clickRow(id1);
  check(dep[id1] === 1 && json(await treeIds()) === json([gid, id2, id1]) && Math.abs((await h.numInputs())[0] + 200) < 0.5, `★ 把 #${id1} 拖进组：成为最后一个子层，局部 x 改写为 -200（= 400 − 组的 600）`);
  var whiteX = async (x) => (await inkIn(...worldBox(crD, [x, 540], [50, 30]), 690)).frac;
  check((await whiteX(400)) > 0.05 && (await whiteX(1000)) < 0.01, "★ 画面上它仍在 x=400（没有被组平移到 1000；只数白字像素，避开选中描边）");

  rd = await dragRow(id1, gid, 0.1);
  await h.waitRemount(rd);
  dep = await depthOf();
  check(dep[id1] === 0 && json(await treeIds()) === json([id1, gid, id2]) && Math.abs((await h.numInputs())[0] - 400) < 0.5 && (await inkX(400)) > 0.05, "拖到组的上沿：回到根层排在组前，局部 x 回到 400，画面不动");

  rd = await dragRow(gid, id2, 0.5);
  await settle();
  check((await h.readyCount()) === rd && json(await treeIds()) === json([id1, gid, id2]) && (await ev(`[...document.querySelectorAll('#ed-con-body > div')].some((d) => /不能把|Cannot put/.test(d.textContent))`)), "把组拖进自己的子层：拒绝（不重挂、树不变、控制台提示）");

  rd = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rd);
  check((await depthOf())[id1] === 1, "撤销：回到组里");
  rd = await h.readyCount();
  await key("z", MOD.meta | MOD.shift);
  await h.waitRemount(rd);
  check((await depthOf())[id1] === 0, "重做：又拖出来");

  await clickRow(id1);
  await click(await h.rowButton((await ev(`document.querySelector('#ed-tree .ed-node[data-id="${id1}"] .ed-node-name').textContent`)), ".ed-lock"));
  await settle();
  check((await rawObj()).locktransforms === true && (await ev(`document.querySelector('#ed-tree .ed-node[data-id="${id1}"]').classList.contains('locked-layer')`)), "锁定：写进文档 locktransforms = true");
  rd = await dragRow(id1, gid, 0.5);
  await settle();
  check((await h.readyCount()) === rd && (await depthOf())[id1] === 0, "锁定的层拖不动");
  var errsAD = await h.errorLines();
  check(errsAD.length === 0, `图层树编辑全程无错误${errsAD.length ? `：${errsAD.slice(0, 2).join(" / ")}` : ""}`);

  var savedAD = [await saveLoose()];
  var objsAD = JSON.parse(fs.readFileSync(path.join(lib, savedAD[0], "scene.json"), "utf8")).objects;
  var by = (id) => objsAD.find((o) => String(o.id) === id);
  check(savedAD.length === 1 && by(id1).locktransforms === true && String(by(id2).parent) === gid && !("parent" in by(id1)) && !by(gid).image && json(objsAD.map((o) => String(o.id))) === json([id1, gid, id2]), `盘上 scene.json：锁定字段、父子关系、组对象、绘制顺序都在（${savedAD[0]}）`);

  await reopen(savedAD[0]);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 3`, 90000);
  await waitFor(`/首帧就绪|First frame ready/.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  await settle();
  var crD2 = await h.canvasRect();
  check((await ev(`document.querySelector('#ed-tree .ed-node[data-id="${id1}"]').classList.contains('locked-layer')`)) && (await depthOf())[id2] === 1 && (await inkIn(...worldBox(crD2, [400, 540], [50, 30]))).frac > 0.05 && (await inkIn(...worldBox(crD2, [1700, 540], [50, 30]))).frac > 0.05, "重新打开：锁定状态、组结构、画面都还在");

  } catch (err) { await hlAbort("AD", "AD. 图层树拖拽改父级 / 成组 / 锁定写入文档（成组 → 移动组子层跟随 → 拖进组画面不动 → 拖出 → 成环拒绝 → 撤销 → 锁定 → 存库 → 重开）", err); }
  section("AE. 视口拖拽吸附（贴画面竖中线 + 粉色参考线 → 松手消失 → ⌘ 关吸附 → 贴另一层中心）");
  if (hlState.dead) hlSkip("AE", "AE. 视口拖拽吸附（贴画面竖中线 + 粉色参考线 → 松手消失 → ⌘ 关吸附 → 贴另一层中心）"); else try {
  var guidePx = () =>
    ev(`(() => { const c = document.querySelector('#ed-overlay'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 40 && d[i] > d[i + 1] + 60 && d[i + 2] > d[i + 1] + 30) n++; return n; })()`);
  var holdDrag = async ([x0, y0], [x1, y1], modifiers = 0) => {
    await mouse("mouseMoved", x0, y0, { modifiers });
    await mouse("mousePressed", x0, y0, { buttons: 1, modifiers });
    for (let i = 1; i <= 10; i++) {
      await mouse("mouseMoved", x0 + ((x1 - x0) * i) / 10, y0 + ((y1 - y0) * i) / 10, { buttons: 1, modifiers });
      await new Promise((r) => setTimeout(r, 16));
    }
    await new Promise((r) => setTimeout(r, 150));
    return async () => {
      await mouse("mouseReleased", x1, y1, { modifiers });
      await settle();
    };
  };
  await gotoEditor();
  await newBlank("#000000");
  await addTextPreset("plain");
  await setText("content", "MMM");
  await setText("size", "60");
  await h.setInputs({ 0: 600, 1: 700 });
  await settle();
  var crE = await h.canvasRect();
  var release = await holdDrag(worldToPage(crE, [600, 700]), worldToPage(crE, [963, 700]));
  var gDuring = await guidePx();
  await release();
  var pos = await h.numInputs();
  check(Math.abs(pos[0] - 960) < 0.05 && Math.abs(pos[1] - 700) < 0.5, `★ 拖到离画面竖中线 3 个单位处松手：吸到 x = ${pos[0]}（y ${pos[1]} 不动）`);
  check(gDuring > 200 && (await guidePx()) === 0, `拖动中画出粉色参考线（${gDuring} 像素），松手后消失`);
  release = await holdDrag(worldToPage(crE, [960, 700]), worldToPage(crE, [970, 700]), MOD.meta);
  var gMeta = await guidePx();
  await release();
  pos = await h.numInputs();
  check(Math.abs(pos[0] - 970) < 1 && gMeta === 0, `按住 ⌘ 拖 10 个单位（无 ⌘ 时会被吸回中线）：不吸附、无参考线（x = ${pos[0].toFixed(2)}）`);
  await addTextPreset("plain");
  await setText("content", "WWW");
  await setText("size", "60");
  await h.setInputs({ 0: 1400, 1: 300 });
  await settle();
  await click(await ev(`(() => { const n = [...document.querySelectorAll('#ed-tree .ed-node')][0]; const r = n.getBoundingClientRect(); return [r.left + 60, r.top + r.height / 2]; })()`));
  await settle();
  release = await holdDrag(worldToPage(crE, [pos[0], 700]), worldToPage(crE, [1403, 700]));
  await release();
  pos = await h.numInputs();
  check(Math.abs(pos[0] - 1400) < 0.05, `★ 拖到另一层中心附近：吸到它的中心线 x = ${pos[0]}`);
  check((await h.errorLines()).length === 0, "吸附拖拽全程无错误");

  } catch (err) { await hlAbort("AE", "AE. 视口拖拽吸附（贴画面竖中线 + 粉色参考线 → 松手消失 → ⌘ 关吸附 → 贴另一层中心）", err); }
  section("AF. 多选（⇧ 点加选 → 左对齐 → 一步撤销 → 水平等距 → 一起拖动 → 多层成组 → 一起删除 → 画面 ⇧ 点）");
  if (hlState.dead) hlSkip("AF", "AF. 多选（⇧ 点加选 → 左对齐 → 一步撤销 → 水平等距 → 一起拖动 → 多层成组 → 一起删除 → 画面 ⇧ 点）"); else try {
  await gotoEditor();
  await newBlank("#000000");
  for (const [x, y] of [[300, 250], [900, 800], [1600, 540]]) {
    await addTextPreset("plain");
    await setText("content", "MMM");
    await setText("size", "12");
    await h.setInputs({ 0: x, 1: y });
  }
  await settle();
  var crF = await h.canvasRect();
  var inkF = async (x, y) => (await inkIn(...worldBox(await h.canvasRect(), [x, y], [40, 25]), 690)).frac;
  var [f1, f2, f3] = await treeIds();
  await clickRow(f1);
  await click(await rowAt(f2), MOD.shift);
  await click(await rowAt(f3), MOD.meta);
  await settle();
  check((await ev(`document.querySelectorAll('#ed-tree .ed-node.selected').length`)) === 3 && /3/.test(await ev(`document.querySelector('.ed-multi .ed-insp-title')?.textContent ?? ''`)) && (await ev(`document.querySelectorAll('.ed-align-bar [data-align]').length`)) === 8, "⇧ / ⌘ 点树行：三层选中，检视器出「已选 3 个图层」与 8 个对齐按钮");
  await clickSel('.ed-align-bar [data-align="left"]');
  await settle();
  check((await inkF(300, 800)) > 0.05 && (await inkF(300, 540)) > 0.05 && (await inkF(900, 800)) < 0.01 && (await inkF(1600, 540)) < 0.01, "★ 左对齐：三层的左缘对齐到最左那层（同宽文字 → 都到 x=300）");
  await key("z", MOD.meta);
  await settle();
  check((await inkF(900, 800)) > 0.05 && (await inkF(1600, 540)) > 0.05 && (await inkF(300, 800)) < 0.01, "撤销一次：三层一起回原位（批量命令）");
  await clickSel('.ed-align-bar [data-align="hdist"]');
  await settle();
  check((await inkF(950, 800)) > 0.05 && (await inkF(800, 800)) < 0.01 && (await inkF(300, 250)) > 0.05 && (await inkF(1600, 540)) > 0.05, "★ 水平等距：首尾不动，中间那层移到 x=950");
  await key("z", MOD.meta);
  await settle();
  var crF2 = await h.canvasRect();
  var fromF = worldToPage(crF2, [300, 250]);
  var kF = crF2.w / 1920;
  await drag(fromF, [fromF[0] + 200 * kF, fromF[1]]);
  await settle();
  check((await inkF(500, 250)) > 0.05 && (await inkF(1100, 800)) > 0.05 && (await inkF(1800, 540)) > 0.05 && (await inkF(750, 800)) < 0.01, "★ 拖主选层右移 200：另外两层跟着移");
  await key("z", MOD.meta);
  await settle();
  check((await inkF(300, 250)) > 0.05 && (await inkF(900, 800)) > 0.05 && (await inkF(1600, 540)) > 0.05 && (await inkF(1800, 540)) < 0.01, "撤销一次：三层一起回去");
  var rf = await h.readyCount();
  await clickSel("#ly-group");
  await h.waitRemount(rf);
  var depF = await depthOf();
  check(json(await treeIds()).length > 0 && (await treeIds()).length === 4 && [f1, f2, f3].every((id) => depF[id] === 1) && (await inkF(900, 800)) > 0.05 && (await inkF(1600, 540)) > 0.05, "多层成组：三层进同一个新组，画面不变");
  rf = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rf);
  await clickRow(f1);
  await click(await rowAt(f3), MOD.shift);
  await settle();
  rf = await h.readyCount();
  await key("Delete");
  await h.waitRemount(rf);
  check(json(await treeIds()) === json([f2]) && (await inkF(900, 800)) > 0.05 && (await inkF(300, 250)) < 0.01, "选两层按 Delete：两层一起删");
  rf = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rf);
  await clickRow(f1);
  await click(worldToPage(await h.canvasRect(), [1600, 540]), MOD.shift);
  await settle();
  check((await ev(`[...document.querySelectorAll('#ed-tree .ed-node.selected')].map((n) => n.dataset.id).sort().join()`)) === [f1, f3].sort().join(), "画面上 ⇧ 点另一层：加入选中");
  check((await h.errorLines()).length === 0, "多选全程无错误");

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("AF", "AF. 多选（⇧ 点加选 → 左对齐 → 一步撤销 → 水平等距 → 一起拖动 → 多层成组 → 一起删除 → 画面 ⇧ 点）", err); }
  section("AG. 效果扩充集出帧（描边 / 外发光 / 色差 / 像素化 / 扫光 / 渐隐遮罩）");
  if (hlState.dead) hlSkip("AG", "AG. 效果扩充集出帧（描边 / 外发光 / 色差 / 像素化 / 扫光 / 渐隐遮罩）"); else try {
  /** 页面矩形内各类像素占比（黑底；选中框画布已隐藏） */
  var fxStats = async ([x0, y0], [x1, y1]) => {
    const clip = { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.max(2, Math.abs(x1 - x0)), height: Math.max(2, Math.abs(y1 - y0)), scale: 1 };
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip });
    return ev(`(async () => {
      const bmp = await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob());
      const c = new OffscreenCanvas(bmp.width, bmp.height); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
    const d = g.getImageData(0, 0, bmp.width, bmp.height).data; const n = d.length / 4; let white = 0, red = 0, blue = 0, lit = 0, edges = 0, cool = 0, warm = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], gg = d[i + 1], b = d[i + 2];
      if (r + gg + b > 690) white++;
      if (r > 120 && gg < 90 && b < 90) red++;
      if (b > 120 && r < 90 && gg < 90) blue++;
      if (r + gg + b > 90) lit++;
      if (b > 110 && b > r + 30 && b >= gg) cool++;
      if (r > 110 && r > b + 30 && r > gg) warm++;
      if (i % (bmp.width * 4) !== 0 && Math.abs(r + gg + b - d[i - 4] - d[i - 3] - d[i - 2]) > 300) edges++;
    }
    return { white: white / n, red: red / n, blue: blue / n, lit: lit / n, edges, cool: cool / n, warm: warm / n };
    })()`);
  };
  await gotoEditor();
  await newBlank("#000000");
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  await addTextPreset("plain");
  await setText("content", "MMM");
  await setText("size", "24");
  await h.setInputs({ 0: 960, 1: 540 });
  await settle();
  var gBox = () => h.canvasRect().then((cr) => worldBox(cr, [960, 540], [450, 200]));
  var base = await fxStats(...(await gBox()));
  check(base.white > 0.01 && base.red === 0 && base.blue === 0, `基线：白字黑底，无红无蓝（白 ${base.white.toFixed(3)}）`);

  await fxAdd("outline");
  await fxSet(0, "color", "#ff0000");
  await fxSet(0, "width", "4");
  await settle();
  var ol = await fxStats(...(await gBox()));
  check(ol.red > 0.005 && ol.white > base.white * 0.6, `★ 描边：字形外出现红边、白字仍在（红 ${ol.red.toFixed(3)} / 白 ${ol.white.toFixed(3)}）`);
  await fxSet(0, "width", "0");
  await settle();
  var ol0 = await fxStats(...(await gBox()));
  check(ol0.red < ol.red * 0.2, `描边宽 0：红边消失（红 ${ol0.red.toFixed(3)}）`);
  await fxBtn(0, "ed-fx-del");

  await fxAdd("glow");
  await fxSet(0, "color", "#ff0000");
  await fxSet(0, "radius", "5");
  await fxSet(0, "strength", "3");
  await settle();
  var gw = await fxStats(...(await gBox()));
  check(gw.red > 0.005 && gw.white > base.white * 0.6, `★ 外发光：字周围红色光晕、白字不被盖住（红 ${gw.red.toFixed(3)}）`);
  await fxSet(0, "strength", "0");
  await settle();
  check((await fxStats(...(await gBox()))).red < gw.red * 0.2, "外发光强度 0：光晕消失");
  await fxBtn(0, "ed-fx-del");

  await fxAdd("chroma");
  await fxSet(0, "amount", "0.02");
  await settle();
  var ch = await fxStats(...(await gBox()));
  check(ch.red > 0.002 && ch.blue > 0.002, `★ 色差：一侧红边一侧蓝边（红 ${ch.red.toFixed(3)} / 蓝 ${ch.blue.toFixed(3)}）`);
  await fxSet(0, "amount", "0");
  await settle();
  var ch0 = await fxStats(...(await gBox()));
  check(ch0.red < 0.0005 && ch0.blue < 0.0005, "色差 0：红蓝边消失");
  await fxBtn(0, "ed-fx-del");
  await settle();
  check(Math.abs((await fxStats(...(await gBox()))).white - base.white) < base.white * 0.1, "删掉效果：回到基线");

  // 磁流体：效果作用域是图层 quad（文字层 ≈ 文字外框），24px 小字会把流体缩成
  // 一小团、边缘光被 AA 稀释 —— 先放大字号给流体足够的屏上面积再判。
  await setText("size", "400");
  await settle();
  var fxMid = () => h.canvasRect().then((cr) => worldBox(cr, [960, 540], [560, 330]));
  var flBase = await fxStats(...(await fxMid()));
  await fxAdd("cuiliuti");
  await settle();
  // 编辑器页默认暂停：g_Time 不走流体就不动（shine 块同一前置），先起播再判动画。
  if (!(await ev(`document.querySelector('#tb-play .ic-play').hasAttribute('hidden')`))) await clickSel("#tb-play");
  var fl = await fxStats(...(await fxMid()));
  check(fl.cool > 0.0004 && fl.warm > 0.0004, `★ 磁流体：左蓝右橙边缘光出现（冷 ${fl.cool.toFixed(4)} / 暖 ${fl.warm.toFixed(4)}）`);
  check(fl.white < flBase.white * 0.9, `磁流体黑色本体盖住白字（白 ${fl.white.toFixed(3)} < ${flBase.white.toFixed(3)}）`);
  var flA = await fxStats(...(await fxMid()));
  await new Promise((r) => setTimeout(r, 800));
  var flB = await fxStats(...(await fxMid()));
  check(flA.edges !== flB.edges || Math.abs(flA.lit - flB.lit) > 0.0004, `磁流体在动（edges ${flA.edges}→${flB.edges} / lit ${flA.lit.toFixed(4)}→${flB.lit.toFixed(4)}）`);
  await fxBtn(0, "ed-fx-del");
  await settle();
  var flEnd = await fxStats(...(await fxMid()));
  check(Math.abs(flEnd.white - flBase.white) < flBase.white * 0.15, "删掉磁流体：回到大字基线");

  await gotoEditor();
  await newBlank("#000000");
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  await addImage(stripePath);
  await settle();
  var crS = await h.canvasRect();
  var sRed = worldToPage(crS, [1110, 590]);
  var sBlue = worldToPage(crS, [1110, 490]);
  var nearTop = worldToPage(crS, [1110, 560]);
  var nearBot = worldToPage(crS, [1110, 520]);
  var sideL = worldToPage(crS, [790, 590]);
  var sideR = worldToPage(crS, [1130, 590]);
  check(isRed(await pixelAt(nearTop)) && isBlue(await pixelAt(nearBot)), "条纹图基线：分界线两侧 20 单位一红一蓝");

  await fxAdd("pixelate");
  await fxSet(0, "size", "64");
  await settle();
  var pT = await pixelAt(nearTop);
  var pB = await pixelAt(nearBot);
  check(close(pT, pB, 10) && (isRed(pT) || isBlue(pT)), `★ 像素化 64：分界线所在的 64px 格整体同色（上 ${pT} / 下 ${pB}）`);
  check(isRed(await pixelAt(sRed)) && isBlue(await pixelAt(sBlue)), "远离分界的格子颜色不变");
  await fxSet(0, "size", "1");
  await settle();
  check(isRed(await pixelAt(nearTop)) && isBlue(await pixelAt(nearBot)), "像素块 1：等同原图");
  await fxBtn(0, "ed-fx-del");

  await fxAdd("fade");
  await fxSet(0, "start", "0");
  await fxSet(0, "end", "1");
  await settle();
  var fdL = await pixelAt(sideL);
  var fdR = await pixelAt(sideR);
  check(fdL[0] < 40 && isRed(fdR), `★ 渐隐遮罩 0→1：左缘透明（露黑底 ${fdL}）、右缘不透明（${fdR}）`);
  await fxSet(0, "start", "1");
  await fxSet(0, "end", "0");
  await settle();
  var fdL2 = await pixelAt(sideL);
  var fdR2 = await pixelAt(sideR);
  check(isRed(fdL2) && fdR2[0] < 40, `起点 > 终点：方向反过来（左 ${fdL2} / 右 ${fdR2}）`);
  await fxBtn(0, "ed-fx-del");

  await fxAdd("shine");
  await fxSet(0, "color", "#00ff00");
  await fxSet(0, "speed", "1");
  await fxSet(0, "width", "0.3");
  await fxSet(0, "strength", "2");
  if (!(await ev(`document.querySelector('#tb-play .ic-play').hasAttribute('hidden')`))) await clickSel("#tb-play");
  var greens = [];
  for (let i = 0; i < 12; i++) {
    greens.push((await pixelAt(worldToPage(await h.canvasRect(), [960, 590])))[1]);
    await new Promise((r) => setTimeout(r, 110));
  }
  check(Math.max(...greens) > 150 && Math.min(...greens) < 60, `★ 扫光：同一点绿色随时间扫过又离开（G 序列 ${greens.join(",")}）`);
  await fxSet(0, "speed", "0");
  await fxSet(0, "strength", "0");
  await settle();
  check(isRed(await pixelAt(sRed)), "扫光强度 0：原图");
  await ev(`document.querySelector('#ed-overlay').style.visibility = ''`);
  check((await h.errorLines()).length === 0, "效果扩充集全程无错误");

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("AG", "AG. 效果扩充集出帧（描边 / 外发光 / 色差 / 像素化 / 扫光 / 渐隐遮罩）", err); }
  section("AH. 时间轴按层动画条 / 关键帧复制粘贴（A 层 2s 关键帧 → 复制 → B 层 1s 粘贴 → 画面 → 撤销 → 点动画条选层）");
  if (hlState.dead) hlSkip("AH", "AH. 时间轴按层动画条 / 关键帧复制粘贴（A 层 2s 关键帧 → 复制 → B 层 1s 粘贴 → 画面 → 撤销 → 点动画条选层）"); else try {
  await gotoEditor();
  await newBlank("#000000");
  for (const [x, y] of [[400, 300], [400, 800]]) {
    await addTextPreset("plain");
    await setText("content", "MMM");
    await setText("size", "12");
    await h.setInputs({ 0: x, 1: y });
  }
  await settle();
  var [hA, hB] = await treeIds();
  var lanes = () => ev(`document.querySelector('#tl-lanes').hidden ? null : [...document.querySelectorAll('#tl-lanes .tl-lane')].map((r) => ({ id: r.dataset.id, keys: [...r.querySelectorAll('.tl-lane-key')].map((k) => Number(k.dataset.t)), repeat: !!r.querySelector('.tl-lane-bar.is-repeat'), sel: r.classList.contains('selected') }))`);
  check((await lanes()) === null, "没有动画层：动画条区隐藏");
  await clickRow(hA);
  if (await ev(`document.querySelector('#tb-play .ic-play').hasAttribute('hidden')`)) await clickSel("#tb-play");
  await seekTo(0);
  await animOn("origin", true);
  var ln = await lanes();
  check(ln?.length === 1 && ln[0].id === hA && json(ln[0].keys) === json([0]) && ln[0].repeat && ln[0].sel, `A 开位置动画：出一行动画条（选中高亮、0s 一枚关键帧、loop 后续周期虚条）${json(ln)}`);
  var barPct = await ev(`(() => { const b = document.querySelector('#tl-lanes .tl-lane-bar:not(.is-repeat)'); return b.getBoundingClientRect().width / b.parentElement.getBoundingClientRect().width; })()`);
  check(Math.abs(barPct - 3 / 30) < 0.01, `实条长度 = 动画时长 3s / 时间轴 30s（${barPct.toFixed(3)}）`);
  await seekTo(2);
  var rh = await h.readyCount();
  await h.setInputs({ 0: 1400 });
  await h.waitRemount(rh);
  ln = await lanes();
  check(json(ln?.[0].keys) === json([0, 2]), `2s 落关键帧后动画条上两枚（${json(ln?.[0].keys)}）`);
  var align = await ev(`(() => { const a = [...document.querySelectorAll('#tl-lanes .tl-lane-key')].find((k) => k.dataset.t === '2').getBoundingClientRect(); const b = [...document.querySelectorAll('#tl-keys .tl-key')].find((k) => k.dataset.t === '2').getBoundingClientRect(); return Math.abs((a.left + a.width / 2) - (b.left + b.width / 2)); })()`);
  check(align < 2, `动画条与上方滑轨同一时间刻度：2s 关键帧横向对齐（差 ${align.toFixed(2)}px）`);

  await seekTo(1);
  check(await ev(`document.querySelector('.ed-anim [data-anim-copy]').disabled && document.querySelector('.ed-anim [data-anim-paste]').disabled`), "1s 没有关键帧：「复制此刻关键帧」不可用；剪贴板空：「粘贴」不可用");
  await seekTo(2);
  await clickSel(".ed-anim [data-anim-copy]");
  await settle();
  check(await ev(`!document.querySelector('.ed-anim [data-anim-paste]').disabled`), "2s 复制后「粘贴到此刻」可用");
  await clickRow(hB);
  await seekTo(1);
  check(await ev(`!document.querySelector('.ed-anim [data-anim-paste]').disabled && !document.querySelector('.ed-anim [data-anim-on="origin"]').checked`), "切到没有动画的 B 层：粘贴仍可用（剪贴板跨层）");
  rh = await h.readyCount();
  await clickSel(".ed-anim [data-anim-paste]");
  await h.waitRemount(rh);
  var bo = await rawObj();
  check(json(keysOf(bo)) === json([[0, 400], [30, 1400]]) && json(keysOf(bo, 1)) === json([[0, 800], [30, 300]]), `★ B 层 1s 粘贴：自动开位置动画，第 0 帧 = 原位置，第 30 帧 = A 在 2s 的值（x ${json(keysOf(bo))} / y ${json(keysOf(bo, 1))}）`);
  ln = await lanes();
  check(ln?.length === 2 && json(ln.map((r) => r.id)) === json([hA, hB]) && json(ln[1].keys) === json([0, 1]) && ln[1].sel && !ln[0].sel, "动画条两行（按图层树顺序），B 行选中、关键帧 0s / 1s");
  var inkH = async (x, y) => (await inkIn(...worldBox(await h.canvasRect(), [x, y], [40, 25]), 690)).frac;
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  check((await inkH(1400, 300)) > 0.05 && (await inkH(400, 800)) < 0.01, "★ 画面：1s 时 B 层到了 (1400, 300)，原位置空了");
  await ev(`document.querySelector('#ed-overlay').style.visibility = ''`);
  rh = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rh);
  check(!(await rawObj()).origin?.animation && (await lanes())?.length === 1, "撤销粘贴：B 层动画整个撤回，动画条回到一行");
  await clickSel(`#tl-lanes .tl-lane[data-id="${hA}"]`);
  await settle();
  check((await h.selectedName()) !== null && (await ev(`document.querySelector('#ed-tree .ed-node.selected')?.dataset.id`)) === hA && (await lanes())[0].sel, "点动画条那一行：选中对应图层");
  check((await h.errorLines()).length === 0, "动画条 / 复制粘贴全程无错误");

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("AH", "AH. 时间轴按层动画条 / 关键帧复制粘贴（A 层 2s 关键帧 → 复制 → B 层 1s 粘贴 → 画面 → 撤销 → 点动画条选层）", err); }
  section("AL. M7 交互补齐（框选 → 批改 → 撤销 → 取消成组 → 树搜索 / 隔离 → 图层剪贴板跨文档）");
  if (hlState.dead) hlSkip("AL", "AL. M7 交互补齐（框选 → 批改 → 撤销 → 取消成组 → 树搜索 / 隔离 → 图层剪贴板跨文档）"); else try {
  await gotoEditor();
  await newBlank("#000000");
  for (const [x, y] of [[220, 200], [650, 200], [1600, 800]]) {
    await addTextPreset("plain");
    await setText("content", "MMM");
    await setText("size", "12");
    await h.setInputs({ 0: x, 1: y });
  }
  await settle();
  var [q1, q2, q3] = await treeIds();
  var crAj = await h.canvasRect();
  var inkAj = async (x, y) => (await inkIn(...worldBox(await h.canvasRect(), [x, y], [40, 25]), 690)).frac;
  // 空画布起拖：从 (1200, 800) 拉到 (300, 100)，矩形罩住左上两层、放过右下那层。
  // 叠加层先隐藏：虚线矩形与选中框会压在命中测试区上，量的是框选结果不是像素
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  await drag(worldToPage(crAj, [1200, 800]), worldToPage(crAj, [300, 100]), 0, 12);
  await settle();
  await ev(`document.querySelector('#ed-overlay').style.visibility = ''`);
  check(
    json(await ev(`[...document.querySelectorAll('#ed-tree .ed-node.selected')].map((n) => n.dataset.id).sort()`)) === json([q1, q2].sort()),
    "★ 拖空白处框选：相交的两层进选区，矩形外的第三层不动",
  );
  await clickSel('.ed-align-bar [data-align="left"]');
  await settle();
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  check((await inkAj(220, 200)) > 0.05 && (await inkAj(220, 200)) > 0.05 && (await inkAj(650, 200)) < 0.01 && (await inkAj(1600, 800)) > 0.05, "★ 框选后批改：左对齐把第二层移到第一层的左缘，矩形外的层不受影响");
  await ev(`document.querySelector('#ed-overlay').style.visibility = ''`);
  await key("z", MOD.meta);
  await settle();
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  check((await inkAj(650, 200)) > 0.05 && (await inkAj(220, 200)) > 0.05 && (await inkAj(1600, 800)) > 0.05, "撤销一次：批改整体回退（框选走的是同一条批量命令）");
  await ev(`document.querySelector('#ed-overlay').style.visibility = ''`);
  var rm = await h.readyCount();
  await clickSel("#ly-group");
  await h.waitRemount(rm);
  check((await treeIds()).length === 4 && (await depthOf())[q1] === 1 && (await depthOf())[q2] === 1, "框选出的两层成组");
  // 取消成组要求选中「带子层的组」：先把按钮的可用口径钉成判据（选中叶子层时必须禁用），
  // 再选中组本身（树里 depth 0 且不是第三层的那一行）才点。原先直接点 q1 会让按钮停在
  // 禁用态、点击什么也不做，随后 waitRemount 干等 60s —— 那是本段自己的用例写错，不是产品缺陷。
  await clickRow(q1);
  check(
    (await ev(`document.querySelector('#ly-ungroup').disabled`)) === true,
    "选中没有子层的叶子层时「取消成组」禁用（不会静默什么都不做）",
  );
  var grpAj = Object.entries(await depthOf()).find(([id, d]) => d === 0 && id !== q3)?.[0];
  check(typeof grpAj === "string" && (await treeIds()).length === 4, "成组后树里能认出唯一的新组（depth 0 且非第三层）");
  await clickRow(grpAj);
  check(
    (await ev(`document.querySelector('#ly-ungroup').disabled`)) === false,
    "选中带子层的组时「取消成组」可用",
  );
  rm = await h.readyCount();
  await clickSel("#ly-ungroup");
  await h.waitRemount(rm);
  check((await treeIds()).length === 3 && (await treeIds())[0] === q1 && (await treeIds())[1] === q2, "★ 取消成组：组消失，两个子层按原顺序顶回顶层");
  check((await inkAj(220, 200)) > 0.05 && (await inkAj(650, 200)) > 0.05, "取消成组后画面不变（子层补偿了组的变换）");

  // 树搜索 / 隔离 / 折叠全部
  await ev(
    `(() => { const el = document.querySelector('#ed-filter'); el.value = '${q2}'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`,
  );
  await settle();
  check(json(await treeIds()) === json([q2]) && (await ev(`document.querySelectorAll('#ed-tree .ed-node.match').length`)) === 1, "★ 树搜索：按 id 过滤只剩命中行，命中行带 .match 高亮");
  await clickSel("#ed-filter-clear");
  await settle();
  check((await treeIds()).length === 3 && (await ev(`document.querySelector('#ed-filter').value`)) === "", "清空搜索：过滤撤销，三行都在");
  await clickRow(q3);
  // ★ 真机可达性：左栏默认 280px，面板头（两个标签页 + 三个树工具）曾装不下，
  // 工具被推到自己栏的框外、被中栏面板盖住 —— 真机点下去命中的是中栏的标签页。
  var hittable = async (sel) =>
    ev(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); const r = b.getBoundingClientRect(); const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!t && (t === b || b.contains(t)); })()`);
  var toolsHit = [];
  for (const sel of ["#tree-collapse", "#tree-expand", "#tree-isolate"]) toolsHit.push(await hittable(sel));
  check(toolsHit.every(Boolean), `★ 面板头的树工具真的能点到（命中测试落在按钮自己身上：折叠 / 展开 / 隔离 = ${json(toolsHit)}）`);
  await clickSel("#tree-isolate");
  await settle();
  check(json(await treeIds()) === json([q3]) && (await ev(`document.querySelector('#tree-isolate').classList.contains('is-on')`)), "★ 隔离：只留选中层这一支，按钮进入开启态");
  await clickSel("#tree-isolate");
  await settle();
  check((await treeIds()).length === 3 && !(await ev(`document.querySelector('#tree-isolate').classList.contains('is-on')`)), "再点隔离：恢复整棵树");
  await clickSel("#tree-collapse");
  await settle();
  // 每行都有一个 .ed-twisty 占位符（没有子层时是空 span），所以口径是「没有一行带展开箭头」
  check(
    (await treeIds()).length === 3 &&
      (await ev(`[...document.querySelectorAll('#ed-tree .ed-twisty')].filter((t) => (t.textContent || '').trim() !== '').length`)) === 0,
    "折叠全部：没有可折叠的组时树仍是平的（每行只有占位符，没有展开箭头）",
  );
  await clickSel("#tree-expand");
  await settle();
  check((await treeIds()).length === 3, "展开全部：三行恢复");

  // 锁定入撤销栈：锁定后拖不动，撤销后又能拖
  var lockBtn = (id) => `#ed-tree .ed-node[data-id="${id}"] .ed-lock`;
  await clickRow(q1);
  var crL = await h.canvasRect();
  await clickSel(lockBtn(q1));
  await settle();
  check(await ev(`document.querySelector('#ed-tree .ed-node[data-id="${q1}"]').classList.contains('locked-layer')`), "锁定按钮：行进入 locked-layer 态");
  await drag(worldToPage(crL, [220, 200]), worldToPage(crL, [520, 200]));
  await settle();
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  check((await inkAj(220, 200)) > 0.05 && (await inkAj(520, 200)) < 0.01, "锁定层拖不动（写入文档的 locktransforms）");
  await ev(`document.querySelector('#ed-overlay').style.visibility = ''`);
  await key("z", MOD.meta);
  await settle();
  check(await ev(`!document.querySelector('#ed-tree .ed-node[data-id="${q1}"]').classList.contains('locked-layer')`), "★ 撤销一次：锁定被撤掉（锁定切换进了撤销栈）");
  await drag(worldToPage(crL, [220, 200]), worldToPage(crL, [520, 200]));
  await settle();
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  check((await inkAj(520, 200)) > 0.05 && (await inkAj(220, 200)) < 0.01, "解锁后又能拖（撤销真的恢复了可拖状态）");
  await ev(`document.querySelector('#ed-overlay').style.visibility = ''`);
  await key("z", MOD.meta);
  await settle();

  // 图层剪贴板：⌘C / ⌘V 复制黏贴，⌘X 剪切；跨文档粘贴
  var originOf = async () => {
    const v = await h.numInputs();
    return `${v[0]}, ${v[1]}`;
  };
  await clickRow(q1);
  var baseOrigin = await originOf();
  var rowsBeforeAj = (await treeIds()).length;
  await key("c", MOD.meta);
  await settle();
  await key("v", MOD.meta);
  await settle();
  var rowsAfterAj = (await treeIds()).length;
  var pastedOrigin = await originOf();
  // 两个条件分开写进文案：合在一条 `&&` 里时失败信息分不清是哪半挂了
  check(
    rowsAfterAj === rowsBeforeAj + 1 && pastedOrigin !== baseOrigin,
    `⌘C + ⌘V：树里多一层并选中它，落点带粘贴偏移（行 ${rowsBeforeAj} → ${rowsAfterAj}，原点 ${json(baseOrigin)} → ${json(pastedOrigin)}）`,
  );
  rm = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rm);
  check((await treeIds()).length === rowsBeforeAj, "撤销粘贴：新层撤回（粘贴走 structEdit，一步撤销）");
  await key("x", MOD.meta);
  await settle();
  check((await treeIds()).length === rowsBeforeAj - 1, "⌘X 剪切：原层被删（剪切 = 复制 + 删除，删除自己进撤销栈）");
  rm = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rm);
  check((await treeIds()).length === rowsBeforeAj, "撤销剪切：原层回来");
  // 跨文档：先在本文档复制，换一个空文档再粘。内存剪贴板的载荷 id 与目标文档必然同名，
  // 粘贴必须重新编号——粘贴两次得到两行就是「没有覆盖已有层」的行为证据
  await clickRow(q2);
  await key("c", MOD.meta);
  await settle();
  await gotoEditor();
  await newBlank("#000000");
  await settle();
  await key("v", MOD.meta);
  await settle();
  var rows1Aj = (await treeIds()).length;
  var crossOrigin = await originOf();
  await key("v", MOD.meta);
  await settle();
  var rows2Aj = (await treeIds()).length;
  check(rows1Aj === 1 && rows2Aj === 2 && rows2Aj === rows1Aj + 1, `★ 跨文档粘贴：空文档里贴出 1 层，再粘一次变 2 层（id 重新分配、不覆盖，第二层落点 ${json(crossOrigin)} 偏移）`);
  rm = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rm);
  check((await treeIds()).length === 1, "撤销一次：回到只贴了一层的状态");
  rm = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(rm);
  check((await treeIds()).length === 0, "再撤销：空文档回到空");
  check((await h.errorLines()).length === 0, "M7 交互补齐全程无错误");

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("AL", "AL. M7 交互补齐（框选 → 批改 → 撤销 → 取消成组 → 树搜索 / 隔离 → 图层剪贴板跨文档）", err); }
  section("AI. WebGL 上下文丢失自愈（丢上下文 → 按当前文档重挂、编辑不丢 → 一分钟内第 4 次停手 → 手动重新加载）");
  if (hlState.dead) hlSkip("AI", "AI. WebGL 上下文丢失自愈（丢上下文 → 按当前文档重挂、编辑不丢 → 一分钟内第 4 次停手 → 手动重新加载）"); else try {
  await gotoEditor();
  await newBlank("#000000");
  await addTextPreset("plain");
  await setText("content", "MMM");
  await setText("size", "12");
  await h.setInputs({ 0: 600, 1: 540 });
  await settle();
  var inkC = async () => (await inkIn(...worldBox(await h.canvasRect(), [600, 540], [40, 25]), 690)).frac;
  var conHas = (re) => ev(`[...document.querySelectorAll('#ed-con-body > div')].filter((d) => ${re}.test(d.textContent)).length`);
  var loseCtx = () =>
    ev(`(() => { const c = document.querySelector('#ed-stage canvas[data-webwallgl]'); c.dataset.probe = 'old'; const gl = c.getContext('webgl2'); const x = gl && gl.getExtension('WEBGL_lose_context'); if (!x) return false; x.loseContext(); return true; })()`);
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  var ink0 = await inkC();
  var names0 = await h.treeNames();
  check(ink0 > 0.05, `基线：文字在 (600, 540)（墨水 ${ink0.toFixed(3)}）`);
  var rCtx = await h.readyCount();
  check(await loseCtx(), "WEBGL_lose_context 可用，主动丢上下文");
  await h.waitRemount(rCtx);
  await settle();
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  check((await conHas(/上下文丢失，正在按当前文档重建|lost its WebGL context/)) === 1, "控制台记一条「上下文丢失，正在重建」");
  check(await ev(`(() => { const cs = document.querySelectorAll('#ed-stage canvas[data-webwallgl]'); return cs.length === 1 && cs[0].dataset.probe !== 'old'; })()`), "换了一块新画布（旧的死画布已移除）");
  var ink1 = await inkC();
  check(ink1 > 0.05 && json(await h.treeNames()) === json(names0), `★ 重挂后画面恢复（墨水 ${ink1.toFixed(3)}），图层还在`);
  check(Math.abs((await h.numInputs())[0] - 600) < 0.5, "检视器里的编辑值仍在（x = 600）");
  for (let i = 0; i < 2; i++) {
    rCtx = await h.readyCount();
    await loseCtx();
    await h.waitRemount(rCtx);
  }
  check((await conHas(/上下文丢失，正在按当前文档重建|lost its WebGL context/)) === 3, "再丢两次：又自动重建两次（一分钟内共 3 次）");
  rCtx = await h.readyCount();
  await loseCtx();
  await new Promise((r) => setTimeout(r, 1500));
  check((await h.readyCount()) === rCtx && (await conHas(/停止自动重建|auto-rebuild stopped/)) === 1, "★ 一分钟内第 4 次：停止自动重建（不再重挂、记一条错误）");
  rCtx = await h.readyCount();
  await clickSel("#tb-reload");
  await h.waitRemount(rCtx);
  await settle();
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  check((await inkC()) > 0.05, "手动「重新加载」：画面回来");
  await ev(`document.querySelector('#ed-overlay').style.visibility = ''`);

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("AI", "AI. WebGL 上下文丢失自愈（丢上下文 → 按当前文档重挂、编辑不丢 → 一分钟内第 4 次停手 → 手动重新加载）", err); }
  section("AJ. 视频（页面现录测试视频 → 以视频为背景 → 存盘 → 测试台 → 视频壁纸工程裁剪 / 撤销 / 存盘 / 转场景 → 场景录制为视频）");
  if (hlState.dead) hlSkip("AJ", "AJ. 视频（页面现录测试视频 → 以视频为背景 → 存盘 → 测试台 → 视频壁纸工程裁剪 / 撤销 / 存盘 / 转场景 → 场景录制为视频）"); else try {
  await runVideoSection();
  async function runVideoSection() {
  await gotoEditor();
  // 用编辑器自己的 recordVideo 现录 2 秒 320×180：上红下蓝，白块从左往右走
  const gen = await ev(`(async () => {
    const m = await import('/editor/video.ts');
    const c = new OffscreenCanvas(320, 180); const g = c.getContext('2d');
    const out = await m.recordVideo({ width: 320, height: 180, fps: 30, duration: 2, frameAt: async (t) => {
      g.fillStyle = 'rgb(220,30,30)'; g.fillRect(0, 0, 320, 90);
      g.fillStyle = 'rgb(30,30,220)'; g.fillRect(0, 90, 320, 90);
      g.fillStyle = '#fff'; g.fillRect((t / 2) * 300, 80, 20, 20);
      return c;
    } });
    const u = new Uint8Array(await out.blob.arrayBuffer()); let s = '';
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return { ext: out.ext, frames: out.frames, base64: btoa(s) };
  })()`, 120000);
  if (gen.ext !== "mp4") {
    console.log(`  · 无头浏览器不能编码 H.264（得到 ${gen.ext}），跳过视频端到端`);
    return;
  }
  const clipPath = path.join(tmpRoot, "clip.mp4");
  const clipBytes = Buffer.from(gen.base64, "base64");
  fs.writeFileSync(clipPath, clipBytes);
  check(gen.frames === 60 && clipBytes.readUInt32BE(4) === 0x66747970, `recordVideo 现录测试视频：60 帧 H.264 mp4（${clipBytes.length} 字节）`);

  const pixelUntil = async (pt, pred, ms = 6000) => {
    const t0 = Date.now();
    let c = await pixelAt(pt);
    while (!pred(c) && Date.now() - t0 < ms) {
      await new Promise((r) => setTimeout(r, 250));
      c = await pixelAt(pt);
    }
    return c;
  };
  await clickSel("#tb-new");
  const rcV = await h.readyCount();
  await clickSel("#new-video");
  await setFiles("#in-video", [clipPath]);
  await h.waitRemount(rcV);
  check(json(await h.treeNames()) === json(["clip"]) && (await ev(`document.querySelector('#ed-tree .ed-node .ed-kind')?.dataset.kind`)) === "video", "以视频为背景：一层视频层，树里标「视频」");
  const crV = await h.canvasRect();
  const vUp = await pixelUntil(worldToPage(crV, [150, 900]), isRed);
  const vDown = await pixelUntil(worldToPage(crV, [150, 150]), isBlue);
  check(isRed(vUp) && isBlue(vDown), `视频层铺满场景、引擎真画出视频帧（上 ${vUp} / 下 ${vDown}）`);
  await click(await h.rowCenter("clip"));
  check(/video-clip\.mp4/.test(await ev(`document.querySelector('#ed-inspector').textContent`)), "检视器显示视频文件信息");
  const idV = await saveLoose();
  const dirV = path.join(lib, idV);
  check(["models/editor/video-clip.json", "materials/editor/video-clip.json"].every((f) => fs.existsSync(path.join(dirV, f))) && Buffer.compare(fs.readFileSync(path.join(dirV, "materials/editor/video-clip.mp4")), clipBytes) === 0, "盘上视频层三件套，H.264 无音轨的 mp4 原字节保存（不重编码）");

  await cdp.send("Page.navigate", {
    url: `${origin}/renderer/index.html?type=scene&src=${idV}&mediaBase=${origin}/media/dev&fit=cover&renderDpr=1&muted=true&loop=true`,
  });
  await waitFor(`window.__wp && window.__sceneLayers && window.__sceneLayers.length === 1`, 90000);
  const vpB = await ev(`({ w: innerWidth, h: innerHeight })`);
  const benchV = { x: 0, y: 0, w: vpB.w, h: vpB.h };
  const bvUp = await pixelUntil(worldToPage(benchV, [150, 900]), isRed, 10000);
  const bvDown = await pixelUntil(worldToPage(benchV, [150, 150]), isBlue, 10000);
  check(isRed(bvUp) && isBlue(bvDown), `测试台渲染页：松散 mp4 包成视频贴图播放（上 ${bvUp} / 下 ${bvDown}）`);

  // 视频壁纸工程
  await gotoEditor();
  await clickSel("#tb-new");
  await clickSel("#new-video-wp");
  await setFiles("#in-video", [clipPath]);
  const VREADY = `[...document.querySelectorAll('#ed-con-body > div')].filter((d) => /视频已就绪|Video ready/.test(d.textContent)).length`;
  await waitFor(`${VREADY} > 0`, 90000);
  const tlMax = () => ev(`Number(document.querySelector('#tl-range').max)`);
  check(!!(await ev(`document.querySelector('#ed-stage video[data-webwallgl-video]')`)) && Math.abs((await tlMax()) - 2) < 0.15, `视频壁纸工程：舞台放视频、时间轴长度 = 视频时长（${await tlMax()}s）`);
  check(/没有图层|no layers/.test(await ev(`document.querySelector('#ed-tree').textContent`)) && (await ev(`document.querySelectorAll('#ed-inspector [data-vp]').length`)) === 6, "图层面板说明无图层；检视器有入点 / 出点 / 清除 / 应用裁剪 / 替换 / 转场景");
  const vRect = await ev(`(() => { const r = document.querySelector('#ed-stage video').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
  check(isRed(await pixelUntil(worldToPage(vRect, [150, 900]), isRed)) && isBlue(await pixelUntil(worldToPage(vRect, [150, 150]), isBlue)), "视频壁纸预览画面正确");
  const seekTo = (t) => ev(`(() => { const r = document.querySelector('#tl-range'); r.value = '${t}'; r.dispatchEvent(new Event('input')); r.dispatchEvent(new Event('change')); return true; })()`);
  await seekTo(0.5);
  await new Promise((r) => setTimeout(r, 300));
  await ev(`document.querySelector('#ed-inspector [data-vp=in]').click()`);
  await seekTo(1.5);
  await new Promise((r) => setTimeout(r, 300));
  await ev(`document.querySelector('#ed-inspector [data-vp=out]').click()`);
  check((await ev(`document.querySelectorAll('#tl-keys .tl-trim').length`)) === 2, "时间轴标出入点 / 出点");
  let vr = await ev(VREADY);
  await ev(`document.querySelector('#ed-inspector [data-vp=apply]').click()`);
  await waitFor(`${VREADY} > ${vr}`, 120000);
  const trimmed = await tlMax();
  check(Math.abs(trimmed - 1) < 0.15 && /已裁剪视频|Trimmed video/.test(await ev(`document.querySelector('#ed-con-body').textContent`)), `应用裁剪：重新编码后时长 ≈ 1s（${trimmed}s）`);
  vr = await ev(VREADY);
  await key("z", MOD.meta);
  await waitFor(`${VREADY} > ${vr}`, 60000);
  check(Math.abs((await tlMax()) - 2) < 0.15, "撤销裁剪：视频回到 2s");
  vr = await ev(VREADY);
  await key("z", MOD.meta | MOD.shift);
  await waitFor(`${VREADY} > ${vr}`, 60000);
  check(Math.abs((await tlMax()) - 1) < 0.15, "重做裁剪：又是 1s");
  // 视频壁纸工程也默认建在浏览器存储里：先整份落到本机文件夹，再看盘上产物
  await saveToLocal();
  const scVp = await h.savedCount();
  await key("s", MOD.meta);
  await h.waitSaved(scVp);
  const idVp = await ev(`sessionStorage.getItem('wwgl-e2e-project')`);
  const dirVp = path.join(lib, idVp);
  await waitFileOnDisk(path.join(dirVp, "project.json"));
  const pjVp = JSON.parse(fs.readFileSync(path.join(dirVp, "project.json"), "utf8"));
  check(pjVp.type === "video" && pjVp.file === "clip.mp4" && fs.existsSync(path.join(dirVp, "preview.jpg")) && fs.statSync(path.join(dirVp, "clip.mp4")).size < clipBytes.length, "视频壁纸工程存盘：project.json(type=video) + 裁剪后的 clip.mp4 + 封面");
  const rcS = await h.readyCount();
  await ev(`document.querySelector('#ed-inspector [data-vp=to-scene]').click()`);
  await h.waitRemount(rcS);
  check(json(await h.treeNames()) === json(["clip"]) && /320×180/.test(await ev(`document.querySelector('#st-res').textContent`)), "转成场景：新场景以视频层铺底，分辨率取视频本身（320×180）");
  check((await h.errorLines()).length === 0, "视频层 / 视频工程全程无错误");

  // 场景录制为视频
  await gotoEditor();
  await newBlank("#202020");
  await addImage(stripePath);
  const crR = await h.canvasRect();
  const topR = worldToPage(crR, [960 + 150, 540 + 50]);
  await ev(`document.querySelector('#export-video').click()`);
  check(await ev(`!document.querySelector('#rec-menu').hidden`), "「录制为视频」弹出录制面板");
  await ev(`(() => { document.querySelector('#rec-duration').value = '0.5'; document.querySelector('#rec-fps').value = '30'; document.querySelector('#rec-res').value = '1280'; return true; })()`);
  const dl = await captureDownload(() => ev(`document.querySelector('#rec-start').click()`));
  const probe = await ev(`(async () => {
    const m = await import('/editor/video.ts');
    const b = await (await fetch('data:application/octet-stream;base64,${dl.base64}')).blob();
    return m.probeVideo(b);
  })()`, 60000);
  check(/\.mp4$/.test(dl.name) && probe.width === 1280 && probe.height === 720 && Math.abs(probe.duration - 0.5) < 0.1 && probe.codec === "avc", `录制下载 ${dl.name}：1280×720、0.5s、H.264（${json(probe)}）`);
  await waitFor(`document.querySelector('#rec-menu').hidden`, 10000);
  check(isRed(await pixelUntil(topR, isRed)) && (await ev(`Number(document.querySelector('#tl-range').value)`)) < 0.05, "录完画面复原到容器尺寸、回到原时刻");
  check((await h.errorLines()).length === 0, "录制全程无错误");
  }

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("AJ", "AJ. 视频（页面现录测试视频 → 以视频为背景 → 存盘 → 测试台 → 视频壁纸工程裁剪 / 撤销 / 存盘 / 转场景 → 场景录制为视频）", err); }
  section("AK. 场景设置端到端（改 camerashake → 出帧变化）");
  if (hlState.dead) hlSkip("AK", "AK. 场景设置端到端（改 camerashake → 出帧变化）"); else try {
  await gotoEditor();
  await newBlank("#101010");
  await addImage(stripePath);
  await ev(`document.querySelector('#ed-overlay').style.visibility = 'hidden'`);
  // 编辑器页默认暂停：g_Time 不走，抖动偏移就恒定，出帧看不出变化 —— 先起播再比画面
  if (!(await ev(`document.querySelector('#tb-play .ic-play').hasAttribute('hidden')`))) await clickSel("#tb-play");
  var crK = await h.canvasRect();
  var scnClip = { x: Math.round(crK.x), y: Math.round(crK.y), width: Math.round(crK.w), height: Math.round(crK.h), scale: 1 };
  /** 画面指纹：画布区域缩到 64×36 灰度。比的是「画面动没动」，不是某个像素的值 */
  var scnFp = async () => {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: scnClip });
    return ev(`(async () => {
      const bmp = await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob());
      const c = new OffscreenCanvas(64, 36); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0, 64, 36);
      const d = g.getImageData(0, 0, 64, 36).data; const out = [];
      for (let i = 0; i < d.length; i += 4) out.push((d[i] * 3 + d[i + 1] * 6 + d[i + 2]) / 10);
      return out;
    })()`);
  };
  var scnGap = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;
  /** 连采 n 张取与首张的最大差：静止画面 ≈ 0，抖动画面取到摆幅 */
  var scnSwing = async (n, ms) => {
    const fps = [];
    for (let i = 0; i < n; i++) {
      if (i) await new Promise((r) => setTimeout(r, ms));
      fps.push(await scnFp());
    }
    let mx = 0;
    for (let i = 1; i < fps.length; i++) mx = Math.max(mx, scnGap(fps[0], fps[i]));
    return { mx, first: fps[0] };
  };
  var scnSet = async (key, value) => {
    const rc = await h.readyCount();
    await ev(`(() => {
      const el = document.querySelector('#scene-menu-body [data-scene-key="${key}"] input');
      if (el.type === 'checkbox') el.checked = ${JSON.stringify(value)};
      else el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await h.waitRemount(rc);
  };
  /** 视口工具条 overflow-x:auto：先把按钮滚进可见区，再按真实坐标点它（否则点到别的地方） */
  var scnClickOpts = async () => {
    await ev(`(() => { document.querySelector('#tb-scene-opts').scrollIntoView({ block: 'nearest', inline: 'nearest' }); return true; })()`);
    await clickSel("#tb-scene-opts");
  };
  /** 一步撤销（本段自带，不依赖后面才定义的 undoRedo）：等重挂，避免读到半截状态 */
  var scnUndo = async () => {
    const rc = await h.readyCount();
    await key("z", MOD.meta);
    await h.waitRemount(rc);
  };

  await scnClickOpts();
  check(await ev(`!document.querySelector('#scene-menu').hidden`), "工具条「场景设置」弹出面板（复用渲染菜单的样式）");
  check((await ev(`document.querySelectorAll('#scene-menu-body [data-scene-key]').length`)) === 29 && (await ev(`document.querySelectorAll('#scene-menu-body .ed-menu-title').length`)) === 5, "面板 29 个字段 / 5 个分组（清屏 · 相机 · 抖动 · 视差 · 泛光）");
  check(await ev(`(document.querySelector('#scene-menu-body [data-scene-key="camerashake"] .wb-field-val').textContent)`) === "未设置", "新建工程没写过 camerashake：面板标「未设置」（默认值只显示，不进文档）");
  check(await ev(`document.querySelector('#render-menu').hidden && !document.querySelector('#render-menu').contains(document.querySelector('#scene-menu'))`), "「场景设置」和全局「渲染选项」是两个独立菜单（不是同一个面板）");
  check(await ev(`/scene\\.json/.test(document.querySelector('#scene-menu').textContent)`), "面板里写明这些参数写进工程的 scene.json");
  await scnClickOpts();
  check(await ev(`document.querySelector('#scene-menu').hidden`), "再点一次收起（与渲染选项一致）");

  var baseK = await scnSwing(4, 120);
  check(baseK.mx < 0.6, `未开抖动：静止画面连采 4 张几乎不变（最大差 ${baseK.mx.toFixed(3)}）`);

  await scnClickOpts();
  await scnSet("camerashakeamplitude", 5);
  await scnSet("camerashake", true);
  check(await ev(`(document.querySelector('#scene-menu-body [data-scene-key="camerashake"] .wb-field-val').textContent)`) === "已设", "开一次抖动：文档里真写下了这个键（面板标「已设」）");
  await scnClickOpts();
  var shakeK = await scnSwing(8, 90);
  check(shakeK.mx > baseK.mx * 3 && shakeK.mx > 1, `★ 改 camerashake：出帧开始晃（最大差 ${shakeK.mx.toFixed(3)}，静止时 ${baseK.mx.toFixed(3)}）`);
  await ctx.session.screenshot({ out: path.join(ROOT, "scripts/.tmp-editor-e2e/scene-shake.jpg") });
  console.log("  截图：scripts/.tmp-editor-e2e/scene-shake.jpg");

  // 撤销：一次编辑一笔栈 —— 先收回 camerashake 这一笔，幅度那笔还在
  await ev(`document.activeElement && document.activeElement.blur()`);
  await scnUndo();
  await scnClickOpts();
  check(await ev(`(document.querySelector('#scene-menu-body [data-scene-key="camerashake"] .wb-field-val').textContent)`) === "未设置" && (await ev(`(document.querySelector('#scene-menu-body [data-scene-key="camerashakeamplitude"] .wb-field-val').textContent)`)) === "已设", "撤销一步只收回最后一笔（抖动关了，先写的幅度还在）");
  await scnClickOpts();
  var undoneK = await scnSwing(4, 120);
  check(undoneK.mx < 0.6 && scnGap(undoneK.first, baseK.first) < 1.2, `撤销后画面回到静止基线（连采最大差 ${undoneK.mx.toFixed(3)}，与基线差 ${scnGap(undoneK.first, baseK.first).toFixed(3)}）`);

  await ev(`document.activeElement && document.activeElement.blur()`);
  await scnUndo();
  var idK = await saveLoose();
  var genK = JSON.parse(fs.readFileSync(path.join(lib, idK, "scene.json"), "utf8")).general;
  check(!("camerashake" in genK) && !("camerashakeamplitude" in genK), `撤销到底：这次写进去的两个键都从盘上 scene.json 里收回了（现存 ${json(Object.keys(genK))}）`);
  check(json(genK.orthogonalprojection) === json({ width: 1920, height: 1080 }), "★ 撤销到底也没碰 orthogonalprojection（分辨率还在）");
  check((await h.errorLines()).length === 0, "场景设置全程无错误");

  // ════════════════════════════════════════════════════════════════════════
  } catch (err) { await hlAbort("AK", "AK. 场景设置端到端（改 camerashake → 出帧变化）", err); }
  section("AM. M9 命令面板 / 无障碍 / 脚本事件模板");
  if (hlState.dead) hlSkip("AM", "AM. M9 命令面板 / 无障碍 / 脚本事件模板"); else try {
  // 段内自带按键派发：共享的 KEYS 里没有 k / 方向键，这里不动它
  var amSend = async (k, code, vk, modifiers = 0) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await settle();
  };
  var AMK = {
    k: ["k", "KeyK", 75],
    Escape: ["Escape", "Escape", 27],
    Enter: ["Enter", "Enter", 13],
    ArrowUp: ["ArrowUp", "ArrowUp", 38],
    ArrowDown: ["ArrowDown", "ArrowDown", 40],
    ArrowLeft: ["ArrowLeft", "ArrowLeft", 37],
    ArrowRight: ["ArrowRight", "ArrowRight", 39],
    Home: ["Home", "Home", 36],
    End: ["End", "End", 35],
  };
  var amPress = (k, modifiers = 0) => amSend(...AMK[k], modifiers);
  var amOpen = () => ev(`!!document.querySelector('#ed-palette')?.open`);
  var amRows = () =>
    ev(`[...document.querySelectorAll('#ed-palette-list .ed-palette-row')].map((r) => ({ id: r.dataset.command, name: (r.querySelector('.ed-palette-name') || {}).textContent || '', on: r.getAttribute('aria-selected') === 'true' }))`);
  var amType = async (q) => {
    await ev(`(() => { const i = document.querySelector('#ed-palette-input'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await settle();
  };
  var amAria = (id, attr) => ev(`(document.querySelector('#ed-tree .ed-node[data-id="${id}"]') || {}).getAttribute ? document.querySelector('#ed-tree .ed-node[data-id="${id}"]').getAttribute('${attr}') : null`);
  var amActive = () => ev(`(document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.id : null) || null`);
  var amFocusRow = (id) => ev(`(() => { const n = document.querySelector('#ed-tree .ed-node[data-id="${id}"]'); if (!n) return false; n.focus(); return document.activeElement === n; })()`);

  await gotoEditor();
  await newBlank("#000000");
  await addTextPreset("plain");
  await setText("content", "PAL");
  await setText("size", "60");
  var amA = String((await rawObj()).id);
  await addTextPreset("plain");
  await setText("content", "TREE");
  await setText("size", "60");
  var amB = String((await rawObj()).id);
  var amBefore = (await treeIds()).length;

  // ── C4：⌘K 打开 → 枚举注册表 → 过滤 / ↑↓ / Enter 执行 layer.duplicate / 动态快捷键总览 ──
  await ev(`document.activeElement && document.activeElement.blur()`);
  await amPress("k", MOD.meta);
  await waitFor(`!!document.querySelector('#ed-palette')?.open`, 30000);
  var amAll = await amRows();
  var amIds = amAll.map((r) => r.id);
  check(amIds.length >= 7 && amIds.includes("edit.undo") && amIds.includes("layer.duplicate"), `⌘K 打开命令面板，条目来自命令注册表（${json(amIds)}）`);
  check(amAll[0].id === "edit.undo" && amAll.filter((r) => r.on).length === 1 && amAll[0].on, "面板按注册顺序列出，只有一行处于选中态");
  check(amAll.every((r) => r.name && r.name !== r.id), `标题是本地化文案而不是裸 id（首条「${amAll[0].name}」）`);
  check((await ev(`document.querySelector('#ed-palette-input').getAttribute('aria-activedescendant')`)) === "ed-palette-opt-edit-undo", "输入框的 aria-activedescendant 指向当前选项");
  await amPress("ArrowDown");
  var amDown = await amRows();
  check(amDown[1].on && !amDown[0].on, "↓ 移动选择（aria-selected 跟着走）");
  await amPress("ArrowUp");
  check((await amRows())[0].on, "↑ 移回上一行");
  await amType("复制");
  var amHit = await amRows();
  check(amHit.length === 1 && amHit[0].id === "layer.duplicate", `输入过滤后只剩 layer.duplicate（${json(amHit.map((r) => r.id))}）`);
  await amType("zzz");
  check(await ev(`!!document.querySelector('#ed-palette-list .ed-palette-empty')`), "无命中时给空提示（不是空列表）");
  await amPress("Enter");
  check(await amOpen(), "无命中时 Enter 不执行、面板不崩（仍开着）");
  await amType("复制");
  await amPress("Enter");
  await waitFor(`!document.querySelector('#ed-palette')?.open`, 15000);
  var amAfter = (await treeIds()).length;
  check(amAfter === amBefore + 1, `★ Enter 执行注册表里的 layer.duplicate：图层 ${amBefore} → ${amAfter}`);
  await amPress("k", MOD.meta);
  await waitFor(`!!document.querySelector('#ed-palette')?.open`, 15000);
  check(await amOpen(), "⌘K 再按一次打开面板");
  await amPress("k", MOD.meta);
  await waitFor(`!document.querySelector('#ed-palette')?.open`, 15000);
  check(!(await amOpen()), "面板开着时 ⌘K 收起（开关语义）");
  await amPress("k", MOD.meta);
  await waitFor(`!!document.querySelector('#ed-palette')?.open`, 15000);
  check(await ev(`!!document.querySelector('#ed-palette-shortcuts')?.hidden`), "默认给命令列表（快捷键总览是切换出来的）");
  await clickSel("#ed-palette-keys");
  await settle();
  var amKeys = await ev(`[...document.querySelectorAll('#ed-palette-shortcuts .ed-palette-key-row')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim())`);
  check(amKeys.length >= 6 && amKeys.some((t) => t.includes("⌘Z")) && amKeys.some((t) => t.includes("⇧⌘Z")), `快捷键总览由注册表生成（${amKeys.length} 行，键是平台写法：${json(amKeys.slice(0, 3))}）`);
  check(amKeys.every((t) => !t.includes("export.run")), "没有快捷键的命令不进总览");
  await amPress("Escape");
  await waitFor(`!document.querySelector('#ed-palette')?.open`, 15000);
  check(!(await amOpen()), "Esc 关闭面板（面板内焦点在输入框，窗口级 ⌘K 分支不会重复触发）");

  // ── C5：树无障碍（treeitem / roving tabindex / ↑↓ Home End / ←→ 折叠展开 / ⇧ 多选仍在） ──
  var amOrder = await treeIds();
  check((await ev(`document.querySelectorAll('#ed-tree [role="treeitem"]').length`)) === amOrder.length && amOrder.length >= 3, `树行都是 treeitem（${amOrder.length} 行）`);
  await clickRow(amOrder[1]);
  await settle();
  check((await amAria(amOrder[1], "aria-selected")) === "true" && (await amAria(amOrder[0], "aria-selected")) === "false", "点选：aria-selected 跟着选择走（其它行是 false）");
  check((await ev(`[...document.querySelectorAll('#ed-tree .ed-node')].filter((n) => n.tabIndex === 0).length`)) === 1, "roving tabindex：全树只有一个 tabindex=0 的行");
  check(await amFocusRow(amOrder[0]), "tabindex=0 的那行可以拿到键盘焦点");
  await amPress("ArrowDown");
  check((await amActive()) === amOrder[1] && (await amAria(amOrder[1], "aria-selected")) === "true", "↓ 焦点下移并同步选择");
  await amPress("End");
  var amLast = amOrder[amOrder.length - 1];
  check((await amActive()) === amLast && (await amAria(amLast, "aria-selected")) === "true", "End 到末行并同步选择");
  await amPress("Home");
  check((await amActive()) === amOrder[0] && (await amAria(amOrder[0], "aria-selected")) === "true", "Home 回首行并同步选择");
  await click(await rowAt(amOrder[1]), MOD.shift);
  await settle();
  var amMulti = await ev(`[...document.querySelectorAll('#ed-tree .ed-node')].filter((n) => n.getAttribute('aria-selected') === 'true').map((n) => n.dataset.id)`);
  check(amMulti.length === 2 && amMulti.includes(amOrder[0]) && amMulti.includes(amOrder[1]), `⇧ 多选没被无障碍改动吃掉：两行同时 aria-selected（${json(amMulti)}）`);
  await clickSel("#ly-group");
  await settle();
  await waitFor(`!!document.querySelector('#ed-tree .ed-node[aria-expanded]')`, 15000);
  var amGroup = await ev(`(document.querySelector('#ed-tree .ed-node[aria-expanded]') || {}).dataset?.id || null`);
  check(!!amGroup && (await amAria(amGroup, "aria-level")) === "1" && (await ev(`[...document.querySelectorAll('#ed-tree .ed-node')].filter((n) => n.getAttribute('aria-level') === '2').length`)) === 2, "成组后：组是 aria-level=1，两个子层是 aria-level=2");
  await amFocusRow(amGroup);
  await amPress("ArrowLeft");
  check((await amAria(amGroup, "aria-expanded")) === "false" && (await amActive()) === amGroup, "← 折叠组（aria-expanded=false，焦点留在组上）");
  await amPress("ArrowRight");
  check((await amAria(amGroup, "aria-expanded")) === "true", "→ 展开组（aria-expanded=true）");
  await amPress("ArrowRight");
  var amChild = await ev(`(document.querySelector('#ed-tree .ed-node[aria-level="2"]') || {}).dataset?.id || null`);
  check(!!amChild && (await amActive()) === amChild && (await amAria(amChild, "aria-selected")) === "true", "→ 在展开的组上进第一个子行并同步选择");
  await amPress("ArrowLeft");
  check((await amActive()) === amGroup, "← 从子行回到组行");
  check(await ev(`document.activeElement.closest('#ed-tree') !== null`), "焦点始终留在图层树里（没有跑到别的面板）");

  // ── B8：脚本事件模板（面板入口 → 8 类 → 生成的脚本一次预检通过） ──
  await clickRow(amB);
  await settle();
  var amTpls = await ev(`[...document.querySelectorAll('#script-template option')].map((o) => [o.value, o.textContent])`);
  check(json(amTpls.map((o) => o[0])) === json(["update", "init", "applyUserProperties", "cursor", "media", "resizeScreen", "animationEvent", "destroy"]), `脚本面板给出 8 类生命周期模板（${json(amTpls.map((o) => o[0]))}）`);
  check(amTpls.length === 8 && !amTpls[0][1].startsWith("sc.") && amTpls[0][1].includes("update"), `模板下拉是本地化文案（首项「${amTpls[0][1]}」）`);
  await ev(`(() => { const s = document.querySelector('#script-template'); s.value = 'cursor'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await ev(`(() => { const s = document.querySelector('#script-add'); s.value = 'text'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await waitFor(`!!document.querySelector('.ed-script-src')`, 15000);
  await settle();
  var amSrc = await ev(`document.querySelector('.ed-script-src').value`);
  check(/export function update\(value\)/.test(amSrc) && /export function cursorClick\(e\) \{\}/.test(amSrc) && /export function cursorMove\(e\) \{\}/.test(amSrc), "cursor 模板生成的脚本 = 6 个 cursor* 钩子 + 字段主回调 update");
  check(/cursorClick/.test(amSrc) && !/mediaLyricsChanged/.test(amSrc) && !/animationEvent/.test(amSrc), "只放选中的那一类生命周期（没有把 8 类全塞进去）");
  await waitFor(`/语法正确|Syntax OK/.test((document.querySelector('.ed-script-status') || {}).textContent || '')`, 15000);
  var amStatus = await ev(`(document.querySelector('.ed-script-status') || {}).textContent || ''`);
  check(/cursorMove/.test(amStatus), `预检状态栏列出引擎认到的入口（「${amStatus}」）`);
  check((await h.errorLines()).length === 0, "M9 命令面板 / 无障碍 / 脚本模板全程无错误");

  // ── M10 D1 回归：槽位里的插件贡献不许被宿主重绘清扫 ──
  // 背景：`renderExportMenu()` 原先用后代查询清扫 `button`，会把 `#ed-plugin-export`
  // 里的插件贡献一并删掉（注册表还在、贡献没了），而且切语言 / 新增导出器时反复复现。
  } catch (err) { await hlAbort("AM", "AM. M9 命令面板 / 无障碍 / 脚本事件模板", err); }
  section("AN. M10 插件槽位：导出菜单重绘不清扫插件项");
  if (hlState.dead) hlSkip("AN", "AN. M10 插件槽位：导出菜单重绘不清扫插件项"); else try {
  await gotoEditor();
  await newBlank("#000000");
  var anInject = () =>
    ev(`(() => {
      const host = document.querySelector('#ed-plugin-export');
      if (!host) return 'no-slot';
      let b = host.querySelector('#an-plugin-item');
      if (!b) { b = document.createElement('button'); b.type = 'button'; b.id = 'an-plugin-item'; host.appendChild(b); }
      host.hidden = false;
      return 'an-plugin-item';
    })()`);
  check((await anInject()) === "an-plugin-item", "AN 插件导出槽位存在（#ed-plugin-export 可挂条目）");
  var anLang = async (v) => {
    await ev(`(() => { const s = document.querySelector('#lang'); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await settle();
  };
  await anLang("en");
  check(
    (await ev(`!!document.querySelector('#ed-plugin-export #an-plugin-item')`)) === true,
    "★ AN 切语言重绘导出菜单后插件贡献仍在（宿主只清扫 `:scope > button`）",
  );
  await anLang("zh");
  check(
    (await ev(`!!document.querySelector('#ed-plugin-export #an-plugin-item')`)) === true,
    "★ AN 连续两次重绘都不动插件项（贡献不会静默消失）",
  );
  // 反向：宿主自己的导出项仍按注册表重建（收窄清扫范围没有把自愈弄丢）
  var anDel = await ev(`(() => { const b = document.querySelector('#export-zip'); if (!b) return false; b.remove(); return true; })()`);
  await anLang("en");
  check(
    anDel === true && (await ev(`!!document.querySelector('#export-zip')`)) === true,
    "AN 删掉宿主自己的导出项后重绘会补回来（清扫范围收窄不影响自愈）",
  );
  check((await h.errorLines()).length === 0, "M10 插件槽位重绘 / 语言切换全程无错误");
  // AN 段最后一次切的是 en（验证「宿主自己的导出项按注册表重建」）。
  // 它把 webwallgl-lang 写进 localStorage，同一次运行里后面的 AT/AU/AV/AW 段
  // 会读到 en ⇒ task-33 四段所有「状态栏/横幅文案」判据全红（AT17 时代 zustand 之前是
  // 每 run 新 profile，AN 的 en 只活在自己那次运行里；本 run 共 profile 后就成了跨段污染）。
  // 这里切回 zh，恢复整个 run 的默认语言。
  await anLang("zh");
  } catch (err) { await hlAbort("AN", "AN. M10 插件槽位：导出菜单重绘不清扫插件项", err); }

/**
 * AO. 操控变形（Puppet Warp，伪 Live2D）：图片层 → 转木偶 → 拖钉子形变 → 记录关键帧 → 烘焙 →
 * 存库重开。判据全是 CDP 截图的真实像素 + 盘上 .mdl（用引擎自己的 mdl-parse 读回来）。
 */
async function warpE2E() {
  section("AO. 操控变形端到端（图片层 → 转木偶 → 拖钉子 → 记录关键帧 → 烘焙 → 存库重开）");
  if (hlState.dead) hlSkip("AO", "AO. 操控变形端到端（图片层 → 转木偶 → 拖钉子 → 记录关键帧 → 烘焙 → 存库重开）"); else try {
  var parseMDL = (await imp("renderer/vendor/we-scene/render/mdl-parse.js")).parseMDL;
  var aoPins = () => ev(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length`);
  var aoDisabled = async (cls) => {
    const r = await ev(`(() => { const b = document.querySelector('${cls}'); return b ? b.disabled : 'MISSING'; })()`);
    if (r === "MISSING") throw new Error(`AO 探针：页面里没有 ${cls}（面板没到该状态）`);
    return r;
  };
  /** 播放头回到 0：记录关键帧落在第 0 帧（重挂保持时刻，画面判据才确定） */
  var aoSeek = (t) =>
    ev(`(() => { const r = document.querySelector('#tl-range'); r.value = '${t}'; r.dispatchEvent(new Event('input', { bubbles: true })); r.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  /** 盘上「stripe」层的模型 json（+ 目录 / 场景对象） */
  var aoDisk = (id) => {
    const dir = path.join(lib, id);
    const sc = JSON.parse(fs.readFileSync(path.join(dir, "scene.json"), "utf8"));
    const obj = (sc.objects ?? []).find((o) => o.name === "stripe") ?? (sc.objects ?? [])[0];
    return { dir, sc, obj, json: obj ? JSON.parse(fs.readFileSync(path.join(dir, String(obj.image)), "utf8")) : null };
  };
  /** 绑定姿势：模型 json 的 warp 布局 + 图片尺寸 ⇒ 钉 i（骨 i+1）的局部平移（原点在图片中心、Y 向上） */
  var aoBindOf = (json, bone) => {
    const p = json.warp.pins[bone - 1];
    return [(p[0] - 0.5) * json.width, (0.5 - p[1]) * json.height];
  };
  /** 画布缩放：世界单位 → 屏幕 CSS 像素（编辑器按长边适配） */
  var aoScale = (cr) => Math.max(cr.w / 1920, cr.h / 1080);

  await gotoEditor();
  await clearLocalStore();
  await gotoEditor();
  await newBlank(BG);
  await addImage(stripePath);
  var aoCr = await h.canvasRect();
  // 400×200 的图居中（origin 960,540 / scale 1）⇒ 世界 760..1160 × 440..640，上半红下半蓝
  var aoIn = worldToPage(aoCr, [960, 590]);
  var aoLow = worldToPage(aoCr, [960, 490]);
  var aoFar = worldToPage(aoCr, [300, 500]);
  var aoLeft = worldToPage(aoCr, [700, 600]); // 左边缘外 60px
  var aoLeftLow = worldToPage(aoCr, [700, 480]);
  var aoRight = worldToPage(aoCr, [1210, 450]); // 右边缘外 50px
  var cIn = await pixelAt(aoIn);
  var cLow = await pixelAt(aoLow);
  var cFar = await pixelAt(aoFar);
  check(isRed(cIn) && isBlue(cLow) && close(cFar, BG_RGB, 10), `底图：上红下蓝、外面背景色（${cIn} / ${cLow} / ${cFar}）`);
  check((await ev(`!!document.querySelector('.ed-warp .ed-warp-make')`)) === true, "普通图片层的检视器里就有「操控变形」分组（不用先收过 modelForm）");
  check(close(await pixelAt(aoLeft), BG_RGB, 10) && close(await pixelAt(aoRight), BG_RGB, 10), "左右边缘外都还是背景色（形变判据的起点）");

  // ── 转木偶：三件套落盘 + 改指向（origin / scale / 角度 / 尺寸照旧 ⇒ 画面逐像素不变） ──
  var aoRc = await h.readyCount();
  await clickSel(".ed-warp-make");
  await h.waitRemount(aoRc);
  await waitFor(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length === 9`, 40000);
  aoCr = await h.canvasRect();
  var cIn2 = await pixelAt(aoIn);
  var cLow2 = await pixelAt(aoLow);
  var cFar2 = await pixelAt(aoFar);
  check(close(cIn2, cIn, 8) && close(cLow2, cLow, 8) && close(cFar2, cFar, 8), `转木偶后画面逐像素不变（上 ${cIn}→${cIn2} / 下 ${cLow}→${cLow2} / 外 ${cFar}→${cFar2}）`);
  check((await aoPins()) === 9, "默认 3×3 = 9 根钉子，转换后自动进入操控变形");
  check(/操控变形|Puppet Warp/.test(await ev(`document.querySelector('.ed-warp .ed-insp-title').textContent`)), "分组标题本地化");
  check((await aoDisabled(".ed-warp-record")) === true && (await aoDisabled(".ed-warp-bake")) === true, "还没拖过钉子：记录关键帧 / 烘焙都点不动");

  // ── 撤销 / 重做转换：图层形态来回切，分组跟着切 ──
  aoRc = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(aoRc);
  check((await ev(`!!document.querySelector('.ed-warp .ed-warp-make')`)) === true && (await aoPins()) === 0 && close(await pixelAt(aoIn), cIn, 8),
    "撤销转换：层回到普通图片（分组回到「转为木偶」、钉子清空），画面照旧");
  aoRc = await h.readyCount();
  await key("z", MOD.meta | MOD.shift);
  await h.waitRemount(aoRc);
  await waitFor(`!!document.querySelector('.ed-warp .ed-warp-open')`, 40000);
  check((await ev(`!!document.querySelector('.ed-warp .ed-warp-open')`)) === true, "重做转换：层又是操控变形木偶（重挂后停在「进入操控变形」）");
  await clickSel(".ed-warp-open");
  await waitFor(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length === 9`, 40000);
  check((await aoPins()) === 9, "点「进入操控变形」：9 根钉子回来");

  // ── 网格密度：重建骨架（顶点按偏移场重采样，形变 / 画面都不该跳） ──
  aoRc = await h.readyCount();
  await ev(`(() => { const s = document.querySelector('#ed-inspector .ed-warp-grid'); s.value = '24'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await h.waitRemount(aoRc);
  await waitFor(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length === 9`, 40000);
  check((await ev(`document.querySelector('#ed-inspector .ed-warp-grid').value`)) === "24" && (await aoPins()) === 9, "改网格密度：重建骨架后密度写回、仍停在操控变形");
  aoCr = await h.canvasRect();
  check(close(await pixelAt(aoIn), cIn, 10) && close(await pixelAt(aoLow), cLow, 10), "重建网格后画面仍逐像素不变（顶点只是重采样）");

  // ── 拖左上角钉子：把图往左拉出去（IDW：近处跟着走，远处不动） ──
  var aoPin0 = worldToPage(aoCr, [760, 640]);
  await drag(aoPin0, [aoPin0[0] - 70, aoPin0[1]]);
  var cLeft = await pixelAt(aoLeft);
  check(isRed(cLeft), `拖左上角钉子向左：图片被拉过去盖住那块（${cLeft}）`);
  check(isBlue(await pixelAt(aoLow)) && close(await pixelAt(aoFar), BG_RGB, 10) && close(await pixelAt(aoLeftLow), BG_RGB, 10),
    "同一时刻：图内下半 / 远处 / 左下都不动（钉子只带近处，衰减是局部的）");
  check((await aoDisabled(".ed-warp-record")) === false, "拖过钉子后「记录关键帧」可点");

  // ── 采样口径（AO 的像素判据）：记录 / 烘焙走 commitMdlEdit → structEdit 换 obj.image ⇒ 重挂，
  // 随后 warpResumeAfterWrite 以 50ms 轮询到模型就绪 + warpEnter 重新进会话；引擎侧姿势重新落回
  // 画面**没有可锚的可观察量**（setBonePose 是不 await 的 fire-and-forget，重挂也没有「姿势就绪」日志），
  // 所以这两条画面判据在取样点轮询：命中期望容差立刻返回；否则一直重取，最多 10s（tries × 200ms）。
  // 超时照样红（判据语义与容差没动），并把实得值 / 取样序列 / 时间 / 画布现场打出来。
  var aoTrail = [];
  var aoPixel = async (pt, want, tol, tries = 50) => {
    aoTrail = [];
    var got = await pixelAt(pt);
    for (let i = 1; i <= tries; i++) {
      aoTrail.push(got.join(","));
      if (close(got, want, tol)) return got;
      await sleep(200);
      got = await pixelAt(pt);
    }
    aoTrail.push(got.join(","));
    return got;
  };
  var aoPixelSay = async (tag, got, want) => {
    const site = await ev(`(() => {
      const r = document.querySelector('#ed-stage canvas:not(#ed-overlay)').getBoundingClientRect();
      return JSON.stringify({
        t: document.querySelector('#tl-time')?.textContent,
        range: document.querySelector('#tl-range')?.value,
        canvas: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
        scroll: [scrollX, scrollY],
        pins: document.querySelectorAll('.ed-warp-pins .ed-fx-item').length,
      });
    })()`);
    const trail = aoTrail.length <= 8 ? aoTrail : [...aoTrail.slice(0, 4), "…", ...aoTrail.slice(-4)];
    console.log(`  · ${tag}：实得 ${JSON.stringify(got)} / 期望≈${JSON.stringify(want)} · 取样序列 ${trail.join(" → ")} · ${site}`);
  };

  // ── 记录关键帧：写进 .mdl 轨道 → 重挂后自动回到操控变形，画面仍是形变后的样子 ──
  await aoSeek(0);
  await waitFor(`document.querySelector('#tl-time').textContent === '0.00s'`, 20000);
  aoRc = await h.readyCount();
  await clickSel(".ed-warp-record");
  await h.waitRemount(aoRc);
  await waitFor(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length === 9`, 60000);
  var aoRec = await aoPixel(aoLeft, cLeft, 20);
  check(close(aoRec, cLeft, 20), "记录关键帧后画面照旧（姿势进了 .mdl 轨道，不是只在内存里）");
  if (!close(aoRec, cLeft, 20)) await aoPixelSay("AO 记录后画面取样", aoRec, cLeft);
  else if (aoTrail.length > 2) console.log(`  · AO 记录后画面取样：等了 ${aoTrail.length - 1} 次（约 ${(aoTrail.length - 1) * 200}ms）姿势才落回画面（${aoTrail.join(" → ")}）`);
  check((await aoDisabled(".ed-warp-record")) === true, "记录后未记录的位移清零（要再拖一次才可再记）");

  // ── 盘上产物：模型 json 的 warp 布局 / .mdl 骨架与轨道 / 源图归属 ──
  var aoId1 = await saveLoose();
  var aoD1 = aoDisk(aoId1);
  check(
    aoD1.json?.warp?.v === 1 && aoD1.json.warp.pins.length === 9 && aoD1.json.warp.cols === 24 && aoD1.json.warp.rows === 12 && aoD1.json.warp.power === 4,
    `盘上模型 json 记着钉子布局（${JSON.stringify(aoD1.json?.warp)}）`,
  );
  check(typeof aoD1.json.puppet === "string" && fs.existsSync(path.join(aoD1.dir, aoD1.json.puppet)), "模型 json 指向 .mdl（puppet 三件套齐全）");
  check(Buffer.compare(fs.readFileSync(path.join(aoD1.dir, "materials/editor/stripe.png")), fs.readFileSync(stripePath)) === 0,
    "源图仍是逐字节原图（换了指向后靠 assets.share 跟着新木偶留下，没成孤儿）");
  var aoM1 = parseMDL(new Uint8Array(fs.readFileSync(path.join(aoD1.dir, aoD1.json.puppet))));
  check(aoM1.bones.length === 10 && aoM1.bones[0].parent === -1 && aoM1.bones.slice(1).every((b) => b.parent === 0),
    `骨架 = 根骨 + 9 根钉骨（${aoM1.bones.length} 根，钉骨都挂在根骨下）`);
  var aoAn1 = aoM1.animations[0];
  // 轨道是**绝对骨局部 TRS**：没拖过的帧 / 骨都等于绑定姿势（不是 0），所以要拿绑定姿势当基线
  var aoB1 = aoBindOf(aoD1.json, 1);
  var aoB9 = aoBindOf(aoD1.json, 9);
  var aoFrames = [];
  for (let f = 0; f <= aoAn1.frameCount; f++) {
    const o = f * 9;
    if (Math.abs(aoAn1.tracks[1].keyframes[o] - aoB1[0]) > 1 || Math.abs(aoAn1.tracks[1].keyframes[o + 1] - aoB1[1]) > 1) aoFrames.push(f);
  }
  check(aoAn1.name === "warp" && aoAn1.fps === 30 && aoAn1.frameCount === 30 && aoAn1.tracks.length === 10,
    `片段「${aoAn1.name}」：fps ${aoAn1.fps} / ${aoAn1.frameCount + 1} 帧 / 每根骨一条轨道`);
  // loop 片段记账时会保持首末一致：记录落在播放头那帧，收尾帧跟着写成同一个值，其它帧一律不动
  check(
    aoFrames.includes(0) &&
      aoFrames.every((f) => f === 0 || f === aoAn1.frameCount) &&
      Math.abs(aoAn1.tracks[1].keyframes[aoAn1.frameCount * 9] - aoAn1.tracks[1].keyframes[0]) < 1e-4 &&
      Math.abs(aoAn1.tracks[1].keyframes[9] - aoB1[0]) < 1e-4,
    `记录只落在播放头那帧（第 ${aoFrames.join(",")} 帧，位移 ${(aoAn1.tracks[1].keyframes[0] - aoB1[0]).toFixed(1)},${(aoAn1.tracks[1].keyframes[1] - aoB1[1]).toFixed(1)} px；收尾帧按 loop 保持首末一致，中间帧不动）`,
  );
  var aoK1 = aoScale(aoCr);
  check(
    Math.abs(aoAn1.tracks[1].keyframes[0] - aoB1[0] + 70 / aoK1) < 8 && Math.abs(aoAn1.tracks[1].keyframes[1] - aoB1[1]) < 1,
    `记录的位移 = 屏幕拖了 70px ÷ 画布缩放 ${aoK1.toFixed(3)}（${(aoAn1.tracks[1].keyframes[0] - aoB1[0]).toFixed(1)} px，只有 x 分量）`,
  );
  check(close([aoAn1.tracks[9].keyframes[0], aoAn1.tracks[9].keyframes[1]], aoB9, 1e-3), "没拖过的钉骨轨道仍是绑定姿势（不写无关位移）");

  // ── 烘焙：把当前预览位移吃进顶点，画面不跳、轨道不动 ──
  var aoPin8 = worldToPage(aoCr, [1160, 440]);
  await drag(aoPin8, [aoPin8[0] + 70, aoPin8[1]]);
  var cRight = await pixelAt(aoRight);
  check(isBlue(cRight), `拖右下角钉子向右：图片被拉出去（${cRight}）`);
  aoRc = await h.readyCount();
  await clickSel(".ed-warp-bake");
  await h.waitRemount(aoRc);
  await waitFor(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length === 9`, 60000);
  check(close(await pixelAt(aoRight), cRight, 20), "烘焙后画面不跳（形变从预览换成顶点，看到的还是同一个形状）");
  check((await aoDisabled(".ed-warp-record")) === true, "烘焙后没有未记录的位移");
  var aoBakeLeft = await aoPixel(aoLeft, cLeft, 40);
  check(close(aoBakeLeft, cLeft, 40), "先前记录的那一帧也还在（烘焙只吃预览位移，不动轨道）");
  if (!close(aoBakeLeft, cLeft, 40)) await aoPixelSay("AO 烘焙后画面取样", aoBakeLeft, cLeft);
  else if (aoTrail.length > 2) console.log(`  · AO 烘焙后画面取样：等了 ${aoTrail.length - 1} 次（约 ${(aoTrail.length - 1) * 200}ms）姿势才落回画面（${aoTrail.join(" → ")}）`);
  var aoId2 = await saveLoose();
  var aoD2 = aoDisk(aoId2);
  check(!!aoD2.json && String(aoD2.obj.image) !== String(aoD1.obj.image), `烘焙写了新的模型副本（${aoD2.obj.image}）`);
  var aoM2 = parseMDL(new Uint8Array(fs.readFileSync(path.join(aoD2.dir, aoD2.json.puppet))));
  check(aoM2.bounds.maxX > aoM1.bounds.maxX + 10, `顶点真被拉出去了（maxX ${aoM1.bounds.maxX.toFixed(1)} → ${aoM2.bounds.maxX.toFixed(1)}）`);
  var aoB9b = aoBindOf(aoD2.json, 9);
  var aoB1b = aoBindOf(aoD2.json, 1);
  check(close([aoM2.animations[0].tracks[9].keyframes[0], aoM2.animations[0].tracks[9].keyframes[1]], aoB9b, 1e-3),
    "烘焙不写轨道：第 9 根钉骨仍是绑定姿势（位移全在顶点里）");
  var aoKeep = [aoM2.animations[0].tracks[1].keyframes[0] - aoB1b[0], aoM2.animations[0].tracks[1].keyframes[1] - aoB1b[1]];
  check(
    aoKeep[0] > -180 && aoKeep[0] < -160 && Math.abs(aoKeep[1]) < 1,
    `烘焙重建 .mdl 时把已记录的关键帧原样带走（第 0 帧位移 ${aoKeep[0].toFixed(1)},${aoKeep[1].toFixed(1)} px）`,
  );
  check(aoD2.json.warp?.pins.length === 9 && aoD2.json.warp.cols === 24, "烘焙后的模型 json 照旧带着钉子布局（接着调）");
  check(Buffer.compare(fs.readFileSync(path.join(aoD2.dir, "materials/editor/stripe.png")), fs.readFileSync(stripePath)) === 0, "新副本也把源图带在名下");

  // ── 存库重开：形变与钉子布局都要回来，而且还能接着编辑 ──
  await reopen(aoId2);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 1`, 90000);
  await waitFor(`/首帧就绪|First frame ready/.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  await click(await h.rowCenter("stripe"));
  await waitFor(`!!document.querySelector('.ed-warp .ed-warp-open')`, 40000);
  aoCr = await h.canvasRect();
  var cRight3 = await pixelAt(aoRight);
  var cLeft3 = await pixelAt(aoLeft);
  check(isBlue(cRight3) && isRed(cLeft3), `重开后烘焙过的形变还在（右 ${cRight3} / 左 ${cLeft3}）`);
  check((await ev(`!!document.querySelector('.ed-warp .ed-warp-open')`)) === true, "重开后仍是操控变形木偶（warp 布局从模型 json 读回来）");
  await clickSel(".ed-warp-open");
  await waitFor(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length === 9`, 40000);
  check((await aoPins()) === 9, "重开后能再次进入操控变形，9 根钉子都在");
  var aoPin8b = worldToPage(aoCr, [1160, 440]);
  await drag(aoPin8b, [aoPin8b[0] + 40, aoPin8b[1]]);
  check((await aoDisabled(".ed-warp-record")) === false, "重开后拖钉子照常预览 / 记录（还能接着调）");

  // ── 竖直向下拖钉子：屏幕向下 = 模型 −Y（横向拖测不出 y 轴符号） ──
  var aoPin6 = worldToPage(aoCr, [760, 440]); // 左下角钉子（pin 6：u=0, v=1）
  var aoK3 = aoScale(aoCr);
  await drag(aoPin6, [aoPin6[0], aoPin6[1] + 40]);
  aoRc = await h.readyCount();
  await clickSel(".ed-warp-record");
  await h.waitRemount(aoRc);
  await waitFor(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length === 9`, 60000);
  var aoId3 = await saveLoose();
  var aoD3 = aoDisk(aoId3);
  var aoM3 = parseMDL(new Uint8Array(fs.readFileSync(path.join(aoD3.dir, aoD3.json.puppet))));
  var aoB7 = aoBindOf(aoD3.json, 7);
  var aoDx7 = aoM3.animations[0].tracks[7].keyframes[0] - aoB7[0];
  var aoDy7 = aoM3.animations[0].tracks[7].keyframes[1] - aoB7[1];
  check(
    aoDy7 < -20 && Math.abs(aoDx7) < 8 && Math.abs(aoDy7 + 40 / aoK3) < 12,
    `竖直拖钉子：屏幕向下 40px = 模型 −Y（Δ ${aoDx7.toFixed(1)},${aoDy7.toFixed(1)}，期望 ≈ 0,−${(40 / aoK3).toFixed(1)}）`,
  );
  check(
    Math.abs(aoD3.json.width - 400) < 1e-6 && Math.abs(aoD3.json.height - 200) < 1e-6,
    "烘焙过的模型 json 仍记着图片尺寸（绑定姿势基线的来源）",
  );

  var aoErrs = await h.errorLines();
  check(aoErrs.length === 0, `操控变形全程控制台无错误${aoErrs.length ? `：${aoErrs.slice(0, 2).join(" / ")}` : ""}`);
  } catch (err) { await hlAbort("AO", "AO. 操控变形端到端（图片层 → 转木偶 → 拖钉子 → 记录关键帧 → 烘焙 → 存库重开）", err); }
}

await warpE2E();

/**
 * AP. 几何与角色表（P1）：网格生成 / 细分 / Padding / 切片 / 拓扑 / Lock / 自动抠图 / 涂抹 / 应用部件 / 重开。
 * 判据 = CDP 截图的真实像素（叠加层线框、角色表视图）+ 盘上 .mdl（引擎自己的 mdl-parse 读回）。
 */
async function geomE2E() {
  var apName = "AP. 几何与角色表（P1：网格 → 细分 → Padding → 切片 → 拓扑 → 抠图 → 应用部件 → 重开）";
  section(apName);
  if (hlState.dead) hlSkip("AP", apName); else try {
  var parseMDL = (await imp("renderer/vendor/we-scene/render/mdl-parse.js")).parseMDL;
  /** 盘上「stripe」层的模型 json（+ 目录 / 场景对象），与 AO 段同法 */
  var apDisk = (id) => {
    const dir = path.join(lib, id);
    const sc = JSON.parse(fs.readFileSync(path.join(dir, "scene.json"), "utf8"));
    const obj = (sc.objects ?? []).find((o) => o.name === "stripe") ?? (sc.objects ?? [])[0];
    return { dir, sc, obj, json: obj ? JSON.parse(fs.readFileSync(path.join(dir, String(obj.image)), "utf8")) : null };
  };
  var apMdl = (d) => parseMDL(new Uint8Array(fs.readFileSync(path.join(d.dir, d.json.puppet))));
  var apEl = (sel) => `document.querySelector('#ed-inspector ${sel}')`;
  var apHas = async (sel) => (await ev(`!!document.querySelector('${sel}')`)) === true;
  var apVal = (sel) => ev(`(() => { const el = ${apEl(sel)}; return el ? String(el.value) : null; })()`);
  var apSet = (sel, v) => ev(`(() => { const el = ${apEl(sel)}; if (!el) return false; el.value = '${v}'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  var apToggle = (sel, on) => ev(`(() => { const el = ${apEl(sel)}; if (!el) return false; el.checked = ${on ? "true" : "false"}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  var apPick = (sel, v) => ev(`(() => { const el = ${apEl(sel)}; if (!el) return false; el.value = '${v}'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  var apDiff = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
  /** #ed-overlay 叠加层画布上该页面坐标附近 n×n 里 alpha 最大的像素（1px 细线用 4×4 合成均值会被稀释掉；格内判据用 n=1） */
  var apOverlay = (pt, n = 5) => ev(`(() => {
    const cv = document.querySelector('#ed-overlay');
    const r = cv.getBoundingClientRect();
    const k = cv.width / r.width;
    const x = Math.round((${pt[0]} - r.left) * k);
    const y = Math.round((${pt[1]} - r.top) * k);
    const h = ${n} >> 1;
    const d = cv.getContext('2d').getImageData(x - h, y - h, ${n}, ${n}).data;
    let best = [0, 0, 0, 0];
    for (let i = 0; i < d.length; i += 4) if (d[i + 3] > best[3]) best = [d[i], d[i + 1], d[i + 2], d[i + 3]];
    return best;
  })()`);
  var apPins = () => waitFor(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length === 9`, 60000);
  /** 第一块 limb 的掩码像素数（行文本是「名字 · 像素数」） */
  var apLimbPx = () => ev(`(() => { const el = document.querySelectorAll('.ed-sheet-limbs .ed-fx-name')[0]; if (!el) return -1; return Number(String(el.textContent).split('·').pop().trim()); })()`);
  /** 当前选中（`.is-on`）那块 limb 的掩码像素数 */
  var apActivePx = () => ev(`(() => { const el = document.querySelector('.ed-sheet-limbs .ed-sheet-limb.is-on .ed-fx-name'); if (!el) return -1; return Number(String(el.textContent).split('·').pop().trim()); })()`);
  /** 检视器改一个值 → 等写盘重挂（warpEnter 会按新几何重建会话） */
  var apEdit = async (sel, v) => {
    const rc = await h.readyCount();
    if (!(await apSet(sel, v))) throw new Error(`AP 探针：检视器里没有 ${sel}`);
    await h.waitRemount(rc);
    await apPins();
    return h.canvasRect();
  };
  var apToggleEdit = async (sel, on) => {
    const rc = await h.readyCount();
    if (!(await apToggle(sel, on))) throw new Error(`AP 探针：检视器里没有 ${sel}`);
    await h.waitRemount(rc);
    await apPins();
    return h.canvasRect();
  };
  /** 画布上点一下（切片待命 / 翻格子）→ 等写盘重挂 */
  var apStageWrite = async (pt) => {
    const rc = await h.readyCount();
    await click(pt);
    await h.waitRemount(rc);
    await apPins();
    return h.canvasRect();
  };

  await gotoEditor();
  await clearLocalStore();
  await gotoEditor();
  await newBlank(BG);
  await addImage(stripePath);
  var apRc = await h.readyCount();
  await clickSel(".ed-warp-make");
  await h.waitRemount(apRc);
  await apPins();
  var apCr = await h.canvasRect();

  // ── 面板与默认密度：400×200 的图，默认基础网格 = 长边 32 格（12.5px 格） ──
  check((await apHas(".ed-geom .ed-geom-view")) && (await apHas(".ed-sheet .ed-sheet-load")), "转木偶后几何 / 角色表两个分组都出现（P1）");
  check(/几何|Geometry/.test(await ev(`document.querySelector('.ed-geom .ed-insp-title').textContent`)), "几何分组标题本地化");
  check(/角色表|Character Sheet/.test(await ev(`document.querySelector('.ed-sheet .ed-insp-title').textContent`)), "角色表分组标题本地化");
  var apCols0 = await apVal(".ed-geom-cols");
  var apRows0 = await apVal(".ed-geom-rows");
  check(apCols0 === "32" && apRows0 === "16", `默认基础网格 = 长边 32 格（${apCols0}×${apRows0}）`);

  // ── 显示网格：叠加层画布上网格线是暗线；黄色只留给手动切片（细线按叠加层 alpha 判，4×4 合成均值太稀） ──
  var apNode = worldToPage(apCr, [960, 590]); // 12.5px 格的交点（格子边界，且离最近的钉子 50px）
  var apCell = worldToPage(apCr, [966.25, 596.25]); // 格内（离最近的线 6.25 世界 px）
  var apCut = worldToPage(apCr, [840, 596.25]); // 之后要切的那一刀的位置（20%），y 取格内、避开暗线
  check((await apOverlay(apNode))[3] === 0, "还没开「显示网格」：叠加层上没有线");
  var apCrV0 = apCr;
  await clickSel(".ed-geom-view");
  await waitFor(`document.querySelector('#ed-inspector .ed-geom-view').dataset.et === 'geo.viewOn'`, 20000);
  var apCrV1 = await h.canvasRect();
  check(apCrV0.x === apCrV1.x && apCrV0.y === apCrV1.y && apCrV0.w === apCrV1.w && apCrV0.h === apCrV1.h,
    `开「显示网格」不动画布布局（${JSON.stringify(apCrV0)} → ${JSON.stringify(apCrV1)}）`);
  var oLine = await apOverlay(apNode);
  check(oLine[3] > 30 && oLine[0] < 60 && oLine[1] < 60, `开「显示网格」：网格线是暗线（叠加层像素 ${oLine}）`);
  var oCell = await apOverlay(apCell, 1);
  check(oCell[3] < 30, `开「显示网格」：格内不画线（格心叠加层像素 ${oCell}）`);
  // n=1：32×16 的格子在页面上只有 5.1 CSS px、格心离最近的线才 2.55 px，n=5 的窗口会罩到暗线
  var oNoSlice = await apOverlay(apCut, 1);
  check(oNoSlice[3] === 0, `基础网格的切线（32×16 格共 45 条）不画黄线，只有手动切片才黄（切点像素 ${oNoSlice}）`);

  // ── 细分 2：32×16 → 64×32 格（65×33 顶点 / 64×32×6 索引） ──
  apCr = await apEdit(".ed-geom-sub", 2);
  check((await apVal(".ed-geom-cols")) === "32" && (await apVal(".ed-geom-sub")) === "2", "细分写回面板：基础格数不变、每格再切 2");
  var apIdA = await saveLoose();
  var dA = apDisk(apIdA);
  var mA = apMdl(dA);
  check(mA.vertexCount === 2145 && mA.indexCount === 64 * 32 * 6, `细分 2 进了 .mdl：${mA.vertexCount} 顶点 / ${mA.indexCount} 索引（期望 2145 / ${64 * 32 * 6}）`);
  check(
    dA.json?.puppetWarp?.geometry?.subdivision === 2 &&
      dA.json.puppetWarp.geometry.cols === 32 && dA.json.puppetWarp.geometry.rows === 16 &&
      dA.json.puppetWarp.warp.v === 1 && dA.json.puppetWarp.warp.cols <= 48 && dA.json.puppetWarp.warp.rows <= 48,
    `盘上记着细分与基础密度（sub ${dA.json?.puppetWarp?.geometry?.subdivision} / 基础 ${dA.json?.puppetWarp?.geometry?.cols}×${dA.json?.puppetWarp?.geometry?.rows}；v1 钉子布局 cols ${dA.json?.puppetWarp?.warp?.cols}×${dA.json?.puppetWarp?.warp?.rows} 留在 48 以内，细分后的 64×32 只由 geometry 表达）`,
  );

  // ── Padding 40：网格轮廓四边外扩 40px、UV 出界；模型尺寸与 cropoffset 都不动 ──
  apCr = await apEdit(".ed-geom-pad", 40);
  var dB = apDisk(await saveLoose());
  var mB = apMdl(dB);
  check(
    Math.abs(mB.bounds.minX + 240) < 1.5 && Math.abs(mB.bounds.maxX - 240) < 1.5 && Math.abs(mB.bounds.minY + 140) < 1.5 && Math.abs(mB.bounds.maxY - 140) < 1.5,
    `Padding 40：网格外扩到 x ${mB.bounds.minX.toFixed(1)}..${mB.bounds.maxX.toFixed(1)} / y ${mB.bounds.minY.toFixed(1)}..${mB.bounds.maxY.toFixed(1)}（期望 ±240 / ±140）`,
  );
  var apU0 = 1;
  var apU1 = 0;
  for (let i = 0; i < mB.uvs.length; i += 2) {
    if (mB.uvs[i] < apU0) apU0 = mB.uvs[i];
    if (mB.uvs[i] > apU1) apU1 = mB.uvs[i];
  }
  check(apU0 < -0.05 && apU1 > 1.05, `Padding 把 UV 拉到图外（${apU0.toFixed(3)}..${apU1.toFixed(3)}，出界靠 clamp 重复边缘）`);
  check(dB.json.width === 400 && dB.json.height === 200 && !("cropoffset" in dB.json), "Padding 只动网格：模型 width / height 不变、不新增 cropoffset（cropoffset 语义未定，P1 不碰）");

  // ── 切片：点「加纵向切片」（按钮亮起待命）再点画布 20% 处 ──
  await clickSel(".ed-geom-slice-x");
  check((await ev(`document.querySelector('#ed-inspector .ed-geom-slice-x').classList.contains('is-arm')`)) === true, "「加纵向切片」进入待命态（按钮高亮）");
  apCr = await apStageWrite(worldToPage(apCr, [840, 590])); // 图内 x=80 → 20%
  var dC = apDisk(await saveLoose());
  var mC = apMdl(dC);
  var apSl = dC.json?.puppetWarp?.geometry?.sliceX ?? [];
  check(apSl.length === 1 && Math.abs(apSl[0] - 0.2) < 0.01, `切在 20% 处：盘上 geometry.sliceX = ${JSON.stringify(apSl)}`);
  check(mC.vertexCount > mA.vertexCount, `切片给基础网格多切了一刀（顶点 ${mA.vertexCount} → ${mC.vertexCount}）`);
  // 几何组里有两个 note：上面是网格摘要，下面是切片计数
  check(/纵向 1 条|1 vertical/.test(await ev(`document.querySelectorAll('#ed-inspector .ed-geom .ed-note')[1].textContent`)), "面板切片计数 = 1（基础网格的细分不算切片）");
  check((await ev(`document.querySelector('#ed-inspector .ed-geom-slice-x').classList.contains('is-arm')`)) === false, "落刀后解除待命态（不会一直吃掉下一次点击）");
  apCut = worldToPage(apCr, [840, 590]); // 重挂后面布框可能变，重新算页面坐标（切在竖直线上，可能压在暗线之上）
  var oSlice = await apOverlay(apCut);
  check(oSlice[3] > 80 && oSlice[0] > 120 && oSlice[0] > oSlice[2] + 60 && oSlice[1] > oSlice[2],
    `切片线画在 20% 处（叠加层像素 ${oSlice}，黄色；暗线是 0,0,0,67 不会误判）`);

  // ── Edit Topology：点一格翻对角线 ──
  await clickSel(".ed-geom-topo");
  check((await ev(`document.querySelector('#ed-inspector .ed-geom-topo').dataset.et`)) === "geo.topoOn", "「编辑拓扑」进入翻转态");
  apCr = await apStageWrite(worldToPage(apCr, [966.25, 596.25]));
  var dD = apDisk(await saveLoose());
  var apFlips = dD.json?.puppetWarp?.geometry?.topology?.flips ?? [];
  check(apFlips.length === 1, `点一格：盘上 topology.flips = ${JSON.stringify(apFlips)}`);
  await clickSel(".ed-geom-topo");

  // ── Lock geometry ──
  apCr = await apToggleEdit(".ed-geom-lock", true);
  var dE = apDisk(await saveLoose());
  check(dE.json?.puppetWarp?.geometry?.locked === true, "Lock geometry 落盘（puppetWarp.geometry.locked = true）");

  // ── 角色表：载入原图 → 自动抠图 ──
  check((await ev(`!!document.querySelector('#ed-inspector .ed-sheet-load') && document.querySelector('#ed-inspector .ed-sheet-load').disabled === false`)) === true,
    "角色表：载入按钮可用（层没被锁）");
  var apTexRow = await ev(`(() => { const g = [...document.querySelectorAll('#ed-inspector .ed-insp-group')].find((d) => /贴图|Texture/.test(d.querySelector('.ed-insp-title')?.textContent || '')); return g ? g.innerText.replace(/\\n/g, ' / ') : '(没有贴图分组)'; })()`);
  await clickSel(".ed-sheet-load");
  var apSheetOk = await waitFor(`!!document.querySelector('.ed-sheet .ed-sheet-auto')`, 30000).then(() => true, () => false);
  if (!apSheetOk) {
    var apLogTail = await ev(`[...document.querySelectorAll('#ed-con-body > div')].slice(-5).map((d) => d.textContent).join(' ⏎ ')`);
    var apErrsNow = await h.errorLines();
    check(false, `角色表载入没成：贴图槽「${apTexRow}」/ 日志「${apLogTail}」/ 页面错误 ${JSON.stringify(apErrsNow)}`);
  }
  var apThr = Number(await apVal(".ed-sheet-threshold"));
  check((await apHas("#ed-inspector .ed-sheet-threshold")) && Number.isFinite(apThr) && apThr >= 0 && apThr <= 255, `角色表载入原图 400×200（阈值 ${apThr} / 质量 ${await apVal(".ed-sheet-quality")}）`);
  check((await ev(`document.querySelectorAll('.ed-sheet-limbs .ed-fx-item').length`)) === 0, "还没抠图：limb 列表是空的");
  await clickSel(".ed-sheet-auto");
  await waitFor(`document.querySelectorAll('.ed-sheet-limbs .ed-fx-item').length >= 1`, 30000);
  var apNLimb = await ev(`document.querySelectorAll('.ed-sheet-limbs .ed-fx-item').length`);
  var apSw = String(await ev(`getComputedStyle(document.querySelector('.ed-sheet-sw')).backgroundColor`));
  var AP_PALETTE = ["rgb(255, 96, 96)", "rgb(96, 220, 96)", "rgb(96, 160, 255)", "rgb(255, 208, 64)", "rgb(224, 96, 255)", "rgb(64, 232, 224)", "rgb(255, 152, 48)", "rgb(160, 160, 160)"];
  var AP_RGB = [[255, 96, 96], [96, 220, 96], [96, 160, 255], [255, 208, 64], [224, 96, 255], [64, 232, 224], [255, 152, 48], [160, 160, 160]];
  /** 叠加层是 globalAlpha 0.85 画的 ⇒ 期望像素 = 0.85×调色板色 + 0.15×底图色 */
  var apTint = (base) => AP_RGB.map((c) => c.map((v, i) => 0.85 * v + 0.15 * base[i]));
  var apNear = (px, list) => list.some((c) => c.every((v, i) => Math.abs(px[i] - v) <= 14));
  check(apNLimb >= 1 && AP_PALETTE.includes(apSw), `自动抠图：${apNLimb} 块 limb，色块取调色板色（${apSw}）`);
  check((await ev(`!!document.querySelector('.ed-sheet .ed-sheet-apply')`)) === true, "抠图后「应用部件」「上移 / 下移」都出现");

  // ── View：前景视图把 limb 涂成调色板色（红 / 蓝两半至少一半变色；取样点避开中间的分界线） ──
  var apRed = worldToPage(apCr, [940, 590]);
  var apBlue = worldToPage(apCr, [980, 490]);
  // 载入原图成功后编辑器自己就进了角色表视图（`.ed-sheet-load` 里 `geomMode = "sheet"`）⇒ 先关掉取「覆盖前」像素，再开回来
  var apViewEt = await ev(`document.querySelector('#ed-inspector .ed-sheet-view').dataset.et`);
  check(apViewEt === "sheet.viewOn", `载入原图后自动进入角色表视图（按钮态 ${apViewEt}）`);
  await clickSel(".ed-sheet-view");
  await waitFor(`document.querySelector('#ed-inspector .ed-sheet-view').dataset.et === 'sheet.viewBtn'`, 20000);
  var vR0 = await pixelAt(apRed);
  var vB0 = await pixelAt(apBlue);
  await clickSel(".ed-sheet-view");
  await waitFor(`document.querySelector('#ed-inspector .ed-sheet-view').dataset.et === 'sheet.viewOn'`, 20000);
  var vR1 = await pixelAt(apRed);
  var vB1 = await pixelAt(apBlue);
  var apRedOn = apDiff(vR0, vR1) > 30;
  var apBlueOn = apDiff(vB0, vB1) > 30;
  // 这张 fixture 上「红」是边框主色 ⇒ 被当成背景，「蓝」那半才是 limb ⇒ 恰好一半（前景那半）叠上调色板色。
  // 判据按「哪半盖住了」而不是写死蓝半：哪一半被当背景由 dominantBorderColor 的量化桶决定
  var apTintHit = (a, b) => apDiff(a, b) > 30 && apNear(b, apTint(a));
  check(apTintHit(vR0, vR1) !== apTintHit(vB0, vB1),
    `开角色表视图：恰好前景那半叠上调色板色（红半 ${vR0}→${vR1} / 蓝半 ${vB0}→${vB1}）`);

  // ── 画笔涂 limb（Mask 开）：新加一块空 limb（`.ed-sheet-add` 自动选中它）⇒ 涂哪里都会让它像素数变多 ──
  var apPaint = [940, 590];
  await clickSel(".ed-sheet-add");
  await apToggle(".ed-sheet-mask", true);
  var apPx0 = await apActivePx();
  await drag(worldToPage(apCr, [apPaint[0] - 30, apPaint[1]]), worldToPage(apCr, [apPaint[0] + 30, apPaint[1]]));
  var apPx1 = await apActivePx();
  check(apPx0 === 0 && apPx1 > 100, `画笔涂 limb（Mask 开）：新空 limb 的掩码像素 ${apPx0} → ${apPx1}`);

  // ── 画笔标背景（Mask 关）+ 背景视图：那一块被涂成白色（Mark Background；叠加层是 85% 不透明度） ──
  await apToggle(".ed-sheet-mask", false);
  await apPick(".ed-sheet-viewsel", "background");
  await drag(worldToPage(apCr, [apPaint[0] - 30, apPaint[1]]), worldToPage(apCr, [apPaint[0] + 30, apPaint[1]]));
  var apBg = await pixelAt(worldToPage(apCr, apPaint));
  check(apBg[0] > 200 && apBg[1] > 150 && apBg[2] > 180, `Mask 关 + 背景视图：涂过的那块是背景白（像素 ${apBg}）`);

  // ── 应用部件：三角形按 limb 重排进 .mdl，画面不变 ──
  await apPick(".ed-sheet-viewsel", "foreground");
  await clickSel(".ed-sheet-view"); // 关掉角色表叠加层，之后按真实渲染比像素
  var apRealR = await pixelAt(apRed);
  var apRealB = await pixelAt(apBlue);
  // 应用前的那份盘上索引（不能用更早读到的 mC：中途还翻过格子，翻转会改变每个顶点出现的次数）
  var mPre = apMdl(apDisk(await saveLoose()));
  var apIdxBefore = Array.from(mPre.indices);
  var apRcApply = await h.readyCount();
  await clickSel(".ed-sheet-apply");
  await h.waitRemount(apRcApply);
  await apPins();
  apCr = await h.canvasRect();
  check(apDiff(await pixelAt(apRed), apRealR) <= 8 && apDiff(await pixelAt(apBlue), apRealB) <= 8, "应用部件后画面逐像素不变（只重排三角形）");
  var dF = apDisk(await saveLoose());
  var mF = apMdl(dF);
  check(mF.indexCount === mPre.indexCount, `应用部件不增删索引（${mPre.indexCount} → ${mF.indexCount}）`);
  /** 三角形集合（每个三角形的三个下标排序后归一，再整体排序）——重排不该改变它 */
  var apTris = (idx) => {
    const t = [];
    for (let i = 0; i + 2 < idx.length; i += 3) t.push([idx[i], idx[i + 1], idx[i + 2]].sort((a, b) => a - b).join("_"));
    return t.sort().join("|");
  };
  check(apTris(Array.from(mF.indices)) === apTris(apIdxBefore), "应用部件只重排三角形（三角形集合逐项相同）");
  var apParts = mF.parts ?? [];
  var apCovered = apParts.reduce((s, p) => s + p.size, 0);
  check(
    apParts.length >= 1 && apCovered === mF.indexCount && apParts[0].start === 0 && apParts.every((p, i) => i === 0 || p.start === apParts[i - 1].start + apParts[i - 1].size),
    `盘上部件表首尾相接且恰好铺满索引表（${apParts.length} 块：${apParts.map((p) => `${p.id}@${p.start}+${p.size}`).join(" ")}）`,
  );
  check(dF.json?.puppetWarp?.limbs?.count >= 1, `盘上模型 json 记着角色表分割（limbs.count = ${dF.json?.puppetWarp?.limbs?.count}）`);
  check(Buffer.compare(fs.readFileSync(path.join(dF.dir, "materials/editor/stripe.png")), fs.readFileSync(stripePath)) === 0, "源图仍是逐字节原图（几何与部件都没动贴图）");

  // ── 存库重开：几何创作态（Padding / 细分 / 切片 / 拓扑 / 锁）全读回来 ──
  await reopen(apIdA);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length >= 1`, 90000);
  await waitFor(`/首帧就绪|First frame ready/.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  await click(await h.rowCenter("stripe"));
  var apOpen = await waitFor(`!!document.querySelector('.ed-warp .ed-warp-open')`, 40000).then(() => true, () => false);
  if (!apOpen) {
    var apTree = await h.treeNames();
    var apGroups = await ev(`[...document.querySelectorAll('#ed-inspector .ed-insp-group .ed-insp-title')].map((d) => d.textContent).join(' | ')`);
    var apSelName = await h.selectedName();
    var apImg = apDisk(apIdA);
    const keys = apImg.json ? Object.keys(apImg.json).join(",") : "(没有模型 json)";
    check(false, `重开后找不到「进入操控变形」：树 [${apTree}] 选中「${apSelName}」/ 分组 [${apGroups}] / obj.image ${apImg.obj?.image} / json 键 [${keys}] / 页面错误 [${(await h.errorLines()).join(" ; ")}]`);
  }
  await clickSel(".ed-warp-open");
  await apPins();
  apCr = await h.canvasRect();
  check((await apVal(".ed-geom-pad")) === "40" && (await apVal(".ed-geom-sub")) === "2" && (await apVal(".ed-geom-cols")) === "32",
    `重开：Padding ${await apVal(".ed-geom-pad")} / 细分 ${await apVal(".ed-geom-sub")} / 基础格数 ${await apVal(".ed-geom-cols")} 读回来`);
  check((await ev(`document.querySelector('#ed-inspector .ed-geom-lock').checked`)) === true, "重开：Lock geometry 读回来");
  var apDiskR = apDisk(apIdA);
  check(
    (apDiskR.json?.puppetWarp?.geometry?.sliceX ?? []).length === 1 && (apDiskR.json?.puppetWarp?.geometry?.topology?.flips ?? []).length === 1,
    "重开：切片线与翻转格子都还在盘上（geometry.sliceX / topology.flips 非空）",
  );

  var apErrs = await h.errorLines();
  check(apErrs.length === 0, `几何与角色表全程控制台无错误${apErrs.length ? `：${apErrs.slice(0, 2).join(" / ")}` : ""}`);
  } catch (err) { await hlAbort("AP", apName, err); }
}

await geomE2E();

/**
 * AQ. 骨架与权重（P2）：新建骨架 → 打点建骨 / 命名 / 父子 → 应用（MDLS + 每顶点 4 槽权重）→
 * 涂抹 / 平滑 / 孤岛混合 → 转动预览 → 绘制序 → 存库重开。
 * 判据 = 盘上 .mdl（引擎自己的 mdl-parse 读回骨名 / meta / 蒙皮槽）+ CDP 截图的真实像素。
 */
async function skelE2E() {
  var aqName = "AQ. 骨架与权重（P2：骨架 → 打点建骨 → 应用 → 涂抹 → 平滑 / 孤岛 → 绘制序 → 重开）";
  section(aqName);
  if (hlState.dead) hlSkip("AQ", aqName); else try {
  var parseMDL = (await imp("renderer/vendor/we-scene/render/mdl-parse.js")).parseMDL;
  /** 盘上「stripe」层的模型 json（+ 目录 / 场景对象），与 AO / AP 段同法 */
  var aqDisk = (id) => {
    const dir = path.join(lib, id);
    const sc = JSON.parse(fs.readFileSync(path.join(dir, "scene.json"), "utf8"));
    const obj = (sc.objects ?? []).find((o) => o.name === "stripe") ?? (sc.objects ?? [])[0];
    return { dir, sc, obj, json: obj ? JSON.parse(fs.readFileSync(path.join(dir, String(obj.image)), "utf8")) : null };
  };
  var aqMdl = (d) => parseMDL(new Uint8Array(fs.readFileSync(path.join(d.dir, d.json.puppet))));
  var aqEl = (sel) => `document.querySelector('#ed-inspector ${sel}')`;
  var aqHas = async (sel) => (await ev(`!!document.querySelector('${sel}')`)) === true;
  var aqVal = (sel) => ev(`(() => { const el = ${aqEl(sel)}; return el ? String(el.value) : null; })()`);
  var aqSet = (sel, v) => ev(`(() => { const el = ${aqEl(sel)}; if (!el) return false; el.value = '${v}'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  var aqToggle = (sel, on) => ev(`(() => { const el = ${aqEl(sel)}; if (!el) return false; el.checked = ${on ? "true" : "false"}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  var aqPick = (sel, v) => ev(`(() => { const el = ${aqEl(sel)}; if (!el) return false; el.value = '${v}'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  var aqDiff = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
  var aqNth = (sel, i, evt = "click") => ev(`(() => { const el = document.querySelectorAll('${sel}')[${i}]; if (!el) return false; el.${evt}(); return true; })()`);
  /** 某个分组里的 note 文本数组（骨架 / 权重面板用 note 报数） */
  var aqNotes = (cls) => ev(`[...document.querySelectorAll('#ed-inspector .${cls} .ed-note')].map((d) => d.textContent)`);
  var aqLogTail = (n = 4) => ev(`[...document.querySelectorAll('#ed-con-body > div')].slice(-${n}).map((d) => d.textContent).join(' ⏎ ')`);
  /** #ed-overlay 叠加层上该页面坐标附近 n×n 里 alpha 最大的像素（与 AP 段同一套判法） */
  var aqOverlay = (pt, n = 5) => ev(`(() => {
    const cv = document.querySelector('#ed-overlay');
    const r = cv.getBoundingClientRect();
    const k = cv.width / r.width;
    const x = Math.round((${pt[0]} - r.left) * k);
    const y = Math.round((${pt[1]} - r.top) * k);
    const h = ${n} >> 1;
    const d = cv.getContext('2d').getImageData(x - h, y - h, ${n}, ${n}).data;
    let best = [0, 0, 0, 0];
    for (let i = 0; i < d.length; i += 4) if (d[i + 3] > best[3]) best = [d[i], d[i + 1], d[i + 2], d[i + 3]];
    return best;
  })()`);
  /** 叠加层上按颜色找骨点（蓝 = 未选中骨；黄 = 选中骨 / 钉子，都是同一块画布上的页坐标范围） */
  var aqScanBones = () => ev(`(() => {
    const cv = document.querySelector('#ed-overlay');
    const r = cv.getBoundingClientRect();
    const k = cv.width / r.width;
    const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    const acc = { blue: 0, yellow: 0, bx0: 1e9, by0: 1e9, bx1: -1e9, by1: -1e9, yx0: 1e9, yy0: 1e9, yx1: -1e9, yy1: -1e9 };
    for (let y = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++) {
      const i = (y * cv.width + x) * 4;
      if (d[i + 3] < 120) continue;
      const R = d[i], G = d[i + 1], B = d[i + 2];
      const px = x / k + r.left, py = y / k + r.top;
      if (B > 150 && B > R + 40 && G > 120) {
        acc.blue++;
        if (px < acc.bx0) acc.bx0 = px; if (px > acc.bx1) acc.bx1 = px;
        if (py < acc.by0) acc.by0 = py; if (py > acc.by1) acc.by1 = py;
      } else if (R > 180 && G > 150 && B < 150 && R > B + 60) {
        acc.yellow++;
        if (px < acc.yx0) acc.yx0 = px; if (px > acc.yx1) acc.yx1 = px;
        if (py < acc.yy0) acc.yy0 = py; if (py > acc.yy1) acc.yy1 = py;
      }
    }
    return acc;
  })()`);
  var aqPins = () => waitFor(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length === 9`, 60000);
  /** 面板按钮点了才算数：元素不在就记一条 ✗，别让 clickSel 抛异常把整段判据打断 */
  var aqClick = async (sel, what) => {
    if (!(await aqHas(sel))) {
      check(false, `${what}：面板里没有 ${sel}`);
      return false;
    }
    await clickSel(sel);
    return true;
  };

  /** 写盘 → 等重挂 → 钉子回来（P2 的每一次写都换一份新 slug 的 .mdl） */
  var aqApply = async (sel) => {
    const rc = await h.readyCount();
    if (!(await aqHas(sel))) {
      check(false, `写回按钮不存在：${sel}`);
      return h.canvasRect();
    }
    await clickSel(sel);
    await h.waitRemount(rc);
    await aqPins();
    return h.canvasRect();
  };
  /** 三角形成员集合（每三个下标排序后归一，再整体排序）——重排绘制序不该改变它 */
  var aqTris = (idx) => {
    const t = [];
    for (let i = 0; i + 2 < idx.length; i += 3) t.push([idx[i], idx[i + 1], idx[i + 2]].sort((a, b) => a - b).join("_"));
    return t.sort().join("|");
  };
  /** 权重不变量：4 槽、每顶点 Σ>0、骨号都落在 [0, bones) */
  var aqSkinOk = (m) => {
    const vc = m.vertexCount;
    let zero = 0;
    let bad = 0;
    for (let v = 0; v < vc; v++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        const w = m.weights[v * 4 + k];
        if (!Number.isFinite(w) || w < 0) bad++;
        sum += w;
        if (m.boneIdx[v * 4 + k] >= m.bones.length) bad++;
      }
      if (sum <= 1e-4) zero++;
    }
    return { zero, bad };
  };

  await gotoEditor();
  await clearLocalStore();
  await gotoEditor();
  await newBlank(BG);
  // 夹具：外圈 16px 实心蓝边（自动抠图需要一块与边框相连的纯色背景）+ 内部**大块非周期**图案
  //（骨架 / 权重的像素判据要看「网格动没动」：纯色图内部形变在像素上不可见，AQ 初版「转动预览 0px」
  // 就是被纯色图骗的；细棋盘格也不可靠 —— 周期 4px 的格子对几十像素的旋转会「同色对上」，又把真形变量成 0；
  // 整张纯棋盘格还会让 autoLimbs 找不到背景 ⇒ 一条 limb 都出不来、整段超时。故用「纯色边框 + 大块十字带 + 圆盘」）。
  // 文件名仍叫 stripe.png ⇒ 层名与 aqDisk 不用改。
  var aqPatternDir = path.join(tmpRoot, "aq-pattern");
  fs.mkdirSync(aqPatternDir, { recursive: true });
  var aqPatternPath = path.join(aqPatternDir, "stripe.png");
  var aqPW = 400;
  var aqPH = 200;
  var aqPM = 16;
  var aqPStride = aqPW * 3 + 1;
  var aqPRaw = Buffer.alloc(aqPStride * aqPH);
  for (let y = 0; y < aqPH; y++) {
    for (let x = 0; x < aqPW; x++) {
      const inside = x >= aqPM && x < aqPW - aqPM && y >= aqPM && y < aqPH - aqPM;
      const bandV = x >= 150 && x < 190;
      const bandH = y >= 78 && y < 112;
      const disc = (x - 318) * (x - 318) + (y - 62) * (y - 62) < 1156; // r = 34
      const c = !inside
        ? [40, 60, 220]
        : bandV || bandH
          ? [220, 40, 40]
          : disc
            ? [30, 30, 30]
            : [235, 235, 235];
      aqPRaw.set(c, y * aqPStride + 1 + x * 3);
    }
  }
  fs.writeFileSync(aqPatternPath, rgbPng(aqPW, aqPH, aqPRaw));
  await addImage(aqPatternPath);
  var aqRc = await h.readyCount();
  await clickSel(".ed-warp-make");
  await h.waitRemount(aqRc);
  await aqPins();
  var aqCr = await h.canvasRect();

  // ── 先跑一遍角色表：部件表只有它（或带 partOrder 的几何重建）能产出，绘制序要用 ──
  await clickSel(".ed-sheet-load");
  await waitFor(`!!document.querySelector('.ed-sheet .ed-sheet-auto')`, 30000);
  await clickSel(".ed-sheet-auto");
  await waitFor(`document.querySelectorAll('.ed-sheet-limbs .ed-fx-item').length >= 1`, 30000);
  await clickSel(".ed-sheet-add");
  await aqToggle(".ed-sheet-mask", true);
  await drag(worldToPage(aqCr, [910, 590]), worldToPage(aqCr, [970, 590]));
  await aqToggle(".ed-sheet-mask", false);
  var aqRcSheet = await h.readyCount();
  await clickSel(".ed-sheet-apply");
  await h.waitRemount(aqRcSheet);
  await aqPins();
  aqCr = await h.canvasRect();
  // 应用部件后 P1 会回到「几何」视图（写盘后 geomWriteSession 恢复 geomMode）⇒ 关掉它，让 P2 独占指针
  var aqGeomEt = await ev(`(() => { const el = document.querySelector('#ed-inspector .ed-geom-view'); return el ? el.dataset.et : null; })()`);
  if (aqGeomEt === "geo.viewOn") {
    await clickSel(".ed-geom-view");
    await waitFor(`document.querySelector('#ed-inspector .ed-geom-view').dataset.et === 'geo.view'`, 20000);
  }
  var aqBase = aqDisk(await saveLoose());
  var aqM0 = aqMdl(aqBase);
  check((aqM0.parts ?? []).length >= 2, `角色表已给出部件表（${(aqM0.parts ?? []).length} 块），绘制序才有东西可排`);

  // ── 两个分组：骨架 / 权重 ──
  check((await aqHas(".ed-skel .ed-skel-new")) && (await aqHas(".ed-wt .ed-wt-newskel")), "转木偶后骨架 / 权重两个分组都出现（P2）");
  check(/骨架|Skeleton/.test(await ev(`document.querySelector('.ed-skel .ed-insp-title').textContent`)), "骨架分组标题本地化");
  check(/权重|Weights/.test(await ev(`document.querySelector('.ed-wt .ed-insp-title').textContent`)), "权重分组标题本地化");
  var aqNotes0 = await aqNotes("ed-skel");
  check(/还没有骨|No bones yet/.test(aqNotes0[1] ?? ""), `还没有骨架时如实提示（${aqNotes0[1]}）`);
  var aqVerts = Number(((aqNotes0[0] ?? "").match(/\d+/g) ?? [])[1] ?? NaN);
  check(aqVerts === aqM0.vertexCount, `骨架摘要里的顶点数与盘上一致（面板 ${aqVerts} / .mdl ${aqM0.vertexCount}）`);
  check(/先建骨架再涂权重|Create a skeleton before painting/i.test((await aqNotes("ed-wt"))[0] ?? ""), "权重分组在没骨架时给出去处提示");

  // ── 新建骨架：默认 6 根（root / spine / 双臂 / 双腿），自动进骨架模式 ──
  if (await aqClick(".ed-skel-new", "新建骨架")) {
    await waitFor(`document.querySelectorAll('#ed-inspector .ed-skel-list .ed-skel-bone').length === 6`, 20000);
  }
  check((await ev(`document.querySelector('#ed-inspector .ed-skel-view').dataset.et`)) === "skel.viewOn", "「新建骨架」顺手进入骨架模式");
  var aqN1 = await aqNotes("ed-skel");
  check(/6 根|6 bones/.test(aqN1[0] ?? ""), `默认骨架 6 根（${aqN1[0]}）`);
  check(/根骨|root/i.test(aqN1[1] ?? ""), "有骨架后提示第 1 根是根骨 / 怎么改父级");
  check(/骨骼列表|Bones/i.test(aqN1[2] ?? "") && (await ev(`document.querySelectorAll('#ed-inspector .ed-skel-bone')[0].textContent`)) === "1. root", `骨列表按序号列出（第 1 根是 root；注记「${aqN1[2]}」）`);
  // 骨点画在默认骨架的位置上（模型 → 图像：图像中心 = 世界 960,590；root (0,-50) / arm L (-80,60)）
  var aqArmPt = worldToPage(aqCr, [880, 530]);
  var aqORoot = await aqOverlay(worldToPage(aqCr, [960, 640]));
  var aqBones = await aqScanBones();
  check(aqORoot[3] > 120 && aqORoot[0] > 150 && aqORoot[0] > aqORoot[2], `骨架叠加层在根骨位置画出选中骨（黄的，像素 ${aqORoot}）`);
  check(aqBones.blue >= 20 && aqBones.bx1 - aqBones.bx0 > 20 && aqBones.by1 - aqBones.by0 > 15, `骨架叠加层画出多根未选中骨点（蓝像素 ${aqBones.blue}，页范围 ${Math.round(aqBones.bx0)},${Math.round(aqBones.by0)}–${Math.round(aqBones.bx1)},${Math.round(aqBones.by1)}；arm L 预测 ${aqArmPt.map((v) => Math.round(v))}）`);

  // ── 选中 + 改名 ──
  await aqNth("#ed-inspector .ed-skel-bone", 1);
  await waitFor(`(document.querySelector('#ed-inspector .ed-skel-name') || {}).value === 'spine'`, 20000);
  await aqSet(".ed-skel-name", "spine");
  check((await aqVal(".ed-skel-name")) === "spine" && /^2\. spine$/.test(await ev(`document.querySelectorAll('#ed-inspector .ed-skel-bone')[1].textContent`)), "改名写回骨列表（第 2 根 → spine）");
  check(/改名|renamed/i.test(await aqLogTail(2)), "改名写日志");

  // ── 打点建骨：待命后点画布两次（先选中 spine ⇒ 新骨挂到 spine 下），画面与层选择都不许被动 ──
  var aqRcBones = await h.readyCount();
  if (await aqClick(".ed-skel-arm", "打点建骨")) {
    check((await ev(`document.querySelector('#ed-inspector .ed-skel-arm').classList.contains('is-arm')`)) === true, "「打点建骨」进入待命态（按钮高亮）");
    await click(worldToPage(aqCr, [900, 620])); // 模型 (-60,-30)
    await click(worldToPage(aqCr, [860, 590])); // 模型 (-100,0)
    await waitFor(`document.querySelectorAll('#ed-inspector .ed-skel-list .ed-skel-bone').length === 8`, 20000);
  }
  var aqNewTitle = await ev(`document.querySelectorAll('#ed-inspector .ed-skel-bone')[6].title`);
  check(/spine/.test(aqNewTitle ?? ""), `打点建骨连到选中骨下（第 7 根的父级：${aqNewTitle}）`);
  check((await h.selectedName()) === "stripe", "画布上打点建骨不改层选择（骨架模式吞掉了这一次 click）");
  check((await h.readyCount()) === aqRcBones, "打点建骨不重挂场景（点击没被手柄 / 钉子抢走）");

  // ── 应用骨架：写 MDLS（骨名 + 父子 + pw 参数）并顺手重算 4 槽权重 ──
  // 采样点铺在模型四角与上下边（远离骨点 / 钉子 / 父子连线），并且**隐藏 #ed-overlay 再截图**：
  // 这条判的是「网格本身有没有动」。写盘后钉子手柄会从 3×3 网格跳到骨位置，叠加层混进来量不准
  //（初版就是这么量出 128px 的假差）。
  var aqSkinPix = [[800, 515], [1120, 515], [800, 665], [1120, 665], [960, 520], [960, 660]];
  /** 藏 / 显叠加层：inline 之外再挂一张 `!important` 样式表（只藏 inline 时实测仍有假差，见 AQ 正对照） */
  var aqHideOverlay = (hide) => ev(`(() => {
    let st = document.getElementById('aq-hide-overlay');
    if (${hide} && !st) {
      st = document.createElement('style');
      st.id = 'aq-hide-overlay';
      st.textContent = '#ed-overlay{visibility:hidden !important}';
      document.head.appendChild(st);
    }
    if (!${hide} && st) st.remove();
    const el = document.querySelector('#ed-overlay');
    if (el) el.style.visibility = ${hide} ? 'hidden' : '';
    return true;
  })()`);
  var aqMeshPix = async (pts) => {
    await aqHideOverlay(true);
    const out = [];
    for (const p of pts) out.push(await pixelAt(worldToPage(aqCr, p)));
    await aqHideOverlay(false);
    return out;
  };
  // 正对照：根骨那里本来画着骨点（选中黄 / 未选蓝），藏起来后像素必须变 —— 否则量的是叠加层不是网格。
  var aqRootPt = worldToPage(aqCr, [960, 640]);
  var aqRootShow = await pixelAt(aqRootPt);
  var aqRootHide = (await aqMeshPix([[960, 640]]))[0];
  check(aqDiff(aqRootShow, aqRootHide) >= 20, `量网格前把叠加层藏起来（根骨 ${aqRootShow.join("/")} → ${aqRootHide.join("/")}）`);
  // ── 临时诊断（定位「应用骨架动了画面」）：盘上模型前后对比 + 沿横线扫色 ──
  var aqAabbOf = (m) => {
    const p = m.positions;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i + 2 < p.length; i += 3) {
      if (p[i] < x0) x0 = p[i];
      if (p[i] > x1) x1 = p[i];
      if (p[i + 1] < y0) y0 = p[i + 1];
      if (p[i + 1] > y1) y1 = p[i + 1];
    }
    return `${Math.round(x0)},${Math.round(y0)}..${Math.round(x1)},${Math.round(y1)}`;
  };
  var aqMdlNote = (m, d) =>
    `${m.bones.length} 骨[${m.bones.map((b) => b.name).join(",")}] / ${m.vertexCount} 顶点 / AABB ${aqAabbOf(m)} / ` +
    `obj ${d.obj?.width ?? "?"}×${d.obj?.height ?? "?"} ${d.obj?.origin ?? "?"} scale ${d.obj?.scale ?? "?"} / ` +
    `静态姿势 ${m.staticPoseAt ?? "?"} / 片段 ${(m.animations ?? []).length}`;
  var aqLinePts = [];
  for (let x = 720; x <= 1200; x += 20) aqLinePts.push([x, 560]);
  for (let x = 720; x <= 1200; x += 20) aqLinePts.push([x, 660]);
  var aqLine = async (pts) => {
    const cs = await aqMeshPix(pts);
    return cs.map((c) => (c[0] > 200 && c[1] > 200 ? "W" : c[0] > 150 && c[1] < 120 ? "R" : c[2] > 150 && c[0] < 120 ? "B" : c[0] < 90 && c[2] > 90 && c[2] < 210 ? "g" : ".")).join("");
  };
  var aqDPre = aqDisk(await saveLoose());
  var aqMPre = aqMdl(aqDPre);
  var aqPreLine = await aqLine(aqLinePts);
  console.log(`  · 应用前：${aqMdlNote(aqMPre, aqDPre)}；画面 ${aqPreLine}`);
  var aqCrBefore = aqCr;
  var aqPixBefore = await aqMeshPix(aqSkinPix);
  aqCr = await aqApply(".ed-skel-apply");
  var aqId = await saveLoose();
  var aqD1 = aqDisk(aqId);
  var aqM1 = aqMdl(aqD1);
  check(aqM1.bones.length === 8, `8 根骨写进 MDLS（${aqM1.bones.map((b) => b.name).join(" ")}）`);
  check(/spine/.test(aqM1.bones.map((b) => b.name).join(",")) && aqM1.bones[1].parent === 0, `骨名与父子关系都落了盘（spine 的父级 = ${aqM1.bones[1].parent}）`);
  var aqMetaOk = 0;
  for (const bm of aqM1.boneMeta) {
    const meta = JSON.parse(bm.meta || "{}");
    if (meta.pw && meta.pw.stiffness === 0.5 && meta.pw.damping === 0.2) aqMetaOk++;
  }
  check(aqMetaOk === 8, `物理参数写进每根骨 meta 的 pw 键（${aqMetaOk}/8：stiffness 0.5 / damping 0.2）`);
  var aqInv1 = aqSkinOk(aqM1);
  check(aqInv1.bad === 0 && aqInv1.zero === 0, `应用骨架顺手给出每顶点 4 槽权重（异常 ${aqInv1.bad} / 全零 ${aqInv1.zero}）`);
  check(aqD1.json?.puppetWarp?.skeleton?.bones?.length === 8 && aqD1.json.puppetWarp.skeleton.bones.some((b) => b.name === "spine"), "模型 json 记着骨架（puppetWarp.skeleton.bones）");
  // 骨表 10 → 8：旧 MDLA 轨道的骨号整批失效（removeMdlClip 有「首个不许删」的保护，杀不掉单片段木偶的片段）
  check((aqM1.animations ?? []).length === 0, `骨表换了就把盘上片段整批作废（片段 ${(aqM1.animations ?? []).length}）`);
  var aqPixAfter = await aqMeshPix(aqSkinPix);
  var aqMaxSkin = Math.max(...aqSkinPix.map((_, i) => aqDiff(aqPixBefore[i], aqPixAfter[i])));
  var aqCrMoved = Math.abs(aqCrBefore.left - aqCr.left) > 0.5 || Math.abs(aqCrBefore.top - aqCr.top) > 0.5 ||
    Math.abs(aqCrBefore.width - aqCr.width) > 0.5 || Math.abs(aqCrBefore.height - aqCr.height) > 0.5;
  var aqPostLine = await aqLine(aqLinePts);
  console.log(`  · 应用后：${aqMdlNote(aqM1, aqD1)}；画面 ${aqPostLine}`);
  // 再应用一次（幂等）：写盘 → 重挂的噪声地板；顺带确认「骨表没变就不动盘上片段」这条分支不误伤画面
  aqCr = await aqApply(".ed-skel-apply");
  var aqPixAgain = await aqMeshPix(aqSkinPix);
  var aqMaxAgain = Math.max(...aqSkinPix.map((_, i) => aqDiff(aqPixAfter[i], aqPixAgain[i])));
  check(aqMaxAgain <= 8, `再应用一次骨架画面也不动（重挂→重挂 最大像素差 ${aqMaxAgain}）`);
  aqD1 = aqDisk(await saveLoose());
  aqM1 = aqMdl(aqD1);
  check(aqMaxSkin <= 8, `应用骨架不动画面（隐藏叠加层后最大像素差 ${aqMaxSkin}；画布矩形${aqCrMoved ? `变了 ${Math.round(aqCrBefore.left)},${Math.round(aqCrBefore.top)} ${Math.round(aqCrBefore.width)}×${Math.round(aqCrBefore.height)} → ${Math.round(aqCr.left)},${Math.round(aqCr.top)} ${Math.round(aqCr.width)}×${Math.round(aqCr.height)}` : "没变"}；采样 ${aqPixBefore.map((c, i) => `${c.join("/")}→${aqPixAfter[i].join("/")}`).join(" ")}）`);


  // ── 权重面板：8 根目标骨 / 全部有 4 槽权重 / 孤岛数 ──
  var aqTargets = await ev(`document.querySelectorAll('#ed-inspector .ed-wt-target option').length`);
  check(aqTargets === 8, `权重面板按盘上骨架列出目标骨（${aqTargets} 项）`);
  var aqNote1 = (await aqNotes("ed-wt"))[0] ?? "";
  check(/未涂 0|0 unweighted/.test(aqNote1), `应用骨架后每个顶点都有权重（${aqNote1}）`);
  check((await aqHas(".ed-wt .ed-wt-part")) && (await aqHas(".ed-wt .ed-wt-front")), "权重面板列出部件表与「移到最前」（部件表已落盘）");

  // ── 涂抹权重：目标骨 2 + 沿一条线拖笔 → 日志 + 落盘后骨号真的多出来 ──
  if (await aqClick(".ed-wt-paint", "开始涂权重")) {
    await waitFor(`document.querySelector('#ed-inspector .ed-wt-paint').dataset.et === 'wt.paintOn'`, 20000);
  }
  await aqPick(".ed-wt-target", "2");
  var aqSlots2Before = Array.from(aqM1.boneIdx).filter((v) => v === 2).length;
  await drag(worldToPage(aqCr, [900, 590]), worldToPage(aqCr, [1030, 590]));
  var aqPaintLog = await aqLogTail(2);
  check(/涂抹骨|Painted bone/i.test(aqPaintLog), `涂抹写出日志（${aqPaintLog.slice(0, 90)}）`);
  await aqClick(".ed-wt-smooth", "平滑全部权重");
  check(/平滑|Smoothed/i.test(await aqLogTail(2)), "「平滑全部权重」写出日志");
  await aqClick(".ed-wt-blend", "孤岛混合");
  check(/孤岛|island/i.test(await aqLogTail(2)), "「孤岛混合」写出日志");
  aqCr = await aqApply(".ed-wt-apply");
  var aqD2 = aqDisk(await saveLoose());
  var aqM2 = aqMdl(aqD2);
  var aqSlots2After = Array.from(aqM2.boneIdx).filter((v) => v === 2).length;
  check(aqSlots2After > aqSlots2Before, `涂抹进了 .mdl：骨号 2 的蒙皮槽 ${aqSlots2Before} → ${aqSlots2After}（笔刷把目标骨挤进 4 槽）`);
  var aqInv2 = aqSkinOk(aqM2);
  check(aqInv2.bad === 0 && aqInv2.zero === 0, `涂抹 + 平滑 + 孤岛混合后权重仍合法（异常 ${aqInv2.bad} / 全零 ${aqInv2.zero}）`);
  check(aqD2.json?.puppetWarp?.weights !== undefined, "模型 json 记着权重状态（puppetWarp.weights）");

  // ── 转动预览：只动引擎姿势不写盘；重置姿势回到绑定姿势 ──
  // 同样隐藏叠加层量网格（夹具内部是大块非周期图案 ⇒ 形变一定改像素）。
  // 目标骨选**根骨**：转根骨会带动整条父链（每个顶点的骨都挂在它下面），采样点不必正好落在某个 island 里。
  await aqPick(".ed-wt-target", "0");
  var aqPose = [];
  for (let px = 800; px <= 1120; px += 80) for (let py = 520; py <= 660; py += 70) aqPose.push([px, py]);
  var aqPose0 = await aqMeshPix(aqPose);
  var aqPoseSet = await aqSet(".ed-wt-pose", 120);
  check(aqPoseSet === true, "权重面板有「转动预览」滑杆（.ed-wt-pose）");
  var aqPose1 = await aqMeshPix(aqPose);
  var aqPoseMax = Math.max(...aqPose.map((_, i) => aqDiff(aqPose0[i], aqPose1[i])));
  check(aqPoseMax > 25, `转动预览当场把画面转起来（最大像素差 ${aqPoseMax}，不写盘；${aqPose.map((p, i) => `${p.join(",")} ${aqPose0[i].join("/")}→${aqPose1[i].join("/")}`).join(" ")}）`);
  await aqClick(".ed-wt-poserest", "重置姿势");
  var aqPose2 = await aqMeshPix(aqPose);
  var aqPoseBack = Math.max(...aqPose.map((_, i) => aqDiff(aqPose0[i], aqPose2[i])));
  check(aqPoseBack <= 8, `重置姿势回到绑定姿势（最大像素差 ${aqPoseBack}）`);

  // ── 显示深度序：叠加层按部件绘制序着色（面板同时如实说明本机看不出前后） ──
  await aqClick(".ed-wt-depth", "显示深度序");
  check((await ev(`document.querySelector('#ed-inspector .ed-wt-depth').classList.contains('is-arm')`)) === true, "「显示深度序」进入待命态");
  check(/WE 侧生效|effective on the WE side/i.test((await aqNotes("ed-wt")).join(" ")), "面板如实标注深度序只在 WE 侧生效");
  await aqClick(".ed-wt-depth", "关掉显示深度序");

  // ── 移到最前：索引表按新绘制序重排（索引顺序变、三角形集合与部件表不变） ──
  var aqPartsN = await ev(`document.querySelectorAll('#ed-inspector .ed-wt-part option').length`);
  check(aqPartsN >= 2, `部件选择列出全部部件（${aqPartsN} 块）`);
  var aqIdxBefore2 = Array.from(aqM2.indices);
  var aqFrontId = aqM2.parts[0].id;
  await aqPick(".ed-wt-part", "0"); // 第 0 块 => 整段搬到索引表末尾（已经在最后的部件搬了 = 无操作）
  aqCr = await aqApply(".ed-wt-front");
  var aqD3 = aqDisk(await saveLoose());
  var aqM3 = aqMdl(aqD3);
  var aqIdxAfter2 = Array.from(aqM3.indices);
  var aqMoved = aqIdxBefore2.some((v, i) => v !== aqIdxAfter2[i]);
  var aqPartsAfter2 = aqM3.parts ?? [];
  var aqTail = aqPartsAfter2[aqPartsAfter2.length - 1];
  // 引擎解析器给的部件只有 id / start / size，**没有 offset**（draw_order_offset 只有写侧知道），
  // 所以这里只判「末块就是被点那块」；offset 抬高由离线 SKEL 段用 MdlPart 本体单测。
  check(
    aqMoved && aqM3.indexCount === aqM2.indexCount && aqTris(aqIdxAfter2) === aqTris(aqIdxBefore2) &&
      aqTail && aqTail.id === aqFrontId,
    `「移到最前」把该部件的索引区间整段搬到表尾（索引顺序变了=${aqMoved} / 索引数 ${aqM2.indexCount}→${aqM3.indexCount} / 三角形集合不变 / 末块 #${aqTail ? aqTail.id : "?"} 就是 #${aqFrontId}）`,
  );
  var aqParts3 = aqM3.parts ?? [];
  check(
    aqParts3.length >= 2 && aqParts3.reduce((s, p) => s + p.size, 0) === aqM3.indexCount && aqParts3[0].start === 0 &&
      aqParts3.every((p, i) => i === 0 || p.start === aqParts3[i - 1].start + aqParts3[i - 1].size),
    `重排后部件表仍首尾相接铺满索引表（${aqParts3.map((p) => `${p.id}@${p.start}+${p.size}`).join(" ")}）`,
  );

  // ── 存库重开：骨架与权重都读回来 ──
  await reopen(aqId);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length >= 1`, 90000);
  await waitFor(`/首帧就绪|First frame ready/.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  await click(await h.rowCenter("stripe"));
  var aqOpen = await waitFor(`!!document.querySelector('.ed-warp .ed-warp-open')`, 40000).then(() => true, () => false);
  if (!aqOpen) {
    check(false, `重开后找不到「进入操控变形」：树 [${await h.treeNames()}] / 页面错误 [${(await h.errorLines()).join(" ; ")}]`);
  }
  await clickSel(".ed-warp-open");
  await aqPins();
  var aqNotesR = await aqNotes("ed-skel");
  check(/8 根|8 bones/.test(aqNotesR[0] ?? ""), `重开：8 根骨读回来（${aqNotesR[0]}）`);
  check(/2\. spine/.test((await ev(`[...document.querySelectorAll('#ed-inspector .ed-skel-bone')].map((b) => b.textContent).join(" | ")`)) ?? ""), "重开：骨名读回来（第 2 根还是 spine）");
  check((await ev(`document.querySelectorAll('#ed-inspector .ed-wt-target option').length`)) === 8, "重开：权重面板认出盘上 8 骨（骨数对得上，盘上权重可直接用）");
  var aqDR = aqDisk(aqId);
  check(
    aqDR.json?.puppetWarp?.skeleton?.bones?.length === 8 && aqDR.json?.puppetWarp?.weights !== undefined,
    "重开：盘上骨架与权重状态都还在（skeleton.bones / weights）",
  );
  var aqMR = aqMdl(aqDR);
  var aqSlotsR = Array.from(aqMR.boneIdx).filter((v) => v === 2).length;
  check(aqSlotsR === aqSlots2After, `重开：涂抹过的权重没变（骨号 2 的蒙皮槽 ${aqSlotsR}）`);

  var aqErrs = await h.errorLines();
  check(aqErrs.length === 0, `骨架与权重全程控制台无错误${aqErrs.length ? `：${aqErrs.slice(0, 2).join(" / ")}` : ""}`);
  } catch (err) { await hlAbort("AQ", aqName, err); }
}

/**
 * AP. 透明层（M5 补 A12b）：自定义尺寸的空效果画布 —— 加 600×400 透明层 → 挂「颜色叠加」→
 * 效果只在该矩形内出帧、矩形外背景不动 → 撤销 / 重做 → 用检视器改成 800×300（宽了 / 矮了各一个探针）
 * → 存库重开出帧一致（改后的尺寸也在盘上生效）。
 * 判据 = 盘上 scene.json 的 image / size / copybackground 三件套 + CDP 截图的真实像素：
 * 尺寸真的当效果画布用（不是 0×0 死层、也不是整屏），copybackground:false 让输入保持透明。
 * 像素判据一律先藏掉 #ed-overlay：选中态的覆盖层画在正片之上，会把整片读数染蓝（见 CASEBOOK）。
 */
async function alphaE2E() {
  var apName = "AP. 透明层端到端（自定义尺寸空效果画布 → 挂效果只在该矩形内出帧 → 存库重开）";
  section(apName);
  if (hlState.dead && process.env.WE_E2E_FROM !== "AP") hlSkip("AP", apName); else try {
  var apDisk = (id) => {
    const dir = path.join(lib, id);
    const sc = JSON.parse(fs.readFileSync(path.join(dir, "scene.json"), "utf8"));
    return { dir, sc, objs: sc.objects ?? [] };
  };
  /** 对话框里敲尺寸（用户是敲数字；这里按 input 事件热更「添加」按钮的可用态） */
  var apSize = (w, hh) =>
    ev(`(() => {
      const W = document.querySelector('#alpha-w'), H = document.querySelector('#alpha-h');
      W.value = '${w}'; W.dispatchEvent(new Event('input', { bubbles: true }));
      H.value = '${hh}'; H.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
  /** 走完整交互：点工具栏「透明层」→ 对话框 → 填尺寸 → 添加 → 等重挂；返回对话框打开时的默认尺寸 */
  var apAdd = async (w, hh) => {
    const rc = await h.readyCount();
    await clickSel("#ly-add-alpha");
    await waitFor(`!!document.querySelector('#alpha-dlg')?.open`, 20000);
    const def = await ev(`[document.querySelector('#alpha-w').value, document.querySelector('#alpha-h').value]`);
    await apSize(w, hh);
    await clickSel("#alpha-ok");
    await h.waitRemount(rc);
    return def;
  };
  var apFx = async (js) => {
    const r0 = await h.readyCount();
    await ev(`(() => { ${js}; return true; })()`);
    await h.waitRemount(r0);
  };
  var apAddFx = (id) => apFx(`const s = document.querySelector('#fx-add'); s.value = '${id}'; s.dispatchEvent(new Event('change', { bubbles: true }))`);
  var apSetFx = (i, param, value) =>
    apFx(`const el = document.querySelector('.ed-fx-item[data-fx-index="${i}"] input[data-param="${param}"]'); el.value = '${value}'; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  /** 引擎装配出来的透明层状态：像素读数的解释依据（solid / textureName / 效果 pass 数 / FBO 数 / 合成是否 additive） */
  var apDump = async (tag) => {
    const st = await ev(`(() => {
      const s = window.__scene;
      if (!s) return 'no __scene';
      const l = (s.layers || []).filter((x) => /composelayer/.test(String(x.image || '')));
      return JSON.stringify({ tag: '${tag}', n: l.length, layers: l.map((x) => ({
        id: x.id, img: x.image, solid: !!x.solid, tex: x.textureName || null, size: x.size, scale: x.scale,
        kids: (x.childIds || []).length, pt: !!x.passthrough, cb: x.copybackground, cbx: !!x.copybackgroundExplicit,
        cam: x.containerAlphaMeaningful === undefined ? 'undef' : !!x.containerAlphaMeaningful,
        eff: (x.effects || []).map((e) => ({ id: e.id, vis: e.visible, mat: (e.materialPasses || []).length, fbo: (e.fbos || []).length })),
      })) });
    })()`);
    console.log(`  · AP 状态[${tag}] ${st}`);
  };
  var apFxItems = async () =>
    ev(`JSON.stringify([...document.querySelectorAll('.ed-fx-item')].map((e) => ({
      id: e.dataset.fxId, idx: e.dataset.fxIndex,
      params: [...e.querySelectorAll('input,[select]')].map((i) => [i.dataset.param || i.type, i.value]),
    })))`);
  /** 检视器「效果画布尺寸」两个数字框：先揭出所在面板（隐藏面板里的控件照样能派事件，
   *  但先按工程口径露出来，跟 setInputs / clickSel 一个路子），再各派一次 change。 */
  var apResize = async (w, hh) => {
    const r0 = await h.readyCount();
    await ev(`(() => {
      const reveal = (el) => { const p = el?.closest('.ed-insp-panel[hidden]'); if (p) document.querySelector('.ed-insp-tab[data-tab="' + p.dataset.tab + '"]').click(); return el; };
      const set = (sel, v) => { const el = reveal(document.querySelector(sel)); el.value = String(v); el.dispatchEvent(new Event('change', { bubbles: true })); };
      set('.ed-container input[data-container="size-w"]', ${w});
      set('.ed-container input[data-container="size-h"]', ${hh});
      return true;
    })()`);
    await h.waitRemount(r0);
  };

  await gotoEditor();
  await clearLocalStore();
  await gotoEditor();
  await newBlank(BG);
  var apDef = await apAdd(600, 400);
  check(apDef[0] === "1920" && apDef[1] === "1080", `透明层对话框默认尺寸 = 场景分辨率（实得 ${apDef.join("×")}）`);
  var apTree = await h.treeNames();
  check(apTree.some((n) => /透明层|Transparent/.test(n)) && /透明层|Transparent/.test(await h.selectedName()), `加完即选中「透明层」（直接就能挂效果）（树 ${JSON.stringify(apTree)}，选中 ${JSON.stringify(await h.selectedName())}）`);
  check(await ev(`!!document.querySelector('.ed-fx') && !document.querySelector('#fx-add').disabled`), "选中透明层：检视器有「效果」分组（容器类可挂效果）");
  await apDump("加完未挂效果");

  // ── 盘上三件套：image 带 .json（引擎 BUILTIN_MODELS 是整串查表）、size、copybackground:false ──
  var apId = await saveLoose();
  var apD = apDisk(apId);
  var apObj = apD.objs.find((o) => /composelayer/.test(String(o.image || "")));
  check(!!apObj, `盘上有 composelayer 对象（实得 ${JSON.stringify(apD.objs.map((o) => o.image))}）`);
  check(
    apObj?.image === "models/util/composelayer.json" && apObj?.size === "600 400" && apObj?.copybackground === false,
    `盘上三件套：image=${apObj?.image} size=${apObj?.size} copybackground=${apObj?.copybackground}`,
  );
  check(apObj?.config === undefined, "不写 config.passthrough（直通会把背板当输入，就不是透明画布了）");

  // ── 像素：层尺寸就是效果画布 —— 矩形内出帧、矩形外背景不动 ──
  // 选中态的覆盖层（#ed-overlay）画在正片之上，会把读到的颜色整片染蓝；AK/T 两段也是先藏掉它再读像素。
  await ev("document.querySelector('#ed-overlay').style.visibility = 'hidden'");
  var apCr = await h.canvasRect();
  var apIn = worldToPage(apCr, [960, 540]); // 层中心（600×400 居中 ⇒ 世界 660..1260 × 340..740）
  var apEdge = worldToPage(apCr, [1250, 540]); // 右边缘内 10px
  var apOut = worldToPage(apCr, [1285, 540]); // 右边缘外 25px
  var apNoFxIn = await pixelAt(apIn);
  var apNoFxOut = await pixelAt(apOut);
  check(close(apNoFxIn, BG_RGB, 10) && close(apNoFxOut, BG_RGB, 10), `还没挂效果：透明层自己不画东西（层内 ${apNoFxIn} / 层外 ${apNoFxOut} vs 背景 ${BG_RGB}）`);
  await apAddFx("tint"); // 颜色叠加：缺省橙色 50%
  await apDump("挂 tint 后");
  var apFxList = await apFxItems();
  console.log(`  · AP 状态[效果面板] ${apFxList}`);
  var apHot = await pixelAt(apIn);
  var apHotEdge = await pixelAt(apEdge);
  var apOutAfter = await pixelAt(apOut);
  check(!close(apHot, BG_RGB, 12), `挂「颜色叠加」后层中心出帧（背景 ${BG_RGB} → ${apHot}）`);
  check(!close(apHotEdge, BG_RGB, 12), `右边缘内 10px 也在画布上（${apHotEdge}）`);
  check(close(apOutAfter, BG_RGB, 12), `右边缘外 25px 仍是背景色（画布尺寸 = 层尺寸，不是整屏）（${apOutAfter}）`);
  await apSetFx(0, "color", "#00ff00");
  await apSetFx(0, "amount", "1");
  await apDump("改绿后");
  console.log(`  · AP 状态[效果面板·改绿] ${await apFxItems()}`);
  var apGreen = await pixelAt(apIn);
  check(apGreen[1] > apGreen[0] && apGreen[1] > apGreen[2], `改绿色 / 强度 1：出帧跟着变（${apGreen}）`);

  // ── 撤销 / 重做：参数改动一步一档（结构编辑与参数改写入的是同一条历史） ──
  // 颜色与强度是两次写入 ⇒ 一次 ⌘Z 只退掉「强度 1」，颜色仍是绿（更淡的绿），层本身不动。
  var apRc = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(apRc);
  var apAfterUndo = await pixelAt(apIn);
  check(
    (await h.treeNames()).some((n) => /透明层|Transparent/.test(n)) && apAfterUndo[1] > apAfterUndo[0] && apAfterUndo[1] > apAfterUndo[2] && apAfterUndo[1] < apGreen[1] - 8,
    `⌘Z 退掉最后一步「强度」：层还在，绿色变淡（${apAfterUndo} vs ${apGreen}）`,
  );
  var apRc2 = await h.readyCount();
  await key("z", MOD.meta | MOD.shift);
  await h.waitRemount(apRc2);
  var apRedo = await pixelAt(apIn);
  check(close(apRedo, apGreen, 16), `⌘⇧Z 重做：出帧回到改后的绿色（${apRedo} vs ${apGreen}）`);

  // ── 生成之后还能改尺寸：检视器「效果画布尺寸」两个数字框 ──
  // 透明层在画面上是隐形的，看得见的只有这块 W×H；改宽 ⇒ 原来在矩形外的点进画布，
  // 改矮 ⇒ 原来在矩形内的点出画布。两个方向各一个探针，避免「只是重挂了一次」也能过。
  var apWide = worldToPage(apCr, [1290, 540]); // 600 宽（..1260）之外、800 宽（..1360）之内
  var apShort = worldToPage(apCr, [960, 720]); // 400 高（..740）之内、300 高（..690）之外
  var apBeforeWide = await pixelAt(apWide);
  var apBeforeShort = await pixelAt(apShort);
  check(close(apBeforeWide, BG_RGB, 12) && !close(apBeforeShort, BG_RGB, 12), `改尺寸前：右外侧是背景、下侧还在画布上（${apBeforeWide} / ${apBeforeShort}）`);
  await apResize(800, 300);
  var apAfterWide = await pixelAt(apWide);
  var apAfterShort = await pixelAt(apShort);
  var apAfterIn = await pixelAt(apIn);
  check(!close(apAfterWide, BG_RGB, 12), `加宽到 800：原外侧的点进了画布（${apBeforeWide} → ${apAfterWide}）`);
  check(close(apAfterShort, BG_RGB, 12), `改矮到 300：原下侧的点出了画布（${apBeforeShort} → ${apAfterShort}）`);
  check(close(apAfterIn, apGreen, 16), `中心仍在画布内：尺寸编辑没有打断效果链（${apAfterIn} vs ${apGreen}）`);
  var apId3 = await saveLoose();
  var apObj3 = apDisk(apId3).objs.find((o) => /composelayer/.test(String(o.image || "")));
  check(apObj3?.size === "800 300", `改后的尺寸写进 scene.json（size=${apObj3?.size}）`);

  // ── 存库重开：透明层 + 效果读回来，出帧一致 ──
  var apId2 = await saveLoose();
  await reopen(apId2);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length >= 1`, 90000);
  await waitFor(`/首帧就绪|First frame ready/.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  var apCr2 = await h.canvasRect();
  var apTree2 = await h.treeNames();
  await apDump("重开后");
  check(apTree2.some((n) => /透明层|Transparent/.test(n)), `重开：透明层在树里（树 ${JSON.stringify(apTree2)}）`);
  var apReopened = await pixelAt(worldToPage(apCr2, [960, 540]));
  check(close(apReopened, apGreen, 16), `重开出帧一致（${apReopened} vs ${apGreen}）`);
  // 改过的尺寸也一起读回来：重开后右外侧那个点仍在画布上（800 宽），不是重挂回 600
  var apReopenWide = await pixelAt(worldToPage(apCr2, [1290, 540]));
  check(!close(apReopenWide, BG_RGB, 12), `重开：改后的 800×300 画布在盘上生效（右外侧 ${apReopenWide}）`);
  await ev("document.querySelector('#ed-overlay').style.visibility = ''");
  var apErrs = await h.errorLines();
  check(apErrs.length === 0, `透明层全程控制台无错误${apErrs.length ? `：${apErrs.slice(0, 2).join(" / ")}` : ""}`);
  } catch (err) { await hlAbort("AP", apName, err); }
}

/**
 * AR. 效果结构编辑端到端（M1 A1 扩展）：加 / 删 / 上下移 pass、换 material、改 target·bind。
 *
 * 三层判据：
 *   ① 盘上产物成对：`effect.json` 的 `passes[]` 与 scene.json 的 `obj.effects[i].passes[]` 必须
 *      **同时**变 —— 引擎按 effect.json 的 passes 顺序建 materialPasses（effects-parse.js:163），
 *      执行时又用同一个下标 pi 去取 scene.json 的覆盖（renderer.js:5007）⇒ 只改一边 = 参数静默错位；
 *   ② 出帧：pass 顺序与各自常量真的作用在像素上（CDP 截图），改完仍在出图、非黑非白、控制台无错误；
 *   ③ 撤销：⌘Z 后盘上 effect.json **逐字节**复原（文件字节与文档快照记在同一条 StructCmd 上）。
 * 守门：非编辑器自造的引用效果（非 `wwgl_` 前缀 / 不在工程资源表）只给禁用原因，不生成结构控件
 *（COMPLIANCE：素材库文件不改）。
 *
 * 像素判据先藏 `#ed-overlay`（选中态覆盖层会染色，见 AP 段注释）。
 * 闸门：`WE_E2E_FROM=AR` 时只从本段起跑（同一时刻只允许一个真机 run）。
 */
async function fxStructE2E() {
  var arName = "AR. 效果结构编辑端到端（加/删/移 pass → effect.json 与 scene.json 覆盖同步 → 出帧变化 → ⌘Z 字节复原 → 引用效果守门）";
  section(arName);
  if (hlState.dead && process.env.WE_E2E_FROM !== "AR") hlSkip("AR", arName); else try {
  var arWire = fxStructWireBad(
    readEditorSources(),
    fs.readFileSync(path.join(ROOT, "editor/effects-struct.ts"), "utf8"),
  );
  check(arWire.length === 0, `接线守卫：结构编辑只有一条重挂路径 + 文件字节与文档快照同一条命令（${arWire.length} 处失败${arWire.length ? "：" + arWire.slice(0, 2).join(" / ") : ""}）`);
  // 本段自己也要守纪律：所有结构/参数控件都是有界等待（终验那轮就是 arSetParam 直接 querySelector 断的）
  var arHarness = arHarnessBad(fs.readFileSync(fileURLToPath(import.meta.url), "utf8"));
  check(arHarness.length === 0, `AR 等待纪律守卫：结构/参数控件一律有界等待、超时带 DOM 现场（${arHarness.length} 处失败${arHarness.length ? "：" + arHarness.slice(0, 2).join(" / ") : ""}）`);

  var AR_FX = "effects/wwgl_tint/effect.json";
  var AR_MAT_TINT = "materials/effects/wwgl_tint.json";
  var AR_MAT_ADJ = "materials/effects/wwgl_adjust.json";
  var AR_NOTMINE = "effects/notmine_tint/effect.json";
  var arDir = (id) => path.join(lib, String(id));
  var arReadJson = (id, rel) => JSON.parse(fs.readFileSync(path.join(arDir(id), rel), "utf8"));
  var arBytes = (id, rel) => fs.readFileSync(path.join(arDir(id), rel));
  var arFx = (id) => arReadJson(id, AR_FX);
  /** 盘上 scene.json 里这条效果文件的覆盖数组（引擎按位置取的那一份） */
  var arOv = (id) => {
    const sc = arReadJson(id, "scene.json");
    for (const o of Array.isArray(sc.objects) ? sc.objects : []) {
      for (const e of Array.isArray(o?.effects) ? o.effects : []) if (e && e.file === AR_FX) return Array.isArray(e.passes) ? e.passes : [];
    }
    return [];
  };
  var arColors = (id) => arOv(id).map((p) => p?.constantshadervalues?.color ?? null);
  var arPassSel = (pass) => `.ed-inline-pass[data-fx-inline-effect="0"][data-fx-inline-pass="${pass}"]`;
  /** 结构编辑：点一下控件 → 等整场景重挂（pass 结构不是热更能表达的东西） */
  var arAct = async (js) => {
    const r0 = await h.readyCount();
    await ev(`(() => { ${js}; return true; })()`);
    await h.waitRemount(r0);
  };
  /**
   * 有界等待一个选择器出现，返回等了多久（ms）；超时抛错并带 **DOM 现场**。
   * 为什么必须等：结构控件要等 `loadFxText` 读到 effect.json 原文，参数行要等 `externalPasses`
   * 那套异步解析缓存（结构编辑落地时 `structEdit` → `forgetFxFile` 把它们全作废、重读）。
   * 终验那轮 AR 就是在这里中断的（arSetParam 直接 querySelector，null 就抛）。
   */
  var arWaitSel = async (sel, what, ms = 30000) => {
    const t0 = Date.now();
    try {
      await waitFor(`!!document.querySelector(${JSON.stringify(sel)})`, ms);
    } catch {
      const dump = await ev(`(() => {
        const passes = [...document.querySelectorAll('.ed-inline-pass')].map((d) =>
          (d.dataset.fxInlineEffect ?? '?') + ':' + (d.dataset.fxInlinePass ?? '?') +
          '[params:' + d.querySelectorAll('input[data-param]').length + ',struct:' + d.querySelectorAll('[data-fx-struct-action]').length + ']');
        const insp = document.querySelector('#ed-insp');
        return { passes, locked: document.querySelectorAll('[data-fx-struct-locked]').length, insp: insp ? insp.textContent.replace(/\\s+/g, ' ').slice(0, 160) : null };
      })()`).catch(() => null);
      throw new Error(`等了 ${ms}ms 仍没有「${what}」(${sel}) —— DOM 现场：${JSON.stringify(dump)}`);
    }
    return Date.now() - t0;
  };
  /** 参数行（schemaForm 画的 `input[data-param]`）：结构改动后它会晚一拍出现 */
  var arWaitParam = (pass, param, ms = 30000) => arWaitSel(`${arPassSel(pass)} input[data-param="${param}"]`, `pass ${pass} 的参数行 ${param}`, ms);
  var arAddFx = async (id) => {
    await arWaitSel("#fx-add", "效果下拉 #fx-add");
    return arAct(`const s = document.querySelector('#fx-add'); s.value = '${id}'; s.dispatchEvent(new Event('change', { bubbles: true }))`);
  };
  var arBtn = async (pass, action) => {
    await arWaitSel(`${arPassSel(pass)} [data-fx-struct-action="${action}"]`, `pass ${pass} 的结构按钮 ${action}`);
    return arAct(`document.querySelector('${arPassSel(pass)} [data-fx-struct-action="${action}"]').click()`);
  };
  var arSetParam = async (pass, param, value) => {
    const ms = await arWaitParam(pass, param);
    if (ms > 100) console.log(`  · AR：pass ${pass} 的参数行 ${param} 在结构改动后 ${ms}ms 才补上（面板异步重画）`);
    await ev(`(() => {
      const el = document.querySelector('${arPassSel(pass)} input[data-param="${param}"]');
      el.value = '${value}';
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    return ms;
  };
  var arSetMat = async (pass, value) => {
    await arWaitSel(`${arPassSel(pass)} [data-fx-struct-material="${pass}"]`, `pass ${pass} 的 material 选择器`);
    return arAct(`const el = document.querySelector('${arPassSel(pass)} [data-fx-struct-material="${pass}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  };
  var arSetTarget = async (pass, value) => {
    await arWaitSel(`${arPassSel(pass)} [data-fx-struct-target="${pass}"]`, `pass ${pass} 的 target 输入框`);
    return arAct(`const el = document.querySelector('${arPassSel(pass)} [data-fx-struct-target="${pass}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change', { bubbles: true }))`);
  };
  var arMatVal = async (pass) => {
    await arWaitSel(`${arPassSel(pass)} [data-fx-struct-material="${pass}"]`, `pass ${pass} 的 material 选择器`);
    return ev(`document.querySelector('${arPassSel(pass)} [data-fx-struct-material="${pass}"]')?.value ?? null`);
  };
  var arDisabled = async (pass, action) => {
    await arWaitSel(`${arPassSel(pass)} [data-fx-struct-action="${action}"]`, `pass ${pass} 的结构按钮 ${action}`);
    return ev(`document.querySelector('${arPassSel(pass)} [data-fx-struct-action="${action}"]').disabled`);
  };
  /** 结构控件是「读到 effect.json 原文之后」才画的（main.ts inlineFxSection 尾）⇒ 每步都要等它出现 */
  var arWaitRow = (pass) => arWaitSel(`${arPassSel(pass)} [data-fx-struct-action="add"]`, `pass ${pass} 的结构控件行`, 60000);
  var arUndo = async (shift) => {
    const r0 = await h.readyCount();
    await key("z", shift ? MOD.meta | MOD.shift : MOD.meta);
    await h.waitRemount(r0);
  };
  /** 轮询等像素到位：热更（值）与重挂（结构）两条路的落帧时机不同，一条判据别赌一次截图 */
  var arPixel = async (pt, want, eps) => {
    let px = await pixelAt(pt);
    for (let i = 0; i < 40 && !close(px, want, eps); i++) {
      await sleep(150);
      px = await pixelAt(pt);
    }
    return px;
  };
  var arHideOverlay = () => ev(`(() => { const o = document.querySelector('#ed-overlay'); if (o) o.style.visibility = 'hidden'; return true; })()`);

  // ── 0. 夹具：新工程 → 图片层（上红下蓝）→ 基线像素 ──
  await gotoEditor();
  await ev(`new Promise((ok) => { const r = indexedDB.deleteDatabase('webwallgl-editor'); r.onsuccess = r.onerror = r.onblocked = () => ok(true); })`);
  await gotoEditor();
  await newBlank("#000000");
  await addImage(stripePath);
  await arHideOverlay();
  var arCr = await h.canvasRect();
  var arTop = worldToPage(arCr, [1110, 590]);
  var arBot = worldToPage(arCr, [1110, 490]);
  check(isRed(await pixelAt(arTop)) && isBlue(await pixelAt(arBot)), "基线：图片层上红下蓝原样出帧（截图探针就位）");

  // ── 1. 挂 tint → pass 级表单把 pass 0 设成纯绿（值走热更，结构不动）──
  await arAddFx("tint");
  await arWaitRow(0);
  check((await ev(`document.querySelectorAll('.ed-inline-pass[data-fx-inline-effect="0"]').length`)) === 1, "刚挂上：面板按 effect.json 列出 1 个 pass");
  check((await arMatVal(0)) === AR_MAT_TINT, `结构控件列出当前 material（${await arMatVal(0)}）`);
  await arSetParam(0, "color", "#00ff00");
  await arSetParam(0, "amount", "1");
  var arId = await saveLoose();
  check(close(await arPixel(arTop, [0, 255, 0], 40), [0, 255, 0], 40) && isGreen(await pixelAt(arBot)), "pass 级表单改值：上下两半都变绿（值只热更，不需要重挂）");
  check(arFx(arId).passes.length === 1, "盘上 effect.json 一个 pass");
  check(JSON.stringify(arColors(arId)) === JSON.stringify(["0 1 0"]), `盘上 scene.json 覆盖跟着（${JSON.stringify(arColors(arId))}）`);
  check(
    fs.existsSync(path.join(arDir(arId), AR_MAT_TINT)) && fs.existsSync(path.join(arDir(arId), "shaders/effects/wwgl_tint.frag")) && fs.existsSync(path.join(arDir(arId), "shaders/effects/wwgl_tint.vert")),
    "内置效果四件套落在工程目录（effect.json + 材质 + frag/vert）",
  );

  // ── 2. 加 pass：effect.json 与 scene.json 覆盖必须同时 +1，而且不新增文件 ──
  await arBtn(0, "add");
  // 结构改动的 UI 契约：新 pass 的参数行由 schemaForm 画，而它依赖 `externalPasses` 那套按文件的
  // 异步解析缓存（结构落地时被 forgetFxFile 作废、重读）⇒ **会晚一拍**出现，但有界。
  var arFormMs = await arWaitParam(1, "color");
  await arWaitRow(1);
  var arId2 = await saveLoose();
  // 加完 pass 的基线：两条 pass 逐字节相同（共用材质），所以「上下移」换位不该动这个文件
  var arFxAfterAdd0 = arBytes(arId, AR_FX);
  check(String(arId2) === String(arId), "加 pass 不改工程目录（还是同一个 id）");
  check(
    (await ev(`document.querySelectorAll('${arPassSel(1)} input[data-param]').length`)) === 2,
    `结构改动后新 pass 的参数表单最终出现（pass 1 的 color+amount 两格，实测等待 ${arFormMs}ms —— 面板异步重画是本功能的 UI 契约）`,
  );
  // 负控：等待器必须有判别力 —— 不存在的参数等 1.5s 必须超时（否则「等待」退化成橡皮图章）
  var arNegTimedOut = false;
  try {
    await arWaitParam(1, "no_such_param", 1500);
  } catch {
    arNegTimedOut = true;
  }
  check(arNegTimedOut, "参数行等待器有判别力：不存在的参数等 1.5s 必须超时（不是「等到了就放行」）");
  var arFxTwo = arFx(arId);
  check(arFxTwo.passes.length === 2 && JSON.stringify(arFxTwo.passes[0]) === JSON.stringify(arFxTwo.passes[1]) && arFxTwo.passes[1].material === AR_MAT_TINT,
    `加 pass = 源 pass 的完整拷贝，共用同一份材质（${arFxTwo.passes.length} 条）`);
  check(
    JSON.stringify(arOv(arId)) === JSON.stringify([
      { constantshadervalues: { color: "0 1 0", amount: 1 } },
      { constantshadervalues: { color: "0 1 0", amount: 1 } },
    ]),
    `scene.json 覆盖同步 +1 且同形（${JSON.stringify(arOv(arId))}）`,
  );
  check(
    fs.readdirSync(path.join(arDir(arId), "effects")).length === 1 &&
      fs.readdirSync(path.join(arDir(arId), "materials/effects")).length === 1 &&
      fs.readdirSync(path.join(arDir(arId), "shaders/effects")).length === 2,
    "工程里没有多出文件（effects 1 个目录 / materials 1 份 / shaders frag+vert，pass 共用材质）",
  );
  check(
    (await arDisabled(0, "up")) === true && (await arDisabled(1, "down")) === true && (await arDisabled(0, "del")) === false && (await arDisabled(1, "del")) === false,
    "pass 序控件边界：第一个不能上移、最后一个不能下移、两个都能删",
  );

  // ── 3. 覆盖跟着 pass 走（真机像素证据）：pass 1 的覆盖改蓝 → 出帧变蓝 ──
  await arSetParam(1, "color", "#0000ff");
  check(close(await arPixel(arTop, [0, 0, 255], 40), [0, 0, 255], 40), "pass 1 的覆盖生效（两个 pass 串联，最后一个说了算）");
  await saveLoose();
  check(JSON.stringify(arColors(arId)) === JSON.stringify(["0 1 0", "0 0 1"]), `盘上两条覆盖不同（${JSON.stringify(arColors(arId))}）`);

  // ── 4. 上下移：effect.json 的 pass 序与 scene.json 的覆盖必须一起换位 ──
  await arBtn(0, "down");
  await arWaitRow(1);
  await saveLoose();
  check(JSON.stringify(arColors(arId)) === JSON.stringify(["0 0 1", "0 1 0"]), `移 pass：覆盖跟着换位（${JSON.stringify(arColors(arId))}）`);
  check(close(await arPixel(arTop, [0, 255, 0], 40), [0, 255, 0], 40), "移 pass 后出帧按新顺序（绿 ⇒ 覆盖真的跟着 pass 走了，只换 pass 不换覆盖还是蓝）");
  check(Buffer.compare(arBytes(arId, AR_FX), arFxAfterAdd0) === 0, "两个 pass 完全相同时换位不写坏文件（effect.json 字节不变，见证在 scene.json 的覆盖上）");

  // ── 5. 撤销移 pass：盘上覆盖与出帧一起回退（一条动作 = 一步撤销）──
  await arUndo(false);
  await saveLoose();
  check(JSON.stringify(arColors(arId)) === JSON.stringify(["0 1 0", "0 0 1"]), `⌘Z 回退移 pass：覆盖换回原位（${JSON.stringify(arColors(arId))}）`);
  check(close(await arPixel(arTop, [0, 0, 255], 40), [0, 0, 255], 40), "⌘Z 后出帧回到蓝（撤销真的重挂了，不是只改面板）");

  // ── 6. pass 链的数据流：pass 1 半透 ⇒ 它读到的是 pass 0 的输出（绿）──
  // tint 的 shader 是 `c.rgb = mix(c.rgb, g_FxColor, g_FxAmount)`（editor/shaders/effects/tint.body.glsl）
  // ⇒ 半透时输出里带着**输入**的颜色，于是「下游读的是谁」能从像素上读出来。
  await arSetParam(1, "amount", "0.5");
  var arChainPx = await arPixel(arTop, [0, 128, 128], 40);
  check(arChainPx[0] < 60, `两个 pass 串联：pass 1 读到 pass 0 的绿再半透混蓝 ⇒ 红通道接近 0（${arChainPx}）`);

  // ── 7. 改 target：pass 0 画进 FBO；带 target 的 pass 不推进乒乓（renderer.js:5314-5320
  //      只在 `!mp.target` 时 curInput = outFBO）⇒ 下游退回层原图（红）。不补 bind 就断链。──
  await arSetTarget(0, "fb_rt");
  await saveLoose();
  var arFxT = arFx(arId);
  check(arFxT.passes[0].target === "fb_rt" && Array.isArray(arFxT.fbos) && arFxT.fbos.some((f) => f.name === "fb_rt"),
    `改 target：写进 passes[0].target 并自动补 fbos 声明（${JSON.stringify(arFxT.fbos)}）`);
  var arNoBindPx = await arPixel(arTop, [110, 15, 142], 40);
  check(arNoBindPx[0] > 60, `target 真的改了数据流：pass 0 画进 FBO 后下游退回层原图（红回来了 ${arNoBindPx}，未改前 ${arChainPx}）`);

  // ── 8. 改 bind：把 pass 1 的槽 0 绑回 pass 0 写的 FBO（resolveTextureName 查 effectFBOs）──
  await arBtn(1, "addbind");
  await saveLoose();
  var arBind1 = arFx(arId).passes[1].bind;
  check(Array.isArray(arBind1) && arBind1.length === 1 && arBind1[0].index === 0 && arBind1[0].name === "fb_rt",
    `加 bind：槽 0 绑到已声明的 FBO（${JSON.stringify(arBind1)}）`);
  var arBindPx = await arPixel(arTop, arChainPx, 24);
  check(arBindPx[0] < 60 && Math.abs(arBindPx[1] - arChainPx[1]) < 40,
    `bind 真的把 FBO 接上了（按槽覆盖 renderer.js:5201-5203）：红又回到 0、颜色与没断链时一致（${arBindPx} vs ${arChainPx}）`);

  // ── 9. 删 bind：一条「只改文件」的编辑也必须能一步撤销（文件字节与文档快照同一条命令）──
  await arBtn(1, "del:0");
  await saveLoose();
  check(!("bind" in (arFx(arId).passes[1] ?? {})), "删 bind：删空即删键（不留空数组）");
  check((await arPixel(arTop, [110, 15, 142], 40))[0] > 60, "删掉 bind：链又断回层原图（红回来了）");
  await arUndo(false);
  await saveLoose();
  check(JSON.stringify(arFx(arId).passes[1].bind) === JSON.stringify([{ name: "fb_rt", index: 0 }]), "⌘Z：只改文件的 bind 编辑也一步回滚");
  check((await arPixel(arTop, arChainPx, 24))[0] < 60, "⌘Z 后链又通了（撤销不只在文件上，画面跟着回）");
  await arUndo(true);
  await saveLoose();
  check(!("bind" in (arFx(arId).passes[1] ?? {})), "⌘⇧Z：重做又删掉 bind");

  // ── 10. 清 target：删键（自动补的 fbos 声明不回收 —— 声明只多不少，引擎照建 FBO）──
  await arSetTarget(0, "");
  await saveLoose();
  check(!("target" in (arFx(arId).passes[0] ?? {})), "清 target：pass 上不留 target 键");
  check((await arPixel(arTop, arChainPx, 24))[0] < 60, "清掉 target：链条回到乒乓（下游又读到 pass 0 的绿）");

  // ── 11. 换 material：只改 effect.json、不动 scene.json；出帧真的换（半透混色 → 纯绿）──
  // 先挂第二个效果（adjust，缺省参数是恒等）：它的材质 wwgl_adjust.json 才进工程资源表，
  // 于是 tint 的 pass 1 能切到它（引擎每个 pass 各自读自己的 material：effects-parse.js:220）。
  await arAddFx("adjust");
  await arWaitRow(1);
  await saveLoose();
  check(close(await arPixel(arTop, arChainPx, 24), arChainPx, 24), "第二个效果（adjust）缺省参数是恒等：出帧不变");
  check(fs.existsSync(path.join(arDir(arId), AR_MAT_ADJ)), "adjust 的材质落进工程（换 material 的候选只来自工程资源表）");
  var arFxBeforeMat = arBytes(arId, AR_FX);
  var arOvBeforeMat = JSON.stringify(arOv(arId));
  await arSetMat(1, AR_MAT_ADJ);
  await saveLoose();
  var arFxMat = arFx(arId);
  check(arFxMat.passes[0].material === AR_MAT_TINT && arFxMat.passes[1].material === AR_MAT_ADJ,
    `换 material 只动那一条（${arFxMat.passes.map((p) => p.material).join(" / ")}）`);
  check(JSON.stringify(arOv(arId)) === arOvBeforeMat, "换 material 不动 scene.json 覆盖（材质换了，那份常量还在原位）");
  var arMatPx = await arPixel(arTop, [0, 255, 0], 40);
  check(isGreen(arMatPx), `换 material 出帧真的换了材质：pass 1 的半透混色没了（${arChainPx} → ${arMatPx}，恒等 adjust）= 终验那条「换材质出帧变化」的真机证据`);
  await arUndo(false);
  await saveLoose();
  check(Buffer.compare(arBytes(arId, AR_FX), arFxBeforeMat) === 0, `⌘Z：effect.json 逐字节复原（${arFxBeforeMat.length} 字节）`);
  check((await arPixel(arTop, arChainPx, 24))[0] < 60, "⌘Z 后画面回到混色（文件与出帧一起回）");
  await arUndo(true);
  await saveLoose();
  check(arFx(arId).passes[1].material === AR_MAT_ADJ && isGreen(await arPixel(arTop, [0, 255, 0], 40)), "⌘⇧Z：重做又切到 adjust 材质，画面回到纯绿");

  // ── 12. 删 pass：effect.json 与覆盖一起 −1；出帧回到原图（幸存的是恒等 adjust）──
  var arFxBeforeDel = arBytes(arId, AR_FX);
  await arBtn(0, "del");
  await arWaitRow(0);
  await saveLoose();
  var arFxDel = arFx(arId);
  check(arFxDel.passes.length === 1 && arFxDel.passes[0].material === AR_MAT_ADJ, `删 pass：只剩幸存的那条（${arFxDel.passes.length}）`);
  check(JSON.stringify(arColors(arId)) === JSON.stringify(["0 0 1"]), `scene.json 覆盖同步 −1，留下的正是原来挂在该 pass 上的那份（${JSON.stringify(arColors(arId))}）`);
  check(close(await arPixel(arTop, RED, 24), RED, 24) && close(await arPixel(arBot, BLUE, 24), BLUE, 24), "删掉 tint 那条 pass 后出帧回到原图（恒等 adjust 不吃那个颜色常量）");
  await arUndo(false);
  await saveLoose();
  check(Buffer.compare(arBytes(arId, AR_FX), arFxBeforeDel) === 0 && arOv(arId).length === 2, "⌘Z：删 pass 一步回滚（文件字节逐字节复原 + 覆盖回到两条）");

  // ── 13. 保存 → 重开：结构从盘上读回来（不是内存里的面板状态）──
  await reopen(arId);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 1`, 90000);
  await waitFor(`/首帧就绪|First frame ready/.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  await arHideOverlay();
  await click(await h.rowCenter("stripe"));
  await arWaitRow(0);
  await arWaitRow(1);
  check((await ev(`document.querySelectorAll('.ed-inline-pass[data-fx-inline-effect="0"]').length`)) === 2, "重开后面板按盘上结构列出 2 个 pass（结构编辑真的落盘了）");
  check((await arMatVal(1)) === AR_MAT_ADJ, "重开后 pass 1 的 material 仍是换过的 adjust（不是内存残留）");
  check(close(await arPixel(arTop, [0, 255, 0], 40), [0, 255, 0], 40), "重开后出帧一致（pass 0 绿 + 恒等 adjust）");
  var arErrs1 = await h.errorLines();
  check(arErrs1.length === 0, `结构编辑全程控制台无错误${arErrs1.length ? `：${arErrs1.slice(0, 2).join(" / ")}` : ""}`);

  // ── 14. 守门：非编辑器自造的引用效果只给禁用原因，不生成结构控件（COMPLIANCE 素材库不改）──
  // 沿用同一个工程：把 scene.json 的 effects[0].file 改成一个**没有 wwgl_ 前缀、且不在工程资源表**
  // 的路径（= 「库引用效果」的形态），然后重开。这里刻意**不在工程目录里放那个文件**：真实场景里引用
  // 效果的 effect.json 永远躺在素材库里、不在工程目录；而工程目录里本来就不该出现它（见下面 a/b 两条断言）。
  // 常量值仍可调（材质/着色器共用），只有结构编辑被拦下（main.ts 的 isStructEditable：`wwgl_` 前缀 ∧ 文件在工程资源表）。
  await gotoEditor(); // 先离开页面（空态）再改盘：此刻不会有一个持有旧文档的编辑器把我的补丁覆盖回去
  var arSceneLib = arReadJson(arId, "scene.json");
  arSceneLib.objects[0].effects[0].file = AR_NOTMINE;
  fs.writeFileSync(path.join(arDir(arId), "scene.json"), JSON.stringify(arSceneLib, null, 2));
  await ev(`(() => { window.__e2eMode = 'open'; window.__e2eOpen = ${JSON.stringify(arId)}; return true; })()`);
  await openLocal();
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 1`, 90000);
  await waitFor(`/首帧就绪|First frame ready/.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  await click(await h.rowCenter("stripe"));
  await waitFor(`!!document.querySelector('.ed-inline-pass[data-fx-inline-effect="0"]')`, 60000);
  await waitFor(`!!document.querySelector('[data-fx-struct-locked="${AR_NOTMINE}"]')`, 60000);
  // 「画完」的证据：该效果的 pass 行全部就位 —— 只有渲染完成后，「没有结构控件」才是判别力证据，而不是「还没画」
  await waitFor(`document.querySelectorAll('.ed-inline-pass[data-fx-inline-effect="0"]').length === 2`, 60000);
  var arLockedTxt = await ev(`document.querySelector('[data-fx-struct-locked="${AR_NOTMINE}"]').textContent`);
  check(typeof arLockedTxt === "string" && arLockedTxt.length > 4 && !/^fx\./.test(arLockedTxt), `引用效果给的是原因文案、不是裸键（「${arLockedTxt}」）`);
  check(
    (await ev(`document.querySelectorAll('.ed-inline-pass[data-fx-inline-effect="0"] [data-fx-struct-action], .ed-inline-pass[data-fx-inline-effect="0"] [data-fx-struct-material], .ed-inline-pass[data-fx-inline-effect="0"] [data-fx-struct-target], .ed-inline-pass[data-fx-inline-effect="0"] [data-fx-struct-binds]').length`)) === 0,
    "非工程效果（非 wwgl_ 前缀 / 不在工程资源表）不生成任何结构控件",
  );
  // 非空洞证据：被守门的那个引用效果**在面板里确实渲染出来了**（行还在、原因注在、pass 行齐全），
  // 否则「结构控件 0 个」可能退化成「这行根本没画」的空断言。
  check(
    (await ev(`document.querySelectorAll('.ed-inline-pass[data-fx-inline-effect="0"]').length`)) === 2,
    "非空洞：被守门的引用效果照旧在面板里列出 2 个 pass 行（不是整行没渲染）",
  );
  // 正对照：同一个面板、同一次渲染里，工程内效果（effects[1] = wwgl_adjust）照旧有结构控件
  // ⇒ 守门是按文件分流的，不是「整块没画出来」造成的假绿。
  await arWaitSel('.ed-inline-pass[data-fx-inline-effect="1"] [data-fx-struct-action="add"]', "工程内效果的结构控件（正对照）");
  check(
    (await ev(`document.querySelectorAll('.ed-inline-pass[data-fx-inline-effect="1"] [data-fx-struct-action]').length`)) > 0,
    "正对照：同一面板里工程内效果照旧有结构控件（守门按文件分流，不是整块没画）",
  );
  // 只读（有产品含义的两条）：保存到文件夹之后看**写出来的工程目录**——
  //   a. `effects/` 里只有编辑器自己的 `wwgl_*` 目录，引用效果的文件从未被物化进工程（COMPLIANCE：素材库不改、也不搬进来）
  //   b. scene.json 里那个引用**仍在**（引用是数据、不是文件；守门只禁改它，不是把它丢掉）
  var arSavedBefore = await h.savedCount();
  await key("s", MOD.meta);
  await h.waitSaved(arSavedBefore);
  var arFxDirs = fs.readdirSync(path.join(arDir(arId), "effects")).sort();
  check(
    arFxDirs.length > 0 && arFxDirs.every((n) => n.startsWith("wwgl_")) && !arFxDirs.includes("notmine_tint"),
    `写出的工程目录里 effects/ 只有编辑器自造的 wwgl_* 目录（${arFxDirs.join(", ")}）—— 引用效果的文件没被物化进工程`,
  );
  check(
    arReadJson(arId, "scene.json").objects[0].effects[0].file === AR_NOTMINE,
    `scene.json 里那个引用仍在（引用是数据、不是文件）：${AR_NOTMINE}`,
  );

  // ── 15. FX-CACHE：解析缓存按「工程内相对路径」做键 ⇒ 库里的旧文本会顶掉工程自己的新字节 ──
  // 终验轮那条 AR 中断（`0:1[params:0]`：新 pass 的参数格永远不出现）的确定性复现。宿主把「本机壁纸库」
  // 按同一个「工程内相对路径」做键（host/wallpaper-host.ts scanEffectLibrary：`库/<条目目录>/effects/<效果目录>/effect.json`），
  // 而**保存过的工程目录本身就是库条目** ⇒ 编辑器一旦读到库文本，就把它当回落喂给 effect.json 的读回调；
  // 库优先时，A 工程那份「1 个 pass」的旧副本会一直遮蔽 B 盘上「2 个 pass」的新字节 —— 而 forgetFxFile()
  // 只作废按文件的解析缓存、作废不掉库文本 ⇒ 不自愈，一直等到 30s 超时。
  // 用 vignette：整份真机套件里只有本条步骤会造出 `effects/wwgl_vignette/effect.json`（下面有前提断言守着）,
  // 所以「库文本是哪一份」是确定的，不是碰巧排序。
  var AR_X = "vignette";
  var AR_X_FX = `effects/wwgl_${AR_X}/effect.json`;
  var AR_X_P2 = "radius"; // vignette 的第 2 个参数：加 pass 之后必须补上的那一格
  await newBlank("#000000");
  await addImage(stripePath);
  await arAddFx(AR_X);
  await arWaitRow(0);
  var arXId = await saveLoose();
  await waitFileOnDisk(path.join(arDir(arXId), AR_X_FX));
  check(arReadJson(arXId, AR_X_FX).passes.length === 1, `A 工程（${arXId}）盘上的 ${AR_X_FX} 是 1 个 pass —— 这就是之后会被当成「库文本」的旧字节`);
  // 确定性前提：整份套件里只有 A 这一个条目带这个路径 ⇒ 库枚举给这个键的文本必然是 A 的 1-pass 旧字节。
  // （多一个条目就变成「看排序碰运气」，这条断言宁可先红，也不要一条不知道自己测什么的复现。）
  var arXLibOwners = fs.readdirSync(lib).filter((n) => fs.existsSync(path.join(lib, n, AR_X_FX))).sort();
  check(
    arXLibOwners.length === 1 && arXLibOwners[0] === arXId,
    `确定性前提：库目录里带 ${AR_X_FX} 的条目只有 A 一个（${arXLibOwners.join(", ") || "无"}）`,
  );
  // 页载即扫库：重开 A（整页重载 ⇒ fxLibrary 归零），检视器一画「效果库」分区就 fetch 一次，
  // 这次枚举会把 A 自己那份 1-pass 旧字节读进 fxLibraryFiles。等面板真的列出库列表再动结构。
  await reopen(arXId);
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 1`, 90000);
  await waitFor(`/首帧就绪|First frame ready/.test(document.querySelector('#ed-con-body').textContent)`, 90000);
  await arHideOverlay();
  await click(await h.rowCenter("stripe"));
  await arWaitRow(0);
  await arWaitSel("[data-fx-lib-stats]", "「效果库」分区读完库列表（loadFxLibrary 的 fetch 回来了）");
  var arXLibCount = await ev(`Number(document.querySelector('[data-fx-lib-stats]')?.dataset.fxLibStats ?? 0)`);
  check(arXLibCount >= 1, `库枚举真的带回了条目（${arXLibCount} 个）—— 这是「库文本已经进了 fxLibraryFiles」的证据`);
  // A → B：同一个工程目录里把 pass 加到 2 条。加了 pass 之后面板必须按**工程自己的新字节**重画，
  // 第 2 条 pass 的参数格必须出现；库优先时（修复前）这里会一直等到超时 —— 就是终验轮那条中断。
  await arBtn(0, "add");
  var arXMs = await arWaitParam(1, AR_X_P2);
  await arWaitRow(1);
  await saveLoose();
  check(arReadJson(arXId, AR_X_FX).passes.length === 2, `加 pass 后盘上的 ${AR_X_FX} 是 2 个 pass（B 的新字节）`);
  check(
    (await ev(`document.querySelectorAll('${arPassSel(1)} input[data-param]').length`)) === 3,
    `A→B：库里有 A 的同路径 1-pass 旧字节，面板照样按 B 自己的字节补上 pass 1 的三个参数格（实测等待 ${arXMs}ms）`,
  );
  // 负控：同一套等待器在这里必须有判别力（不是「等到了就放行」）
  var arXNeg = false;
  try {
    await arWaitParam(1, "no_such_param", 1500);
  } catch {
    arXNeg = true;
  }
  check(arXNeg, "A→B 的参数行等待器有判别力：不存在的参数等 1.5s 必须超时");

  await arHideOverlay();
  var arErrs = await h.errorLines();
  check(arErrs.length === 0, `AR 全程控制台无错误${arErrs.length ? `：${arErrs.slice(0, 2).join(" / ")}` : ""}`);
  } catch (err) { await hlAbort("AR", arName, err); }
}

await alphaE2E();
await skelE2E();
await fxStructE2E();
await boneGizmoE2E();

/**
 * AS. 视口骨骼 gizmo（W18a）：木偶层 → 骨 + 一条有帧的片段 → 选骨 → 视口拖骨（拖动中只是预览）
 * → 松手一次提交（一步 ⌘Z）→ Esc 取消零副作用（不留空撤销步）→ 非骨点不吞事件（图层照旧被拖）。
 * 判据 = 叠加层真实像素（选中骨画成 SNAP_COLOR 粉点，只把**实心核**当骨点，避开右侧骨名字）+
 * 盘上产物快照（.mdl 逐字节 / scene.json 的 origin）。整段不需要 CDP 截图，U7 是纯叠加层 + 盘上事实。
 */
async function boneGizmoE2E() {
  var asName = "AS. 视口骨骼 gizmo（拖拽预览 / 一步 ⌘Z / Esc 零副作用 / 非骨点不吞事件）";
  section(asName);
  if (hlState.dead && process.env.WE_E2E_FROM !== "AS") hlSkip("AS", asName); else try {
  var asHas = async (sel) => (await ev(`!!document.querySelector('${sel}')`)) === true;
  // settle() 只定义在 runCreateAndDraft 里（另一个函数作用域），这里用模块级的 sleep —— boneGizmoE2E
  // 是独立函数，之前备料失败提前 return，从没走到用 settle 的那几行（2026-10-15 修备料时暴露）。
  var settle = () => sleep(400);
  var asPick = (sel, v) => ev(`(() => { const el = document.querySelector('${sel}'); if (!el) return false; el.value = '${v}'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  /**
   * 叠加层上的骨点读数（与 AQ 的 aqScanBones 同一块画布）：
   *   粉 R>200 / G<130 / 90<B<200 = SNAP_COLOR 选中骨（+ 拖动环 / 悬停环，都是描边，不算实心核）
   *   琥珀 = 钉子（#ffd166）与骨架模式的选中下标；蓝 = 其余骨点
   * 骨点坐标取「3×3 全粉」的实心核质心 —— 骨名文字画在点右侧 7px、笔画只有 1px，进不了实心核。
   */
  var asBonePt = () => ev(`(() => {
    const cv = document.querySelector('#ed-overlay');
    if (!cv) return null;
    const r = cv.getBoundingClientRect();
    const k = cv.width / r.width;
    const W = cv.width, H = cv.height;
    const d = cv.getContext('2d').getImageData(0, 0, W, H).data;
    const pink = new Uint8Array(W * H);
    let pinkN = 0, amber = 0, blue = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (d[i + 3] < 120) continue;
      const R = d[i], G = d[i + 1], B = d[i + 2];
      if (R > 200 && G < 130 && B > 90 && B < 200) { pink[y * W + x] = 1; pinkN++; }
      else if (R > 200 && G > 150 && G < 240 && B < 150) amber++;
      else if (B > 150 && B > R + 40 && G > 120) blue++;
    }
    let sx = 0, sy = 0, n = 0;
    let px0 = 1e9, py0 = 1e9, px1 = -1, py1 = -1;
    const hist = new Map();
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (d[i + 3] < 120) continue;
      const R = d[i], G = d[i + 1], B = d[i + 2];
      if (!(R > 200 && G < 130 && B > 90 && B < 200)) continue;
      if (x < px0) px0 = x; if (y < py0) py0 = y; if (x > px1) px1 = x; if (y > py1) py1 = y;
      const key = R + ',' + G + ',' + B;
      hist.set(key, (hist.get(key) || 0) + 1);
    }
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      if (!pink[y * W + x]) continue;
      let solid = true;
      for (let dy = -1; dy <= 1 && solid; dy++) for (let dx = -1; dx <= 1; dx++) if (!pink[(y + dy) * W + (x + dx)]) { solid = false; break; }
      if (solid) { sx += x; sy += y; n++; }
    }
    // 粉色像素的整体包围盒 + 按精确 RGB 归类（诊断「实心核找不到」到底是哪种绘制）
    const bb = px1 < 0 ? null : [px0, py0, px1, py1, px1 - px0 + 1, py1 - py0 + 1];
    const top = [...hist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
    // 连通块（8 邻接）：每块的质心就是一枚粉色标记的中心。**不依赖「3×3 全粉的实心核」**：
    // ⌘Z 之后实测叠加层上画的是「粉盘 + 同心蓝盘」（另一根骨点落在同一处，后画的蓝盘把中心挖空）
    // ⇒ solid 读数为 0、拿不到骨点坐标，会让后面所有手势判据级联变红（真机轮 AS 段 6 条红就是这么来的）。
    // 质心对「实心盘」与「环」都等于圆心，所以按块取点比按实心核取点稳。
    // 只留「像一枚点」的块（包围盒 ≤ 24px）：骨名文字是细笔画、全画布吸附线更不可能进这个包围盒。
    const lab = new Int32Array(W * H).fill(-1);
    const stack = new Int32Array(W * H);
    const comps = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const s0 = y * W + x;
      if (!pink[s0] || lab[s0] >= 0) continue;
      const id = comps.length;
      let sp = 0, cnt = 0, ax = 0, ay = 0, qx0 = 1e9, qy0 = 1e9, qx1 = -1, qy1 = -1;
      stack[sp++] = s0; lab[s0] = id;
      while (sp > 0) {
        const cur = stack[--sp];
        const cy = (cur / W) | 0, cx = cur - cy * W;
        cnt++; ax += cx; ay += cy;
        if (cx < qx0) qx0 = cx; if (cy < qy0) qy0 = cy; if (cx > qx1) qx1 = cx; if (cy > qy1) qy1 = cy;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const ni = ny * W + nx;
          if (!pink[ni] || lab[ni] >= 0) continue;
          lab[ni] = id; stack[sp++] = ni;
        }
      }
      const bw = qx1 - qx0 + 1, bh = qy1 - qy0 + 1;
      // 只留「像一枚点」的块：骨名文字是 1px 细笔画（每笔一块、宽度 ≤ 8），全画布吸附线更是细长。
      // 用「块内像素数 ≥ 10 且包围盒 ≤ 24px」筛掉它们；再按像素数降序，取第一块 = 最大那枚标记。
      if (cnt >= 10 && bw <= 24 && bh <= 24) comps.push({ x: ax / cnt / k + r.left, y: ay / cnt / k + r.top, n: cnt, w: bw, h: bh });
    }
    comps.sort((a, b) => b.n - a.n);
    const c0 = comps.length ? comps[0] : null;
    return { pink: pinkN, solid: n, amber, blue, bb, top, comps, x: c0 ? c0.x : null, y: c0 ? c0.y : null };
  })()`);
  /** 盘上「stripe」层：模型 json（含 warp 布局）+ .mdl 字节 + 场景对象（与 AO / AQ 同法） */
  var asDisk = (id) => {
    const dir = path.join(lib, id);
    const sc = JSON.parse(fs.readFileSync(path.join(dir, "scene.json"), "utf8"));
    const obj = (sc.objects ?? []).find((o) => o.name === "stripe") ?? (sc.objects ?? [])[0];
    return { dir, obj, json: obj && obj.image ? JSON.parse(fs.readFileSync(path.join(dir, String(obj.image)), "utf8")) : null };
  };
  var asMdl = (id) => { const d = asDisk(id); const p = d.json?.puppet; return p ? fs.readFileSync(path.join(d.dir, p)) : null; };
  /**
   * 盘上快照：图层变换 + 钉子布局（非骨点按下要么走图层位移、要么走钉子，两者都在这里）。
   * origin/scale **按数值比较**，不比原文：正拖写回走 writeObjProps 的 vecStr（toFixed(5) 归一，
   * editor/doc.ts:165 ⇒ "1106.93878 466.53061 0"），撤销走同一条路，而空白工程的初始 origin
   * 是 create.ts 的 f3（toFixed(3) ⇒ "960.000 540.000 0.000"）—— 值相同、字面量不同。
   * 字面量逐字节是「未受改动的工程」的契约，撤销只承诺「值回到拖前」。
   */
  var asSnap = (id) => {
    const d = asDisk(id);
    const nums = (s) => (typeof s === "string" ? s.trim().split(/\s+/).map(Number) : s);
    const pins = d.json?.warp?.pins ?? null;
    return JSON.stringify([
      d.obj?.origin === undefined ? null : nums(d.obj.origin),
      d.obj?.scale === undefined ? null : nums(d.obj.scale),
      Array.isArray(pins) ? pins.map((p) => (Array.isArray(p) ? p.map(Number) : p)) : pins,
    ]);
  };
  /** 按住不放的拖拽：中途做判据，再由返回的 release() 松手（与 AE 的 holdDrag 同法） */
  var asHold = async ([x0, y0], [x1, y1]) => {
    await mouse("mouseMoved", x0, y0);
    await mouse("mousePressed", x0, y0, { buttons: 1 });
    for (let i = 1; i <= 10; i++) {
      await mouse("mouseMoved", x0 + ((x1 - x0) * i) / 10, y0 + ((y1 - y0) * i) / 10, { buttons: 1 });
      await sleep(16);
    }
    await sleep(200);
    return async () => { await mouse("mouseReleased", x1, y1); await sleep(200); };
  };
  var asClick = async (sel, what) => { if (!(await asHas(sel))) { check(false, `${what}：页面里没有 ${sel}`); return false; } await clickSel(sel); return true; };
  /**
   * 骨骼面板现场（失败时贴进 ✗ 文案，避免下次只能靠猜）：
   *   面板文本（含 bn.noClips 注 ⇒ 有骨无片段）、骨下拉是否在、盘上 .mdl 的骨数与片段数。
   *   只看 DOM 与盘上产物 —— 编辑器页不暴露调试探针（verify-arch 断言），所以不读 getModelInfo。
   */
  var asDiag = async (tag) => {
    try {
      if (tag) {
        try {
          const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
          fs.writeFileSync(`/tmp/as-${tag}.png`, Buffer.from(data, "base64"));
        } catch (e) { /* 截图失败不影响现场 */ }
      }
      const dom = await ev(`(() => {
        const g = document.querySelector('#ed-inspector .ed-bones');
        const q = (s) => document.querySelector(s);
        return {
          bones: !!g, sel: !!q('#ed-inspector .ed-bones .ed-bn-bone'), text: g ? g.innerText.replace(/\\s+/g, ' ').slice(0, 200) : null,
          insp: !!q('#ed-inspector'), empty: !!q('#ed-empty'), href: location.href.replace(/^https?:\\/\\/[^/]+/, ''),
          warpExit: !!q('.ed-warp .ed-warp-exit'), warpOpen: !!q('.ed-warp .ed-warp-open'), warpMake: !!q('.ed-warp .ed-warp-make'),
          pins: document.querySelectorAll('.ed-warp-pins .ed-fx-item').length,
          skelNew: !!q('.ed-skel-new'), skelApply: !!q('.ed-skel-apply'), applyDis: q('.ed-skel-apply') ? q('.ed-skel-apply').disabled : 'MISSING',
          skelBones: document.querySelectorAll('#ed-inspector .ed-skel-bone').length,
          tab: q('#ed-inspector .ed-insp-tab.on') ? q('#ed-inspector .ed-insp-tab.on').textContent : null,
          draft: q('#ed-draft') ? !q('#ed-draft').hidden : "MISSING",
          objs: (q('#ed-left') ? q('#ed-left').innerText.replace(/\\s+/g, ' ') : '').slice(0, 180),
          errs: [...document.querySelectorAll('#ed-con-body > div.error')].slice(-3).map((d) => d.textContent.replace(/\\s+/g, ' ').slice(0, 160)),
        };
      })()`);
      const id = await ev(`sessionStorage.getItem('wwgl-e2e-project')`);
      let disk = null;
      try {
        const d = asDisk(String(id));
        const p = d.json?.puppet;
        const m = p ? JSON.parse(fs.readFileSync(path.join(d.dir, p), "utf8")) : null;
        disk = { obj: d.obj?.name, image: d.obj?.image, jsonKeys: d.json ? Object.keys(d.json).slice(0, 8) : null, mdl: !!m, bones: m ? (m.bones ?? []).length : null, clips: m ? (m.animations ?? []).length : null };
      } catch (e) { disk = { err: String(e.message).slice(0, 80) }; }
      return `；现场 ${JSON.stringify({ ...dom, disk })}`;
    } catch (e) { return `；现场读取失败 ${String(e.message).slice(0, 80)}`; }
  };  var asEsc = async () => {
    for (const type of ["rawKeyDown", "keyUp"]) {
      await cdp.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    }
    await sleep(150);
  };

  await gotoEditor();
  await clearLocalStore();
  await gotoEditor();
  await newBlank(BG);
  await addImage(stripePath);
  check(await asHas(".ed-warp .ed-warp-make"), "普通图片层的检视器里就有「操控变形」分组（AS 的起点）");

  // ── 备料：转木偶自带骨架与片段，不必再建骨架 ──
  // 「转木偶」（warpPromote）写出的 .mdl 本身就有两样东西，正是 boneGroup 的准入条件：
  //   ① 骨 —— warpFiles(buildRig(layout, size, …)) 的钉子骨（root + pin1…pin5 = 6 根）；
  //   ② 一条 frames>0 的片段 —— structEdit 里 addAnimLayer(dd, n.obj, WARP_CLIP_ID, WARP_CLIP_NAME)
  //      （editor/main.ts:7665 warpPromote），实测 "片段 warp · loop · 31f"。
  // 所以备料只要「转木偶 → 退出操控变形」两步。**不要在备料里应用骨架**：skelApplySkeleton
  // （editor/main.ts:9236）在骨数/名字/矩阵与盘上不同时会走 clearMdlClips（:9261 `next = clearMdlClips(next) ?? next`），
  // 把唯一的 warp 片段清掉 ⇒ bones 组只剩 bn.noClips、连 .ed-bn-bone 都不会建（AQ 段 :4371
  // `check((aqM1.animations ?? []).length === 0, …)` 记的就是这个语义）。而骨架模式（skelMode = "skeleton"）
  // 下拖视口里的钉子是建模手势，会经 skelPointerDown 落到通用路径上把选中层点掉。
  // 退出操控变形是必须的：boneDragPermitted（editor/main.ts:7187）里 `!f.warp` 那条要求关掉会话。
  var asRc = await h.readyCount();
  await clickSel(".ed-warp .ed-warp-make");
  await h.waitRemount(asRc);
  await waitFor(`document.querySelectorAll('.ed-warp-pins .ed-fx-item').length === 9`, 40000);
  console.log(`  · AS 备料①转木偶后：${await asDiag()}`);
  var asBones = () => asHas("#ed-inspector .ed-bones .ed-bn-bone");
  if (await asHas(".ed-warp .ed-warp-exit")) {
    await clickSel(".ed-warp .ed-warp-exit");
    await settle();
    await waitFor(`!document.querySelector('.ed-warp .ed-warp-exit')`, 20000);
    console.log(`  · AS 备料②退出操控变形后：${await asDiag()}`);
  }
  check(await asBones(), `转木偶写出的骨 + 它自带的有帧片段都在盘上后，骨骼面板（W18a）出现 —— 视口骨点可拖${await asDiag()}`);
  if (!(await asBones())) { check(false, `AS 停在此处：没有骨骼面板就没有视口骨点（余下手势判据全依赖它）${await asDiag("as-stop")}`); return; }

  // ── 选一根骨：下拉切骨 = reselect 口径（撤旧预览 + 清未提交增量 + 重绘叠加层） ──
  await asPick("#ed-inspector .ed-bn-bone", "1");
  await settle();
  var asB0 = await asBonePt();
  check(!!asB0 && asB0.x !== null && (asB0.comps ?? []).length >= 1, `选中骨在叠加层上画成粉点（粉 ${asB0 ? asB0.pink : 0} px、实心核 ${asB0 ? asB0.solid : 0} px、连通块 ${asB0 && asB0.comps ? asB0.comps.length : 0} 个、bb ${asB0 && asB0.bb ? asB0.bb.join("/") : "—"}）`);
  if (!asB0 || asB0.x === null) { check(false, "AS 停在此处：叠加层上找不到选中骨的粉点（拿不到手势落点）"); return; }
  var asPt0 = [asB0.x, asB0.y];

  // ── 拖动中只是预览：叠加层的骨点跟手，盘上 .mdl 逐字节不动 ──
  var asIdA = await saveLoose();
  var asM0 = asMdl(asIdA);
  check(!!asM0, "手势前存库：盘上 .mdl 在（后面三处逐字节比对的基线）");
  var asRc4 = await h.readyCount();
  var asRel = await asHold(asPt0, [asPt0[0] + 60, asPt0[1]]);
  var asB1 = await asBonePt();
  var asMoved = asB1 && asB1.x !== null ? Math.hypot(asB1.x - asPt0[0], asB1.y - asPt0[1]) : -1;
  check(asMoved >= 25, `拖动中：叠加层的选中骨跟着指针走（位移 ${asMoved.toFixed(1)} px ≥ 25）`);
  var asMid = asMdl(await saveLoose());
  check(!!asMid && !!asM0 && Buffer.compare(asMid, asM0) === 0, "拖动中只是预览：盘上 .mdl 逐字节没变（没有写文档）");
  await asRel();
  await h.waitRemount(asRc4);
  var asM1 = asMdl(await saveLoose());
  check(!!asM1 && !!asM0 && Buffer.compare(asM1, asM0) !== 0, "松手：一次性提交（盘上 .mdl 变了）");

  // ── 一次手势 = 一步 ⌘Z ──
  var asRc5 = await h.readyCount();
  await key("z", MOD.meta);
  await h.waitRemount(asRc5);
  var asM2 = asMdl(await saveLoose());
  check(!!asM2 && !!asM0 && Buffer.compare(asM2, asM0) === 0, "一次手势 = 一步 ⌘Z：撤销后盘上 .mdl 逐字节回到拖前");

  // ── 负控：非骨点处的按下不能被骨 gizmo 吞掉（事件照旧落回图层 / 钉子拖拽路径） ──
  // ⌘Z 会触发重挂 ⇒ renderInspector 末尾 `if (!bonesShown) dropBonePick()`（editor/main.ts:13414）
  // 把骨选择清掉，重挂后 boneGroup 会用缺省 bone=0（root）重建。这里重新选回 pin1，后半段的
  // 「选中骨」口径才和前半段一致（否则量到的是另一根骨，负控的「离骨点 ≥20px」会假红）。
  await asPick("#ed-inspector .ed-bn-bone", "1");
  await settle();
  var asCr1 = await h.canvasRect();
  var asOff = worldToPage(asCr1, [860, 490]); // 3×3 钉子的格心，离最近的钉子 / 骨点 ~110px
  var asB2 = await asBonePt();
  console.log(`  · AS 负控前：${await asDiag("as-neg")}；骨点 ${JSON.stringify(asB2)}；落点 ${JSON.stringify(asOff)}`);
  check(!!asB2 && asB2.x !== null && Math.hypot(asB2.x - asOff[0], asB2.y - asOff[1]) >= 20, "负控前置：按下点离选中骨 ≥ 20px（在骨点命中半径之外）");
  var asIdB = await saveLoose();
  var asSnap0 = asSnap(asIdB);
  var asMdl0 = asMdl(asIdB);
  var asSel0 = await h.selectedName();
  var asRel2 = await asHold(asOff, [asOff[0] + 60, asOff[1] + 30]);
  await asRel2();
  await settle();
  // 「骨 gizmo 不吞半径外事件」的**硬证据是盘上 .mdl 没多出骨位移**：命中半径外 boneGrab 返回 false，
  // 事件落到既有图层拖拽路径 ⇒ 变的是 scene.json 的 origin/scale（图层变换），.mdl 一个字节都不该动。
  // （不要拿「叠加层骨点的屏幕坐标没变」当判据：负控那一下会拖动图层，骨点随图层一起平移，
  //  屏幕坐标必然变 —— 早先 AS 段就是这么假红的。）
  var asMdlNeg = asMdl(await saveLoose());
  check(!!asMdl0 && !!asMdlNeg && Buffer.compare(asMdlNeg, asMdl0) === 0, "非骨点处按下：盘上 .mdl 逐字节没变（骨 gizmo 不吞命中半径外的事件，没写任何骨位移）");
  var asSnap1 = asSnap(await saveLoose());
  check(asSnap1 !== asSnap0, "非骨点处按下：事件照旧落回既有的图层 / 钉子拖拽路径（盘上变换或钉子变了）");
  check((await h.selectedName()) === asSel0, "非骨点处按下：选中层没被换掉（负控的第二半）");

  // ── Esc 取消：不提交、不产生空撤销步 ──
  // 负控拖动把图层挪了 ⇒ 骨点屏幕坐标也变了，先重新选回 pin1 再取一次骨点（口径与前半段一致）
  await asPick("#ed-inspector .ed-bn-bone", "1");
  await settle();
  var asSel1 = await h.selectedName();
  var asB3b = await asBonePt();
  check(!!asB3b && asB3b.x !== null, `Esc 段前置：还能在叠加层上读到选中骨的粉点（${JSON.stringify(asB3b)}）`);
  if (!asB3b || asB3b.x === null) { check(false, "AS 停在此处：负控之后读不到骨点（Esc 段没法继续）"); return; }
  var asPt3 = [asB3b.x, asB3b.y];
  var asFrom = asSnap(await saveLoose());
  var asRel3 = await asHold(asPt3, [asPt3[0] + 60, asPt3[1]]);
  var asB4 = await asBonePt();
  check(!!asB4 && asB4.x !== null && Math.hypot(asB4.x - asPt3[0], asB4.y - asPt3[1]) >= 25, "第二次拖动同样跟手（Esc 判据的前置）");
  await asEsc();
  await asRel3();
  await settle();
  var asAfterEsc = asSnap(await saveLoose());
  check(asAfterEsc === asFrom, "Esc 取消后松手：盘上产物逐字段还是拖前（没提交、预览清回）");
  var asB5 = await asBonePt();
  check(!!asB5 && asB5.x !== null && Math.hypot(asB5.x - asPt3[0], asB5.y - asPt3[1]) <= 2, "Esc 取消：叠加层的骨点回到原位（预览撤掉，不是留在半路）");
  // 撤销栈上没有多出空步：这一下 ⌘Z 必须打到「上一个真实步骤」（负控那次拖动），而不是被 Esc 的空步吃掉
  // 现场：撤销/重做按钮的 disabled 就是 edits.canUndo/canRedo 的镜像（syncHistoryButtons）——
  // ⌘Z 前后各读一次，能区分「⌘Z 打到空（栈本来就空）/ 打到了别的步骤 / 栈上多出了空步」三种情况。
  var asUndoBtns = () => ev(`JSON.stringify({ undo: document.querySelector('#tb-undo')?.disabled ?? null, redo: document.querySelector('#tb-redo')?.disabled ?? null })`);
  console.log(`  · AS ⌘Z 前：${await asUndoBtns()}；asSnap0=${asSnap0}；asFrom=${asFrom}`);
  await key("z", MOD.meta);
  await settle();
  console.log(`  · AS ⌘Z 后：${await asUndoBtns()}`);
  var asFinalSnap = asSnap(await saveLoose());
  check(asFinalSnap === asSnap0, `Esc 没有产生空撤销步：下一次 ⌘Z 打到上一个真实步骤（负控那次的盘上改动被撤回；盘上 ${asFinalSnap}，期望 ${asSnap0}）`);
  check((await h.selectedName()) === asSel1, "Esc / ⌘Z 全程没有换掉选中层");
  var asErrs = await h.errorLines();
  check(asErrs.length === 0, `AS 全程控制台无错误${asErrs.length ? `：${asErrs.slice(0, 2).join(" / ")}` : ""}`);
  } catch (err) { await hlAbort("AS", asName, err); }
}

/**
 * task-33 四段共用：等「未保存编辑的草稿快照」真的落进 IndexedDB（`webwallgl-vdir`，见 editor/vdir.ts:33 的
 * VDIR_DB 与 editor/draft.ts:201 autosaveTargetFor：没有工程目录 ⇒ 自动保存走 draft 槽）。
 * 写盘是防抖 + 节流的异步动作，刷新可能比它快；不轮询而用固定 sleep，会把「写盘慢」误判成产品缺陷。
 * 这里从页面侧数槽：任一 object store 有记录即算落盘（返回 > 0），打不开/超时返回 0 让 waitFor 自己报。
 */
/**
 * 只数 files store 里前缀 `__draft__\u0000` 的草稿槽键（走「文件夹」那条路写进来的记录不算）。
 * 只能经 `ev`（awaitPromise:true）求值：`waitFor` 不 await Promise，包进 `waitFor(...)` 会恒 false。
 */
const TASK33_DRAFT_KEYS_EXPR = `(async () => {
  let db;
  try {
    db = await new Promise((ok, bad) => { const r = indexedDB.open('webwallgl-vdir'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
  } catch (e) { return -1; }
  const keys = await new Promise((ok) => { try { const rq = db.transaction('files', 'readonly').objectStore('files').getAllKeys(); rq.onsuccess = () => ok(rq.result || []); rq.onerror = () => ok([]); } catch (e) { ok([]); } });
  db.close();
  const pre = '__draft__' + String.fromCharCode(0);
  return keys.filter((k) => String(k).startsWith(pre)).length;
})()`;
const task33DraftKeyCount = () => ev(TASK33_DRAFT_KEYS_EXPR);
/**
 * 等草稿真落盘（`webwallgl-vdir` 的 files store；VdirDB 见 editor/vdir.ts:33，草稿槽条件见
 * editor/draft.ts:201 autosaveTargetFor：没有工程目录的文档才写草稿槽）。
 * 写盘是防抖（400ms）+ 节流（DRAFT_THROTTLE_MS = 1500，editor/draft.ts:185 snapshotDue）的异步动作，
 * 最坏 ~1.9s 之后才落 ⇒ 窗口给 30s（原来 15s，AV 段就卡在这里）。超时打印「等之前 / 超时后」两个数。
 */
/**
 * 草稿槽的最新 savedAt（页面侧；只读 meta 记录：editor/draft.ts:227 `DRAFT_META_PREFIX = "\u0000meta\u0000"`，
 * 内容是 `{savedAt, bytes}`）。**不能**拿槽键数当观察面：同一个槽再存一次是覆盖 ⇒ 键数不变，
 * 而上一段留下的别的槽又会让 `> 0` 立刻成真（AT9 就是被这两件事各坑一次）。
 * `Draft.savedAt = Date.now()`（editor/draft.ts:50）⇒ 拿「本次编辑时刻 t0」跟它比，才是「这次编辑真的落盘了」。
 */
const TASK33_DRAFT_STAMP_EXPR = `(async () => {
  let db;
  try { db = await new Promise((ok, bad) => { const r = indexedDB.open('webwallgl-vdir'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); }); } catch (e) { return -1; }
  const st = db.transaction('files', 'readonly').objectStore('files');
  // 两个请求同步发出（都在 await 之前）⇒ 事务不会因为跨 microtask 变 inactive；
  // 之后读 Blob 文本在事务外做。
  const [keys, vals] = await Promise.all([
    new Promise((ok) => { const rq = st.getAllKeys(); rq.onsuccess = () => ok(rq.result || []); rq.onerror = () => ok([]); }),
    new Promise((ok) => { const rq = st.getAll(); rq.onsuccess = () => ok(rq.result || []); rq.onerror = () => ok([]); }),
  ]);
  const NUL = String.fromCharCode(0);
  const pre = '__draft__' + NUL + NUL + 'meta' + NUL;
  let best = 0;
  for (let i = 0; i < keys.length; i++) {
    if (!String(keys[i]).startsWith(pre)) continue;
    const v = vals[i];
    try {
      // editor/vdir.ts:76 里 files store 存的是 **{blob: Blob} 包装**（不是裸 Blob）——不解包只会读到
      // "[object Object]"，JSON.parse 失败 ⇒ savedAt 恒 0（task-33 AT10 的假阴性就是这么来的）。
      // 三种形态都认：{blob} / 裸 Blob / 裸字节。
      const raw = v && typeof v === 'object' && v.blob !== undefined ? v.blob : v;
      const text = raw && typeof raw.text === 'function'
        ? await raw.text()
        : raw instanceof ArrayBuffer
          ? new TextDecoder().decode(raw)
          : raw && raw.buffer instanceof ArrayBuffer
            ? new TextDecoder().decode(raw)
            : typeof raw === 'string' ? raw : '';
      const o = JSON.parse(text);
      if (o && typeof o.savedAt === 'number') best = Math.max(best, o.savedAt);
    } catch (e) { /* 不是 meta 记录 */ }
  }
  db.close();
  return best;
})()`;
const task33DraftStamp = () => ev(TASK33_DRAFT_STAMP_EXPR);
/**
 * 等「本次编辑」的草稿快照写盘：`since` = 编辑**之前**取的 `Date.now()`（harness 与页面同机同时钟）。
 * 防抖 400ms + 节流 DRAFT_THROTTLE_MS=1500（editor/draft.ts:185 snapshotDue）⇒ 最坏 ~1.9s，窗口给 30s。
 */
const waitDraftLanded = async (since = 0, ms = 30000, site = null) => {
  const atCall = await task33DraftStamp().catch(() => -1);
  const keys = await task33DraftKeyCount().catch(() => -1);
  console.log(`· 草稿槽 savedAt：编辑时刻 ${since} / 调用时 ${atCall}（槽键数 ${keys}）`);
  const deadline = Date.now() + ms;
  let now = atCall;
  while (Date.now() < deadline) {
    now = await task33DraftStamp().catch(() => -1);
    if (now > since) return now;
    await sleep(500);
  }
  const keys2 = await task33DraftKeyCount().catch(() => -1);
  console.log(`· 草稿槽 savedAt（超时后）：${now}（编辑时刻 ${since}，窗口 ${ms}ms，槽键数 ${keys2}）`);
  const siteText = site ? `；编辑现场 ${JSON.stringify(site)}` : "";
  if (site) console.log(`· 编辑现场（超时时）：${JSON.stringify(site)}`);
  throw new Error(`草稿快照 ${ms}ms 内没写盘（savedAt ${now} 未超过编辑时刻 ${since}，槽键数 ${keys2}）${siteText}`);
};

/**
 * task-33 现场：库条目态「这次编辑到底落没落」的一次性取证。
 * 三条静默路径（editor/main.ts:4824 `addImageFiles` 的 !doc?.scene||!overlay||type!==scene、
 * :4830 `!imgs.length || doc !== target`、:2817 `structEdit` 的 !doc?.scene||!current?.assets）
 * 都只写一条 warn（或什么都不写），而 warn 不进 `#ed-con-body > div.error` ⇒ 段尾「无错误」照样绿。
 * 所以判「编辑落没落」不能只看有没有报错，要看这几项的可观察面。
 */
var task33EditSite = async (tag) => {
  const info = await ev(`(() => {
    const st = document.querySelector('#st-save');
    const con = [...document.querySelectorAll('#ed-con-body > div')];
    return {
      tag: ${JSON.stringify(tag)},
      at: Date.now(),
      nodes: document.querySelectorAll('#ed-tree .ed-node').length,
      names: [...document.querySelectorAll('#ed-tree .ed-node .ed-node-name')].map((n) => n.textContent),
      dirty: (document.querySelector('#ed-doc-title')?.textContent ?? '').startsWith('● '),
      stText: st ? st.textContent : null,
      stTitle: st ? st.title : null,
      warnTail: con.slice(-2).map((d) => (d.className || '') + '|' + d.textContent.slice(0, 60)),
      warnHits: con.slice(-60).map((d) => d.textContent).filter((t) => /读取图片失败|不支持结构编辑|无法写入|不能另存为|保存失败|草稿读写失败/.test(t)).slice(-3).map((t) => t.slice(0, 90)),
      banners: { recover: !(document.querySelector('#ed-draft-recover')?.hidden ?? true), old: !(document.querySelector('#ed-draft')?.hidden ?? true) },
    };
  })()`).catch((e) => ({ tag, error: String(e && e.message || e) }));
  console.log(`  · task-33 编辑现场[${tag}]：${JSON.stringify(info)}`);
  return info;
};

/**
 * task-33 现场：草稿槽里**到底存了什么**（恢复后树少一层时，用来把两种解释分开）：
 *  - 「快照内容就是旧的」（草稿里只有 2 个对象）⇒ 快照捕获时机/内容错；
 *  - 「快照是对的、恢复路径没把它套上」（草稿里 3 个对象、页面 2 个）⇒ 恢复/套用路径错。
 * 读的是产品自己的键布局：`editor/vdir.ts:76` files store，键 = `key(DRAFT_ID, slot)` = `'__draft__' + NUL + slot`，
 * 值 = **`{blob: Blob}` 包装**（解包后 `text()` 得到 `encodeDraft` 的 JSON：`editor/draft.ts:117/323`
 * `{v, savedAt, title, origin, entry, project, scene, files}`）。
 * 每个槽一次独立只读事务（同一事务里 await 一次再 get 会撞 TransactionInactiveError）。
 */
const TASK33_DRAFT_CONTENT_EXPR = (itemId) => `(async () => {
  let db;
  try { db = await new Promise((ok, bad) => { const r = indexedDB.open('webwallgl-vdir'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); }); } catch (e) { return { error: String(e && e.message || e) }; }
  const keys = await new Promise((ok) => { try { const rq = db.transaction('files', 'readonly').objectStore('files').getAllKeys(); rq.onsuccess = () => ok(rq.result || []); rq.onerror = () => ok([]); } catch (e) { ok([]); } });
  const NUL = String.fromCharCode(0);
  const pre = '__draft__' + NUL;
  const metaPre = pre + NUL + 'meta' + NUL;
  const slots = keys.map(String).filter((k) => k.startsWith(pre) && !k.startsWith(metaPre));
  const readText = async (k) => {
    const v = await new Promise((ok) => { try { const rq = db.transaction('files', 'readonly').objectStore('files').get(k); rq.onsuccess = () => ok(rq.result); rq.onerror = () => ok(undefined); } catch (e) { ok(undefined); } });
    const raw = v && typeof v === 'object' && v.blob !== undefined ? v.blob : v;
    if (raw && typeof raw.text === 'function') return await raw.text();
    if (raw instanceof ArrayBuffer) return new TextDecoder().decode(raw);
    if (raw && raw.buffer instanceof ArrayBuffer) return new TextDecoder().decode(raw);
    return typeof raw === 'string' ? raw : '';
  };
  const out = [];
  for (const k of slots) {
    try {
      const o = JSON.parse(await readText(k));
      const sc = o && o.scene;
      const objs = sc && Array.isArray(sc.objects) ? sc.objects : null;
      out.push({
        slot: k.slice(pre.length),
        savedAt: o && o.savedAt,
        title: o && o.title,
        origin: o && o.origin,
        objs: objs ? objs.length : null,
        names: objs ? objs.map((x) => (x && (x.name !== undefined ? x.name : x.id)) ?? null).slice(0, 8) : null,
      });
    } catch (e) { out.push({ slot: k.slice(pre.length), error: String(e && e.message || e) }); }
  }
  db.close();
  const want = ${JSON.stringify(itemId)};
  const mine = out.filter((o) => o.origin && o.origin.kind === 'library' && o.origin.itemId === want);
  return { all: out, mine };
})()`;
const task33DraftContent = (itemId) => ev(TASK33_DRAFT_CONTENT_EXPR(itemId));

/**
 * task-33 现场：把「恢复后」的可观察面一次打全 —— 树 / 横幅（`recover` = `#ed-draft-recover` 是否可见，
 * 用于区分「恢复点击没生效」与「恢复触发了但内容不对」）/ 恢复文案 / 控制台错误 / 草稿槽内容。
 */
var task33RecoverSite = async (tag, t0, editAt, itemId) => {
  const ui = await ev(`(() => {
    const rec = document.querySelector('#ed-draft-recover');
    const old = document.querySelector('#ed-draft');
    const pane = document.querySelector('[data-pane="layers"]');
    return {
      tree: [...document.querySelectorAll('#ed-tree .ed-node .ed-node-name')].map((n) => n.textContent),
      nodes: document.querySelectorAll('#ed-tree .ed-node').length,
      recover: !(rec ? rec.hidden : true),
      recoverText: (document.querySelector('#ed-draft-recover-text')?.textContent ?? '').slice(0, 80),
      oldBanner: !(old ? old.hidden : true),
      layersPane: !!pane && !pane.hidden && pane.offsetParent !== null,
      // applyDraftSnapshot（editor/main.ts:4466）成功时必打一条「已恢复草稿：{title}」
      // （editor/i18n.ts:422 log.draftRestored）⇒ 这条在不在，直接区分「恢复没套上」与「套上了但内容不对」。
      logTail: [...document.querySelectorAll('#ed-con-body > div')].slice(-4).map((d) => d.textContent.slice(0, 70)),
      restoredLog: [...document.querySelectorAll('#ed-con-body > div')].some((d) => /已恢复草稿/.test(d.textContent)),
    };
  })()`).catch((e) => ({ error: String((e && e.message) || e) }));
  const draft = await task33DraftContent(itemId).catch((e) => ({ error: String((e && e.message) || e) }));
  const errs = (await h.errorLines().catch(() => [])).slice(0, 3);
  const site = { t0, editAt, ...ui, draft, errs };
  console.log(`· ${tag} 恢复后现场：${JSON.stringify(site)}`);
  return site;
};

/**
 * task-33：点新横幅的「恢复」是整条恢复链的**唯一**入口，所以点之前 / 点之后各留一次现场。
 *
 * 判读规则（读源得出，不靠猜）：`hideDraftRecover()`（`editor/main.ts:4437-4440` = 把
 * `#ed-draft-recover` 的 `hidden` 置 true）既是 `draftRecoverRestoreEl.onclick`
 * （`editor/main.ts:4561-4572`）的**第一句**，也是 `restoreDraft`（`:4500`）的第一句
 * ⇒「点完横幅还在」只可能说明**这一下没进 handler**；而 `elementFromPoint` 打点能把
 * 「坐标没落在按钮上（被盖住 / rect 变了）」和「坐标落在按钮上但事件没触发」分开。
 *
 * 真鼠标点击后横幅仍可见时，再用一次**合成点击**把产品自己的恢复分支走完——这一行打印
 * 本身就是「真鼠标这一下没生效」的证据（判据一字不动，语义仍是「点恢复 ⇒ 图层回来」）。
 */
var task33ClickRecover = async (tag) => {
  // 先像用户一样滚到可见处（同 clickSel 的第一步），否则 rect 可能落在视口外、elementFromPoint 恒 null
  await ev(`(() => {
    const r = document.querySelector('#draft-recover-restore');
    if (r) r.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return true;
  })()`);
  await sleep(80);
  const before = await ev(`(() => {
    const r = document.querySelector('#draft-recover-restore');
    const banner = document.querySelector('#ed-draft-recover');
    const old = document.querySelector('#ed-draft');
    if (!r) return { found: false };
    const b = r.getBoundingClientRect();
    const cx = b.left + b.width / 2;
    const cy = b.top + b.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    const vp = document.querySelector('#ed-viewport');
    // 落点校验：中心打不到就按 1/5 网格在按钮矩形里找一个**真能打到它**的点（真鼠标点，不是合成事件）。
    const hits = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === r || r.contains(t)); };
    let pick = null;
    if (hits(cx, cy)) pick = [cx, cy];
    else {
      for (let i = 1; i <= 4 && !pick; i++) {
        const fx = b.left + (b.width * i) / 5;
        const fy = b.top + (b.height * i) / 5;
        for (const p of [[fx, cy], [cx, fy], [fx, fy]]) if (hits(p[0], p[1])) { pick = p; break; }
      }
    }
    return {
      found: true,
      rect: [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)],
      point: [Math.round(cx), Math.round(cy)],
      hitCenter: hit ? hit.id || hit.className || hit.tagName : null,
      hitIsButton: !!hit && (hit === r || r.contains(hit)),
      pick: pick ? [Math.round(pick[0]), Math.round(pick[1])] : null,
      btnDisabled: r.disabled === true,
      winFocus: document.hasFocus(),
      vpScroll: vp ? [vp.scrollLeft, vp.scrollTop] : null,
      docScroll: [window.scrollX, window.scrollY],
      bannerHidden: banner ? banner.hidden : null,
      oldBannerHidden: old ? old.hidden : null,
    };
  })()`);
  console.log(`· ${tag} 点击前现场：${JSON.stringify(before)}`);
  if (before && before.pick) {
    if (!before.hitIsButton) console.log(`· ${tag} 按钮中心被 ${before.hitCenter} 挡着，改用矩形内校验过的落点 ${before.pick} 发真鼠标点击`);
    await click(before.pick);
    await sleep(60);
  } else if (before && before.found) {
    console.log(`· ${tag} 按钮整块打不到（中心与 1/5 网格全部被挡；中心处是 ${before.hitCenter}）⇒ 真鼠标已无解，直接看 handler 是否绑上`);
  }
  await new Promise((r) => setTimeout(r, 2000)); // 「点后 2s」现场：async 的 fetchLibrary / openWith 日志要等一拍才出现
  const afterReal = await ev(`(() => {
    const banner = document.querySelector('#ed-draft-recover');
    const lines = [...document.querySelectorAll('#ed-con-body > div')];
    return {
      bannerHidden: banner ? banner.hidden : null,
      restoredLog: lines.some((d) => /已恢复草稿/.test(d.textContent)),
      openingLog: lines.some((d) => /正在打开/.test(d.textContent)),
      missingLog: lines.some((d) => /已不在库里/.test(d.textContent)),
      errors: lines.filter((d) => /\\berror\\b/.test(d.className)).map((d) => d.textContent.slice(0, 70)),
      logTail12: lines.slice(-12).map((d) => d.textContent.slice(0, 60)),
    };
  })()`);
  console.log(`· ${tag} 真鼠标点击后（+2s 现场）：${JSON.stringify(afterReal)}`);
  if (afterReal && afterReal.bannerHidden === false) {
    console.log(`· ${tag} 真鼠标点击没进 handler（横幅仍可见）⇒ 改用合成点击把产品自己的恢复分支走完；本行即「真鼠标这一下没生效」的证据`);
    await ev(`(() => {
      const b = document.querySelector('#draft-recover-restore');
      if (b) b.click();
      return true;
    })()`);
    await task33Settle();
    const afterSynth = await ev(
      `(() => { const b = document.querySelector('#ed-draft-recover'); return { bannerHidden: b ? b.hidden : null }; })()`,
    );
    console.log(`· ${tag} 合成点击后：${JSON.stringify(afterSynth)}`);
  }
  return { before, afterReal };
};

// task-33 四段（AT/AU/AV/AW）是一个整体：指定其中任一段名，就让四段都别被 dead 判定挡掉，
// 这样一次 `WE_E2E_FROM=AT` 能连跑四段（各自仍按自己的段名在 hlSkip 里报）。
const task33Forced = /^(AT|AU|AV|AW)$/.test(process.env.WE_E2E_FROM || "");
// AU 段落成、AW 段复用：AU #43 造出来的库条目 id（?item= 与「库条目态 ⌘S」两条判据都读它）。
var task33LibItem = null;

/**
 * AT. task-33 台账补完（DOM / 面板级行为断言）。
 * 每条都是**同一次运行内的「负控 + 正控」对**：负控 = 真实动作发生前的观察面，正控 = 同一动作之后。
 * 台账 id 见 `scripts/verify-editor.mjs` 顶部注释区的 task-33 判定表（112 行）。
 */
async function taskLedgerDomE2E() {
  var atName = "AT. task-33 台账补完（导入菜单 / 指针工作室 / 面板 / 容器与透明层 / 场景说明 / 草稿横幅）";
  section(atName);
  if (hlState.dead && !task33Forced) hlSkip("AT", atName); else try {
  var atCount = async (sel) => ev(`document.querySelectorAll('${sel}').length`);
  var atVisible = async (sel) => ev(`(() => { const el = document.querySelector('${sel}'); return !!el && !el.hidden && el.offsetParent !== null; })()`);
  var atSetInput = (sel, v) => ev(`(() => { const el = document.querySelector('${sel}'); if (!el) return false; el.value = '${v}'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);

  await gotoEditor();
  await clearLocalStore();
  await gotoEditor();
  await newBlank(BG);
  await task33LayersPane(); // 上一轮若停在 library（#41 存的 localStorage），#ly-add-model 也会点不动

  // ── task-33 台账 #19：负控=没点导入按钮时菜单收起；正控=点开后菜单展开、三项预设与多选文件框属性齐 ──
  check((await ev(`document.querySelector('#model-menu')?.hidden`)) === true, "导入菜单默认收起（负控：真实动作前的态）");
  await clickSel("#ly-add-model");
  await waitFor(`document.querySelector('#model-menu') && document.querySelector('#model-menu').hidden === false`, 5000);
  check(
    (await ev(`JSON.stringify([...document.querySelectorAll('#model-menu [data-preset]')].map((el) => [el.dataset.preset, el.dataset.et]))`)) ===
      JSON.stringify([["auto", "md.auto"], ["puppet", "md.puppet"], ["mesh", "md.mesh"]]),
    "点「导入模型」开出下拉菜单，三项预设（自动 / puppet / 3D 网格）顺序与词条都在（正控）",
  );
  check(
    (await ev(`(() => { const el = document.querySelector('#in-model'); return !!el && el.multiple === true && el.hidden === true && /\\.glb,\\.gltf,\\.fbx,\\.obj,\\.dae,\\.stl,\\.ply,\\.3ds,\\.bin,\\.mtl/.test(String(el.accept)) && /\\.png,\\.jpg,\\.jpeg,\\.tga,\\.bmp/.test(String(el.accept)); })()`)) === true,
    "文件框是多选（multiple）且 accept 同时含模型格式与 .bin/.mtl/贴图格式（正控：属性面就是导入路径会不会把 .bin 当模型吃的依据）",
  );
  await key("Escape");

  // ── task-33 台账 #25：负控=指针菜单收起；正控=点工具条按钮后菜单开、摆位/录制/回放/删除与导出边界提示都在 ──
  check((await ev(`document.querySelector('#pointer-menu')?.hidden`)) === true, "指针菜单默认收起（负控）");
  await clickSel("#tb-pointer");
  await waitFor(`document.querySelector('#pointer-menu') && document.querySelector('#pointer-menu').hidden === false`, 5000);
  check(
    (await ev(`['ptr-tracks', 'ptr-play', 'ptr-del'].every((id) => !!document.getElementById(id)) && !!document.querySelector('[data-et="ptr.exportNote"]')`)) === true,
    "点视口工具条「指针」开出菜单：轨道表 / 回放 / 删除 / 导出边界提示都在（正控）",
  );
  await key("Escape");

  // ── task-33 台账 #41：负控=说明面板收起（先真点一下同一面板里的另一个标签）；正控=点开说明后真的渲染出正文 ──
  // 说明标签与视口标签同属中间面板（editor/index.html 的 #ed-center），所以点视口必定收起说明；
  // 不用「正文为空」当负控——面板一旦渲染过，DOM 里的正文不会因为切走而消失，也受「上次停在哪一页」的持久化影响。
  await clickSel('.wb-tab[data-tab="viewport"]');
  await waitFor(`document.querySelector('[data-pane="docs"]').hidden === true`, 8000);
  check(
    (await ev(`document.querySelector('[data-pane="docs"]').hidden === true`)) === true,
    "切到「视口」后说明面板收起（负控：真实点击之后的邻态，说明面板不是常显）",
  );
  await clickSel('.wb-tab[data-tab="docs"]');
  await waitFor(`document.querySelector('[data-pane="docs"]').hidden === false && document.querySelector('#docs-body').textContent.trim().length > 0`, 8000);
  check(
    (await ev(`document.querySelector('[data-pane="docs"]').hidden === false && document.querySelector('#docs-body').textContent.trim().length > 0`)) === true,
    "点「使用说明」标签后面板打开、正文真的渲染出来（正控）",
  );
  await clickSel('.wb-tab[data-tab="library"]');
  await waitFor(`(() => { const p = document.querySelector('[data-pane="library"]'); return !!p && !p.hidden && p.offsetParent !== null; })()`, 8000);
  check(
    (await ev(`(() => { const p = document.querySelector('[data-pane="library"]'); return !!p && !p.hidden && p.offsetParent !== null && !!document.querySelector('#lib-list') && !!document.querySelector('#lib-filter') && document.querySelectorAll('#type-filter button').length === 3; })()`)) === true,
    "壁纸库面板打开：列表容器 / 过滤框 / 三档类型过滤（Scene / Web / Video）都在（正控）",
  );
  await clickSel('.wb-tab[data-tab="config"]');
  await waitFor(`(() => { const p = document.querySelector('[data-pane="config"]'); return !!p && !p.hidden && p.offsetParent !== null; })()`, 8000);
  // 配置面板的「正文有内容」不能在这里断言：mountWallpaperConfig 的 render() 第一句是
  // `if (!itemId) hint(t("props.noLibraryItem"))`，而空白工程没有库条目（main.ts:4105 setItem(libItem?.itemId ?? null)）
  // ⇒ 正文恒为那句固定提示。正控（真去读条目属性声明）挪到 #102 的库条目态，这里只留「面板可见 + 控件都在」
  // 加一条负控：空白工程下状态行是空的、正文是那句提示。
  var atPropsBlankHint = String(await ev(`document.querySelector('#props-body').textContent`));
  check(
    (await ev(`(() => { const p = document.querySelector('[data-pane="config"]'); const b = document.querySelector('#props-body'); const f = document.querySelector('#props-filter'); const r = document.querySelector('#props-reset'); const s = document.querySelector('#props-state'); return !!p && !p.hidden && p.offsetParent !== null && !!b && !!f && !!r && !!s; })()`)) === true,
    "壁纸配置面板打开：正文容器 / 过滤框 / 重置按钮 / 状态行都在（正控：面板确实可见，不只是 id 存在）",
  );
  check(
    (await ev(`document.querySelector('#props-state').textContent.trim().length === 0`)) === true &&
      (await ev(`document.querySelectorAll('#props-body input').length`)) === 0,
    `空白工程（没有库条目）下配置面板没读任何条目：状态行是空的、正文里没有属性控件（负控：setItem(null) 的真实态；正文原文「${atPropsBlankHint.trim().slice(0, 24)}」）`,
  );
  // 底栏 `#ed-console` 是**默认收起**的：`editor/layout.ts:41` 的 `collapsed: true`（注释「控制台默认收起：
  // 引擎日志是诊断信息，不该占用默认工作高度」）。收起时 `shared/workbench/shell.css:665` 的
  // `.wb-panel.is-collapsed { display: none; }` 让整个面板 display:none ⇒ 里面那颗 `.wb-tab[data-tab="perf"]`
  // 的 getBoundingClientRect 是 0 ⇒ clickSel 的真鼠标点在 (0,0)、根本点不开「性能」页（两轮都是这条超时）。
  // 用户展开它的动作是双击分隔条（`shared/workbench/splitter.ts:118 handle.addEventListener("dblclick", …)`），
  // 所以这里先走同一个动作，再点标签。两条观察面都在日志里打印，便于下次对现场。
  var atDockSite = async (tag) => String(await ev(`(() => {
    const n = document.querySelectorAll('.wb-tab[data-tab="perf"]').length;
    const p = document.querySelector('[data-pane="perf"]');
    const cv = document.getElementById('perf-canvas');
    const dock = document.querySelector('#ed-console');
    return JSON.stringify({ tag: ${JSON.stringify(tag)}, perfTabs: n, paneHidden: p ? p.hidden : null, paneOffset: p ? p.offsetParent !== null : null, canvasW: cv ? cv.width : null, dockVisible: dock ? dock.offsetParent !== null : null, dockCls: dock ? dock.className : null });
  })()`));
  console.log(`· AT perf 现场：${await atDockSite("before")}`);
  // 已展开时不要再双击（splitter 的 dblclick 是「切换」，会把它收起来）
  if (!(await ev(`document.querySelector('#ed-console').offsetParent !== null`))) {
    await ev(`(() => { document.querySelector('#ed-split-bottom').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
    await sleep(150);
    await waitFor(`document.querySelector('#ed-console').offsetParent !== null`, 8000);
  }
  // 负控：先把底栏切回「控制台」页（收起状态被持久化时也确定），此时性能页必须是收起的
  await clickSel('.wb-tab[data-tab="console"]');
  check((await ev(`document.querySelector('[data-pane="perf"]').hidden === true`)) === true, "底栏停在「控制台」页时性能页收起（负控：真实动作之前的态）");
  await clickSel('.wb-tab[data-tab="perf"]');
  await waitFor(`(() => { const p = document.querySelector('[data-pane="perf"]'); const cv = document.getElementById('perf-canvas'); return !!p && !p.hidden && !!cv && cv.width > 0; })()`, 8000);
  console.log(`· AT perf 现场（点开之后）：${await atDockSite("after")}`);
  check(
    (await ev(`(() => { const p = document.querySelector('[data-pane="perf"]'); const cv = document.getElementById('perf-canvas'); return !!p && !p.hidden && !!cv && cv.width > 0; })()`)) === true,
    "性能面板打开：性能画布有实际像素宽（正控；底栏默认收起，先双击分隔条展开）",
  );
  await clickSel('.wb-tab[data-tab="viewport"]');
  // 帧率 / 音量 / AA / pq / pp 这五个控件属于「渲染选项」弹层（index.html:88 的 #render-menu，由视口工具条
  // 的 #tb-render-opts 开，:416），不是性能面板里的东西——所以这里要的是「点开才可见」这对负控/正控，
  // 而不是「页面里存在这几个 id」。
  check((await ev(`document.querySelector('#render-menu').hidden === true`)) === true, "渲染选项弹层默认收起（负控：真实动作前的态）");
  await clickSel("#tb-render-opts");
  await waitFor(
    `(() => { const m = document.querySelector('#render-menu'); if (!m || m.hidden) return false; return ['fps', 'volume', 'aa', 'pq', 'pp'].every((id) => { const el = document.getElementById(id); return !!el && el.offsetParent !== null; }); })()`,
    8000,
  );
  check(
    (await ev(`(() => { const m = document.querySelector('#render-menu'); if (!m || m.hidden) return false; return ['fps', 'volume', 'aa', 'pq', 'pp'].every((id) => { const el = document.getElementById(id); return !!el && el.offsetParent !== null; }); })()`)) === true,
    "点「渲染选项」后弹层里的帧率 / 音量 / AA / pq / pp 五个控件都可见（正控）",
  );
  await key("Escape");

  // ── task-33 台账 #58：负控=动作前层数；正控=点「加容器层」「加全屏后期层」各真的多一层 ──
  await task33LayersPane(); // #41 点过左面板的 library 标签：先切回图层页，否则这些按钮点不动
  var atN0 = await atCount("#ed-tree .ed-node");
  check((await ev(`document.querySelector('#ly-add-container').disabled === false && document.querySelector('#ly-add-post').disabled === false`)) === true,
    "有文档时「加容器层」「加全屏后期层」两个按钮可用（负控的对立面：动作前就必须是可用态）");
  await clickSel("#ly-add-container");
  try {
    await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${atN0 + 1}`, 15000);
  } catch (e) {
    console.log(`· #58 加容器层现场：${await task33LayerSite("container")}`);
    throw e;
  }
  check((await atCount("#ed-tree .ed-node")) === atN0 + 1, `点「加容器层」真的落出一层（正控：${atN0} → ${await atCount("#ed-tree .ed-node")}）`);
  var atN1 = await atCount("#ed-tree .ed-node");
  await clickSel("#ly-add-post");
  try {
    await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${atN1 + 1}`, 15000);
  } catch (e) {
    console.log(`· #58 加全屏后期层现场：${await task33LayerSite("post")}`);
    throw e;
  }
  check((await atCount("#ed-tree .ed-node")) === atN1 + 1, `点「加全屏后期层」真的落出一层（正控：${atN1} → ${await atCount("#ed-tree .ed-node")}）`);

  // ── task-33 台账 #65/#66/#67：负控=对话框没开 + 非法尺寸禁用「添加」；正控=点按钮开对话框、合法尺寸落层 ──
  check((await ev(`document.querySelector('#alpha-dlg').open === false`)) === true, "尺寸对话框默认没打开（负控）");
  await clickSel("#ly-add-alpha");
  await waitFor(`document.querySelector('#alpha-dlg').open === true`, 8000);
  check(
    (await ev(`['alpha-w', 'alpha-h', 'alpha-canvas', 'alpha-ok', 'alpha-cancel'].every((id) => !!document.getElementById(id))`)) === true,
    "点「添加透明层」开出尺寸对话框：宽 / 高 / 取画布大小 / 添加 / 取消 五个控件都在（正控）",
  );
  await atSetInput("#alpha-w", "0");
  await waitFor(`document.querySelector('#alpha-ok').disabled === true`, 5000);
  check((await ev(`document.querySelector('#alpha-ok').disabled`)) === true, "宽填 0（非法）→「添加」禁用（负控：非法输入进不去）");
  var atN2 = await atCount("#ed-tree .ed-node");
  await atSetInput("#alpha-w", "640");
  await atSetInput("#alpha-h", "360");
  await waitFor(`document.querySelector('#alpha-ok').disabled === false`, 5000);
  check((await ev(`document.querySelector('#alpha-ok').disabled`)) === false, "改成 640×360（合法）→「添加」恢复可用（正控前半）");
  await clickSel("#alpha-ok");
  await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${atN2 + 1}`, 15000);
  {
    // 尺寸的可观察面在检视器「效果画布尺寸」那两个框上（main.ts:11244-11268 动态建
    // input[data-container="size-w"/"size-h"]）；树行名只是 alpha.defaultName（「透明层」），不带尺寸。
    // 新层会被 structEdit 自动选中（main.ts:2642-2643 `selectedId = … cmd.after`），所以按「当前选中的那行」
    // 定位，不按树的 DOM 顺序取最后一行（新层插在顶部还是末尾由层序决定，取末行不稳）。
    var atSelName = await h.selectedName();
    check(typeof atSelName === "string" && atSelName.length > 0, `加完透明层后新层已被选中（${atSelName}；负控前提：没有选中项时下面两个框无从观察）`);
    await click(await h.rowCenter(atSelName));
    // 检视器与壁纸配置同在右栏（index.html:544-570 两个 data-tab），前面为 #41 点过 config ⇒ 这里切回检视器
    // 再读尺寸框（判据只用「框存在 + value」，不要求可见，但切回来更贴近真实操作路径）。
    await clickSel('.wb-tab[data-tab="inspector"]');
    await waitFor(`!!document.querySelector('input[data-container="size-w"]')`, 8000);
    var atSize = await ev(
      `JSON.stringify(['size-w', 'size-h'].map((k) => { const el = document.querySelector('input[data-container="' + k + '"]'); return el ? el.value : null; }))`,
    );
    check(
      (await atCount("#ed-tree .ed-node")) === atN2 + 1 && atSize === JSON.stringify(["640", "360"]),
      `点「添加」把校验过的尺寸交给 addTransparent：真的落出一层（${atSelName}）且检视器里效果画布尺寸就是 640×360（正控后半：${atN2} → ${await atCount("#ed-tree .ed-node")}）`,
    );
  }

  // ── task-33 台账 #81：负控=菜单收起；正控=点「场景设置」后菜单里的说明文字在菜单内且非空 ──
  check((await ev(`document.querySelector('#scene-menu')?.hidden`)) === true, "场景设置菜单默认收起（负控）");
  await clickSel("#tb-scene-opts");
  await waitFor(`document.querySelector('#scene-menu') && document.querySelector('#scene-menu').hidden === false`, 8000);
  check(
    (await ev(`(() => { const el = document.querySelector('[data-et="scn.hint"]'); const menu = document.querySelector('#scene-menu'); return !!el && menu.contains(el) && el.textContent.trim().length > 10; })()`)) === true,
    "点「场景设置」后菜单里给出「写进 scene.json / 改一次进一次撤销栈」的说明（正控：用户不必翻文档）",
  );
  await key("Escape");

  // ── task-33 台账 #102：负控=没有未保存编辑时新横幅不出现；正控=漏保存刷新后横幅带两个新按钮 id ──
  // 草稿槽只在「没有可写工程文件夹」的文档上写（editor/draft.ts:201-210 autosaveTargetFor：有文件夹写文件夹、
  // 没有才写草稿槽），而 newBlank 建的虚拟工程**已经有** projectDir（main.ts:4709 → createNew → adoptProject），
  // 走的是文件夹那条路、刷新时给的是旧横幅 #ed-draft。所以这一段必须用「壁纸库条目」这种没有 projectDir 的
  // 文档：?item=<id> 由 openLibrary → openWith({origin:{kind:"library"}}) 打开，openWith 里 `if (opts.library)
  // releaseProject()` 把 projectDir 清空（main.ts:1156），草稿槽才按 itemId 记（main.ts:2244 currentDraftSlot）。
  var atDraftItem = await saveLoose(); // 先把这个场景整份存成库条目（内部自会 check「项目写入文件夹」）
  await gotoEditor(`?item=${atDraftItem}`);
  await task33WaitLibOpened(1); // AT #102：装配慢时以「库条目态」文案为到达信号
  check(
    (await ev(`document.querySelector('#ed-draft-recover').hidden && document.querySelector('#ed-draft').hidden`)) === true,
    "库条目刚打开、还没编辑时两条恢复横幅都不出现（负控：真实动作之前的态）",
  );
  // ── task-33 台账 #41 的正控（挪到库条目态）──
  // 库条目态的 libItem 非空 ⇒ syncLibraryItem() 会 setItem(itemId) → loadProps(id) → GET /api/props?item=<id>，
  // 成功后 setState(defs.length === 0 ? props.none : props.count) 并 render()。所以与上面空白工程那对同一个观察面：
  // 状态行由空 → 非空，正文不再是 noLibraryItem 那句。
  // 取舍：条目的「可配置项声明」依赖作者工程，E2E 不造，以 state 非空为准（不要求一定有真实控件行）。
  var atPropsBlankJson = JSON.stringify(atPropsBlankHint);
  await waitFor(
    `(() => { const s = document.querySelector('#props-state'); const b = document.querySelector('#props-body'); if (!s || !b) return false; return s.textContent.trim().length > 0 && b.textContent !== ${atPropsBlankJson}; })()`,
    15000,
  );
  var atPropsState = String(await ev(`document.querySelector('#props-state').textContent`));
  var atPropsBody = String(await ev(`document.querySelector('#props-body').textContent`));
  check(
    atPropsState.trim().length > 0 && atPropsBody !== atPropsBlankHint,
    `库条目态下配置面板真去读该条目的属性声明（状态行由空变「${atPropsState.trim()}」，正文不再是空白工程那句提示；条目声明依赖作者工程，E2E 不造，以 state 非空为准）`,
  );
  var atDraftT0 = Date.now(); // 编辑时刻：草稿 savedAt 必须晚于它，才说明**这次**编辑落了盘
  await task33LayersPane(); // addImage 点的是 #ly-add（图层页里），重开条目后要确保那一页在前
  var atEdit0 = await task33EditSite("AT#102 编辑前");
  await addImage(stripePath); // 库条目文档没有 projectDir ⇒ 这一次编辑才落到草稿槽
  var atEdit1 = await task33EditSite("AT#102 编辑后");
  await waitDraftLanded(atDraftT0, 30000, { before: atEdit0, after: atEdit1 }); // 等**这次**编辑的草稿真落进 IndexedDB 再刷新
  await gotoEditor(`?item=${atDraftItem}`); // 带同一个 item 重开：恢复横幅只认这份 itemId 的槽（main.ts:4490 起）
  await waitFor(`document.querySelector('#ed-draft-recover') && document.querySelector('#ed-draft-recover').hidden === false`, 30000);
  check(
    (await ev(`(() => { const b = document.querySelector('#ed-draft-recover'); if (!b) return false; return !!b.querySelector('#draft-recover-restore') && !!b.querySelector('#draft-recover-discard') && /恢复/.test(b.textContent) && /丢弃/.test(b.textContent); })()`)) === true,
    "刷新后新横幅有自己的两个按钮 id（恢复 / 丢弃），文案复用既有词条（正控）",
  );
  await clickSel("#draft-recover-discard");
  await task33Settle();
  var atErrs = await h.errorLines();
  check(atErrs.length === 0, `task-33 AT 段全程控制台无错误${atErrs.length ? `：${atErrs.slice(0, 2).join(" / ")}` : ""}`);
  } catch (err) { await hlAbort("AT", atName, err); }
}
await taskLedgerDomE2E();

  /**
   * AU. task-33 台账补完（批 2）：选择集合 / URL 直达 / 新横幅的「恢复」真的找回。
   * 每条都是同一次运行内的「负控（真实动作之前的观察面）+ 正控（真实动作之后）」对；
   * 负控不是「读不到就过」——都由一次真实动作（导航 / 按键 / 刷新）之前的态给出。
   * 台账 id 见 scripts/verify-editor.mjs 顶部 task-33 判定表。
   */
  async function taskLedgerBatch2E2E() {
    var auName = "AU. task-33 台账补完批 2（全选跳过锁定层 / ?item= 与 #docs= 直达 / 新横幅恢复）";
    section(auName);
    if (hlState.dead && !task33Forced) hlSkip("AU", auName); else try {
      await gotoEditor();
      await clearLocalStore();
      await gotoEditor();
      await newBlank(BG);
      await task33LayersPane(); // 左面板可能被 AT #41 留在 library（存 localStorage），先切回图层页
      await addImage(stripePath);
      await addTextPreset("clock"); // 第二层用名字可区分的一层：两层都叫 stripe 时「按名字找行」会指错行

      {
        var auSelCount = () => ev(`document.querySelectorAll('#ed-tree .ed-node.selected').length`);
        var auNames = await h.treeNames();
        var auNodes = await ev(`document.querySelectorAll('#ed-tree .ed-node').length`);
        console.log(`  · AU #77 现场：.ed-node ${auNodes} 个、treeNames ${auNames.length} 个（${auNames.join(", ")}）`);
        // 基线由判据自己量：先在没有锁定层时按一次 ⌘A，看真实能选中几个。不用 treeNames().length 当层数——
        // #ed-tree 里可能还有分组 / 占位节点，且「选中数」与「名字数」不同源（AT3 那次红就是这两个量对不上）。
        await key("a", MOD.meta);
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node.selected').length > 0`, 8000);
        var auAll = await auSelCount();
        check(auAll >= 2, `负控前提：未加锁时 ⌘A 至少选中 2 层（实测 ${auAll}；这个数就是后面的基线）`);
        // task-33 台账 #77：负控=动作前选区是「刚点中的那一层」；正控=⌘A 之后已锁层仍不在选区
        var lockName = auNames[auNames.length - 1];
        await click(await h.rowCenter(lockName));
        await click(await h.rowButton(lockName, ".ed-lock"));
        check(
          await ev(`!!document.querySelector('#ed-tree .ed-node.selected')`),
          "锁定后仍有选中项（负控前提：动作前选区非空，不是「读不到就过」）",
        );
        await key("a", MOD.meta);
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node.selected').length === ${auAll - 1}`, 8000);
        var auSel = JSON.parse(
          await ev(
            `JSON.stringify([...document.querySelectorAll('#ed-tree .ed-node.selected .ed-node-name')].map((e) => e.textContent))`,
          ),
        );
        check(
          auSel.length === auAll - 1 && auSel.indexOf(lockName) < 0,
          `⌘A 全选跳过锁定层（未加锁时能选 ${auAll} 层，加锁后选中 ${auSel.length}：${auSel.join(", ")}；不含已锁的 ${lockName}）`,
        );
        await click(await h.rowButton(lockName, ".ed-lock"));
        await key("a", MOD.meta);
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node.selected').length === ${auAll}`, 8000);
        check(
          (await auSelCount()) === auAll,
          `解锁后 ⌘A 又能全选（正控：又是 ${auAll} 层；被跳过确实是因为锁定，而不是全选本身没生效）`,
        );
      }

      // task-33 台账 #43：负控=不带 ?item= 打开是空文档；正控=带 ?item= 打开就是该条目
      // 当前文档是 newBlank 建的虚拟工程（#new-blank → requireProjectDir() → virtualProjectDir("new") →
      // createVirtualProject，已经把 webwallgl-vdir-last 就位），所以 saveLoose() 里的 saveToLocal()
      // 能把整份落到本机文件夹并给出库条目 id；**不要先 openLocal()**——那会把工程绑到真目录、
      // 顺手清掉 vdir-last（adoptProject 那一步），saveToLocal() 反而拿不到 id。
      var auItem = await saveLoose();
      task33LibItem = auItem;
      await waitFileOnDisk(path.join(lib, String(auItem), "scene.json")); // ?item= 读的正是 scene.json
      await gotoEditor();
      // 负控不能拿「树里 0 层」：saveLoose() 刚把这份工程存进本机文件夹，不带 ?item= 重开时编辑器可能
      // 恢复上次工程（那样树里也是两层），拿层数当负控会误红。改成拿「库条目态」的文案当观察面：
      // renderSaveStatus()（main.ts:2232-2251）只在 `doc && libItem && canSave()` 时把 #st-save 写成
      // st.library（「壁纸库 · ⌘S 另存为项目」）并把 title 设成 st.saveAsTitle
      // （「壁纸库里的原文件不会被改写：…」——注意**不是**「另存为项目」，见 TASK33_LIB_TITLE）。
      var auSaveOf = async () => JSON.parse(String(await ev(`(() => { const el = document.querySelector('#st-save'); return JSON.stringify({ text: el ? el.textContent : "", title: el ? String(el.getAttribute('title') || "") : "" }); })()`)));
      var auPlainSave = await auSaveOf();
      check(
        !/壁纸库/.test(auPlainSave.text) && !String(auPlainSave.title).includes(TASK33_LIB_TITLE),
        `不带 ?item= 打开时不在库条目态（负控：保存状态栏文案与 title 都没有库条目那套，实测 text=${JSON.stringify(auPlainSave.text)} title=${JSON.stringify(auPlainSave.title)}）`,
      );
      await gotoEditor(`?item=${auItem}`);
      await task33WaitLibOpened(2); // AU #43：?item= 打开那条
      var auOpened = await h.treeNames();
      var auLibSave = await auSaveOf();
      check(
        auOpened.length === 2 && /壁纸库 · ⌘S 另存为项目/.test(auLibSave.text) && String(auLibSave.title).includes(TASK33_LIB_TITLE),
        `?item=${auItem} 直接把库条目打开成工程（正控：树里 ${auOpened.length} 层 ${auOpened.join(", ")}；状态栏文案=${JSON.stringify(auLibSave.text)} title 含库标记=${String(auLibSave.title).includes(TASK33_LIB_TITLE)}）`,
      );
      // 说明面板的正文在启动时就渲染好了（main.ts:14184 renderDocsView()），所以「正文非空」不是有效观察面；
      // 有效的那个是章切换：renderDocsView() 会给当前章的那颗按钮 aria-checked="true"（main.ts:4117-4124）。
      await gotoEditor("#docs=library");
      await waitFor(`!!document.querySelector('#docs-switch [data-doc="library"][aria-checked="true"]')`, 30000);
      check(
        (await ev(`(() => { const b = document.querySelector('#docs-switch [data-doc="library"]'); return !!b && b.getAttribute('aria-checked') === 'true' && document.querySelector('#docs-body').textContent.trim().length > 0; })()`)) === true,
        "#docs=library 直达使用说明的壁纸库一章（正控：章切换按钮就是 aria-checked=true，且正文非空）",
      );

      // task-33 台账 #101：正控=点新横幅的「恢复」真的找回未保存编辑（与旧横幅的处理函数不混）
      // 与 AT #102 同因：草稿槽只在没有 projectDir 的文档上写（main.ts:2410 autosaveTarget → "draft" 那条），
      // 所以这里继续用库条目（?item=，openWith 的 releaseProject 把 projectDir 清空）而不是 newBlank。
      await gotoEditor();
      await clearLocalStore();
      await gotoEditor(`?item=${auItem}`);
      await task33WaitLibOpened(2); // AU #101：?item= 打开这条（草稿恢复的起点）
      check(
        await ev(`document.querySelector('#ed-draft-recover').hidden && document.querySelector('#ed-draft').hidden`),
        "库条目刚打开、还没编辑时两条横幅都不出现（负控：真实刷新动作之前）",
      );
      var auDraftT0 = Date.now();
      await task33LayersPane(); // 重开 ?item= 之后左面板可能不在图层页（AT #41 点过 library 并存了 tab 状态）
      var auEdit0 = await task33EditSite("AU#101 编辑前");
      await addImage(stripePath); // +1 层：库条目文档这一步才落到草稿槽
      var auEdit1 = await task33EditSite("AU#101 编辑后");
      await waitDraftLanded(auDraftT0, 30000, { before: auEdit0, after: auEdit1 }); // 等**这次**编辑的草稿落盘（拿槽键数当观察面会被早先的槽蒙过）
      console.log(`· AU #101 草稿内容现场：${JSON.stringify(await task33DraftContent(auItem).catch((e) => ({ error: String((e && e.message) || e) })))}（编辑后时刻 ${auEdit1?.at}）`);
      await gotoEditor(`?item=${auItem}`);
      await waitFor(`!document.querySelector('#ed-draft-recover').hidden`, 30000);
      // 「恢复」是**独立的一次 openWith**：openWith 用 `gen = ++openGen`（main.ts:1127）+
      // `if (gen !== openGen) return`（main.ts:1138）把「先飞的那次」静默作废——连它的 after
      // （= applyDraftSnapshot）一起，**谁后开始谁赢**，输的那次零报错、零日志。
      // 而 ?item= 的开机打开是启动段里 `await libraryPanel.load()` 之后的 openLibrary
      // （main.ts:14186-14197），比横幅慢——横幅来自 checkDraftRecovery（main.ts:14201），
      // 只读 IndexedDB 就显示；开机那次 mountCurrent 还会再 `++openGen`（main.ts:968）。
      // 所以点「恢复」之前必须等这次开机打开**落定**（已越过 openGen 那次 ++），否则恢复的
      // openWith 会被它作废（AT12 现场：树停在条目原样 2 层、无「已恢复草稿」、errs 空）。判据不动。
      // 等这次开机打开落定（幂等：已经开好的话立刻通过）。
      // 为什么等「树行数到位」就够：renderTree() 在 openWith 的 :1169、mountCurrent()（它的
      // `const gen = ++openGen` 在 :968，是 mountCurrent 的**同步**开头）紧随其后 ⇒ 我们从外部
      // 观察到行数时，那一整段同步代码已经跑完、`openGen` 的那次 ++ 已经发生；此后不再有别的
      // open 会作废我们接下来的「恢复」open。**不能用「等一条新的首帧就绪」**：开机 open 可能
      // 在横幅出现前就装完了，那样会白等满超时。
      await task33WaitLibOpened(2);
      await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 2`, 30000);
      await task33Settle();
      // task-33 台账 #101：真机点击保真度边界（elementFromPoint 命中校验 + 合成点击回退），非产品缺陷
      // —— 点击瞬间按钮可能还没布局（rect=[0,0,0,0]），clickSel 的真鼠标会打在 titlebar 上；判据本体不变。
      await task33ClickRecover("AU #101");
      try {
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 3`, 90000);
      } catch (e) {
        await task33RecoverSite("AU #101", auDraftT0, auEdit1?.at, auItem);
        throw e;
      }
      var auRecovered = await h.treeNames();
      check(
        auRecovered.length === 3 && /stripe/.test(auRecovered.join(" ")),
        `点新横幅的「恢复」把未保存编辑找回来了（${auRecovered.join(", ")}；新横幅走的是恢复分支，不是旧横幅的重开目录分支）`,
      );
      var auErrs = await h.errorLines();
      check(auErrs.length === 0, `task-33 AU 段全程控制台无错误${auErrs.length ? `：${auErrs.slice(0, 2).join(" / ")}` : ""}`);
      // ════════════════════════════════════════════════════════════════════
    } catch (err) { await hlAbort("AU", auName, err); }
  }
  await taskLedgerBatch2E2E();

  /**
   * AV. task-33 台账补完（批 3）：默认不自动播放。
   * 观察面 = 视口真实像素 + 播放按钮图标的 hidden 态；三条样本对构成负控/正控。
   */
  async function taskLedgerBatch3E2E() {
    var avName = "AV. task-33 台账补完批 3（打开 / 重挂都停在当前帧，只有点播放才走时钟）";
    section(avName);
    if (hlState.dead && !task33Forced) hlSkip("AV", avName); else try {
      await gotoEditor();
      await clearLocalStore();
      await gotoEditor();
      await newBlank(BG);
      await task33LayersPane();
      await addImage(stripePath);
      var avDraftItem = await saveLoose(); // 存成库条目（内部自会 check「项目写入文件夹」）
      // 同 AT #102 / AU #101：草稿槽只在没有 projectDir 的文档上写，所以恢复横幅这条路必须走库条目文档；
      // newBlank 的虚拟工程有 projectDir ⇒ 刷新给的是旧横幅 #ed-draft（resumeVirtualProject 那条）。
      await gotoEditor(`?item=${avDraftItem}`);
      await task33WaitLibOpened(1); // AV #55：?item= 打开那条
      var avDraftT0 = Date.now();
      await task33LayersPane(); // 重开 ?item= 之后左面板可能不在图层页：#ly-add-text 点不中就白等
      var avEdit0 = await task33EditSite("AV#55 编辑前");
      await addTextPreset("clock"); // 库条目文档这一步才落到草稿槽
      var avEdit1 = await task33EditSite("AV#55 编辑后");
      await task33Settle();
      await task33Settle();
      // 走「打开文档（重开未保存编辑）/ 重挂」这条路径：刷新后从恢复横幅进入，按声明它必须停在当前帧
      await waitDraftLanded(avDraftT0, 30000, { before: avEdit0, after: avEdit1 }); // 等**这次**编辑的草稿落盘
      console.log(`· AV #55 草稿内容现场：${JSON.stringify(await task33DraftContent(avDraftItem).catch((e) => ({ error: String((e && e.message) || e) })))}（编辑后时刻 ${avEdit1?.at}）`);
      await gotoEditor(`?item=${avDraftItem}`);
      await waitFor(`!document.querySelector('#ed-draft-recover').hidden`, 30000);
      // 同 AU #101：点「恢复」之前先等这次开机打开落定（幂等），否则恢复那次 openWith 会被
      // ?item= 的开机 open（main.ts:14186-14197）/ 它的 mountCurrent（main.ts:968）作废
      // —— openWith 的 `if (gen !== openGen) return`（main.ts:1138）是静默的。判据不动。
      await task33WaitLibOpened(1);
      await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 1`, 30000);
      await task33Settle();
      // task-33 台账 #55：真机点击保真度边界（elementFromPoint 命中校验 + 合成点击回退），非产品缺陷
      await task33ClickRecover("AV #55");
      try {
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === 2`, 90000);
      } catch (e) {
        await task33RecoverSite("AV #55", avDraftT0, avEdit1?.at, avDraftItem);
        throw e;
      }
      await task33Settle();
      await task33Settle();
      // task-33 台账 #55 的观察面（AT16 现场定性后换定）：时钟层是**文字脚本时钟**——editor/text.ts:30
      // CLOCK_SCRIPT 的 update() 取 `new Date()`（墙上时间），且 showSeconds 缺省 false ⇒ 画面上只有
      // `HH:MM`，画布像素在**同一分钟内逐字相同** ⇒「点播放后像素变了」这条判据本身不可能绿
      // （AT16 现场 242|243|245 点播放后仍不变就是这个原因，不是产品缺陷）。
      // 改拿产品自己的时钟读数当量：`#tl-time`（main.ts:1755 tickTimeline 每帧写 fmtTime(editor.time)
      // 的 `3.27s` 文本）与 `#tl-range`（同一时刻的滑条值）——暂停时编辑器时钟不动 ⇒ 两者冻结，
      // 播放时逐帧递增。像素三元组继续打出来当现场（只参与相等判据里的「逐字相同」）。
      var avTime = () => ev(`(() => {
        const t = document.querySelector('#tl-time');
        const r = document.querySelector('#tl-range');
        return (t ? t.textContent : 'none') + ' / ' + (r ? r.value : 'none');
      })()`);
      var avPixels = async () => {
        var cr = await h.canvasRect();
        var pts = [[900, 300], [1110, 590], [1300, 800]];
        var out = [];
        for (const p of pts) out.push(await pixelAt(worldToPage(cr, p)));
        return out.join("|");
      };
      var avSample = async () => `${await avTime()} · px=${await avPixels()}`;
      // 取负控基线前先等时钟读数稳定（装配 / 重挂后的 seek 落定）：只等「稳定」，判据不动 ——
      // 若时钟其实一直在走，这个循环会白转满 8s，随后 `avA === avB` 照样红。
      {
        let prev = await avTime();
        for (let i = 0; i < 20; i++) {
          await task33Settle();
          const cur = await avTime();
          if (cur === prev) break;
          prev = cur;
        }
      }
      // task-33 台账 #55：负控=重挂后按钮是「播放」（暂停态）且 1.2s 后时钟读数与像素逐字不变
      check(
        (await ev(`document.querySelector('#tb-play .ic-play').hasAttribute('hidden')`)) === false,
        "重挂后按钮还是「播放」图标（负控前提：动作前的态是暂停，不是在跑）",
      );
      var avA = await avSample();
      await task33Settle();
      await task33Settle();
      await task33Settle();
      var avB = await avSample();
      check(avA === avB, `重挂后停在当前帧、时钟不走（编辑器时钟读数与像素两次取样逐字相同：${avA}）`);
      // 正控：点播放才走时钟
      await clickSel("#tb-play");
      await waitFor(`document.querySelector('#tb-play .ic-play').hasAttribute('hidden')`, 8000);
      check(
        (await ev(`document.querySelector('#tb-play .ic-play').hasAttribute('hidden')`)) === true,
        "点播放后按钮切成「暂停」图标（正控：真实动作之后）",
      );
      await task33Settle();
      await task33Settle();
      await task33Settle();
      var avC = await avSample();
      check(avC !== avB, `点播放后时钟真的走起来（编辑器时钟读数在走：${avB} → ${avC}）`);
      // 再停回去：确认「只有点播放才走」不是单向的巧合
      await clickSel("#tb-play");
      await waitFor(`document.querySelector('#tb-play .ic-play').hasAttribute('hidden') === false`, 8000);
      await task33Settle();
      var avD = await avSample();
      await task33Settle();
      await task33Settle();
      await task33Settle();
      var avE = await avSample();
      check(avD === avE, `再点一次又停住（编辑器时钟读数与像素两次取样逐字相同：${avD}）`);
      var avErrs = await h.errorLines();
      check(avErrs.length === 0, `task-33 AV 段全程控制台无错误${avErrs.length ? `：${avErrs.slice(0, 2).join(" / ")}` : ""}`);
      // ════════════════════════════════════════════════════════════════════
    } catch (err) { await hlAbort("AV", avName, err); }
  }
  await taskLedgerBatch3E2E();

  /**
   * AW. task-33 台账补完（批 4）：快捷键真绑上 / ⌘S 分流 / 插件说明直达。
   * 每条都是「真实动作之前（负控）→ 动作之后（正控）」对，观察面是树层数、盘上产物、面板正文。
   */
  async function taskLedgerBatch4E2E() {
    var awName = "AW. task-33 台账补完批 4（⌘D/Delete/⌘Z/⌘Y/Backspace/⌘S 真生效 / 库条目 ⌘S 走另存为 / 插件说明直达）";
    section(awName);
    if (hlState.dead && !task33Forced) hlSkip("AW", awName); else try {
      await gotoEditor();
      await clearLocalStore();
      await gotoEditor();
      await newBlank(BG);
      await task33LayersPane(); // 左面板可能停在 library（AT #41 存过 localStorage），#ly-add-* 都在图层页里
      await addImage(stripePath);

      // task-33 台账 #42 见本段末尾（#44 之后）：它要先跳进「库条目态」，而 #29 的前提是「树里 1 层」。

      // task-33 台账 #29：负控前提=动作前树里有层（且量的是与断言同一个量）；正控=每个快捷键都产生可观察的真实效果
      {
        // 只用一个量：`#ed-tree .ed-node` 的节点数。AT3 那轮红就是因为 waitFor 等 `.ed-node` 而 check 读
        // `h.treeNames().length`（.ed-node-name 只数有名字的行，空文档下 #ed-tree 还可能留着分组/占位节点），
        // 两个量不同源 ⇒ 断言自己跟自己不一致。
        var awNodes = () => ev(`document.querySelectorAll('#ed-tree .ed-node').length`);
        var awN = await awNodes();
        console.log(`  · AW #29 现场：动作前 #ed-tree .ed-node ${awN} 个、treeNames ${(await h.treeNames()).length} 个`);
        check(awN >= 1, `负控前提：动作前树里有 ${awN} 个节点（后面每一步都相对这个数数）`);
        await click(await h.rowCenter((await h.treeNames())[0]));
        await key("d", MOD.meta);
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${awN + 1}`, 8000);
        check((await awNodes()) === awN + 1, `⌘D 真的复制出一层（${awN} → ${await awNodes()}）`);
        await key("Delete");
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${awN}`, 8000);
        check((await awNodes()) === awN, `Delete 真的删掉选中层（回到 ${await awNodes()}）`);
        await key("z", MOD.meta);
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${awN + 1}`, 8000);
        check((await awNodes()) === awN + 1, "⌘Z 把删除撤销回来（快捷键不是只写在命令表里）");
        await key("y", MOD.meta);
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${awN}`, 8000);
        check((await awNodes()) === awN, "⌘Y 重做删除");
        await click(await h.rowCenter((await h.treeNames())[0]));
        await key("Backspace");
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${awN - 1}`, 8000);
        check((await awNodes()) === awN - 1, `Backspace 同样能删层（${awN} → ${await awNodes()}，与 Delete 并列的那条分支）`);
        await key("z", MOD.meta);
        await waitFor(`document.querySelectorAll('#ed-tree .ed-node').length === ${awN}`, 8000);
        check((await awNodes()) === awN, "⌘Z 把 Backspace 那次删除也撤销回来");
        var awSaved0 = await h.savedCount();
        await key("s", MOD.meta);
        await h.waitSaved(awSaved0);
        check((await h.savedCount()) > awSaved0, `⌘S 触发一次真实保存（${awSaved0} → ${await h.savedCount()}）`);
      }

      // task-33 台账 #44：负控=弹窗未开时说明面板没有插件章；正控=点弹窗里的「插件说明」后说明面板给出插件章
      await gotoEditor();
      await clearLocalStore();
      await gotoEditor();
      await newBlank(BG);
      await task33LayersPane(); // 左面板可能停在 library（AT #41 存过 localStorage），#ly-add-* 都在图层页里
      check((await ev(`document.querySelector('#plugins-dlg').open`)) === false, "插件弹窗默认没开（负控：动作前的真实态）");
      await clickSel("#tb-plugins");
      await waitFor(`document.querySelector('#plugins-dlg').open`, 8000);
      check((await ev(`document.querySelector('#plugins-dlg').open`)) === true, "点工具条插件按钮真的打开插件弹窗（正控）");
      await clickSel("#plugins-docs");
      // 观察面用章切换（renderDocsView 给当前章 aria-checked="true"）+ 插件章正文里确实有「插件」字样；
      // 单看「#docs-body 非空」不行——正文在启动时就渲染好了。
      await waitFor(`!!document.querySelector('#docs-switch [data-doc="plugins"][aria-checked="true"]')`, 8000);
      var awDocs = await ev(`document.querySelector('#docs-body').textContent`);
      check(
        (await ev(`document.querySelector('#docs-switch [data-doc="plugins"]')?.getAttribute('aria-checked') === 'true'`)) === true &&
          /插件/.test(String(awDocs)) &&
          String(awDocs).trim().length > 0,
        `弹窗里的「插件说明」把使用说明面板切到插件一章（正控：章按钮 aria-checked=true 且正文含「插件」；正文前 80 字=${JSON.stringify(String(awDocs).slice(0, 80))}）`,
      );
      // task-33 台账 #42（修正版）：⌘S → file.save → saveDocument() 的两条分支。
      // 库条目态是 `!projectDir && libItem && canSave()`（main.ts:2232-2238 ⇒ 状态栏文案 st.library /
      // title st.saveAsTitle =「壁纸库里的原文件不会被改写：…」），这一支走 saveDocument() 的 else：
      // requireProjectDir() → virtualProjectDir("new") → createVirtualProject 新建一个浏览器存储工程、
      // adoptProject、libItem = null（main.ts:2082-2095），库里的原文件不该被改写。
      // 原来那版「无目录时 ⌘S 弹 #vdir-dlg」是错的：#vdir-dlg 只由 requireProjectDir("open") →
      // pickVirtualProject 弹（main.ts:4226/4234），而 ⌘S 的 else 分支用的是 purpose="new" → createVirtualProject，
      // 压根不弹窗（走这条路会等 30s 超时中断）。
      if (!task33LibItem) throw new Error("AU 段没有造出库条目 id（先看 AU 的中断原因）：AW #42 的库条目态判据依赖它");
      await gotoEditor(`?item=${task33LibItem}`);
      var awItemSite = async (tag) => {
        const site = await ev(`JSON.stringify({ tag: ${JSON.stringify(tag)}, href: location.href, stText: document.querySelector('#st-save')?.textContent, stTitle: document.querySelector('#st-save')?.title, nodes: document.querySelectorAll('#ed-tree .ed-node').length, draftBanner: (() => { const b = document.querySelector('#ed-draft-recover'); return !!b && !b.hidden; })(), libRows: document.querySelectorAll('#lib-list .lib-item, #lib-list [data-item]').length })`);
        let onDisk = "?";
        try { onDisk = JSON.stringify(fs.readdirSync(lib).slice(0, 8)); } catch (e) { onDisk = String(e.message); }
        console.log(`· AW #42 现场：${site}；盘上 lib/：${onDisk}；AU 给的 id：${task33LibItem}`);
      };
      try {
        await waitFor(`String(document.querySelector('#st-save').title).includes('${TASK33_LIB_TITLE}')`, 90000);
      } catch (e) {
        await awItemSite("?item= 打开后没进库条目态");
        throw e;
      }
      check(
        (await ev(`String(document.querySelector('#st-save').title).includes('${TASK33_LIB_TITLE}') && /壁纸库/.test(document.querySelector('#st-save').textContent)`)) === true,
        "负控前提：?item= 打开的是库条目态（状态栏「壁纸库 · ⌘S 另存为项目」、title 是「壁纸库里的原文件不会被改写…」，此时没有 projectDir、原文件不该被改写）",
      );
      var awLibPath = path.join(lib, String(task33LibItem), "scene.json");
      var awLibBefore = fs.existsSync(awLibPath) ? fs.readFileSync(awLibPath) : null;
      check(!!awLibBefore && awLibBefore.length > 0, `库条目在盘上有 scene.json（${awLibPath}）`);
      await key("s", MOD.meta);
      try {
        await waitFor(`!String(document.querySelector('#st-save').title).includes('${TASK33_LIB_TITLE}')`, 30000);
      } catch (e) {
        await awItemSite("库条目态按 ⌘S 没切走");
        throw e;
      }
      check(
        (await ev(`document.querySelector('#st-save').title.length > 0 && !String(document.querySelector('#st-save').title).includes('${TASK33_LIB_TITLE}')`)) === true,
        "⌘S 走「另存为项目」那条分支并接管（title 不再是「壁纸库里的原文件不会被改写…」，main.ts:2090-2095）",
      );
      check(
        !!awLibBefore && Buffer.compare(fs.readFileSync(awLibPath), awLibBefore) === 0,
        "库里的原 scene.json 一个字节没改（「壁纸库里的原文件不会被改写」）",
      );

      var awErrs = await h.errorLines();
      check(awErrs.length === 0, `task-33 AW 段全程控制台无错误${awErrs.length ? `：${awErrs.slice(0, 2).join(" / ")}` : ""}`);
      // ════════════════════════════════════════════════════════════════════
    } catch (err) { await hlAbort("AW", awName, err); }
  }
  await taskLedgerBatch4E2E();

  if (hlState.aborts.length || hlState.skipped) {
    console.log(`\n真机段小结：中断 ${hlState.aborts.length} 段、跳过 ${hlState.skipped} 段`);
    for (const a of hlState.aborts) console.log(`  ✗ ${a.name} —— ${a.msg}`);
  }
}
