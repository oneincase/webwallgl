"""Offline module comparison. Run with the isolated research environment."""

import ast
import hashlib
import json
import runpy
from pathlib import Path

import cv2
import numpy as np
import pandas as pd
from scipy.optimize import linear_sum_assignment
from skimage import color
from sklearn.cluster import MiniBatchKMeans

repos = Path("local-assets/wwl-research")
out = Path("docs/auto-parts-upstream")
out.mkdir(exist_ok=True)
load = runpy.run_path(str(Path(__file__).with_name("wwl-auto-score.py")))["load"]
# Execute only reviewed functions, excluding CUDA, UI and model imports.
api = {
    "np": np,
    "cv2": cv2,
    "pd": pd,
    "color": color,
    "MiniBatchKMeans": MiniBatchKMeans,
    "tqdm": lambda items: items,
}


def extract(rel, digest, names):
    data = (repos / rel).read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("Unreviewed upstream code: " + rel)
    tree = ast.parse(data)
    tree.body = [
        n
        for n in tree.body
        if isinstance(n, ast.FunctionDef) and n.name in names.split()
    ]
    if {n.name for n in tree.body} != set(names.split()):
        raise ValueError("Upstream function set mismatch")
    exec(compile(tree, rel, "exec"), api)  # noqa: S102 - pinned SHA-256 and reviewed function allowlist


extract(
    "layerdivider/ldivider/ld_convertor.py",
    "895bad46d5a5a40a9bf80b4d34b7ac9b10432c56aed6619e462338adafe614e0",
    "rgba2df df2rgba skimage_rgb2lab",
)
extract(
    "layerdivider/ldivider/ld_processor.py",
    "0fd3dfe2d35e4e8ceb6f6f1ee1bee135a76a0a3665b858c4185bacd82ac4a057",
    "calc_ciede get_mask fill_mean_color get_blur_cls get_cls_update get_color_dict get_update_df get_base",
)
extract(
    "see-through/common/utils/inference_utils.py",
    "2fae231694e50f8f49bd128ec9bda3324377cdfb32cb11e0b7bbab8272b4c972",
    "label_lr_split process_cuts part_lr_split",
)


