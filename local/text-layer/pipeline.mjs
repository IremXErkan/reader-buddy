// Text-layer PDF: the source pages stay untouched; an invisible, word-exact text layer is written over the drawn
// glyphs (vector outlines or scanned ink). One pipeline, three tiers (measured 2026-10-24: PP-OCR reads more exactly
// than Tesseract where it has a model, Tesseract is ~1.6x faster on 16 cores and covers more languages; GLM-OCR read
// Japanese with Chinese forms and Armenian/Amharic at 11-18% of the characters, so it reads formulas only):
//   low   Tesseract reads, PP-OCR re-reads its doubtful lines; display formulas as LaTeX on CPU (Pix2Text-MFR-1.5)
//   mid   PP-OCR reads where it has a model for the language, else Tesseract; display formulas as on low
//   high  as mid; display and inline formulas are read as LaTeX by GLM-OCR (tagged PDF, Formula /Alt)
// Scanned pages take their text lines from PP-OCR's detector (scanned.mjs); vector pages from their own glyphs.
// Shapes are clustered before any reading: the first reader reads the fewest lines that show every shape in
// context, lines whose shapes are all consistently read are decoded without reading (vector pages only).
import { randomUUID } from 'node:crypto';
import path from 'path';
import { area, foldFullwidth, intersection, loadPdfjs, median, openPdf, smallestRegion } from './common.mjs';
import { extractVectorPage } from './vector.mjs';
import { extractRasterPage, renderScan } from './raster.mjs';
import { createAligner } from './align-core.mjs';
import { renderLineCrop, renderGlyphCrop } from './draw.mjs';
import { tesseractLinesOrLatin, tesseractLanguages, detectLanguage, isRightToLeft, LANGUAGE_PATTERN } from './tesseract.mjs';
import { writeTextLayer } from './writer.mjs';
import { renderPage, releaseRender, classifyRegions, separateFormulas, separateFormulaLines, cropRegion, formulaRows, latexToLinear } from './formulas.mjs';
import { readScannedPage, scannedPlanLines, angledPlanLines, standVertical, measureStyles, formulaCrops, placeFormulas, lineCrops, tesseractPage, ownTextBoxes, onOwnText } from './scanned.mjs';
import { PAGINATION_LABELS, markDocumentPagination } from './pagination.mjs';
import { readRightToLeft } from './rtl-path.mjs';

const TIERS = {
    low: { reader: 'tesseract', formulas: 'display' },
    mid: { reader: 'ppocr', formulas: 'display' },
    high: { reader: 'ppocr', formulas: 'latex' }
};
export const PIPELINE_VERSION = 29;
const TESSERACT_ROW_PX = 64;   // Tesseract's LSTM reads best with ~20-30 px x-height
const LANGUAGE_SAMPLE = 16;    // lines every installed language reads when the document's language is detected
const SCAN_GROUP_PAGES = 16;   // pages of a long scanned document aligned together (see the reading step)
const LIBERATION_ASCENT = 0.891;   // Liberation Serif ascent per em (hhea)
const ROLES = { paragraph_title: 'H2', doc_title: 'H1' };
const PICTURE_LABELS = new Set(['image', 'chart', 'seal']);
const layoutPictures = layout => layout?.regions.filter(region => PICTURE_LABELS.has(region.label)).map(region => ({ ...region.bbox }));

// Two engines read a line alike when its characters agree: spaces are the geometry's decision, full-width forms and
// curly quotes are format.
const foldReading = text => foldFullwidth((text || '').normalize('NFC'))
    .replace(/[“”„]/g, '"').replace(/[‘’‚]/g, "'").replace(/\s+/g, '');
const sameReading = (a, b) => { const folded = foldReading(a); return folded.length > 0 && folded === foldReading(b); };

/** Aligner statistics of several page groups as one: counts add up, coverage is recomputed. */
function sumStats(list) {
    const add = (sum, stats) => {
        for (const [key, value] of Object.entries(stats || {})) {
            sum[key] = typeof value === 'number' ? (sum[key] || 0) + value : value && typeof value === 'object' ? add(sum[key] || {}, value) : value;
        }
        return sum;
    };
    const stats = list.reduce(add, {});
    if (stats.glyphs) stats.coverage = +(stats.glyphsWithText / stats.glyphs).toFixed(4);
    return stats;
}
// A scanned page's pixels (300 dpi gray, ~5 MB) are what its line crops are cut from. A long document lets them go
// once the page's glyphs are found and draws them again (the same bytes, ~0.3 s a page) when its lines are read:
// after extracting GENKI's 392 pages the process held 2.9 GB with them and 0.9 GB without, and GLM-OCR loading
// beside it met Windows' commit limit (os error 1455).
const scanOf = record => record.kind === 'raster' ? record.lines[0]?.image : null;

/** Whether a vector page does not read as it stands: its body glyphs stand in columns (blank between columns, hardly any between rows; measured:
 * vertical novel pages 0.14-0.15 against 0.04, a page set sideways 0.55 against 0.02; horizontal pages and real
 * lecture PDFs 0.00-0.06 against 0.23-0.55). Running heads and ruby, smaller than the body, are left out. */
