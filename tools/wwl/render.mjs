import { colorProbe, evaluateAudit } from "./visual-audit.mjs";
import { sleepingCat, captureCharacter, characterPage, frozen } from "./character-proof.mjs";
import { coast, captureRig, rigPage } from "./rig-proof.mjs";
import { captureMedia, mediaPage } from "./media-proof.mjs";
import { measureBrush, maskPage } from "./mask-proof.mjs";
import fs from "node:fs";
import { comparisonPage } from "./report.mjs";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { glslPlugin, embeddedGlslPlugin } from "../../scripts/lib/glsl-plugin.mjs";
import { launchHeadless, instrument } from "../../scripts/headless-gpu.mjs";
import { requireThat, writeNew, encode } from "./project.mjs";

// Never trust a proposal to designate executable scene content.
const eclipse = {
  "scene.pkg": "83660a05177eb654e6861c31b8090a7ff867dec4b0a9378cf2ddde2bef83612a",
  "project.json": "f3452c310927e4bf952754efdbd4a4dcdd65ddcb8afc94eef962fa3df617f4ae",
};

export async function buildPlayer(timeline = false) {
  const bundle = await build({
    configFile: false,
    publicDir: false,
    logLevel: "silent",
    envFile: false,
    plugins: [glslPlugin(), embeddedGlslPlugin()],
    build: {
      write: false,
      target: "es2022",
      lib: {
        entry: fileURLToPath(
          new URL(timeline ? "./preview-player.mjs" : "../../renderer/src/api/index.ts", import.meta.url),
        ),
        formats: ["iife"],
        name: "WebWallGL",
      },
    },
  });
  return [bundle].flat()[0].output.find((item) => item.type === "chunk" && item.isEntry).code;
}

// These two functions run in a fresh browser tab. Never interpolate executable
// code supplied in a check. Only pinned scenes may enable scripts.
async function mountFrame(project, scripts = true, freezeEclipse = true, fit = "cover", sample = false, audioInput) {
  window.player?.destroy();
  document.body.style.margin = "0";
  const stage = document.createElement("div");
  stage.style.cssText = "position:fixed;inset:0";
  document.body.replaceChildren(stage);
  const source = WebWallGL.bytesSource(
    Uint8Array.from(atob(window.packed), (c) => c.charCodeAt(0)),
    project,
  );
  const row = (window.spectrum = new Float32Array(64));
  if (sample)
    for (let i = 0; i < row.length; i++)
      row[i] = 0.13 + 0.6 * Math.pow(Math.sin(i * 0.42 + 0.4), 2) * Math.exp(-i / 68);
  if (audioInput) {
    row.fill(0);
    if (audioInput === "low") row.fill(0.8, 0, 8);
    if (audioInput === "high") row.fill(0.8, 56, 64);
  }
  const diagnostics = (window.previewDiagnostics = { skippedScripts: 0, issues: [], truncated: false });
  window.player = await WebWallGL.mount(stage, {
    source,
    fit,
    onDiagnostic(message, level) {
      const skipped = /^scripts disabled: skipped (\d+)/.exec(message);
      if (skipped) diagnostics.skippedScripts = Number(skipped[1]);
      if (level === "info") return;
      if (diagnostics.issues.length < 20) diagnostics.issues.push({ level, message: message.slice(0, 300) });
      else diagnostics.truncated = true;
    },
    volume: 0,
    properties: freezeEclipse ? { fxparticles: false, fxspeed: 0, fxparallax: 0 } : {},
    scriptTrust: scripts ? "trusted" : "off",
    localAssets: "off",
    audio: { snapshot: () => ({ left: row, right: row }) },
  });
  if (sample) {
    const c = document.createElement("canvas");
    c.width = c.height = 192;
    const g = c.getContext("2d"),
      sky = g.createLinearGradient(0, 0, 0, 192);
    sky.addColorStop(0, "#173557");
    sky.addColorStop(0.65, "#f39868");
    sky.addColorStop(1, "#ffdf95");
    g.fillStyle = sky;
    g.fillRect(0, 0, 192, 192);
    g.fillStyle = "#fff4cd";
    g.beginPath();
    g.arc(96, 103, 38, 0, Math.PI * 2);
    g.fill();
    for (let row = 0; row < 6; row++) {
      g.fillStyle = ["#877788", "#705c6f", "#475872", "#304764", "#183651", "#112842"][row];
      g.beginPath();
      g.moveTo(0, 192);
      for (let x = 0; x <= 192; x++) g.lineTo(x, 113 + row * 12 + Math.sin(x / 28 + row) * 6);
      g.lineTo(192, 192);
      g.fill();
    }
    window.player.setMedia(
      WebWallGL.createMediaSource({
        title: "Tidepool",
        artist: "June Park",
        album: "Sun Porch",
        state: 1,
        duration: 218,
        position: 36,
        thumbnail: c.toDataURL(),
      }),
    );
  }
  // Use the manifest defaults for both glow and response. Only freeze unrelated motion.
  if (freezeEclipse) window.player.setProperties({ fxparticles: false, fxspeed: 0, fxparallax: 0 });
}
async function measure(png, width, height) {
  const img = new Image();
  img.src = "data:image/png;base64," + png;
  await img.decode();
  if (img.naturalWidth !== width || img.naturalHeight !== height) throw Error("截图尺寸不匹配");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, width, height).data;
  let sum = 0,
    count = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const r = Math.hypot((x + 0.5 - width / 2) / height, (y + 0.5) / height - 0.355);
      if (r < 0.14 || r > 0.2) continue;
      const i = (y * width + x) * 4;
      sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      count++;
    }
  return { pixels: count, mean: +(sum / count).toFixed(2) };
}

