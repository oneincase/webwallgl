"""Independent annotations in 3x crops. No evaluation code imported by inference."""

import json
import re
import runpy
import sys
from pathlib import Path

import cv2 as cv
import numpy as np
from scipy.optimize import linear_sum_assignment

load = runpy.run_path(str(Path(__file__).with_name("wwl-auto-score.py")))["load"]
# Approximate visible boundaries from RGB. Finger bases and hidden anatomy
# are ambiguous, especially in the gloved case. Do not treat as source alpha.
hands = {
    "3655429099": (
        (209, 381, 183, 160),
        [
            [(258, 92), (324, 7), (342, 8), (349, 20), (313, 115)],
            [
                (223, 94),
                (265, 94),
                (354, 129),
                (488, 164),
                (537, 183),
                (540, 199),
                (529, 214),
                (494, 214),
                (312, 171),
                (271, 172),
                (242, 156),
            ],
            [
                (208, 154),
                (253, 168),
                (300, 192),
                (377, 213),
                (447, 281),
                (515, 330),
                (508, 350),
                (480, 350),
                (361, 272),
                (337, 261),
                (250, 228),
            ],
            [
                (185, 219),
                (239, 240),
                (351, 265),
                (391, 308),
                (457, 377),
                (453, 393),
                (424, 395),
                (388, 378),
                (330, 315),
                (206, 286),
            ],
            [
                (146, 323),
                (200, 333),
                (258, 372),
                (304, 416),
                (358, 444),
                (356, 463),
                (339, 470),
                (305, 466),
                (231, 417),
                (145, 372),
            ],
        ],
    ),
    "3243449890": (
        (99, 832, 101, 112),
        [
            [(67, 203), (98, 212), (22, 283), (9, 282), (9, 269)],
            [(99, 215), (127, 239), (49, 305), (29, 319), (24, 308)],
            [(124, 245), (151, 259), (113, 324), (101, 327), (104, 311)],
            [(158, 255), (185, 259), (157, 301), (150, 302)],
        ],
    ),
}


