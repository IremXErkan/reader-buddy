'use strict';
// The wiki of one book: read from its whole text in one or more passes, every statement checked against the passage it
// rests on. The common wiki of a series is drawn from the wikis of its volumes in series-wiki.service.js.

const { randomUUID } = require('node:crypto');
const { createWikiModel, isEarlier } = require('../../../models/wiki.model');
const { createWikiPageModel, subjectKey } = require('../../../models/wiki-page.model');
const { httpError } = require('../../../utils/http-error');
const { t } = require('../../../utils/locale');
const { clean, sha256, readJsonObject } = require('../../../utils/text');
const { pdfSearchText } = require('../../../../../reader-core/reader-search.js');
const { seriesInfo } = require('../../../../../reader-core/wiki-sources.js');
const { compareWikiPos, earliestWikiPos } = require('../../../../../reader-core/wiki-filter.js');
const {
    PROMPT_SCHEMA_VERSION,
    normalizeLanguage,
    buildModularWikiPrompt
} = require('./prompts');

const positive = n => Number.isSafeInteger(n) && n > 0 && n <= 100000;

/** How much of the book one pass reads. */
const PASS_CHARS = 120000;
const EPUB_SLICE_CHARS = 2400;

function wikiScope(book, body = {}) {
    // Never turn an old page-limited request into a reading of the whole book.
    if (body.modular !== true || body.passages !== undefined || body.sampled !== undefined) {
        throw httpError(400, t('server.wholeBookWiki'));
    }
    const { page = 1, kindHint = 'auto', totalPages = null } = body;
    if (!positive(page) || !['auto', 'fiction', 'nonfiction'].includes(kindHint) || (totalPages !== null && !positive(totalPages))) {
        throw httpError(400, t('server.checkBookDetails'));
    }
    const context = { page, volume: seriesInfo(book.title)?.volume ?? null, kindHint, language: normalizeLanguage(body.language) };
    // `false` once told whether earlier volumes were looked up; it stays so that wikis saved then are found again.
    const key = sha256(JSON.stringify([PROMPT_SCHEMA_VERSION, 'modular', [[book.id, book.title, context.volume]], kindHint, false, context.language]));
    return { modular: true, key, context, totalPages };
}

function normalizeTypography(text) {
    return String(text || '')
        .replace(/[\u2018\u2019\u201A\u2032]/gu, "'")
        .replace(/[\u201C\u201D\u201E\u2033]/gu, '"')
        .replace(/[\u2013\u2014\u2212]/gu, '-')
        .replace(/\u00A0/gu, ' ')
        .toLowerCase();
}

function locateQuoteOffset(sourceText, quote) {
    const exact = sourceText.indexOf(quote);
    if (exact >= 0) return exact;
    const folded = sourceText.toLowerCase().indexOf(quote.toLowerCase());
    if (folded >= 0) return folded;
    return normalizeTypography(sourceText).indexOf(normalizeTypography(quote));
}

function computeParagraphPos(source, quoteOffset) {
    const meta = source.meta || {};
    if (meta.pdf) {
        return {
            bookId: meta.bookId,
            volume: meta.volume ?? null,
            pdf: true,
            page: meta.page,
            totalPages: meta.totalPages,
            ratio: meta.totalPages ? meta.page / meta.totalPages : meta.ratio
        };
    }
    const safeOffset = Math.max(0, quoteOffset || 0);
    const charAt = (meta.startChar || 0) + safeOffset;
    const totalChars = Math.max(1, meta.totalChars || source.text.length || 1);
    const ratio = Math.max(0, Math.min(1, charAt / totalChars));
    const sectionChar = (meta.sectionStartChar || 0) + safeOffset;
    const sectionLength = Math.max(1, meta.sectionLength || source.text.length || 1);
    const sectionRatio = Math.max(0, Math.min(1, sectionChar / sectionLength));
    const totalPages = Math.max(1, meta.totalPages || 1);
    const page = Math.max(1, Math.min(totalPages, Math.ceil(ratio * totalPages)));
    return {
        bookId: meta.bookId,
        volume: meta.volume ?? null,
        pdf: false,
        section: meta.section ?? 0,
        sectionChar,
        sectionRatio,
        page,
        totalPages,
        ratio
    };
}