export async function render(source, draft, dir, test, diff) {
  const actor = test.fixture === "coast-character-v1";
  const rig = test.fixture === "coast-rig-v1";
  requireThat(
    Object.entries(actor ? sleepingCat : rig ? coast : eclipse).every(([file, hash]) => source.sha256[file] === hash),
    "UNTRUSTED_FIXTURE",
    "仅允许已登记的自有样例出帧",
  );
  requireThat(!fs.lstatSync(dir, { throwIfNoEntry: false }), "OUTPUT_EXISTS", "证据目录已存在");
  const media = test.fixture === "eclipse-media-v1";
  const mask = test.fixture === "eclipse-mask-v1" ? diff[0].mask : null;
  requireThat(
    actor
      ? diff.length === 1 && diff[0].character
      : rig
        ? diff.every((d) => d.rig)
        : mask
          ? diff.length === 1 && mask.layerId === 1
          : media
            ? diff.every((d) => d.component)
            : diff.every((d) => ["parameters[fxglow].default", "parameters[fxreact].default"].includes(d.path)),
    "UNSUPPORTED_CHECK",
    "日冕对照仅验证辉光和音频响应",
  );
  const playerCode = await buildPlayer();
  const edge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
  const session = instrument(
    await launchHeadless({
      task: "wwl-eclipse-" + crypto.randomUUID(),
      software: process.env.WWL_SOFTWARE === "1",
      bin: process.env.WE_CHROME || process.env.CHROME_BIN || (fs.existsSync(edge) ? edge : undefined),
    }),
  );
  const frames = [],
    comparisons = [];
  const call = (fn, ...args) =>
    session.evaluate("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")", { awaitPromise: true });
  try {
    await session.evaluate(
      playerCode +
        "\n;window.packed=" +
        JSON.stringify((media || actor ? draft : source).bytes.toString("base64")) +
        ";void 0",
    );
    for (const [width, height] of test.viewports) {
      await session.pageCdp.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        mobile: false,
        deviceScaleFactor: 1,
      });
      if (actor) {
        comparisons.push(await captureCharacter(session, call, mountFrame, draft, frames, width, height));
        continue;
      }
      if (rig) {
        comparisons.push(await captureRig(session, call, mountFrame, source, draft, frames, width, height));
        continue;
      }
      if (media) {
        comparisons.push(await captureMedia(session, call, mountFrame, draft, frames, width, height, test.particles));
        continue;
      }
      if (mask) {
        const shots = [];
        for (const [variant, src] of [
          ["original", source],
          ["draft", draft],
          ["later", draft],
        ]) {
          if (variant !== "later") {
            await session.evaluate("window.packed=" + JSON.stringify(src.bytes.toString("base64")) + ";void 0");
            await call(mountFrame, src.project, false);
          }
          await new Promise((resolve) => setTimeout(resolve, variant === "later" ? 450 : 1250));
          const png = await session.screenshot({ format: "png" });
          shots.push(png);
          frames.push({ file: width + "x" + height + "-" + variant + ".png", width, height, variant, png });
        }
        const stats = await call(measureBrush, shots, width, height, mask);
        const pass =
          stats.inside > 0 &&
          stats.outside > 0 &&
          stats.changed >= stats.inside * 0.01 &&
          stats.spill <= stats.outside * 0.0001 &&
          (mask.effect === "tint" || stats.moving >= stats.inside * 0.01);
        comparisons.push({ width, height, ...stats, pass });
        continue;
      }
      const values = {};
      for (const [variant, project] of [
        ["original", source.project],
        ["draft", draft.project],
      ]) {
        await call(mountFrame, project);
        const readings = (values[variant] = {});
        for (const input of test.inputs) {
          if (input === "low12") await session.evaluate("window.spectrum.fill(0.8,0,12);void 0");
          await new Promise((resolve) => setTimeout(resolve, 1250));
          const png = await session.screenshot({ format: "png" });
          const stats = await call(measure, png, width, height);
          readings[input] = stats.mean;
          const file = [width + "x" + height, variant, input].join("-") + ".png";
          frames.push({ file, width, height, variant, input, ...stats, png });
        }
        readings.delta = +(readings.low12 - readings.quiet).toFixed(2);
      }
      const { original: a, draft: b } = values;
      const pass = b.quiet < a.quiet && b.delta > a.delta && b.delta > 0;
      comparisons.push({ width, height, ...values, pass });
    }
  } finally {
    await session.close();
  }
  const result = {
    status: comparisons.every((x) => x.pass) ? "pass" : "fail",
    fixture: test.fixture,
    sceneScripts: !mask && !rig,
    ...(mask ? { mask, laterWaitMs: 450 } : {}),
    renderer: session.renderer,
    overrides: actor
      ? frozen
      : rig
        ? { wwldepth: [0, 0.36], wwlrig3: [0, 1], wwlrig4: [0, 1], wwlrig13: [0, 1] }
        : { fxparticles: false, fxspeed: 0, fxparallax: 0, ...(media ? { fxreact: 0 } : {}) },
    ...(media ? { stateWaitMs: 650 } : {}),
    ...(rig || actor ? {} : { waitMs: 1250 }),
    source: source.sha256,
    draft: draft.sha256,
    comparisons,
    frames: frames.map(({ png, ...row }) => row),
  };
  fs.mkdirSync(dir);
  try {
    for (const { file, png } of frames) writeNew(dir, file, Buffer.from(png, "base64"));
    writeNew(dir, "metrics.json", encode(result));
    writeNew(
      dir,
      "index.html",
      actor
        ? characterPage(result)
        : rig
          ? rigPage(result)
          : media
            ? mediaPage(result)
            : mask
              ? maskPage(result)
              : comparisonPage(result),
    );
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return { ...result, dir };
}

