// Exact glyph outlines and text lines from a vector-glyph PDF page (no OCR; drawn only to tell a label's hidden glyphs).
import { mul, apply, median, union, area, intersection, canvasModule } from './common.mjs';
import { buildLines, unionFind, contains, height, width } from './lines.mjs';

function flatten(segments) {
    const points = [];
    let current = null, start = null;
    for (const [code, ...c] of segments) {
        if (code === 0) { current = [c[0], c[1]]; start = current; points.push(current); }
        else if (code === 1) { current = [c[0], c[1]]; points.push(current); }
        else if ((code === 2 || code === 3) && current) {
            const [x0, y0] = current;
            for (let step = 1; step <= 8; step++) {
                const t = step / 8, u = 1 - t;
                points.push(code === 2
                    ? [u * u * u * x0 + 3 * u * u * t * c[0] + 3 * u * t * t * c[2] + t * t * t * c[4], u * u * u * y0 + 3 * u * u * t * c[1] + 3 * u * t * t * c[3] + t * t * t * c[5]]
                    : [u * u * x0 + 2 * u * t * c[0] + t * t * c[2], u * u * y0 + 2 * u * t * c[1] + t * t * c[3]]);
            }
            current = code === 2 ? [c[4], c[5]] : [c[2], c[3]];
        } else if (code === 4 && start) current = start;
    }
    return points;
}
function bboxOf(points) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of points) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    return { x0, y0, x1, y1 };
}

