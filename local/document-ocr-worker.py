"""Private JSON-lines OCR worker for text-layer PDFs: page layout (PP-DocLayoutV3), line/formula crops (GLM-OCR) and
a second reader for the Tesseract levels (PP-OCR recognition through RapidOCR / ONNX Runtime, CPU: lines; Arabic and
Hebrew words through ONNX Runtime).
Documents stay on this machine."""
import base64
import io
import json
import math
import os
import re
import sys
import traceback
import unicodedata

os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

# When invoked as the JSON-lines worker subprocess, redirect stdout to stderr BEFORE
# importing torch/transformers so library startup logs can never corrupt the protocol.
_PROTOCOL_STDOUT = sys.stdout
if __name__ == "__main__":
    sys.stdout = sys.stderr

import torch
from PIL import Image
from transformers import AutoImageProcessor, AutoModelForObjectDetection, AutoProcessor, GlmOcrForConditionalGeneration

CPU_CORES = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else (os.cpu_count() or 1)
CPU_THREADS = max(1, min(CPU_CORES, int(os.environ.get("OCR_CPU_THREADS") or CPU_CORES)))
if "OCR_CPU_THREADS" in os.environ:
    import cv2
    cv2.setNumThreads(CPU_THREADS)

MODEL_ID = "zai-org/GLM-OCR"
MODEL_REVISION = "2e85a62840ccac27daa451df36c736c4636b8628"
LAYOUT_ID = "PaddlePaddle/PP-DocLayoutV3_safetensors"
LAYOUT_REVISION = "e4f489dc536556fc1be02b973ba06756e0d4a2ac"
CPU_FORMULA_ID = "breezedeus/pix2text-mfr-1.5"
CPU_FORMULA_REVISION = "1cef9f0bdcd6a4c63df7de1311fb0894593340cc"
CPU_FORMULA_MAX_TOKENS = 512
CPU_FORMULA_LAYER_WEIGHTS = (
    "self_attn.q_proj.weight", "self_attn.k_proj.weight", "self_attn.v_proj.weight", "self_attn.out_proj.weight",
    "encoder_attn.q_proj.weight", "encoder_attn.k_proj.weight", "encoder_attn.v_proj.weight", "encoder_attn.out_proj.weight",
    "fc1.weight", "fc2.weight",
)
MAX_NEW_TOKENS = 2048
LINE_MAX_NEW_TOKENS = 256
PROMPTS = {
    "text": "Text Recognition:",
    "formula": "Formula Recognition:",
    "formula_prose": "Text Recognition: Preserve natural word spaces in equation prose using LaTeX \\text{}.",
}
# Second reader of the Tesseract levels: PP-OCR recognition models by Tesseract language. PP-OCRv6 small is one model for
# Chinese, Japanese and 46 Latin-script languages (its lang_type only selects that model); PP-OCRv5 mobile covers the
# rest. Measured 2026-10-15 on the pipeline's own crops: CER 0.31% vs Tesseract 1.24-1.34% on English lecture pages,
# ~0.1 s per line on the VPS's ARM cores. Languages without a model get no second reading.
V6 = ("PP-OCRv6", "small")
PPOCR_ROUTES = {code: (*V6, "en") for code in (
    "afr aze bos cat ces cym dan deu eng spa est eus fin fra gle glg hrv hun ind isl ita kmr lat ltz lit lav mri msa mlt "
    "nld nor oci pol por que ron srp_latn slk slv sqi swe swa tgl tur uzb vie").split()}
PPOCR_ROUTES.update({"chi_sim": (*V6, "ch"), "chi_tra": (*V6, "chinese_cht"), "jpn": (*V6, "japan"),
                     "rus": ("PP-OCRv5", "mobile", "eslav"), "ukr": ("PP-OCRv5", "mobile", "eslav"), "bel": ("PP-OCRv5", "mobile", "eslav"),
                     "bul": ("PP-OCRv5", "mobile", "cyrillic"), "srp": ("PP-OCRv5", "mobile", "cyrillic"), "mkd": ("PP-OCRv5", "mobile", "cyrillic"),
                     "kaz": ("PP-OCRv5", "mobile", "cyrillic"), "kir": ("PP-OCRv5", "mobile", "cyrillic"), "mon": ("PP-OCRv5", "mobile", "cyrillic"),
                     "kor": ("PP-OCRv5", "mobile", "korean"), "ell": ("PP-OCRv5", "mobile", "el"), "tha": ("PP-OCRv5", "mobile", "th"),
                     "hin": ("PP-OCRv5", "mobile", "devanagari"), "mar": ("PP-OCRv5", "mobile", "devanagari"), "nep": ("PP-OCRv5", "mobile", "devanagari"),
                     "tam": ("PP-OCRv5", "mobile", "ta"), "tel": ("PP-OCRv5", "mobile", "te")})
# Second reader of right-to-left pages: CTC word recognizers (ONNX Runtime, CPU) on Tesseract's word boxes. Both are
# word models (PP-OCR's Arabic one read whole lines at 42% CER; Hebrew's card: word crops only) and PaddleOCR has no
# Hebrew model: Rivok/paddleocr-hebrew's server-v6 (Apache-2.0, PP-OCRv6 fine-tuned on Hebrew). Measured 2026-10-16
# on synthetic Arabic/Hebrew pages (7 fonts, vector + 300 dpi scan): 82-84% / 99% of the words read alike, none of
# those wrong; the VPS's 4 ARM cores read 15.5 / 28.5 ms per word. `width`: each model's own input (PaddleOCR pads
# to 320 px; the Hebrew model's pipeline does not). The Arabic model writes what it sees left to right.
RTL_WORD_READERS = {
    "ara": {"file": "arabic_PP-OCRv5_rec_mobile.onnx", "width": 320, "visual": True,
            "url": "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/rec/arabic_PP-OCRv5_rec_mobile.onnx",
            "sha256": "c1192e632d0baa9146ae5b756a0e635e3dc63c1733737ebfd1629e87144e9295"},
    "heb": {"repo": "Rivok/paddleocr-hebrew", "revision": "5086059bc0475771e86d2020d82710e634e44caa",
            "file": "server-v6/rec.onnx", "charset": "charset_v2f.txt", "width": 0, "visual": False},
}
# Scanned pages (every tier): PP-OCRv6 small text-line detection + recognition through RapidOCR / ONNX Runtime (CPU),
# lines and word boxes in page pixels. Measured 2026-10-24 on 6 synthetic GENKI-like scans + 10 GENKI pages: 99.2% of
# the characters found at 99.5% precision in ~1.4 s per page on 16 cores, where the glyph-alignment pipeline found
# 75-76% (colour backgrounds lost, isolated kana decoded wrong) in ~4 s per page with a GPU, OCRmyPDF (Tesseract)
# 81% and PaddleOCR-VL-1.6 86% (17 s per page on the GPU). A page the multi model (Chinese, Japanese, Latin) reads
# poorly is tried with PP-OCRv5's script models on its widest lines: model -> language code; if none reads it better,
# the page is Tesseract's (its line boxes still PP-OCR's detector's).
# (No Arabic model here: PP-OCR's reads whole lines poorly, and right-to-left pages are Tesseract's; see second_words.)
PAGE_SCRIPT_ROUTES = {"korean": "kor", "eslav": "rus", "cyrillic": "srp", "th": "tha", "el": "ell",
                      "devanagari": "hin", "ta": "tam", "te": "tel"}
PAGE_CONFIDENT = 0.85   # mean line score above which the multi model's reading stands without trying script models
# Layout regions of one text line (no picture, table, formula or vertical text): where the line detector found
# nothing inside one, its crop is read as a line (letters set far apart stand alone and the detector drops them).
# PP-DocLayoutV3's own classes by index (its inference.yml label_list). The safetensors config names five of them like
# others (display_formula and inline_formula "formula", footer_image "footer", header_image "header", vertical_text
# "text"): the model tells a formula in a sentence (a table cell's p(s'|s,a)) from a display one. A vertical text region is
# no horizontal line to read again (LINE_REGIONS); a header or footer image stays the header or footer it was taken for.
LAYOUT_LABELS = ("abstract", "algorithm", "aside_text", "chart", "content", "display_formula", "doc_title", "figure_title", "footer",
                 "footer_image", "footnote", "formula_number", "header", "header_image", "image", "inline_formula", "number",
                 "paragraph_title", "reference", "reference_content", "seal", "table", "text", "vertical_text", "vision_footnote")
LINE_REGIONS = {"paragraph_title", "doc_title", "figure_title", "header", "header_image", "footer", "footer_image", "number", "text", "footnote",
                "aside_text", "vision_footnote", "reference_content", "abstract", "content"}
KANA = re.compile(r"[぀-ヿ]")
KATAKANA = re.compile(r"[ァ-ヺー]")
MARKER = re.compile(r"[\d０-９IVXⅠ-Ⅻ①-⑳•*·※]{1,3}[.)．）]?")
# Wave dashes and full-width letters and digits (～ 〜 ０-９ Ａ-Ｚ) belong to the CJK side where Latin text meets CJK text
# ("after ～時間"); CJK punctuation does not split "A：" or "phrase「X".
CJK_FORMS = re.compile(r"[～〜\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]")
HANGUL = re.compile(r"[가-힯ᄀ-ᇿ]")
HAN = re.compile(r"[一-鿿]")
CJK_TEXT = re.compile(r"[぀-ヿ一-鿿가-힯ᄀ-ᇿ]")
CJK_OR_FULLWIDTH = re.compile(r"[぀-ヿ一-鿿가-힯\u3000-\u303f\uff00-\uffef]")
CJK_WIDE_RUN = re.compile(r"[぀-ヿ一-鿿가-힯\u3000-\u303f\uff00-\uffef]+|[^぀-ヿ一-鿿가-힯\u3000-\u303f\uff00-\uffef]+")
cjk = lambda text: bool(CJK_TEXT.search(text))
wide = lambda text: cjk(text) or bool(CJK_FORMS.search(text))
READABLE_CHAR = re.compile(r"[^\W_]|[*※†‡]")
MODEL_CACHE = os.path.join(os.path.expanduser("~"), ".cache", "reader-ocr")
RTL_LETTER = re.compile(r"[֐-ࣿיִ-﷿ﹰ-﻿]")
LEFT_TO_RIGHT_RUN = re.compile(r"[0-9A-Za-z٠-٩۰-۹]+|.", re.S)
LETTER_SPELLED_PROSE = re.compile(r"(?<!\w)(?:[^\W\d_][ \t]+){12,}[^\W\d_](?!\w)")
MATH_SLOTS = re.compile(r"(?<!\\)\$\$[\s\S]+?(?<!\\)\$\$|\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\]|(?<![\\$])\$(?!\$)[\s\S]+?(?<![\\$])\$(?!\$)")


# Kana of the i row (before a small ya, yu, yo) and what an upright cell reads a vertical long vowel mark as.
I_ROW = set("きしちにひみりぎじぢびぴキシチニヒミリギジヂビピ")
VERTICAL_BARS = set("!|lI1íìｌ｜丨")

# The detector's box follows its line at the line's own angle (a minimum-area rectangle around the text). A box is
# tilted when its ends stand apart across it by TILT of its height or more: in a level crop the far end of such a line
# (a page scanned askew, a label set at an angle) meets the next row's ink. Measured on ocr-tests/tilted (A4 at 200
# dpi): a long line's end 0.35 of a height off (0.5 degrees) still read and sat on its ink; 0.56 (0.8 degrees) did not.
TILT = 0.25


def box_frame(quad):
    """A detector box's text frame: the corner its text starts at, the direction it runs (degrees, clockwise as the page
    is shown), its length along the text and its height across it. Text runs along the box's first edge, or down along
    its first corner's far side when the box is 1.5 times taller than wide, as RapidOCR reads such a box: cut out
    straight, then turned a quarter left (get_rotate_crop_image)."""
    p = [(float(x), float(y)) for x, y in quad]
    along = ((p[1][0] - p[0][0] + p[2][0] - p[3][0]) / 2, (p[1][1] - p[0][1] + p[2][1] - p[3][1]) / 2)
    down = ((p[3][0] - p[0][0] + p[2][0] - p[1][0]) / 2, (p[3][1] - p[0][1] + p[2][1] - p[1][1]) / 2)
    corner = p[0]
    if math.hypot(*down) >= 1.5 * math.hypot(*along):
        along, down, corner = down, (-along[0], -along[1]), p[1]
    return corner, math.degrees(math.atan2(along[1], along[0])), math.hypot(*along), math.hypot(*down)


def tilted(quad, angle=None):
    """Whether a detector box is set at an angle (TILT), or would be at `angle`. Only a box twice as long as tall has a
    direction: one glyph's rectangle turns with its shape (measured on ocr-tests: single glyphs and drawing strokes
    0.88-1.69 times as long as tall, angled labels 2.29-6.43). A box standing upright (a vertical CJK column, a table's
    narrow cell) is no tilted line: vertical writing reads as it stands."""
    _, own, length, height = box_frame(quad)
    if angle is None:
        if abs(abs(own) - 90) <= 1:
            return False
        angle = own
    return length >= 2 * height and length * abs(math.sin(math.radians(angle))) >= TILT * height


def turned_label(line):
    """Whether a read line standing upright (a quarter turn either way, twice as long as tall) is a label turned on its
    side, not vertical writing: it reads as Latin letters or digits, which are not set one under another (a map's
    Pacific Ocean up its margin was written flat, its text squeezed into a line 67 points tall). A CJK column stands as
    it is (tilted). Its frame and which way round it reads are angled_line's, as for any line set at an angle."""
    quad = line.get("quad")
    if quad is None:
        return False
    _, own, length, height = box_frame(quad)
    letters = [ch for ch in line.get("text", "") if ch.isalnum()]
    return (abs(abs(own) - 90) <= 1 and length >= 2 * height and len(letters) >= 2
            and not any(unicodedata.east_asian_width(ch) in "WF" for ch in letters))