# Extra visible segments for evaluating bends and object contact. The
# painted-background repeat shares the exact same texture coordinates.
probes = {
    "2583870234": [
        (
            "grip",
            "握剑",
            (1030, 210, 110, 110),
            [
                [
                    (152, 27),
                    (172, 25),
                    (246, 55),
                    (260, 75),
                    (261, 114),
                    (244, 126),
                    (239, 101),
                    (170, 65),
                ],
                [
                    (68, 38),
                    (92, 37),
                    (161, 53),
                    (242, 99),
                    (232, 137),
                    (179, 108),
                    (92, 72),
                    (72, 56),
                ],
                [
                    (83, 78),
                    (103, 76),
                    (172, 104),
                    (238, 143),
                    (245, 162),
                    (228, 191),
                    (114, 128),
                    (90, 105),
                ],
                [
                    (141, 149),
                    (179, 171),
                    (226, 193),
                    (277, 236),
                    (278, 259),
                    (263, 275),
                    (212, 251),
                    (139, 186),
                ],
                [
                    (0, 210),
                    (68, 231),
                    (152, 250),
                    (222, 254),
                    (261, 269),
                    (280, 302),
                    (149, 311),
                    (0, 304),
                ],
            ],
        ),
        (
            "bent",
            "弯指",
            (1015, 880, 190, 140),
            [
                [
                    (111, 136),
                    (146, 131),
                    (220, 138),
                    (175, 181),
                    (130, 171),
                    (111, 154),
                ],
                [
                    (88, 106),
                    (101, 91),
                    (198, 42),
                    (285, 23),
                    (358, 58),
                    (373, 83),
                    (321, 111),
                    (267, 79),
                    (220, 84),
                    (107, 120),
                ],
                [
                    (49, 320),
                    (73, 286),
                    (221, 141),
                    (312, 118),
                    (338, 141),
                    (336, 175),
                    (232, 224),
                    (78, 334),
                    (56, 335),
                ],
                [
                    (86, 332),
                    (161, 279),
                    (263, 208),
                    (362, 173),
                    (409, 169),
                    (447, 239),
                    (365, 245),
                    (270, 274),
                    (124, 352),
                    (97, 352),
                ],
                [
                    (255, 298),
                    (286, 285),
                    (363, 266),
                    (447, 255),
                    (464, 279),
                    (451, 306),
                    (292, 322),
                    (260, 318),
                ],
            ],
        ),
    ],
    "3655429099": [
        (
            "curl",
            "弯曲手指",
            (540, 500, 200, 165),
            [
                [
                    (471, 174),
                    (483, 68),
                    (497, 11),
                    (526, 4),
                    (548, 75),
                    (549, 225),
                    (511, 225),
                ],
                [
                    (63, 106),
                    (99, 96),
                    (227, 89),
                    (380, 61),
                    (421, 98),
                    (382, 127),
                    (216, 124),
                    (145, 140),
                    (69, 137),
                ],
                [
                    (2, 224),
                    (112, 166),
                    (172, 129),
                    (378, 119),
                    (401, 153),
                    (369, 184),
                    (194, 187),
                    (98, 223),
                    (25, 246),
                    (0, 239),
                ],
                [
                    (5, 252),
                    (104, 218),
                    (199, 188),
                    (358, 181),
                    (391, 225),
                    (331, 247),
                    (265, 242),
                    (175, 255),
                    (59, 282),
                    (23, 282),
                ],
                [
                    (81, 352),
                    (159, 296),
                    (255, 277),
                    (336, 243),
                    (365, 337),
                    (204, 336),
                    (119, 375),
                    (83, 372),
                ],
            ],
        )
    ],
}
# Held-out gloved hand, four visible distal regions marked on RGB alone.
probes["3463520581"] = [
    (
        "glove",
        "手套交叠指段",
        (805, 835, 160, 120),
        [
            [
                (226, 126),
                (283, 143),
                (329, 164),
                (369, 201),
                (369, 217),
                (322, 179),
                (220, 151),
            ],
            [
                (218, 151),
                (309, 173),
                (341, 191),
                (382, 237),
                (383, 249),
                (370, 251),
                (323, 211),
                (208, 175),
            ],
            [
                (210, 175),
                (302, 200),
                (323, 210),
                (356, 238),
                (356, 251),
                (342, 252),
                (316, 239),
                (250, 226),
                (184, 216),
                (166, 204),
            ],
            [
                (153, 201),
                (184, 217),
                (258, 229),
                (278, 233),
                (284, 244),
                (279, 255),
                (204, 255),
                (165, 245),
                (136, 226),
            ],
        ],
    )
]
probes["2583870234-painted"] = probes["2583870234"]


def fingers(roots, runs, rect, polys, name):
    x, y, w, h = rect
    roi = np.s_[y : y + h, x : x + w]
    image = cv.imread(str(roots[0] / "input.png"))[roi]
    truth = np.zeros((h * 3, w * 3), np.uint8)
    for i, p in enumerate(polys, 1):
        cv.fillPoly(truth, [np.int32(p)], i)
    truth = cv.resize(truth, (w, h), interpolation=cv.INTER_NEAREST)

    def paint(ids):
        colors = np.uint8(
            [
                [0, 0, 0],
                [241, 153, 110],
                [55, 192, 240],
                [130, 210, 72],
                [85, 67, 239],
                [211, 106, 231],
            ]
        )
        overlay = cv.addWeighted(image, 0.32, colors[ids], 0.68, 0)
        overlay[ids == 0] = image[ids == 0]
        return cv.resize(overlay, (3 * w, 3 * h), interpolation=cv.INTER_NEAREST)

    views = [paint(truth)]
    results = []
    for layers, owner, _ in runs:
        n = len(layers) + 1
        mat = np.bincount(
            (truth.astype("i") * n + owner[roi]).ravel(), minlength=(len(polys) + 1) * n
        ).reshape(-1, n)
        overlap = mat[1:, 1:]
        totals = np.bincount(owner.ravel(), minlength=n)[1:]
        ious = overlap / np.maximum(1, totals[None, :] + mat.sum(1)[1:, None] - overlap)
        vals = np.zeros(len(polys))
        palette = np.zeros(n, np.uint8)
        for i, j in zip(*linear_sum_assignment(-ious)):
            if ious[i, j] >= 0.1:
                vals[i] = ious[i, j]
                palette[j + 1] = i + 1
        views.append(paint(palette[owner[roi]]))
        results.append({"iou": vals.tolist(), "above50": int((vals >= 0.5).sum())})
    cv.imwrite(str(roots[1] / (name + ".png")), np.hstack(views))
    return results


