'use strict';

// Follows a series from its first volume to its last. Books are reviewed side by side, so what a later volume does with
// an earlier detail is only visible here: this pass reads every note and wiki paragraph of the volumes in order.

const { clean, stripWikiMarkup } = require('../../../utils/text');
const { t } = require('../../../utils/locale');
const { compareWikiPos } = require('../../../../../reader-core/wiki-filter.js');
const { DEFAULT_LANGUAGE, buildSeriesPrompt, SERIES_MORE_PROMPT } = require('./prompts');
const { refKey, wikiReference } = require('./edition-links.service');

const FALLBACK_LIMIT = 90_000;
const MAX_LIMIT = 200_000; // One long read finds far fewer links than a few shorter ones (8 volumes: 11 against 63).
const MAX_LINKS = 240;
const MAX_THREADS = 40;
const MAX_OPEN = 80;

const list = value => (Array.isArray(value) ? value : []);
const text = (value, max) => (typeof value === 'string' && value.trim() && value.length <= max ? clean(value) : null);

/** New text per call, in characters. What is remembered from earlier calls may take as much again. */
function seriesLimitFor(contextWindow) {
    return Number.isFinite(contextWindow) && contextWindow > 0 ? Math.min(MAX_LIMIT, contextWindow) : FALLBACK_LIMIT;
}

/** A volume's notes and wiki paragraphs in reading order: [id, subject, text]. `at` finds the place behind an id.
 * A book mapped from its own saved wiki has no notes; each article counts from where it first appears. */
function volumePassages(doc, book, at) {
    const items = [];
    for (const [note, n] of list(doc.notes).entries()) {
        if (!n.exercise) items.push({ id: `B${book}N${note}`, subject: n.title, text: n.text, pos: n.pos, ref: { book, note } });
    }
    let count = 0;
    for (const group of list(doc.wikiGroups)) for (const article of list(group.articles)) for (const paragraph of list(article.paragraphs)) {
        const id = `B${book}P${count++}`;
        if (paragraph.text && paragraph.quote && paragraph.source) items.push({ id, subject: article.title, text: paragraph.text, pos: paragraph.pos, paragraph });
    }
    for (const [i, entry] of list(doc.wikiEntries).entries()) {
        const said = stripWikiMarkup(entry.paragraphs?.[0]?.text || entry.excerpt || '');
        if (said && (!entry.bookId || entry.bookId === doc.id)) {
            items.push({ id: `B${book}W${i}`, subject: entry.title, text: said, pos: entry.pos, ref: wikiReference(book, entry) });
        }
    }
    for (const item of items) at.set(item.id, { ...item, book });
    return items.sort((a, b) => compareWikiPos(a.pos, b.pos)).map(({ id, subject, text: said }) => [id, subject, clean(said)]);
}

/** Volumes in order, cut into calls of at most `limit` characters. */
function seriesParts(volumes, limit) {
    const parts = [];
    let part = [], size = 0;
    for (const { passages, ...volume } of volumes) {
        let open = null;
        for (const passage of passages) {
            const length = JSON.stringify(passage).length + 1;
            if (size && size + length > limit) { parts.push(part); part = []; size = 0; open = null; }
            if (!open) part.push(open = { ...volume, passages: [] });
            open.passages.push(passage);
            size += length;
        }
    }
    if (part.length) parts.push(part);
    return parts;
}

/** What a later call remembers: every concept note of the stretches already read, and the paragraphs left open.
 * Beyond `limit` characters the oldest notes keep only their title. */
function earlierPassages(read, open, at, limit) {
    const watched = new Map(open.map(({ id, watch }) => [id, watch]));
    let size = 0;
    return read.filter(id => at.get(id).ref || watched.has(id)).reverse().map(id => {
        const { subject, text: said } = at.get(id);
        if (watched.has(id)) return [id, subject, clean(said), watched.get(id)];
        size += said.length;
        return size > limit ? [id, subject] : [id, subject, clean(said)];
    }).reverse();
}

