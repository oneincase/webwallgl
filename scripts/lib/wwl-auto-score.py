"""Independent evaluation of full-canvas RGBA layers. No model imports."""

import json
import sys
from pathlib import Path

import cv2 as cv
import numpy as np
from scipy.optimize import linear_sum_assignment


def compose(folder):
    ref = folder / "reference"
    layers = json.loads((ref / "layers.json").read_text())
    images = [cv.imread(str(ref / l["file"]), -1) for l in layers]
    x0 = min(l["x"] for l in layers)
    y0 = min(l["y"] for l in layers)
    w = max(l["x"] + im.shape[1] for l, im in zip(layers, images)) - x0
    h = max(l["y"] + im.shape[0] for l, im in zip(layers, images)) - y0
    scale = min(1.0, 1400 / max(h, w))
    rgb = np.full((round(h * scale) + 48, round(w * scale) + 48, 3), 176, np.uint8)
    for i, (l, img) in enumerate(zip(layers, images)):
        # Resize premultiplied color and alpha together.
        rgba = img.astype(np.float32)
        rgba[:, :, :3] *= rgba[:, :, 3:] / 255
        rgba = cv.resize(rgba, None, fx=scale, fy=scale, interpolation=cv.INTER_AREA)
        y, x = round((l["y"] - y0) * scale) + 24, round((l["x"] - x0) * scale) + 24
        h, w = rgba.shape[:2]
        patch = rgb[y : y + h, x : x + w]
        a = rgba[:, :, 3:] / 255
        patch[:] = np.rint(rgba[:, :, :3] + patch * (1 - a)).clip(0, 255)
        rgba[:, :, :3] /= np.maximum(a, 1e-6)
        l["rect"] = [x, y, w, h]
        cv.imwrite(
            str(ref / f"part-{i}.png"), np.rint(rgba).clip(0, 255).astype(np.uint8)
        )
        (ref / l["file"]).unlink()
    (ref / "layout.json").write_text(json.dumps(layers, ensure_ascii=False))
    cv.imwrite(str(folder / "input.png"), rgb)
    cv.imwrite(
        str(folder / "small.png"),
        cv.resize(rgb, None, fx=0.36, fy=0.36, interpolation=cv.INTER_AREA),
    )
    if (ref / "background.png").exists():
        bg = cv.resize(cv.imread(str(ref / "background.png")), rgb.shape[1::-1])
        for i, layer in enumerate(layers):
            patch = cv.imread(str(ref / f"part-{i}.png"), -1)
            x, y, w, h = layer["rect"]
            base = bg[y : y + h, x : x + w]
            alpha = patch[:, :, 3:] / 255
            base[:] = np.rint(patch[:, :, :3] * alpha + base * (1 - alpha)).clip(0, 255)
        cv.imwrite(str(folder / "input.png"), bg)
        (ref / "background.png").unlink()
    print(folder, len(layers), rgb.shape)


if __name__ == "__main__" and sys.argv[1] == "compose":
    compose(Path(sys.argv[2]))


def load(folder, truth, size):
    base = folder / "reference" if truth else folder / "prediction/art"
    meta = json.loads((base / "layout.json").read_text())
    layers = meta if truth else meta["layers"][1:]
    owner = np.zeros(size, np.int32)
    masks = []
    for i, l in enumerate(layers):
        im = cv.imread(str(base / (f"part-{i}.png" if truth else l["file"])), -1)
        x, y, w, h = l["rect"]
        assert im.shape == (h, w, 4)
        mask = np.zeros(size, bool)
        mask[y : y + h, x : x + w] = im[:, :, 3] >= 128
        masks.append(mask)
        owner[mask] = i + 1
    return layers, owner, masks