def hidden_contact(gt, owner, masks, runs, scores, roots):
    """Pixels with two independent source layers at a known contact."""
    hair = [
        i
        for i, l in enumerate(gt)
        if re.search(
            r"发(?!饰)|呆毛|鬓角|马尾|刘海|Hair|芙莉莲头|^fa", l["name"], re.IGNORECASE
        )
    ]
    sword = [i for i, l in enumerate(gt) if l["name"] == "Sword"]
    hand = [i for i, l in enumerate(gt) if l["name"].startswith("Arm ")]
    out = {}
    for key, back, front in [("cross", hair, hair), ("grip", sword, hand)]:
        if not back:
            continue
        top = np.isin(owner, [i + 1 for i in front])
        total = 0
        hits = [0, 0]
        errors = [0, 0]
        for i in back:
            area = masks[i] & top & (owner != i + 1)
            total += int(area.sum())
            if not area.any():
                continue
            u, v = gt[i]["rect"][:2]
            ref = cv.imread(str(roots[0] / "reference" / f"part-{i}.png"), -1)
            for t, (layers, pred, pm) in enumerate(runs):
                idx = scores[t][i]["pred"]
                if not idx:
                    continue
                j = idx - 2
                y, x = np.where(area & pm[j] & (pred != j + 1))
                if not len(y):
                    continue
                hits[t] += len(y)
                left, up = layers[j]["rect"][:2]
                est = cv.imread(
                    str(roots[t] / "prediction/art" / layers[j]["file"]), -1
                )[y - up, x - left, :3]
                errors[t] += int(np.abs(ref[y - v, x - u, :3].astype("i") - est).sum())
        if total:
            out[key] = {"total": total, "hits": hits, "errors": errors}
    return out


