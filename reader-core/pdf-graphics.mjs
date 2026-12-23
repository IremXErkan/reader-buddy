import { nativeBlocks, nativePdfLinks, readerStructure, readerPictures, isReaderTextLayer, blockGeometry, placedPage, itemGeometry,
    bboxUnion, bboxArea, bboxOverlapArea, bboxOverlaps, bboxNear, bboxCentre, pointInBbox, yOverlapShare,
    clampBbox, transformRect, median, groupVisualRows, CAPTION_LINE } from './pdf-layout-core.mjs';
import { nativeTextContent } from './pdf-fonts.mjs';
import { detectNativePaginationItems } from './pdf-pagination.mjs';

function graphicsOperations(OPS) {
    return new Set([
        OPS.paintImageXObject, OPS.paintImageXObjectRepeat,
        OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup,
        OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup,
        OPS.paintImageMaskXObjectRepeat, OPS.paintSolidColorImageMask,
        OPS.constructPath, OPS.rawFillPath, OPS.shadingFill
    ].filter(Number.isInteger));
}

const centerIn = (inner, outer) => pointInBbox(bboxCentre(inner), outer, false);
const lumaAt = (pixels, o = 0) => 0.299 * pixels[o] + 0.587 * pixels[o + 1] + 0.114 * pixels[o + 2];

function dominantLuma(data, width, { x0 = 0, y0 = 0, x1 = 0, y1 = 0, step = 1, stride = 0 } = {}) {
    const histogram = new Array(32).fill(0);
    if (stride > 0) {
        for (let o = 0; o < data.length; o += stride) histogram[Math.min(31, lumaAt(data, o) >> 3)]++;
    } else {
        for (let y = y0; y < y1; y += step) {
            for (let x = x0; x < x1; x += step) histogram[Math.min(31, lumaAt(data, (y * width + x) * 4) >> 3)]++;
        }
    }
    return (histogram.indexOf(Math.max(...histogram)) << 3) + 4;
}

const textOperations = OPS => new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText].filter(Number.isInteger));

function imageOperations(OPS) {
    return new Set([
        OPS.paintImageXObject, OPS.paintImageXObjectRepeat,
        OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup,
        OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup,
        OPS.paintImageMaskXObjectRepeat, OPS.paintSolidColorImageMask
    ].filter(Number.isInteger));
}

function multiplyTransform(a, b) {
    return [
        a[0] * b[0] + a[2] * b[1],
        a[1] * b[0] + a[3] * b[1],
        a[0] * b[2] + a[2] * b[3],
        a[1] * b[2] + a[3] * b[3],
        a[0] * b[4] + a[2] * b[5] + a[4],
        a[1] * b[4] + a[3] * b[5] + a[5]
    ];
}

/** The page's drawing operations as boxes (page pixels), without what is no illustration: glyph ink under text,
 * white fills, page backgrounds, and containers (a background or frame drawn around paragraphs: its text stays text,
 * and what is drawn inside it is judged on its own). */
function graphicPieces(page, operators, OPS, viewport, width, height, hasText, textBoxes, rows, formulaBoxes) {
    const scale = viewport.scale;
    const graphics = graphicsOperations(OPS);
    const slackX = scale + Math.ceil(width / 256) * 2, slackY = scale + Math.ceil(height / 256) * 2;
    const images = imageOperations(OPS);
    const bounds = page.recordedBBoxes;
    if (!bounds) throw new Error('PDF renderer did not record source graphics bounds.');
    const pieces = [];
    let fillColor = '#000000';
    let strokeColor = '#000000';
    let lineWidth = 1;
    let ctm = [1, 0, 0, 1, 0, 0];
    const states = [];
    for (let index = 0; index < operators.fnArray.length; index++) {
        const operation = operators.fnArray[index];
        if ([OPS.save, OPS.paintFormXObjectBegin, OPS.beginGroup].includes(operation)) {
            states.push({ fillColor, strokeColor, lineWidth, ctm });
            if (operation === OPS.paintFormXObjectBegin && Array.isArray(operators.argsArray[index]?.[0]) && operators.argsArray[index][0].length === 6) {
                ctm = multiplyTransform(ctm, operators.argsArray[index][0]);
            }
        } else if ([OPS.restore, OPS.paintFormXObjectEnd, OPS.endGroup].includes(operation)) {
            const prev = states.pop();
            if (prev) ({ fillColor, strokeColor, lineWidth, ctm } = prev);
        } else if (operation === OPS.transform && Array.isArray(operators.argsArray[index]) && operators.argsArray[index].length === 6) {
            ctm = multiplyTransform(ctm, operators.argsArray[index]);
        } else if (operation === OPS.setLineWidth && Number.isFinite(operators.argsArray[index]?.[0])) {
            lineWidth = Math.max(0.25, operators.argsArray[index][0]);
        } else if (operation === OPS.setFillRGBColor) fillColor = operators.argsArray[index][0];
        else if (operation === OPS.setFillColorN || operation === OPS.setFillTransparent) fillColor = null;
        else if (operation === OPS.setStrokeRGBColor) strokeColor = operators.argsArray[index][0];
        else if (operation === OPS.setStrokeColorN || operation === OPS.setStrokeTransparent) strokeColor = null;
        if (!graphics.has(operation) || bounds.isEmpty(index)) continue;
        const pathOp = operation === OPS.constructPath ? operators.argsArray[index][0] : null;
        if (operation === OPS.constructPath && pathOp === OPS.endPath) continue;
        if (operation === OPS.constructPath && fillColor === '#ffffff' &&
            [OPS.fill, OPS.eoFill].includes(pathOp)) continue;
        if (operation === OPS.constructPath && strokeColor === '#ffffff' &&
            [OPS.stroke, OPS.closeStroke].includes(pathOp)) continue;
        let box = {
            x0: Math.max(0, Math.floor(bounds.minX(index) * width)),
            y0: Math.max(0, Math.floor(bounds.minY(index) * height)),
            x1: Math.min(width, Math.ceil(bounds.maxX(index) * width)),
            y1: Math.min(height, Math.ceil(bounds.maxY(index) * height)),
            hasImage: images.has(operation)
        };
        // PDF.js recordedBBoxes falls back to the full page [0, 0, width, height] for zero-height/zero-width
        // stroked rules (e.g. footnote dividers). Recover the true bounds from the path bbox and CTM.
        if (operation === OPS.constructPath && box.x1 - box.x0 >= width * 0.95 && box.y1 - box.y0 >= height * 0.95) {
            const pathBounds = operators.argsArray[index]?.[2];
            if (pathBounds && pathBounds.length >= 4 && Number.isFinite(pathBounds[0]) && Number.isFinite(pathBounds[1]) &&
                Number.isFinite(pathBounds[2]) && Number.isFinite(pathBounds[3])) {
                const exact = transformRect([pathBounds[0], pathBounds[1], pathBounds[2], pathBounds[3]], multiplyTransform(viewport.transform, ctm));
                const half = Math.max(1, Math.ceil(lineWidth * scale / 2));
                const ex0 = Math.max(0, Math.floor(exact.x0 - (exact.x1 - exact.x0 < 1 ? half : 0)));
                const ey0 = Math.max(0, Math.floor(exact.y0 - (exact.y1 - exact.y0 < 1 ? half : 0)));
                const ex1 = Math.min(width, Math.ceil(exact.x1 + (exact.x1 - exact.x0 < 1 ? half : 0)));
                const ey1 = Math.min(height, Math.ceil(exact.y1 + (exact.y1 - exact.y0 < 1 ? half : 0)));
                if (ex1 > ex0 && ey1 > ey0 && (ex1 - ex0 < width * 0.95 || ey1 - ey0 < height * 0.95)) {
                    box = { x0: ex0, y0: ey0, x1: ex1, y1: ey1, hasImage: false };
                }
            }
        }
        if (box.x1 <= box.x0 || box.y1 <= box.y0) continue;
        // A filled outline lying under extracted text is that text's glyph ink (PDFs whose letters are drawn as
        // paths and carry an invisible text layer: OCRmyPDF output, the reader's own text-layer PDFs). Recorded
        // bounds are quantized to 1/256 of the page, so that much overhang is allowed. One path may hold a whole
        // running head ("40 ... CHAPTER 2"): both its ends must then lie in text on its row.
        if (operation === OPS.constructPath && [OPS.fill, OPS.eoFill].includes(operators.argsArray[index][0]) && textBoxes.length) {
            // Descenders (g, p, y) reach about 0.3 of the row below its baseline.
            const rowHolds = (x, text) => x >= text.x0 - slackX && x <= text.x1 + slackX && box.y0 >= text.y0 - slackY &&
                box.y1 <= text.y1 + slackY + 0.3 * (text.y1 - text.y0);
            if (textBoxes.some(text => rowHolds(box.x0, text) && rowHolds(box.x1, text)) ||
                (textBoxes.some(text => rowHolds(box.x0, text)) && textBoxes.some(text => rowHolds(box.x1, text)))) continue;
        }
        // Page-background fills must not turn otherwise reflowable prose into
        // a full-page screenshot. Full-page raster illustrations are retained.
        if (hasText && [OPS.constructPath, OPS.shadingFill].includes(operation) &&
            box.x1 - box.x0 >= width * 0.95 && box.y1 - box.y0 >= height * 0.95) continue;
        // A shaded box or frame drawn as one shape around paragraphs (an example box, a sidebar) holds text.
        if (!box.hasImage) {
            const inside = rows.filter(row => centerIn(row.bbox, box));
            if (inside.length >= 2 || inside.reduce((sum, row) => sum + row.text.length, 0) >= 40) continue;
            // A formula's own strokes (fraction bars, radicals, tall delimiters) are part of its text.
            if (formulaBoxes.some(formula => box.x0 >= formula.x0 - slackX && box.x1 <= formula.x1 + slackX &&
                box.y0 >= formula.y0 - slackY && box.y1 <= formula.y1 + slackY)) continue;
        }
        pieces.push(box);
    }
    return pieces;
}

/** Pieces drawn within `gap` of each other form one drawing. Proximity is between the pieces themselves, not their
 * hull: a frame's sides do not swallow what is drawn inside it. */
function drawings(pieces, gap) {
    const parent = pieces.map((_, k) => k);
    const find = k => parent[k] === k ? k : (parent[k] = find(parent[k]));
    const order = pieces.map((_, k) => k).sort((a, b) => pieces[a].x0 - pieces[b].x0);
    for (let i = 0; i < order.length; i++) {
        const a = pieces[order[i]];
        for (let j = i + 1; j < order.length && pieces[order[j]].x0 <= a.x1 + gap; j++) {
            const b = pieces[order[j]];
            if (b.y0 <= a.y1 + gap && a.y0 <= b.y1 + gap) parent[find(order[j])] = find(order[i]);
        }
    }
    const groups = new Map();
    pieces.forEach((piece, k) => {
        const root = find(k);
        const group = groups.get(root);
        if (!group) groups.set(root, { ...piece, members: [piece] });
        else {
            Object.assign(group, bboxUnion(group, piece));
            group.hasImage ||= piece.hasImage;
            group.members.push(piece);
        }
    });
    return [...groups.values()].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}

/** Only rules along its edges (a frame's sides, a title bar, rounded corners) around text: decoration, no figure. */
function isFrame(drawing, rows, thinX, thinY) {
    if (drawing.hasImage || drawing.members.length < 2 || !rows.some(row => centerIn(row.bbox, drawing))) return false;
    const w = drawing.x1 - drawing.x0, h = drawing.y1 - drawing.y0;
    return drawing.members.every(m => {
        const along = (touches, thin, extent, span, normal) => touches && (thin || span >= 0.8 * extent && normal <= 0.25 * (extent === w ? h : w));
        const mw = m.x1 - m.x0, mh = m.y1 - m.y0;
        return along(m.y0 - drawing.y0 <= thinY, mh <= thinY, w, mw, mh) || along(drawing.y1 - m.y1 <= thinY, mh <= thinY, w, mw, mh) ||
            along(m.x0 - drawing.x0 <= thinX, mw <= thinX, h, mh, mw) || along(drawing.x1 - m.x1 <= thinX, mw <= thinX, h, mh, mw);
    });
}

