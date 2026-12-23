import { live, localeTag, onLocaleChange, outputLanguage, t } from '../frontend/src/i18n/index.js';
import { fillModels, fillProviders } from './reader-chat.js';
import { mountWikiMap } from './wiki-map.js';
import { groupLibrarySeries, isStructuralHeading } from './wiki-sources.js';
import { entryForNote, plainWikiText } from './wiki-links.js';
import { pageName, percent, volumeMark } from './wiki-page.js';
import { normalizeBookCutoff, seriesProgress, filterLibraryMapForSpoilers } from './wiki-filter.js';
import { timeLeftText } from './wiki-work.js';

export function normalizeConceptKey(text) {
    return String(text || '')
        .normalize('NFKC')
        .toLocaleLowerCase('tr')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

export function atlasDocToWiki(doc, graph = null) {
    const notes = Array.isArray(doc?.notes) ? doc.notes : [];
    if (!doc?.id || !notes.length) return null;
    const sources = {};
    const sourceMeta = ref => {
        const cleanRef = String(ref || '').trim();
        if (!cleanRef) return null;
        if (sources[cleanRef]) return sources[cleanRef];
        const num = Number(cleanRef.slice(1));
        if (cleanRef.startsWith('P') && Number.isFinite(num) && num > 0) {
            sources[cleanRef] = {
                bookId: doc.id,
                pdf: true,
                page: num,
                totalPages: doc.total || null,
                ratio: doc.total ? num / doc.total : null,
                title: doc.title
            };
            return sources[cleanRef];
        }
        if (cleanRef.startsWith('C') && Number.isFinite(num) && num > 0) {
            sources[cleanRef] = {
                bookId: doc.id,
                pdf: false,
                chapter: num,
                section: Math.max(0, num - 1),
                totalPages: doc.totalPages || doc.total || null,
                ratio: doc.sourcePositions?.[cleanRef]?.ratio ?? (doc.total ? num / doc.total : null),
                title: doc.title
            };
            return sources[cleanRef];
        }
        return null;
    };

    const toArticles = list => {
        const merged = new Map();
        const ordered = [];
        for (const note of list) {
            const title = String(note?.title || '').trim();
            if (!title) continue;
            const ref = String(note.source || '').trim();
            const pos = sourceMeta(ref);
            const paragraph = {
                text: String(note.text || '').trim(),
                source: ref,
                quote: String(note.quote || '').trim(),
                ...(pos ? { pos } : {})
            };
            const key = normalizeConceptKey(title) || title;
            const existing = merged.get(key);
            if (existing) {
                existing.paragraphs.push(paragraph);
                if (!existing.firstPos && pos) existing.firstPos = pos;
                continue;
            }
            const article = {
                title,
                ...(pos ? { firstPos: pos } : {}),
                paragraphs: [paragraph]
            };
            merged.set(key, article);
            ordered.push(article);
        }
        return ordered;
    };

    const concepts = toArticles(notes.filter(n => !n.exercise));
    const groups = [];
    if (concepts.length) groups.push({ title: 'Kavramlar', articles: concepts });
    if (!groups.length) return null;

    const kind = doc.kind === 'nonfiction' ? 'nonfiction' : 'fiction';
    const reviewers = Array.isArray(doc.reviewedBy) ? doc.reviewedBy.filter(Boolean) : [];
    const lastReviewer = reviewers.length ? reviewers[reviewers.length - 1] : '';
    const colon = lastReviewer.indexOf(':');
    const provider = colon > 0 ? lastReviewer.slice(0, colon) : (graph?.provider || '');
    const model = colon > 0 ? lastReviewer.slice(colon + 1) : (graph?.model || '');
    const boundaryPage = Number.isFinite(doc.boundary) && doc.boundary > 0 ? doc.boundary : (doc.read || 1);

    return {
        id: 'atlas:' + doc.id,
        bookId: doc.id,
        fromAtlas: true,
        modular: true,
        kind,
        seriesName: '',
        books: [{ bookId: doc.id, title: doc.title, volume: null, pdf: !!doc.pdf, totalPages: doc.totalPages || doc.total || null }],
        sources,
        groups,
        sampled: false,
        pages: doc.read || 0,
        provider,
        model,
        ...(reviewers.length ? { reviewedBy: reviewers } : {}),
        created: graph?.created || Date.now(),
        boundary: { page: boundaryPage, modular: true, kind, bookCount: 1, fromAtlas: true },
        volumes: []
    };
}

export function buildLibraryMapEntries({ documents = [], groups = [], links = [], themes = [], series = [], editionPairs = [], wikiEntries = [], includeEntries = true }) {
    const docIndexByBookId = new Map(documents.map((doc, i) => [doc.id, i]));
    const baseGroups = groups.length
        ? groups.map(g => ({ title: g.title, books: [...g.books] }))
        : [{ title: t('wikiView.books'), books: documents.map((_, i) => i) }];

    // Compute chronological reading order per series.
    const orderByBookIdx = new Map();
    const detectedSeries = groupLibrarySeries(documents, series);
    for (const ser of detectedSeries) {
        (ser.books || []).forEach((member, idx) => {
            const docIdx = docIndexByBookId.get(member.bookId);
            if (docIdx != null && !orderByBookIdx.has(docIdx)) {
                orderByBookIdx.set(docIdx, { order: idx + 1, seriesName: ser.name });
            }
        });
    }

    const entries = documents.map((doc, id) => {
        const docWikis = wikiEntries.filter(w => (w.bookIds || [w.bookId]).includes(doc.id));
        const ord = orderByBookIdx.get(id);
        return {
            id,
            kind: 'book',
            editions: new Set(),
            bookIndex: id,
            ...(ord ? { order: ord.order, seriesName: ord.seriesName } : {}),
            title: doc.pdf && documents.some(other => other !== doc && other.title === doc.title) ? doc.title + ' (' + doc.total + ' s.)' : doc.title,
            category: Math.max(0, baseGroups.findIndex(g => g.books.includes(id))),
            links: new Map(),
            keywords: [...(doc.notes || []).map(n => n.title), ...docWikis.map(w => w.title)].join(' ')
        };
    });

    for (const pair of editionPairs) {
        if (!pair.sameWork) continue;
        const [a, b] = pair.books.map(id => docIndexByBookId.get(id));
        if (a == null || b == null || a === b) continue;
        entries[a].editions.add(b);
        entries[b].editions.add(a);
    }

    const hasConceptNotes = documents.some(doc => !doc.duplicateOf && (doc.notes || []).some(n => !n.exercise));
    const mapGroups = [...baseGroups];
    const wikiNodeIdByKey = new Map();
    const wikiNodeIdByEntryId = new Map();
    const noteNodeIdByKey = new Map();
    const wikiNodeKey = w => `${w.wikiId || ''}:${w.articleIndex ?? w.id ?? w.title}`;
    let conceptNoteCount = 0;

    if (includeEntries) {
        const conceptNodeIdByBookTitle = new Map();
        const visibleWikis = wikiEntries.filter(w => (w.bookIds || [w.bookId]).some(bid => docIndexByBookId.has(bid)));
        if (visibleWikis.length) {
            const wikiCategory = mapGroups.length;
            mapGroups.push({ title: t('atlas.wikiEntries'), books: [] });
            for (const w of visibleWikis) {
                const nodeId = entries.length;
                const ownerBookIds = new Set();
                const nodeObj = {
                    id: nodeId,
                    kind: 'wiki',
                    wikiEntry: w,
                    title: w.title,
                    tooltip: w.bookTitle ? `${w.title} (${w.bookTitle})` : w.title,
                    category: wikiCategory,
                    links: new Map(),
                    ownerBookIds,
                    relatedBookIds: new Set(),
                    keywords: [w.bookTitle, w.category, w.excerpt].filter(Boolean).join(' ')
                };
                entries.push(nodeObj);
                wikiNodeIdByKey.set(wikiNodeKey(w), nodeId);
                if (w.id) wikiNodeIdByEntryId.set(w.id, nodeId);
                const titleKey = normalizeConceptKey(w.title);
                for (const bid of (w.bookIds || [w.bookId])) {
                    const docIdx = docIndexByBookId.get(bid);
                    if (docIdx != null) {
                        ownerBookIds.add(docIdx);
                        nodeObj.relatedBookIds.add(docIdx);
                        nodeObj.links.set(docIdx, 'in');
                        entries[docIdx].links.set(nodeId, 'out');
                        if (titleKey) conceptNodeIdByBookTitle.set(`${docIdx}:${titleKey}`, nodeId);
                    }
                }
            }
        }

        for (const [docIdx, doc] of documents.entries()) {
            if (doc.duplicateOf) continue;
            for (const [noteIdx, note] of (doc.notes || []).entries()) {
                if (!note?.title || note.exercise) continue;
                const titleKey = normalizeConceptKey(note.title);
                const dedupKey = titleKey ? `${docIdx}:${titleKey}` : '';
                if (dedupKey && conceptNodeIdByBookTitle.has(dedupKey)) {
                    const existingId = conceptNodeIdByBookTitle.get(dedupKey);
                    noteNodeIdByKey.set(`${docIdx}:${noteIdx}`, existingId);
                    const existing = entries[existingId];
                    if (existing && note.text) {
                        existing.keywords = [existing.keywords, note.text, note.quote].filter(Boolean).join(' ');
                    }
                    continue;
                }
                const nodeId = entries.length;
                const nodeObj = {
                    id: nodeId,
                    kind: 'note',
                    bookIndex: docIdx,
                    noteIndex: noteIdx,
                    doc,
                    note,
                    title: note.title,
                    tooltip: `${note.title} (${doc.title})`,
                    category: entries[docIdx].category,
                    links: new Map(),
                    ownerBookIds: new Set([docIdx]),
                    relatedBookIds: new Set([docIdx]),
                    keywords: [doc.title, note.text, note.quote].filter(Boolean).join(' ')
                };
                entries.push(nodeObj);
                conceptNoteCount++;
                nodeObj.links.set(docIdx, 'in');
                entries[docIdx].links.set(nodeId, 'out');
                noteNodeIdByKey.set(`${docIdx}:${noteIdx}`, nodeId);
                if (dedupKey) conceptNodeIdByBookTitle.set(dedupKey, nodeId);
            }
        }

        // Auto-link concepts with identical normalized titles across distinct books.
        const conceptNodesByTitle = new Map();
        for (const entry of entries) {
            if (entry.kind !== 'note' && entry.kind !== 'wiki') continue;
            const k = normalizeConceptKey(entry.title);
            if (k.length < 3 || isStructuralHeading(entry.title)) continue;
            if (!conceptNodesByTitle.has(k)) conceptNodesByTitle.set(k, []);
            conceptNodesByTitle.get(k).push(entry);
        }
        for (const group of conceptNodesByTitle.values()) {
            if (group.length < 2) continue;
            for (let i = 0; i < group.length; i++) {
                for (let j = i + 1; j < group.length; j++) {
                    const a = group[i], b = group[j];
                    const overlap = [...a.ownerBookIds].some(id => b.ownerBookIds.has(id));
                    if (overlap) continue;
                    // A reviewed edition pair already has evidence-backed matches.
                    if ([...a.ownerBookIds].some(i => [...b.ownerBookIds].some(j => entries[i].editions.has(j)))) continue;
                    if (!a.links.has(b.id)) a.links.set(b.id, 'shared');
                    if (!b.links.has(a.id)) b.links.set(a.id, 'shared');
                    for (const bid of b.ownerBookIds) a.relatedBookIds.add(bid);
                    for (const bid of a.ownerBookIds) b.relatedBookIds.add(bid);
                    for (const ba of a.ownerBookIds) {
                        for (const bb of b.ownerBookIds) {
                            if (ba === bb || !entries[ba] || !entries[bb]) continue;
                            if (!entries[ba].links.has(bb)) entries[ba].links.set(bb, 'shared');
                            if (!entries[bb].links.has(ba)) entries[bb].links.set(ba, 'shared');
                        }
                    }
                }
            }
        }
    }

    const edgeMeta = new Map();
    const pairKeyFor = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
    const recordEdgeMeta = (a, b, meta) => {
        if (a == null || b == null || a === b) return;
        const key = pairKeyFor(a, b);
        const prev = edgeMeta.get(key);
        if (!prev || (!prev.relation && meta.relation)) {
            edgeMeta.set(key, {
                relation: String(meta.relation || prev?.relation || '').trim(),
                why: String(meta.why || prev?.why || '').trim(),
                scope: meta.scope || prev?.scope || 'cross',
                link: meta.link || prev?.link
            });
        }
    };

    if (includeEntries) {
        for (const [docIdx, doc] of documents.entries()) {
            if (doc.duplicateOf || !Array.isArray(doc.links)) continue;
            for (const localLink of doc.links) {
                const fromNode = noteNodeIdByKey.get(`${docIdx}:${localLink?.from}`);
                const toNode = noteNodeIdByKey.get(`${docIdx}:${localLink?.to}`);
                if (fromNode == null || toNode == null || fromNode === toNode) continue;
                if (!entries[fromNode].links.has(toNode)) entries[fromNode].links.set(toNode, 'local');
                if (!entries[toNode].links.has(fromNode)) entries[toNode].links.set(fromNode, 'local');
                recordEdgeMeta(fromNode, toNode, {
                    relation: localLink.relation,
                    why: localLink.why,
                    scope: 'local',
                    link: { ...localLink, from: { book: docIdx, note: localLink.from }, to: { book: docIdx, note: localLink.to } }
                });
            }
        }
    }

    const resolveLinkNodeId = side => {
        if (!side) return null;
        if (includeEntries) {
            if (side.wikiEntryId && wikiNodeIdByEntryId.has(side.wikiEntryId)) return wikiNodeIdByEntryId.get(side.wikiEntryId);
            if (side.wikiId != null && side.articleIndex != null) {
                const k = `${side.wikiId}:${side.articleIndex}`;
                if (wikiNodeIdByKey.has(k)) return wikiNodeIdByKey.get(k);
            }
            if (side.note != null) {
                const nk = `${side.book}:${side.note}`;
                if (noteNodeIdByKey.has(nk)) return noteNodeIdByKey.get(nk);
            }
        }
        return entries[side.book] ? side.book : null;
    };

    for (const link of links) {
        const { from, to } = link;
        const fromNode = resolveLinkNodeId(from);
        const toNode = resolveLinkNodeId(to);
        if (fromNode != null && toNode != null && fromNode !== toNode) {
            const acrossEditions = entries[from.book]?.editions.has(to.book) &&
                entries[fromNode].kind !== 'book' && entries[toNode].kind !== 'book';
            entries[fromNode].links.set(toNode, acrossEditions ? 'edition' : 'out');
            entries[toNode].links.set(fromNode, acrossEditions ? 'edition' : 'in');
            recordEdgeMeta(fromNode, toNode, {
                relation: link.relation,
                why: link.why,
                link,
                scope: acrossEditions ? 'edition' : 'cross'
            });
            if (entries[to.book] && fromNode !== to.book) {
                recordEdgeMeta(fromNode, to.book, {
                    relation: link.relation,
                    why: link.why,
                    link,
                    scope: acrossEditions ? 'edition' : 'cross'
                });
            }
            if (entries[from.book] && toNode !== from.book) {
                recordEdgeMeta(toNode, from.book, {
                    relation: link.relation,
                    why: link.why,
                    link,
                    scope: acrossEditions ? 'edition' : 'cross'
                });
            }
            if (entries[fromNode].relatedBookIds) {
                if (entries[to.book]) entries[fromNode].relatedBookIds.add(to.book);
                for (const bid of (entries[toNode].ownerBookIds || [])) entries[fromNode].relatedBookIds.add(bid);
            }
            if (entries[toNode].relatedBookIds) {
                if (entries[from.book]) entries[toNode].relatedBookIds.add(from.book);
                for (const bid of (entries[fromNode].ownerBookIds || [])) entries[toNode].relatedBookIds.add(bid);
            }
        }
        if (entries[from.book] && entries[to.book] && from.book !== to.book) {
            if (!entries[from.book].links.has(to.book)) entries[from.book].links.set(to.book, 'out');
            if (!entries[to.book].links.has(from.book)) entries[to.book].links.set(from.book, 'in');
            recordEdgeMeta(from.book, to.book, {
                relation: link.relation,
                why: link.why,
                link,
                scope: 'cross'
            });
        }
    }

    if (includeEntries && Array.isArray(themes) && themes.length) {
        const themeCategory = mapGroups.length;
        const themeNodes = [];
        for (const theme of themes) {
            if (!theme?.title) continue;
            const nodeId = entries.length;
            const relatedBookIds = new Set((theme.books || []).filter(idx => entries[idx]));
            const nodeObj = {
                id: nodeId,
                kind: 'theme',
                theme,
                title: theme.title,
                tooltip: `${theme.title} (${t('wikiMap.theme')})`,
                category: themeCategory,
                links: new Map(),
                ownerBookIds: new Set(),
                relatedBookIds,
                keywords: [theme.title, theme.summary].filter(Boolean).join(' ')
            };
            let connected = 0;
            for (const ref of (theme.refs || [])) {
                const targetId = resolveLinkNodeId(ref);
                if (targetId != null && targetId !== nodeId && entries[targetId]) {
                    nodeObj.links.set(targetId, 'out');
                    entries[targetId].links.set(nodeId, 'in');
                    connected++;
                }
                if (Number.isInteger(ref?.book) && entries[ref.book]) {
                    relatedBookIds.add(ref.book);
                }
            }
            for (const bIdx of relatedBookIds) {
                if (!entries[bIdx] || nodeObj.links.has(bIdx)) continue;
                nodeObj.links.set(bIdx, 'out');
                entries[bIdx].links.set(nodeId, 'in');
                connected++;
            }
            if (connected > 0) {
                entries.push(nodeObj);
                themeNodes.push(nodeObj);
            }
        }
        if (themeNodes.length) {
            mapGroups.push({ title: t('wiki.overarchingThemes'), books: [] });
        }
    }

    return {
        entries,
        mapGroups,
        edgeMeta,
        docIndexByBookId,
        noteNodeIdByKey,
        wikiNodeIdByKey,
        wikiNodeIdByEntryId,
        wikiNodeKey,
        hasConceptNotes,
        conceptNoteCount,
        resolveLinkNodeId
    };
}

// Partition a library graph into disconnected Contextual Maps (connected components of books)
// so unrelated domains (e.g. Harry Potter novels vs. History textbooks) never crowd one canvas.
export function computeContextMaps({
    documents = [],
    groups = [],
    links = [],
    themes = [],
    series = [],
    editionPairs = [],
    maps = []
} = {}) {
    const n = documents.length;
    if (!n) return [];

    const adj = Array.from({ length: n }, () => new Set());
    const connect = (a, b) => {
        if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) return;
        if (a < 0 || a >= n || b < 0 || b >= n) return;
        adj[a].add(b);
        adj[b].add(a);
    };

    const docIdxById = new Map(documents.map((d, i) => [d.id, i]));

    // If the model explicitly authored 2+ contextual domain/synthesis maps, honor them
    // directly (supporting overlapping synthesis maps while keeping distinct domains clean
    // even when selective cross-domain concept links exist).
    const authored = Array.isArray(maps)
        ? maps.map(m => {
            const title = String(m?.title || '').trim();
            const indices = [...new Set((m?.books || []).filter(i => Number.isInteger(i) && i >= 0 && i < n))].sort((a, b) => a - b);
            return title && indices.length ? { title, bookIndices: indices } : null;
        }).filter(Boolean)
        : [];
    const detectedSeries = groupLibrarySeries(documents, series);
    // The volumes of a series stand on one map, however the model divided them.
    for (const { name, books } of authored.length ? detectedSeries : []) {
        const volumes = books.map(({ bookId }) => docIdxById.get(bookId)).sort((a, b) => a - b);
        if (authored.some(map => volumes.every(i => map.bookIndices.includes(i)))) continue;
        const parts = authored.filter(map => map.bookIndices.every(i => volumes.includes(i)));
        const at = parts.length ? authored.indexOf(parts[0]) : authored.length;
        authored[at] = { title: parts.length === 1 ? parts[0].title : name, bookIndices: volumes };
        for (const part of parts.slice(1)) authored.splice(authored.indexOf(part), 1);
    }
    if (authored.length >= 2) {
        const covered = new Set(authored.flatMap(m => m.bookIndices));
        const out = authored.map((m, idx) => ({
            id: 'map-' + idx,
            title: m.title,
            bookIndices: m.bookIndices,
            isolated: false,
            authored: true
        }));
        const unmapped = [];
        for (let i = 0; i < n; i++) {
            if (!covered.has(i)) unmapped.push(i);
        }
        if (unmapped.length) {
            out.push({
                id: 'isolated',
                title: unmapped.length === 1
                    ? String(documents[unmapped[0]]?.title || t('atlas.looseBook')).slice(0, 32)
                    : t('atlas.looseBooks'),
                bookIndices: unmapped,
                isolated: true
            });
        }
        return out;
    }

    // 1. Explicit cross-book links
    for (const link of (links || [])) {
        connect(link?.from?.book, link?.to?.book);
    }

    // 2. Shared themes spanning multiple books
    for (const theme of (themes || [])) {
        const bList = new Set(theme?.books || []);
        for (const ref of (theme?.refs || [])) {
            if (Number.isInteger(ref?.book)) bList.add(ref.book);
        }
        const arr = [...bList];
        for (let i = 1; i < arr.length; i++) connect(arr[0], arr[i]);
    }

    // 3. Same-work edition pairs
    for (const pair of (editionPairs || [])) {
        if (!pair?.sameWork || !Array.isArray(pair.books)) continue;
        const indices = pair.books.map(id => docIdxById.get(id)).filter(i => i != null);
        for (let i = 1; i < indices.length; i++) connect(indices[0], indices[i]);
    }

    // 4. Shared book series stay together even if spoiler filtering hides later links
    const seriesByBookIdx = new Map();
    for (const s of detectedSeries) {
        const idxs = (s.books || []).map(m => docIdxById.get(m.bookId)).filter(i => i != null);
        for (const idx of idxs) seriesByBookIdx.set(idx, s.name);
        for (let i = 1; i < idxs.length; i++) connect(idxs[0], idxs[i]);
    }

    // 5. Identical non-generic concept titles across distinct books
    const booksByConcept = new Map();
    for (let i = 0; i < n; i++) {
        const doc = documents[i];
        if (!doc || doc.duplicateOf) continue;
        for (const note of (doc.notes || [])) {
            if (!note?.title || note.exercise) continue;
            const k = normalizeConceptKey(note.title);
            if (k.length < 3 || isStructuralHeading(note.title)) continue;
            if (!booksByConcept.has(k)) booksByConcept.set(k, new Set());
            booksByConcept.get(k).add(i);
        }
    }
    for (const set of booksByConcept.values()) {
        if (set.size < 2) continue;
        const arr = [...set];
        for (let i = 1; i < arr.length; i++) connect(arr[0], arr[i]);
    }

    // Connected components (BFS)
    const visited = new Uint8Array(n);
    const components = [];
    const isolated = [];
    for (let start = 0; start < n; start++) {
        if (visited[start]) continue;
        visited[start] = 1;
        const queue = [start];
        for (let q = 0; q < queue.length; q++) {
            for (const nb of adj[queue[q]]) {
                if (!visited[nb]) {
                    visited[nb] = 1;
                    queue.push(nb);
                }
            }
        }
        queue.sort((a, b) => a - b);
        if (queue.length >= 2) components.push(queue);
        else isolated.push(queue[0]);
    }

    const nameComponent = bookIndices => {
        const set = new Set(bookIndices);
        if (Array.isArray(maps)) {
            let best = null;
            for (const m of maps) {
                if (!m?.title || !Array.isArray(m.books)) continue;
                const overlap = m.books.filter(i => set.has(i)).length;
                if (overlap >= Math.ceil(bookIndices.length * 0.6) && (!best || overlap > best.overlap)) {
                    best = { title: String(m.title).trim(), overlap };
                }
            }
            if (best?.title) return best.title;
        }
        const seriesCounts = new Map();
        for (const i of bookIndices) {
            const sName = seriesByBookIdx.get(i);
            if (sName) seriesCounts.set(sName, (seriesCounts.get(sName) || 0) + 1);
        }
        let topSeries = null;
        for (const [name, count] of seriesCounts) {
            if (!topSeries || count > topSeries.count) topSeries = { name, count };
        }
        if (topSeries && topSeries.count >= Math.ceil(bookIndices.length * 0.6)) {
            return topSeries.name;
        }
        const groupCounts = new Map();
        for (const g of (groups || [])) {
            const overlap = (g.books || []).filter(i => set.has(i)).length;
            if (overlap > 0 && g.title) groupCounts.set(g.title, overlap);
        }
        let topGroup = null;
        for (const [title, count] of groupCounts) {
            if (!topGroup || count > topGroup.count) topGroup = { title, count };
        }
        if (topGroup && topGroup.count >= Math.ceil(bookIndices.length * 0.6)) {
            return topGroup.title;
        }
        const first = String(documents[bookIndices[0]]?.title || t('atlas.map')).trim();
        return first.length > 34 ? first.slice(0, 33) + '…' : first;
    };

    components.sort((a, b) => b.length - a.length || a[0] - b[0]);
    const result = components.map((bookIndices, idx) => ({
        id: 'map-' + idx,
        title: nameComponent(bookIndices),
        bookIndices,
        isolated: false
    }));

    if (isolated.length) {
        result.push({
            id: 'isolated',
            title: isolated.length === 1
                ? (String(documents[isolated[0]]?.title || t('atlas.looseBook')).slice(0, 32))
                : t('atlas.looseBooks'),
            bookIndices: isolated,
            isolated: true
        });
    }

    return result;
}

