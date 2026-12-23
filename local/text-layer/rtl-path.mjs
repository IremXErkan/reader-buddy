// Right-to-left (Arabic, Hebrew, Persian, Urdu, Syriac, Thaana, N'Ko) page reading path:
// Tesseract page layout analysis + skipped-ink recovery + optional PP-OCR / ONNX word verification
// + visual-order placement in PDF text space.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { canvasModule, centerIn, cropPng, foldFullwidth, median } from './common.mjs';
import { renderPage, releaseRender } from './formulas.mjs';
import { ownTextBoxes, onOwnText, textAdvance, normalizeLineSizes } from './scanned.mjs';
import { tesseractLines, tesseractPages } from './tesseract.mjs';

const RTL_DPI = 300;

const foldReading = text => foldFullwidth((text || '').normalize('NFC'))
    .replace(/[“”„]/g, '"').replace(/[‘’‚]/g, "'").replace(/\s+/g, '');
const sameReading = (a, b) => { const folded = foldReading(a); return folded.length > 0 && folded === foldReading(b); };

// Letters of right-to-left scripts: a word without one (digits and the Arabic comma: "1،") is written left to right.
const RTL_LETTERS = /(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;

function visualOrder(word) {
    return (word.match(/[0-9\u0660-\u0669\u06F0-\u06F9]+|[^]/gu) || []).reverse().join('');
}

const COMMA_STAND_INS = /[ء»؛,:]$/u;

function withArabicComma(tesseract, second, markIsComma) {
    if (second.length < 2 || !second.endsWith('،')) return null;
    const letters = second.slice(0, -1), rest = tesseract.slice(0, -1);
    if (sameReading(letters, tesseract)) return tesseract + '،';
    if (!sameReading(letters, rest)) return null;
    return COMMA_STAND_INS.test(tesseract) || (tesseract.endsWith('.') && markIsComma()) ? rest + '،' : null;
}

function lastMarkIsComma(record, box, scale) {
    const region = { x0: box.left / scale, x1: (box.left + box.width) / scale, y0: box.top / scale, y1: (box.top + box.height) / scale };
    const inside = record.lines.flatMap(line => line.glyphs.map(glyph => glyph.bbox)).filter(b => centerIn(b, region, 0));
    const mark = inside.reduce((left, b) => !left || b.x1 < left.x1 ? b : left, null);
    return Boolean(mark) && mark.y1 - mark.y0 >= 1.4 * (mark.x1 - mark.x0);
}

async function readSkippedInk({ record, lines, image, scale, language, workDir }) {
    const heights = lines.map(words => Math.max(...words.map(w => w.box.top + w.box.height)) - Math.min(...words.map(w => w.box.top)));
    const lineHeight = median(heights) / scale || median(record.lines.map(line => line.bbox.y1 - line.bbox.y0));
    if (!lineHeight) return [];
    const pad = 0.25 * lineHeight;
    const words = lines.flat().map(w => ({ x0: w.box.left / scale - pad, y0: w.box.top / scale - pad, x1: (w.box.left + w.box.width) / scale + pad, y1: (w.box.top + w.box.height) / scale + pad }));
    const loose = record.lines.flatMap(line => line.glyphs.map(glyph => glyph.bbox))
        .filter(b => !words.some(w => centerIn(b, w, 0)))
        .sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
    const rows = [];
    for (const b of loose) {
        const row = rows[rows.length - 1];
        if (row && (b.y0 + b.y1) / 2 - row.y <= 0.35 * lineHeight) { row.boxes.push(b); row.y = (b.y0 + b.y1) / 2; }
        else rows.push({ y: (b.y0 + b.y1) / 2, boxes: [b] });
    }
    const pieces = rows.flatMap(row => row.boxes.sort((a, b) => a.x0 - b.x0).reduce((list, b) => {
        const last = list[list.length - 1];
        if (last && b.x0 - last.x1 <= 1.5 * lineHeight) { last.x1 = Math.max(last.x1, b.x1); last.y0 = Math.min(last.y0, b.y0); last.y1 = Math.max(last.y1, b.y1); last.count++; }
        else list.push({ ...b, count: 1 });
        return list;
    }, [])).filter(p => p.count >= 3 && p.x1 - p.x0 >= 1.5 * lineHeight && p.y1 - p.y0 <= 2 * lineHeight);
    if (!pieces.length) return [];
    const margin = 0.2 * lineHeight;
    const frames = pieces.map(p => ({ left: Math.max(0, Math.floor((p.x0 - margin) * scale)), top: Math.max(0, Math.floor((p.y0 - margin) * scale)) }));
    const crops = await Promise.all(pieces.map(p => cropPng(image, (p.x0 - margin) * scale, (p.y0 - margin) * scale, (p.x1 + margin) * scale, (p.y1 + margin) * scale)));
    const { results } = await tesseractLines(crops, path.join(workDir, `rtl-skipped-${randomUUID()}`), language, { psm: 13 });
    return results.map((result, i) => result.words.filter(w => w.box.width > 0 && w.box.height > 0).map(w => {
        const top = Math.max(w.box.top + frames[i].top, Math.floor(pieces[i].y0 * scale));
        const bottom = Math.min(w.box.top + w.box.height + frames[i].top, Math.ceil(pieces[i].y1 * scale));
        return { ...w, line: `skipped-${i}`, box: { ...w.box, left: w.box.left + frames[i].left, top, height: Math.max(1, bottom - top) } };
    })).filter(found => found.length);
}

export async function readRightToLeft({ document, pages, language, recognizer, workDir, counts, unverified, timing, check, onProgress }) {
    const scale = RTL_DPI / 72;
    const images = [], own = [];
    for (const record of pages) {
        check();
        const page = await document.getPage(record.page);
        const rendered = await renderPage(page, scale);
        images.push(rendered.png);
        releaseRender(rendered);
        own.push(await ownTextBoxes(page, scale));
        page.cleanup();
    }
    onProgress({ stage: 'read', done: 0, total: pages.length });
    const { pages: read, ms } = await tesseractPages(images, path.join(workDir, `rtl-${randomUUID()}`), language);
    timing.tesseractMs += ms;
    onProgress({ stage: 'read', done: pages.length, total: pages.length });
    const pageLines = read.map((words, k) => {
        const rows = new Map();
        for (const word of words) {
            if (!(word.box.width > 0 && word.box.height > 0) ||
                onOwnText([word.box.left, word.box.top, word.box.left + word.box.width, word.box.top + word.box.height], own[k])) continue;
            (rows.get(word.line) || rows.set(word.line, []).get(word.line)).push(word);
        }
        return [...rows.values()];
    });

    let secondReader = null, secondAvailable = Boolean(recognizer?.second);
    timing.secondMs = 0;
    for (const [k, lines] of pageLines.entries()) {
        check();
        const image = await canvasModule.loadImage(images[k]);
        const started = performance.now();
        const skipped = await readSkippedInk({ record: pages[k], lines, image, scale, language, workDir });
        timing.tesseractMs += Math.round(performance.now() - started);
        counts.skippedLines += skipped.length;
        lines.push(...skipped);
        if (!secondAvailable || !lines.length) continue;
        const crops = [], targets = [];
        for (const words of lines) {
            const top = Math.min(...words.map(w => w.box.top)), bottom = Math.max(...words.map(w => w.box.top + w.box.height));
            const margin = 0.15 * (bottom - top);
            for (const word of words) {
                crops.push(cropPng(image, word.box.left - margin, top - margin, word.box.left + word.box.width + margin, bottom + margin));
                targets.push(word);
            }
        }
        const { texts, ms: secondMs } = await recognizer.second({ images: await Promise.all(crops), language });
        timing.secondMs += secondMs || 0;
        if (!texts) { secondAvailable = false; continue; }
        secondReader = 'PP-OCR';
        counts.secondWords += targets.length;
        targets.forEach((word, i) => {
            const second = texts[i] || '';
            const comma = language === 'ara' ? withArabicComma(word.text, second, () => lastMarkIsComma(pages[k], word.box, scale)) : null;
            if (sameReading(second, word.text)) { word.agreed = true; counts.agreedWords++; }
            else if (comma) { word.text = comma; word.agreed = true; counts.arabicCommas++; }
        });
    }

    const plans = pages.map(({ page, width, height, viewportTransform, kind }, k) => {
        const lines = pageLines[k].map(words => {
            const placed = words.map(word => {
                const rtl = RTL_LETTERS.test(word.text);
                return { text: rtl ? visualOrder(word.text) : word.text, logical: word.text, verified: word.agreed || word.conf >= 95, rtl,
                    x0: word.box.left / scale, x1: (word.box.left + word.box.width) / scale, y0: word.box.top / scale, y1: (word.box.top + word.box.height) / scale };
            });
            if (!placed.length) return null;
            const leftward = placed.filter(word => word.rtl).length >= placed.length / 2;
            const gap = 0.15 * (Math.max(...placed.map(word => word.y1)) - Math.min(...placed.map(word => word.y0)));
            placed.forEach((word, i) => {
                const before = placed[i - 1], after = placed[i + 1];
                const [lower, upper] = leftward ? [after?.x1, before?.x0] : [before?.x1, after?.x0];
                if (upper !== undefined && word.x1 > upper - gap && upper - gap > word.x0) word.x1 = upper - gap;
                if (lower !== undefined && word.x0 < lower && lower < word.x1) word.x0 = lower;
            });
            const bbox = { x0: Math.min(...placed.map(w => w.x0)), y0: Math.min(...placed.map(w => w.y0)), x1: Math.max(...placed.map(w => w.x1)), y1: Math.max(...placed.map(w => w.y1)) };
            const tall = bbox.y1 - bbox.y0, size = +(0.9 * tall).toFixed(2), baseline = +(bbox.y0 + 0.78 * tall).toFixed(2);
            const items = [];
            placed.forEach((word, i) => {
                if (i) {
                    const before = placed[i - 1];
                    const [x0, x1] = leftward ? [word.x1, before.x0] : [before.x1, word.x0];
                    if (x1 > x0) items.push({ kind: 'space', text: ' ', x0: +x0.toFixed(2), x1: +x1.toFixed(2), face: 'sans-regular', size });
                }
                items.push({ kind: 'text', text: word.text, x0: +word.x0.toFixed(2), x1: +word.x1.toFixed(2), face: 'sans-regular', size, ...(word.rtl ? { rtl: true } : {}) });
            });
            counts.teacherLines++;
            unverified.set(page, (unverified.get(page) || 0) + placed.filter(word => !word.verified).length);
            return { id: `p${page}-r${String(counts.teacherLines).padStart(3, '0')}`, bbox, baseline, items, text: placed.map(word => word.logical).join(' '), dir: 'rtl' };
        }).filter(Boolean).sort((a, b) => a.bbox.y0 - b.bbox.y0);
        normalizeLineSizes(lines, {
            sizeOf: line => line.items.find(item => item.kind === 'text').size,
            widthOf: line => (line.bbox.x1 - line.bbox.x0) / textAdvance(line.text),
            applySize: (line, target) => { for (const item of line.items) item.size = target; }
        });
        return { page, width, height, viewportTransform, kind, lines };
    });
    return { plan: { pages: plans }, report: { stats: {}, corrections: [] }, rereadRequests: [], secondReader };
}