/** A page-sized raster image with text rows over it is a scanned page under its text layer, not one figure:
 * its figures are the clusters of rendered ink outside the text rows (photos, drawings, formulas left as image).
 * Cells of `cell` pixels with dark ink are joined when they touch; specks are dropped. Long straight rules (frames,
 * table and box borders) are taken out first and returned apart: a frame around paragraphs is no figure, but a rule
 * may still belong to a drawing next to it. */
function scanFigures(canvas, region, textBoxes, scale) {
    const cell = Math.max(4, Math.round(3 * scale));
    const columns = Math.ceil((region.x1 - region.x0) / cell), rows = Math.ceil((region.y1 - region.y0) / cell);
    const data = canvas.getContext('2d').getImageData(region.x0, region.y0, region.x1 - region.x0, region.y1 - region.y0).data;
    const stride = region.x1 - region.x0;
    const ink = new Uint8Array(columns * rows);
    for (let y = 0; y < region.y1 - region.y0; y += 2) {
        for (let x = 0; x < stride; x += 2) {
            const offset = (y * stride + x) * 4;
            if (lumaAt(data, offset) < 160) ink[Math.floor(y / cell) * columns + Math.floor(x / cell)] = 1;
        }
    }
    // Text rows (with a little room for ascenders, descenders and accents) are text, not figure ink.
    for (const text of textBoxes) {
        const pad = (text.y1 - text.y0) * 0.35;
        const x0 = Math.max(0, Math.floor((text.x0 - pad - region.x0) / cell)), x1 = Math.min(columns - 1, Math.floor((text.x1 + pad - region.x0) / cell));
        const y0 = Math.max(0, Math.floor((text.y0 - pad - region.y0) / cell)), y1 = Math.min(rows - 1, Math.floor((text.y1 + pad - region.y0) / cell));
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) ink[y * columns + x] = 0;
    }
    // Rules: runs of ink cells at least a fifth of the page long and one or two cells thick.
    const rules = [];
    const longest = Math.max(12, Math.round(0.2 * Math.min(columns, rows * 0.7)));
    const at = (x, y) => x >= 0 && y >= 0 && x < columns && y < rows ? ink[y * columns + x] : 0;
    const ruleCells = new Uint8Array(columns * rows);
    for (const horizontal of [true, false]) {
        const [length, across] = horizontal ? [columns, rows] : [rows, columns];
        for (let line = 0; line < across; line++) {
            for (let k = 0; k < length;) {
                const cellAt = k2 => horizontal ? at(k2, line) : at(line, k2);
                if (!cellAt(k)) { k++; continue; }
                let end = k;
                while (end < length && cellAt(end)) end++;
                if (end - k >= longest) {
                    let thin = 0;
                    for (let k2 = k; k2 < end; k2++) {
                        const [x, y] = horizontal ? [k2, line] : [line, k2];
                        const side = horizontal ? [at(x, y - 2), at(x, y + 2)] : [at(x - 2, y), at(x + 2, y)];
                        if (!side[0] && !side[1]) thin++;
                    }
                    if (thin >= 0.8 * (end - k)) {
                        for (let k2 = k; k2 < end; k2++) {
                            const [x, y] = horizontal ? [k2, line] : [line, k2];
                            for (let d = -1; d <= 1; d++) {
                                const [nx, ny] = horizontal ? [x, y + d] : [x + d, y];
                                if (at(nx, ny)) ruleCells[ny * columns + nx] = 1;
                            }
                        }
                        const [x0, y0, x1, y1] = horizontal ? [k, line - 1, end, line + 2] : [line - 1, k, line + 2, end];
                        rules.push({ x0: region.x0 + Math.max(0, x0) * cell, y0: region.y0 + Math.max(0, y0) * cell,
                            x1: Math.min(region.x1, region.x0 + x1 * cell), y1: Math.min(region.y1, region.y0 + y1 * cell), hasImage: true });
                    }
                }
                k = end;
            }
        }
    }
    for (let k = 0; k < ink.length; k++) if (ruleCells[k]) ink[k] = 0;
    const seen = new Uint8Array(columns * rows);
    const figures = [];
    const minimum = Math.max(12 * scale, (region.x1 - region.x0) * 0.04);
    for (let start = 0; start < ink.length; start++) {
        if (!ink[start] || seen[start]) continue;
        const stack = [start];
        seen[start] = 1;
        let x0 = columns, y0 = rows, x1 = -1, y1 = -1;
        while (stack.length) {
            const index = stack.pop();
            const x = index % columns, y = (index - x) / columns;
            x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
            // One empty cell between ink still joins it (dotted lines, hatching).
            for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
                const nx = x + dx, ny = y + dy;
                if (nx < 0 || ny < 0 || nx >= columns || ny >= rows) continue;
                const next = ny * columns + nx;
                if (ink[next] && !seen[next]) { seen[next] = 1; stack.push(next); }
            }
        }
        const box = { x0: region.x0 + x0 * cell, y0: region.y0 + y0 * cell,
            x1: Math.min(region.x1, region.x0 + (x1 + 1) * cell), y1: Math.min(region.y1, region.y0 + (y1 + 1) * cell), hasImage: true };
        if (box.x1 - box.x0 >= minimum && box.y1 - box.y0 >= minimum) figures.push(box);
    }
    return { figures, rules };
}

/** The drawing inside a region with the text rows (and other drawings) masked: its pixels that differ from the
 * region's background. */
function regionInk(canvas, region, maskBoxes) {
    const w = region.x1 - region.x0, h = region.y1 - region.y0;
    const masked = new Uint8Array(w * h);
    for (const mask of maskBoxes) {
        const pad = mask.text ? (mask.y1 - mask.y0) * 0.35 : 0;
        for (let y = Math.max(0, Math.floor(mask.y0 - pad - region.y0)); y < Math.min(h, Math.ceil(mask.y1 + pad - region.y0)); y++) {
            for (let x = Math.max(0, Math.floor(mask.x0 - pad - region.x0)); x < Math.min(w, Math.ceil(mask.x1 + pad - region.x0)); x++) masked[y * w + x] = 1;
        }
    }
    const ink = new Uint8Array(w * h);
    const data = canvas.getContext('2d').getImageData(region.x0, region.y0, w, h).data;
    const free = [];
    for (let p = 0; p < w * h; p += 3) if (!masked[p]) free.push(p * 4);
    if (!free.length) return { w, h, masked, ink, box: null };
    const channel = c => median(free.map(o => data[o + c]));
    const background = [channel(0), channel(1), channel(2)];
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let p = 0; p < w * h; p++) {
        const o = p * 4;
        if (masked[p] || Math.max(Math.abs(data[o] - background[0]), Math.abs(data[o + 1] - background[1]), Math.abs(data[o + 2] - background[2])) <= 48) continue;
        ink[p] = 1;
        const x = p % w, y = (p - x) / w;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    return { w, h, masked, ink, box: x1 < 0 ? null : { x0: region.x0 + x0, y0: region.y0 + y0, x1: region.x0 + x1 + 1, y1: region.y0 + y1 + 1 } };
}

/** A drawn frame or shaded box around text (a framed command, a code listing) holds text, it is no figure: once its
 * text rows are masked, what is left is its background colour and its border, straight rules that run along most of
 * the drawing. Figures keep other ink (arrows, shapes, plots). */
function textContainer(region, textBoxes, { w, h, masked, ink, box }) {
    if (region.hasImage) return false;
    if (!textBoxes.some(text => centerIn(text, region))) return false;
    if (!box) return true;
    // The recorded region can be larger than the drawing (bounds are quantized), so the drawing's own extent counts.
    // Text masks may hide part of a border (a caption over its top edge, line numbers over its side): a row or
    // column is a rule when its unmasked pixels are nearly all ink.
    const ix0 = box.x0 - region.x0, ix1 = box.x1 - region.x0 - 1, iy0 = box.y0 - region.y0, iy1 = box.y1 - region.y0 - 1;
    const spanX = ix1 - ix0 + 1, spanY = iy1 - iy0 + 1;
    const rowRule = new Uint8Array(h), columnRule = new Uint8Array(w);
    for (let y = iy0; y <= iy1; y++) {
        let n = 0, m = 0;
        for (let x = ix0; x <= ix1; x++) { n += ink[y * w + x]; m += masked[y * w + x]; }
        rowRule[y] = n >= Math.max(3, 0.15 * spanX, 0.9 * (spanX - m)) ? 1 : 0;
    }
    for (let x = ix0; x <= ix1; x++) {
        let n = 0, m = 0;
        for (let y = iy0; y <= iy1; y++) { n += ink[y * w + x]; m += masked[y * w + x]; }
        columnRule[x] = n >= Math.max(3, 0.1 * spanY, 0.9 * (spanY - m)) ? 1 : 0;
    }
    // A box divided inside (the cells of a record or table diagram) is a figure; a frame has rules only at its edges.
    const edge = 4;
    for (let y = iy0 + edge; y <= iy1 - edge; y++) if (rowRule[y]) return false;
    for (let x = ix0 + edge; x <= ix1 - edge; x++) if (columnRule[x]) return false;
    let left = 0;
    // A pixel next to a rule is its anti-aliased edge.
    const nearRule = (x, y) => [-1, 0, 1].some(d => rowRule[y + d] || columnRule[x + d]);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink[y * w + x] && !nearRule(x, y)) left++;
    return left <= Math.max(4, w * h * 0.0005);
}

// A panel's letter under its part of a figure: "(a)", "b)", "(iii)".
const PANEL = /^\s*\(?(?:[a-h]|[ivx]{1,4}|\d)\)\s*$/iu;

/** One illustration per figure, labels included (as Docling and MinerU drop text inside pictures): the drawings
 * (`seeds`) within two text rows of each other become one figure, as do panels side by side with no text between
 * them; each figure takes the rows that touch or lie beside it unless they are body text or a caption (a box's
 * name, an axis title, a legend, an arrow's label, its panels' letters), and short rules near it (arrow shafts,
 * a legend's swatch line). Their text leaves the page text and becomes the figure's alternative text. */
