// Resolve links strictly within one validated version. Older articles without
// markup get the same navigation from whole-name mentions in their prose.
export const wikiKey = text => text.normalize('NFC').trim().toLowerCase().replace(/\u0307/g, '');
const escaped = text => text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&').replace(/[iİ]/g, '[iİ]');

/** The words a reader sees where an article text is shown without navigation. */
export const plainWikiText = text => String(text || '').replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu, (_, title, alias) => alias || title).replace(/`/gu, '');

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
