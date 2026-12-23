// Shared runtime for the text-layer pipeline: canvas (@napi-rs/canvas), PDF.js, bundled fonts, box geometry.
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
import { canvasModule, loadPdfjs, openPdfDocument } from '../pdfjs-runtime.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
// Liberation (metric-compatible with Times, Arial, Courier) for the text and shape references; DejaVu Sans for
// symbols Liberation lacks (hooked arrows, ≐, ⋯). Both are bundled with their licences.
export const FONT_DIR = process.env.TEXT_LAYER_FONT_DIR || path.join(HERE, 'fonts');
export const SYMBOL_FONT = process.env.TEXT_LAYER_SYMBOL_FONT || path.join(FONT_DIR, 'DejaVuSans.ttf');
export const requirePackage = name => require(name);

export { canvasModule, loadPdfjs };
export async function openPdf(bytes) {
    const { document } = await openPdfDocument(bytes, { fontExtraProperties: true });
    return document;
}

export const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
export const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
export const invert = ([a, b, c, d, e, f]) => {
    const det = a * d - b * c;
    return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
};
/** The page as it stands (`rotation`) turned further by `angle` degrees (clockwise as shown: a page scanned askew drawn
 * level) about its centre, in a frame holding all of it: { transform (PDF space -> frame points at scale 1), width,
 * height, rotation, angle, turn (the turn after the page's own viewport, or null) }. */
export function pageFrame(page, rotation = page.rotate, angle = 0) {
    const base = page.getViewport({ scale: 1, rotation });
    if (!angle) return { transform: base.transform, width: base.width, height: base.height, rotation, angle: 0, turn: null };
    const r = angle * Math.PI / 180, cos = Math.cos(r), sin = Math.sin(r);
    const width = Math.abs(base.width * cos) + Math.abs(base.height * sin), height = Math.abs(base.width * sin) + Math.abs(base.height * cos);
    const turn = [cos, sin, -sin, cos, width / 2 - (cos * base.width - sin * base.height) / 2, height / 2 - (sin * base.width + cos * base.height) / 2];
    return { transform: mul(turn, base.transform), width, height, rotation, angle, turn };
}
/** A frame turned back by `angle` degrees about `origin` (frame points): what a line set at that angle lies level in. */
export function lineTurn(angle, [ox, oy]) {
    const r = angle * Math.PI / 180, cos = Math.cos(r), sin = Math.sin(r);
    return [cos, -sin, sin, cos, ox - (cos * ox + sin * oy), oy + sin * ox - cos * oy];
}
export const median = values => {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
export const union = (a, b) => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) });
export const area = b => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
export const intersection = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
export const xOverlap = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
export const yOverlap = (a, b) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);

export function pointsBounds(points) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of points) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
    }
    return [x0, y0, x1, y1];
}
export const transformBox = (transform, { x0, y0, x1, y1 }) =>
    pointsBounds([[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => apply(transform, x, y)));
export const centerIn = (box, region, pad = 1) => {
    const x = (box.x0 + box.x1) / 2, y = (box.y0 + box.y1) / 2;
    return x >= region.x0 - pad && x <= region.x1 + pad && y >= region.y0 - pad && y <= region.y1 + pad;
};
export const smallestRegion = (regions, box, pad = 1) =>
    (regions || []).filter(r => centerIn(box, r.bbox, pad)).sort((a, b) => area(a.bbox) - area(b.bbox))[0] || null;

export const CJK_TEXT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
export const CJK_IDEOGRAPH = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
export const foldFullwidth = text => text.replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));

export async function cropPng(source, x0, y0, x1, y1) {
    x0 = Math.max(0, Math.floor(x0));
    y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(source.width, Math.ceil(x1));
    y1 = Math.min(source.height, Math.ceil(y1));
    const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
    const canvas = canvasModule.createCanvas(w, h);
    try {
        canvas.getContext('2d').drawImage(source, x0, y0, w, h, 0, 0, w, h);
        return await canvas.encode('png');
    } finally {
        canvas.width = 0;
        canvas.height = 0;
    }
}
