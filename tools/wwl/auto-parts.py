"""Local, image-only layer proposals. Reference layers are never model inputs."""

import json
import runpy
import sys
from pathlib import Path

import cv2 as cv
import numpy as np
import onnxruntime as ort
from scipy import ndimage as ndi

MODELS = Path(__file__).resolve().parents[2] / "local-assets/wwl-auto"
cv.setNumThreads(2)


def session(name):
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 4
    opts.inter_op_num_threads = 1
    return ort.InferenceSession(
        str(MODELS / (name + ".onnx")), opts, providers=["CPUExecutionProvider"]
    )


def prompts(fg):
    # Grid sampled inside the estimated silhouette.
    points = [(x, y) for y in range(6, 256, 12) for x in range(6, 256, 12) if fg[y, x]]
    return points


def proposals(img, fg):
    enc = session("vision_encoder_fp16")
    rgb = cv.resize(img[:, :, ::-1], (1024, 1024)).astype(np.float32) / 255
    data = (
        ((rgb - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225])
        .astype("f")
        .transpose(2, 0, 1)[None]
    )
    emb = enc.run(None, {"pixel_values": data})
    del enc
    dec = session("prompt_encoder_mask_decoder")
    feed = {"image_embeddings." + str(i): a for i, a in enumerate(emb)}
    points = prompts(fg)
    candidates = []
    for point in points:
        batch = np.asarray([point], "f")
        feed["input_points"] = np.array(
            [[[batch[0] * 4 + 2, [0, 0]]]], dtype=np.float32
        )
        feed["input_labels"] = np.array([[[1, -1]]], dtype=np.int64)
        feed["input_boxes"] = np.zeros((1, 0, 4), "f")
        scores, masks = dec.run(["iou_scores", "pred_masks"], feed)
        for (x, y), values, logits in zip(batch.astype(int), scores[0], masks[0]):
            for score, m in zip(values, logits):
                if score < 0.41 or m[y, x] < 0:
                    continue
                raw = m > 0
                area = raw.sum()
                if area < 18 or (raw & fg).sum() < 0.75 * area:
                    continue
                stability = (m > 0.7).sum() / max(1, (m > -0.7).sum())
                if stability < 0.45:
                    continue
                candidates.append((float(score) * stability**0.5, raw & fg))
    return candidates


def foreground(img):
    h, w = img.shape[:2]
    border = np.concatenate([img[0], img[-1], img[:, 0], img[:, -1]])
    color = np.median(border, axis=0).astype("uint8")
    delta = cv.absdiff(img, np.broadcast_to(color, img.shape)).max(2)
    if (np.abs(border.astype("i") - color).max(1) <= 3).mean() > 0.92:
        plate = img.copy()
        plate[delta > 1] = color
        return (delta > 1).astype("uint8"), plate, "border"
    # For a painted background use the same local Vision extractor as --separate.
    import subprocess

    mask = subprocess.run(
        ["/usr/bin/swift", str(Path(__file__).with_name("foreground.swift"))],
        input=cv.imencode(".png", img)[1].tobytes(),
        capture_output=True,
        timeout=90,
        check=True,
    )
    fg = (np.frombuffer(mask.stdout, "uint8").reshape(h, w) > 75).astype("uint8")
    # Fill at bounded resolution and keep original pixels outside the matte.
    scale = min(1, 640 / max(h, w))
    small = cv.resize(img, None, fx=scale, fy=scale)
    hole = cv.resize(cv.dilate(fg, np.ones((7, 7), "uint8")), small.shape[1::-1])
    plate = cv.resize(cv.inpaint(small, hole, 4, cv.INPAINT_TELEA), (w, h))
    plate[fg == 0] = img[fg == 0]
    return fg, plate, "vision"


def partition(fg, candidates):
    # Consolidate near duplicate prompts; prefer repeated, stable regions.
    clusters = []
    total = int(fg.sum())
    for score, m in sorted(candidates, key=lambda v: -v[0]):
        area = int(m.sum())
        if area < max(16, total * 0.001) or area > total * 0.68:
            continue
        for group in clusters:
            if min(area, group[2]) < 0.72 * max(area, group[2]):
                continue
            overlap = np.count_nonzero(m & group[1])
            if overlap > 0.73 * (area + group[2] - overlap):
                group[3] += 1
                break
        else:
            clusters.append([score, m, area, 1])
    rank = lambda c: (
        c[0] + min(0.24, 0.072 * np.log2(c[3])) + min(0.14, 1.8 * c[2] / total)
    )
    # Common nested proposals (a face in a head, ornaments on clothes)
    # must compete before their parent would consume all of their pixels.
    for group in clusters:
        score, region, area, votes = group
        bonus = 0.0
        for other in clusters:
            if area > other[2] * 0.72 or area < other[2] * 0.065:
                continue
            if np.count_nonzero(region & other[1]) > 0.91 * area and votes > 1:
                bonus = 0.14
                break
        group.append(bonus)
    used = np.zeros_like(fg, bool)
    selected = []
    for score, m, area, votes, _ in sorted(
        clusters, key=lambda c: rank(c) + c[4], reverse=True
    ):
        if len(selected) >= 21:
            break
        if score < 0.45 and votes < 2:
            continue
        free = m & ~used
        if free.sum() < max(20, total * 0.0018, 0.51 * area):
            continue
        if (free & fg).sum() < total * 0.005 and votes < 2 and score < 0.74:
            continue
        selected.append((free, score))
        used |= free
    # Split unclaimed islands, keeping small fragments with the nearest region.
    _n, cc, stats, _ = cv.connectedComponentsWithStats(np.uint8(fg & ~used))
    for i in np.argsort(-stats[:, 4]):
        if i and stats[i, 4] > total * 0.013 and len(selected) < 25:
            selected.append((cc == i, 0.0))
    if len(selected) < 2:
        raise ValueError("No separable parts")
    labels = np.zeros_like(fg, np.uint8)
    for i, (m, _) in enumerate(selected):
        labels[m] = i + 1
    labels = labels[
        tuple(
            ndi.distance_transform_edt(
                labels == 0, return_indices=True, return_distances=False
            )
        )
    ]
    return labels, [v for _, v in selected]