/** Filled paths (subpaths in viewport points), stroked polylines, image placements and clip boxes. */
function walk(operators, OPS, viewportTransform) {
    const FILL = new Set([OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
    const EVEN_ODD = new Set([OPS.eoFill, OPS.eoFillStroke, OPS.closeEOFillStroke]);
    const STROKE = new Set([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
    const IMAGES = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat].filter(Number.isInteger));
    let state = { ctm: [1, 0, 0, 1, 0, 0], fill: '#000000', stroke: '#000000', lineWidth: 1, clip: null };
    const stack = [];
    const fills = [], strokes = [], images = [];
    let clipPending = false;
    for (let index = 0; index < operators.fnArray.length; index++) {
        const fn = operators.fnArray[index], args = operators.argsArray[index];
        if (fn === OPS.save) stack.push({ ...state });
        else if (fn === OPS.restore) state = stack.pop() || state;
        else if (fn === OPS.transform) state = { ...state, ctm: mul(state.ctm, args) };
        else if (fn === OPS.paintFormXObjectBegin) {
            stack.push({ ...state });
            if (Array.isArray(args[0]) || ArrayBuffer.isView(args[0])) state = { ...state, ctm: mul(state.ctm, Array.from(args[0])) };
        } else if (fn === OPS.paintFormXObjectEnd) state = stack.pop() || state;
        else if (fn === OPS.setFillRGBColor) state = { ...state, fill: args[0] };
        else if (fn === OPS.setStrokeRGBColor) state = { ...state, stroke: args[0] };
        else if (fn === OPS.setLineWidth) state = { ...state, lineWidth: args[0] };
        else if (fn === OPS.clip || fn === OPS.eoClip) clipPending = true;
        else if (IMAGES.has(fn)) {
            const t = mul(viewportTransform, state.ctm);
            images.push({ index, bbox: bboxOf([apply(t, 0, 0), apply(t, 1, 0), apply(t, 0, 1), apply(t, 1, 1)]) });
        } else if (fn === OPS.constructPath) {
            const paint = args[0];
            const transform = mul(viewportTransform, state.ctm);
            const subpaths = [];
            let current = null;
            for (const buffer of args[1]) {
                for (let k = 0; k < buffer.length;) {
                    const code = buffer[k++];
                    const count = code === 0 || code === 1 ? 2 : code === 2 ? 6 : code === 3 ? 4 : 0;
                    const coords = [];
                    for (let j = 0; j < count; j += 2) coords.push(...apply(transform, buffer[k + j], buffer[k + j + 1]));
                    k += count;
                    if (code === 0 || !current) { current = []; subpaths.push(current); }
                    current.push([code, ...coords.map(v => Math.round(v * 1000) / 1000)]);
                }
            }
            if (clipPending) {
                // The clip path of "W n": later drawing is visible only inside it (box approximation).
                const box = bboxOf(subpaths.flatMap(flatten));
                state = { ...state, clip: state.clip ? { x0: Math.max(box.x0, state.clip.x0), y0: Math.max(box.y0, state.clip.y0), x1: Math.min(box.x1, state.clip.x1), y1: Math.min(box.y1, state.clip.y1) } : box };
                clipPending = false;
            }
            if (FILL.has(paint)) fills.push({ index, color: state.fill, evenOdd: EVEN_ODD.has(paint), subpaths, clip: state.clip });
            if (STROKE.has(paint)) {
                const scale = Math.sqrt(Math.abs(transform[0] * transform[3] - transform[1] * transform[2]));
                for (const subpath of subpaths) {
                    const points = flatten(subpath);
                    if (points.length) strokes.push({ index, color: state.stroke, width: state.lineWidth * scale, points, bbox: bboxOf(points) });
                }
            }
        }
    }
    return { fills, strokes, images };
}

/** Split one filled path into glyph-sized components: holes and overlapping parts stay together. */
function components(fill) {
    const parts = fill.subpaths.map(segments => ({ segments, bbox: bboxOf(flatten(segments)) }))
        .filter(part => Number.isFinite(part.bbox.x0) && (part.bbox.x1 - part.bbox.x0 > 0.01 || part.bbox.y1 - part.bbox.y0 > 0.01));
    const sets = unionFind(parts.length);
    for (let i = 0; i < parts.length; i++) {
        for (let j = i + 1; j < parts.length; j++) {
            const a = parts[i].bbox, b = parts[j].bbox;
            const smaller = Math.min(area(a), area(b));
            if (contains(a, b) || contains(b, a) || (smaller > 0 && intersection(a, b) >= 0.5 * smaller)) sets.join(i, j);
        }
    }
    const groups = new Map();
    for (let i = 0; i < parts.length; i++) {
        const root = sets.find(i);
        if (!groups.has(root)) groups.set(root, { color: fill.color, subpaths: [], bbox: parts[i].bbox });
        const group = groups.get(root);
        group.subpaths.push(parts[i].segments);
        group.bbox = union(group.bbox, parts[i].bbox);
    }
    return [...groups.values()]
        // Drawing entirely outside its clip region is invisible: no text goes over it.
        .filter(g => !fill.clip || (g.bbox.x1 > fill.clip.x0 && g.bbox.x0 < fill.clip.x1 && g.bbox.y1 > fill.clip.y0 && g.bbox.y0 < fill.clip.y1))
        .map(g => ({ bbox: g.bbox, color: g.color, index: fill.index, parts: [{ kind: 'vector', subpaths: g.subpaths, evenOdd: fill.evenOdd }] }));
}

const hexLuma = color => {
    if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) return 0;
    return 0.299 * parseInt(color.slice(1, 3), 16) + 0.587 * parseInt(color.slice(3, 5), 16) + 0.114 * parseInt(color.slice(5, 7), 16);
};
// A fill too light to read on white paper (white lettering on a dark/coloured banner, or white knockout shapes on
// white paper): always checked against the rendered ground underneath so visible white text stays and knockouts drop.
const isPale = comp => hexLuma(comp.color) > 215;

/** Glyphs the page shows. A chart may keep its older labels, covered by what is drawn after them or cut by a clip
 * path the boxes above do not model: their outlines are no text (they were read as stray ε, C, 1 over the chart).
 * Glyphs of another colour than the running text (labels) or pale fills (white text on dark banners) are checked: the
 * page drawn without their fills loses their visible ink. A page of one dark text colour is not drawn. */
async function shownGlyphs(page, comps) {
    const counts = new Map();
    for (const comp of comps) counts.set(comp.color, (counts.get(comp.color) || 0) + 1);
    const body = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    const odd = new Set(comps.filter(comp => comp.color !== body || isPale(comp)).map(comp => comp.index));
    if (!odd.size) return comps;
    const scale = 2, viewport = page.getViewport({ scale });
    const draw = async operationsFilter => {
        const canvas = canvasModule.createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        try {
            const context = canvas.getContext('2d');
            await page.render({ canvas, canvasContext: context, viewport, background: 'rgb(255,255,255)', operationsFilter }).promise;
            return context.getImageData(0, 0, canvas.width, canvas.height);
        } finally { canvas.width = 0; canvas.height = 0; }
    };
    const shown = await draw(null), without = await draw(index => !odd.has(index));
    const luma = (data, o) => 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
    // Ink is looked for outside the other glyphs' boxes (a hidden label may lie under a shown one): first outside
    // all of them, then, for a glyph mostly under others (hidden copies of one label lie on each other), outside the
    // shown ones only; one still mostly covered stays (except a pale background box buried behind dark letters).
    const verdict = (comp, among) => {
        const x0 = Math.max(0, Math.floor(comp.bbox.x0 * scale)), y0 = Math.max(0, Math.floor(comp.bbox.y0 * scale));
        const x1 = Math.min(shown.width, Math.ceil(comp.bbox.x1 * scale)), y1 = Math.min(shown.height, Math.ceil(comp.bbox.y1 * scale));
        const others = among.filter(other => other !== comp && other.bbox.x0 < comp.bbox.x1 && other.bbox.x1 > comp.bbox.x0 &&
            other.bbox.y0 < comp.bbox.y1 && other.bbox.y1 > comp.bbox.y0).map(({ bbox }) => [bbox.x0 * scale - 1, bbox.y0 * scale - 1, bbox.x1 * scale + 1, bbox.y1 * scale + 1]);   // with its edge's antialiasing
        const pale = isPale(comp), fillLuma = pale ? hexLuma(comp.color) : 0;
        let open = 0, inked = 0, contrast = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
            if (others.some(([a, b, c, d]) => x >= a && x < c && y >= b && y < d)) continue;
            open++;
            const o = (y * shown.width + x) * 4;
            const under = luma(without.data, o);
            if (Math.abs(luma(shown.data, o) - under) >= 40) inked++;
            if (pale && Math.abs(fillLuma - under) >= 40) contrast++;
        }
        if (open < 0.3 * (x1 - x0) * (y1 - y0)) return null;
        // A pale fill on white paper crossing a thin line is a diagram knockout shape (wheel/circle), not white lettering
        // on a dark or coloured ground, whose background contrasts with it over most of its box.
        if (pale && contrast < 0.5 * open) return false;
        return inked >= Math.max(4, 0.08 * open);   // (a neighbour's edge is a few pixels)
    };
    const first = new Map(comps.map(comp => [comp, comp.color === body && !isPale(comp) ? true : verdict(comp, comps)]));
    const sure = comps.filter(comp => first.get(comp) === true);
    return comps.filter(comp => first.get(comp) ?? verdict(comp, sure) ?? !isPale(comp));
}

