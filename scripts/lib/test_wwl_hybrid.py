"""Small synthetic masks exercising semantic fusion without model weights."""

import runpy
import unittest
from pathlib import Path

import numpy as np

Fusion = runpy.run_path(
    str(Path(__file__).resolve().parents[2] / "tools/wwl/hybrid.py")
)["Fusion"]


class FusionTests(unittest.TestCase):
    def setUp(self):
        self.f = Fusion.__new__(Fusion)
        self.img = np.full((12, 18, 3), 160, np.uint8)
        self.rgba = np.full((12, 18, 4), 255, np.uint8)
        self.rgba[:, :, :3] = 160
        self.z = np.full((12, 18), 150, np.uint8)
        self.f.maps = {"front hair": (self.rgba, self.z)}
        self.f.stats = {"generated": 0, "rejected": 0, "extended": 0, "hairPixels": 0}
        self.dist = np.broadcast_to(np.maximum(0, np.arange(18) - 6), (12, 18))
        self.mask = np.uint8(self.dist == 0)
        self.hidden = self.dist > 0

    def match(self, kind):
        return self.f.select(
            kind,
            np.s_[:, :],
            self.mask,
            self.img,
            self.dist,
            5,
            self.hidden,
            self.dist > 0,
        )

    def test_conflict_preserves_joints_and_original(self):
        for kind in ("held", "joint", "finger", "hand"):
            self.assertIsNone(self.match(kind))
        self.rgba[:, :, :3] = 30
        self.assertIsNone(self.match("lock"))
        np.testing.assert_array_equal(self.hidden, self.dist > 0)

    def test_depth_rejection_and_color_gate(self):
        self.z[:, 12:] = 10
        self.rgba[:, 10, :3] = 240
        self.rgba[:, 11, :3] = 185
        match = self.match("wisp")
        self.assertEqual(self.f.stats["rejected"], 72)
        self.assertFalse(self.hidden[:, 12:].any())
        info = self.f.blend(match, self.img, self.hidden, self.dist, 5)
        self.assertEqual(info["generated"], 12)
        self.assertTrue((self.img[:, 11] > 160).all())
        np.testing.assert_array_equal(self.img[:, :11], 160)
        np.testing.assert_array_equal(self.img[:, 12:], 160)

    def test_cast_shadow_requires_connected_occluder(self):
        mask = np.zeros((100, 24), np.uint8)
        mask[:, 1:3] = 1
        mask[:2, 20] = 1
        colors = np.full((100, 24, 3), 225, np.uint8)
        rgba = np.full((100, 24, 4), 255, np.uint8)
        rgba[:, :, :3] = colors
        rgba[60:, :, :3] = [175, 155, 150]
        self.f.maps = {"back hair": (rgba, np.full_like(mask, 140))}
        distance = np.broadcast_to(np.maximum(0, np.arange(24) - 2), mask.shape)
        hidden = np.zeros_like(mask, bool)
        hidden[65:69, 3:5] = True
        remaining = hidden.copy()
        remaining[65:69, 5:9] = True
        remaining[80:85, 6:9] = True
        match = self.f.select(
            "hair", np.s_[:, :], mask, colors, distance, 4, hidden, remaining
        )
        self.assertEqual(match[0]["extended"], 16)
        self.assertFalse(hidden[80:].any())
        self.assertFalse((hidden & ~remaining).any())

    def test_independent_lock_and_narrow_neck(self):
        labels = np.zeros((400, 400), np.int32)
        labels[60:200, 120:185] = 1
        labels[200:210, 154:158] = 1
        labels[210:300, 143:169] = 1
        labels[85:135, 30:50] = 1
        original = labels.copy()
        self.f.maps["front hair"] = (
            np.full((400, 400, 4), 255, np.uint8),
            np.zeros_like(labels),
        )
        parents = {}
        scores = [0.82]
        self.f.split_locks(labels, {1: "lock"}, scores, parents)
        self.assertEqual(len(scores), 3)
        self.assertEqual(parents, {2: 1, 3: 1})
        self.assertEqual(len({labels[100, 40], labels[100, 150], labels[250, 150]}), 3)
        np.testing.assert_array_equal(labels > 0, original > 0)
        self.f.split_locks(original, {1: "lock"}, [0.8] * 32, {})
        self.assertEqual(original.max(), 1)

    def test_grip_preserved(self):
        labels = np.where(self.mask, 1, 2)
        saved = labels.copy()
        self.f.refine(
            self.img,
            labels,
            {1: "joint", 2: "held"},
            {1: 2},
            {1: (0, 1)},
            [{"mode": "joints", "digitMethod": "grip"}],
        )
        np.testing.assert_array_equal(labels, saved)

    def test_crossing_requires_continuous_cover_and_matching_pigment(self):
        v = np.ones((24, 38), np.uint8)
        v[:, 12:24] = 0
        front = v == 0
        img = np.full((24, 38, 3), 80, np.uint8)
        hole = np.zeros_like(front)
        for transpose in [False, True]:
            a, b, c = (
                (v.T, front.T, img.swapaxes(0, 1)) if transpose else (v, front, img)
            )
            m = np.zeros_like(b)
            path, tint, new = self.f.crossing(a, b, c, 4, m, b)
            self.assertGreater(new, 0)
            self.assertFalse(np.any(m & ~b))
            np.testing.assert_array_equal(tint[path], 80)
            self.assertEqual(self.f.crossing(a, b, c, 4, m, b)[2], 0)
        self.assertEqual(self.f.crossing(v, front, img, 4, hole, False)[2], 0)
        img[:, 24:] = 200
        self.assertEqual(self.f.crossing(v, front, img, 4, hole, front)[2], 0)
        img[:] = 80
        front[:, 16] = False
        self.assertEqual(self.f.crossing(v, front, img, 4, hole, front)[2], 0)

    def test_three_way_consensus(self):
        match = self.match("garment")
        self.assertIsNone(match)
        match = self.match("lock")
        estimate = self.img.copy()
        estimate[self.hidden] = 205
        info = self.f.blend(
            match, estimate, self.hidden, self.dist, 5, self.img, "lock"
        )
        self.assertGreater(info["fallback"], 0)
        np.testing.assert_array_equal(estimate[:, 7:11], 160)
        np.testing.assert_array_equal(estimate[:, 11:12], 205)
        np.testing.assert_array_equal(estimate[:, :7], 160)

    def test_cross_grip_keeps_shaft_and_siblings(self):
        img = np.full((120, 120, 3), [150, 130, 190], np.uint8)
        labels = np.zeros(img.shape[:2], np.int32)
        labels[15:85, 56:65] = 1
        labels[85:100, 42:91] = 2
        labels[65:110, 15:43] = 2
        for j in range(3):
            labels[30 + 12 * j : 38 + 12 * j, 67:85] = 3 + j
        old = labels.copy()
        points = np.tile([80.0, 55.0], (21, 1))
        points[0] = [50, 92]
        points[5] = [88, 32]
        points[17] = [88, 80]
        hand = {
            "points": points.tolist(),
            "score": 0.88,
            "objectKey": 1,
            "digitMethod": "grip",
        }
        shafts = {
            1: (
                np.array([60.0, 50.0]),
                np.array([0.0, 1.0]),
                np.array([-1.0, 0.0]),
                7,
                30,
                70,
            )
        }
        parents = {3: 2, 4: 2, 5: 2}
        kinds = {1: "held", 2: "hand", 3: "joint", 4: "joint", 5: "joint"}
        self.f.stats["digitPixels"] = 0
        self.f.contact(
            img,
            labels,
            kinds,
            [0.8] * 5,
            parents,
            {3: (0, 1), 4: (0, 2), 5: (0, 3)},
            [hand],
            shafts,
        )
        self.assertEqual(hand["cropScale"], 3)
        self.assertEqual(kinds[hand["stripKey"]], "finger")
        self.assertEqual(parents[hand["stripKey"]], 2)
        np.testing.assert_array_equal(labels[old != 2], old[old != 2])

    def test_sibling_strands_stay_distinct(self):
        self.f.maps["back hair"] = (self.rgba.copy(), self.z.copy())
        labels = np.where(self.mask, 1, 2)
        saved = labels.copy()
        self.f.refine(self.img, labels, {1: "wisp", 2: "lock"}, {}, {}, [])
        np.testing.assert_array_equal(labels, saved)


if __name__ == "__main__":
    unittest.main()
