// Run from the WebWallGL root. The browser receives only synthetic local files.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "vite";
import { launchHeadless, instrument } from "./headless-gpu.mjs";
import { writePkg } from "../renderer/vendor/we-scene/pkg/container.js";
import { coastAssets } from "./lib/wwl-region-fixture.mjs";
import { fixtureAssets } from "./lib/wwl-rig-fixture.mjs";
import { digest } from "../tools/wwl/project.mjs";

const p = {
  type: "scene",
  title: "Review test",
  file: "scene.json",
  general: {
    properties: {
      glow: { type: "slider", min: 0, max: 100, step: 1, value: 72 },
      react: { type: "slider", min: 0, max: 100, step: 1, value: 58 },
    },
  },
};
const scene = {
  general: { orthogonalprojection: { width: 640, height: 360 }, cameraparallax: true },
  objects: [
    { id: 1, name: "Image", image: "models/fixture.json", origin: "320 180 0" },
    { id: 2, name: "Rig", image: "models/strip.json", origin: "160 100 0" },
    { id: 3, name: "Body", image: "models/strip.json", origin: "320 140 0" },
    { id: 4, name: "Head", image: "models/strip.json", origin: "318 175 0" },
    { id: 9, name: "Coast", image: "models/coast.json", origin: "320 180 0" },
    { id: 6, name: "Hair", image: "models/strip.json", origin: "330 180 0" },
    { id: 5, name: "Brush", image: "models/strip.json", origin: "480 140 0" },
  ],
};
const data = {
  "project.json": Buffer.from(JSON.stringify(p)),
  "scene.pkg": Buffer.from(
    writePkg([
      ...fixtureAssets(),
      ...coastAssets(640, 360),
      { name: "scene.json", data: Buffer.from(JSON.stringify(scene)) },
      {
        name: "models/fixture.json",
        data: Buffer.from(JSON.stringify({ width: 640, height: 360, material: "materials/fixture.json" })),
      },
      {
        name: "materials/fixture.json",
        data: Buffer.from(JSON.stringify({ passes: [{ shader: "genericimage2", textures: [] }] })),
      },
    ]),
  ),
};
const proposal = {
  schema: "wwl.proposal/0.1",
  base: { sha256: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, digest(v)])) },
  operations: [
    {
      op: "animateRegions",
      layerId: 9,
      expectedEffects: 0,
      strengths: { water: 0.6, clouds: 0.5, foliage: 0.4 },
      parallax: {
        pin: [],
        planes: {
          size: [96, 54],
          skyline: [
            [0, 28],
            [96, 28],
          ],
          frame: [
            [
              [0, 45],
              [96, 45],
              [96, 54],
              [0, 54],
            ],
          ],
          waterline: 30,
        },
      },
    },
    { op: "rigCharacter", parts: { body: 3, head: 4 }, follow: [{ layerId: 6, parentId: 4, anchor: [0.5, 0.1], swing: 2, pin: "top" }] },
    { op: "refineAlpha", layerId: 5, strokes: [{ mode: "erase", center: [0.48, 0.48], radius: 0.07 }] },
    {
      op: "rigImageLayer",
      layerId: 2,
      pin: "top",
      keyframes: [
        [0, 0],
        [0.25, 1],
        [0.7, -1],
        [1, 0],
      ],
      brushes: [{ center: [0.5, 0.5], radius: 0.15, strength: 0.15, bone: 2 }],
    },
    { op: "addTextLayer", preset: "clock" },
    { op: "addSpectrum" },
    { op: "addPointerTrail" },
    { op: "setParameterDefault", path: "parameters[glow].default", expected: 72, value: 26 },
    { op: "setParameterDefault", path: "parameters[react].default", expected: 58, value: 90 },
    {
      op: "attachMaskedEffect",
      layerId: 1,
      effect: "wave",
      expectedEffects: 0,
      points: [[0.5, 0.8]],
      radius: 0.13,
      feather: 0.4,
      strength: 0.5,
    },
  ],
};

