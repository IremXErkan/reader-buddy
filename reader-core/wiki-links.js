// Resolve links strictly within one validated version. Older articles without
// markup get the same navigation from whole-name mentions in their prose.
export const wikiKey = text => text.normalize('NFC').trim().toLowerCase().replace(/\u0307/g, '');
const escaped = text => text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&').replace(/[iİ]/g, '[iİ]');

/** The words a reader sees where an article text is shown without navigation. */
export const plainWikiText = text => String(text || '').replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu, (_, title, alias) => alias || title).replace(/`/gu, '');

const spaced = text => ' ' + wikiKey(String(text || '')).replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ';
const SHARED_QUOTE = 40;    // characters that make two quotes the same passage

/** The entry of a book's wiki that a note of the map belongs to, or null. A note is named after what happens ("Hagrid's
 *  Experience in Azkaban"), an entry after its subject, so after the title itself come the subject the note's title names
 *  first and the entry that rests on the same passage. People also go by a part of their name, if nobody shares it. */
export function entryForNote(groups, note) {
    const articles = (groups || []).flatMap(group => group.articles || []);
    if (!note) return null;
    for (const title of [note.wikiArticle, note.title]) {
        const same = title && articles.find(article => [article.title, ...(article.aliases || [])].some(name => wikiKey(name) === wikiKey(title)));
        if (same) return same;
    }
    const holders = new Map();
    for (const article of articles) for (const word of new Set(spaced(article.title).trim().split(' '))) holders.set(word, (holders.get(word) || 0) + 1);
    const title = spaced(note.title);
    let named = null;
    for (const article of articles) {
        const full = [article.title, ...(article.aliases || [])].map(spaced);
        const parts = article.character ? spaced(article.title).trim().split(' ').filter(word => word.length > 2 && holders.get(word) === 1).map(spaced) : [];
        for (const name of [...full, ...parts]) {
            const at = name.trim() ? title.indexOf(name) : -1;
            if (at >= 0 && (!named || at < named.at || (at === named.at && name.length > named.length))) named = { article, at, length: name.length };
        }
    }
    if (named) return named.article;
    const quote = spaced(note.quote).trim();
    return (quote.length >= SHARED_QUOTE && articles.find(article => (article.paragraphs || []).some(paragraph => {
        const other = spaced(paragraph.quote).trim();
        return other.length >= SHARED_QUOTE && (other.includes(quote.slice(0, SHARED_QUOTE)) || quote.includes(other.slice(0, SHARED_QUOTE)));
    }))) || null;
}

export function wikiLinks(groups) {
    const entries = groups.flatMap((group, category) => group.articles.map(article =>
        ({ ...article, category, links: new Map() })));
    const titles = new Map(entries.map((item, i) => [wikiKey(item.title), i]));
    const names = entries.map(e => e.title).sort((a, b) => b.length - a.length).map(escaped);
    const pattern = new RegExp('\\[\\[([^\\[\\]\\n|]+)(?:\\|([^\\[\\]\\n]+))?\\]\\]|(?<![\\p{L}\\p{N}_])(' +
        names.join('|') + ')(?![\\p{L}\\p{N}_])', 'giu');
    const citations = new Map();
    for (const [i, entry] of entries.entries()) {
        entry.id = i;
        entry.paragraphs = entry.paragraphs.map(p => {
            if (!citations.has(p.source)) citations.set(p.source, new Set());
            citations.get(p.source).add(i);
            const parts = [];
            let start = 0;
            for (const match of p.text.matchAll(pattern)) {
                const target = titles.get(wikiKey(match[1] || match[3]));
                const text = match[2] || match[1] || match[3];
                if (match.index > start) parts.push({ text: p.text.slice(start, match.index) });
                if (target === undefined || target === i) parts.push({ text });
                else {
                    parts.push({ text, target });
                    entry.links.set(target, 'out');
                    if (!entries[target].links.has(i)) entries[target].links.set(i, 'in');
                }
                start = match.index + match[0].length;
            }
            if (start < p.text.length) parts.push({ text: p.text.slice(start) });
            return { ...p, parts };
        });
    }
    // A shared citation is distinct from a claim that the two subjects interact.
    for (const [source, ids] of citations) {
        for (const i of ids) for (const j of ids) {
            if (i !== j && !entries[i].links.has(j)) entries[i].links.set(j, source);
        }
    }
    return entries;
}
