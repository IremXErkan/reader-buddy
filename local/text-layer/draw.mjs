// Drawing glyphs made of vector parts (PDF outlines) or bitmap parts (scanned ink), at any scale.
import { canvasModule } from './common.mjs';

// Target line height in OCR crops (local/pdf-windows.js uses 48); the vision encoder's cost grows with pixels.
const LINE_ROW_PX = 48;
const CROP_BORDER = 12;

// A canvas holds ~38 KB of native memory that is freed only after the event loop turns, and the aligner draws
// every glyph of a document in synchronous loops: a canvas per glyph and per scanned-ink part took a 392-page
// scanned book past 23 GB ("Read pixels from canvas failed"). Drawings that are read back at once share one
// canvas; a part is drawn from a reused canvas of its own size (drawn from a sub-rectangle of a larger canvas,
// its scaled pixels differ).
const PART_CANVASES = 4096;   // a 392-page scanned book has ~2.3k part sizes
const partCanvases = new Map();   // "WxH" -> canvas, least recently used first
// The shared canvas also keeps native memory for each drawImage of a source canvas changed since its last draw (a
// refilled part canvas): ~2-3 KB a draw that clearRect, the event loop and gc never return (GENKI: 0.3-0.9 GB per
// 16-page alignment group, 9 GB by group 19 of 25). context.reset() returns it.
const SCRATCH_RESET = 2000;
let scratch = null, scratchUses = 0;

function bitmapCanvas(part) {
    const key = `${part.w}x${part.h}`;
    let canvas = partCanvases.get(key);
    if (canvas) partCanvases.delete(key);
    else {
        canvas = canvasModule.createCanvas(part.w, part.h);
        if (partCanvases.size >= PART_CANVASES) partCanvases.delete(partCanvases.keys().next().value);
    }
    partCanvases.set(key, canvas);
    // Ink runs as opaque black rectangles: the same pixels putImageData gave, without its ~16 KB per call that
    // stays allocated even after the event loop turns.
    const context = canvas.getContext('2d');
    context.clearRect(0, 0, part.w, part.h);
    context.fillStyle = '#000';
    for (let y = 0; y < part.h; y++) {
        for (let x = 0; x < part.w;) {
            if (!part.bits[y * part.w + x]) { x++; continue; }
            let end = x + 1;
            while (end < part.w && part.bits[y * part.w + end]) end++;
            context.fillRect(x, y, end - x, 1);
            x = end;
        }
    }
    return canvas;
}

/** A shared canvas context, cleared over (0, 0, w, h) with an identity transform, for a drawing that is read back
 * with getImageData before the next call: the pixels equal a fresh w x h canvas's. */
export function scratchContext(w, h) {
    if (!scratch || scratch.width < w || scratch.height < h) {
        scratch = canvasModule.createCanvas(Math.max(w, scratch?.width ?? 0, 512), Math.max(h, scratch?.height ?? 0, 512));
        scratchUses = 0;
    }
    const context = scratch.getContext('2d');
    if (++scratchUses >= SCRATCH_RESET) { scratchUses = 0; context.reset(); }
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, w, h);
    return context;
}

/** Fill a glyph's genuine source shape in the current fill style; (dx, dy) is the page point at the canvas origin. */
export function drawGlyph(context, glyph, scale, dx, dy) {
    for (const part of glyph.parts) {
        if (part.kind === 'vector') {
            context.beginPath();
            for (const subpath of part.subpaths) {
                for (const [code, ...c] of subpath) {
                    const p = c.map((v, i) => i % 2 ? (v - dy) * scale : (v - dx) * scale);
                    if (code === 0) context.moveTo(p[0], p[1]);
                    else if (code === 1) context.lineTo(p[0], p[1]);
                    else if (code === 2) context.bezierCurveTo(p[0], p[1], p[2], p[3], p[4], p[5]);
                    else if (code === 3) context.quadraticCurveTo(p[0], p[1], p[2], p[3]);
                    else if (code === 4) context.closePath();
                }
            }
            context.fill(part.evenOdd ? 'evenodd' : 'nonzero');
        } else {
            context.drawImage(bitmapCanvas(part), (part.x0 - dx) * scale, (part.y0 - dy) * scale,
                part.w * scale / part.scale, part.h * scale / part.scale);
        }
    }
}

/** Pixels of the region (sx0, sy0, mw x mh, scan pixels) within `radius` of these glyphs' own ink. */
function inkMask(glyphs, sx0, sy0, mw, mh, radius) {
    const ink = new Uint8Array(mw * mh);
    for (const glyph of glyphs) for (const part of glyph.parts) {
        if (part.kind !== 'bitmap') continue;
        const px0 = Math.round(part.x0 * part.scale) - sx0, py0 = Math.round(part.y0 * part.scale) - sy0;
        for (let y = 0; y < part.h; y++) {
            const my = py0 + y;
            if (my < 0 || my >= mh) continue;
            for (let x = 0; x < part.w; x++) {
                const mx = px0 + x;
                if (part.bits[y * part.w + x] && mx >= 0 && mx < mw) ink[my * mw + mx] = 1;
            }
        }
    }
    // Square dilation, separable: rows, then columns (running counts over a 2r+1 window).
    const rows = new Uint8Array(mw * mh), out = new Uint8Array(mw * mh);
    for (let y = 0; y < mh; y++) {
        let count = 0;
        for (let x = 0; x < mw + radius; x++) {
            if (x < mw) count += ink[y * mw + x];
            if (x - 2 * radius - 1 >= 0) count -= ink[y * mw + x - 2 * radius - 1];
            const at = x - radius;
            if (at >= 0 && at < mw) rows[y * mw + at] = count > 0 ? 1 : 0;
        }
    }
    for (let x = 0; x < mw; x++) {
        let count = 0;
        for (let y = 0; y < mh + radius; y++) {
            if (y < mh) count += rows[y * mw + x];
            if (y - 2 * radius - 1 >= 0) count -= rows[(y - 2 * radius - 1) * mw + x];
            const at = y - radius;
            if (at >= 0 && at < mh) out[at * mw + x] = count > 0 ? 1 : 0;
        }
    }
    return out;
}

