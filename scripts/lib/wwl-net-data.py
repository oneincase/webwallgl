"""Prepare instance and occlusion targets without access to benchmark projects."""

import hashlib
import json
import runpy
import sys
from pathlib import Path

import cv2 as cv
import numpy as np
from scipy import ndimage as nd
from skimage.morphology import skeletonize

root = Path(__file__).resolve().parents[2]
base = root / "local-assets/wwl-auto"
load = runpy.run_path(str(Path(__file__).with_name("wwl-auto-score.py")))["load"]
cv.setNumThreads(2)


def geometry(m):
    # Weak endpoint convention: the wider end is root, break ties by height.
    sk = skeletonize(np.ascontiguousarray(m))
    _, cc, stats, _ = cv.connectedComponentsWithStats(m.astype("uint8"))
    dist = cv.distanceTransform(np.pad(m.astype("uint8"), 1), 2, 5)[1:-1, 1:-1]
    end = sk & (nd.convolve(sk.astype("uint8"), np.ones((3, 3)), mode="constant") == 2)
    pts = []
    for j in np.argsort(-stats[:, 4])[:12]:
        if not j or stats[j, 4] < 48:
            continue
        xy = np.argwhere(end & (cc == j))
        if len(xy) < 2:
            continue
        width = cv.dilate(dist, np.ones((13, 13), np.uint8))[tuple(xy.T)]
        a = xy[np.argmax(width - xy[:, 0] * 0.012)]
        b = xy[np.argmax(np.linalg.norm(xy - a, axis=1))]
        if np.linalg.norm(b - a) > 12:
            pts.append((a, b))
    # Principal axis of local skeleton samples projected to the mask.
    yy, xx = np.indices(m.shape, dtype="f")

    def blur(v):
        return cv.GaussianBlur(v, (0, 0), 4)

    z = sk.astype("f")
    n = np.maximum(blur(z), 1e-6)
    u = blur(z * xx) / n
    v = blur(z * yy) / n
    a = blur(z * xx * xx) / n - u * u
    b = blur(z * yy * yy) / n - v * v
    c = blur(z * xx * yy) / n - u * v
    axis = np.stack((a - b, 2 * c), 2) / np.maximum((a + b)[:, :, None], 0.1)
    ix = nd.distance_transform_edt(~sk, return_distances=False, return_indices=True)
    return np.clip(axis[tuple(ix)], -1, 1), pts


def target(owner, hidden, full):
    h, w = owner.shape
    pack = np.zeros((h, w, 9), np.float32)
    pack[:, :, 0] = owner > 0
    pack[:, :, 1] = hidden
    edges = np.zeros_like(owner, bool)
    for j, m in full:
        x, y, b, d = cv.boundingRect(m.astype("uint8"))
        if b * d < 36:
            continue
        sl = np.s_[y : y + d, x : x + b]
        ori, pts = geometry(m[sl])
        active = owner[sl] == j
        pack[sl][active, 2:4] = ori[active]
        for pair in pts:
            for k, (r, c) in enumerate(pair):
                if active[r, c]:
                    pack[r + y, c + x, 4 + k] = 1
    for k in (4, 5):
        pack[:, :, k] = np.minimum(1, cv.GaussianBlur(pack[:, :, k], (0, 0), 3) * 57)
    for ax in (0, 1):
        other = np.roll(owner, -1, ax)
        diff = (owner > 0) & (other > 0) & (other != owner)
        if ax:
            diff[:, -1] = False
        else:
            diff[-1] = False
        edges |= diff | np.roll(diff, 1, ax)
        other = np.roll(owner, -6, ax)
        valid = (owner > 0) & (other > 0)
        if ax:
            valid[:, -6:] = False
        else:
            valid[-6:] = False
        pack[:, :, 7 + ax] = np.where(valid, owner != other, -1)
    pack[:, :, 6] = cv.dilate(edges.astype("uint8"), np.ones((3, 3), np.uint8))
    return pack