function columnar(vector) {
    const all = vector.lines.flatMap(line => line.glyphs).map(glyph => glyph.bbox);
    if (all.length < 20) return false;
    const big = median(all.map(b => Math.max(b.x1 - b.x0, b.y1 - b.y0)));
    const body = all.filter(b => Math.max(b.x1 - b.x0, b.y1 - b.y0) >= 0.7 * big);
    const blank = (from, to) => {
        const lo = Math.floor(Math.min(...body.map(b => b[from]))), hi = Math.ceil(Math.max(...body.map(b => b[to])));
        const covered = new Uint8Array(hi - lo + 1);
        for (const b of body) covered.fill(1, Math.floor(b[from]) - lo, Math.ceil(b[to]) - lo);
        return covered.reduce((sum, c) => sum + !c, 0) / covered.length;
    };
    const across = blank('x0', 'x1');
    if (across >= 0.08 && across >= 2 * blank('y0', 'y1')) return true;
    // Upside down: upright lines keep their letters' bottoms on the baseline and vary at the top (ascenders, x-height);
    // turned over, the tops line up (measured: upright 0.25-0.44 tops off against 0.06-0.18 bottoms; upside down
    // 0.12 against 0.18). The scanned path settles it (a page upright after all is read so).
    let tops = 0, bottoms = 0, lines = 0;
    for (const line of vector.lines) {
        const boxes = line.glyphs.map(glyph => glyph.bbox);
        if (boxes.length < 5) continue;
        const h = median(boxes.map(b => b.y1 - b.y0)), top = median(boxes.map(b => b.y0)), bottom = median(boxes.map(b => b.y1));
        tops += boxes.filter(b => Math.abs(b.y0 - top) > 0.15 * h).length / boxes.length;
        bottoms += boxes.filter(b => Math.abs(b.y1 - bottom) > 0.15 * h).length / boxes.length;
        lines++;
    }
    return lines >= 3 && bottoms / lines >= 0.15 && bottoms > 1.3 * tops;
}
const releaseScans = records => { for (const record of records) { const image = scanOf(record); if (image) image.gray = null; } };
async function loadScans(document, records) {
    for (const record of records) {
        const image = scanOf(record);
        if (!image || image.gray) continue;
        const page = await document.getPage(record.page);
        image.gray = (await renderScan(page, record.dpi)).gray;
        page.cleanup();
    }
}
/** A scan's page record without the glyph lines lying on the page's own text: they would be read again (the right-to-
 * left path read a Word page's heading, notes and footer over its pasted scan as skipped ink). */
async function scanRecord(page) {
    const record = await extractRasterPage(page, { dpi: 300 });
    const own = await ownTextBoxes(page, 1);
    if (own.length) record.lines = record.lines.filter(line => !onOwnText([line.bbox.x0, line.bbox.y0, line.bbox.x1, line.bbox.y1], own));
    return record;
}

/** The text-layer PDF in one step: plan the given pages, then write them over the source. */
export async function createTextLayer(bytes, options = {}) {
    const { plan, report } = await planTextLayer(bytes, options);
    options.onProgress?.({ stage: 'write', done: 0, total: 1 });
    const written = await writeTextLayer(bytes, plan, { tier: report.tier });
    return { bytes: written.bytes, plan, report: { ...report, writer: written.stats } };
}

/** Plans of several jobs (one entry per page, possibly of different tiers) written over the source PDF at once. */
export async function writePlannedPages(bytes, pagePlans, tiers = []) {
    const pages = [...pagePlans].sort((a, b) => a.page - b.page).map(page => ({ ...page, lines: page.lines.map(line => ({ ...line })) }));
    markDocumentPagination(pages);
    const plan = { pages };
    return writeTextLayer(bytes, plan, { tier: [...new Set(tiers)].join('+') });
}

/**
 * The invisible text of some pages, as a plan (JSON: page geometry, lines and positioned words) and a report.
 * @param {Buffer|Uint8Array} bytes the source PDF
 * @param {object} options
 *   pages: page numbers to plan (default: every page); shapes are learned from these pages only
 *   tier: 'low' | 'mid' | 'high'
 *   recognizer: { lines(pngs) -> {texts, ms}, formulas(pngs) -> {results:[{latex}], ms}, layout(png) -> {detections, ms},
 *     second({images, language}) -> {texts|null, ms}, page({image, language, layout, recognize}) -> {lines|null, boxes, ...} }
 *     (GLM-OCR, PP-DocLayoutV3 and PP-OCR; `lines`/`formulas` are needed by high, `second`/`page` by mid)
 *   language: 'auto' (default; PP-OCR's models by script, else Tesseract's installed languages on a sample of the
 *     longest lines), one language ("tur") or several joined by "+" ("tur+eng"), as Tesseract's codes
 *   workDir: scratch folder for Tesseract's crop files
 *   onProgress({stage, done, total}), isCurrent(): false aborts (410)
 *   onPages({ plan, report }): pages finished while the rest are made, as in the result (report: pipelineVersion,
 *     tier, language, pageQuality); the last ones come only in the result
 * @returns {{ plan: { pages: object[] }, report: object }}
 */
async function extractPlanPages({ document, pdfjs, numbers, keepScans, pageReader, check, onProgress }) {
    const pages = [], scannedNumbers = [];
    for (const [k, number] of numbers.entries()) {
        check();
        const page = await document.getPage(number);
        const vector = await extractVectorPage(page, pdfjs.OPS);
        const imageCover = vector.images.reduce((sum, b) => sum + area(b), 0) / (vector.width * vector.height);
        // Any picture beyond a logo's size may hold text: a Word page with a pasted scan under its own heading and
        // notes (the scan a seventh of the page) was left unread; the page's own text is not read again.
        const scan = !vector.lines.length && imageCover > 0.05;
        // Vertical CJK columns, or a page set sideways: the glyph path builds rows across them; the scanned path
        // turns the page first (see readScannedPage).
        if ((scan || columnar(vector)) && pageReader) scannedNumbers.push(number);
        else {
            const record = scan ? await scanRecord(page) : vector;
            if (!keepScans) releaseScans([record]);
            pages.push(record);
        }
        page.cleanup();
        onProgress({ stage: 'extract', done: k + 1, total: numbers.length });
    }
    return { pages, scannedNumbers };
}

