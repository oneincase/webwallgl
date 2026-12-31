"""Build per-layer masks and train a balanced local affinity model offline."""

import hashlib
import json
import runpy
import sys
from pathlib import Path

import cv2 as cv
import numpy as np
from scipy.optimize import minimize
from scipy.special import expit

root = Path(__file__).resolve().parents[2]
flow = runpy.run_path(str(root / "tools/wwl/hair-flow.py"))
load = runpy.run_path(str(Path(__file__).with_name("wwl-auto-score.py")))["load"]
# Indices into bottom-to-top exported artwork. Exclude shadow, adornment and
# negative-space layers. Training, development and blind inputs are disjoint.
sources = [
    ("nested-v6", "3396722575", [0, 3, 4, 5, 6, 7, 8, 9, 10]),
    ("nested-v6", "3463520581", [*range(14), 16, 17, 18, 19]),
    ("validation-v5", "2816220722", [0, 2, 5, 10, 11, 12, 13]),
    ("new-v5", "1637712891", [2, 3]),
]


def fit(x, y):
    mu = x.mean(0)
    sigma = np.maximum(x.std(0), 1e-5)
    z = np.column_stack([(x - mu) / sigma, np.ones(len(y))])

    def loss(w):
        a = z @ w
        return np.logaddexp(0, (1 - 2 * y) * a).mean() + 0.002 * (w @ w), z.T @ (
            expit(a) - y
        ) / len(y) + 0.004 * w

    result = minimize(loss, np.zeros(z.shape[1]), jac=True, method="L-BFGS-B")
    if not result.success:
        raise RuntimeError(result.message)
    return {
        "mu": mu.tolist(),
        "sigma": sigma.tolist(),
        "weights": result.x[:-1].tolist(),
        "intercept": result.x[-1],
    }


def main(out):
    rng = np.random.default_rng(2027)
    out.mkdir(parents=True, exist_ok=False)
    train = []
    manifest = []
    for group, id, indices in sources:
        d = root / "docs" / ("auto-parts-" + group) / id
        img = cv.imread(str(d / "input.png"))
        layers, owner, masks = load(d, True, img.shape[:2])
        target = np.where(np.isin(owner, np.array(indices) + 1), owner, 0)
        full = np.stack([masks[i] for i in indices])
        np.savez_compressed(
            out / (id + ".npz"),
            rgb=img[:, :, ::-1],
            visible=target.astype("uint8"),
            instances=np.packbits(full, axis=2),
            width=target.shape[1],
            ids=np.array(indices) + 1,
        )
        fld = flow["field"](img)
        coords = np.argwhere(target)
        a = coords[rng.integers(0, len(coords), 180000)]
        angle = rng.random(len(a)) * 2 * np.pi
        dist = rng.uniform(6, 54, len(a))
        b = a + np.rint(
            np.column_stack([np.sin(angle), np.cos(angle)]) * dist[:, None]
        ).astype(int)
        ok = ((b >= 0) & (b < target.shape)).all(1)
        a, b = a[ok], b[ok]
        ok = target[tuple(b.T)] > 0
        a, b = a[ok], b[ok]
        same = target[tuple(a.T)] == target[tuple(b.T)]
        n = min(8000, int(same.sum()), int((~same).sum()))
        if n:
            k = np.concatenate(
                [
                    rng.choice(np.flatnonzero(same == j), n, replace=False)
                    for j in [0, 1]
                ]
            )
            train.append((flow["features"](img, fld, a[k], b[k]), same[k].astype("f")))
        manifest.append(
            {
                "project": id,
                "sha256": hashlib.sha256((d / "input.png").read_bytes()).hexdigest(),
                "layers": [layers[i]["name"] for i in indices],
                "pairs": 2 * n,
            }
        )
    x, y = map(np.concatenate, zip(*train))
    model = fit(x, y)
    model["pairs"] = len(y)
    model["version"] = 1
    (out / "affinity.json").write_text(json.dumps(model, indent=2) + "\n")
    (out / "sources.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2)
    )
    print([(r["project"], len(r["layers"]), r["pairs"]) for r in manifest])


if __name__ == "__main__":
    main(Path(sys.argv[1]))