def on_text(quad, boxes):
    """Whether half of a detector box or more lies on these boxes [x0, y0, x1, y1] (the page's own text)."""
    xs, ys = [float(p[0]) for p in quad], [float(p[1]) for p in quad]
    x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    covered = sum(max(0, min(x1, a1) - max(x0, a0)) * max(0, min(y1, b1) - max(y0, b0)) for a0, b0, a1, b1 in boxes)
    return covered >= 0.5 * (x1 - x0) * (y1 - y0)


def _quad_bbox(points):
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    return [max(0, int(min(xs))), max(0, int(min(ys))), int(math.ceil(max(xs))), int(math.ceil(max(ys)))]


def _alnum_count(text):
    return sum(ch.isalnum() for ch in text)


def _mask_runs(mask):
    """Half-open [start, end) runs of True in a 1D boolean mask."""
    import numpy as np
    edges = np.flatnonzero(np.diff(np.concatenate(([0], mask.astype(int), [0]))))
    return [(int(a), int(b)) for a, b in zip(edges[::2], edges[1::2])]


def _inked_col_runs(ink_mask, max_gap=2):
    """Half-open [start, end) column runs where `ink_mask` is True, bridging gaps <= `max_gap`."""
    import numpy as np
    inked = np.flatnonzero(ink_mask)
    if not len(inked):
        return []
    cuts = np.flatnonzero(np.diff(inked) > max_gap)
    starts = np.concatenate(([inked[0]], inked[cuts + 1]))
    ends = np.concatenate((inked[cuts], [inked[-1]])) + 1
    return [(int(a), int(b)) for a, b in zip(starts, ends)]


def _concat_cells(cells):
    """Pad variable-height BGR crops at the bottom with white and concatenate horizontally."""
    import numpy as np
    valid = [cell for cell in cells if cell is not None and cell.size and cell.shape[0] > 0 and cell.shape[1] > 0]
    if not valid:
        return None
    height = max(cell.shape[0] for cell in valid)
    return np.ascontiguousarray(np.concatenate(
        [np.pad(cell, ((0, height - cell.shape[0]), (0, 0), (0, 0)), constant_values=255) for cell in valid],
        axis=1,
    ))


def _safe_rec(reader, image, **kwargs):
    """Run RapidOCR recognition-only safely: reject empty crops and pad extreme aspect ratios so
    RapidOCR's `reduce_max_side` (round(dim/32)*32) can never round the short side down to 0."""
    import numpy as np
    if image is None:
        return None
    if isinstance(image, np.ndarray):
        if not image.size or image.shape[0] < 1 or image.shape[1] < 1:
            return None
        image = np.ascontiguousarray(image)
        h, w = image.shape[:2]
        max_side = getattr(reader, "max_side_len", None) or 2000
        long_side, short_side = max(h, w), min(h, w)
        if long_side > max_side and int(short_side * (float(max_side) / long_side)) < 20:
            needed = max(24, math.ceil(24.0 * long_side / max_side)) - short_side
            if needed > 0:
                pad_a = needed // 2
                pad_b = needed - pad_a
                pad_spec = ((pad_a, pad_b), (0, 0), (0, 0)) if h <= w else ((0, 0), (pad_a, pad_b), (0, 0))
                image = np.ascontiguousarray(np.pad(image, pad_spec[:image.ndim], constant_values=255))
    return reader(image, use_det=False, use_cls=False, use_rec=True, **kwargs)


def _read_nfkc(reader, cells, max_strip_width=1600):
    valid = [cell for cell in cells if cell is not None and cell.size and cell.shape[0] > 0 and cell.shape[1] > 0]
    if not valid:
        return ""
    chunks, current, width = [], [], 0
    for cell in valid:
        cw = cell.shape[1]
        if current and width + cw > max_strip_width:
            chunks.append(current)
            current, width = [cell], cw
        else:
            current.append(cell)
            width += cw
    if current:
        chunks.append(current)
    parts = []
    for chunk in chunks:
        strip = _concat_cells(chunk)
        result = _safe_rec(reader, strip)
        if result is not None:
            parts.append(unicodedata.normalize("NFKC", (result.txts or ("",))[0] or ""))
    return "".join(parts)


def japanese_forms(text):
    """Look-alikes a Japanese reading takes for the katakana beside them: へ before katakana (ヘタクソ), べ and ぺ after
    it (ラノベ), 力 after it (バカ), 一 after it unless a kanji follows (ゲーム, ヒエラルキー); ケ between a numeral and a
    kanji is the counter ヶ (一ヶ月). Kept where the other reading is as likely: アメリカへ行く, 八メートル."""
    chars = list(text)
    for i, c in enumerate(chars):
        before, after = chars[i - 1] if i else "", chars[i + 1] if i + 1 < len(chars) else ""
        if c == "へ" and KATAKANA.match(after):
            chars[i] = "ヘ"
        elif c in "べぺ力" and KATAKANA.match(before):
            chars[i] = {"べ": "ベ", "ぺ": "ペ", "力": "カ"}[c]
        elif c == "一" and KATAKANA.match(before) and not HAN.match(after):
            chars[i] = "ー"
        elif c == "ケ" and re.match(r"[一二三四五六七八九十百千0-9０-９]", before) and HAN.match(after):
            chars[i] = "ヶ"
    return "".join(chars)


