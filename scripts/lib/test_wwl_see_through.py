"""No model weights required. Simulate predicted RGBA and depth maps."""

import runpy
import tempfile
import unittest
from pathlib import Path

import cv2 as cv
import numpy as np

adapter = runpy.run_path(
    str(Path(__file__).resolve().parents[2] / "tools/wwl/see-through-parts.py")
)


class AlignmentTests(unittest.TestCase):
    def test_odd_padding(self):
        src = np.arange(81).reshape(9, 9).astype("uint8")
        crop = adapter["unpad"]
        np.testing.assert_array_equal(crop(src, (4, 9)), src[2:6])
        np.testing.assert_array_equal(crop(src, (9, 6)), src[:, 1:7])

    def test_occluded_color_and_recomposition(self):
        src = np.full((97, 128, 3), 176, "uint8")
        src[18:80, 20:108] = [40, 90, 180]
        src[38:76, 55:94] = [220, 135, 20]
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            adapter["prepare"](src, root)
            raw = root / "source"
            raw.mkdir()
            for tag in adapter["TAGS"]:
                color = np.zeros((128, 128, 4), "uint8")
                depth = np.full((128, 128), 255, "uint8")
                if tag == "face":
                    color[33:95, 35:108] = [41, 88, 179, 255]
                    depth[:] = 126
                if tag == "front hair":
                    color[53:91, 55:94] = [218, 140, 19, 255]
                    depth[:] = 25
                cv.imwrite(str(raw / (tag + ".png")), color)
                cv.imwrite(str(raw / (tag + "_depth.png")), depth)
            info = adapter["align"](root)
            self.assertEqual(info["uncovered"], 62 * 15)
            self.assertEqual([p["semantic"] for p in info["parts"]], ["face", "hair"])
            self.assertEqual(
                info["parts"][0]["coveredBy"], [{"layerId": 3, "pixels": 38 * 39}]
            )
            plate = cv.imread(str(root / "1-under.png"))
            self.assertEqual(plate[41, 58].tolist(), [41, 88, 179])
            self.assertEqual(plate[31, 58].tolist(), [40, 90, 180])
            mask = cv.imread(str(root / "1-mask.png"), 0) > 0
            plate[mask] = src[mask]
            np.testing.assert_array_equal(src, plate)


if __name__ == "__main__":
    unittest.main()
