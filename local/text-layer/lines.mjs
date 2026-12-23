// Text lines from glyph components, shared by vector and scanned pages.
// A component is { bbox (page points, top-left origin), color, parts: [drawable parts] }.
import { median, union, area, intersection, xOverlap, yOverlap } from './common.mjs';

export function unionFind(count) {
    const parent = Array.from({ length: count }, (_, i) => i);
    const find = i => parent[i] === i ? i : (parent[i] = find(parent[i]));
    return { find, join(a, b) { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); } };
}
export const contains = (outer, inner, tolerance = 0.05) => inner.x0 >= outer.x0 - tolerance && inner.y0 >= outer.y0 - tolerance &&
    inner.x1 <= outer.x1 + tolerance && inner.y1 <= outer.y1 + tolerance;
export const height = item => item.bbox.y1 - item.bbox.y0;
export const width = item => item.bbox.x1 - item.bbox.x0;

/** A vertical rule between two boxes that crosses most of their shared band separates them,
 * and so does a shaded box that holds only one of them (text on a shaded box stays together). */
function separated(left, right, { rules, boxes }) {
    const top = Math.max(left.y0, right.y0), bottom = Math.min(left.y1, right.y1);
    const band = Math.max(0.1, bottom - top);
    return rules.some(rule => rule.x0 >= left.x1 - 0.2 && rule.x1 <= right.x0 + 0.2 &&
        Math.min(rule.y1, bottom) - Math.max(rule.y0, top) >= 0.6 * band) ||
        boxes.some(box => contains(box, left, 0.5) !== contains(box, right, 0.5));
}

// Commas, quotes and dots are below this share of the typical glyph height; letters are above.
const ANCHOR_SHARE = 0.6;

