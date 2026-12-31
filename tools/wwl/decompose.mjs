import { autoParts } from "./auto-parts.mjs";
import { splitParts } from "./part-split.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { encode as png } from "fast-png";
import { readPixels } from "../../shared/agent-png.mjs";
import { analyzeRegions } from "../../shared/agent-regions.mjs";
import { backgroundTravel } from "../../shared/agent-depth.mjs";
import { createArt } from "./art.mjs";
import { separateSubjects } from "./subjects.mjs";
import { propose } from "./draft.mjs";
import { destination, digest, encode, regularFile, requireThat as check, snapshot, writeNew } from "./project.mjs";

function rgb(img) {
  if (img.channels === 3) return img.data;
  const out = new Uint8Array(img.width * img.height * 3);
  for (let i = 0, j = 0; i < img.data.length; i += 4) {
    check(img.data[i + 3] === 255, "TRANSPARENT_ART", "原画和底图需完全不透明");
    for (let c = 0; c < 3; c++) out[j++] = img.data[i + c];
  }
  return out;
}

function automaticMask(input, size) {
  check(process.platform === "darwin", "MASK_REQUIRED", "自动分割需要 macOS 14 及 Swift，其他环境请提供 --mask");
  const file = fileURLToPath(new URL("./foreground.swift", import.meta.url));
  const result = spawnSync("/usr/bin/swift", [file], {
    input,
    timeout: 90000,
    maxBuffer: size + 1048576,
  });
  check(result.status === 0 && result.stdout?.length === size, "MASK_REQUIRED", "Vision 分割失败，请提供 --mask", {
    reason: result.error?.message ?? result.stderr?.toString().slice(0, 500),
  });
  return result.stdout;
}

// Grow two guard pixels beyond the contour, then propagate exterior colors
// in breadth-first order. Only the narrow edge is intended for parallax.
function extendColors(src, mask, w, h) {
  const out = src.slice(),
    n = w * h,
    hole = new Uint8Array(n),
    queue = new Uint32Array(n);
  let end = 0;
  function neighbors(i, fn) {
    if (i % w) fn(i - 1);
    if (i % w < w - 1) fn(i + 1);
    if (i >= w) fn(i - w);
    if (i < n - w) fn(i + w);
  }
  for (let i = 0; i < n; i++) if (mask[i] >= 16) hole[i] = 1;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++)
      if (hole[i] === pass + 1)
        neighbors(i, (j) => {
          if (!hole[j]) hole[j] = pass + 2;
        });
  }
  function visit(j) {
    if (hole[j] && hole[j] !== 4) {
      hole[j] = 4;
      queue[end++] = j;
    }
  }
  for (let i = 0; i < n; i++) if (!hole[i]) neighbors(i, visit);
  check(end > 0, "NO_BACKGROUND", "遮罩周围缺少可用背景，请提供 --plate");
  for (let k = 0; k < end; k++) {
    const i = queue[k];
    let r = 0,
      g = 0,
      b = 0,
      count = 0;
    neighbors(i, (j) => {
      if (hole[j]) visit(j);
      else {
        count++;
        r += out[j * 3];
        g += out[j * 3 + 1];
        b += out[j * 3 + 2];
      }
    });
    hole[i] = 0;
    out[i * 3] = Math.round(r / count);
    out[i * 3 + 1] = Math.round(g / count);
    out[i * 3 + 2] = Math.round(b / count);
  }
  for (let pass = 0; pass < 8; pass++)
    for (let k = 0; k < end; k++) {
      const i = queue[pass % 2 ? k : end - 1 - k];
      for (let c = 0; c < 3; c++) {
        let count = 1,
          sum = out[i * 3 + c];
        neighbors(i, (j) => {
          count++;
          sum += out[j * 3 + c];
        });
        out[i * 3 + c] = Math.round(sum / count);
      }
    }
  return out;
}

