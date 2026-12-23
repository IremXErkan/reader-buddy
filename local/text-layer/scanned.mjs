// Scanned pages: PP-OCR's text-line detector finds the lines (document-ocr-worker.py page_text, any script); PP-OCR
// or Tesseract reads them; their words and boxes become the plan's lines directly, without glyph extraction and shape
// alignment. The layout model orders them and names their paragraphs, headings, tables, figures and display formulas.
import { apply, area, canvasModule, centerIn, CJK_IDEOGRAPH, CJK_TEXT, invert, lineTurn, median, mul, pageFrame, pointsBounds, smallestRegion, transformBox, union } from './common.mjs';
import { renderPage, classifyRegions, cropRegion, latexToLinear } from './formulas.mjs';
import { tesseractLinesOrLatin } from './tesseract.mjs';
import { otsu } from './raster.mjs';
import { PAGINATION_LABELS } from './pagination.mjs';

export const PAGE_SCALE = 200 / 72;   // the page as PP-OCR reads it (200 dpi)
const DOUBTFUL = 0.9;                  // a word PP-OCR scores below this is reported unverified
const PICTURES = new Set(['image', 'table', 'chart', 'seal']);
const ROLES = { paragraph_title: 'H2', doc_title: 'H1' };
const inside = centerIn;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}ー～〜]/u;
const CJK_JOIN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;   // CJK text and its punctuation
const CJK_IDEOGRAPH_ALL = new RegExp(CJK_IDEOGRAPH.source, 'gu');
const LATIN_OR_CYR = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]/u;
// \p{N}: digits stand as tall as capitals, and so do superscripts (nan³) above the x-height.
const TALL_LATIN = /[\p{Lu}\p{N}()[\]{}|!?'""bdfhklбвдйф]/u;
const SHORT_T = /[tţťŧ]/u;   // a t stands ~0.58 em, short of ascenders: "sentences." read as a t's height drew 7 pt in 9.5
const DOTTED_LOWER = /[ijіјáéíóúàèìòùâêîôûäëïöüãõñçğı]/u;
const DESCENDER = /[gjpqy,;()[\]{}|іїдзруфцщ]/u;

/** The share of `em` a line's letters reach above (`top`) and below (`bottom`) its baseline: a word of x-height
 * letters ("now") inks ~0.50 em while one with ascenders and descenders ("ichiji") inks ~0.93 em. */
function textMetrics(text) {
    let top = 0, bottom = 0;
    for (const ch of text) {
        if (CJK_CHAR.test(ch)) { top = Math.max(top, 0.75); bottom = Math.max(bottom, 0.08); }
        else if (TALL_LATIN.test(ch)) top = Math.max(top, 0.72);
        else if (DOTTED_LOWER.test(ch)) top = Math.max(top, 0.65);
        else if (SHORT_T.test(ch)) top = Math.max(top, 0.58);
        else if (LATIN_OR_CYR.test(ch)) top = Math.max(top, 0.50);
        else if (/\p{L}/u.test(ch)) { top = Math.max(top, 0.72); bottom = Math.max(bottom, 0.14); }
        if (DESCENDER.test(ch)) bottom = Math.max(bottom, 0.21);
    }
    return top ? { top, bottom, span: top + bottom } : { top: 0.45, bottom: 0, span: 0.45 };
}

/** A word's width in em by its letters' kinds (a CJK character is square; "il" is narrow, "mw" wide). */
export function textAdvance(text) {
    let sum = 0;
    for (const ch of text) {
        sum += CJK_CHAR.test(ch) ? 1 : /[fijlrtI.,:;'’!|ı]/u.test(ch) ? 0.3 : /[mwMW]/u.test(ch) ? 0.8 : /\p{Lu}/u.test(ch) ? 0.68
            : /[\p{L}\p{N}]/u.test(ch) ? 0.5 : 0.35;
    }
    return Math.max(0.3, sum);
}

/** Words' em (page px) by their widths: the median over their letters of each word's width per em of its letters.
 * A scan's tilt and its neighbours' ink, which spoil a word's height, leave its width alone. 0 without letters.
 * When narrow is true, cap the span at the detector's character slices so underlined/padded word boxes do not inflate. */
function widthEm(words, narrow = false) {
    return median(words.filter(word => word.box && /[\p{L}\p{N}]/u.test(word.text))
        .flatMap(word => {
            const boxWidth = word.box[2] - word.box[0];
            const partsWidth = narrow && word.parts?.length ? word.parts.at(-1)[2] - word.parts[0][1] : Infinity;
            const span = partsWidth > 0 ? Math.min(boxWidth, partsWidth) : boxWidth;
            return Array(Array.from(word.text).length).fill(span / textAdvance(word.text));
        }));
}

/** The page's own text (its text content, shown or not) as boxes in the frame the page is drawn in (pageFrame) at
 * `scale`: text the PDF holds needs no reading (a Word page's heading, notes and footer around a pasted scan were read
 * again over it). A glyph without a character (U+FFFD, private use) is no text. */
export async function ownTextBoxes(page, scale, frame = pageFrame(page)) {
    const transform = mul([scale, 0, 0, scale, 0, 0], frame.transform);
    const { items } = await page.getTextContent();
    return items.filter(item => item.str?.trim() && !/[�-]/u.test(item.str)).map(item => {
        const [a, b, c, d, e, f] = item.transform;
        const along = Math.hypot(a, b) || 1, size = Math.hypot(c, d) || item.height || 1;
        const [ux, uy, vx, vy] = [a / along, b / along, c / size, d / size];
        // Along the baseline by its width, from a descender's depth below it to its size above.
        return pointsBounds([[0, -0.25], [item.width, -0.25], [0, 1], [item.width, 1]].map(([w, h]) =>
            apply(transform, e + w * ux + h * size * vx, f + w * uy + h * size * vy)));
    });
}

/** Whether half of a box [x0, y0, x1, y1] or more lies on the page's own text. */
export const onOwnText = ([x0, y0, x1, y1], own) => own.length > 0 && own.reduce((sum, [a0, b0, a1, b1]) =>
    sum + Math.max(0, Math.min(x1, a1) - Math.max(x0, a0)) * Math.max(0, Math.min(y1, b1) - Math.max(y0, b0)), 0) >= 0.5 * (x1 - x0) * (y1 - y0);

/** Where a box of `read` stands in `render.frame` pixels: level entries already stand there; angled entries
 * (`{ box, angle, origin }`) carry their rotated frame and map back to `render.frame` before checking `own`. */
function pageBoxOf(entry) {
    const [x0, y0, x1, y1] = entry.box ?? entry;
    if (entry.angle === undefined || !entry.origin) return [x0, y0, x1, y1];
    return transformBox(invert(lineTurn(entry.angle, entry.origin)), { x0, y0, x1, y1 });
}

/** A reading without the lines lying on the page's own text (both level and angled boxes checked in `render.frame`). */
export function withoutOwnText(read, own) {
    if (!own.length) return read;
    return { ...read, ...(read.lines ? { lines: read.lines.filter(line => !onOwnText(pageBoxOf(line), own)) } : {}),
        ...(read.boxes ? { boxes: read.boxes.filter(box => !onOwnText(box, own)) } : {}),
        ...(read.angled ? { angled: read.angled.filter(box => !onOwnText(pageBoxOf(box), own)) } : {}) };
}

/** The page drawn and sent once: PP-OCR's line boxes, its reading when `recognize` (and it has a model for the
 * language), and the layout model's regions of the same image when the layout model is in use. A page whose lines do
 * not run left to right as it stands is drawn again turned so that they do and read in that frame: one scanned
 * sideways or upside down is read there whole (`rotation`: the frame's page rotation, the text layer shows the page
 * so), and so is a page scanned askew (the detector's boxes follow its lines: `skew`), turned back by its tilt; a page
 * of vertical CJK columns stands, its horizontal lines (a running head, a folio) read in it, its columns read as rows
 * in the frame turned 270 degrees (`vertical`: { render, read, layout, rotation } of that frame; PP-OCR reads them,
 * Tesseract has no model for turned CJK here). `frame`: the frame the page was read in (pageFrame). Lines set at an
 * angle on the page come in their own frames (`angle`, `origin`: document-ocr-worker.py angled_line). */
export async function readScannedPage(page, recognizer, language, recognize) {
    const ask = (render, options = {}) => recognizer.page({ image: render.png, language, layout: Boolean(recognizer.layout), recognize, ...options });
    const layoutOf = (read, render) => read.detections ? classifyRegions(read.detections, render.scale) : null;
    const own = frame => ownTextBoxes(page, PAGE_SCALE, frame);
    let render = await renderPage(page, PAGE_SCALE);
    // (The page's own text tells nothing of its scan's tilt.)
    let read = await ask(render, { own: await own(render.frame) });
    let ms = read.ms || 0;
    const turned = read.orientation;
    if (!turned?.vertical) {
        if (turned) {
            render = await renderPage(page, PAGE_SCALE, (page.rotate + turned.turn) % 360, -turned.skew);
            read = await ask(render, { orient: false });
            ms += read.ms || 0;
        }
        return { render, read: withoutOwnText(read, await own(render.frame)), layout: layoutOf(read, render), ms, frame: render.frame,
            ...(turned?.turn ? { rotation: render.frame.rotation } : {}) };
    }
    const rotation = (page.rotate + turned.turn) % 360;
    const frame = await renderPage(page, PAGE_SCALE, rotation);
    const again = await ask(frame, { orient: false, recognize: true, vertical: true });
    ms += again.ms || 0;
    // The frame's rows are the columns (the page's own lines, a running head and a folio, were read in its frame).
    const rows = (again.lines || []).filter(line => line.box[2] - line.box[0] >= line.box[3] - line.box[1]);
    return { render, read: withoutOwnText(read, await own(render.frame)), layout: layoutOf(read, render), ms, frame: render.frame,
        vertical: { render: frame, read: withoutOwnText({ ...again, lines: rows }, await own(frame.frame)), layout: layoutOf(again, frame), rotation } };
}

const ROW_PX = 64, ROW_PAD = 8;   // a line as Tesseract reads it best (~20-30 px x-height), on a white margin

/** Each line box (page px) cut from the page and scaled to ROW_PX rows: { png, box, scale }. A line set at an angle
 * ({ box, angle, origin }: its box in its own frame, document-ocr-worker.py frame_of) is cut out level. */
export async function lineCrops(render, boxes) {
    return Promise.all(boxes.map(async entry => {
        const { box, angle, origin } = Array.isArray(entry) ? { box: entry } : entry;
        const [x0, y0, x1, y1] = box;
        const scale = (ROW_PX - 2 * ROW_PAD) / Math.max(1, y1 - y0);
        const crop = canvasModule.createCanvas(Math.max(1, Math.round((x1 - x0) * scale) + 2 * ROW_PAD), ROW_PX);
        try {
            const context = crop.getContext('2d');
            context.fillStyle = '#fff';
            context.fillRect(0, 0, crop.width, crop.height);
            if (angle === undefined) context.drawImage(render.canvas, x0, y0, x1 - x0, y1 - y0, ROW_PAD, ROW_PAD, crop.width - 2 * ROW_PAD, ROW_PX - 2 * ROW_PAD);
            else {
                context.beginPath();
                context.rect(ROW_PAD, ROW_PAD, crop.width - 2 * ROW_PAD, ROW_PX - 2 * ROW_PAD);
                context.clip();
                context.setTransform(...mul([scale, 0, 0, scale, ROW_PAD - x0 * scale, ROW_PAD - y0 * scale], lineTurn(angle, origin)));
                context.drawImage(render.canvas, 0, 0);
            }
            return { png: await crop.encode('png'), box, scale, ...(angle === undefined ? {} : { angle, origin }) };
        } finally {
            crop.width = 0;
            crop.height = 0;
        }
    }));
}

/** Tesseract's reading of a page's line crops, as page_text's lines (page px): words with their boxes and confidence
 * (score 0-1), `ink` the rows its words cover; `crop` the PNG it read (a second reader reads the same). */
export async function tesseractPage(boxes, crops, language, workDir) {
    const { results, ms } = await tesseractLinesOrLatin(crops.map(crop => crop.png), workDir, language);
    const lines = results.map((result, k) => {
        const { box, scale, png, angle, origin } = crops[k];
        const at = (v, from) => from + (v - ROW_PAD) / scale;
        const words = result.words.map(word => ({ text: word.text, score: word.conf / 100,
            box: [at(word.box.left, box[0]), at(word.box.top, box[1]), at(word.box.left + word.box.width, box[0]), at(word.box.top + word.box.height, box[1])] }));
        if (!words.length) return null;
        const ink = [Math.max(box[1], Math.min(...words.map(word => word.box[1]))), Math.min(box[3], Math.max(...words.map(word => word.box[3])))];
        return { box, text: result.text, score: Math.min(...words.map(word => word.score)), ink, words, crop: png, ...(angle === undefined ? {} : { angle, origin }) };
    }).filter(Boolean);
    return { lines, ms };
}

/** PP-OCR's words of a line (CJK: one per character) marked `space` where the line's reading has one before them. */
function spaced(text, words) {
    let at = 0;
    return words.map(word => {
        const found = text.indexOf(word.text, at);
        const space = found > at ? /\s/u.test(text.slice(at, found)) : found < 0;
        if (found >= 0) at = found + word.text.length;
        return { ...word, space };
    });
}

const SHEARS = [-0.2, -0.1, 0, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4];

/** Each word's stroke width (px) and slant (the shear that stands its strokes upright: italic leans 0.1-0.3) and
 * `lean` (how much sharper its strokes stand at that shear than upright), from the page drawn for reading (`render`), for scannedPlanLines to find
 * bold and italic words against the page's own text. One read of the page's pixels; a few array passes per word. */
export function measureStyles(render, lines) {
    const { width, height } = render.canvas;
    const rgba = render.canvas.getContext('2d').getImageData(0, 0, width, height).data;
    for (const line of lines) {
        for (const word of line.words || []) {
            if ((word.text.match(/\p{L}/gu) || []).length < 2) continue;
            const [top, bottom] = word.ink || line.ink || [word.box[1], word.box[3]];
            const x0 = Math.max(0, Math.floor(word.box[0])), x1 = Math.min(width, Math.ceil(word.box[2]));
            const y0 = Math.max(0, Math.floor(top)), y1 = Math.min(height, Math.ceil(bottom));
            const w = x1 - x0, h = y1 - y0;
            if (w < 4 || h < 6) continue;
            const gray = new Uint8Array(w * h), histogram = new Uint32Array(256);
            for (let y = 0; y < h; y++) {
                for (let x = 0, o = ((y0 + y) * width + x0) * 4; x < w; x++, o += 4) {
                    const v = (rgba[o] * 299 + rgba[o + 1] * 587 + rgba[o + 2] * 114) / 1000 | 0;
                    gray[y * w + x] = v;
                    histogram[v]++;
                }
            }
            // Letters are the minority side of the split (light letters on a dark band too).
            const split = otsu(histogram, w * h);
            let dark = 0;
            for (let v = 0; v <= split; v++) dark += histogram[v];
            const darkLetters = dark <= w * h / 2;
            const ink = (x, y) => x >= 0 && y >= 0 && x < w && y < h && (gray[y * w + x] <= split) === darkLetters;
            // Stroke: the middle half of the letters' horizontal ink runs (stems cross every row they span; a bar's or a
            // bullet's long runs are few), averaged.
            const runs = [];
            let area = 0;
            const energy = new Float64Array(SHEARS.length), bins = SHEARS.map(() => new Uint16Array(w + 2 * h));
            for (let y = 0; y < h; y++) {
                let run = 0;
                for (let x = 0; x <= w; x++) {
                    if (x < w && ink(x, y)) {
                        run++;
                        area++;
                        for (let k = 0; k < SHEARS.length; k++) bins[k][Math.round(x + SHEARS[k] * (y - h + 1)) + h]++;
                    } else if (run) { runs.push(run); run = 0; }
                }
            }
            if (area < 20 || runs.length < 4) continue;
            for (let k = 0; k < SHEARS.length; k++) for (const n of bins[k]) energy[k] += n * n;
            runs.sort((a, b) => a - b);
            const middle = runs.slice(runs.length >> 2, runs.length - (runs.length >> 2));
            word.stroke = +(middle.reduce((sum, run) => sum + run, 0) / middle.length).toFixed(3);
            const best = energy.indexOf(Math.max(...energy));
            word.slant = SHEARS[best];
            word.lean = +(energy[best] / energy[SHEARS.indexOf(0)]).toFixed(3);   // how much sharper its strokes stand sheared
        }
    }
}

/** Normalize lines of a group to their common size when height or width lies within +/-15% (unless both height and
 * long-word width disagree in the same direction). Shared by scannedPlanLines and readRightToLeft. */
export function normalizeLineSizes(lines, { sizeOf, widthOf, isLong = null, filterCommonWidth = false, applySize }) {
    if (lines.length < 2) return;
    const near = off => Math.abs(off) < Math.log(1.15);
    const common = median(lines.map(sizeOf));
    const widthPool = filterCommonWidth ? lines.filter(line => near(Math.log(sizeOf(line) / common))) : lines;
    const commonWidth = median(widthPool.map(widthOf).filter(Boolean));
    const target = +common.toFixed(2);
    for (const line of lines) {
        const byHeight = Math.log(sizeOf(line) / common);
        const width = widthOf(line);
        const byWidth = commonWidth && width ? Math.log(width / commonWidth) : null;
        const widthAgrees = isLong && byWidth !== null && isLong(line) && !near(byWidth) && Math.sign(byWidth) === Math.sign(byHeight);
        if ((byWidth !== null && near(byWidth)) || (near(byHeight) && !widthAgrees)) applySize(line, target);
    }
}

function splitVerticalColumns(rawLines) {
    // A tall, narrow line (a table column the detector read top to bottom, or vertical writing) is one character per
    // row: each takes its share of the box's height.
    // Only Chinese, Japanese or Korean characters stack (a small italic "ka" has a narrow box too, and is one row).
    const tall = ([x0, y0, x1, y1], text) => y1 - y0 > 1.5 * (x1 - x0) && Array.from(text.replace(/\s+/gu, '')).length >= 2 &&
        Array.from(text.replace(/\s+/gu, '')).every(ch => CJK_CHAR.test(ch));
    const overlaps = (a, b, share = 0.3) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1])) >
        share * Math.min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]));
    // The same ink read twice (two detector boxes over one badge's I, read I I; a definition's last line read with its
    // term's and alone) is one line: a later line of the same text over half of an earlier one's box is dropped.
    const once = [];
    for (const line of rawLines) {
        const text = line.text.replace(/\s+/gu, ' ').trim();
        if (!once.some(kept => kept.text.replace(/\s+/gu, ' ').trim() === text && overlaps(kept.box, line.box, 0.5))) once.push(line);
    }
    const level = once.filter(line => !tall(line.box, line.text));
    return once.flatMap(line => {
        const [x0, y0, x1, y1] = line.box;
        const characters = Array.from(line.text.replace(/\s+/gu, ''));
        if (!tall(line.box, line.text)) return [line];
        // Column width x1 - x0 is tightened to the column's actual ink, while line.ink bounds the first and last
        // characters vertically. Derive em from ink width / glyph span (capped by vertical pitch) and space within ink.
        const metrics = textMetrics(line.text);
        const valid = line.ink && (line.ink[0] > y0 || line.ink[1] < y1) && line.ink[1] - line.ink[0] >= 0.25 * (y1 - y0);
        const pitch = (y1 - y0) / characters.length;
        const em = Math.min(pitch, valid ? (x1 - x0) / metrics.span : x1 - x0);
        const glyph = Math.min(em * metrics.span, valid ? line.ink[1] - line.ink[0] : pitch);
        const first = valid ? line.ink[0] + glyph / 2 : y0 + 0.5 * pitch;
        const step = valid ? (line.ink[1] - glyph / 2 - first) / (characters.length - 1) : pitch;
        return characters.map((text, k) => {
            const middle = first + k * step, centre = (x0 + x1) / 2;
            const box = [Math.round(centre - em / 2), Math.round(middle - em / 2), Math.round(centre + em / 2), Math.round(middle + em / 2)];
            return { box, text, score: line.score, ink: [box[1], box[3]], em, words: [{ text, score: line.score, box }] };
        }).filter(piece => !level.some(other => overlaps(other.box, piece.box)));   // a cell read on its own reads it
    });
}

