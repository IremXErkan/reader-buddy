// Aligning line readings with exact source glyphs; consensus over glyph shapes; words, spaces and
// typography from geometry. Works for vector glyphs and scanned ink alike (glyph.parts).
import path from 'path';
import { canvasModule, CJK_IDEOGRAPH, CJK_TEXT, foldFullwidth, median, FONT_DIR, SYMBOL_FONT } from './common.mjs';
import { drawGlyph, scratchContext } from './draw.mjs';
import { SYMBOLS as MATH_SYMBOLS } from './formulas.mjs';

const FACES = [];
for (const family of ['Serif', 'Sans', 'Mono']) {
    for (const style of ['Regular', 'Bold', 'Italic', 'BoldItalic']) {
        const alias = `Ref${family}${style}`;
        canvasModule.GlobalFonts.registerFromPath(path.join(FONT_DIR, `Liberation${family}-${style}.ttf`), alias);
        FACES.push({ id: `${family.toLowerCase()}-${style.toLowerCase()}`, family: family.toLowerCase(), style, alias });
    }
}
// Symbols missing from Liberation (hooked arrows) are compared with a symbol font's drawings.
canvasModule.GlobalFonts.registerFromPath(SYMBOL_FONT, 'RefSymbol');
const SYMBOL_FACE = { id: 'symbol', family: 'symbol', style: 'Regular', alias: 'RefSymbol' };
const SYMBOL_GROUPS = [['→', '↪', '⇒', '↦', '⟶'], ['←', '↩', '⇐', '↤', '⟵'], ['•', '●', '∙', '◦']];
const MONO_ADVANCE = 0.6;   // Courier / Liberation Mono advance width per em
const WORD_GAP_EM = 0.17;   // default word-gap threshold for proportional text
const R = 6;                // raster pixels per point for shape work
const isWordChar = text => /^[\p{L}\p{N}]+$/u.test(text || '');

// ---------- OCR text normalization (format artifacts only; never new words) ----------
const LATEX = { circ: '∘', bullet: '•', cdot: '·', hookrightarrow: '↪', hookleftarrow: '↩', rightarrow: '→', leftarrow: '←',
    to: '→', gets: '←', Rightarrow: '⇒', Leftarrow: '⇐', leftrightarrow: '↔', uparrow: '↑', downarrow: '↓', times: '×', div: '÷',
    pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡', infty: '∞', ldots: '…',
    dots: '…', cdots: '⋯', vdots: '⋮', prime: '′', degree: '°', sim: '∼', ast: '∗', star: '⋆', lt: '<', gt: '>', vert: '|', mid: '|',
    langle: '⟨', rangle: '⟩', backslash: '\\', '_': '_', '{': '{', '}': '}', '$': '$', '%': '%', '&': '&', '#': '#', minus: '−' };
// Structure-only commands leave their arguments' characters: those are what the glyphs show.
const STRUCTURE = new Set(['frac', 'dfrac', 'tfrac', 'cfrac', 'sqrt', 'hat', 'widehat', 'bar', 'overline', 'underline', 'tilde', 'widetilde',
    'vec', 'dot', 'ddot', 'check', 'breve', 'acute', 'grave', 'underset', 'overset', 'stackrel', 'begin', 'end', 'array', 'limits', 'nolimits']);
function unlatex(math, where, notes) {
    // Any font/markup command around an argument keeps just the argument (\mathrm{p}, \mathbb{W}, \operatorname*{argmax}).
    // Escaped "_", "{" and "}" are drawn characters; they survive the removal of script markers and groups.
    let text = math.replace(/\\(?:text|math|operatorname|boldsymbol)[A-Za-z]*\*?\s*\{([^{}]*)\}/g, '$1')
        .replace(/\\_/g, '\uE002').replace(/\\(?:lbrace|\{)/g, '\uE003').replace(/\\(?:rbrace|\})/g, '\uE004');
    text = text.replace(/\\([A-Za-z]+|[_{}$%&#,;:!|])/g, (whole, name) => {
        if (LATEX[name] !== undefined) return LATEX[name];
        if (MATH_SYMBOLS[name] !== undefined) return MATH_SYMBOLS[name].trim() || (/^[,;:!]$/.test(name) ? '' : MATH_SYMBOLS[name]);
        if (STRUCTURE.has(name)) return '';
        notes.push(`${where}: unknown LaTeX command ${whole} kept as text`);
        return name;
    });
    // Script markers are layout: "R_{i}" is drawn as R and a small i (and typeset PDFs extract it as "Ri").
    return text.replace(/[{}]/g, '').replace(/[_^]/g, '').replace(/\uE002/g, '_').replace(/\uE003/g, '{').replace(/\uE004/g, '}')
        .replace(/\s+/g, ' ').trim();
}
function normalize(raw, where, notes = []) {
    // Only real HTML markup is removed: "<options>" in a command synopsis is source text.
    let text = raw.replace(/<\/?(?:b|i|u|em|strong|sup|sub|br|span|div|p|table|thead|tbody|tr|td|th)(?:\s[^>]*)?\/?>/gi, '')
        .replace(/^#{1,6}\s+/, '').replace(/\*\*(.+?)\*\*/g, '$1');
    // Math envelopes around a command or a lone symbol become their Unicode characters. GLM-OCR writes
    // inline code flags as math ("$-\mathrm{L}$"); a short envelope with LaTeX inside is unwrapped, while a
    // shell prompt "$ chmod ..." (no LaTeX inside) stays as it is.
    text = text.replace(/\\\((.+?)\\\)|\$\s*([^$]{1,200}?)\s*\$/g, (whole, a, b) => {
        const inner = a ?? b;
        if (a === undefined && !/\\[A-Za-z]|[\^_]\{/.test(inner) && !/^[^\s\w]{1,3}$/.test(inner)) return whole;
        return unlatex(inner, where, notes);
    });
    // A fenced block is formatting: its body is the text, and "```markdown\n\n```" means nothing was read.
    text = text.replace(/^\s*```[A-Za-z0-9_+-]*[ \t]*\n?([\s\S]*?)\n?```\s*$/, '$1');
    // Left-over commands outside any envelope ("-\mathrm{L}" with a lost "$").
    text = text.replace(/\\(?:text|math|operatorname|boldsymbol)[A-Za-z]*\s*\{([^{}]*)\}\$?/g, '$1')
        .replace(/\^\{([^{}]*)\}/g, '$1').replace(/_\{([^{}]*)\}/g, '$1');
    // Full-width punctuation ("）", "，") in Latin text is the recognizer's habit, not the source's ASCII glyph; in
    // Chinese or Japanese text it is the source's own.
    if (CJK_TEXT.test(text)) return text.trim();
    return foldFullwidth(text).replace(/　/g, ' ').trim();
}

// ---------- rasters, IoU and reference-font shapes ----------
function popcnt32(v) {
    v -= (v >>> 1) & 0x55555555;
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
function packRaster(r) {
    let ink = 0;
    if (r.w <= 32) {
        const words = new Uint32Array(r.h);
        for (let y = 0; y < r.h; y++) {
            const row = y * r.w;
            let word = 0;
            for (let x = 0; x < r.w; x++) if (r.bits[row + x]) { word |= 1 << x; ink++; }
            words[y] = word;
        }
        r.words = words;
    } else {
        for (let p = 0; p < r.bits.length; p++) ink += r.bits[p];
    }
    r.ink = ink;
    return r;
}
// The canvas library frees each read-back pixel buffer (~16 KB) only after the event loop turns.
let readBacks = 0;
async function flushReadBacks() {
    if (readBacks >= 2000) { readBacks = 0; await new Promise(setImmediate); }
}
function rasterize(glyph, { width, height, mirror = false } = {}) {
    const gw = glyph.bbox.x1 - glyph.bbox.x0, gh = glyph.bbox.y1 - glyph.bbox.y0;
    const w = width ?? Math.max(1, Math.ceil(gw * R) + 2), h = height ?? Math.max(1, Math.ceil(gh * R) + 2);
    const scale = width ? Math.min((w - 2) / Math.max(gw, 1e-3), (h - 2) / Math.max(gh, 1e-3)) : R;
    const context = scratchContext(w, h);
    if (mirror) { context.translate(w, 0); context.scale(-1, 1); }
    context.translate(1 + ((w - 2) - gw * scale) / 2, 1 + ((h - 2) - gh * scale) / 2);
    context.fillStyle = '#000';
    drawGlyph(context, glyph, scale, glyph.bbox.x0, glyph.bbox.y0);
    readBacks++;
    const data = context.getImageData(0, 0, w, h).data;
    const bits = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) bits[p] = data[p * 4 + 3] > 127 ? 1 : 0;
    return packRaster({ w, h, bits });
}
const SCALED_RASTERS = 100000;
const scaledRasters = new Map();   // least recently used first
/** Same-size comparisons reuse rasters: (glyph, width, height, mirror) is drawn once while it is in use. */
function rasterCached(glyph, options) {
    const key = `${glyph.id}|${options.width}|${options.height}|${options.mirror ? 1 : 0}`;
    let value = scaledRasters.get(key);
    if (value) scaledRasters.delete(key);
    else {
        value = rasterize(glyph, options);
        if (scaledRasters.size >= SCALED_RASTERS) scaledRasters.delete(scaledRasters.keys().next().value);
    }
    scaledRasters.set(key, value);
    return value;
}
/** One-pixel dilation: thin strokes (arrows, rules) survive sub-pixel placement differences. */
function dilate(r) {
    if (r.dilated) return r.dilated;
    const bits = new Uint8Array(r.w * r.h);
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
        if (!r.bits[y * r.w + x]) continue;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx >= 0 && ny >= 0 && nx < r.w && ny < r.h) bits[ny * r.w + nx] = 1;
        }
    }
    r.dilated = packRaster({ w: r.w, h: r.h, bits });
    return r.dilated;
}
function overlapAt(a, b, dx, dy) {
    const W = Math.max(a.w, b.w), H = Math.max(a.h, b.h);
    const ax = (W - a.w) >> 1, ay = (H - a.h) >> 1, bx = ((W - b.w) >> 1) + dx, by = ((H - b.h) >> 1) + dy;
    const x0 = Math.max(ax, bx), x1 = Math.min(ax + a.w, bx + b.w);
    const y0 = Math.max(ay, by), y1 = Math.min(ay + a.h, by + b.h);
    if (x0 >= x1 || y0 >= y1) return 0;
    let inter = 0;
    if (a.words && b.words) {
        const shift = bx - ax, aw = a.words, bw = b.words;
        if (shift >= 0) for (let y = y0; y < y1; y++) inter += popcnt32((aw[y - ay] >>> shift) & bw[y - by]);
        else for (let y = y0, s = -shift; y < y1; y++) inter += popcnt32(aw[y - ay] & (bw[y - by] >>> s));
    } else {
        const span = x1 - x0, ab = a.bits, bb = b.bits;
        for (let y = y0; y < y1; y++) {
            let ra = (y - ay) * a.w + (x0 - ax), rb = (y - by) * b.w + (x0 - bx);
            for (let k = 0; k < span; k++) inter += ab[ra + k] & bb[rb + k];
        }
    }
    const uni = a.ink + b.ink - inter;
    return uni ? inter / uni : 0;
}
/** Best IoU over small shifts; the unshifted value decides whether shifting can matter. */
function iou(a, b, maxShift = 1, floor = 0, minIoU = floor) {
    if (minIoU > 0 && Math.min(a.ink, b.ink) < minIoU * Math.max(a.ink, b.ink)) return 0;
    let best = overlapAt(a, b, 0, 0);
    if (best < floor - 0.12) return best;
    for (let dy = -maxShift; dy <= maxShift; dy++) for (let dx = -maxShift; dx <= maxShift; dx++) {
        if (dx || dy) best = Math.max(best, overlapAt(a, b, dx, dy));
    }
    return best;
}
const referenceCache = new Map();
const referenceBitsCache = new Map();
let referenceProbe = null;
/** A reference drawing of `text` in `face`; the ink box comes from the font's own bounds, not a pixel scan. */
function reference(face, text) {
    const key = face.alias + '\u0000' + text;
    if (referenceCache.has(key)) return referenceCache.get(key);
    const size = 64;
    const probe = referenceProbe ||= canvasModule.createCanvas(4, 4).getContext('2d');
    probe.font = `${size}px "${face.alias}"`;
    const m = probe.measureText(text);
    const left = Math.floor(-m.actualBoundingBoxLeft), right = Math.ceil(m.actualBoundingBoxRight);
    const top = Math.floor(-m.actualBoundingBoxAscent), bottom = Math.ceil(m.actualBoundingBoxDescent);
    let result = null;
    if (right > left && bottom > top) {
        const w = right - left + 2, h = bottom - top + 2;
        const canvas = canvasModule.createCanvas(w, h);
        const context = canvas.getContext('2d');
        context.font = probe.font;
        context.fillText(text, 1 - left, 1 - top);
        result = { canvas, x0: 1, y0: 1, w: w - 2, h: h - 2, size };
    }
    referenceCache.set(key, result);
    return result;
}
function referenceBits(face, text, h) {
    const ref = reference(face, text);
    if (!ref) return null;
    const key = `${face.alias}\u0000${text}\u0000${h}`;
    if (referenceBitsCache.has(key)) return referenceBitsCache.get(key);
    const w = Math.max(1, Math.round(ref.w * h / ref.h));
    const context = scratchContext(w + 2, h + 2);
    context.drawImage(ref.canvas, ref.x0, ref.y0, ref.w, ref.h, 1, 1, w, h);
    readBacks++;
    const data = context.getImageData(0, 0, w + 2, h + 2).data;
    const bits = new Uint8Array((w + 2) * (h + 2));
    for (let p = 0; p < bits.length; p++) bits[p] = data[p * 4 + 3] > 127 ? 1 : 0;
    const result = { ref, raster: packRaster({ w: w + 2, h: h + 2, bits }) };
    referenceBitsCache.set(key, result);
    return result;
}
function faceScore(src, face, text) {
    if (src.h < 4) return null;
    const scaled = referenceBits(face, text, src.h - 2);
    if (!scaled) return null;
    return { score: iou(src, scaled.raster, 2), fontSize: ((src.h - 2) / R) / (scaled.ref.h / scaled.ref.size) };
}
/** Mean stroke width in pixels: twice the ink area over its boundary length. */
function strokeWidth(r) {
    let ink = 0, edge = 0;
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
        if (!r.bits[y * r.w + x]) continue;
        ink++;
        if (x === 0 || y === 0 || x === r.w - 1 || y === r.h - 1 || !r.bits[y * r.w + x - 1] || !r.bits[y * r.w + x + 1] ||
            !r.bits[(y - 1) * r.w + x] || !r.bits[(y + 1) * r.w + x]) edge++;
    }
    return edge ? 2 * ink / edge : 0;
}

