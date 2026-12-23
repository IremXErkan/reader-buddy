'use strict';
// Structured book classifier, evidence-backed reviewer, and incremental library atlas synthesizer.
// The model proposes searches over already-bounded sources; only Reader executes them.

const { isDeepStrictEqual } = require('node:util');
const { webSearch } = require('../chat/tools-web.service');
const { isStructuralHeading } = require('../../../../../reader-core/wiki-sources.js');
const { httpError } = require('../../../utils/http-error');
const { textKey, t } = require('../../../utils/locale');
const { clean, sha256, readJsonObject } = require('../../../utils/text');
const { alignEditions, editionInstruction, wikiReference, refKey } = require('./edition-links.service');
const { followSeries } = require('./series-threads.service');
const {
    PROMPT_SCHEMA_VERSION,
    DEFAULT_LANGUAGE,
    normalizeLanguage,
    buildClassifyPrompt,
    buildUnifiedChunkPrompt,
    RESUME_PROMPT,
    EMPTY_PROMPT,
    buildRepairPrompt,
    buildWeavePrompt,
    buildSynthesisPrompt,
    buildCritiquePrompt,
    buildIncrementalSynthesisPrompt,
    buildVisualMapPrompt
} = require('./prompts');
const {
    computeParagraphPos,
    wikiGroupsFrom,
    mergeModularGroups,
    tagEvidencePassages,
    resolveTaggedCitation,
    excerptForPassage
} = require('./wiki.service');
const { compareWikiPos, earliestWikiPos, filterLibraryMapForSpoilers } = require('../../../../../reader-core/wiki-filter.js');

const DEFAULT_CHUNK_LIMIT = 60000;
const MIN_DYNAMIC_CHUNK_LIMIT = 20000;
const LINEAR_PIVOT_TOKENS = 200000;
const PIVOT_CHUNK_CHARS = 90000;
const COMFORTABLE_CHUNK_CHARS = 200000;
const MAX_TRANSPORT_CHUNK_LIMIT = 1000000;
const GENERAL_CULTURE_TITLE = 'Genel kültür';
// Length is no reason to throw away what the model wrote.
const valid = v => typeof v === 'string' && !!v.trim();
const list = value => (Array.isArray(value) ? value : []);

/** Sublinear, future-proof character chunk budget derived dynamically from Pi's model limits:
 * - Up to 200K context tokens: linear ~0.45 chars/token (128K -> 60K, 200K -> 90K).
 * - Above 200K context tokens: square-root diminishing returns (500K -> 140K, 1M -> 200K, 5M -> 450K)
 *   so multi-million-token models scale smoothly without exploding single prompts.
 * - Bounded by output token capacity (maxTokens * 20 chars) and optional READER_LIBRARY_MAX_CHUNK_CHARS.
 * - Falls back to 60K when contextWindow is unknown. */
function chunkLimitForModelLimits(limits = null, { maxChunkChars = null } = {}) {
    const contextWindow = typeof limits === 'number' ? limits : limits?.contextWindow;
    const maxTokens = typeof limits === 'object' && limits ? limits.maxTokens : null;
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) return DEFAULT_CHUNK_LIMIT;

    // Longer stretches give fewer calls but also fewer cards per page, so growth slows down beyond 200K.
    const linear = Math.min(contextWindow * 0.6, COMFORTABLE_CHUNK_CHARS);
    const raw = contextWindow <= LINEAR_PIVOT_TOKENS
        ? linear
        : Math.max(linear, PIVOT_CHUNK_CHARS * Math.sqrt(contextWindow / LINEAR_PIVOT_TOKENS));
    let budget = Math.round(raw / 10000) * 10000;

    if (Number.isFinite(maxTokens) && maxTokens > 0) {
        const outputCap = Math.max(MIN_DYNAMIC_CHUNK_LIMIT, Math.floor((maxTokens * 20) / 10000) * 10000);
        budget = Math.min(budget, outputCap);
    }

    const envCap = Number(process.env.READER_LIBRARY_MAX_CHUNK_CHARS);
    const hardCap = Number.isFinite(maxChunkChars) && maxChunkChars >= MIN_DYNAMIC_CHUNK_LIMIT
        ? Math.floor(maxChunkChars)
        : (Number.isFinite(envCap) && envCap >= MIN_DYNAMIC_CHUNK_LIMIT ? Math.floor(envCap) : MAX_TRANSPORT_CHUNK_LIMIT);

    return Math.max(MIN_DYNAMIC_CHUNK_LIMIT, Math.min(hardCap, budget));
}

function isContextLimitError(err) {
    if (!err) return false;
    if (err.statusCode === 413) return true;
    if (err.statusCode && [400, 401, 403, 404, 409, 422, 429, 503, 504].includes(err.statusCode)) return false;
    return /context.?length|too long|maximum context|token limit|payload too large|request too large/i.test(String(err.message || ''));
}

function isAdaptiveSplitError(err) {
    if (!err) return false;
    if (err.statusCode === 422 || err.statusCode === 504 || err.statusCode === 413) return true;
    if (err.statusCode && [400, 401, 403, 404, 409, 429, 503].includes(err.statusCode)) return false;
    return /context.?length|too long|maximum context|token limit|payload too large|request too large|timed out|timeout/i.test(String(err.message || ''));
}

const wordsKey = text => clean(String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' '));

const beginOf = ({ meta }) => (meta && !meta.pdf && meta.sectionStartChar) || 0;
/** The characters `start` to `end` of a page or chapter, with their own place in the book. */
function sliceOf({ id, text, meta }, start, end) {
    const own = meta && !meta.pdf ? {
        ...meta,
        startChar: (meta.startChar || 0) + start,
        sectionStartChar: (meta.sectionStartChar || 0) + start,
        sectionRatio: ((meta.sectionStartChar || 0) + start) / Math.max(1, meta.sectionLength || text.length)
    } : meta;
    return { id, text: text.slice(start, end), ...(own ? { meta: own } : {}) };
}

// Split, never sample. Long chapters retain the chapter reference AND accurate intra-chapter offsets on every slice.
function chunks(sources, limit = DEFAULT_CHUNK_LIMIT) {
    const maxChars = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_CHUNK_LIMIT;
    const maxItems = Math.max(100, Math.round(maxChars / 600));
    const batches = [];
    let batch = [], size = 0;
    for (const source of sources) {
        const { text } = source;
        for (let i = 0; i < text.length;) {
            let end = Math.min(i + maxChars, text.length);
            if (end < text.length) {
                const space = text.lastIndexOf(' ', end - 1);
                if (space > i + maxChars / 2) end = space + 1;
                if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
            }
            if (size + end - i > maxChars || batch.length >= maxItems) {
                batches.push(batch);
                batch = [];
                size = 0;
            }
            batch.push(sliceOf(source, i, end));
            size += end - i;
            i = end;
        }
    }
    if (batch.length) batches.push(batch);
    return batches;
}

/** Where a stretch begins and ends in its book, and a mark of its text. */
const stretchOf = evidence => ({
    from: [evidence[0].id, beginOf(evidence[0])], to: [evidence.at(-1).id, beginOf(evidence.at(-1)) + evidence.at(-1).text.length],
    text: sha256(evidence.map(({ text }) => text).join('\n')).slice(0, 16)
});

/** The stretches a book was read in ({ key, evidence }), from what its reading noted (`kept`). A book that was read before
 *  they were noted, or whose text is another one by now, is cut anew by `limit`. */
function stretchesOf(sources, kept, limit) {
    const place = new Map(sources.map(({ id }, i) => [id, i]));
    const found = list(kept).map(({ key, from, to, text }) => {
        const evidence = sources.slice(place.get(from[0]), (place.get(to[0]) ?? -1) + 1).map(source =>
            sliceOf(source, source.id === from[0] ? from[1] : 0, source.id === to[0] ? to[1] : source.text.length));
        return evidence.length && stretchOf(evidence).text === text ? { key, evidence } : null;
    });
    if (found.length && found.every(Boolean)) return found;
    return chunks(sources, limit).map(evidence => {
        const { from, to, text } = stretchOf(evidence);
        return { key: `${from.join('@')}-${to.join('@')}-${text}`, evidence };
    });
}

const NO_PASSAGE = '"source" does not name a passage of this book';

