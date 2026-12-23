'use strict';

const { clean, foldTurkish } = require('../../../utils/text');
const { t } = require('../../../utils/locale');
const {
    DEFAULT_LANGUAGE,
    EDITION_INSTRUCTION: editionInstruction,
    buildEditionComparePrompt
} = require('./prompts');

function wikiReference(book, entry) {
    return {
        book,
        wikiId: entry.wikiId,
        wikiEntryId: entry.id,
        articleIndex: entry.articleIndex,
        wikiTitle: entry.title,
        page: entry.page || null,
        ...(entry.pos ? { pos: entry.pos } : {})
    };
}

function refKey(ref) {
    if (ref.wikiEntryId) return `${ref.book}:W:${ref.wikiEntryId}`;
    if (ref.note != null) return `${ref.book}:N:${ref.note}`;
    return `${ref.book}:B`;
}

function editionCandidates(documents, proposals, links, previous) {
    const candidates = new Map();
    const index = new Map(documents.map((doc, i) => [doc.id, i]));
    function add(a, b, cached) {
        if (!documents[a]?.id || !documents[b]?.id || a === b) return;
        if (documents[a].duplicateOf || documents[b].duplicateOf) return;
        const books = [a, b].sort((i, j) => documents[i].id.localeCompare(documents[j].id));
        const key = books.join('/');
        if (!candidates.has(key)) candidates.set(key, { books, cached });
    }
    for (const pair of previous || []) add(index.get(pair.books[0]), index.get(pair.books[1]), pair);
    for (const pair of Array.isArray(proposals) ? proposals : []) {
        if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(id => typeof id === 'string' && /^B\d+$/.test(id))) continue;
        add(Number(pair[0].slice(1)), Number(pair[1].slice(1)));
    }
    // Older maps recorded this only as a free-form relationship. The model
    // still has to confirm the work before any new links are accepted.
    for (const link of links) {
        if (/\b(ceviri\w*|ayni eser\w*|ayni kitab\w*|translation\w*|same work)\b/.test(foldTurkish(link.relation))) {
            add(link.from.book, link.to.book);
        }
    }
    return [...candidates.values()];
}

function inventory(doc, book, prefix, refs) {
    const items = [];
    function add(ref, title, text, quote) {
        if (!title || (!text && !quote)) return;
        const id = prefix + items.length;
        refs.set(id, ref);
        items.push({ id, title, text: clean(text).slice(0, 500), quote: clean(quote).slice(0, 160) });
    }
    for (const [note, n] of (doc.notes || []).entries()) {
        if (!n.exercise) add({ book, note }, n.title, n.text, n.quote);
    }
    for (const w of doc.wikiEntries || []) {
        add(wikiReference(book, w), w.title, w.excerpt, w.quote);
    }
    return items;
}

function validateAlignment(data, left, right) {
    if (data?.sameWork === false) return { sameWork: false, matches: [] };
    if (data?.sameWork !== true || !Array.isArray(data.matches) || !Array.isArray(data.unmatched)) return null;
    const fromIds = new Set(left.map(n => n.id));
    const toIds = new Set(right.map(n => n.id));
    const covered = new Set();
    for (const match of data.matches) {
        if (!Array.isArray(match)) return null;
        const [from, to, why] = match;
        if (!fromIds.has(from) || !toIds.has(to) || typeof why !== 'string' || !why.trim() || why.length > 480) return null;
        covered.add(from);
        covered.add(to);
    }
    for (const id of data.unmatched) {
        if (covered.has(id) || (!fromIds.has(id) && !toIds.has(id))) return null;
        covered.add(id);
    }
    return covered.size === left.length + right.length ? data : null;
}

async function compareEditions(titles, left, right, ask, language = DEFAULT_LANGUAGE) {
    // Bound the response as well as the input. Every item sees every opposite
    // batch, even when the chapter order changes between editions.
    const batchSize = 40;
    const matches = [];
    for (let i = 0; i < left.length; i += batchSize) {
        for (let j = 0; j < right.length; j += batchSize) {
            const a = left.slice(i, i + batchSize);
            const b = right.slice(j, j + batchSize);
            const prompt = buildEditionComparePrompt({
                titles,
                left: a,
                right: b,
                isFollowup: Boolean(i || j),
                language
            });
            const result = await ask(prompt, data => {
                if ((i || j) && !data?.sameWork) return null;
                return validateAlignment(data, a, b);
            }, { label: `[${t('server.callEditions')}]` });
            if (!result.sameWork) return result;
            matches.push(...result.matches);
        }
    }
    return { sameWork: true, matches };
}

// Rank passages by co-occurrence across the entire bounded text. An earlier
// mention (for example in an introduction) must not mask an endnote.
function findPassages(sources, terms) {
    const queries = [...new Set(terms.map(term => foldTurkish(term.trim())).filter(Boolean))];
    if (!queries.length) return [];
    const hits = [];
    for (const { id, text, folded } of sources) {
        for (const query of queries) {
            for (let at = folded.indexOf(query); at >= 0; at = folded.indexOf(query, at + 200)) {
                const start = Math.max(0, at - 450);
                const window = folded.slice(start, at + 550);
                const score = queries.filter(term => window.includes(term)).length;
                if (hits.length === 4 && score <= hits.at(-1).score) continue;
                const near = hits.findIndex(h => h.id === id && Math.abs(h.at - at) < 450);
                if (near >= 0 && hits[near].score >= score) continue;
                if (near >= 0) hits.splice(near, 1);
                hits.push({ id, at, score, text: text.slice(start, at + 550) });
                hits.sort((x, y) => y.score - x.score);
                if (hits.length > 4) hits.pop();
            }
        }
    }
    return hits.map(({ id, text }) => ({ id, text }));
}