async function followOne({ series, documents, graph, ask, limit, language, report }) {
    const order = new Map(series.books.map(member => [member.book, member.order]));
    const at = new Map();
    const volumes = series.books.map(({ book, order: volume }) => ({
        volume, title: documents[book].title, passages: volumePassages(documents[book], book, at)
    })).filter(volume => volume.passages.length);
    if (volumes.length < 2) return true;

    const sameWork = new Set(list(graph.editionPairs).filter(pair => pair.sameWork).map(pair => [...pair.books].sort().join('/')));
    const ids = new Map([...at].flatMap(([id, { ref }]) => (ref ? [[refKey(ref), id]] : [])));
    const idOf = side => ids.get(refKey(side));
    const known = graph.links.map(({ from, to }) => [idOf(from), idOf(to)]).filter(([from, to]) => from && to);
    const themes = list(graph.themes);
    const threads = new Map(themes.flatMap((theme, i) => (theme.refs.every(idOf)
        ? [['T' + i, { theme, changed: false, title: theme.title, summary: theme.summary, refs: theme.refs.map(idOf) }]] : [])));
    const links = new Map(), labels = new Map();
    const pairOf = (a, b) => [a, b].sort().join('/');
    for (const pair of known) links.set(pairOf(...pair), null);

    let open = [], complete = true;
    const read = [];
    const parts = seriesParts(volumes, limit);
    for (const [i, part] of parts.entries()) {
        report?.({ series: series.name, part: i + 1, parts: parts.length });
        const last = i === parts.length - 1;
        const found = await ask(buildSeriesPrompt({
            language, last,
            payload: {
                series: series.name,
                volumes: part,
                ...(read.length ? { earlier: earlierPassages(read, open, at, limit) } : {}),
                known: known.concat([...links.values()].filter(Boolean).map(({ from, to }) => [from, to])),
                threads: [...threads].map(([id, { title, summary, refs }]) => ({ id, title, summary, refs }))
            }
        }), data => (Array.isArray(data?.links) && Array.isArray(data?.threads) ? data : null), {
            // Everything needed is in the question. With the book tools at hand a small model spends itself on looking things up.
            label: `[${series.name} · ${t('server.callSeries', { part: i + 1, parts: parts.length })}]`, tools: false
        }, { more: SERIES_MORE_PROMPT });
        read.push(...part.flatMap(volume => volume.passages.map(([id]) => id)));
        if (!found) { complete = false; continue; }

        for (const [id, label] of Object.entries(found.labels || {})) if (at.has(id) && text(label, 140)) labels.set(id, text(label, 140));
        for (const link of found.links.slice(0, MAX_LINKS)) {
            const from = at.get(link?.from), to = at.get(link?.to), why = text(link?.why, 600);
            if (!from || !to || from.book === to.book || !why) continue;
            if (sameWork.has([documents[from.book].id, documents[to.book].id].sort().join('/'))) continue;
            const pair = pairOf(from.id, to.id);
            if (!links.has(pair)) links.set(pair, { from: from.id, to: to.id, relation: text(link.relation, 100), why });
        }
        for (const [n, raw] of found.threads.slice(0, MAX_THREADS).entries()) {
            const refs = list(raw?.refs).filter(id => at.has(id));
            const title = text(raw?.title, 100), summary = text(raw?.summary, 420);
            // The same title, or half its steps in a listed storyline: the same storyline.
            const listed = threads.get(raw?.id);
            const before = listed || [...threads.values()].find(thread => refs.length
                && (thread.title === title || refs.filter(id => thread.refs.includes(id)).length * 2 >= refs.length));
            if (before) {
                const added = refs.filter(id => !before.refs.includes(id));
                if (!added.length) continue;
                before.refs.push(...new Set(added));
                before.changed = true;
                if (listed && summary) before.summary = summary;
            } else if (title && summary && new Set(refs.map(id => at.get(id).book)).size > 1) {
                threads.set(`S${i}_${n}`, { changed: true, title, summary, refs: [...new Set(refs)] });
            }
        }
        const seen = new Set();
        open = last ? [] : [...open, ...list(found.open)].flatMap(item => {
            const id = item?.id, watch = text(item?.watch, 300);
            if (!watch || !at.has(id) || seen.has(id)) return [];
            seen.add(id);
            return [{ id, watch }];
        }).slice(-MAX_OPEN);
    }

    // A wiki paragraph that carries a link becomes a note of its book, with the passage it was checked against.
    const place = id => {
        const { book, ref, paragraph, subject } = at.get(id);
        if (ref) return ref;
        const notes = documents[book].notes ||= [];
        let note = notes.findIndex(n => !n.exercise && n.source === paragraph.source && n.quote === paragraph.quote);
        if (note < 0) {
            note = notes.push({
                title: labels.get(id) || subject, text: clean(paragraph.text), quote: paragraph.quote, source: paragraph.source, wikiArticle: subject,
                ...(paragraph.pos ? { pos: paragraph.pos } : {}), ...(paragraph.page ? { page: paragraph.page } : {})
            }) - 1;
        }
        return at.get(id).ref = { book, note };
    };
    const placed = new Set(graph.links.map(link => pairOf(refKey(link.from), refKey(link.to))));
    for (const link of links.values()) {
        if (!link) continue;
        const from = place(link.from), to = place(link.to), pair = pairOf(refKey(from), refKey(to));
        if (placed.has(pair)) continue;
        placed.add(pair);
        graph.links.push({ from, to, ...(link.relation ? { relation: link.relation } : {}), why: link.why });
    }
    const told = [];
    for (const { theme, changed, title, summary, refs } of threads.values()) {
        if (!changed) continue;
        const steps = refs.map(id => ({ side: place(id), pos: at.get(id).pos }))
            .sort((a, b) => order.get(a.side.book) - order.get(b.side.book) || compareWikiPos(a.pos, b.pos));
        const sides = [...new Map(steps.map(({ side }) => [refKey(side), side])).values()];
        const next = { ...theme, title, summary, refs: sides, books: [...new Set(sides.map(side => side.book))] };
        if (theme) themes[themes.indexOf(theme)] = next;
        else told.push(next);
    }
    if (themes.length || told.length) graph.themes = [...themes, ...told];
    return complete;
}

/** Adds the links and storylines that run across the volumes of each series, novels and textbooks alike; only series with something new are read.
 * An unusable answer costs only its own part. Returns the names of the series that miss one. */
async function followSeries({ documents, graph, ask, changedIds = new Set(), limit = FALLBACK_LIMIT, language = DEFAULT_LANGUAGE, report }) {
    const missing = [];
    for (const series of list(graph.series)) {
        const books = series.books.filter(({ book }) => documents[book] && !documents[book].duplicateOf);
        if (books.length < 2 || (graph.mode !== 'full' && !books.some(({ book }) => changedIds.has(documents[book].id)))) continue;
        if (!await followOne({ series: { ...series, books }, documents, graph, ask, limit, language, report })) missing.push(series.name);
    }
    return missing;
}

module.exports = { followSeries, seriesLimitFor, seriesParts };