// These two complete P4 packages have no comparison fixture. Pin both the
// manifest and package before loading, even when scene scripts are disabled.
export async function previewCoast(draft, index) {
  const scripts =
    draft.sha256["scene.pkg"] === "b2afab0662d65a29f1b6f63abe12d32d552cb68ac2ae90ad516769b56d2a398a" &&
    draft.sha256["project.json"] === "372f7394a62329df43f50f49423318aff9a6f513fd9a87794316293992124c50";
  const flat =
    draft.sha256["scene.pkg"] === "6ab4648dad3b160d3b8ff3724ad3a18fb6017430781f688b712b8584032a572e" &&
    draft.sha256["project.json"] === "9d02a7f74866a97a58c08f7d36eae44497bb90cd95605ee94378d7438dfe3e84";
  requireThat(scripts || flat, "UNSUPPORTED_CHECK", "仅允许已登记的场景预览或画面验收用例");
  requireThat(index === 0 || index === 1, "INVALID_ARGS", "固定镜头版支持 0 和 1 两个画幅");
  const frame = { width: 1280, height: index === 0 ? 720 : 800 };
  const { images, visual } = await capturePreviews(
    draft,
    { viewports: [[frame.width, frame.height]], waitMs: 650, fit: "cover" },
    scripts,
  );
  return { frame, png: images[0], visual: { ...visual, fixture: "coast-fixed" } };
}

