// Shared cross-page pagination detection (running heads, footers and sequential page numbers).
// Used by both the OCR text-layer pipeline (DocLayout labels primary, %22 + margin-gap geometric fallback)
// and native-text PDFs (%22 + margin-gap geometric candidates over neighboring pages).
// Never guesses from a single page: a candidate row is marked pagination only when another page proves it is
// either a sequential page number (m - n === Q - P) or a repeating running header/footer at the same vertical
// position, and never when its text is larger than the page's body (chapter/section titles stay read aloud).
import { median, itemGeometry } from './pdf-layout-core.mjs';

export const PAGINATION_LABELS = new Set(['header', 'header_image', 'footer', 'footer_image', 'number']);

const ROMAN_PATTERN = /^m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/i;
const ROMAN_VALUES = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
const PAGE_OF_TOTAL = /\b([1-9]\d{0,3})\s*(?:\/|of)\s*([1-9]\d{0,3})\b/giu;
// A row that is only a folio: "47", "- xii -", "Page 4 / 7", "Sayfa 3 / 10", "p. 3 of 9" (a short word, then N / M).
const FOLIO_OF_TOTAL = /^(?:\p{L}{1,6}\.?\s*)?[1-9]\d{0,3}\s*(?:\/|of)\s*[1-9]\d{0,3}$/iu;
const EDGE_BAND = 0.22;
const NEIGHBOR_RADIUS = 2;

function parseRoman(token) {
    if (!token || !ROMAN_PATTERN.test(token)) return null;
    const lower = token.toLowerCase();
    let total = 0;
    for (let i = 0; i < lower.length; i++) {
        const cur = ROMAN_VALUES[lower[i]], next = ROMAN_VALUES[lower[i + 1]] || 0;
        total += cur < next ? -cur : cur;
    }
    return total >= 1 ? total : null;
}

export function parsePageNumber(raw) {
    // A folio may carry decorative dashes/bars. OCR may read a trailing period on a folio standing alone ("173."), but a
    // number closing a sentence ("…, page 2.") is no folio: the period is dropped only when the text is that one token.
    const trimmed = (raw || '').trim();
    const alone = !/\s/u.test(trimmed.replace(/^[-–—·•|\s]+|[-–—·•|\s]+$/gu, ''));
    const clean = trimmed.replace(/^[-–—·•|\s]+|[-–—·•|\s]+$/gu, '').replace(alone ? /\.$/u : /$^/u, '').trim();
    if (!clean) return null;
    if (/^[1-9]\d{0,3}$/.test(clean)) return { kind: 'arabic', value: Number(clean) };
    const roman = parseRoman(clean);
    return roman !== null ? { kind: 'roman', value: roman } : null;
}

export function normalizeHeaderText(text) {
    return (text || '').toLowerCase().replace(/[^\p{L}]+/gu, ' ').trim();
}

function pageBodySize(units) {
    const weighted = [];
    for (const unit of units) {
        if (!(unit.size > 0)) continue;
        // Weighted by letters: dot leaders, rules and figure ink read as text carry no letters and must not pull the
        // body size down (a contents page would otherwise make its own folio look like a title).
        const letters = ((unit.text || '').match(/\p{L}/gu) || []).length;
        if (!letters) continue;
        const weight = Math.min(40, letters);
        for (let k = 0; k < weight; k++) weighted.push(unit.size);
    }
    return weighted.length ? median(weighted) : 0;
}

// Merge adjacent units on the same visual row that touch horizontally (kerning splits in native PDFs like "5"+"2" or
// "I"+"ntroduction") so text joining and page-number parsing operate on real words/phrases rather than glyph fragments.
function mergeRowChunks(ordered) {
    const chunks = [];
    for (const unit of ordered) {
        const raw = unit.text || '';
        if (!raw.trim()) continue;
        const prev = chunks.at(-1);
        if (prev) {
            const gap = unit.bbox.x0 - prev.x1;
            const size = Math.min(prev.size || 0, unit.size || 0) || Math.max(prev.y1 - prev.y0, unit.bbox.y1 - unit.bbox.y0);
            if (!/\s$/u.test(prev.text) && !/^\s/u.test(raw) && gap <= 0.12 * size) {
                prev.text += raw;
                prev.x1 = Math.max(prev.x1, unit.bbox.x1);
                prev.y0 = Math.min(prev.y0, unit.bbox.y0);
                prev.y1 = Math.max(prev.y1, unit.bbox.y1);
                prev.size = Math.max(prev.size, unit.size || 0);
                if (PAGINATION_LABELS.has(unit.layoutLabel)) prev.layoutLabel ||= unit.layoutLabel;
                prev.units.push(unit);
                continue;
            }
        }
        chunks.push({
            text: raw, x0: unit.bbox.x0, x1: unit.bbox.x1, y0: unit.bbox.y0, y1: unit.bbox.y1,
            size: unit.size || 0, layoutLabel: PAGINATION_LABELS.has(unit.layoutLabel) ? unit.layoutLabel : undefined,
            units: [unit]
        });
    }
    return chunks;
}