// Ink width/height of `text` in the reference faces: [narrowest, widest] (null when they cannot draw it).
const aspectCache = new Map();
let aspectProbe = null;
const DRAWABLE = /^[\x21-\x7e\u00a0-\u017f]+$/u;
function aspectRange(text) {
    if (aspectCache.has(text)) return aspectCache.get(text);
    let range = null;
    if (DRAWABLE.test(text)) {
        aspectProbe ||= canvasModule.createCanvas(4, 4).getContext('2d');
        for (const face of FACES) {
            aspectProbe.font = `64px "${face.alias}"`;
            const m = aspectProbe.measureText(text);
            const w = m.actualBoundingBoxLeft + m.actualBoundingBoxRight, h = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
            if (!(w > 0 && h > 0)) continue;
            range = range ? [Math.min(range[0], w / h), Math.max(range[1], w / h)] : [w / h, w / h];
        }
    }
    aspectCache.set(text, range);
    return range;
}
// Ink height of `text` in x-heights of each reference face: [lowest, highest] (null when they cannot draw it).
const heightCache = new Map(), xHeights = new Map();
function heightRange(text) {
    if (heightCache.has(text)) return heightCache.get(text);
    let range = null;
    if (DRAWABLE.test(text)) {
        aspectProbe ||= canvasModule.createCanvas(4, 4).getContext('2d');
        for (const face of FACES) {
            aspectProbe.font = `64px "${face.alias}"`;
            if (!xHeights.has(face.alias)) { const x = aspectProbe.measureText('x'); xHeights.set(face.alias, x.actualBoundingBoxAscent + x.actualBoundingBoxDescent); }
            const m = aspectProbe.measureText(text);
            const v = (m.actualBoundingBoxAscent + m.actualBoundingBoxDescent) / xHeights.get(face.alias);
            if (!(v > 0)) continue;
            range = range ? [Math.min(range[0], v), Math.max(range[1], v)] : [v, v];
        }
    }
    heightCache.set(text, range);
    return range;
}