// Only what the writer needs travels and is stored: no glyph ids or raw readings.
const writerPage = ({ page, width, height, viewportTransform, rotation, kind, lines, pictures }) => ({
    page, width, height, viewportTransform, ...(rotation === undefined ? {} : { rotation }), kind, ...(pictures ? { pictures } : {}),
    lines: lines.map(({ ocr, items, ...line }) => ({ ...line, items: items.map(({ glyphs, ...item }) => item) }))
});

function createPlanEmitter({ tier, requested, pages, pageLanguage, unverified, onPages }) {
    // Page quality: words per page, and those left unverified (Tesseract's doubtful lines no second reader agreed
    // with; words PP-OCR scored low).
    const qualityOf = (p, used) => ({
        page: p.page, tier, language: pageLanguage.has(p.page) ? pageLanguage.get(p.page) : used ?? null,
        words: p.lines.reduce((sum, l) => sum + (l.items || []).filter(i => i.kind === 'text').length, 0),
        unverifiedWords: unverified.get(p.page) || 0, textFormulas: pages.find(r => r.page === p.page)?.textFormulas || 0
    });
    const emit = (pagePlans, used) => onPages?.({
        plan: { pages: pagePlans.map(writerPage) },
        report: { pipelineVersion: PIPELINE_VERSION, tier, language: { requested, used: used ?? null }, pageQuality: pagePlans.map(p => qualityOf(p, used)) }
    });
    // The scanned pages' language: the one most pages were read in (first seen wins a tie).
    const mostRead = () => {
        const seen = new Map();
        for (const code of pageLanguage.values()) if (code) seen.set(code, (seen.get(code) || 0) + 1);
        return [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    };
    return { qualityOf, emit, mostRead };
}

async function detectScannedLanguage(page, pageReader, timing, workDir) {
    const installed = await tesseractLanguages();
    if (!installed.length) return { docLanguage: 'auto', found: null, undecided: false };
    const found = await readScannedPage(page, pageReader, 'auto', false);
    timing.pageMs = (timing.pageMs || 0) + found.ms;
    const boxes = [...(found.read.boxes || []), ...(found.read.angled || [])];
    found.crops = await lineCrops(found.render, boxes);
    const extent = k => { const [x0, , x1] = boxes[k].box ?? boxes[k]; return x1 - x0; };
    const widest = boxes.map((box, i) => i).sort((a, b) => extent(b) - extent(a)).slice(0, LANGUAGE_SAMPLE);
    const detected = await detectLanguage(widest.map(i => found.crops[i].png), installed, path.join(workDir, `language-${randomUUID()}`));
    timing.languageMs = (timing.languageMs || 0) + detected.ms;
    // Vertical columns are read by PP-OCR (its language from their script); Tesseract saw only the running head.
    const columns = found.vertical?.read.language;
    const docLanguage = (installed.includes(columns) && columns) || detected.language || installed[0];
    // A page with no line of its own to read (a picture, or only the page's own text) tells no
    // language: the next scanned page decides.
    return { docLanguage, found, undecided: !widest.length && !columns };
}

async function readScannedWithTesseract({ read, render, found, pageReader, docLanguage, language, workDir, timing, counts }) {
    const boxes = [...(read.boxes || []), ...(read.angled || [])];
    const crops = render === found?.render ? found.crops : await lineCrops(render, boxes);
    const readByTesseract = await tesseractPage(boxes, crops, docLanguage === 'auto' ? 'eng' : docLanguage, path.join(workDir, `tesseract-${randomUUID()}`));
    timing.tesseractMs += readByTesseract.ms;
    const lines = readByTesseract.lines;
    counts.tesseractLines += lines.length;
    // A line Tesseract doubts (a word below 95) is read again by PP-OCR where it has a model for the language:
    // the same reading verifies it; otherwise PP-OCR's reading is kept (measured ~4x fewer errors on such
    // lines), unverified.
    const flagged = lines.filter(line => line.words.some(word => word.score < 0.95));
    const { texts, ms: secondMs } = flagged.length && pageReader.second && language && language !== 'auto'
        ? await pageReader.second({ images: flagged.map(line => line.crop), language }) : { texts: null, ms: 0 };
    timing.secondMs = (timing.secondMs || 0) + (secondMs || 0);
    if (texts) counts.secondLines += flagged.length;
    flagged.forEach((line, i) => {
        const other = texts?.[i];
        if (other && sameReading(other, line.text)) { counts.agreedLines++; line.words.forEach(word => { word.score = 1; }); return; }
        if (other) {
            const parts = other.trim().split(/\s+/u);
            line.words = parts.length === line.words.length ? parts.map((text, w) => ({ ...line.words[w], text }))
                : [{ text: other.trim(), score: 0, box: line.box }];
            line.text = other.trim();
            counts.secondReadingsKept++;
        }
        line.words.forEach(word => { word.score = 0; });
    });
    return { lines, secondReader: texts ? 'PP-OCR' : null };
}

async function processScannedPages({ document, scannedNumbers, pages, pageReader, settings, formulaReader, requested, keepScans, workDir, pageLanguage, unverified, timing, counts, onProgress, emit, mostRead, check }) {
    const scannedPlans = [];
    let glyphLanguage = requested;     // the glyph path's language: a right-to-left scan sends the one found
    let docLanguage = requested === 'auto' ? null : requested;
    let secondReader = null;
    for (const [k, number] of scannedNumbers.entries()) {
        check();
        const page = await document.getPage(number);
        const unit = page.getViewport({ scale: 1 });
        let found = null, undecided = false;
        if (!docLanguage) {
            const detected = await detectScannedLanguage(page, pageReader, timing, workDir);
            ({ docLanguage, found, undecided } = detected);
        }
        if (isRightToLeft(docLanguage)) {
            releaseRender(found?.render);
            releaseRender(found?.vertical?.render);
            glyphLanguage = docLanguage;
            page.cleanup();
            for (const other of scannedNumbers.slice(k)) {
                const rest = await document.getPage(other);
                const record = await scanRecord(rest);
                if (!keepScans) releaseScans([record]);
                pages.push(record);
                rest.cleanup();
            }
            pages.sort((a, b) => a.page - b.page);
            break;
        }
        // The first page's line boxes serve Tesseract as they are; PP-OCR reads its page in one request.
        const scan = found && settings.reader !== 'ppocr' ? found : await readScannedPage(page, pageReader, docLanguage, settings.reader === 'ppocr');
        const { render, read, layout, ms, frame } = scan;
        if (render !== found?.render) timing.pageMs = (timing.pageMs || 0) + ms;   // PP-OCR (detection, reading) and the layout model, one request
        let lines = read.lines;
        let language = read.lines ? read.language ?? (docLanguage === 'auto' ? null : docLanguage) : docLanguage;
        if (lines) counts.ppocrLines += lines.length;
        else {
            const tess = await readScannedWithTesseract({ read, render, found, pageReader, docLanguage, language, workDir, timing, counts });
            lines = tess.lines;
            if (tess.secondReader) secondReader = tess.secondReader;
        }
        // Lines set at an angle stand in frames of their own (angledPlanLines).
        const level = lines.filter(line => line.angle === undefined), angled = lines.filter(line => line.angle !== undefined);
        measureStyles(render, level);
        let { lines: planLines, unverified: doubtful } = scannedPlanLines(number, { lines: level }, layout, render.scale);
        if (scan.vertical) {
            const columns = scan.vertical;
            measureStyles(columns.render, columns.read.lines);
            const turned = scannedPlanLines(number, { lines: columns.read.lines }, columns.layout, columns.render.scale);
            planLines = standVertical(number, planLines, turned.lines, page.getViewport({ scale: 1, rotation: columns.rotation }), unit);
            doubtful += turned.unverified;
            counts.ppocrLines += columns.read.lines.length;
            language ??= columns.read.language;
        }
        const crops = formulaReader ? await Promise.all(formulaCrops(render, layout, planLines).map(async f => ({ ...f, crop: await f.crop }))) : [];
        if (crops.length) {
            const { results, ms: formulaMs } = await formulaReader(crops.map(f => f.crop));
            timing.formulaMs += formulaMs || 0;
            placeFormulas(planLines, crops.map((f, i) => ({ region: f.region, latex: results[i]?.latex ?? '' })));
        }
        if (angled.length) {
            let angledIndex = 0;
            const turned = angledPlanLines(number, angled, layout, render.scale, frame, planLines);
            planLines = turned.lines.map(line => planLines.includes(line) ? line : { ...line, id: `p${number}-a${String(angledIndex++).padStart(3, '0')}` });
            doubtful += turned.unverified;
        }
        // The layout model's pictures (a drawing, a chart, a seal; a table is text), when it read the page: the reader
        // shows them as they are.
        // A badge whose glyph the worker read (the orange disc of Ⅰ, page pixels) is one of them too, shown as drawn,
        // unless the layout model has it already.
        const drawn = layoutPictures(layout);
        const badges = (read.badges || []).map(([x0, y0, x1, y1]) => ({ x0: x0 / render.scale, y0: y0 / render.scale, x1: x1 / render.scale, y1: y1 / render.scale }))
            .filter(badge => !drawn?.some(box => intersection(box, badge) > 0.5 * area(badge)));
        const pictures = drawn && [...drawn, ...badges];
        scannedPlans.push({
            page: number, width: frame.width, height: frame.height, viewportTransform: frame.transform, kind: 'raster', lines: planLines,
            ...(scan.rotation === undefined ? {} : { rotation: scan.rotation }), ...(pictures ? { pictures } : {}),
            unverified: doubtful, formulas: crops.filter(f => planLines.some(line => line.formula && line.bbox === f.region.bbox)).length
        });
        pageLanguage.set(number, undecided ? null : language);
        unverified.set(number, doubtful);
        if (undecided) docLanguage = null;
        releaseRender(render);
        releaseRender(scan.vertical?.render);
        if (found && found.render !== render) releaseRender(found.render);
        if (found?.vertical && found.vertical.render !== scan.vertical?.render) releaseRender(found.vertical.render);
        page.cleanup();
        if (k < scannedNumbers.length - 1 || pages.length) emit([scannedPlans.at(-1)], mostRead());
        onProgress({ stage: 'page', done: k + 1, total: scannedNumbers.length });
    }
    return { scannedPlans, glyphLanguage, docLanguage, secondReader };
}

async function runLayoutAndFormulas({ document, pages, recognizer, formulaReader, settings, timing, check, onProgress }) {
    const formulaJobs = [];
    if (recognizer?.layout) {
        const withText = pages.filter(p => p.lines.length);
        for (const [k, record] of withText.entries()) {
            check();
            const page = await document.getPage(record.page);
            const render = await renderPage(page);
            page.cleanup();
            try {
                const { detections, ms } = await recognizer.layout(render.png);
                timing.layoutMs += ms || 0;
                record.layout = classifyRegions(detections, render.scale);
                if (!formulaReader) {
                    record.textFormulas = separateFormulaLines(record, record.layout.display);
                } else {
                    record.linesBeforeFormulas = record.lines.map(line => ({ ...line, glyphs: [...line.glyphs] }));
                    const inline = settings.formulas === 'latex' ? record.layout.inline : [];
                    const found = separateFormulas(record, record.layout.display, inline);
                    for (const formula of found.display) formulaJobs.push({ record, formula, display: true, crop: await cropRegion(render, formula.region) });
                    for (const formula of found.inline) formulaJobs.push({ record, formula, display: false, crop: await cropRegion(render, formula.region) });
                }
            } finally {
                releaseRender(render);
            }
            onProgress({ stage: 'layout', done: k + 1, total: withText.length });
        }
    }
    const { results: formulaResults, ms: formulaMs } = formulaJobs.length
        ? await formulaReader(formulaJobs.map(job => job.crop)) : { results: [], ms: 0 };
    timing.formulaMs += formulaMs || 0;
    formulaJobs.forEach((job, k) => { job.latex = formulaResults[k]?.latex ?? ''; job.formula.latex = job.latex; });
    for (const record of pages) {
        const failed = formulaJobs.filter(j => j.record === record && j.display && !j.latex);
        if (failed.length && record.linesBeforeFormulas) {
            record.lines = record.linesBeforeFormulas;
            const okRegions = formulaJobs.filter(j => j.record === record && j.display && j.latex).map(j => j.formula.region);
            const inline = settings.formulas === 'latex' ? record.layout.inline : [];
            const found = separateFormulas(record, okRegions, inline);
            for (const f of found.display) {
                const job = formulaJobs.find(j => j.record === record && j.formula.region === f.region);
                if (job) { f.latex = job.latex; job.formula = f; }
            }
            record.textFormulas = separateFormulaLines(record, failed.map(j => j.formula.region));
        }
        delete record.linesBeforeFormulas;
    }
    return formulaJobs;
}

async function detectGlyphLanguage({ document, pages, glyphLanguage, requested, docLanguage, teacher, keepScans, timing, workDir, check }) {
    if (!pages.length) return null;
    const installed = await tesseractLanguages();
    if (glyphLanguage === 'auto' && !installed.length && teacher === 'ppocr') return { requested, used: null };
    if (glyphLanguage === 'auto') {
        if (!installed.length) throw Object.assign(new Error('Tesseract has no installed language model here.'), { status: 503 });
        // The longest lines of every page in turn: a sample from one page may be all code or a table.
        const byPage = pages.map(p => p.lines.filter(line => line.glyphs.length >= 6).sort((a, b) => b.glyphs.length - a.glyphs.length));
        const sample = [];
        for (let rank = 0; sample.length < LANGUAGE_SAMPLE && byPage.some(list => list.length > rank); rank++) {
            for (const list of byPage) if (list[rank] && sample.length < LANGUAGE_SAMPLE) sample.push(list[rank]);
        }
        check();
        if (!sample.length) {
            // No line to tell (the pages' only glyph lines are a few marks): the scanned pages' language, else
            // English. Never the first installed code: that was Arabic, and an English Word page was read as Arabic.
            const known = docLanguage && docLanguage !== 'auto' ? docLanguage : installed.includes('eng') ? 'eng' : installed[0];
            return { requested, used: known, scores: {}, ownLetters: {} };
        }
        const sampled = pages.filter(p => p.lines.some(line => sample.includes(line)));
        await loadScans(document, sampled);
        const crops = await Promise.all(sample.map(line => renderLineCrop(line, line.glyphs, TESSERACT_ROW_PX)));
        if (!keepScans) releaseScans(sampled);
        const found = await detectLanguage(crops, installed, path.join(workDir, `language-${randomUUID()}`));
        timing.languageMs = found.ms;
        return { requested, used: found.language || installed[0], scores: found.scores, ownLetters: found.ownLetters };
    }
    const missing = glyphLanguage.split('+').filter(code => !installed.includes(code));
    if (missing.length && teacher === 'tesseract') throw Object.assign(new Error(`Tesseract language model not installed here: ${missing.join(', ')}`), { status: 503 });
    return { requested, used: glyphLanguage };
}

function formulaBandItem(text, x0, x1, y0, y1) {
    const size = Math.max(4, y1 - y0);
    return { kind: 'text', text, x0, x1, face: 'serif-regular', size: +size.toFixed(2), baseline: +(y0 + LIBERATION_ASCENT * size).toFixed(3) };
}

function placeLayout(pagePlans, pages, formulaJobs, formulaTextOf) {
    for (const pagePlan of pagePlans) {
        const record = pages.find(p => p.page === pagePlan.page);
        const pictures = layoutPictures(record?.layout);
        if (pictures) pagePlan.pictures = pictures;
        for (const line of pagePlan.lines) {
            if (formulaTextOf.has(line.id)) { line.block = formulaTextOf.get(line.id); line.role = 'Formula'; continue; }
            const home = smallestRegion(record.layout?.blocks, line.bbox);
            if (home) {
                line.block = `p${pagePlan.page}-r${home.index}`;
                line.role = ROLES[home.label] || 'P';
                line.region = home.bbox;
                if (PAGINATION_LABELS.has(home.label)) line.layoutLabel = home.label;
            }
        }
        for (const job of formulaJobs.filter(j => j.record === record && j.display && j.latex)) {
            const { formula, latex } = job;
            const rows = formulaRows(formula), linear = latexToLinear(latex);
            // One invisible row of text per visual row when the LaTeX has as many rows; otherwise one over the
            // whole formula. Each row's text is as tall as its band (fractions, limits), so readers see the band
            // as text: the drawn glyphs inside are that text's ink, not a picture (LIBERATION_ASCENT places it).
            const items = rows.length === linear.length
                ? rows.map((row, i) => formulaBandItem(linear[i], row.x0, row.x1, row.y0, row.y1))
                : [formulaBandItem(linear.join(' '), Math.min(...rows.map(r => r.x0)), Math.max(...rows.map(r => r.x1)), Math.min(...rows.map(r => r.y0)), Math.max(...rows.map(r => r.y1)))];
            const entry = { id: formula.id, formula: { latex, display: true }, bbox: formula.bbox, baseline: items[0].baseline, items, text: linear.join('\n') };
            const overlapsColumn = line => Math.min(line.bbox.x1, formula.bbox.x1) > Math.max(line.bbox.x0, formula.bbox.x0);
            // An equation number beside the formula ("(2.3)" at its last row) is read after it.
            const beside = line => (line.bbox.y0 + line.bbox.y1) / 2 >= formula.bbox.y0 && (line.bbox.y0 + line.bbox.y1) / 2 <= formula.bbox.y1;
            const at = pagePlan.lines.findIndex(line => !line.formula && (overlapsColumn(line) || beside(line)) && line.bbox.y0 >= formula.bbox.y0 - 1);
            if (at >= 0) pagePlan.lines.splice(at, 0, entry); else pagePlan.lines.push(entry);
        }
    }
}

async function recheckTesseractGroup({ groupLines, tesseractWords, language, recognizer, aligner, counts, unverified, timing, check }) {
    const flagged = [];
    for (const line of groupLines) {
        const info = aligner.infoOf(line);
        if (!info || info.source !== 'ocr') continue;
        const words = tesseractWords.get(line.id) || [];
        const glyphsOfWord = [];
        let word = -1;
        for (const unit of info.units) {
            if (unit.chars.length && (word < 0 || unit.chars[0].spaceBefore)) word++;
            (glyphsOfWord[Math.max(0, word)] ||= []).push(...unit.glyphs);
        }
        const low = new Set(words.map((w, k) => w.conf < 95 ? k : -1).filter(k => k >= 0));
        const glyphDoubts = new Set(line.glyphs.filter(g => g.text === null || g.text === undefined ||
            (g.text && g.unit?.type === 'match' && g.cluster.total >= 2 && !g.cluster.tied && g.cluster.majority !== g.text)));
        const count = info.units.some(u => u.type === 'skipChar' || u.type === 'skipGlyph');
        if (!low.size && !glyphDoubts.size && !count) continue;
        const mapped = glyphsOfWord.length === words.length;
        const doubtfulWords = mapped ? words.filter((w, k) => low.has(k) || (glyphsOfWord[k] || []).some(g => glyphDoubts.has(g))).length : Math.max(1, low.size);
        flagged.push({
            line, page: info.page.page, doubtfulWords, shape: glyphDoubts.size > 0 || count,
            tesseract: words.map(w => w.text).join(' '), weight: (low.size ? 10 : 0) + (glyphDoubts.size ? 10 : 0) + (count ? 10 : 0) + low.size
        });
    }
    const second = new Map();   // line id -> the second reader's reading
    let secondReader = null;
    if (flagged.length && recognizer?.second && language?.used) {
        check();
        const crops = await Promise.all(flagged.map(f => renderLineCrop(f.line, f.line.glyphs, TESSERACT_ROW_PX)));
        const { texts, ms } = await recognizer.second({ images: crops, language: language.used });
        timing.secondMs = (timing.secondMs || 0) + (ms || 0);
        if (texts) {
            secondReader = 'PP-OCR';
            flagged.forEach((f, k) => { if (texts[k]) second.set(f.line.id, texts[k]); });
            counts.secondLines += second.size;
        }
    }
    const doubtful = flagged.filter(f => {
        const agreed = !f.shape && second.has(f.line.id) && sameReading(second.get(f.line.id), f.tesseract);
        if (agreed) counts.agreedLines++;
        return !agreed;
    });
    for (const f of doubtful) counts.flaggedWords += f.doubtfulWords;
    const replaced = doubtful.filter(f => second.has(f.line.id)).sort((a, b) => groupLines.indexOf(a.line) - groupLines.indexOf(b.line));
    if (replaced.length) {
        aligner.read(replaced.map(f => f.line), replaced.map(f => second.get(f.line.id)));
        counts.secondReadingsKept += replaced.length;
    }
    for (const f of doubtful) unverified.set(f.page, (unverified.get(f.page) || 0) + f.doubtfulWords);
    return secondReader;
}

async function alignGlyphPages({ document, pages, scanned, language, teacher, needsGlm, recognizer, formulaJobs, formulaTextOf, workDir, counts, unverified, timing, check, onProgress, emit }) {
    const tesseractWords = new Map();
    let readLines = 0, secondReader = null;
    const totalLines = pages.reduce((sum, p) => sum + p.lines.length, 0);
    const progress = () => onProgress({ stage: 'read', done: Math.min(totalLines, readLines), total: totalLines });
    // Shapes are learned over the whole document, but a scanned page's glyphs are nearly all shapes of their
    // own (GENKI, 30 pages: 26.7k glyphs in 22k groups) and the aligner compares groups pairwise: 15 -> 30 pages
    // took 42 -> 286 s and 2 -> 9.3 GB, 392 pages ran out of memory. A longer scanned document is aligned
    // SCAN_GROUP_PAGES pages at a time.
    const groups = !pages.length ? [] : pages.filter(p => p.kind === 'raster').length > SCAN_GROUP_PAGES
        ? Array.from({ length: Math.ceil(pages.length / SCAN_GROUP_PAGES) }, (_, k) => pages.slice(k * SCAN_GROUP_PAGES, (k + 1) * SCAN_GROUP_PAGES))
        : [pages];
    const groupResults = [];
    for (const [group, groupPages] of groups.entries()) {
        await loadScans(document, groupPages);
        const aligner = createAligner({ scanned });
        await aligner.prepare(groupPages);
        const groupLines = groupPages.flatMap(p => p.lines);
        // PP-OCR reads the line crops Tesseract would (false: no PP-OCR model for this language here).
        const readWithPpocr = async selected => {
            check();
            const crops = await Promise.all(selected.map(line => renderLineCrop(line, line.glyphs, TESSERACT_ROW_PX)));
            const { texts, ms } = await recognizer.second({ images: crops, language: language?.used || 'eng' });
            timing.ppocrMs = (timing.ppocrMs || 0) + (ms || 0);
            if (!texts) return false;
            aligner.read(selected, texts);
            counts.ppocrLines += selected.length;
            readLines += selected.length;
            progress();
            return true;
        };
        const readWithTesseract = async selected => {
            if (!selected.length) return;
            if (!language?.used) throw Object.assign(new Error('Tesseract has no installed language model here.'), { status: 503 });
            check();
            const crops = await Promise.all(selected.map(line => renderLineCrop(line, line.glyphs, TESSERACT_ROW_PX)));
            const { results, ms } = await tesseractLinesOrLatin(crops, path.join(workDir, `tesseract-${randomUUID()}`), language.used);
            timing.tesseractMs += ms;
            results.forEach((result, k) => tesseractWords.set(selected[k].id, result.words));
            aligner.read(selected, results.map(result => result.text));
            readLines += selected.length;
            progress();
        };
        const teacherRead = async selected => {
            if (!selected.length) return;
            counts.teacherLines += selected.length;
            if (teacher === 'ppocr' && recognizer?.second && await readWithPpocr(selected)) return;
            teacher = 'tesseract';
            await readWithTesseract(selected);
        };
        for (let round = 0; round < 4; round++) {
            const needs = aligner.readingNeeds();
            if (!needs.size) break;
            const chosen = aligner.coverLines(groupLines.filter(line => !aligner.isRead(line)), needs);
            if (!chosen.length) break;
            chosen.sort((a, b) => groupLines.indexOf(a) - groupLines.indexOf(b));
            await teacherRead(chosen);
        }
        const rest = [];
        for (const line of groupLines) {
            if (aligner.isRead(line)) continue;
            if (aligner.decodable(line)) { aligner.decode(line); counts.decodedLines++; readLines++; } else rest.push(line);
        }
        progress();
        await teacherRead(rest);

        // 4. A Tesseract reading is kept only when every word is confident (>= 95), every glyph agrees with what its
        // shape group is read as elsewhere, letters and glyphs pair up one to one and no ink is left without text.
        // A second reader (PP-OCR, CPU) reads the doubtful lines: where it reads exactly what Tesseract read, the low
        // word confidence is answered (two independent engines agree); shape and count doubts still stand. A
        // doubtful line keeps the second reader's reading (measured ~4x fewer errors than Tesseract's on such
        // lines). Whatever no two engines agree on is reported unverified.
        if (teacher === 'tesseract') {
            const usedSecond = await recheckTesseractGroup({ groupLines, tesseractWords, language, recognizer, aligner, counts, unverified, timing, check });
            if (usedSecond) secondReader = usedSecond;
        }

        // 5. Evidence, typography and the plan; single-glyph re-reads where GLM is in use.
        onProgress({ stage: 'finish', done: group, total: groups.length });
        let finished = await aligner.finish();
        if (finished.rereadRequests.length && needsGlm) {
            const { texts, ms } = await recognizer.lines(finished.rereadRequests.map(({ glyph, line }) => renderGlyphCrop(glyph, line)));
            timing.glmMs += ms || 0;
            const earlier = finished.report.corrections.slice();
            finished = await aligner.finish(new Map(finished.rereadRequests.map(({ glyph }, k) => [glyph.id, texts[k]])), { realign: false });
            finished.report.corrections = [...earlier, ...finished.report.corrections];
        }
        for (const page of groupPages) for (const line of page.lines) { delete line.image; line.glyphs = []; }
        placeLayout(finished.plan.pages, pages, formulaJobs, formulaTextOf);
        if (group < groups.length - 1) emit(finished.plan.pages, language?.used);
        // A finished group keeps what the document's result is made of: its re-read requests hold glyphs, a glyph
        // its shape cluster, and so every glyph bitmap of the group stayed for the rest of the run.
        groupResults.push(groups.length === 1 ? finished : { plan: finished.plan, report: { stats: finished.report.stats } });
    }
    const result = groupResults.length === 1 ? groupResults[0]
        : { plan: { pages: groupResults.flatMap(r => r.plan.pages) }, report: { stats: sumStats(groupResults.map(r => r.report.stats)) } };
    return { result, teacher, secondReader };
}

export async function planTextLayer(bytes, { pages: wanted = null, tier = 'high', language: requestedLanguage = 'auto', recognizer = null, workDir, onProgress = () => {}, onPages = null, isCurrent = () => true } = {}) {
    const settings = TIERS[tier];
    if (!settings) throw Object.assign(new Error(`Unknown text-layer tier: ${tier}`), { status: 400 });
    const needsGlm = settings.formulas === 'latex';
    if (needsGlm && (!recognizer?.lines || !recognizer?.formulas)) throw Object.assign(new Error(`The ${tier} tier needs GLM-OCR`), { status: 503 });
    const requested = requestedLanguage || 'auto';
    if (requested !== 'auto' && !LANGUAGE_PATTERN.test(requested)) throw Object.assign(new Error(`Invalid language: ${requested}`), { status: 400 });
    const check = () => { if (!isCurrent()) throw Object.assign(new Error('The book changed while its text layer was being made.'), { status: 410 }); };
    const started = performance.now();
    const timing = { glmMs: 0, layoutMs: 0, formulaMs: 0, tesseractMs: 0 };
    const pdfjs = await loadPdfjs();
    const document = await openPdf(bytes);
    try {
        // 1. Glyphs and lines of every page; a page without drawn glyphs but with a page-sized picture is a scan.
        const numbers = wanted ? [...new Set(wanted)].sort((a, b) => a - b) : Array.from({ length: document.numPages }, (_, k) => k + 1);
        if (!numbers.length || numbers.some(n => !Number.isSafeInteger(n) || n < 1 || n > document.numPages)) {
            throw Object.assign(new Error(`Pages must lie within 1-${document.numPages}.`), { status: 400 });
        }
        const keepScans = numbers.length <= SCAN_GROUP_PAGES;
        // A scanned page is read whole by PP-OCR when the worker has it (every tier; see scanned.mjs); right-to-left
        // languages keep Tesseract's word-level reading.
        const pageReader = recognizer?.page && !isRightToLeft(requested) ? recognizer : null;
        const { pages, scannedNumbers } = await extractPlanPages({ document, pdfjs, numbers, keepScans, pageReader, check, onProgress });
        const formulaReader = settings.formulas === 'latex' ? recognizer?.formulas : (recognizer?.displayFormulas || recognizer?.formulas);
        const counts = {
            teacherLines: 0, decodedLines: 0, glmLines: 0, flaggedWords: 0, unverifiedWords: 0, secondLines: 0, agreedLines: 0,
            secondReadingsKept: 0, secondWords: 0, agreedWords: 0, arabicCommas: 0, skippedLines: 0, ppocrLines: 0, tesseractLines: 0
        };
        const pageLanguage = new Map();   // scanned page -> language code read (null: Latin script, PP-OCR's multi model)
        const unverified = new Map();     // page -> words left unverified
        const { qualityOf, emit, mostRead } = createPlanEmitter({ tier, requested, pages, pageLanguage, unverified, onPages });

        // 1b. Scanned pages: PP-OCR's detector finds the text lines (any script).
        const { scannedPlans, glyphLanguage, docLanguage, secondReader: scannedSecond } = await processScannedPages({
            document, scannedNumbers, pages, pageReader, settings, formulaReader, requested, keepScans,
            workDir, pageLanguage, unverified, timing, counts, onProgress, emit, mostRead, check
        });

        // 2. Layout: paragraphs and headings; display formulas leave the text lines (high reads display and inline
        // formulas with GLM-OCR; low and mid read display formulas with the CPU LaTeX reader, or as text lines of
        // their own when no formula reader is given); a line with an inline formula is always read (high).
        const formulaJobs = await runLayoutAndFormulas({ document, pages, recognizer, formulaReader, settings, timing, check, onProgress });

        // 3. Reading: the teacher reads the fewest lines that show every shape in context twice, tops up where
        // readings disagree; consistently read shapes decode the rest.
        const scanned = pages.some(p => p.kind === 'raster');
        let teacher = settings.reader, secondReader = scannedSecond;
        let language = await detectGlyphLanguage({ document, pages, glyphLanguage, requested, docLanguage, teacher, keepScans, timing, workDir, check });
        // Display formulas join the plan in reading order; every text line joins the layout block holding its centre,
        // a display formula read as text (low, mid) is a block of its own.
        const formulaTextOf = new Map(pages.flatMap(p => p.lines.filter(line => line.formulaText).map(line => [line.id, line.formulaText])));
        const rightToLeft = Boolean(language?.used && isRightToLeft(language.used));
        if (rightToLeft) teacher = 'tesseract';
        let result;
        if (rightToLeft) {
            result = await readRightToLeft({ document, pages, language: language.used, recognizer, workDir, counts, unverified, timing, check, onProgress });
            secondReader = result.secondReader;
            placeLayout(result.plan.pages, pages, formulaJobs, formulaTextOf);
        } else {
            const aligned = await alignGlyphPages({
                document, pages, scanned, language, teacher, needsGlm, recognizer,
                formulaJobs, formulaTextOf, workDir, counts, unverified, timing, check, onProgress, emit
            });
            ({ result, teacher } = aligned);
            if (aligned.secondReader) secondReader = aligned.secondReader;
        }
        for (const { unverified: doubtful, formulas, ...pagePlan } of scannedPlans) {
            result.plan.pages.push(pagePlan);
            counts.pageLines = (counts.pageLines || 0) + pagePlan.lines.filter(line => !line.formula).length;
            counts.scannedFormulas = (counts.scannedFormulas || 0) + formulas;
        }
        result.plan.pages.sort((a, b) => a.page - b.page);
        markDocumentPagination(result.plan.pages);
        if (!language && scannedPlans.length) language = { requested, used: mostRead() };
        check();
        const pageQuality = result.plan.pages.map(p => qualityOf(p, language?.used));
        counts.unverifiedWords = pageQuality.reduce((sum, p) => sum + p.unverifiedWords, 0);
        const report = {
            pipelineVersion: PIPELINE_VERSION, tier, language, secondReader, reader: teacher, pageReader: scannedPlans.length ? 'PP-OCRv6' : null,
            pages: pages.length + scannedPlans.length, kinds: [...new Set([...pages.map(p => p.kind), ...scannedPlans.map(p => p.kind)])],
            ...counts, displayFormulas: formulaJobs.filter(j => j.display && j.latex).length, inlineFormulas: formulaJobs.filter(j => !j.display && j.latex).length,
            pageQuality, stats: result.report.stats,
            timing: { ...timing, totalMs: Math.round(performance.now() - started) }
        };
        return { plan: { pages: result.plan.pages.map(writerPage) }, report };
    } finally {
        await document.loadingTask?.destroy?.();
    }
}