def parse(img):
    # Two scales for portraits cropped at the waist and full length figures.
    model = session("clothes")
    maps = []
    for size, top in [(512, 0), (352, 20)]:
        x = cv.resize(img[:, :, ::-1], (size, size), interpolation=cv.INTER_AREA) / 255
        canvas = np.ones((512, 512, 3), "f")
        left = (512 - size) // 2
        canvas[top : top + size, left : left + size] = x
        data = (
            ((canvas - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225])
            .astype("f")
            .transpose(2, 0, 1)[None]
        )
        logits = model.run(None, {"pixel_values": data})[0][0]
        crop = logits[:, top // 4 : (top + size) // 4, left // 4 : (left + size) // 4]
        maps.append(cv.resize(crop.transpose(1, 2, 0), (256, 256)).argmax(2))
    return maps


def group(l, fg, scores, maps, img, candidates):
    _, wide = maps
    l = l.copy()
    total = fg.sum()
    b, g, r = img.astype("f").transpose(2, 0, 1)
    skin = (r > 150) & (r > b + 14) & (r > g + 6) & (g > b - 9)
    classes = {}
    # Split dangling fabric and hair away from skirt pleats in residual masks.
    for i, score in enumerate(scores.copy(), 1):
        m = (l == i) & fg
        skirt = (wide == 5) & m
        if (
            not score
            and skirt.sum() > total * 0.02
            and (m & ~skirt).sum() > total * 0.03
            and len(scores) < 27
        ):
            l[skirt] = len(scores) + 1
            scores.append(0.0)
    masks = {i: (l == i) & fg for i in range(1, len(scores) + 1)}
    areas = {i: m.sum() for i, m in masks.items()}
    boxes = {i: cv.boundingRect(np.uint8(m)) for i, m in masks.items()}
    centers = {
        i: (np.where(m)[1].mean(), np.where(m)[0].mean()) for i, m in masks.items()
    }
    contacts = {}
    for i, m in masks.items():
        band = cv.dilate(np.uint8(m), np.ones((5, 5), np.uint8)) > 0
        contacts[i] = np.bincount(l[band & fg & ~m], minlength=len(scores) + 1)
        x, y = centers[i]
        _, _, w, h = boxes[i]

        def share(ids, m=m):
            return max(np.isin(t[m], ids).mean() for t in maps)

        kind = "detail"
        if share([14, 15]) > 0.15 or (
            skin[m].mean() > 0.52 and skin[fg].mean() < 0.2 and y > 140
        ):
            kind = "hand"
        elif share([2]) > 0.12 or (h > 165 and w < 100):
            kind = "hair"
        elif share([5]) > 0.54:
            kind = "skirt"
        elif share([11]) > 0.45 or (
            skin[m].mean() > 0.8 and y < 136 and areas[i] > 0.04 * total
        ):
            kind = "face"
        elif share([0]) > 0.75 and h > 45 and (x < 90 or x > 166) and y > 145:
            kind = "strand"
        elif share([4, 5, 6, 7, 8, 17]) > 0.56:
            kind = "garment"
        classes[i] = kind

    parent = {i: i for i in masks}

    def root(i):
        while parent[i] != i:
            i = parent[i]
        return i

    def join(i, j, kind):
        a, b = root(i), root(j)
        parent[b] = a
        classes[a] = kind

    # Reassemble a sleeve from inset pieces sharing a larger SAM proposal.
    for i, m in masks.items():
        if not (
            0 < scores[i - 1] < 0.55
            and areas[i] > 0.18 * total
            and classes[i] == "garment"
        ):
            continue
        for j, n in masks.items():
            if j == i or classes[j] != "garment" or areas[j] > 0.25 * areas[i]:
                continue
            contact = contacts[j][i] / max(1, contacts[j].sum())
            if contact > 0.76 and any(
                (p & m).sum() > 0.8 * areas[i]
                and (p & n).sum() > 0.72 * areas[j]
                and p.sum() < 1.6 * areas[i]
                for _, p in candidates
            ):
                join(i, j, "sleeve")
        for j in masks:
            if j == i or classes[j] != "garment" or areas[j] < 0.035 * total:
                continue
            if (
                sum(contacts[j][k] for k in masks if root(k) == i) > 50
                and centers[j][1] < boxes[i][1] + boxes[i][3] * 0.35
            ):
                join(i, j, "sleeve")
    # Pair a compact hand with its contiguous cuff. Preserve a detached hand.
    for i in masks:
        if classes[i] != "hand":
            continue
        for j in masks:
            if (
                classes[j] == "garment"
                and contacts[i][j]
                > (0.09 if skin[fg].mean() < 0.2 else 0.12) * contacts[i].sum()
                and areas[i] < areas[j] < 6 * areas[i]
                and abs(centers[i][1] - centers[j][1]) < 40
            ):
                join(i, j, "hand")
    for i in masks:
        for j in masks:
            if j <= i:
                continue
            a, b = classes[i], classes[j]
            if a == b == "skirt":
                join(i, j, a)
            if (
                a == b == "strand"
                and abs(centers[i][0] - centers[j][0]) < 34
                and contacts[i][j] > 8
                and min(areas[i], areas[j]) < 0.43 * max(areas[i], areas[j])
            ):
                join(i, j, a)
            if (
                a == b == "garment"
                and root(i) == i
                and root(j) == j
                and contacts[i][j] > 50
                and contacts[j][i] > 50
                and (
                    min(
                        contacts[i][j] / contacts[i].sum(),
                        contacts[j][i] / contacts[j].sum(),
                    )
                    > 0.28
                )
                and max(areas[i], areas[j]) < 0.04 * total
                and min(areas[i], areas[j]) > 0.008 * total
            ):
                join(i, j, "garment")
    # Attach a short root segment if it continues a long external lock.
    for i, (_, _, w, h) in boxes.items():
        if classes[i] == "hair" and h > 165:
            for j in masks:
                if (
                    centers[j][1] < 65
                    and abs(centers[j][0] - centers[i][0]) < 48
                    and areas[j] < areas[i] * 0.45
                    and contacts[j][i] > 0
                ):
                    join(i, j, "hair")
        if classes[i] == "strand":
            for j in masks:
                if (
                    classes[j] == "detail"
                    and contacts[j][i] > 20
                    and centers[j][1] > 210
                    and centers[j][1] > centers[i][1]
                    and areas[j] < areas[i] * 0.35
                ):
                    join(i, j, "strand")
    # A small hair seed with two adjacent low-confidence fragments often
    # belongs to one swept lock on a tilted figure.
    for i in masks:
        if classes[i] == "hair" and areas[i] < 0.04 * total:
            near = [
                j
                for j in masks
                if scores[j - 1] < 0.45
                and contacts[i][j] > 75
                and areas[j] > 0.03 * total
            ]
            for j in near:
                if not scores[j - 1]:
                    continue
                for k in masks:
                    if (
                        not scores[k - 1]
                        and contacts[j][k] > 100
                        and boxes[k][1] < centers[j][1]
                        and areas[k] > 0.1 * total
                    ):
                        join(j, k, "hair")
    # Side locks adjoining the head share the hair base; retain narrow tips.
    for i in masks:
        if classes[i] != "hair" or areas[i] < 0.12 * total:
            continue
        for j in masks:
            if (
                classes[j] == "detail"
                and boxes[j][2] > boxes[j][3] * 0.65
                and contacts[j][i] > 100
                and areas[j] > 0.035 * total
                and boxes[j][3] < boxes[i][3] * 0.6
            ):
                join(i, j, "hair")
    roots = sorted(set(map(root, masks)))
    lut = np.array([0] + [roots.index(root(i)) + 1 for i in masks], np.uint8)
    if len(roots) < 2:
        return l, scores, classes
    labels = lut[l]
    scores = [scores[i - 1] for i in roots]
    kinds = {k: classes[i] for k, i in enumerate(roots, 1)}
    # Rescue small nested regions suppressed by the global proposal budget.
    # Limit these cuts to avoid fragmenting a continuous sleeve or ponytail.
    for i, kind in list(kinds.items()):
        if kind not in ("hair", "hand", "strand"):
            continue
        region = (labels == i) & fg
        area = region.sum()
        for score, part in sorted(candidates, key=lambda v: -v[0]):
            if score < 0.7 or len(scores) >= 27:
                break
            size = part.sum()
            if (
                not 0.002 * total < size < 0.065 * area
                or (part & region).sum() < 0.91 * size
            ):
                continue
            if kind == "hair" and boxes[roots[i - 1]][3] > 165 and scores[i - 1] > 0.5:
                continue
            if score < 0.84 and not any(
                q is not part and (q & part).sum() > 0.72 * (q | part).sum()
                for _, q in candidates
            ):
                continue
            scores.append(score)
            kinds[len(scores)] = "strand" if kind == "strand" else "detail"
            labels[region & part] = len(scores)
            break
    return labels, scores, kinds


def refine(img, fg, labels):
    # Snap coarse boundaries to the full-resolution illustration using watershed.
    h, w = fg.shape
    labels = cv.resize(labels, (w, h), interpolation=cv.INTER_NEAREST)
    labels[fg == 0] = 0
    k = max(1, round(max(w, h) / 380))
    kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (2 * k + 1, 2 * k + 1))
    seeds = labels.astype("i")
    seeds[cv.erode(labels, kernel) != cv.dilate(labels, kernel)] = 0
    seeds[fg == 0] = 256
    ws = cv.watershed(cv.GaussianBlur(img, (3, 3), 0.7), seeds)
    ok = (ws > 0) & (ws < 256) & (fg != 0)
    labels[ok] = ws[ok]
    return labels


def details(img, labels, scores, kinds=None):
    faces = {}
    # A small isolated ink or highlight island completely surrounded by a
    # light, nearly uniform patch can move independently (eye, brow, button).
    # Keep paired islands together, reject linework reaching the silhouette.
    for i in range(1, len(scores) + 1):
        if len(scores) >= 28:
            break
        if kinds and kinds.get(i) == "lock":
            continue
        mask = labels == i
        if mask.sum() < 0.025 * labels.size:
            continue
        x, y, w, h = cv.boundingRect(np.uint8(mask))
        patch = img[mask]
        base = np.median(patch, axis=0)
        if base.mean() < 150 or base[2] < base[0] + 7:
            continue
        interior = cv.erode(np.uint8(mask), np.ones((7, 7), np.uint8)) > 0
        ink = (
            np.max(np.abs(img.astype("i") - base.astype("i")), axis=2) > 32
        ) & interior
        n, cc, stats, _centers = cv.connectedComponentsWithStats(np.uint8(ink))
        pieces = []
        for j in range(1, n):
            u, v, bw, bh, size = stats[j]
            if size < 0.0006 * mask.sum() or size > 0.05 * mask.sum():
                continue
            if not (
                x + 0.06 * w < u
                and u + bw < x + 0.94 * w
                and y + 0.13 * h < v
                and v + bh < y + 0.94 * h
            ):
                continue
            if bw > 0.37 * w or bh > 0.25 * h:
                continue
            pieces.append(j)
        if 2 <= len(pieces) <= 14:
            group = np.isin(cc, pieces)
            if group.sum() < 0.18 * mask.sum():
                labels[group] = len(scores) + 1
                scores.append(0.0)
                if (
                    y + h / 2 < labels.shape[0] * 0.64
                    and 0.55 < w / h < 2.1
                    and 2 <= len(pieces) <= 10
                ):
                    faces[i] = (len(scores), base)
    return faces


def occlusion_order(labels, ids, depth, kinds, faces):
    # If a contour continues across another part, prefer that part in front.
    # Accumulate local votes into a single acyclic order.
    small = cv.resize(labels, (256, 256), interpolation=cv.INTER_NEAREST)
    votes = np.zeros((len(ids) + 1, len(ids) + 1))
    for i in ids:
        region = np.uint8(small == i)
        border = cv.dilate(region, np.ones((5, 5), np.uint8)) > region
        contact = np.bincount(small[border], minlength=len(ids) + 1)
        for size in (9, 25):
            cover = np.zeros_like(region)
            for dims in [(1, size), (size, 1)]:
                cover |= cv.morphologyEx(
                    region,
                    cv.MORPH_CLOSE,
                    np.ones(dims, np.uint8),
                    borderType=cv.BORDER_CONSTANT,
                    borderValue=0,
                )
            interrupted = np.bincount(small[cover > region], minlength=len(ids) + 1)
            votes[i] += np.minimum(1, interrupted / (contact + 10)) * (contact >= 6)
    prior = {"hand": -0.72, "sleeve": -0.66, "strand": 0.48, "skirt": 0.25}
    rank = {}
    for i in ids:
        rank[i] = (
            np.log(max(1, depth(i)))
            + prior.get(kinds[i], 0)
            + 0.32 * np.clip((votes[i] - votes[:, i]).sum(), -2, 2)
        )
        if i in faces:
            rank[i] += 5
    return sorted(ids, key=rank.get, reverse=True)