export function sliceGraphToContextMap(graph, contextMap) {
    if (!graph || !contextMap || !Array.isArray(contextMap.bookIndices)) return graph;
    const oldDocs = graph.documents || [];
    if (contextMap.bookIndices.length === oldDocs.length) return graph;

    const indexMap = new Map();
    const documents = [];
    const allowedBookIds = new Set();
    for (const oldIdx of contextMap.bookIndices) {
        const doc = oldDocs[oldIdx];
        if (!doc) continue;
        indexMap.set(oldIdx, documents.length);
        documents.push(doc);
        allowedBookIds.add(doc.id);
    }

    const groups = (graph.groups || []).map(g => ({
        title: g.title,
        books: (g.books || []).map(i => indexMap.get(i)).filter(i => i != null)
    })).filter(g => g.books.length > 0);

    const remapSide = side => {
        if (!side || !indexMap.has(side.book)) return null;
        return { ...side, book: indexMap.get(side.book) };
    };

    const links = (graph.links || []).flatMap(l => {
        const from = remapSide(l.from);
        const to = remapSide(l.to);
        return from && to ? [{ ...l, from, to }] : [];
    });

    const themes = (graph.themes || []).flatMap(t => {
        const books = (t.books || []).map(i => indexMap.get(i)).filter(i => i != null);
        const refs = (t.refs || []).map(remapSide).filter(Boolean);
        return (books.length || refs.length) ? [{ ...t, books, refs }] : [];
    });

    const editionPairs = (graph.editionPairs || []).filter(p =>
        Array.isArray(p.books) && p.books.every(id => allowedBookIds.has(id))
    );

    return {
        ...graph,
        documents,
        groups: groups.length ? groups : [{ title: contextMap.title || 'Kitaplar', books: documents.map((_, i) => i) }],
        links,
        themes,
        editionPairs
    };
}

// Compute links connecting books inside `activeMap` to books living in OTHER context maps
// so clicking a concept in one clean domain map can jump straight into the linked domain map.
export function computeCrossMapLinks(fullGraph, contextMaps = [], activeMapId = null) {
    if (!fullGraph || !activeMapId || activeMapId === 'all' || !Array.isArray(contextMaps) || contextMaps.length < 2) {
        return [];
    }
    const activeMap = contextMaps.find(m => m.id === activeMapId);
    if (!activeMap) return [];
    const activeSet = new Set(activeMap.bookIndices);
    const docs = fullGraph.documents || [];
    const otherMapsFor = bookIdx => contextMaps.filter(m => m.id !== activeMapId && m.bookIndices.includes(bookIdx));

    const jumps = [];
    for (const link of (fullGraph.links || [])) {
        const fromIn = activeSet.has(link?.from?.book);
        const toIn = activeSet.has(link?.to?.book);
        if (fromIn === toIn) continue;
        const inSide = fromIn ? link.from : link.to;
        const outSide = fromIn ? link.to : link.from;
        const inDoc = docs[inSide.book];
        const outDoc = docs[outSide.book];
        if (!inDoc || !outDoc) continue;
        const targetMaps = otherMapsFor(outSide.book);
        const targetMap = targetMaps.find(m => !m.isolated) || targetMaps[0];
        if (!targetMap) continue;
        jumps.push({
            inBookId: inDoc.id,
            inNote: inSide.note ?? null,
            inWikiEntryId: inSide.wikiEntryId ?? null,
            inWikiId: inSide.wikiId ?? null,
            inArticleIndex: inSide.articleIndex ?? null,
            outBookId: outDoc.id,
            outNote: outSide.note ?? null,
            outWikiEntryId: outSide.wikiEntryId ?? null,
            outWikiId: outSide.wikiId ?? null,
            outArticleIndex: outSide.articleIndex ?? null,
            outWikiTitle: outSide.wikiTitle ?? null,
            outDocTitle: outDoc.title,
            outNoteObj: outSide.note != null ? outDoc.notes?.[outSide.note] || null : null,
            relation: link.relation || '',
            why: link.why || '',
            targetMap
        });
    }
    return jumps;
}

const ARC_STOPWORDS = new Set([
    'için', 'gibi', 'olarak', 'daha', 'kadar', 'sonra', 'önce', 'bunun', 'onun', 'olan', 'olur',
    'oldu', 'olduğu', 'olması', 'edilen', 'etme', 'eden', 'edilmesi', 'edilme', 'veri', 'yeni',
    'eski', 'tüm', 'büyük', 'küçük', 'ilk', 'son', 'diğer', 'aynı', 'karşı', 'karşılık', 'üzerine',
    'üzerinden', 'hakkında', 'arasında', 'sırrı', 'sırrın', 'gerçek', 'kitap', 'kitapta', 'kitabın',
    'bölüm', 'olay', 'hikâye', 'hikaye', 'notu', 'planı', 'planının', 'rolü', 'bağı', 'örnek',
    'örneği', 'şekilde', 'burada', 'içinde', 'içindeki', 'kendi', 'bütün', 'farklı', 'birinci',
    'ikinci', 'üçüncü', 'dördüncü', 'beşinci', 'altıncı', 'yedinci', 'anlamı', 'süreci', 'faili',
    'metni', 'sahte', 'gizemli', 'parça', 'parçalı', 'yedi', 'yönlü', 'görev', 'dünya', 'birlik',
    'with', 'from', 'that', 'this', 'into', 'over', 'about', 'after', 'before', 'their', 'which',
    'where', 'when', 'being', 'becomes', 'shows', 'example', 'first', 'second', 'third', 'later',
    'book', 'chapter', 'story', 'secret', 'truth', 'true', 'real', 'part', 'plan', 'role'
]);

// Exclude generic Turkish verbal nouns (-ması/-mesi/-lma/-lme) and English gerunds (-ing)
// when clustering by domain entities/concepts so actions never merge unrelated storylines.
const GENERIC_ACTION_SUFFIX = /(?:ması|mesi|masının|mesinin|lması|lmesi|lma|lme|ılış|iliş|uluş|ülüş)$/u;

export function shortBookColumnTitle(title, seriesPrefix = '') {
    let text = String(title || '').trim();
    if (seriesPrefix && seriesPrefix.length >= 3) {
        const escaped = seriesPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Strip repeated series prefix like "Harry Potter 1 - Harry Potter and the ..."
        text = text.replace(new RegExp(`^${escaped}\\s*(?:\\d+|\\b(?:book|vol\\.?|cilt|kitap)\\s*\\d+)?\\s*[-–—:·]*\\s*`, 'iu'), '');
        text = text.replace(new RegExp(`^${escaped}\\s*[-–—:·]*\\s*`, 'iu'), '');
        text = text.replace(/^(?:and\s+the|and|the|ve|ile)\s+/iu, '');
    }
    text = text.replace(/^[-–—:·\s]+/, '').trim() || String(title || '').trim();
    return text.length > 26 ? text.slice(0, 25).trimEnd() + '…' : text;
}