function figureZones(seeds, connectors, rows, rowHeight, usedConnectors = new Set()) {
    const reach = 2 * rowHeight;
    const barrier = rows.filter(row => row.body || row.caption);
    const between = (a, b) => {
        const gap = { x0: Math.min(a.x1, b.x1), x1: Math.max(a.x0, b.x0), y0: Math.min(a.y1, b.y1), y1: Math.max(a.y0, b.y0) };
        if (gap.x1 <= gap.x0) { gap.x0 = Math.max(a.x0, b.x0); gap.x1 = Math.min(a.x1, b.x1); }
        if (gap.y1 <= gap.y0) { gap.y0 = Math.max(a.y0, b.y0); gap.y1 = Math.min(a.y1, b.y1); }
        return barrier.some(row => bboxOverlaps(row.bbox, gap));
    };
    const zones = seeds.map(seed => ({ box: { x0: seed.x0, y0: seed.y0, x1: seed.x1, y1: seed.y1 }, hasImage: seed.hasImage, rows: new Set() }));
    for (let changed = true, pass = 0; changed && pass < 12; pass++) {
        changed = false;
        for (let i = 0; i < zones.length; i++) {
            for (let j = i + 1; j < zones.length; j++) {
                const a = zones[i].box, b = zones[j].box;
                const sideBySide = yOverlapShare(a, b) >= 0.5 && Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1) <= 4 * rowHeight;
                if (!(bboxNear(a, b, reach) || sideBySide) || !bboxOverlaps(a, b) && between(a, b)) continue;
                zones[i].box = bboxUnion(a, b);
                zones[i].hasImage ||= zones[j].hasImage;
                for (const row of zones[j].rows) zones[i].rows.add(row);
                zones.splice(j--, 1);
                changed = true;
            }
        }
        for (const zone of zones) {
            const w = zone.box.x1 - zone.box.x0, h = zone.box.y1 - zone.box.y0;
            for (const connector of connectors) {
                if (usedConnectors.has(connector) || !bboxNear(zone.box, connector, reach)) continue;
                // A rule as long as the figure or longer is a frame or a page rule, not part of the drawing.
                const horizontal = connector.x1 - connector.x0 >= connector.y1 - connector.y0;
                if ((horizontal ? connector.x1 - connector.x0 > 1.2 * w : connector.y1 - connector.y0 > 1.2 * h) ||
                    barrier.some(row => bboxOverlaps(row.bbox, connector))) continue;
                zone.box = bboxUnion(zone.box, connector);
                usedConnectors.add(connector);
                changed = true;
            }
            for (const row of rows) {
                if (zone.rows.has(row) || row.caption) continue;
                const inside = centerIn(row.bbox, zone.box);
                // A row clearly taller than running text is a heading, not a label.
                const label = !row.body && row.bbox.y1 - row.bbox.y0 <= 1.3 * rowHeight && bboxNear(zone.box, row.bbox, reach) &&
                    row.bbox.x1 - row.bbox.x0 <= 2 * w && !between(zone.box, row.bbox);
                // A panel's letter can stand further below its drawing.
                const midX = bboxCentre(row.bbox).x;
                const panel = !row.body && PANEL.test(row.text) && row.bbox.y0 >= zone.box.y1 - rowHeight && row.bbox.y0 - zone.box.y1 <= 6 * rowHeight &&
                    midX > zone.box.x0 && midX < zone.box.x1 && !between(zone.box, row.bbox);
                if (!inside && !label && !panel) continue;
                zone.rows.add(row);
                zone.box = bboxUnion(zone.box, row.bbox);
                changed = true;
            }
        }
    }
    return zones;
}

/** The cells of each table the layout model found (a `Table` region), from the table's own rules on the backdrop (its
 * words erased) or, where vertical rules are missing or incomplete, from aligned multi-column word geometry: straight
 * ink runs across or down the region, at least a cell's width (a type size and a half) long, thinner than half a type
 * size (a shaded band is a fill, not a rule). Rules within half a type size are one boundary (a double rule). Within a
 * ruled frame two cells are one where no rule parts them over half their side (a heading over three columns); the
 * region's words outside the frame (a chart's column heads a i u e o, its row heads k s t) make bands of cells along the
 * frame's own columns and rows. Unruled or horizontal-only `Table` regions with recurring horizontal multi-column rows
 * keep `ruled: false` cells (no invented borders); scattered/angled diagram labels stay rows. Coordinates in page units. */
function ruledTableGrid(index, own, ratio, em, rows, cols) {
    const body = own.filter(word => !word.furniture);
    const slicesWord = col => body.some(word => {
        const yMid = bboxCentre(word.bbox).y * ratio;
        return col.parts.some(part => yMid >= part.from && yMid <= part.to) &&
            word.bbox.x0 * ratio + 0.25 * em < col.at && word.bbox.x1 * ratio - 0.25 * em > col.at;
    });
    const walls = (boundary, others) => others.slice(1).some((other, k) => boundary.parts.reduce((sum, part) =>
        sum + Math.max(0, Math.min(other.at, part.to) - Math.max(others[k].at, part.from)), 0) >= 0.5 * (other.at - others[k].at));
    cols = cols.filter(col => !slicesWord(col));
    cols = cols.filter(col => walls(col, rows));
    rows = rows.filter(row => walls(row, cols));
    cols = cols.filter(col => walls(col, rows));
    // (A frame of one cell is a box, not a table: a map in its frame, its labels set every way.)
    if (rows.length < 2 || cols.length < 2 || rows.length + cols.length < 5) return null;
    const frame = { x0: cols[0].at, x1: cols.at(-1).at, y0: rows[0].at, y1: rows.at(-1).at };
    const centres = own.map(word => {
        const c = bboxCentre(word.bbox);
        return { x: c.x * ratio, y: c.y * ratio, word };
    });
    // A real ruled frame holds at least half of the region's words; a tiny stray strip of strokes on an unruled table does not.
    const inBox = centres.filter(c => c.x >= frame.x0 - 1 && c.x <= frame.x1 + 1 && c.y >= frame.y0 - 1 && c.y <= frame.y1 + 1);
    if (inBox.length < 0.5 * centres.length) return null;
    const xs = cols.map(col => ({ at: col.at, parts: col.parts })), ys = rows.map(row => ({ at: row.at, parts: row.parts }));
    const outside = (list, test, edge) => { const out = centres.filter(test); if (out.length) list.push({ at: edge(out), parts: [] }); };
    outside(xs, c => c.x < frame.x0, out => Math.min(...out.map(c => c.word.bbox.x0 * ratio)) - 0.25 * em);
    outside(xs, c => c.x > frame.x1, out => Math.max(...out.map(c => c.word.bbox.x1 * ratio)) + 0.25 * em);
    outside(ys, c => c.y < frame.y0, out => Math.min(...out.map(c => c.word.bbox.y0 * ratio)) - 0.25 * em);
    outside(ys, c => c.y > frame.y1, out => Math.max(...out.map(c => c.word.bbox.y1 * ratio)) + 0.25 * em);
    xs.sort((a, b) => a.at - b.at); ys.sort((a, b) => a.at - b.at);
    const C = xs.length - 1, R = ys.length - 1;
    const inFrame = (r, c) => xs[c].at >= frame.x0 - 1 && xs[c + 1].at <= frame.x1 + 1 && ys[r].at >= frame.y0 - 1 && ys[r + 1].at <= frame.y1 + 1;
    const covered = (boundary, from, to) => {
        let sum = 0;
        for (const part of boundary.parts) sum += Math.max(0, Math.min(to, part.to) - Math.max(from, part.from));
        return sum >= 0.5 * (to - from);
    };
    const wallLeft = (r, c) => !inFrame(r, c - 1) || !inFrame(r, c) || covered(xs[c], ys[r].at, ys[r + 1].at);
    const wallAbove = (r, c) => !inFrame(r - 1, c) || !inFrame(r, c) || covered(ys[r], xs[c].at, xs[c + 1].at);
    const taken = Array.from({ length: R }, () => new Array(C).fill(false)), cells = [];
    const rowOpen = (r, c, cs) => {
        for (let k = c; k < c + cs; k++) if (taken[r][k] || wallAbove(r, k)) return false;
        return true;
    };
    for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
        if (taken[r][c]) continue;
        let cs = 1, rs = 1;
        while (c + cs < C && !taken[r][c + cs] && !wallLeft(r, c + cs)) cs++;
        while (r + rs < R && rowOpen(r + rs, c, cs)) rs++;
        for (let i = r; i < r + rs; i++) for (let k = c; k < c + cs; k++) taken[i][k] = true;
        cells.push({ r, c, rs, cs, ruled: inFrame(r, c) });
    }
    const unit = v => +(v / ratio).toFixed(2);
    return { region: index, xs: xs.map(x => unit(x.at)), ys: ys.map(y => unit(y.at)), cells };
}