export function previewScene(source, options, audit) {
  return capturePreviews(source, options, false, audit);
}

// Compare serially in one sandboxed browser. Inputs are re-mounted between frames.
export function comparePreviews(options, compare) {
  return capturePreviews(null, options, false, undefined, compare);
}
async function capturePreviews(source, { viewports, fit, waitMs, times, audioInputs }, scripts, audit, compare) {
  const bundle = await buildPlayer(!!times);
  const edge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
  const session = instrument(
    await launchHeadless({
      task: "wwl-preview-" + crypto.randomUUID(),
      software: process.env.WWL_SOFTWARE === "1",
      bin: process.env.WE_CHROME || process.env.CHROME_BIN || (fs.existsSync(edge) ? edge : undefined),
    }),
  );
  try {
    requireThat(!session.sandboxFallback, "NO_SANDBOX", "预览需要可用的浏览器沙箱");
    await session.pageCdp.send("Network.enable");
    await session.pageCdp.send("Network.setBlockedURLs", {
      urls: ["http://*", "https://*", "file://*", "ws://*", "wss://*"],
    });
    await session.evaluate(bundle + "\n;void 0");
    async function renderSet(source) {
      await session.evaluate("window.packed=" + JSON.stringify(source.bytes.toString("base64")) + ";void 0");
      // Parse the manifest as data, preserving JSON keys such as __proto__.
      const manifest = JSON.stringify(JSON.stringify(source.project));
      const images = [],
        frames = [];
      for (const [width, height] of viewports) {
        await session.pageCdp.send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          mobile: false,
          deviceScaleFactor: 1,
        });
        await session.evaluate(
          "(" +
            mountFrame.toString() +
            ")(JSON.parse(" +
            manifest +
            ")," +
            scripts +
            ",false," +
            JSON.stringify(fit) +
            "," +
            !!source.sample +
            "," +
            JSON.stringify(audioInputs?.[frames.length] ?? null) +
            ")",
          { awaitPromise: true },
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        const time = times?.[frames.length];
        if (times) {
          await session.evaluate("window.player.pause();void 0");
          await session.evaluate("WebWallGL.editorOf(window.player).seek(" + time + ")", { awaitPromise: true });
        }
        const png = Buffer.from(await session.screenshot({ format: "png" }), "base64");
        requireThat(
          png.readUInt32BE(16) === width && png.readUInt32BE(20) === height,
          "FRAME_SIZE",
          "截图尺寸与请求不符",
        );
        frames.push({
          width,
          height,
          ...(times ? { time } : {}),
          ...(audioInputs ? { audioInput: audioInputs[frames.length] } : {}),
          ...(await session.evaluate("window.previewDiagnostics")),
        });
        images.push(png);
      }
      return { images, frames };
    }
    if (compare) return await compare(renderSet, session.renderer);
    const { images, frames } = await renderSet(source);
    const visual = { status: "unverified", sceneScripts: scripts, renderer: session.renderer, fit, waitMs, frames };
    if (source.sample) visual.simulatedLayers = source.sample;
    if (audit) {
      const problems = [];
      function validated(label, set) {
        for (const [frame, info] of set.frames.entries()) {
          const errors = info.issues.filter((o) => o.level === "error");
          if (errors.length || info.truncated)
            problems.push({
              status: "fail",
              code: errors.length ? "RENDER_ERROR" : "DIAGNOSTICS_TRUNCATED",
              label,
              frame,
              errors,
            });
        }
        return set.images;
      }
      validated("target", { images, frames });
      const probes = {};
      for (const [key, color] of Object.entries(audit.plan.edges ? { magenta: "1 0 1", green: "0 1 0" } : {})) {
        probes[key] = validated(key, await renderSet({ ...source, bytes: colorProbe(source, color) }));
      }
      if (audit.plan.compare) probes.original = validated("source", await renderSet(audit.baseline));
      visual.audit = evaluateAudit(audit.plan, audit.geometry, images, probes);
      if (problems.length) {
        visual.audit.results.push(...problems);
        visual.audit.status = "fail";
      }
      visual.status = visual.audit.status;
    }
    return { images, visual };
  } finally {
    await session.close();
  }
}
