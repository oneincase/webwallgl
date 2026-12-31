"""Convert See-through RGBA and depth predictions into aligned WWL underplates."""

import json
import runpy
import sys
from pathlib import Path

import cv2 as cv
import numpy as np

# Back to front tie-breaks within a shared depth group.
TAGS = {
    "back hair": "hair",
    "tail": "detail",
    "wings": "detail",
    "neck": "base",
    "legwear": "garment",
    "footwear": "garment",
    "bottomwear": "garment",
    "topwear": "garment",
    "neckwear": "garment",
    "ears": "detail",
    "face": "face",
    "eyewhite": "features",
    "irides": "features",
    "eyelash": "features",
    "eyebrow": "features",
    "nose": "features",
    "mouth": "features",
    "earwear": "detail",
    "front hair": "hair",
    "eyewear": "detail",
    "headwear": "detail",
    "objects": "detail",
    "handwear": "hand",
}


def write(path, img):
    if not cv.imwrite(str(path), img):
        raise OSError(path)


def prepare(img, folder):
    fg, plate, method = runpy.run_path(str(Path(__file__).with_name("auto-parts.py")))[
        "foreground"
    ](img)
    if fg.sum() < 256 or fg.mean() > 0.96:
        raise ValueError("Invalid silhouette")
    plate[fg == 0] = img[fg == 0]
    write(folder / "source.png", np.dstack((img, fg * 255)))
    write(folder / "plate.png", plate)
    (folder / "foreground.txt").write_text(method)


def unpad(image, shape):
    h, w = shape
    side = max(h, w)
    x, y = (side - w) // 2, (side - h) // 2
    return cv.resize(image, (side, side), interpolation=cv.INTER_LINEAR)[
        y : y + h, x : x + w
    ].copy()


def align(folder):
    source = cv.imread(str(folder / "source.png"), -1)
    img, fg = source[:, :, :3], source[:, :, 3] > 0
    plate = cv.imread(str(folder / "plate.png"))
    raw = folder / "source"
    layers = []
    for tag, kind in TAGS.items():
        rgba = cv.imread(str(raw / (tag + ".png")), -1)
        depth = cv.imread(str(raw / (tag + "_depth.png")), 0)
        if (
            rgba is None
            or depth is None
            or rgba.shape != (*depth.shape, 4)
            or depth.shape[0] != depth.shape[1]
        ):
            raise ValueError("Missing or misaligned layer: " + tag)
        core = rgba[:, :, 3] >= 128
        if core.sum() < 8:
            continue
        z = float(np.median(depth[core]))
        layers.append((z, tag, kind, unpad(rgba, fg.shape)))
    if not layers:
        raise ValueError("No confident generated layers")
    # Fix order only within the head; different body groups retain their
    # measured depth. Tiny eye components can otherwise fall behind the face.
    face = next((z for z, t, _, _ in layers if t == "face"), None)

    def rank(row):
        z, t, kind, _ = row
        if face is not None:
            if kind == "features" or t in ("front hair", "eyewear"):
                z = min(z, face)
            if t == "back hair":
                z = max(z, face)
        return -z

    layers.sort(key=rank)
    # Quantify the difference before replacing visible colors with source RGB.
    generated = plate.astype("f")
    for _, _, _, rgba in layers:
        a = rgba[:, :, 3:4].astype("f") / 255
        generated += a * (rgba[:, :, :3] - generated)
    generated = np.rint(generated).astype("uint8")
    write(raw / "prealignment.png", generated)
    # Keep every source foreground pixel, including low-alpha outline ink.
    # RGB matching breaks ambiguous overlap ties while favoring the front.
    owner = np.zeros_like(fg, dtype=np.uint8)
    best = np.full(fg.shape, np.inf, np.float32)
    for i, (_, _, _, rgba) in enumerate(layers, 1):
        alpha = rgba[:, :, 3]
        cost = cv.absdiff(img, rgba[:, :, :3]).mean(2) + (255 - alpha) * 0.35 - i * 1.5
        take = fg & (alpha >= 64) & (cost <= best)
        owner[take] = i
        best[take] = cost[take]
    uncovered = fg & (owner == 0)
    if uncovered.sum() > 0.4 * fg.sum():
        raise ValueError("Insufficient model coverage")
    if uncovered.any():
        _, nearest = cv.distanceTransformWithLabels(
            np.uint8(owner == 0), cv.DIST_L2, 5, labelType=cv.DIST_LABEL_PIXEL
        )
        owner[uncovered] = owner[owner > 0][nearest[uncovered] - 1]
    used = sorted(int(i) for i in np.unique(owner) if i)
    ids = {k: j + 2 for j, k in enumerate(used)}
    preview = img.copy()
    parts = []
    for index, key in enumerate(used):
        z, tag, kind, rgba = layers[key - 1]
        visible = owner == key
        hidden = (owner > key) & (rgba[:, :, 3] >= 128)
        covered = np.bincount(owner[hidden], minlength=len(layers) + 1)
        write(folder / f"{index}-mask.png", np.uint8(visible | hidden) * 255)
        write(folder / f"{index}-fill.png", np.uint8(hidden) * 255)
        write(folder / f"{index}-under.png", plate)
        plate[hidden] = rgba[hidden, :3]
        plate[visible] = img[visible]
        tint = cv.cvtColor(
            np.uint8([[[(index * 71) % 180, 190, 230]]]), cv.COLOR_HSV2BGR
        )[0, 0]
        preview[visible] = 0.36 * img[visible] + 0.64 * tint
        center = cv.minMaxLoc(cv.distanceTransform(np.uint8(visible), cv.DIST_L2, 5))[3]
        parts.append(
            {
                "name": f"{index + 1:02} {tag}",
                "semantic": kind,
                "index": index,
                "visible": int(visible.sum()),
                "inferred": int(hidden.sum()),
                "depthMedian": z,
                "fillMethod": "layerdiff" if hidden.any() else "none",
                "coveredBy": [
                    {"layerId": ids[k], "pixels": int(covered[k])}
                    for k in used
                    if covered[k]
                ],
                "center": center,
            }
        )
    if not np.array_equal(img, plate):
        raise ValueError("Reconstruction failed")
    for p in parts:
        center = p.pop("center")
        for bgr, width in [((0, 0, 0), 4), ((255, 255, 255), 1)]:
            cv.putText(
                preview,
                str(p["index"] + 2),
                center,
                cv.FONT_HERSHEY_SIMPLEX,
                0.55,
                bgr,
                width,
                cv.LINE_AA,
            )
    write(folder / "overview.png", preview)
    return {
        "model": "see-through-v3",
        "parser": "layerdiff3d+marigold",
        "hands": [],
        "granularity": {"mode": "semantic"},
        "foreground": (folder / "foreground.txt").read_text(),
        "rawForegroundMAE": round(float(cv.absdiff(generated, img)[fg].mean()), 3),
        "uncovered": int(uncovered.sum()),
        "parts": parts,
    }


if __name__ == "__main__":
    target = Path(sys.argv[2])
    if sys.argv[1] == "prepare":
        prepare(
            cv.imdecode(
                np.frombuffer(sys.stdin.buffer.read(), np.uint8), cv.IMREAD_COLOR
            ),
            target,
        )
    elif sys.argv[1] == "align":
        print(json.dumps(align(target)))
    else:
        raise ValueError("Expected prepare or align")