def generate(model, base, hidden, radius, colors, core):
    # The generator sees only visible and extrapolated color from this layer. Outside
    # the requested hole leave a continuation of the nearest interior.
    h, w = hidden.shape
    scale = 480 / max(h, w)
    size = (max(1, round(w * scale)), max(1, round(h * scale)))
    x, y = ((512 - v) // 2 for v in size)
    context = base.copy()
    context[core > 0] = colors[core > 0]
    rgb = cv.resize(context[:, :, ::-1], size)
    canvas = cv.copyMakeBorder(
        rgb, y, 512 - y - size[1], x, 512 - x - size[0], cv.BORDER_REPLICATE
    )
    mask = np.zeros((512, 512), "f")
    rect = np.s_[y : y + size[1], x : x + size[0]]
    mask[rect] = cv.resize(np.uint8(hidden), size, interpolation=cv.INTER_NEAREST)
    mask = cv.dilate(mask, np.ones((5, 5), np.uint8))
    raw = model.run(
        None,
        {
            "image": canvas.transpose(2, 0, 1)[None].astype("f") / 255,
            "mask": mask[None, None],
        },
    )[0]
    rgb = raw[0].transpose(1, 2, 0)[rect]
    generated = cv.resize(rgb[:, :, ::-1], (w, h))
    # Bound hue drift at the visible seam; preserve detail deep inside gaps.
    distance = cv.distanceTransform(np.uint8(hidden), cv.DIST_L2, 5)
    mix = np.clip(distance / max(2, radius * 0.45), 0, 0.85)
    delta = np.clip(generated.astype("f") - base, -56, 56)
    return np.rint(base + mix[:, :, None] * delta).clip(0, 255).astype("uint8")


def fingers(img, mask):
    from scipy.ndimage import gaussian_filter1d
    from scipy.signal import find_peaks

    b, g, r = img.astype("f").transpose(2, 0, 1)
    skin = mask & (((r > 115) & (r > g + 2) & (r > b + 1)) | (np.min(img, 2) > 190))
    if skin.sum() < 200:
        return []
    skin = cv.morphologyEx(np.uint8(skin), cv.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    _, cc, stats, _ = cv.connectedComponentsWithStats(skin)
    hand = np.uint8(cc == (1 + np.argmax(stats[1:, 4])))
    d = cv.distanceTransform(np.pad(hand, 1), 2, 5)[1:-1, 1:-1]
    _, radius, _, (x, y) = cv.minMaxLoc(d)
    if radius < 6 or hand.sum() > 48000:
        return []
    # Geodesic distance avoids crossing narrow gaps between fingers.
    dist = np.zeros_like(hand, "f")
    front = np.zeros_like(hand)
    front[y, x] = 1
    for step in range(1, int(7 * radius)):
        grown = (
            cv.dilate(
                front,
                np.ones((3, 3), np.uint8)
                if step % 3
                else cv.getStructuringElement(cv.MORPH_CROSS, (3, 3)),
            )
            & hand
        )
        if np.array_equal(front, grown):
            break
        dist[grown > front] = step
        front = grown
    contour = max(
        cv.findContours(hand, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE)[0],
        key=cv.contourArea,
    )[:, 0]
    curve = gaussian_filter1d(
        dist[contour[:, 1], contour[:, 0]], max(1, radius * 0.09), mode="wrap"
    )
    offset = curve.argmin()
    curve = np.roll(curve, -offset)
    peaks, _ = find_peaks(
        curve, prominence=0.22 * radius, height=radius * 1.48, distance=radius * 0.74
    )
    digits = []
    for i, peak in enumerate(peaks):
        px, py = contour[(peak + offset) % len(contour)]
        low = max(
            radius * 1.22,
            1 + curve[peaks[i - 1] if i else 0 : peak].min(),
            1 + curve[peak : peaks[i + 1] if i + 1 < len(peaks) else None].min(),
        )
        _, ids = cv.connectedComponents(np.uint8(dist > low))
        if not ids[py, px]:
            continue
        part = ids == ids[py, px]
        if (
            not 0.12 * radius**2 < part.sum() < 1.5 * radius**2
            or d[part].max() > 0.44 * radius
        ):
            continue
        if curve[peak] - low < 0.25 * radius:
            continue
        digits.append(part)
    if len(digits) < 3:
        return []
    vectors = np.array(
        [
            [np.where(part)[1].mean() - x, np.where(part)[0].mean() - y]
            for part in digits
        ]
    )
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True).clip(min=1)
    aligned = vectors @ vectors.T > 0.66
    if aligned.sum(1).max() < 3:
        return []
    if (
        len(digits) > 5
        or (vectors @ vectors.T).min() < -0.65
        or np.median(img[hand > 0]) > 215
    ):
        affinity = vectors @ vectors.T
        center = np.maximum(affinity - 0.88, 0).sum(1).argmax()
        digits = [p for p, ok in zip(digits, (affinity[center] > 0.88)) if ok]
    if not 3 <= len(digits) <= 5:
        return []
    seeds = np.zeros_like(cc)
    seeds[(dist < 0.92 * radius) & (hand > 0)] = 1
    for i, part in enumerate(digits, 2):
        seeds[part] = i
    # Grow from the tips along their ink boundaries toward the knuckles.
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import dijkstra

    # Least-cost paths within the hand penalize crossings of ink lines.
    index = np.full(hand.shape, -1, np.int32)
    index[hand > 0] = np.arange(hand.sum())
    src = []
    dst = []
    weights = []
    yy, xx = np.where(hand)
    for dy, dx in [(0, 1), (1, 0), (1, 1), (1, -1)]:
        y, x = yy, xx
        valid = (y + dy < hand.shape[0]) & (x + dx < hand.shape[1]) & (x + dx >= 0)
        y, x = y[valid], x[valid]
        valid = hand[y + dy, x + dx] > 0
        y, x = y[valid], x[valid]
        src.extend(index[y, x])
        dst.extend(index[y + dy, x + dx])
        contrast = np.abs(img[y, x].astype("f") - img[y + dy, x + dx]).max(1)
        weights.extend(np.hypot(dx, dy) * (1 + np.minimum(8, contrast / 22)))
    graph = coo_matrix((weights, (src, dst)), shape=(int(hand.sum()),) * 2).tocsr()
    sites = index[seeds > 0]
    _, _, closest = dijkstra(
        graph, directed=False, indices=sites, min_only=True, return_predecessors=True
    )
    ws = np.zeros_like(cc)
    ws[hand > 0] = seeds[hand > 0][closest]
    return [(ws == i) & mask for i in range(2, len(digits) + 2)]


def locks(img, m):
    # Separate long, narrow runs of flat ink from the shaded mass. Test
    # thickness against the local strand, not the canvas resolution.
    width = cv.distanceTransform(np.pad(np.uint8(m), 1), cv.DIST_L2, 5)[1:-1, 1:-1]
    unit = width.max()
    if unit < 10:
        return []
    radius = max(3, round(unit * 0.21))
    core = (
        cv.dilate(
            np.uint8(width > radius),
            cv.getStructuringElement(cv.MORPH_ELLIPSE, (radius * 2 + 1,) * 2),
        )
        > 0
    )
    tail = m & ~core
    n, cc, stats, _ = cv.connectedComponentsWithStats(np.uint8(tail))
    fine = np.zeros_like(m)
    for k in range(1, n):
        _x, _y, w, h, size = stats[k]
        if max(w, h) < unit * 1.4 or size < m.sum() * 0.006:
            continue
        part = cc == k
        pixels = img[part & (width > 1.5)]
        if len(pixels) < 30:
            continue
        med = np.median(pixels, axis=0)
        spread = np.median(np.abs(pixels - med).max(1))
        if (
            spread < 5
            and np.max(abs(med - np.median(img[m], axis=0))) < 20
            and h > unit * 1.5
        ):
            fine |= part
    result = []
    if 0.025 * m.sum() < fine.sum() < 0.32 * m.sum():
        palette = np.median(img[fine], axis=0)
        similar = np.max(np.abs(img - palette), axis=2) < 10
        # Keep a tapered lower terminal with the same chroma as the root.
        tone = img.astype("f") - img.mean(2, keepdims=True)
        match = np.max(np.abs(tone - (palette - palette.mean())), axis=2) < 4
        smooth = cv.morphologyEx(
            np.uint8(tail & match), cv.MORPH_CLOSE, np.ones((3, 3), np.uint8)
        )
        _, pieces, boxes, _ = cv.connectedComponentsWithStats(smooth)
        for j, (_, _, w, h, size) in enumerate(boxes[1:], 1):
            if (
                h > unit * 1.5
                and h > w * 1.8
                and size > 0.006 * m.sum()
                and match[pieces == j].mean() > 0.8
            ):
                fine |= tail & (pieces == j)
        fine |= (
            similar
            & tail
            & (
                cv.dilate(np.uint8(fine), np.ones((int(unit) * 2 + 1,) * 2, np.uint8))
                > 0
            )
        )
        n, ids, stats, _ = cv.connectedComponentsWithStats(np.uint8(fine))
        fine = np.isin(
            ids, np.where((stats[:, 4] > 0.003 * m.sum()) & (np.arange(n) > 0))[0]
        )
        result.append(("wisp", fine))
    # A separate saturated fabric patch can occlude a muted lock.
    chroma = np.ptp(img, axis=2).astype("f")
    rich = (chroma > max(55, np.median(chroma[m]) * 1.45)) & m & ~fine
    k = max(3, round(unit * 0.46))
    connected = cv.morphologyEx(
        np.uint8(rich), cv.MORPH_CLOSE, np.ones((k | 1, k | 1), np.uint8)
    )
    _, ids, stats, _ = cv.connectedComponentsWithStats(connected)
    for i in np.argsort(-stats[1:, 4]) + 1:
        patch = (ids == i) & m & ~fine
        if (
            0.1 * m.sum() < patch.sum() < 0.36 * m.sum()
            and (rich & patch).sum() > 0.42 * patch.sum()
        ):
            result.append(("fabric", patch))
            break
    return result


def subparts(img, labels, scores, kinds):
    parents = {}
    for i, kind in list(kinds.items()):
        if kind not in ("hand", "strand"):
            continue
        x, y, w, h = cv.boundingRect(np.uint8(labels == i))
        if not w or not h:
            continue
        rect = np.s_[y : y + h, x : x + w]
        m = labels[rect] == i
        if kind == "hand":
            if m.sum() > 100000 or w * h > 350000:
                continue
            proposals = [("finger", p) for p in fingers(img[rect], m)]
        else:
            if h < w or m.sum() < 0.015 * np.count_nonzero(labels):
                continue
            proposals = locks(img[rect], m)
        if len(scores) + len(proposals) > 32:
            continue
        for role, p in proposals:
            if p.sum() < 30 or p.sum() > 0.45 * m.sum():
                continue
            scores.append(0.0)
            k = len(scores)
            kinds[k] = role
            labels[rect][p] = k
            parents[k] = i
            # A small SAM fragment on the same side may be the other
            # visible end of the thin lock. Require similar pigment.
            if role == "wisp":
                tone = np.median(img[rect][p], axis=0)
                for j in list(kinds):
                    if j == i or kinds[j] != "strand":
                        continue
                    piece = labels == j
                    if not 0 < piece.sum() < 0.12 * m.sum():
                        continue
                    if piece[rect].sum() < 0.65 * piece.sum():
                        continue
                    if np.max(abs(np.median(img[piece], axis=0) - tone)) < 24:
                        labels[piece] = k
    return parents


def hair_tone(colors, core, hidden, estimate, distance, r):
    # Cel-shaded locks have a small palette. Reject isolated linework and
    # matte contamination before extrapolating a shadow band into a gap.
    samples = colors[core > 0]
    if len(samples) < 80:
        return estimate
    lum = samples.mean(1)
    light = np.median(samples, axis=0)
    if np.median(lum) > 220 and np.ptp(light) < 35:
        shade = samples[(lum > 165) & (lum < 220) & (np.ptp(samples, axis=1) < 65)]
        if len(shade) < 0.01 * len(samples):
            return estimate
        dark = np.median(shade, axis=0)
        factor = np.clip(distance[hidden] / max(1, r), 0, 1)[:, None]
        v = estimate[hidden].astype("f")
        # Preserve projected soft shadow, suppress saturated contour streaks.
        bad = (np.ptp(v, axis=1) > 60) | (v.mean(1) < 165)
        v[bad] = light
        # A lock with a broad shaded interior continues its existing
        # shadow. A nearly white silhouette gets a gentler transition.
        weight = 0.84 if len(shade) > 0.15 * len(samples) else 0.22
        target = light + (dark - light) * (weight + (0.85 - weight) * factor)
        blend = 0.18 if len(shade) > 0.15 * len(samples) else 0.67
        estimate[hidden] = np.rint((1 - blend) * v + blend * target)
    return estimate


def bridge(mask, radius):
    # Join interrupted runs along sloping tangents, keeping the inferred
    # strip narrow and requiring visible anchors on both sides.
    fill = np.zeros_like(mask)
    size = min(161, 2 * radius * 4 + 1)
    for slope in [-0.85, -0.5, -0.25, 0.25, 0.5, 0.85]:
        mid = size // 2
        dx = round(mid * slope)
        kernel = np.zeros((size, 2 * abs(dx) + 1), np.uint8)
        cv.line(kernel, (abs(dx) - dx, 0), (abs(dx) + dx, size - 1), 1, 1)
        fill |= cv.morphologyEx(
            mask, cv.MORPH_CLOSE, kernel, borderType=cv.BORDER_CONSTANT, borderValue=0
        )
    return fill > 0


def anime_parts(img):
    # AnimeSeg v3 Mask2Former. The ONNX export includes mask fusion.
    model = session("anime_parts")
    x = cv.resize(img[:, :, ::-1], (768, 768), interpolation=cv.INTER_CUBIC) / 255
    x = (
        ((x - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225])
        .astype("f")
        .transpose(2, 0, 1)[None]
    )
    m = model.run(["labels"], {"normalized_rgb": x})[0][0].astype("uint8")
    return cv.resize(m, img.shape[1::-1], interpolation=cv.INTER_NEAREST)


def crossing(labels, kinds, scores, sem):
    # Separate high-confidence hair from a mixed head/body proposal. Use
    # narrow saddles of its distance field to seed independently moving locks.
    total = np.count_nonzero(labels)
    for i, kind in list(kinds.items()):
        if kind not in ("hair", "garment", "detail") or len(scores) >= 26:
            continue
        m = labels == i
        area = m.sum()
        if area < 0.085 * total:
            continue
        # A stable SAM detail can be an intact hair sheet. Require an
        # existing hair cue before carving such a layer into new pieces.
        if kind == "detail" and scores[i - 1] >= 0.7:
            continue
        hair = m & (sem == 3)
        if not 0.18 * area < hair.sum() < 0.73 * area:
            continue
        if np.count_nonzero(m & np.isin(sem, [2, 10, 11])) < 0.12 * area:
            continue
        x, y, w, h = cv.boundingRect(np.uint8(m))
        region = np.s_[y : y + h, x : x + w]
        mask = hair[region]
        # Preserve small isolated curls before separating larger crossed locks.
        n, cc, stats, _ = cv.connectedComponentsWithStats(np.uint8(mask))
        main = 1 + np.argmax(stats[1:, 4])
        regions = [
            cc == k for k in range(1, n) if k != main and stats[k, 4] > 0.018 * area
        ]
        mass = cc == main
        dist = cv.distanceTransform(np.pad(np.uint8(mass), 1), cv.DIST_L2, 5)[
            1:-1, 1:-1
        ]
        limit = max(3, min(w, h) * 0.043)
        n, seeds, stats, _ = cv.connectedComponentsWithStats(np.uint8(dist > limit))
        selected = [k for k in range(1, n) if stats[k, 4] > 0.009 * area]
        if len(selected) >= 2:
            markers = np.where(np.isin(seeds, selected), seeds, 0)
            nearest = markers[
                tuple(
                    ndi.distance_transform_edt(
                        markers == 0, return_indices=True, return_distances=False
                    )
                )
            ]
            regions.extend(mass & (nearest == k) for k in selected)
        else:
            regions.append(mass)
        if sum(part.sum() >= 0.014 * area for part in regions) < 2:
            continue
        extracted = False
        for part in sorted(regions, key=lambda p: -p.sum())[:5]:
            if len(scores) >= 26 or part.sum() < 0.014 * area:
                continue
            scores.append(0.0)
            kinds[len(scores)] = "lock"
            labels[region][part] = len(scores)
            extracted = True
        if extracted and kind == "hair":
            kinds[i] = "base"


def boxes(img, det):
    h, w = img.shape[:2]
    out = det.run(
        None,
        {
            "images": cv.resize(
                img[:, :, ::-1], (640, 640), interpolation=cv.INTER_CUBIC
            )
            .transpose(2, 0, 1)[None]
            .astype("f")
            / 255
        },
    )[0][0]
    if len(out) == 5:
        out = out.T
    good = []
    for x, y, b, c, s in sorted(out, key=lambda v: -v[-1])[:80]:
        if s < 0.26:
            break
        x, y, b, c = np.array([x, y, b, c]) * [w, h, w, h] / 640
        if any(np.hypot(x - u, y - v) < max(b, c) * 0.6 for u, v, *_ in good):
            continue
        good.append((x, y, b, c, s))
    return good[:5]


def pose(img, box, hand):
    x, y, w, h, _ = box
    best = 0
    pts = depth = None
    for scale in (1.35, 1.75):
        for deg in range(0, 360, 45):
            mat = cv.getRotationMatrix2D(
                (float(x), float(y)), deg, 224 / (scale * max(w, h))
            )
            mat[:, 2] += [112 - x, 112 - y]
            patch = cv.warpAffine(img, mat, (224, 224), borderValue=(176, 176, 176))
            k, sc, _, _ = hand.run(
                None, {"input_1": patch[None, :, :, ::-1].astype("f") / 255}
            )
            if sc.item() > best:
                best = sc.item()
                depth = k.reshape(-1, 3)[:, 2] * scale * max(w, h) / 224
                pts = cv.transform(
                    k.reshape(1, -1, 3)[:, :, :2], cv.invertAffineTransform(mat)
                )[0]
    return best, pts, depth


def locate_hands(img):
    found = boxes(img, session("hand_v1"))
    if not found:
        return []
    model = session("hand")
    result = []
    for box in found:
        x, y, w, h, det = box
        if min(w, h) < 26 or max(w, h) > 0.6 * max(img.shape[:2]):
            continue
        score, points, depth = pose(img, box, model)
        if score < 0.65 and max(w, h) > 1.45 * min(w, h):
            # Foreshortened grips include the wrist in a long detector box.
            for offset in [-0.25, 0.25]:
                trial = (
                    x + (offset * w if w > h else 0),
                    y + (offset * h if h > w else 0),
                    min(w, h),
                    min(w, h),
                    det,
                )
                conf, pts, z = pose(img, trial, model)
                if conf > score:
                    score, points, depth = conf, pts, z
        if (
            score < 0.65
            or not np.isfinite(points).all()
            or not np.isfinite(depth).all()
        ):
            continue
        if np.any(points < 0) or np.any(points >= np.array(img.shape[1::-1])):
            continue
        result.append(
            {
                "score": round(score, 3),
                "box": np.round(box[:4], 1).tolist(),
                "points": np.round(points, 1).tolist(),
                "relativeDepth": np.round(depth, 1).tolist(),
            }
        )
    return result


def ink_digits(img, skin, digits, paths, r):
    # Ink can split a curled finger from its neighbour even when their
    # projected joint chains cross. Associate whole cores one-to-one.
    from scipy.optimize import linear_sum_assignment

    if len(digits) < 2:
        return digits
    union = np.logical_or.reduce([m for _, m in digits])
    g = img[:, :, 1]
    cut = np.clip(np.percentile(g[union], 15), 96, 125)
    size = max(1, round(0.21 * r))
    kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (2 * size + 1,) * 2)
    bright = skin & (g >= cut)
    n, cc, stats, _ = cv.connectedComponentsWithStats(
        cv.erode(np.uint8(bright), kernel)
    )
    keys = [
        i
        for i in range(1, n)
        if 0.8 * r * r < stats[i, 4] < 15 * r * r and np.any(union & (cc == i))
    ]
    if not keys or len(keys) > 18:
        return digits
    candidates = [
        (cv.dilate(np.uint8(cc == i), kernel, iterations=2) > 0) & skin for i in keys
    ]
    quality = np.zeros((len(digits), len(keys)))
    for j, (idx, mask) in enumerate(digits):
        for k, m in enumerate(candidates):
            contact = (mask & m).sum() / min(mask.sum(), m.sum())
            near = (paths[idx][m] < 1.6 * r).mean()
            if (
                contact > 0.32
                and near > 0.53
                and 0.36 * mask.sum() < m.sum() < 2.75 * mask.sum()
            ):
                quality[j, k] = contact + near
    selected = {
        j: k for j, k in zip(*linear_sum_assignment(-quality)) if quality[j, k] > 0
    }
    if len(selected) < 2:
        return digits
    claimed = np.zeros_like(skin)
    result = []
    for j in sorted(range(len(digits)), key=lambda j: j not in selected):
        i, m = digits[j]
        if j in selected:
            m = candidates[selected[j]] & (paths[i] < 2.65 * r)
        m = m & ~claimed
        if m.sum() >= 25:
            claimed |= m
            result.append((i, m))
    return sorted(result) if len(result) == len(digits) else digits


