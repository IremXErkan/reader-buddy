// What a book or a concept of the library map is tied to, as rows that can be read: one card for each book on the other
// side, and a table for two books. The map itself (`wiki-map.js`) draws only what fits on it.
import { t } from '../frontend/src/i18n/index.js';

/** So many ties a card shows before it leads to the table of the two books. */
const CARD_ROWS = 4;

const pairKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
const ownersOf = entry => (entry.kind === 'book' ? [entry.id] : [...(entry.ownerBookIds || [])]);
const byBook = (a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.id - b.id;

/** The ties between each two books: key of the pair -> [{ from, to }], `from` in the book with the smaller id. A tie joins
 *  two concepts; a book stands in for its concept where the map only knows the book. Themes and what a book ties within
 *  itself do not count. */
export function bookTies(entries, { shared = true } = {}) {
    const byId = new Map(entries.map(entry => [entry.id, entry])), ties = new Map(), whole = [];
    for (const entry of entries) for (const [id, type] of entry.links) {
        const other = byId.get(id);
        if (!other || other.id < entry.id || type === 'local' || (!shared && type === 'shared')) continue;
        if (entry.kind === 'theme' || other.kind === 'theme') continue;
        if (entry.kind === 'book' && other.kind === 'book') { whole.push([entry, other]); continue; }
        for (const a of ownersOf(entry)) for (const b of ownersOf(other)) {
            if (a === b || !byId.has(a) || !byId.has(b)) continue;
            const key = pairKey(a, b);
            if (!ties.has(key)) ties.set(key, []);
            ties.get(key).push(a < b ? { from: entry, to: other } : { from: other, to: entry });
        }
    }
    // Two books are linked for each tie between their concepts as well; alone, that link is the tie.
    for (const [a, b] of whole) if (!ties.has(pairKey(a.id, b.id))) ties.set(pairKey(a.id, b.id), [{ from: a, to: b }]);
    return ties;
}

export const tiesBetween = (ties, a, b) => (ties.get(pairKey(a.id, b.id)) || [])
    .map(({ from, to }) => (a.id < b.id ? { from, to } : { from: to, to: from }))
    .sort((x, y) => x.from.id - y.from.id || x.to.id - y.to.id);

/** What `entry` is tied to, by the book it stands in: [{ book, rows: [{ from, to }] }]. The book of a concept comes first,
 *  the others in reading order. A book that is only named has no rows. */
export function tiesByBook(entry, entries, ties) {
    if (entry.kind === 'book') {
        return entries.filter(other => other.kind === 'book' && other !== entry && ties.has(pairKey(entry.id, other.id)))
            .sort(byBook).map(book => ({ book, rows: tiesBetween(ties, entry, book) }));
    }
    const own = new Set(ownersOf(entry)), rows = new Map([...own, ...(entry.relatedBookIds || [])].map(id => [id, []]));
    for (const other of entries) {
        if (other.kind === 'book' || !entry.links.has(other.id)) continue;
        for (const id of ownersOf(other)) {
            if (!rows.has(id)) rows.set(id, []);
            rows.get(id).push({ from: entry, to: other });
        }
    }
    const books = new Map(entries.filter(({ kind }) => kind === 'book').map(book => [book.id, book]));
    return [...rows].filter(([id]) => books.has(id)).map(([id, list]) => ({ book: books.get(id), rows: list }))
        .sort((a, b) => own.has(b.book.id) - own.has(a.book.id) || byBook(a.book, b.book));
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    if (tag === 'button') node.type = 'button';
    return node;
}

/** `look`: { color(entry), name(book), meta(a, b) -> { relation, why }, go(entry), pair(a, b) } */
function bookHead(book, count, look, act) {
    const head = el('button', 'wiki-bond-head');
    head.style.setProperty('--dot', look.color(book));
    head.append(el('span', 'wiki-bond-orb', Number.isFinite(book.order) ? String(book.order) : ''), el('strong', '', look.name(book)));
    if (count) head.append(el('span', 'wiki-bond-count', t('atlas.linkCount', { count })));
    head.title = book.title;
    head.onclick = act;
    return head;
}

function concept(entry, look, className = '') {
    const button = el('button', 'wiki-bond-concept ' + className, entry.kind === 'book' ? look.name(entry) : entry.title);
    button.title = entry.tooltip || entry.title;
    button.onclick = () => look.go(entry);
    return button;
}

/** Everything a book or concept is tied to. `local` holds the concepts of a book that stay within it. */
export function focusBoard(entry, groups, look, local = []) {
    const board = el('div', 'wiki-bonds'), isBook = entry.kind === 'book';
    for (const { book, rows } of groups) {
        const card = el('section', 'wiki-bond-card');
        card.style.setProperty('--dot', look.color(book));
        const open = isBook ? () => look.pair(entry, book) : () => look.go(book);
        card.append(bookHead(book, rows.length, look, open));
        const list = el('ul'), shown = isBook && rows.length > CARD_ROWS + 1 ? rows.slice(0, CARD_ROWS) : rows;
        for (const { from, to } of shown) {
            const item = el('li'), { relation, why } = look.meta(from, to);
            if (isBook) {
                item.append(concept(from, look));
                const other = el('span', 'wiki-bond-other');
                other.append(el('span', 'wiki-bond-relation', relation || '↔'), ' ', concept(to, look, 'is-other'));
                item.append(other);
            } else {
                item.append(concept(to, look));
                if (relation) item.append(el('span', 'wiki-bond-relation', relation));
                if (why) item.append(el('p', '', why));
            }
            list.append(item);
        }
        if (shown.length) card.append(list);
        if (shown.length < rows.length) {
            const more = el('button', 'wiki-bond-more', t('wikiMap.allTies', { count: rows.length }) + ' →');
            more.onclick = open;
            card.append(more);
        }
        board.append(card);
    }
    if (local.length) {
        const card = el('section', 'wiki-bond-card is-local'), list = el('div', 'wiki-bond-chips');
        card.style.setProperty('--dot', look.color(entry));
        card.append(el('h4', '', t('wikiMap.inThisBook', { count: local.length })), list);
        for (const note of local) list.append(concept(note, look));
        board.append(card);
    }
    if (!board.childElementCount) board.append(el('p', 'wiki-bond-none', t('wikiMap.noTies')));
    return board;
}

/** The ties of two books, one row each: concept, relation and reason, concept. */
export function pairBoard(a, b, rows, look) {
    const board = el('div', 'wiki-bond-pair'), heads = el('div', 'wiki-bond-pair-row is-head');
    heads.append(bookHead(a, 0, look, () => look.go(a)), el('span', 'wiki-bond-count', t('atlas.linkCount', { count: rows.length })), bookHead(b, 0, look, () => look.go(b)));
    board.append(heads);
    let last = null;
    for (const { from, to } of rows) {
        const row = el('div', 'wiki-bond-pair-row'), { relation, why } = look.meta(from, to), middle = el('div', 'wiki-bond-pair-why');
        if (relation) middle.append(el('span', 'wiki-bond-relation', relation));
        if (why) middle.append(el('p', '', why));
        // A concept with several ties is named once.
        row.classList.toggle('is-again', from === last);
        row.append(concept(from, look), middle, concept(to, look));
        last = from;
        board.append(row);
    }
    return board;
}
