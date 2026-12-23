// Geometry is processing-only: cached/client blocks contain the public contract,
// while region recognition can still address individual source glyphs.
const sourceLines = new WeakMap();
const FONT_FIELDS = ['fontName', 'fontFamily', 'fontStyle', 'fontWeight'];
// A run boundary: typography, and a sub- or superscript drawn apart from its row.
const RUN_FIELDS = [...FONT_FIELDS, 'script', 'tocNumber'];
const MONOSPACE = /mono|courier|consol|menlo|typewriter|inconsolata|fixedsys|source ?code|\bcode\b/iu;
// "(3.4)", "(2.1a)", "(A.12)": an equation's number beside it.
const EQUATION_NUMBER = /^\(\s*[\dA-Z]{1,3}(?:\s*[.\-–]\s*[\dA-Za-z]{1,3}){0,3}\s*\)$/u;
// A list item's marker at the start of a row.
const BULLET = /^\s*[•◦▪▫●○■□‣⁃∙➢►▶❖✓✔]\s/u;
const NUMBERED = /^\s*(?:\(?(?:\d{1,3}|[a-z]|[ivxlc]{1,5})[.)])\s/iu;
// A row of a program listing: a line number before code, a statement or brace at its end, a comment or directive.
const CODE_ROW = /^\s*\d{1,4}(?:\s|$)|[;{}]\s*$|^\s*(?:\/\/|\/\*|\*\/|#\s*(?:include|define|if|endif|ifdef|ifndef)\b)|^\s*(?:int|char|void|return|struct|typedef|unsigned|long|static|const|if|else|for|while|switch|case|break|def|import|from|class|public|private)\b.*[;:({=]/u;

export const CJK_TEXT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー、。「」『』\uFF01-\uFF60]/u;
export const JP_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
export const JP_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]/u;
export const KANA_ONLY = /^[\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u;
export const CAPTION_LINE = /^\s*(?:fig(?:ure)?|table|tab|listing|chart|şekil|tablo|resim|grafik|abb(?:ildung)?|tabelle|tableau|figura|tabla|рис(?:унок)?|табл(?:ица)?|图|表|圖)\.?\s*[\dIVXivx]/iu;

export function median(values) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    return sorted.length ? sorted[sorted.length >> 1] : null;
}

function weightedMedian(samples) {
    if (!samples.length) return null;
    const sorted = samples.filter(sample => sample.value > 0 && sample.weight > 0).sort((a, b) => a.value - b.value);
    const halfway = sorted.reduce((sum, sample) => sum + sample.weight, 0) / 2;
    let weight = 0;
    for (const sample of sorted) {
        weight += sample.weight;
        if (weight >= halfway) return sample.value;
    }
    return null;
}

export function bboxUnion(first, second) {
    if (second !== undefined) {
        return {
            x0: Math.min(first.x0, second.x0), y0: Math.min(first.y0, second.y0),
            x1: Math.max(first.x1, second.x1), y1: Math.max(first.y1, second.y1)
        };
    }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const box of first) {
        if (box.x0 < x0) x0 = box.x0;
        if (box.y0 < y0) y0 = box.y0;
        if (box.x1 > x1) x1 = box.x1;
        if (box.y1 > y1) y1 = box.y1;
    }
    return { x0, y0, x1, y1 };
}

export function bboxArea(box) {
    return Math.max(0, box.x1 - box.x0) * Math.max(0, box.y1 - box.y0);
}

export function bboxOverlapArea(a, b) {
    return Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) *
        Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
}

export function bboxOverlaps(a, b) {
    return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}

export function bboxNear(a, b, distance = 0) {
    return a.x0 - distance <= b.x1 && b.x0 - distance <= a.x1 && a.y0 - distance <= b.y1 && b.y0 - distance <= a.y1;
}

export function bboxCentre(box) {
    return { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 };
}

export function pointInBbox(point, box, inclusive = true) {
    return inclusive
        ? point.x >= box.x0 && point.x <= box.x1 && point.y >= box.y0 && point.y <= box.y1
        : point.x > box.x0 && point.x < box.x1 && point.y > box.y0 && point.y < box.y1;
}

export function yOverlapShare(a, b) {
    const minH = Math.min(a.y1 - a.y0, b.y1 - b.y0);
    if (!(minH > 0)) return 0;
    return Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0)) / minH;
}

export function clampBbox(box, width, height) {
    const clamp = (v, limit) => +Math.min(limit, Math.max(0, v)).toFixed(1);
    return { x0: clamp(box.x0, width), y0: clamp(box.y0, height), x1: clamp(box.x1, width), y1: clamp(box.y1, height) };
}

export function transformRect(rect, transform) {
    const [a, b, c, d, e, f] = transform;
    const [rx0, ry0, rx1, ry1] = rect;
    const xs = [a * rx0 + c * ry0 + e, a * rx0 + c * ry1 + e, a * rx1 + c * ry0 + e, a * rx1 + c * ry1 + e];
    const ys = [b * rx0 + d * ry0 + f, b * rx0 + d * ry1 + f, b * rx1 + d * ry0 + f, b * rx1 + d * ry1 + f];
    return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

/** Group items with `.bbox` into visual rows sorted top-to-bottom (items left-to-right unless `sortItemsByX` is false). */
export function groupVisualRows(items, { sortBy, match, sortItemsByX = true } = {}) {
    const ordered = sortBy ? [...items].sort(sortBy) : items;
    const rows = [];
    for (const item of ordered) {
        const box = item.bbox;
        const row = rows.find(r => match ? match(r, item) : yOverlapShare(r, box) >= 0.5);
        if (row) {
            row.items.push(item);
            if (box.x0 < row.x0) row.x0 = box.x0;
            if (box.y0 < row.y0) row.y0 = box.y0;
            if (box.x1 > row.x1) row.x1 = box.x1;
            if (box.y1 > row.y1) row.y1 = box.y1;
        } else {
            rows.push({ x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1, items: [item] });
        }
    }
    rows.sort((a, b) => a.y0 - b.y0);
    if (sortItemsByX) {
        for (const row of rows) row.items.sort((a, b) => a.bbox.x0 - b.bbox.x0);
    }
    return rows;
}

// Kangxi radicals, vertical forms and CJK compatibility forms some PDFs map their glyphs to (⼈ for 人, ︒ for 。): their
// standard characters, as copied text and search expect.
const CJK_COMPATIBILITY = /[\u2E80-\u2FDF\uFE10-\uFE1F\uFE30-\uFE4F]/gu;

function clean(text) {
    return text.replace(/\s+/gu, ' ').replace(CJK_COMPATIBILITY, ch => ch.normalize('NFKC')).trim();
}

function weight(text) {
    return Math.max(1, (text.match(/[\p{L}\p{N}]/gu) || []).length);
}

export function safePdfUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const url = new URL(value);
        return ['http:', 'https:', 'mailto:'].includes(url.protocol) && !url.username && !url.password
            ? url.href : null;
    } catch { return null; }
}

export function pageHref(page, baseHref) {
    if (!baseHref) return `#pdf-page-${page}`;
    const url = new URL(baseHref);
    url.searchParams.set('page', String(page));
    url.searchParams.delete('ch');
    url.searchParams.delete('local');
    url.hash = '';
    return url.href;
}

export async function resolvePdfDestPage(pdfDocument, dest, signal = null) {
    if (dest === undefined || dest === null || !pdfDocument) return null;
    const destination = typeof dest === 'string' ? await pdfDocument.getDestination(dest) : dest;
    signal?.throwIfAborted();
    const reference = Array.isArray(destination) ? destination[0] : null;
    const index = Number.isInteger(reference) ? reference
        : reference && typeof reference === 'object' ? await pdfDocument.getPageIndex(reference) : -1;
    signal?.throwIfAborted();
    return Number.isInteger(index) && index >= 0 && index < pdfDocument.numPages ? index + 1 : null;
}

function linkForBox(box, links) {
    let best;
    let bestCoverage = 0.35;
    for (const link of links) {
        const coverage = bboxOverlapArea(box, link.bbox) / Math.max(1, bboxArea(box));
        if (coverage > bestCoverage) {
            best = link;
            bestCoverage = coverage;
        }
    }
    return best && (best.page !== undefined ? { page: best.page } : { url: best.url });
}

/** Resolve link annotations and express their rectangles in the same page coordinates as native text. */
export async function nativePdfLinks(page, pdfDocument, viewport = page.getViewport({ scale: 1 })) {
    const annotations = await page.getAnnotations({ intent: 'display' });
    const links = [];
    for (const annotation of annotations) {
        if (annotation.subtype !== 'Link' || !Array.isArray(annotation.rect) || annotation.rect.length !== 4) continue;
        let target;
        const url = safePdfUrl(annotation.url);
        if (url) target = { url };
        else if (annotation.dest !== undefined && pdfDocument) {
            try {
                const pageNumber = await resolvePdfDestPage(pdfDocument, annotation.dest);
                if (pageNumber !== null) target = { page: pageNumber };
            } catch { /* An unresolved PDF action is left inert. */ }
        }
        if (!target) continue;
        const bbox = transformRect(annotation.rect, viewport.transform);
        if (validBbox(bbox)) links.push({ bbox, ...target });
    }
    return links;
}

// The reader's own text-layer PDFs (local/text-layer) keep each formula's LaTeX in the structure tree: a Formula
// element whose /Alt is the LaTeX, linked by marked-content ids to the readable invisible text over the drawing.
// Other tagged PDFs' Formula /Alt texts are descriptions for screen readers, not LaTeX: only ours are read.
const readerTextLayers = new WeakMap();
export function isReaderTextLayer(pdfDocument) {
    if (!pdfDocument || typeof pdfDocument.getMetadata !== 'function') return Promise.resolve(false);
    if (!readerTextLayers.has(pdfDocument)) {
        // PDF.js keeps non-standard document information entries in a Map (info.Custom).
        readerTextLayers.set(pdfDocument, pdfDocument.getMetadata()
            .then(({ info }) => {
                const custom = info?.Custom;
                const value = custom instanceof Map ? custom.get('ReaderTextLayer') : custom?.ReaderTextLayer;
                return /^invisible text from source glyphs/u.test(typeof value === 'string' ? value : '');
            })
            .catch(() => false));
    }
    return readerTextLayers.get(pdfDocument);
}
// The layout model's pictures a reader text layer records for the pages it read (document information
// ReaderPictures: page number -> [x0, y0, x1, y1] in PDF space); null for a page it does not list, or another PDF.
const readerPictureLists = new WeakMap();
export async function readerPictures(page, pdfDocument) {
    if (!readerPictureLists.has(pdfDocument)) {
        readerPictureLists.set(pdfDocument, isReaderTextLayer(pdfDocument).then(async ours => {
            if (!ours) return {};
            const custom = (await pdfDocument.getMetadata()).info?.Custom;
            const value = custom instanceof Map ? custom.get('ReaderPictures') : custom?.ReaderPictures;
            const parsed = typeof value === 'string' ? JSON.parse(value) : {};
            return parsed && typeof parsed === 'object' ? parsed : {};
        }).catch(() => ({})));
    }
    const boxes = (await readerPictureLists.get(pdfDocument))[page.pageNumber];
    return Array.isArray(boxes) && boxes.every(box => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)) ? boxes : null;
}