function split(src, mask, width, height, clean, detail = false) {
  let l = width,
    t = height,
    r = 0,
    b = 0,
    count = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] >= (detail ? 1 : 128)) count++;
    if (mask[i] < (detail ? 1 : 8)) continue;
    const x = i % width,
      y = Math.floor(i / width);
    l = Math.min(l, x);
    r = Math.max(r, x + 1);
    t = Math.min(t, y);
    b = Math.max(b, y + 1);
  }
  check(
    count >= (detail ? 1 : 32) && count < mask.length * (detail ? 1 : 0.96),
    "INVALID_MASK",
    "遮罩需同时保留主体与背景",
  );
  const touches = l === 0 || t === 0 || r === width || b === height;
  l = Math.max(0, l - 2);
  t = Math.max(0, t - 2);
  r = Math.min(width, r + 2);
  b = Math.min(height, b + 2);
  const w = r - l,
    h = b - t,
    subject = new Uint8Array(w * h * 4),
    plate = src.slice(),
    filled = clean ?? extendColors(src, mask, width, height);
  let maxError = 0,
    corrected = 0;
  for (let y = t; y < b; y++)
    for (let x = l; x < r; x++) {
      const i = y * width + x,
        p = 3 * i,
        j = 4 * ((y - t) * w + x - l);
      if (mask[i] < (detail ? 1 : 8)) continue;
      // Find the smallest opacity that permits an in-gamut foreground.
      let a = mask[i] / 255;
      for (let c = 0; c < 3; c++) {
        const col = src[p + c],
          bg = Math.round(col + (filled[p + c] - col) * (detail && clean ? 1 : Math.min(1, mask[i] / 96)));
        plate[p + c] = bg;
        if (col > bg) a = Math.max(a, (col - bg) / (255 - bg));
        if (col < bg) a = Math.max(a, (bg - col) / bg);
      }
      const alpha = Math.ceil(a * 255);
      if (alpha > mask[i]) corrected++;
      subject[j + 3] = alpha;
      for (let c = 0; c < 3; c++) {
        const bg = plate[p + c],
          col = src[p + c];
        subject[j + c] = Math.round(bg + ((col - bg) * 255) / alpha);
        const reconstructed = Math.round(bg + ((subject[j + c] - bg) * alpha) / 255);
        maxError = Math.max(maxError, Math.abs(reconstructed - col));
      }
    }
  return {
    subject,
    plate,
    rect: [l, t, w, h],
    coverage: count / mask.length,
    touches,
    corrected,
    maxError,
  };
}

