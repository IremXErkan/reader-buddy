// Cross-page pagination detection (running heads, footers and sequential page numbers) for planned text-layer pages.
// Delegates the candidate selection (DocLayout labels primary, %22 + margin-gap geometric fallback) and cross-page proof
// to the shared reader-core/pdf-pagination.mjs module.
import { median } from './common.mjs';
import { PAGINATION_LABELS, extractPaginationCandidates, provePaginationCandidates } from '../../reader-core/pdf-pagination.mjs';

export { PAGINATION_LABELS };

function lineSize(line) {
    const sizes = (line.items || []).filter(item => item.kind === 'text' && item.size > 0).map(item => item.size);
    return sizes.length ? median(sizes) : Math.max(0, (line.bbox?.y1 ?? 0) - (line.bbox?.y0 ?? 0));
}

function pageUnits(pagePlan) {
    if (!Array.isArray(pagePlan?.lines)) return [];
    const units = [];
    for (const line of pagePlan.lines) {
        if (!line || line.formula || line.ruby || line.artifact || line.viewportTransform) continue;
        if (!line.bbox || !(line.bbox.y1 > line.bbox.y0) || !(line.text || '').trim()) continue;
        units.push({
            bbox: line.bbox,
            baseline: line.baseline ?? line.bbox.y1,
            size: lineSize(line),
            text: line.text,
            layoutLabel: line.layoutLabel,
            ref: line
        });
    }
    return units;
}

/** Mark running heads, footers and sequential page numbers across `pagePlans` (`line.artifact = true`,
 * `line.pagination = true`). Safe to re-run whenever pages are added: resets only prior `line.pagination` flags,
 * leaving ruby readings, figure artifacts and caller-supplied artifacts untouched. */
export function markDocumentPagination(pagePlans) {
    if (!Array.isArray(pagePlans)) return pagePlans;
    for (const pagePlan of pagePlans) {
        for (const line of pagePlan?.lines || []) {
            if (line?.pagination) {
                line.artifact = false;
                delete line.pagination;
            }
        }
    }
    if (pagePlans.length < 2) return pagePlans;

    const all = pagePlans.flatMap(pagePlan =>
        extractPaginationCandidates(pagePlan.page, pagePlan.height, pageUnits(pagePlan))
    );
    const proven = provePaginationCandidates(all);
    for (const entry of proven) {
        for (const unit of entry.units) {
            if (!unit.ref) continue;
            unit.ref.artifact = true;
            unit.ref.pagination = true;
        }
    }
    return pagePlans;
}