function inferredTableGrid(index, own, ratio, em, rawRows) {
    // Diagrams and maps with rotated, vertical or stacked-character labels are never converted into unruled grids.
    if (own.some(word => word.angle !== undefined || word.vertical)) return null;
    const body = own.filter(word => !word.furniture);
    if (body.length < 4) return null;
    if (body.some(word => word.bbox.y1 - word.bbox.y0 > 2 * (word.bbox.x1 - word.bbox.x0) &&
        (word.text.match(/[\p{L}\p{N}]/gu) || []).length >= 2)) return null;
    const emPage = em / ratio;
    const vRows = groupVisualRows(body, { sortBy: (a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0 })
        .map(r => ({ y0: r.y0, y1: r.y1, words: r.items }));
    if (vRows.length < 2) return null;
    const allSegs = [];
    for (const [rowIndex, row] of vRows.entries()) {
        const segs = [];
        for (const word of row.words) {
            const last = segs.at(-1);
            const gap = last ? word.bbox.x0 - last.x1 : Infinity;
            if (last && gap <= 0.8 * Math.min(word.size, last.minSize)) {
                last.x1 = Math.max(last.x1, word.bbox.x1);
                last.minSize = Math.min(last.minSize, word.size);
                last.words.push(word);
            } else segs.push({ row: rowIndex, x0: word.bbox.x0, x1: word.bbox.x1, minSize: word.size, words: [word] });
        }
        row.segs = segs;
        allSegs.push(...segs);
    }
    const minX = Math.min(...own.map(w => w.bbox.x0)), maxX = Math.max(...own.map(w => w.bbox.x1));
    const minY = Math.min(...own.map(w => w.bbox.y0)), maxY = Math.max(...own.map(w => w.bbox.y1));
    const pts = [...new Set(allSegs.flatMap(s => [s.x0, s.x1]))].sort((a, b) => a - b);
    if (pts.length < 3) return null;
    const intervals = [];
    for (let k = 0; k + 1 < pts.length; k++) {
        if (pts[k + 1] <= pts[k]) continue;
        const mid = (pts[k] + pts[k + 1]) / 2;
        const cov = new Set(allSegs.filter(s => s.x0 < mid && s.x1 > mid).map(s => s.row)).size;
        intervals.push({ x0: pts[k], x1: pts[k + 1], cov });
    }
    const gutters = [];
    const gutterAt = (g0, g1) => g1 - Math.min(0.25 * emPage, (g1 - g0) / 2);
    const addGutters = maxCov => {
        const runs = [];
        for (const iv of intervals) {
            if (iv.cov > maxCov) continue;
            const last = runs.at(-1);
            if (last && Math.abs(last[1] - iv.x0) < 1e-6) last[1] = iv.x1;
            else runs.push([iv.x0, iv.x1]);
        }
        for (const [g0, g1] of runs) {
            if (g0 <= pts[0] || g1 >= pts.at(-1)) continue;
            if (maxCov === 1 && intervals.some(iv => iv.x0 >= g0 && iv.x1 <= g1 && iv.cov === 0)) continue;
            const leftRows = new Set(allSegs.filter(s => s.x1 <= g0 + 1e-6).map(s => s.row));
            const rightRows = new Set(allSegs.filter(s => s.x0 >= g1 - 1e-6).map(s => s.row));
            if (maxCov === 0) {
                if (leftRows.size >= 1 && rightRows.size >= 1) gutters.push(gutterAt(g0, g1));
                continue;
            }
            let both = 0;
            for (const r of leftRows) if (rightRows.has(r)) both++;
            if (vRows.length >= 4 && both >= 2 && both >= 0.5 * Math.max(leftRows.size, rightRows.size)) {
                gutters.push(gutterAt(g0, g1));
            }
        }
    };
    addGutters(0);
    addGutters(1);
    gutters.sort((a, b) => a - b);
    if (!gutters.length) return null;
    const xs = [+(minX - 0.25 * emPage).toFixed(2), ...gutters.map(g => +g.toFixed(2)), +(maxX + 0.25 * emPage).toFixed(2)];
    for (let k = 1; k < xs.length; k++) if (xs[k] <= xs[k - 1]) return null;
    const C = xs.length - 1;
    const colOf = x => {
        for (let c = 0; c < C; c++) if (x >= xs[c] && x < xs[c + 1]) return c;
        return x < xs[0] ? 0 : C - 1;
    };
    // Require recurring multi-column aligned rows (scattered map labels typically share at most one row).
    const multiColRows = vRows.filter(row => new Set(row.segs.map(s => colOf((s.x0 + s.x1) / 2))).size >= 2).length;
    if (multiColRows < 2) return null;
    // Horizontal rules spanning at least half the table width without slicing through words force row boundaries.
    const tableSpanPx = (maxX - minX) * ratio;
    const hRules = rawRows.filter(hr => {
        const covered = hr.parts.reduce((sum, part) => sum + part.to - part.from, 0);
        if (covered < 0.5 * tableSpanPx) return false;
        return !body.some(word => hr.at > word.bbox.y0 * ratio + 0.25 * em && hr.at < word.bbox.y1 * ratio - 0.25 * em &&
            hr.parts.some(p => (word.bbox.x0 + word.bbox.x1) / 2 * ratio >= p.from && (word.bbox.x0 + word.bbox.x1) / 2 * ratio <= p.to));
    }).map(hr => hr.at / ratio).sort((a, b) => a - b);
    const rowSpan = row => {
        const normal = row.words.filter(w => w.size <= 1.4 * emPage);
        const list = normal.length ? normal : row.words;
        return { y0: Math.min(...list.map(w => w.bbox.y0)), y1: Math.max(...list.map(w => w.bbox.y1)) };
    };
    const spans = vRows.map(rowSpan);
    const gaps = spans.slice(1).map((span, k) => span.y0 - spans[k].y1);
    const sorted = [...gaps].sort((a, b) => a - b);
    let gapThreshold = -Infinity;
    let bestJump = 0;
    for (let k = 0; k + 1 < sorted.length; k++) {
        if (sorted[k] > 0.35 * emPage) break;
        const jump = sorted[k + 1] - sorted[k];
        if (jump > bestJump && jump >= 0.2 * emPage && sorted[k + 1] >= Math.max(0.3 * emPage, 1.8 * Math.max(0, sorted[k]))) {
            bestJump = jump;
            gapThreshold = (sorted[k] + sorted[k + 1]) / 2;
        }
    }
    const rowGroups = [[vRows[0]]];
    const rowSplits = [];
    for (let k = 0; k + 1 < vRows.length; k++) {
        const a = spans[k], b = spans[k + 1];
        const yA = (a.y0 + a.y1) / 2, yB = (b.y0 + b.y1) / 2;
        const rule = hRules.find(y => y >= yA && y <= yB);
        if (rule !== undefined || gaps[k] >= gapThreshold) {
            rowSplits.push(rule !== undefined ? rule : (a.y1 + b.y0) / 2);
            rowGroups.push([vRows[k + 1]]);
        } else rowGroups.at(-1).push(vRows[k + 1]);
    }
    if (rowGroups.length < 2) return null;
    const ys = [+(minY - 0.25 * emPage).toFixed(2), ...rowSplits.map(y => +y.toFixed(2)), +(maxY + 0.25 * emPage).toFixed(2)];
    for (let k = 1; k < ys.length; k++) if (ys[k] <= ys[k - 1]) return null;
    const R = ys.length - 1;
    const cells = [];
    for (let r = 0; r < R; r++) {
        const segs = rowGroups[r].flatMap(vRow => vRow.segs);
        const wallLeft = c => {
            const spans = segs.some(s => s.x0 < xs[c] - 0.1 * emPage && s.x1 > xs[c] + 0.1 * emPage);
            const startsHere = segs.some(s => s.x0 >= xs[c] - 0.1 * emPage && s.x0 < xs[c + 1]);
            return !(spans && !startsHere);
        };
        for (let c = 0; c < C;) {
            let cs = 1;
            while (c + cs < C && !wallLeft(c + cs)) cs++;
            cells.push({ r, c, rs: 1, cs, ruled: false });
            c += cs;
        }
    }
    return { region: index, xs, ys, cells };
}

export function tableGrids(data, width, height, ratio, regions, words) {
    const tables = [];
    regions.forEach((region, index) => {
        if (region.role !== 'Table') return;
        const own = words.filter(word => word.region === index);
        if (own.length < 2) return;
        const em = median(own.map(word => word.size)) * ratio;
        const X0 = Math.max(0, Math.floor(region.bbox.x0 * ratio)), X1 = Math.min(width, Math.ceil(region.bbox.x1 * ratio));
        const Y0 = Math.max(0, Math.floor(region.bbox.y0 * ratio)), Y1 = Math.min(height, Math.ceil(region.bbox.y1 * ratio));
        if (X1 - X0 < 2 * em || Y1 - Y0 < 2 * em) return;
        // The region's paper: its commonest tone; ink is a rule's colour, well off it (a tint behind a heading is not).
        const paper = dominantLuma(data, width, { x0: X0, y0: Y0, x1: X1, y1: Y1, step: 3 });
        const dark = (x, y) => paper - lumaAt(data, (y * width + x) * 4) > 48;
        const longest = 1.5 * em, thickest = 0.5 * em;
        // Runs along one axis (a gap of two pixels bridged), then runs on neighbouring lines joined into one rule.
        const rulesAlong = across => {
            const [A0, A1, B0, B1] = across ? [X0, X1, Y0, Y1] : [Y0, Y1, X0, X1];
            const runs = [];
            for (let b = B0; b < B1; b++) {
                let start = -1, last = -1;
                for (let a = A0; a <= A1; a++) {
                    const ink = a < A1 && (across ? dark(a, b) : dark(b, a));
                    if (ink) { if (start < 0) start = a; last = a; continue; }
                    if (start >= 0 && (a - last > 2 || a === A1)) {
                        if (last - start + 1 >= longest) runs.push({ b, a0: start, a1: last + 1 });
                        start = -1;
                    }
                }
            }
            const rules = [];
            for (const run of runs) {
                const rule = rules.find(r => run.b - r.b1 <= 1 && run.a0 < r.a1 && run.a1 > r.a0);
                if (rule) { rule.b1 = run.b; rule.a0 = Math.min(rule.a0, run.a0); rule.a1 = Math.max(rule.a1, run.a1); }
                else rules.push({ b0: run.b, b1: run.b, a0: run.a0, a1: run.a1 });
            }
            return rules.filter(rule => rule.b1 - rule.b0 + 1 <= thickest).map(rule => ({ at: (rule.b0 + rule.b1 + 1) / 2, from: rule.a0, to: rule.a1 }));
        };
        // Boundaries: rules at one place (within half a type size), each with the stretches its rules cover.
        const boundaries = rules => {
            const list = [];
            for (const rule of rules.sort((a, b) => a.at - b.at)) {
                const last = list.at(-1);
                if (last && rule.at - last.at <= thickest) { last.parts.push(rule); last.at = (last.at + rule.at) / 2; }
                else list.push({ at: rule.at, parts: [rule] });
            }
            return list;
        };
        const rawRows = boundaries(rulesAlong(true)), rawCols = boundaries(rulesAlong(false));
        const table = ruledTableGrid(index, own, ratio, em, rawRows, rawCols) ||
            inferredTableGrid(index, own, ratio, em, rawRows);
        if (table) tables.push(table);
    });
    return tables;
}

// px of the source page behind a placed page's text: about a scan's own (a book page scanned at 200-215 dpi is some
// 1,360 px wide); at 900 its furigana, which stay the scan's pixels, were some 8 px tall and blurred.
const BACKDROP_WIDTH = 1400;

/** A placed page (reader text layer) in the source's own style: the page is drawn once, BACKDROP_WIDTH px
 * wide; each word takes its ink colour from it and its box is filled with the colour around it (display formulas'
 * too), leaving the page's paper, tints, boxes, rules, tables and pictures as the backdrop behind the text. */
async function placedSource(page, viewport, blocks, createCanvas, imageUrl, kept = [], OPS = null, recorded = null) {
    const [placed, ...formulas] = blocks;
    const ratio = BACKDROP_WIDTH / viewport.width;
    const view = page.getViewport({ scale: viewport.scale * ratio });
    const canvas = createCanvas(Math.max(1, Math.round(view.width)), Math.max(1, Math.round(view.height)));
    try {
        const context = canvas.getContext('2d');
        await page.render({ canvas, canvasContext: context, viewport: view, background: 'rgb(255,255,255)' }).promise;
        const { width, height } = canvas;
        const data = context.getImageData(0, 0, width, height).data;
        const hex = rgb => '#' + rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
        const average = list => [0, 1, 2].map(c => list.reduce((sum, o) => sum + data[o + c], 0) / list.length);
        // A box's ground is what lies right behind its letters: the commonest shade inside it (letters ink a third of
        // their box at most); its letters are the pixels inside that stand apart from it. The ground reaches out as
        // far as rings around the box keep its colour, and the box is erased that far: a white number in an orange
        // badge hardly larger than it stops at the badge, a highlighted word (Word's yellow band is barely taller than
        // its words, or shorter) at the band; a ring out on the paper, or a box edge over the band's, was taken for the
        // ground and erased the highlight white.
        const colours = (box, padding) => {
            const ringAt = at => {
                const a = Math.max(0, Math.floor((box.x0 - at) * ratio)), b = Math.max(0, Math.floor((box.y0 - at) * ratio));
                const c = Math.min(width - 1, Math.ceil((box.x1 + at) * ratio)), d = Math.min(height - 1, Math.ceil((box.y1 + at) * ratio));
                if (c - a < 2 || d - b < 2) return null;
                const step = Math.max(1, Math.round(Math.min(c - a, d - b) / 16));
                const ring = [];
                for (let x = a; x <= c; x += step) ring.push((b * width + x) * 4, (d * width + x) * 4);
                for (let y = b; y <= d; y += step) ring.push((y * width + a) * 4, (y * width + c) * 4);
                return { a, b, c, d, ring };
            };
            const inner = ringAt(0);
            if (!inner) return null;
            const shades = new Map();
            const every = Math.max(1, Math.round(Math.min(inner.c - inner.a, inner.d - inner.b) / 24));
            for (let y = inner.b; y <= inner.d; y += every) for (let x = inner.a; x <= inner.c; x += every) {
                const o = (y * width + x) * 4, shade = Math.floor(lumaAt(data, o) / 16);
                (shades.get(shade) || shades.set(shade, []).get(shade)).push(o);
            }
            // The ground is what runs on from around the box in between its letters; their ink is closed in. Filled
            // from the box's surroundings through like shades, the shades it reaches across the box's middle are the
            // ground's, the one most around the box first: by count alone, bold letters filling their box (a cover's
            // IN) were taken for it, while a white digit on its disc is closed in by the disc. (None reached: a band
            // only the word's own, the paper round it, is the box's commonest shade.)
            const reach = Math.max(2, Math.round(padding * ratio));
            const rx0 = Math.max(0, inner.a - reach), ry0 = Math.max(0, inner.b - reach);
            const rx1 = Math.min(width - 1, inner.c + reach), ry1 = Math.min(height - 1, inner.d + reach);
            const rw = rx1 - rx0 + 1, rh = ry1 - ry0 + 1;
            const tone = new Uint8Array(rw * rh), seen = new Uint8Array(rw * rh), stack = [], around = new Map(), aroundAt = new Map();
            for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) tone[y * rw + x] = Math.floor(lumaAt(data, ((ry0 + y) * width + rx0 + x) * 4) / 16);
            for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
                if (x && y && x < rw - 1 && y < rh - 1) continue;
                const k = y * rw + x;
                around.set(tone[k], (around.get(tone[k]) || 0) + 1);
                (aroundAt.get(tone[k]) || aroundAt.set(tone[k], []).get(tone[k])).push(((ry0 + y) * width + rx0 + x) * 4);
                seen[k] = 1; stack.push(k);
            }
            while (stack.length) {
                const k = stack.pop(), x = k % rw;
                for (const n of [x > 0 ? k - 1 : -1, x < rw - 1 ? k + 1 : -1, k - rw, k + rw]) {
                    if (n < 0 || n >= rw * rh || seen[n] || tone[n] !== tone[k]) continue;
                    seen[n] = 1; stack.push(n);
                }
            }
            const reached = new Map();
            let total = 0;
            for (let y = Math.round(inner.b + (inner.d - inner.b) / 3) - ry0; y <= Math.round(inner.b + 2 * (inner.d - inner.b) / 3) - ry0; y++) {
                for (let x = inner.a - rx0; x <= inner.c - rx0; x++) {
                    const k = y * rw + x;
                    total++;
                    if (seen[k]) reached.set(tone[k], (reached.get(tone[k]) || 0) + 1);
                }
            }
            const open = [...reached.entries()].filter(([shade, n]) => n >= 0.05 * total && shades.has(shade))
                .sort((p, q) => (around.get(q[0]) || 0) - (around.get(p[0]) || 0))[0];
            const commonest = open ? shades.get(open[0]) : [...shades.values()].reduce((best, list) => list.length > best.length ? list : best);
            // (Its colour as it stands around the box: the paper by the letters is greyed by their halo and the scan's
            // noise, and a box filled with that showed as a grey patch on the page.)
            const outside = open && aroundAt.get(open[0]);
            const ground = average(outside && outside.length >= 8 ? outside : commonest), level = lumaAt(ground);
            let { a: x0, b: y0, c: x1, d: y1 } = inner, pad = 0;
            for (const inset of [0.5, 1]) {
                const outer = ringAt(padding * inset);
                if (!outer || outer.ring.filter(o => Math.abs(lumaAt(data, o) - level) < 25).length < 0.9 * outer.ring.length) break;
                ({ a: x0, b: y0, c: x1, d: y1 } = outer);
                pad = padding * inset;
            }
            const ink = [];
            for (let y = y0 + 1; y < y1; y++) for (let x = x0 + 1; x < x1; x++) {
                const o = (y * width + x) * 4;
                const distance = Math.abs(lumaAt(data, o) - level);
                if (distance >= 40) ink.push([distance, o]);
            }
            // The letters' own colour: their cores, not the edges blended into the ground.
            ink.sort((a, b) => b[0] - a[0]);
            return ink.length ? { ink: average(ink.slice(0, Math.max(1, Math.ceil(ink.length * 0.15))).map(([, o]) => o)), ground, pad } : null;
        };
        // A rule crossing a word's box (a heading's line under its letters, a table's border, an underline running
        // on) is no letter: rows and columns inked across the box that go on past it are put back after the fill. A
        // word set at an angle is erased within its own turned box only (its level box takes in what lies around it).
        // A box cut short of its letters (a cover's capitals read from under their tops) grows on over the rows beyond
        // its edge that hold the word's own ink colour, as far as they run on, up to 0.6 em.
        const erase = (box, ground, pad, size, word, ink) => {
            const x0 = Math.max(0, Math.floor((box.x0 - pad) * ratio));
            const x1 = Math.min(width, Math.ceil((box.x1 + pad) * ratio));
            let y0 = Math.max(0, Math.floor((box.y0 - pad) * ratio)), y1 = Math.min(height, Math.ceil((box.y1 + pad) * ratio));
            if (ink && size && word?.angle === undefined && !word?.vertical) {
                // (A row of its letters holds their ink and ground both: one all ink colour is a field, white paper
                // over a tab's white lettering, and ends the growth.)
                const own = y => {
                    let n = 0;
                    for (let x = x0; x < x1; x++) {
                        const o = (y * width + x) * 4;
                        // (Nearer its ink than its ground: a letter's blended edge is the letter's.)
                        if (Math.abs(data[o] - ink[0]) + Math.abs(data[o + 1] - ink[1]) + Math.abs(data[o + 2] - ink[2]) <
                            Math.abs(data[o] - ground[0]) + Math.abs(data[o + 1] - ground[1]) + Math.abs(data[o + 2] - ground[2])) n++;
                    }
                    return n >= 0.9 * (x1 - x0) ? null : n >= Math.max(2, 0.01 * (x1 - x0));
                };
                // (As far as its letters run on unbroken: furigana set apart under or over them stay.)
                const reach = Math.ceil(0.6 * size * ratio);
                for (let y = y0 - 1, end = Math.max(0, y0 - reach); y >= end && own(y); y--) y0 = y;
                for (let y = y1, end = Math.min(height, y1 + reach); y < end && own(y); y++) y1 = y + 1;
            }
            if (x1 <= x0 || y1 <= y0) return;
            const level = lumaAt(ground);
            const inked = (x, y) => x >= 0 && y >= 0 && x < width && y < height && Math.abs(lumaAt(data, (y * width + x) * 4) - level) >= 40;
            const rows = [], columns = [];
            for (let y = y0; y < y1; y++) {
                let n = 0;
                for (let x = x0; x < x1; x++) if (inked(x, y)) n++;
                if (n >= 0.9 * (x1 - x0) && ((inked(x0 - 1, y) && inked(x0 - 2, y)) || (inked(x1, y) && inked(x1 + 1, y)))) rows.push(y);
            }
            for (let x = x0; x < x1; x++) {
                let n = 0;
                for (let y = y0; y < y1; y++) if (inked(x, y)) n++;
                if (n >= 0.9 * (y1 - y0) && ((inked(x, y0 - 1) && inked(x, y0 - 2)) || (inked(x, y1) && inked(x, y1 + 1)))) columns.push(x);
            }
            // An underline under some of the word's letters ends with them, inside the box: a thin stroke below their
            // baseline (a CJK glyph's bottom stroke stands above it), half an em long or more, blank above most of it.
            // Put back after every box is erased: the next row's box (a romaji line under it) reaches over it too.
            if (size) {
                const em = size * ratio, below = Math.ceil((box.y1 - 0.2 * size + 0.1 * size) * ratio);   // baseline + 0.1 em
                const runs = [];
                for (let y = Math.max(y0, below); y < y1; y++) {
                    let best = null;
                    for (let x = x0, start = -1; x <= x1; x++) {
                        if (x < x1 && inked(x, y)) { if (start < 0) start = x; } else if (start >= 0) {
                            if (!best || x - start > best[1] - best[0]) best = [start, x];
                            start = -1;
                        }
                    }
                    runs.push(best && best[1] - best[0] >= Math.max(4, 0.5 * em) ? best : null);
                }
                for (let k = 0; k < runs.length; k++) {
                    if (!runs[k]) continue;
                    let end = k;
                    while (end + 1 < runs.length && runs[end + 1]) end++;
                    const top = Math.max(y0, below) + k, [a, b] = runs[k];
                    let blank = 0;
                    for (let x = a; x < b; x++) if (!inked(x, top - 1)) blank++;
                    if (end - k + 1 <= Math.max(2, 0.15 * em) && blank >= 0.7 * (b - a)) for (let j = k; j <= end; j++) underlines.push([runs[j][0], top + j - k, runs[j][1] - runs[j][0]]);
                    k = end;
                }
            }
            context.fillStyle = hex(ground);
            if (word?.angle !== undefined) {
                const r = word.angle * Math.PI / 180, u = [Math.cos(r), Math.sin(r)], n = [-Math.sin(r), Math.cos(r)];
                const at = (along, across) => [(word.corner.x + u[0] * along + n[0] * across) * ratio, (word.corner.y + u[1] * along + n[1] * across) * ratio];
                context.save();
                context.beginPath();
                for (const [along, across] of [[-pad, -pad], [word.length + pad, -pad], [word.length + pad, size + pad], [-pad, size + pad]]) context.lineTo(...at(along, across));
                context.clip();
                context.fillRect(x0, y0, x1 - x0, y1 - y0);
                context.restore();
            } else context.fillRect(x0, y0, x1 - x0, y1 - y0);
            for (const y of rows) restore(x0, y, x1 - x0, 1);
            for (const x of columns) restore(x, y0, 1, y1 - y0);
        };
        const underlines = [];
        const restore = (x, y, w, h) => {
            const strip = context.createImageData(w, h);
            for (let r = 0; r < h; r++) strip.data.set(data.subarray(((y + r) * width + x) * 4, ((y + r) * width + x + w) * 4), r * w * 4);
            context.putImageData(strip, x, y);
        };
        // The source's own text (a chart's labels set in a font, not the text layer's) is kept only where the source
        // shows it: the page drawn without its text operations takes away that text's visible ink. A word whose box
        // loses no ink outside the other words' boxes was never seen (a chart's older labels left in it, clipped or
        // with empty glyphs, or drawn under the labels that replaced them: Plays under Steps).
        if (placed.words.some(word => word.native) && OPS) {
            const operators = await page.getOperatorList();
            const texts = textOperations(OPS);
            const bare = createCanvas(width, height);
            let without;
            try {
                const bareContext = bare.getContext('2d');
                await page.render({ canvas: bare, canvasContext: bareContext, viewport: view, background: 'rgb(255,255,255)',
                    operationsFilter: index => !texts.has(operators.fnArray[index]) }).promise;
                without = bareContext.getImageData(0, 0, width, height).data;
            } finally { bare.width = 0; bare.height = 0; }
            const shown = word => {
                const x0 = Math.max(0, Math.floor(word.bbox.x0 * ratio)), y0 = Math.max(0, Math.floor(word.bbox.y0 * ratio));
                const x1 = Math.min(width, Math.ceil(word.bbox.x1 * ratio)), y1 = Math.min(height, Math.ceil(word.bbox.y1 * ratio));
                const covers = placed.words.filter(other => other !== word && bboxOverlaps(other.bbox, word.bbox))
                    .map(other => [other.bbox.x0 * ratio, other.bbox.y0 * ratio, other.bbox.x1 * ratio, other.bbox.y1 * ratio]);
                let open = 0, inked = 0;
                for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
                    if (covers.some(([a, b, c, d]) => x >= a && x < c && y >= b && y < d)) continue;
                    open++;
                    const o = (y * width + x) * 4;
                    if (Math.abs(lumaAt(data, o) - lumaAt(without, o)) >= 40) inked++;
                }
                // (A neighbour's descenders reach into the box: a few pixels are no word.)
                return open >= 0.15 * (x1 - x0) * (y1 - y0) && inked >= Math.max(3, 0.03 * open);
            };
            // A label of only digits and signs (a scale's ticks) is selected and copied but not read, unless a word
            // with letters stands beside it on the same horizontal row (a numbered list marker "1." or standalone year).
            const visibleNative = placed.words.map(word => !word.native || word.furniture ? word : shown(word) ? word : null);
            const letterMates = visibleNative.filter(word => word && !word.furniture && /\p{L}/u.test(word.text));
            const hasLetters = new Set(letterMates);
            const hasLetterMate = word => letterMates.some(other => other !== word &&
                yOverlapShare(word.bbox, other.bbox) >= 0.5 &&
                Math.max(other.bbox.x0 - word.bbox.x1, word.bbox.x0 - other.bbox.x1) <= 2.5 * Math.max(word.size, other.size));
            placed.words = visibleNative.flatMap(word => !word ? [] : !word.native || word.furniture || hasLetters.has(word) || hasLetterMate(word) ? [word]
                : [{ ...word, art: true, furniture: true }]);
        }
        // Words the text layer did not set in its reading order (the source's own labels, the furniture) go where they
        // stand on the page: before the first of the layer's words below them. A selection then runs down the page (a
        // running head after the text took a drag at the foot up to the top of the page).
        const extra = word => word.native || word.furniture;
        const own = placed.words.filter(word => !extra(word));
        const rows = [];   // the extras' rows, each kept whole
        placed.words.forEach((word, k) => {
            if (!extra(word)) return;
            if (rows.length && extra(placed.words[k - 1] || {}) && word.before !== '\n') rows[rows.length - 1].push(word);
            else rows.push([word]);
        });
        if (rows.length) {
            const ordered = [...own];
            const middle = word => bboxCentre(word.bbox).y;
            for (const row of rows.sort((a, b) => a[0].bbox.y0 - b[0].bbox.y0 || a[0].bbox.x0 - b[0].bbox.x0)) {
                const below = ordered.findIndex(word => !extra(word) && middle(word) > middle(row[0]) + 0.3 * row[0].size);
                ordered.splice(below < 0 ? ordered.length : below, 0, { ...row[0], before: '\n' }, ...row.slice(1));
            }
            const first = ordered.find(word => !word.furniture);
            if (first?.before) delete first.before;
            placed.words = ordered;
            placed.text = ordered.filter(word => !word.furniture).map(word => (word.before || '') + word.text).join('');
            placed.runs = [{ type: 'text', text: placed.text, fontScale: 1 }];
        }
        for (const word of placed.words) delete word.native;
        // Lettering far larger than the page's text (a cover's title art) stays the source's drawing; its text is there
        // to be read and selected, unseen.
        const typical = median(placed.words.map(word => word.size));
        for (const word of placed.words) if (word.size > 3 * typical) word.art = true;
        // A word whose box runs on into one of the text layer's pictures from beside it ends at the picture: its box
        // took in the drawing (げんき's took in the Ⅰ badge after it), and stretched over it the word covered it.
        for (const word of recorded ? placed.words : []) {
            const middle = bboxCentre(word.bbox).x;
            for (const pic of recorded) {
                if (yOverlapShare(word.bbox, pic) < 0.5) continue;
                if (pic.x0 > middle && pic.x0 < word.bbox.x1) word.bbox = { ...word.bbox, x1: pic.x0 };
                else if (pic.x1 < middle && pic.x1 > word.bbox.x0) word.bbox = { ...word.bbox, x0: pic.x1 };
            }
        }
        // All colours first: an erased box must not become a neighbour's ground.
        const items = [...placed.words.filter(word => !word.art), ...formulas], pads = items.map(item => item.size ? 0.2 * item.size : 2);
        const found = items.map((item, k) => colours(item.bbox, pads[k]));
        items.forEach((item, k) => { if (found[k] && item.size) item.color = hex(found[k].ink); });
        // (Where the text layer records its pictures, an unread box over one is that picture's, back with its pixels:
        // a cover's logo read as a garbled scrawl, its box over half the page, brought back the title's erased ink.)
        const saved = kept.filter(box => !recorded?.some(pic => bboxOverlaps(box, pic))).map(box => {
            const x0 = Math.max(0, Math.floor(box.x0 * ratio)), y0 = Math.max(0, Math.floor(box.y0 * ratio));
            const x1 = Math.min(width, Math.ceil(box.x1 * ratio)), y1 = Math.min(height, Math.ceil(box.y1 * ratio));
            return x1 > x0 && y1 > y0 ? { x0, y0, patch: context.getImageData(x0, y0, x1 - x0, y1 - y0) } : null;
        }).filter(Boolean);
        // The text layer's own pictures are drawings: a word's box reaching over one (げんき's over its Ⅰ badge) erases none of it.
        const drawn = (recorded || []).map(box => {
            const x0 = Math.max(0, Math.floor(box.x0 * ratio)), y0 = Math.max(0, Math.floor(box.y0 * ratio));
            const x1 = Math.min(width, Math.ceil(box.x1 * ratio)), y1 = Math.min(height, Math.ceil(box.y1 * ratio));
            return x1 > x0 && y1 > y0 ? { x0, y0, patch: context.getImageData(x0, y0, x1 - x0, y1 - y0) } : null;
        }).filter(Boolean);
        items.forEach((item, k) => { if (found[k]) erase(item.bbox, found[k].ground, found[k].pad, item.size, item, found[k].ink); });
        // (Back but for the words drawn over it: their own ink stays erased, the reader's letters stand for it.)
        const boxes = items.filter((item, k) => found[k]).map(({ bbox }) => [bbox.x0 * ratio, bbox.y0 * ratio, bbox.x1 * ratio, bbox.y1 * ratio]);
        for (const { x0, y0, patch } of drawn) {
            const now = context.getImageData(x0, y0, patch.width, patch.height);
            const over = boxes.filter(([a, b, c, d]) => a < x0 + patch.width && c > x0 && b < y0 + patch.height && d > y0);
            for (let y = 0; y < patch.height; y++) for (let x = 0; x < patch.width; x++) {
                if (over.some(([a, b, c, d]) => x0 + x >= a && x0 + x < c && y0 + y >= b && y0 + y < d)) continue;
                const o = (y * patch.width + x) * 4;
                now.data[o] = patch.data[o]; now.data[o + 1] = patch.data[o + 1]; now.data[o + 2] = patch.data[o + 2]; now.data[o + 3] = patch.data[o + 3];
            }
            context.putImageData(now, x0, y0);
        }
        for (const [x, y, w] of underlines) restore(x, y, w, 1);
        for (const { x0, y0, patch } of saved) context.putImageData(patch, x0, y0);
        // A kept box (furigana, a page number, a picture's unread scrawl) is put back around the words, never over
        // their letters: where it meets a word's letter band (baseline up to a CJK glyph's top) that band is cleared
        // again (a scrawl's box spread over a cover's lettering doubled it). Furigana under or over a word stays.
        if (saved.length) {
            items.forEach((item, k) => {
                if (!found[k] || !item.size) return;
                const { x0, x1 } = item.bbox, base = item.vertical ? item.bbox.y1 : item.bbox.y1 - 0.2 * item.size;
                const top = item.vertical ? item.bbox.y0 : Math.max(item.bbox.y0, base - 0.85 * item.size);
                for (const box of kept) {
                    const a = Math.floor(Math.max(x0, box.x0) * ratio), b = Math.floor(Math.max(top, box.y0) * ratio);
                    const c = Math.ceil(Math.min(x1, box.x1) * ratio), d = Math.ceil(Math.min(base, box.y1) * ratio);
                    if (c <= a || d <= b) continue;
                    context.fillStyle = hex(found[k].ground);
                    context.fillRect(a, b, c - a, d - b);
                }
            });
            for (const [x, y, w] of underlines) restore(x, y, w, 1);
        }
        const backdropData = context.getImageData(0, 0, width, height).data;
        placed.pictures = recorded || [];
        const tables = tableGrids(backdropData, width, height, ratio, placed.regions, placed.words);
        if (tables.length) placed.tables = tables;
        placed.backdrop = { imageUrl: await imageUrl(canvas, 1), width, height };
    } finally { canvas.width = 0; canvas.height = 0; }
    return { blocks, canvas: null };
}