/** What the text layer already knows about a reader text-layer page (an empty map for any other PDF), by
 * marked-content id: `block` { key, role } is the paragraph (P), heading (H1, H2) or display formula the text
 * layer wrote that text into, one layout block each; `formula` { key, latex, display } a formula's LaTeX.
 * A Formula directly under the Document element is a display formula (without /Alt: read as text, low and mid
 * levels); one inside a paragraph is inline. */
/** A reader text-layer page's items in its reading order (in place): each item takes the text layer's block and formula
 * (`structure` from `readerStructure`), the structured items follow the structure tree (the layout model's reading order,
 * not the order they were drawn in), and an item outside it (the source's own text — a figure's labels — drawn before
 * the text layer; an artifact) follows the structured item standing just before it on the page (above it, or left of
 * it on its row). Empty items (line ends) stay after the item drawn before them. Returns `content`. */
export function inReadingOrder(content, structure) {
    if (!structure?.size || !Array.isArray(content?.items)) return content;
    const rank = new Map();
    for (const id of structure.keys()) rank.set(id, rank.size);
    const units = [];
    for (const item of content.items) {
        const known = structure.get(item.markedContent);
        if (known?.block) item.block = known.block;
        if (known?.formula) item.formula = known.formula;
        const text = typeof item.str === 'string' && item.str.trim();
        if (!text && units.length) { units.at(-1).items.push(item); continue; }
        const [, , , d = 0, x = 0, y = 0] = item.transform || [];
        units.push({ items: [item], rank: rank.get(item.markedContent), x, top: -y, size: Math.max(1, Math.abs(d) || item.height || 1), index: units.length });
    }
    const structured = units.filter(unit => unit.rank !== undefined).sort((a, b) => a.rank - b.rank || a.index - b.index);
    if (!structured.length) return content;
    const before = (a, b) => a.top < b.top - 0.5 * Math.min(a.size, b.size) ||
        (Math.abs(a.top - b.top) <= 0.5 * Math.min(a.size, b.size) && a.x <= b.x);
    const after = new Map(structured.map(unit => [unit, []]));
    const leading = [];
    for (const unit of units) {
        if (unit.rank !== undefined) continue;
        let host = null;
        for (const other of structured) {
            if (!before(other, unit)) continue;
            if (!host || other.top > host.top + 0.5 * Math.min(other.size, host.size) || (Math.abs(other.top - host.top) <= 0.5 * Math.min(other.size, host.size) && other.x > host.x)) host = other;
        }
        (host ? after.get(host) : leading).push(unit);
    }
    content.items = [...leading, ...structured.flatMap(unit => [unit, ...after.get(unit)])].flatMap(unit => unit.items);
    return content;
}

export async function readerStructure(page, pdfDocument) {
    const structure = new Map();
    if (!(await isReaderTextLayer(pdfDocument))) return structure;
    const tree = await page.getStructTree().catch(() => null);
    let key = 0;
    const walk = (node, block) => {
        let formula = null;
        if (node.role === 'Formula') {
            const latex = typeof node.alt === 'string' ? node.alt.trim() : '';
            formula = { key: ++key, display: !block, ...(latex ? { latex } : {}) };
            // A display formula's region (PDF space): its readable text is fitted to it only roughly.
            if (!block && Array.isArray(node.bbox) && node.bbox.length === 4 && node.bbox.every(Number.isFinite)) formula.region = node.bbox;
            if (!block) block = { key: formula.key, role: 'Formula' };
        } else if (node.role && !['Root', 'Document'].includes(node.role)) {
            block = { key: ++key, role: node.role };
            // The layout block's region on the page (PDF space; a Figure's is shown as its source picture).
            if (Array.isArray(node.bbox) && node.bbox.length === 4 && node.bbox.every(Number.isFinite)) block.region = node.bbox;
        }
        for (const child of node.children || []) {
            if (child.type === 'content' && child.id) structure.set(child.id, { block, formula: formula?.latex ? formula : null });
            else if (child.role) walk(child, block);
        }
    };
    if (tree) walk(tree, null);
    return structure;
}

/** A right-to-left row in reading order whatever order its items were drawn in: right to left, with a run of
 * left-to-right parts (numbers, Latin words) kept left to right inside it (the bidi algorithm at word level). */
function orderRightToLeft(line) {
    const parts = line.parts.map(part => ({ ...part, text: part.text.replace(/^ /u, '') }))
        .sort((a, b) => (b.bbox.x0 + b.bbox.x1) - (a.bbox.x0 + a.bbox.x1));
    const ordered = [];
    for (let k = 0; k < parts.length;) {
        if (parts[k].rtl) { ordered.push(parts[k++]); continue; }
        const run = [];
        while (k < parts.length && !parts[k].rtl) run.push(parts[k++]);
        ordered.push(...run.reverse());
    }
    ordered.forEach((part, k) => {
        const previous = ordered[k - 1];
        const gap = previous ? Math.max(part.bbox.x0 - previous.bbox.x1, previous.bbox.x0 - part.bbox.x1) : 0;
        if (previous && gap > Math.min(part.size, previous.size) * 0.08) part.text = ' ' + part.text;
    });
    line.parts = ordered;
    line.text = ordered.map(part => part.text).join('');
    line.rtl = true;
}

const letterCount = text => (text.match(/[\p{L}\p{N}]/gu) || []).length;
const isMonospace = typography => MONOSPACE.test(`${typography.fontFamily || ''} ${typography.fontName || ''}`);

/** A text item's size, baseline origin and box in viewport pixels (null for a degenerate item); `angle`: the direction
 * its text runs (degrees, clockwise as shown), `corner` its top left as it runs, `length` along it. */
export function itemGeometry(item, viewport, style) {
    const matrix = viewport.transform;
    const point = (x, y) => ({ x: matrix[0] * x + matrix[2] * y + matrix[4], y: matrix[1] * x + matrix[3] * y + matrix[5] });
    const t = item.transform;
    const size = Math.hypot(t[2], t[3]) * viewport.scale;
    if (!(size > 0)) return null;
    const origin = point(t[4], t[5]);
    const end = point(t[4] + item.width * t[0] / Math.hypot(t[0], t[1]), t[5] + item.width * t[1] / Math.hypot(t[0], t[1]));
    const up = { x: (matrix[0] * t[2] + matrix[2] * t[3]) / size, y: (matrix[1] * t[2] + matrix[3] * t[3]) / size };
    const ascent = Number.isFinite(style.ascent) ? style.ascent : 0.8;
    const corners = [origin, end].flatMap(p => [
        { x: p.x + up.x * size * ascent, y: p.y + up.y * size * ascent },
        { x: p.x - up.x * size * (1 - ascent), y: p.y - up.y * size * (1 - ascent) }
    ]);
    return { size, origin, bbox: { x0: Math.min(...corners.map(p => p.x)), y0: Math.min(...corners.map(p => p.y)), x1: Math.max(...corners.map(p => p.x)), y1: Math.max(...corners.map(p => p.y)) },
        angle: Math.atan2(end.y - origin.y, end.x - origin.x) * 180 / Math.PI, corner: corners[0], length: Math.hypot(end.x - origin.x, end.y - origin.y) };
}

/** A reader text-layer page as its source lays it out (the text layer knows where each word stands): one block the
 * reader draws at the page's proportions with every text item at its place and every layout block's region
 * (paragraph, heading, table, formula), in viewport pixels; then each display formula (LaTeX), placed over its rows.
 * A figure's text is left to the source picture. Null when the page has no such text. */