def uniform_digit_palette(img, fg, pts, paths, r):
    # Estimate the hand's pigment from intermediate joints, excluding the
    # wrist and tips that frequently land on cuffs or the held object.
    joints = np.rint(pts[1:].reshape(5, 4, 2)[:, 1:3]).astype(int).reshape(-1, 2)
    joints = np.clip(joints, 0, np.array(fg.shape[::-1]) - 1)
    lab = cv.cvtColor(img, cv.COLOR_BGR2Lab).astype("f")
    samples = lab[joints[:, 1], joints[:, 0]]
    center = np.median(samples, axis=0)
    spread = np.linalg.norm(samples - center, axis=1)
    if (spread <= 14).sum() < 7 or np.linalg.norm(
        pts[5] - pts[17]
    ) > 0.60 * np.linalg.norm(pts[0] - pts[9]):
        return None
    fabric = fg & (
        np.linalg.norm((lab - center) * [0.65, 2, 2], axis=2)
        < max(18, 3 * np.median(spread))
    )
    # Merge redundant projected paths only when both tips and central
    # portions coincide. Never suppress an opposing thumb.
    keep = [0]
    for i in range(1, 5):
        if any(
            np.linalg.norm(pts[4 * i + 4] - pts[4 * j + 4]) < 2.3 * r
            and np.linalg.norm(pts[4 * i + 2] - pts[4 * j + 2]) < 1.55 * r
            for j in keep[1:]
        ):
            continue
        keep.append(i)
    if len(keep) < 3:
        return None
    # Side views compress projected fingertips. Estimate a shared curve
    # from the visible fingers and offset it along the knuckle line.
    chains = pts[1:].reshape(5, 4, 2)[keep[1:]]
    vectors = chains[:, -1] - chains[:, 0]
    if (
        np.linalg.norm(vectors.mean(0)) < 3 * r
        or np.min(vectors @ vectors.mean(0))
        < 0.45 * np.linalg.norm(vectors.mean(0)) ** 2
    ):
        return None
    curve = np.median(chains - chains[:, 0:1], axis=0)
    normal = chains[0, 0] - chains[-1, 0]
    if np.linalg.norm(normal) < r:
        return None
    normal = normal / max(1, np.linalg.norm(normal))
    # Place each path near the middle of the local pigment strip.
    for i, chain in zip(keep[1:], chains):
        adjusted = 0.25 * chain + 0.75 * (curve + chain[0])
        for k, pt in enumerate(adjusted):
            steps = np.arange(-6 * r, 6 * r + 1)
            xy = np.rint(pt + steps[:, None] * normal).astype(int)
            xy = np.clip(xy, 0, np.array(fg.shape[::-1]) - 1)
            on = steps[fabric[xy[:, 1], xy[:, 0]]]
            if len(on) < r * 2:
                continue
            gaps = np.where(np.diff(on) > r)[0]
            band = min(np.split(on, gaps + 1), key=lambda b: np.min(abs(b)))
            if len(band) < r * 2:
                continue
            fraction = 1 - (keep.index(i) - 0.5) / (len(keep) - 1)
            shift = np.clip(np.quantile(band, fraction), -r, r)
            adjusted[k] += normal * shift * 0.75
        canvas = np.ones_like(fg, np.uint8)
        cv.polylines(canvas, [np.rint(adjusted).astype("i")], False, 0, 1)
        paths[i] = cv.distanceTransform(canvas, cv.DIST_L2, 5)
    return fabric, keep


