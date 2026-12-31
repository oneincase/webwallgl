"""Run the pinned upstream networks offline in separate processes."""

import argparse
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RESEARCH = ROOT / "local-assets/wwl-research"


def single_view(decoder):
    # Pinned upstream breaks after the first (untransformed) view. The
    # median of its singleton stack is identical, but MPS aborts on 5D sort.
    def estimate(pixel, latent, rgb_cond=None):
        return decoder.estimate_single_pass(pixel, latent, rgb_cond=rgb_cond).clip(0, 1)

    decoder.estimate_augmented = estimate


def compact_linears(net, device, dtype):
    # Frozen inference only. Quantize each output channel independently on
    # CPU, then reconstruct just the current projection on Metal.
    import torch

    class PackedLinear(torch.nn.Module):
        def __init__(self, layer):
            super().__init__()
            self.in_features = layer.in_features
            self.out_features = layer.out_features
            self.bias = layer.bias
            w = layer.weight.detach().to(dtype=torch.float32, copy=True)
            scale = w.abs().amax(1, keepdim=True).clamp_min(1e-6) / 127
            self.register_buffer(
                "codes",
                w.div_(scale)
                .round_()
                .clamp_(-127, 127)
                .to(device=device, dtype=torch.int8),
            )
            self.register_buffer("scale", scale.to(device=device, dtype=dtype))

        @property
        def weight(self):
            return self.codes.to(self.scale.dtype) * self.scale

        def forward(self, x):
            return torch.nn.functional.linear(x, self.weight, self.bias)

    def pack(parent):
        for name, layer in list(parent.named_children()):
            if type(layer) is torch.nn.Linear and layer.weight.numel() >= 256 * 256:
                setattr(parent, name, PackedLinear(layer))
            else:
                pack(layer)

    pack(net)


def run(stage, source, size, steps, device, seed):
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
    sys.path.insert(0, str(RESEARCH / "see-through/common"))
    import torch
    from utils import inference_utils as engine

    torch.set_num_threads(4)
    engine.seed_everything(seed)
    weights = str(RESEARCH / "weights" / stage)
    dtype = torch.bfloat16 if device != "cpu" else torch.float32
    opts = {"torch_dtype": dtype, "local_files_only": True, "use_safetensors": True}
    params = {
        "seed": seed,
        "save_dir": str(source.parent),
        "resolution": size,
        "num_inference_steps": steps,
    }
    with torch.inference_mode():
        net = engine.UNetFrameConditionModel.from_pretrained(
            weights, subfolder="unet", **opts
        )
        if stage == "layer":
            transparent = engine.TransparentVAE.from_pretrained(
                weights, subfolder="trans_vae", **opts
            )
            if device == "mps":
                single_view(transparent.decoder)
            pipe = engine.KDiffusionStableDiffusionXLPipeline.from_pretrained(
                weights, unet=net, trans_vae=transparent, scheduler=None, **opts
            )
            # Cache the two prompt sets before placing the large UNet on Metal.
            pipe.cache_tag_embeds()
            if device == "mps":
                compact_linears(net, device, dtype)
                print("Packed linear weights", flush=True)
            for model in (pipe.vae, pipe.trans_vae, pipe.unet):
                model.to(device=device, dtype=dtype)
            engine.layerdiff_pipeline = pipe
            engine.apply_layerdiff(
                str(source), weights, cache_tag_embeds=False, **params
            )
        else:
            pipe = engine.MarigoldDepthPipeline.from_pretrained(
                weights, unet=net, **opts
            )
            pipe.to(device=device, dtype=dtype)
            engine.marigold_pipeline = pipe
            engine.apply_marigold(str(source), weights, **params)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("stage", choices=["layer", "depth"])
    parser.add_argument("source", type=Path)
    parser.add_argument("--size", type=int, default=384)
    parser.add_argument("--steps", type=int, required=True)
    parser.add_argument("--device", choices=["mps", "cuda", "cpu"], default="mps")
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    if args.size % 64 or not 256 <= args.size <= 1280 or not 1 <= args.steps <= 100:
        parser.error("Expected a multiple of 64 in [256,1280] and 1–100 steps")
    # A second concurrent model can exceed the shared Metal working set.
    from contextlib import nullcontext

    lock = nullcontext()
    if args.device == "mps":
        import fcntl

        lock = (RESEARCH / ".mps.lock").open("a")
    with lock as fh:
        if fh:
            fcntl.flock(fh, fcntl.LOCK_EX)
        run(
            args.stage,
            args.source.resolve(strict=True),
            args.size,
            args.steps,
            args.device,
            args.seed,
        )