async function findCounterparts(doc, batch, sources, ask, notesFrom, language) {
    const searches = await ask([
        'Bu kavramların diğer baskıdaki karşılığını aramak için her kimliğe hedef kitabın özgün dilinde 1–3 kısa, ayırt edici arama ifadesi ver. Aynı pasajda birlikte geçebilecek özel isimleri, özgün terimleri ve sözcük köklerini tercih et.',
        'Kaynak baskıya özgü önsöz gibi ekler için boş dizi ver. Biçim {"searches":{"A1":["terim","özel isim"]}}',
        JSON.stringify({ target: doc.title, languageSamples: doc.notes.slice(0, 3).map(n => n.quote), items: batch })
    ].join('\n'), data => batch.every(n => Array.isArray(data?.searches?.[n.id])) ? data.searches : null);
    const requests = batch.flatMap(item => {
        const terms = searches[item.id].filter(t => typeof t === 'string' && t.trim() && t.length <= 80).slice(0, 3);
        const hits = findPassages(sources, terms);
        return hits.length ? [{ item, hits }] : [];
    });
    if (!requests.length) return [];
    return ask([
        'Her kimlik için yalnız o kimliğin hedef kitaptaki hits pasajlarını kullan. Aynı somut sav veya örneği doğruluyorsa hedef kitaptan bir kavram notu ve eşleşme gerekçesi yaz. Karşılık yoksa null ver.',
        `Her notta source pasaj kimliği, quote o pasajdan kesintisiz 6–120 karakterlik birebir alıntı, title kısa başlık, text açıklama, why ortak içeriği belirten kısa cümle olsun. title, text ve why alanlarını ${language} yaz.`,
        'Biçim {"notes":{"A1":{"title":"...","text":"...","source":"C2","quote":"...","why":"..."},"A2":null}}',
        JSON.stringify({ target: doc.title, requests })
    ].join('\n'), data => {
        const checked = [];
        for (const { item, hits } of requests) {
            const raw = data?.notes?.[item.id];
            if (raw === null) continue;
            const [note] = notesFrom({ notes: [raw] }, hits);
            if (!note || typeof raw.why !== 'string' || !raw.why.trim() || raw.why.length > 480) return null;
            checked.push({ id: item.id, note, why: clean(raw.why) });
        }
        return checked;
    });
}

// A concept may have been omitted from the opposite edition's summary.
// Search its bounded sources, then validate a verbatim quote before adding a note.
async function completeMissing({ documents, a, b, left, right, refs, matches, ask, evidence, language }) {
    const covered = new Set(matches.flatMap(([from, to]) => [from, to]));
    for (const [book, opposite] of [[b, left], [a, right]]) {
        const doc = documents[book];
        const items = opposite.filter(item => !covered.has(item.id));
        if (!items.length || !doc.read || doc.reusedWiki) continue;
        const sources = (await evidence.loadSources(doc)).map(s => ({ ...s, folded: foldTurkish(s.text) }));
        for (let i = 0; i < items.length; i += 10) {
            const batch = items.slice(i, i + 10);
            const notes = await findCounterparts(doc, batch, sources, ask, evidence.notesFrom, language);
            for (const { id, note, why } of notes) {
                let index = doc.notes.findIndex(n => !n.exercise && n.source === note.source && n.quote === note.quote);
                if (index < 0) index = doc.notes.push(note) - 1;
                const other = 'found:' + id;
                refs.set(other, { book, note: index });
                matches.push([id, other, why]);
            }
        }
    }
}

async function alignEditions({ documents, graph, previous, ask, evidence, changedIds, language = DEFAULT_LANGUAGE }) {
    const pairs = editionCandidates(documents, graph.editionPairs, graph.links, previous);
    delete graph.editionPairs;
    if (!pairs.length) return;
    graph.editionPairs = [];
    const linkKey = (a, b) => [refKey(a), refKey(b)].sort().join('/');
    for (const { books: [a, b], cached } of pairs) {
        if (cached && graph.mode !== 'full' && !cached.books.some(id => changedIds.has(id))) {
            graph.editionPairs.push(cached);
            continue;
        }
        const refs = new Map();
        const left = inventory(documents[a], a, 'A', refs);
        const right = inventory(documents[b], b, 'B', refs);
        if (!left.length || !right.length) continue;
        const titles = [documents[a].title, documents[b].title];
        const result = await compareEditions(titles, left, right, ask, language);
        graph.editionPairs.push({ books: [documents[a].id, documents[b].id], sameWork: result.sameWork });
        if (result.sameWork && evidence) {
            await completeMissing({ documents, a, b, left, right, refs, matches: result.matches, ask, evidence, language });
        }
        const inPair = link => (link.from.book === a && link.to.book === b) || (link.from.book === b && link.to.book === a);
        graph.links = graph.links.filter(link => !link.editionMatch || !inPair(link));
        const known = new Set(graph.links.filter(inPair).map(link => linkKey(link.from, link.to)));
        for (const [source, target, why] of result.matches) {
            const from = refs.get(source), to = refs.get(target);
            if (from.wikiEntryId && from.wikiEntryId === to.wikiEntryId) continue;
            const key = linkKey(from, to);
            if (known.has(key)) continue;
            known.add(key);
            graph.links.push({ from, to, editionMatch: true, relation: language === 'English' ? 'Counterpart in the same work' : 'Aynı eserde karşılığı', why: clean(why) });
        }
    }
}

module.exports = { alignEditions, editionInstruction, wikiReference, refKey };
