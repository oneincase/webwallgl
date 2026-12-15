/** Real WebGL regression for editor studio tools. Uses an isolated browser profile and a blank project. */
import assert from "node:assert/strict";
import { createServer } from "vite";
import { launchHeadless, instrument } from "./headless-gpu.mjs";
import { ROOT } from "./lib/verify-kit.mjs";

const server = await createServer({
  root: ROOT,
  server: { host: "127.0.0.1", port: 0, open: false, strictPort: false, hmr: false, watch: null },
  logLevel: "error",
});
let s;
try {
  await server.listen();
  const url = "http://127.0.0.1:" + server.httpServer.address().port + "/editor/";
  const size = { width: 1440, height: 940 };
  s = instrument(await launchHeadless({ url, task: "verify-editor-studio", ...size }), size);
  const expr = (body) => `(()=>{const q=x=>document.querySelector(x),click=x=>q(x).click(),set=(x,v)=>{
    const el=q(x);el.focus();el.value=v;el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}))
  }; ${body}})()`;
  const run = (body) => s.evaluate(expr(body));
  const wait = (predicate) => s.waitFor(expr("return !!(" + predicate + ")"), { timeoutMs: 20000 });
  const ready = (predicate) =>
    wait(`!q("#tb-export").disabled && /^(已保存|Saved)$/.test(q("#st-save").textContent) && (${predicate})`);

  const tab = async (i) => {
    await run('if(!q(".studio").open)click("#tb-studio");document.querySelectorAll(".studio nav button")[' + i + "].click()");
  };
  const press = async (re) => {
    const sel = '[...document.querySelectorAll(".studio-body button")].find(b=>/' + re + "/.test(b.textContent))";
    await wait(sel + " && !" + sel + ".disabled");
    await run(sel + ".click()");
  };
  const nodes = (n) => ready('document.querySelectorAll(".ed-node").length===' + n);
  await wait('q("#tb-studio")&&!q("#tb-new").disabled');
  await run('click("#tb-new");click("#new-blank")');
  await ready('!q("#ly-add-text").disabled');
  await run('click("#ly-add-text");click("[data-preset=plain]")');
  await nodes(1);
  await tab(3);
  await wait('q(".studio-body input")');
  await run('set(".studio-body input","studioTest")');
  await press("新建属性|New property");
  await wait('q(".studio-body").textContent.includes("studioTest")');
  await press("用户试用|Test as user");
  await wait('q(".studio-body section:not([hidden]) [data-prop=studioTest]")');
  await tab(5);
  await press("冬日飘雪|Winter");
  await nodes(2);
  await run('click("#tb-undo")');
  await nodes(1);
  await run('click("#tb-redo")');
  await nodes(2);
  console.log("✓ Design, quick animation with particles, single undo and redo");
  await tab(0);
  await wait('q(".studio-body").textContent.includes("particles/editor/")');
  await run('q(".studio").close();[...document.querySelectorAll(".ed-node")].find(e=>/雪|snow/i.test(e.textContent)).click()');
  await tab(2);
  await wait('q(".studio-body canvas")&&q(".studio-body input[type=range]")');
  await run('set(".studio-body input[type=range]",180)');
  await press("^应用$|^Apply$");
  await ready('!q(".studio").open');
  await run('[...document.querySelectorAll(".ed-node")].find(e=>!/雪|snow/i.test(e.textContent)).click()');
  await tab(2);
  await wait('q(".studio-body canvas")');
  const pt = await run(
    'const c=q(".studio-body canvas");c.scrollIntoView();const r=c.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}',
  );
  for (const [type, dx] of [
    ["mousePressed", 0],
    ["mouseMoved", 50],
    ["mouseReleased", 50],
  ])
    await s.pageCdp.send("Input.dispatchMouseEvent", {
      type,
      x: pt.x + dx,
      y: pt.y,
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
    });
  await wait('parseInt(q(".studio-body small").textContent)>0');
  await press("添加效果|Add effect");
  await ready('!q(".studio").open');
  await tab(0);
  await wait('q(".studio-body").textContent.includes("brush_wave_")');
  console.log("✓ Box emitter editing and masked shader assets");
  await tab(1);
  await press("保存版本|Save version");
  await wait('/手动|Manual/.test(q(".studio-body").textContent)');
  await tab(4);
  await press("时钟|Clock");
  await nodes(3);
  await tab(6);
  await wait('q(".studio-code .cm-content")');
  await tab(7);
  await wait('q(".studio-body").textContent.includes("scene.pkg")');
  const result = await run('return q(".studio-body").textContent.slice(0,270)');
  assert.match(result, /· 0 (错误|errors)/);
  console.log(result);
  await tab(1);
  await wait('/手动|Manual/.test(q(".studio-body").textContent)');
  await run(
    '[...document.querySelectorAll(".studio-body .studio-row")].find(r=>/手动|Manual/.test(r.textContent)).querySelector("button").click()',
  );
  await nodes(2);
  await tab(0);
  await wait('q(".studio-body").textContent.includes("brush_wave_")');
  await press("检查引用和重复文件|Audit references");
  await wait('/检查完成|Audit complete/.test(q(".studio-body").textContent)');
  assert.match(await run('return q(".studio strong").textContent'), /副本|copy/);
  await run('q(".studio").close();set("#lang","en")');
  await wait('q("#tb-studio").textContent==="Studio"');
  console.log("✓ Asset list, manual snapshot, clock, CodeMirror, preflight and restore to independent copy");
} catch (e) {
  console.error(await s?.evaluate('document.querySelector(".studio")?.textContent.slice(0,450)'));
  throw e;
} finally {
  await s?.close();
  await server.close();
}
