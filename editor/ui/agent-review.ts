import { onChangeLang } from "../../bench/i18n";
import { textureFile } from "../../shared/agent-rig.mjs";
import { reviewProposal } from "../../shared/authoring.mjs";
import { et } from "../i18n";
import { filesFromInput, type LocalFile, type Opened } from "../open";

type Host = {
  current(): Opened | null;
  hasAssetEdits(): boolean;
  locked(id: string | number): boolean;
  hasDirectory(): boolean;
  openCopy(files: LocalFile[]): Promise<void>;
  apply(result: ReturnType<typeof reviewProposal>): void;
};
type Change = {
  path: string;
  component?: {
    ref: string;
    center: number[];
    layers: number[];
    properties: string[];
    budget?: number;
    enablesAudio?: boolean;
  };
  character?: {
    parts: Record<string, number>;
    joints: { name: string; parent: number; at: number[] }[];
    properties: string[];
    seconds: number;
    tilt: number;
    patSeconds?: number;
    lift: number;
    metrics: { vertices: number; triangles: number; minRatio: number }[];
  };
  alphaEdit?: {
    layerId: number;
    changed: number;
    width: number;
    height: number;
    strokes: { mode: string; center: number[]; radius: number }[];
  };
  regions?: {
    layerId: number;
    rows: string[];
    passes?: { rows: string[]; ref: string; kind: string; pack: number; channel: string }[];
    constants: Record<string, { user: string; value: number }>;
    coverage: Record<string, number>;
    disableCamera?: number[];
    parallax?: { pin: number[]; planes?: object };
  };
  rig?: {
    layerId: number;
    texture: number[];
    anchors: number[][];
    motion?: {
      keyframes?: number[][];
      lag?: number;
      easing?: string;
      brushes: { center: number[]; radius: number; bone: number; hits: number }[];
    };
    bounds: number[];
    vertices: number;
    triangles: number;
    property: string;
    seconds: number;
    degrees: number;
    minRatio: number;
  };
  mask?: {
    layerId: number;
    effect: string;
    points: number[][];
    radius: number;
    feather: number;
    strength: number;
    width: number;
    height: number;
  };
  before?: number | boolean | string;
  after?: number | boolean | string;
  directLayers: (string | number)[];
  scriptCandidates: (string | number)[];
};
type Review = { intent: string; diff: Change[]; preserve: string[]; compare: boolean; apply(): void };

function checkDocument(opened: Opened, base: Awaited<ReturnType<NonNullable<Opened["reviewBase"]>>>, host: Host) {
  const { doc } = opened;
  if (
    host.current() !== opened ||
    host.hasAssetEdits() ||
    JSON.stringify(doc.project) !== JSON.stringify(base.project) ||
    JSON.stringify(doc.scene) !== JSON.stringify(base.scene)
  )
    throw new Error(et("agent.conflict"));
}