export function placedPage(content, viewport) {
    const words = [];
    const regions = new Map();
    const formulas = new Map();   // display formulas: key -> math block
    let text = '';
    let previous = null;
    let previousStr = '';
    let spaced = false;   // the text layer wrote a space since the last word (italic words' boxes touch: no gap shows it)
    for (const item of content.items) {
        if (typeof item.str !== 'string') continue;
        if (!clean(item.str)) { spaced ||= /\s/u.test(item.str); continue; }
        const block = item.block;
        if (block?.region && block.role !== 'Figure' && !regions.has(block)) {
            regions.set(block, { role: block.role, bbox: transformRect(block.region, viewport.transform), index: regions.size });
        }
        const geometry = itemGeometry(item, viewport, {});
        if (!geometry) continue;
        const { size, bbox, angle } = geometry;
        if (item.formula?.display) {
            const formula = formulas.get(item.formula.key);
            if (item.formula.region) {
                formulas.set(item.formula.key, {
                    type: 'math', display: true, latex: item.formula.latex,
                    bbox: transformRect(item.formula.region, viewport.transform), placed: true
                });
            } else if (formula) formula.bbox = bboxUnion(formula.bbox, bbox);
            else formulas.set(item.formula.key, { type: 'math', display: true, latex: item.formula.latex, bbox, placed: true });
            continue;
        }
        const word = { text: clean(item.str), size: +size.toFixed(2), bbox: clampBbox(bbox, viewport.width, viewport.height) };
        // The source's emphasis: the text layer writes a bold or italic word in that Liberation face (PDF.js reports
        // its rebuilt subsets as weight 500: the face's name tells). The reader's family stays.
        const style = (content.styles || {})[item.fontName] || {}, face = style.sourceFontName || '';
        if (style.fontStyle === 'italic' || style.fontStyle === 'oblique' || /Italic/u.test(face)) word.fontStyle = 'italic';
        if (/-Bold/u.test(face)) word.fontWeight = 700;
        if (item.ruby) word.ruby = item.ruby;
        if (!(word.bbox.x1 > word.bbox.x0 && word.bbox.y1 > word.bbox.y0)) continue;
        // A picture's label: the source picture shows it (never erased or redrawn); its text is there to select and read.
        if (block?.role === 'Figure') word.art = true;
        // Its layout block's region, as the text layer says (a region's box, turned on a page read askew, also takes in
        // its neighbours' words).
        if (regions.has(block)) word.region = regions.get(block).index;
        // Text the source itself set (no text-layer block): placedSource keeps it only where the source shows it.
        if (!block) word.native = true;
        // A vertical CJK column (the text layer writes it straight down the page): drawn so in the reader. Text set at
        // any other angle (a scan's tilt, a label, a stamp) is drawn at that angle from its corner, along its length.
        if (Math.abs(angle - 90) <= 1) word.vertical = true;
        else if (Math.abs(angle) >= 0.05) Object.assign(word, { angle: +angle.toFixed(2), corner: { x: +geometry.corner.x.toFixed(1), y: +geometry.corner.y.toFixed(1) }, length: +geometry.length.toFixed(1) });
        // Words of one row read with a space where the source has a gap; rows read one per line.
        // (Down one column, for vertical words; along their line, for words at an angle.) CJK beside CJK takes a space
        // only where the text layer wrote one; in a vertical column never, nor beside a Latin word set in it (PDF.js
        // adds a space item where a column's pieces leave a gap: a comma not read, a sideways word's narrower letters).
        const near = 0.3 * Math.min(size, previous?.size ?? size);
        const along = word.angle !== undefined && previous?.angle !== undefined && Math.abs(word.angle - previous.angle) <= 1 && (() => {
            const r = previous.angle * Math.PI / 180, dx = word.corner.x - previous.corner.x, dy = word.corner.y - previous.corner.y;
            return { across: -dx * Math.sin(r) + dy * Math.cos(r), at: dx * Math.cos(r) + dy * Math.sin(r) };
        })();
        const sameRow = previous && (word.vertical
            ? previous.vertical && Math.abs(previous.bbox.x1 - word.bbox.x1) <= near && word.bbox.y0 >= previous.bbox.y1 - 0.25 * size
            : along ? Math.abs(along.across) <= near && along.at >= previous.length - 0.25 * size
                : !previous.vertical && word.angle === undefined && previous.angle === undefined && Math.abs(previous.bbox.y1 - word.bbox.y1) <= near && word.bbox.x0 >= previous.bbox.x1 - 0.25 * size);
        const gap = sameRow && (word.vertical ? word.bbox.y0 - previous.bbox.y1 : along ? along.at - previous.length : word.bbox.x0 - previous.bbox.x1);
        const prior = CJK_TEXT.test(previous?.text.slice(-1) ?? ''), cjk = prior && CJK_TEXT.test(word.text[0]);
        const before = !previous ? '' : sameRow ? ((prior || CJK_TEXT.test(word.text[0])) && word.vertical ? '' : spaced || (!cjk && gap > 0.08 * size) || /\s$/u.test(previousStr) ? ' ' : '') : '\n';
        spaced = false;
        if (before) word.before = before;
        text += before + word.text;
        words.push(word);
        previous = word;
        previousStr = item.str;
    }
    if (!text) return null;
    return [{ type: 'text', kind: 'page', text, runs: [{ type: 'text', text, fontScale: 1 }],
        bbox: { x0: 0, y0: 0, x1: +viewport.width.toFixed(1), y1: +viewport.height.toFixed(1) }, words, regions: [...regions.values()].map(({ role, bbox }) => ({ role, bbox })) },
    ...[...formulas.values()].filter(formula => formula.latex)];
}

export function nativeBlocks(content, viewport, links = [], figures = [], rules = []) {
    const lines = [];
    const formulas = new Map();   // display formulas: key -> { latex, bbox }
    let previousItem = null;
    for (const item of content.items) {
        if (typeof item.str !== 'string' || !clean(item.str)) continue;
        const style = (content.styles || {})[item.fontName] || {};
        const geometry = itemGeometry(item, viewport, style);
        if (!geometry) continue;
        const { size, origin, bbox } = geometry;
        if (item.formula?.display) {
            // A display formula is one math block over all its rows; its readable text stays in the PDF only.
            const formula = formulas.get(item.formula.key);
            if (formula) formula.bbox = bboxUnion(formula.bbox, bbox);
            else formulas.set(item.formula.key, { latex: item.formula.latex, bbox });
            continue;
        }
        let line = lines[lines.length - 1];
        const text = clean(item.str);
        // A CJK font is fixed-pitch for its ideographs (PDF.js names its family monospace): no sign of code.
        const mono = isMonospace({ fontFamily: style.fontFamily, fontName: style.sourceFontName }) && !CJK_TEXT.test(text);
        // Right-to-left text (PDF.js gives each item's direction) continues to the left of its row.
        const rtl = item.dir === 'rtl';
        const leftward = line && (rtl || line.rtlWeight > 0) && bbox.x1 <= line.bbox.x1 + size * 0.25 && line.bbox.x0 - bbox.x1 < Math.max(size, line.size) * 3;
        // A code listing's comment may stand far to the right of its statement.
        const reach = mono && line && line.monoWeight >= line.textWeight * 0.8 ? 16 : 3;
        const sameRow = line && !previousItem.hasEOL && Math.abs(line.baselineY - origin.y) <= Math.min(size, line.size) * 0.25 &&
            (bbox.x0 >= line.bbox.x0 - size * 0.25 && bbox.x0 - line.bbox.x1 < Math.max(size, line.size) * reach || leftward);
        if (!sameRow) {
            line = { bbox, baselineY: origin.y, size, text: '', parts: [], linkedWeight: 0, textWeight: 0, rtlWeight: 0, monoWeight: 0, blocks: new Map() };
            lines.push(line);
        }
        const gap = bbox.x0 >= line.bbox.x1 - size * 0.25 ? bbox.x0 - line.bbox.x1 : line.bbox.x0 - bbox.x1;
        const needsSpace = line.parts.length && (gap > size * 0.08 || /^\s/u.test(item.str) || /\s$/u.test(previousItem.str));
        const part = { text: `${needsSpace ? ' ' : ''}${text}`, size, bbox, ...(rtl ? { rtl: true } : {}) };
        if (rtl) line.rtlWeight += text.length;
        if (mono) line.monoWeight += text.length;
        if (item.block) line.blocks.set(item.block, (line.blocks.get(item.block) || 0) + text.length);
        if (item.formula) part.math = { key: item.formula.key, latex: item.formula.latex };
        const link = linkForBox(bbox, links);
        if (link) {
            part.link = link;
            line.linkedWeight += text.length;
        }
        line.textWeight += text.length;
        for (const key of FONT_FIELDS) {
            const value = key === 'fontName' ? style.sourceFontName : style[key];
            if (value !== undefined && value !== '') part[key] = value;
        }
        if (style.xHeight) part.xHeight = style.xHeight;
        if (style.capHeight) part.capHeight = style.capHeight;
        if (Number.isFinite(style.ascent) && style.ascent > 0) part.ascent = style.ascent;
        line.parts.push(part);
        line.text += part.text;
        line.bbox = bboxUnion(line.bbox, bbox);
        line.size = weightedMedian(line.parts.map(run => ({ value: run.size, weight: weight(run.text) })));
        previousItem = item;
    }
    for (const line of lines) {
        line.keepSeparate = line.textWeight > 0 && line.linkedWeight / line.textWeight >= 0.8;
        line.mono = line.textWeight > 0 && line.monoWeight >= line.textWeight * 0.8;
        // The text layer's paragraph, heading or formula holding most of the row.
        let most = 0;
        for (const [block, share] of line.blocks) if (share > most) { most = share; line.block = block; }
    }
    for (const line of lines) if (line.rtlWeight > line.textWeight / 2) orderRightToLeft(line);
    const maths = [...formulas.values()].map(({ latex, bbox }) => ({ type: 'math', display: true, latex, bbox }));
    // A frame turned to read vertical or sideways text keeps its own order (top to bottom is no reading order there).
    const rows = joinSatellites(lines);
    return layoutBlocks(byBlock(viewport.rotation ? rows : joinContentsRows(rows)), figures, maths, !viewport.rotation, rules);
}

// A scan's text layer can put the whole column of page numbers after the titles. Join these before detecting
// figures so that the ink of the dotted leaders and numbers is covered by their row, even when only a few dots
// survived in the text layer. A number column alone could just as well be data in a table.
function joinContentsRows(lines) {
    const leader = /(?:[.·…]\s*){2,}/u;
    if (!lines.some(line => leader.test(line.text))) return lines;
    const candidates = [];
    for (const { items } of groupVisualRows(lines)) {
        if (items.some(row => row.rtlWeight || row.mono || row.block || row.parts.some(part => part.math))) continue;
        const first = items[0], last = items.at(-1);
        if (!/\p{L}/u.test(first.text) || items.slice(1, -1).some(row => !/^[.·…\s]+$/u.test(row.text))) continue;
        const number = /(?:^|[.·…\s])(\d+|[ivxlcdm]+)\s*$/iu.exec(last.text)?.[1];
        if (!number) continue;
        const prefix = last.text.slice(0, last.text.lastIndexOf(number));
        if (first !== last && !/^[.·…\s]*$/u.test(prefix)) continue;
        const beforeNumber = [...items.slice(0, -1).map(row => row.text), prefix].join(' ').trimEnd();
        const dotted = /(?:[.·…]\s*){2,}$/u.test(beforeNumber);
        if (first === last && !dotted) continue;
        candidates.push({ first, last, items, number, dotted });
    }
    const joined = new Set();
    for (const candidate of candidates) {
        const { first, last, items, number } = candidate;
        // Only a repeated right edge with evidence of leaders. Plain entries in between belong to the same list.
        if (!candidates.some(other => other !== candidate && (candidate.dotted || other.dotted) &&
            Math.abs(other.last.bbox.x1 - last.bbox.x1) <= Math.max(first.size, other.first.size))) continue;
        const label = first.text.slice(0, first === last ? first.text.lastIndexOf(number) : undefined)
            .replace(/(?:[.·…]\s*){2,}$/u, '').trimEnd();
        if (!label) continue;
        // Retain the title's individual links and faces, and the number's own typography. Leaders are decoration.
        const parts = [];
        let left = label.length;
        for (const part of first.parts) {
            if (!left) break;
            const text = part.text.slice(0, left);
            parts.push({ ...part, text });
            left -= text.length;
        }
        parts.push({ ...last.parts.at(-1), text: ' ' + number, tocNumber: true });
        first.parts = parts;
        first.text = label + ' ' + number;
        first.bbox = items.reduce((box, row) => bboxUnion(box, row.bbox), first.bbox);
        first.keepSeparate = true;
        for (const row of items.slice(1)) joined.add(row);
    }
    return lines.filter(row => !joined.has(row));
}

