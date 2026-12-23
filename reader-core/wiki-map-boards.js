// What a book or a concept of the library map is tied to, as rows that can be read: one card for each book on the other
// side, and a table for two books. The map itself (`wiki-map.js`) draws only what fits on it.
import { t } from '../frontend/src/i18n/index.js';
import { excerpt, foldQuery, foldText, searchText } from './reader-search.js';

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

const folded = new WeakMap();

/** What a search reads of an entry: its name and its own text. The book it stands in is no part of it: every concept of
 *  a book would answer to the book's name. */
function searchable(entry, entries) {
    if (!folded.has(entry)) {
        let text = entry.keywords || '';
        for (const id of entry.kind === 'book' ? [] : entry.ownerBookIds || []) {
            const title = entries.find(other => other.id === id)?.title;
            if (title && text.startsWith(title)) text = text.slice(title.length).trim();
        }
        folded.set(entry, { title: foldText(entry.title).text, body: foldText(text).text, text });
    }
    return folded.get(entry);
}

/** Whether all words of a search stand in a text, in any order. */
export const holdsWords = (text, query) => { const body = foldText(text || '').text; return foldQuery(query).split(' ').every(word => body.includes(word)); };

/** The entries a search finds, those named so first: [{ entry, named, text }]. The nearer the name is to the words
 *  searched, the higher it stands; then come those whose text holds them. The more ties, the higher among equals. */
export function searchEntries(entries, query, all = entries) {
    const phrase = foldQuery(query), words = phrase.split(' ').filter(Boolean);
    if (!words.length) return entries.map(entry => ({ entry, named: true, text: '' }));
    const found = [];
    for (const entry of entries) {
        const { title, body, text } = searchable(entry, all);
        if (!words.every(word => title.includes(word) || body.includes(word))) continue;
        const starts = word => (' ' + title.replace(/[^\p{L}\p{N}]+/gu, ' ')).includes(' ' + word);
        const rank = title === phrase ? 0 : title.startsWith(phrase) ? 1 : starts(phrase) ? 2 : words.every(starts) ? 3
            : words.every(word => title.includes(word)) ? 4 : 5;
        found.push({ entry, rank, named: rank < 5, text });
    }
    return found.sort((a, b) => a.rank - b.rank || b.entry.links.size - a.entry.links.size || a.entry.id - b.entry.id);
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

/** Writes `source` with the searched words marked. */
function marked(node, source, query) {
    const hits = [...new Set(foldQuery(query).split(' '))].flatMap(word => searchText(source, word)).sort((a, b) => a.start - b.start);
    let at = 0;
    for (const { start, end } of hits) {
        if (start < at) continue;
        node.append(source.slice(at, start), el('mark', '', source.slice(start, end)));
        at = end;
    }
    node.append(source.slice(at));
    return node;
}

/** What a search found, the best first: those named so, then those whose text speaks of it. */
export function resultBoard(results, query, books, look) {
    const board = el('div', 'wiki-found');
    for (const named of [true, false]) {
        const part = results.filter(result => result.named === named);
        if (!part.length) continue;
        const list = el('ol');
        for (const { entry, text } of part) {
            const item = el('li'), button = el('button', 'wiki-found-row'), about = el('span', 'wiki-found-about');
            button.style.setProperty('--dot', look.color(entry));
            const owners = ownersOf(entry).map(id => books.get(id)).filter(Boolean).sort(byBook);
            about.textContent = [entry.kind === 'book' ? t('wikiMap.book') : entry.kind === 'theme' ? t('wikiMap.theme') : owners.map(look.name).join(', '),
                entry.kind !== 'book' && look.ties(entry) && t('atlas.linkCount', { count: look.ties(entry) })].filter(Boolean).join(' · ');
            button.append(el('span', 'wiki-bond-orb', entry.kind !== 'book' && owners.length !== 1 ? '' : String((owners[0] || entry).order ?? '')),
                marked(el('strong'), entry.title, query), about);
            // Where the text speaks of it; for one that is named so, how its text begins.
            if (entry.kind !== 'book' && text) {
                const hit = !named && foldQuery(query).split(' ').map(word => searchText(text, word)[0]).find(Boolean);
                const { before, match, after } = excerpt(text, hit ? hit.start : 0, hit ? hit.end : 0);
                button.append(marked(el('span', 'wiki-found-text'), before + match + after, query));
            }
            button.onclick = () => look.go(entry);
            item.append(button);
            list.append(item);
        }
        board.append(el('h4', '', t(named ? 'wikiMap.foundNamed' : 'wikiMap.foundInText', { count: part.length })), list);
    }
    return board;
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