// Proposal imports are data only. Never use a receipt, external script or path
// from a JSON file to authorize edits or to open a second file.
export function agentReview(panel: HTMLElement, host: Host) {
  let generation = 0;
  let busy = false;
  let review: Review | null = null;
  let status = "",
    failure = "";
  function reset() {
    generation++;
    busy = false;
    status = failure = "";
    review = null;
    draw();
  }
  function changed() {
    if (review || busy) {
      generation++;
      review = null;
      busy = false;
      failure = et("agent.conflict");
      draw();
    } else if (status) reset();
  }
  function report(error: unknown) {
    review = null;
    const e = error as { code?: string; message?: string };
    failure =
      e.code === "REVISION_CONFLICT"
        ? et("agent.conflict")
        : e instanceof SyntaxError
          ? et("agent.invalid")
          : [e.code, e.message].filter(Boolean).join(" · ");
  }
  async function load(file: File, opened: Opened) {
    const token = ++generation;
    review = null;
    failure = status = "";
    busy = true;
    draw();
    try {
      if (!opened.reviewBase || file.size > 1024 * 1024) throw new Error(et("agent.invalid"));
      const proposal = JSON.parse((await file.text()).replace(/^\uFEFF/, ""));
      const base = await opened.reviewBase();
      if (token !== generation) return;
      const assets = opened.assets!;
      const names = [assets.entry, ...assets.list()];
      const models = new Map<string, unknown>();
      const textures = new Map<string, Uint8Array>();
      const read = async (file: string) => {
        if (typeof file !== "string") return null;
        const name = names.find((k) => k.toLowerCase() === file.toLowerCase());
        return name ? await assets.read(name) : null;
      };
      const readJson = async (file: string) => {
        if (!models.has(file)) {
          const bytes = await read(file);
          if (bytes) models.set(file, JSON.parse(new TextDecoder().decode(bytes)));
        }
        return models.get(file);
      };
      const layers = (base.scene?.objects ?? []) as { id: number; image?: string }[];
      if (Array.isArray(proposal?.operations))
        for (const op of proposal.operations) {
          if (
            !["attachMaskedEffect", "addAtmosphere", "animateRegions", "rigImageLayer", "rigCharacter", "refineAlpha"].includes(op?.op)
          )
            continue;
          const ids = op.op === "rigCharacter"
            ? [...Object.values(op.parts ?? {}), ...(op.follow ?? []).map((p: { layerId: number }) => p.layerId)]
            : [op.layerId];
          if (ids.length > 16) throw Error(et("agent.invalid"));
          for (const id of ids) {
            const image = layers.find((l) => l.id === id)?.image;
            if (!image) continue;
            const model = (await readJson(image)) as { material?: string } | undefined;
            if (op.op !== "attachMaskedEffect" && model?.material) {
              const file = textureFile(await readJson(model.material));
              if (file && !textures.has(file)) {
                const bytes = await read(file);
                if (bytes) textures.set(file, bytes);
              }
            }
          }
        }
      if (token !== generation) return;
      const validate = () => {
        checkDocument(opened, base, host);
        const result = reviewProposal(
          {
            ...base,
            pkg: { entries: names.map((name) => ({ name })) },
            json: (name: string) => models.get(name),
            asset: (name: string) => textures.get(name),
          },
          proposal,
        );
        for (const d of result.diff as Change[]) {
          if (d.directLayers.some((id) => host.locked(id))) throw new Error(et("agent.locked"));
        }
        return result;
      };
      const { diff, preserve, compare } = validate();
      review = {
        intent: typeof proposal.intent === "string" ? proposal.intent.slice(0, 500) : "",
        diff,
        preserve,
        compare,
        apply() {
          const result = validate();
          review = null;
          host.apply(result);
          status = "agent.applied";
        },
      };
    } catch (error) {
      if (token === generation) report(error);
    } finally {
      if (token === generation) {
        busy = false;
        draw();
      }
    }
  }

  function draw() {
    const opened = host.current();
    panel.replaceChildren();
    function add(parent: HTMLElement, tag: string, text: string, cls = "") {
      const node = document.createElement(tag);
      node.textContent = text;
      node.className = cls;
      parent.append(node);
      return node;
    }
    function button(row: HTMLElement, key: string, action: () => void, primary = false) {
      const b = add(row, "button", et(key), "ed-btn" + (primary ? " is-primary" : "")) as HTMLButtonElement;
      b.type = "button";
      b.disabled = busy;
      b.dataset.action = key.slice(6);
      b.onclick = action;
    }
    add(panel, "h3", et("agent.title"));
    add(panel, "p", opened?.doc.title || et("agent.start"), "agent-note");
    const picker = document.createElement("input");
    picker.type = "file";
    picker.hidden = true;
    panel.append(picker);
    if (!opened) {
      picker.setAttribute("webkitdirectory", "");
      picker.multiple = true;
      picker.onchange = async () => {
        const files = filesFromInput(picker.files);
        if (!files.length) return;
        const token = ++generation;
        busy = true;
        failure = "";
        draw();
        try {
          await host.openCopy(files);
        } catch (err) {
          if (token === generation) report(err);
        } finally {
          if (token === generation) {
            busy = false;
            draw();
          }
        }
      };
      button(panel, "agent.open", () => picker.click(), true);
    } else if (!opened.reviewBase) {
      add(panel, "p", et("agent.needProject"));
    } else if (!review) {
      picker.accept = ".json,application/json";
      picker.onchange = () => {
        const file = picker.files?.[0];
        if (file) void load(file, opened);
      };
      button(panel, "agent.import", () => picker.click(), true);
      add(panel, "p", et("agent.importHint"), "agent-note");
    } else {
      const pending = review;
      if (pending.intent) add(panel, "p", pending.intent, "agent-intent");
      add(panel, "strong", et("agent.count", { n: pending.diff.length }));
      for (const d of pending.diff) {
        const entry = add(panel, "div", "", "agent-change");
        if (d.character) {
          const c = d.character;
          add(entry, "b", et("agent.actor", { n: c.joints.length, id: c.parts.head }));
          add(
            entry,
            "code",
            Object.entries(c.parts)
              .map(([k, v]) => k + " #" + v)
              .join(" · "),
          );
          if (c.patSeconds) add(entry, "p", et("agent.patDuration", { s: c.patSeconds }));
          add(entry, "p", et("agent.animation", { s: c.seconds, deg: c.tilt, lift: Math.round(c.lift * 1000) / 10 }));
          const canvas = document.createElement("canvas");
          canvas.width = 380;
          canvas.height = 225;
          canvas.style.cssText = "width:100%;height:auto;display:block;margin:8px auto";
          const ctx = canvas.getContext("2d")!;
          ctx.fillStyle = "#142235";
          ctx.fillRect(0, 0, 380, 225);
          const xs = c.joints.map((j) => j.at[0]),
            ys = c.joints.map((j) => j.at[1]);
          const xl = Math.min(...xs),
            xr = Math.max(...xs),
            yt = Math.max(...ys),
            yb = Math.min(...ys);
          const scale = Math.min(240 / Math.max(1, xr - xl), 170 / Math.max(1, yt - yb));
          const positions = c.joints.map(({ at: [x, y] }) => [
            158 + (x - (xl + xr) / 2) * scale,
            112 - (y - (yt + yb) / 2) * scale,
          ]);
          ctx.font = "14px system-ui";
          ctx.strokeStyle = "#90c5d4";
          ctx.lineWidth = 3;
          c.joints.forEach(({ name, parent }, i) => {
            const [x, y] = positions[i];
            if (parent >= 0) {
              const [u, v] = positions[parent];
              ctx.beginPath();
              ctx.moveTo(u, v);
              ctx.lineTo(x, y);
              ctx.stroke();
            }
            ctx.fillStyle = i === 0 ? "#ffbf6b" : "#94f1d1";
            ctx.beginPath();
            ctx.arc(x, y, 6, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillText(name, x + 10, y + 4);
          });
          entry.append(canvas);
          add(entry, "p", c.properties.join(" · "));
          add(entry, "div", et("agent.runtime"), "agent-note");
          continue;
        }
        if (d.alphaEdit) {
          const m = d.alphaEdit;
          add(entry, "b", et("agent.alphaEdit", { id: m.layerId, n: m.changed }));
          const canvas = document.createElement("canvas");
          canvas.width = 400;
          canvas.height = 250;
          canvas.style.cssText = "display:block;width:100%;height:auto";
          const ctx = canvas.getContext("2d")!,
            s = Math.min(400 / m.width, 250 / m.height),
            w = s * m.width,
            h = s * m.height;
          ctx.translate((400 - w) / 2, (250 - h) / 2);
          ctx.fillStyle = "#142235";
          ctx.fillRect(0, 0, w, h);
          ctx.beginPath();
          ctx.rect(0, 0, w, h);
          ctx.clip();
          for (const brush of m.strokes) {
            ctx.fillStyle = brush.mode === "erase" ? "#ff866da0" : "#94f1d1b0";
            ctx.beginPath();
            ctx.arc(brush.center[0] * w, brush.center[1] * h, brush.radius * h, 0, 2 * Math.PI);
            ctx.fill();
          }
          entry.append(canvas);
          add(entry, "div", et("agent.alphaHint"), "agent-note");
          continue;
        }
        if (d.regions) {
          const r = d.regions;
          add(entry, "b", et("agent.regions", { id: r.layerId }));
          if (r.disableCamera) add(entry, "div", et("agent.fixedCamera", { n: r.disableCamera.length }), "agent-note");
          const canvas = document.createElement("canvas");
          canvas.width = r.rows[0].length;
          canvas.height = r.rows.length;
          canvas.style.cssText = "display:block;width:100%;image-rendering:pixelated";
          const ctx = canvas.getContext("2d")!;
          const colors: Record<string, string> = { h: "#e8a1f7", s: "#ffde89", d: "#ffdcba", b: "#a8caff", w: "#53c9ff", c: "#fff1ce", f: "#76d8a1" };
          const paint = (rows: string[]) => rows.forEach((row, y) =>
            [...row].forEach((c, x) => {
              ctx.fillStyle = colors[c] ?? "#142235";
              ctx.fillRect(x, y, 1, 1);
            }),
          );
          paint(r.rows);
          if (r.passes) {
            const selector = document.createElement("select");
            selector.setAttribute("aria-label", et("agent.passMask"));
            for (const [i, pass] of r.passes.entries()) {
              selector.add(new Option(`${i + 1} · ${pass.kind} · ${pass.pack + 1} / ${pass.channel.toUpperCase()}`, String(i)));
            }
            const passes = r.passes;
            selector.onchange = () => paint(passes[selector.selectedIndex].rows);
            entry.append(selector);
          }
          entry.append(canvas);
          for (const [key, p] of Object.entries(r.constants)) {
            if (key === "travel") {
              add(
                entry,
                "div",
                et(r.parallax?.planes ? "agent.travelPlanes" : "agent.travel", { n: r.parallax?.pin.length ?? 0 }) +
                  " · " +
                  p.user +
                  " · " +
                  p.value,
                "agent-note",
              );
              continue;
            }
            const line = add(
              entry,
              "code",
              p.user + " · " + p.value + " · " + (100 * r.coverage[key]).toFixed(1) + "%",
            );
            line.style.color = r.passes ? colors.h : colors[key[0]];
          }
          add(entry, "div", et(r.passes ? "agent.chainHint" : "agent.regionsHint"), "agent-note");
          continue;
        }
        if (d.rig) {
          const r = d.rig;
          add(entry, "b", et("agent.rig", { id: r.layerId, n: r.anchors.length }));
          add(entry, "code", r.property + " · " + r.degrees + "° · " + r.seconds + " s");
          const canvas = document.createElement("canvas");
          const scale = Math.min(400 / r.texture[0], 440 / r.texture[1]);
          canvas.width = Math.max(1, Math.round(r.texture[0] * scale));
          canvas.height = Math.max(1, Math.round(r.texture[1] * scale));
          canvas.style.cssText = "display:block;margin:8px auto;max-width:100%;max-height:180px";
          const ctx = canvas.getContext("2d")!;
          ctx.fillStyle = "#151d2a";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          const [x, y, w, h] = r.bounds;
          ctx.strokeStyle = "#8096a9";
          ctx.strokeRect(x * scale, y * scale, w * scale, h * scale);
          ctx.lineWidth = 3;
          for (const brush of r.motion?.brushes ?? []) {
            ctx.beginPath();
            ctx.arc(
              brush.center[0] * canvas.width,
              brush.center[1] * canvas.height,
              brush.radius * canvas.height,
              0,
              2 * Math.PI,
            );
            ctx.fillStyle = "rgba(136,157,255,.3)";
            ctx.fill();
            ctx.strokeStyle = "#adbcff";
            ctx.stroke();
            add(entry, "code", et("agent.weightBrush", { bone: brush.bone, n: brush.hits }));
          }
          ctx.strokeStyle = "#94f1d1";
          ctx.beginPath();
          for (const [u, v] of r.anchors) ctx.lineTo(u * canvas.width, v * canvas.height);
          ctx.stroke();
          r.anchors.forEach(([u, v], i) => {
            ctx.fillStyle = i ? "#94f1d1" : "#ffbf6b";
            ctx.beginPath();
            ctx.arc(u * canvas.width, v * canvas.height, i ? 5 : 8, 0, 2 * Math.PI);
            ctx.fill();
          });
          entry.append(canvas);
          if (r.motion?.keyframes) {
            const points = r.motion.keyframes;
            add(
              entry,
              "p",
              et("agent.curve", { n: points.length, delay: Number(((r.motion.lag ?? 0) * r.seconds).toFixed(3)) }),
            );
            const graph = document.createElement("canvas");
            graph.width = 400;
            graph.height = 112;
            graph.style.cssText = "display:block;width:100%;background:#151d2a";
            graph.dataset.motion = "curve";
            const g = graph.getContext("2d")!;
            g.fillStyle = "#42526b";
            g.fillRect(0, 55, 400, 2);
            g.beginPath();
            g.lineWidth = 3;
            g.strokeStyle = "#94f1d1";
            for (let i = 1; i < points.length; i++) {
              const [a, u] = points[i - 1],
                [b, v] = points[i];
              for (let j = 0; j <= 32; j++) {
                const t = j / 32,
                  f = r.motion.easing === "linear" ? t : t * t * (3 - 2 * t);
                g.lineTo(8 + 384 * (a + t * (b - a)), 56 - 46 * (u + f * (v - u)));
              }
            }
            g.stroke();
            g.fillStyle = "#ffbf6b";
            for (const [t, v] of points) {
              g.beginPath();
              g.arc(8 + 384 * t, 56 - 46 * v, 4, 0, 2 * Math.PI);
              g.fill();
            }
            entry.append(graph);
          }
          add(entry, "p", et("agent.skin", { v: r.vertices, t: r.triangles, m: r.minRatio.toFixed(2) }));
          continue;
        }
        if (d.component) {
          const c = d.component;
          add(entry, "b", et("agent.layers", { ref: c.ref, n: c.layers.length }));
          add(
            entry,
            "code",
            c.layers.map((id) => "#" + id).join("  ") + " · " + c.center.map((v) => Math.round(v)).join(", "),
          );
          add(entry, "p", c.properties.join(" · "));
          if (c.enablesAudio) add(entry, "p", et("agent.audio"));
          if (c.budget) add(entry, "p", et("agent.particles", { n: c.budget }));
          continue;
        }
        if (d.mask) {
          const m = d.mask;
          add(
            entry,
            "b",
            et(
              m.effect === "wave"
                ? "agent.wave"
                : m.effect === "wind"
                  ? "agent.wind"
                  : m.effect === "cloud"
                    ? "agent.cloud"
                    : "agent.tint",
            ),
          );
          add(entry, "code", "#" + m.layerId);
          const canvas = document.createElement("canvas");
          canvas.width = 420;
          canvas.height = Math.min(620, Math.max(42, Math.round((420 * m.height) / m.width)));
          const ctx = canvas.getContext("2d")!;
          ctx.fillStyle = "#151d2a";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          const r = m.radius * canvas.height;
          for (const [u, v] of m.points) {
            const x = u * canvas.width,
              y = v * canvas.height;
            const gradient = ctx.createRadialGradient(x, y, r * (1 - m.feather), x, y, r);
            gradient.addColorStop(0, "#94f1d1");
            gradient.addColorStop(1, "#94f1d100");
            ctx.fillStyle = gradient;
            ctx.fillRect(x - r, y - r, r * 2, r * 2);
          }
          canvas.style.cssText = "width:100%;display:block;margin:8px 0";
          entry.append(canvas);
          add(
            entry,
            "div",
            et("agent.brush", { strength: Math.round(100 * m.strength), feather: Math.round(100 * m.feather) }),
          );
          add(entry, "div", et("agent.stack", { before: Number(d.before), after: Number(d.after) }), "agent-note");
          continue;
        }
        const name = d.path.slice("parameters[".length, -"].default".length);
        const label = (opened.doc.project?.general as { properties?: Record<string, { text?: string }> })?.properties?.[
          name
        ]?.text;
        add(entry, "b", typeof label === "string" && label ? label : name);
        add(entry, "code", name);
        const value = (v: Change["before"]) => (typeof v === "boolean" ? et(v ? "agent.on" : "agent.off") : String(v));
        const line = add(entry, "div", value(d.before) + " → ", "agent-value");
        add(line, "strong", value(d.after));
        add(entry, "div", et("agent.refs", { n: d.directLayers.length, s: d.scriptCandidates.length }), "agent-note");
      }
      if (pending.preserve.length) add(panel, "p", et("agent.keep") + " " + pending.preserve.join(" · "), "agent-note");
      if (pending.compare) add(panel, "p", et("agent.compare"), "agent-note");
      add(panel, "p", et(host.hasDirectory() ? "agent.autosave" : "agent.copy"), "agent-note");
      const actions = add(panel, "div", "", "agent-actions");
      button(actions, "agent.discard", () => {
        reset();
        status = "agent.discarded";
        draw();
      });
      button(
        actions,
        "agent.accept",
        () => {
          try {
            pending.apply();
          } catch (e) {
            report(e);
          }
          draw();
        },
        true,
      );
    }
    const message = add(
      panel,
      "p",
      failure || (busy ? et("agent.busy") : status ? et(status) : ""),
      failure ? "agent-error" : "agent-note",
    );
    message.setAttribute("role", failure ? "alert" : "status");
  }
  onChangeLang(draw);
  draw();
  return { reset, changed };
}