/** Extract candidate pagination rows from one page's horizontal text units:
 * `units`: [{ bbox: { x0, y0, x1, y1 }, baseline, size, text, layoutLabel?, ref }]
 * Step 1a (DocLayout primary): rows labeled header / header_image / footer / footer_image / number are taken directly
 * without %22 edge-band or margin-gap thresholds.
 * Step 1b (Geometric fallback / native PDFs): top/bottom rows within the 22% edge band separated by a clear margin gap.
 * Both steps reject text larger than 1.18× body size (chapter/document titles stay read aloud). */
export function extractPaginationCandidates(pageNumber, pageHeight, units) {
    if (!(pageHeight > 0) || !Array.isArray(units) || !units.length) return [];
    const eligible = units.filter(unit =>
        unit && unit.bbox && unit.bbox.y1 > unit.bbox.y0 && (unit.text || '').trim()
    );
    if (!eligible.length) return [];

    const bodySize = pageBodySize(eligible);
    const sorted = [...eligible].sort((a, b) => (a.baseline ?? a.bbox.y1) - (b.baseline ?? b.bbox.y1) || a.bbox.x0 - b.bbox.x0);
    const rows = [];
    for (const unit of sorted) {
        const baseline = unit.baseline ?? unit.bbox.y1;
        const height = Math.max(1, unit.bbox.y1 - unit.bbox.y0);
        const last = rows.at(-1);
        if (last && Math.abs(baseline - last.baseline) <= 0.4 * Math.max(height, last.height)) {
            last.units.push(unit);
            last.y0 = Math.min(last.y0, unit.bbox.y0);
            last.y1 = Math.max(last.y1, unit.bbox.y1);
            last.height = Math.max(last.height, height);
            last.baseline = median(last.units.map(u => u.baseline ?? u.bbox.y1));
        } else {
            rows.push({ baseline, height, y0: unit.bbox.y0, y1: unit.bbox.y1, units: [unit] });
        }
    }
    // Tight body row pitch: ignore large inter-region/figure jumps (> 3× body size) so sparse figure pages still detect
    // their edge headers/footers.
    const rowBaselines = rows.map(row => row.baseline);
    const steps = rowBaselines.slice(1)
        .map((b, k) => b - rowBaselines[k])
        .filter(step => step > 1 && (!bodySize || step <= 3 * bodySize))
        .sort((a, b) => a - b);
    const pitch = steps[Math.floor(steps.length / 4)] || 0;

    const makeCandidate = (row, side, source) => {
        const sizes = row.units.map(u => u.size).filter(s => s > 0);
        const maxSize = sizes.length ? Math.max(...sizes) : 0;
        const ordered = [...row.units].sort((a, b) => a.bbox.x0 - b.bbox.x0);
        const chunks = mergeRowChunks(ordered);
        const fullText = chunks.map(c => c.text.trim()).filter(Boolean).join(' ').replace(/\s+/gu, ' ');
        if (!fullText) return null;
        const normText = normalizeHeaderText(fullText);
        const letterCount = normText.replace(/\s+/g, '').length;
        const numbers = [];
        const addNumber = (parsed, standalone) => {
            if (!parsed) return;
            if (!numbers.some(n => n.kind === parsed.kind && n.value === parsed.value && n.standalone === standalone)) {
                numbers.push({ ...parsed, standalone });
            }
        };
        const rowStandalone = parsePageNumber(fullText) !== null;
        if (rowStandalone) addNumber(parsePageNumber(fullText), true);
        for (const chunk of chunks) addNumber(parsePageNumber(chunk.text), rowStandalone);
        const tokens = fullText.split(/\s+/u).filter(Boolean);
        if (tokens.length >= 2) {
            // A row's first/last word as a folio ("48 Chapter 3", "Chapter 3 49"); a sentence's closing "2." is no folio.
            const word = token => /\.$/u.test(token) ? null : parsePageNumber(token);
            addNumber(word(tokens[0]), false);
            addNumber(word(tokens.at(-1)), false);
        }
        for (const match of fullText.matchAll(PAGE_OF_TOTAL)) {
            const cur = Number(match[1]), total = Number(match[2]);
            if (cur >= 1 && cur <= total) addNumber({ kind: 'arabic', value: cur }, false);
        }
        return {
            page: pageNumber, side, yFrac: ((row.y0 + row.y1) / 2) / pageHeight,
            units: ordered, normText: letterCount >= 2 ? normText : '',
            numbers, standaloneOnly: rowStandalone, source, maxSize, bodySize,
            folioOnly: rowStandalone || FOLIO_OF_TOTAL.test(fullText)
        };
    };

    const candidates = [];
    const seen = new Set();

    // Step 1a: Primary — DocLayout pagination labels (no %22 or margin-gap threshold required).
    for (const row of rows) {
        const ordered = [...row.units].sort((a, b) => a.bbox.x0 - b.bbox.x0);
        const chunks = mergeRowChunks(ordered);
        const labelled = chunks.filter(c => PAGINATION_LABELS.has(c.layoutLabel));
        if (!labelled.length) continue;
        // Every piece on the same baseline must either carry a DocLayout pagination label or be a bare page number
        // (never swallow a body line that shares a baseline with a marginal label).
        if (!chunks.every(c => PAGINATION_LABELS.has(c.layoutLabel) || parsePageNumber(c.text) !== null)) continue;
        const yFrac = ((row.y0 + row.y1) / 2) / pageHeight;
        const side = labelled.some(c => c.layoutLabel === 'header' || c.layoutLabel === 'header_image') ? 'top'
            : labelled.some(c => c.layoutLabel === 'footer' || c.layoutLabel === 'footer_image') ? 'bottom'
                : yFrac < 0.5 ? 'top' : 'bottom';
        const candidate = makeCandidate(row, side, 'layout');
        if (candidate) {
            candidates.push(candidate);
            seen.add(row);
        }
    }

    // Step 1b: Geometric %22 edge band + margin gap (fallback when layout is absent/missed a folio, and primary for native PDFs).
    const considerGeometric = (row, side, neighbour) => {
        if (!row || seen.has(row)) return;
        const yFrac = ((row.y0 + row.y1) / 2) / pageHeight;
        if (side === 'top' ? yFrac > EDGE_BAND : yFrac < 1 - EDGE_BAND) return;
        const gap = neighbour ? Math.abs(row.baseline - neighbour.baseline) : Infinity;
        const apart = Math.max(1.6 * row.height, 1.35 * pitch);
        if (neighbour && gap <= apart) return;
        const candidate = makeCandidate(row, side, 'geometry');
        if (!candidate) return;
        // A page with only one text row has no body to separate from: only a folio/page-number line (e.g. "47",
        // "Page 4 / 7" on an illustration page) may act as a geometric candidate, never the page's sole prose line.
        if (!neighbour && !(candidate.numbers.length && (candidate.standaloneOnly || candidate.normText.replace(/\s+/g, '').length <= 8))) return;
        candidates.push(candidate);
    };
    considerGeometric(rows[0], 'top', rows[1] || null);
    if (rows.length > 1) considerGeometric(rows.at(-1), 'bottom', rows.at(-2));
    else if (rows.length === 1 && ((rows[0].y0 + rows[0].y1) / 2) / pageHeight >= 1 - EDGE_BAND) {
        considerGeometric(rows[0], 'bottom', null);
    }
    return candidates;
}

