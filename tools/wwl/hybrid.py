"""Conservative local fusion of fine masks and coarse generative candidates."""

import runpy
from pathlib import Path

import cv2 as cv
import numpy as np

HAIR = ("hair", "strand", "lock", "wisp")
TAGS = {
    **{kind: ("front hair", "back hair") for kind in HAIR},
    "face": ("face",),
    "garment": ("topwear", "bottomwear", "neckwear"),
    "skirt": ("bottomwear",),
    "sleeve": ("topwear",),
    "hand": ("handwear",),
}


class Fusion:
    def __init__(self, folder, shape):
        unpad = runpy.run_path(str(Path(__file__).with_name("see-through-parts.py")))[
            "unpad"
        ]
        self.maps = {}
        self.stats = {
            "digitPixels": 0,
            "hairPixels": 0,
            "rejected": 0,
            "extended": 0,
            "generated": 0,
        }
        for tag in sorted(set(sum(TAGS.values(), ()))):
            raw = folder / "source"
            rgba = cv.imread(str(raw / (tag + ".png")), -1)
            depth = cv.imread(str(raw / (tag + "_depth.png")), 0)
            if (
                rgba is None
                or depth is None
                or rgba.shape != (*depth.shape, 4)
                or depth.shape[0] != depth.shape[1]
            ):
                raise ValueError("Invalid semantic cache: " + tag)
            if np.count_nonzero(rgba[:, :, 3] >= 160) >= 8:
                self.maps[tag] = unpad(rgba, shape), unpad(depth, shape)

    def split_locks(self, labels, kinds, scores, parents):
        # A single coarse front-hair prediction can span many independent
        # locks. Keep separate islands and split a narrow neck only when
        # both sides have substantial, well-supported interior seeds.
        self.stats["splitLocks"] = 0
        if "front hair" not in self.maps:
            return
        rgba, _ = self.maps["front hair"]
        for key, kind in list(kinds.items()):
            if kind != "lock" or len(scores) >= 32:
                continue
            x, y, w, h = cv.boundingRect(np.uint8(labels == key))
            if min(w, h) < 24:
                continue
            local = np.s_[y : y + h, x : x + w]
            ids = labels[local]
            m = ids == key
            support = rgba[local][:, :, 3] > 180
            if support[m].mean() < 0.72:
                continue
            _, cc, stats, _ = cv.connectedComponentsWithStats(np.uint8(m))
            main = 1 + np.argmax(stats[1:, 4])
            root = cc == main
            area = int(root.sum())
            if area < 0.5 * m.sum():
                continue
            children = []
            for j in np.argsort(-stats[:, 4]):
                if j == 0 or j == main:
                    continue
                if not 0.045 * area < stats[j, 4] < 0.45 * area:
                    continue
                island = cc == j
                if support[island].mean() > 0.65:
                    children.append(island)
            width = cv.distanceTransform(np.pad(np.uint8(root), 1), cv.DIST_L2, 5)[
                1:-1, 1:-1
            ]
            limit = min(width.max() * 0.55, min(labels.shape) * 0.018)
            for r in range(max(3, round(width.max() * 0.13)), int(limit) + 1):
                _, seeds, boxes, _ = cv.connectedComponentsWithStats(
                    np.uint8(width > r)
                )
                biggest = 1 + np.argmax(boxes[1:, 4])
                if boxes[biggest, 4] < 0.28 * area:
                    break
                for j in np.argsort(-boxes[:, 4]):
                    if j == 0 or j == biggest:
                        continue
                    _, _, sw, sh, size = boxes[j]
                    if (
                        size < 0.035 * area
                        or max(sw, sh) < 10 * r
                        or support[seeds == j].mean() < 0.65
                    ):
                        continue
                    # Grow only within the original component. Keep the
                    # other seed fixed so adjacent roots cannot be stolen.
                    tip = cv.distanceTransform(np.uint8(seeds != j), cv.DIST_L2, 5)
                    stem = cv.distanceTransform(
                        np.uint8(seeds != biggest), cv.DIST_L2, 5
                    )
                    branch = root & (tip < stem)
                    _, pieces = cv.connectedComponents(np.uint8(branch))
                    branch = pieces == pieces[seeds == j][0]
                    if 0.07 * area < branch.sum() < 0.4 * area:
                        children.append(branch)
                        break
                else:
                    continue
                break
            for child in children:
                if len(scores) >= 32:
                    break
                scores.append(scores[key - 1])
                k = len(scores)
                kinds[k] = "lock"
                parents[k] = key
                ids[child] = k
                self.stats["splitLocks"] += 1

    def contact(self, img, labels, kinds, scores, parents, bones, hands, shafts):
        # A wrist-side strip crossing a grip may be independent of every
        # estimated digit. Keep its identity unspecified for manual review.
        for h, hand in enumerate(hands):
            obj = hand.get("objectKey")
            if obj not in shafts or hand.get("digitMethod") != "grip":
                continue
            keys = [k for k, (i, d) in bones.items() if i == h and d]
            if len(keys) < 3:
                continue
            p = parents[keys[0]]
            if kinds.get(p) != "hand":
                continue
            pts = np.array(hand["points"])
            r = max(3, np.linalg.norm(pts[5] - pts[17]) * 0.17)
            center, axis, normal, half, _end, _scale = shafts[obj]
            x, y, w, b = cv.boundingRect(pts.astype("f"))
            pad = round(2 * r)
            x, y = max(0, x - pad), max(0, y - pad)
            sl = np.s_[y : y + b + 2 * pad, x : x + w + 2 * pad]
            region = labels[sl]
            if region.size > 400000:
                continue
            # Classify at 3x, require majority coverage at native resolution.
            high = cv.resize(img[sl], None, fx=3, fy=3, interpolation=cv.INTER_CUBIC)
            blue, green, red = high.astype("f").transpose(2, 0, 1)
            nail = (
                (red > green + 12)
                & (blue > green + 9)
                & (green > 68)
                & (red >= blue - 20)
                & (red - green < 85)
            )
            detail = (
                cv.resize(
                    nail.astype("f"), region.shape[::-1], interpolation=cv.INTER_AREA
                )
                > 0.6
            )
            yy, xx = np.indices(region.shape, dtype="f")
            xx += x
            yy += y
            added = 0
            nearest = np.argmin(
                [np.hypot(xx - tx, yy - ty) for tx, ty in pts[8::4]], axis=0
            )
            for k in keys:
                d = bones[k][1]
                tip = pts[d * 4 + 4]
                a = region == k
                distance = cv.distanceTransform(np.uint8(~a), cv.DIST_L2, 5)
                ok = (
                    detail
                    & (nearest == d - 1)
                    & (np.hypot(xx - tip[0], yy - tip[1]) < 1.15 * r)
                    & (distance < 1.1 * r)
                )
                ok &= np.isin(
                    region, [p] + [j for j, t in kinds.items() if t == "base"]
                )
                _, cc = cv.connectedComponents(np.uint8(ok | a))
                take = ok & np.isin(cc, np.unique(cc[a]))
                if (
                    take.sum()
                    and take.sum() < a.sum() * 0.35
                    and all(
                        np.count_nonzero(take & (region == j))
                        < np.count_nonzero(labels == j)
                        for j in np.unique(region[take])
                    )
                ):
                    region[take] = k
                    added += int(take.sum())
            hand["tipPixels"] = added
            hand["cropScale"] = 3
            self.stats["digitPixels"] += added
            if len(scores) >= 32:
                continue
            # Require an elongated, skin-colored island on the palm side
            # of the shaft, with visible support on both transverse sides.
            cross = (xx - center[0]) * normal[0] + (yy - center[1]) * normal[1]
            along = (xx - pts[0, 0]) * axis[0] + (yy - pts[0, 1]) * axis[1]
            if abs((pts[0] - center) @ normal) > 2.5 * half:
                continue
            skin = (green > 90) & (red > green + 5) & (red >= blue - 10)
            skin = (
                cv.resize(
                    skin.astype("f"), region.shape[::-1], interpolation=cv.INTER_AREA
                )
                > 0.55
            )
            side = np.sign((pts[5] - center) @ normal)
            strip = (
                (region == p)
                & skin
                & (abs(along) < 2.4 * r)
                & (cross * side > (pts[0] - center) @ normal * side - 1.4 * r)
            )
            n, cc, stats, _ = cv.connectedComponentsWithStats(np.uint8(strip))
            if n < 2:
                continue
            m = cc == (1 + np.argmax(stats[1:, 4]))
            span = np.ptp(cross[m])
            if (
                span < 3 * half
                or span < 4 * r
                or m.sum() / span > 2.5 * r
                or m.sum() > 0.8 * (labels == p).sum()
            ):
                continue
            if min(cross[m]) > -half or max(cross[m]) < half:
                continue
            scores.append(hand["score"])
            k = len(scores)
            kinds[k] = "finger"
            parents[k] = p
            region[m] = k
            hand["contactStrip"] = int(m.sum())
            hand["stripKey"] = k
            self.stats["digitPixels"] += int(m.sum())

    def crossing(self, visible, front, colors, radius, hidden, support):
        # Trace runs between opposing endpoints along four orientations.
        # Require same-layer pigment and a continuous foreground occluder.
        if not front.any():
            return None
        extra = np.zeros_like(hidden)
        pigment = np.zeros_like(colors)
        for rotate in range(2):
            v = visible.T if rotate else visible
            f = front.T if rotate else front
            c = colors.swapaxes(0, 1) if rotate else colors
            out = extra.T if rotate else extra
            tint = pigment.swapaxes(0, 1) if rotate else pigment
            for slope in (-1, 0, 1) if not rotate else (0,):
                y, x = np.where((v[:, :-1] > 0) & (np.roll(f[:, 1:], -slope, axis=0)))
                # Require an interior run, not tangential contact.
                inside = (x >= 3) & (y >= 3) & (y < len(v) - 3)
                y, x = y[inside], x[inside]
                valid = v[y - 3 * slope, x - 3] > 0
                y, x = y[valid], x[valid]
                for t in range(1, 6 * radius + 1):
                    if not len(x):
                        break
                    i, j = y + slope * t, x + t
                    valid = (i >= 3) & (i < len(v) - 3) & (j < v.shape[1] - 3)
                    i, j, x, y = i[valid], j[valid], x[valid], y[valid]
                    if t >= 5:
                        hit = (v[i, j] > 0) & (v[i + 3 * slope, j + 3] > 0)
                        idx = np.flatnonzero(hit)
                        if len(idx):
                            start = c[y[idx] - 3 * slope, x[idx] - 3].astype("f")
                            finish = c[i[idx] + 3 * slope, j[idx] + 3].astype("f")
                            good = np.max(np.abs(finish - start), axis=1) <= 30
                            idx = idx[good]
                            pos = np.arange(1, t)
                            rows = y[idx, None] + pos * slope
                            cols = x[idx, None] + pos
                            out[rows, cols] = True
                            tint[rows, cols] = start[good, None] + (
                                finish[good, None] - start[good, None]
                            ) * (pos[:, None] / t)
                    keep = f[i, j]
                    y, x = y[keep], x[keep]
        extra &= (
            cv.filter2D(np.uint8(extra), -1, np.ones((3, 3), np.uint8)) >= 6
        ) & front
        # Geometry can explain a preexisting gap without granting
        # permission to paint a new one outside semantic depth support.
        extra &= hidden | support
        count = int((extra & ~hidden).sum())
        hidden |= extra
        self.stats["bridged"] = self.stats.get("bridged", 0) + count
        return extra, pigment, count

    def refine(self, img, labels, kinds, parents, bones, hands):
        # Two different hair groups must agree with opposite sides of an
        # existing boundary. Never pool siblings merely because tags agree.
        if all(t in self.maps for t in TAGS["hair"]):
            fields = []
            for tag in TAGS["hair"]:
                rgba, _ = self.maps[tag]
                fields.append(
                    (rgba[:, :, 3] > 200)
                    & (cv.absdiff(img, rgba[:, :, :3]).mean(2) < 20)
                )
            original = labels.copy()
            groups = {}
            for k, kind in kinds.items():
                if kind not in HAIR:
                    continue
                m = original == k
                if m.sum() < 60:
                    continue
                a, b = [f[m].mean() for f in fields]
                if abs(a - b) > 0.35:
                    groups[k] = int(b > a)
            for k, t in groups.items():
                other = [j for j, s in groups.items() if s != t]
                if not other:
                    continue
                m = original == k
                rim = cv.dilate(np.uint8(m), np.ones((5, 5), np.uint8)) > 0
                take = (
                    rim
                    & fields[t]
                    & ~fields[1 - t]
                    & np.isin(original, other)
                    & (labels == original)
                )
                for j in np.unique(original[take]):
                    candidate = take & (original == j)
                    if candidate.sum() < 0.08 * min(m.sum(), (labels == j).sum()):
                        labels[candidate] = k
                        self.stats["hairPixels"] += int(candidate.sum())
        for h, hand in enumerate(hands):
            if hand.get("mode") != "joints" or hand.get("digitMethod") in (
                "palette",
                "grip",
            ):
                continue
            pts = np.asarray(hand["points"], "f")
            r = max(3, np.linalg.norm(pts[5] - pts[17]) * 0.17)
            x, y, w, b = cv.boundingRect(pts)
            pad = round(r * 2)
            x, y = max(0, x - pad), max(0, y - pad)
            sl = np.s_[y : y + b + pad * 2, x : x + w + pad * 2]
            region = labels[sl]
            old = region.copy()
            keys = [k for k, (i, d) in bones.items() if i == h]
            if not keys:
                continue
            # A coarse palm or prop prediction cannot overwrite joint IDs.
            # Reattach colored nails and clipped skin only along their own
            # phalanx, using the nearest sibling as an exclusion boundary.
            pixels = img[sl].astype("f")
            dist = np.stack(
                [cv.distanceTransform(np.uint8(old != k), cv.DIST_L2, 5) for k in keys]
            )
            nearest = dist.argmin(0)
            for i, k in enumerate(keys):
                p = parents[k]
                if kinds.get(p) != "hand":
                    continue
                m = old == k
                if m.sum() < 25:
                    continue
                d = bones[k][1]
                chain = np.array(hand["visibleChains"][str(d)]) - [x, y]
                path = np.ones_like(old, np.uint8)
                cv.polylines(path, [np.rint(chain).astype("i")], False, 0, 1)
                field = cv.distanceTransform(path, cv.DIST_L2, 5)
                delta = np.abs(pixels - np.median(pixels[m], axis=0)).max(2)
                yy, xx = np.ogrid[: old.shape[0], : old.shape[1]]
                tip = (xx - chain[-1, 0]) ** 2 + (yy - chain[-1, 1]) ** 2 < (
                    1.23 * r
                ) ** 2
                blue, green, red = pixels.transpose(2, 0, 1)
                nail = (
                    tip
                    & (red > green + 8)
                    & (blue > green + 4)
                    & (green > 55)
                    & (red >= blue - 10)
                )
                # Lost proximal segments are common when knuckles are bent.
                # Require a visible middle joint and a clipped root.
                root = np.hypot(xx - chain[0, 0], yy - chain[0, 1])
                middle = np.hypot(xx - chain[1, 0], yy - chain[1, 1])
                clipped = d != 0 and root[m].min() > 1.55 * r and middle[m].min() < r
                grow = clipped & (delta < 42) & (dist[i] < 2 * r) & (field < 1.18 * r)
                valid = (
                    (old == p)
                    & (field < 1.25 * r)
                    & (
                        (grow & (dist[i] < dist.min(0) + r))
                        | ((nearest == i) & nail & (dist[i] < r))
                    )
                    & (region == p)
                )
                if valid.sum() > 0.95 * m.sum():
                    continue
                _, cc = cv.connectedComponents(np.uint8(valid | m))
                take = valid & np.isin(cc, np.unique(cc[m]))
                if take.sum() < np.count_nonzero(region == p):
                    region[take] = k
                    self.stats["digitPixels"] += int(take.sum())

    def select(self, kind, local, visible, colors, distance, radius, hidden, remaining):
        if not hidden.any():
            return None
        best = None
        for tag in TAGS.get(kind, ()):
            if tag not in self.maps:
                continue
            rgba, z = (v[local] for v in self.maps[tag])
            support = rgba[:, :, 3] >= 160
            anchor = (visible > 0) & support
            if anchor.sum() < max(20, 0.48 * visible.sum()):
                continue
            diff = colors[anchor].astype("f") - rgba[anchor, :3]
            error = float(np.median(np.abs(diff).mean(1)))
            quality = float(anchor.sum() / visible.sum()) * max(0, 1 - error / 65)
            if quality < 0.33 or (best and quality <= best[0]):
                continue
            bias = np.clip(np.median(diff, axis=0), -16, 16)
            depth = float(np.median(z[anchor]))
            best = quality, tag, rgba, z, bias, depth
        if not best:
            return None
        quality, tag, rgba, z, bias, depth = best
        trusted = (rgba[:, :, 3] >= 190) & (np.abs(z.astype("f") - depth) < 55)
        reject = np.zeros_like(hidden)
        added = 0
        if kind in HAIR:
            # Preserve shallow motion margins and bridges through fine ink.
            # Reject far extrapolation outside the generated silhouette.
            deep = distance >= radius * 0.9
            reject = hidden & deep & ~trusted
            if tag == "back hair" and quality > 0.78:
                # The generator often underestimates the width of white
                # locks. Preserve the near side of the existing bridge.
                reject &= distance > 2.5 * radius
                # A confident foreground fringe explains the hidden gap.
                # Keep the geometric bridge, but never borrow its color.
                if "front hair" in self.maps:
                    front, front_z = (a[local] for a in self.maps["front hair"])
                    reject &= ~(
                        (front[:, :, 3] > 200) & (front_z.astype("f") + 35 < depth)
                    )
                x, y, w, h = cv.boundingRect(visible)
                if kind == "hair" and h > 1.9 * w and visible.sum() < 0.26 * w * h:
                    # Continue a sparse hanging lock behind the costume
                    # only in its lower half, close to its pigment envelope.
                    yy, xx = np.ogrid[: visible.shape[0], : visible.shape[1]]
                    pigment = np.median(colors[visible > 0], axis=0)
                    delta = rgba[:, :, :3].astype("f") - pigment
                    tone = np.abs(delta).mean(2)
                    # White hair in cast shadow shifts in luminance more
                    # than in chroma. Allow moderate cool grey shading.
                    shadow = (
                        (pigment.min() > 160)
                        & (np.ptp(delta, axis=2) < 38)
                        & (tone < 90)
                        & (delta.mean(2) < 0)
                    )
                    extend = (
                        (remaining > 0)
                        & ~hidden
                        & trusted
                        & (distance < 3.6 * radius)
                        & ((tone < 48) | shadow)
                        & (yy > y + h * 0.56)
                        & (yy < y + h)
                        & (xx >= x)
                        & (xx < x + w)
                    )
                    _, cc = cv.connectedComponents(np.uint8(extend | hidden))
                    extend &= np.isin(cc, np.unique(cc[hidden]))
                    if extend.sum() < 0.22 * visible.sum():
                        hidden |= extend
                        added = int(extend.sum())
                        self.stats["extended"] += added
            if tag == "front hair" and kind in ("lock", "wisp"):
                reject |= hidden & deep & (distance > radius * 1.35)
            hidden[reject] = False
        n = int(reject.sum())
        self.stats["rejected"] += n
        return (
            {
                "tag": tag,
                "quality": round(quality, 3),
                "depth": depth,
                "rejected": n,
                "extended": added,
            },
            trusted,
            rgba,
            bias,
        )

    def blend(
        self, match, estimate, hidden, distance, radius, extension=None, kind=None
    ):
        info, trusted, rgba, bias = match
        # A second independent color test against the local underpainting.
        # Clip outliers rather than importing ink or adjacent finger colors.
        proposal = rgba[:, :, :3].astype("f") + bias
        if extension is not None:
            # Reject a drifting inpaint prediction on locally uniform
            # interiors, but retain modeled shadows on broad hair masses.
            smooth = cv.blur(extension, (7, 7))
            flat = cv.absdiff(extension, smooth).max(2) < 4
            drift = cv.absdiff(estimate, extension).max(2)
            use = (
                hidden
                & flat
                & trusted
                & (np.abs(proposal - extension).max(2) < 12)
                & (drift > 20)
                & (distance < radius)
                & (kind not in ("hair", "face"))
            )
            estimate[use] = extension[use]
            info["fallback"] = int(use.sum())
        delta = proposal - estimate
        accept = hidden & trusted & (distance > 2) & (np.abs(delta).max(2) <= 36)
        if kind == "lock" and info["quality"] < 0.65:
            # A broad hair prediction contains unrelated neighboring locks.
            accept &= (np.ptp(delta, axis=2) < 12) & (np.abs(delta).mean(2) < 14)
        # Prefer the generative color on a strongly supported layer when
        # hue agrees. Reduce reliance on the estimate near visible seams.
        consistent = (np.ptp(delta[accept], axis=1) < 14) & (info["quality"] > 0.75)
        weight = np.minimum(
            0.4, distance[accept] / radius * np.where(consistent, 0.52, 0.32)
        ) * np.where(consistent, 1.0, info["quality"])
        mixed = (
            np.rint(estimate[accept] + delta[accept] * weight[:, None])
            .clip(0, 255)
            .astype("uint8")
        )
        count = int(np.any(mixed != estimate[accept], axis=1).sum())
        estimate[accept] = mixed
        info["generated"] = count
        self.stats["generated"] += count
        return info
