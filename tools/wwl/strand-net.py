"""Local multi-task U-Net. Training is explicit and never runs in inference."""

import json
import sys
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from safetensors.torch import load_file, save_file
from torch import nn

BASE = Path(__file__).resolve().parents[2] / "local-assets/wwl-auto/hair-net"


def block(c, n):
    return nn.Sequential(
        nn.Conv2d(c, n, 3, padding=1, bias=False),
        nn.BatchNorm2d(n),
        nn.SiLU(),
        nn.Conv2d(n, n, 3, padding=1, bias=False),
        nn.BatchNorm2d(n),
        nn.SiLU(),
    )


class StrandNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.a = block(4, 12)
        self.b = block(12, 24)
        self.c = block(24, 32)
        self.d = block(32, 48)
        self.u = block(80, 32)
        self.v = block(56, 20)
        self.w = block(32, 12)
        self.head = nn.Conv2d(12, 9, 1)

    def forward(self, x):
        def up(x, skip):
            return torch.cat([F.interpolate(x, scale_factor=2), skip], 1)

        gray = x.mean(1, keepdim=True)
        a = self.a(
            torch.cat(
                [
                    x * 2 - 1,
                    4 * (gray - F.avg_pool2d(gray, 7, 1, 3, count_include_pad=False)),
                ],
                1,
            )
        )
        b = self.b(F.max_pool2d(a, 2))
        c = self.c(F.max_pool2d(b, 2))
        d = self.d(F.max_pool2d(c, 2))
        return self.head(self.w(up(self.v(up(self.u(up(d, c)), b)), a)))


def train(steps):
    torch.manual_seed(881)
    torch.set_num_threads(4)
    rng = np.random.default_rng(881)
    patches = np.load(BASE / "patches.npy", mmap_mode="r")
    model = StrandNet().to(memory_format=torch.channels_last)
    opt = torch.optim.AdamW(model.parameters(), lr=0.003)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=0.00015)
    weights = torch.tensor([1, 4, 0, 0, 32, 32, 9, 6, 6]).view(1, -1, 1, 1)
    history = []
    for step in range(steps):
        batch = (
            torch.from_numpy(patches[rng.integers(len(patches), size=5)])
            .float()
            .permute(0, 3, 1, 2)
        )
        x, y = batch[:, :3], batch[:, 3:]
        x = (
            x * torch.empty(5, 1, 1, 1).uniform_(0.75, 1.2)
            + torch.empty(5, 3, 1, 1).uniform_(-0.13, 0.13)
        ).clamp(0, 1)
        if rng.random() < 0.5:
            x, y = x.flip(3), y.flip(3)
            y[:, 3].neg_()
            y[:, 8] = y[:, 8].roll(-6, 2)
            y[:, 8, :, -6:] = -1
        out = model(x)
        valid = (y >= 0).float()
        valid[:, 2:4] = 0
        lossmap = F.binary_cross_entropy_with_logits(
            out, y.clamp(0, 1), pos_weight=weights, reduction="none"
        )
        cls = (valid * lossmap).sum((0, 2, 3)) / valid.sum((0, 2, 3)).clamp_min(1)
        axis = y[:, 2:4]
        keep = axis.square().sum(1) > 0.25
        direction = (
            (out[:, 2:4].tanh() - axis).square().sum(1) * keep
        ).sum() / keep.sum().clamp_min(1)
        loss = cls.sum() + direction
        opt.zero_grad(set_to_none=True)
        loss.backward()
        opt.step()
        schedule.step()
        if step % 100 == 0 or step == steps - 1:
            history.append(
                [
                    step,
                    float(loss.detach()),
                    float(direction.detach()),
                    *cls.detach().tolist(),
                ]
            )
            print(step, history[-1][1:3], flush=True)
    save_file(
        {k: v.contiguous() for k, v in model.state_dict().items()},
        BASE / "model.safetensors",
    )
    (BASE / "loss.json").write_text(json.dumps(history))


def infer(folder):
    import cv2 as cv

    torch.set_num_threads(3)
    model = StrandNet()
    model.load_state_dict(load_file(BASE / "model.safetensors"))
    model.eval()
    im = cv.imread(str(folder / "source.png"))
    h, w = im.shape[:2]
    size = tuple(max(8, round(i * 768 / max(w, h) / 8) * 8) for i in (w, h))
    x = (
        torch.from_numpy(
            cv.resize(im, size, interpolation=cv.INTER_AREA)[:, :, ::-1].copy()
        )
        .float()
        .permute(2, 0, 1)[None]
        / 255
    )
    with torch.inference_mode():
        z = model(x)
        p = z.sigmoid()
        p[:, 2:4] = z[:, 2:4].tanh()
    np.save(folder / "net.npy", p[0].permute(1, 2, 0).numpy())


if __name__ == "__main__":
    if sys.argv[1] == "train":
        train(int(sys.argv[2]))
    elif sys.argv[1] == "infer":
        infer(Path(sys.argv[2]))
    else:
        raise ValueError("train or infer")