// ---------- per-line alignment (dynamic programming) ----------
const LIGATURES = new Set(['fi', 'fl', 'ff', 'ffi', 'ffl']);
const MULTI_PART_CHARS = new Set(['"', '“', '”', '„', '…', '‰', '÷', '%', '=', ':', ';', '!', '?', 'i', 'j', '¨', '≡', '≈', 'ы', 'Ы', '↩', '↪']);
// Letters with diacritics (ä, ğ, İ, é) may keep their mark apart from the letter; CJK characters are mostly
// built of parts side by side (进 = 辶 + 井), up to three of them.
const IDEOGRAPH = CJK_IDEOGRAPH;
const MULTI_PART = { has: ch => MULTI_PART_CHARS.has(ch) || ch.normalize('NFD').length > 1 || IDEOGRAPH.test(ch) };
const SMALL_CHARS = new Set(['.', ',', "'", '’', '‘', '`', '-', '–', '—', '−', '_', '~', '·', '•', '°', '"', '“', '”', '^', '*', ':', ';']);
function alignLine(line, text, prior, costs) {
    const glyphs = line.glyphs;
    const chars = [];
    let spaced = false;
    for (const ch of Array.from(text)) {
        if (/\s/u.test(ch)) { spaced = chars.length > 0; continue; }
        chars.push({ ch, spaceBefore: spaced });
        spaced = false;
    }
    const n = chars.length, m = glyphs.length, h = line.height || 1;
    const gaps = glyphs.map((g, j) => j ? g.bbox.x0 - glyphs[j - 1].bbox.x1 : 0);
    const spaces = chars.filter(c => c.spaceBefore).length;
    const sorted = gaps.slice(1).sort((a, b) => b - a);
    let tau = spaces > 0 && spaces < sorted.length ? (sorted[spaces - 1] + sorted[spaces]) / 2 : 0.3 * h;
    tau = Math.min(0.9 * h, Math.max(0.12 * h, tau));
    const tiny = g => (g.bbox.y1 - g.bbox.y0) < 0.4 * h && (g.bbox.x1 - g.bbox.x0) < 0.45 * h;
    const matchCost = (ch, g) => {
        let cost = 0;
        if (tiny(g) && /[\p{L}\p{N}]/u.test(ch)) cost += 1.2;
        if (!tiny(g) && SMALL_CHARS.has(ch) && (g.bbox.y1 - g.bbox.y0) > 0.55 * h) cost += 1.2;
        if (prior) {
            const c = g.cluster;
            if (c.total >= 2 && c.majority) {
                if (ch === c.majority) cost += 0;
                else if (c.votes[ch]) cost += 0.6;
                else cost += c.support >= 3 && c.support / c.total >= 0.8 ? 2.5 : 1.0;
            }
        }
        return cost;
    };
    const boundary = (i, j) => {
        if (i === 0 || j === 0) return 0;
        const g = gaps[j];
        return chars[i].spaceBefore ? (g < tau ? 1.5 * (tau - g) / tau : 0) : (g > tau ? 1.5 * Math.min(2, (g - tau) / tau) : 0);
    };
    let xUnit = 0;
    if (costs.aspect) {
        const expected = chars.filter(c => /[\p{L}\p{N}]/u.test(c.ch)).map(c => heightRange(c.ch)).filter(Boolean).map(r => (r[0] + r[1]) / 2);
        const observed = glyphs.map(g => g.bbox.y1 - g.bbox.y0).filter(v => v >= 0.6 * h);
        if (expected.length >= 3 && observed.length >= 3) xUnit = median(observed) / median(expected);
    }
    const beyond = (v, lo, hi, slack) => Math.max(0, (v < lo ? Math.log(lo / v) : v > hi ? Math.log(v / hi) : 0) - Math.log(slack));
    const shape = (text, x0, x1, y0, y1) => {
        const hh = Math.max(1e-3, y1 - y0);
        const square = IDEOGRAPH.test(text) && text.length === 1 && hh >= 0.5 * h ? 2 * beyond((x1 - x0) / hh, 0.7, 1.3, 1) : 0;
        if (!costs.aspect) return square;
        let off = 0;
        const aspect = hh >= 0.6 * h ? aspectRange(text) : null;
        if (aspect) off += beyond((x1 - x0) / hh, aspect[0], aspect[1], 1.25);
        const tall = xUnit && /^[\p{L}\p{N}]+$/u.test(text) ? heightRange(text) : null;
        if (tall) off += beyond(hh, tall[0] * xUnit, tall[1] * xUnit, 1.2);
        return square + costs.aspect * off;
    };
    const W = m + 1;
    const cost = new Float64Array((n + 1) * W).fill(Infinity);
    const back = new Array((n + 1) * W);
    cost[0] = 0;
    const relax = (i, j, ni, nj, c, unit) => {
        const k = ni * W + nj, v = cost[i * W + j] + c;
        if (v < cost[k]) { cost[k] = v; back[k] = { i, j, unit }; }
    };
    for (let i = 0; i <= n; i++) for (let j = 0; j <= m; j++) {
        if (cost[i * W + j] === Infinity) continue;
        if (i < n && j < m) {
            const b = glyphs[j].bbox;
            relax(i, j, i + 1, j + 1, matchCost(chars[i].ch, glyphs[j]) + boundary(i, j) + shape(chars[i].ch, b.x0, b.x1, b.y0, b.y1), 'match');
        }
        for (const k of [2, 3]) {
            if (i + k <= n && j < m && chars.slice(i + 1, i + k).every(c => !c.spaceBefore)) {
                const pair = chars.slice(i, i + k).map(c => c.ch).join(''), b = glyphs[j].bbox;
                relax(i, j, i + k, j + 1, (LIGATURES.has(pair) ? 0.3 : costs.merge) + (prior ? matchCost(pair, glyphs[j]) : 0) + boundary(i, j) +
                    shape(pair, b.x0, b.x1, b.y0, b.y1), 'lig');
            }
        }
        if (i < n && j + 1 < m) {
            const internal = Math.max(0, gaps[j + 1]) > 0.35 * h ? 2 : 0;
            const parts = prior ? matchCost(chars[i].ch, glyphs[j]) + (glyphs[j + 1].cluster.support >= 3 ? 2.5 : 0) : 0;
            const a = glyphs[j].bbox, b = glyphs[j + 1].bbox;
            relax(i, j, i + 1, j + 2, (MULTI_PART.has(chars[i].ch) ? 0.5 : costs.split) + internal + parts + boundary(i, j) +
                shape(chars[i].ch, Math.min(a.x0, b.x0), Math.max(a.x1, b.x1), Math.min(a.y0, b.y0), Math.max(a.y1, b.y1)), 'split');
        }
        if (i < n && j + 2 < m && (costs.aspect || IDEOGRAPH.test(chars[i].ch))) {
            const internal = (Math.max(0, gaps[j + 1]) > 0.35 * h ? 2 : 0) + (Math.max(0, gaps[j + 2]) > 0.35 * h ? 2 : 0);
            const parts = prior ? matchCost(chars[i].ch, glyphs[j]) + (glyphs[j + 1].cluster.support >= 3 || glyphs[j + 2].cluster.support >= 3 ? 2.5 : 0) : 0;
            const pieces = glyphs.slice(j, j + 3).map(g => g.bbox);
            relax(i, j, i + 1, j + 3, (IDEOGRAPH.test(chars[i].ch) ? 1.0 : 1.5 * costs.split) + internal + parts + boundary(i, j) +
                shape(chars[i].ch, Math.min(...pieces.map(p => p.x0)), Math.max(...pieces.map(p => p.x1)),
                    Math.min(...pieces.map(p => p.y0)), Math.max(...pieces.map(p => p.y1))), 'split');
        }
        if (i < n) relax(i, j, i + 1, j, 4.0, 'skipChar');
        if (j < m) relax(i, j, i, j + 1, tiny(glyphs[j]) ? 2.5 : 4.0, 'skipGlyph');
    }
    const units = [];
    for (let i = n, j = m; i > 0 || j > 0;) {
        const step = back[i * W + j];
        units.push({ type: step.unit, chars: chars.slice(step.i, i), glyphs: glyphs.slice(step.j, j) });
        i = step.i; j = step.j;
    }
    units.reverse();
    return { units, cost: cost[n * W + m], tau };
}

