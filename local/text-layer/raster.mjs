// Glyphs from pixels: scanned/image pages are rendered, binarized and split into connected components;
// the same line, alignment, typography and writer code then works on them (bitmap glyph parts).
import { canvasModule, median } from './common.mjs';
import { buildLines, height, width } from './lines.mjs';

/** Otsu's threshold on a 256-bin luminance histogram. */
export function otsu(histogram, total) {
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * histogram[i];
    let sumB = 0, wB = 0, best = 0, threshold = 128;
    for (let t = 0; t < 256; t++) {
        wB += histogram[t];
        if (!wB) continue;
        const wF = total - wB;
        if (!wF) break;
        sumB += t * histogram[t];
        const mB = sumB / wB, mF = (sum - sumB) / wF;
        const between = wB * wF * (mB - mF) * (mB - mF);
        if (between > best) { best = between; threshold = t; }
    }
    return threshold;
}

/** 8-connected components from row runs of ink; each with bbox (px) and its runs. */
function components(ink, w, h) {
    const runs = [];              // [y, x0, x1]
    const parent = [];
    const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    let previous = [];
    for (let y = 0; y < h; y++) {
        const current = [];
        const row = y * w;
        for (let x = 0; x < w;) {
            if (!ink[row + x]) { x++; continue; }
            const x0 = x;
            while (x < w && ink[row + x]) x++;
            const id = runs.length;
            runs.push([y, x0, x - 1]);
            parent.push(id);
            current.push(id);
        }
        // Join with overlapping runs of the row above (diagonal neighbours count: 8-connectivity).
        let p = 0;
        for (const id of current) {
            const [, a0, a1] = runs[id];
            while (p < previous.length && runs[previous[p]][2] < a0 - 1) p++;
            for (let q = p; q < previous.length && runs[previous[q]][1] <= a1 + 1; q++) {
                const ra = find(id), rb = find(previous[q]);
                if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
            }
        }
        previous = current;
    }
    const byRoot = new Map();
    runs.forEach((run, id) => {
        const root = find(id);
        let c = byRoot.get(root);
        if (!c) { c = { x0: run[1], x1: run[2], y0: run[0], y1: run[0], ink: 0, runs: [] }; byRoot.set(root, c); }
        if (run[1] < c.x0) c.x0 = run[1];
        if (run[2] > c.x1) c.x1 = run[2];
        c.y1 = run[0];
        c.ink += run[2] - run[1] + 1;
        c.runs.push(run);
    });
    return [...byRoot.values()];
}

/** The page's pixels at `dpi` as luminance (one byte per pixel) and its histogram. */
export async function renderScan(page, dpi = 300) {
    const scale = dpi / 72;
    const viewport = page.getViewport({ scale });
    const w = Math.ceil(viewport.width), h = Math.ceil(viewport.height);
    const canvas = canvasModule.createCanvas(w, h);
    try {
        const context = canvas.getContext('2d');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, w, h);
        await page.render({ canvasContext: context, viewport }).promise;
        const data = context.getImageData(0, 0, w, h).data;
        const gray = new Uint8Array(w * h);
        const histogram = new Float64Array(256);
        for (let p = 0, q = 0; p < gray.length; p++, q += 4) {
            const value = (data[q] * 299 + data[q + 1] * 587 + data[q + 2] * 114) / 1000 | 0;
            gray[p] = value;
            histogram[value]++;
        }
        return { w, h, scale, gray, histogram };
    } finally {
        canvas.width = 0;
        canvas.height = 0;
    }
}

/** Page record for the aligner from the page's pixels (rendered at `dpi`). */
export async function extractRasterPage(page, { dpi = 300 } = {}) {
    const unit = page.getViewport({ scale: 1 });
    const { w, h, scale, gray, histogram } = await renderScan(page, dpi);
    // Global Otsu threshold, kept between gray text (~130, e.g. listing wrap arrows) and light shading
    // (#ccc = 204): Otsu alone split mid-gray glyphs into dots on the test scans.
    const threshold = Math.min(185, Math.max(165, otsu(histogram, gray.length)));
    const ink = new Uint8Array(w * h);
    for (let p = 0; p < gray.length; p++) ink[p] = gray[p] <= threshold ? 1 : 0;
    const found = components(ink, w, h).filter(c => c.ink >= 3);
    const pt = v => v / scale;
    let comps = found.map(c => {
        const cw = c.x1 - c.x0 + 1, ch = c.y1 - c.y0 + 1;
        const bits = new Uint8Array(cw * ch);
        for (const [y, x0, x1] of c.runs) bits.fill(1, (y - c.y0) * cw + (x0 - c.x0), (y - c.y0) * cw + (x1 - c.x0) + 1);
        return { bbox: { x0: pt(c.x0), y0: pt(c.y0), x1: pt(c.x1 + 1), y1: pt(c.y1 + 1) }, color: '#000000', ink: c.ink,
            parts: [{ kind: 'bitmap', x0: pt(c.x0), y0: pt(c.y0), scale, w: cw, h: ch, bits }] };
    });
    // Specks and drawing: tiny noise, large blobs (figures, photos), and long thin rules or frame edges.
    // A hollow box (code frame) is one big component: its left and right edges separate what is
    // inside (code) from what is outside (listing line numbers), like a vector frame's rule pieces.
    const glyphHeight = median(comps.filter(c => height(c) > 2).map(height)) || 6;
    const graphics = [], frames = [];
    comps = comps.filter(comp => {
        if (height(comp) < 0.12 * glyphHeight && width(comp) < 0.12 * glyphHeight) return false;
        const big = height(comp) > Math.max(30, 6 * glyphHeight) || width(comp) > Math.max(80, 12 * glyphHeight);
        const rule = (width(comp) < 0.25 * glyphHeight && height(comp) > 2 * glyphHeight) || (height(comp) < 0.25 * glyphHeight && width(comp) > 6 * glyphHeight);
        // An arrow (shaft + head) or a long stroke is long, low and mostly empty: drawing, not a glyph.
        const part = comp.parts[0];
        const areaPx = Math.max(1, part.w * part.h);
        const sparse = comp.ink / areaPx;
        const arrow = width(comp) > 3.5 * glyphHeight && height(comp) < 1.5 * glyphHeight && sparse < 0.3;
        if (big || rule || arrow) {
            graphics.push({ bbox: comp.bbox, color: '#000000', kind: big ? 'fill' : arrow ? 'arrow' : 'rule' });
            if (big && comp.ink < 0.2 * areaPx) frames.push(comp.bbox);
            return false;
        }
        return true;
    });
    const separators = {
        rules: [
            ...graphics.filter(g => g.kind === 'rule' && g.bbox.x1 - g.bbox.x0 <= 2 && g.bbox.y1 - g.bbox.y0 >= 3).map(g => g.bbox),
            ...frames.flatMap(f => [{ x0: f.x0, x1: f.x0 + 0.5, y0: f.y0, y1: f.y1 }, { x0: f.x1 - 0.5, x1: f.x1, y0: f.y0, y1: f.y1 }])
        ],
        boxes: []
    };
    const lines = comps.length ? buildLines(comps, separators, page.pageNumber) : [];
    // OCR crops come from the genuine gray pixels (not the binarized blobs): sharper for the recognizer. The
    // pipeline may let `gray` go (null) and draw it again with renderScan when the page's lines are read.
    const image = { w, h, scale, gray };
    for (const line of lines) line.image = image;
    return { page: page.pageNumber, kind: 'raster', dpi, threshold, width: unit.width, height: unit.height, viewportTransform: unit.transform,
        images: [], graphics, lines };
}