/** A display formula's rows by visual row (vertical overlap), each visual row left to right; `sameBand` marks a
 * piece that continues the visual row before it. */
function formulaRows(rows) {
    return groupVisualRows(rows, { sortBy: (a, b) => (a.bbox.y0 + a.bbox.y1) - (b.bbox.y0 + b.bbox.y1) })
        .flatMap(band => band.items.map((row, k) => Object.assign(row, { sameBand: k > 0 })));
}

/** The rows of a text layer's block follow each other even where its rows were written apart (a formula's rows
 * around its number, two columns read row by row): each block is read whole where its first row stands. */
function byBlock(rows) {
    const count = new Map();
    for (const row of rows) if (row.block) count.set(row.block, (count.get(row.block) || 0) + 1);
    const ordered = [];
    const placed = new Set();
    for (const row of rows) {
        if (placed.has(row)) continue;
        ordered.push(row);
        placed.add(row);
        if (!(count.get(row.block) > 1)) continue;
        for (const later of rows) if (!placed.has(later) && later.block === row.block) { ordered.push(later); placed.add(later); }
    }
    return ordered;
}

/** Append `row` to `host` (the same baseline, further right). */
function extendRow(host, row) {
    const gap = row.bbox.x0 - host.bbox.x1;
    row.parts.forEach((part, k) => {
        const text = !k && !/^\s/u.test(part.text) && gap > Math.min(host.size, row.size) * 0.08 ? ` ${part.text}` : part.text;
        host.parts.push({ ...part, text });
    });
    for (const [block, share] of row.blocks) host.blocks.set(block, (host.blocks.get(block) || 0) + share);
    host.text = host.parts.map(part => part.text).join('');
    host.bbox = bboxUnion(host.bbox, row.bbox);
    for (const key of ['textWeight', 'linkedWeight', 'rtlWeight', 'monoWeight']) host[key] += row[key];
}

/** The end of the word nearest to character position `at` (a subscript or a comma follows a word). */
function wordEnd(text, at) {
    let best = -1;
    for (let k = 1; k <= text.length; k++) {
        if (/\s/u.test(text[k - 1]) || (k < text.length && !/\s/u.test(text[k]))) continue;
        if (best < 0 || Math.abs(k - at) < Math.abs(best - at)) best = k;
    }
    return best < 0 ? text.length : best;
}

/** Put a sub- or superscript, prime or punctuation mark into its row at its place along the row. Its x within a
 * part is estimated from the part's characters, and it closes the word nearest to it. */
function placeInRow(row, token) {
    const x = (token.bbox.x0 + token.bbox.x1) / 2;
    let index = row.parts.findIndex(part => x >= part.bbox.x0 && x <= part.bbox.x1);
    if (index >= 0) {
        const part = row.parts[index];
        const width = part.bbox.x1 - part.bbox.x0;
        const at = wordEnd(part.text, (x - part.bbox.x0) / Math.max(1e-6, width) * part.text.length);
        if (at < part.text.length) {
            const split = part.bbox.x0 + width * at / part.text.length;
            row.parts.splice(index, 1, { ...part, text: part.text.slice(0, at), bbox: { ...part.bbox, x1: split } },
                { ...part, text: part.text.slice(at), bbox: { ...part.bbox, x0: split } });
        }
        index += 1;
    } else {
        index = row.parts.findLastIndex(part => part.bbox.x0 <= x) + 1;
    }
    const before = row.parts[index - 1];
    const attached = token.script || /^[\p{P}\p{S}′″‴]+$/u.test(token.text) || !before ||
        token.bbox.x0 - before.bbox.x1 < 0.15 * token.size;
    row.parts.splice(index, 0, { ...token, text: attached ? token.text : ` ${token.text}` });
}

/** Sub- and superscripts, primes and punctuation drawn apart from their row join that row at their place: a
 * subscript a text layer read as a line of its own ("J" under "P"), a stray row of commas, a TeX PDF's index whose
 * own baseline split its row into pieces. Nothing is dropped. */
function joinSatellites(lines) {
    const small = row => !row.keepSeparate && !row.rtlWeight && !row.parts.some(part => part.math) &&
        row.text.replace(/\s/gu, '').length <= 14 && letterCount(row.text) <= 12;
    const sameBaseline = (a, b) => Math.abs(a.baselineY - b.baselineY) <= Math.min(a.size, b.size) * 0.25;
    // 1. A row split by an index drawn between its pieces (x, ², + y) becomes one row again.
    const rows = [];
    for (const row of lines) {
        let host = null;
        for (let k = rows.length - 1; k >= Math.max(0, rows.length - 4); k--) {
            const other = rows[k];
            if (sameBaseline(other, row)) { host = k < rows.length - 1 ? other : null; break; }
            if (!small(other)) break;
        }
        if (host && !host.keepSeparate && !row.keepSeparate && !host.rtlWeight && !row.rtlWeight &&
            row.bbox.x0 >= host.bbox.x1 - host.size * 0.25 && row.bbox.x0 - host.bbox.x1 < Math.max(host.size, row.size) * 3) {
            extendRow(host, row);
            continue;
        }
        rows.push(row);
    }
    // 2. Each small row lying in the band of a longer row, within its extent, joins it.
    const center = row => bboxCentre(row.bbox).y;
    const joined = new Set();
    for (const row of rows) {
        if (!small(row)) continue;
        const letters = letterCount(row.text), marks = row.text.replace(/\s/gu, '').length;
        let best = null;
        for (const host of rows) {
            if (host === row || joined.has(host) || host.rtlWeight || host.keepSeparate || letterCount(host.text) < Math.max(3, letters + 1)) continue;
            const height = host.bbox.y1 - host.bbox.y0;
            const smaller = row.size <= host.size * 0.85 && !sameBaseline(row, host);
            if (!(smaller || letters <= 2 && marks <= 8) || row.size > host.size * 1.05) continue;
            if (row.bbox.x0 < host.bbox.x0 - host.size * 0.3 || row.bbox.x1 > host.bbox.x1 + host.size) continue;
            if (Math.min(row.bbox.y1, host.bbox.y1) <= Math.max(row.bbox.y0, host.bbox.y0)) continue;
            if (center(row) < host.bbox.y0 - 0.25 * height || center(row) > host.bbox.y1 + 0.25 * height) continue;
            if (!best || Math.abs(center(row) - center(host)) < Math.abs(center(row) - center(best))) best = host;
        }
        if (!best) continue;
        const script = row.size > best.size * 0.85 ? null
            : row.baselineY > best.baselineY + best.size * 0.1 ? 'sub' : row.baselineY < best.baselineY - best.size * 0.2 ? 'super' : null;
        for (const part of row.parts) {
            const text = part.text, width = part.bbox.x1 - part.bbox.x0;
            for (const match of text.matchAll(/\S+/gu)) {
                const x0 = part.bbox.x0 + width * match.index / text.length, x1 = part.bbox.x0 + width * (match.index + match[0].length) / text.length;
                // Punctuation keeps the row's baseline; only an index is lowered or raised.
                const index = script && /[\p{L}\p{N}]/u.test(match[0]);
                placeInRow(best, { ...part, text: match[0], bbox: { ...part.bbox, x0, x1 }, ...(index ? { script } : {}) });
            }
        }
        for (const [block, share] of row.blocks) best.blocks.set(block, (best.blocks.get(block) || 0) + share);
        best.text = best.parts.map(part => part.text).join('');
        best.bbox = bboxUnion(best.bbox, row.bbox);
        for (const key of ['textWeight', 'linkedWeight', 'monoWeight']) best[key] += row[key];
        joined.add(row);
    }
    return rows.filter(row => !joined.has(row));
}

/** Where a list item's text starts after its marker ("1.", "a)", "•", or a tab-separated footnote/entry number
 * "2   Text"): the piece after a marker drawn apart, or a share of the piece holding both; null otherwise. */
function itemTextStart(row) {
    const marker = (row.text.match(BULLET) || row.text.match(NUMBERED))?.[0];
    if (marker) {
        let consumed = 0;
        for (const part of row.parts) {
            const start = consumed;
            consumed += part.text.length;
            // (A piece's leading space marks the gap before it; its box starts at its first glyph.)
            const glyphs = part.text.trimStart(), lead = part.text.length - glyphs.length;
            const at = Math.max(lead, marker.length - start) + (part.text.slice(Math.max(lead, marker.length - start)).match(/^\s*/u)[0].length);
            if (at >= part.text.length) continue;
            return part.bbox.x0 + (part.bbox.x1 - part.bbox.x0) * (at - lead) / Math.max(1, glyphs.length);
        }
        return null;
    }
    const first = row.parts[0], second = row.parts[1];
    if (first && second && /^\s*(?:\d{1,3}|[*†‡§])\s*$/u.test(first.text)) {
        const refSize = Math.min(first.size, second.size);
        const gap = second.bbox.x0 - first.bbox.x1;
        if (gap >= 0.8 * refSize && gap <= 5 * refSize) return second.bbox.x0;
    }
    return null;
}

/** A page's top and bottom row (a running head, a folio; with any row on its baseline) read where they stand, first
 * and last: Word draws its footer before the body, and the page read "Page 4 / 16" first, its picture (placed before
 * the first row below it) ahead of the heading above it. Such a row is the page's margin where nothing else on the
 * page, text or picture, comes within 1.8 of its size and one and a half of the page's tight row pitch (as the text
 * layer judges its pagination); rows the extraction already reads in place keep their order. */
