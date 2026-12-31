"""Opt-in Apple Silicon installation. No artwork or prompts leave this machine."""

import argparse
import hashlib
import json
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOME = ROOT / "local-assets/wwl-research"
REVISION = "fc4440db7c076518e313f378e28b1504e9886a95"
MODELS = json.loads((ROOT / "scripts/lib/see-through-models.json").read_text())
PACKAGES = [
    "torch==2.8.0",
    "torchvision==0.23.0",
    "transformers==5.0.0",
    "diffusers==0.37.0",
    "accelerate==1.13.0",
    "numpy==2.2.6",
    "opencv-python-headless==5.1.0.95",
    "pillow==13.0.0",
    "einops==0.8.2",
    "kornia==0.10.0",
    "omegaconf==2.4.0",
    "scipy==1.18.1",
    "matplotlib==3.11.2",
    "timm==1.0.32",
    "simple-parsing==0.1.10",
    "scikit-image==0.26.0",
    "psd-tools==1.29.0",
    "pycocotools==2.0.11",
    "requests==2.34.2",
    "safetensors==0.8.0",
    "huggingface-hub==1.33.0",
]


def cmd(*args):
    subprocess.run(args, cwd=HOME, check=True)


def verify(path, size, digest):
    if path.stat().st_size != size:
        raise ValueError(f"Wrong size: {path}")
    sha = hashlib.sha256()
    with path.open("rb") as src:
        for chunk in iter(lambda: src.read(4 * 1024 * 1024), b""):
            sha.update(chunk)
    if sha.hexdigest() != digest:
        raise ValueError(f"SHA-256 mismatch: {path}")


def fetch(item):
    tag, name, check_only = item
    model = MODELS[tag]
    size, digest = model["files"][name]
    final = HOME / "weights" / tag / name
    if final.exists() or check_only:
        verify(final, size, digest)
        return
    final.parent.mkdir(parents=True, exist_ok=True)
    partial = final.with_suffix(final.suffix + ".download")
    url = f"https://huggingface.co/{model['repo']}/resolve/{model['revision']}/{name}"
    if not partial.exists() or partial.stat().st_size < size:
        cmd(
            "curl",
            "--fail",
            "--location",
            "--silent",
            "--show-error",
            "--retry",
            "4",
            "--continue-at",
            "-",
            "--output",
            partial,
            url,
        )
    verify(partial, size, digest)
    partial.rename(final)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="Verify files offline")
    opts = parser.parse_args()
    HOME.mkdir(parents=True, exist_ok=True)
    python = HOME / "st-env/bin/python"
    if not opts.check:
        if not (HOME / "see-through").exists():
            cmd(
                "git",
                "clone",
                "--no-checkout",
                "https://github.com/shitagaki-lab/see-through.git",
                "see-through",
            )
            cmd("git", "-C", "see-through", "checkout", "--detach", REVISION)
        if not python.exists():
            cmd("uv", "venv", "--python", "3.12", "st-env")
        cmd("uv", "pip", "install", "--python", python, *PACKAGES)
    if (
        subprocess.check_output(
            ["git", "-C", "see-through", "rev-parse", "HEAD"], cwd=HOME, text=True
        ).strip()
        != REVISION
    ):
        raise ValueError("Expected See-through commit " + REVISION)
    cmd("git", "-C", "see-through", "diff", "--exit-code", "HEAD", "--", "common")
    cmd(
        python,
        "-I",
        "-c",
        "import torch; print('MPS available',torch.backends.mps.is_available())",
    )
    jobs = [
        (tag, name, opts.check)
        for tag, model in MODELS.items()
        for name in model["files"]
    ]
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(fetch, jobs))
    print("See-through verified", len(jobs), "files")


if __name__ == "__main__":
    main()