def digit_masks(img, fg, pts, grip=False, review=None):
    # Use the entire distal chain, including bent joints, rather than a
    # straight cut from the palm to the tip. Suppress dark objects and ink.
    width = np.linalg.norm(pts[5] - pts[17])
    length = np.median(
        [
            np.linalg.norm(np.diff(pts[k : k + 4], axis=0), axis=1).sum()
            for k in range(1, 21, 4)
        ]
    )
    r = max(3, min(width * 0.17, length * 0.16))
    b, g, red = img.astype("f").transpose(2, 0, 1)
    skin = fg & (g > 76) & (red >= g - 8) & (red >= b - 17) & (red - g < 96)
    paths = []
    for start in range(1, 21, 4):
        chain = pts[start : start + 4].copy()
        chain[0] = chain[0] * 0.6 + chain[1] * 0.4
        canvas = np.ones_like(fg, np.uint8)
        cv.polylines(canvas, [np.rint(chain).astype("i")], False, 0, 1)
        paths.append(cv.distanceTransform(canvas, cv.DIST_L2, 5))
    palette = None if grip else uniform_digit_palette(img, fg, pts, paths, r)
    if review is not None:
        review["digitMethod"] = "palette" if palette else "grip" if grip else "ink"
    if palette:
        skin, active = palette
        for i in range(5):
            if i not in active:
                paths[i][:] = np.inf
        r *= 1.5
    dist = np.stack(paths)
    winner = np.argmin(dist, axis=0)
    digits = []
    for i, field in enumerate(paths):
        part = (winner == i) & (field < 1.25 * r) & skin
        n, cc, stats, _ = cv.connectedComponentsWithStats(np.uint8(part))
        if n < 2:
            continue
        j = 1 + np.argmax(stats[1:, 4])
        core = cc == j
        if i == 0:
            # Do not infer a thumb through a prop from pose alone.
            tx, ty = np.clip(
                np.rint(pts[4]).astype(int), 0, np.array(fg.shape[::-1]) - 1
            )
            if (
                not core[ty, tx]
                or core.sum() < r * r * 2
                or (img[core].mean(axis=1) > 198).mean() > 0.56
            ):
                continue
        if core.sum() < max(25, 1.1 * r * r) or field[core].min() > 0.65 * r:
            continue
        digits.append((i, core))
    if grip:
        digits = grip_boundaries(img, fg, digits, paths, dist, r)
    return digits if palette else ink_digits(img, skin, digits, paths, r)


def grip_boundaries(img, fg, digits, paths, dist, r):
    b, g, red = img.astype("f").transpose(2, 0, 1)
    skin = fg & (g > 76) & (red >= g - 8) & (red >= b - 25) & (red - g < 96)
    # Trace the ink boundaries between adjacent fingers. Keep a narrow
    # centerline as the seed, penalizing edges across neighboring phalanges.
    marker = np.zeros_like(fg, np.int32)
    for i, part in digits:
        radius = cv.distanceTransform(np.uint8(part), cv.DIST_L2, 5)
        marker[part & (radius > radius.max() * 0.52) & (paths[i] < r * 0.65)] = i + 1
    if not marker.any():
        return digits
    field = np.min(dist, axis=0)
    valid = skin & (field < r * 1.6)
    marker[~valid] = 6
    ws = cv.watershed(img.copy(), marker)
    result = []
    for i, part in digits:
        segment = (ws == i + 1) & valid & (paths[i] < r * 1.75)
        if not 0.55 * part.sum() < segment.sum() < part.sum() * 1.8:
            segment = part
        result.append((i, segment))
    claimed = np.zeros_like(fg)
    output = []
    for i, mask in result:
        mask = mask & ~claimed
        if mask.sum() >= 25:
            output.append((i, mask))
            claimed |= mask
    return output