function marginsInPlace(lines, pictures) {
    if (lines.length < 2) return lines;
    const size = weightedMedian(lines.map(line => ({ value: line.size, weight: weight(line.text) }))) || 1;
    const rows = [...new Set(lines.map(line => Math.round(line.baselineY)))].sort((a, b) => a - b);
    // (the body's tight pitch: the lower quarter of the steps between rows; a margin's own gap is no row pitch)
    const steps = rows.slice(1).map((b, k) => b - rows[k]).filter(step => step > 1 && step <= 3 * size).sort((a, b) => a - b);
    const pitch = steps[Math.floor(steps.length / 4)] || 0;
    const margin = (order, bottom) => {
        const edge = order.reduce((best, line) => (bottom ? line.baselineY > best.baselineY : line.baselineY < best.baselineY) ? line : best);
        const band = order.filter(line => Math.abs(line.baselineY - edge.baselineY) <= 0.4 * edge.size);
        const rest = order.filter(line => !band.includes(line));
        const inPlace = bottom ? order.slice(rest.length).every(line => band.includes(line)) : order.slice(0, band.length).every(line => band.includes(line));
        if (!rest.length || inPlace) return order;
        // The nearest content: a row by its baseline, a picture by its edge (a row's baseline a size inside it).
        const nearest = bottom ? Math.max(...rest.map(line => line.baselineY), ...pictures.map(({ bbox }) => bbox.y1))
            : Math.min(...rest.map(line => line.baselineY), ...pictures.map(({ bbox }) => bbox.y0 + edge.size));
        if ((bottom ? edge.baselineY - nearest : nearest - edge.baselineY) <= Math.max(1.8 * edge.size, 1.5 * pitch)) return order;
        return bottom ? [...rest, ...band] : [...band, ...rest];
    };
    return margin(margin(lines, true), false);
}

// A page in one column (no two rows side by side at one height) reads top to bottom whatever order its text was
// drawn in: a chapter opening drew its body before its title and epigraphs. Rows side by side (columns, a margin note,
// a table's cells) keep the drawing order.
function topToBottom(rows) {
    const beside = (a, b) => yOverlapShare(a.bbox, b.bbox) > 0.5 && Math.min(a.bbox.x1, b.bbox.x1) <= Math.max(a.bbox.x0, b.bbox.x0);
    if (rows.some(row => row.rtl || row.vertical) || rows.some((a, i) => rows.some((b, j) => j > i && beside(a, b)))) return rows;
    return rows.map((row, index) => ({ row, index }))
        .sort((a, b) => Math.abs(a.row.baselineY - b.row.baselineY) <= 0.25 * Math.min(a.row.size, b.row.size)
            ? a.index - b.index : a.row.baselineY - b.row.baselineY)
        .map(({ row }) => row);
}