const app = await createServer({
  server: { host: "127.0.0.1", port: 15476, strictPort: false, open: false },
  logLevel: "error",
});
let page;
try {
  await app.listen();
  const edge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
  page = instrument(
    await launchHeadless({
      url: app.resolvedUrls.local[0] + "editor/?scripts=off",
      task: "wwl-review",
      bin: process.env.WE_CHROME || process.env.CHROME_BIN || (fs.existsSync(edge) ? edge : undefined),
      software: process.env.WWL_SOFTWARE === "1",
    }),
  );
  const send = async (files) => {
    const payload = Object.entries(files).map(([name, bytes]) => [name, bytes.toString("base64")]);
    await page.evaluate(`(()=>{
   const input=document.querySelector('#ed-agent input'), transfer=new DataTransfer();
   for(const [name,b64] of ${JSON.stringify(payload)})transfer.items.add(new File([Uint8Array.from(atob(b64),c=>c.charCodeAt(0))],name));
   input.files=transfer.files;
   input.dispatchEvent(new Event('change'));
  })()`);
  };
  const click = (selector) => page.evaluate("document.querySelector(" + JSON.stringify(selector) + ").click()");
  const wait = (selector) =>
    page.waitFor("!!document.querySelector(" + JSON.stringify(selector) + ")", { timeoutMs: 10000 });
  const values = () =>
    page.evaluate(`['glow','react'].map(k=>document.querySelector('input[data-prop="'+k+'"]')?.value)`);
  const review = async () => {
    await send({ "proposal.json": Buffer.from(JSON.stringify(proposal)) });
    await wait("#ed-agent [data-action=accept],#ed-agent [role=alert]");
    assert.equal(await page.evaluate("document.querySelector('#ed-agent [role=alert]')?.textContent || ''"), "");
    assert.equal(await page.evaluate("document.querySelectorAll('#ed-agent .agent-change').length"), 10);
    assert.equal(await page.evaluate("document.querySelectorAll(\u0027#ed-agent canvas\u0027).length"), 6);
    await wait("#ed-agent canvas[data-motion=curve]");
    await wait("#ed-agent canvas");
  };
  await wait('#ed-right [data-tab=agent][role=tab]');
  await click("#ed-right [data-tab=agent]");
  await wait("#ed-agent [data-action=open]");
  await send(data);
  await wait("#ed-agent [data-action=import]");
  const chain = {
    ...proposal,
    operations: [
      {
        op: "addAtmosphere",
        layerId: 9,
        expectedEffects: 0,
        nodes: [{ kind: "bloom" }, { kind: "fire", area: [0, 0, 0.4, 0.4] }],
      },
    ],
  };
  await send({ "proposal.json": Buffer.from(JSON.stringify(chain)) });
  await wait("#ed-agent select option");
  assert(
    await page.evaluate(`(()=>{
    const menu=document.querySelector("#ed-agent select");
    const canvas=document.querySelector("#ed-agent canvas");
    const before=canvas.toDataURL();
    menu.selectedIndex=1; menu.dispatchEvent(new Event("change"));
    return menu.options.length===2 && canvas.toDataURL()!==before;
  })()`),
  );
  await click("#ed-agent [data-action=discard]");
  await review();
  await click("#ed-agent [data-action=discard]");
  assert.equal(await page.evaluate("document.querySelector('#tb-undo').disabled"), true);
  assert.deepEqual(await values(), ["72", "58"]);
  await review();
  await click("#ed-agent [data-action=accept]");
  assert.deepEqual(await values(), ["26", "90"]);
  await click("#tb-undo");
  assert.equal(await page.evaluate("document.querySelector('#tb-undo').disabled"), true);
  assert.deepEqual(await values(), ["72", "58"]);
  assert.equal(await page.evaluate("!!document.querySelector('[data-prop=showclock]')"), false);
  await click("#tb-redo");
  await wait("[data-prop=showclock]");
  await wait("[data-prop=showbars]");
  await wait("[data-prop=showtrail]");
  await wait("[data-prop=wwlwater9]");
  await wait("[data-prop=wwldepth]");
  await wait("[data-prop=wwlclouds9]");
  await wait("[data-prop=wwlfoliage9]");
  await wait("[data-prop=wwlrig2]");
  await wait("[data-prop=wwlpat4]");
  assert.deepEqual(await values(), ["26", "90"]);
  await click("#tb-undo");
  await review();
  await page.evaluate(
    `(()=>{const input=document.querySelector('input[data-prop=glow]');input.value='30';input.dispatchEvent(new Event('change'));})()`,
  );
  await wait("#ed-agent [role=alert]");
  assert.deepEqual(await values(), ["30", "58"]);
  assert.equal(await page.evaluate("document.querySelector('#ed-agent [data-action=accept]')===null"), true);
  console.log("wwl editor passed (mask preview, discard, accept, undo/redo, conflict)");
} finally {
  await page?.close();
  await app.close();
}