def articulate(img, labels, scores, kinds, parents, hands):
    bones = {}
    held = held_axes(labels, kinds, hands)
    for h, hand in enumerate(hands):
        pts = np.array(hand["points"], "f")
        x, y, w, bh = cv.boundingRect(pts)
        pad = round(max(w, bh) * 0.23)
        x0, y0 = max(0, x - pad), max(0, y - pad)
        rect = np.s_[y0 : y + bh + pad, x0 : x + w + pad]
        region = labels[rect]
        if any(kinds.get(i) == "finger" for i in np.unique(region)):
            hand["mode"] = "contour"
            continue
        digits = digit_masks(
            img[rect], region > 0, pts - [x0, y0], hand.get("objectKey") in held, hand
        )
        if len(digits) < 2 or len(scores) + len(digits) > 32:
            hand["mode"] = "review"
            continue
        # Locate the parent on the skin or wrist side, keeping a gripped
        # shaft independent from the foreground finger masks.
        values = np.bincount(region[np.logical_or.reduce([p for _, p in digits])])
        parent = int(values.argmax())
        if kinds.get(parent) != "hand":
            candidates = [k for k in np.unique(region) if kinds.get(k) == "hand"]
            if candidates:
                parent = int(max(candidates, key=lambda k: (region == k).sum()))
        hand["mode"] = "joints"
        hand["contact"] = "held" if hand.get("objectKey") in held else "free"
        hand["visibleChains"] = {}

        for i, part in digits:
            scores.append(hand["score"])
            key = len(scores)
            parents[key] = parent
            kinds[key] = "joint"
            region[part] = key
            bones[key] = (h, i)
            # Keep original model landmarks. Limit correction to the
            # nearest visible island for joints near the contour.
            chain = pts[1 + 4 * i : 5 + 4 * i].copy()
            yx = np.argwhere(part)[:, ::-1] + [x0, y0]
            for j, point in enumerate(chain[1:], 1):
                d = np.linalg.norm(yx - point, axis=1)
                if 0 < d.min() < 0.32 * np.sqrt(len(yx)):
                    chain[j] = yx[d.argmin()]
            hand["visibleChains"][str(i)] = chain.tolist()
    shafts = {
        h["objectKey"]: held[h["objectKey"]]
        for h in hands
        if h.get("mode") == "joints" and "objectKey" in h
    }
    return bones, shafts


def held_axes(labels, kinds, hands):
    # Extend a narrow object through the grip only if the projected strip
    # intersects multiple finger tips close to its observed endpoint.
    shafts = {}
    for hand in hands:
        if hand.get("mode") == "contour":
            continue
        pts = np.array(hand["points"])
        tips = pts[8::4]
        scale = max(np.ptp(pts, axis=0))
        for k, kind in kinds.items():
            if kind not in ("detail", "garment"):
                continue
            y, x = np.where(labels == k)
            if len(x) < 120:
                continue
            coords = np.column_stack([x, y])
            center = coords.mean(0)
            eig, axes = np.linalg.eigh(np.cov(coords.T))
            if eig[-1] < 8 * eig[0]:
                continue
            axis = axes[:, -1]
            if (tips.mean(0) - center) @ axis < 0:
                axis = -axis
            normal = np.array([-axis[1], axis[0]])
            along = (coords - center) @ axis
            half = np.percentile(abs((coords - center) @ normal), 75)
            if half < 3 or np.ptp(along) < 5 * half or half > 0.42 * scale:
                continue
            if np.ptp(along) > 3 * scale:
                continue
            end = along.max()
            t = (tips - center) @ axis - end
            if (
                np.count_nonzero(
                    (abs((tips - center) @ normal) < 1.45 * half)
                    & (t > -0.4 * scale)
                    & (t < 1.2 * scale)
                )
                < 2
            ):
                continue
            shafts[k] = (center, axis, normal, half, end, scale)
            hand["objectKey"] = int(k)
            break
    return shafts


def shaft_fill(local, shaft, visible, colors):
    center, axis, normal, half, end, scale = shaft
    yy, xx = np.indices(visible.shape, dtype="f")
    xx += local[1].start - center[0]
    yy += local[0].start - center[1]
    t = xx * axis[0] + yy * axis[1] - end
    side = xx * normal[0] + yy * normal[1]
    band = (abs(side) <= half) & (t > -0.4 * scale) & (t < scale)
    # Each transverse position samples the same stripe behind the last
    # visible edge, avoiding fingers and the background.
    inside = (visible > 0) & (t < -0.25 * scale)
    if not inside.any():
        inside = visible > 0
    _, idx = cv.distanceTransformWithLabels(
        np.uint8(~inside), cv.DIST_L2, 5, labelType=cv.DIST_LABEL_PIXEL
    )
    return band, colors[inside][idx - 1]


def strand_overlap(visible, occluder, radius, thin):
    # Only extend through another hair layer. For widely separated ends
    # connect facing components with a narrow stroke.
    distance = cv.distanceTransform(1 - visible, cv.DIST_L2, 5)
    if not thin:
        return occluder & (distance < radius * 3.8)
    from scipy.spatial import cKDTree

    n, cc, stats, _ = cv.connectedComponentsWithStats(visible)
    minimum = max(30, visible.sum() * 0.035)
    pieces = [np.argwhere(cc == i) for i in range(1, n) if stats[i, 4] > minimum]
    stroke = np.zeros_like(visible)
    for i, p in enumerate(pieces):
        tree = cKDTree(p)
        for q in pieces[:i]:
            dist, idx = tree.query(q)
            j = dist.argmin()
            if not 3 < dist[j] < radius * 10:
                continue
            a, b = p[idx[j]], q[j]
            delta = (b - a) / dist[j]

            def alignment(piece, end, direction):
                near = piece[np.linalg.norm(piece - end, axis=1) < radius * 2]
                vector = end - near.mean(0)
                return (vector @ direction) / max(1, np.linalg.norm(vector))

            if min(alignment(p, a, delta), alignment(q, b, -delta)) < 0.25:
                continue
            cv.line(
                stroke, tuple(a[::-1]), tuple(b[::-1]), 1, max(3, round(radius * 0.8))
            )
    return occluder & (stroke > 0)


def adaptive_layers(labels, scores, kinds, sem, hands, faces, folder):
    # Retain the pre-merge proposal IDs as a separate lossless review map.
    count = np.bincount(labels.ravel(), minlength=len(scores) + 1)
    total = count[1:].sum()
    active = [i for i in range(1, len(count)) if count[i]]
    report = {"mode": "fine", "before": len(active)}
    if (
        hands
        or faces
        or len(active) < 8
        or any(kinds.get(i) in ("lock", "strand", "skirt") for i in active)
    ):
        return report
    flat = np.count_nonzero((labels > 0) & (sem == 0)) > 0.49 * total
    fragmented = sum(kinds.get(i) == "hand" for i in active) >= 3
    if not (flat or fragmented):
        return report
    # A large baked-in backdrop or numerous skin fragments with no reliable
    # skeleton: keep articulated sleeves and head silhouettes independent.
    keep = []
    for i in active:
        kind = kinds.get(i)
        if (
            kind == "hair"
            and (count[i] < 0.14 * total or np.mean(sem[labels == i] == 3) > 0.5)
        ) or (kind == "sleeve" and count[i] > 0.05 * total):
            keep.append(i)
    if not keep or sum(count[i] for i in keep) > 0.65 * total:
        return report
    merged = [i for i in active if i not in keep]
    base = max(merged, key=lambda i: count[i])
    cv.imwrite(str(folder / "fine.png"), np.uint8(labels))
    report.update(
        mode="grouped",
        reason="backdrop" if flat else "fragmented",
        sourceMap="art/fine.png",
        merged=[int(i) for i in merged],
        sourceKinds={str(i): kinds.get(i, "detail") for i in active},
    )
    labels[np.isin(labels, merged)] = base
    kinds[base] = "base"
    scores[base - 1] = 0
    return report


def hair_support(kind, distance, radius, front_hair, aspect, score):
    # Heuristic evidence, not calibrated probabilities. Opposed endpoints
    # for wisps are already checked by strand_overlap.
    confidence = np.clip(1 - distance / (2.1 * radius), 0, 1)
    confidence += 0.15 * score + 0.24 * front_hair
    if kind == "wisp":
        confidence[front_hair] = 1
    if kind == "strand" or (kind == "hair" and aspect > 1.9):
        confidence += 0.35
        if aspect > 1.9 and score > 0.55:
            confidence += 0.33
    return np.minimum(confidence, 1)