/** Verified note cards. `reject(problem, entry)` hears about each entry that is left out. */
function notesFrom(data, sources, tagIndex = null, reject = () => {}) {
    const rawItems = Array.isArray(data) ? data : list(data?.notes);
    return rawItems.flatMap(note => {
        const textVal = [note?.text, note?.summary].find(valid);
        if (!valid(note?.title) || !textVal) {
            if (valid(note?.title) || textVal) reject(textVal ? 'no "title"' : 'no "summary"', note);
            return [];
        }
        const hit = resolveTaggedCitation(sources, tagIndex, note.source, note.quote);
        const quote = hit && (hit.tagged ? excerptForPassage(hit.passageText) : hit.quote);
        if (!quote) { reject(NO_PASSAGE, note); return []; }
        const pos = hit.source.meta ? computeParagraphPos(hit.source, hit.offset) : undefined;
        return [{
            title: clean(note.title),
            text: clean(textVal),
            quote,
            source: hit.source.id,
            ...(valid(note.kind) ? { kind: clean(note.kind) } : {}),
            ...(valid(note.wikiArticle) ? { wikiArticle: clean(note.wikiArticle) } : {}),
            ...(pos ? { pos } : {})
        }];
    });
}

function rawLocalLinksFrom(rawLinks) {
    const out = [];
    for (const item of list(rawLinks)) {
        const [from, to] = [item?.from, item?.to].map(end => (valid(end) ? clean(end) : (Number.isInteger(end) ? end : null)));
        if (from == null || to == null || !(valid(item.relation) || valid(item.why))) continue;
        out.push({ from, to, relation: valid(item.relation) ? clean(item.relation) : '', why: valid(item.why) ? clean(item.why) : '' });
    }
    return out;
}

/** Links by title. A stretch's own cards (`count` from `first` on) come before the rest of the book. */
function resolveLocalLinks(rawLinks, noteList, first = 0, count = noteList.length) {
    if (!rawLinks.length || !noteList.length) return [];
    const byTitle = new Map(), byWords = new Map();
    const indices = noteList.map((_, i) => i);
    for (const i of [...indices.slice(first, first + count), ...indices]) {
        const title = clean(noteList[i].title).toLowerCase(), key = wordsKey(title);
        if (title && !byTitle.has(title)) byTitle.set(title, i);
        if (key && !byWords.has(key)) byWords.set(key, i);
    }
    const lookup = ref => {
        if (Number.isInteger(ref)) return ref >= 0 && ref < count ? first + ref : -1;
        return byTitle.get(clean(ref).toLowerCase()) ?? byWords.get(wordsKey(ref)) ?? -1;
    };
    const seen = new Set();
    const out = [];
    for (const { relation, why, ...ends } of rawLinks) {
        const from = lookup(ends.from), to = lookup(ends.to);
        const key = `${from}->${to}|${relation.toLowerCase()}`;
        if (from < 0 || to < 0 || from === to || seen.has(key)) continue;
        seen.add(key);
        out.push({ from, to, relation, why });
    }
    return out;
}

function themesFrom(rawThemes, sources, tagIndex = null, reject = () => {}) {
    const out = [];
    const seen = new Set();
    for (const item of list(rawThemes)) {
        const summary = valid(item?.summary) ? item.summary : (valid(item?.text) ? item.text : null);
        if (!valid(item?.title) || !summary) continue;
        const hit = resolveTaggedCitation(sources, tagIndex, item?.source, item?.quote);
        const quote = hit && (hit.tagged ? excerptForPassage(hit.passageText) : hit.quote);
        if (!quote) { reject(NO_PASSAGE, item); continue; }
        const key = clean(item.title).toLowerCase() + '|' + hit.source.id;
        if (seen.has(key)) continue;
        seen.add(key);
        const pos = hit.source.meta ? computeParagraphPos(hit.source, hit.offset) : undefined;
        out.push({
            title: clean(item.title),
            summary: clean(summary),
            source: hit.source.id,
            quote,
            ...(pos ? { pos } : {})
        });
    }
    return out;
}

function topicsFrom(rawTopics, sources, tagIndex = null, reject = () => {}) {
    const out = [];
    const seen = new Set();
    for (const item of list(rawTopics)) {
        if (!item || typeof item !== 'object') continue;
        if (!valid(item.title)) continue;
        const title = clean(item.title);
        const key = wordsKey(title);
        if (!key || isStructuralHeading(title) || seen.has(key)) continue;
        const hit = resolveTaggedCitation(sources, tagIndex, item?.source, item?.quote);
        const quote = hit && (hit.tagged ? excerptForPassage(hit.passageText) : hit.quote);
        if (!quote) { reject(NO_PASSAGE, item); continue; }
        const wikiArticle = valid(item.wikiArticle) ? clean(item.wikiArticle) : null;
        const pos = hit.source.meta ? computeParagraphPos(hit.source, hit.offset) : undefined;
        seen.add(key);
        out.push({
            title,
            source: hit.source.id,
            quote,
            ...(wikiArticle ? { wikiArticle } : {}),
            ...(pos ? { pos } : {})
        });
    }
    return out;
}

function buildTopicIndex(documents) {
    const courseMap = new Map();
    const generalBooks = [];
    const generalItems = [];
    const generalSeen = new Set();

    for (const doc of list(documents)) {
        if (!doc || doc.duplicateOf || doc.kind !== 'nonfiction') continue;
        const manualCourse = typeof doc.course === 'string' ? clean(doc.course).slice(0, 80) : '';
        const autoCourse = typeof doc.autoCourse === 'string' ? clean(doc.autoCourse).slice(0, 80) : '';
        const course = manualCourse || autoCourse;
        // Only older maps without a topic field need the concept fallback.
        const candidates = (Array.isArray(doc.topics) ? doc.topics : list(doc.notes))
            .filter(item => !item?.exercise && !isStructuralHeading(item?.title));
        if (!candidates.length) continue;

        const wikiTitles = new Map();
        for (const g of list(doc.wikiGroups)) {
            for (const a of list(g?.articles)) {
                const wk = wordsKey(a?.title);
                if (wk && !wikiTitles.has(wk)) wikiTitles.set(wk, a.title);
            }
        }
        for (const w of list(doc.wikiEntries)) {
            const wk = wordsKey(w?.title);
            if (wk && !wikiTitles.has(wk)) wikiTitles.set(wk, w.title);
        }
        const resolveWikiArticle = item => {
            if (valid(item?.wikiArticle)) return clean(item.wikiArticle);
            const wk = wordsKey(item?.title);
            return wk && wikiTitles.has(wk) ? wikiTitles.get(wk) : null;
        };

        if (course) {
            const ck = course.toLowerCase();
            if (!courseMap.has(ck)) {
                courseMap.set(ck, { title: course, isGeneral: false, books: [], items: [], _seen: new Set() });
            }
            const group = courseMap.get(ck);
            if (!group.books.includes(doc.id)) group.books.push(doc.id);
            for (const item of candidates) {
                const title = valid(item?.title) ? clean(item.title) : '';
                const key = wordsKey(title);
                if (!key || group._seen.has(key)) continue;
                group._seen.add(key);
                group.items.push({
                    title,
                    bookId: doc.id,
                    ...(item.source ? { source: item.source } : {}),
                    wikiArticle: resolveWikiArticle(item)
                });
            }
        } else {
            const picked = [];
            for (const item of candidates) {
                const title = valid(item?.title) ? clean(item.title) : '';
                const titleKey = wordsKey(title);
                const key = `${doc.id}|${titleKey}`;
                if (!titleKey || generalSeen.has(key)) continue;
                generalSeen.add(key);
                picked.push({
                    title,
                    bookId: doc.id,
                    ...(item.source ? { source: item.source } : {}),
                    wikiArticle: resolveWikiArticle(item)
                });
            }
            if (picked.length) {
                if (!generalBooks.includes(doc.id)) generalBooks.push(doc.id);
                generalItems.push(...picked);
            }
        }
    }

    const result = [...courseMap.values()].map(({ _seen, ...group }) => group).filter(g => g.items.length);
    if (generalItems.length) {
        result.push({
            title: GENERAL_CULTURE_TITLE,
            isGeneral: true,
            books: generalBooks,
            items: generalItems
        });
    }
    return result;
}

const MAX_RESUMES = 3;
const MAX_REPAIRS = 40;

/** Two answers of one shape: lists follow each other without repeats, single values stay as first given. */
function joinAnswers(a, b) {
    if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b.filter(item => !a.some(have => isDeepStrictEqual(have, item)))];
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return a ?? b;
    const out = { ...a };
    for (const [key, value] of Object.entries(b)) out[key] = Object.hasOwn(a, key) ? joinAnswers(a[key], value) : value;
    return out;
}

/** The lists of an answer by name, wherever a missing or extra bracket has put them. */
function listsIn(data, found = {}) {
    for (const [key, value] of Object.entries(data)) {
        if (Array.isArray(value)) found[key] = [...(found[key] || []), ...value];
        else if (value && typeof value === 'object') listsIn(value, found);
    }
    return found;
}