function measureScannedRows(across, regions, scale) {
    const pt = v => v / scale;
    const measured = across.map(line => {
        const [top, bottom] = line.ink;
        const boxH = Math.max(1, line.box[3] - line.box[1]);
        const metrics = textMetrics(line.text);
        const valid = (top > line.box[1] || bottom < line.box[3]) && bottom - top >= 0.25 * boxH;
        // The line's em from its words, each by its own letters (the line's band also takes in a superscript, a
        // ruby or a mark that reaches past it): their median, weighted by length. Dots and dashes ("…..") say
        // nothing of the size.
        const ems = (line.words || []).filter(w => w.ink && w.ink[1] > w.ink[0] && /[\p{L}\p{N}]/u.test(w.text))
            .map(w => ({ em: (w.ink[1] - w.ink[0]) / textMetrics(w.text).span, n: Array.from(w.text).length }))
            .sort((a, b) => a.em - b.em);
        let half = ems.reduce((sum, w) => sum + w.n, 0) / 2;
        const wordEm = ems.find(w => (half -= w.n) <= 0)?.em;
        const emPx = line.em || wordEm || (bottom - top) / metrics.span;
        return { line, top, bottom, boxH, metrics, valid, emPx };
    });
    // (Per its letters' height: a box holds them, ascenders and descenders or none. Taken as the page's em per box
    // height, a lone x-height letter's box, half a line's, rejected its own true measure: a letter-spaced heading's e
    // came out half its size.)
    const boxRatio = median(measured.filter(m => m.valid).map(m => m.emPx * m.metrics.span / m.boxH)) || 0.72;
    return measured.map(m => {
        const { line, metrics } = m;
        // The detector's box (content-blind) bounds the measure: one far from the page's em per box height was misread.
        const byBox = m.boxH * boxRatio / metrics.span;
        const emPx = line.em || (m.valid && m.emPx > 0.6 * byBox && m.emPx < 1.6 * byBox ? m.emPx : byBox);
        const mid = (line.box[1] + line.box[3]) / 2, band = emPx * metrics.span;
        const top = m.valid ? m.top : mid - band / 2, bottom = m.valid ? m.bottom : mid + band / 2;
        const inkBox = { x0: pt(line.box[0]), y0: pt(top), x1: pt(line.box[2]), y1: pt(bottom) };
        const size = +Math.max(4, pt(emPx)).toFixed(2);
        const baseline = inkBox.y0 + (inkBox.y1 - inkBox.y0) * (metrics.top / metrics.span);
        const words = line.words.length ? line.words : [{ text: line.text, score: line.score, box: line.box }];
        // The region holding the line's centre: the smallest one.
        const home = smallestRegion(regions, inkBox);
        return { text: line.text, inkBox, bbox: inkBox, size, baseline, words: spaced(line.text, words), home, ruby: null };
    });
}