def main(out):
    out.mkdir(parents=True)
    rng = np.random.default_rng(404)
    patches = []
    projects = []
    pool = []

    def add(rgb, owner, hidden, full, real=True):
        t = target(owner, hidden, full)
        p = np.concatenate([rgb.astype("f") / 255, t], 2)
        if real:
            for j, m in full:
                visible = owner == j
                if visible.sum() < 140:
                    continue
                x, y, w, h = cv.boundingRect(visible.astype("uint8"))
                pool.append(
                    (
                        rgb[y : y + h, x : x + w].copy(),
                        visible[y : y + h, x : x + w].copy(),
                    )
                )
        for pick, n in [
            (owner > 0, 22 if real else 1),
            (t[:, :, 6] > 0, 18 if real else 2),
        ]:
            coords = np.argwhere(pick)
            if not len(coords):
                continue
            for r, c in coords[rng.integers(0, len(coords), n)]:
                y = np.clip(r - 64, 0, len(owner) - 128)
                x = np.clip(c - 64, 0, owner.shape[1] - 128)
                patches.append(p[y : y + 128, x : x + 128].astype("float16"))

    for group, id, indices in [
        *runpy.run_path(str(Path(__file__).with_name("wwl-hair-train.py")))["sources"],
        ("new-v5", "1522352870", [3]),
        ("validation-v5", "3233141951", [4]),
    ]:
        folder = root / "docs" / ("auto-parts-" + group) / id
        rgb = cv.imread(str(folder / "input.png"))[:, :, ::-1]
        layers, owner, masks = load(folder, True, rgb.shape[:2])
        ids = np.array(indices) + 1
        owner = np.where(np.isin(owner, ids), owner, 0).astype("uint8")
        size = tuple(
            np.maximum(
                128, np.rint(np.array(owner.shape[::-1]) * 640 / max(owner.shape))
            ).astype(int)
        )
        owner = cv.resize(owner, size, interpolation=cv.INTER_NEAREST)
        full = [
            (
                i + 1,
                cv.resize(
                    masks[i].astype("uint8"), size, interpolation=cv.INTER_NEAREST
                )
                > 0,
            )
            for i in indices
        ]
        hidden = np.logical_or.reduce([m & (owner != i) for i, m in full])
        add(cv.resize(rgb, size, interpolation=cv.INTER_AREA), owner, hidden, full)
        projects.append(
            {
                "project": id,
                "layers": [layers[i]["name"] for i in indices],
                "sha": hashlib.sha256((folder / "input.png").read_bytes()).hexdigest(),
            }
        )
    for r in json.loads((base / "hair-extra/records.json").read_text()):
        if r["project"] in ("2623473016", "3351179520", "3417957645"):
            continue
        a = cv.imread(str(base / "hair-extra" / r["file"]), -1)
        m = a[:, :, 3] >= 128
        x, y, w, h = cv.boundingRect(m.astype("uint8"))
        pool.append((a[y : y + h, x : x + w, 2::-1], m[y : y + h, x : x + w]))
        projects.append(
            {"project": r["project"], "layers": [r["name"]], "sha": r["sha"]}
        )
    real = len(patches)
    for scene in range(180):
        rgb = np.full((160, 160, 3), rng.integers(60, 210), np.uint8)
        owner = np.zeros((160, 160), np.uint8)
        hidden = owner.copy().astype(bool)
        full = []
        tone = rng.uniform(65, 205, 3)
        for k in range(1, 4):
            im, m = pool[rng.integers(len(pool))]
            h, w = m.shape
            mat = cv.getRotationMatrix2D(
                (w / 2, h / 2),
                float(rng.uniform(-70, 70)),
                float(rng.uniform(110, 230) / max(h, w)),
            )
            mat[:, 2] += rng.uniform(45, 115, 2) - [w / 2, h / 2]
            mask = (
                cv.warpAffine(
                    m.astype("uint8"), mat, (160, 160), flags=cv.INTER_NEAREST
                )
                > 0
            )
            if mask.sum() < 80:
                continue
            c = cv.warpAffine(im, mat, (160, 160))[mask].astype("f")
            if scene % 3:
                c = np.clip(c - c.mean(0) + tone + rng.uniform(-6, 6), 0, 255)
            rgb[mask] = c
            hidden |= mask & (owner > 0)
            owner[mask] = k
            full.append((k, mask))
        add(rgb, owner, hidden, full, False)
    np.save(out / "patches.npy", np.stack(patches))
    manifest = {
        "sources": projects,
        "realCrops": real,
        "syntheticCrops": len(patches) - real,
        "seed": 404,
    }
    (out / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2)
    )
    print(real, len(patches))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