def score(folder):
    src = cv.imread(str(folder / "input.png"))
    shape = src.shape[:2]
    gt, a, am = load(folder, True, shape)
    pred, b, bm = load(folder, False, shape)
    n, m = len(gt), len(pred)
    matrix = np.bincount(
        (a * (m + 1) + b).ravel(), minlength=(n + 1) * (m + 1)
    ).reshape(n + 1, m + 1)
    inter = matrix[1:, 1:]
    sizes = matrix.sum(1)[1:]
    ious = inter / np.maximum(1, sizes[:, None] + matrix.sum(0)[None, 1:] - inter)
    pairs = {
        int(i): int(j)
        for i, j in zip(*linear_sum_assignment(-ious))
        if ious[i, j] >= 0.1
    }
    colors = np.random.default_rng(271).integers(50, 244, (n + 1, 3), dtype="uint8")
    colors[0] = [24, 20, 19]
    palette = np.full((m + 1, 3), 93, np.uint8)
    palette[0] = colors[0]
    total_hidden = sum(int(mask.sum() - sizes[i]) for i, mask in enumerate(am))
    total_fill = sum(
        int(mask.sum() - matrix[:, j + 1].sum()) for j, mask in enumerate(bm)
    )
    recovered = error = baseline = weighted = 0
    rows = []
    fillmap = np.zeros_like(src)
    for j, mask in enumerate(bm):
        fillmap[mask & (b != j + 1)] = [57, 100, 250]
    for i, layer in enumerate(gt):
        hidden = am[i] & (a != i + 1)
        row = {
            "id": layer["id"],
            "name": layer["name"],
            "visible": int(sizes[i]),
            "hidden": int(hidden.sum()),
            "pred": None,
            "iou": 0,
            "fullIoU": 0,
            "hit": 0,
            "mae": None,
        }
        rows.append(row)
        if i not in pairs:
            continue
        j = pairs[i]
        palette[j + 1] = colors[i + 1]
        row["pred"] = j + 2
        row["iou"] = float(ious[i, j])
        row["fullIoU"] = float((am[i] & bm[j]).sum() / (am[i] | bm[j]).sum())
        weighted += float(ious[i, j] * sizes[i])
        hit = hidden & bm[j] & (b != j + 1)
        count = int(hit.sum())
        if not count:
            continue
        fillmap[hit] = [150, 225, 46]
        y, x = np.where(hit)

        def sample(path, rect, x=x, y=y):
            u, v = rect[:2]
            return cv.imread(str(path), -1)[y - v, x - u, :3].astype("i")

        target = sample(folder / "reference" / f"part-{i}.png", layer["rect"])
        est = sample(folder / "prediction/art" / pred[j]["file"], pred[j]["rect"])
        diff = int(np.abs(target - est).sum())
        error += diff
        baseline += int(np.abs(target - src[hit]).sum())
        row.update(hit=count, mae=diff / (3 * count))
        recovered += count
    analysis = json.loads((folder / "prediction/analysis.json").read_text())
    assert analysis["mask"] == "auto-parts" and analysis["maxError"] <= 1
    report = {
        "reference": n,
        "predicted": m,
        "visibleLayers": int((sizes > 0).sum()),
        "fgIoU": float(((a > 0) & (b > 0)).sum() / ((a > 0) | (b > 0)).sum()),
        "weightedIoU": weighted / float(sizes.sum()),
        "macroIoU": sum(r["iou"] for r in rows) / int((sizes > 0).sum()),
        "above50": sum(r["iou"] >= 0.5 for r in rows),
        "hidden": total_hidden,
        "fill": total_fill,
        "hits": recovered,
        "recall": recovered / max(1, total_hidden),
        "precision": recovered / max(1, total_fill),
        "mae": error / (3 * recovered) if recovered else None,
        "copyMAE": baseline / (3 * recovered) if recovered else None,
        "maxError": analysis["maxError"],
        "rows": rows,
    }
    print(
        folder.name,
        {k: round(v, 3) for k, v in report.items() if k != "rows" and v is not None},
    )
    (folder / "score.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    for name, data in [("truth", colors[a]), ("auto", palette[b]), ("fill", fillmap)]:
        cv.imwrite(
            str(folder / (name + ".png")),
            cv.resize(data, None, fx=0.5, fy=0.5, interpolation=cv.INTER_AREA),
        )


if __name__ == "__main__" and sys.argv[1] == "score":
    score(Path(sys.argv[2]))

if __name__ == "__main__" and sys.argv[1] == "report":
    root = Path(sys.argv[2])
    titles = {
        "3163060610": "星野",
        "3219908811": "初音未来 · 胧月",
        "2704773569": "CITRUS",
        "2828926240": "初音未来",
        "3396722575": "黄泉",
        "3463520581": "亚丝娜",
        "1522352870": "NARUTO",
        "1637712891": "Project Fiora",
        "2816220722": "明日香",
        "3233141951": "红鸾樱落",
        "3195212886": "芙莉莲",
        "3655429099": "洛天依 · 压力样本",
        "3243449890": "流萤",
        "2583870234": "雷电将军",
        "2583870234-painted": "雷电将军 · 原背景",
    }
    cases = []
    for id in sys.argv[3:]:
        folder = root / id
        cases.append(
            {
                "id": id,
                "title": titles.get(id, id),
                "s": json.loads((folder / "score.json").read_text()),
                "gt": json.loads((folder / "reference/layout.json").read_text()),
                "parts": json.loads((folder / "prediction/analysis.json").read_text())[
                    "parts"
                ],
            }
        )
    template = Path(__file__).with_name("wwl-auto-report.html").read_text()
    (root / "index.html").write_text(
        template.replace(
            "__CASES__", json.dumps(cases, ensure_ascii=False).replace("<", r"\u003c")
        )
    )