// GLM-OCR resizes images to multiples of 28 px. A tight 56 px crop (48 px line + 4 px margins) halves the
// patches but was measurably less accurate on the test pages ("ln" read "1n", bullets lost): margins stay.

const rowScale = (line, rowPx) => Math.min(12, Math.max(0.5, rowPx / Math.max(1, line.bbox.y1 - line.bbox.y0)));

/** Draw `box` (page points) of a line at `scale` with the context's origin at the box corner: the glyphs'
 * vector outlines, or on a scanned page the gray scan itself with only these glyphs' ink (and its anti-aliased
 * rim) kept, so neighbouring lines, frames and diagram pieces inside the margin are whitened. */
function drawRegion(context, line, glyphs, box, scale) {
    if (!line.image) {
        for (const glyph of glyphs) drawGlyph(context, glyph, scale, box.x0, box.y0);
        return;
    }
    const { w: iw, h: ih, scale: s, gray } = line.image;
    const sx0 = Math.max(0, Math.floor(box.x0 * s)), sy0 = Math.max(0, Math.floor(box.y0 * s));
    const sx1 = Math.min(iw, Math.ceil(box.x1 * s)), sy1 = Math.min(ih, Math.ceil(box.y1 * s));
    const mw = Math.max(1, sx1 - sx0), mh = Math.max(1, sy1 - sy0);
    const keep = inkMask(glyphs, sx0, sy0, mw, mh, Math.max(1, Math.round(0.5 * s)));
    const region = canvasModule.createCanvas(mw, mh);
    try {
        const rctx = region.getContext('2d');
        const pixels = rctx.createImageData(mw, mh);
        for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
            const v = keep[y * mw + x] ? gray[(sy0 + y) * iw + sx0 + x] : 255, q = (y * mw + x) * 4;
            pixels.data[q] = pixels.data[q + 1] = pixels.data[q + 2] = v; pixels.data[q + 3] = 255;
        }
        rctx.putImageData(pixels, 0, 0);
        context.drawImage(region, (sx0 / s - box.x0) * scale, (sy0 / s - box.y0) * scale, mw / s * scale, mh / s * scale);
    } finally {
        region.width = 0;
        region.height = 0;
    }
}
/** A line (or some of its glyphs) with the usual margins: 0.3 line height around the ink, full line height. */
const marginBox = (line, glyphs, pad) => {
    const xs = glyphs === line.glyphs ? line.bbox : glyphs.reduce((u, g) => ({ x0: Math.min(u.x0, g.bbox.x0), x1: Math.max(u.x1, g.bbox.x1) }), { x0: Infinity, x1: -Infinity });
    return { x0: xs.x0 - pad, y0: line.bbox.y0 - pad, x1: xs.x1 + pad, y1: line.bbox.y1 + pad };
};

/** Where renderLineCrop draws a line: crop pixel (px, py) is page point (box.x0 + (px - borderX) / scale, ...). */
function lineCropGeometry(line, glyphs = line.glyphs, rowPx = LINE_ROW_PX) {
    return { scale: rowScale(line, rowPx), box: marginBox(line, glyphs, 0.3 * line.height), borderX: CROP_BORDER, borderY: CROP_BORDER };
}

/** OCR input for one line (or a few of its glyphs): only those genuine source glyphs, black on white,
 * ~48 px tall (`rowPx`). PNG encoding runs on libuv worker threads (async), off the main thread. */
export async function renderLineCrop(line, glyphs = line.glyphs, rowPx = LINE_ROW_PX) {
    const { scale, box, borderX, borderY } = lineCropGeometry(line, glyphs, rowPx);
    const w = Math.ceil((box.x1 - box.x0) * scale) + 2 * borderX;
    const h = Math.ceil((box.y1 - box.y0) * scale) + 2 * borderY;
    const canvas = canvasModule.createCanvas(w, h);
    try {
        const context = canvas.getContext('2d');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, w, h);
        context.fillStyle = '#000';
        context.translate(borderX, borderY);
        drawRegion(context, line, glyphs, box, scale);
        return await canvas.encode('png');
    } finally {
        canvas.width = 0;
        canvas.height = 0;
    }
}

/** Crop around one glyph (with its line's height for context), for a single-glyph re-read. */
export function renderGlyphCrop(glyph, line) {
    const pad = 0.35 * line.height, scale = Math.min(14, Math.max(4, LINE_ROW_PX / Math.max(1, line.bbox.y1 - line.bbox.y0)));
    const box = { x0: glyph.bbox.x0 - pad, y0: Math.min(glyph.bbox.y0, line.bbox.y0) - pad, x1: glyph.bbox.x1 + pad, y1: Math.max(glyph.bbox.y1, line.bbox.y1) + pad };
    const canvas = canvasModule.createCanvas(Math.ceil((box.x1 - box.x0) * scale) + 2 * CROP_BORDER, Math.ceil((box.y1 - box.y0) * scale) + 2 * CROP_BORDER);
    try {
        const context = canvas.getContext('2d');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = '#000';
        context.translate(CROP_BORDER, CROP_BORDER);
        drawGlyph(context, glyph, scale, box.x0, box.y0);
        return canvas.toBuffer('image/png');
    } finally {
        canvas.width = 0;
        canvas.height = 0;
    }
}