def color_layers(img, fg):
    np.random.seed(42)
    s = 256 / max(fg.shape)
    small = cv2.resize(img, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
    rgba = cv2.cvtColor(small, cv2.COLOR_BGR2RGBA)
    frame = api["get_base"](
        rgba, 1, 10, 5, 5, None, None, None, None, None, bg_split=False
    )
    ids = pd.factorize(frame.label)[0].reshape(small.shape[:2]).astype("uint8") + 1
    return cv2.resize(ids, fg.shape[::-1], interpolation=cv2.INTER_NEAREST) * fg


def split_lr(img, owner, parts):
    result = owner.copy()
    k = len(parts)
    for i, part in enumerate(parts, 1):
        if part["semantic"] not in ("hair", "hand", "sleeve", "strand", "lock"):
            continue
        mask = owner == i
        # Transparent margin ensures upstream's largest component is background.
        rgba = cv2.cvtColor(img, cv2.COLOR_BGR2BGRA)
        rgba[:, :, 3] = mask * 255
        h, w = mask.shape
        info = {
            "mask": mask,
            "img": rgba,
            "depth": np.ones(mask.shape, "f"),
            "xyxy": (0, 0, w, h),
        }
        cut = api["part_lr_split"]("pair", info)
        if len(cut) != 2:
            continue
        result[mask] = 0
        k += 1
        for idx, sub in zip([i, k], cut.values()):
            x, y, u, v = sub["xyxy"]
            result[y:v, x:u][sub["img"][:, :, 3] > 0] = idx
    return result


def measure(a, b):
    n = int(b.max()) + 1
    table = np.bincount(
        (a.astype("i") * n + b).ravel(), minlength=(int(a.max()) + 1) * n
    ).reshape(-1, n)
    area = table.sum(1)[1:]
    inter = table[1:, 1:]
    iou = inter / np.maximum(1, area[:, None] + table.sum(0)[None, 1:] - inter)
    r, c = linear_sum_assignment(-iou)
    vals = iou[r, c]
    palette = np.full((n, 3), 100, np.uint8)
    palette[0] = [24, 20, 19]
    colors = np.random.default_rng(271).integers(
        50, 244, (len(area) + 1, 3), dtype="uint8"
    )
    palette[c[vals >= 0.1] + 1] = colors[r[vals >= 0.1] + 1]
    return {
        "weighted": float((area[r] * vals * (vals >= 0.1)).sum() / area.sum()),
        "above50": int((vals >= 0.5).sum()),
        "lost": int(((a > 0) & (b == 0)).sum()),
    }, palette[b]


def report(results):
    names = {
        "3396722575": "黄泉",
        "3463520581": "亚丝娜",
        "3195212886": "芙莉莲",
        "3655429099": "洛天依",
        "3243449890": "流萤",
        "2583870234": "雷电将军",
        "2583870234-painted": "雷电将军 · 原背景",
        "2816220722": "明日香",
        "3233141951": "红鸾樱落",
        "1522352870": "NARUTO",
        "1637712891": "Project Fiora",
    }
    labels = ["LayerDivider 颜色分组", "V5", "V5 + See-through 左右拆分"]
    primary = [v for k, v in results.items() if not k.endswith("-painted")]

    def row(name, values):
        return (
            "<tr><th>"
            + name
            + "</th>"
            + "".join(
                f"<td>{v['weighted']:.2%}　·　{v['above50']} 层</td>" for v in values
            )
            + "</tr>"
        )

    summary = [
        {
            "weighted": np.mean([v[i]["weighted"] for v in primary]),
            "above50": sum(v[i]["above50"] for v in primary),
        }
        for i in range(3)
    ]
    lost = sum(v[2]["lost"] - v[1]["lost"] for v in primary)
    html = (
        """<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GitHub 拆层模块实测</title>
<style>body{background:#111923;color:#edf4fe;max-width:1200px;margin:5vw auto;padding:0 4vw;font:16px/1.7 system-ui}a,b,small,tbody tr:first-child{color:#79e4c6}table{border-collapse:collapse;width:100%;white-space:nowrap;font-variant-numeric:tabular-nums}td,th{border-bottom:1px solid #314253;padding:9px;text-align:right}th:first-child{text-align:left}div{overflow:auto}img{width:100%;display:block;margin:1em auto}p{color:#bdd0e4}summary{cursor:pointer;padding:14px;background:#1c2c3b;margin-top:10px}section{display:grid;grid-template-columns:repeat(4,1fr);text-align:center}</style>
<small>WEBWALLGL　 /　 GitHub 模块实测</small><h1>从单张人物图到可见分层</h1>
<p>每格为可见面积加权 IoU 和达到 0.5 的层数。首行对不同工程等权平均，层数为合计。原背景复测不重复计入。均按原工程可见层一对一匹配，低于 0.1 记零。</p>
<div><table><thead><tr><th>工程</th>"""
        + "".join(f"<th>{s}</th>" for s in labels)
        + "</tr></thead><tbody>"
        + row("不同工程汇总", summary)
    )
    for key, values in results.items():
        html += row(names[key], values)
    html += f"""</tbody></table></div><h2>如何解读</h2>
<p><a href="https://github.com/mattyamonaca/layerdivider/tree/eed98a4653f96c138d33251bf45cf5bb1c1c67ed">LayerDivider</a> 只测 get_base 颜色分组，最长边 256，10 个初始颜色、1 轮合并，关闭背景拆分，回到原尺寸后套用 V5 前景。原项目主要按颜色分层，此处只测它与角色部件的一致程度。</p>
<p><a href="https://github.com/shitagaki-lab/see-through/tree/fc4440db7c076518e313f378e28b1504e9886a95">See-through</a> 只测 part_lr_split，将它应用于 V5 的发片、手臂和袖部可见遮罩。仅保留两块主连通域的处理使原工程前景多丢失 {lost:,} 像素。未运行扩散模型或伪深度网络。此表不评价生成式补绘。</p>
<h2>逐图对照</h2><p>点击展开。不同列中相同颜色代表匹配到同一原始图层。灰色表示未匹配。</p>"""
    for key in results:
        html += (
            f"<details><summary>{names[key]}</summary><section><b>输入</b>"
            + "".join(f"<b>{s}</b>" for s in labels)
            + f'</section><img src="{key}.png" alt="{names[key]}分层对照"></details>'
        )
    (out / "index.html").write_text(
        html + '<p><a href="scores.json">原始数据</a></p></html>'
    )


def main():
    results = {}
    for folder in sorted(Path("docs").glob("auto-parts-*-v5/[0-9]*")):
        if not folder.is_dir():
            continue
        img = cv2.imread(str(folder / "input.png"))
        info = json.loads((folder / "prediction/analysis.json").read_text())
        assert (
            hashlib.sha256((folder / "input.png").read_bytes()).hexdigest()
            == info["inputSha256"]
        )
        _, owner, _ = load(folder, False, img.shape[:2])
        fg = owner > 0
        layers = [color_layers(img, fg), owner, split_lr(img, owner, info["parts"])]
        _, gt, _ = load(folder, True, fg.shape)
        scores, views = zip(*(measure(gt, b) for b in layers))
        assert (
            abs(
                scores[1]["weighted"]
                - json.loads((folder / "score.json").read_text())["weightedIoU"]
            )
            < 1e-7
        )
        results[folder.name] = scores
        print(folder.name, [round(d["weighted"], 3) for d in scores], flush=True)
        tile = np.hstack([img, *views])
        cv2.imwrite(
            str(out / (folder.name + ".png")),
            cv2.resize(tile, None, fx=0.31, fy=0.31, interpolation=cv2.INTER_AREA),
        )
        (out / "scores.json").write_text(json.dumps(results, indent=2))

    report(results)


if __name__ == "__main__":
    main()