def measure(roots):
    shape = cv.imread(str(roots[0] / "input.png")).shape[:2]
    gt, owner, masks = load(roots[0], True, shape)
    runs = [load(root, False, shape) for root in roots]
    scores = [json.loads((root / "score.json").read_text())["rows"] for root in roots]
    result = hidden_contact(gt, owner, masks, runs, scores, roots)
    if roots[0].name in hands:
        result["digits"] = fingers(roots, runs, *hands[roots[0].name], "digits")
    result["probes"] = [
        {
            "name": name,
            "title": title,
            "values": fingers(roots, runs, rect, polys, name),
        }
        for name, title, rect, polys in probes.get(roots[0].name, [])
    ]
    # Narrow visible hair regions, including tapered tips. Measure on the
    # reference only so splitting a prediction cannot change the denominator.
    r = max(2, round(min(shape) * 0.008))
    disk = cv.getStructuringElement(cv.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))
    thin = {"total": 0, "correct": [0, 0]}
    result["thin"] = thin
    # Fixed pairs from RGB and original hair alpha. Count splitting
    # different locks and retaining the same lock separately.
    hair_ids = [
        i + 1
        for i, l in enumerate(gt)
        if re.search(r"发(?!饰)|呆毛|鬓角|马尾|Hair|^fa", l["name"], re.IGNORECASE)
    ]
    points = np.argwhere(np.isin(owner, hair_ids))
    if len(points):
        rng = np.random.default_rng(812)
        a = points[rng.integers(0, len(points), 120000)]
        b = a + rng.integers(-30, 31, a.shape)
        keep = ((b >= 0) & (b < shape)).all(1) & (np.linalg.norm(a - b, axis=1) >= 6)
        a, b = tuple(a[keep].T), tuple(b[keep].T)
        rgb = cv.imread(str(roots[0] / "input.png"))
        similar = np.isin(owner[b], hair_ids) & (
            np.abs(rgb[a].astype(int) - rgb[b]).max(1) <= 18
        )
        result["affinity"] = {}
        for same in (True, False):
            test = similar & ((owner[a] == owner[b]) == same)
            correct = []
            for _, pred, _ in runs:
                ok = (pred[a] > 0) & (pred[b] > 0) & ((pred[a] == pred[b]) == same)
                correct.append(int(np.count_nonzero(ok & test)))
            result["affinity"]["same" if same else "different"] = {
                "total": int(test.sum()),
                "correct": correct,
            }
    deep = [0, 0]
    total = 0
    common = 0
    error = [0, 0]
    for i, layer in enumerate(gt):
        if not re.search(
            r"发型|呆毛|鬓角|鬓发|长发|头发|马尾|刘海|Hair|芙莉莲头|[左右顶后]发|边发|上发|^fa",
            layer["name"],
            re.IGNORECASE,
        ):
            continue
        visible = owner == i + 1
        if not visible.any():
            continue
        tips = visible & (cv.morphologyEx(np.uint8(visible), cv.MORPH_OPEN, disk) == 0)
        thin["total"] += int(tips.sum())
        for t, (_, prediction, _) in enumerate(runs):
            j = scores[t][i]["pred"]
            if j:
                thin["correct"][t] += int(
                    np.count_nonzero(tips & (prediction == j - 1))
                )
        dist = cv.distanceTransform(np.uint8(~visible), cv.DIST_L2, 5)
        hit = masks[i] & (dist >= 0.015 * min(shape))
        total += int(hit.sum())
        both = hit.copy()
        for t, (_, prediction, pm) in enumerate(runs):
            j = scores[t][i]["pred"]
            if not j:
                both[:] = False
                continue
            ok = hit & pm[j - 2] & (prediction != j - 1)
            deep[t] += int(ok.sum())
            both &= ok
        y, x = np.where(both)
        if len(y):
            common += len(y)
            u, v = layer["rect"][:2]
            target = cv.imread(str(roots[0] / "reference" / f"part-{i}.png"), -1)[
                y - v, x - u, :3
            ].astype("i")
            for t, (layers, _, _) in enumerate(runs):
                pred = layers[scores[t][i]["pred"] - 2]
                u, v = pred["rect"][:2]
                rgb = cv.imread(str(roots[t] / "prediction/art" / pred["file"]), -1)[
                    y - v, x - u, :3
                ]
                error[t] += int(np.abs(target - rgb).sum())
    # Precision uses predicted depth, so spurious layers also count.
    # Recall above uses the distance field of each true source layer.
    estimates = []
    maps = []
    base = (cv.imread(str(roots[0] / "input.png")) * 0.42).astype("uint8")
    for t, (_, prediction, pm) in enumerate(runs):
        parts = json.loads((roots[t] / "prediction/analysis.json").read_text())["parts"]
        matched = {r["pred"]: i for i, r in enumerate(scores[t]) if r["pred"]}
        valid = extra = 0
        canvas = base.copy()
        for j, part in enumerate(parts):
            if part["semantic"] not in ("hair", "strand", "lock", "wisp"):
                continue
            dist = cv.distanceTransform(np.uint8(prediction != j + 1), cv.DIST_L2, 5)
            proposed = pm[j] & (dist >= 0.015 * min(shape))
            i = matched.get(j + 2)
            ok = (
                proposed & masks[i] & (owner != i + 1)
                if i is not None
                else np.zeros_like(proposed)
            )
            canvas[proposed] = [85, 82, 240]
            canvas[ok] = [166, 218, 54]
            correct = int(ok.sum())
            valid += correct
            extra += int(proposed.sum()) - correct
        estimates.append({"correct": valid, "extra": extra})
        maps.append(
            cv.resize(canvas, None, fx=0.46, fy=0.46, interpolation=cv.INTER_AREA)
        )
    cv.imwrite(str(roots[1] / "deep-audit.png"), np.hstack(maps))
    result["depthEstimates"] = estimates
    result.update(deep=deep, total=total, common=common, errors=error)
    return result


before, after = map(Path, sys.argv[1:])
print(
    json.dumps(
        {
            d.parent.name: measure([before / d.parent.name, d.parent])
            for d in sorted(after.glob("*/score.json"))
        }
    )
)