function commonSeriesPrefix(titles) {
    if (!Array.isArray(titles) || titles.length < 2) return '';
    const words = titles.map(t => String(t || '').trim().split(/\s+/u));
    const shared = [];
    for (let i = 0; i < 4; i++) {
        const w = words[0][i];
        if (!w || /^\d+$/.test(w)) break;
        const low = w.toLocaleLowerCase('tr');
        const matches = words.filter(arr => arr[i]?.toLocaleLowerCase('tr') === low).length;
        if (matches >= Math.ceil(titles.length * 0.65)) shared.push(w);
        else break;
    }
    return shared.join(' ');
}

function arcTitleCase(word) {
    if (!word) return '';
    return word.slice(0, 1).toLocaleUpperCase('tr') + word.slice(1);
}

// Build horizontal Story-Arc / Concept Swimlanes across ordered book columns.
// Uses authored LLM `themes` when present, and falls back to general IDF-weighted
// storyline clustering over cross-book `links` for legacy maps without themes.
export function buildStoryArcLanes({ entries = [], links = [], themes = [], resolveLinkNodeId = null } = {}) {
    // The volumes of a series stand side by side, the series of one subject after each other, a book of no series after them.
    const unsorted = entries.filter(e => e && e.kind === 'book'), series = new Map();
    for (const { id, category, seriesName, order } of unsorted) {
        if (!seriesName || !Number.isFinite(order)) continue;
        const known = series.get(seriesName) || { category, id };
        series.set(seriesName, { category: Math.min(known.category, category), id: Math.min(known.id, id) });
    }
    const placeOf = book => {
        const own = Number.isFinite(book.order) && series.get(book.seriesName);
        return own ? [own.category, 0, own.id, book.order, book.id]
            : [book.category, 1, Number.isFinite(book.order) ? book.order : Infinity, 0, book.id];
    };
    const places = new Map(unsorted.map(book => [book, placeOf(book)]));
    const books = unsorted.sort((a, b) => {
        const x = places.get(a), y = places.get(b), i = x.findIndex((value, k) => value !== y[k]);
        return i < 0 ? 0 : x[i] - y[i];
    });
    if (books.length < 2) return { columns: books, lanes: [], authored: false };

    // A series shares its first words; in a library of several, each category has its own.
    const prefixes = new Map(books.map(({ category }) => [category, commonSeriesPrefix(books.filter(b => b.category === category).map(b => b.title))]));
    const columns = books.map((book, col) => ({
        col,
        book,
        // Among numbered volumes a book of no series has no number.
        order: Number.isFinite(book.order) ? book.order : series.size ? null : col + 1,
        shortTitle: shortBookColumnTitle(book.title, prefixes.get(book.category)),
        fullTitle: book.title
    }));
    const colByBookIdx = new Map();
    for (const c of columns) {
        colByBookIdx.set(c.book.bookIndex ?? c.book.id, c.col);
        colByBookIdx.set(c.book.id, c.col);
    }

    const resolveEntry = side => {
        if (!side) return null;
        if (typeof resolveLinkNodeId === 'function') {
            const nid = resolveLinkNodeId(side);
            if (nid != null && entries[nid]) return entries[nid];
        }
        return entries[side.book] || null;
    };

    const colOfEntry = (entry, fallbackBook) => {
        if (Number.isInteger(fallbackBook) && colByBookIdx.has(fallbackBook)) return colByBookIdx.get(fallbackBook);
        if (entry?.bookIndex != null && colByBookIdx.has(entry.bookIndex)) return colByBookIdx.get(entry.bookIndex);
        for (const bid of (entry?.ownerBookIds || [])) {
            if (colByBookIdx.has(bid)) return colByBookIdx.get(bid);
        }
        return colByBookIdx.get(entry?.id) ?? -1;
    };

    // Index explicit links by node-id pair so stops can carry causal relation/why metadata.
    const linkByPair = new Map();
    const resolvedLinks = [];
    for (const link of (links || [])) {
        const fromEntry = resolveEntry(link.from);
        const toEntry = resolveEntry(link.to);
        if (!fromEntry || !toEntry || fromEntry.id === toEntry.id) continue;
        const fromCol = colOfEntry(fromEntry, link.from?.book);
        const toCol = colOfEntry(toEntry, link.to?.book);
        if (fromCol < 0 || toCol < 0 || fromCol === toCol) continue;
        const pairKey = fromEntry.id < toEntry.id ? `${fromEntry.id}:${toEntry.id}` : `${toEntry.id}:${fromEntry.id}`;
        linkByPair.set(pairKey, link);
        resolvedLinks.push({ link, fromEntry, toEntry, fromCol, toCol });
    }

    const finalizeStops = rawStops => {
        const seen = new Set();
        const deduped = [];
        for (const s of rawStops) {
            if (!s?.entry || s.col < 0 || seen.has(s.entry.id)) continue;
            seen.add(s.entry.id);
            deduped.push({ entry: s.entry, col: s.col, bookEntry: columns[s.col]?.book || null });
        }
        deduped.sort((a, b) => a.col - b.col || a.entry.id - b.entry.id);
        for (let i = 1; i < deduped.length; i++) {
            const a = deduped[i - 1].entry.id;
            const b = deduped[i].entry.id;
            const lk = linkByPair.get(a < b ? `${a}:${b}` : `${b}:${a}`);
            if (lk) {
                deduped[i].relation = lk.relation || '';
                deduped[i].why = lk.why || '';
            }
        }
        return deduped;
    };

    // Path A: Authored multi-book Story Arcs / Themes from Stage 2 synthesis.
    const authoredLanes = [];
    const coveredLinkIndices = new Set();
    for (const theme of (themes || [])) {
        if (!theme?.title) continue;
        const themeEntry = entries.find(e => e.kind === 'theme' && e.theme === theme) || null;
        const stops = finalizeStops((theme.refs || []).map(ref => {
            const entry = resolveEntry(ref);
            return entry ? { entry, col: colOfEntry(entry, ref.book) } : null;
        }).filter(Boolean));
        const distinctCols = new Set(stops.map(s => s.col)).size;
        if (distinctCols < 2) continue;
        const stopIds = new Set(stops.map(s => s.entry.id));
        resolvedLinks.forEach((rl, idx) => {
            if (stopIds.has(rl.fromEntry.id) && stopIds.has(rl.toEntry.id)) coveredLinkIndices.add(idx);
        });
        authoredLanes.push({
            id: 'theme-' + authoredLanes.length,
            title: theme.title,
            summary: theme.summary || '',
            entry: themeEntry,
            authored: true,
            stops,
            bookCount: distinctCols
        });
    }

    // Path B: Automatic IDF-weighted storyline clustering for legacy maps (or uncovered links).
    const uncovered = authoredLanes.length
        ? resolvedLinks.filter((_, idx) => !coveredLinkIndices.has(idx))
        : resolvedLinks;

    const autoLanes = [];
    if (uncovered.length) {
        // Ignore words that appear inside the book titles themselves (generic to the whole series).
        const titleNoise = new Set();
        for (const c of columns) {
            for (const w of String(c.fullTitle || '').toLocaleLowerCase('tr').match(/[\p{L}]{4,}/gu) || []) {
                titleNoise.add(w.slice(0, 6));
            }
        }

        // 1. Seed threads from individual links, merging threads sharing exact concept nodes first.
        let threads = uncovered.map(rl => ({
            stopMap: new Map([
                [rl.fromEntry.id, { entry: rl.fromEntry, col: rl.fromCol }],
                [rl.toEntry.id, { entry: rl.toEntry, col: rl.toCol }]
            ]),
            links: [rl.link],
            matchedStems: new Set()
        }));

        let mergedExact = true;
        while (mergedExact) {
            mergedExact = false;
            outer: for (let i = 0; i < threads.length; i++) {
                for (let j = i + 1; j < threads.length; j++) {
                    for (const id of threads[j].stopMap.keys()) {
                        if (threads[i].stopMap.has(id)) {
                            for (const [k, v] of threads[j].stopMap) threads[i].stopMap.set(k, v);
                            threads[i].links.push(...threads[j].links);
                            threads.splice(j, 1);
                            mergedExact = true;
                            break outer;
                        }
                    }
                }
            }
        }

        // 2. Compute IDF-filtered distinctive entity/concept stems across threads,
        //    strongly prioritizing nouns that appear in concept titles over prose glue words.
        const stemSurface = new Map(); // stem -> { word, fromTitle }
        const threadStems = threads.map(th => {
            const titleText = [...th.stopMap.values()].map(s => s.entry.title || '').join(' ');
            const whyText = th.links.map(l => l.why || '').join(' ');
            const titleStems = new Set();
            const allStems = new Set();
            const collect = (text, fromTitle) => {
                for (const raw of text.match(/[\p{L}]{4,}/gu) || []) {
                    const low = raw.toLocaleLowerCase('tr');
                    if (ARC_STOPWORDS.has(low) || GENERIC_ACTION_SUFFIX.test(low)) continue;
                    const stem = low.slice(0, 6);
                    if (titleNoise.has(stem)) continue;
                    allStems.add(stem);
                    if (fromTitle) titleStems.add(stem);
                    const prev = stemSurface.get(stem);
                    if (!prev || (fromTitle && !prev.fromTitle) || (fromTitle === prev.fromTitle && raw.length < prev.word.length)) {
                        stemSurface.set(stem, { word: raw, fromTitle });
                    }
                }
            };
            collect(titleText, true);
            collect(whyText, false);
            return { titleStems, allStems };
        });

        const df = new Map();
        for (const item of threadStems) {
            for (const stem of item.allStems) df.set(stem, (df.get(stem) || 0) + 1);
        }
        const maxDf = Math.max(3, Math.floor(threads.length * 0.36));

        // Greedily merge pairs sharing a distinctive title noun (first) or rare shared concept stem.
        const merged = threads.map((th, i) => ({
            ...th,
            titleStems: threadStems[i].titleStems,
            allStems: threadStems[i].allStems
        }));
        let changed = true;
        while (changed && merged.length > 1) {
            changed = false;
            let best = null;
            for (let i = 0; i < merged.length; i++) {
                for (let j = i + 1; j < merged.length; j++) {
                    const unionCount = new Set([...merged[i].stopMap.keys(), ...merged[j].stopMap.keys()]).size;
                    if (unionCount > 6) continue;
                    let sharedBest = null;
                    for (const stem of merged[i].allStems) {
                        if (!merged[j].allStems.has(stem)) continue;
                        const freq = df.get(stem) || 99;
                        if (freq < 2 || freq > maxDf) continue;
                        const inBothTitles = merged[i].titleStems.has(stem) && merged[j].titleStems.has(stem);
                        const inAnyTitle = merged[i].titleStems.has(stem) || merged[j].titleStems.has(stem);
                        if (!inAnyTitle) continue;
                        // Lower score wins: both-titles match beats single-title match, rarer beats common.
                        const score = (inBothTitles ? 0 : 10) + freq;
                        if (!sharedBest || score < sharedBest.score) sharedBest = { stem, score };
                    }
                    if (sharedBest && (!best || sharedBest.score < best.score)) {
                        best = { i, j, stem: sharedBest.stem, score: sharedBest.score };
                    }
                }
            }
            if (best) {
                const a = merged[best.i], b = merged[best.j];
                for (const [k, v] of b.stopMap) a.stopMap.set(k, v);
                a.links.push(...b.links);
                for (const s of b.titleStems) a.titleStems.add(s);
                for (const s of b.allStems) a.allStems.add(s);
                a.matchedStems.add(best.stem);
                for (const s of b.matchedStems) a.matchedStems.add(s);
                merged.splice(best.j, 1);
                changed = true;
            }
        }

        for (const th of merged) {
            const stops = finalizeStops([...th.stopMap.values()]);
            const distinctCols = new Set(stops.map(s => s.col)).size;
            if (distinctCols < 2) continue;
            let laneTitle = '';
            if (th.matchedStems.size) {
                const topWords = [...th.matchedStems]
                    .sort((a, b) => (df.get(a) || 9) - (df.get(b) || 9))
                    .slice(0, 2)
                    .map(stem => arcTitleCase(stemSurface.get(stem)?.word || stem));
                laneTitle = topWords.join(' · ');
            } else {
                const base = stops[0]?.entry?.title || th.links[0]?.relation || t('atlas.linkLane');
                laneTitle = base.length > 34 ? base.slice(0, 33).trimEnd() + '…' : base;
            }
            const summary = th.links[0]?.why || '';
            autoLanes.push({
                id: 'auto-' + autoLanes.length,
                title: laneTitle,
                summary,
                entry: null,
                authored: false,
                stops,
                bookCount: distinctCols
            });
        }
    }

    const lanes = [...authoredLanes, ...autoLanes]
        .sort((a, b) => Number(b.authored) - Number(a.authored) || b.bookCount - a.bookCount || b.stops.length - a.stops.length || a.stops[0].col - b.stops[0].col)
        .map((lane, idx) => ({ ...lane, colorIndex: idx }));

    return { columns, lanes, authored: authoredLanes.length > 0 };
}