/** Page record for the aligner: lines of glyphs, plus drawing and image boxes. */
export async function extractVectorPage(page, OPS) {
    const viewport = page.getViewport({ scale: 1 });
    const operators = await page.getOperatorList();
    const { fills, strokes, images } = walk(operators, OPS, viewport.transform);
    let comps = fills.flatMap(components);
    const glyphHeight = median(comps.filter(comp => !isPale(comp) && height(comp) <= 100 && width(comp) <= 150).map(height)) ||
        median(comps.filter(comp => height(comp) <= 100 && width(comp) <= 150).map(height));
    // Large fills (shaded boxes) and arrow heads at stroke ends are drawing, not text.
    const endpoints = strokes.flatMap(stroke => [stroke.points[0], stroke.points[stroke.points.length - 1]]);
    const graphics = [];
    const subpathsOf = comp => comp.parts[0].subpaths;
    // A bar no taller than a bracket with a glyph close on each side is the letter "|" (p(s′|s, a)), not a rule.
    const flankedBy = (comp, side) => comps.some(other => {
        if (other === comp || height(other) > height(comp) || width(other) < 0.8) return false;
        const overlap = Math.min(other.bbox.y1, comp.bbox.y1) - Math.max(other.bbox.y0, comp.bbox.y0);
        const gap = side < 0 ? comp.bbox.x0 - other.bbox.x1 : other.bbox.x0 - comp.bbox.x1;
        return overlap >= 0.5 * height(other) && gap >= -0.2 && gap <= 1.2 * glyphHeight;
    });
    const letterBar = comp => height(comp) <= 3.5 * glyphHeight && flankedBy(comp, -1) && flankedBy(comp, 1);
    const rectangle = comp => subpathsOf(comp).length === 1 && subpathsOf(comp)[0].every(([code]) => code !== 2 && code !== 3) &&
        subpathsOf(comp)[0].length <= 6 && subpathsOf(comp)[0].every(([code, x, y], i, all) => {
            if (code === 4 || i === 0) return true;
            const [, px, py] = all[i - 1];
            return Math.abs(x - px) < 0.01 || Math.abs(y - py) < 0.01;
        });
    comps = comps.filter(comp => {
        // A plain box as tall as a letter and three times as wide is a highlight behind text (a Word page's only "glyph"
        // was its yellow highlight: the page with a pasted scan was taken for vector text and its scan never read).
        const big = height(comp) > Math.max(30, 6 * glyphHeight) || width(comp) > Math.max(80, 12 * glyphHeight) ||
            rectangle(comp) && height(comp) >= 0.6 * glyphHeight && width(comp) >= 3 * height(comp);
        const arrowHead = subpathsOf(comp).length === 1 && subpathsOf(comp)[0].length <= 6 && endpoints.some(([x, y]) =>
            x >= comp.bbox.x0 - 1 && x <= comp.bbox.x1 + 1 && y >= comp.bbox.y0 - 1 && y <= comp.bbox.y1 + 1);
        const rule = (width(comp) < 0.8 && height(comp) > 2 * glyphHeight && !letterBar(comp)) || (height(comp) < 0.8 && width(comp) > 6 * glyphHeight);
        if (big || arrowHead || rule) {
            if (comp.color !== '#ffffff') graphics.push({ bbox: comp.bbox, color: comp.color, kind: big ? 'fill' : arrowHead ? 'arrow' : 'rule' });
            return false;
        }
        return true;
    });
    // Frames drawn as chains of filled axis-aligned rectangles: a rectangle touching a
    // known rule or frame piece is drawing too (propagates along the frame edge). A sans-serif
    // "l" or "i" stem lying on a shaded box is inside it, not attached to its edge.
    const touches = (a, b) => a.x0 <= b.x1 + 0.3 && b.x0 <= a.x1 + 0.3 && a.y0 <= b.y1 + 0.3 && b.y0 <= a.y1 + 0.3 && !contains(a, b, 0.3);
    for (let changed = true; changed;) {
        changed = false;
        comps = comps.filter(comp => {
            if (!rectangle(comp) || !graphics.some(g => touches(g.bbox, comp.bbox))) return true;
            graphics.push({ bbox: comp.bbox, color: comp.color, kind: 'rule' });
            changed = true;
            return false;
        });
    }
    // Shaded boxes may be drawn in several adjacent pieces; merge touching pieces first.
    const boxes = [];
    for (const g of graphics.filter(g => g.kind === 'fill' && g.bbox.y1 - g.bbox.y0 >= 3)) {
        let box = { ...g.bbox };
        for (let i = 0; i < boxes.length;) {
            if (box.x0 <= boxes[i].x1 + 0.5 && boxes[i].x0 <= box.x1 + 0.5 && box.y0 <= boxes[i].y1 + 0.5 && boxes[i].y0 <= box.y1 + 0.5) {
                box = union(box, boxes[i]);
                boxes.splice(i, 1);
                i = 0;
            } else i++;
        }
        boxes.push(box);
    }
    const separators = {
        rules: [
            ...strokes.filter(s => s.bbox.x1 - s.bbox.x0 <= 1.5 && s.bbox.y1 - s.bbox.y0 >= 3).map(s => s.bbox),
            ...graphics.filter(g => g.kind !== 'arrow' && g.bbox.x1 - g.bbox.x0 <= 2 && g.bbox.y1 - g.bbox.y0 >= 3).map(g => g.bbox)
        ],
        boxes
    };
    // A short straight stroke at the foot of a glyph beside it is a letter drawn with a pen: a code font's underscore
    // (S_IFREG: left out, the line read S IFREG and the stroke stayed in the reader's backdrop as a stray dot). A
    // fraction bar or a minus stands at the formula's axis, above its neighbours' feet; a rule is longer.
    const glyphs = [...comps];
    for (const stroke of strokes) {
        const { x0, y0, x1, y1 } = stroke.bbox, length = x1 - x0, y = (y0 + y1) / 2;
        if (stroke.points.length > 2 || y1 - y0 > 0.1 * glyphHeight || length < 0.3 * glyphHeight || length > 1.5 * glyphHeight) continue;
        const foot = comp => height(comp) >= 0.5 * glyphHeight && Math.abs(comp.bbox.y1 - y) <= 0.3 * glyphHeight;
        if (!glyphs.some(comp => foot(comp) && ((comp.bbox.x1 <= x0 + 0.2 && x0 - comp.bbox.x1 <= 0.8 * glyphHeight) ||
            (comp.bbox.x0 >= x1 - 0.2 && comp.bbox.x0 - x1 <= 0.8 * glyphHeight)))) continue;
        const t = Math.max(stroke.width / 2, 0.2);
        comps.push({ bbox: { x0, y0: y - t, x1, y1: y + t }, color: stroke.color, index: stroke.index,
            parts: [{ kind: 'vector', subpaths: [[[0, x0, y - t], [1, x1, y - t], [1, x1, y + t], [1, x0, y + t], [4]]], evenOdd: false }] });
    }
    // Two short marks side by side, raised above their neighbours' feet, are one character: a code font's double quote
    // drawn as two ticks (perror("mknod") had 18 glyphs for 16 letters and read perror(("mknod"))). Short and raised by
    // the letters beside them (the page's median glyph is no measure: on one page a tick passed for a letter).
    const neighbours = mark => comps.filter(c => c !== mark && c.bbox.x1 > mark.bbox.x0 - 3 * glyphHeight && c.bbox.x0 < mark.bbox.x1 + 3 * glyphHeight &&
        c.bbox.y0 < mark.bbox.y1 && c.bbox.y1 > mark.bbox.y0);
    const raisedBy = mark => neighbours(mark).some(c => height(c) >= 1.6 * height(mark) && width(mark) < 0.4 * height(c) && mark.bbox.y1 < c.bbox.y1 - 0.3 * height(c));
    const marks = comps.filter(comp => width(comp) < 0.5 * glyphHeight && height(comp) < 1.2 * glyphHeight).sort((a, b) => a.bbox.x0 - b.bbox.x0);
    const merged = new Set();
    for (let k = 0; k + 1 < marks.length; k++) {
        const a = marks[k];
        if (merged.has(a)) continue;
        // (its partner on its own row: marks of other rows lie between them in x)
        const b = marks.slice(k + 1).find(m => !merged.has(m) && Math.abs(a.bbox.y0 - m.bbox.y0) <= 0.2 * height(a) && Math.abs(a.bbox.y1 - m.bbox.y1) <= 0.2 * height(a) &&
            m.bbox.x0 - a.bbox.x1 >= 0 && m.bbox.x0 - a.bbox.x1 <= 0.6 * Math.max(width(a), width(m)));
        if (!b || !raisedBy(a)) continue;
        a.bbox = union(a.bbox, b.bbox);
        a.parts = [{ ...a.parts[0], subpaths: [...a.parts[0].subpaths, ...b.parts[0].subpaths] }];
        merged.add(b);
    }
    if (merged.size) comps = comps.filter(comp => !merged.has(comp));
    comps = await shownGlyphs(page, comps);
    const lines = comps.length ? buildLines(comps, separators, page.pageNumber) : [];
    return { page: page.pageNumber, kind: 'vector', width: viewport.width, height: viewport.height, viewportTransform: viewport.transform,
        images: images.map(i => i.bbox), graphics, lines };
}
