"""Exercise the memory adapter separately from the large model download."""

import runpy
import unittest
from pathlib import Path

import torch

worker = runpy.run_path(
    str(Path(__file__).resolve().parents[2] / "tools/wwl/see-through.py")
)


class MetalAdapterTests(unittest.TestCase):
    def test_packed_projection(self):
        torch.manual_seed(12)
        net = torch.nn.Sequential(
            torch.nn.Sequential(torch.nn.Linear(256, 256)),
            torch.nn.Linear(256, 16, bias=False),
        )
        with torch.inference_mode():
            net[0][0].weight[0].zero_()
            x = torch.randn((13, 256))
            expected = net(x)
            worker["compact_linears"](net, "cpu", torch.float32)
            self.assertEqual(net[0][0].codes.dtype, torch.int8)
            self.assertTrue((net[0][0].weight[0] == 0).all())
            self.assertIsInstance(net[1], torch.nn.Linear)
            self.assertLess(float((net(x) - expected).abs().max()), 0.015)

    def test_identity_augmentation(self):
        class Decoder:
            def estimate_single_pass(self, pixel, latent, rgb_cond=None):
                return pixel + latent

        model = Decoder()
        worker["single_view"](model)
        data = torch.randn(1, 4, 32, 32)
        expected = torch.median(torch.stack([data.clamp(0, 1)]), dim=0).values
        torch.testing.assert_close(model.estimate_augmented(data, 0), expected)


if __name__ == "__main__":
    unittest.main()