function detectRubyRows(rows, pt) {
    // A reading of a Japanese line (its furigana, or its romaji set close under it as a beginners' book does) stays in
    // the source backdrop as an Artifact marked Ruby: visible where the book printed it, neither drawn over the line nor
    // read twice by TTS/copy; the reader sets it over or under the words it stands against.
    const syllables = /^(?:(?:([kgsztdhbpmrfjc])(?=\1)|t(?=ch))?(?:sh|ch|ts|[kgnhbpmrdzs]y|[kgszjtdnhbpmyrwfv])?[aiueo]|n'?)+$/u;
    const romaji = text => (text.toLowerCase().match(/\p{Script=Latin}+(?:'\p{Script=Latin}+)?/gu) || []).every(word => syllables.test(word));
    const mostlyKana = text => {
        const letters = Array.from(text).filter(ch => /[\p{L}\p{N}]/u.test(ch));
        return letters.filter(ch => /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)).length >= 0.5 * letters.length;
    };
    const unsure = [];
    for (const row of rows) {
        const gapTo = (other, box = row.inkBox) => Math.max(box.y0 - other.inkBox.y1, other.inkBox.y0 - box.y1);
        const across = other => Math.min(row.inkBox.x1, other.inkBox.x1) - Math.max(row.inkBox.x0, other.inkBox.x0) >= 0.5 * (row.inkBox.x1 - row.inkBox.x0);
        if (!romaji(row.text) || (row.text.match(/\p{Script=Han}/gu) || []).length >= 2) continue;
        const reads = !mostlyKana(row.text) ? CJK_TEXT
            : /\p{Script=Hiragana}/u.test(row.text) ? /[\p{Script=Han}\p{Script=Katakana}]/u : /\p{Script=Han}/u;
        const against = other => (other.words || []).filter(w => Math.min(row.inkBox.x1, pt(w.box[2])) > Math.max(row.inkBox.x0, pt(w.box[0]))).map(w => w.text).join('');
        const candidates = rows.filter(other => {
            if (other === row || ['image', 'chart', 'seal'].includes(other.home?.label) || !reads.test(against(other))) return false;
            const oh = other.inkBox.y1 - other.inkBox.y0, gap = gapTo(other);
            return across(other) && row.size >= 0.2 * other.size && row.size <= 0.9 * other.size &&
                gap >= -0.5 * oh && gap <= oh && Math.abs(row.baseline - other.baseline) <= 1.2 * other.size;
        });
        const base = candidates.sort((a, b) => gapTo(a) - gapTo(b))[0];
        if (!base) continue;
        const below = row.inkBox.y0 + row.inkBox.y1 > base.inkBox.y0 + base.inkBox.y1;
        const body = /\p{Script=Latin}/u.test(row.text)
            ? { y0: Math.min(row.inkBox.y0, row.baseline - 0.72 * row.size), y1: below ? row.baseline : row.inkBox.y1 }
            : row.inkBox;
        const beyond = rows.filter(other => other !== row && other !== base && other.size > 0.9 * row.size && Math.min(row.inkBox.x1, other.inkBox.x1) > Math.max(row.inkBox.x0, other.inkBox.x0) &&
            (below ? other.inkBox.y0 >= row.inkBox.y1 - 1 : other.inkBox.y1 <= row.inkBox.y0 + 1));
        const gap = Math.min(gapTo(base), gapTo(base, body));
        const next = beyond.length ? Math.min(...beyond.map(other => gapTo(other, body))) : Infinity;
        const oh = base.inkBox.y1 - base.inkBox.y0;
        if (!(gap <= 0 || (gap <= 0.3 * oh && gap <= 1.5 * next) || (next < Infinity && gap <= 0.62 * next))) {
            unsure.push({ row, base, below, gap, next });
            continue;
        }
        row.ruby = base;
    }
    const sameRow = (a, b) => Math.abs(a.baseline - b.baseline) <= 0.35 * Math.min(a.size, b.size);
    const kindOf = r => /\p{Script=Latin}/u.test(r.text) ? 'latin' : 'kana';
    const promoted = [];
    for (const { row, base, below, gap, next } of unsure) {
        const drop = Math.abs(row.baseline - base.baseline);
        const sibling = rows.find(other => {
            if (!other.ruby || other === row) return false;
            if ((other.inkBox.y0 + other.inkBox.y1 > other.ruby.inkBox.y0 + other.ruby.inkBox.y1) !== below || kindOf(other) !== kindOf(row)) return false;
            if (sameRow(other, row) && sameRow(other.ruby, base)) return true;
            return (next === Infinity || gap <= next) &&
                Math.abs(drop - Math.abs(other.baseline - other.ruby.baseline)) <= 0.15 * Math.min(base.size, other.ruby.size) &&
                Math.abs(Math.log(row.size / other.size)) <= Math.log(1.25) &&
                Math.abs(Math.log(base.size / other.ruby.size)) <= Math.log(1.25);
        });
        if (sibling) promoted.push([row, base]);
    }
    for (const [row, base] of promoted) row.ruby = base;
}

function normalizeRowsAndSingleLetters(rows, regions) {
    for (const key of [...regions, null, 'P', 'H2', 'H1']) {
        const group = rows.filter(row => !row.ruby && (typeof key === 'string' ? (ROLES[row.home?.label] || 'P') === key : row.home === key));
        normalizeLineSizes(group, {
            sizeOf: row => row.size,
            widthOf: row => widthEm(row.words),
            isLong: row => row.words.some(word => (word.text.match(/[\p{L}\p{N}]/gu) || []).length >= 4),
            filterCommonWidth: true,
            applySize: (row, size) => { row.size = size; }
        });
    }
    for (const row of rows) {
        if (!row.ruby) row.bbox = { x0: row.inkBox.x0, y0: row.baseline - 0.8 * row.size, x1: row.inkBox.x1, y1: row.baseline + 0.2 * row.size };
    }
    // A letter read alone whose capital and small forms are one shape (c o s u v w x z) is the form its ink's height says.
    for (const row of rows) {
        const letter = row.text.trim();
        if (row.ruby || !/^[COSUVWXZ]$/u.test(letter)) continue;
        const small = row.size * textMetrics(letter).span / textMetrics(letter.toLowerCase()).span;
        const peers = rows.filter(other => other !== row && !other.ruby && other.home === row.home && other.text.trim().length > 1 &&
            Math.abs(other.baseline - row.baseline) <= 0.35 * Math.min(other.size, small));
        if (!peers.length) continue;
        const common = median(peers.map(other => other.size));
        if (Math.abs(Math.log(small / common)) >= Math.abs(Math.log(row.size / common))) continue;
        row.text = letter.toLowerCase();
        row.size = +small.toFixed(2);
        row.words = row.words.map(word => ({ ...word, text: word.text.toLowerCase() }));
    }
}

function joinAndOrderRows(rows, regions) {
    const joined = [];
    for (const row of rows.sort((a, b) => a.bbox.x0 - b.bbox.x0)) {
        if (row.ruby) {
            const above = (row.inkBox.y0 + row.inkBox.y1) < (row.ruby.inkBox.y0 + row.ruby.inkBox.y1);
            const same = joined.find(line => line.ruby === row.ruby && line.above === above);
            if (same) {
                same.parts.push(row);
                same.bbox = union(same.bbox, row.inkBox);
            } else joined.push({ bbox: { ...row.inkBox }, home: row.ruby.home, ruby: row.ruby, above, parts: [row] });
            continue;
        }
        // (Measured against any of its pieces, not the first alone: a heading's letters read one by one go on from
        // one another, each measured alone a little off, not from the row's first piece, its kana title.)
        const same = joined.find(line => !line.ruby && line.home === row.home && line.parts.some(part => Math.abs(Math.log(part.size / row.size)) < Math.log(1.4) &&
            Math.abs(part.baseline - row.baseline) <= 0.35 * Math.min(part.size, row.size)));
        if (same) {
            same.parts.push(row);
            same.bbox = union(same.bbox, row.bbox);
        } else joined.push({ bbox: { ...row.bbox }, home: row.home, ruby: null, parts: [row] });
    }
    const rank = region => region ? regions.indexOf(region) : -1;
    // A line in no region reads before the first region that starts below it.
    const order = line => {
        if (line.home) return rank(line.home);
        const next = regions.findIndex(r => r.bbox.y0 >= line.bbox.y0);
        return (next < 0 ? regions.length : next) - 0.5;
    };
    joined.sort((a, b) => order(a) - order(b) || a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
    // Lines side by side on one row read left to right, whatever their tops and regions.
    for (let k = 1; k < joined.length; k++) {
        for (let j = k; j > 0; j--) {
            const [a, b] = [joined[j - 1], joined[j]];
            const overlap = Math.min(a.bbox.y1, b.bbox.y1) - Math.max(a.bbox.y0, b.bbox.y0);
            if (b.bbox.x1 > a.bbox.x0 || overlap < 0.5 * Math.min(a.bbox.y1 - a.bbox.y0, b.bbox.y1 - b.bbox.y0)) break;
            [joined[j - 1], joined[j]] = [b, a];
        }
    }
    return joined;
}

function createStyleClassifier(rows, scale) {
    const share = (word, size) => word.stroke / (size * scale);
    const strokes = cjk => rows.flatMap(row => row.ruby ? [] : row.words.filter(w => w.stroke && CJK_CHAR.test(w.text) === cjk).map(w => share(w, row.size)));
    const typical = new Map([true, false].map(cjk => [cjk, strokes(cjk)]).filter(([, list]) => list.length >= 8).map(([cjk, list]) => [cjk, median(list)]));
    const slants = rows.flatMap(row => row.ruby ? [] : row.words.filter(w => w.slant !== undefined && !CJK_CHAR.test(w.text)).map(w => w.slant));
    const upright = slants.length >= 8 ? median(slants) : null;
    // Measured on GENKI and synthetic pages: italic words lean 0.1-0.25 (a w's diagonals stand at 0.4); run-in bold
    // strokes are 1.3-1.45x the body's, a short word's few strokes stray to 1.3x too: a word of under four letters
    // takes a style only beside a word of its line that has it.
    return (words, size) => {
        const marks = words.map(word => {
            const cjk = CJK_CHAR.test(word.text), letters = (word.text.match(/\p{L}/gu) || []).length, lean = word.slant - upright;
            const ratio = word.stroke !== undefined && typical.has(cjk) ? share(word, size) / typical.get(cjk) : undefined;
            const leaning = !cjk && word.slant !== undefined && upright !== null && lean >= 0.1 && lean <= 0.3;
            return { cjk, letters, long: letters >= 4, ratio, leaning,
                bold: letters >= 2 && ratio >= 1.3, italic: letters >= 2 && leaning && word.lean >= 1.05 };
        });
        const sure = marks.map((mark, k) => ({
            bold: mark.bold && (mark.long || [k - 1, k + 1].some(j => marks[j]?.bold && marks[j].long)),
            italic: mark.italic && (mark.long || [k - 1, k + 1].some(j => marks[j]?.italic && marks[j].long)) }));
        const most = key => {
            let on = 0, all = 0, count = 0;
            marks.forEach((mark, k) => { if (mark.letters >= 2) { count++; all += mark.letters; if (sure[k][key]) on += mark.letters; } });
            return count >= 3 && on >= 0.6 * all;   // a short line's ("24 for katakana.)") majority says little
        };
        const allBold = most('bold'), allItalic = most('italic');
        return marks.map((mark, k) => {
            const bold = sure[k].bold || (allBold && (mark.ratio === undefined ? mark.letters < 2 : mark.ratio >= 1.15));
            const italic = sure[k].italic || (allItalic && !mark.cjk && (mark.leaning || mark.letters < 2));
            return `sans-${bold && italic ? 'bolditalic' : bold ? 'bold' : italic ? 'italic' : 'regular'}`;
        });
    };
}

function buildRubyPlanLine(pageNumber, line, k, pt) {
    const pad = 0.5 * line.ruby.size;
    const y0 = line.above ? line.bbox.y0 : Math.max(line.bbox.y0, line.ruby.inkBox.y1);
    const y1 = line.above ? Math.min(line.bbox.y1, line.ruby.inkBox.y0) : line.bbox.y1;
    const bbox = { x0: +Math.max(line.ruby.inkBox.x0, line.bbox.x0 - pad).toFixed(2), y0: +y0.toFixed(2),
        x1: +Math.min(line.ruby.inkBox.x1, line.bbox.x1 + pad).toFixed(2), y1: +Math.max(y0 + 1, y1).toFixed(2) };
    const size = +median(line.parts.map(part => part.size)).toFixed(2);
    const baseline = +median(line.parts.map(part => part.baseline)).toFixed(3);
    const text = line.parts.map(part => part.text).join('');
    const kana = line.parts.flatMap(part => {
        const pieces = part.words.flatMap(word => word.parts?.length > 1 ? word.parts : [[word.text, word.box[0], word.box[2]]]);
        if (pieces.length < 2) return [{ text: part.text, a: part.inkBox.x0, b: part.inkBox.x1 }];
        return pieces.map(([piece, a, b]) => ({ text: piece, a: Math.max(part.inkBox.x0, pt(a)), b: Math.min(part.inkBox.x1, pt(b)) }));
    }).map(piece => ({ ...piece, a: Math.max(bbox.x0, piece.a), b: Math.min(bbox.x1, piece.b) })).filter(piece => piece.text.trim()).sort((p, q) => p.a - q.a);
    const pieces = kana.length && kana.map(piece => piece.text).join('') === text.replace(/\s+/gu, '') && kana.every(piece => piece.b > piece.a)
        ? kana.map(piece => ({ kind: 'text', text: piece.text, x0: piece.a, x1: Math.max(piece.a + 0.05, piece.b), face: 'sans-regular', size, color: '#000000', piece: true }))
        : [{ kind: 'text', text, x0: bbox.x0, x1: Math.max(bbox.x0 + 0.05, bbox.x1), face: 'sans-regular', size, color: '#000000' }];
    return { id: `p${pageNumber}-l${String(k).padStart(3, '0')}`, artifact: true, ruby: true, rubyUnder: !line.above, source: 'ocr', family: 'sans', baseline, bbox, text, items: pieces };
}

function buildTextPlanLine(pageNumber, line, k, pt, faces, bases) {
    const size = +median(line.parts.map(part => part.size)).toFixed(2);
    const baseline = +median(line.parts.map(part => part.baseline)).toFixed(3);
    const bbox = { x0: line.bbox.x0, y0: +(baseline - 0.8 * size).toFixed(2), x1: line.bbox.x1, y1: +(baseline + 0.2 * size).toFixed(2) };
    const items = [];
    const parts = [...line.parts].sort((a, b) => a.inkBox.x0 - b.inkBox.x0);
    const words = parts.flatMap(part => part.words.map((w, j) => ({ ...w, first: j === 0, based: bases.has(part) })));
    const face = faces(words, size);
    const lineWidthEm = widthEm(words);
    const ownSize = word => {
        const wm = word.ink && /[\p{L}\p{N}*※†‡]/u.test(word.text) ? textMetrics(word.text) : null;
        return wm ? { wm, own: pt(word.ink[1] - word.ink[0]) / wm.span } : { wm, own: size };
    };
    const scriptOf = word => CJK_CHAR.test(word.text);
    const scriptSize = new Map([true, false].map(cjk => {
        const owns = words.filter(word => scriptOf(word) === cjk).flatMap(word => {
            const { wm, own } = ownSize(word);
            return wm ? Array(Array.from(word.text).length).fill(own) : [];
        });
        return [cjk, owns.length ? median(owns) : null];
    }));
    const [cjkSize, otherSize] = [scriptSize.get(true), scriptSize.get(false)];
    const twoSizes = cjkSize && otherSize && Math.abs(Math.log(cjkSize / otherSize)) > Math.log(1.45);
    let unverified = 0;
    for (const [n, word] of words.entries()) {
        const x0 = pt(word.box[0]), x1 = pt(word.box[2]);
        const { wm, own } = ownSize(word);
        const base = twoSizes ? +scriptSize.get(scriptOf(word)).toFixed(2) : size;
        const wide = lineWidthEm && widthEm([word]) ? widthEm([word]) / lineWidthEm : own / size;
        const narrowEm = widthEm([word], true);
        const wideUp = lineWidthEm && narrowEm ? narrowEm / lineWidthEm : own / base;
        const risesAbove = wm && word.ink && (pt(word.ink[1] - word.ink[0]) > 1.15 * base ||
            (pt(word.ink[0]) < baseline - Math.max(0.75, wm.top + 0.2) * base && pt(word.ink[1]) <= baseline + (wm.bottom + 0.15) * base));
        const bigOk = own > base && risesAbove && (twoSizes || wideUp >= 1.2);
        const smallOk = own < base && (twoSizes || wide <= 1 / 1.2);
        const wSize = Math.abs(Math.log(own / base)) > Math.log(1.45) && (own > base ? bigOk : smallOk) ? +Math.max(4, own).toFixed(2) : base;
        const wBase = wSize !== size && wm ? +(pt(word.ink[1]) - wm.bottom * wSize).toFixed(3) : undefined;
        const before = items[items.length - 1];
        if (before && (word.space || (word.first && n > 0 && !(CJK_JOIN.test(before.text.slice(-1)) && CJK_JOIN.test(word.text[0]))))) {
            const room = 0.2 * size - (x0 - before.x1);
            if (room > 0) before.x1 = Math.max(before.x0 + 0.5 * (before.x1 - before.x0), before.x1 - room);
            items.push({ kind: 'space', text: ' ', x0: before.x1, x1: Math.max(before.x1, x0), face: 'sans-regular', size });
        }
        const last = items[items.length - 1];
        if (last?.kind === 'text' && last.x1 < x0 && x0 - last.x1 < 0.35 * size && CJK_JOIN.test(last.text.slice(-1)) && CJK_JOIN.test(word.text[0])) last.x1 = x0;
        const pieces = word.based && word.parts?.length > 1 && word.parts.map(([text]) => text).join('') === word.text &&
            CJK_TEXT.test(word.text) ? word.parts.reduce((list, [text, a, b]) => {
                const prev = list.at(-1);
                if (prev && !CJK_CHAR.test(text) && !CJK_CHAR.test(prev.text.slice(-1))) Object.assign(prev, { text: prev.text + text, b: pt(b) });
                else list.push({ text, a: pt(a), b: pt(b) });
                return list;
            }, []) : null;
        if (pieces && pieces.every((piece, i) => piece.b > piece.a && (!i || piece.a >= pieces[i - 1].a))) {
            pieces[0].a = x0;
            pieces.at(-1).b = Math.max(x0 + 0.05, x1);
            pieces.forEach((piece, i) => {
                const end = i + 1 < pieces.length ? Math.max(piece.a + 0.05, pieces[i + 1].a) : piece.b;
                items.push({ kind: 'text', text: piece.text, x0: piece.a, x1: end, face: face[n], size: wSize, ...(wBase ? { baseline: wBase } : {}), color: '#000000', piece: true });
            });
        } else items.push({ kind: 'text', text: word.text, x0, x1: Math.max(x0 + 0.05, x1), face: face[n], size: wSize, ...(wBase ? { baseline: wBase } : {}), color: '#000000' });
        if (word.score < DOUBTFUL) unverified++;
    }
    const plan = { id: `p${pageNumber}-l${String(k).padStart(3, '0')}`, artifact: false, source: 'ocr', family: 'sans', baseline,
        bbox, text: items.map(item => item.text).join(''), items };
    if (line.home) joinRegion(plan, line.home, pageNumber, line.parts.flatMap(part => part.words.map(word => word.score)));
    return { plan, unverified };
}

/** Plan lines of one scanned page, in reading order: the layout model's regions in its order, a region's rows top to
 * bottom; pieces PP-OCR detected apart on one row of a region are one line. Returns { lines, unverified }. */
export function scannedPlanLines(pageNumber, read, layout, scale) {
    const pt = v => v / scale;
    const regions = layout?.regions || [];
    const across = splitVerticalColumns(read.lines);
    const rows = measureScannedRows(across, regions, scale);
    detectRubyRows(rows, pt);
    normalizeRowsAndSingleLetters(rows, regions);
    const bases = new Set(rows.filter(row => row.ruby).map(row => row.ruby));
    const joined = joinAndOrderRows(rows, regions);
    const faces = createStyleClassifier(rows, scale);
    let unverified = 0;
    const lines = joined.map((line, k) => {
        if (line.ruby) return buildRubyPlanLine(pageNumber, line, k, pt);
        const built = buildTextPlanLine(pageNumber, line, k, pt, faces, bases);
        unverified += built.unverified;
        return built.plan;
    });
    return { lines, unverified };
}

/** A plan line's layout block and its region (the reader draws it); a figure's text is that picture's text. A picture's
 * label is its text (a map's 札幌, Sea of Japan) when it has letters and reads surely (`scores`: its words'); a scale's
 * ticks (110-, -40) or an unsure reading of a drawing stays the picture's own: not read aloud, not copied. */
function joinRegion(plan, home, pageNumber, scores) {
    plan.block = `p${pageNumber}-r${home.index}`;
    plan.region = home.bbox;
    plan.role = home.label === 'table' ? 'Table' : PICTURES.has(home.label) ? 'Figure' : ROLES[home.label] || 'P';
    if (PAGINATION_LABELS.has(home.label)) plan.layoutLabel = home.label;
    if (plan.role === 'Figure' && (!/\p{L}/u.test(plan.text) || median(scores) < 0.9)) plan.artifact = true;
}

/** The page's plan lines (`level`, in reading order) with its lines set at an angle (document-ocr-worker.py
 * angled_line), each planned level in its own frame: the page's `frame` turned back by its angle about its origin
 * (`viewportTransform`). Each joins the layout region holding its middle (`regionTransform`: the region is the page
 * frame's) and reads among that block's lines, down it (a curled or pasted scan's lines tilted apart from the page);
 * one in no block reads after the page's lines, down the page, as the reader reads a page's angled text after its rows. */
export function angledPlanLines(pageNumber, lines, layout, scale, frame, level = []) {
    let unverified = 0;
    const planned = lines.flatMap(line => {
        const turn = lineTurn(line.angle, line.origin.map(v => v / scale)), back = invert(turn);
        const plan = scannedPlanLines(pageNumber, { lines: [line] }, null, scale);
        unverified += plan.unverified;
        return plan.lines.map(planLine => {
            const [x, y] = apply(back, (planLine.bbox.x0 + planLine.bbox.x1) / 2, (planLine.bbox.y0 + planLine.bbox.y1) / 2);
            const home = smallestRegion(layout?.regions, { x0: x, y0: y, x1: x, y1: y });
            const placed = { ...planLine, viewportTransform: mul(turn, frame.transform) };
            if (home) {
                placed.regionTransform = frame.transform;
                joinRegion(placed, home, pageNumber, line.words.map(word => word.score));
            }
            return { placed, x, y };
        });
    });
    const middle = new Map(level.map(line => [line, (line.bbox.y0 + line.bbox.y1) / 2]));
    const merged = [...level];
    for (const { placed, y } of planned.sort((a, b) => a.y - b.y || a.x - b.x)) {
        const block = placed.block && merged.flatMap((line, k) => line.block === placed.block ? [k] : []);
        const below = block?.length ? block.find(k => middle.get(merged[k]) > y) : undefined;
        merged.splice(below ?? (block?.length ? block.at(-1) + 1 : merged.length), 0, placed);
        middle.set(placed, y);
    }
    return { lines: merged, unverified };
}

/** A vertical page's plan lines: its horizontal `lines` and its `columns`, planned as rows in `frame` (the viewport of
 * the page turned so they run left to right); a column keeps that frame (`viewportTransform`: its bbox, items and
 * baseline are frame coordinates), so the writer sets it top to bottom. The page's own lines above the columns (a
 * running head) read before them, the rest (a folio) after; ids follow the reading order. */
export function standVertical(pageNumber, lines, columns, frame, unit) {
    const toPage = mul(unit.transform, invert(frame.transform));
    const top = Math.min(...columns.map(column => Math.min(...[[column.bbox.x0, column.bbox.y0], [column.bbox.x1, column.bbox.y1]].map(([x, y]) => apply(toPage, x, y)[1]))));
    const before = lines.filter(line => (line.bbox.y0 + line.bbox.y1) / 2 < top);
    return [...before, ...columns.map(column => ({ ...column, viewportTransform: frame.transform })), ...lines.filter(line => !before.includes(line))]
        .map((line, k) => ({ ...line, id: `p${pageNumber}-l${String(k).padStart(3, '0')}` }));
}

/** Display formulas of a scanned page: crops for the formula reader; the lines inside a formula read as LaTeX leave
 * the page's text for one Formula entry (its readable linear rows as one band). */
export function formulaCrops(render, layout, lines = []) {
    return (layout?.display || []).filter(region => !prose(lines.filter(line => inside(line.bbox, region.bbox)).map(line => line.text).join(' ')))
        .map(region => ({ region, crop: cropRegion(render, region) }));
}
const MATH_WORDS = /^(?:sinh|cosh|tanh|coth|arcsin|arccos|arctan|argmax|argmin|limsup|liminf)$/iu;
/** Text the layout model took for a display formula (Japanese alternatives in tall braces read as \left\{ … \right.):
 * three or more Chinese, Japanese or Korean characters, or two plain words of four letters or more. */
const prose = text => (text.match(CJK_IDEOGRAPH_ALL) || []).length >= 3 ||
    (text.match(/\p{L}{4,}/gu) || []).filter(word => !MATH_WORDS.test(word)).length >= 2;
export function placeFormulas(lines, formulas) {
    for (const { region, latex } of formulas) {
        if (!latex) continue;
        const kept = lines.filter(line => !inside(line.bbox, region.bbox));
        const at = lines.findIndex(line => inside(line.bbox, region.bbox));
        const linear = latexToLinear(latex);
        const size = Math.max(4, Math.min(region.bbox.y1 - region.bbox.y0, 14));
        const entry = { id: `${lines[0]?.id ?? 'p'}-f${region.index}`, formula: { latex, display: true }, bbox: region.bbox, baseline: region.bbox.y1,
            items: [{ kind: 'text', text: linear.join(' '), x0: region.bbox.x0, x1: region.bbox.x1, face: 'serif-regular', size, baseline: region.bbox.y1 }],
            text: linear.join('\n') };
        const position = at < 0 ? kept.findIndex(line => line.bbox.y0 > region.bbox.y0) : lines.slice(0, at).filter(line => !inside(line.bbox, region.bbox)).length;
        kept.splice(position < 0 ? kept.length : position, 0, entry);
        lines.splice(0, lines.length, ...kept);
    }
    return lines;
}