function layoutBlocks(source, figures = [], maths = [], reorder = false, rules = []) {
    // Faces at one point size look different sizes (an epigraph's Mrs Eaves beside the body's Caslon, x-heights 0.352
    // and 0.432), and synthesized/ClearScan CFF fonts scale glyphs arbitrarily inside the 1000-unit em square and
    // compensate in the text matrix (e.g. capHeight 0.748 at 26 px beside 0.990 at 19.5 px). Normalize each run to
    // its true visual size before line sizing and paragraph grouping so mixed fonts stay visually uniform and never
    // shatter paragraphs mid-sentence.
    const allParts = source.flatMap(line => line.parts);
    const bodyCap = weightedMedian(allParts.filter(part => part.capHeight).map(part => ({ value: part.capHeight, weight: weight(part.text) })));
    const validX = part => Boolean(part.xHeight) && (!part.capHeight || part.xHeight <= 0.85 * part.capHeight);
    const bodyX = weightedMedian(allParts.filter(validX).map(part => ({ value: part.xHeight, weight: weight(part.text) })));
    const capOverX = weightedMedian(allParts.filter(part => part.capHeight && validX(part))
        .map(part => ({ value: part.capHeight / part.xHeight, weight: weight(part.text) })));
    const capOverAsc = weightedMedian(allParts.filter(part => part.capHeight && part.ascent)
        .map(part => ({ value: part.capHeight / part.ascent, weight: weight(part.text) })));
    const unnormalizedEm = Boolean(
        (bodyCap && bodyCap > 0.82) ||
        (bodyX && bodyX > 0.6) ||
        allParts.some(part => (part.capHeight && part.capHeight > 0.82) || (part.xHeight && part.xHeight > 0.6))
    );
    const ownFactor = part => {
        if (!unnormalizedEm && validX(part) && bodyX) return Math.min(1.5, Math.max(0.55, part.xHeight / bodyX));
        if (bodyCap) {
            const effCap = part.capHeight
                || (validX(part) && capOverX ? part.xHeight * capOverX : 0)
                || (unnormalizedEm && part.ascent && capOverAsc ? part.ascent * capOverAsc : 0);
            if (effCap > 0) return Math.min(2.5, Math.max(0.4, effCap / bodyCap));
        }
        if (validX(part) && bodyX) return Math.min(2.5, Math.max(0.4, part.xHeight / bodyX));
        return null;
    };
    for (const line of source) {
        // A ligature face without OS/2 metrics inside a normal word follows its row's visual scale.
        const rowFactor = !unnormalizedEm && bodyX
            ? (weightedMedian(line.parts.filter(validX).map(part => ({ value: part.xHeight, weight: weight(part.text) }))) || bodyX) / bodyX
            : 1;
        for (const part of line.parts) {
            const factor = ownFactor(part);
            part.size = part.size * (factor !== null ? factor : Math.min(1.5, Math.max(0.55, rowFactor)));
        }
        line.size = weightedMedian(line.parts.map(run => ({ value: run.size, weight: weight(run.text) }))) || line.size;
    }
    const reference = weightedMedian(source.flatMap(line => line.parts.map(part => ({ value: part.size, weight: weight(part.text) }))));
    // Relative to the page's running text; a page with little of it (a cover, a title page) has a reference no bigger
    // than a caption, and its title would fill the screen.
    const scaleOf = size => Math.round(Math.min(3, Math.max(0.5, size / reference)) * 1000) / 1000;
    // The source crop already contains graphic labels and overlaid text.
    const lines = (reorder ? topToBottom : rows => rows)(marginsInPlace(figures.length ? source.filter(line => !figures.some(({ bbox }) =>
        bboxOverlapArea(line.bbox, bbox) >= 0.6 * bboxArea(line.bbox))) : source, [...figures, ...maths]));
    const spacings = [];
    for (let i = 1; i < lines.length; i += 1) {
        const before = lines[i - 1];
        const after = lines[i];
        const distance = after.baselineY - before.baselineY;
        if (Math.abs(after.size / before.size - 1) < 0.2 && distance > before.size && distance < before.size * 3 &&
            Math.abs(after.bbox.x0 - before.bbox.x0) < before.size * 3) {
            spacings.push({ value: distance / ((before.size + after.size) / 2), weight: Math.min(weight(before.text), weight(after.text)) });
        }
    }
    // Single-spaced text leads by 1.2-1.8 sizes, double-spaced by about 2.3: a page of one-row paragraphs measures
    // their spacing (2.7 for rows a line's margin apart), which must not join them.
    const leading = Math.min(2, weightedMedian(spacings) || 1.6);
    // A reader text-layer PDF names each row's paragraph, heading or formula (its layout block): rows of a block with
    // several rows, and of any heading or formula, stay together and apart from the others. Rows that are a
    // one-row paragraph (no layout block: a label, or no layout model) are grouped by their geometry.
    const rowsOf = new Map();
    for (const line of lines) if (line.block) rowsOf.set(line.block, (rowsOf.get(line.block) || 0) + 1);
    const found = line => Boolean(line.block) && (rowsOf.get(line.block) > 1 || line.block.role !== 'P');
    // A row ending well short of its column's right edge (the rows starting near it; a ragged right edge wanders
    // by up to a fifth) ends its paragraph: a novel's one-row dialogue and a title ran into the next paragraph.
    const columnEdges = line => {
        const column = lines.filter(other => Math.abs(other.bbox.x0 - line.bbox.x0) < 3 * line.size);
        return [Math.min(...column.map(other => other.bbox.x0)), Math.max(...column.map(other => other.bbox.x1))];
    };
    const centre = row => bboxCentre(row.bbox).x;
    // Rows set beside a picture, within its height and clear of it on one side, are its side text (a plate's legend in
    // the margin beside it): kept together and shown beside it. Rows there that run on up or down the page clear of
    // the picture are a column of their own (a page in two columns), and text on both sides is neither.
    const sideOf = new Map();
    for (const figure of figures) {
        const { x0, y0, x1, y1 } = figure.bbox;
        const within = row => row.bbox.y0 >= y0 - 0.5 * row.size && row.bbox.y1 <= y1 + 0.5 * row.size;
        // (A label touching the crop's edge stands beside it: a chart's axis title.)
        const beside = [['left', row => row.bbox.x1 <= x0 + 0.5 * row.size], ['right', row => row.bbox.x0 >= x1 - 0.5 * row.size]]
            .map(([side, clear]) => ({ side, clear, rows: lines.filter(row => within(row) && clear(row)) })).filter(entry => entry.rows.length);
        if (beside.length !== 1) continue;
        const { side, clear, rows } = beside[0];
        const left = Math.min(...rows.map(row => row.bbox.x0)), right = Math.max(...rows.map(row => row.bbox.x1));
        if (lines.some(row => !within(row) && clear(row) && row.bbox.x0 < right && row.bbox.x1 > left)) continue;
        const entry = { figure, side, room: side === 'left' ? x0 - left : right - x1 };
        for (const row of rows) if (!sideOf.has(row)) sideOf.set(row, entry);
    }
    // A side text keeps the source's break after a row short of the room beside its picture (a legend's rows).
    const sideBreak = row => sideOf.has(row) && row.bbox.x1 - row.bbox.x0 < 0.85 * sideOf.get(row).room;
    // Two rows on one centre with different left edges, in a stretch of the page whose neighbouring rows mostly share
    // a centre rather than a left edge (a title or copyright page; an indented line of dialogue in left-aligned prose
    // sits on its neighbour's centre only by chance).
    const sameCentre = (a, b) => !a.rtl && !b.rtl && Math.abs(centre(a) - centre(b)) < 0.6 * Math.min(a.size, b.size) &&
        Math.abs(a.bbox.x0 - b.bbox.x0) > Math.min(a.size, b.size);
    const rowIndex = new Map(lines.map((line, i) => [line, i]));
    // A wrapped centred row spans most of the page's text (a figure's legend of two short rows is no paragraph).
    const textWidth = lines.length ? Math.max(...lines.map(line => line.bbox.x1)) - Math.min(...lines.map(line => line.bbox.x0)) : 0;
    const pairing = lines.map((line, i) => {
        const next = lines[i + 1];
        if (!next) return 0;
        if (sameCentre(line, next)) return 1;
        // A shared left edge counts against only with different centres (rows of one width are both).
        const size = Math.min(line.size, next.size);
        return Math.abs(line.bbox.x0 - next.bbox.x0) < 0.3 * size && Math.abs(centre(line) - centre(next)) >= 0.6 * size ? -1 : 0;
    });
    const centredAround = row => {
        const i = rowIndex.get(row);
        let score = 0;
        for (let j = Math.max(0, i - 5); j < Math.min(lines.length, i + 5); j += 1) score += pairing[j];
        return score >= 2;   // two pairs at least: one symmetric pair of left-aligned rows happens by chance
    };
    const centredPair = (a, b) => a !== b && sameCentre(a, b) && centredAround(a) && centredAround(b);
    // The measure of a centred row: the widest of the centred rows set with it, one after another at the row spacing
    // in one size (a title's, an epigraph's, not the body text's below it).
    const measureOf = row => {
        let widest = row.bbox.x1 - row.bbox.x0;
        for (const step of [-1, 1]) {
            for (let i = rowIndex.get(row); lines[i + step]; i += step) {
                const [a, b] = step < 0 ? [lines[i + step], lines[i]] : [lines[i], lines[i + step]];
                if (b.baselineY - a.baselineY > 1.3 * leading * Math.max(a.size, b.size) || Math.abs(b.size / a.size - 1) >= 0.25 ||
                    !centredRows(a, b)) break;
                widest = Math.max(widest, lines[i + step].bbox.x1 - lines[i + step].bbox.x0);
            }
        }
        return widest;
    };
    // A row starting exactly where two rows of other lengths start (a note's number, a hanging indent) is set flush
    // left whatever its centre: a note's full row sits on the column's middle. Centred rows meet so only by width.
    const flushLeft = new Set(lines.filter(row => lines.filter(other => other !== row &&
        Math.abs(other.bbox.x0 - row.bbox.x0) <= 0.002 * textWidth && Math.abs(other.bbox.x1 - row.bbox.x1) > 0.01 * textWidth).length >= 2));
    // Within a centred stretch, rows of about one width on its centre are centred too (an address's two lines).
    const centredRows = (a, b) => a !== b && !a.rtl && !b.rtl && Math.abs(centre(a) - centre(b)) < 0.6 * Math.min(a.size, b.size) &&
        !flushLeft.has(a) && !flushLeft.has(b) && centredAround(a) && centredAround(b);
    // A centred row short of its measure ends where the source broke it (a verse's row, a title's word); one filling
    // the measure wrapped, unless it ends a clause and the next row starts a capital (a verse's long row).
    const shortOfMeasure = row => row.bbox.x1 - row.bbox.x0 < Math.max(0.6 * textWidth, 0.85 * measureOf(row));
    const brokenAfter = (row, next) => shortOfMeasure(row) ||
        /[,.;:!?…'’"”)]$/u.test(row.text.trim()) && /^\p{Lu}/u.test(next.text.trim());
    const groups = [];
    for (const line of lines) {
        const group = groups[groups.length - 1];
        const previous = group && group[group.length - 1];
        let merge = false;
        if (previous) {
            const size = (previous.size + line.size) / 2;
            const distance = line.baselineY - previous.baselineY;
            const left = Math.min(...group.map(row => row.bbox.x0));
            const right = Math.max(...group.map(row => row.bbox.x1));
            const width = right - left;
            const overlap = Math.min(right, line.bbox.x1) - Math.max(left, line.bbox.x0);
            // Centred rows (a title or copyright page) share a centre, not a left edge: a narrower row starts further
            // right without being indented, and a row short of the widest row on that centre keeps its break inside
            // its block (a verse's stanza is one paragraph; the gap after it ends it), not its column's right edge.
            const centred = centredRows(previous, line);
            // A right-to-left row starts at the right edge: its short last row is not indented.
            const indented = !centred && (line.rtl ? right - line.bbox.x1 > size * 0.8 : line.bbox.x0 - left > size * 0.8);
            const [columnLeft, columnRight] = columnEdges(previous);
            // A centred row ending in a page number ends its entry (a contents page's rows fill its measure too), and a
            // change of size (an epigraph's smaller attribution) ends its paragraph.
            const previousShort = centred
                ? /\s(?:\d+|[ivxlc]+)$/iu.test(previous.text.trim()) || Math.abs(line.size / previous.size - 1) >= 0.05
                : previous.bbox.x1 - previous.bbox.x0 < width * 0.85 || columnRight - previous.bbox.x1 > 0.25 * (columnRight - columnLeft);
            const apart = previous.keepSeparate || line.keepSeparate;
            const code = previous.mono && line.mono;
            if (found(previous) || found(line)) {
                merge = !apart && previous.block === line.block;
            } else if (sideOf.has(previous) || sideOf.has(line)) {
                // A picture's side text: its rows one after another, apart from the text around.
                merge = !apart && sideOf.get(previous) === sideOf.get(line) && distance > size * 0.5 && distance <= leading * size * 1.22 &&
                    Math.abs(line.size / previous.size - 1) < 0.25;
            } else {
                // A list item's rows wrap to where its text starts after its marker (a hanging indent) and continue it;
                // a row with a marker of its own is the next item (or a nested one).
                const itemStart = code || line.rtl ? null : itemTextStart(group[0]);
                const hanging = itemStart !== null && Math.abs(line.bbox.x0 - itemStart) <= size * 0.5;
                // (A centred list's item follows a full row: its marker starts it all the same.)
                const nextItem = (itemStart !== null || centred) && !code && !line.rtl && itemTextStart(line) !== null;
                merge = !apart && !nextItem && distance > size * 0.5 && distance <= leading * size * 1.22 &&
                    Math.abs(line.size / previous.size - 1) < 0.25 && overlap > Math.min(width, line.bbox.x1 - line.bbox.x0) * 0.5 &&
                    (!indented || hanging) && !previousShort;
                // A code listing's rows follow at the row spacing whatever their indentation and length.
                if (!merge && code && !apart) merge = distance > size * 0.5 && distance <= leading * size * 1.7 &&
                    line.bbox.x0 >= left - size && line.bbox.x0 <= right;
            }
        }
        if (merge) group.push(line);
        else groups.push([line]);
    }
    const vocabulary = new Set(lines.flatMap(line => clean(line.text).toLowerCase().match(/[\p{L}]+(?:-[\p{L}]+)*/gu) || []));
    // A listing whose face was not recognised as monospace still reads as code: numbered rows, statements.
    const isCode = group => group.length > 1 && !group.slice(1).every(row => centredRows(group[0], row)) && (group.every(row => row.mono) ||
        group.length >= 3 && group.filter(row => CODE_ROW.test(row.text)).length >= 0.6 * group.length);
    const columnBaselines = [];
    for (const group of groups) {
        if (group.length >= 2 && !isCode(group)) {
            // (Its first row may be indented, not cut short: the right edge is every row's.)
            const bodyLeft = Math.min(...group.slice(1).map(row => row.bbox.x0));
            const bodyRight = Math.max(...group.map(row => row.bbox.x1));
            columnBaselines.push({ left: bodyLeft, right: bodyRight, size: group[0].size });
        }
    }
    // The paragraphs' column a row stands in. A single row on its centre with wide margins on both sides, starting where
    // no other rows start, is centred there (a section's heading, a page number amid the body): no second centred row
    // needed; an indented paragraph's one row ending as far from the edge as its indent starts with the others.
    const columnOf = row => columnBaselines.find(column => Math.min(column.right, row.bbox.x1) > Math.max(column.left, row.bbox.x0));
    // Centred on the page's running text: the span of its paragraphs' rows, every row (a hanging indent's first, both
    // columns of an index); a centred block (a chapter's title, an epigraph) sets no edge.
    const bodyRows = groups.filter(group => group.length >= 2 && !isCode(group) && !group.slice(1).every(row => centredRows(group[0], row))).flat();
    const body = bodyRows.length ? { left: Math.min(...bodyRows.map(row => row.bbox.x0)), right: Math.max(...bodyRows.map(row => row.bbox.x1)) } : null;
    const onColumnCentre = row => Boolean(body) && Math.min(body.right, row.bbox.x1) > Math.max(body.left, row.bbox.x0) &&
        Math.abs(centre(row) - (body.left + body.right) / 2) < row.size && row.bbox.x0 - body.left > 2 * row.size;
    // A short block standing flush against the column's right edge (a signature, attribution, date or right-edge folio).
    const onColumnRight = row => {
        if (!body || row.rtl || sideOf.has(row) || flushLeft.has(row)) return false;
        const span = body.right - body.left;
        const rw = row.bbox.x1 - row.bbox.x0;
        const leftMargin = row.bbox.x0 - body.left;
        const rightMargin = body.right - row.bbox.x1;
        return span > 0 && rw < 0.75 * span &&
            Math.abs(rightMargin) <= Math.max(2 * row.size, 0.05 * span) &&
            leftMargin > 0.35 * span && leftMargin > 3 * Math.max(0, rightMargin);
    };
    // A picture on a row's centre with another left edge shows the row centred as a second row would (a half title over
    // its publisher's device, on a page without paragraphs to give a column).
    const onPictureCentre = row => figures.some(({ bbox }) => Math.abs(centre(row) - (bbox.x0 + bbox.x1) / 2) < row.size &&
        Math.abs(bbox.x0 - row.bbox.x0) > row.size);
    const blocks = groups.map(source => {
        const runs = [];
        const formulasInBlock = new Set();
        // Code keeps its rows and their indentation; a display formula read as text keeps its visual rows: pieces
        // of one row (split at a wide gap) left to right, a fraction's or a sum's rows above and below.
        const code = isCode(source);
        const formulaText = source[0].block?.role === 'Formula';
        const group = formulaText ? formulaRows(source) : source;
        // Centred like its source: its rows on one centre, or a single row sharing its centre with a row near it or
        // with the row read before or after it, however far (an author's name under the title, a publisher's at the foot),
        // or standing on its column's centre well clear of both edges.
        const at = rowIndex.get(group[0]);
        const centredBlock = !code && !formulaText && !group[0].parts.some(part => part.tocNumber) && (group.length >= 2
            ? group.slice(1).every(row => centredRows(group[0], row))
            : [lines[at - 1], lines[at + 1]].some(other => other && centredRows(group[0], other)) ||
                lines.some(other => Math.abs(other.baselineY - group[0].baselineY) < 3 * leading * group[0].size && centredRows(group[0], other)) ||
                !group[0].rtl && !sideOf.has(group[0]) && !flushLeft.has(group[0]) && (onColumnCentre(group[0]) || onPictureCentre(group[0])));
        const rightBlock = !code && !formulaText && !centredBlock && !group[0].parts.some(part => part.tocNumber) && (
            group.length === 1
                ? onColumnRight(group[0])
                : group.every(row => onColumnRight(row) && Math.abs(row.bbox.x1 - group[0].bbox.x1) <= 0.35 * Math.min(row.size, group[0].size)) &&
                    Math.max(...group.map(row => row.bbox.x0)) - Math.min(...group.map(row => row.bbox.x0)) > group[0].size
        );
        let bbox = group[0].bbox;
        // A text layer's word sizes are measured from each word's own glyphs and wander by some 15%: inside one of its
        // paragraphs a size that close to the paragraph's own is that size (headings and indices differ more).
        const measured = source[0].block ? weightedMedian(group.flatMap(row => row.parts.filter(part => !part.script)
            .map(part => ({ value: part.size, weight: weight(part.text) })))) : null;
        const sizeOf = part => measured && !part.script && Math.abs(part.size / measured - 1) < 0.2 ? measured : part.size;
        const left = Math.min(...group.map(row => row.bbox.x0));
        const pitch = code ? weightedMedian(group.map(row => ({ value: (row.bbox.x1 - row.bbox.x0) / Math.max(1, row.text.length), weight: row.text.length }))) || 1 : 1;
        const indentOf = row => code ? ' '.repeat(Math.max(0, Math.min(40, Math.round((row.bbox.x0 - left) / pitch)))) : '';
        const append = (text, size, typography, link) => {
            if (!text) return;
            const fontScale = scaleOf(size);
            const previous = runs[runs.length - 1];
            const sameLink = JSON.stringify(previous?.link) === JSON.stringify(link);
            if (previous?.type === 'text' && previous.fontScale === fontScale && sameLink && RUN_FIELDS.every(key => previous[key] === typography[key])) previous.text += text;
            else {
                const run = { type: 'text', text, fontScale };
                for (const key of RUN_FIELDS) if (typography[key] !== undefined) run[key] = typography[key];
                if (link) run.link = link;
                runs.push(run);
            }
        };
        group.forEach((line, index) => {
            bbox = bboxUnion(bbox, line.bbox);
            if (code || formulaText) {
                const { script, ...typography } = line.parts[0];
                const before = group[index - 1];
                // A listing's line number and its statement can be separate pieces of one row.
                const sameRow = code && before && Math.abs(line.baselineY - before.baselineY) <= 0.3 * Math.min(line.size, before.size) &&
                    line.bbox.x0 >= before.bbox.x1 - 0.25 * line.size;
                const separator = !index ? indentOf(line) : sameRow ? ' '.repeat(Math.max(1, Math.min(40, Math.round((line.bbox.x0 - before.bbox.x1) / pitch))))
                    : line.sameBand ? ' ' : `\n${indentOf(line)}`;
                append(separator, sizeOf(line.parts[0]), typography);
            } else if (index && (centredBlock && brokenAfter(group[index - 1], line) || sideBreak(group[index - 1]))) {
                // A centred block keeps the source's break after a short row (a verse's row), and so does a side text.
                const { script, ...typography } = line.parts[0];
                append('\n', sizeOf(line.parts[0]), typography);
            } else if (index) {
                const previous = runs[runs.length - 1];
                const ending = previous?.type === 'text' ? previous.text.match(/([\p{L}]*)([-\u00ad])$/u) : null;
                if (ending && ending.index === 0) {
                    for (let runIndex = runs.length - 2; runIndex >= 0; runIndex -= 1) {
                        const tail = runs[runIndex].type === 'text' && runs[runIndex].text.match(/[\p{L}]+$/u);
                        if (!tail) break;
                        ending[1] = tail[0] + ending[1];
                        if (tail.index > 0) break;
                    }
                }
                const beginning = line.parts[0].text.match(/^([\p{Ll}]+)/u);
                if (ending && ending[1] && beginning) {
                    const joined = (ending[1] + beginning[1]).toLowerCase();
                    const compound = `${ending[1]}-${beginning[1]}`.toLowerCase();
                    // The page may hold the word only in its plural or singular ("communications").
                    const known = [joined, `${joined}s`, joined.replace(/s$/u, '')].some(form => form.length > 2 && vocabulary.has(form));
                    if (ending[2] === '\u00ad' || known && !vocabulary.has(compound)) {
                        previous.text = previous.text.slice(0, -1);
                        if (!previous.text) runs.pop();
                    }
                } else if (!(CJK_TEXT.test(previous?.text?.slice(-1) || '') && CJK_TEXT.test(line.parts[0].text.trimStart()[0] || ''))) {
                    // (CJK text runs on from row to row without a space.)
                    const { script, ...typography } = line.parts[0];
                    append(' ', sizeOf(line.parts[0]), typography);
                }
            }
            line.parts.forEach((part, k) => {
                // In code the room between pieces of a row is its indentation (a statement after its line number).
                const gap = code && k ? Math.round((part.bbox.x0 - line.parts[k - 1].bbox.x1) / pitch) : 0;
                const text = gap > 1 ? ' '.repeat(Math.min(40, gap)) + part.text.trimStart() : part.text;
                if (!part.math) { append(text, sizeOf(part), part, part.link); return; }
                // An inline formula is one math run for all its pieces, even across a line break.
                if (/^\s/u.test(part.text)) append(' ', sizeOf(part), part, part.link);
                if (formulasInBlock.has(part.math.key)) return;
                formulasInBlock.add(part.math.key);
                runs.push({ type: 'math', display: false, latex: part.math.latex, fontScale: scaleOf(part.size) });
            });
        });
        const firstLine = group[0];
        const firstLeft = firstLine.bbox.x0;
        const firstWidth = firstLine.bbox.x1 - firstLeft;
        const size = firstLine.size;
        let indented = false;
        const rightToLeft = group.filter(row => row.rtl).length > group.length / 2;
        if (rightToLeft || code || formulaText || centredBlock || rightBlock) { /* Right-to-left paragraphs indent at the right edge; not measured here. */ }
        else if (group.length >= 2) {
            const bodyLeft = Math.min(...group.slice(1).map(row => row.bbox.x0));
            const indent = firstLeft - bodyLeft;
            indented = indent > size * 0.5 && indent < firstWidth * 0.6;
        } else {
            // (A row centred on its column is a centred block, not here.)
            const column = columnOf(firstLine);
            const indent = column ? firstLeft - column.left : 0;
            indented = Boolean(column) && indent > size * 0.5 && indent < firstWidth * 0.6;
        }
        const block = { type: 'text', text: runs.filter(run => run.type === 'text').map(run => run.text).join(''), bbox, runs,
            ...(indented ? { indented: true } : {}), ...(centredBlock ? { align: 'center' } : rightBlock ? { align: 'right' } : {}), ...(rightToLeft ? { dir: 'rtl' } : {}),
            ...(code ? { preserveWhitespace: true } : {}), ...(formulaText ? { kind: 'formula' } : {}) };
        sourceLines.set(block, { lines: group, reference });
        return block;
    });
    // An equation number standing beside a formula becomes the formula's label.
    const numberBeside = (formula, blocks) => blocks.findIndex(block => block !== formula && block.type === 'text' &&
        sourceLines.get(block)?.lines.length === 1 && EQUATION_NUMBER.test(block.text.trim()) &&
        block.bbox.x0 >= formula.bbox.x1 - 1 && (block.bbox.y0 + block.bbox.y1) / 2 >= formula.bbox.y0 - 0.5 * (block.bbox.y1 - block.bbox.y0) &&
        (block.bbox.y0 + block.bbox.y1) / 2 <= formula.bbox.y1 + 0.5 * (block.bbox.y1 - block.bbox.y0));
    for (const formula of [...blocks.filter(block => block.kind === 'formula'), ...maths]) {
        const at = numberBeside(formula, blocks);
        if (at < 0) continue;
        formula.label = blocks[at].text.trim();
        // The number's row stays the formula's: its glyph ink is text, not an illustration.
        const numberRows = sourceLines.get(blocks[at])?.lines || [];
        if (sourceLines.has(formula)) sourceLines.get(formula).lines.push(...numberRows);
        else sourceLines.set(formula, { lines: numberRows, reference });
        blocks.splice(at, 1);
    }
    // Keep PDF text extraction's column order; insert each crop, display formula and separator rule beside text
    // from its own column (or in top-to-bottom order on single-column pages).
    for (const figure of [...figures, ...maths, ...rules].sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0)) {
        const sameColumn = block => Math.min(block.bbox.x1, figure.bbox.x1) > Math.max(block.bbox.x0, figure.bbox.x0);
        // Below the figure: a caption the crop's margin reaches into still follows it.
        const below = block => block.bbox.y0 >= figure.bbox.y1 || (block.bbox.y0 + block.bbox.y1) / 2 >= figure.bbox.y1;
        let index = reorder
            ? blocks.findIndex(block => below(block))
            : blocks.findIndex(block => sameColumn(block) && below(block));
        if (!reorder && index < 0) {
            const previous = blocks.findLastIndex(block => sameColumn(block) && !below(block));
            if (previous >= 0) {
                index = previous + 1;
                // Advance past narrower blocks vertically between `previous` and `figure`, stopping on column wrap.
                while (index < blocks.length && blocks[index].bbox.y0 >= blocks[previous].bbox.y0 && !below(blocks[index])) {
                    index += 1;
                }
            } else {
                index = blocks.findIndex(block => block.bbox.x0 >= figure.bbox.x1);
            }
        }
        blocks.splice(index < 0 ? blocks.length : index, 0, figure);
        // A number beside a source crop (an equation left as image) follows it.
        if (figure.type !== 'image') continue;
        const at = numberBeside(figure, blocks);
        const position = blocks.indexOf(figure);
        if (at >= 0 && at < position) blocks.splice(position, 0, ...blocks.splice(at, 1));
    }
    // A picture's side text follows it (`beside`: how many blocks, `side`: where they stand), shown beside it.
    for (const figure of figures) {
        const side = blocks.filter(block => block.type === 'text' && block.kind === undefined && sourceLines.get(block)?.lines.every(row => sideOf.get(row)?.figure === figure));
        if (!side.length) continue;
        for (const block of side) blocks.splice(blocks.indexOf(block), 1);
        blocks.splice(blocks.indexOf(figure) + 1, 0, ...side);
        figure.beside = side.length;
        figure.side = sideOf.get(sourceLines.get(side[0]).lines[0]).side;
    }
    // Blank rows between blocks as the source leaves them (a half title high on the page, its device at the foot; the
    // room before a section): `space`, the blank rows above a block, from the nearest block above it in its column in
    // the page's row pitch, beyond the page's usual gap between paragraphs (none in a book; one blank row in a document
    // that spaces its paragraphs), which the reader's paragraph spacing stands for.
    // A gap of rows follows one another at `pitch - reference`; past that, 0.6 of a row counts as a blank row (a
    // copyright page's half-row gaps between its notes are none). A side text stands down from its picture's top.
    const pictureOf = new Map(blocks.flatMap((block, k) => block.beside ? blocks.slice(k + 1, k + 1 + block.beside).map(next => [next, k]) : []));
    blankRows(blocks.map(block => block.bbox), k => blocks[k].type === 'text', k => pictureOf.get(blocks[k]) ?? -1, leading * reference, reference)
        .forEach((rows, k) => { if (rows) blocks[k].space = rows; });
    return blocks;
}