/** One question. While the answer stops before its end, the same conversation is asked for the rest.
 *  `filled`: the material always holds something, so an answer without a single entry is asked for once more
 *  (a small model now and then answers 200,000 characters with empty lists within seconds).
 *  `more`: asked once after a full answer, for what it has missed. */
async function ask(run, prompt, runMeta, { resume = true, expect = [], filled = false, more = null } = {}) {
    const answers = [];
    const unfinished = ({ cut, unclosed }) => cut || (unclosed && expect.some(key => !answers.some(({ data }) => data && Object.hasOwn(listsIn(data), key))));
    const empty = ({ data, broken }) => !broken.length && Object.values(listsIn(data)).every(entries => !entries.length);
    const followUp = raw => {
        const answer = readJsonObject(raw);
        answers.push(answer);
        if (unfinished(answer)) return resume && answers.length <= MAX_RESUMES ? RESUME_PROMPT : null;
        if (!answer.data) return null;
        if (empty(answer)) {
            if (!filled || answers.length > 1) return null;
            console.warn(`[wiki-structured] ${runMeta?.label || ''} came back empty, asked once more`);
            return EMPTY_PROMPT;
        }
        const question = more;
        more = null;
        return question;
    };
    const raw = await run(prompt, { ...runMeta, followUp });
    if (!answers.length) followUp(raw);
    return {
        data: answers.reduce((all, { data }) => joinAnswers(all, data), null),
        broken: answers.flatMap(({ broken }) => broken),
        cut: unfinished(answers.at(-1)),
        // In good order and without an entry, also when asked once more: the model finds nothing here.
        nothing: answers.every(answer => answer.data && !answer.error && !unfinished(answer) && empty(answer)
            && expect.some(key => Object.hasOwn(listsIn(answer.data), key))),
        error: answers.find(({ error }) => error)?.error
    };
}

const SECOND_LOOK = 'The previous response failed validation. Follow the JSON schema and copy exact passage tags in "source" (omit "quote" for tagged evidence).';

/** Everything usable in an answer is kept. `validate(data, reject, { cut })` returns null only when nothing is.
 *  With `repair`, the entries that could not be read or verified go back alone, without the book.
 *  `onNothing` gives the result when both times the answer was in order but empty. */
async function structured(run, prompt, validate, runMeta, { signal, onInvalid, onNothing, repair, ...asking } = {}) {
    const label = runMeta?.label ? ` ${runMeta.label}` : '';
    let reason = '', nothing = true;
    for (let i = 0; i < 2; i++) {
        signal?.throwIfAborted();
        const answer = await ask(run,
            (i ? SECOND_LOOK + '\n' : '') + prompt,
            runMeta, asking);
        nothing &&= answer.nothing;
        if (!answer.data) {
            reason = answer.error === 'empty' ? 'empty_response' : 'invalid_json: ' + answer.error;
            continue;
        }
        const rejected = answer.broken.map(({ place, text }) => ({ place, problem: 'not valid JSON', entry: text }));
        let result = validate(answer.data, (place, problem, entry) => rejected.push({ place, problem, entry }), answer);
        if (repair && rejected.length) {
            // What has arrived is kept even when this second look fails or is stopped.
            const fixed = await ask(run, repair(rejected.slice(0, MAX_REPAIRS)), runMeta).catch(() => null);
            if (fixed?.data) result = validate(joinAnswers(answer.data, fixed.data), () => {}, answer) || result;
        }
        if (result) {
            if (answer.cut || answer.error || rejected.length) {
                console.warn(`[wiki-structured]${label} kept with ${rejected.length} faulty entries${answer.cut ? ', cut off' : ''}${answer.error ? ` (${answer.error})` : ''}`);
            }
            return result;
        }
        reason = 'validation_failed';
    }
    if (nothing && onNothing) {
        console.warn(`[wiki-structured]${label} holds nothing to report`);
        return onNothing();
    }
    if (onInvalid) return onInvalid();
    console.warn(`[wiki-structured]${label} failed after 2 attempts (${reason})`);
    const err = httpError(422, t('server.answerRejected'));
    err.reason = reason.split(':')[0];
    throw err;
}

async function classifyBooks(books, run, { signal, readSample, searchWeb = webSearch, web = true } = {}) {
    const titles = books.map(({ title, metadata, headings }, i) => ({
        id: 'B' + i, title: clean(title).slice(0, 350), metadata, headings
    }));
    const kinds = new Map();
    async function classify(items, stage) {
        if (!items.length) return;
        const result = await structured(run, buildClassifyPrompt(items, stage), data => {
            const values = items.map(t => data?.kinds?.[t.id]);
            return values.every(k => ['fiction', 'nonfiction', 'unknown'].includes(k)) ? values : null;
        }, undefined, {
            signal,
            onInvalid() {
                if (stage === 'catalog') throw httpError(422, t('server.noKinds'));
                // Refinement must not discard earlier decisions. Only unknown IDs reach this stage.
                return null;
            }
        });
        if (result) items.forEach((t, i) => kinds.set(t.id, result[i]));
    }
    const unresolved = t => kinds.get(t.id) === 'unknown';
    await classify(titles, 'catalog');
    if (readSample) {
        const samples = [];
        for (const [i, item] of titles.entries()) {
            if (!unresolved(item)) continue;
            signal?.throwIfAborted();
            const sample = await readSample(books[i]);
            if (sample) samples.push({ ...item, sample });
        }
        await classify(samples, 'sample');
    }
    if (web) {
        // No model-provided queries. The only value crossing the search boundary
        // is a catalog title, never the author's name, TOC, sample or user ID.
        const pending = titles.filter((item, i) => unresolved(item) && item.title && item.title === clean(books[i].title) &&
            !/[@\\/]|\bwww\.|\.(?:pdf|epub|htmlz?|zip)$|\b(?:token|password|api[_-]?key)\s*[:=]|(?:\d[ .()_-]*){9}/iu.test(item.title));
        const queries = [...new Set(pending.map(t => t.title))];
        const hits = new Map();
        async function searchTitles() {
            while (queries.length) {
                signal?.throwIfAborted();
                const query = queries.shift();
                const timeout = AbortSignal.timeout(5000);
                const searchSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
                try {
                    const response = await searchWeb(query, { limit: 2, signal: searchSignal });
                    const results = list(response?.results).slice(0, 2).map(r => ({
                        title: clean(r?.title).slice(0, 120), snippet: clean(r?.snippet).slice(0, 240)
                    })).filter(r => r.title || r.snippet);
                    if (results.length) hits.set(query, results);
                } catch {
                    signal?.throwIfAborted(); // An unavailable search leaves the title unknown.
                }
            }
        }
        await Promise.all(Array.from({ length: Math.min(3, queries.length) }, searchTitles));
        signal?.throwIfAborted();
        const candidates = pending.filter(t => hits.has(t.title));
        await classify(candidates.map(t => ({ ...t, results: hits.get(t.title) })), 'web');
    }
    return titles.map(t => kinds.get(t.id));
}

/** Reads one book once, for the map and the wiki together. Its stretches do not wait for each other (`parallel`
 *  at a time, each prompt depends on its own text only, so a resumed job finds every finished one again);
 *  `weave` then ties them. */
