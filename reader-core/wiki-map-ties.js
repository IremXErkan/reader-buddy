// How strongly the entries of the library map are tied to each other.

export const pairKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);

/** How many ties hold two books together: { "a:b" → count }. A tie joins two concepts, or a concept and a book; themes and
 *  what a book ties within itself do not count. Two books that are only linked as a whole count as one. */
export function bookTies(entries, { shared = true } = {}) {
    const byId = new Map(entries.map(entry => [entry.id, entry])), ties = new Map(), whole = [];
    const ownersOf = entry => (entry.kind === 'book' ? [entry.id] : entry.ownerBookIds || []);
    for (const entry of entries) for (const [id, type] of entry.links) {
        const other = byId.get(id);
        if (!other || other.id < entry.id || type === 'local' || (!shared && type === 'shared')) continue;
        if (entry.kind === 'theme' || other.kind === 'theme') continue;
        if (entry.kind === 'book' && other.kind === 'book') { whole.push(pairKey(entry.id, other.id)); continue; }
        for (const a of ownersOf(entry)) for (const b of ownersOf(other)) {
            if (a !== b && byId.has(a) && byId.has(b)) ties.set(pairKey(a, b), (ties.get(pairKey(a, b)) || 0) + 1);
        }
    }
    for (const key of whole) if (!ties.has(key)) ties.set(key, 1);
    return ties;
}

/** The ties worth reading first: the two strongest of each book, so that none stands alone, then the strongest of all. */
export function strongestTies(ties, books) {
    const ids = new Set(books.map(book => book.id));
    const all = [...ties].map(([key, count]) => { const [from, to] = key.split(':').map(Number); return { key, from, to, count }; })
        .filter(({ from, to }) => ids.has(from) && ids.has(to)).sort((a, b) => b.count - a.count || a.from - b.from || a.to - b.to);
    const chosen = new Set(), most = Math.round(books.length * 1.2);
    for (const { id } of books) for (const tie of all.filter(({ from, to }) => from === id || to === id).slice(0, 2)) chosen.add(tie);
    for (const tie of all) { if (chosen.size >= most) break; chosen.add(tie); }
    return all.filter(tie => chosen.has(tie));
}

/** The neighbours of an entry, the strongest ties first. Books lead, yet leave room for the concepts that explain them. */
export function strongestFirst(entry, neighbors, { ties, edgeMeta, isBridge }) {
    const count = n => ties.get(pairKey(entry.id, n.id)) || 0;
    const books = neighbors.filter(n => n.kind === 'book').sort((a, b) => count(b) - count(a) || b.links.size - a.links.size || a.id - b.id);
    const weight = n => (edgeMeta?.get(pairKey(entry.id, n.id))?.relation ? 4 : 0) + (n.kind === 'theme' ? 3 : 0) + (isBridge(n) ? 2 : 0);
    const others = neighbors.filter(n => n.kind !== 'book').sort((a, b) => weight(b) - weight(a) || b.links.size - a.links.size || a.id - b.id);
    return [...books.slice(0, 10), ...others.slice(0, 15), ...books.slice(10), ...others.slice(15)];
}