/** The pages or chapters of a book as sources of a wiki, each with its place in the book. */
function placeSources(units, { bookId, pdf }) {
    const totalChars = units.reduce((sum, { text }) => sum + text.length, 0);
    const totalPages = Math.max(1, pdf ? units.length : Math.ceil(totalChars / 1800));
    let cursor = 0;
    const sources = units.map((unit, index) => {
        const startChar = cursor, length = unit.text.length;
        cursor += length;
        if (pdf) {
            const page = Number(String(unit.id).slice(1)) || index + 1;
            return { ...unit, meta: { bookId, pdf: true, page, totalPages, ratio: page / totalPages } };
        }
        return {
            ...unit,
            meta: {
                bookId, pdf: false, section: index, sectionStartChar: 0, sectionLength: Math.max(1, length), sectionRatio: 0,
                startChar, totalChars: Math.max(1, totalChars), totalPages, ratio: startChar / Math.max(1, totalChars)
            }
        };
    });
    return { sources, totalChars, totalPages };
}

const MAX_PASSAGE_CHARS = 360;
const MAX_EXCERPT_CHARS = 200;

function splitBlockBySentences(blockText, baseOffset, maxChars = MAX_PASSAGE_CHARS) {
    const out = [];
    const sentences = [];
    let cursor = 0;
    const splitter = /(?<=[.!?…]["'”’»)]*)\s+/gu;
    let m;
    while ((m = splitter.exec(blockText)) !== null) {
        if (m.index > cursor) sentences.push({ start: cursor, end: m.index });
        cursor = m.index + m[0].length;
    }
    if (cursor < blockText.length) sentences.push({ start: cursor, end: blockText.length });

    let segStart = null;
    let segEnd = null;
    const flush = () => {
        if (segStart === null || segEnd === null) return;
        const raw = blockText.slice(segStart, segEnd);
        const lead = raw.length - raw.trimStart().length;
        const trimmed = raw.trim();
        if (trimmed) out.push({ start: baseOffset + segStart + lead, text: trimmed });
        segStart = null;
        segEnd = null;
    };
    const pushOversized = (from, to) => {
        for (let i = from; i < to;) {
            let end = Math.min(i + maxChars, to);
            if (end < to) {
                const space = blockText.lastIndexOf(' ', end - 1);
                if (space > i + maxChars / 2) end = space + 1;
                if (/[\uD800-\uDBFF]/u.test(blockText[end - 1])) end--;
            }
            const raw = blockText.slice(i, end);
            const lead = raw.length - raw.trimStart().length;
            const trimmed = raw.trim();
            if (trimmed) out.push({ start: baseOffset + i + lead, text: trimmed });
            i = end;
        }
    };

    for (const s of sentences) {
        const len = s.end - s.start;
        if (len > maxChars) {
            flush();
            pushOversized(s.start, s.end);
            continue;
        }
        if (segStart === null) {
            segStart = s.start;
            segEnd = s.end;
        } else if (s.end - segStart <= maxChars) {
            segEnd = s.end;
        } else {
            flush();
            segStart = s.start;
            segEnd = s.end;
        }
    }
    flush();
    return out;
}

function splitSourcePassages(sourceText, maxChars = MAX_PASSAGE_CHARS) {
    const text = String(sourceText || '');
    const passages = [];
    const blockRe = /[^\r\n]+/gu;
    let m;
    while ((m = blockRe.exec(text)) !== null) {
        const raw = m[0];
        const lead = raw.length - raw.trimStart().length;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const start = m.index + lead;
        if (trimmed.length <= maxChars) passages.push({ start, text: trimmed });
        else passages.push(...splitBlockBySentences(trimmed, start, maxChars));
    }
    return passages;
}

/** Tags each source's passages as `[<sourceId>#1] ...` for the LLM wire format while
 *  returning an index that maps tags back to exact offsets and real verbatim text. */
function tagEvidencePassages(evidence, { maxChars = MAX_PASSAGE_CHARS } = {}) {
    const index = new Map();
    const tagged = [];
    for (const source of Array.isArray(evidence) ? evidence : []) {
        const passages = splitSourcePassages(source.text, maxChars);
        const lines = [];
        passages.forEach((p, idx) => {
            const tag = `${source.id}#${idx + 1}`;
            index.set(tag, { source, start: p.start, text: p.text });
            lines.push(`[${tag}] ${p.text}`);
        });
        tagged.push({
            ...source,
            text: lines.join('\n')
        });
    }
    return { evidence: tagged, index };
}

function excerptForPassage(passageText, visualTraits = null, maxLen = MAX_EXCERPT_CHARS) {
    const text = clean(passageText);
    if (text.length <= maxLen) return text;
    let focusAt = -1;
    if (Array.isArray(visualTraits)) {
        for (const raw of visualTraits) {
            if (typeof raw !== 'string') continue;
            const trait = clean(raw);
            if (!trait) continue;
            const at = text.indexOf(trait);
            if (at >= maxLen - 40) {
                focusAt = at;
                break;
            }
        }
    }
    if (focusAt >= 0) {
        const window = maxLen - 2;
        let start = Math.max(0, focusAt - Math.floor(window / 3));
        let end = Math.min(text.length, start + window);
        start = Math.max(0, end - window);
        if (start > 0) {
            const nextSpace = text.indexOf(' ', start);
            if (nextSpace >= start && nextSpace < focusAt) start = nextSpace + 1;
        }
        if (end < text.length) {
            const prevSpace = text.lastIndexOf(' ', end);
            if (prevSpace > focusAt) end = prevSpace;
        }
        return (start > 0 ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '');
    }
    const cut = text.lastIndexOf(' ', maxLen - 1);
    const body = (cut > Math.floor(maxLen / 2) ? text.slice(0, cut) : text.slice(0, maxLen - 1)).trim();
    return body + '…';
}

function resolveTaggedCitation(sources, tagIndex, rawSource, rawQuote = null) {
    // "[P1#3]", "P1#3, P1#4" and "P1#3-5" all begin at a passage that exists.
    const refs = String(rawSource ?? '').match(/[^\s,;[\]()]+/gu) || [];
    for (const ref of refs) {
        const hit = tagIndex?.get(ref) || tagIndex?.get(ref.replace(/[-–].*$/u, ''));
        if (hit) return { source: hit.source, offset: hit.start, passageText: hit.text, tagged: true };
    }
    // Fallback for raw source IDs (e.g. tool-returned passages or edition alignment) carrying a verbatim quote.
    if (!refs.length || typeof rawQuote !== 'string') return null;
    let quote = clean(rawQuote);
    if (quote.length > 200) quote = quote.slice(0, 200).replace(/\s+\S*$/u, '');
    if (quote.length < 6) return null;
    const id = refs[0].replace(/#.*$/u, '');
    for (const s of Array.isArray(sources) ? sources : []) {
        if (s.id !== id) continue;
        const offset = locateQuoteOffset(s.text, quote);
        if (offset >= 0) return { source: s, offset, passageText: quote, quote, tagged: false };
    }
    return null;
}

// A query is stored with the verified paragraph, never executed here. Do not
// accept free-form search instructions or borrow attributes from another quote.
function wikiParagraph(title, paragraph, quote, pos, passageText = quote) {
    const result = { text: paragraph.text.trim(), quote, source: paragraph.source, ...(pos ? { pos } : {}) };
    const haystack = clean(passageText || quote);
    // Only phrases that really stand in the cited passage survive.
    const verified = values => [...new Set((Array.isArray(values) ? values : [])
        .filter(value => typeof value === 'string').map(clean)
        .filter(value => /[\p{L}\p{N}]/u.test(value) && haystack.includes(value)))];
    const visual = verified(paragraph.visualTraits), persona = verified(paragraph.personaTraits);
    if (visual.length) {
        result.visualTraits = visual;
        result.visualQuery = clean([title, ...visual].join(' ')).slice(0, 400);
    }
    if (persona.length) result.personaTraits = persona;
    return result;
}

/** An article about one person: { character: 'female' | 'male' | 'other' }, otherwise nothing. */
function characterMark(value) {
    return value ? { character: ['female', 'male'].includes(value) ? value : 'other' } : {};
}

/** A model that forgets to close a list writes what follows into it: a group among the articles of another
 *  one, an article among paragraphs. What an entry is decides where it goes, not where it stands. */
function groupsByShape(rawGroups, reject) {
    const groups = [];
    const place = (items, group, article) => {
        for (const item of Array.isArray(items) ? items : []) {
            if (!item || typeof item !== 'object') continue;
            if (Array.isArray(item.articles)) {
                const own = { ...item, articles: [] };
                groups.push(own);
                place(item.articles, own);
            } else if (Array.isArray(item.paragraphs)) {
                const home = group || groups.at(-1);
                if (!home) { reject('the article stands in no group', item); continue; }
                const own = { ...item, paragraphs: [] };
                home.articles.push(own);
                place(item.paragraphs, home, own);
            } else if (article) article.paragraphs.push(item);
            else reject('the paragraph stands outside its article; "after" names the article before it', { group: group?.title, after: group?.articles.at(-1)?.title, ...item });
        }
    };
    place(rawGroups);
    return groups;
}

/** The verified wiki articles in a model's answer. `reject(problem, entry)` hears about each one left out. */
function wikiGroupsFrom(rawGroups, sources, tagIndex = null, reject = () => {}) {
    const said = text => typeof text === 'string' && !!text.trim();
    const groups = [];
    for (const group of groupsByShape(rawGroups, reject)) {
        if (!said(group.title)) { reject('the group has no "title"', group); continue; }
        const articles = [];
        for (const article of group.articles) {
            if (!said(article.title) || !subjectKey(article.title)) { reject('the article has no "title"', { group: group.title, ...article }); continue; }
            const paragraphs = [];
            for (const p of article.paragraphs) {
                if (!said(p.text)) { reject('the paragraph has no "text"', { group: group.title, article: article.title, ...p }); continue; }
                const hit = resolveTaggedCitation(sources, tagIndex, p.source, p.quote);
                const quote = hit && (hit.tagged ? excerptForPassage(hit.passageText, p.visualTraits) : hit.quote);
                if (!quote) {
                    reject('"source" does not name a passage of this book', { group: group.title, article: article.title, ...p });
                    continue;
                }
                const pos = hit.source.meta ? computeParagraphPos(hit.source, hit.offset) : undefined;
                paragraphs.push(wikiParagraph(article.title, { ...p, source: hit.source.id }, quote, pos, hit.passageText));
            }
            if (paragraphs.length) articles.push({ title: article.title.trim(), ...characterMark(article.character), paragraphs });
        }
        if (articles.length) groups.push({ title: group.title.trim(), articles });
    }
    // Two articles with one name in the same answer become one.
    return mergeModularGroups([], groups);
}

function parseModularWiki(raw, evidence, { kindHint = 'auto', tagIndex = null } = {}) {
    const { data } = readJsonObject(raw);
    const groups = wikiGroupsFrom(data?.groups, evidence, tagIndex);
    if (!groups.length) throw httpError(422, t('server.noVerifiedEntry'));
    const kind = kindHint === 'fiction' || kindHint === 'nonfiction'
        ? kindHint
        : (data.kind === 'nonfiction' ? 'nonfiction' : 'fiction');
    return { kind, groups };
}

function mergeModularGroups(baseGroups, incomingGroups) {
    const groups = baseGroups.map(g => ({
        title: g.title,
        articles: g.articles.map(a => ({ ...a, paragraphs: [...a.paragraphs] }))
    }));
    const groupByKey = new Map(groups.map(g => [subjectKey(g.title), g]));
    const articleByKey = new Map();
    for (const g of groups) {
        for (const a of g.articles) articleByKey.set(subjectKey(a.title), a);
    }

    for (const g of incomingGroups) {
        const gKey = subjectKey(g.title);
        let targetGroup = groupByKey.get(gKey);
        for (const a of g.articles) {
            const aKey = subjectKey(a.title);
            const existing = articleByKey.get(aKey);
            if (existing) {
                const signature = p => [p.source, p.quote, p.text].join('|');
                const seen = new Set(existing.paragraphs.map(signature));
                for (const p of a.paragraphs) {
                    if (seen.has(signature(p))) continue;
                    seen.add(signature(p));
                    existing.paragraphs.push(p);
                }
                existing.paragraphs.sort((x, y) => compareWikiPos(x.pos, y.pos));
                existing.firstPos = earliestWikiPos(existing.paragraphs.map(p => p.pos));
                if (a.character && (!existing.character || existing.character === 'other')) existing.character = a.character;
            } else {
                if (!targetGroup) {
                    targetGroup = { title: g.title, articles: [] };
                    groups.push(targetGroup);
                    groupByKey.set(gKey, targetGroup);
                }
                const copy = {
                    title: a.title,
                    ...(a.character ? { character: a.character } : {}),
                    firstPos: earliestWikiPos(a.paragraphs.map(p => p.pos)),
                    paragraphs: [...a.paragraphs].sort((x, y) => compareWikiPos(x.pos, y.pos))
                };
                targetGroup.articles.push(copy);
                articleByKey.set(aKey, copy);
            }
        }
    }
    return groups.filter(g => g.articles.length > 0);
}

function evidenceBatches(items, budget) {
    const batches = [];
    let batch = [], size = 0;
    for (const item of items) {
        if (!item.text) continue;
        for (let offset = 0; offset < item.text.length; offset += budget) {
            const text = item.text.slice(offset, offset + budget);
            if (batch.length && size + text.length > budget) {
                batches.push(batch);
                batch = [];
                size = 0;
            }
            batch.push({ ...item, text });
            size += text.length;
        }
    }
    if (batch.length) batches.push(batch);
    return batches;
}

function createWiki({ db, books, pdfText, pdfPathFor, chatBooks = null, libraryShell = null }) {
    const model = createWikiModel(db);
    const pageModel = createWikiPageModel(db);

    function unpack(uid, bookId, row) {
        if (!row) return null;
        const { lookup, ...wiki } = JSON.parse(row.data);
        const language = normalizeLanguage(wiki.language);
        // Pages belong to one book; a wiki across several volumes shows its notes.
        if (wiki.modular && (wiki.books || []).length < 2) {
            const pages = pageModel.pages(uid, bookId), pictures = pageModel.pictures(uid, bookId);
            for (const { articles = [] } of wiki.groups || []) for (const article of articles) {
                const key = subjectKey(article.title), page = pages.get(key);
                if (page?.language === language) article.page = page;
                if (pictures.has(key)) article.picture = pictures.get(key);
            }
        }
        return { ...wiki, id: row.id };
    }

    /** The whole text of a book as evidence, page by page or in slices of its chapters. */
    async function bookEvidence(book, { volume, deviceTotalPages = null, signal, emit }) {
        const pdf = /\.pdf$/i.test(book.fileName);
        if (pdf) {
            const edition = books.editions?.(book.id)?.find(b => b.editionKind === 'text-layer' && b.userId === book.userId);
            const file = edition || book;
            const rawItems = [];
            let totalPages = 0;
            await pdfText.eachPageText({
                bookId: file.id,
                pdfPath: pdfPathFor(file),
                signal,
                onPage: async (page, count, read) => {
                    totalPages = count;
                    if (page === 1 || page % 25 === 0) {
                        emit({ status: t('server.readingBookPage', { title: book.title, page, total: count }) });
                    }
                    const text = clean(pdfSearchText(await read()));
                    if (!text) return;
                    rawItems.push({
                        id: `B0_P${page}`,
                        label: `${volume != null ? volume + '. cilt · ' : ''}Sayfa ${page}`,
                        text,
                        meta: {
                            bookId: book.id,
                            title: book.title,
                            volume,
                            pdf: true,
                            page,
                            totalPages: count,
                            ratio: page / Math.max(1, count)
                        }
                    });
                }
            });
            signal?.throwIfAborted();
            return { bookMeta: { bookId: book.id, title: book.title, volume, pdf: true, totalPages: Math.max(1, totalPages) }, evidence: rawItems };
        }

        if (!chatBooks?.loadSections) {
            throw httpError(503, t('server.noEpubReader'));
        }
        emit({ status: t('server.readingBookChapters', { title: book.title }) });
        const loaded = await chatBooks.loadSections(book, signal);
        signal?.throwIfAborted();
        const totalChars = loaded.sections.reduce((sum, s) => sum + (s.text?.length || 0), 0);
        const totalPages = (Number.isSafeInteger(deviceTotalPages) && deviceTotalPages > 0)
            ? deviceTotalPages
            : (Number(book.readerPosition?.totalPages) || Math.max(1, Math.ceil(totalChars / 1800)));

        const rawItems = [];
        let cursor = 0;
        let chunkIdx = 1;
        for (const sec of loaded.sections) {
            const text = clean(sec.text || '');
            if (!text) continue;
            for (let off = 0; off < text.length; off += EPUB_SLICE_CHARS) {
                const slice = text.slice(off, off + EPUB_SLICE_CHARS);
                const startChar = cursor + off;
                const ratio = startChar / Math.max(1, totalChars);
                const approxPage = Math.max(1, Math.min(totalPages, Math.ceil(ratio * totalPages)));
                rawItems.push({
                    id: `B0_C${chunkIdx++}`,
                    label: `${volume != null ? volume + '. cilt · ' : ''}${sec.title} (~s. ${approxPage})`,
                    text: slice,
                    meta: {
                        bookId: book.id,
                        title: book.title,
                        volume,
                        pdf: false,
                        section: sec.index,
                        sectionStartChar: off,
                        sectionLength: text.length,
                        sectionRatio: off / Math.max(1, text.length),
                        page: approxPage,
                        totalPages,
                        ratio,
                        startChar,
                        totalChars
                    }
                });
            }
            cursor += text.length;
        }
        return { bookMeta: { bookId: book.id, title: book.title, volume, pdf: false, totalPages, totalSections: loaded.sections.length }, evidence: rawItems };
    }

    async function generate({ uid, book, scope, provider, model: modelName = null, signal, emit, run }) {
        const { context, key, totalPages } = scope, seriesName = seriesInfo(book.title)?.series || '';
        const { bookMeta, evidence } = await bookEvidence(book, { volume: context.volume, deviceTotalPages: totalPages, signal, emit });
        let groups = [], kind = context.kindHint === 'auto' ? null : context.kindHint;
        const passes = evidenceBatches(evidence, PASS_CHARS);
        for (const [i, pass] of passes.entries()) {
            signal?.throwIfAborted();
            emit({ status: passes.length > 1 ? t('server.reviewingPart', { n: i + 1, total: passes.length }) : t('server.reviewingBook') });
            const kindHint = kind || context.kindHint, tagged = tagEvidencePassages(pass);
            const raw = await run(buildModularWikiPrompt({
                seriesTitle: seriesName || book.title,
                booksMeta: [bookMeta],
                kindHint,
                language: context.language,
                evidence: tagged.evidence,
                existingArticles: groups.flatMap(g => g.articles.map(article => ({ group: g.title, title: article.title })))
            }), {
                label: `[${book.title} · ${t('server.callWiki', { part: i + 1, parts: passes.length })}]`, bookId: book.id,
                sources: pass, bookSources: evidence, shell: libraryShell?.forBook(uid, book.id), books: [{ id: book.id, title: book.title }],
                async loadBookSources(bookId) {
                    if (bookId !== book.id) throw httpError(404, t('server.notInWorkspace'));
                    return evidence;
                }
            });
            const parsed = parseModularWiki(raw, pass, { kindHint, tagIndex: tagged.index });
            kind ||= parsed.kind;
            groups = mergeModularGroups(groups, parsed.groups);
        }
        if (!groups.length) throw httpError(422, t('server.nothingReadable'));
        if (!books.get(book.id)) throw httpError(404, t('server.bookLeft'));
        const wiki = {
            modular: true,
            kind: kind || 'fiction',
            language: context.language,
            seriesName,
            books: [bookMeta],
            sources: Object.fromEntries(evidence.map(({ id, meta }) => [id, meta])),
            groups,
            sampled: false,
            pages: evidence.length,
            provider,
            model: modelName,
            created: Date.now(),
            boundary: { ...context, modular: true, kind: kind || 'fiction', bookCount: 1 },
            volumes: []
        };
        const id = randomUUID();
        model.insert(uid, book.id, id, JSON.stringify({ ...wiki, lookup: key }));
        return { ...wiki, id };
    }

    return {
        list(uid) {
            return model.listVersions(uid).filter(row => {
                const book = books.get(row.bookId);
                return book && (!book.userId || book.userId === uid);
            }).map(row => {
                const parsedBooks = row.booksJson ? JSON.parse(row.booksJson) : null;
                return {
                    bookId: row.bookId,
                    id: row.id,
                    created: row.created,
                    provider: row.provider,
                    model: row.model,
                    boundary: row.boundary ? JSON.parse(row.boundary) : null,
                    modular: !!row.modular,
                    fromAtlas: !!row.fromAtlas,
                    ...(isEarlier(row.id) ? { earlier: true } : {}),
                    kind: row.kind || null,
                    seriesName: row.seriesName || '',
                    memberBookIds: Array.isArray(parsedBooks) ? parsedBooks.map(b => b.bookId) : [row.bookId]
                };
            });
        },
        version(uid, book, id) {
            if (typeof id !== 'string' || !id || id.length > 100) throw httpError(400, t('server.badWikiRecord'));
            return unpack(uid, book.id, model.get(uid, book.id, id));
        },
        remove(uid, book, id) {
            if (typeof id !== 'string' || !id || id.length > 100) throw httpError(400, t('server.badWikiRecord'));
            if (!model.remove(uid, book.id, id)) throw httpError(404, t('server.noWikiRecord'));
            if (!model.listVersions(uid).some(row => row.bookId === book.id)) pageModel.forgetBook(uid, book.id);
        },
        saved(uid, book, scope) {
            const row = model.findByLookup(uid, scope.key);
            return row ? unpack(uid, book.id, row) : null;
        },
        generate,
        forget(uid) {
            model.forget(uid);
            pageModel.forget(uid);
        }
    };
}

module.exports = {
    createWiki,
    wikiScope,
    wikiParagraph,
    parseModularWiki,
    wikiGroupsFrom,
    characterMark,
    mergeModularGroups,
    locateQuoteOffset,
    computeParagraphPos,
    placeSources,
    tagEvidencePassages,
    resolveTaggedCitation,
    excerptForPassage
};