/** Step 2 (Cross-page proof): return the Set of candidates proven across >= 2 pages by either a sequential page number
 * (m - n === Q - P) or repeating normalized header/footer text on the same edge and vertical band. */
export function provePaginationCandidates(candidates) {
    const proven = new Set();
    if (!Array.isArray(candidates) || candidates.length < 2) return proven;
    // Text clearly larger than the body is a title, never a running head — whatever DocLayout labeled it. The body is
    // the larger of the page's own and the document's (pages present here): a page whose body is a small-print inset
    // (a scanned book page, a figure's labels) would otherwise make its running head look like a title. A row that is
    // only a folio ("171", "Page 7 / 16") carries no title text, so its size proves nothing: a folio set larger than
    // small-print body is still a folio.
    const pageBodies = new Map();
    for (const c of candidates) if (c.bodySize > 0) pageBodies.set(c.page, c.bodySize);
    const docBody = pageBodies.size ? median([...pageBodies.values()]) : 0;
    const fits = c => {
        const body = Math.max(c.bodySize || 0, docBody);
        return c.folioOnly || !(body > 0 && c.maxSize > 1.18 * body);
    };
    candidates = candidates.filter(fits);
    if (candidates.length < 2) return proven;

    const isSequential = entry => {
        if (!entry.numbers.length) return false;
        return entry.numbers.some(num => candidates.some(other => {
            if (other.page === entry.page || !other.numbers.length) return false;
            const sameSide = other.side === entry.side;
            if (sameSide && Math.abs(other.yFrac - entry.yFrac) > 0.04) return false;
            // Opposite-edge match (e.g. chapter-opener bottom page number "47" matching top "48..56")
            // is allowed only for a standalone page number on its own edge.
            if (!sameSide && !entry.standaloneOnly) return false;
            const delta = other.page - entry.page;
            return other.numbers.some(oNum => oNum.kind === num.kind && oNum.value - num.value === delta);
        }));
    };

    const isRepeating = entry => {
        if (!entry.normText) return false;
        return candidates.some(other =>
            other.page !== entry.page && other.side === entry.side &&
            Math.abs(other.yFrac - entry.yFrac) <= 0.03 && other.normText === entry.normText
        );
    };

    for (const entry of candidates) {
        if (isSequential(entry) || isRepeating(entry)) proven.add(entry);
    }
    return proven;
}

