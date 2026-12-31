"""Model and geometry invariants on synthetic hair, no wallpaper library."""

import runpy
import unittest
from pathlib import Path

import numpy as np

api = runpy.run_path(
    str(Path(__file__).resolve().parents[2] / "tools/wwl/hair-flow.py")
)
Flow = api["HairFlow"]


class HairTest(unittest.TestCase):
    def test_orientation_is_signless(self):
        im = np.zeros((60, 60, 3), np.uint8)
        im[:, 30:] = 225
        d = api["field"](im)
        self.assertLess(d[30, 30, 0], -0.95)
        np.testing.assert_allclose(api["field"](225 - im), d, atol=1e-6)
        self.assertGreater(api["field"](im.transpose(1, 0, 2))[30, 30, 0], 0.95)

    def test_affinity_and_symmetry(self):
        img = np.full((64, 80, 3), 190, np.uint8)
        img[:, 39:43] = 20
        flow = Flow(img)
        a = np.array([[30, 30], [30, 30]])
        b = np.array([[50, 30], [30, 50]])
        x = api["features"](img, flow.flow, a, b)
        rev = api["features"](img, flow.flow, b, a)
        np.testing.assert_allclose(x, rev, atol=1e-5)
        p = api["predict"](flow.model, x)
        self.assertGreater(p[0], p[1])

    def test_curve_only_under_occluder(self):
        frame = np.full((80, 140, 3), 150, np.uint8)
        mask = np.zeros(frame.shape[:2], np.uint8)
        mask[35:44, 8:56] = 1
        mask[35:44, 82:132] = 1
        front = np.zeros_like(mask, bool)
        front[:, 56:82] = True
        hidden = np.zeros_like(front)
        flow = Flow(frame)
        flow.bridge(np.s_[:, :], mask, front, hidden)
        self.assertGreater(hidden.sum(), 0)
        self.assertFalse((hidden & ~front).any())
        front[:, 67:70] = False
        hidden[:] = False
        flow.bridge(np.s_[:, :], mask, front, hidden)
        self.assertFalse(hidden.any())

    def test_layer_limit(self):
        im = np.full((128, 128, 3), 128, np.uint8)
        labels = np.ones((128, 128), int)
        flow = Flow(im)
        flow.split(labels, {1: "lock"}, [1] * 32, {})
        self.assertEqual(flow.stats["splits"], 0)
        np.testing.assert_array_equal(labels, 1)


if __name__ == "__main__":
    unittest.main()
