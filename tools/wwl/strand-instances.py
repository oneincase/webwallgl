"""Decode neural pixel affinities into instances inside existing layer masks."""

import cv2 as cv
import numpy as np
from skimage.segmentation import watershed


class Instances:
    def __init__(self, folder, img, maps):
        raw = np.load(folder / "net.npy", allow_pickle=False)
        if raw.ndim != 3 or raw.shape[2] != 9 or not np.isfinite(raw).all():
            raise ValueError("Invalid strand output")
        h, w = img.shape[:2]
        self.unit = max(4, round(max(h, w) / 128))
        self.img = img
        self.split_keys = set()
        self.stats = {"splits": 0, "extended": 0, "rejected": 0}
        self.p = cv.resize(raw, (w, h))
        self.support = np.zeros((h, w), bool)
        for key in ("front hair", "back hair"):
            if key in maps:
                rgba = maps[key][0]
                self.support |= (rgba[:, :, 3] > 150) & (
                    cv.absdiff(rgba[:, :, :3], img).mean(2) < 42
                )
        hair, occ, u, v, root, tip, edge, dy, dx = raw.transpose(2, 0, 1)
        hsv = np.zeros((*u.shape, 3), np.uint8)
        hsv[:, :, 0] = np.mod(np.arctan2(v, u) * 90 / np.pi, 180).astype("uint8")
        hsv[:, :, 1] = 225
        hsv[:, :, 2] = np.clip(np.hypot(u, v) * hair * 255, 0, 255)
        for name, value in [
            ("strand_orientation", cv.cvtColor(hsv, cv.COLOR_HSV2BGR)),
            ("strand_endpoints", np.stack([tip, root, tip], 2) * 255),
            ("strand_edges", edge * 255),
            ("strand_occlusion", occ * 255),
            ("strand_mask", hair * 255),
            ("strand_affinity", np.stack([dy, dx, dy], 2) * 255),
        ]:
            if not cv.imwrite(
                str(folder / "source" / (name + ".png")), np.uint8(value)
            ):
                raise OSError(name)

    def candidates(self, m, sl, kind):
        p = self.p[sl]
        hair, _occ, u, v, root, tip, edge, dy, dx = p.transpose(2, 0, 1)
        r = self.unit
        # Bring forward affinities back to the center of the sampled pair.
        dy = np.roll(dy, r // 2, 0)
        dx = np.roll(dx, r // 2, 1)
        dy[: r // 2] = 0
        dx[:, : r // 2] = 0
        # Disagreement across (rather than along) a tangent suggests a seam.
        affinity = dy * (1 + u) * 0.5 + dx * (1 - u) * 0.5
        cost = cv.GaussianBlur(
            edge * 0.62 + affinity * 0.38, (0, 0), max(0.8, r * 0.08)
        )
        support = self.support[sl]
        valid = m & ((hair > 0.5) | ((hair > 0.25) & support))
        if kind in ("face", "base"):
            valid &= support
        if valid.sum() < 0.13 * m.sum():
            return []
        interior = valid & (cost < 0.36)
        dist = cv.distanceTransform(np.pad(np.uint8(interior), 1), 2, 5)[1:-1, 1:-1]
        _, cc, stats, _ = cv.connectedComponentsWithStats(np.uint8(dist > 0.36 * r))
        seeds = [
            j
            for j in np.argsort(-stats[:, 4])
            if j and stats[j, 4] > max(28, valid.sum() * 0.009)
        ][:10]
        if len(seeds) < 2:
            return []
        marker = np.where(np.isin(cc, seeds), cc, 0)
        inst = watershed(cost, marker, mask=valid)
        parts = []
        for j in seeds:
            a = inst == j
            size = a.sum()
            if not max(200, valid.sum() * 0.035) < size < 0.44 * m.sum():
                continue
            _x, _y, w, h = cv.boundingRect(np.uint8(a))
            if max(w, h) < 6 * r or size > max(w, h) ** 2 * 0.62:
                continue
            border = (
                (cv.dilate(np.uint8(a), np.ones((5, 5), np.uint8)) > 0) & ~a & valid
            )
            if border.sum() < 2 * r:
                continue
            separation = cost[border].mean()
            if separation < 0.35:
                continue
            # Direction coherence and visible terminal evidence rank seeds.
            alignment = np.hypot(u[a], v[a]).mean()
            ends = max(tip[a].max(), root[a].max())
            confidence = (
                0.4 * separation + 0.25 * hair[a].mean() + 0.2 * alignment + 0.15 * ends
            )
            if confidence > 0.45:
                parts.append((float(confidence), a))
        return sorted(parts, key=lambda row: -row[0])

    def segment(self, labels, kinds, scores, parents, overlay):
        candidates = []
        for key, kind in list(kinds.items()):
            if (
                kind not in ("lock", "hair", "face")
                or key in parents
                or key in parents.values()
            ):
                continue
            x, y, w, h = cv.boundingRect(np.uint8(labels == key))
            if min(w, h) < 5 * self.unit or w * h < 12000:
                continue
            sl = np.s_[y : y + h, x : x + w]
            m = labels[sl] == key
            if m.sum() < 10000 or h > 2 * w:
                continue
            # Only admit one new child per unsplit trunk. Prefer strong
            # semantic agreement and long, well delineated candidates.
            proposals = []
            for conf, part in self.candidates(m, sl, kind):
                _, _, pw, ph = cv.boundingRect(np.uint8(part))
                evidence = self.support[sl][part].mean()
                if ph < 1.15 * pw or ph < 0.32 * h or conf < 0.50:
                    continue
                if kind == "hair" and h > 1.4 * w and ph > 0.6 * h:
                    continue
                if evidence < 0.35:
                    continue
                rank = conf + 0.18 * evidence + 0.12 * ph / h
                proposals.append((rank, conf, part))
            if proposals:
                _, conf, part = max(proposals, key=lambda a: a[0])
                candidates.append((conf, key, part, sl, int(m.sum())))
        for conf, key, part, sl, area in sorted(candidates, key=lambda row: -row[0]):
            if len(scores) >= 32:
                break
            ids = labels[sl]
            if np.count_nonzero(ids == key) - part.sum() < area * 0.46:
                continue
            scores.append(conf)
            k = len(scores)
            ids[part] = k
            kinds[k] = "lock"
            parents[k] = key
            self.split_keys.update((key, k))
            self.stats["splits"] += 1
            cv.drawContours(
                overlay[sl],
                cv.findContours(
                    np.uint8(part), cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE
                )[0],
                -1,
                (60, 245, 90),
                2,
            )

    def occlusion(self, sl, visible, front, hidden, distance, radius, kind, key=None):
        if key is not None and key in self.split_keys:
            # Neither side of a new cut has established depth ordering.
            reject = hidden & (distance > max(3, 0.4 * radius))
            hidden[reject] = False
            self.stats["rejected"] += int(reject.sum())
            return
        if not front.any() or kind == "wisp":
            return
        p = self.p[sl]
        occ = p[:, :, 1]
        # A prediction of underlying hair alone cannot identify its owner.
        # Require connected support from that layer's existing underpainting.
        rejected = hidden & front & (distance > radius * 1.25) & (occ < 0.10)
        hidden[rejected] = False
        contact = cv.dilate(np.uint8(hidden), np.ones((7, 7), np.uint8)) > 0
        add = (
            contact
            & ~hidden
            & front
            & (occ > 0.85)
            & (p[:, :, 0] > 0.6)
            & (distance < radius * 0.75)
        )
        hidden |= add
        self.stats["rejected"] += int(rejected.sum())
        self.stats["extended"] += int(add.sum())