/** A page's text running down the page as it is shown (written down: a turned text matrix or a vertical font; or
 * set character by character down a column: a browser's print of vertical CJK), when it is most of the page's text:
 * { down: those items, share }, else null. */
function verticalText(content, viewport) {
    const [a, b, c, d] = viewport.transform;
    const at = item => [a * item.transform[4] + c * item.transform[5], b * item.transform[4] + d * item.transform[5]];
    const items = content.items.filter(item => typeof item.str === 'string' && item.str.trim());
    const down = new Set();
    let chars = 0, all = 0;
    items.forEach((item, k) => {
        const n = item.str.trim().length;
        all += n;
        const size = Math.hypot(item.transform[2], item.transform[3]) * viewport.scale;
        const [x, y] = at(item), next = items[k + 1], [nx, ny] = next ? at(next) : [Infinity, Infinity], previous = items[k - 1];
        const [px, py] = previous ? at(previous) : [Infinity, Infinity];
        if (content.styles?.[item.fontName]?.vertical ||
            Math.abs(b * item.transform[0] + d * item.transform[1]) > Math.abs(a * item.transform[0] + c * item.transform[1]) ||
            (n <= 3 && ((Math.abs(nx - x) < 0.3 * size && ny > y && ny - y < 1.6 * size) || (Math.abs(px - x) < 0.3 * size && y > py && y - py < 1.6 * size)))) {
            down.add(item);
            chars += n;
        }
    });
    return all && chars >= 0.6 * all ? down : null;
}

