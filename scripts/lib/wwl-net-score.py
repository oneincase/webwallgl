"""Audit dense maps separately from layer matching; no model loaded."""

import json
import re
import runpy
import sys
from pathlib import Path

import cv2 as cv
import numpy as np
from scipy.optimize import linear_sum_assignment

data = runpy.run_path(str(Path(__file__).with_name("wwl-net-data.py")))


def binary(p, t):
    return [int((p & t).sum()), int(p.sum()), int(t.sum())]


def score(d):
    src = d / "prediction/art/see-through"

    def pred(name):
        return cv.imread(str(src / ("strand_" + name + ".png")), -1).astype("f") / 255

    mask = pred("mask")
    h, w = mask.shape
    layers, owner, masks = data["load"](
        d, True, cv.imread(str(d / "input.png")).shape[:2]
    )
    ids = [
        i + 1
        for i, l in enumerate(layers)
        if re.search(
            "Hair|发(?!饰)|刘海|马尾|^fa|鬓角|呆毛|芙莉莲头", l["name"], re.IGNORECASE
        )
    ]

    def resize(a):
        return cv.resize(a.astype("uint8"), (w, h), interpolation=cv.INTER_NEAREST)

    owner = resize(np.where(np.isin(owner, ids), owner, 0))
    full = [(i, resize(masks[i - 1]) > 0) for i in ids]
    hidden = np.logical_or.reduce([m & (owner != i) for i, m in full])
    t = data["target"](owner, hidden, full)
    report = {
        "hair": binary(mask > 0.5, owner > 0),
        "boundary": binary(pred("edges") > 0.5, t[:, :, 6] > 0),
        "occlusion": binary(pred("occlusion") > 0.5, hidden),
    }
    pts = pred("endpoints")
    for k, name in enumerate(["root", "tip"]):
        a = t[:, :, 4 + k]
        b = pts[:, :, 1 - k]

        def peaks(v):
            y, x = np.where(
                (v > 0.5) & (v == cv.dilate(v, np.ones((13, 13), np.uint8)))
            )
            return np.column_stack((y, x))[np.argsort(-v[y, x])[:256]]

        q, z = peaks(a), peaks(b)
        dist = np.linalg.norm(q[:, None] - z[None, :], axis=2)
        count = int(
            (dist[linear_sum_assignment(np.where(dist <= 12, dist, 1e5))] <= 12).sum()
        )
        report[name] = [count, len(z), len(q)]
    hue = cv.cvtColor(np.uint8(pred("orientation") * 255), cv.COLOR_BGR2HSV)
    v = t[:, :, 2:4]
    reliable = np.linalg.norm(v, axis=2) > 0.55
    valid = reliable & (hue[:, :, 2] > 25)
    angle = np.arctan2(v[:, :, 1], v[:, :, 0]) * 0.5 - np.deg2rad(
        hue[:, :, 0].astype("f")
    )
    err = np.rad2deg(np.arccos(np.abs(np.cos(angle))))
    report["direction"] = [
        float(err[valid].sum()),
        int(valid.sum()),
        int(reliable.sum()),
    ]
    return report


if __name__ == "__main__":
    for folder in map(Path, sys.argv[1:]):
        cases = {
            p.parent.name: score(p.parent) for p in sorted(folder.glob("*/score.json"))
        }
        (folder / "heads.json").write_text(json.dumps(cases, indent=2))