/** Blank rows above each of a page's items in reading order (boxes, null for none) as the source leaves them: from
 * the nearest item above it in its column, in the page's row `pitch` (text of `reference` size), beyond the page's
 * usual gap between paragraphs (none in a book; one blank row in a document that spaces its paragraphs), which the
 * reader's paragraph spacing stands for. A gap of rows follows one another at `pitch - reference`; past that, 0.6 of
 * a row counts as a blank row (a copyright page's half-row gaps between its notes are none). `anchor(k)`: the item
 * a side text stands down from (its picture's top), -1 for none. 0 where none. */
export function blankRows(boxes, isText, anchor, pitch, reference) {
    if (!(pitch > 0)) return boxes.map(() => 0);
    const gaps = boxes.map((box, k) => {
        if (!box) return null;
        // (Items above it, its column's; one set tight enough to overlap it leaves no gap: an epigraph's attribution.)
        const at = anchor(k);
        const ends = boxes.slice(0, k).filter((other, j) => other && j !== at &&
            Math.min(other.x1, box.x1) > Math.max(other.x0, box.x0) && other.y0 < box.y0).map(other => other.y1);
        if (at >= 0 && boxes[at]) ends.push(boxes[at].y0 + pitch - reference);
        return ends.length ? Math.max(0, Math.floor((box.y0 - Math.max(...ends) - (pitch - reference)) / pitch + 0.4)) : null;
    });
    const between = gaps.filter((rows, k) => rows !== null && isText(k) && k > 0 && isText(k - 1)).sort((a, b) => a - b);
    const usual = Math.min(1, between.length ? between[between.length >> 1] : 0);
    return gaps.map(rows => rows !== null && rows - usual >= 1 ? Math.min(200, rows - usual) : 0);
}