export function createLibraryMap({ markRead, send, connect, download, el, node, citation, dateLabel, onGraphChange, onOpenWiki, haltPages }) {
    const root = el('atlas'), list = el('atlas-books'), settings = el('atlas-settings');
    const updateToggle = el('atlas-update-toggle'), updatePanel = el('atlas-update-panel');
    const secondary = el('atlas-secondary'), empty = el('atlas-empty');
    const status = el('atlas-status'), start = el('atlas-start'), model = el('atlas-model');
    const provider = el('atlas-provider'), atlasLanguage = el('atlas-language');
    // A saved map is updated in its own language; a new one takes the interface language.
    let mapLanguage = '';
    const pickLanguage = () => { if (atlasLanguage) atlasLanguage.value = mapLanguage || outputLanguage(); };
    pickLanguage();
    onLocaleChange(() => { pickLanguage(); retranslate(); });
    const atlasContextMode = el('atlas-context-mode');
    const classify = el('atlas-classify'), kindInfo = el('atlas-kind-info');
    const classifyWeb = el('atlas-web');
    const visualPanel = el('visual-panel'), visualGenerate = el('visual-generate');
    const visualClear = el('visual-clear'), visualStatus = el('visual-status');
    const visualWrap = el('visual-wrap'), visualCaption = el('visual-caption');
    const visualFrame = el('visual-frame');
    const hybrid = el('atlas-hybrid'), searchForm = el('atlas-search-form'), hits = el('atlas-hits');
    const searchStatus = el('atlas-search-status');
    const rebuild = el('atlas-rebuild'), vaultBox = el('atlas-vault'), vaultInfo = el('atlas-vault-info'), vaultExport = el('atlas-vault-export');
    const info = el('atlas-info'), running = el('atlas-running'), progress = el('atlas-progress');
    const remove = el('atlas-delete'), result = el('result');
    const atlasSaved = el('atlas-saved'), atlasVersions = el('atlas-versions');
    const snapshotBar = el('atlas-snapshot-bar'), snapshotInfo = el('atlas-snapshot-info'), snapshotBack = el('atlas-snapshot-back');
    const topicIndexBox = el('topic-index'), topicIndexList = el('topic-index-list');
    const article = el('article'), index = el('index');
    const audit = el('audit'), ledger = el('audit-list');
    const entriesLabel = el('atlas-entries-label'), entriesToggle = el('atlas-entries');
    const spoilerLabel = el('atlas-spoiler-label'), spoilerToggle = el('atlas-spoiler');
    const spoilerBar = el('atlas-spoiler-bar');
    let session, timer, map, items, currentState, writing = null, shown, shownEntries = [];
    let accounts = [], selection, pending = false, switchingModel = false, loaded = false;
    let sources = [], missingKinds = 0;
    let mapVersions = [], bookKinds = [], picked = null, kindNote = '', vault = null;
    const say = text => live(status, 'textContent', text);
    let liveGraph = null, liveWikiEntries = [];
    let viewingVersionId = null;
    let versionBusy = false;
    // Where a series' limit was pulled to: its key -> { index, place, read }, the volume, the place in it (a page of a PDF,
    // else percent) and whether that volume had been called read. Holds for as long as the map is open.
    const pulledLimits = new Map();
    let activeContextMapId = null; // null = auto (largest connected map), 'all' = full library, or map.id
    let pendingJumpTarget = null;
    let visualPending = false;
    let visualAbort = null;
    let activeVisualContext = null;
    const contextMapsBar = el('context-maps');
    const visible = () => !root.hidden;
    const url = id => '/wiki?library' + (id == null ? '' : '&book=' + encodeURIComponent(id));
    const viewbar = result.querySelector('.wiki-viewbar');
    const caption = el('tally').nextElementSibling;
    const source = id => (id.startsWith('P') ? pageName(id.slice(1)) : t('wikiView.chapter', { n: id.slice(1) }));
    const bookCount = count => t('atlas.bookCount', { count }), linkCount = count => t('atlas.linkCount', { count });
    const uncertain = doc => (doc.uncertain || []).reduce((n, p) => n + p.words, 0);
    const coverage = doc => {
        if (doc.reusedWiki) {
            const count = shownEntries.filter(w => (w.bookIds || [w.bookId]).includes(doc.id)).length;
            return t('atlas.usedWiki') + (count ? ' · ' + t('atlas.entryCount', { count }) : '');
        }
        if (!doc.read) {
            if (!doc.pdf && doc.boundary === 0) return t('atlas.titleOnlyChapters');
            if (doc.boundary === 0) return t('atlas.titleOnlyPages');
            return t('atlas.titleOnlyText');
        }
        const boundary = doc.boundary === null ? t('atlas.fullText') : doc.pdf ? t('wikiView.upToPage', { n: doc.boundary }) :
            doc.page ? t('atlas.chaptersByPage', { n: doc.page }) : t('atlas.chaptersDone');
        return boundary + ' · ' + t(doc.pdf ? 'atlas.pagesRead' : 'atlas.chaptersRead', { read: doc.read, total: doc.total }) +
            ' · ' + (doc.duplicateOf ? t('atlas.samePdf') : t('atlas.partCount', { count: doc.parts }));
    };
    const modelName = record => {
        const account = accounts.find(a => a.id === record.provider);
        return account?.models?.find(m => m.id === record.model)?.name || record.model || account?.name || record.provider;
    };
    const updateLabel = u => {
        if (!u) return null;
        if (u.mode === 'noop') return t('atlas.noChange');
        if (u.mode === 'prune') return t('atlas.pruned');
        if (u.mode === 'incremental') return t('atlas.incremental', { kept: u.reusedBooks, updated: u.reviewedBooks + u.wikiUpdatedBooks });
        return null;
    };
    function headline() {
        if (shown) {
            const conceptCount = (shown.documents || []).reduce((n, doc) => n + (doc.duplicateOf ? 0 : (doc.notes || []).filter(x => !x.exercise).length), 0);
            const parts = [
                bookCount(shown.documents.length),
                conceptCount ? t('atlas.conceptCount', { count: conceptCount }) : null,
                shownEntries.length ? t('atlas.wikiEntryCount', { count: shownEntries.length }) : null,
                linkCount(shown.links.length),
                modelName(shown),
                dateLabel(shown.created),
                updateLabel(shown.updateStats)
            ].filter(Boolean);
            info.textContent = parts.join(' · ');
        } else if (shownEntries.length) {
            info.textContent = bookCount(items?.length || 0) + ' · ' + t('atlas.savedEntryCount', { count: shownEntries.length });
        }
    }
    const shortPage = n => t('wikiPage.pagesShort') + ' ' + n;
    const button = (text, handler) => {
        const btn = node('button', text);
        btn.type = 'button';
        btn.onclick = handler;
        return btn;
    };
    const selectedAccount = () => accounts.find(a => a.linked && a.id === provider.value);
    const modelOptions = () => ({
        provider: provider.value,
        engine: selectedAccount()?.engine,
        model: model.value || null,
        ...(atlasLanguage?.value ? { language: atlasLanguage.value } : {}),
        ...(atlasContextMode?.value ? { contextMode: atlasContextMode.value } : {})
    });
    function resetVisualPreview(clearStatus = true) {
        if (visualAbort) {
            visualAbort.abort();
            visualAbort = null;
        }
        visualPending = false;
        if (visualWrap) visualWrap.hidden = true;
        if (visualClear) visualClear.hidden = true;
        if (visualFrame) visualFrame.removeAttribute('srcdoc');
        if (visualCaption) visualCaption.textContent = '';
        if (clearStatus && visualStatus) visualStatus.textContent = '';
        if (visualGenerate && visualPanel) {
            visualGenerate.textContent = t('wiki.visualGenerate');
        }
    }
    function syncControls() {
        const busy = pending || !loaded || currentState?.status === 'running';
        const linked = !!provider.options.length;
        const disabled = busy || !items?.length || !selectedAccount();
        updateToggle.disabled = !loaded;
        updateToggle.firstElementChild.textContent = t(currentState?.status === 'running' ? 'wiki.productionSettings'
            : liveGraph ? 'wiki.updateMap'
                : currentState && currentState.status !== 'ready' ? 'wiki.resumeMap' : 'wiki.buildMap');
        provider.disabled = model.disabled = pending || switchingModel || !loaded || !linked;
        if (atlasLanguage) atlasLanguage.disabled = busy;
        if (atlasContextMode) atlasContextMode.disabled = busy;
        el('atlas-locked').hidden = currentState?.status !== 'running';
        provider.closest('label').hidden = !linked;
        el('atlas-connect').hidden = linked || !loaded;
        start.hidden = !linked && loaded;
        start.disabled = rebuild.disabled = classify.disabled = disabled;
        classifyWeb.disabled = busy;
        if (visualGenerate) visualGenerate.disabled = visualPending || busy || !shown || !selectedAccount();
        for (const control of list.querySelectorAll('input, select')) control.disabled = busy;
        rebuild.hidden = !linked || !shown || currentState?.status === 'running';
        el('atlas-change').hidden = disabled || !shown ||
            (shown.provider === provider.value && (shown.model || '') === model.value);
    }

    function showUpdate(open, { focus = false } = {}) {
        if (!open) settings.open = false;
        updatePanel.hidden = !open;
        updateToggle.setAttribute('aria-expanded', String(open));
        if (focus) updateToggle.focus();
    }
    updateToggle.onclick = () => showUpdate(updatePanel.hidden);
    updatePanel.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            showUpdate(false, { focus: true });
        }
    });

    function setAccounts(list) {
        accounts = list;
        const preferred = selection || currentState;
        const linked = accounts.filter(a => a.linked);
        const fallback = !preferred && linked.length === 1 ? linked[0].id : null;
        const match = linked.find(a => a.id === preferred?.provider);
        const changed = preferred?.engine && match?.engine !== preferred.engine;
        fillProviders(provider, linked, changed ? null : preferred?.provider, fallback);
        for (const option of provider.options) {
            const a = linked.find(account => account.id === option.value);
            if (a) option.text += a.engine === 'pi' ? ' (Pi)' : ' (CLI)';
        }
        const account = selectedAccount();
        fillModels(model, account);
        if (account?.models?.some(m => m.id === preferred?.model)) model.value = preferred.model;
        syncControls();
        headline();
    }
    function runningText(state, ...notes) {
        const { current: book, stage, part, parts, completed, active } = state.progress || {};
        const named = (id, part, parts) => [items.find(item => item.book.id === id)?.book.title,
            parts && (part || 0) + '/' + parts].filter(Boolean).join(' ');
        const work = active?.length ? [t('atlas.atOnce', { count: active.length }) + ' ' + active.map(b => named(b.id, b.part, b.parts) + (b.joining ? ` (${t('atlas.joining')})` : '')).join(', ')]
            : [items.find(item => item.book.id === book)?.book.title, stage, parts && (part || 0) + '/' + parts];
        return [t('atlas.booksDone', { done: completed, total: progress.max }), state.timeLeft && timeLeftText(state.timeLeft), ...work,
            modelName(state), t('atlas.callCount', { count: state.calls }), ...notes].filter(Boolean).join(' · ');
    }
    async function switchRunningModel(next) {
        const current = session;
        const prev = { provider: currentState?.provider, model: currentState?.model || null };
        switchingModel = true;
        syncControls();
        try {
            const data = await request('model', { provider: next.provider, model: next.model });
            if (session !== current) return;
            if (data?.state) currentState = data.state;
            selection = modelOptions();
            headline();
            if (currentState?.status === 'running') {
                say(() => runningText(currentState, t('atlas.modelSwitched')));
            }
        } catch (error) {
            if (session !== current) return;
            if (prev.provider && [...provider.options].some(o => o.value === prev.provider)) {
                provider.value = prev.provider;
                fillModels(model, selectedAccount());
                if (prev.model && [...model.options].some(o => o.value === prev.model)) model.value = prev.model;
            }
            selection = modelOptions();
            status.textContent = error.message;
        } finally {
            if (session === current) { switchingModel = false; syncControls(); }
        }
    }
    model.onchange = () => {
        selection = modelOptions();
        syncControls();
        if (currentState?.status === 'running' && !pending && !switchingModel && selectedAccount() &&
            (currentState.provider !== selection.provider || (currentState.model || '') !== (selection.model || ''))) {
            void switchRunningModel(selection);
        }
    };
    provider.onchange = () => {
        fillModels(model, selectedAccount());
        if (provider.value === currentState?.provider && selectedAccount()?.models?.some(m => m.id === currentState.model)) {
            model.value = currentState.model;
        }
        model.onchange();
    };
    function configure(state, kinds, retried = []) {
        bookKinds = kinds;
        const prevTargets = new Map((state?.targets || []).map(t => [t.id, t]));
        const prevDocs = new Map(((liveGraph || shown)?.documents || []).map(d => [d.id, d]));
        const edits = new Map(sources.map(s => [s.book.id, {
            kind: retried.includes(s.book.id) ? null : s.kind.value, course: s.courseInput.value
        }]));
        const known = new Map(kinds.map(k => [k.id, k.kind]));
        const uncertain = new Set(kinds.filter(k => k.kind === 'unknown' && !k.manualOnly).map(k => k.id));
        missingKinds = items.filter(({ book }) => !known.has(book.id)).length;
        function updateClassification() {
            classify.hidden = !missingKinds && !sources.some(s => s.retryable && s.kind.value === 'unknown');
            classify.textContent = t(missingKinds ? 'wiki.classifyKinds' : 'wiki.retryKinds');
            el('atlas-web-option').hidden = classify.hidden;
        }
        sayKinds(missingKinds ? 'wiki.classifyMissing' : 'wiki.classifyReady', { count: missingKinds });
        sources = [];
        list.replaceChildren(...items.map(({ book }) => {
            const edit = edits.get(book.id);
            const row = node('div', '', 'atlas-scope');
            const title = node('span', book.title);
            if (!known.has(book.id)) {
                row.append(title, node('small', t('atlas.kindPending')));
                return row;
            }
            const kind = node('select');
            kind.setAttribute('aria-label', t('atlas.kindOf', { title: book.title }));
            kind.append(new Option(t('atlas.fiction'), 'fiction'), new Option(t('atlas.nonfiction'), 'nonfiction'), new Option(t('atlas.unknownKind'), 'unknown'));
            kind.value = edit?.kind || known.get(book.id);
            const courseInput = node('input', '', 'atlas-course-input');
            courseInput.type = 'text';
            courseInput.maxLength = 80;
            const prevDoc = prevDocs.get(book.id);
            const autoCourse = prevDoc?.kind === 'nonfiction' && !prevDoc?.course ? (prevDoc?.autoCourse || '') : '';
            courseInput.placeholder = autoCourse ? t('atlas.autoCourse', { course: autoCourse }) : t('atlas.autoCourseEmpty');
            courseInput.setAttribute('aria-label', t('atlas.courseOf', { title: book.title }));
            courseInput.value = edit?.course ?? prevTargets.get(book.id)?.course ?? prevDoc?.course ?? '';
            const syncCourse = () => {
                courseInput.hidden = kind.value !== 'nonfiction';
            };
            kind.onchange = () => { syncCourse(); updateClassification(); refreshCoverage(); };
            syncCourse();
            row.append(title, kind, courseInput);
            sources.push({ book, kind, courseInput, retryable: uncertain.has(book.id) });
            return row;
        }));
        updateClassification();
        refreshCoverage();
        syncControls();
    }
    function refreshCoverage() {
        if (!shown) return;
        for (const [i, doc] of shown.documents.entries()) {
            const label = ledger.children[i]?.querySelector('small');
            if (!label) continue;
            const upcoming = doc.boundary !== null;
            label.textContent = [coverage(doc), uncertain(doc) && t('atlas.checkOcr'),
                upcoming && t('atlas.fullTextNext')].filter(Boolean).join(' · ');
        }
    }
    function sayKinds(key, params) {
        kindNote = key;
        live(kindInfo, 'textContent', () => t(key, { ...params, action: start.textContent }));
    }
    async function classifyMissing() {
        const current = session;
        pending = true;
        showUpdate(true);
        settings.open = true;
        syncControls();
        sayKinds('wiki.classifyProgress');
        try {
            const retry = missingKinds ? [] : sources.filter(s => s.retryable && s.kind.value === 'unknown').map(s => s.book.id);
            const { kinds } = await request('classify', { ...modelOptions(), web: classifyWeb.checked, retry });
            if (session !== current) return;
            configure(currentState, kinds, retry);
            sayKinds('wiki.classifyReview');
        } catch (error) {
            if (session === current) kindInfo.textContent = error.message;
        } finally {
            if (session === current) { pending = false; syncControls(); }
        }
    }
    classify.onclick = classifyMissing;

    /** Up to where each book may show; and for each series of stories the volume the reader is in (`index`, `doc`) with the
     *  `place` reached in it out of `end`: pages of a PDF, else percent. */
    function resolveBookCutoffs(rawGraph) {
        const bookById = new Map((items || []).map(({ book }) => [book.id, book]));
        const docs = rawGraph?.documents || [], docById = new Map(docs.map(doc => [doc.id, doc]));
        const cutoffs = new Map(docs.map(doc => [doc.id, doc.kind === 'nonfiction' ? { unlimited: true }
            : normalizeBookCutoff(bookById.get(doc.id), { pdf: doc.pdf, totalPages: doc.totalPages || doc.total })]));
        const stories = docs.filter(doc => doc.kind !== 'nonfiction')
            .map(doc => bookById.get(doc.id) || { id: doc.id, title: doc.title, fileName: doc.pdf ? 'b.pdf' : 'b.epub' });
        const series = groupLibrarySeries(stories, rawGraph?.series || []).map(({ key, name, books }) => {
            const pulled = pulledLimits.get(key), records = books.map(({ bookId }) => bookById.get(bookId));
            const index = pulled?.index ?? seriesProgress(records).index, doc = docById.get(books[index].bookId);
            const units = Math.max(1, doc.pdf ? doc.total || doc.totalPages : doc.sourcePositions ? Object.keys(doc.sourcePositions).length : doc.total);
            const end = doc.pdf ? units : 100;
            for (const [i, { bookId }] of books.entries()) {
                if (i < index) cutoffs.set(bookId, { unlimited: true });
                else if (i > index) cutoffs.set(bookId, { pdf: !!docById.get(bookId).pdf, unread: true, section: -1, targetPage: 0, wholeBookRatio: 0 });
                else if (pulled) cutoffs.set(bookId, limitAt(doc, pulled.place / end, units));
            }
            const { unread, unlimited, targetPage, section, sectionRatio, wholeBookRatio } = cutoffs.get(doc.id);
            const place = unread ? 0 : unlimited ? end : doc.pdf ? Math.min(end, targetPage)
                : Math.round((wholeBookRatio ?? ((section ?? 0) + (sectionRatio ?? 1)) / units) * 100);
            return { key, name, books, records, index, doc, units, place, end };
        });
        return { cutoffs, series };
    }

    /** The limit `share` (0..1) of the way through a book of `units` pages or chapters. */
    function limitAt({ pdf }, share, units) {
        if (share <= 0) return { pdf, unread: true, section: -1, targetPage: 0, wholeBookRatio: 0 };
        if (share >= 1) return { unlimited: true };
        if (pdf) return { pdf, unread: false, targetPage: Math.max(1, Math.round(share * units)), totalPages: units, wholeBookRatio: share };
        const section = Math.min(units - 1, Math.floor(share * units));
        return { pdf, unread: false, section, sectionRatio: Math.min(1, share * units - section), wholeBookRatio: share };
    }

    /** The first `count` volumes of a series are read, the later ones are not. */
    async function mark({ key, records }, count) {
        const saved = markRead(records, count), here = session;
        display(shown, shownEntries);
        try { await saved; }
        catch (error) {
            if (here !== session) return;
            pulledLimits.delete(key);
            display(shown, shownEntries);
            status.textContent = error.message;
        }
    }

    function renderSpoilerBar(rawGraph, spoilerStats) {
        if (!spoilerBar) return;
        const hasFiction = !!rawGraph?.documents?.some(d => d.kind !== 'nonfiction');
        if (spoilerLabel) spoilerLabel.hidden = !hasFiction;
        const active = hasFiction && !!spoilerToggle?.checked;
        spoilerBar.hidden = !active;
        spoilerBar.replaceChildren();
        if (!active) return;

        const header = node('div', '', 'series-spoiler-head');
        const hiddenParts = [
            spoilerStats.hiddenNotes ? t('atlas.laterConcepts', { count: spoilerStats.hiddenNotes }) : null,
            spoilerStats.hiddenThemes ? t('atlas.themeCount', { count: spoilerStats.hiddenThemes }) : null,
            spoilerStats.hiddenLinks ? linkCount(spoilerStats.hiddenLinks) : null
        ].filter(Boolean);
        header.append(
            node('strong', t('wiki.spoilerFreeMap')),
            node('span', hiddenParts.length
                ? t('atlas.hiddenParts', { parts: hiddenParts.join(' · ') }) : t('atlas.nothingHidden'), 'series-spoiler-meta')
        );
        spoilerBar.append(header);
        for (const series of resolveBookCutoffs(rawGraph).series) spoilerBar.append(seriesLimit(series));
    }

    /** The limit of one series: which volume was finished last, and how far the one after it is open. */
    function seriesLimit(series) {
        const { key, name, books, records, index, doc, units, place, end } = series;
        const pulled = pulledLimits.get(key), whole = place === end, { order } = books[index];
        const row = node('div', '', 'series-spoiler-row'), finished = node('div', '', 'series-finished'), segments = node('div', '', 'series-segments');
        segments.setAttribute('role', 'group');
        segments.setAttribute('aria-label', name + ': ' + t('wiki.finishedVolume'));
        segments.append(...books.map((member, i) => {
            const seg = button(volumeMark(member.order), () => { pulledLimits.delete(key); void mark(series, i + 1); });
            seg.className = 'series-seg';
            seg.title = `${t('wikiView.book', { n: member.order })}: ${member.title}`;
            seg.setAttribute('aria-label', seg.title);
            seg.setAttribute('aria-pressed', String(i === index && whole));
            seg.dataset.state = i < index || (i === index && whole) ? 'done' : i === index && place > 0 ? 'active' : 'locked';
            seg.style.setProperty('--read', place / end * 100 + '%');
            return seg;
        }));
        finished.append(node('span', t('wiki.finishedVolume')), segments);

        const at = value => (value >= end ? t('wikiView.toEndOfBook', { n: order }) : t('wikiView.book', { n: order }) + ' · ' + (value <= 0 ? t('wikiView.notStarted')
            : doc.pdf ? t('wikiView.pageOf', { n: value, total: end })
                : `${t('wikiView.chapterOf', { n: Math.min(units, Math.ceil(value / 100 * units)), total: units })} (${percent(value)})`));
        const pull = node('label', '', 'series-slider-wrap'), readout = node('span', at(place), 'series-slider-readout'), slider = document.createElement('input');
        slider.type = 'range';
        slider.min = '0';
        slider.max = String(end);
        slider.value = String(place);
        slider.setAttribute('aria-label', t('atlas.limitOf', { name }));
        slider.oninput = () => { readout.textContent = at(Number(slider.value)); };
        slider.onchange = () => {
            const next = Number(slider.value), read = pulled ? pulled.read : !!records[index]?.finishedAt;
            pulledLimits.set(key, { index, place: next, read });
            // A volume that was called read is not while its end is out of sight, and is again once it is back.
            if (read && (next === end) !== !!records[index].finishedAt) void mark(series, next === end ? index + 1 : index);
            else display(shown, shownEntries);
        };
        pull.append(readout, slider);
        row.append(node('span', name, 'series-name-pill'), finished, pull);

        const marked = records.some(book => book?.finishedAt);
        if (pulled || marked) {
            const reset = button(t('wiki.resetToReadingPos'), () => {
                pulledLimits.delete(key);
                if (marked) void mark(series, 0);
                else display(shown, shownEntries);
            });
            reset.className = 'series-reset-btn';
            reset.title = t('atlas.resetTitle');
            row.append(reset);
        }
        return row;
    }

    const openTopicGroups = new Set();
    /** Every course of the library, whichever context map is chosen: a map of novels has no topics of its own. */
    function renderTopicIndex(graphForIndex, wikiEntries) {
        if (!topicIndexBox || !topicIndexList) return;
        topicIndexList.replaceChildren();
        const rawGroups = Array.isArray(graphForIndex?.topicIndex) ? graphForIndex.topicIndex : [];
        if (!rawGroups.length) { topicIndexBox.hidden = true; return; }
        const bookTitleById = new Map((graphForIndex.documents || []).map(d => [d.id, d.title]));
        const wikiLookup = new Map();
        for (const w of (wikiEntries || [])) {
            const wk = normalizeConceptKey(w.title);
            if (!wk) continue;
            for (const bid of (w.bookIds || [w.bookId])) {
                if (bid && !wikiLookup.has(`${bid}:${wk}`)) wikiLookup.set(`${bid}:${wk}`, w);
            }
        }
        const filtered = rawGroups.map(g => {
            const gItems = (Array.isArray(g?.items) ? g.items : []).filter(it => it?.title);
            return gItems.length ? { ...g, items: gItems } : null;
        }).filter(Boolean);
        if (!filtered.length) { topicIndexBox.hidden = true; return; }
        const ordered = [...filtered.filter(g => !g.isGeneral), ...filtered.filter(g => g.isGeneral)];
        for (const g of ordered) {
            const wrap = node('details', '', 'wiki-topic-group' + (g.isGeneral ? ' is-general' : ''));
            const groupKey = g.isGeneral ? '' : g.title;
            wrap.open = openTopicGroups.has(groupKey);
            wrap.ontoggle = () => openTopicGroups[wrap.open ? 'add' : 'delete'](groupKey);
            const head = node('summary', '', 'wiki-topic-head');
            head.append(node('h4', g.isGeneral ? t('atlas.generalTopics') : g.title || t('atlas.course')), node('small', t('atlas.headingCount', { count: g.items.length })));
            const listEl = node(g.isGeneral ? 'ul' : 'ol', '', 'wiki-topic-items');
            const showBookName = g.isGeneral || (new Set(g.items.map(it => it.bookId).filter(Boolean)).size > 1);
            for (const it of g.items) {
                const li = node('li');
                const articleKey = normalizeConceptKey(it.wikiArticle || it.title);
                const wMatch = (it.bookId && articleKey ? wikiLookup.get(`${it.bookId}:${articleKey}`) : null)
                    || (it.bookId ? wikiLookup.get(`${it.bookId}:${normalizeConceptKey(it.title)}`) : null);
                const ref = it.wikiRef?.versionId && it.wikiRef?.bookId
                    ? it.wikiRef
                    : (wMatch?.wikiId ? {
                        bookId: wMatch.wikiOwnerBookId || wMatch.bookId,
                        versionId: wMatch.wikiId,
                        articleTitle: wMatch.title
                    } : null);
                if (ref && onOpenWiki) {
                    const linkBtn = button(it.title, () => onOpenWiki({
                        bookId: ref.bookId,
                        versionId: ref.versionId,
                        articleTitle: ref.articleTitle || it.title
                    }));
                    linkBtn.className = 'wiki-topic-link';
                    li.append(linkBtn);
                } else {
                    li.append(node('span', it.title, 'wiki-topic-text'));
                }
                if (showBookName && it.bookId && bookTitleById.has(it.bookId)) {
                    li.append(node('small', bookTitleById.get(it.bookId), 'wiki-topic-book'));
                }
                listEl.append(li);
            }
            wrap.append(head, listEl);
            topicIndexList.append(wrap);
        }
        topicIndexBox.hidden = false;
    }
    function renderMapVersions() {
        if (!atlasSaved || !atlasVersions) return;
        atlasVersions.replaceChildren();
        if (!mapVersions.length) {
            atlasSaved.hidden = true;
            return;
        }
        for (const v of mapVersions) {
            const labelText = [
                v.bookCount != null ? bookCount(v.bookCount) : null,
                v.conceptCount ? t('atlas.conceptCount', { count: v.conceptCount }) : null,
                v.linkCount ? linkCount(v.linkCount) : null
            ].filter(Boolean).join(' · ') || t('atlas.savedMap');
            const metaText = [
                dateLabel(v.created),
                modelName(v),
                v.language,
                t(v.isCurrent ? 'atlas.current' : 'atlas.earlier')
            ].filter(Boolean).join(' · ');
            const row = node('div', '', 'wiki-version');
            const openBtn = node('button');
            openBtn.type = 'button';
            openBtn.disabled = versionBusy;
            const isOpen = viewingVersionId ? viewingVersionId === v.id : !!v.isCurrent;
            openBtn.setAttribute('aria-pressed', String(isOpen));
            const label = node('span');
            label.append(node('strong', labelText), node('small', metaText));
            openBtn.append(label, node('span', t(isOpen ? 'atlas.opened' : 'wikiView.open')));
            openBtn.onclick = () => {
                if (v.isCurrent) {
                    showCurrentMap();
                    focusMap();
                }
                else void openMapVersion(v);
            };
            const delBtn = node('button', t('common.delete'), 'wiki-remove');
            delBtn.type = 'button';
            delBtn.disabled = versionBusy;
            delBtn.setAttribute('aria-label', t('wikiView.deleteRecord', { name: labelText + ' · ' + dateLabel(v.created) }));
            delBtn.onclick = () => {
                const yes = node('button', t('wikiView.confirmDelete'), 'wiki-remove');
                const no = node('button', t('wikiView.keep'));
                yes.type = no.type = 'button';
                row.replaceChildren(node('span', t('wikiView.askDelete', { name: dateLabel(v.created) })), no, yes);
                no.onclick = () => { row.replaceChildren(openBtn, delBtn); delBtn.focus(); };
                yes.onclick = () => void deleteMapVersion(v);
                no.focus();
            };
            row.append(openBtn, delBtn);
            atlasVersions.append(row);
        }
        atlasSaved.hidden = false;
    }
    function focusMap() {
        const panel = el('map');
        panel.focus({ preventScroll: true });
        const target = snapshotBar && !snapshotBar.hidden ? snapshotBar : panel;
        target.scrollIntoView({ block: 'start' });
    }
    function showCurrentMap() {
        viewingVersionId = null;
        if (snapshotBar) snapshotBar.hidden = true;
        if (snapshotInfo) snapshotInfo.textContent = '';
        activeContextMapId = null;
        display(liveGraph, liveWikiEntries);
        renderMapVersions();
    }
    async function refreshMapVersions(current) {
        if (!atlasSaved) return;
        try {
            const data = await request('versions');
            if (current !== session) return;
            mapVersions = Array.isArray(data?.versions) ? data.versions : [];
            renderMapVersions();
        } catch {
            // Leave existing list untouched on transient polling errors.
        }
    }
    async function openMapVersion(v) {
        if (versionBusy || !v?.id) return;
        const current = session;
        versionBusy = true;
        renderMapVersions();
        try {
            const data = await request('version', { versionId: v.id });
            if (current !== session) return;
            const snap = data?.version;
            if (!snap?.graph) throw new Error(t('atlas.recordUnreadable'));
            viewingVersionId = v.id;
            activeContextMapId = null;
            if (snapshotInfo) {
                live(snapshotInfo, 'textContent', () => [t('atlas.viewingEarlier'), dateLabel(snap.created), modelName(snap)].filter(Boolean).join(' · '));
            }
            if (snapshotBar) snapshotBar.hidden = false;
            display(snap.graph, Array.isArray(snap.wikiEntries) ? snap.wikiEntries : liveWikiEntries);
            focusMap();
        } catch (error) {
            if (current === session) status.textContent = error.message;
        } finally {
            if (current === session) {
                versionBusy = false;
                renderMapVersions();
            }
        }
    }
    async function deleteMapVersion(v) {
        if (versionBusy || !v?.id) return;
        const current = session;
        versionBusy = true;
        renderMapVersions();
        try {
            const data = await request('version-delete', { versionId: v.id });
            if (current !== session) return;
            mapVersions = Array.isArray(data?.versions) ? data.versions : [];
            if (viewingVersionId === v.id) {
                showCurrentMap();
            } else if (v.isCurrent) {
                await refresh(false);
            }
            say(() => t('atlas.recordDeleted'));
        } catch (error) {
            if (current === session) status.textContent = error.message;
        } finally {
            if (current === session) {
                versionBusy = false;
                renderMapVersions();
            }
        }
    }
    if (snapshotBack) snapshotBack.onclick = () => showCurrentMap();
    /** What stands already, again in the language that was chosen now; the reader stays at the entry they were at. */
    function retranslate() {
        if (!session || !loaded) return;
        // The edits in the list of kinds are kept by configure().
        const note = kindNote;
        configure(currentState, bookKinds);
        if (note === 'wiki.classifyReview' || pending) sayKinds(note);
        if (vault) showVault();
        nameStart();
        renderMapVersions();
        if (viewingVersionId || shown || shownEntries.length) display(shown, shownEntries, { again: true });
        else nameEmptyShelf();
        // What the server says of the job comes in the language it was asked in.
        if (currentState?.status === 'running' || currentState?.message || writing) void refresh(false);
    }
    /** `again` shows the same map once more: the entry that was picked and a drawing that was made stay. */
    function display(graph, allWikiEntries = [], { again = false } = {}) {
        const stay = again ? picked : null;
        map?.dispose();
        shown = graph;
        shownEntries = allWikiEntries;

        const hasGraph = !!graph;
        let viewGraph = graph;
        let activeCutoffsMap = null;
        let spoilerStats = { hiddenNotes: 0, hiddenLinks: 0, hiddenThemes: 0 };
        if (hasGraph) {
            const hasFiction = (graph.documents || []).some(d => d.kind !== 'nonfiction');
            if (spoilerLabel) spoilerLabel.hidden = !hasFiction;
            if (hasFiction && spoilerToggle?.checked) {
                const { cutoffs } = resolveBookCutoffs(graph);
                activeCutoffsMap = cutoffs;
                const filtered = filterLibraryMapForSpoilers(graph, cutoffs);
                viewGraph = filtered.graph;
                spoilerStats = filtered;
            }
            renderSpoilerBar(graph, spoilerStats);
        } else {
            if (spoilerLabel) spoilerLabel.hidden = true;
            if (spoilerBar) spoilerBar.hidden = true;
        }
        if (!again) resetVisualPreview();

        const allDocuments = hasGraph
            ? viewGraph.documents
            : (items || []).map(({ book }) => ({
                id: book.id,
                title: book.title,
                pdf: /\.pdf$/i.test(book.fileName || ''),
                read: 0,
                total: 0,
                parts: 0,
                processed: 0,
                revisited: [],
                blank: [],
                notes: []
            })).filter(d => allWikiEntries.some(w => w.bookIds.includes(d.id)));

        if (!allDocuments.length) {
            result.hidden = el('map').hidden = true;
            empty.hidden = currentState?.status === 'running';
            entriesLabel.hidden = true;
            if (contextMapsBar) contextMapsBar.hidden = true;
            if (visualPanel) visualPanel.hidden = true;
            if (topicIndexBox) topicIndexBox.hidden = true;
            activeVisualContext = null;
            headline();
            return;
        }
        empty.hidden = true;

        // Multi-map context splitting: separate unrelated book clusters (e.g. Harry Potter vs. History)
        // into distinct navigable context maps so large libraries never collapse into one cluttered soup.
        const contextMaps = hasGraph
            ? computeContextMaps({
                documents: viewGraph.documents,
                groups: viewGraph.groups,
                links: viewGraph.links,
                themes: viewGraph.themes,
                series: viewGraph.series,
                editionPairs: viewGraph.editionPairs,
                maps: viewGraph.maps
            })
            : [];
        let activeGraph = viewGraph;
        let scopedWikiEntries = allWikiEntries;
        if (contextMapsBar) {
            contextMapsBar.replaceChildren();
            if (hasGraph && contextMaps.length > 1) {
                const requestedBook = new URLSearchParams(location.search).get('book');
                const validIds = new Set(['all', ...contextMaps.map(m => m.id)]);
                if (!activeContextMapId || !validIds.has(activeContextMapId)) {
                    const byBook = requestedBook
                        ? contextMaps.find(m => m.bookIndices.some(idx => viewGraph.documents[idx]?.id === requestedBook))
                        : null;
                    activeContextMapId = byBook?.id || contextMaps[0].id;
                }
                const label = node('span', t('atlas.contextMaps'), 'wiki-context-label');
                contextMapsBar.append(label);
                for (const cm of contextMaps) {
                    const tab = button(`${cm.title} · ${cm.bookIndices.length}`, () => {
                        activeContextMapId = cm.id;
                        display(graph, allWikiEntries);
                    });
                    tab.className = 'wiki-context-tab' + (cm.isolated ? ' is-isolated' : '');
                    tab.setAttribute('aria-pressed', String(activeContextMapId === cm.id));
                    contextMapsBar.append(tab);
                }
                const allTab = button(`${t('atlas.all')} · ${viewGraph.documents.length}`, () => {
                    activeContextMapId = 'all';
                    display(graph, allWikiEntries);
                });
                allTab.className = 'wiki-context-tab';
                allTab.setAttribute('aria-pressed', String(activeContextMapId === 'all'));
                contextMapsBar.append(allTab);
                contextMapsBar.hidden = false;

                if (activeContextMapId !== 'all') {
                    const chosen = contextMaps.find(m => m.id === activeContextMapId);
                    if (chosen) {
                        activeGraph = sliceGraphToContextMap(viewGraph, chosen);
                        const allowedIds = new Set(activeGraph.documents.map(d => d.id));
                        scopedWikiEntries = allWikiEntries.filter(w => (w.bookIds || [w.bookId]).some(id => allowedIds.has(id)));
                    }
                }
            } else if (hasGraph && contextMaps.length === 1) {
                const cm = contextMaps[0];
                const badge = node('span', `${t('atlas.contextMap')}: ${cm.title} · ${bookCount(cm.bookIndices.length)}`, 'wiki-context-badge');
                const note = node('span', t('atlas.contextHint'), 'wiki-context-hint');
                contextMapsBar.append(badge, note);
                contextMapsBar.hidden = false;
            } else {
                contextMapsBar.hidden = true;
            }
        }

        const documents = hasGraph ? activeGraph.documents : allDocuments;
        const baseGroups = hasGraph
            ? activeGraph.groups.map(g => ({ title: g.title, books: [...g.books] }))
            : [{ title: t('wikiView.books'), books: documents.map((_, i) => i) }];
        const links = hasGraph ? (activeGraph.links || []) : [];
        const themes = hasGraph ? (activeGraph.themes || []) : [];
        const crossMapLinks = hasGraph ? computeCrossMapLinks(viewGraph, contextMaps, activeContextMapId) : [];
        renderTopicIndex(hasGraph ? viewGraph : null, allWikiEntries);

        if (visualPanel) {
            visualPanel.hidden = !hasGraph;
            if (hasGraph) {
                const cutoffsObj = {};
                if (activeCutoffsMap) {
                    for (const d of documents) {
                        const c = activeCutoffsMap.get(d.id);
                        if (c) cutoffsObj[d.id] = c;
                    }
                }
                activeVisualContext = {
                    bookIds: documents.map(d => d.id),
                    cutoffs: Object.keys(cutoffsObj).length ? cutoffsObj : null
                };
            } else {
                activeVisualContext = null;
            }
            syncControls();
        }

        headline();
        if (hasGraph) {
            const unique = documents.filter(doc => (doc.read || doc.reusedWiki) && !doc.duplicateOf);
            const conceptCount = documents.reduce((n, doc) => n + (doc.duplicateOf ? 0 : (doc.notes || []).filter(x => !x.exercise).length), 0);
            const titles = documents.filter(doc => !doc.read && !doc.reusedWiki).length;
            el('audit-label').textContent = [t('atlas.audit'), t('atlas.textCount', { count: unique.length }),
                conceptCount && t('atlas.conceptCount', { count: conceptCount }),
                allWikiEntries.length && t('atlas.wikiEntryCount', { count: allWikiEntries.length }),
                titles && t('atlas.titleOnlyCount', { count: titles })].filter(Boolean).join(' · ');
            audit.hidden = false;
        } else {
            audit.hidden = true;
        }


        const hasConceptNotes = documents.some(doc => !doc.duplicateOf && (doc.notes || []).some(n => !n.exercise));
        const hasToggleableEntries = scopedWikiEntries.length > 0 || hasConceptNotes;
        entriesLabel.hidden = !hasToggleableEntries;
        const includeEntries = hasToggleableEntries && entriesToggle.checked;

        const {
            entries,
            mapGroups,
            edgeMeta,
            docIndexByBookId,
            noteNodeIdByKey,
            wikiNodeIdByKey,
            wikiNodeIdByEntryId,
            wikiNodeKey,
            resolveLinkNodeId
        } = buildLibraryMapEntries({
            documents,
            groups: baseGroups,
            links,
            themes,
            series: activeGraph?.series,
            editionPairs: activeGraph?.editionPairs,
            wikiEntries: scopedWikiEntries,
            includeEntries
        });

        if (hasGraph) {
            ledger.replaceChildren(...documents.map((doc, id) => {
                const row = button(doc.title, () => select(entries[id], true));
                row.append(node('small'));
                return row;
            }));
            refreshCoverage();
        }

        result.hidden = el('map').hidden = false;
        el('references').hidden = viewbar.hidden = index.hidden = true;
        el('columns').classList.add('with-map');
        live(caption, 'textContent', () => t('atlas.searchCovers'));
        for (const property of ['placeholder', 'aria-label']) live(el('query'), property, () => t('atlas.searchAll'));

        const formatExplanation = (why, from, to) => String(why || '').replace(/\bB(\d+)([NW])(\d+)\b/g, (token, b, kindChar, n) => {
            const ref = [from, to].find(r => r.book === Number(b) && (kindChar === 'N' ? r.note === Number(n) : !!r.wikiTitle));
            if (!ref) return '';
            if (kindChar === 'N' && documents[ref.book]?.notes?.[ref.note]) return '“' + documents[ref.book].notes[ref.note].title + '”';
            if (ref.wikiTitle) return '“' + ref.wikiTitle + '”';
            return '';
        });

        function renderLinkButton(link, otherSide) {
            const targetNodeId = resolveLinkNodeId(otherSide);
            const targetEntry = targetNodeId != null ? entries[targetNodeId] : entries[otherSide.book];
            const otherNote = otherSide.note != null ? documents[otherSide.book]?.notes?.[otherSide.note] : null;
            const labelBase = otherSide.wikiTitle
                ? `${documents[otherSide.book]?.title || ''} · ${otherSide.wikiTitle}`
                : otherNote?.title
                    ? `${documents[otherSide.book]?.title || ''} · ${otherNote.title}`
                    : (entries[otherSide.book]?.title || '');
            const item = button(labelBase + ' →', () => {
                if (targetEntry) select(targetEntry, true, otherSide.note);
            });
            if (link.relation) {
                item.append(node('span', link.relation, 'atlas-relation'));
            }
            item.append(node('small', formatExplanation(link.why, link.from, link.to)));
            if (otherSide.wikiTitle) {
                item.append(node('small', [t('wikiMap.wikiEntry'), otherSide.page && shortPage(otherSide.page), t('atlas.openOnMap')].filter(Boolean).join(' · ')));
            } else if (otherNote) {
                item.append(node('small', source(otherNote.source) + ' · ' + t(targetEntry?.kind === 'note' ? 'atlas.toConcept' : 'atlas.toNote')));
            }
            return item;
        }

        /** The wiki of a book, at the entry a note of the map belongs to; `articleTitle` is null when there is none. */
        function preferredWikiForDoc(doc, note = null) {
            if (!doc) return null;
            const targetTitle = note && doc.wikiGroups?.length ? entryForNote(doc.wikiGroups, note)?.title || null : note?.wikiArticle || note?.title || null;
            const dedicated = allWikiEntries.find(w => (w.bookIds || [w.bookId]).includes(doc.id));
            if (dedicated?.wikiId) return { bookId: dedicated.wikiOwnerBookId || doc.id, versionId: dedicated.wikiId, articleTitle: targetTitle };
            return { bookId: doc.id, versionId: doc.wikiId || (doc.wikiGroups?.length ? 'unified:' : 'atlas:') + doc.id, articleTitle: targetTitle };
        }

        function renderFlowStep({ bookTitle, placeLabel, relation, explanation, onFocusNode, onOpenStepWiki }) {
            const step = node('div', '', 'atlas-flow-step');
            const head = node('div', '', 'atlas-flow-head');
            const titleBtn = button(bookTitle, onFocusNode);
            titleBtn.className = 'atlas-flow-book';
            head.append(titleBtn);
            if (placeLabel) head.append(node('span', placeLabel, 'atlas-flow-place'));
            if (relation) head.append(node('span', relation, 'atlas-relation'));
            step.append(head);
            if (explanation) step.append(node('p', plainWikiText(explanation), 'atlas-flow-text'));
            if (onOpenStepWiki) {
                const wikiBtn = button(t('wiki.openInBookWiki') + ' →', onOpenStepWiki);
                wikiBtn.className = 'atlas-flow-wiki';
                step.append(wikiBtn);
            }
            return step;
        }

        /** What a tie of the map says: its two ends in the words of their books, and why they are tied. */
        function describeTie(meta, look) {
            if (!meta?.link) return null;
            const card = node('div');
            const show = link => {
                const { from, to } = link;
                const end = side => {
                    const doc = documents[side.book], note = side.note != null ? doc?.notes?.[side.note] : null, id = resolveLinkNodeId(side);
                    const name = note?.title || side.wikiTitle, place = note?.source ? source(note.source) : side.page ? pageName(side.page) : '';
                    return renderFlowStep({
                        bookTitle: name || doc?.title || '',
                        placeLabel: [name && doc?.title, place].filter(Boolean).join(' · '),
                        onFocusNode: () => { if (id != null) look(entries[id]); }
                    });
                };
                const ends = node('div', '', 'atlas-flow');
                ends.append(end(from), end(to));
                card.replaceChildren(node('h4', link.relation || t('wikiMap.tie')), node('p', plainWikiText(formatExplanation(link.why, from, to)), 'wiki-tie-why'), ends);
                // The line between two books stands for every tie between them; its phrase is that of one.
                const others = from.book === to.book ? [] : links.filter(other => other !== link && other.relation &&
                    (other.from.book === from.book && other.to.book === to.book || other.from.book === to.book && other.to.book === from.book));
                if (!others.length) return;
                const more = node('details');
                more.append(node('summary', t('wikiMap.moreTies', { count: others.length })));
                for (const other of others) {
                    const nameOf = side => documents[side.book]?.notes?.[side.note]?.title || side.wikiTitle || documents[side.book]?.title || '';
                    const row = button(other.relation, () => { show(other); card.parentElement.scrollTop = 0; });
                    row.className = 'wiki-tie-other';
                    row.append(node('small', `${nameOf(other.from)} → ${nameOf(other.to)}`));
                    more.append(row);
                }
                card.append(more);
            };
            show(meta.link);
            return card;
        }

        function renderCrossMapSection(jumps) {
            if (!jumps.length) return null;
            const wrap = node('div', '', 'atlas-flow');
            for (const jump of jumps) {
                const step = node('div', '', 'atlas-flow-step');
                const head = node('div', '', 'atlas-flow-head');
                const title = jump.outDocTitle + (jump.outNoteObj?.title || jump.outWikiTitle ? ` · ${jump.outNoteObj?.title || jump.outWikiTitle}` : '');
                head.append(node('strong', title));
                if (jump.relation) head.append(node('span', jump.relation, 'atlas-relation'));
                step.append(head);
                if (jump.why) step.append(node('p', jump.why, 'atlas-flow-text'));
                const btn = button(t('wiki.crossMapJump', { map: jump.targetMap.title }), () => {
                    activeContextMapId = jump.targetMap.id;
                    pendingJumpTarget = {
                        bookId: jump.outBookId,
                        note: jump.outNote,
                        wikiEntryId: jump.outWikiEntryId,
                        wikiId: jump.outWikiId,
                        articleIndex: jump.outArticleIndex
                    };
                    display(graph, allWikiEntries);
                });
                btn.className = 'atlas-cross-map-btn';
                const row = node('div', '', 'atlas-cross-map');
                row.append(btn);
                step.append(row);
                wrap.append(step);
            }
            return wrap;
        }

        function appendSharedPeerFlow(entry, flowEl, seenPeerIds) {
            for (const [peerId, type] of entry.links) {
                if (type !== 'shared' || seenPeerIds.has(peerId)) continue;
                const peer = entries[peerId];
                if (!peer || peer.kind === 'book' || peer.kind === 'theme') continue;
                const peerBookIdx = peer.bookIndex ?? [...(peer.ownerBookIds || [])][0];
                const peerDoc = peerBookIdx != null ? documents[peerBookIdx] : null;
                const wikiTarget = peer.wikiEntry?.wikiId
                    ? { bookId: peer.wikiEntry.wikiOwnerBookId || peer.wikiEntry.bookId, versionId: peer.wikiEntry.wikiId, articleTitle: peer.wikiEntry.title }
                    : preferredWikiForDoc(peerDoc, peer.note || { title: peer.title });
                flowEl.append(renderFlowStep({
                    bookTitle: (peerDoc?.title ? `${peerDoc.title} · ` : '') + peer.title,
                    placeLabel: peer.note?.source ? source(peer.note.source) : (peer.wikiEntry?.page ? pageName(peer.wikiEntry.page) : ''),
                    relation: t('atlas.sharedConcept'),
                    explanation: peer.note?.text || peer.wikiEntry?.excerpt || t('atlas.sharedConceptText'),
                    onFocusNode: () => select(peer, true),
                    onOpenStepWiki: wikiTarget ? () => onOpenWiki(wikiTarget) : null
                }));
            }
        }

        function select(entry, focus, noteIndex) {
            if (!entry) return;
            picked = { id: entry.id, noteIndex, focused: !!focus };
            if (focus) {
                map?.select(entry);
                result.classList.add('is-looking');
            }
            article.replaceChildren();
            const back = button('↑ ' + t('atlas.backToMap'), () => el('map').scrollIntoView({ block: 'center' }));
            back.className = 'wiki-back';

            // ---- Clean 3-Part Card: Overarching Theme Node ----
            if (entry.kind === 'theme') {
                const theme = entry.theme;
                // 1. Short clear definition
                article.append(back, node('h3', theme.title));
                article.append(node('p', `${t('wikiMap.theme')} · ${bookCount(entry.relatedBookIds.size)}`, 'atlas-card-meta'));
                if (theme.summary) article.append(node('p', theme.summary));

                // 2. Unified cross-book flow
                const flow = node('div', '', 'atlas-flow');
                for (const ref of (theme.refs || [])) {
                    const refDoc = documents[ref.book];
                    if (!refDoc) continue;
                    const refNote = ref.note != null ? refDoc.notes?.[ref.note] : null;
                    const targetNodeId = resolveLinkNodeId(ref);
                    const targetEntry = targetNodeId != null ? entries[targetNodeId] : entries[ref.book];
                    const wikiTarget = ref.wikiId
                        ? { bookId: refDoc.id, versionId: ref.wikiId, articleTitle: ref.wikiTitle }
                        : preferredWikiForDoc(refDoc, refNote || { title: ref.wikiTitle });
                    flow.append(renderFlowStep({
                        bookTitle: refDoc.title + (refNote?.title || ref.wikiTitle ? ` · ${refNote?.title || ref.wikiTitle}` : ''),
                        placeLabel: refNote?.source ? source(refNote.source) : (ref.page ? pageName(ref.page) : ''),
                        relation: refNote?.kind === 'event' ? t('atlas.event') : null,
                        explanation: refNote?.text || '',
                        onFocusNode: () => { if (targetEntry) select(targetEntry, true); },
                        onOpenStepWiki: wikiTarget ? () => onOpenWiki(wikiTarget) : null
                    }));
                }
                if (flow.childElementCount) article.append(node('h4', t('wiki.crossBookFlow')), flow);

                if (focus) {
                    article.focus({ preventScroll: true });
                    article.scrollIntoView({ block: 'start' });
                }
                return;
            }

            // ---- Clean 3-Part Card: Concept / Event Node ----
            if (entry.kind === 'note') {
                const { doc, note } = entry;
                history.replaceState(null, '', url(doc.id));

                // Part 1: Short definition + collapsible proof
                article.append(back, node('h3', note.title));
                const metaParts = [doc.title, note.kind || null, note.source ? source(note.source) : null].filter(Boolean);
                article.append(node('p', metaParts.join(' · '), 'atlas-card-meta'));
                if (note.text) article.append(node('p', plainWikiText(note.text)));
                if (note.quote) {
                    const proof = node('details');
                    const check = doc.uncertain?.some(p => note.source === 'P' + p.page);
                    proof.append(node('summary', t('atlas.evidence') + (check ? ' · ' + t('atlas.checkOcr') : '')), node('blockquote', note.quote));
                    article.append(proof);
                }

                // Part 2: Unified cross-book flow (how each connected book develops/links to this concept)
                const flow = node('div', '', 'atlas-flow');
                const seenPeerIds = new Set();
                for (const link of links) {
                    const matchesFrom = link.from.book === entry.bookIndex && link.from.note === entry.noteIndex;
                    const matchesTo = link.to.book === entry.bookIndex && link.to.note === entry.noteIndex;
                    if (!matchesFrom && !matchesTo) continue;
                    const other = matchesFrom ? link.to : link.from;
                    const otherDoc = documents[other.book];
                    const otherNote = other.note != null ? otherDoc?.notes?.[other.note] : null;
                    const peerId = resolveLinkNodeId(other);
                    if (peerId != null) seenPeerIds.add(peerId);
                    const targetEntry = peerId != null ? entries[peerId] : entries[other.book];
                    const stepWiki = other.wikiId
                        ? { bookId: otherDoc?.id, versionId: other.wikiId, articleTitle: other.wikiTitle }
                        : preferredWikiForDoc(otherDoc, otherNote || { title: other.wikiTitle });
                    flow.append(renderFlowStep({
                        bookTitle: (otherDoc?.title || '') + (otherNote?.title || other.wikiTitle ? ` · ${otherNote?.title || other.wikiTitle}` : ''),
                        placeLabel: otherNote?.source ? source(otherNote.source) : (other.page ? pageName(other.page) : ''),
                        relation: link.relation,
                        explanation: formatExplanation(link.why, link.from, link.to),
                        onFocusNode: () => { if (targetEntry) select(targetEntry, true, other.note); },
                        onOpenStepWiki: stepWiki ? () => onOpenWiki(stepWiki) : null
                    }));
                }
                appendSharedPeerFlow(entry, flow, seenPeerIds);
                if (flow.childElementCount) article.append(node('h4', t('wiki.crossBookFlow')), flow);

                // Intra-book natural concept connections
                const localFlow = node('div', '', 'atlas-flow');
                for (const localLink of (doc.links || [])) {
                    const isFrom = localLink.from === entry.noteIndex;
                    const isTo = localLink.to === entry.noteIndex;
                    if (!isFrom && !isTo) continue;
                    const otherIdx = isFrom ? localLink.to : localLink.from;
                    const otherNote = doc.notes?.[otherIdx];
                    if (!otherNote) continue;
                    const peerId = noteNodeIdByKey.get(`${entry.bookIndex}:${otherIdx}`);
                    const peerEntry = peerId != null ? entries[peerId] : null;
                    localFlow.append(renderFlowStep({
                        bookTitle: otherNote.title,
                        placeLabel: otherNote.source ? source(otherNote.source) : '',
                        relation: localLink.relation,
                        explanation: localLink.why,
                        onFocusNode: () => { if (peerEntry) select(peerEntry, true, otherIdx); },
                        onOpenStepWiki: null
                    }));
                }
                if (localFlow.childElementCount) {
                    article.append(node('h4', t('wiki.localConnections')), localFlow);
                }

                // Cross-map jumps into other contextual domain maps
                const noteJumps = crossMapLinks.filter(j => j.inBookId === doc.id && (j.inNote === entry.noteIndex || j.inNote == null));
                const noteJumpEl = renderCrossMapSection(noteJumps);
                if (noteJumpEl) article.append(node('h4', t('atlas.otherMaps')), noteJumpEl);

                // Part 3: One clean bridge to Book Wiki (+ optional book location link)
                const actions = node('div', '', 'atlas-wiki-actions');
                const targetWiki = preferredWikiForDoc(doc, note);
                if (targetWiki) {
                    actions.append(button(t(targetWiki.articleTitle ? 'atlas.openWikiPage' : 'atlas.openBookWiki') + ' →', () => onOpenWiki(targetWiki)));
                }
                if (doc.pdf && note.source?.startsWith('P')) {
                    actions.append(citation(t('wikiPage.openInBook') + ' →', '/book/' + encodeURIComponent(doc.id) + '?page=' + note.source.slice(1) + '&from=wiki'));
                } else {
                    actions.append(citation(t('wikiPage.openInBook') + ' →', '/book/' + encodeURIComponent(doc.id) + '?from=wiki'));
                }
                article.append(actions);

                if (focus) {
                    article.focus({ preventScroll: true });
                    article.scrollIntoView({ block: 'start' });
                }
                return;
            }

            // ---- Clean 3-Part Card: Dedicated Wiki Entry Node ----
            if (entry.kind === 'wiki') {
                const w = entry.wikiEntry;
                history.replaceState(null, '', url(w.bookId));

                // Part 1: Short definition + collapsible proof
                article.append(back, node('h3', w.title));
                const metaParts = [w.bookTitle, w.category, w.volume != null ? t('wikiView.volume', { n: w.volume }) : null, w.page ? pageName(w.page) : null].filter(Boolean);
                article.append(node('p', metaParts.join(' · '), 'atlas-card-meta'));
                if (w.excerpt) article.append(node('p', w.excerpt));
                if (w.quote) {
                    const proof = node('details');
                    proof.append(node('summary', t('atlas.evidence')), node('blockquote', w.quote));
                    article.append(proof);
                }

                // Part 2: Unified cross-book flow
                const flow = node('div', '', 'atlas-flow');
                const seenPeerIds = new Set();
                for (const link of links) {
                    const matchesFrom = (link.from.wikiEntryId && link.from.wikiEntryId === w.id)
                        || (link.from.wikiId === w.wikiId && link.from.articleIndex === w.articleIndex);
                    const matchesTo = (link.to.wikiEntryId && link.to.wikiEntryId === w.id)
                        || (link.to.wikiId === w.wikiId && link.to.articleIndex === w.articleIndex);
                    if (!matchesFrom && !matchesTo) continue;
                    const other = matchesFrom ? link.to : link.from;
                    const otherDoc = documents[other.book];
                    const otherNote = other.note != null ? otherDoc?.notes?.[other.note] : null;
                    const peerId = resolveLinkNodeId(other);
                    if (peerId != null) seenPeerIds.add(peerId);
                    const targetEntry = peerId != null ? entries[peerId] : entries[other.book];
                    const stepWiki = other.wikiId
                        ? { bookId: otherDoc?.id, versionId: other.wikiId, articleTitle: other.wikiTitle }
                        : preferredWikiForDoc(otherDoc, otherNote || { title: other.wikiTitle });
                    flow.append(renderFlowStep({
                        bookTitle: (otherDoc?.title || '') + (otherNote?.title || other.wikiTitle ? ` · ${otherNote?.title || other.wikiTitle}` : ''),
                        placeLabel: otherNote?.source ? source(otherNote.source) : (other.page ? pageName(other.page) : ''),
                        relation: link.relation,
                        explanation: formatExplanation(link.why, link.from, link.to),
                        onFocusNode: () => { if (targetEntry) select(targetEntry, true, other.note); },
                        onOpenStepWiki: stepWiki ? () => onOpenWiki(stepWiki) : null
                    }));
                }
                appendSharedPeerFlow(entry, flow, seenPeerIds);
                if (flow.childElementCount) article.append(node('h4', t('wiki.crossBookFlow')), flow);

                const wikiJumps = crossMapLinks.filter(j =>
                    (j.inWikiEntryId && j.inWikiEntryId === w.id)
                    || (j.inWikiId && j.inWikiId === w.wikiId && j.inArticleIndex === w.articleIndex));
                const wikiJumpEl = renderCrossMapSection(wikiJumps);
                if (wikiJumpEl) article.append(node('h4', t('atlas.otherMaps')), wikiJumpEl);

                // Part 3: Clean bridge to Book Wiki (+ book link)
                const actions = node('div', '', 'atlas-wiki-actions');
                if (w.wikiId) {
                    actions.append(button(t('atlas.openWikiPage') + ' →', () => onOpenWiki({ bookId: w.wikiOwnerBookId || w.bookId, versionId: w.wikiId, articleTitle: w.title })));
                }
                if (w.bookId) {
                    actions.append(citation(t('wikiPage.openInBook') + ' →', '/book/' + encodeURIComponent(w.bookId) + (w.page ? '?page=' + w.page + '&from=wiki' : '?from=wiki')));
                }
                article.append(actions);

                if (focus) {
                    article.focus({ preventScroll: true });
                    article.scrollIntoView({ block: 'start' });
                }
                return;
            }

            const id = entry.bookIndex;
            const doc = documents[id];
            history.replaceState(null, '', url(doc.id));
            article.append(back, node('h3', entries[id].title));
            if (hasGraph) {
                const details = node('details');
                details.append(node('summary', coverage(doc) + ' · ' + t('atlas.reviewRecord')));
                if (doc.duplicateOf) details.append(node('p', t('atlas.reviewOfCopy')));
                if (doc.reusedWiki) {
                    details.append(node('p', t('atlas.reviewOfWiki')));
                } else {
                    details.append(node('p', [
                        t('atlas.charsRead', { count: (doc.processed || 0).toLocaleString(localeTag()) }),
                        doc.unfinished && t('atlas.unfinished', { count: doc.unfinished }),
                        doc.revisited?.length && t('atlas.revisited', { places: doc.revisited.map(source).join(', ') }),
                        doc.blank?.length && t('atlas.blank', { places: doc.blank.map(source).join(', ') })
                    ].filter(Boolean).join(' ')));
                }
                article.append(details);
                if (uncertain(doc)) {
                    const warning = node('details', '', 'atlas-quality');
                    warning.append(node('summary', t('atlas.ocrUnsure', { count: uncertain(doc) })));
                    for (const { page, words } of doc.uncertain) {
                        warning.append(citation(`${shortPage(page)} (${t('atlas.wordCount', { count: words })})`, '/book/' + encodeURIComponent(doc.id) + '?page=' + page + '&from=wiki'));
                    }
                    article.append(warning);
                }
            }

            const bookWikis = allWikiEntries.filter(w => (w.bookIds || [w.bookId]).includes(doc.id));
            if (bookWikis.length || doc.wikiGroups?.length || (doc.notes?.length && !doc.duplicateOf)) {
                const bookActions = node('div', '', 'atlas-wiki-actions');
                const targetWiki = preferredWikiForDoc(doc);
                if (targetWiki) {
                    bookActions.append(button(t('atlas.openBookWiki') + ' →', () => onOpenWiki(targetWiki)));
                }
                article.append(bookActions);
            }
            if (bookWikis.length) {
                article.append(node('h4', t('atlas.savedEntries')));
                const chips = node('div', '', 'atlas-wiki-chips');
                for (const w of bookWikis) {
                    const wNodeId = wikiNodeIdByKey.get(wikiNodeKey(w));
                    const label = w.title + (w.page ? ' · ' + shortPage(w.page) : '');
                    chips.append(button(label, () => {
                        if (wNodeId != null && entries[wNodeId]) select(entries[wNodeId], true);
                        else if (w.wikiId) onOpenWiki({ bookId: w.wikiOwnerBookId || w.bookId, versionId: w.wikiId, articleTitle: w.title });
                    }));
                }
                article.append(chips);
            }

            if (hasGraph && !doc.notes.length && !bookWikis.length) {
                article.append(node('p', t('atlas.littleText')));
            }
            const nearby = node('nav', '', 'atlas-related');
            for (const link of links) {
                if (link.from.book !== id && link.to.book !== id) continue;
                const other = link.from.book === id ? link.to : link.from;
                nearby.append(renderLinkButton(link, other));
            }
            if (nearby.childElementCount) article.append(node('h4', t('atlas.nearby')), nearby);
            const bookJumps = crossMapLinks.filter(j => j.inBookId === doc.id);
            const bookJumpEl = renderCrossMapSection(bookJumps);
            if (bookJumpEl) article.append(node('h4', t('atlas.otherMaps')), bookJumpEl);
            let target = article;
            // A novel's cards open one by one from the map; read in a row they only repeat its wiki.
            const cards = [...(doc.notes || []).entries()].filter(([i, note]) => !note?.exercise && (doc.kind !== 'fiction' || i === noteIndex));
            const cardList = node('details', '', 'atlas-cards');
            cardList.append(node('summary', `${t('atlas.concepts')} (${cards.length})`));
            if (cards.length) article.append(cardList);
            for (const [i, note] of cards) {
                const item = node('section', '', 'atlas-note');
                const heading = node('h5', note.title);
                const conceptNodeId = noteNodeIdByKey.get(`${id}:${i}`);
                item.append(heading, node('p', plainWikiText(note.text)));
                const proof = node('details');
                const check = doc.uncertain?.some(p => note.source === 'P' + p.page);
                proof.append(node('summary', source(note.source) + ' · ' + t('atlas.proof') + (check ? ' · ' + t('atlas.checkOcr') : '')), node('blockquote', note.quote));
                if (doc.pdf && note.source?.startsWith('P')) proof.append(citation(t('conceptMap.openPage') + ' →', '/book/' + encodeURIComponent(doc.id) + '?page=' + note.source.slice(1) + '&from=wiki'));
                if (conceptNodeId != null && entries[conceptNodeId]) {
                    proof.append(button(t('atlas.pickConcept') + ' →', () => select(entries[conceptNodeId], true)));
                }
                item.append(proof);
                cardList.append(item);
                if (i === noteIndex) { target = item; cardList.open = true; }
            }
            if (focus) {
                article.focus({ preventScroll: true });
                target.scrollIntoView({ block: 'start' });
            }
        }

        const storyArcs = buildStoryArcLanes({ entries, links, themes, resolveLinkNodeId });
        // The text of the entry looked at on the map stands right below it, before the index of topics.
        const onLook = entry => {
            result.classList.toggle('is-looking', !!entry);
            if (entry) select(entry, false);
            if (picked) picked.focused = !!entry;
        };
        result.classList.remove('is-looking');
        map = mountWikiMap(mapGroups, entries, entry => select(entry, true), { storyArcs, edgeMeta, onLook, describeTie });
        if (stay && entries[stay.id]) {
            if (stay.focused) map.select(entries[stay.id]);
            select(entries[stay.id], false, stay.noteIndex);
            return;
        }
        let initialEntry = null;
        if (pendingJumpTarget) {
            const jt = pendingJumpTarget;
            pendingJumpTarget = null;
            const targetBookIdx = docIndexByBookId.get(jt.bookId);
            if (jt.wikiEntryId && wikiNodeIdByEntryId.has(jt.wikiEntryId)) {
                initialEntry = entries[wikiNodeIdByEntryId.get(jt.wikiEntryId)];
            } else if (jt.wikiId != null && jt.articleIndex != null && wikiNodeIdByKey.has(`${jt.wikiId}:${jt.articleIndex}`)) {
                initialEntry = entries[wikiNodeIdByKey.get(`${jt.wikiId}:${jt.articleIndex}`)];
            } else if (targetBookIdx != null && jt.note != null && noteNodeIdByKey.has(`${targetBookIdx}:${jt.note}`)) {
                initialEntry = entries[noteNodeIdByKey.get(`${targetBookIdx}:${jt.note}`)];
            } else if (targetBookIdx != null) {
                initialEntry = entries[targetBookIdx];
            }
        }
        const preferred = new URLSearchParams(location.search).get('book');
        select(initialEntry || entries.find(e => e.kind === 'book' && documents[e.bookIndex].id === preferred) || entries[0], !!initialEntry);
    }

    if (visualGenerate) {
        visualGenerate.onclick = async () => {
            if (visualPending || !activeVisualContext?.bookIds?.length || !selectedAccount()) return;
            const current = session;
            resetVisualPreview(false);
            visualPending = true;
            visualAbort = new AbortController();
            syncControls();
            visualGenerate.textContent = t('wiki.visualGenerating');
            if (visualStatus) live(visualStatus, 'textContent', () => t('atlas.visualWorking'));
            try {
                const opts = modelOptions();
                const body = {
                    provider: opts.provider,
                    model: opts.model,
                    language: opts.language,
                    bookIds: activeVisualContext.bookIds,
                    ...(activeVisualContext.cutoffs ? { cutoffs: activeVisualContext.cutoffs } : {})
                };
                let data = null;
                for await (const item of send('library', 'visual', body, visualAbort.signal)) {
                    visualAbort.signal.throwIfAborted();
                    data = item;
                    break;
                }
                if (session !== current || !data?.html) return;
                if (visualCaption) visualCaption.textContent = data.title || t('wiki.visualTitle');
                if (visualWrap) visualWrap.hidden = false;
                if (visualClear) visualClear.hidden = false;
                if (visualStatus) visualStatus.textContent = '';
                if (visualFrame) {
                    // Unhide and force layout before assigning srcdoc so iframe scripts read real dimensions.
                    void visualFrame.offsetHeight;
                    visualFrame.srcdoc = data.html;
                }
                visualGenerate.textContent = t('wiki.visualRegenerate');
            } catch (error) {
                if (session !== current || visualAbort?.signal?.aborted) return;
                if (visualStatus) visualStatus.textContent = error.message || t('atlas.visualFailed');
                visualGenerate.textContent = t('wiki.visualGenerate');
            } finally {
                if (session === current) {
                    visualPending = false;
                    visualAbort = null;
                    syncControls();
                }
            }
        };
    }
    if (visualClear) {
        visualClear.onclick = () => resetVisualPreview(true);
    }
    if (visualFrame) {
        window.addEventListener('message', event => {
            if (!visualWrap || visualWrap.hidden) return;
            if (event.source !== visualFrame.contentWindow) return;
            if (event.data?.type !== 'reader-visual-error' || typeof event.data.message !== 'string') return;
            const msg = event.data.message.trim().slice(0, 180);
            if (msg && visualStatus) visualStatus.textContent = t('atlas.visualScriptError', { message: msg });
        });
    }

    entriesToggle.onchange = () => {
        if (!visible()) return;
        display(shown, shownEntries);
    };
    if (spoilerToggle) {
        spoilerToggle.onchange = () => {
            if (!visible()) return;
            display(shown, shownEntries);
        };
    }

    async function request(action, body = {}) {
        const { signal } = session;
        for await (const data of send('library', action, body, signal)) {
            signal.throwIfAborted();
            return data;
        }
    }
    /** The quota ran out in the middle of a map: the reader decides whether another account of theirs goes on with it. */
    function offerOthers({ provider: id }) {
        const others = accounts.find(account => account.id === id)?.others || [];
        status.append(...others.flatMap(other => {
            const go = button(t('chatPanel.goOnWith', { n: other.number }), async () => {
                const current = session;
                status.textContent = t('chatPanel.switching');
                try {
                    for await (const state of send(id, 'switch', { account: other.number }, current.signal)) {
                        if (session !== current) return;
                        setAccounts(accounts.map(account => (account.id === id ? state : account)));
                    }
                    provider.value = id;
                    if (model.value !== currentState?.model && [...model.options].some(o => o.value === currentState?.model)) model.value = currentState.model;
                    await startMap(false);
                } catch (error) { if (session === current) status.textContent = error.message; }
            });
            go.title = other.name || '';
            return [' ', go];
        }));
    }
    function schedule() {
        clearTimeout(timer);
        timer = setTimeout(() => refresh(false), 5000);
    }
    function nameStart() {
        const { status: now } = currentState || {};
        start.textContent = t(now === 'running' ? 'atlas.preparing' : !now ? 'wiki.buildMap' : now === 'ready' ? 'atlas.updateMap' : 'wiki.resumeMap');
    }
    const nameEmptyShelf = () => { info.textContent = [bookCount(items.length), currentState && modelName(currentState)].filter(Boolean).join(' · '); };
    async function refresh(initial) {
        const current = session;
        try {
            const { graph, state, wikiEntries = [], kinds = [], pages = null } = await request('status');
            if (current !== session) return;
            currentState = state;
            const busy = state?.status === 'running', wrote = writing;
            // A finished map is followed by the pages of its books; the same bar and button stand for both.
            writing = !busy && pages?.running ? pages : null;
            running.hidden = !busy && !writing;
            status.classList.toggle('is-failed', state?.status === 'failed');
            remove.hidden = !state || busy;
            loaded = true;
            nameStart();
            // Neither changes while a job runs, and each question counts towards the account's limit.
            if (!busy && !(writing && wrote)) {
                void refreshVault(current);
                void refreshMapVersions(current);
            }
            liveGraph = graph || null;
            liveWikiEntries = wikiEntries;
            if (initial) {
                setAccounts(accounts);
                configure(state, kinds);
            }
            if (!graph && !wikiEntries.length) nameEmptyShelf();
            const entriesChanged = JSON.stringify(wikiEntries) !== JSON.stringify(shownEntries);
            const savedLang = graph?.language || state?.language;
            if (atlasLanguage && initial) {
                mapLanguage = [...atlasLanguage.options].some(o => o.value === savedLang) ? savedLang : '';
                pickLanguage();
            }
            const savedCtxMode = state?.contextMode;
            if (atlasContextMode && savedCtxMode && [...atlasContextMode.options].some(o => o.value === savedCtxMode) && initial) {
                atlasContextMode.value = savedCtxMode;
            }
            const graphChanged = graph?.created !== shown?.created;
            if (!viewingVersionId && (graphChanged || entriesChanged)) {
                display(graph || null, wikiEntries);
                if (graphChanged && !initial) onGraphChange?.(graph || null);
            }
            empty.hidden = !el('map').hidden || busy;
            syncControls();
            if (busy) {
                progress.value = state.progress.completed;
                progress.max = state.targets.length;
                say(() => runningText(state, graph && t('atlas.showingEarlier')));
                schedule();
            } else if (writing) {
                progress.value = writing.done;
                progress.max = writing.total || 1;
                const job = writing;
                say(() => [t('atlas.writingPages'), job.books > 1 && t('atlas.booksDone', { done: job.book, total: job.books }),
                    `“${job.title}”`, job.total && t('atlas.pagesRead', { read: job.done, total: job.total }), job.timeLeft && timeLeftText(job.timeLeft)].filter(Boolean).join(' · '));
                schedule();
            } else if (!graph && wikiEntries.length) {
                say(() => state?.message || t('atlas.onlyEntries', { action: t('wiki.buildMap') }));
            } else {
                status.textContent = state?.message || '';
                if (state?.status === 'failed' && state.limited) offerOthers(state);
            }
        } catch (error) {
            if (current !== session) return;
            status.textContent = error.message;
            if (currentState?.status === 'running' || writing) schedule();
        }
    }
    async function refreshVault(current) {
        try {
            const answer = await request('vault');
            if (current !== session) return;
            vault = answer.vault;
            if (vault) showVault();
            vaultBox.hidden = !vault?.exists;
            vaultExport.hidden = !download;
        } catch {
            if (current === session) vaultBox.hidden = true;
        }
    }
    function showVault() {
        showEngine(vault);
        if (vault.exists) vaultInfo.textContent = t('atlas.vault', { books: bookCount(vault.bookFiles), wikis: vault.wikiFiles });
    }
    function showEngine(data) {
        hybrid.checked = data.hybridEnabled;
        hybrid.disabled = !data.qmdAvailable && !data.hybridEnabled;
        el('atlas-engine').textContent = t(hybrid.checked ? 'atlas.hybrid' : 'atlas.fullText') + (hybrid.checked ? ' · QMD' : ' · SQLite');
        searchStatus.textContent = hybrid.disabled ? t('atlas.noQmd') : '';
    }
    hybrid.onchange = async () => {
        const current = session;
        hybrid.disabled = true;
        searchForm.querySelector('button').disabled = true;
        try {
            const data = await request('search-mode', { enabled: hybrid.checked });
            if (session !== current) return;
            vault = { ...vault, ...data };
            showEngine(vault);
            live(searchStatus, 'textContent', () => t('atlas.searchSaved'));
        } catch (error) {
            if (session !== current) return;
            hybrid.checked = !hybrid.checked;
            hybrid.disabled = false;
            searchStatus.textContent = error.message;
        } finally {
            if (session === current) searchForm.querySelector('button').disabled = false;
        }
    };
    searchForm.onsubmit = async event => {
        event.preventDefault();
        const current = session;
        const submit = searchForm.querySelector('button');
        const wasDisabled = hybrid.disabled;
        const query = searchForm.querySelector('input').value.trim();
        submit.disabled = true;
        hybrid.disabled = true;
        live(searchStatus, 'textContent', () => t(hybrid.checked ? 'atlas.searchingQmd' : 'atlas.searching'));
        const started = performance.now();
        try {
            const { engine, results } = await request('search', { query });
            if (current !== session) return;
            const mode = t(engine === 'qmd-hybrid' ? 'atlas.hybrid' : 'atlas.fullText');
            if (hits.dataset.query !== query) {
                hits.replaceChildren();
                hits.dataset.query = query;
            }
            const slot = engine === 'qmd-hybrid' ? 'hybrid' : 'fts';
            let column = hits.querySelector('.' + slot);
            if (!column) { column = node('div', '', slot); hits.append(column); }
            const heading = mode + ' · ' + t('atlas.resultCount', { count: results.length }) + ' · ' + Math.round(performance.now() - started) + ' ms';
            const resultList = node('ol');
            resultList.append(...results.map(hit => {
                const item = node('li', hit.title);
                item.append(node('small', hit.snippet));
                return item;
            }));
            column.replaceChildren(node('strong', heading), resultList);
            live(searchStatus, 'textContent', () => t('atlas.resultsFor', { query }));
        } catch (error) {
            if (session === current) searchStatus.textContent = error.message;
        } finally {
            if (session === current) { submit.disabled = false; hybrid.disabled = wasDisabled; }
        }
    };
    async function act(action, body) {
        clearTimeout(timer);
        const current = session;
        pending = true;
        syncControls();
        say(() => t('atlas.sending'));
        try {
            await request(action, body);
            if (session !== current) return;
            if (action === 'delete') {
                onGraphChange?.(null);
                const next = items;
                close();
                open(next);
                return;
            }
            if (action === 'start') showUpdate(false, { focus: updatePanel.contains(document.activeElement) });
            await refresh(false);
        } catch (error) {
            if (session === current) status.textContent = error.message;
        } finally {
            if (session === current) { pending = false; syncControls(); }
        }
    }
    async function startMap(fullRebuild) {
        if (missingKinds) return classifyMissing();
        const current = session;
        const full = [], scopes = [];
        pending = true;
        try {
            for (const { book, kind, courseInput } of sources) {
                const course = kind.value === 'nonfiction' ? courseInput.value.trim().slice(0, 80) : '';
                scopes.push({ id: book.id, kind: kind.value, ...(course ? { course } : {}) });
            }
            if (current === session) {
                viewingVersionId = null;
                if (snapshotBar) snapshotBar.hidden = true;
                await act('start', { ...modelOptions(), scopes, full, fullRebuild });
            }
        } catch (error) {
            if (current === session) status.textContent = error.message;
        } finally {
            if (current === session) { pending = false; syncControls(); }
        }
    }
    start.onclick = () => startMap(false);
    rebuild.onclick = () => {
        if (window.confirm(t('atlas.askRebuild'))) {
            void startMap(true);
        }
    };
    vaultExport.onclick = async () => {
        vaultExport.disabled = true;
        try { await download('/api/ai/library/vault.zip', 'reader-obsidian-vault.zip'); }
        catch (error) { status.textContent = error.message; }
        finally { vaultExport.disabled = false; }
    };
    el('atlas-stop').onclick = async () => {
        if (!writing) return act('cancel');
        try { await haltPages(); } catch (error) { status.textContent = error.message; return; }
        if (session) void refresh(false);
    };
    el('atlas-connect').onclick = connect;
    remove.onclick = () => {
        if (window.confirm(t('atlas.askDelete'))) void act('delete');
    };
    function open(books) {
        items = books;
        session = new AbortController();
        el('library').setAttribute('aria-pressed', 'true');
        root.hidden = false;
        secondary.hidden = false;
        start.disabled = true;
        showUpdate(false);
        empty.hidden = true;
        live(empty, 'textContent', () => t(items.length ? 'wiki.noMap' : 'wiki.noMapBooks'));
        syncControls();
        say(() => t('atlas.checking'));
        const params = new URLSearchParams(location.search);
        history.replaceState(null, '', url(params.get('book')));
        void refresh(true);
    }
    function close() {
        if (!session) return;
        session.abort();
        session = null;
        clearTimeout(timer);
        map?.dispose();
        map = shown = currentState = selection = null;
        loaded = pending = switchingModel = false;
        mapVersions = bookKinds = [];
        picked = vault = null;
        kindNote = '';
        liveGraph = null;
        liveWikiEntries = [];
        viewingVersionId = null;
        versionBusy = false;
        sources = [];
        hybrid.disabled = true;
        searchForm.reset();
        delete hits.dataset.query;
        searchForm.querySelector('button').disabled = false;
        el('atlas-search').open = false;
        for (const area of [hits, searchStatus, el('atlas-engine'), kindInfo]) area.replaceChildren();
        shownEntries = [];
        el('library').setAttribute('aria-pressed', 'false');
        live(el('query'), 'placeholder', () => t('wiki.searchEntry'));
        live(el('query'), 'aria-label', () => t('wiki.searchEntryLabel'));
        live(caption, 'textContent', () => t('wiki.mapLegendLine'));
        entriesLabel.hidden = true;
        if (spoilerLabel) spoilerLabel.hidden = true;
        if (spoilerBar) { spoilerBar.hidden = true; spoilerBar.replaceChildren(); }
        if (contextMapsBar) { contextMapsBar.hidden = true; contextMapsBar.replaceChildren(); }
        if (atlasSaved) atlasSaved.hidden = true;
        if (atlasVersions) atlasVersions.replaceChildren();
        if (snapshotBar) snapshotBar.hidden = true;
        if (snapshotInfo) snapshotInfo.textContent = '';
        if (topicIndexBox) topicIndexBox.hidden = true;
        if (topicIndexList) topicIndexList.replaceChildren();
        if (visualPanel) visualPanel.hidden = true;
        resetVisualPreview(true);
        activeVisualContext = null;
        pendingJumpTarget = null;
        activeContextMapId = null;
        pulledLimits.clear();
        el('references').hidden = viewbar.hidden = false;
        el('columns').classList.remove('with-map');
        showUpdate(false);
        secondary.hidden = empty.hidden = true;
        root.hidden = running.hidden = remove.hidden = result.hidden = el('map').hidden = true;
        rebuild.hidden = vaultBox.hidden = true;
        audit.hidden = true;
        audit.open = false;
        for (const area of [info, article, list, ledger, status]) area.replaceChildren();
        items = [];
    }
    return { open, visible, close, setAccounts };
}