def complete(img, fg, plate, labels, scores, folder, faces, kinds, hands, fusion=None):
    parents = subparts(img, labels, scores, kinds)
    bones, shafts = articulate(img, labels, scores, kinds, parents, hands)
    for k in shafts:
        kinds[k] = "held"
    if fusion:
        fusion.split_locks(labels, kinds, scores, parents)
        fusion.refine(img, labels, kinds, parents, bones, hands)
        fusion.contact(img, labels, kinds, scores, parents, bones, hands, shafts)
        if fusion.flow:
            if fusion.flow.net:
                for i in faces:
                    kinds[i] = "face"
            fusion.flow.split(labels, kinds, scores, parents)
    generator = None
    names = {
        "face": "面部",
        "hair": "头发",
        "hand": "手臂与手",
        "garment": "服装",
        "skirt": "裙摆",
        "sleeve": "袖与手臂",
        "strand": "侧发或飘带",
        "detail": "局部细节",
        "features": "五官",
        "finger": "独立手指",
        "fabric": "织物",
        "wisp": "细发束",
        "joint": "关节指段",
        "lock": "交叉发束",
        "base": "人物底层",
        "held": "握持物",
    }
    for i, (eye, _) in faces.items():
        kinds[i] = "face"
        kinds[eye] = "features"
    for i in range(1, len(scores) + 1):
        kinds.setdefault(i, "detail")

    # Broad layers behind small details. Long separated strips are good
    # candidates for rear hair or fabric. Preserve all visible assignments.
    h, w = fg.shape

    def depth(i):
        mask = np.uint8(labels == i)
        _x, _y, bw, bh = cv.boundingRect(mask)
        # Long strands along the silhouette tend to be behind the central
        # figure. Compact details and forehead fringe tend to be in front.
        area = mask.sum()
        border = cv.dilate(mask, np.ones((5, 5), np.uint8)) > mask
        exterior = np.count_nonzero(border & (fg == 0)) / max(1, border.sum())
        elongation = max(bw, bh) / max(1, min(bw, bh))
        # Face base should remain behind the fringe and eye islands.
        if i in faces:
            return 1000.0
        return (
            area**0.3
            * (1 + min(elongation, 5) * exterior)
            * (1.4 if scores[i - 1] == 0 and area > 0.05 * fg.sum() else 1)
        )

    order = occlusion_order(labels, range(1, len(scores) + 1), depth, kinds, faces)
    order = [i for i in order if np.any(labels == i)]
    # Thin flyaways pass behind the main lock. Finger roots overlap the
    # palm, so place these children behind without reversing sibling order.
    order = sorted(order, key=lambda i: {"wisp": -1, "finger": -1}.get(kinds[i], 0))
    order.sort(key=lambda i: {"base": -1, "joint": 2}.get(kinds[i], 0))
    # Reorder only sibling slots, preserving all unrelated ordering.
    for hand_index, hand in enumerate(hands):
        slots = [
            j for j, k in enumerate(order) if k in bones and bones[k][0] == hand_index
        ]

        def fingertip_depth(k, hand=hand):
            start = 1 + 4 * bones[k][1]
            return np.median(hand["relativeDepth"][start + 1 : start + 4])

        siblings = sorted([order[j] for j in slots], key=fingertip_depth, reverse=True)
        for j, k in zip(slots, siblings):
            order[j] = k
        if siblings:
            hand["backToFront"] = [bones[k][1] for k in siblings]
    # Leave a strip of proximal phalanx behind the palm so the root can
    # rotate without exposing the background. Keep props below all fingers.
    for parent in sorted({parents[k] for k in bones}):
        if parent in order and kinds.get(parent) == "hand":
            order.remove(parent)
            order.append(parent)
    # The transverse strip is in front of the shaft, below its palm.
    for hand in hands:
        strip = hand.get("stripKey")
        if strip in order:
            order.remove(strip)
            order.insert(order.index(parents[strip]), strip)
    for hand in hands:
        strip = hand.pop("stripKey", None)
        if strip in order:
            hand["contactLayerId"] = order.index(strip) + 2
        obj = hand.pop("objectKey", None)
        if obj in order and obj in shafts and hand.get("mode") == "joints":
            hand["objectLayerId"] = order.index(obj) + 2
    masks = [labels == i for i in order]
    remaining = fg.copy()
    radius = max(2, round(min(w, h) * 0.017))
    parts = []
    for index, (key, m) in enumerate(zip(order, masks)):
        if not m.any():
            continue
        remaining[m] = 0
        x, y, bw, bh = cv.boundingRect(m.astype("uint8"))
        # Bridge interruptions within a part; expand only under later layers.
        r = min(radius, max(2, round(min(bw, bh) * 0.1)))
        if (
            kinds[key] in ("strand", "hair", "skirt", "garment")
            and m.sum() > 0.04 * fg.sum()
        ):
            r = round(r * 1.45)
        if kinds[key] == "wisp":
            r = max(2, round(radius * 0.28))
        if kinds[key] == "finger":
            r = max(2, round(min(bw, bh) * 0.24))
        # Broad visible locks need less extra width than narrow slivers.
        if kinds[key] == "hair" and bh > 1.9 * bw and m.sum() / (bw * bh) < 0.26:
            r = round(1.7 * r)
        pad = round(max(bw, bh) * 0.5) if key in faces else r
        if key in shafts:
            pad = max(pad, round(shafts[key][-1] * 1.2))
        if kinds[key] == "hair" and bh > 1.9 * bw and m.sum() / (bw * bh) < 0.26:
            pad = max(pad, 4 * radius)
        local = np.s_[
            max(0, y - pad) : min(h, y + bh + pad),
            max(0, x - pad) : min(w, x + bw + pad),
        ]
        visible = np.uint8(m[local])
        distance = cv.distanceTransform(1 - visible, cv.DIST_L2, 5)
        span = min(max(bw, bh) // 3, 8 * radius)
        support = distance <= r
        # Complete interrupted contours behind foreground details. Pad so
        # morphological closing does not discard the ends at crop edges.
        shape = cv.copyMakeBorder(visible, span, span, span, span, cv.BORDER_CONSTANT)
        for kernel in [(1, 2 * span + 1), (2 * span + 1, 1)]:
            closed = cv.morphologyEx(
                shape,
                cv.MORPH_CLOSE,
                np.ones(kernel, np.uint8),
                borderType=cv.BORDER_CONSTANT,
                borderValue=0,
            )
            support |= (
                closed[span : span + visible.shape[0], span : span + visible.shape[1]]
                > 0
            )
        if kinds[key] == "wisp":
            support = distance <= r
        if kinds[key] in ("strand", "wisp", "hair") and bh > bw and bw * bh < 1500000:
            support |= bridge(visible, radius)
        if kinds[key] == "wisp":
            support |= strand_overlap(
                visible, labels[local] == parents[key], radius, True
            )
        if kinds[key] == "hair" and bh > 1.9 * bw and m.sum() / (bw * bh) < 0.26:
            others = [k for k in order[index + 1 :] if kinds[k] in ("hair", "lock")]
            if others:
                support |= strand_overlap(
                    visible, np.isin(labels[local], others), radius, False
                )
        if kinds[key] == "finger":
            support = (
                distance <= min(r, max(2, round(visible.sum() ** 0.5 * 0.2)))
            ) & (labels[local] == parents[key])
        if kinds[key] == "base":
            # A residual base can contain disjoint skin, costume and props.
            # Avoid extrapolating the entire frame between these fragments.
            support &= distance <= 0.82 * radius
        if key in faces:
            # Estimate a continuous forehead under the fringe. Restrict the
            # inferred oval to the silhouette and to actual occluders.
            center = (
                x + bw // 2 - local[1].start,
                y + round(0.4 * bh) - local[0].start,
            )
            oval = cv.ellipse(
                np.zeros_like(visible),
                center,
                (round(0.65 * bw), round(0.69 * bh)),
                0,
                0,
                360,
                1,
                -1,
            )
            support |= oval > 0
        if kinds[key] == "lock":
            support |= bridge(visible, radius)
            support &= distance < 3 * radius

        if key in shafts:
            band, stripes = shaft_fill(local, shafts[key], visible, img[local])
            support |= band
        if key in bones:
            hand, digit = bones[key]
            chain = np.array(hands[hand]["visibleChains"][str(digit)])
            path = np.zeros_like(visible)
            cv.polylines(
                path,
                [np.rint(chain - [local[1].start, local[0].start]).astype("i")],
                False,
                1,
                max(3, round(np.sqrt(visible.sum()) * 0.38)),
            )
            joint_area = (labels[local] == parents[key]) | np.isin(
                labels[local], [k for k, (h, _) in bones.items() if h == hand]
            )
            support = (path > 0) & (distance <= r * 2) & joint_area
        hidden = (remaining[local] > 0) & support
        review = None
        if kinds[key] in ("hair", "strand", "lock", "wisp"):
            hair_ids = [
                i
                for i in order[index + 1 :]
                if kinds[i] in ("hair", "lock", "strand", "wisp")
            ]
            confidence = hair_support(
                kinds[key],
                distance,
                radius,
                np.isin(labels[local], hair_ids),
                bh / bw,
                scores[key - 1],
            )
            rejected = hidden & (confidence < 0.57)
            hidden &= ~rejected
            review = {
                "rejected": int(rejected.sum()),
                "threshold": 0.57,
                "mean": round(float(confidence[hidden].mean()), 3)
                if hidden.any()
                else None,
            }
        match = trace = None
        if fusion:
            match = fusion.select(
                kinds[key],
                local,
                visible,
                img[local],
                distance,
                radius,
                hidden,
                remaining[local],
            )
            if kinds[key] in ("lock", "strand", "hair", "wisp"):
                trace = fusion.crossing(
                    visible,
                    np.isin(labels[local], hair_ids),
                    img[local],
                    radius,
                    hidden,
                    match[1] if match and match[0]["quality"] >= 0.65 else False,
                )
                if fusion.flow:
                    fusion.flow.bridge(
                        local, visible, np.isin(labels[local], hair_ids), hidden
                    )
                    if fusion.flow.net:
                        fusion.flow.net.occlusion(
                            local,
                            visible,
                            np.isin(labels[local], hair_ids),
                            hidden,
                            distance,
                            radius,
                            kinds[key],
                            key,
                        )
        alpha = np.uint8(m) * 255
        alpha[local][hidden] = 255
        # Fill solely from pixels of this part, never from an occluding layer.
        # Sample slightly inside the contour to avoid extending outline ink.
        colors = img[local]
        core = cv.erode(visible, np.ones((5, 5), np.uint8))
        if core.sum() < visible.sum() * 0.25:
            core = visible
        _, idx = cv.distanceTransformWithLabels(
            1 - core, cv.DIST_L2, 5, labelType=cv.DIST_LABEL_PIXEL
        )
        extrapolated = colors[core > 0][idx - 1]
        # Soft boundary only where the current composite is explained by
        # a mixture of the inferred underplate and nearby interior color.
        edge = (visible > 0) & (cv.erode(visible, np.ones((3, 3), np.uint8)) == 0)
        base = plate[local][edge].astype("f")
        contrast = extrapolated[edge].astype("f") - base
        pixel = colors[edge].astype("f") - base
        power = (contrast**2).sum(1)
        mix = np.clip((contrast * pixel).sum(1) / np.maximum(1, power), 0.03, 1)
        reliable = (power > 625) & (np.abs(pixel - contrast * mix[:, None]).max(1) < 8)
        alpha[local][edge] = np.where(reliable, np.rint(255 * mix), 255).astype("uint8")
        extrapolated = cv.GaussianBlur(extrapolated, (0, 0), max(1.0, r / 6))
        if key in faces:
            extrapolated[:] = faces[key][1]
        extension = None
        fill_method = "median" if key in faces else "extend"
        if (
            key not in faces
            and hidden.sum() > max(200, 0.002 * fg.sum())
            and visible.sum() > 0.025 * fg.sum()
            and kinds[key] not in ("detail", "features")
        ):
            if generator is None:
                generator = session("lama_fp32")
            extension = extrapolated
            extrapolated = generate(generator, extrapolated, hidden, r, colors, core)
            fill_method = "lama"
        if kinds[key] == "hair" and hidden.any():
            extrapolated = hair_tone(colors, core, hidden, extrapolated, distance, r)
        if kinds[key] == "finger":
            # Extend a clean strip from the proximal end only.
            interior = colors[core > 0]
            if len(interior):
                anchor = np.median(interior, axis=0)
                extrapolated[hidden] = np.rint(
                    0.65 * extrapolated[hidden] + 0.35 * anchor
                )
        if kinds[key] == "wisp":
            extrapolated[hidden] = np.median(colors[core > 0], axis=0)
            fill_method = "median"
        if key in shafts:
            extrapolated[hidden & band] = stripes[hidden & band]
            fill_method = "axis"
        if key in bones:
            extrapolated[hidden] = np.rint(
                0.7 * extrapolated[hidden] + 0.3 * np.median(colors[core > 0], axis=0)
            )
            fill_method = "joint"
        info = {}
        if match:
            info = fusion.blend(
                match, extrapolated, hidden, distance, radius, extension, kinds[key]
            )
            if info["generated"]:
                fill_method += "+layerdiff"
        if trace is not None:
            path, tint, added = trace
            review["bridged"] = added
            review["traced"] = int(path.sum())
            # Interpolate only plausible same-lock tones along a crossing.
            good = (
                path
                & (cv.absdiff(tint, extrapolated).max(2) < 45)
                & bool(match and match[0]["quality"] >= 0.65)
            )
            extrapolated[good] = np.rint(0.75 * extrapolated[good] + 0.25 * tint[good])
        if fusion and fusion.flow and key in fusion.flow.trunks:
            fusion.flow.tone(
                key,
                visible,
                np.isin(labels[local], hair_ids),
                colors,
                hidden,
                extrapolated,
            )
        overlaps = np.bincount(labels[local][hidden], minlength=len(scores) + 1)
        covered = [
            {"layerId": j + 2, "pixels": int(overlaps[k])}
            for j, k in enumerate(order)
            if overlaps[k]
        ]
        cv.imwrite(str(folder / f"{index}-under.png"), plate)
        cv.imwrite(str(folder / f"{index}-mask.png"), alpha)
        hidden_map = np.zeros_like(fg)
        hidden_map[local][hidden] = 255
        cv.imwrite(str(folder / f"{index}-fill.png"), hidden_map)
        plate[local][hidden] = extrapolated[hidden]
        plate[m] = img[m]
        side = "左" if x + bw / 2 < w * 0.4 else "右" if x + bw / 2 > w * 0.6 else "中"
        zone = "上" if y + bh / 2 < h * 0.4 else "下" if y + bh / 2 > h * 0.6 else "中"
        role = f"{side}{zone} · {names[kinds[key]]}候选"
        parts.append(
            {
                "index": index,
                "semantic": kinds[key],
                "jointChain": list(bones[key]) if key in bones else None,
                "parentLayerId": order.index(parents[key]) + 2
                if key in parents and parents[key] in order
                else None,
                "coveredBy": covered,
                **({"fusion": info} if info else {}),
                "fillConfidence": review,
                "fillMethod": fill_method if hidden.any() else "none",
                "name": f"{index + 1:02} {role}",
                "visible": int(m.sum()),
                "inferred": int(hidden.sum()),
                "supportScore": round(float(scores[key - 1]), 3),
            }
        )
    assert np.array_equal(plate[fg > 0], img[fg > 0])
    return parts


def main(folder):
    img = cv.imdecode(np.frombuffer(sys.stdin.buffer.read(), np.uint8), cv.IMREAD_COLOR)
    fg, plate, method = foreground(img)
    if fg.sum() < 256 or fg.mean() > 0.96:
        raise ValueError("Invalid silhouette")
    small = cv.resize(fg, (256, 256), interpolation=cv.INTER_NEAREST) > 0
    # Isolate the silhouette for the prompt encoder. Keep original pixels
    # for full-resolution boundary refinement, color and compositing.
    model_input = img.copy()
    if method == "vision":
        model_input[fg == 0] = 176
    candidates = proposals(model_input, small)
    labels, scores = partition(small, candidates)
    labels, scores, kinds = group(
        labels,
        small,
        scores,
        parse(model_input),
        cv.resize(img, (256, 256)),
        candidates,
    )
    labels = refine(img, fg, labels)
    sem = anime_parts(model_input)
    crossing(labels, kinds, scores, sem)
    hands = locate_hands(model_input)
    faces = details(img, labels, scores, kinds)
    granularity = adaptive_layers(labels, scores, kinds, sem, hands, faces, folder)
    fusion = None
    if sys.argv[2:] in (["hybrid"], ["hybrid-legacy"]):
        fusion = runpy.run_path(str(Path(__file__).with_name("hybrid.py")))["Fusion"](
            folder, fg.shape
        )
        fusion.flow = None
        if sys.argv[2] == "hybrid":
            fusion.flow = runpy.run_path(str(Path(__file__).with_name("hair-flow.py")))[
                "HairFlow"
            ](img)
            if (folder / "net.npy").exists():
                fusion.flow.net = runpy.run_path(
                    str(Path(__file__).with_name("strand-instances.py"))
                )["Instances"](folder, img, fusion.maps)
                fusion.flow.stats["net"] = fusion.flow.net.stats
            fusion.stats["hairFlow"] = fusion.flow.stats
    parts = complete(
        img, fg, plate, labels, scores, folder, faces, kinds, hands, fusion
    )
    if fusion and fusion.flow:
        fusion.flow.export(folder / "source")
    # A color key for manual review. Numbers are Scene layer IDs.
    preview = img.copy()
    for part in parts:
        idx = part["index"]
        full = cv.imread(str(folder / f"{idx}-mask.png"), 0)
        inferred = cv.imread(str(folder / f"{idx}-fill.png"), 0)
        mask = np.uint8((full > 0) & (inferred == 0))
        color = cv.cvtColor(
            np.uint8([[[(idx * 71) % 180, 190, 230]]]), cv.COLOR_HSV2BGR
        )[0, 0]
        preview[mask > 0] = np.rint(0.36 * img[mask > 0] + 0.64 * color)
        part["center"] = cv.minMaxLoc(cv.distanceTransform(mask, cv.DIST_L2, 5))[3]
    for i, part in enumerate(parts):
        text = str(i + 2)
        x, y = part.pop("center")
        pt = (max(0, x - 8), max(16, y + 6))
        for color, weight in [((10, 10, 10), 4), ((255, 255, 255), 1)]:
            cv.putText(
                preview,
                text,
                pt,
                cv.FONT_HERSHEY_SIMPLEX,
                0.56,
                color,
                weight,
                cv.LINE_AA,
            )
    cv.imwrite(str(folder / "overview.png"), preview)
    print(
        json.dumps(
            {
                "model": "hybrid-v1" if fusion else "sam2.1-hiera-tiny",
                **({"fusion": fusion.stats} if fusion else {}),
                "foreground": method,
                "parser": "segformer-b2-clothes+animeseg-v3",
                "hands": hands,
                "granularity": granularity,
                "handModel": "deepghs-v1-n+mediapipe-21",
                "proposals": len(candidates),
                "parts": parts,
            }
        )
    )


if __name__ == "__main__":
    main(Path(sys.argv[1]))