export function blocksText(blocks) {
    return blocks.filter(block => block.type === 'text' && !block.furniture).map(block => block.text).join('\n\n');
}

function validBbox(box) {
    return box && ['x0', 'y0', 'x1', 'y1'].every(key => Number.isFinite(box[key]) && box[key] >= 0) &&
        box.x1 > box.x0 && box.y1 > box.y0;
}

function validImage(image) {
    return image.kind === 'figure' && typeof image.alt === 'string' &&
        /^\/uploads\/pdf\/[A-Za-z0-9_-]{1,128}\/page-[1-9]\d*-v[1-9]\d*-native-region-[1-9]\d*\.png$/.test(image.imageUrl) &&
        Number.isSafeInteger(image.width) && image.width > 0 &&
        Number.isSafeInteger(image.height) && image.height > 0 && validBbox(image.bbox) &&
        // The text column the crop sits in (its share of the reading width).
        (image.column === undefined || Number.isFinite(image.column?.x0) && Number.isFinite(image.column?.x1) && image.column.x1 > image.column.x0) &&
        // Its side text: the blocks after it, standing at its left or right.
        (image.beside === undefined ? image.side === undefined : Number.isSafeInteger(image.beside) && image.beside > 0 && ['left', 'right'].includes(image.side)) &&
        // Its labels where the source sets them.
        (image.words === undefined || Array.isArray(image.words) && image.words.every(word => typeof word?.text === 'string' &&
            Number.isFinite(word.size) && word.size > 0 && validBbox(word.bbox) && (word.before === undefined || typeof word.before === 'string')));
}

function validMath(math, display) {
    return math.type === 'math' && math.display === display &&
        typeof math.latex === 'string' && math.latex.trim().length > 0 &&
        (display ? validBbox(math.bbox) : Number.isFinite(math.fontScale) && math.fontScale > 0) &&
        (math.label === undefined || typeof math.label === 'string');
}

function validLink(link) {
    if (!link || typeof link !== 'object') return false;
    if (Number.isSafeInteger(link.page) && link.page >= 1 && link.url === undefined) return true;
    return link.page === undefined && safePdfUrl(link.url) !== null;
}

function validPlaced(block) {
    return Array.isArray(block.words) && block.words.every(word => word && typeof word.text === 'string' && word.text.length > 0 &&
        validBbox(word.bbox) && Number.isFinite(word.size) && word.size > 0 && (word.color === undefined || /^#[0-9a-f]{6}$/u.test(word.color)) &&
        (word.before === undefined || [' ', '\n'].includes(word.before)) && (word.art === undefined || word.art === true) &&
        (word.fontStyle === undefined || word.fontStyle === 'italic') && (word.fontWeight === undefined || word.fontWeight === 700) &&
        (word.vertical === undefined || word.vertical === true) && (word.furniture === undefined || word.furniture === true) &&
        (word.angle === undefined || Number.isFinite(word.angle) && Number.isFinite(word.corner?.x) && Number.isFinite(word.corner?.y) && word.length > 0) &&
        (word.region === undefined || Number.isSafeInteger(word.region) && word.region >= 0 && word.region < (block.regions?.length ?? 0))) &&
        block.words.filter(word => !word.furniture).map(word => (word.before || '') + word.text).join('') === block.text &&
        (block.backdrop === undefined || typeof block.backdrop.imageUrl === 'string' && Number.isSafeInteger(block.backdrop.width) && block.backdrop.width > 0 &&
            Number.isSafeInteger(block.backdrop.height) && block.backdrop.height > 0) &&
        Array.isArray(block.regions) && block.regions.every(region => region && typeof region.role === 'string' && validBbox(region.bbox)) &&
        (block.pictures === undefined || Array.isArray(block.pictures) && block.pictures.every(validBbox)) &&
        (block.tables === undefined || Array.isArray(block.tables) && block.tables.every(validTable(block)));
}

// A table's cells (pdf-graphics tableGrids): boundaries in order, each cell within them, on a Table region.
const validTable = block => table => table && Number.isSafeInteger(table.region) && block.regions[table.region]?.role === 'Table' &&
    [table.xs, table.ys].every(list => Array.isArray(list) && list.length >= 2 && list.every((v, k) => Number.isFinite(v) && (!k || v > list[k - 1]))) &&
    Array.isArray(table.cells) && table.cells.every(cell => cell && ['r', 'c', 'rs', 'cs'].every(key => Number.isSafeInteger(cell[key])) &&
        cell.r >= 0 && cell.c >= 0 && cell.rs >= 1 && cell.cs >= 1 && cell.r + cell.rs < table.ys.length && cell.c + cell.cs < table.xs.length &&
        typeof cell.ruled === 'boolean');

export function validBlocks(blocks, text) {
    return Array.isArray(blocks) && blocks.every((block, index) => {
        if (!block) return false;
        // (Blank rows above it, as in the source.)
        if (block.space !== undefined && !(Number.isSafeInteger(block.space) && block.space >= 1 && block.space <= 200)) return false;
        if (block.type === 'image') return validImage(block) && block.text === undefined && block.runs === undefined &&
            (block.beside === undefined || index + block.beside < blocks.length && blocks.slice(index + 1, index + 1 + block.beside).every(next => next?.type === 'text' && next.kind === undefined));
        if (block.type === 'math') return validMath(block, true) && block.text === undefined && block.runs === undefined;
        if (block.type === 'rule') return validBbox(block.bbox) && block.text === undefined && block.runs === undefined &&
            (block.column === undefined || Number.isFinite(block.column?.x0) && Number.isFinite(block.column?.x1) && block.column.x1 > block.column.x0);
        return block.type === 'text' && typeof block.text === 'string' && validBbox(block.bbox) &&
            Array.isArray(block.runs) && block.runs.length > 0 && block.runs.every(run =>
                run && (validMath(run, false) || run.type === 'text' && typeof run.text === 'string' &&
                    run.text.length > 0 && Number.isFinite(run.fontScale) && run.fontScale > 0 &&
                    (run.fontName === undefined || typeof run.fontName === 'string' && run.fontName.trim().length > 0 && !/^g_d\d+_f/u.test(run.fontName)) &&
                    (run.fontFamily === undefined || typeof run.fontFamily === 'string' && run.fontFamily.trim().length > 0) &&
                    (run.fontStyle === undefined || ['normal', 'italic', 'oblique'].includes(run.fontStyle)) &&
                    (run.fontWeight === undefined || Number.isFinite(run.fontWeight) && run.fontWeight >= 1 && run.fontWeight <= 1000) &&
                    (run.link === undefined || validLink(run.link)) &&
                    (run.tocNumber === undefined || run.tocNumber === true) &&
                    (run.script === undefined || ['sub', 'super'].includes(run.script)))) &&
            (block.kind === undefined || block.kind === 'formula' || block.kind === 'page' && validPlaced(block)) &&
            (block.furniture === undefined || block.furniture === true) &&
            (block.label === undefined || block.kind === 'formula' && typeof block.label === 'string') &&
            (block.align === undefined || block.align === 'center' || block.align === 'right') &&
            block.runs.filter(run => run.type === 'text').map(run => run.text).join('') === block.text;
    }) && blocksText(blocks) === text;
}

export function blockGeometry(block) {
    return sourceLines.get(block);
}
