'use strict';
// Measures the saved library maps of a user against each other, to see whether a changed prompt made them better.
//   node local/scripts/compare-maps.js <reader.db | map.json> [uid]
// Numbers cannot tell whether a link is true: the links between subjects are printed in full, to be read.

const fs = require('node:fs');

const list = value => (Array.isArray(value) ? value : []);
const key = text => String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const share = (part, whole) => `${part} / ${whole}` + (whole ? ` (${Math.round(100 * part / whole)}%)` : '');

function measure(graph) {
    const docs = list(graph.documents), links = list(graph.links).filter(({ from, to }) => from?.book !== to?.book);
    const groupOf = new Map(list(graph.groups).flatMap(({ books }, i) => list(books).map(book => [book, i])));
    const entries = new Map(docs.map(doc => [doc.id, new Set(list(doc.wikiGroups).flatMap(({ articles }) => list(articles).map(({ title }) => key(title))))]));
    const topics = docs.filter(doc => !doc.duplicateOf).flatMap(doc => list(doc.topics).map(topic => ({ ...topic, book: doc.id })));
    const opens = ({ book, title, wikiArticle }) => entries.get(book)?.has(key(wikiArticle)) || entries.get(book)?.has(key(title));
    const nameOf = side => `${docs[side.book]?.title || '?'}: ${docs[side.book]?.notes?.[side.note]?.title || side.wikiTitle || '–'}`;
    const across = links.filter(({ from, to }) => groupOf.get(from.book) !== groupOf.get(to.book));
    return {
        numbers: {
            model: graph.model || '–',
            books: docs.length,
            concepts: docs.reduce((n, doc) => n + list(doc.notes).length, 0),
            'topics that open a wiki entry': share(topics.filter(opens).length, topics.length),
            'links between books': links.length,
            'links between subjects': across.length,
            'books without any link': docs.filter((_, i) => !links.some(({ from, to }) => from.book === i || to.book === i)).length,
            'themes over several books': list(graph.themes).filter(({ refs }) => new Set(list(refs).map(({ book }) => book)).size > 1).length
        },
        across: across.map(link => `${nameOf(link.from)} — ${link.relation || ''} → ${nameOf(link.to)}\n      ${link.why || ''}`)
    };
}

function mapsIn(file, uid) {
    if (file.endsWith('.json')) {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return [data.map?.graph || data.graph || data];
    }
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        const users = db.prepare('SELECT DISTINCT uid FROM library_map_versions').all().map(row => row.uid);
        const who = uid || (users.length === 1 ? users[0] : null);
        if (!who) throw new Error(`Name one of the ${users.length} users: ${users.join(', ')}`);
        return db.prepare('SELECT graph FROM library_map_versions WHERE uid = ? ORDER BY created').all(who).map(({ graph }) => JSON.parse(graph));
    } finally { db.close(); }
}

if (require.main === module) {
    const [file, uid] = process.argv.slice(2);
    if (!file) { console.error('node local/scripts/compare-maps.js <reader.db | map.json> [uid]'); process.exit(1); }
    const maps = mapsIn(file, uid);
    const measured = maps.map(measure), titles = maps.map(({ created }) => (created ? new Date(created).toISOString().slice(0, 16).replace('T', ' ') : 'map'));
    console.table(Object.fromEntries(Object.keys(measured[0]?.numbers || {}).map(row => [row, Object.fromEntries(measured.map(({ numbers }, i) => [`${i + 1}. ${titles[i]}`, numbers[row]]))])));
    measured.forEach(({ across }, i) => {
        console.log(`\n${i + 1}. ${titles[i]}: links between subjects`);
        for (const line of across) console.log('  - ' + line);
    });
}

module.exports = { measure };
