"""Evaluate color on the same hidden pixels and depth on the same matched pairs."""

import json
import runpy
import sys
from pathlib import Path

import cv2 as cv
import numpy as np

load = runpy.run_path(str(Path(__file__).with_name("wwl-auto-score.py")))["load"]


def compare(roots):
    scores = [json.loads((root / "score.json").read_text()) for root in roots]
    size = cv.imread(str(roots[0] / "input.png")).shape[:2]
    gt, owner, full = load(roots[0], True, size)
    runs = [load(root, False, size) for root in roots]
    pixels = 0
    errors = [0, 0]
    ordered = [0, 0]
    pairs = 0
    matched = {}
    for i, rows in enumerate(zip(*(s["rows"] for s in scores))):
        if not all(r["pred"] for r in rows):
            continue
        pred = [r["pred"] - 2 for r in rows]
        for k, other in matched.items():
            # Reference list is back-to-front. Count pairs that visibly
            # occlude at least 32 pixels of the rear layer.
            if np.count_nonzero(full[k] & (owner == i + 1)) >= 32:
                pairs += 1
                for t in range(2):
                    ordered[t] += int(pred[t] > other[t])
        matched[i] = pred
        hit = full[i] & (owner != i + 1)
        for j, (_, visible, masks) in zip(pred, runs):
            hit &= masks[j] & (visible != j + 1)
        y, x = np.where(hit)
        if not len(y):
            continue
        pixels += len(y)

        def sample(file, layer, x=x, y=y):
            u, v = layer["rect"][:2]
            return cv.imread(str(file), -1)[y - v, x - u, :3].astype("i")

        target = sample(roots[0] / "reference" / f"part-{i}.png", gt[i])
        for t, (root, j, (layers, _, _)) in enumerate(zip(roots, pred, runs)):
            image = sample(root / "prediction/art" / layers[j]["file"], layers[j])
            errors[t] += int(np.abs(target - image).sum())
    return {
        "pixels": pixels,
        "mae": [e / (3 * pixels) if pixels else None for e in errors],
        "pairs": pairs,
        "ordered": ordered,
    }


before, after = map(Path, sys.argv[1:])
print(
    json.dumps(
        {
            d.parent.name: compare([before / d.parent.name, d.parent])
            for d in sorted(after.glob("*/score.json"))
        }
    )
)
