"""OCR worker behaviour tests; run with the OCR Python environment:
local/.venv-ocr/bin/python local/document-ocr-worker.test.py"""
import importlib.util
import math
from pathlib import Path
import sys
import unittest

import numpy as np
from PIL import Image, ImageDraw

host_stdout = sys.stdout
spec = importlib.util.spec_from_file_location("document_ocr_worker", Path(__file__).with_name("document-ocr-worker.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def turned_box(x, y, length, height, angle):
    """A detector box (top left, top right, bottom right, bottom left) of a line `length` x `height` starting at
    (x, y), its text running `angle` degrees clockwise as the page is shown (y down)."""
    r = math.radians(angle)
    along, down = (math.cos(r), math.sin(r)), (-math.sin(r), math.cos(r))
    corner = lambda a, d: (x + along[0] * a + down[0] * d, y + along[1] * a + down[1] * d)
    return [corner(0, 0), corner(length, 0), corner(length, height), corner(0, height)]


class TiltTests(unittest.TestCase):
    def test_import_preserves_host_stdout(self):
        self.assertIs(sys.stdout, host_stdout)

    def test_a_box_names_where_its_text_starts_and_which_way_it_runs(self):
        corner, angle, length, height = module.box_frame(turned_box(100, 50, 300, 30, 20))
        self.assertAlmostEqual(angle, 20, places=6)
        self.assertAlmostEqual(length, 300, places=6)
        self.assertAlmostEqual(height, 30, places=6)
        self.assertEqual(corner, (100.0, 50.0))
        # A box 1.5 times taller than wide reads down its first corner's far side, as RapidOCR turns it to read it.
        tall = [(10, 10), (40, 10), (40, 210), (10, 210)]
        corner, angle, length, height = module.box_frame(tall)
        self.assertEqual(corner, (40.0, 10.0))
        self.assertAlmostEqual(angle, 90, places=6)
        self.assertAlmostEqual(length, 200, places=6)
        self.assertAlmostEqual(height, 30, places=6)

    def test_a_line_is_tilted_when_its_ends_stand_a_quarter_of_its_height_apart(self):
        self.assertFalse(module.tilted(turned_box(0, 0, 1200, 30, 0)))
        self.assertFalse(module.tilted(turned_box(0, 0, 1200, 30, 0.3)))   # 6 px over 30: a level line
        self.assertTrue(module.tilted(turned_box(0, 0, 1200, 30, 1.0)))     # 21 px: the next row's ink
        self.assertFalse(module.tilted(turned_box(0, 0, 60, 30, 3)))        # a short word, 3 px
        self.assertTrue(module.tilted(turned_box(0, 0, 120, 30, -35)))      # a stamp
        self.assertFalse(module.tilted(turned_box(0, 0, 40, 30, 30)))       # one glyph: its box turns with its shape
        # A vertical CJK column (or a table's narrow cell) stands upright: vertical writing, no tilt.
        self.assertFalse(module.tilted([(10, 10), (40, 10), (40, 400), (10, 400)]))

    def test_a_page_turns_by_its_long_lines_median_angle(self):
        page = lambda boxes, own=(): module.DocumentOcr.page_angle(None, None, [(box, 1.0) for box in boxes], None, own)
        lines = [turned_box(80, 100 + 40 * k, 1100, 30, 1.2 + 0.01 * k) for k in range(5)]
        self.assertEqual(page(lines), {"turn": 0, "skew": 1.22, "vertical": False})
        # A label at an angle does not turn the page; short boxes and lines a few pixels off count for nothing.
        self.assertAlmostEqual(page(lines + [turned_box(300, 700, 400, 30, 30)])["skew"], 1.22, delta=0.011)
        self.assertIsNone(page([turned_box(80, 100 + 40 * k, 1100, 30, 0.2) for k in range(5)]))
        self.assertIsNone(page(lines[:2]))
        self.assertIsNone(page([turned_box(80, 100 + 40 * k, 90, 30, 10) for k in range(5)]))
        # A Word page's own level text beside a pasted scan says nothing of the scan's tilt.
        heading = [turned_box(80, 600 + 40 * k, 1100, 30, 0) for k in range(7)]
        self.assertIsNone(page(heading + lines))
        own = [[80, 600 + 40 * k, 1180, 630 + 40 * k] for k in range(7)]
        self.assertEqual(page(heading + lines, own)["skew"], 1.22)

    def test_a_tilted_line_is_cut_out_level_and_turned_over_from_its_far_corner(self):
        image = Image.new("RGB", (600, 400), "white")
        quad = turned_box(120, 80, 300, 40, 30)
        start = quad[0][0] + 10 * math.cos(math.radians(30)) - 10 * math.sin(math.radians(30)), quad[0][1] + 10 * math.sin(math.radians(30)) + 10 * math.cos(math.radians(30))
        ink = turned_box(*start, 280, 20, 30)   # the line's letters, 10 px inside its box along and down
        ImageDraw.Draw(image).polygon([tuple(p) for p in ink], fill="black")
        frame = module.DocumentOcr.frame_of(quad)
        self.assertEqual(frame["origin"], [120.0, 80.0])
        self.assertAlmostEqual(frame["angle"], 30, places=3)
        crop = module.DocumentOcr.level_crop(np.asarray(image)[:, :, ::-1], frame)
        self.assertEqual(crop.shape[:2], (40, 300))
        dark = crop.mean(axis=2) < 128
        rows = np.flatnonzero(dark.any(axis=1))
        columns = np.flatnonzero(dark.any(axis=0))
        # Level: the letters' band 10..30 down the crop, 10..290 along it.
        self.assertTrue(9 <= rows[0] <= 11 and 29 <= rows[-1] <= 31, (rows[0], rows[-1]))
        self.assertTrue(9 <= columns[0] <= 11 and 289 <= columns[-1] <= 291, (columns[0], columns[-1]))
        over = module.DocumentOcr.turned_over(frame)
        self.assertAlmostEqual(over["angle"], 210, places=3)
        far = quad[2]
        self.assertAlmostEqual(over["origin"][0], far[0], delta=0.01)
        self.assertAlmostEqual(over["origin"][1], far[1], delta=0.01)
        back = module.DocumentOcr.turned_over(over)
        self.assertAlmostEqual(back["origin"][0], 120, delta=0.02)
        self.assertAlmostEqual(back["origin"][1], 80, delta=0.02)
        # Read from the far corner, the same letters stand upside down in the same band.
        upside = module.DocumentOcr.level_crop(np.asarray(image)[:, :, ::-1], over).mean(axis=2) < 128
        rows, columns = np.flatnonzero(upside.any(axis=1)), np.flatnonzero(upside.any(axis=0))
        self.assertTrue(9 <= rows[0] <= 11 and 29 <= rows[-1] <= 31, (rows[0], rows[-1]))
        self.assertTrue(9 <= columns[0] <= 11 and 289 <= columns[-1] <= 291, (columns[0], columns[-1]))

    def test_sideways_and_tilted_low_score_boxes_in_page_lines(self):
        from types import SimpleNamespace
        image = Image.new("RGB", (480, 320), "white")
        draw = ImageDraw.Draw(image)
        # 1) Sideways -90° CJK label box [40, 40, 76, 130]: asymmetric ink near the top end (y=46..64) so +90 and 270 crops differ.
        draw.rectangle([48, 46, 68, 64], fill="black")
        draw.rectangle([48, 76, 68, 122], fill="black")
        sideways_quad = [[40, 40], [76, 40], [76, 130], [40, 130]]
        # 2) Tall vertical low-score upright glyph [120, 40, 156, 130]: ink at top only (y=46..82, height 36), unsure both ways.
        draw.rectangle([128, 46, 148, 82], fill="black")
        padded_upright_quad = [[120, 40], [156, 40], [156, 130], [120, 130]]
        # 3) Upright vertical CJK column [200, 40, 236, 130] with sure first-pass reading.
        draw.rectangle([208, 48, 228, 122], fill="black")
        upright_quad = [[200, 40], [236, 40], [236, 130], [200, 130]]
        # 4) Noisy upright vertical CJK column [280, 40, 316, 130] (0.5 <= score < 0.8) must stay upright.
        draw.rectangle([288, 48, 308, 122], fill="black")
        noisy_upright_quad = [[280, 40], [316, 40], [316, 130], [280, 130]]
        # 5) Sideways -90° CJK label [360, 40, 400, 130] (40x90) whose upside-down reading scored 0.597 must still flip.
        draw.rectangle([368, 46, 392, 64], fill="black")
        draw.rectangle([368, 72, 392, 122], fill="black")
        mid_sideways_quad = [[360, 40], [400, 40], [400, 130], [360, 130]]
        # 6) Tilted low-score upside-down label at -30 deg with asymmetric bar at the far end along the line.
        tilted_quad = turned_box(260, 180, 110, 34, -30)
        far_ink = turned_box(
            tilted_quad[0][0] + 75 * math.cos(math.radians(-30)) - 8 * math.sin(math.radians(-30)),
            tilted_quad[0][1] + 75 * math.sin(math.radians(-30)) + 8 * math.cos(math.radians(-30)),
            24, 18, -30,
        )
        draw.polygon([tuple(p) for p in far_ink], fill="black")
        # 7) Anchor horizontal line so median height h for unread_ink is ~32 px.
        draw.rectangle([40, 220, 210, 252], fill="black")
        anchor_quad = [[40, 220], [210, 220], [210, 252], [40, 252]]

        rgb = np.asarray(image)
        bgr = np.ascontiguousarray(rgb[:, :, ::-1])
        gray = (rgb[:, :, 0] * 0.299 + rgb[:, :, 1] * 0.587 + rgb[:, :, 2] * 0.114).astype("uint8")

        ocr = module.DocumentOcr()
        def fake_read_crop(engine, img, box):
            x0, y0, x1, y1 = box
            crop = img[y0:y1, x0:x1]
            h, w = crop.shape[:2]
            dark = crop.mean(axis=2) < 128
            # Upright unread_ink glyph crop (~40x42 at x=128..148)
            if 20 <= w <= 45 and 25 <= h <= 50 and dark.any():
                return "さ", 0.86, [{"text": "さ", "score": 0.86, "box": [x0, y0, x1, y1]}]
            # Rotated 90x36 / 90x40 crop (from tall vertical boxes)
            if 85 <= w <= 95 and 32 <= h <= 44:
                left_ink = dark[:, :28].sum()
                right_ink = dark[:, -28:].sum()
                if h >= 39 and left_ink > 0 and right_ink > 0:
                    # mid_sideways 40x90 box: bottom bar is on the left in 270°, right in +90°.
                    if left_ink > right_ink:
                        return "北海道", 0.9999, [{"text": "北海道", "score": 0.9999, "box": [x0, y0, x1, y1]}]
                    return "日", 0.58, [{"text": "日", "score": 0.58, "box": [x0, y0, x1, y1]}]
                if left_ink > 0 and right_ink > 0:
                    if left_ink == right_ink:
                        # noisy_upright symmetric bar: turned over reads low garbage.
                        return "ジ", 0.35, [{"text": "ジ", "score": 0.35, "box": [x0, y0, x1, y1]}]
                    # Sideways -90° box: 270° crop has top-end block on the left; +90° crop has it on the right.
                    if left_ink > right_ink:
                        return "日本海", 0.9999, [{"text": "日本海", "score": 0.9999, "box": [x0, y0, x1, y1]}]
                    return "日", 0.61, [{"text": "日", "score": 0.61, "box": [x0, y0, x1, y1]}]
                return ("1X", 0.67, [{"text": "1X", "score": 0.67, "box": [x0, y0, x1, y1]}]) if right_ink > left_ink else ("X)", 0.41, [{"text": "X)", "score": 0.41, "box": [x0, y0, x1, y1]}])
            # Rotated ~110x34 tilted crop: turned_over places far_ink on the left.
            if 105 <= w <= 115 and 30 <= h <= 38:
                if dark[:, :35].sum() > dark[:, -35:].sum():
                    return "北の公園", 0.9999, [{"text": "北の公園", "score": 0.9999, "box": [x0, y0, x1, y1]}]
                return "国", 0.42, [{"text": "国", "score": 0.42, "box": [x0, y0, x1, y1]}]
            return None

        ocr.read_crop = fake_read_crop
        result = SimpleNamespace(
            boxes=[sideways_quad, padded_upright_quad, upright_quad, noisy_upright_quad, mid_sideways_quad, tilted_quad, anchor_quad],
            txts=["本", "X)", "太平洋", "たな", "日", "国", "Anchor line"],
            scores=[0.3278, 0.4340, 0.9999, 0.65, 0.597, 0.4227, 0.999],
            word_results=[
                [("本", 0.3278, sideways_quad)],
                [("X)", 0.4340, padded_upright_quad)],
                [("太平洋", 0.9999, upright_quad)],
                [("たな", 0.65, noisy_upright_quad)],
                [("日", 0.597, mid_sideways_quad)],
                [("国", 0.4227, tilted_quad)],
                [("Anchor", 0.999, [[40, 220], [130, 220], [130, 252], [40, 252]]),
                 ("line", 0.999, [[140, 220], [210, 220], [210, 252], [140, 252]])],
            ],
        )
        lines = ocr.page_lines(None, bgr, gray, result, None, angled=True)
        by_text = {line["text"]: line for line in lines}
        self.assertIn("日本海", by_text)
        self.assertAlmostEqual(by_text["日本海"]["angle"], 270.0, places=2)
        self.assertGreater(by_text["日本海"]["score"], 0.99)
        self.assertIn("北海道", by_text)
        self.assertAlmostEqual(by_text["北海道"]["angle"], 270.0, places=2)
        self.assertIn("太平洋", by_text)
        self.assertNotIn("angle", by_text["太平洋"])
        self.assertIn("たな", by_text)
        self.assertNotIn("angle", by_text["たな"])
        self.assertIn("北の公園", by_text)
        self.assertAlmostEqual(by_text["北の公園"]["angle"], 150.0, places=2)
        self.assertIn("さ", by_text)
        self.assertNotIn("1X", by_text)
        self.assertNotIn("X)", by_text)


if __name__ == "__main__":
    unittest.main()