async function review({
    title,
    sources,
    language = DEFAULT_LANGUAGE,
    kind = 'unknown',
    course = '',
    earlierVolumes = [],
    parallel = 1,
    run,
    cached,
    report,
    signal,
    chunkLimit = DEFAULT_CHUNK_LIMIT,
    getChunkLimit = null,
    adaptiveState = null,
    minAdaptiveChunk = null
}) {
    const lang = normalizeLanguage(language);
    const isNonfiction = kind === 'nonfiction';
    const courseName = isNonfiction && typeof course === 'string' ? clean(course).slice(0, 80) : '';
    const readDesiredLimit = () => {
        const dynamic = typeof getChunkLimit === 'function' ? getChunkLimit() : null;
        const base = Number.isFinite(dynamic) && dynamic > 0 ? Math.floor(dynamic)
            : (Number.isFinite(chunkLimit) && chunkLimit > 0 ? Math.floor(chunkLimit) : DEFAULT_CHUNK_LIMIT);
        return Number.isFinite(adaptiveState?.limit) && adaptiveState.limit > 0
            ? Math.min(base, Math.floor(adaptiveState.limit))
            : base;
    };
    let activeLimit = readDesiredLimit();
    const adaptiveFloorFor = limit => Number.isFinite(minAdaptiveChunk) && minAdaptiveChunk > 0
        ? Math.floor(minAdaptiveChunk)
        : Math.min(DEFAULT_CHUNK_LIMIT, Math.max(MIN_DYNAMIC_CHUNK_LIMIT, Math.floor(limit / 2)));

    let queue = chunks(sources, activeLimit);
    const place = new Map(sources.map((source, i) => [source.id, i]));
    const read = [];
    let processed = 0, reading = 0;

    async function readNext() {
        const desiredLimit = readDesiredLimit();
        if (desiredLimit < activeLimit) {
            activeLimit = desiredLimit;
            queue = chunks(queue.flat(), activeLimit);
        } else if (desiredLimit > activeLimit && (!adaptiveState || adaptiveState.limit >= desiredLimit)) {
            activeLimit = desiredLimit;
            queue = chunks(queue.flat(), activeLimit);
        }
        const evidence = queue.shift();
        reading++;
        const begun = read.length + reading, totalParts = begun + queue.length;
        report(textKey('server.stageReview'), { part: Math.min(read.length + 1, totalParts), parts: totalParts, processed });

        const chunkChars = evidence.reduce((n, s) => n + s.text.length, 0);
        const label = `[${title} · ${t('server.callReading', { part: begun, parts: totalParts })}]`;
        const tagged = tagEvidencePassages(evidence);
        const prompt = buildUnifiedChunkPrompt({
            title,
            language: lang,
            kind,
            course: courseName,
            earlierVolumes,
            evidence: tagged.evidence.map(({ id, text }) => ({ id, text }))
        });
        // The book tools add the passages they show to this list, so that those can be cited too.
        // A long stretch without an entry is a bad answer and is halved below; a short one can be an index or a list of names.
        const short = chunks(evidence, Math.max(MIN_DYNAMIC_CHUNK_LIMIT, Math.floor(chunkChars / 2))).length < 2;
        const citable = [...evidence], key = sha256(PROMPT_SCHEMA_VERSION + ':' + lang + ':' + prompt);
        try {
            const result = await cached(key, () => structured(run, prompt, (data, reject, { cut }) => {
                const found = listsIn(data);
                const out = place => (problem, entry) => reject(place, problem, entry);
                const notes = notesFrom(found.concepts ?? found.notes, citable, tagged.index, out('map › concepts'));
                const themes = themesFrom(found.themes, citable, tagged.index, out('map › themes'));
                const topics = isNonfiction ? topicsFrom(found.topics, citable, tagged.index, out('topics')) : [];
                const wikiGroups = wikiGroupsFrom(found.groups, citable, tagged.index, out('wiki › groups'));
                if (!notes.length && !themes.length && !topics.length && !wikiGroups.length) return null;
                return { notes, themes, localLinks: rawLocalLinksFrom(found.links), topics, wikiGroups, ...(cut ? { cut } : {}) };
            }, { label, key, sources: citable, bookSources: sources }, {
                expect: ['concepts', 'groups'], filled: true,
                ...(short ? { onNothing: () => ({ notes: [], themes: [], localLinks: [], topics: [], wikiGroups: [] }) } : {}),
                repair: entries => buildRepairPrompt({ title, entries, language: lang })
            }));
            read.push({ at: [place.get(evidence[0].id) ?? 0, beginOf(evidence[0])], stretch: { key, ...stretchOf(evidence) }, result });
            processed += chunkChars;
        } catch (err) {
            const contextLimited = isContextLimitError(err);
            const adaptiveFloor = contextLimited
                ? adaptiveFloorFor(activeLimit)
                : (Number.isFinite(minAdaptiveChunk) && minAdaptiveChunk > 0 ? Math.floor(minAdaptiveChunk) : MIN_DYNAMIC_CHUNK_LIMIT);
            const nextLimit = Math.max(adaptiveFloor, Math.floor(chunkChars / 2));
            const halves = !signal.aborted && isAdaptiveSplitError(err) && nextLimit < chunkChars ? chunks(evidence, nextLimit) : [];
            if (halves.length < 2) throw err;
            if (contextLimited) {
                activeLimit = Math.min(activeLimit, nextLimit);
                if (adaptiveState) adaptiveState.limit = activeLimit;
                queue = chunks(queue.flat(), activeLimit);
            }
            // Only the failing stretch is halved after a bad answer (422/504): one dense stretch does not
            // cut the rest of the book or the library down to small ones.
            queue.unshift(...halves);
        } finally {
            reading--;
        }
    }

    let failure = null;
    await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, queue.length)) }, async () => {
        while (!failure && queue.length) {
            try {
                signal.throwIfAborted();
                await readNext();
            } catch (error) { failure ||= { error }; }
        }
    }));
    if (failure) throw failure.error;

    read.sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1]);
    const notes = read.flatMap(({ result }) => result.notes);
    const themes = read.flatMap(({ result }) => list(result.themes));
    const links = [], topics = [];
    const seenTopics = new Set();
    let wikiGroups = [], first = 0;
    for (const { result } of read) {
        links.push(...resolveLocalLinks(list(result.localLinks), notes, first, result.notes.length));
        first += result.notes.length;
        wikiGroups = mergeModularGroups(wikiGroups, list(result.wikiGroups));
        for (const topic of list(result.topics)) {
            const key = wordsKey(topic?.title);
            if (!key || seenTopics.has(key)) continue;
            seenTopics.add(key);
            topics.push(topic);
        }
    }
    const unfinished = read.filter(({ result }) => result.cut).length;
    return {
        notes,
        ...(links.length ? { links } : {}),
        ...(themes.length ? { themes } : {}),
        ...(wikiGroups.length ? { wikiGroups } : {}),
        ...(isNonfiction ? { topics } : {}),
        ...(unfinished ? { unfinished } : {}),
        language: lang,
        parts: read.length,
        ...(read.length ? { stretches: read.map(({ stretch }) => stretch) } : {}),
        processed
    };
}

/** A book read in several stretches: adds the links between them, drops cards that only repeat an earlier one,
 *  and joins wiki articles about one thing. An unusable answer leaves the book as it was read. */
