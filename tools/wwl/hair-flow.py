"""Instance continuity from a local structure tensor and skeleton graph."""

import json
from pathlib import Path

import cv2 as cv
import numpy as np
from scipy.special import expit
from skimage.morphology import skeletonize


def field(img):
    gray = cv.cvtColor(img, cv.COLOR_BGR2GRAY).astype("f")
    x = cv.Sobel(gray, cv.CV_32F, 1, 0, scale=0.125)
    y = cv.Sobel(gray, cv.CV_32F, 0, 1, scale=0.125)
    # A doubled angle represents an unoriented tangent without a sign seam.
    a, b, p = cv.GaussianBlur(
        cv.merge((y * y - x * x, -2 * x * y, x * x + y * y)), (0, 0), 3
    ).transpose(2, 0, 1)
    return np.stack((a / (p + 4), b / (p + 4)), 2)


def features(img, flow, a, b):
    # Endpoints in (y,x). No layer IDs or absolute image positions.
    dy, dx = (b - a).astype("f").T
    norm = np.maximum(1, dx * dx + dy * dy)
    axis = np.stack(((dx * dx - dy * dy) / norm, 2 * dx * dy / norm), 1)
    u, v = flow[tuple(a.T)], flow[tuple(b.T)]
    c = img[tuple(a.T)].astype("f")
    d = img[tuple(b.T)].astype("f")
    delta = c - d
    line = np.stack(
        [img[tuple(((a * (8 - t) + b * t) // 8).T)] for t in range(1, 8)]
    ).astype("f")
    gray = line.mean(2)
    dip = np.minimum(c.mean(1), d.mean(1)) - gray.min(0)
    agree = (u * v).sum(1)
    ua, va = (axis * u).sum(1), (axis * v).sum(1)
    return np.column_stack(
        [
            np.abs(delta).mean(1),
            np.ptp(delta, axis=1),
            agree,
            np.minimum(ua, va),
            np.maximum(ua, va),
            dip,
            np.ptp(gray, axis=0),
            np.abs(np.diff(line, axis=0)).mean(2).max(0),
            np.minimum(ua, va) * agree,
            np.log1p(np.maximum(0, dip)),
        ]
    ).astype("f")


def predict(model, x):
    return expit(
        ((x - np.asarray(model["mu"])) / model["sigma"]) @ model["weights"]
        + model["intercept"]
    )


def paths(mask):
    """Trace each terminal arc up to a fork; ignore closed loops."""
    sk = skeletonize(np.ascontiguousarray(mask))
    degree = (
        cv.filter2D(
            sk.astype("uint8"),
            -1,
            np.ones((3, 3), np.float32),
            borderType=cv.BORDER_CONSTANT,
        )
        - sk
    )
    graph = set(map(tuple, np.argwhere(sk).tolist()))
    arcs = []
    for y, x in np.argwhere(sk & (degree == 1)).tolist():
        line = [(y, x)]
        while len(line) < 768:
            y, x = line[-1]
            nxt = [
                (i, j)
                for i in range(y - 1, y + 2)
                for j in range(x - 1, x + 2)
                if (i, j) in graph
                and (i, j) not in line[-2:]
                and (i == y or j == x or ((i, x) not in graph and (y, j) not in graph))
            ]
            if len(nxt) != 1:
                break
            line.append(nxt[0])
        if len(line) >= 8:
            arcs.append(np.array(line))
    return arcs


class HairFlow:
    def __init__(self, img):
        self.model = json.loads(
            Path(__file__).with_name("hair-affinity.json").read_text()
        )
        self.net = None
        self.img = img
        self.flow = field(img)
        self.unit = max(4, round(min(img.shape[:2]) * 0.01))
        self.stats = {
            "trainingPairs": self.model["pairs"],
            "arcs": 0,
            "splits": 0,
            "curves": 0,
            "extended": 0,
        }
        self.overlay = (img * 0.58).astype("uint8")
        self.regions = np.zeros(img.shape[:2], bool)
        self.trunks = set()

    def arcs(self, m):
        # A coarser skeleton suppresses isolated antialiasing spurs.
        h, w = m.shape
        scale = max(1, self.unit // 4)
        small = (
            cv.resize(
                m.astype("f"),
                (max(1, w // scale), max(1, h // scale)),
                interpolation=cv.INTER_AREA,
            )
            > 0.45
        )
        lines = paths(small)
        self.stats["arcs"] += len(lines)
        return [
            np.minimum(
                (a + 0.5) * [h / small.shape[0], w / small.shape[1]], [h - 1, w - 1]
            ).astype(int)
            for a in lines
        ]

    def split(self, labels, kinds, scores, parents):
        for key, kind in list(kinds.items()):
            if kind not in ("hair", "lock", "strand", "wisp"):
                continue
            x, y, w, h = cv.boundingRect(np.uint8(labels == key))
            if min(w, h) < 16:
                continue
            sl = np.s_[y : y + h, x : x + w]
            m = labels[sl] == key
            self.regions[sl] |= m
            arcs = self.arcs(m)
            for line in arcs:
                cv.polylines(
                    self.overlay,
                    [(line[:, ::-1] + [x, y]).astype("i")],
                    False,
                    (104, 239, 240),
                    2,
                )
            if (
                kind not in ("hair", "lock")
                or key in parents
                or m.sum() < 5000
                or len(scores) >= 32
            ):
                continue
            if kind == "hair" and (h > 1.9 * w or np.median(self.img[sl][m]) > 205):
                continue
            candidates = sorted(self.partitions(m, sl), key=lambda p: -p.sum())
            if len(candidates) > 3:
                continue
            for part in candidates[1:]:
                if len(scores) >= 32:
                    break
                area = part.sum()
                if not 0.115 * m.sum() < area < 0.5 * m.sum():
                    continue
                _, _, pw, ph = cv.boundingRect(np.uint8(part))
                if ph < 0.32 * h or ph < 0.9 * pw:
                    continue
                if area < 0.35 * m.sum() and ph < 1.45 * pw:
                    continue
                # A compact uniform cell is more likely shading. Require a
                # supported medial curve inside a substantial side branch.
                strokes = self.arcs(part)
                if not strokes:
                    continue
                line = max(strokes, key=len)
                if len(line) < 10:
                    continue
                a = line[:-3]
                b = line[3:]
                conf = predict(self.model, features(self.img[sl], self.flow[sl], a, b))
                if conf.mean() < 0.53:
                    continue
                if (labels[sl] == key).sum() - area < 0.32 * m.sum():
                    continue
                scores.append(float(conf.mean()))
                k = len(scores)
                kinds[k] = "lock"
                parents[k] = key
                labels[sl][part] = k
                cv.drawContours(
                    self.overlay[sl],
                    cv.findContours(
                        np.uint8(part), cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE
                    )[0],
                    -1,
                    (231, 143, 88),
                    2,
                )
                self.trunks.add(key)
                self.stats["splits"] += 1

        if self.net:
            self.net.segment(labels, kinds, scores, parents, self.overlay)

    def export(self, folder):
        u, v = self.flow.transpose(2, 0, 1)
        hsv = np.zeros_like(self.overlay)
        hsv[:, :, 0] = np.mod(np.arctan2(v, u) * 90 / np.pi, 180).astype("uint8")
        hsv[:, :, 1] = 230
        hsv[:, :, 2] = np.clip(np.hypot(u, v) * 255, 0, 255).astype("uint8")
        hsv[~self.regions] = 0
        for name, img in [
            ("flow", self.overlay),
            ("orientation", cv.cvtColor(hsv, cv.COLOR_HSV2BGR)),
        ]:
            if not cv.imwrite(str(folder / (name + ".png")), img):
                raise OSError(name)

    def tone(self, key, visible, front, colors, hidden, estimate):
        if key not in self.trunks:
            return
        # A split exposes the shaded root behind a lock. Keep dark outline
        # pixels from flooding its interior by sampling the local midtones.
        band = hidden & front
        if not band.any():
            return
        near = cv.dilate(
            np.uint8(band),
            cv.getStructuringElement(cv.MORPH_ELLIPSE, (self.unit * 4 + 1,) * 2),
        )
        samples = colors[(visible > 0) & (near > 0)]
        if len(samples) < 64:
            return
        mid = np.percentile(samples, 65, axis=0)
        dark = band & (estimate.mean(2) < mid.mean() - 20)
        estimate[dark] = np.rint(0.6 * estimate[dark] + 0.4 * mid)

    def bridge(self, sl, visible, front, hidden):
        # Pair facing terminal arcs across intervening hair only. Interpolate
        # with cubic Hermite tangents instead of connecting closest pixels.
        if not front.any():
            return
        _, cc = cv.connectedComponents(visible)
        if cc.max() < 2:
            return
        tips = []
        x, y, w, h = cv.boundingRect(visible)
        arcs = self.arcs(visible)
        if w * h < 300000:
            arcs.extend([a + [y, x] for a in self.arcs(visible[y : y + h, x : x + w])])
            arcs.extend(paths(visible))
        for line in sorted(arcs, key=len, reverse=True)[:48]:
            a = line[0]
            v = a - line[min(len(line) - 1, 5)]
            if np.linalg.norm(v) < 4 or not cc[tuple(a)]:
                continue
            if any(np.linalg.norm(a - t[0]) < 4 for t in tips):
                continue
            tips.append((a, v / np.linalg.norm(v), cc[tuple(a)]))
        options = []
        for i, (a, u, ca) in enumerate(tips):
            for j, (b, v, cb) in enumerate(tips[:i]):
                d = np.linalg.norm(b - a)
                if ca == cb or d < 5 or d > 12 * self.unit:
                    continue
                axis = (b - a) / d
                facing = min(u @ axis, -v @ axis)
                if facing < 0.48:
                    continue
                confidence = predict(
                    self.model, features(self.img[sl], self.flow[sl], a[None], b[None])
                )[0]
                if confidence < 0.24:
                    continue
                t = np.linspace(0, 1, int(d * 2) + 1)[:, None]
                points = np.rint(
                    a
                    + (b - a) * t * t * (3 - 2 * t)
                    + d * t * (1 - t) * ((1 - t) * u - t * v)
                ).astype(int)
                if np.any(points < 0) or np.any(points >= visible.shape):
                    continue
                pos = tuple(points.T)
                if (
                    not np.all((visible[pos] > 0) | front[pos])
                    or np.mean(front[pos]) < 0.3
                ):
                    continue
                options.append(
                    (facing + confidence - d / (24 * self.unit), i, j, points)
                )
        used = set()
        for _, i, j, line in sorted(options, key=lambda o: -o[0]):
            if i in used or j in used:
                continue
            used.update([i, j])
            stroke = np.zeros_like(visible)
            cv.polylines(
                stroke,
                [line[:, ::-1].astype("i")],
                False,
                1,
                max(2, round(self.unit * 0.55)),
            )
            take = front & (stroke > 0)
            self.stats["curves"] += 1
            self.stats["extended"] += int((take & ~hidden).sum())
            hidden |= take
            cv.polylines(
                self.overlay[sl], [line[:, ::-1].astype("i")], False, (93, 100, 255), 3
            )

    def partitions(self, m, sl):
        from skimage.segmentation import watershed

        im = self.img[sl]
        fld = self.flow[sl]
        # Estimate the likelihood of crossing a strand boundary on the
        # normal to the local tangent, including same-color ink boundaries.
        y, x = np.where(m)
        f = fld[y, x]
        theta = 0.5 * np.arctan2(f[:, 1], f[:, 0])
        normal = np.column_stack((np.cos(theta), -np.sin(theta)))
        center = np.column_stack([y, x])
        edge = np.zeros(m.shape, "f")
        for scale in (0.55, 1.05):
            offset = np.rint(normal * self.unit * scale).astype(int)
            a, b = [
                np.clip(center + sign * offset, 0, np.array(m.shape) - 1)
                for sign in (-1, 1)
            ]
            valid = m[tuple(a.T)] & m[tuple(b.T)]
            # Bound peak memory for large artwork.
            selected = np.flatnonzero(valid)
            if not selected.size:
                continue
            strength = np.concatenate(
                [
                    1 - predict(self.model, features(im, fld, a[idx], b[idx]))
                    for idx in np.array_split(selected, 1 + len(selected) // 65536)
                ]
            )
            points = tuple(center[valid].T)
            edge[points] = np.maximum(edge[points], strength)
        free = m & (edge < 0.64)
        dist = cv.distanceTransform(np.pad(np.uint8(free), 1), 2, 5)[1:-1, 1:-1]
        _, cc, stats, _ = cv.connectedComponentsWithStats(
            np.uint8(dist > 0.45 * self.unit)
        )
        ids = [
            i for i in np.argsort(-stats[:, 4]) if i and stats[i, 4] > m.sum() * 0.014
        ][:6]
        if len(ids) < 2:
            return []
        markers = np.where(np.isin(cc, ids), cc, 0)
        seg = watershed(cv.GaussianBlur(edge, (0, 0), 1.3), markers, mask=m)
        return [seg == i for i in ids]
