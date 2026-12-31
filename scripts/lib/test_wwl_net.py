import runpy
import tempfile
import unittest
from pathlib import Path

import numpy as np

here = Path(__file__).resolve().parent
data = runpy.run_path(str(here / "wwl-net-data.py"))
Instances = runpy.run_path(str(here.parents[1] / "tools/wwl/strand-instances.py"))[
    "Instances"
]


class NeuralTest(unittest.TestCase):
    def test_same_color_crossing(self):
        a = np.zeros((128, 128), bool)
        a[50:75, 10:118] = True
        b = a.T.copy()
        o = np.where(b, 2, a).astype("uint8")
        t = data["target"](o, a & b, [(1, a), (2, b)])
        self.assertEqual(t[60, 60, 1], 1)
        self.assertEqual(t[60, 47, 8], 1)
        self.assertEqual(t[60, 30, 8], 0)
        self.assertEqual(t[60, 60, 6], 0)
        self.assertGreater(t[60, 30, 2], 0.8)
        self.assertLess(t[60, 60, 2], -0.8)
        self.assertGreater(t[:, :, 4].max(), 0.8)
        self.assertGreater(t[:, :, 5].max(), 0.8)

    def test_bad_tensor(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            np.save(path / "net.npy", np.full((16, 16, 9), np.nan))
            with self.assertRaises(ValueError):
                Instances(path, np.zeros((16, 16, 3)), {})

    def test_new_cut_has_small_margin_even_without_front_hair(self):
        net = Instances.__new__(Instances)
        net.split_keys = {1, 2}
        net.stats = {"extended": 0, "rejected": 0}
        distance = np.arange(10)[None, :]
        front = np.zeros_like(distance, bool)
        for key in (1, 2):
            hole = distance > 0
            net.occlusion(np.s_[:, :], ~hole, front, hole, distance, 10, "lock", key)
            self.assertEqual(hole.sum(), 4)
        self.assertEqual(net.stats["rejected"], 10)

    def test_hidden_stays_on_front(self):
        net = Instances.__new__(Instances)
        net.p = np.ones((48, 48, 9), "f")
        net.stats = {"extended": 0, "rejected": 0}
        front = np.zeros((48, 48), bool)
        front[:, 20:] = True
        hole = np.zeros_like(front)
        hole[:, 20] = True
        net.occlusion(np.s_[:, :], ~front, front, hole, np.ones_like(hole), 4, "lock")
        self.assertTrue(net.stats["extended"] > 0)
        self.assertFalse((hole & ~front).any())


if __name__ == "__main__":
    unittest.main()
