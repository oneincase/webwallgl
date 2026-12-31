"""Measure LaMa vs extrapolation on exactly the same recovered pixels."""

import json
import runpy
import subprocess
import sys
import tempfile
from pathlib import Path

import cv2 as cv
import numpy as np

if sys.argv[1] == "worker":
    worker = Path(__file__).resolve().parents[2] / "tools/wwl/auto-parts.py"
    main = runpy.run_path(str(worker))["main"]
    main.__globals__["generate"] = lambda model, base, *args: base
    main(Path(sys.argv[2]))
    sys.exit(0)

load = runpy.run_path(str(Path(__file__).with_name("wwl-auto-score.py")))["load"]


def compare(folder, work):
    worker = subprocess.run(
        [sys.executable, "-I", str(Path(__file__).resolve()), "worker", str(work)],
        input=(folder / "input.png").read_bytes(),
        cwd=work,
        stdout=subprocess.PIPE,
        check=True,
        timeout=180,
    )
    control = json.loads(worker.stdout)["parts"]
    meta = json.loads((folder / "prediction/analysis.json").read_text())
    rows = json.loads((folder / "score.json").read_text())["rows"]
    size = meta["height"], meta["width"]
    gt, a, am = load(folder, True, size)
    pred, b, bm = load(folder, False, size)
    assert len(control) == len(pred)
    hits = plain = generated = 0
    for i, row in enumerate(rows):
        if not row["pred"]:
            continue
        j = row["pred"] - 2
        part = meta["parts"][j]
        if part["fillMethod"] != "lama":
            continue
        mask = cv.imread(str(work / f"{j}-fill.png"), 0)
        x, y, w, h = part["rect"]
        gap = cv.imread(str(folder / "prediction/art" / part["gap"]), 0)
        assert (
            np.array_equal(mask[y : y + h, x : x + w], gap)
            and np.count_nonzero(mask) == part["inferred"]
        )
        hit = am[i] & (a != i + 1) & bm[j] & (b != j + 1) & (mask > 0)
        yy, xx = np.where(hit)
        if not len(yy):
            continue

        def sample(path, rect, xx=xx, yy=yy):
            u, v = rect[:2]
            return cv.imread(str(path), -1)[yy - v, xx - u, :3].astype("i")

        target = sample(folder / "reference" / f"part-{i}.png", gt[i]["rect"])
        est = sample(folder / "prediction/art" / pred[j]["file"], pred[j]["rect"])
        # The next underplate contains the previous layer's exact hidden RGB.
        base = sample(work / f"{j + 1}-under.png", [0, 0])
        hits += len(yy)
        plain += int(np.abs(target - base).sum())
        generated += int(np.abs(target - est).sum())
    return {
        "pixels": hits,
        "extend": plain / (3 * hits) if hits else None,
        "lama": generated / (3 * hits) if hits else None,
    }


root = Path(sys.argv[2])
results = {}
for folder in sorted(root.glob("*/score.json")):
    with tempfile.TemporaryDirectory() as tmp:
        result = compare(folder.parent, Path(tmp))
        results[folder.parent.name] = result
        print(folder.parent.name, result, flush=True)
(root / "ablation.json").write_text(json.dumps(results, indent=2))