const CONFUSABLE = [['O', '0'], ['o', '0'], ['l', '1', 'I', '|'], ['S', '5'], ['B', '8'], ['Z', '2']];
const MIRROR = { '↪': '↩', '↩': '↪', '→': '←', '←': '→', '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '/': '\\', '\\': '/' };
const NARROW_PROPORTIONAL = /^[iljtfr.,:;!|'1I]$/;
const NARROW_MONO_HINT = /^[iljtfr.,:;'1I-]$/;
const centerX = g => (g.bbox.x0 + g.bbox.x1) / 2;
const centerSteps = gs => gs.slice(1).map((g, k) => centerX(g) - centerX(gs[k]));

const lookAlike = (a, b, minIoU = 0) => Math.abs(a.rep.middle - b.rep.middle) > 0.25 ? 0
    : iou(dilate(rasterCached(a.rep, { width: b.rep.raster.w, height: b.rep.raster.h })), dilate(b.rep.raster), 1, 0, minIoU);

function isFilledDisc(glyph, xh, { minHeight = 0, allowSmallHollow = false } = {}) {
    const w = glyph.bbox.x1 - glyph.bbox.x0, hh = Math.max(1e-3, glyph.bbox.y1 - glyph.bbox.y0);
    if (w / hh <= 0.7 || w / hh >= 1.4 || hh < minHeight * xh) return false;
    const r = glyph.raster, fill = r ? r.ink / Math.max(1, (r.w - 2) * (r.h - 2)) : 0;
    return (allowSmallHollow && hh < 0.6 * xh) || (fill >= 0.65 && hh <= 0.95 * xh);
}

function clusterGlyphs(allGlyphs, clusterIoU) {
    const clusters = [], buckets = new Map(), exact = new Map();
    for (const glyph of allGlyphs) {
        const { w, h, bits } = glyph.raster;
        const key = `${w}x${h}:${Math.round(glyph.drop * 8)}:${Buffer.from(bits.buffer, bits.byteOffset, bits.length).toString('base64')}`;
        let home = exact.get(key) ?? null;
        for (let dw = -1; dw <= 1 && !home; dw++) for (let dh = -1; dh <= 1 && !home; dh++) {
            for (const cluster of buckets.get(`${w + dw}x${h + dh}`) || []) {
                if (Math.abs(cluster.rep.drop - glyph.drop) <= 0.25 && iou(cluster.rep.raster, glyph.raster, 1, clusterIoU) >= clusterIoU) { home = cluster; break; }
            }
        }
        if (home) exact.set(key, home);
        if (!home) {
            home = { id: clusters.length, rep: glyph, members: [], votes: {}, total: 0, majority: null, support: 0, tied: false, continuation: 0 };
            clusters.push(home);
            exact.set(key, home);
            const sizeKey = `${w}x${h}`;
            if (!buckets.has(sizeKey)) buckets.set(sizeKey, []);
            buckets.get(sizeKey).push(home);
        }
        home.members.push(glyph);
        glyph.cluster = home;
    }
    return clusters;
}

async function scoreClusterFaces(clusters) {
    for (const cluster of clusters) {
        await flushReadBacks();
        const text = cluster.majority;
        cluster.alternative = null;
        if (!text) continue;
        if (cluster.scoredFor !== text) {
            cluster.faceScores = {};
            for (const face of FACES) {
                const result = faceScore(cluster.rep.raster, face, text);
                if (result) cluster.faceScores[face.id] = result;
            }
            cluster.scoredFor = text;
        }
        const entries = Object.entries(cluster.faceScores);
        cluster.best = null;
        if (entries.length) {
            const [id, best] = entries.sort((a, b) => b[1].score - a[1].score)[0];
            cluster.best = { ...best, face: FACES.find(f => f.id === id) };
        }
    }
}

async function resolveConfusableFamilies(clusters) {
    const confusableClusters = clusters.filter(c => c.majority && !c.tied && c.total >= 1 && CONFUSABLE.some(set => set.includes(c.majority)));
    const groupOf = new Map(confusableClusters.map(c => [c, CONFUSABLE.find(set => set.includes(c.majority))]));
    const byGroup = new Map();
    for (const c of confusableClusters) {
        const g = groupOf.get(c);
        if (!byGroup.has(g)) byGroup.set(g, []);
        byGroup.get(g).push(c);
    }
    const families = [];
    for (const [group, list] of byGroup.entries()) {
        const countsByReading = new Map();
        for (const c of list) countsByReading.set(c.majority, (countsByReading.get(c.majority) || 0) + 1);
        const dominant = [...countsByReading.entries()].sort((a, b) => b[1] - a[1])[0][0];
        const nonDominantInGroup = confusableClusters.filter(o => group.includes(o.majority) && o.majority !== dominant);
        if (!nonDominantInGroup.length) continue;
        const isSeed = new Uint8Array(list.length);
        for (let i = 0; i < list.length; i++) {
            await flushReadBacks();
            const c = list[i];
            if (c.majority !== dominant || nonDominantInGroup.some(o => lookAlike(c, o, 0.92) >= 0.92)) isSeed[i] = 1;
        }
        const visited = new Uint8Array(list.length);
        for (let i = 0; i < list.length; i++) {
            if (!isSeed[i] || visited[i]) continue;
            const component = [list[i]];
            visited[i] = 1;
            for (let q = 0; q < component.length; q++) {
                await flushReadBacks();
                const a = component[q];
                for (let j = 0; j < list.length; j++) {
                    if (visited[j]) continue;
                    const b = list[j];
                    if (lookAlike(a, b, 0.9) >= 0.9 && lookAlike(b, a, 0.9) >= 0.9) {
                        visited[j] = 1;
                        component.push(b);
                    }
                }
            }
            families.push(component);
        }
    }
    for (const members of families) {
        await flushReadBacks();
        const group = groupOf.get(members[0]);
        const readings = new Set(members.map(c => c.majority));
        const conflict = readings.size > 1;
        if (!conflict && !members.some(m => !m.alternative && m.total <= 2)) continue;
        const scores = {};
        for (const other of confusableClusters) {
            if (!group.includes(other.majority) || (!conflict && other.majority === members[0].majority) || members.includes(other)) continue;
            for (const member of members) scores[other.majority] = Math.max(scores[other.majority] ?? 0, lookAlike(member, other));
        }
        if (!conflict && !Object.values(scores).some(v => v >= 0.92)) continue;
        if (!conflict) {
            const ownText = members[0].majority;
            for (const other of confusableClusters) {
                if (other.majority !== ownText || members.includes(other)) continue;
                for (const member of members) scores[ownText] = Math.max(scores[ownText] ?? 0, lookAlike(member, other));
            }
        }
        const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
        if (!ranked.length) continue;
        const [best, value] = ranked[0];
        const second = ranked[1]?.[1] ?? 0;
        for (const member of members) {
            if (member.alternative || member.majority === best) continue;
            const own = scores[member.majority] ?? 0;
            const decided = conflict ? value >= 0.6 && value >= second + 0.1 && readings.has(best)
                : member.total <= 2 && value >= 0.92 && value >= own + 0.15;
            if (decided) member.alternative = { text: best, score: value, against: own, source: 'document' };
        }
    }
}

function findGlyphEvidence(clusters, infos, allGlyphs, rereads, scanned, report) {
    const known = clusters.filter(c => c.majority && c.total >= 1 && !c.tied);
    const sameShapeElsewhere = glyph => {
        let best = null;
        const aspect = (glyph.bbox.x1 - glyph.bbox.x0) / Math.max(1e-3, glyph.bbox.y1 - glyph.bbox.y0);
        for (const cluster of known) {
            if (cluster === glyph.cluster || cluster.total < 2) continue;
            const rep = cluster.rep;
            const repAspect = (rep.bbox.x1 - rep.bbox.x0) / Math.max(1e-3, rep.bbox.y1 - rep.bbox.y0);
            if (Math.abs(aspect / repAspect - 1) > 0.15 || Math.abs(rep.middle - glyph.middle) > 0.2) continue;
            const score = iou(dilate(rasterCached(glyph, { width: rep.raster.w, height: rep.raster.h })), dilate(rep.raster), 1, 0, 0.85);
            if (score >= 0.85 && (!best || score > best.score)) best = { text: cluster.majority, score, cluster };
        }
        return best;
    };
    const mirroredElsewhere = glyph => {
        let best = null;
        for (const cluster of known) {
            const mirror = MIRROR[cluster.majority];
            if (!mirror || Math.abs(cluster.rep.raster.w - glyph.raster.w) > 2 || Math.abs(cluster.rep.raster.h - glyph.raster.h) > 2) continue;
            const score = iou(dilate(rasterCached(glyph, { width: glyph.raster.w, height: glyph.raster.h, mirror: true })), dilate(cluster.rep.raster), 1, 0, 0.85);
            if (score >= 0.85 && (!best || score > best.score)) best = { text: mirror, score, cluster };
        }
        return best;
    };
    const symbolScore = (glyph, text) => {
        const scaled = referenceBits(SYMBOL_FACE, text, glyph.raster.h - 2);
        return scaled ? iou(dilate(glyph.raster), dilate(scaled.raster), 2) : 0;
    };
    const symbolChoice = (glyph, proposal) => {
        const group = SYMBOL_GROUPS.find(set => set.includes(proposal));
        if (!group) return null;
        const scored = group.map(text => ({ text, score: symbolScore(glyph, text) })).sort((a, b) => b.score - a.score);
        const own = scored.find(s => s.text === proposal)?.score ?? 0;
        if (scored[0].score < 0.5) return null;
        return scored[0].text !== proposal && scored[0].score >= own + 0.05 ? { ...scored[0], against: own } : { text: proposal, score: own, against: own };
    };
    const plausibleReread = (glyph, text) => {
        if (!text || Array.from(text).length > 3) return false;
        if (['.', ',', '_'].includes(text) && glyph.drop < -0.15) return false;
        if (["'", '’', '‘', '"', '“', '”', '`', '^'].includes(text) && glyph.middle > -0.45) return false;
        return true;
    };
    const rereadText = glyph => rereads.has(glyph.id) ? normalize(rereads.get(glyph.id), `glyph ${glyph.id}`, report.notes) : null;
    const fragmentOfNeighbour = (glyph, line) => {
        const k = line.glyphs.indexOf(glyph), near = 0.12 * (line.height || 1);
        if ([line.glyphs[k - 1], line.glyphs[k + 1]].some(other => other && other.text &&
            Math.max(other.bbox.x0, glyph.bbox.x0) - Math.min(other.bbox.x1, glyph.bbox.x1) < near)) return true;
        let before = null, after = null;
        for (let j = k - 1; j >= 0 && !before; j--) if (line.glyphs[j].text) before = line.glyphs[j];
        for (let j = k + 1; j < line.glyphs.length && !after; j++) if (line.glyphs[j].text) after = line.glyphs[j];
        return !!(before && after && after.unit && before.unit && (after.unit === before.unit || !after.unit.chars[0]?.spaceBefore) &&
            after.bbox.x0 - before.bbox.x1 < 0.6 * (line.height || 1));
    };
    report.corrections = []; report.unresolved = []; report.shapeMismatches = [];
    const rereadRequests = new Set();
    for (const info of infos) {
        for (const unit of info.units) {
            for (const glyph of unit.glyphs) {
                const cluster = glyph.cluster;
                const target = cluster.alternative?.text || cluster.majority;
                const record = (from, to, why) => { report.corrections.push({ line: info.line.id, glyph: glyph.id, from, to, why }); glyph.text = to; };
                if (glyph.text === null && scanned && fragmentOfNeighbour(glyph, info.line)) {
                    report.unresolved.push({ line: info.line.id, glyph: glyph.id, cluster: cluster.id, reread: null, fragment: true });
                } else if (glyph.text === null) {
                    const again = rereadText(glyph);
                    let evidence;
                    if (cluster.total >= 1 && !cluster.tied) record(null, target, `unread glyph; same outline read "${cluster.majority}" ${cluster.support}/${cluster.total} times`);
                    else if ((evidence = sameShapeElsewhere(glyph))) record(null, evidence.text, `unread glyph; same outline at another size read "${evidence.text}" (IoU ${evidence.score.toFixed(2)})`);
                    else if ((evidence = mirroredElsewhere(glyph))) record(null, evidence.text, `unread glyph; mirror image of "${evidence.cluster.majority}" (IoU ${evidence.score.toFixed(2)})`);
                    else if (again !== null && plausibleReread(glyph, again)) {
                        const symbol = symbolChoice(glyph, again);
                        record(null, symbol?.text || again, symbol && symbol.text !== again ? `unread glyph; re-read "${again}", outline matches "${symbol.text}"` : 'unread glyph; single-glyph re-read');
                    } else {
                        if (again === null) rereadRequests.add(glyph);
                        report.unresolved.push({ line: info.line.id, glyph: glyph.id, cluster: cluster.id, reread: again });
                    }
                } else if (unit.type === 'match' && target && glyph.text !== target) {
                    const byShape = cluster.alternative && (glyph.text === cluster.majority || cluster.tied);
                    const byVotes = !cluster.alternative && (scanned
                        ? cluster.total >= 8 && cluster.support / cluster.total >= 0.95
                        : cluster.total >= 4 && cluster.support >= 3 && cluster.support / cluster.total >= 0.75);
                    if (byShape) record(glyph.text, target, `outline fits "${target}" (${cluster.alternative.score.toFixed(2)}) better than "${glyph.text}" (${cluster.alternative.against.toFixed(2)})`);
                    else if (byVotes) record(glyph.text, target, `same outline read "${target}" ${cluster.support}/${cluster.total} times`);
                }
            }
            if (unit.type === 'skipChar') report.notes.push(`${info.line.id}: OCR character(s) "${unit.chars.map(c => c.ch).join('')}" have no source glyph; dropped`);
        }
    }
    for (const info of infos) {
        const glyphs = info.line.glyphs, xh = info.line.height || 1;
        glyphs.forEach((glyph, k) => {
            if (!glyph.text) return;
            const w = glyph.bbox.x1 - glyph.bbox.x0;
            const fix = (to, why) => { report.corrections.push({ line: info.line.id, glyph: glyph.id, from: glyph.text, to, why }); glyph.text = to; };
            if (glyph.text === '—' && w < 1.5 * xh) { fix('-', `a dash ${(w / xh).toFixed(2)} x-heights wide is not an em dash`); return; }
            if (k !== 0 || SYMBOL_GROUPS[2].includes(glyph.text)) return;
            const apart = !glyphs[1] || glyphs[1].bbox.x0 - glyph.bbox.x1 > 0.5 * xh;
            if (apart && isFilledDisc(glyph, xh, { minHeight: 0.3 })) fix('•', 'a filled disc opening the line is a list bullet');
        });
    }
    const checkable = text => /^[\x21-\x7e\u00a0-\u017f]+$/u.test(text);
    for (const glyph of allGlyphs) {
        if (!glyph.text || glyph.cluster.majority !== glyph.text || !glyph.cluster.best || !checkable(glyph.text)) continue;
        const area = (glyph.bbox.x1 - glyph.bbox.x0) * (glyph.bbox.y1 - glyph.bbox.y0);
        if (glyph.cluster.best.score >= 0.35 || area <= 4) continue;
        const mirrored = glyph.cluster.best.score < 0.2 ? mirroredElsewhere(glyph) : null;
        if (mirrored && mirrored.text !== glyph.text) {
            report.corrections.push({ line: glyph.lineId, glyph: glyph.id, from: glyph.text, to: mirrored.text, why: `mirror image of "${mirrored.cluster.majority}"` });
            glyph.text = mirrored.text;
            continue;
        }
        const again = rereadText(glyph);
        if (again !== null && !again.trim() && glyph.cluster.best.score < 0.1) {
            report.corrections.push({ line: glyph.lineId, glyph: glyph.id, from: glyph.text, to: null,
                why: `outline does not resemble "${glyph.text}" (${glyph.cluster.best.score.toFixed(2)}); single-glyph re-read sees no character` });
            glyph.text = null;
            continue;
        }
        let symbol = again !== null && glyph.cluster.best.score < 0.2 ? symbolChoice(glyph, again) : null;
        if (!symbol && again !== null && glyph.cluster.best.score < 0.2 && SYMBOL_GROUPS.some(group => group.includes(again))) {
            const ref = symbolScore(glyph, again);
            if (ref >= 0.4 && ref >= 2 * glyph.cluster.best.score) symbol = { text: again };
        }
        if (symbol) {
            report.corrections.push({ line: glyph.lineId, glyph: glyph.id, from: glyph.text, to: symbol.text,
                why: `outline does not resemble "${glyph.text}" (${glyph.cluster.best.score.toFixed(2)}); re-read "${again}" accepted` });
            glyph.text = symbol.text;
            continue;
        }
        report.shapeMismatches.push({ line: glyph.lineId, glyph: glyph.id, text: glyph.text, score: +glyph.cluster.best.score.toFixed(2), reread: again });
        if (again === null) rereadRequests.add(glyph);
    }
    return rereadRequests;
}

const glyphEm = glyph => glyph.cluster.best?.fontSize || 0;
function slantOf(word, baseline) {
    let best = { angle: 0, score: 0 }, upright = 0;
    for (const angle of [0, 4, 8, 12, 16, 20]) {
        const t = Math.tan(angle * Math.PI / 180), columns = new Map();
        let ink = 0;
        for (const g of word) {
            const r = g.raster, ox = g.bbox.x0 * R - 1, oy = g.bbox.y0 * R - 1;
            for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
                if (!r.bits[y * r.w + x]) continue;
                const column = Math.round(ox + x - (baseline * R - (oy + y)) * t);
                columns.set(column, (columns.get(column) || 0) + 1);
                ink++;
            }
        }
        let sum = 0;
        for (const v of columns.values()) sum += v * v;
        const score = ink ? sum / ink : 0;
        if (angle === 0) upright = score;
        if (score > best.score) best = { angle, score };
    }
    return { angle: best.angle, gain: upright ? best.score / upright : 1 };
}
function reachOf(line) {
    const reach = new Map();
    let last = null;
    for (const g of line.glyphs) {
        if (g.text) { last = g; reach.set(g, g.bbox.x1); }
        else if (last) reach.set(last, Math.max(reach.get(last), g.bbox.x1));
    }
    return reach;
}
function ideographPitch(info, pitches) {
    if (pitches.has(info)) return pitches.get(info);
    const glyphs = info.line.glyphs.filter(g => g.text);
    const reach = reachOf(info.line);
    const steps = [];
    for (let j = 1; j < glyphs.length; j++) {
        const a = glyphs[j - 1], b = glyphs[j];
        if (IDEOGRAPH.test(a.text) && IDEOGRAPH.test(b.text)) steps.push((b.bbox.x0 + reach.get(b)) / 2 - (a.bbox.x0 + reach.get(a)) / 2);
    }
    const pitch = steps.length >= 3 ? median(steps) : null;
    pitches.set(info, pitch);
    return pitch;
}
const lineSizeOf = (info, pitches) =>
    median(info.line.glyphs.filter(g => g.text && isWordChar(g.text) && glyphEm(g)).map(glyphEm)) || ideographPitch(info, pitches) || 1.4 * (info.line.height || 1);

function collectLetterGaps(infos, pitches) {
    const rightGaps = new Map(), leftGaps = new Map();
    for (const info of infos) {
        if (info.source === 'shapes') continue;
        const glyphs = info.line.glyphs.filter(g => g.text);
        const reach = reachOf(info.line);
        const size = lineSizeOf(info, pitches);
        for (let j = 1; j < glyphs.length; j++) {
            const a = glyphs[j - 1], b = glyphs[j];
            if (b.unit !== a.unit && b.unit?.chars[0]?.spaceBefore) continue;
            const gap = (b.bbox.x0 - reach.get(a)) / size;
            if (gap > 0.35) continue;
            (rightGaps.get(a.cluster) || rightGaps.set(a.cluster, []).get(a.cluster)).push(gap);
            (leftGaps.get(b.cluster) || leftGaps.set(b.cluster, []).get(b.cluster)).push(gap);
        }
    }
    return { rightGaps, leftGaps };
}

function segmentLineWords(info, size, pitch, rightGaps, leftGaps) {
    const glyphs = info.line.glyphs.filter(g => g.text);
    if (!glyphs.length) return null;
    const reach = reachOf(info.line);
    const boundaries = glyphs.slice(1).map((b, j) => ({
        gap: b.bbox.x0 - reach.get(glyphs[j]),
        ocrSpace: b.unit !== glyphs[j].unit && b.unit?.chars[0]?.spaceBefore === true,
        ocrKnown: !!(b.unit?.chars.length && glyphs[j].unit?.chars.length), a: glyphs[j], b
    }));
    const usualGap = (map, cluster) => { const v = map.get(cluster); return v && v.length >= 2 ? median(v) : null; };
    const decodedSpace = bd => {
        const right = usualGap(rightGaps, bd.a.cluster), left = usualGap(leftGaps, bd.b.cluster);
        const usual = right !== null && left !== null ? (right + left) / 2 : right ?? left ?? 0.06;
        return bd.gap / size - usual > 0.1;
    };
    const raster = info.page.kind === 'raster';
    const latinSpace = raster ? b => b.gap > 0.8 * size || (b.gap > 0.04 * size && b.ocrSpace) || (!b.ocrKnown && b.gap > 0.21 * size)
        : b => b.gap > 0.21 * size || (b.gap > 0.13 * size && (info.source === 'shapes' ? decodedSpace(b) : b.ocrSpace));
    const isSpace = b => pitch && IDEOGRAPH.test(b.a.text) && IDEOGRAPH.test(b.b.text)
        ? (b.b.bbox.x0 + reach.get(b.b)) / 2 - (b.a.bbox.x0 + reach.get(b.a)) / 2 > 1.15 * pitch
        : latinSpace(b);
    const words = [[glyphs[0]]];
    boundaries.forEach((b, j) => { if (isSpace(b)) words.push([glyphs[j + 1]]); else words[words.length - 1].push(glyphs[j + 1]); });
    return { glyphs, boundaries, words, size, tau: WORD_GAP_EM * size };
}

function detectLineMono(glyphs, words, size) {
    const steps = centerSteps(glyphs);
    const explained = cell => steps.filter(d => { const k = Math.round(d / cell); return k >= 1 && k <= 12 && Math.abs(d - k * cell) <= 0.12 * cell; }).length / steps.length;
    let lineCell = null;
    if (steps.length >= 5) {
        let best = { cell: null, fraction: 0 };
        for (const candidate of steps) {
            if (candidate < 0.3 * size || candidate > 0.9 * size) continue;
            const fraction = explained(candidate);
            if (fraction > best.fraction) best = { cell: candidate, fraction };
        }
        if (best.fraction >= 0.8) {
            const cell = median(steps.filter(d => Math.round(d / best.cell) === 1)) || best.cell;
            const narrowSteps = steps.filter((d, k) => d < 1.5 * cell && (NARROW_PROPORTIONAL.test(glyphs[k].text) || NARROW_PROPORTIONAL.test(glyphs[k + 1].text)));
            const whole = narrowSteps.filter(d => Math.abs(d - cell) <= 0.15 * cell).length;
            if (narrowSteps.length >= 2 ? whole >= 0.7 * narrowSteps.length : best.fraction >= 0.95 && steps.length >= 12) lineCell = cell;
        }
    }
    const monoGlyphs = new Set();
    let shortCodeCandidates = null;
    if (lineCell) glyphs.forEach(g => monoGlyphs.add(g));
    else {
        const cellNear = MONO_ADVANCE * size;
        const multiple = (d, cell) => { const k = Math.round(d / cell); return k >= 1 && k <= 4 && Math.abs(d - k * cell) <= 0.1 * cell ? k : 0; };
        for (let start = 0; start < steps.length;) {
            const cell = steps[start];
            if (cell < 0.88 * cellNear || cell > 1.12 * cellNear) { start++; continue; }
            let end = start, singles = 1;
            while (end + 1 < steps.length) {
                const k = multiple(steps[end + 1], cell);
                if (!k || (k > 1 && !(end + 2 < steps.length && multiple(steps[end + 2], cell) === 1))) break;
                if (k === 1) singles++;
                end++;
            }
            const run = glyphs.slice(start, end + 2);
            const telling = run.some(g => NARROW_MONO_HINT.test(g.text)) || run.every(g => /^[0-9.,:;]$/.test(g.text));
            if (singles >= 3 && telling) for (const g of run) monoGlyphs.add(g);
            start = end + 1;
        }
        shortCodeCandidates = words.filter(word => {
            if (word.length < 3 || word.some(g => monoGlyphs.has(g))) return false;
            if (!word.some(g => NARROW_MONO_HINT.test(g.text)) && !word.every(g => /^[0-9]$/.test(g.text))) return false;
            return centerSteps(word).every(d => Math.abs(d - cellNear) <= 0.08 * cellNear);
        });
    }
    return { lineCell, monoGlyphs, shortCodeCandidates };
}

async function propagateMonoClusters(clusters) {
    const votedByText = new Map();
    for (const c of clusters) {
        if (!c.majority || !isWordChar(c.majority) || (!c.mono && !c.proportional)) continue;
        let entry = votedByText.get(c.majority);
        if (!entry) { entry = { mono: [], prop: [] }; votedByText.set(c.majority, entry); }
        (c.mono > c.proportional ? entry.mono : entry.prop).push(c);
    }
    for (const cluster of clusters) {
        await flushReadBacks();
        if (!cluster.majority || !isWordChar(cluster.majority) || cluster.mono || cluster.proportional) continue;
        const entry = votedByText.get(cluster.majority);
        if (!entry || !entry.mono.length) continue;
        let bestMono = null;
        for (const other of entry.mono) {
            const score = lookAlike(cluster, other, 0.85);
            if (score >= 0.85 && (!bestMono || score > bestMono.score)) bestMono = { score, other };
        }
        if (!bestMono) continue;
        let beaten = false;
        for (const other of entry.prop) {
            const score = lookAlike(cluster, other, bestMono.score);
            if (score > bestMono.score || (score === bestMono.score && other.id < bestMono.other.id)) { beaten = true; break; }
        }
        if (!beaten) cluster.mono = 1; else cluster.proportional = 1;
    }
}

const familyOfCluster = cluster => cluster.mono > cluster.proportional ? 'mono'
    : cluster.faceScores && Math.max(...['serif-regular', 'serif-italic', 'serif-bold', 'serif-bolditalic'].map(id => cluster.faceScores[id]?.score || 0)) >=
        Math.max(...['sans-regular', 'sans-italic', 'sans-bold', 'sans-bolditalic'].map(id => cluster.faceScores[id]?.score || 0)) ? 'serif' : 'sans';
const strokeRatio = cluster => cluster.best?.fontSize ? cluster.stroke / (R * cluster.best.fontSize) : null;

function computeUsualStrokes(allGlyphs) {
    const usualStroke = {};
    for (const family of ['serif', 'sans', 'mono']) {
        usualStroke[family] = median(allGlyphs.filter(g => isWordChar(g.text) && g.cluster.majority === g.text && familyOfCluster(g.cluster) === family && strokeRatio(g.cluster)).map(g => strokeRatio(g.cluster)));
    }
    const usualByLetter = {};
    for (const glyph of allGlyphs) {
        if (!isWordChar(glyph.text) || glyph.cluster.majority !== glyph.text || !strokeRatio(glyph.cluster)) continue;
        (usualByLetter[`${familyOfCluster(glyph.cluster)}\u0000${glyph.text}`] ||= []).push(strokeRatio(glyph.cluster));
    }
    const usualByLetterValue = new Map();
    for (const [key, values] of Object.entries(usualByLetter)) {
        if (values.length >= 5) usualByLetterValue.set(key, values.sort((a, b) => a - b)[Math.floor(values.length * 0.35)]);
    }
    const usualFor = (family, text) => usualByLetterValue.get(`${family}\u0000${text}`) ?? usualStroke[family];
    return { usualStroke, usualFor };
}

function buildPlanLine(info, segmented, pageSize, usualFor) {
    const { glyphs, size } = segmented;
    let words = segmented.words.map(word => [...word]);
    const letters = word => word.filter(g => isWordChar(g.text));
    const vote = word => {
        const counts = { mono: 0, serif: 0, sans: 0 };
        for (const g of letters(word)) counts[familyOfCluster(g.cluster)]++;
        return counts;
    };
    const lineCounts = { mono: 0, serif: 0, sans: 0 };
    for (const word of words) for (const [k, v] of Object.entries(vote(word))) lineCounts[k] += v;
    const rankedFamilies = Object.entries(lineCounts).sort((a, b) => b[1] - a[1]);
    const lineFamily = rankedFamilies[0][1] ? rankedFamilies[0][0] : 'serif';
    const familyFor = word => {
        if (info.monoCell) return 'mono';
        const counts = vote(word);
        const total = counts.mono + counts.serif + counts.sans;
        if (!total) return null;
        if (counts.mono * 2 > total) return 'mono';
        const proportional = counts.serif >= counts.sans ? 'serif' : 'sans';
        if (lineFamily !== 'mono' && proportional !== lineFamily && !(total >= 5 && counts[proportional] >= 0.8 * total)) return lineFamily;
        return proportional;
    };
    let families = words.map(familyFor);
    families = families.map((f, i) => f ?? (families[i - 1] && families[i - 1] === families[i + 1] ? families[i - 1] : families[i - 1] ?? families[i + 1] ?? lineFamily));
    const monoSteps = [];
    words.forEach((word, i) => { if (families[i] === 'mono') monoSteps.push(...centerSteps(word)); });
    const monoSizes = words.flatMap((word, i) => families[i] === 'mono' ? letters(word).map(g => g.cluster.faceScores?.['mono-regular']?.fontSize).filter(Boolean) : []);
    const cell = info.monoCell || (info.page.kind === 'raster' ? null
        : monoSteps.length >= 3 ? median(monoSteps) : monoSizes.length ? MONO_ADVANCE * median(monoSizes) : null);
    const mergedWords = [words[0]], mergedFamilies = [families[0]], spaceCounts = [];
    const cellular = g => isWordChar(g.text) || /^[.,:;'"!?()[\]{}<>/\\|_+\-=*&^%$#@~`]$/.test(g.text);
    for (let i = 1; i < words.length; i++) {
        const a = words[i - 1][words[i - 1].length - 1], b = words[i][0];
        if (cell && families[i - 1] === 'mono' && families[i] === 'mono' && cellular(a) && cellular(b)) {
            const cells = Math.round((centerX(b) - centerX(a)) / cell);
            if (cells <= 1) { mergedWords[mergedWords.length - 1].push(...words[i]); continue; }
            spaceCounts.push(cells - 1);
        } else spaceCounts.push(1);
        mergedWords.push(words[i]);
        mergedFamilies.push(families[i]);
    }
    words = mergedWords;
    families = mergedFamilies;
    const styleFor = (word, family) => {
        const ls = letters(word);
        let italic;
        if (word.slant && ls.length >= 3) italic = word.slant.angle >= 8 && word.slant.gain >= 1.05;
        else {
            const s = ls.reduce((acc, g) => acc + g.cluster.slanted, 0), u = ls.reduce((acc, g) => acc + g.cluster.upright, 0);
            italic = s > u;
        }
        const ratios = ls.filter(g => strokeRatio(g.cluster) && usualFor(family, g.text) > 0).map(g => strokeRatio(g.cluster) / usualFor(family, g.text));
        const ratio = ratios.length ? median(ratios) : 0;
        let bold = ratio >= (ls.length >= 2 ? 1.35 : 1.6);
        if (!bold && ratio >= 1.25 && ls.length >= 2) {
            const variant = italic ? ['italic', 'bolditalic'] : ['regular', 'bold'];
            const lean = ls.reduce((sum, g) => sum + ((g.cluster.faceScores?.[`${family}-${variant[1]}`]?.score ?? 0) - (g.cluster.faceScores?.[`${family}-${variant[0]}`]?.score ?? 0)), 0);
            bold = lean > 0;
        }
        return bold && italic ? 'bolditalic' : bold ? 'bold' : italic ? 'italic' : 'regular';
    };
    let faceIds = words.map((word, i) => `${families[i] || lineFamily}-${styleFor(word, families[i] || lineFamily)}`);
    if (pageSize && size >= 1.12 * pageSize) {
        const ratios = words.flatMap((word, i) => letters(word).filter(g => strokeRatio(g.cluster)).map(g => strokeRatio(g.cluster) / usualFor(families[i] || lineFamily, g.text)));
        if (ratios.length >= 4 && median(ratios) >= 1.15) faceIds = faceIds.map(id => id.replace(/-(regular|italic)$/, (_, s) => s === 'italic' ? '-bolditalic' : '-bold'));
    }
    const sizeFor = faceId => median(glyphs.filter(g => isWordChar(g.text) && g.cluster.faceScores?.[faceId]).map(g => g.cluster.faceScores[faceId].fontSize)) || size;
    const sizes = {}, items = [];
    const codeLine = lineFamily === 'mono';
    const wrapMark = g => codeLine && ['↩', '↪', '←', '→'].includes(g.text);
    const formulaKey = g => g.formula?.key ?? null;
    const formulas = {};
    for (const g of glyphs) if (g.formula) formulas[g.formula.key] = g.formula.latex;
    const byFormula = body => body.reduce((runs, g) => {
        const last = runs[runs.length - 1];
        if (last && formulaKey(last[0]) === formulaKey(g)) last.push(g); else runs.push([g]);
        return runs;
    }, []);
    words.forEach((word, wi) => {
        const face = faceIds[wi];
        const wordSize = +(sizes[face] ??= sizeFor(face)).toFixed(2);
        const parts = [];
        let body = word;
        if (wi === 0 && body.length > 1 && wrapMark(body[0])) { parts.push({ glyphs: [body[0]], artifact: true }); body = body.slice(1); }
        const tail = wi === words.length - 1 && body.length > 1 && wrapMark(body[body.length - 1]) ? body[body.length - 1] : null;
        if (tail) body = body.slice(0, -1);
        if (body.length === 1 && wrapMark(body[0]) && (wi === 0 || wi === words.length - 1)) parts.push({ glyphs: body, artifact: true });
        else for (const run of byFormula(body)) parts.push({ glyphs: run, artifact: false, formula: formulaKey(run[0]) });
        if (tail) parts.push({ glyphs: [tail], artifact: true });
        parts.forEach((part, pi) => {
            const next = parts[pi + 1];
            items.push({ kind: 'text', text: part.glyphs.map(g => g.text).join(''), x0: part.glyphs[0].bbox.x0,
                x1: next ? next.glyphs[0].bbox.x0 : part.glyphs[part.glyphs.length - 1].bbox.x1,
                face, size: wordSize, color: part.glyphs[0].color, glyphs: part.glyphs.map(g => g.id),
                ...(part.artifact ? { artifact: true } : {}), ...(part.formula ? { formula: part.formula } : {}) });
        });
        if (wi + 1 < words.length) {
            const left = formulaKey(word[word.length - 1]), right = formulaKey(words[wi + 1][0]);
            items.push({ kind: 'space', text: ' '.repeat(spaceCounts[wi]), x0: word[word.length - 1].bbox.x1, x1: words[wi + 1][0].bbox.x0, face, size: wordSize,
                ...(left && left === right ? { formula: left } : {}) });
        }
    });
    const bottoms = glyphs.filter(g => /^[A-Za-z0-9]$/.test(g.text) && !/[gjpqyQ]/.test(g.text)).map(g => g.bbox.y1);
    const baseline = bottoms.length ? median(bottoms) : info.line.baseline;
    return { id: info.line.id, artifact: false, source: info.source, family: lineFamily, baseline: +baseline.toFixed(3),
        bbox: info.line.bbox, items, text: items.map(item => item.text).join(''), ...(info.raw != null ? { ocr: info.raw } : {}),
        ...(Object.keys(formulas).length ? { formulas } : {}) };
}

async function buildTypographyPlan({ pages, clusters, infos, allGlyphs, lineInfo, report }) {
    for (const cluster of clusters) Object.assign(cluster, { stroke: cluster.stroke ?? strokeWidth(cluster.rep.raster), mono: 0, proportional: 0, slanted: 0, upright: 0 });
    const pitches = new Map();
    const { rightGaps, leftGaps } = collectLetterGaps(infos, pitches);
    const lineWords = new Map();
    for (const info of infos) {
        const size = lineSizeOf(info, pitches);
        const segmented = segmentLineWords(info, size, ideographPitch(info, pitches), rightGaps, leftGaps);
        if (!segmented) continue;
        lineWords.set(info, segmented);
        const { lineCell, monoGlyphs, shortCodeCandidates } = detectLineMono(segmented.glyphs, segmented.words, size);
        info.monoCell = lineCell;
        info.shortCodeCandidates = shortCodeCandidates;
        for (const word of segmented.words) {
            const wordLetters = word.filter(g => isWordChar(g.text));
            const wordSteps = centerSteps(word);
            const mean = wordSteps.reduce((a, b) => a + b, 0) / (wordSteps.length || 1);
            const cv = wordSteps.length ? Math.sqrt(wordSteps.reduce((a, d) => a + (d - mean) ** 2, 0) / wordSteps.length) / mean : 0;
            for (const g of wordLetters) {
                if (monoGlyphs.has(g)) g.cluster.mono++;
                else if (wordLetters.length >= 4 && cv > 0.12) g.cluster.proportional++;
            }
            if (wordLetters.length >= 3) {
                const { angle, gain } = slantOf(wordLetters, info.line.baseline);
                const key = angle >= 8 && gain >= 1.05 ? 'slanted' : angle <= 4 ? 'upright' : null;
                if (key) for (const g of wordLetters) g.cluster[key]++;
                word.slant = { angle, gain };
            }
        }
    }
    for (const info of infos) {
        for (const word of info.shortCodeCandidates || []) {
            const letters = word.filter(g => isWordChar(g.text));
            if (letters.length && letters.every(g => g.cluster.proportional === 0)) for (const g of letters) g.cluster.mono++;
        }
    }
    await propagateMonoClusters(clusters);
    const { usualStroke, usualFor } = computeUsualStrokes(allGlyphs);
    const plan = { faces: FACES.map(({ id, family, style }) => ({ id, family, style })), pages: [] };
    for (const page of pages) {
        const pagePlan = { page: page.page, width: page.width, height: page.height, viewportTransform: page.viewportTransform, kind: page.kind, lines: [] };
        const pageInfos = page.lines.map(line => lineInfo.get(line.id)).filter(Boolean);
        const pageSize = median(pageInfos.flatMap(info => info.line.glyphs.filter(g => isWordChar(g.text) && glyphEm(g)).map(glyphEm)));
        for (const info of pageInfos) {
            const segmented = lineWords.get(info);
            if (segmented) pagePlan.lines.push(buildPlanLine(info, segmented, pageSize, usualFor));
        }
        plan.pages.push(pagePlan);
    }
    report.typography = { usualStroke };
    return plan;
}

/** One document's aligner. Usage: prepare(pages); read(lines, texts) as OCR arrives;
 * decodable/decode for lines the learned shapes already cover; finish(rereads) at the end. */
export function createAligner({ scanned = false } = {}) {
    const costs = scanned ? { merge: 1.6, split: 1.6, aspect: 3 } : { merge: 3.5, split: 3.0, aspect: 0 };
    const clusterIoU = scanned ? 0.95 : 0.92;
    const report = { notes: [], corrections: [], unresolved: [], shapeMismatches: [], stats: {}, timings: {} };
    let pages = [], allGlyphs = [], clusters = [], lineInfo = new Map(), scored = false;
    const lineById = new Map();

    async function prepare(documentPages) {
        const started = performance.now();
        pages = documentPages;
        for (const page of pages) for (const line of page.lines) {
            lineById.set(line.id, { page, line });
            await flushReadBacks();
            for (const glyph of line.glyphs) {
                glyph.lineId = line.id;
                glyph.page = page.page;
                glyph.drop = (glyph.bbox.y1 - line.baseline) / (line.height || 1);
                glyph.middle = ((glyph.bbox.y0 + glyph.bbox.y1) / 2 - line.baseline) / (line.height || 1);
                glyph.raster = rasterize(glyph);
                glyph.text = undefined;
                allGlyphs.push(glyph);
            }
        }
        clusters = clusterGlyphs(allGlyphs, clusterIoU);
        report.timings.prepareMs = Math.round(performance.now() - started);
        return { glyphs: allGlyphs.length, clusters: clusters.length };
    }

    function assign(info, result) {
        Object.assign(info, result);
        for (const unit of result.units) {
            for (const glyph of unit.glyphs) {
                glyph.unit = unit;
                glyph.text = unit.type === 'skipGlyph' ? null
                    : unit.type === 'split' ? (glyph === unit.glyphs[0] ? unit.chars.map(c => c.ch).join('') : '')
                        : unit.chars.map(c => c.ch).join('');
            }
        }
    }
    function tally() {
        for (const cluster of clusters) {
            const votes = new Map();
            let continuation = 0, heads = 0;
            for (const glyph of cluster.members) {
                const info = lineInfo.get(glyph.lineId);
                if (!info || !glyph.unit || info.source !== 'ocr') continue;
                if (['match', 'lig'].includes(glyph.unit.type) && glyph.text) votes.set(glyph.text, (votes.get(glyph.text) || 0) + 1);
                if (glyph.unit.type === 'split') { if (glyph === glyph.unit.glyphs[0]) heads++; else continuation++; }
            }
            cluster.heads = heads;
            const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
            cluster.votes = Object.fromEntries(ranked);
            cluster.total = ranked.reduce((sum, [, count]) => sum + count, 0);
            cluster.majority = ranked[0]?.[0] ?? null;
            cluster.support = ranked[0]?.[1] ?? 0;
            cluster.tied = ranked.length > 1 && ranked[0][1] === ranked[1][1];
            cluster.continuation = continuation;
        }
    }
    function textFor(line, raw) {
        let text = normalize(raw ?? '', line.id, report.notes);
        const first = line.glyphs[0];
        if (/^[-*]\s/.test(text) && first && isFilledDisc(first, line.height, { allowSmallHollow: true })) {
            text = '•' + text.slice(1);
            report.notes.push(`${line.id}: Markdown list marker restored as the source bullet glyph`);
        }
        return text;
    }
    function read(lines, texts) {
        scored = false;
        lines.forEach((line, i) => {
            const info = { page: lineById.get(line.id).page, line, raw: texts[i], text: textFor(line, texts[i]), source: 'ocr' };
            lineInfo.set(line.id, info);
            assign(info, alignLine(line, info.text, false, costs));
        });
        tally();
        for (const line of lines) assign(lineInfo.get(line.id), alignLine(line, lineInfo.get(line.id).text, true, costs));
        tally();
    }
    const decodeTrusted = cluster => cluster.majority && !cluster.tied && cluster.support >= 2 && cluster.support >= 0.8 * cluster.total &&
        !cluster.heads && !cluster.continuation && (!CONFUSABLE.some(set => set.includes(cluster.majority)) || cluster.support >= 3);
    function decodable(line) {
        if (line.image || line.hasMath) return false;
        return line.glyphs.length > 0 && line.glyphs.every(g => decodeTrusted(g.cluster));
    }
    function decode(line) {
        scored = false;
        const units = [];
        line.glyphs.forEach((glyph, j) => {
            const gap = j ? glyph.bbox.x0 - line.glyphs[j - 1].bbox.x1 : 0;
            const chars = Array.from(glyph.cluster.majority).map((ch, k) => ({ ch, spaceBefore: k === 0 && j > 0 && gap > 0.6 * line.height }));
            units.push({ type: chars.length > 1 ? 'lig' : 'match', chars, glyphs: [glyph] });
        });
        const info = { page: lineById.get(line.id).page, line, raw: null, text: units.map(u => u.chars.map(c => (c.spaceBefore ? ' ' : '') + c.ch).join('')).join(''), source: 'shapes', tau: 0.3 * line.height };
        lineInfo.set(line.id, info);
        assign(info, { units, cost: 0, tau: info.tau });
    }
    const isRead = line => lineInfo.has(line.id) && lineInfo.get(line.id).source !== 'shapes';

    function readingNeeds() {
        const needs = new Map();
        for (const cluster of clusters) {
            if (decodeTrusted(cluster) || cluster.heads || cluster.continuation) continue;
            const readCount = cluster.members.filter(g => isRead(lineById.get(g.lineId).line)).length;
            if (readCount >= cluster.members.length) continue;
            needs.set(cluster, cluster.total === 0 ? Math.min(2, cluster.members.length) : 1);
        }
        return needs;
    }
    function coverLines(candidates, needs) {
        const remaining = new Map(needs);
        const n = candidates.length;
        const gain = new Int32Array(n);
        const clustersOf = new Array(n);
        const linesOf = new Map();
        for (let i = 0; i < n; i++) {
            const seen = [];
            for (const g of candidates[i].glyphs) {
                const c = g.cluster;
                if (remaining.get(c) > 0 && !seen.includes(c)) {
                    seen.push(c);
                    let list = linesOf.get(c);
                    if (!list) { list = []; linesOf.set(c, list); }
                    list.push(i);
                }
            }
            clustersOf[i] = seen;
            gain[i] = seen.length;
        }
        const chosen = [];
        for (;;) {
            let bestIdx = -1, bestGain = 0;
            for (let i = 0; i < n; i++) if (gain[i] > bestGain) { bestGain = gain[i]; bestIdx = i; }
            if (bestIdx < 0) break;
            chosen.push(candidates[bestIdx]);
            gain[bestIdx] = 0;
            for (const c of clustersOf[bestIdx]) {
                const r = remaining.get(c);
                if (r > 1) remaining.set(c, r - 1);
                else if (r === 1) {
                    remaining.set(c, 0);
                    for (const idx of linesOf.get(c)) if (gain[idx] > 0) gain[idx]--;
                }
            }
        }
        return chosen;
    }

    async function finish(rereads = new Map(), { realign = true } = {}) {
        const started = performance.now();
        const infos = [...lineInfo.values()];
        if (realign) {
            for (const info of infos) if (info.source === 'ocr') assign(info, alignLine(info.line, info.text, true, costs));
            tally();
            scored = false;
        }
        if (!scored) {
            await scoreClusterFaces(clusters);
            await resolveConfusableFamilies(clusters);
            scored = true;
            report.timings.scoringMs = Math.round(performance.now() - started);
        } else {
            report.timings.scoringMs = 0;
        }
        const rereadRequests = findGlyphEvidence(clusters, infos, allGlyphs, rereads, scanned, report);
        report.timings.evidenceMs = Math.round(performance.now() - started) - report.timings.scoringMs;
        const plan = await buildTypographyPlan({ pages, clusters, infos, allGlyphs, lineInfo, report });
        report.timings.finishMs = Math.round(performance.now() - started);
        const covered = allGlyphs.filter(g => g.text !== null && g.text !== undefined).length;
        const unitTypes = {};
        for (const info of infos) for (const unit of info.units) unitTypes[unit.type] = (unitTypes[unit.type] || 0) + 1;
        report.stats = { glyphs: allGlyphs.length, glyphsWithText: covered, coverage: +(covered / allGlyphs.length).toFixed(4), clusters: clusters.length,
            units: unitTypes, ocrLines: infos.filter(i => i.source === 'ocr').length, decodedLines: infos.filter(i => i.source === 'shapes').length,
            corrections: report.corrections.length, unresolved: report.unresolved.length, shapeMismatches: report.shapeMismatches.length };
        scaledRasters.clear();
        return { plan, report, rereadRequests: [...rereadRequests].map(glyph => ({ glyph, line: lineById.get(glyph.lineId).line })) };
    }

    return { prepare, read, decodable, decode, finish, report, readingNeeds, coverLines, isRead,
        lines: () => pages.flatMap(p => p.lines), clusters: () => clusters, infoOf: line => lineInfo.get(line.id) };
}