export async function decompose(
  input,
  {
    out,
    mask,
    plate,
    psd,
    separate,
    title = path.parse(input).name,
    still = [],
    enableParallax = true,
    parts: spec,
    autoParts: useAuto = false,
    seeThrough = false,
    hybrid = false,
    hairInstances = false,
    hairNet = false,
  },
) {
  check([useAuto, seeThrough, hybrid].filter(Boolean).length <= 1, "INVALID_PARTS", "请只选择一种自动拆分模型");
  check(!hairNet || (hybrid && !hairInstances), "INVALID_PARTS", "--hair-net 需要 --hybrid 且与 --hair-instances 互斥");
  check(!hairInstances || hybrid, "INVALID_PARTS", "--hair-instances 需要 --hybrid");
  const automatic = useAuto || seeThrough || hybrid;
  const anchors = still.map((s) => s.split(",").map((v) => (v.trim() ? Number(v) : NaN)));
  check(
    anchors.length <= 32 &&
      anchors.every(
        (a) =>
          a.length === 4 &&
          a.every((n) => Number.isFinite(n) && n >= 0) &&
          a[2] > 0 &&
          a[3] > 0 &&
          a[0] + a[2] <= 1 &&
          a[1] + a[3] <= 1,
      ),
    "INVALID_EXCLUSION",
    "--still 需要归一化的左,上,宽,高",
  );
  check(typeof title === "string" && title.trim().length > 0, "INVALID_NAME", "工程名称不能为空");
  const root = destination(out);
  check(!fs.lstatSync(root, { throwIfNoEntry: false }), "OUTPUT_EXISTS", "请使用新目录");
  const bytes = regularFile(input),
    img = readPixels(bytes, check);
  const { width, height } = img,
    src = rgb(img),
    size = width * height;
  const image = (data, channels = 3, w = width, h = height) => png({ width: w, height: h, data, channels, depth: 8 });

  function aligned(file, gray = false) {
    const other = readPixels(regularFile(file), check, gray);
    check(other.width === width && other.height === height, "SIZE_MISMATCH", "遮罩和底图必须与原画同尺寸");
    return other;
  }
  function load(file, gray) {
    if (!gray) return rgb(aligned(file));
    const m = aligned(file, true);
    return m.channels === 1 ? m.data : Uint8Array.from({ length: size }, (_, i) => m.data[i * m.channels]);
  }
  let matte, background, rect, metrics, parts, overview, fine, generated;
  if (automatic) {
    check(
      spec === undefined && !mask && !plate && !separate && !anchors.length,
      "INVALID_PARTS",
      "自动拆图只接受单张原画",
    );
    ({
      matte,
      plate: background,
      parts,
      metrics,
      overview,
      fine,
      generated,
    } = autoParts(
      image(src),
      src,
      width,
      height,
      load,
      split,
      seeThrough,
      hybrid && { checkpoint: hybrid.checkpoint, legacy: hybrid.legacy ?? !(hairInstances || hairNet), hairNet },
    ));
    enableParallax = false;
  } else if (spec !== undefined) {
    check(
      !mask && !plate && !separate && !anchors.length,
      "INVALID_PARTS",
      "parts 与 mask、plate、separate、still 互斥",
    );
    ({ matte, plate: background, parts, metrics } = splitParts(spec, src, width, height, load, split));
    enableParallax = false;
  } else {
    matte = mask ? load(mask, true) : automaticMask(image(src), size);
    let subject;
    ({
      subject,
      plate: background,
      rect,
      ...metrics
    } = split(src, matte, width, height, plate ? load(plate, false) : null));
    parts = separate ? separateSubjects(subject, rect, size) : [{ subject, rect }];
  }
  const exclude = parts.map(({ rect: [x, y, w, h] }) => [x / width, y / height, w / width, h / height]);
  const bg = { data: background, width, height, channels: 3 };
  const regions = analyzeRegions(bg, exclude);
  const hasRegions = !automatic && !spec && Object.keys(regions.strengths).length > 0;
  const travel = enableParallax && backgroundTravel(bg, regions.width, regions.height, [...exclude, ...anchors]);
  const parallax = enableParallax && hasRegions && travel.some((n) => n > 0);
  const layout = {
    schema: "wwl.art/1",
    title,
    backgroundParallax: parallax,
    layers: [
      { file: "plate.png", name: "背景" },
      ...parts.map(({ rect, name }, i) => ({
        file: parts.length === 1 ? "subject.png" : `subject-${i + 1}.png`,
        ...(parts[i].review?.motion === "blocked" ? { lockTransforms: true } : {}),
        name: name ?? (parts.length === 1 ? "主体" : `主体 ${i + 1}`),
        rect,
        depth: 0,
      })),
    ],
  };
  const art = path.join(root, "art");
  fs.mkdirSync(root);
  try {
    fs.mkdirSync(art);
    if (generated) {
      const raw = path.join(art, "see-through");
      fs.mkdirSync(raw);
      for (const [name, bytes] of generated) writeNew(raw, name, bytes);
    }
    if (fine) writeNew(art, "fine.png", fine);
    if (overview) writeNew(art, "overview.png", overview);
    writeNew(art, "input.png", bytes);
    writeNew(art, "mask.png", image(matte, 1));
    writeNew(art, "plate.png", image(background));
    for (const [index, part] of parts.entries()) {
      if (part.band) writeNew(art, part.review.exposure, image(part.band, 1, part.rect[2], part.rect[3]));
      if (part.gap) writeNew(art, part.review.gap, image(part.gap, 1, part.rect[2], part.rect[3]));
      writeNew(art, layout.layers[index + 1].file, image(part.subject, 4, part.rect[2], part.rect[3]));
    }
    writeNew(art, "layout.json", encode(layout));
    if (psd) {
      const { layeredPsd } = await import("./psd.mjs");
      writeNew(art, "layers.psd", layeredPsd(layout, width, height, src, background, parts));
    }
    const original = createArt(path.join(art, "layout.json"), path.join(root, "original"));
    if (parallax) writeNew(art, "depth.png", image(travel, 1, regions.width, regions.height));
    writeNew(
      art,
      "regions.png",
      png({
        width: regions.width,
        height: regions.height,
        channels: 4,
        data: regions.rgba,
        depth: 8,
      }),
    );
    const analysis = {
      schema: "wwl.decompose/1",
      ...(psd ? { psd: "art/layers.psd" } : {}),
      inputSha256: digest(bytes),
      width,
      height,
      rect,
      ...(separate ? { subjects: layout.layers.slice(1) } : {}),
      ...metrics,
      mask: automatic ? "auto-parts" : spec ? "parts" : mask ? "supplied" : "vision-all-instances",
      plate: automatic ? "estimated" : spec ? "per-part" : plate ? "supplied-inside-mask" : "edge-extension",
      depth: {
        method: parallax ? "background-travel" : "static",
        subject: 0,
        still: anchors,
        ...(parallax ? { map: "art/depth.png" } : {}),
      },
      regions: regions.coverage,
      review: automatic
        ? ["自动区域及遮挡顺序需要复核。gap 白色区域为推测补绘，不能视为真实纹理。"]
        : spec
          ? ["先核对各层补绘与遮挡，缺口标记为 blocked 的部件请勿移动"]
          : [
              separate
                ? `按连通区域拆出 ${parts.length} 个前景层，检查细碎区域归属`
                : "核对细小轮廓与遮挡处，主体合并为一层",
              plate ? "仅在遮罩内使用底图" : "补绘只适合小幅视差，遮挡内部没有真实纹理",
              parallax
                ? "前景固定，灰度图越亮，背景随指针移动越多"
                : enableParallax
                  ? "没有合适的背景区域，视差关闭"
                  : "固定镜头，视差关闭",
              "区域由颜色和位置估算，请核对误选",
            ],
    };
    writeNew(root, "analysis.json", encode(analysis));
    if (hasRegions) {
      const proposal = {
        schema: "wwl.proposal/0.1",
        base: original.base,
        intent: "分区添加环境动效，保护主体图层",
        preserve: parts.map((_, i) => `layers[${i + 2}]`),
        operations: [
          {
            op: "animateRegions",
            layerId: 1,
            expectedEffects: 0,
            strengths: regions.strengths,
            exclude,
            ...(parallax ? { parallax: { pin: [], still: anchors } } : {}),
          },
        ],
      };
      propose(snapshot(original.root), proposal, path.join(root, "draft"));
    }
    return {
      root,
      project: hasRegions ? "draft/project" : "original",
      ...analysis,
    };
  } catch (e) {
    fs.rmSync(root, { recursive: true, force: true });
    throw e;
  }
}