/** A vertical page's text as the reader reads it: its columns in the page turned 270 degrees (there rows, right to
 * left, top to bottom; each character set upright in that frame so a column is one row), the page's own lines (a
 * running head before them, a folio after) as it stands. */
function verticalBlocks(page, content, viewport, down) {
    const turned = page.getViewport({ scale: viewport.scale, rotation: (viewport.rotation + 270) % 360 });
    const columns = uprightIn(turned, down, viewport);
    const y = item => viewport.transform[1] * item.transform[4] + viewport.transform[3] * item.transform[5] + viewport.transform[5];
    const top = Math.min(...[...down].map(y));
    const across = content.items.filter(item => !down.has(item) && typeof item.str === 'string' && item.str.trim());
    const part = items => nativeBlocks({ ...content, items }, viewport);
    return [...part(across.filter(item => y(item) < top)), ...nativeBlocks({ ...content, items: columns }, turned), ...part(across.filter(item => y(item) >= top))];
}

/** Characters set down a column, each upright on the page, as glyphs upright in the `turned` frame (270 degrees) at
 * their places: there a column is a row. */
function uprightIn(turned, items, viewport) {
    const [a, b, c, d] = turned.transform, det = a * d - b * c;
    return [...items].map(item => {
        const k = Math.hypot(item.transform[2], item.transform[3]) * viewport.scale;
        // inverse(turned linear) x [k 0 0 -k]: upright glyphs at their place in the turned frame (PDF units: / scale).
        const m = [d * k / det, -b * k / det, c * k / det, -a * k / det];
        // PDF.js ends a "line" at every character going down: in the turned frame they continue one row.
        return { ...item, hasEOL: false, transform: [m[0], m[1], m[2], m[3], item.transform[4], item.transform[5]] };
    });
}

/** Text set at an angle on an otherwise level page (a map's turned labels, a line printed up the margin), by the
 * clockwise turn that sets it across: 90 (running up), 180, 270 (running down), and 'column' for CJK characters
 * stacked down a column one by one (a browser's print of a vertical label). Each reads apart, in its own frame. */