async function weave(book, { language = DEFAULT_LANGUAGE, run, cached }) {
    const { title, notes, links = [], wikiGroups = [], topics, parts } = book;
    if (parts < 2 || notes.length < 2) return book;
    const lang = normalizeLanguage(language);
    const articles = wikiGroups.flatMap(group => group.articles.map(article => [group.title, article.title]));
    const prompt = buildWeavePrompt({
        title, language: lang,
        notes: notes.map((note, i) => ['N' + i, note.title, note.text]),
        known: links.map(({ from, to }) => ['N' + from, 'N' + to]),
        articles: articles.map((article, i) => ['A' + i, ...article])
    });
    const at = (letter, id, size) => {
        const n = typeof id === 'string' && id[0] === letter && /^\d+$/u.test(id.slice(1)) ? Number(id.slice(1)) : -1;
        return n < size ? n : -1;
    };
    const none = { links: [], repeats: [], sameArticles: [], sameCategories: [] };
    const found = { ...none, ...await cached(sha256(PROMPT_SCHEMA_VERSION + ':' + lang + ':' + prompt), () => structured(run, prompt,
        data => (Object.keys(none).some(key => Array.isArray(data[key]))
            ? Object.fromEntries(Object.keys(none).map(key => [key, list(data[key])])) : null),
        { label: `[${title} · ${t('server.callLinks')}]` }, { filled: true, onInvalid: () => none })) };
    const keptAs = notes.map((_, i) => i);
    for (const pair of found.repeats) {
        const [first, second] = [at('N', pair?.[0], notes.length), at('N', pair?.[1], notes.length)].sort((a, b) => a - b);
        if (first >= 0 && first !== second && keptAs[second] === second) keptAs[second] = keptAs[first];
    }
    const index = new Map();
    keptAs.forEach((kept, i) => { if (kept === i) index.set(i, index.size); });
    const pairs = new Set();
    const woven = [];
    for (const link of [...links, ...found.links.map(link => ({ ...link, from: at('N', link?.from, notes.length), to: at('N', link?.to, notes.length) }))]) {
        const from = index.get(keptAs[link.from]), to = index.get(keptAs[link.to]);
        const pair = [from, to].sort((a, b) => a - b).join('/');
        if (from == null || to == null || from === to || pairs.has(pair) || !(valid(link.why) || valid(link.relation))) continue;
        pairs.add(pair);
        woven.push({ from, to, relation: valid(link.relation) ? clean(link.relation) : '', why: valid(link.why) ? clean(link.why) : '' });
    }

    const newName = new Map(), newCategory = new Map();
    for (const pair of found.sameArticles) {
        const [keep, other] = [at('A', pair?.[0], articles.length), at('A', pair?.[1], articles.length)];
        if (keep < 0 || other < 0 || keep === other) continue;
        const name = newName.get(articles[keep][1]) || articles[keep][1];
        if (name !== articles[other][1]) newName.set(articles[other][1], name);
    }
    const categories = new Set(wikiGroups.map(group => group.title));
    for (const [keep, other] of found.sameCategories.filter(Array.isArray)) {
        const name = newCategory.get(keep) || keep;
        if (categories.has(name) && categories.has(other) && name !== other) newCategory.set(other, name);
    }
    const renamed = item => (newName.has(item.wikiArticle) ? { ...item, wikiArticle: newName.get(item.wikiArticle) } : item);
    const joined = newName.size || newCategory.size ? mergeModularGroups([], wikiGroups.map(group => ({
        title: newCategory.get(group.title) || group.title,
        articles: group.articles.map(article => ({
            ...article,
            title: newName.get(article.title) || article.title,
            paragraphs: article.paragraphs.map(p => ({ ...p, text: p.text.replace(/\[\[([^\]|]+)/gu, (whole, name) => (newName.has(name) ? '[[' + newName.get(name) : whole)) }))
        }))
    }))) : wikiGroups;
    return {
        ...book,
        notes: notes.filter((_, i) => index.has(i)).map(renamed),
        ...(woven.length ? { links: woven } : {}),
        ...(joined.length ? { wikiGroups: joined } : {}),
        ...(topics ? { topics: topics.map(renamed) } : {})
    };
}

/** What ties the volumes of one series together is left to the pass that reads them in order (`followSeries`):
 *  an overview only sees that a name comes back, and says so however it is asked not to. */
const inOneSeries = series => (a, b) => list(series).some(({ books }) => [a, b].every(book => books.some(member => member.book === book)));

/** The links that can be placed. `skip(bookA, bookB)` names pairs of books that are not to be linked here. */
function evidenceLinks(raw, refs, existing = [], skip = () => false) {
    const pairKey = (a, b) => [refKey(a), refKey(b)].sort().join('/');
    const pairs = new Set(existing.map(l => pairKey(l.from, l.to)));
    const links = [];
    for (const link of list(raw)) {
        const from = refs.get(link?.from), to = refs.get(link?.to);
        if (!from || !to || from.book === to.book || !valid(link.why) || skip(from.book, to.book)) continue;
        const key = pairKey(from, to);
        if (pairs.has(key)) continue;
        pairs.add(key);
        const relation = valid(link.relation) ? clean(link.relation) : undefined;
        links.push({ from, to, ...(relation ? { relation } : {}), why: clean(link.why) });
    }
    return links;
}

function buildRefsAndInventory(documents) {
    const refs = new Map();
    const inventory = documents.map((doc, i) => {
        const noteConcepts = (doc.duplicateOf ? [] : (doc.notes || [])).flatMap((n, j) => {
            if (n?.exercise) return [];
            const id = 'B' + i + 'N' + j;
            refs.set(id, { book: i, note: j });
            return [{ id, title: n.title, ...(n.kind ? { kind: n.kind } : {}), summary: n.text || n.quote }];
        });
        const wikiConcepts = (doc.duplicateOf ? [] : (doc.wikiEntries || [])).slice(0, 64).map((w, j) => {
            const id = 'B' + i + 'W' + j;
            refs.set(id, wikiReference(i, w));
            return { id, title: w.title, kind: 'wiki', category: w.category || undefined, summary: w.excerpt || w.quote || w.title };
        });
        const docThemes = list(doc.themes).slice(0, 32).map(t => clean(t.title)).filter(Boolean);
        const docTopics = doc.kind === 'nonfiction' ? list(doc.topics).slice(0, 20).map(t => clean(t.title)).filter(Boolean) : [];
        return {
            id: 'B' + i, title: doc.title,
            ...(doc.kind ? { kind: doc.kind } : {}),
            ...(doc.kind === 'nonfiction' && doc.course ? { course: doc.course } : {}),
            ...(doc.kind === 'nonfiction' && !doc.course && doc.autoCourse ? { autoCourse: doc.autoCourse } : {}),
            concepts: [...noteConcepts, ...wikiConcepts],
            ...(docThemes.length ? { themes: docThemes } : {}),
            ...(docTopics.length ? { topics: docTopics } : {})
        };
    });
    return { refs, inventory };
}

function parseSynthesisThemes(rawThemes, refs, series = []) {
    const bookOrder = new Map();
    for (const s of list(series)) {
        for (const m of list(s?.books)) {
            if (Number.isInteger(m?.book) && Number.isFinite(m?.order)) bookOrder.set(m.book, m.order);
        }
    }
    const out = [];
    const seen = new Set();
    for (const item of list(rawThemes).slice(0, 40)) {
        if (!valid(item?.title) || !valid(item?.summary)) continue;
        const key = clean(item.title).toLowerCase();
        if (seen.has(key)) continue;
        const resolved = [];
        const seenRef = new Set();
        for (const id of list(item.refs)) {
            const ref = refs.get(id);
            if (!ref) continue;
            const rk = refKey(ref);
            if (seenRef.has(rk)) continue;
            seenRef.add(rk);
            resolved.push(ref);
        }
        if (bookOrder.size) {
            resolved.sort((a, b) => (bookOrder.get(a.book) ?? 9999) - (bookOrder.get(b.book) ?? 9999));
        }
        const books = [...new Set(resolved.map(r => r.book))];
        if (books.length < 2) continue;
        seen.add(key);
        out.push({ title: clean(item.title), summary: clean(item.summary), refs: resolved, books });
    }
    return out;
}

function parseSynthesisCourses(rawCourses, documents) {
    const out = [];
    const seenBooks = new Set();
    const byTitle = new Map();
    const resolveBook = id => (typeof id === 'string' && /^B\d+$/u.test(id) ? Number(id.slice(1)) : -1);
    for (const item of list(rawCourses).slice(0, 64)) {
        if (!valid(item?.title)) continue;
        const title = clean(item.title);
        const key = title.toLowerCase();
        const members = [];
        for (const id of list(item?.books)) {
            const idx = resolveBook(id);
            if (idx < 0 || idx >= documents.length || seenBooks.has(idx)) continue;
            if (documents[idx]?.kind !== 'nonfiction') continue;
            seenBooks.add(idx);
            members.push(idx);
        }
        if (!members.length) continue;
        if (byTitle.has(key)) byTitle.get(key).books.push(...members);
        else {
            const entry = { title, books: members };
            byTitle.set(key, entry);
            out.push(entry);
        }
    }
    return out;
}

function parseSynthesisSeries(rawSeries, documents) {
    const out = [];
    const seen = new Set();
    const resolveBook = id => (typeof id === 'string' && /^B\d+$/u.test(id) ? Number(id.slice(1)) : -1);
    for (const item of list(rawSeries).slice(0, 12)) {
        if (!valid(item?.name) || !Array.isArray(item.books)) continue;
        const members = [];
        const used = new Set();
        for (const entry of item.books) {
            const idx = resolveBook(typeof entry === 'string' ? entry : entry?.book);
            if (idx < 0 || idx >= documents.length || used.has(idx) || seen.has(idx)) continue;
            const order = Number(entry?.order ?? entry?.volume);
            used.add(idx);
            members.push({ book: idx, bookId: documents[idx].id, order: Number.isFinite(order) && order > 0 ? order : members.length + 1 });
        }
        if (members.length >= 2) {
            members.sort((a, b) => a.order - b.order);
            for (const m of members) seen.add(m.book);
            out.push({ name: clean(item.name), books: members });
        }
    }
    return out;
}

/** An update adds to what the map already has: an entry of the same name is replaced, the others stay. */
function updateByName(previous, incoming, name) {
    const key = item => clean(item[name]).toLowerCase();
    const added = new Map(incoming.map(item => [key(item), item]));
    const kept = previous.map(item => {
        const next = added.get(key(item));
        added.delete(key(item));
        return next || item;
    });
    return [...kept, ...added.values()];
}

/** A returned series that shares a volume with a known one continues it: volumes it does not name stay in it. */
function continueSeries(previous, incoming) {
    const out = previous.map(series => ({ ...series, books: [...series.books] }));
    for (const series of incoming) {
        const ids = new Set(series.books.map(({ book }) => book));
        const known = out.filter(item => item.books.some(({ book }) => ids.has(book)));
        if (!known.length) { out.push(series); continue; }
        const [first, ...others] = known;
        first.books = [...series.books, ...known.flatMap(item => item.books).filter(({ book }) => !ids.has(book))]
            .sort((a, b) => a.order - b.order);
        for (const item of others) out.splice(out.indexOf(item), 1);
    }
    return out;
}

async function synthesizeBase(documents, run, language = DEFAULT_LANGUAGE) {
    const lang = normalizeLanguage(language);
    const { refs, inventory } = buildRefsAndInventory(documents);
    const prompt = buildSynthesisPrompt({ inventory, language: lang, editionInstruction });
    const result = await structured(run, prompt, data => {
        const seen = new Set();
        const groups = [];
        for (const group of list(data?.groups).slice(0, 64)) {
            if (!valid(group?.title)) continue;
            const books = [];
            for (const id of list(group.books)) {
                const i = inventory.findIndex(item => item.id === id);
                if (i < 0 || seen.has(i)) continue;
                books.push(i);
                seen.add(i);
            }
            if (books.length) groups.push({ title: clean(group.title), books });
        }
        if (seen.size !== documents.length) return null;
        const series = parseSynthesisSeries(data?.series, documents);
        const links = evidenceLinks(data?.links, refs, [], inOneSeries(series));
        const courses = parseSynthesisCourses(data?.courses, documents);
        const themes = parseSynthesisThemes(data?.themes, refs, series);
        const maps = [];
        for (const m of list(data?.maps).slice(0, 64)) {
            if (!valid(m?.title)) continue;
            const books = [];
            for (const id of list(m.books)) {
                const i = inventory.findIndex(item => item.id === id);
                if (i >= 0 && !books.includes(i)) books.push(i);
            }
            if (books.length) maps.push({ title: clean(m.title), books });
        }
        return {
            groups,
            links,
            ...(courses.length ? { courses } : {}),
            ...(maps.length ? { maps } : {}),
            ...(themes.length ? { themes } : {}),
            ...(series.length ? { series } : {}),
            editionPairs: data.editionPairs
        };
    });
    const categories = inventory.map((_, i) => result.groups.findIndex(g => g.books.includes(i)));
    const candidates = inventory.flatMap((item, i) =>
        item.concepts.length ? [{ ...item, group: result.groups[categories[i]].title }] : []);
    if (new Set(candidates.map(x => x.group)).size > 1) {
        const existing = result.links.map(l => ['B' + l.from.book, 'B' + l.to.book]);
        const critique = buildCritiquePrompt({ existing, books: candidates, language: lang });
        const more = await structured(run, critique, data => Array.isArray(data?.links)
            ? evidenceLinks(data.links, refs, result.links, (a, b) => categories[a] === categories[b] || inOneSeries(result.series)(a, b)).slice(0, 64) : null);
        result.links.push(...more);
    }
    return result;
}

function remapSide(side, prevDocs, documents, newIndexByBookId) {
    if (!side || !Number.isInteger(side.book)) return null;
    const prevDoc = prevDocs[side.book];
    if (!prevDoc) return null;
    const newBook = newIndexByBookId.get(prevDoc.id);
    if (newBook == null) return null;
    const newDoc = documents[newBook];
    if (newDoc.duplicateOf) return null;
    if (side.wikiEntryId) {
        const match = (newDoc.wikiEntries || []).find(w => w.id === side.wikiEntryId);
        if (!match) return null;
        return wikiReference(newBook, match);
    }
    if (side.note != null) {
        const prevNote = prevDoc.notes?.[side.note];
        const newNote = newDoc.notes?.[side.note];
        if (!prevNote || !newNote || prevNote.quote !== newNote.quote) return null;
        return { book: newBook, note: side.note };
    }
    return null;
}

function remapPrevGraph(prevGraph, documents, contentChangedIndices, wikiChangedIndices) {
    const prevDocs = list(prevGraph?.documents);
    const newIndexByBookId = new Map(documents.map((d, i) => [d.id, i]));

    const seen = new Set();
    const groups = [];
    for (const g of list(prevGraph?.groups).slice(0, 64)) {
        if (!valid(g?.title)) continue;
        const books = [];
        for (const oldIdx of list(g.books)) {
            const oldDoc = prevDocs[oldIdx];
            if (!oldDoc) continue;
            const newIdx = newIndexByBookId.get(oldDoc.id);
            if (newIdx == null || seen.has(newIdx)) continue;
            books.push(newIdx);
            seen.add(newIdx);
        }
        if (books.length) groups.push({ title: clean(g.title), books });
    }

    const dropSide = side => contentChangedIndices.has(side.book)
        || (wikiChangedIndices.has(side.book) && !!side.wikiEntryId);
    const links = [];
    const seenLinkPairs = new Set();
    for (const link of list(prevGraph?.links)) {
        const from = remapSide(link?.from, prevDocs, documents, newIndexByBookId);
        const to = remapSide(link?.to, prevDocs, documents, newIndexByBookId);
        if (!from || !to || from.book === to.book || !valid(link?.why)) continue;
        if (dropSide(from) || dropSide(to)) continue;
        const pair = [refKey(from), refKey(to)].sort().join('/');
        if (seenLinkPairs.has(pair)) continue;
        seenLinkPairs.add(pair);
        const relation = valid(link.relation) ? clean(link.relation) : undefined;
        links.push({ from, to, ...(relation ? { relation } : {}), why: clean(link.why),
            ...(link.editionMatch ? { editionMatch: true } : {}) });
    }

    const maps = [];
    for (const m of list(prevGraph?.maps).slice(0, 64)) {
        if (!valid(m?.title)) continue;
        const books = [];
        for (const oldIdx of list(m.books)) {
            const oldDoc = prevDocs[oldIdx];
            const newIdx = oldDoc ? newIndexByBookId.get(oldDoc.id) : null;
            if (newIdx != null && !books.includes(newIdx)) books.push(newIdx);
        }
        if (books.length) maps.push({ title: clean(m.title), books });
    }

    const series = [];
    for (const s of list(prevGraph?.series).slice(0, 24)) {
        if (!valid(s?.name)) continue;
        const members = [];
        for (const member of list(s.books)) {
            const oldDoc = Number.isInteger(member?.book) ? prevDocs[member.book] : null;
            const targetId = member?.bookId || oldDoc?.id;
            const newIdx = targetId ? newIndexByBookId.get(targetId) : null;
            if (newIdx == null) continue;
            members.push({ book: newIdx, bookId: documents[newIdx].id, order: Number(member.order) || (members.length + 1) });
        }
        if (members.length >= 2) series.push({ name: clean(s.name), books: members.sort((a, b) => a.order - b.order) });
    }

    const themes = [];
    for (const t of list(prevGraph?.themes).slice(0, 48)) {
        if (!valid(t?.title) || !valid(t?.summary)) continue;
        const remappedRefs = list(t.refs)
            .map(r => remapSide(r, prevDocs, documents, newIndexByBookId))
            .filter(r => r && !dropSide(r));
        const books = [...new Set(remappedRefs.map(r => r.book))];
        if (books.length >= 2) themes.push({ title: clean(t.title), summary: clean(t.summary), refs: remappedRefs, books });
    }

    const removedCount = prevDocs.filter(d => !newIndexByBookId.has(d.id)).length;
    return { groups, maps, series, themes, links, assigned: seen, removedCount };
}

async function synthesizeBaseIncremental({ prevGraph, documents, contentChangedIds = new Set(), wikiChangedIds = new Set(), vaultCandidates = null, language = DEFAULT_LANGUAGE, run }) {
    const lang = normalizeLanguage(language);
    if (!prevGraph || !list(prevGraph.documents).length || !list(prevGraph.groups).length) {
        return { ...await synthesizeBase(documents, run, lang), mode: 'full' };
    }

    const prevIds = new Set(list(prevGraph.documents).map(d => d.id));
    const contentChangedIndices = new Set();
    const wikiChangedIndices = new Set();
    const changedIndices = new Set();
    for (let i = 0; i < documents.length; i++) {
        const id = documents[i].id;
        const isContent = contentChangedIds.has(id) || !prevIds.has(id);
        const isWiki = !isContent && wikiChangedIds.has(id);
        if (isContent) contentChangedIndices.add(i);
        if (isWiki) wikiChangedIndices.add(i);
        if (isContent || isWiki) changedIndices.add(i);
    }

    if (changedIndices.size >= documents.length || changedIndices.size > Math.max(4, Math.floor(documents.length * 0.4))) {
        return { ...await synthesizeBase(documents, run, lang), mode: 'full' };
    }

    const { refs, inventory } = buildRefsAndInventory(documents);
    const remapped = remapPrevGraph(prevGraph, documents, contentChangedIndices, wikiChangedIndices);
    const unassignedIndices = documents.map((_, i) => i).filter(i => !remapped.assigned.has(i));

    if (!changedIndices.size && !unassignedIndices.length) {
        return {
            groups: remapped.groups,
            ...(remapped.maps.length ? { maps: remapped.maps } : {}),
            ...(remapped.themes.length ? { themes: remapped.themes } : {}),
            ...(remapped.series.length ? { series: remapped.series } : {}),
            links: remapped.links,
            mode: remapped.removedCount > 0 ? 'prune' : 'noop'
        };
    }

    const groupTitleFor = idx => remapped.groups.find(g => g.books.includes(idx))?.title || null;
    const existingGroups = remapped.groups.map((g, gi) => ({
        id: 'G' + gi,
        title: g.title,
        books: g.books.map(i => 'B' + i)
    }));

    const indexByBookId = new Map(documents.map((d, i) => [d.id, i]));
    const prioritizedUnchanged = new Set();
    const changedBooks = [...changedIndices].map(i => {
        const docId = documents[i].id;
        const hits = (vaultCandidates?.get?.(docId) || [])
            .map(h => {
                const idx = indexByBookId.get(h.bookId);
                if (idx == null || changedIndices.has(idx)) return null;
                prioritizedUnchanged.add(idx);
                return { book: 'B' + idx, matched: h.matchedTitle };
            })
            .filter(Boolean)
            .slice(0, 6);
        return {
            ...inventory[i],
            currentGroup: groupTitleFor(i),
            change: contentChangedIndices.has(i) ? (prevIds.has(docId) ? 'updated' : 'added') : 'wiki-updated',
            ...(hits.length ? { vaultMatches: hits } : {})
        };
    });
    const allUnchangedIndices = inventory.map((_, i) => i).filter(i => !changedIndices.has(i));
    const selectedUnchangedIndices = [...new Set([...prioritizedUnchanged,
        ...allUnchangedIndices.filter(i => inventory[i].concepts.length)])].slice(0, 28);
    const unchangedBooks = selectedUnchangedIndices.map(i => ({
        id: inventory[i].id,
        title: inventory[i].title,
        group: groupTitleFor(i),
        concepts: inventory[i].concepts.map(({ id, title, kind, summary }) => ({ id, title, ...(kind ? { kind } : {}), summary }))
    }));

    const payload = {
        existingGroups,
        ...(remapped.series.length ? { existingSeries: remapped.series.map(({ name, books }) => ({
            name, books: books.map(({ book, order }) => ({ book: 'B' + book, title: documents[book].title, order }))
        })) } : {}),
        unassignedBooks: unassignedIndices.map(i => 'B' + i),
        changedBooks,
        unchangedBooks
    };

    const maxNewGroups = Math.max(0, 64 - existingGroups.length);
    const prompt = buildIncrementalSynthesisPrompt({
        payload,
        language: lang,
        unassignedCount: unassignedIndices.length,
        maxNewGroups,
        editionInstruction
    });

    const resolveBookIndex = id => (typeof id === 'string' && /^B\d+$/u.test(id) ? Number(id.slice(1)) : -1);
    const merged = await structured(run, prompt, data => {
        const groups = remapped.groups.map(g => ({ title: g.title, books: [...g.books] }));
        const findGroup = ref => {
            if (typeof ref !== 'string') return null;
            if (/^G\d+$/u.test(ref)) return groups[Number(ref.slice(1))] || null;
            const norm = clean(ref).toLowerCase();
            return groups.find(g => g.title.toLowerCase() === norm) || null;
        };
        const removeFromGroups = bookIdx => {
            for (const g of groups) {
                const pos = g.books.indexOf(bookIdx);
                if (pos >= 0) g.books.splice(pos, 1);
            }
        };

        for (const item of list(data?.assignments)) {
            const bookIdx = resolveBookIndex(item?.book);
            if (bookIdx < 0 || bookIdx >= documents.length) continue;
            if (remapped.assigned.has(bookIdx) && !changedIndices.has(bookIdx)) continue;
            const target = findGroup(item?.group);
            if (!target) continue;
            removeFromGroups(bookIdx);
            target.books.push(bookIdx);
        }

        for (const ng of list(data?.newGroups)) {
            if (groups.filter(g => g.books.length).length >= 64) break;
            if (!valid(ng?.title)) continue;
            const picked = [];
            for (const id of list(ng.books)) {
                const bookIdx = resolveBookIndex(id);
                if (bookIdx < 0 || bookIdx >= documents.length) continue;
                if (remapped.assigned.has(bookIdx) && !changedIndices.has(bookIdx)) continue;
                if (picked.includes(bookIdx)) continue;
                removeFromGroups(bookIdx);
                picked.push(bookIdx);
            }
            if (picked.length) groups.push({ title: clean(ng.title), books: picked });
        }

        const finalGroups = groups.filter(g => g.books.length);
        const finalAssigned = new Set(finalGroups.flatMap(g => g.books));
        if (finalAssigned.size !== documents.length) return null;

        const changedLinks = list(data?.links).filter(link =>
            changedIndices.has(refs.get(link?.from)?.book) || changedIndices.has(refs.get(link?.to)?.book));
        const effectiveSeries = continueSeries(remapped.series, parseSynthesisSeries(data?.series, documents));
        const links = [...remapped.links, ...evidenceLinks(changedLinks, refs, remapped.links, inOneSeries(effectiveSeries))];

        const parsedMaps = [];
        for (const m of list(data?.maps).slice(0, 64)) {
            if (!valid(m?.title)) continue;
            const books = [];
            for (const id of list(m.books)) {
                const idx = resolveBookIndex(id);
                if (idx >= 0 && idx < documents.length && !books.includes(idx)) books.push(idx);
            }
            if (books.length) parsedMaps.push({ title: clean(m.title), books });
        }
        const parsedCourses = parseSynthesisCourses(data?.courses, documents);
        const themes = parseSynthesisThemes(data?.themes, refs, effectiveSeries);
        const effectiveMaps = updateByName(remapped.maps, parsedMaps, 'title');
        const effectiveThemes = updateByName(remapped.themes, themes, 'title');
        return {
            groups: finalGroups,
            ...(parsedCourses.length ? { courses: parsedCourses, coursesProvided: true } : (Array.isArray(data?.courses) ? { courses: [], coursesProvided: true } : {})),
            ...(effectiveMaps.length ? { maps: effectiveMaps } : {}),
            links,
            ...(effectiveThemes.length ? { themes: effectiveThemes } : {}),
            ...(effectiveSeries.length ? { series: effectiveSeries } : {}),
            editionPairs: data.editionPairs
        };
    });

    return { ...merged, mode: 'incremental' };
}

async function synthesizeIncremental(options) {
    let synthesisCalls = 0;
    const run = (prompt, meta) => {
        synthesisCalls++;
        return options.run(prompt, meta);
    };
    const graph = await synthesizeBaseIncremental({ ...options, run });
    const previousIds = new Set(list(options.prevGraph?.documents).map(d => d.id));
    const changedIds = new Set([...(options.contentChangedIds || []), ...(options.wikiChangedIds || [])]);
    await alignEditions({
        documents: options.documents,
        graph,
        previous: options.prevGraph?.editionPairs,
        changedIds,
        evidence: options.loadSources && { loadSources: options.loadSources, notesFrom },
        ask: (prompt, validate, meta) => structured(run, prompt, validate, meta),
        language: options.language || DEFAULT_LANGUAGE
    });
    const seriesMissing = await followSeries({
        documents: options.documents,
        graph,
        changedIds: new Set([...changedIds, ...options.documents.map(d => d.id).filter(id => !previousIds.has(id))]),
        limit: options.seriesLimit,
        language: options.language || DEFAULT_LANGUAGE,
        report: options.reportSeries,
        ask: (prompt, validate, meta, asking) => structured(run, prompt, validate, meta, {
            ...asking,
            filled: true,
            onInvalid() {
                console.warn(`[wiki-structured] ${meta.label} skipped after 2 invalid answers`);
                return null;
            }
        })
    });
    if (synthesisCalls && ['noop', 'prune'].includes(graph.mode)) graph.mode = 'incremental';
    return { ...graph, ...(seriesMissing.length ? { seriesMissing } : {}), synthesisCalls };
}

async function synthesize(documents, run) {
    const { mode, synthesisCalls, seriesMissing, ...graph } = await synthesizeIncremental({ documents, run });
    return graph;
}

const VISUAL_SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;";
const VISUAL_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${VISUAL_SANDBOX_CSP}">`;
const VISUAL_BASE_STYLE = '<style data-reader-visual-base>html,body{height:100%;margin:0}body{background:#090b10;color:#e2e8f0}</style>';
const VISUAL_FRAGMENT_STYLE = '<style data-reader-visual-fragment>body>svg:only-child{display:block;width:100%;height:100%}</style>';
const VISUAL_GUARD_SCRIPT = '<script data-reader-visual-guard>'
    + '(()=>{const s=()=>{const m=new Map();return{getItem:k=>m.has(String(k))?m.get(String(k)):null,setItem:(k,v)=>{m.set(String(k),String(v));},removeItem:k=>{m.delete(String(k));},clear:()=>{m.clear();},key:i=>Array.from(m.keys())[i]??null,get length(){return m.size;}};};'
    + 'for(const n of["localStorage","sessionStorage"]){try{void window[n];}catch(_){const v=s();try{Object.defineProperty(window,n,{configurable:true,get:()=>v});}catch(_){}}}'
    + 'const show=raw=>{const msg=String(raw||"Script error").slice(0,260);try{parent.postMessage({type:"reader-visual-error",message:msg},"*");}catch(_){}'
    + 'const mount=()=>{if(!document.body)return;let b=document.getElementById("reader-visual-runtime-error");if(!b){b=document.createElement("div");b.id="reader-visual-runtime-error";b.setAttribute("role","alert");b.style.cssText="position:fixed;left:12px;bottom:12px;max-width:calc(100% - 24px);padding:8px 12px;border-radius:8px;background:rgba(127,29,29,.92);color:#fecaca;border:1px solid rgba(248,113,113,.55);font:12px/1.4 system-ui,sans-serif;z-index:2147483647";document.body.appendChild(b);}b.textContent="{scriptError} "+msg;};'
    + 'if(document.body)mount();else document.addEventListener("DOMContentLoaded",mount,{once:true});};'
    + 'window.addEventListener("error",e=>show(e&&e.message?e.message:"Script error"));'
    + 'window.addEventListener("unhandledrejection",e=>show(e&&e.reason&&e.reason.message?e.reason.message:e&&e.reason));'
    + '})();</script>';
const visualHead = () => `${VISUAL_CSP_META}\n${VISUAL_BASE_STYLE}\n${VISUAL_GUARD_SCRIPT}`.replace('{scriptError}', t('server.visualScriptError'));
const HTML_PROTECTED_BLOCK_RE = /(<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<!--[\s\S]*?-->)/gi;
const META_TAG_RE = /<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const CSP_EQUIV_RE = /\bhttp-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy'|Content-Security-Policy)(?=[\s/>]|$)/i;

function stripMarkdownHtmlFence(text) {
    const match = text.match(/^```(?:html?|svg|xml)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
    return match ? match[1].trim() : text;
}

function injectAfterTagInMarkup(html, tagRe, insertFn) {
    const parts = html.split(HTML_PROTECTED_BLOCK_RE);
    let injected = false;
    for (let i = 0; i < parts.length; i += 2) {
        parts[i] = parts[i].replace(tagRe, match => {
            if (injected) return match;
            injected = true;
            return match + insertFn();
        });
        if (injected) break;
    }
    return injected ? parts.join('') : null;
}

function enforceVisualSandboxHtml(rawHtml, title = 'Kavram Haritası') {
    const unfenced = stripMarkdownHtmlFence(String(rawHtml || '').trim());
    if (!unfenced) return '';
    // Strip untrusted/model-supplied CSP meta tags only outside script/style/comment blocks.
    const parts = unfenced.split(HTML_PROTECTED_BLOCK_RE);
    for (let i = 0; i < parts.length; i += 2) {
        parts[i] = parts[i].replace(META_TAG_RE, tag => (CSP_EQUIV_RE.test(tag) ? '' : tag));
    }
    const stripped = parts.join('');
    if (!stripped.trim()) return '';
    const hasDoctype = /^<!doctype\b/i.test(stripped.trimStart());
    const withHead = injectAfterTagInMarkup(stripped, /<head(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/i, () => `\n${visualHead()}`);
    if (withHead) {
        return hasDoctype ? withHead : `<!DOCTYPE html>\n${withHead}`;
    }
    const withHtml = injectAfterTagInMarkup(stripped, /<html(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/i, () => `\n<head><meta charset="utf-8">\n${visualHead()}</head>`);
    if (withHtml) {
        return hasDoctype ? withHtml : `<!DOCTYPE html>\n${withHtml}`;
    }
    const safeTitle = String(title || 'Kavram Haritası').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
    return `<!DOCTYPE html><html><head><meta charset="utf-8">\n${visualHead()}\n${VISUAL_FRAGMENT_STYLE}<title>${safeTitle}</title></head><body>${stripped}</body></html>`;
}

function buildVisualGraphSubset(graph, { bookIds = null, cutoffs = null } = {}) {
    const { graph: filtered } = filterLibraryMapForSpoilers(graph, cutoffs || {});
    const docs = list(filtered?.documents);
    const idFilter = Array.isArray(bookIds) && bookIds.length ? new Set(bookIds) : null;
    const oldToSubset = new Map();
    const books = [];
    const noteIdMap = new Map();

    docs.forEach((doc, oldIdx) => {
        if (idFilter && !idFilter.has(doc.id)) return;
        const subIdx = books.length;
        oldToSubset.set(oldIdx, subIdx);
        const bookKey = 'B' + subIdx;
        const rawNotes = list(doc.notes);
        const noteIndexMap = new Map();
        const nodes = [];
        rawNotes.forEach((n, j) => {
            if (n?.exercise) return;
            const nid = `${bookKey}N${nodes.length}`;
            noteIndexMap.set(j, nodes.length);
            noteIdMap.set(`${oldIdx}:N:${j}`, nid);
            nodes.push({
                id: nid,
                title: n.title,
                ...(n.kind ? { kind: n.kind } : {}),
                summary: n.text,
                quote: n.quote
            });
        });
        const localLinks = list(doc.links)
            .filter(l => noteIndexMap.has(l?.from) && noteIndexMap.has(l?.to) && l.from !== l.to)
            .map(l => ({
                from: `${bookKey}N${noteIndexMap.get(l.from)}`,
                to: `${bookKey}N${noteIndexMap.get(l.to)}`,
                relation: l.relation,
                why: l.why
            }));
        books.push({
            id: bookKey,
            title: doc.title,
            kind: doc.kind || 'unknown',
            nodes,
            ...(localLinks.length ? { localLinks } : {})
        });
    });

    const resolveEndpoint = ref => {
        if (!ref || !oldToSubset.has(ref.book)) return null;
        if (ref.note != null) return noteIdMap.get(`${ref.book}:N:${ref.note}`) || null;
        return 'B' + oldToSubset.get(ref.book);
    };

    const links = [];
    for (const l of list(filtered?.links)) {
        const from = resolveEndpoint(l?.from);
        const to = resolveEndpoint(l?.to);
        if (!from || !to || from === to) continue;
        links.push({ from, to, ...(l.relation ? { relation: l.relation } : {}), why: l.why });
    }

    const themes = [];
    for (const t of list(filtered?.themes)) {
        const refs = list(t.refs).map(resolveEndpoint).filter(Boolean);
        if (refs.length) themes.push({ title: t.title, summary: t.summary, refs });
    }

    const matchedMap = list(filtered?.maps).find(m =>
        idFilter && m.books?.length === idFilter.size && m.books.every(bi => oldToSubset.has(bi)));
    const defaultTitle = matchedMap?.title || (books.length === 1 ? books[0].title : t('server.conceptMap'));

    return { title: defaultTitle, graphSubset: { books, links, ...(themes.length ? { themes } : {}) } };
}

async function generateVisualMap({ graph, bookIds = null, cutoffs = null, language = DEFAULT_LANGUAGE, run }) {
    const lang = normalizeLanguage(language || graph?.language || DEFAULT_LANGUAGE);
    const { title: fallbackTitle, graphSubset } = buildVisualGraphSubset(graph, { bookIds, cutoffs });
    if (!graphSubset.books.length) throw httpError(400, t('server.noVisualBooks'));
    const prompt = buildVisualMapPrompt({ title: fallbackTitle, graphSubset, language: lang });
    return structured(run, prompt, data => {
        if (!data || typeof data.html !== 'string') return null;
        const trimmed = data.html.trim();
        if (trimmed.length < 40 || trimmed.length > 300000) return null;
        if (!/<(?:svg|html|body|div|canvas)\b/i.test(trimmed)) return null;
        const title = valid(data.title) ? clean(data.title) : fallbackTitle;
        return { title, html: enforceVisualSandboxHtml(trimmed, title) };
    }, undefined, { resume: false });
}

module.exports = {
    DEFAULT_CHUNK_LIMIT,
    chunkLimitForModelLimits,
    structured,
    listsIn,
    weave,
    chunks,
    stretchesOf,
    notesFrom,
    topicsFrom,
    buildTopicIndex,
    resolveLocalLinks,
    classifyBooks,
    review,
    synthesize,
    synthesizeIncremental,
    buildVisualGraphSubset,
    enforceVisualSandboxHtml,
    generateVisualMap
};