// Per-document cache of stripped native-PDF edge summaries (pageNumber -> Promise<summary[]>).
const nativePageSummaries = new WeakMap();

function nativeUnitsFromContent(content, viewport) {
    const styles = content?.styles || {};
    const units = [];
    for (const item of content?.items || []) {
        if (!item || item.ruby || typeof item.str !== 'string' || !item.str.trim()) continue;
        const geom = itemGeometry(item, viewport, styles[item.fontName] || {});
        if (!geom || !(geom.bbox.y1 > geom.bbox.y0)) continue;
        // Skip rotated/vertical margin text (not a horizontal running head/footer).
        if (Math.abs(geom.angle) > 5) continue;
        units.push({
            bbox: geom.bbox, baseline: geom.origin.y, size: geom.size, text: item.str, ref: item
        });
    }
    return units;
}

const stripCandidate = ({ units, ...summary }) => summary;

/** Detect proven running heads, footers and sequential page numbers among a native-text PDF page's `content.items`
 * using the shared %22 + margin-gap + cross-page rule over cached ±2 neighbor pages. Returns a Set of `item` refs. */
export async function detectNativePaginationItems(page, pdfDocument, content) {
    if (!page || !pdfDocument || !(pdfDocument.numPages >= 2) || typeof pdfDocument.getPage !== 'function' || !content?.items?.length) {
        return new Set();
    }
    const pageNumber = page.pageNumber;
    const unitViewport = page.getViewport({ scale: 1 });
    const currentCandidates = extractPaginationCandidates(pageNumber, unitViewport.height, nativeUnitsFromContent(content, unitViewport));
    let cache = nativePageSummaries.get(pdfDocument);
    if (!cache) {
        cache = new Map();
        nativePageSummaries.set(pdfDocument, cache);
    }
    cache.set(pageNumber, Promise.resolve(currentCandidates.map(stripCandidate)));
    if (!currentCandidates.length) return new Set();

    const neighbors = [];
    for (let offset = -NEIGHBOR_RADIUS; offset <= NEIGHBOR_RADIUS; offset++) {
        const n = pageNumber + offset;
        if (offset !== 0 && n >= 1 && n <= pdfDocument.numPages) neighbors.push(n);
    }
    const neighborLists = await Promise.all(neighbors.map(n => {
        if (!cache.has(n)) {
            cache.set(n, (async () => {
                try {
                    const other = await pdfDocument.getPage(n);
                    const otherVp = other.getViewport({ scale: 1 });
                    const otherContent = await other.getTextContent();
                    return extractPaginationCandidates(n, otherVp.height, nativeUnitsFromContent(otherContent, otherVp))
                        .map(stripCandidate);
                } catch {
                    return [];
                }
            })());
        }
        return cache.get(n);
    }));
    const proven = provePaginationCandidates([...currentCandidates, ...neighborLists.flat()]);
    const items = new Set();
    for (const candidate of currentCandidates) {
        if (!proven.has(candidate)) continue;
        for (const unit of candidate.units) {
            if (unit.ref) items.add(unit.ref);
        }
    }
    return items;
}