function angledText(content, viewport) {
    const [a, b, c, d] = viewport.transform;
    const items = content.items.filter(item => typeof item.str === 'string' && item.str.trim() && !content.styles?.[item.fontName]?.vertical);
    const groups = new Map();
    const add = (key, item) => (groups.get(key) || groups.set(key, new Set()).get(key)).add(item);
    const at = item => [a * item.transform[4] + c * item.transform[5], b * item.transform[4] + d * item.transform[5]];
    items.forEach((item, k) => {
        const [t0, t1] = item.transform, dx = a * t0 + c * t1, dy = b * t0 + d * t1;
        if (dy > Math.abs(dx)) add(270, item);
        else if (-dy > Math.abs(dx)) add(90, item);
        else if (-dx > Math.abs(dy)) add(180, item);
        else {
            // One CJK character right above the next, a character's height apart (a table's rows stand further apart).
            const next = items[k + 1], size = Math.hypot(t0, t1) * viewport.scale;
            if (!next || !/^\p{Script=Han}$|^[\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(item.str.trim()) || next.str.trim().length !== 1) return;
            const [x, y] = at(item), [nx, ny] = at(next);
            if (Math.abs(nx - x) < 0.3 * size && ny - y > 0.8 * size && ny - y < 1.3 * size) { add('column', item); add('column', next); }
        }
    });
    return groups;
}

/** A page whose text mostly runs up (the page set sideways) or right to left upside down, as it is shown: { angle: the
 * clockwise turn that sets it across (90, 180), items: those items }, else null. (Text running down is verticalText's.) */
function turnedText(content, viewport) {
    const [a, b, c, d] = viewport.transform;
    const items = content.items.filter(item => typeof item.str === 'string' && item.str.trim());
    const ways = { 90: new Set(), 180: new Set() };
    let all = 0;
    for (const item of items) {
        const n = item.str.trim().length, [t0, t1] = item.transform;
        const dx = a * t0 + c * t1, dy = b * t0 + d * t1;   // the direction its text runs on the page as shown
        all += n;
        if (-dy > Math.abs(dx)) ways[90].add(item);
        else if (-dx > Math.abs(dy)) ways[180].add(item);
    }
    const count = set => [...set].reduce((sum, item) => sum + item.str.trim().length, 0);
    for (const angle of [90, 180]) if (all && count(ways[angle]) >= 0.6 * all) return { angle, items: ways[angle] };
    return null;
}

/** A sideways or upside-down page's text read in the page turned to set it across; the rest (a running head printed
 * upright) as the page stands, after it. */
function turnedBlocks(page, content, viewport, { angle, items }) {
    const turned = page.getViewport({ scale: viewport.scale, rotation: (viewport.rotation + angle) % 360 });
    const rest = content.items.filter(item => !items.has(item) && typeof item.str === 'string' && item.str.trim());
    return [...nativeBlocks({ ...content, items: [...items] }, turned), ...(rest.length ? nativeBlocks({ ...content, items: rest }, viewport) : [])];
}

/** Extract native text and source-rendered illustrations without invoking OCR.
 * The caller owns the returned full-page canvas; temporary crops are released here.
 */
export async function extractNativePdfPage(page, pdfDocument, { OPS, viewport, createCanvas, imageUrl }) {
    const content = await nativeTextContent(page);
    // What the reader's own text layer already knows: its paragraphs, headings and formulas (with LaTeX at the
    // highest level), and its pagination furniture (running heads, page numbers), which is left out.
    const structure = await readerStructure(page, pdfDocument);
    let furniture = [];
    if (structure.size) {
        const artifacts = content.items.filter(item => item.artifact);
        content.items = content.items.filter(item => !item.artifact);
        for (const item of content.items) {
            const known = structure.get(item.markedContent);
            if (known?.block) item.block = known.block;
            if (known?.formula) item.formula = known.formula;
        }
        // A reader text layer knows where each word stands: its page is drawn as the source lays it out. Drawn-only
        // artifacts (furigana/ruby, code wrap arrows, picture ticks) stay in the source backdrop; pagination furniture
        // (running heads, page numbers) is erased and drawn in the reader's font while staying out of read-aloud.
        const placed = placedPage(content, viewport);
        if (placed) {
            const recorded = (await readerPictures(page, pdfDocument))
                ?.map(rect => clampBbox(transformRect(rect, viewport.transform), viewport.width, viewport.height))
                .filter(box => box.x1 > box.x0 && box.y1 > box.y0) || null;
            const drawnArtifact = (box, ruby, str = '') => Boolean(ruby) || /^[↩↪←→]$/u.test(str.trim()) ||
                Boolean(box && recorded?.some(pic => bboxOverlaps(box, pic)));
            const kept = artifacts.map(item => ({ item, box: itemGeometry(item, viewport, {})?.bbox }))
                .filter(({ item, box }) => box && drawnArtifact(box, item.ruby, item.str))
                .map(({ box }) => box);
            // Pagination furniture (running heads, page numbers) renders visibly in the reader's font (no `art: true`)
            // while keeping `furniture: true` so TTS and Edge Read Aloud skip it; ruby readings and picture artifacts
            // stay `art: true` over the source backdrop. Code wrap arrows (↩, ↪) stay only in the drawing.
            const furniture = artifacts.length ? placedPage({ ...content, items: artifacts.filter(item => !/^[↩↪←→]$/u.test(item.str.trim())) }, viewport)?.[0]?.words || [] : [];
            furniture.forEach((word, k) => {
                const { native, before, ...rest } = word;
                const gap = k ? before : placed[0].words.length ? '\n' : undefined;
                const art = drawnArtifact(word.bbox, word.ruby);
                placed[0].words.push({ ...rest, ...(gap ? { before: gap } : {}), ...(art ? { art: true } : {}), furniture: true });
            });
            return placedSource(page, viewport, placed, createCanvas, imageUrl, kept, OPS, recorded);
        }
        // Left out of the text, its rows still cover their own glyph ink (no figure).
        furniture = nativeBlocks({ ...content, items: artifacts }, viewport)
            .flatMap(block => blockGeometry(block)?.lines.map(line => ({ ...line.bbox, text: true })) || []);
    }
    const paginationItems = structure.size || (pdfDocument && await isReaderTextLayer(pdfDocument))
        ? new Set() : await detectNativePaginationItems(page, pdfDocument, content);
    const bodyContent = paginationItems.size
        ? { ...content, items: content.items.filter(item => !paginationItems.has(item)) } : content;
    const links = await nativePdfLinks(page, pdfDocument, viewport);
    const textBlocks = nativeBlocks(bodyContent, viewport, links);
    let paginationBlocks = [];
    if (paginationItems.size) {
        const rawPagination = nativeBlocks({ ...content, items: [...paginationItems] }, viewport, links);
        const bodyRef = textBlocks.map(block => blockGeometry(block)?.reference).find(ref => ref > 0) || 0;
        const bodyBoxes = textBlocks.filter(block => block.type === 'text' && block.bbox);
        const spanLeft = bodyBoxes.length ? Math.min(...bodyBoxes.map(block => block.bbox.x0)) : 0;
        const spanRight = bodyBoxes.length ? Math.max(...bodyBoxes.map(block => block.bbox.x1)) : viewport.width;
        const span = spanRight - spanLeft;
        paginationBlocks = rawPagination.map(block => {
            const ownRef = blockGeometry(block)?.reference || 0;
            const ratio = bodyRef && ownRef ? ownRef / bodyRef : 1;
            const runs = ratio === 1 ? block.runs : block.runs.map(run =>
                run.type === 'text' ? { ...run, fontScale: Math.round(Math.min(3, Math.max(0.5, run.fontScale * ratio)) * 1000) / 1000 } : run);
            const text = runs.filter(run => run.type === 'text').map(run => run.text).join('');
            const { space: _space, ...clean } = block;
            let align = clean.align;
            if (!align && !clean.dir && span > 0 && clean.bbox) {
                const bw = clean.bbox.x1 - clean.bbox.x0;
                const bh = Math.max(1, clean.bbox.y1 - clean.bbox.y0);
                const leftGap = clean.bbox.x0 - spanLeft;
                const rightGap = spanRight - clean.bbox.x1;
                const mid = (clean.bbox.x0 + clean.bbox.x1) / 2;
                if (bw < 0.75 * span) {
                    if (Math.abs(rightGap) <= Math.max(2 * bh, 0.08 * span) && leftGap > 0.35 * span && leftGap > 3 * Math.max(0, rightGap)) {
                        align = 'right';
                    } else if (Math.abs(mid - (spanLeft + spanRight) / 2) <= Math.max(bh, 0.06 * span) && leftGap > 2 * bh && rightGap > 2 * bh) {
                        align = 'center';
                    }
                }
            }
            return { ...clean, ...(align ? { align } : {}), runs, text, furniture: true };
        });
        furniture.push(...rawPagination.flatMap(block => blockGeometry(block)?.lines.map(line => ({ ...line.bbox, text: true })) || []));
    }
    const topFurniture = paginationBlocks.filter(block => (block.bbox.y0 + block.bbox.y1) / 2 < viewport.height / 2);
    const bottomFurniture = paginationBlocks.filter(block => (block.bbox.y0 + block.bbox.y1) / 2 >= viewport.height / 2);
    const withFurniture = body => paginationBlocks.length ? [...topFurniture, ...body, ...bottomFurniture] : body;
    // A page set in vertical CJK columns reads column by column (verticalBlocks), a page set sideways or upside down
    // in the frame that sets its lines across (turnedBlocks); their figures stay as the page stands, after the text,
    // and their links are not kept.
    const down = verticalText(bodyContent, viewport), turn = down ? null : turnedText(bodyContent, viewport);
    // On a level page, text set at an angle reads after the page's rows, each in the frame that sets it across; a
    // figure's own (inside its crop) stays the picture's.
    const angled = down || turn ? new Map() : angledText(bodyContent, viewport);
    const level = angled.size ? { ...bodyContent, items: bodyContent.items.filter(item => ![...angled.values()].some(set => set.has(item))) } : bodyContent;
    const angledBlocks = figures => [...angled].flatMap(([key, set]) => {
        const items = [...set].filter(item => {
            const box = itemGeometry(item, viewport, content.styles?.[item.fontName] || {})?.bbox;
            return box && !figures.some(({ bbox }) => bboxOverlapArea(box, bbox) >= 0.6 * bboxArea(box));
        });
        if (!items.length) return [];
        const turned = page.getViewport({ scale: viewport.scale, rotation: (viewport.rotation + (key === 'column' ? 270 : key)) % 360 });
        return nativeBlocks({ ...content, items: key === 'column' ? uprightIn(turned, items, viewport) : items }, turned);
    });
    const read = (figures = [], rules = []) => withFurniture(down ? [...verticalBlocks(page, bodyContent, viewport, down), ...figures]
        : turn ? [...turnedBlocks(page, bodyContent, viewport, turn), ...figures]
            : [...(figures.length || rules.length || angled.size ? nativeBlocks(level, viewport, links, figures, rules) : textBlocks), ...angledBlocks(figures)]);
    const operators = await page.getOperatorList();
    const graphics = graphicsOperations(OPS);
    if (!operators.fnArray.some(operation => graphics.has(operation))) return { blocks: read(), canvas: null };
    const width = Math.max(1, Math.ceil(viewport.width));
    const height = Math.max(1, Math.ceil(viewport.height));
    let canvas = createCanvas(width, height);
    let retained = false;
    try {
        // Painting the glyphs is half of a text page's time, and many text pages draw a little besides their text
        // (a background, a head rule, a frame, link underlines) that is no figure. What is drawn is known from the
        // drawing operations' recorded boxes, which do not depend on the text: a page with few drawing operations
        // and no image is first drawn without its text, and gets its picture only when something on it may be a
        // figure. (A diagram's many paths would only be drawn twice; text used as a clip changes what the drawing
        // after it covers: those pages are drawn whole at once, as before.)
        const images = imageOperations(OPS), texts = textOperations(OPS);
        const bare = operators.fnArray.some(operation => texts.has(operation)) &&
            operators.fnArray.reduce((count, operation) => count + graphics.has(operation), 0) <= 32 &&
            !operators.fnArray.some((operation, index) => images.has(operation) ||
                operation === OPS.setTextRenderingMode && operators.argsArray[index]?.[0] >= 4);
        const draw = textless => page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport, recordOperations: true,
            background: 'rgb(255,255,255)', ...(textless ? { operationsFilter: index => !texts.has(operators.fnArray[index]) } : {}) }).promise;
        await draw(bare);
        // Text rows: a paragraph's rows (or a row wider than most of the column) are body text, never a label.
        // (A display formula's number is kept with the formula.)
        const rows = textBlocks.filter(block => block.type !== 'image').flatMap(block => {
            const lines = blockGeometry(block)?.lines || [];
            return lines.map(line => ({ bbox: line.bbox, text: (line.parts || []).map(part => part.text).join('').trim(), parts: line.parts || [],
                // A text layer's heading is never a label either; centered display blocks (title/translator lines) are not prose margins.
                body: (!block.align && lines.length > 1) || /^H\d?$/u.test(line.block?.role || ''),
                blockWidth: block.bbox.x1 - block.bbox.x0, mono: line.mono }));
        });
        const paragraphRows = rows.filter(row => row.body);
        const proseColumn = paragraphRows.length ? { x0: Math.min(...paragraphRows.map(row => row.bbox.x0)), x1: Math.max(...paragraphRows.map(row => row.bbox.x1)) } : null;
        const column = proseColumn || (rows.length ? { x0: Math.min(...rows.map(row => row.bbox.x0)), x1: Math.max(...rows.map(row => row.bbox.x1)) } : null);
        // A stack of two short rows beside a drawing ("reward" over "Rt") is a label, not a paragraph.
        for (const row of rows) if (row.body && column && row.blockWidth < 0.4 * (column.x1 - column.x0)) row.body = false;
        const bodyRows = rows.filter(row => row.body);
        // The height of a row of running text (code listings are often set smaller).
        const prose = bodyRows.filter(row => !row.mono);
        const rowHeight = median((prose.length ? prose : bodyRows.length ? bodyRows : rows).map(row => row.bbox.y1 - row.bbox.y0)) || 12 * viewport.scale;
        for (const row of rows) {
            row.caption = CAPTION_LINE.test(row.text);
            // A wide row, or a sentence or a bold heading ("4. Glossary") starting at the column's edge, is body text too
            // (or further out: a heading over a list, whose items alone may make the page's paragraphs).
            const atEdge = column && row.bbox.x0 - column.x0 <= 0.5 * rowHeight;
            const bold = row.parts.some(part => part.text.trim()) && row.parts.every(part => !part.text.trim() || part.fontWeight >= 600);
            if (column && (row.bbox.x1 - row.bbox.x0 >= 0.6 * (column.x1 - column.x0) ||
                atEdge && (row.text.split(/\s+/u).length >= 3 || bold))) row.body = true;
        }
        // Text item boxes (not paragraph boxes): a fill counts as glyph ink only on the row of the text over it.
        const textBoxes = [...rows.map(row => ({ ...row.bbox, text: true })), ...furniture, ...textBlocks.filter(block => block.type === 'math').map(block => ({ ...block.bbox, text: true }))];
        const thinX = viewport.scale * 3 + Math.ceil(width / 128), thinY = viewport.scale * 3 + Math.ceil(height / 128);
        // A formula's reach: a fraction's or a limit's row the reading left out still lies within about a row of it.
        const formulaBoxes = textBlocks.filter(block => block.type === 'math' || block.kind === 'formula')
            .map(({ bbox }) => ({ ...bbox, y0: bbox.y0 - 0.7 * rowHeight, y1: bbox.y1 + 0.7 * rowHeight }));
        const pieces = graphicPieces(page, operators, OPS, viewport, width, height, textBlocks.length > 0 || paginationBlocks.length > 0, textBoxes, rows, formulaBoxes);
        const seeds = [], connectors = [];
        const candidates = [];
        for (const drawing of drawings(pieces, Math.max(1, viewport.scale * 2))) {
            if (drawing.hasImage && drawing.x1 - drawing.x0 >= width * 0.8 && drawing.y1 - drawing.y0 >= height * 0.8 &&
                textBoxes.some(text => bboxOverlaps(text, drawing))) {
                const scan = scanFigures(canvas, drawing, textBoxes, viewport.scale);
                candidates.push(...scan.figures.filter(figure => !formulaBoxes.some(formula => figure.x0 >= formula.x0 && figure.x1 <= formula.x1 &&
                    figure.y0 >= formula.y0 && figure.y1 <= formula.y1)));
                connectors.push(...scan.rules);
                continue;
            }
            if (isFrame(drawing, rows, thinX, thinY)) continue;
            // Isolated hairlines and small marks are no figure of their own; near one they belong to it. A tall rule with
            // short rows close on both sides is a table's column rule: the table is shown as its source picture.
            if (drawing.x1 - drawing.x0 <= thinX || drawing.y1 - drawing.y0 <= thinY) {
                const cells = side => rows.some(row => !row.caption && row.bbox.x1 - row.bbox.x0 < 0.6 * (column ? column.x1 - column.x0 : width) &&
                    row.bbox.y0 < drawing.y1 && row.bbox.y1 > drawing.y0 &&
                    (side < 0 ? drawing.x0 - row.bbox.x1 : row.bbox.x0 - drawing.x1) >= -thinX && (side < 0 ? drawing.x0 - row.bbox.x1 : row.bbox.x0 - drawing.x1) <= 1.5 * rowHeight);
                if (drawing.y1 - drawing.y0 >= 3 * rowHeight && drawing.x1 - drawing.x0 <= thinX && cells(-1) && cells(1)) {
                    // The table: the short rows beside the rule (its header just above it), chained left and right.
                    const band = rows.filter(row => !row.caption && row.bbox.x1 - row.bbox.x0 < 0.6 * (column ? column.x1 - column.x0 : width) &&
                        (row.bbox.y0 + row.bbox.y1) / 2 >= drawing.y0 - 1.2 * rowHeight && (row.bbox.y0 + row.bbox.y1) / 2 <= drawing.y1 + 0.5 * rowHeight);
                    let table = { x0: drawing.x0, y0: drawing.y0, x1: drawing.x1, y1: drawing.y1 };
                    for (let grown = true; grown;) {
                        grown = false;
                        for (const row of band) {
                            if (row.bbox.x0 >= table.x0 && row.bbox.x1 <= table.x1 && row.bbox.y0 >= table.y0 && row.bbox.y1 <= table.y1) continue;
                            if (row.bbox.x0 > table.x1 + 2 * rowHeight || row.bbox.x1 < table.x0 - 2 * rowHeight) continue;
                            table = bboxUnion(table, row.bbox);
                            grown = true;
                        }
                    }
                    seeds.push({ ...table, hasImage: false });
                } else connectors.push(drawing);
                continue;
            }
            if (!drawing.hasImage && links.some(link => bboxOverlaps(link.bbox, drawing))) continue;
            candidates.push(drawing);
        }
        const standaloneRulesOf = (used) => {
            const colWidth = column ? column.x1 - column.x0 : width;
            const found = [];
            for (const rule of connectors) {
                if (used.has(rule)) continue;
                const rw = rule.x1 - rule.x0, rh = rule.y1 - rule.y0;
                if (rh > thinY || rw < Math.max(4 * rowHeight, 0.15 * colWidth)) continue;
                if (links.some(link => bboxOverlaps(link.bbox, rule))) continue;
                if (column && (rule.x1 <= column.x0 || rule.x0 >= column.x1)) continue;
                const touchesText = textBoxes.some(tb =>
                    rule.y0 >= tb.y0 - 0.15 * (tb.y1 - tb.y0) && rule.y1 <= tb.y1 + 0.25 * (tb.y1 - tb.y0) &&
                    Math.min(rule.x1, tb.x1) > Math.max(rule.x0, tb.x0));
                if (touchesText) continue;
                const hasAbove = rows.some(r => r.bbox.y1 <= rule.y0);
                const hasBelow = rows.some(r => r.bbox.y0 >= rule.y1);
                if (!hasAbove || !hasBelow) continue;
                const box = { x0: Math.round(rule.x0), y0: Math.round(rule.y0), x1: Math.round(rule.x1), y1: Math.max(Math.round(rule.y0) + 1, Math.round(rule.y1)) };
                if (found.some(prev => Math.abs(prev.bbox.y0 - box.y0) <= thinY && Math.min(prev.bbox.x1, box.x1) > Math.max(prev.bbox.x0, box.x0))) continue;
                const fitCol = proseColumn && box.x0 >= proseColumn.x0 - rowHeight && box.x1 <= proseColumn.x1 + rowHeight ? proseColumn : null;
                found.push({ type: 'rule', bbox: box, pageWidth: width, ...(fitCol ? { column: fitCol } : {}) });
            }
            return found;
        };
        if (bare) {
            // Only rules, frames and backgrounds (no pixel was looked at so far): the page is its text (plus any standalone divider rules).
            if (!candidates.length && !seeds.length) return { blocks: read([], standaloneRulesOf(new Set())), canvas: null };
            canvas.width = 0; canvas.height = 0;
            canvas = createCanvas(width, height);
            await draw(false);
        }
        for (const candidate of candidates) {
            // Other drawings inside a region are masked when judging whether the region itself only frames text.
            const others = candidates.filter(other => other !== candidate && bboxOverlaps(other, candidate));
            const drawing = regionInk(canvas, candidate, [...textBoxes, ...others]);
            if (textContainer(candidate, textBoxes, drawing)) continue;
            // Nothing drawn outside the text rows, or a drawing no bigger than a letter on a text row, is that
            // row's ink (a drawn underscore or rule piece).
            const box = drawing.box;
            // Scans may store the dot leaders of several contents entries as one transparent bitmap. Only
            // discard that image when masking the entries themselves leaves no independent picture ink.
            if (!box) {
                if (!candidate.hasImage) continue;
                const entries = rows.filter(row => row.parts.some(part => part.tocNumber) && bboxOverlaps(row.bbox, candidate));
                if (entries.length && !regionInk(canvas, candidate, entries.map(row => ({ ...row.bbox, text: true }))).box) continue;
            }
            if (!candidate.hasImage && rows.some(({ bbox }) => {
                const rh = bbox.y1 - bbox.y0;
                return box.y1 - box.y0 <= 1.2 * rh && box.x1 - box.x0 <= 4 * rh && box.x0 >= bbox.x0 - rh && box.x1 <= bbox.x1 + rh &&
                    box.y0 >= bbox.y0 - 0.5 * rh && box.y1 <= bbox.y1 + 0.5 * rh;
            })) continue;
            // What is drawn beside the text may be only a rule (a listing's caption bar): a connector, no figure.
            if (!candidate.hasImage && (box.x1 - box.x0 <= thinX || box.y1 - box.y0 <= thinY)) connectors.push({ ...box, hasImage: false });
            else seeds.push(candidate.hasImage ? candidate : { ...box, hasImage: false });
        }
        // A drawing's crop keeps a little room around its ink and labels (a label's text box can be narrower than its
        // glyphs); a source image is cropped exactly.
        const usedConnectors = new Set();
        const regions = figureZones(seeds, connectors, rows, rowHeight, usedConnectors).map(zone => {
            const pad = zone.hasImage ? 0 : Math.max(1, Math.round(0.2 * rowHeight));
            return { x0: Math.max(0, Math.floor(zone.box.x0) - pad), y0: Math.max(0, Math.floor(zone.box.y0) - pad),
            x1: Math.min(width, Math.ceil(zone.box.x1) + pad), y1: Math.min(height, Math.ceil(zone.box.y1) + pad),
            rows: [...zone.rows].sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0).filter(row => row.text) };
        }).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
        const figures = [];
        for (const bbox of regions) {
            const crop = createCanvas(bbox.x1 - bbox.x0, bbox.y1 - bbox.y0);
            try {
                crop.getContext('2d').drawImage(canvas, bbox.x0, bbox.y0, crop.width, crop.height,
                    0, 0, crop.width, crop.height);
                const { rows: labels, ...box } = bbox;
                // Its labels stand over the picture where the source sets them, to select and copy row by row.
                const round = value => Math.round(value * 10) / 10;
                const words = labels.flatMap((row, r) => row.parts.filter(part => part.text.trim()).map((part, k) => ({
                    text: part.text.trim(), size: round(part.size), before: k ? (/^\s/u.test(part.text) ? ' ' : '') : r ? '\n' : '',
                    bbox: { x0: round(part.bbox.x0), y0: round(part.bbox.y0), x1: round(part.bbox.x1), y1: round(part.bbox.y1) } })));
                const figureColumn = proseColumn && box.x0 >= proseColumn.x0 - rowHeight && box.x1 <= proseColumn.x1 + rowHeight ? proseColumn : null;
                figures.push({ type: 'image', kind: 'figure', bbox: box, width: crop.width, height: crop.height,
                    pageWidth: width, ...(figureColumn ? { column: figureColumn } : {}), imageUrl: await imageUrl(crop, figures.length + 1),
                    alt: `PDF sayfa ${page.pageNumber} görseli ${figures.length + 1}` + (labels.length ? `: ${labels.map(row => row.text).join(', ')}` : ''),
                    ...(words.length ? { words } : {}) });
            } finally { crop.width = 0; crop.height = 0; }
        }
        const standaloneRules = standaloneRulesOf(usedConnectors);
        if (!figures.length) return { blocks: read([], standaloneRules), canvas: null };
        const blocks = read(figures, standaloneRules);
        retained = true;
        return { blocks, canvas };
    } finally {
        if (!retained) { canvas.width = 0; canvas.height = 0; }
    }
}
