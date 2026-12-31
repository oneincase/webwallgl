"""Geometry regression checks. No model weights or user artwork required."""

import runpy
import unittest
from pathlib import Path

import numpy as np

worker = runpy.run_path(
    str(Path(__file__).resolve().parents[2] / "tools/wwl/auto-parts.py")
)


class DetailTests(unittest.TestCase):
    def test_palette_only_for_parallel_unoccupied_hand(self):
        # A cool glove that the original warm-skin filter would reject.
        img = np.full((100, 130, 3), [150, 105, 80], np.uint8)
        region = np.zeros(img.shape[:2], bool)
        region[24:73, 35:108] = True
        pts = np.float32(
            [[6, 50]]
            + [[x, y] for y in (68, 55, 47, 39, 31) for x in (48, 68, 86, 102)]
        )
        review = {}
        digits = worker["digit_masks"](img, region, pts, False, review)
        self.assertEqual(review["digitMethod"], "palette")
        self.assertGreaterEqual(len(digits), 3)
        coverage = sum(m.astype(int) for _, m in digits)
        self.assertFalse((coverage > 1).any())
        self.assertFalse(coverage[~region].any())
        worker["digit_masks"](img, region, pts, True, review)
        self.assertEqual(review["digitMethod"], "grip")

    def test_ink_assignment(self):
        # Two paths leak across an ink gap. Recover the two whole islands.
        img = np.full((40, 60, 3), 180, np.uint8)
        y, x = np.indices(img.shape[:2])
        skin = (x > 5) & (x < 50) & (((y >= 5) & (y <= 14)) | ((y >= 17) & (y <= 26)))
        parts = [(0, skin & (y <= 18)), (1, skin & (y > 18))]
        fields = [abs(y - 11), abs(y - 21)]
        masks = dict(worker["ink_digits"](img, skin, parts, fields, 6))
        self.assertTrue(masks[1][17, 20])
        self.assertFalse((masks[0] & masks[1]).any())
        self.assertTrue(np.array_equal(masks[0] | masks[1], skin))

    def test_grouping_reversible(self):
        import tempfile

        import cv2 as cv

        labels = np.tile(np.arange(1, 11, dtype=np.uint8), (80, 1))
        source = labels.copy()
        scores = [0.9] * 10
        kinds = {1: "hair", 2: "sleeve"}
        sem = np.zeros_like(labels)
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            group = worker["adaptive_layers"]
            self.assertEqual(
                group(labels, scores, kinds, sem, [{}], {}, folder)["mode"], "fine"
            )
            info = group(labels, scores, kinds, sem, [], {}, folder)
            self.assertEqual(info["mode"], "grouped")
            self.assertEqual(len(np.unique(labels)), 3)
            self.assertTrue(
                np.array_equal(source, cv.imread(str(folder / "fine.png"), 0))
            )

    def test_deep_support(self):
        distance = np.float32([2, 32, 32])
        hair = np.array([False, False, True])
        confidence = worker["hair_support"]
        scores = confidence("lock", distance, 12, hair, 1.2, 0.4)
        self.assertGreater(scores[0], 0.57)
        self.assertLess(scores[1], 0.57)
        self.assertGreater(confidence("wisp", distance, 12, hair, 1.2, 0)[2], 0.57)

    def test_review_hand_keeps_canvas(self):
        import tempfile
        from unittest.mock import patch

        labels = np.zeros((80, 80), np.uint8)
        labels[40:70, 15:60] = 1
        img = np.full((80, 80, 3), 120, np.uint8)
        complete = worker["complete"]
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.dict(complete.__globals__, {"articulate": lambda *args: ({}, {})}),
        ):
            parts = complete(
                img,
                labels.copy(),
                img.copy(),
                labels,
                [0.9],
                Path(tmp),
                {},
                {1: "detail"},
                [{"mode": "review"}],
            )
        self.assertEqual(parts[0]["visible"], 1350)

    def test_mixed_head(self):
        sem = np.full((256, 256), 2, np.uint8)
        sem[15:200, 15:90] = 3
        labels = np.ones_like(sem)
        scores = [0.65]
        kinds = {1: "hair"}
        worker["crossing"](labels, kinds, scores, sem)
        self.assertEqual(len(scores), 1)
        sem[15:200, 150:225] = 3
        worker["crossing"](labels, kinds, scores, sem)
        self.assertEqual(list(kinds.values()), ["base", "lock", "lock"])
        self.assertNotEqual(labels[50, 50], labels[50, 180])
        self.assertTrue(np.all(labels[sem == 2] == 1))

    def test_stable_detail(self):
        sem = np.full((100, 100), 2, np.uint8)
        sem[:, 10:35] = 3
        sem[:, 60:85] = 3
        labels = np.ones_like(sem)
        worker["crossing"](labels, {1: "detail"}, [0.91], sem)
        self.assertTrue(np.all(labels == 1))

    def test_crossing_only_inside_occluder(self):
        mask = np.zeros((80, 80), np.uint8)
        mask[10:30, 38:42] = 1
        mask[51:70, 38:42] = 1
        front = np.zeros_like(mask, bool)
        front[30:51] = True
        hidden = worker["strand_overlap"](mask, front, 6, True)
        self.assertTrue(hidden[40, 40])
        self.assertFalse(np.any(hidden & ~front))
        mask[51:70] = 0
        self.assertFalse(worker["strand_overlap"](mask, front, 6, True).any())

    def test_hand_no_evidence(self):
        img = np.full((120, 120, 3), 30, np.uint8)
        pts = np.full((21, 2), 60.0)
        self.assertEqual(
            worker["digit_masks"](img, np.ones((120, 120), bool), pts, True), []
        )

    def test_handle_contact_and_fill(self):
        labels = np.zeros((140, 120), np.uint8)
        labels[:75, 52:64] = 1
        points = np.full((21, 2), [57.0, 85.0])
        points[0] = [90, 120]
        obj = worker["held_axes"](labels, {1: "detail"}, [{"points": points}])
        self.assertIn(1, obj)
        colors = np.full((*labels.shape, 3), 225, np.uint8)
        colors[labels == 1] = [12, 20, 26]
        band, fill = worker["shaft_fill"](np.s_[0:140, 0:120], obj[1], labels, colors)
        self.assertTrue(band[81, 56])
        self.assertFalse(band[81, 20])
        self.assertTrue(np.all(fill[band] == [12, 20, 26]))
        points[:, 0] += 30
        self.assertFalse(
            worker["held_axes"](labels, {1: "detail"}, [{"points": points}])
        )


if __name__ == "__main__":
    unittest.main()
