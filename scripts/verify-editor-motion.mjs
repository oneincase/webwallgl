/** Real WebGL regression for editor motion tools. Uses an isolated browser profile and a blank project. */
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
  s = instrument(await launchHeadless({ url, task: "verify-editor-motion", ...size }), size);
  const expr = (body) => `(()=>{const q=x=>document.querySelector(x),click=x=>q(x).click(),set=(x,v)=>{
    const el=q(x);el.focus();el.value=v;el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}))
  }; ${body}})()`;
  const run = (body) => s.evaluate(expr(body));
  const wait = (predicate) => s.waitFor(expr("return " + predicate), { timeoutMs: 20000 });
  const ready = (predicate) =>
    wait(`!q("#tb-export").disabled && /^(已保存|Saved)$/.test(q("#st-save").textContent) && (${predicate})`);
  const count = (n) => 'document.querySelectorAll(".mt-key").length === ' + n;
  const path = () => run('return q(".mt-graph path").getAttribute("d")');
  await wait('q("#mt-open") && !q("#tb-new").disabled');
  assert.notEqual(await run('return q("#ed-filter").placeholder'), "ph.treeFilter");
  await run('click("#tb-new");click("#new-blank")');
  await ready('!q("#ly-add-text").disabled');
  await run('click("#ly-add-text");click("[data-preset=plain]")');
  await ready('q("[data-property=pointsize] button")');
  await run('click("[data-action=in]");click("[data-action=grid]")');
  assert.match(await run('return q("#ed-stage").style.transform'), /scale\(1\.25\)/);
  await run('click("[data-action=fit]");set("#ws-mode","anim")');
  await ready('!q("#mt-panel").hidden && q("[data-property=pointsize] button")?.textContent==="◇"');
  await run('click("[data-property=pointsize] button")');
  await ready(count(1));
  await run('set("#tl-range",1)');
  await wait('q("#tl-time").textContent==="1.00s"');
  await run('set("[data-text=size]",52)');
  await ready(count(2));
  await run('click("[data-tool=auto]");click(".ed-insp-tab[data-tab=props]");set(".ed-form input[type=number]",680)');
  await ready(count(4));
  assert.equal(await run('return q("[data-text=size]").value'), "52");
  await run('document.querySelectorAll(".mt-track > button")[1].click()');
  await wait('q(".mt-graph circle")');
  const original = await path();
  const pt = await run(
    'const r=q(".mt-graph circle").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}',
  );
  for (const [type, dx, dy] of [
    ["mousePressed", 0, 0],
    ["mouseMoved", 25, -43],
    ["mouseReleased", 25, -43],
  ]) {
    await s.pageCdp.send("Input.dispatchMouseEvent", {
      type,
      x: pt.x + dx,
      y: pt.y + dy,
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
    });
  }
  await ready('q(".mt-graph path")?.getAttribute("d") !== ' + JSON.stringify(original));
  const modified = await path();
  assert.notEqual(original, modified);
  await run('click("#tb-undo")');
  await ready('q(".mt-graph path")?.getAttribute("d") === ' + JSON.stringify(original));
  await run('click("#tb-redo")');
  await ready('q(".mt-graph path")?.getAttribute("d") === ' + JSON.stringify(modified));
  // Compare the actual interpolated point size, independent of dock height on reopen.
  async function midpoint() {
    await run('set("#tl-range",0.5)');
    await wait(
      'q("#tl-time").textContent==="0.50s" && Number(q("[data-text=size]")?.value)>42 && Number(q("[data-text=size]")?.value)<52',
    );
    return run('return Number(q("[data-text=size]").value)');
  }
  const value = await midpoint();
  await s.pageCdp.send("Page.reload", {});
  await wait('q("#ed-draft") && !q("#ed-draft").hidden');
  await run('click("#draft-restore")');
  await ready(count(4));
  await run('q(".ed-node").click()');
  assert.equal(await midpoint(), value);
  // Select the two one-second keys with a real marquee, then move them together.
  const lanes = await run(`return [...document.querySelectorAll(".mt-lane")].map(lane=>{
    const r=lane.lastElementChild.getBoundingClientRect();
    return {x:r.left+r.width/2,y:r.top+r.height/2,width:lane.clientWidth}
  })`);
  async function drag(x, y, dx, dy) {
    for (const [type, t] of [
      ["mousePressed", 0],
      ["mouseMoved", 1],
      ["mouseReleased", 1],
    ]) {
      await s.pageCdp.send("Input.dispatchMouseEvent", {
        type,
        x: x + t * dx,
        y: y + t * dy,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    }
  }
  const [a, b] = lanes;
  await drag(a.x - 20, a.y - 9, 40, b.y - a.y + 18);
  await wait('document.querySelectorAll(".mt-key.picked").length === 2');
  await drag(a.x, a.y, a.width / 6, 0);
  await ready(`document.querySelectorAll('.mt-key[title$="45f"]').length === 2`);
  await run('click("#tb-undo")');
  await ready(`document.querySelectorAll('.mt-key[title$="30f"]').length === 2`);
  console.log("✓ Motion: 2 tracks, 4 keys, Bézier edit, undo / redo, reload, midpoint", value);
} finally {
  await s?.close();
  await server.close();
}