class DocumentOcr:
    def __init__(self):
        self.processor = self.model = self.layout_processor = self.layout_model = self.cpu_formula = None
        self.ppocr_engines = {}
        self.word_readers = {}
        torch.set_num_threads(min(4, CPU_THREADS))
        requested = os.environ.get("OCR_DEVICE", "auto")
        if requested not in ("auto", "cuda", "cpu"):
            raise ValueError("OCR_DEVICE must be auto, cuda, or cpu.")
        cuda = torch.cuda.is_available()
        if requested == "cuda" and not cuda:
            raise RuntimeError("OCR_DEVICE=cuda requires an available NVIDIA CUDA GPU.")
        self.device = "cuda:0" if requested != "cpu" and cuda else "cpu"
        if self.device.startswith("cuda") and not torch.cuda.is_bf16_supported():
            raise RuntimeError("CUDA document OCR requires BF16 support.")
        self.dtype = torch.bfloat16 if self.device.startswith("cuda") else torch.float32
        # GPU memory the CUDA allocator may keep: OCR_GPU_MEMORY_GB (default 6; the card's size or more = no limit). It
        # keeps the most a batch ever needed, and Windows charges what it keeps to this process's committed memory:
        # GENKI's 392 pages kept 11 GB of a 12 GB card and 13.3 GB of commit. A batch that does not fit is read in halves
        # (recognize_fitting).
        if self.device.startswith("cuda"):
            limit = float(os.environ.get("OCR_GPU_MEMORY_GB", "6")) * 2 ** 30
            total = torch.cuda.get_device_properties(0).total_memory
            if not limit > 0:
                raise ValueError("OCR_GPU_MEMORY_GB must be a positive number of GB.")
            if limit < total:
                torch.cuda.set_per_process_memory_fraction(limit / total, 0)

    def load_recognizer(self):
        if self.model is None:
            self.processor = AutoProcessor.from_pretrained(MODEL_ID, revision=MODEL_REVISION)
            self.processor.tokenizer.padding_side = "left"
            self.model = GlmOcrForConditionalGeneration.from_pretrained(
                MODEL_ID, revision=MODEL_REVISION, dtype=self.dtype,
                attn_implementation="sdpa",
            ).to(self.device).eval()

    def load_layout(self):
        if self.layout_model is None:
            self.layout_processor = AutoImageProcessor.from_pretrained(LAYOUT_ID, revision=LAYOUT_REVISION)
            self.layout_model = AutoModelForObjectDetection.from_pretrained(
                LAYOUT_ID, revision=LAYOUT_REVISION,
            ).to(self.device).eval()

    def prepare(self):
        self.load_recognizer()
        self.load_layout()
        device = torch.cuda.get_device_name(0) + " / CUDA BF16 SDPA" if self.device.startswith("cuda") else "CPU FP32 SDPA"
        return {"engine": "GLM-OCR + PP-DocLayoutV3", "device": device, "modelRevision": MODEL_REVISION + ":" + LAYOUT_REVISION}

    def detect(self, request):
        """Text-layer pipeline: layout regions of one page image, without loading GLM-OCR."""
        image = self.decode_image(request)
        try:
            return self.layout_regions(image)
        finally:
            image.close()

    @torch.inference_mode()
    def layout_regions(self, image):
        self.load_layout()
        inputs = self.layout_processor(images=image, return_tensors="pt").to(self.device)
        outputs = self.layout_model(**inputs)
        detections = self.layout_processor.post_process_object_detection(
            outputs, target_sizes=[image.size[::-1]], threshold=0.5,
        )[0]
        return [{"label": LAYOUT_LABELS[label.item()], "score": round(score.item(), 3),
                 "bbox": [math.floor(value) for value in box.tolist()]}
                for label, score, box in zip(detections["labels"], detections["scores"], detections["boxes"])]

    def read_crops(self, request, kind):
        """Text-layer pipeline: one reading per crop (a line, a glyph or a formula region) with the given prompt.
        Crops of similar size share batches; a crop whose reading does not end (no EOS) gets no reading."""
        images = [Image.open(io.BytesIO(base64.b64decode(item, validate=True))).convert("RGB") for item in request["images"]]
        try:
            batch = int(os.environ.get("TEXT_LAYER_BATCH", "64" if self.device.startswith("cuda") else "8"))
            order = sorted(range(len(images)), key=lambda i: images[i].width * images[i].height)
            texts = [""] * len(images)
            for offset in range(0, len(order), batch):
                chunk = order[offset:offset + batch]
                outputs = self.recognize_fitting([images[i] for i in chunk], [kind] * len(chunk),
                                                 max_new_tokens=LINE_MAX_NEW_TOKENS if kind == "text" else MAX_NEW_TOKENS)
                for index, text in zip(chunk, outputs):
                    texts[index] = text.strip()
            if kind == "formula":
                # Formula-task TeX can spell long prose letter by letter: re-read those crops prose-aware.
                prose = [i for i, text in enumerate(texts) if LETTER_SPELLED_PROSE.search(text)]
                if prose:
                    for i, text in zip(prose, self.recognize_fitting([images[i] for i in prose], ["formula_prose"] * len(prose))):
                        if MATH_SLOTS.fullmatch(text.strip()):
                            texts[i] = text.strip()
                return [{"latex": self.unwrap_formula(text), "raw": text} for text in texts]
            return texts
        finally:
            for image in images:
                image.close()

    def second_lines(self, request):
        """Tesseract levels: PP-OCR's reading of each line crop (right-to-left languages: of each word crop), or None
        when this language has no such model or RapidOCR is not installed (the pipeline then keeps Tesseract's own
        checks)."""
        language = str(request.get("language") or "").split("+")[0]
        if language in RTL_WORD_READERS:
            return self.second_words(request, language)
        route = PPOCR_ROUTES.get(language)
        if route is None:
            return None
        try:
            engine = self.page_engine(route, detect=False)
        except ImportError:
            return None
        texts = []
        for item in request["images"]:
            result = engine(base64.b64decode(item, validate=True), use_det=False, use_cls=False, use_rec=True)
            texts.append(" ".join(result.txts or []).strip())
        return texts

    def page_engine(self, route, detect=True):
        """RapidOCR with PP-OCRv6 small detection (when `detect`) and `route`'s recognition model."""
        key = ("page" if detect else "crops", *route)
        engine = self.ppocr_engines.get(key)
        if engine is None:
            from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR
            # max_side_len: RapidOCR shrinks a longer image (an A4 page at 200 dpi is 2339 px): small glyphs, the
            # ones the detector misses first, would lose their pixels; time is the same (recognition dominates).
            params = {"Global.use_det": detect, "Global.use_cls": False, "Global.log_level": "error", "Global.max_side_len": 4096,
                      "Rec.ocr_version": OCRVersion(route[0]), "Rec.model_type": ModelType(route[1]), "Rec.lang_type": LangRec(route[2]),
                      # More threads than ~8 cores slowed it (16 hyperthreads: 2.1 s vs 1.5 s for a dense GENKI page).
                      "EngineConfig.onnxruntime.intra_op_num_threads": min(8, CPU_THREADS),
                      "EngineConfig.onnxruntime.inter_op_num_threads": 1}
            if detect:
                # No dilation of the text map: it joins a word's ruby (furigana 2-4 px under it at 200 dpi) and tight
                # rows into one box that reads as neither. Pieces it leaves apart on one row are joined (page_lines).
                params.update({"Det.ocr_version": OCRVersion("PP-OCRv6"), "Det.model_type": ModelType("small"), "Det.use_dilation": False})
            engine = self.ppocr_engines[key] = RapidOCR(params=params)
        return engine

    def page_text(self, request):
        """Scanned pages: the text lines PP-OCRv6's detector finds on one page image (any script), and, with `recognize`,
        their reading: box [x0, y0, x1, y1] in page pixels, text, score, words [{text, score, box}] and `ink` [top,
        bottom], the rows its letters cover. `language`: a Tesseract code, or 'auto' (the multi model, else the best
        script model). Returns { lines, boxes, language, detections }: lines None when not asked to read, or when no
        PP-OCR model reads this language (then `boxes` are the line boxes, for Tesseract); language: the code read
        (None for a Latin-script page); detections: the layout model's regions when `layout` (same decoded image). With
        `orient`, a page whose lines do not run level, left to right comes back at once with `orientation` (page_angle;
        `own`: the page's own text boxes, which tell nothing of it). A line set at an angle on a level page comes in its
        own frame (angled_line: `angle`, `origin`; among `angled` frames for Tesseract when not reading)."""
        import numpy as np
        badges = []   # badges in a word's box (unread_ink: pictures, their glyphs left drawn), page pixels (`badges` in the answer)
        language = str(request.get("language") or "auto")
        route = PPOCR_ROUTES["eng"] if language == "auto" else PPOCR_ROUTES.get(language.split("+")[0])
        recognize = request.get("recognize", True) and route is not None
        image = self.decode_image(request)
        try:
            rgb = np.asarray(image)
            bgr = np.ascontiguousarray(rgb[:, :, ::-1])   # RapidOCR's own channel order; the PNG is decoded once
            gray = (rgb[:, :, 0] * 0.299 + rgb[:, :, 1] * 0.587 + rgb[:, :, 2] * 0.114).astype("uint8")
            # Reuse the single RapidOCR instance for both detection and recognition (every call passes explicit use_det/use_rec flags).
            engine = self.page_engine(route or PPOCR_ROUTES["eng"])
            reader = engine
            orient = request.get("orient", True)
            # RapidOCR keeps a call's use_* flags for the next call: every call names them. Every box comes back, unsure
            # readings too (an upside-down line reads below 0.5): page_lines keeps the sure ones.
            result = engine(bgr, use_det=True, use_cls=False, use_rec=recognize, return_word_box=recognize, text_score=0.0)
            quads = list(result.boxes) if result.boxes is not None else []
            found = [_quad_bbox(q) for q in quads]
            turned = self.page_angle(bgr, list(zip(quads, map(float, result.scores or ()))) if recognize else [(quad, None) for quad in quads],
                                     reader, request.get("own") or ()) if orient else None
            # A page turned or scanned askew is read again in the frame where its lines run level, left to right (the
            # caller draws and sends it): a level box around each of a tilted page's long lines would take in the next
            # row's ink. A vertical page's horizontal lines (a running head, a folio) are read here, in its own frame.
            if turned and not turned["vertical"]:
                return {"lines": [] if recognize else None, "boxes": [], "language": None if language == "auto" else language, "detections": None, "orientation": turned}
            detections = self.layout_regions(image) if request.get("layout") else None
        finally:
            image.close()
        across = lambda box: not turned or box[2] - box[0] > 1.5 * (box[3] - box[1])
        # Lines set at an angle on a page that stands (a vertical page's own lines and columns read level) are read in
        # their own frames (angled_line).
        angled = not turned and not request.get("vertical")
        if not recognize:
            pieces = [{"box": box, "quad": quad} for box, quad in zip(found, quads) if across(box)]
            if not turned:
                pieces += [{"box": piece["box"]} for piece in self.unread_ink(engine, bgr, gray, pieces, detections, badges=badges)]
            turns = [piece for piece in pieces if angled and "quad" in piece and tilted(piece["quad"])]
            return {"lines": None, "boxes": [group["box"] for group in self.row_groups([piece for piece in pieces if piece not in turns])],
                    "angled": [(self.level_reading(engine, bgr, piece["quad"]) or (self.frame_of(piece["quad"]),))[0] for piece in turns],
                    "language": None if language == "auto" else language,
                    "detections": detections, "orientation": turned, "badges": badges}
        lines = [line for line in self.page_lines(engine, bgr, gray, result, detections, angled, badges=badges) if "angle" in line or across(line["box"])]
        if request.get("vertical"):
            for line in lines:
                self.vertical_reading(reader, bgr, line)
        if language.split("+")[0] == "jpn" or (language == "auto" and KANA.search("".join(line["text"] for line in lines))):
            for line in lines:
                line["text"] = japanese_forms(line["text"])
                for word in line["words"]:
                    word["text"] = japanese_forms(word["text"])
        if language != "auto" or turned:
            return {"lines": lines, "language": None if language == "auto" else language, "detections": detections, "orientation": turned, "badges": badges}
        text = "".join(line["text"] for line in lines)
        weight = sum(len(line["text"]) for line in lines)
        mean = sum(line["score"] * len(line["text"]) for line in lines) / weight if weight else 1
        if mean < PAGE_CONFIDENT and lines:
            widest = sorted(lines, key=lambda line: line["box"][0] - line["box"][2])[:8]
            crops = [np.ascontiguousarray(bgr[y0:y1, x0:x1]) for x0, y0, x1, y1 in (line["box"] for line in widest) if y1 > y0 and x1 > x0]
            if not crops:
                return {"lines": None, "boxes": [line["box"] for line in lines], "language": None, "detections": detections, "badges": badges}
            best, best_score = None, mean
            for model in PAGE_SCRIPT_ROUTES:
                script_reader = self.page_engine(("PP-OCRv5", "mobile", model), detect=False)
                scores = [((res.scores or (0,)) if (res := _safe_rec(script_reader, crop)) is not None else (0,)) for crop in crops]
                score = sum(float(s[0]) for s in scores) / len(scores)
                if score > best_score + 0.05:
                    best, best_score = model, score
            if best:
                badges = []
                best_engine = self.page_engine(("PP-OCRv5", "mobile", best))
                lines = self.page_lines(best_engine, bgr, gray, best_engine(bgr, use_det=True, use_cls=False, use_rec=True, return_word_box=True, text_score=0.0), detections, angled, badges=badges)
                return {"lines": lines, "language": PAGE_SCRIPT_ROUTES[best], "detections": detections, "badges": badges}
            # No PP-OCR model reads this page (Hebrew, Arabic, Georgian, Armenian, Ethiopic...): its line boxes are
            # for Tesseract, which has models for these.
            return {"lines": None, "boxes": [line["box"] for line in lines], "language": None, "detections": detections, "badges": badges}
        code = "jpn" if KANA.search(text) else "kor" if HANGUL.search(text) else "chi_sim" if len(HAN.findall(text)) > 0.3 * max(1, len(text)) else None
        return {"lines": lines, "language": code, "detections": detections, "badges": badges}

    # Small kana: the turned reading of a vertical column drops them (their vertical forms sit in a corner of the
    # cell); the column cut into upright cells reads them, and little else as well (its full stops were also put in
    # wrong places: column_marks finds those by their shape).
    VERTICAL_MARKS = set("っゃゅょぁぃぅぇぉゎッャュョァィゥェォヮ")


    @staticmethod
    def _read_upright_cells(reader, bgr, x0, y0, x1, y1):
        import numpy as np
        if y1 <= y0 or x1 <= x0:
            return ""
        crop = bgr[y0:y1, x0:x1]
        n = max(1, round((x1 - x0) / max(1, y1 - y0)))
        cells = [np.rot90(crop[:, k * (x1 - x0) // n:(k + 1) * (x1 - x0) // n], -1) for k in range(n)]
        return _read_nfkc(reader, cells)

    @staticmethod
    def _restore_upright_latin(reader, bgr, line, flat, at):
        """Latin letters and digits set upright down the column (one to a cell, as full-width ones are) read the same
        when each glyph of their stretch is turned back upright; sideways ones do not. Upright ones become full-width."""
        import cv2
        import numpy as np
        x0, y0, _, y1 = line["box"]
        band_h = y1 - y0
        if band_h <= 0:
            return
        words = line["words"]
        for run in re.finditer(r"[A-Za-z0-9]+", flat):
            # Two or three digits set across one cell (縦中横: 12月) stay half-width: the reader sets them so.
            if run.group().isdigit() and 2 <= len(run.group()) <= 3:
                continue
            owners = {k for k, _ in at[run.start():run.end()]}
            a = max(x0, min(words[k]["box"][0] for k in owners) - band_h)
            b = min(bgr.shape[1], max(words[k]["box"][2] for k in owners) + band_h)
            if b <= a:
                continue
            gray = cv2.cvtColor(np.ascontiguousarray(bgr[y0:y1, a:b]), cv2.COLOR_BGR2GRAY)
            glyphs = _inked_col_runs(cv2.threshold(gray, 0, 1, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)[1].any(axis=0))
            if not glyphs:
                continue
            cells = [np.pad(np.rot90(bgr[y0:y1, a + max(0, p - 2):min(bgr.shape[1], a + q + 2)], -1), ((0, 0), (4, 4), (0, 0)), constant_values=255)
                     for p, q in glyphs if min(bgr.shape[1], a + q + 2) > a + max(0, p - 2)]
            if not cells:
                continue
            if run.group() in re.sub(r"\s+", "", _read_nfkc(reader, cells)):   # cells read apart
                for k, i in at[run.start():run.end()]:
                    text = words[k]["text"]
                    words[k]["text"] = text[:i] + chr(ord(text[i]) + 0xFEE0) + text[i + 1:]

    @classmethod
    def _insert_vertical_marks(cls, words, flat, upright, at):
        """Small kana, や/ゆ/よ after an i-row kana, and vertical long-vowel bars from upright cell readings, plus
        degree signs misread for full stops."""
        import difflib
        def mark(c, before, after=""):
            if not re.match(r"[ぁ-ゖァ-ヺ一-鿿]", before or ""):
                return ""   # a small kana or a long vowel follows a character, never a mark or a line's start
            if c in cls.VERTICAL_MARKS:
                return c
            if c in "やゆよヤユヨ" and before and before in I_ROW:
                return chr(ord(c) - 1)
            if c in VERTICAL_BARS and re.match(r"[ぁ-ゖァ-ヺ]", before) and after != "ー":
                return "ー"
            return ""
        opcodes = difflib.SequenceMatcher(None, flat, upright, autojunk=False).get_opcodes()
        for op, i1, i2, j1, j2 in reversed(opcodes):
            if not at:
                break
            seen = upright[j1:j2]
            if op == "insert":
                inserts = [(i1, "".join(mark(c, flat[i1 - 1] if i1 else "", flat[i1:i1 + 1]) for c in seen))]
            elif op == "replace" and len([c for c in seen if c not in cls.VERTICAL_MARKS]) == i2 - i1:
                # (き read まっ: the line's own characters, with small kana between them)
                inserts, at_flat = [], i1
                for c in seen:
                    if c in cls.VERTICAL_MARKS:
                        inserts.append((at_flat, c))
                    else:
                        at_flat += 1
            else:
                continue
            for position, marks in reversed(inserts):
                k, i = at[position] if position < len(at) else (len(words) - 1, len(words[-1]["text"]))
                # Where the turned reading broke the column into words stands a comma or full stop (column_marks):
                # what the cells read there is that mark misread (。 as ッ).
                if not marks or (k and not i):
                    continue
                words[k]["text"] = words[k]["text"][:i] + marks + words[k]["text"][i:]
        # A full stop read lying in the turned row comes back as a degree sign (起きた°).
        for word in words:
            word["text"] = re.sub(r"(?<=[぀-ヿ一-鿿])[°º˚]", "。", word["text"])

    @classmethod
    def vertical_reading(cls, reader, bgr, line):
        """A vertical CJK column read as a row of the page turned 270 degrees (its characters lying): the small kana
        that a reading of its upright cells (the row cut into squares of its height, each turned back, laid side by
        side) has between two characters of the line's reading go in there (long vowel marks and commas from it were
        wrong), then the commas and full stops column_marks finds (two novel pages: characters found 87.5% -> 98.5%).
        Words keep their boxes; a space stands only between two Latin words."""
        x0, y0, x1, y1 = line["box"]
        upright = cls._read_upright_cells(reader, bgr, x0, y0, x1, y1)
        words = line["words"]
        # Where each character of the reading stands: (word, offset); an insertion goes before the next character.
        at = [(k, i) for k, word in enumerate(words) for i in range(len(word["text"]))]
        flat = "".join(word["text"] for word in words)
        cls._restore_upright_latin(reader, bgr, line, flat, at)
        cls._insert_vertical_marks(words, flat, upright, at)
        cls.column_marks(bgr, line)
        cls.split_scripts(bgr, line)
        words = line["words"]
        text = ""
        for k, word in enumerate(words):   # a Latin word set in the column is no more spaced from its CJK than they are
            text += ("" if not k or CJK_OR_FULLWIDTH.match(words[k - 1]["text"][-1:]) or CJK_OR_FULLWIDTH.match(word["text"][:1]) else " ") + word["text"]
        line["text"] = text

    @staticmethod
    def split_scripts(bgr, line):
        """A vertical column's word that mixes scripts (a sideways Latin word among kana: パソコンにはWindows10を…) is
        cut where the script changes, each piece taking its stretch of the box: a CJK character a cell, a Latin letter
        or digit about half one, each cut moved to the nearest blank column. Drawn alone, each piece fits its own
        ink (as one word, the reader's Latin letters squeezed the kana)."""
        import cv2
        import numpy as np
        x0, y0, x1, y1 = line["box"]
        band_h = y1 - y0
        blank = None
        pieces = []
        for word in line["words"]:
            runs = [m.group() for m in CJK_WIDE_RUN.finditer(word["text"])]
            if len(runs) < 2:
                pieces.append(word)
                continue
            if blank is None:
                gray = cv2.cvtColor(np.ascontiguousarray(bgr[y0:y1, x0:x1]), cv2.COLOR_BGR2GRAY)
                blank = ~cv2.threshold(gray, 0, 1, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)[1].any(axis=0)
            weight = lambda text: sum(1 if CJK_OR_FULLWIDTH.match(c) else 0.3 if c.isspace() else 0.55 for c in text)
            a, b = word["box"][0], word["box"][2]
            total, at, start = weight(word["text"]), 0, a
            for k, text in enumerate(runs):
                at += weight(text)
                end = b if k == len(runs) - 1 else round(a + (b - a) * at / total)
                if k < len(runs) - 1:
                    near = [x for x in range(max(start + 1, end - band_h // 4), min(b - 1, end + band_h // 4) + 1) if 0 <= x - x0 < len(blank) and blank[x - x0]]
                    end = min(near, key=lambda x: abs(x - end)) if near else end
                pieces.append({"text": text, "score": word["score"], "box": [start, word["box"][1], max(start + 1, end), word["box"][3]]})
                start = end
        line["words"] = pieces

    @staticmethod
    def column_marks(bgr, line):
        """Commas and full stops a vertical column's reading dropped (measured on two novel pages: all 50 commas and 30 of
        45 full stops; the cell reading reads commas wrong). Their vertical forms stand alone at the column's right edge,
        in the turned row a small run of ink in the upper half of the band, a quarter of it wide, after a word's last
        character (in its box or the gap after it): a ring is 。, a stroke 、. A word already ending in one (or
        followed by one) keeps its reading; a mark within a word is left out (where it goes there is not known)."""
        import cv2
        import numpy as np
        words = line["words"]
        x0, y0, x1, y1 = line["box"]
        band_h = y1 - y0
        x1 = min(bgr.shape[1], x1 + band_h)   # a column's last full stop may lie past its box
        if not words or band_h < 8 or x1 - x0 < band_h:
            return
        _, ink = cv2.threshold(cv2.cvtColor(np.ascontiguousarray(bgr[y0:y1, x0:x1]), cv2.COLOR_BGR2GRAY), 0, 1, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
        runs = _inked_col_runs(ink.any(axis=0))
        for a, b in reversed(runs):
            rows = np.flatnonzero(ink[:, a:b].any(axis=1))
            top, bottom = int(rows[0]), int(rows[-1]) + 1
            if b - a > 0.4 * band_h or bottom > 0.5 * band_h or bottom - top > 0.4 * band_h or max(b - a, bottom - top) < 0.12 * band_h:
                continue
            k = sum(1 for word in words if word["box"][0] - x0 < (a + b) / 2) - 1
            if k < 0 or words[k]["box"][2] - x0 - b > 0.5 * band_h:
                continue
            following = words[k + 1]["text"][:1] if k + 1 < len(words) else "x"
            if words[k]["text"][-1:] in "、。，．,." or following in "、。，．,.":
                continue
            paper = 1 - ink[top:bottom, a:b]
            count, _, stats, _ = cv2.connectedComponentsWithStats(np.ascontiguousarray(paper), connectivity=4)
            ring = any(qx > 0 and qy > 0 and qx + qw < b - a and qy + qh < bottom - top for qx, qy, qw, qh, _ in stats[1:count])
            words[k]["text"] += "。" if ring else "、"

    def page_angle(self, bgr, found, reader, own=()):
        """How a page's text runs, from the detector's boxes [(quad, reading score or None)]: None for a page that reads
        as it stands, else {"turn": degrees (a multiple of 90) to turn the page clockwise so its lines run left to
        right, "skew": the angle (degrees, clockwise as shown) they still run at then (0 unless a long line would be
        tilted at it), "vertical": the page stands and its CJK columns run top to bottom (turned 270 they are rows)}.
        Each box follows its line at the line's own angle: the page's long lines (four times longer than tall; its own
        text, `own`, left out: a Word page's level heading beside a pasted scan) give the angle, their median by length. A box
        knows its line's axis but not which way the text runs along it: unless the four longest read surely (0.8) the
        way RapidOCR read them, they are read the other way round too, which stands when it reads 0.2 better (measured:
        upside-down lines 0.45-0.63 as they stand, 1.0 turned). A tall box reads turned both in a page set sideways and
        in a vertical CJK column; cut into square cells laid side by side, only the column still reads: its characters
        stand upright (0.80-0.91, sideways lines 0.32-0.38)."""
        import numpy as np
        def read(image):
            result = _safe_rec(reader, image)
            if result is None:
                return 0.0
            return float((result.scores or (0,))[0]) if (result.txts or ("",))[0] else 0.0
        mean = lambda values: sum(values) / len(values)
        long = [(quad, score, box_frame(quad)) for quad, score in found if not on_text(quad, own)]
        long = [entry for entry in long if entry[2][2] >= 4 * entry[2][3]]
        if len(long) < 3:
            return None
        # (A long box gives its line's angle to a pixel over its length; a short one tilts with its letters' tops and
        # tails, 0.4 degrees on a level title: the median weighs each line by its length.)
        total, angle = sum(frame[2] for _, _, frame in long), None
        for _, _, frame in sorted(long, key=lambda entry: entry[2][1]):
            total -= 2 * frame[2]
            if total <= 0:
                angle = frame[1]
                break
        sample = sorted(long, key=lambda entry: -entry[2][2])[:4]
        if abs(abs(angle) - 90) < 45:
            cells = []
            for quad, _, _ in sample:
                xs, ys = [int(p[0]) for p in quad], [int(p[1]) for p in quad]
                x0, y0, x1, y1 = max(0, min(xs)), max(0, min(ys)), max(xs), max(ys)
                crop = bgr[y0:y1, x0:x1]
                n = max(1, round((y1 - y0) / max(1, x1 - x0)))
                parts = [crop[k * (y1 - y0) // n:(k + 1) * (y1 - y0) // n] for k in range(n)]
                cells.append(read(_concat_cells(parts)))
            if mean(cells) >= 0.6:
                return {"turn": 270, "skew": 0.0, "vertical": True}
        kept = [score if score is not None else read(self.level_crop(bgr, self.frame_of(quad))) for quad, score, _ in sample]
        if mean(kept) < 0.8 and mean([read(self.level_crop(bgr, self.turned_over(self.frame_of(quad)))) for quad, _, _ in sample]) > mean(kept) + 0.2:
            angle += 180
        turn = round(-angle / 90) * 90
        skew = angle + turn if any(tilted(quad, angle + turn) for quad, _, _ in long) else 0.0
        return {"turn": turn % 360, "skew": round(skew, 3), "vertical": False} if turn % 360 or skew else None

    @staticmethod
    def row_groups(pieces):
        """Pieces the detector cut apart on one row (a word beside its ruby, letters set apart, a dense row): boxes of
        about the same height that share most of their rows and stand at most half a height apart. Returns
        [{box, pieces}] left to right; a group of one is that piece."""
        groups = []
        for piece in sorted(pieces, key=lambda p: p["box"][0]):
            x0, y0, x1, y1 = piece["box"]
            ptext = piece.get("text", "").strip()
            for group in groups:
                gx0, gy0, gx1, gy1 = group["pieces"][-1]["box"]
                gtext = group["pieces"][-1].get("text", "").strip()
                low, high = sorted((y1 - y0, gy1 - gy0))
                # A list number, a bullet or a badge beside its line (「2 メアリー：」, the circled I before "Mary") and
                # pieces of two scripts stand apart: read together they become one word drawn at one size. Beside
                # another lone letter a "I" is a spaced heading's l (D i a l o g u e), no list number.
                marker = (MARKER.fullmatch(ptext) and len(gtext) > 2) or (MARKER.fullmatch(gtext) and len(ptext) > 2)
                if ptext and gtext and (marker or cjk(ptext) != cjk(gtext)):
                    continue
                fragment = not ptext or (min(len(ptext), len(gtext)) <= 2 and ptext not in ("→", "←", "↔") and gtext not in ("→", "←", "↔"))
                reach = (1.4 * high if min(x1 - x0, gx1 - gx0) <= 1.5 * low else 0.7 * high) if fragment else 2
                # About the same height, as the docstring says: a kana and its small romaji in a table cell are two things.
                # A spaced Latin heading's lone letters differ more (o beside l: x-height beside ascender).
                latin = fragment and ptext and gtext and not cjk(ptext) and not cjk(gtext)
                if high <= (1.8 if latin else 1.5) * low and abs((y0 + y1) - (gy0 + gy1)) <= 0.5 * high and min(y1, gy1) - max(y0, gy0) >= 0.6 * low and -0.5 * low <= x0 - gx1 <= reach:
                    group["pieces"].append(piece)
                    group["box"] = [min(group["box"][0], x0), min(group["box"][1], y0), max(group["box"][2], x1), max(group["box"][3], y1)]
                    break
            else:
                groups.append({"box": list(piece["box"]), "pieces": [piece]})
        return groups

    @staticmethod
    def read_crop(engine, bgr, box):
        """One crop read as one line: (text, score, words with page boxes), or None."""
        import numpy as np
        from rapidocr.cal_rec_boxes.main import CalRecBoxes
        x0, y0, x1, y1 = box
        crop = np.ascontiguousarray(bgr[y0:y1, x0:x1])
        if crop.shape[0] < 4 or crop.shape[1] < 4:
            return None
        result = _safe_rec(engine, crop, return_word_box=True)
        if result is None:
            return None
        raw = (result.txts or ("",))[0] or ""
        if not raw.strip() or not result.word_results:
            return None
        h, w = crop.shape[:2]
        contents, quads, confs = CalRecBoxes().cal_ocr_word_box(raw, np.array([[0, 0], [w, 0], [w, h], [0, h]]), result.word_results[0])
        quads = CalRecBoxes.adjust_box_overlap(quads)
        words = [{"text": text, "score": round(float(conf), 4),
                  "box": [x0 + int(min(p[0] for p in quad)), y0, x0 + int(math.ceil(max(p[0] for p in quad))), y1]}
                 for text, conf, quad in zip(contents, confs, quads) if text.strip()]
        return raw.strip(), float(result.scores[0]), words

    @staticmethod
    def sure(reading):
        """A re-reading to keep: its characters sure, 0.8 on average (the recognizer's score is their mean), or so
        with its unsure marks' own confidences left out (GENKI's 日· beside 週 read 0.76: 日 0.999, the middle dot 0.53;
        日 was left out, the reading ひ over it). Only a one-character mark's: a word's unit holds no confidence of its
        letters (a tab's icon read "da", 0.94 as a unit, 0.66 its letters)."""
        text, score, units = reading
        marks = [w["score"] for w in units if len(w["text"]) == 1 and not READABLE_CHAR.search(w["text"])]
        rest = len(text) - len(marks)
        return score >= 0.8 or (rest > 0 and (score * len(text) - sum(marks)) / rest >= 0.8)

    @staticmethod
    def _unread_masks(gray, found):
        """Dark-ink mask against local paper background plus coverage masks for detected lines, units, and words."""
        import cv2
        import numpy as np
        heights = sorted(p["box"][3] - p["box"][1] for p in found)
        h = heights[len(heights) // 2]
        # Ink is darker than the paper around it (a closing wider than any letter takes the letters out): orange
        # marks on grey paper count, a coloured band's own colour does not.
        small = cv2.resize(gray, None, fx=0.25, fy=0.25, interpolation=cv2.INTER_AREA)
        k = max(3, int(1.5 * h / 4) | 1)
        paper = cv2.resize(cv2.morphologyEx(small, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (k, k))),
                           gray.shape[::-1], interpolation=cv2.INTER_LINEAR)
        mask = ((paper.astype(np.int16) - gray) > 48).astype(np.uint8)
        covered = np.zeros(gray.shape, bool)
        read_units = np.zeros(gray.shape, bool)
        read_words = np.zeros(gray.shape, bool)
        for p in found:
            lx0, ly0, lx1, ly1 = p["box"]
            covered[ly0:ly1, lx0:lx1] = True
            # A badge a detector box takes in beside its word, which the reading has nothing for (GENKI's げんき Ⅰ: the
            # white I on the orange disc): for a badge, what a reading covers is its units' boxes (a quarter of its line's
            # height past them), not its line's box. Other ink in a box stays read (its unread letters are fill_gaps'.)
            pad = max(2, int(0.25 * (ly1 - ly0)))
            for x0, y0, x1, y1 in ([w["box"] for w in p.get("words") or ()] or [p["box"]]):
                read_units[ly0:ly1, max(lx0, x0 - pad):min(lx1, x1 + pad)] = True
            # The words read, each its own box: a glyph standing in one was read (the padding above would take in a lone
            # kana the detector missed between two read cells of a table row).
            for x0, y0, x1, y1 in (w["box"] for w in p.get("words") or ()):
                read_words[y0:y1, x0:x1] = True
        return h, mask, covered, read_units, read_words

    @staticmethod
    def _cluster_unread_parts(stats, inside, inside_units, h):
        """Filter unread/badge connected components and group side-by-side or stacked letter parts."""
        # Rules, frames and drawings are wider or taller than a letter; a section number's badge (a filled disc or tab,
        # about as tall as two lines of text: 53 x 43 px beside 27 px lines) may be, its glyph inside it is not.
        badge = lambda w, ph, area: area >= 0.6 * w * ph and max(w, ph) <= 2 * min(w, ph) and ph <= 2.5 * h
        # (Each part notes whether it stands in a box: a badge read beside a word, see below.)
        parts = sorted([int(x), int(y), int(x + w), int(y + ph), int(area), within > 0.3 * area]
                       for (x, y, w, ph, area), within, units in zip(stats[1:], inside[1:], inside_units[1:])
                       if area >= 4 and ((within <= 0.3 * area and ((ph <= 1.6 * h and w <= 2 * h) or badge(w, ph, area))) or
                                         (badge(w, ph, area) and units <= 0.3 * area)))
        parent = list(range(len(parts)))
        def root(a):
            while parent[a] != a:
                parent[a] = parent[parent[a]]
                a = parent[a]
            return a
        for a, (ax0, ay0, ax1, ay1, *_) in enumerate(parts):
            for b in range(a + 1, len(parts)):
                bx0, by0, bx1, by1, *_ = parts[b]
                if bx0 > ax1 + 0.5 * h:
                    break
                overlap = min(ay1, by1) - max(ay0, by0)
                # Letters of one word side by side, or stacked parts of one letter (an i's dot, a dakuten).
                if overlap >= 0.3 * min(ay1 - ay0, by1 - by0) or (bx0 < ax1 and -overlap <= 0.4 * h):
                    parent[root(a)] = root(b)
        clusters = {}
        for a, part in enumerate(parts):
            clusters.setdefault(root(a), []).append(part)
        return clusters

    @staticmethod
    def _disc_hole_box(mask, x0, y0, x1, y1, h):
        """Inner paper-coloured glyph bounding box inside a filled badge/disc, or None if not a readable badge."""
        import cv2
        count, _, holes, _ = cv2.connectedComponentsWithStats(1 - mask[y0:y1, x0:x1], connectivity=8)
        holes = [(int(x), int(y), int(x + w), int(y + hh)) for x, y, w, hh, area in holes[1:count]
                 if x > 0 and y > 0 and x + w < x1 - x0 and y + hh < y1 - y0 and area >= 3]
        if not holes or max(b[3] for b in holes) - min(b[1] for b in holes) < max(8, 0.3 * h):
            return None
        return (x0 + min(b[0] for b in holes), y0 + min(b[1] for b in holes),
                x0 + max(b[2] for b in holes), y0 + max(b[3] for b in holes))

    def unread_ink(self, engine, bgr, gray, found, detections, badges=None):
        """Text no detector box takes in: the detector misses small or thin glyphs standing alone (a spaced heading's
        i, l, o; a footnote's 9; a lone kana or digit), and their ink would stay in the backdrop as a picture of text.
        Text-sized ink clusters outside every box are read alone and kept as pieces when the reading is sure and has a
        letter, a digit or a note mark (a drawing's strokes read as nothing, or unsure). In a picture region a cluster
        counts only beside a row the detector found: the layout model may call a spaced heading an image."""
        import cv2
        import numpy as np
        if not found:
            return []
        h, mask, covered, read_units, read_words = self._unread_masks(gray, found)
        count, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
        # Ink a box takes in was read; a box's padding grazing a badge beside its line (the orange disc of a section
        # number by its heading) is no reading of it: read is ink more than 30% inside boxes.
        inside = np.bincount(labels[covered], minlength=count)
        inside_units = np.bincount(labels[read_units], minlength=count)
        clusters = self._cluster_unread_parts(stats, inside, inside_units, h)
        pictures = [r["bbox"] for r in detections or () if r["label"] in ("image", "chart", "seal")]
        pieces = []
        for members in clusters.values():
            x0, y0 = min(p[0] for p in members), min(p[1] for p in members)
            x1, y1 = max(p[2] for p in members), max(p[3] for p in members)
            disc = None
            if sum(p[4] for p in members) > 0.7 * (x1 - x0) * (y1 - y0) and min(x1 - x0, y1 - y0) >= 0.5 * h:
                disc = [int(x0), int(y0), int(x1), int(y1)]
                # A filled shape (a badge, a bullet; not a thin l or ー): its text is the paper-coloured glyph inside it
                # (a white 6 on an orange badge), boxed alone so that it is erased and drawn on the badge's colour.
                # All of it: a thin diagonal (a 7's) leaves its paper in corner-touching pieces.
                inner = self._disc_hole_box(mask, x0, y0, x1, y1, h)
                if not inner:
                    continue
                x0, y0, x1, y1 = inner
            ch = y1 - y0
            if ch < max(8, 0.3 * h) or ch > 1.6 * h:   # 8 px at 200 dpi: smaller than any print (a drawing's dot)
                continue
            cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
            if any(px0 <= cx <= px1 and py0 <= cy <= py1 for px0, py0, px1, py1 in pictures) and not any(
                    min(y1, b[3]) - max(y0, b[1]) >= 0.6 * min(ch, b[3] - b[1]) and max(ch, b[3] - b[1]) <= 1.6 * min(ch, b[3] - b[1])
                    and max(x0, b[0]) - min(x1, b[2]) <= 3 * h for b in (p["box"] for p in found)):
                continue
            # A badge in a word's box beside it (GENKI's げんき Ⅰ) is a picture, its glyph left drawn in it: read as text, its
            # glyph was erased from the disc and the row it joined lost its place (an audio icon's strokes read 川, too).
            if disc and any(p[5] for p in members):
                if badges is not None:
                    badges.append(disc)
                continue
            # A glyph a word already read stands in (a badge's I, read by the detector: the disc round it is no
            # reading of it, and read again here the row said I I) was read.
            if read_words[y0:y1, x0:x1].mean() > 0.6:
                continue
            pad = max(2, int(0.1 * ch))   # as tight as the detector's own boxes: row_groups compares heights
            box = [max(0, x0 - pad), max(0, y0 - pad), min(gray.shape[1], x1 + pad), min(gray.shape[0], y1 + pad)]
            reading = self.read_crop(engine, bgr, box)
            if reading and self.sure(reading) and READABLE_CHAR.search(reading[0]):
                pieces.append({"box": box, "text": reading[0], "score": reading[1], "words": reading[2]})
        return pieces

    def fill_gaps(self, engine, bgr, line, spans):
        """Ink spans (page columns) of `line` no character of its reading covers, read again with two reading units on
        each side for context (alone, い⁹ read as 119): what the new reading has between those units' texts goes into
        the line when the reading is sure and it has a letter or digit (between two CJK characters, a CJK one). Returns
        whether the line changed."""
        words, text = line["words"], line["text"]
        at, ends = 0, []
        for w in words:
            found = text.find(w["text"], at)
            at = found + len(w["text"]) if found >= 0 else at
            ends.append(at)
        flat = lambda units: re.sub(r"\s+", "", "".join(w["text"] for w in units))
        y0, y1 = line["box"][1], line["box"][3]
        pad = max(2, int(0.15 * (y1 - y0)))
        changed = False
        for sx0, sx1 in reversed(spans):   # right to left: the offsets before a span stay valid
            k = sum(1 for w in words if (w["box"][0] + w["box"][2]) / 2 < (sx0 + sx1) / 2)
            before, after = words[max(0, k - 2):k], words[k:k + 2]
            box = [max(0, (before[0]["box"][0] if before else sx0) - pad), y0, (after[-1]["box"][2] if after else sx1) + pad, y1]
            reading = self.read_crop(engine, bgr, box)
            if not reading or not self.sure(reading):
                continue
            # The crop's edges may take in a sliver of the next unit out ("ぐらいaft" for ぐら|·|af): the neighbours'
            # texts are found, not required at the ends. Nor need the outer units be read at all: the crop's edge may
            # cut one (日本の祝日's J, its box a few pixels short of its ink: 本の祝日 read, 祝 between の and 日, and
            # the furigana しゅくじつ fell on the one 日 left); the units beside the gap must.
            read, anchors = re.sub(r"\s+", "", reading[0]), None
            for head in dict.fromkeys((flat(before), flat(before[-1:]))):
                i = read.find(head)
                for tail in dict.fromkeys((flat(after), flat(after[:1]))) if i >= 0 else ():
                    j = read.find(tail, i + len(head)) if tail else len(read)
                    if j > i + len(head):
                        anchors = i, head, j
                        break
                if anchors:
                    break
            if not anchors:
                continue
            i, head, j = anchors
            middle = read[i + len(head):j]
            # The new characters' own columns (the reading's units; ink beside them, an unread superscript, stays).
            at, cols = 0, []
            for unit in reading[2]:
                unit_text = re.sub(r"\s+", "", unit["text"])
                if at < j and at + len(unit_text) > i + len(head):
                    cols.append(unit["box"])
                at += len(unit_text)
            nx0, nx1 = (max(sx0, min(b[0] for b in cols)), min(sx1, max(b[2] for b in cols))) if cols else (sx0, sx1)
            left, right = before[-1] if before else None, after[0] if after else None
            if not re.search(r"[^\W_]", middle) or (left and right and cjk(left["text"][-1]) and cjk(right["text"][0]) and not cjk(middle)):
                continue
            band, piece = y1 - y0, middle
            if left and not cjk(left["text"][-1] + piece[0]) and sx0 - left["box"][2] >= 0.25 * band:
                piece = " " + piece
            if right and not cjk(piece[-1] + right["text"][0]) and right["box"][0] - sx1 >= 0.25 * band:
                piece += " "
            offset = ends[k - 1] if k else 0
            text = text[:offset] + piece + text[offset:]
            words.insert(k, {"text": middle, "score": round(reading[1], 4), "box": [nx0, y0, max(nx0 + 1, nx1), y1]})
            changed = True
        if changed:
            line["text"], line["words"] = text, words
        return changed

    def _classify_detections(self, engine, bgr, result, angled):
        found, turns = [], []
        words_of = result.word_results or [()] * len(result.txts or ())
        for points, text, score, words in zip(result.boxes if result.boxes is not None else [], result.txts or (), result.scores or (), words_of):
            text = (text or "").strip()
            score = float(score)
            entry = {"box": _quad_bbox(points), "text": text, "score": score, "quad": points,
                     "words": [{"text": w[0], "score": round(float(w[1]), 4), "box": _quad_bbox(w[2])} for w in (words or ()) if w and w[0].strip()]}
            _, own, length, height = box_frame(points)
            vertical = abs(abs(own) - 90) <= 1 and length >= 2 * height
            if angled and tilted(points):
                if text and score >= 0.5:
                    turns.append((entry, None))
                else:
                    best = self.level_reading(engine, bgr, points, score)
                    if best and self.sure(best[1]) and _alnum_count(best[1][0]) >= 2:
                        entry["words"] = []
                        turns.append((entry, best))
            elif angled and vertical:
                if text and score >= 0.5 and turned_label(entry):
                    turns.append((entry, None))
                elif score < 0.8:
                    best = self.turned_vertical(engine, bgr, points, score)
                    if best:
                        entry["words"] = []
                        turns.append((entry, best))
                    elif text and score >= 0.5:
                        found.append(entry)
                else:
                    found.append(entry)
            elif text and score >= 0.5:
                found.append(entry)
        return found, turns

    def _reread_row_groups(self, engine, bgr, found):
        """A row cut into pieces is read again whole: a piece alone lacks the line's context (カ read as 力)."""
        lines = []
        def covers(box, other):
            area = max(1, (other[2] - other[0]) * (other[3] - other[1]))
            return max(0, min(box[2], other[2]) - max(box[0], other[0])) * max(0, min(box[3], other[3]) - max(box[1], other[1])) > 0.3 * area
        for group in self.row_groups(found):
            # The group's box would also take in a piece between its own (a kana's romaji in the next cell): read
            # twice, once glued to the kana. Such a group keeps its pieces. A piece of the next row that the box's
            # edge only grazes stands outside it, its middle beyond the box: a reading under the row, where one tall
            # kanji takes the box down (GENKI's 日·週·月·年 over ひ しゅう つき とし: kept in pieces, its dots were lost).
            clear = not any(covers(group["box"], piece["box"]) and group["box"][1] <= (piece["box"][1] + piece["box"][3]) / 2 <= group["box"][3]
                            for piece in found if piece not in group["pieces"])
            reading = self.read_crop(engine, bgr, group["box"]) if len(group["pieces"]) > 1 and clear else None
            if reading and reading[1] >= 0.5:
                lines.append({"box": group["box"], "text": reading[0], "score": reading[1], "words": reading[2]})
            else:
                lines.extend(group["pieces"])
        return lines

    def _reread_empty_regions(self, engine, bgr, lines, detections, turned_boxes):
        """Read layout LINE_REGIONS where the text detector missed all or most of a line."""
        heights = sorted(line["box"][3] - line["box"][1] for line in lines)
        for region in detections or ():
            if region["label"] not in LINE_REGIONS:
                continue
            x0, y0, x1, y1 = region["bbox"]
            within = [line for line in lines if x0 <= (line["box"][0] + line["box"][2]) / 2 <= x1 and y0 <= (line["box"][1] + line["box"][3]) / 2 <= y1]
            covered = sum(line["box"][2] - line["box"][0] for line in within)
            partial = within and region["label"] in ("paragraph_title", "doc_title", "figure_title", "header", "header_image", "footer", "footer_image") and covered < 0.4 * (x1 - x0)
            if (within and not partial) or (heights and y1 - y0 > 2 * heights[len(heights) // 2]) or x1 - x0 < y1 - y0:
                continue
            # Only where the detector found nothing: a line reaching into the region (its centre may lie outside, as a
            # kana's and its romaji's do in a table cell) would be read twice.
            overlap = lambda b: max(0, min(x1, b[2]) - max(x0, b[0])) * max(0, min(y1, b[3]) - max(y0, b[1]))
            if any(overlap(b) > 0.3 * (b[2] - b[0]) * (b[3] - b[1]) for b in [line["box"] for line in lines if line not in within] + turned_boxes):
                continue
            reading = self.read_crop(engine, bgr, [max(0, x0), max(0, y0), x1, y1])
            if reading and reading[1] >= 0.5 and len(reading[0]) > sum(len(line["text"]) for line in within):
                lines = [line for line in lines if line not in within]
                lines.append({"box": [max(0, x0), max(0, y0), x1, y1], "text": reading[0], "score": reading[1], "words": reading[2]})
        return lines

    def page_lines(self, engine, bgr, gray, result, detections, angled=True, badges=None):
        found, turns = self._classify_detections(engine, bgr, result, angled)
        # A line set at an angle is read and measured in its own frame; its level box still covers its ink for the
        # rest of the page (unread ink, a region with nothing found in it).
        found += self.unread_ink(engine, bgr, gray, found + [entry for entry, _ in turns], detections, badges=badges)
        turned_boxes = [entry["box"] for entry, _ in turns]
        for line in found:
            line.pop("quad", None)
        lines = self._reread_row_groups(engine, bgr, found)
        lines = self._reread_empty_regions(engine, bgr, lines, detections, turned_boxes)
        for line in sorted(lines, key=lambda l: l["box"][1] - l["box"][3]):
            self.measure_line(gray, line, lines, lambda spans: self.fill_gaps(engine, bgr, line, spans))
            line["score"] = round(line["score"], 4)
        return lines + [line for line in (self.angled_line(engine, bgr, entry["quad"], best, entry["score"]) for entry, best in turns) if line]

    @staticmethod
    def frame_of(quad):
        """A tilted box in its own frame: the page turned about the corner its text starts at by its angle, so the line
        lies level there (page pixels; the corner stays where it is): {box, angle, origin}."""
        (ox, oy), angle, length, height = box_frame(quad)
        return {"box": [round(ox, 2), round(oy, 2), round(ox + length, 2), round(oy + height, 2)], "angle": round(angle, 3), "origin": [round(ox, 2), round(oy, 2)]}

    @staticmethod
    def level_crop(bgr, frame):
        """The pixels of a frame_of box, its line level (cubic, as RapidOCR cuts its boxes out)."""
        import cv2
        x0, y0, x1, y1 = frame["box"]
        matrix = cv2.getRotationMatrix2D(tuple(frame["origin"]), frame["angle"], 1.0)
        matrix[0, 2] -= x0
        matrix[1, 2] -= y0
        return cv2.warpAffine(bgr, matrix, (max(1, math.ceil(x1 - x0)), max(1, math.ceil(y1 - y0))), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)

    def read_frame(self, engine, bgr, frame):
        crop = self.level_crop(bgr, frame)
        h, w = crop.shape[:2]
        return self.read_crop(engine, crop, [0, 0, w, h]), crop

    def turned_vertical(self, engine, bgr, quad, raw_score):
        """A tall vertical box (`abs(abs(own) - 90) <= 1`, `length >= 2 * height`) whose first-pass reading was not a
        turned Latin label and scored under 0.8: upright vertical CJK columns read surely on the first pass, while a
        sideways -90 degree CJK (or misread Latin) label lies upside down there and reads surely only turned over. Only
        a sure multi-character reading clearly beating the upright direction is turned, so upright CJK columns and
        oversized single-character boxes stay upright."""
        frame = self.frame_of(quad)
        over = self.turned_over(frame)
        r1, crop1 = self.read_frame(engine, bgr, over)
        r0 = crop0 = None
        checked_r0 = False
        if r1 and self.sure(r1) and _alnum_count(r1[0]) >= 2 and r1[1] > raw_score + 0.2:
            r0, crop0 = self.read_frame(engine, bgr, frame)
            checked_r0 = True
            r0_score = r0[1] if r0 else 0.0
            r0_alnums = _alnum_count(r0[0]) if r0 else 0
            if (raw_score < 0.5 and r0_alnums < 2) or r1[1] > r0_score + 0.2:
                return over, r1, crop1
        if raw_score < 0.5:
            if not checked_r0:
                r0, crop0 = self.read_frame(engine, bgr, frame)
            if r0 and self.sure(r0) and turned_label({"quad": quad, "text": r0[0]}):
                return frame, r0, crop0
        return None

    def angled_line(self, engine, bgr, quad, best=None, raw_score=None):
        """A line set at an angle (a label, a stamp, a note up the margin), read and measured level in its own frame
        (frame_of), as every level line is: box, words and ink in that frame, with its `angle` and `origin`. A box
        RapidOCR's direction rule turns the wrong way reads upside down: read turned over, the better reading stands
        (the frame turned a half turn about the box's far corner). None when nothing reads."""
        import cv2
        best = best or self.level_reading(engine, bgr, quad, raw_score)
        if not best or best[1][1] < 0.5:
            return None
        frame, (text, score, words), crop = best
        h, w = crop.shape[:2]
        line = {"box": [0, 0, w, h], "text": text, "score": score, "words": words}
        self.measure_line(cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY), line, [line], lambda spans: self.fill_gaps(engine, crop, line, spans))
        ox, oy = frame["box"][0], frame["box"][1]
        shift = lambda b: [b[0] + ox, b[1] + oy, b[2] + ox, b[3] + oy]
        line["box"] = shift(line["box"])
        for word in line["words"]:
            word["box"] = shift(word["box"])
            if "ink" in word:
                word["ink"] = [word["ink"][0] + oy, word["ink"][1] + oy]
        if "ink" in line:
            line["ink"] = [line["ink"][0] + oy, line["ink"][1] + oy]
        line.update(score=round(line["score"], 4), angle=frame["angle"], origin=frame["origin"])
        return line

    def level_reading(self, engine, bgr, quad, raw_score=None):
        """A tilted box read level both ways round (frame_of, then turned_over unless the first reading is sure): RapidOCR's
        direction rule may turn a box the wrong way. When `raw_score` was already under 0.8, both directions are tried
        so an upside-down misread near 0.8 does not hide the true reading. (frame, reading, crop) of the surer reading;
        None if neither reads."""
        best = None
        frame = self.frame_of(quad)
        for candidate in (frame, self.turned_over(frame)):
            reading, crop = self.read_frame(engine, bgr, candidate)
            if reading and (best is None or reading[1] > best[1][1]):
                best = (candidate, reading, crop)
            if best and best[1][1] >= 0.8 and (raw_score is None or raw_score >= 0.8):
                break
        return best

    @staticmethod
    def turned_over(frame):
        """The same box read the other way: its frame a half turn round, starting at the far corner."""
        x0, y0, x1, y1 = frame["box"]
        r = math.radians(frame["angle"])
        length, height = x1 - x0, y1 - y0
        # The far corner, on the page: the origin plus the box's length along the text and its height across it.
        ox = frame["origin"][0] + length * math.cos(r) - height * math.sin(r)
        oy = frame["origin"][1] + length * math.sin(r) + height * math.cos(r)
        return {"box": [round(ox, 2), round(oy, 2), round(ox + length, 2), round(oy + height, 2)], "angle": round(frame["angle"] + 180, 3), "origin": [round(ox, 2), round(oy, 2)]}

    @staticmethod
    def _line_ink_mask(gray, box):
        """Otsu foreground mask on `gray[y0:y1, x0:x1]` with table rules crossing the box stripped."""
        import numpy as np
        x0, y0, x1, y1 = box
        crop = gray[y0:y1, x0:x1]
        # Letters are the minority side of the crop's Otsu split (light letters on a coloured cover too); a crop
        # without contrast keeps the box.
        counts = np.bincount(crop.ravel(), minlength=256).astype("float64")
        levels = np.arange(256)
        below, mass = np.cumsum(counts), np.cumsum(counts * levels)
        above = below[-1] - below
        with np.errstate(divide="ignore", invalid="ignore"):
            between = (mass[-1] * below / below[-1] - mass) ** 2 / (below * above)
        split = int(np.nanargmax(np.where(np.isfinite(between), between, np.nan))) if np.isfinite(between).any() else 255
        dark = crop <= split
        letters_dark = dark.sum() <= dark.size / 2
        letters = dark if letters_dark else ~dark
        # A table's rules crossing the box are no letters: rows and columns inked nearly end to end that run on past
        # the box. A letter's own stroke ends inside it: in a tight box an l, a 1 or an L's stem spans it too.
        inked = lambda pixels: (pixels <= split) == letters_dark
        ch, cw = crop.shape
        none = lambda n: np.zeros(n, dtype=bool)
        rules_x = (letters.mean(axis=0) > 0.8) & ((inked(gray[y0 - 1, x0:x0 + cw]) if y0 > 0 else none(cw))
                                                  | (inked(gray[y0 + ch, x0:x0 + cw]) if y0 + ch < gray.shape[0] else none(cw)))
        rules_y = (letters.mean(axis=1) > 0.8) & ((inked(gray[y0:y0 + ch, x0 - 1]) if x0 > 0 else none(ch))
                                                  | (inked(gray[y0:y0 + ch, x0 + cw]) if x0 + cw < gray.shape[1] else none(ch)))
        # (With their blended edges: a rule's grey side columns left specks the height of the box beside a cell's
        # word, and its letters measured the whole box tall: che beside its cell's rule.)
        spread = lambda r: r | np.concatenate(([False], r[:-1])) | np.concatenate((r[1:], [False]))
        rules_x, rules_y = spread(rules_x), spread(rules_y)
        letters = letters & ~rules_y[:, None] & ~rules_x[None, :]
        contrast = abs(float(crop[dark].mean()) - float(crop[~dark].mean())) if dark.any() and (~dark).any() else 0
        rows = letters.sum(axis=1) if contrast >= 40 else np.zeros(crop.shape[0], dtype=int)
        return letters, rows

    @staticmethod
    def _strip_stacked_rows(rows, line, all_lines):
        """Split vertically overlapping stacked boxes (furigana over/under a word, tight cell rows) at their min-ink row."""
        x0, y0, x1, y1 = line["box"]
        h = y1 - y0
        for other in all_lines:
            if other is line:
                continue
            ox0, oy0, ox1, oy1 = other["box"]
            oh = oy1 - oy0
            if oh > 3 * h:
                continue   # display lettering (a cover's title) over the line is no neighbouring row
            if min(x1, ox1) - max(x0, ox0) <= 0.3 * min(x1 - x0, ox1 - ox0) or abs((y0 + y1) - (oy0 + oy1)) < 0.4 * min(h, oh):
                continue
            if "ink" in other and oh > 1.2 * h:
                ot, ob = other["ink"]
                if (y0 + y1) > (ot + ob) and y0 < ob + 2 < y1:
                    rows[:max(0, ob + 2 - y0)] = 0
                elif (y0 + y1) < (ot + ob) and y0 < ot - 2 < y1:
                    rows[max(0, ot - 2 - y0):] = 0
            ov0, ov1 = max(y0, oy0), min(y1, oy1)
            if ov1 > ov0 and ov1 - ov0 < 0.6 * min(h, oh):
                split_y = ov0 + int(rows[ov0 - y0:ov1 - y0].argmin())
                if (y0 + y1) > (oy0 + oy1):
                    rows[:max(0, split_y - y0 + 1)] = 0
                else:
                    rows[max(0, split_y - y0):] = 0

    @staticmethod
    def _vertical_band(rows, crop_width):
        """Top and bottom crop row indices of the line's own letters (dropping touching rows, rules, and ruby under)."""
        inked = rows >= max(1, min(2, int(0.05 * rows.max())))
        runs = [(a, b - 1) for a, b in _mask_runs(inked)]
        heaviest = max(range(len(runs)), key=lambda k: rows[runs[k][0]:runs[k][1] + 1].sum())
        # A neighbouring row's letters enter the padded box across its top or bottom edge; a letter's own parts
        # stand apart inside it (こ's two strokes, a dakuten, an i's dot, an accent).
        # Nor are a rule or a frame's edge crossing the box (one or two rows inked most of the way across: an i's dot
        # or an accent is a letter wide), nor a row of smaller text set apart under the letters (a tab's furigana under
        # its 第5課, a ruby, an underline): a line's letters run down to their descenders unbroken.
        body = runs[heaviest][1] - runs[heaviest][0] + 1
        thin = lambda run: run[1] - run[0] + 1 <= max(2, 0.35 * body) and rows[run[0]:run[1] + 1].max() >= 0.6 * crop_width
        under = lambda k, run: k > heaviest and run[1] - run[0] + 1 < 0.5 * body
        kept = [run for k, run in enumerate(runs) if k == heaviest or (run[0] > 0 and run[1] < len(rows) - 1 and not thin(run) and not under(k, run))]
        return int(kept[0][0]), int(kept[-1][1])

    @staticmethod
    def _reread_line_gaps(columns, line, x0, band_h, reread):
        """Re-read letter-wide inked column spans uncovered by any reading unit."""
        import numpy as np
        covered = np.zeros(columns.size, dtype=bool)
        for w in line["words"]:
            covered[max(0, int(w["box"][0] - x0 - 0.15 * band_h)):max(0, math.ceil(w["box"][2] - x0 + 0.15 * band_h))] = True
        loose = columns & ~covered
        spans = []
        for start, end in _mask_runs(loose):
            if spans and start - spans[-1][1] <= 0.5 * band_h and not covered[spans[-1][1]:start].any():
                spans[-1][1] = end
            else:
                spans.append([start, end])
        spans = [[x0 + a, x0 + b] for a, b in spans if int(loose[a:b].sum()) >= 0.35 * band_h]
        return bool(spans and reread(spans))

    @staticmethod
    def _detect_leaders(words, ink_band, x0, band_h):
        """Find dotted TOC leaders between adjacent words that the reader omitted."""
        import numpy as np
        leaders = {}
        for k in range(len(words) - 1):
            a, b = int(words[k]["box"][2] - x0), int(words[k + 1]["box"][0] - x0)
            if b - a < band_h or re.search(r"[.…·・]", words[k]["text"][-1:] + words[k + 1]["text"][:1]):
                continue
            marks = _mask_runs(ink_band[:, max(0, a):max(0, b)].any(axis=0))
            rows_of = [np.flatnonzero(ink_band[:, max(0, a) + u:max(0, a) + v].any(axis=1)) for u, v in marks]
            # (Its dots alone: a letter's edge the word's box left out stands at either end.)
            dot = [v - u <= 0.3 * band_h and r.size > 0 and r[-1] - r[0] <= 0.3 * band_h for (u, v), r in zip(marks, rows_of)]
            runs, start = [], None
            for i, d in enumerate(dot + [False]):
                if d and start is None:
                    start = i
                elif not d and start is not None:
                    runs.append((start, i))
                    start = None
            if not runs:
                continue
            first, end = max(runs, key=lambda run: run[1] - run[0])
            dots = marks[first:end]
            pitches = np.diff([u for u, _ in dots])
            if len(dots) >= 4 and pitches.min() >= 0.6 * np.median(pitches) and pitches.max() <= 1.6 * np.median(pitches):
                leaders[k] = [x0 + max(0, a) + dots[0][0], words[k]["box"][1], x0 + max(0, a) + dots[-1][1], words[k]["box"][3]]
        return leaders

    @classmethod
    def _split_and_space_words(cls, line, ink_band, gaps, text, x0, h, band_h):
        """Infer spaces from ink gaps, insert dotted leaders, merge unspaced tokens, and split mixed-script words."""
        words = line["words"]
        at = 0
        space_before = [False] * len(words)
        for k, w in enumerate(words):
            found = text.find(w["text"], at)
            if found >= 0:
                space_before[k] = k > 0 and any(c.isspace() for c in text[at:found])
                at = found + len(w["text"])
            else:
                space_before[k] = k > 0
        gap_of = {}
        for k in range(len(words) - 1):
            x = (words[k]["box"][2] + words[k + 1]["box"][0]) / 2 - x0
            near = [g for g in gaps if g[0] - 0.35 * h <= x <= g[1] + 0.35 * h]
            if near:
                gap_of[k] = max(near, key=lambda g: g[1] - g[0])
        # Letters set apart: blanks between them a fifth of the line's height or more (running text: 1-3 px).
        spaced_apart = lambda widths: bool(widths) and widths[len(widths) // 2] >= 0.18 * band_h
        # Blanks inside Latin words (Japanese characters stand apart anyway and would make any line look spaced).
        latin = [w["box"] for w in words if len(w["text"]) > 1 and re.search(r"[A-Za-z]", w["text"]) and not cjk(w["text"])]
        inside_latin = lambda g: any(b[0] - x0 < (g[0] + g[1]) / 2 < b[2] - x0 for b in latin)
        letter_gaps = sorted(g[1] - g[0] for g in gaps if inside_latin(g) and g not in [gap_of[i] for i in gap_of if space_before[i + 1]])
        # Only letters set far apart (a letter-spaced heading: "T ime") lose a space as narrow as their own letter
        # gaps; in running text (letter gaps ~1-3 px) a word space can be under 1.6 of them ("Tosayonehour...").
        if len(letter_gaps) >= 2 and spaced_apart(letter_gaps):
            typical = letter_gaps[len(letter_gaps) // 2]
            for k, gap in gap_of.items():
                if space_before[k + 1] and gap[1] - gap[0] < 1.6 * typical:
                    space_before[k + 1] = False
        # Where PP-OCR omitted a space across a wide blank gap or between scripts (a number, a badge or Latin text
        # beside Japanese, or two Japanese phrases set apart), keep the words apart so each stands under its own ruby.
        for k in range(len(words) - 1):
            a, b = words[k]["text"], words[k + 1]["text"]
            gw = (gap_of[k][1] - gap_of[k][0]) if k in gap_of else 0
            if a in ("*", "•", "·") and gw >= 4:
                space_before[k + 1] = True
            elif b.startswith("(") and gw >= 6:
                space_before[k + 1] = True
            elif cjk(a) and cjk(b) and gw >= max(14, 0.55 * band_h):
                space_before[k + 1] = True
        # Japanese beside Latin letters with any blank between (a kana and its romaji in a table cell, "add" before
        # ぐらい): two words, each sized and placed as itself.
        # (So too a number beside letters with a blank between: a list's 2 before its "Adjectives", which took the
        # word's colour and lost its column; a digit inside a word, 2nd or B2B, has none.)
        number_apart = lambda a, b: bool(a) and bool(b) and a.isdigit() != b.isdigit() and (a.isalpha() or b.isalpha() or wide(a) or wide(b))
        for k in range(len(words) - 1):
            a, b = words[k]["text"], words[k + 1]["text"]
            if (wide(a[-1:]) == wide(b[:1]) or not re.search(r"[A-Za-z0-9]", a[-1:] + b[:1])) and not number_apart(a[-1:], b[:1]):
                continue
            # A digit needs a wider blank: 「2 メアリー」 is a line number, 「3時間」 one word.
            need = (0.3 if re.search(r"[0-9]", a[-1:] + b[:1]) else 0.15) * band_h
            mid = (words[k]["box"][2] + words[k + 1]["box"][0]) / 2 - x0
            if any(g1 - g0 >= need and g0 - 0.5 * h <= mid <= g1 + 0.5 * h for g0, g1 in gaps):
                space_before[k + 1] = True
        # A blank about an em wide or more separates columns (a speaker's name and the line, a word and its
        # meaning): the word boundary nearest it is kept, or one word would span both columns and be squeezed.
        for g0, g1 in gaps if len(words) >= 2 else ():
            if g1 - g0 < max(14, 0.9 * band_h):
                continue
            centre = (g0 + g1) / 2 + x0
            k = min(range(len(words) - 1), key=lambda k: abs((words[k]["box"][2] + words[k + 1]["box"][0]) / 2 - centre))
            if abs((words[k]["box"][2] + words[k + 1]["box"][0]) / 2 - centre) <= (g1 - g0) / 2 + 0.8 * h:
                space_before[k + 1] = True
        leaders = cls._detect_leaders(words, ink_band, x0, band_h)
        if leaders:
            with_leaders, spaced_too = [], []
            for k, w in enumerate(words):
                with_leaders.append(w)
                spaced_too.append(space_before[k])
                if k in leaders:
                    with_leaders.append({"text": "……", "score": w["score"], "box": leaders[k]})
                    spaced_too.append(False)
                    space_before[k + 1] = False
            words, space_before = with_leaders, spaced_too
        # (Each word keeps where the reader set its pieces, `parts` [text, x0, x1]: Japanese is read a character or
        # two at a time, and furigana is set over single characters; spread evenly over the joined word, a reading
        # fell on the character beside its own where the word holds narrow marks: メアリー・ハート.)
        merged = [dict(words[0], parts=[[words[0]["text"], words[0]["box"][0], words[0]["box"][2]]])]
        for k in range(1, len(words)):
            if not space_before[k]:
                last = merged[-1]
                last["parts"] = last["parts"] + [[words[k]["text"], words[k]["box"][0], words[k]["box"][2]]]
                last["text"] += words[k]["text"]
                last["score"] = min(last["score"], words[k]["score"])
                last["box"] = [min(last["box"][0], words[k]["box"][0]), min(last["box"][1], words[k]["box"][1]),
                               max(last["box"][2], words[k]["box"][2]), max(last["box"][3], words[k]["box"][3])]
            else:
                merged.append(dict(words[k], parts=[[words[k]["text"], words[k]["box"][0], words[k]["box"][2]]]))
        # A word with a blank inside it (a whole line read as one: 「2メアリー：」, 「かka」) is cut there when the blank
        # is about an em wide or separates Japanese from Latin letters or digits; the cut falls between the characters
        # whose widths (Japanese ~1 em, Latin ~0.55) reach the blank.
        cut = []
        for word in merged:
            pieces = [word]
            for g0, g1 in gaps:
                piece = pieces[-1]
                chars = list(piece["text"])
                wx0, wx1 = piece["box"][0] - x0, piece["box"][2] - x0
                if len(chars) < 2 or not (wx0 < g0 and g1 < wx1):
                    continue
                weights = [1.0 if wide(c) else 0.55 for c in chars]
                total, at, reach = sum(weights), 0.0, ((g0 + g1) / 2 - wx0) / (wx1 - wx0)
                ends = []
                for c, weight in enumerate(weights[:-1]):
                    at += weight
                    ends.append((abs(at / total - reach), c + 1))
                split = min(ends)[1]
                a, b = chars[split - 1], chars[split]
                digit = a.isdigit() != b.isdigit()
                scripts = (wide(a) != wide(b) and re.search(r"[A-Za-z0-9]", a + b)) or number_apart(a, b)
                if g1 - g0 >= max(14, 0.9 * band_h) or (scripts and g1 - g0 >= (0.3 if digit else 0.15) * band_h):
                    # Each side keeps the reader's places of its own characters when the cut falls between two of
                    # its pieces (Speech: | ～と思います): dropped, the Japanese side's characters were spread evenly
                    # over it, and おも over 思 stood over the と before it.
                    own = piece.get("parts") or []
                    lengths = [len(part[0]) for part in own]
                    cut_at = next((i for i in range(1, len(own)) if sum(lengths[:i]) == split), None)
                    left_parts, right_parts = (own[:cut_at], own[cut_at:]) if cut_at else (None, None)
                    left = dict(piece, text="".join(chars[:split]), box=[piece["box"][0], piece["box"][1], x0 + g0, piece["box"][3]], parts=left_parts)
                    right = dict(piece, text="".join(chars[split:]), box=[x0 + g1, piece["box"][1], piece["box"][2], piece["box"][3]], parts=right_parts)
                    pieces[-1:] = [left, right]
            cut.extend(pieces)
        single = len(words) == 1 and len(cut) == 1
        line["words"] = cut
        line["text"] = text if single else " ".join(w["text"] for w in cut)

    @staticmethod
    def _align_cjk_parts(parts, own, x0):
        """Deal a CJK word's ink shapes left-to-right into its `parts` runs as close as possible to their places."""
        marks = sorted(((int(sh[0]), int(sh[0] + sh[2])) for sh in own), key=lambda m: m[0] + m[1])
        n, m = len(parts), len(marks)
        if m < n:
            return
        want = [(part[1] + part[2]) / 2 - x0 for part in parts]
        spans = [[None] * (m + 1) for _ in range(m + 1)]
        for a in range(m):
            lo, hi = marks[a]
            for b in range(a + 1, m + 1):
                lo, hi = min(lo, marks[b - 1][0]), max(hi, marks[b - 1][1])
                spans[a][b] = (lo, hi)
        inf = float("inf")
        best = [[inf] * (m + 1) for _ in range(n + 1)]
        back = [[0] * (m + 1) for _ in range(n + 1)]
        best[0][0] = 0.0
        for i in range(1, n + 1):
            for b in range(i, m - (n - i) + 1):
                for a in range(i - 1, b):
                    if best[i - 1][a] == inf:
                        continue
                    lo, hi = spans[a][b]
                    cost = best[i - 1][a] + abs((lo + hi) / 2 - want[i - 1])
                    if cost < best[i][b]:
                        best[i][b], back[i][b] = cost, a
        if best[n][m] < inf:
            b = m
            for i in range(n, 0, -1):
                a = back[i][b]
                lo, hi = spans[a][b]
                parts[i - 1] = [parts[i - 1][0], x0 + lo, x0 + hi]
                b = a

    @classmethod
    def _tighten_word_boxes(cls, words, ink_band, columns, x0, y0, top, h, crop_w):
        """Tighten each word's horizontal box to its inked columns and compute its vertical `ink` band."""
        import cv2
        import numpy as np
        _, _, shapes, centres = cv2.connectedComponentsWithStats(ink_band.astype(np.uint8), connectivity=8)
        for k, w in enumerate(words):
            mid_l = round((words[k - 1]["box"][2] + w["box"][0]) / 2) - x0 if k > 0 else 0
            mid_r = round((w["box"][2] + words[k + 1]["box"][0]) / 2) - x0 if k < len(words) - 1 else crop_w
            left = 0 if k == 0 else max(0, min(crop_w, max(mid_l, w["box"][0] - x0 - int(0.35 * h))))
            right = crop_w if k == len(words) - 1 else max(left, min(crop_w, min(mid_r, w["box"][2] - x0 + int(0.35 * h))))
            sub = np.flatnonzero(columns[left:right])
            if not sub.size:
                continue
            wx0, wx1 = left + int(sub[0]), left + int(sub[-1]) + 1
            w["box"] = [x0 + wx0, w["box"][1], x0 + wx1, w["box"][3]]
            own = [shape for shape, (cx, _) in zip(shapes[1:], centres[1:]) if wx0 <= cx < wx1]
            if own:
                w["ink"] = [y0 + top + min(int(shape[1]) for shape in own), y0 + top + max(int(shape[1] + shape[3]) for shape in own)]
            # Its pieces where their ink is: the recognizer places a character only to within half of one, and
            # furigana over the wrong character teaches it wrong. The word's ink shapes, left to right, are dealt
            # into as many runs as it has pieces, each run as near its piece's place as the shapes allow.
            parts = w.get("parts")
            if parts and len(parts) >= 2 and own and cjk(w["text"]):
                cls._align_cjk_parts(parts, own, x0)

    @classmethod
    def measure_line(cls, gray, line, all_lines=(), reread=None):
        """`ink` [top, bottom]: the rows the line's letters cover (the detector's box is padded); spaces the reader put
        between letters set apart (a letter-spaced heading: "T ime") are taken out. `reread(spans)`: ink no character of
        the reading covers, page columns [x0, x1); True when it changed the line's text and words."""
        import numpy as np
        x0, y0, x1, y1 = line["box"]
        crop_h, crop_w = gray[y0:y1, x0:x1].shape
        line["ink"] = [y0, y1]
        if not crop_h or not crop_w:
            return
        letters, rows = cls._line_ink_mask(gray, line["box"])
        cls._strip_stacked_rows(rows, line, all_lines)
        if rows.max() == 0:
            return
        top, bottom = cls._vertical_band(rows, crop_w)
        band_h = bottom - top + 1
        line["ink"] = [y0 + top, y0 + bottom + 1]
        ink_band = letters[top:bottom + 1]
        columns = ink_band.any(axis=0)
        # Likewise across the left or right edge: a neighbour's sliver (ろ's edge in the box of a lone 6) would widen the
        # word's box, and the reader stretches the word across it. The detector's padding keeps a line's own letters
        # off its edges.
        column_runs = _mask_runs(columns)
        if len(column_runs) > 1:
            for start, end in (column_runs[0], column_runs[-1]):
                if (start == 0 or end == columns.size) and end - start <= 0.2 * band_h:
                    columns[start:end] = False
        ink = np.flatnonzero(columns)
        if not ink.size:
            return
        text = re.sub(r"(?<=[.…])\s+(?=[.…])", "", line["text"])
        gaps = [(a, b) for a, b in _mask_runs(~columns) if a > ink[0] and b <= ink[-1]]   # [start, end) of each blank run
        if reread and line["words"] and cls._reread_line_gaps(columns, line, x0, band_h, reread):
            text = re.sub(r"(?<=[.…])\s+(?=[.…])", "", line["text"])
        if line["words"]:
            cls._split_and_space_words(line, ink_band, gaps, text, x0, y1 - y0, band_h)
        else:
            line["text"] = text
        cls._tighten_word_boxes(line["words"], ink_band, columns, x0, y0, top, y1 - y0, crop_w)
        line["box"] = [x0 + int(ink[0]), y0, x0 + int(ink[-1]) + 1, y1]

    def second_words(self, request, language):
        """Right-to-left pages: each word crop read by the language's word model (greedy CTC), in reading order."""
        try:
            import cv2
            import numpy as np
            import onnxruntime
        except ImportError:
            return None
        reader = self.word_readers.get(language)
        if reader is None:
            spec = RTL_WORD_READERS[language]
            if "repo" in spec:
                from huggingface_hub import hf_hub_download
                model = hf_hub_download(spec["repo"], spec["file"], revision=spec["revision"])
                with open(hf_hub_download(spec["repo"], spec["charset"], revision=spec["revision"]), encoding="utf-8") as f:
                    characters = [line.rstrip("\n") for line in f]
            else:
                model = os.path.join(MODEL_CACHE, spec["file"])
                if not os.path.exists(model):
                    self.download(spec["url"], spec["sha256"], model)
            options = onnxruntime.SessionOptions()
            options.intra_op_num_threads = min(4, CPU_THREADS)
            options.inter_op_num_threads = 1
            session = onnxruntime.InferenceSession(model, options, providers=["CPUExecutionProvider"])
            if "repo" not in spec:
                characters = session.get_modelmeta().custom_metadata_map["character"].splitlines()
            # CTC: blank first, space last (PaddleOCR's use_space_char).
            reader = self.word_readers[language] = (session, ["", *characters, " "], spec)
        session, vocabulary, spec = reader
        images = [cv2.imdecode(np.frombuffer(base64.b64decode(item, validate=True), np.uint8), cv2.IMREAD_COLOR) for item in request["images"]]
        widths = [min(1280, max(16, round(48 * image.shape[1] / max(1, image.shape[0])))) for image in images]
        order = sorted(range(len(images)), key=lambda i: widths[i])
        texts = [""] * len(images)
        for offset in range(0, len(order), 8):
            batch = order[offset:offset + 8]
            # 48 px high, scaled to [-1, 1]; the padding is 0 after scaling, as PaddleOCR pads.
            tensor = np.zeros((len(batch), 3, 48, max(spec["width"], *(widths[i] for i in batch))), dtype=np.float32)
            for row, i in enumerate(batch):
                pixels = cv2.resize(images[i], (widths[i], 48), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 127.5 - 1
                tensor[row, :, :, :widths[i]] = pixels.transpose(2, 0, 1)
            scores = session.run(None, {session.get_inputs()[0].name: tensor})[0]
            for row, i in enumerate(batch):
                ids = scores[row].argmax(axis=1)
                text = "".join(vocabulary[k] for t, k in enumerate(ids)
                               if 0 < k < len(vocabulary) and (t == 0 or k != ids[t - 1])).strip()
                if spec["visual"] and RTL_LETTER.search(text):
                    text = "".join(reversed(LEFT_TO_RIGHT_RUN.findall(text)))
                texts[i] = text
        return texts


    @staticmethod
    def _onnx_float_initializers(path):
        """Read float32 initializers from an ONNX ModelProto file without the `onnx` package."""
        with open(path, "rb") as f:
            data = f.read()
        def varint(pos):
            value = shift = 0
            while True:
                byte = data[pos]
                pos += 1
                value |= (byte & 0x7F) << shift
                if not (byte & 0x80):
                    return value, pos
                shift += 7
        def fields(start, end):
            pos = start
            while pos < end:
                tag, pos = varint(pos)
                field, wire = tag >> 3, tag & 7
                if wire == 0:
                    val, pos = varint(pos)
                    yield field, wire, val, None
                elif wire == 1:
                    yield field, wire, pos, pos + 8
                    pos += 8
                elif wire == 2:
                    length, pos = varint(pos)
                    yield field, wire, pos, pos + length
                    pos += length
                elif wire == 5:
                    yield field, wire, pos, pos + 4
                    pos += 4
                else:
                    raise ValueError(f"Unsupported protobuf wire type: {wire}")
        tensors = {}
        for field, wire, start, end in fields(0, len(data)):
            if field == 7 and wire == 2:
                for gfield, gwire, gstart, gend in fields(start, end):
                    if gfield == 5 and gwire == 2:
                        dims, name, raw, dtype = [], "", None, 1
                        for tfield, twire, tstart, tend in fields(gstart, gend):
                            if tfield == 1 and twire == 0:
                                dims.append(tstart)
                            elif tfield == 1 and twire == 2:
                                pos = tstart
                                while pos < tend:
                                    dim, pos = varint(pos)
                                    dims.append(dim)
                            elif tfield == 2 and twire == 0:
                                dtype = tstart
                            elif tfield == 8 and twire == 2:
                                name = data[tstart:tend].decode("utf-8")
                            elif tfield == 9 and twire == 2:
                                raw = data[tstart:tend]
                        if name and raw is not None and dtype == 1:
                            tensors[name] = torch.frombuffer(bytearray(raw), dtype=torch.float32).reshape(dims)
        return tensors

    def load_cpu_formula(self):
        if self.cpu_formula is not None:
            return self.cpu_formula
        import onnxruntime
        from huggingface_hub import hf_hub_download
        from tokenizers import Tokenizer
        from transformers import TrOCRConfig, TrOCRForCausalLM
        encoder_path = hf_hub_download(CPU_FORMULA_ID, "encoder_model.onnx", revision=CPU_FORMULA_REVISION)
        decoder_path = hf_hub_download(CPU_FORMULA_ID, "decoder_model.onnx", revision=CPU_FORMULA_REVISION)
        config_path = hf_hub_download(CPU_FORMULA_ID, "config.json", revision=CPU_FORMULA_REVISION)
        tokenizer_path = hf_hub_download(CPU_FORMULA_ID, "tokenizer.json", revision=CPU_FORMULA_REVISION)
        processor = AutoImageProcessor.from_pretrained(CPU_FORMULA_ID, revision=CPU_FORMULA_REVISION)
        tokenizer = Tokenizer.from_file(tokenizer_path)
        with open(config_path, encoding="utf-8") as f:
            decoder_cfg = json.load(f)["decoder"]
        decoder_cfg["use_cache"] = True
        decoder = TrOCRForCausalLM(TrOCRConfig(**decoder_cfg)).eval()
        raw = self._onnx_float_initializers(decoder_path)
        matmuls = sorted((k for k in raw if k.startswith("onnx::MatMul_")), key=lambda k: int(k.split("_")[-1]))
        state = {k[len("decoder."):]: v for k, v in raw.items() if k.startswith("decoder.")}
        for layer in range(decoder_cfg["decoder_layers"]):
            for j, suffix in enumerate(CPU_FORMULA_LAYER_WEIGHTS):
                state[f"model.decoder.layers.{layer}.{suffix}"] = raw[matmuls[layer * 10 + j]].T.contiguous()
        state["output_projection.weight"] = raw[matmuls[decoder_cfg["decoder_layers"] * 10]].T.contiguous()
        decoder.load_state_dict(state, strict=True)
        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads = min(4, CPU_THREADS)
        options.inter_op_num_threads = 1
        encoder = onnxruntime.InferenceSession(encoder_path, options, providers=["CPUExecutionProvider"])
        self.cpu_formula = (processor, encoder, decoder, tokenizer)
        return self.cpu_formula

    @staticmethod
    def postprocess_cpu_formula(text):
        text_reg = r"(\\(?:operatorname|mathrm|text|mathbf)\s?\*?\s*\{[^{}]*\})"
        letter, noletter = "[a-zA-Z]", r"[\W_^\d]"
        names = [m.group(0).replace(" ", "") for m in re.finditer(text_reg, text)]
        text = re.sub(text_reg, lambda _: names.pop(0), text)
        while True:
            prev = text
            text = re.sub(rf"(?!\\ )({noletter})\s+?({noletter})", r"\1\2", text)
            text = re.sub(rf"(?!\\ )({noletter})\s+?({letter})", r"\1\2", text)
            text = re.sub(rf"({letter})\s+?({noletter})", r"\1\2", text)
            if text == prev:
                break
        text = re.sub(r"(\\in\s*)\\S(?![a-zA-Z])", r"\1\\mathcal{S}", text)
        # The indicator 𝟙's two strokes also read as a 1 before it ("\sum 1\mathbb{1}_{A_i=a}").
        text = re.sub(r"(?<![\d.])1\s*(\\mathbbm?\s*\{\s*1\s*\})", r"\1", text)
        return text.strip()

    @torch.inference_mode()
    def cpu_formulas(self, request):
        """Tesseract levels: display formula crops read as LaTeX on CPU (Pix2Text-MFR-1.5 with KV-cache)."""
        processor, encoder, decoder, tokenizer = self.load_cpu_formula()
        images = [Image.open(io.BytesIO(base64.b64decode(item, validate=True))).convert("RGB") for item in request["images"]]
        try:
            results = []
            for image in images:
                pixel_values = processor(images=image, return_tensors="np").pixel_values.astype("float32")
                hidden = torch.from_numpy(encoder.run(None, {"pixel_values": pixel_values})[0])
                past, ids, step_input, reached_eos = None, [], torch.tensor([[1]], dtype=torch.long), False
                for _ in range(CPU_FORMULA_MAX_TOKENS):
                    out = decoder(input_ids=step_input, encoder_hidden_states=hidden, past_key_values=past, use_cache=True)
                    token = int(out.logits[0, -1].argmax().item())
                    if token == 2:
                        reached_eos = True
                        break
                    ids.append(token)
                    step_input = torch.tensor([[token]], dtype=torch.long)
                    past = out.past_key_values
                raw = tokenizer.decode(ids, skip_special_tokens=True) if reached_eos else ""
                latex = self.postprocess_cpu_formula(self.unwrap_formula(raw)) if raw else ""
                results.append({"latex": latex, "raw": raw})
            return results
        finally:
            for image in images:
                image.close()
    @staticmethod
    def download(url, sha256, path):
        import hashlib
        import requests
        os.makedirs(os.path.dirname(path), exist_ok=True)
        partial, digest = path + ".part", hashlib.sha256()
        with requests.get(url, stream=True, timeout=60) as response:
            response.raise_for_status()
            with open(partial, "wb") as f:
                for chunk in response.iter_content(1 << 20):
                    digest.update(chunk)
                    f.write(chunk)
        if digest.hexdigest() != sha256:
            os.remove(partial)
            raise RuntimeError(f"Model checksum mismatch: {url}")
        os.replace(partial, path)

    @torch.inference_mode()
    def recognize(self, images, kinds, max_new_tokens=MAX_NEW_TOKENS):
        self.load_recognizer()
        messages = [[{"role": "user", "content": [
            {"type": "image", "image": image},
            {"type": "text", "text": PROMPTS[kind]},
        ]}] for image, kind in zip(images, kinds)]
        inputs = self.processor.apply_chat_template(
            messages, tokenize=True, add_generation_prompt=True, return_dict=True,
            return_tensors="pt", processor_kwargs={"padding": True, "padding_side": "left"},
        ).to(self.device)
        outputs = self.model.generate(
            **inputs, max_new_tokens=max_new_tokens, do_sample=False, use_cache=True,
        )
        generated = outputs[:, inputs.input_ids.shape[-1]:]
        eos = self.model.generation_config.eos_token_id
        eos = eos if isinstance(eos, list) else [eos]
        decoded = self.processor.batch_decode(generated, skip_special_tokens=True)
        # EOS can precede padding in a batch; reaching the limit alone is not proof of truncation.
        return [text if any(bool((row == token).any()) for token in eos) else "" for row, text in zip(generated, decoded)]

    def recognize_fitting(self, images, kinds, **options):
        """recognize() within the GPU memory limit: a batch that does not fit is read in halves."""
        try:
            return self.recognize(images, kinds, **options)
        except torch.cuda.OutOfMemoryError:
            pass   # retried outside: inside, the exception's traceback still holds the failed batch's tensors
        torch.cuda.empty_cache()
        if len(images) == 1:
            raise RuntimeError(f"One {images[0].width}x{images[0].height} crop needs more GPU memory than "
                               f"OCR_GPU_MEMORY_GB={os.environ.get('OCR_GPU_MEMORY_GB', '6')} allows.")
        half = len(images) // 2
        return (self.recognize_fitting(images[:half], kinds[:half], **options)
                + self.recognize_fitting(images[half:], kinds[half:], **options))

    @staticmethod
    def decode_image(request):
        image = Image.open(io.BytesIO(base64.b64decode(request["image"], validate=True))).convert("RGB")
        if request.get("width", image.width) != image.width or request.get("height", image.height) != image.height:
            raise ValueError("PNG dimensions do not match the requested source coordinates.")
        return image

    @staticmethod
    def unwrap_formula(text):
        for opening, closing in (("$$", "$$"), ("\\[", "\\]"), ("\\(", "\\)"), ("$", "$")):
            if text.startswith(opening) and text.endswith(closing):
                return text[len(opening):-len(closing)].strip()
        return text


def main():
    # CLI diagnostics use stderr; importing DocumentOcr leaves host stdout alone.
    protocol = _PROTOCOL_STDOUT
    sys.stdout = sys.stderr
    runtime = None
    for line in sys.stdin:
        request = None
        try:
            request = json.loads(line)
            operation = request["op"]
            if operation == "shutdown":
                protocol.write(json.dumps({"id": request["id"], "result": True}) + "\n")
                protocol.flush()
                break
            if runtime is None:
                runtime = DocumentOcr()
            if operation == "prepare":
                result = runtime.prepare()
            elif operation == "detect":
                result = runtime.detect(request)
            elif operation == "lines":
                result = runtime.read_crops(request, "text")
            elif operation == "formulas":
                result = runtime.read_crops(request, "formula")
            elif operation == "cpu_formulas":
                result = runtime.cpu_formulas(request)
            elif operation == "second":
                result = runtime.second_lines(request)
            elif operation == "page":
                result = runtime.page_text(request)
            else:
                raise ValueError("Unknown OCR operation.")
            response = {"id": request["id"], "result": result}
        except Exception as error:
            traceback.print_exc(file=sys.stderr)
            response = {"id": request.get("id") if isinstance(request, dict) else None, "error": str(error)}
        protocol.write(json.dumps(response, ensure_ascii=False) + "\n")
        protocol.flush()


if __name__ == "__main__":
    main()
