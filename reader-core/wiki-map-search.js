// What a search on the library map finds, and in which order.
import { foldQuery, foldText } from './reader-search.js';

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
        folded.set(entry, { title: foldText(entry.title).text, body: foldText(text).text });
    }
    return folded.get(entry);
}

/** Whether all words of a search stand in a text, in any order. */
export const holdsWords = (text, query) => { const body = foldText(text || '').text; return foldQuery(query).split(' ').every(word => body.includes(word)); };

/** The entries a search finds, those named so first: [{ entry, named }]. The nearer the name is to the words
 *  searched, the higher it stands; then come those whose text holds them. The more ties, the higher among equals. */
export function searchEntries(entries, query, all = entries) {
    const phrase = foldQuery(query), words = phrase.split(' ').filter(Boolean);
    if (!words.length) return entries.map(entry => ({ entry, named: true }));
    const found = [];
    for (const entry of entries) {
        const { title, body } = searchable(entry, all);
        if (!words.every(word => title.includes(word) || body.includes(word))) continue;
        const starts = word => (' ' + title.replace(/[^\p{L}\p{N}]+/gu, ' ')).includes(' ' + word);
        const rank = title === phrase ? 0 : title.startsWith(phrase) ? 1 : starts(phrase) ? 2 : words.every(starts) ? 3
            : words.every(word => title.includes(word)) ? 4 : 5;
        found.push({ entry, rank, named: rank < 5 });
    }
    return found.sort((a, b) => a.rank - b.rank || b.entry.links.size - a.entry.links.size || a.entry.id - b.entry.id);
}