/** Lines in reading order; each line gets glyphs (stacked parts such as i-dots merged) with stable ids. */
export function buildLines(comps, separators, pageNumber) {
    const medianHeight = median(comps.map(height));
    const anchors = comps.filter(c => height(c) >= ANCHOR_SHARE * medianHeight);
    const small = comps.filter(c => height(c) < ANCHOR_SHARE * medianHeight);
    anchors.sort((a, b) => a.bbox.x0 - b.bbox.x0);
    const sets = unionFind(anchors.length);
    for (let i = 0; i < anchors.length; i++) {
        const a = anchors[i];
        let best = -1;
        for (let j = i - 1; j >= 0; j--) {
            const b = anchors[j];
            const minimum = Math.min(height(a), height(b));
            if (yOverlap(a.bbox, b.bbox) < 0.5 * minimum || Math.max(height(a), height(b)) > 3 * minimum) continue;
            if (b.bbox.x1 > a.bbox.x0 + 0.5 * minimum) continue;
            if (best < 0 || b.bbox.x1 > anchors[best].bbox.x1) best = j;
        }
        if (best < 0) continue;
        const b = anchors[best];
        if (a.bbox.x0 - b.bbox.x1 <= 3.5 * Math.max(height(a), height(b)) && !separated(b.bbox, a.bbox, separators)) sets.join(i, best);
    }
    const lines = [];
    const byRoot = new Map();
    anchors.forEach((anchor, i) => {
        const root = sets.find(i);
        if (!byRoot.has(root)) { byRoot.set(root, { comps: [], bbox: anchor.bbox }); lines.push(byRoot.get(root)); }
        const line = byRoot.get(root);
        line.comps.push(anchor);
        line.bbox = union(line.bbox, anchor.bbox);
    });
    const refresh = line => {
        line.height = median(line.comps.filter(c => height(c) >= ANCHOR_SHARE * medianHeight).map(height)) || height(line);
        line.baseline = median(line.comps.filter(c => height(c) >= ANCHOR_SHARE * medianHeight).map(c => c.bbox.y1));
    };
    lines.forEach(refresh);
    // Same-baseline segments split by a wide gap (code indentation, wrap markers) form one line
    // unless a rule separates them.
    for (let merged = true; merged;) {
        merged = false;
        lines.sort((a, b) => a.bbox.x0 - b.bbox.x0);
        outer: for (let i = 0; i < lines.length; i++) {
            for (let j = 0; j < lines.length; j++) {
                const a = lines[i], b = lines[j];
                if (i === j || a.bbox.x1 > b.bbox.x0) continue;
                const h = Math.max(a.height, b.height);
                if (Math.abs(a.baseline - b.baseline) > 0.2 * h || Math.max(a.height, b.height) > 1.6 * Math.min(a.height, b.height)) continue;
                if (b.bbox.x0 - a.bbox.x1 > 6 * h || separated(a.bbox, b.bbox, separators)) continue;
                a.comps.push(...b.comps);
                a.bbox = union(a.bbox, b.bbox);
                refresh(a);
                lines.splice(j, 1);
                merged = true;
                break outer;
            }
        }
    }
    /** The line band a mark belongs to: nearest by vertical, then horizontal distance; never across a rule or frame edge. */
    const hostOf = (comp, candidates, checkSeparators) => {
        const cx = (comp.bbox.x0 + comp.bbox.x1) / 2, cy = (comp.bbox.y0 + comp.bbox.y1) / 2;
        let best = null, bestScore = Infinity;
        for (const line of candidates) {
            const h = line.height;
            if (cy < line.bbox.y0 - 0.5 * h || cy > line.bbox.y1 + 0.35 * h) continue;
            if (cx < line.bbox.x0 - 2.5 * h || cx > line.bbox.x1 + 2.5 * h) continue;
            if (checkSeparators && (cx < line.bbox.x0 ? separated(comp.bbox, line.bbox, separators) : cx > line.bbox.x1 && separated(line.bbox, comp.bbox, separators))) continue;
            const dy = cy < line.bbox.y0 ? line.bbox.y0 - cy : cy > line.bbox.y1 ? cy - line.bbox.y1 : 0;
            const dx = cx < line.bbox.x0 ? line.bbox.x0 - cx : cx > line.bbox.x1 ? cx - line.bbox.x1 : 0;
            const score = dy * 3 + dx;
            if (score < bestScore) { bestScore = score; best = line; }
        }
        return best;
    };
    // A comma drawn tall enough to count as an anchor still overlaps its letters too little to join them
    // (WR-1's commas became one-glyph lines read as "9"): a lone narrow mark below letter height joins the
    // nearest line it is not fenced off from (a listing's line number beside a code frame stays apart).
    // A row of several such marks ("[0, 1]," drawn with low commas became ", 9"; commas and primes under a line of
    // italic letters became ", , , フ") joins mark by mark, each to the line it belongs to.
    for (let i = lines.length - 1; i >= 0; i--) {
        const marks = lines[i].comps;
        if (marks.length > 6 || marks.some(comp => height(comp) >= 0.85 * medianHeight || width(comp) >= 0.6 * medianHeight)) continue;
        const others = lines.filter(line => line !== lines[i]);
        const hosts = marks.map(comp => hostOf(comp, others, true));
        if (hosts.some(host => !host)) continue;
        marks.forEach((comp, k) => { hosts[k].comps.push(comp); hosts[k].bbox = union(hosts[k].bbox, comp.bbox); });
        lines.splice(i, 1);
    }
    // A sub- or superscript (P with a subscript j, x squared) is drawn smaller and lower or higher than its line, so
    // its letters overlap the line's too little to join it: a short run of at most three glyphs no taller than the
    // line's letters, overlapping its band, sitting clearly below its baseline or above its letters and standing right
    // after one of its glyphs belongs to that line (the j's dot already joined it). `height` is the line's x-height.
    for (let i = lines.length - 1; i >= 0; i--) {
        const index = lines[i];
        if (index.comps.length > 3) continue;
        const tall = Math.max(...index.comps.map(height));
        const host = lines.find(line => {
            if (line === index || line.comps.length <= index.comps.length || tall > 1.15 * line.height) return false;
            if (yOverlap(index.bbox, line.bbox) < 0.3 * height(index)) return false;
            const lowered = index.bbox.y1 - line.baseline >= 0.3 * line.height;
            const raised = line.baseline - line.height - index.bbox.y0 >= 0.3 * line.height && index.bbox.y1 <= line.baseline;
            return (lowered || raised) && line.comps.some(comp => index.bbox.x0 - comp.bbox.x1 >= -0.3 * line.height &&
                index.bbox.x0 - comp.bbox.x1 <= 0.4 * line.height && yOverlap(comp.bbox, index.bbox) > 0) &&
                !separated(line.bbox, index.bbox, separators);
        });
        if (host) { host.comps.push(...index.comps); host.bbox = union(host.bbox, index.bbox); lines.splice(i, 1); }
    }
    // A flat or short part of a glyph drawn apart above or below the rest (the top of CJK 每, the lower half of
    // 父, a row of Hangul final consonants) cannot join its letters as a letter of its own: a line lying inside
    // another line's band, whose every part shares a column with a part of that line, belongs to it (the glyph
    // merge below joins the parts). Two real lines never lie one inside the other's band.
    for (let i = lines.length - 1; i >= 0; i--) {
        const part = lines[i];
        const host = lines.find(other => {
            const slack = Math.max(0.5, 0.1 * (other.bbox.y1 - other.bbox.y0));
            return other !== part && other.comps.length > part.comps.length &&
                part.bbox.y0 >= other.bbox.y0 - slack && part.bbox.y1 <= other.bbox.y1 + slack &&
                part.comps.every(c => other.comps.some(o => xOverlap(c.bbox, o.bbox) >= 0.5 * Math.min(width(c), width(o))));
        });
        if (host) { host.comps.push(...part.comps); host.bbox = union(host.bbox, part.bbox); lines.splice(i, 1); }
    }
    // Dots, commas, hyphens, accents and bullets join the nearest line band. Marks with no
    // line nearby (a lone colon or vertical ellipsis in a diagram) are grouped among themselves.
    const orphans = [];
    for (const comp of small) {
        const best = hostOf(comp, lines, false);
        if (best) { best.comps.push(comp); best.bbox = union(best.bbox, comp.bbox); }
        else orphans.push(comp);
    }
    const orphanSets = unionFind(orphans.length);
    for (let i = 0; i < orphans.length; i++) {
        for (let j = i + 1; j < orphans.length; j++) {
            const a = orphans[i].bbox, b = orphans[j].bbox, h = Math.max(a.y1 - a.y0, b.y1 - b.y0);
            const stacked = xOverlap(a, b) >= 0.5 * Math.min(a.x1 - a.x0, b.x1 - b.x0) && -yOverlap(a, b) <= 3 * h;
            const sideBySide = yOverlap(a, b) >= 0.5 * Math.min(a.y1 - a.y0, b.y1 - b.y0) && -xOverlap(a, b) <= 3 * h;
            if (stacked || sideBySide) orphanSets.join(i, j);
        }
    }
    const orphanLines = new Map();
    orphans.forEach((comp, i) => {
        const root = orphanSets.find(i);
        if (!orphanLines.has(root)) orphanLines.set(root, { comps: [], bbox: comp.bbox });
        const line = orphanLines.get(root);
        line.comps.push(comp);
        line.bbox = union(line.bbox, comp.bbox);
    });
    for (const line of orphanLines.values()) {
        line.height = height(line);
        line.baseline = line.bbox.y1;
        lines.push(line);
    }
    // Vertically stacked parts of one glyph (i/j dots, colon, semicolon, =, !, ?) become one glyph.
    for (const line of lines) {
        const parts = line.comps.sort((a, b) => (a.bbox.x0 + a.bbox.x1) - (b.bbox.x0 + b.bbox.x1));
        const sets = unionFind(parts.length);
        for (let i = 0; i < parts.length; i++) {
            for (let j = i + 1; j < parts.length && parts[j].bbox.x0 <= parts[i].bbox.x1; j++) {
                const a = parts[i].bbox, b = parts[j].bbox;
                const stacked = xOverlap(a, b) >= 0.5 * Math.min(a.x1 - a.x0, b.x1 - b.x0) &&
                    yOverlap(a, b) <= 0.3 * Math.min(a.y1 - a.y0, b.y1 - b.y0);
                // A small part overlapping a larger one (the hook of an arrow) is the same glyph;
                // italic overhangs between letters overlap far less.
                const smaller = Math.min(area(a), area(b));
                const attached = smaller < 0.5 * Math.max(area(a), area(b)) && intersection(a, b) >= 0.25 * smaller;
                if (stacked || attached) sets.join(i, j);
            }
        }
        const glyphs = new Map();
        parts.forEach((part, i) => {
            const root = sets.find(i);
            if (!glyphs.has(root)) glyphs.set(root, { color: part.color, parts: [], bbox: part.bbox });
            const glyph = glyphs.get(root);
            glyph.parts.push(...part.parts);
            glyph.bbox = union(glyph.bbox, part.bbox);
        });
        line.glyphs = [...glyphs.values()].sort((a, b) => (a.bbox.x0 + a.bbox.x1) - (b.bbox.x0 + b.bbox.x1));
        delete line.comps;
        line.height = median(line.glyphs.filter(g => height(g) >= ANCHOR_SHARE * medianHeight).map(height)) || height(line);
        line.baseline = median(line.glyphs.filter(g => height(g) >= ANCHOR_SHARE * medianHeight).map(g => g.bbox.y1)) || line.bbox.y1;
    }
    // Reading order: rows by baseline, left to right inside a row.
    lines.sort((a, b) => a.baseline - b.baseline);
    const ordered = [];
    for (const line of lines) {
        const row = ordered.find(r => Math.abs(r.baseline - line.baseline) <= 0.3 * Math.max(r.height, line.height));
        if (row) row.lines.push(line); else ordered.push({ baseline: line.baseline, height: line.height, lines: [line] });
    }
    const result = ordered.flatMap(row => row.lines.sort((a, b) => a.bbox.x0 - b.bbox.x0));
    result.forEach((line, index) => {
        line.id = `p${pageNumber}-l${String(index).padStart(3, '0')}`;
        // Stable ids: a re-read result can only ever apply to the glyph it was made from.
        line.glyphs.forEach((glyph, k) => { glyph.id = `${line.id}:${k}`; });
    });
    return result;
}
