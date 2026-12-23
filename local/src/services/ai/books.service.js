'use strict';

const fs = require('node:fs/promises');
const { archiveTexts, archiveChapters, archivePreview, htmlText } = require('../../../book-search');
const { clean } = require('../../utils/text');
const { foldQuery, foldText, sectionHits, pdfSearchText } = require('../../../../reader-core/reader-search.js');
const { seriesInfo } = require('../../../../reader-core/wiki-sources.js');
const { getLocale, t } = require('../../utils/locale');

const KEPT_BOOKS = 16;
const MAX_SNIPPET_CHARS = 520;
const MAX_READ_CHARS = 8000;
const MAX_SEARCH_HITS_PER_BOOK = 8;

const isPdf = book => typeof book?.fileName === 'string' && /\.pdf$/i.test(book.fileName);
const isArchive = book => typeof book?.fileName === 'string' && /\.(epub|htmlz|zip)$/i.test(book.fileName);
const isEpub = book => typeof book?.fileName === 'string' && /\.epub$/i.test(book.fileName);
const visibleBook = (book, uid) => !!book && (!book.userId || book.userId === uid) && book.editionKind !== 'text-layer';

function normalizeSeriesName(text) {
    return clean(String(text || '')
        .replace(/\.(?:pdf|epub|htmlz?|zip)$/iu, '')
        .replace(/[\[(][^\])]*[\])]/gu, ' ')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]+/gu, ' '));
}

function parseTrailingVolume(title) {
    const base = String(title || '')
        .replace(/\.(?:pdf|epub|htmlz?|zip)$/iu, '')
        .replace(/[\[(][^\])]*[\])]/gu, ' ')
        .trim();
    const match = base.match(/^(.+?)[\s,:–_-]+(?:(?:book|part|kitap|cilt|vol(?:ume)?\.?)\s*)?(\d{1,3})(?:[\s,:–_-]+.+)?$/iu);
    if (!match) return null;
    const prefix = normalizeSeriesName(match[1]);
    const volume = Number(match[2]);
    if (!prefix || prefix.length < 3 || !Number.isInteger(volume) || volume < 1 || volume > 500) return null;
    return { series: prefix, volume };
}

function commonWordPrefix(a, b) {
    const wa = a.split(' ').filter(Boolean);
    const wb = b.split(' ').filter(Boolean);
    const stop = new Set(['the', 'and', 'of', 've', 'ile', 'bir', 'to', 'in', 'a', 'an', 'for', 'on']);
    const shared = [];
    for (let i = 0; i < Math.min(wa.length, wb.length); i++) {
        if (wa[i] !== wb[i]) break;
        shared.push(wa[i]);
    }
    const meaningful = shared.filter(w => !stop.has(w) && w.length >= 2);
    if (shared.length >= 2 && meaningful.length >= 2 && shared.join(' ').length >= 8) {
        return shared.join(' ');
    }
    return null;
}

function analyzeSeries(catalog) {
    const infoById = new Map();
    const numberedBuckets = new Map();
    const normalizedTitles = new Map();

    for (const book of catalog) {
        const explicit = seriesInfo(book.title);
        if (explicit) {
            infoById.set(book.id, { series: normalizeSeriesName(explicit.series), volume: explicit.volume, explicit: true });
        } else {
            const candidate = parseTrailingVolume(book.title);
            if (candidate) {
                const list = numberedBuckets.get(candidate.series) || [];
                list.push({ book, volume: candidate.volume });
                numberedBuckets.set(candidate.series, list);
            }
        }
        normalizedTitles.set(book.id, normalizeSeriesName(book.title));
    }

    for (const [series, items] of numberedBuckets) {
        if (items.length < 2) continue;
        if (new Set(items.map(item => item.volume)).size < 2) continue;
        for (const { book, volume } of items) {
            if (!infoById.has(book.id)) infoById.set(book.id, { series, volume, explicit: false });
        }
    }

    const groupById = new Map();
    for (const book of catalog) {
        const known = infoById.get(book.id);
        if (known) groupById.set(book.id, known.series);
    }
    for (let i = 0; i < catalog.length; i++) {
        for (let j = i + 1; j < catalog.length; j++) {
            const a = catalog[i], b = catalog[j];
            const prefix = commonWordPrefix(normalizedTitles.get(a.id), normalizedTitles.get(b.id));
            if (!prefix) continue;
            if (!groupById.has(a.id)) groupById.set(a.id, prefix);
            if (!groupById.has(b.id)) groupById.set(b.id, prefix);
        }
    }

    return {
        seriesOf: id => infoById.get(id) || null,
        groupOf: id => groupById.get(id) || null
    };
}

function createAiBooks({ books, pdfText, pdfPathFor, archivePathFor, textLayers }) {
    const cache = new Map();

    function canonicalBook(book) {
        if (!book) return null;
        if (book.editionKind === 'text-layer' && book.editionOf) return books.get(book.editionOf) || book;
        return book;
    }

    function readablePdfBook(book) {
        const edition = textLayers?.editionOf?.(book) ||
            books.editions?.(book.id)?.find(b => b.editionKind === 'text-layer' && b.userId === book.userId);
        return edition || book;
    }

    function keepCached(key, value) {
        if (cache.has(key)) cache.delete(key);
        cache.set(key, value);
        while (cache.size > KEPT_BOOKS) cache.delete(cache.keys().next().value);
        return value;
    }

    /** What the book's own contents call its sections: [{ section, title }], [] where it does not say. */
    async function chapterTitles(book) {
        if (!isEpub(book)) return [];
        try { return await archiveChapters(archivePathFor(book)); }
        catch { return []; }
    }

    /** Who wrote the book, by its record or its file; '' where neither says. */
    async function authorOf(book) {
        if (book.author || !isEpub(book)) return book.author || '';
        try { return (await archivePreview(archivePathFor(book))).metadata.author || ''; }
        catch { return ''; }
    }

    async function loadSections(book, signal) {
        const pdf = isPdf(book);
        const target = pdf ? readablePdfBook(book) : book;
        const filePath = pdf ? pdfPathFor(target) : archivePathFor(target);
        if (!filePath) throw new Error('Kitap dosyası yolu bulunamadı.');
        const stats = await fs.stat(filePath);
        // The section titles are in the language of the request.
        const key = `${target.id}:${stats.size}:${stats.mtimeMs}:${getLocale()}`;
        const existing = cache.get(key);
        if (existing) return keepCached(key, existing);

        const sections = [];
        let emptyPages = 0;

        if (pdf) {
            const toc = books.toc?.(book.id) || [];
            const titleForPage = page => {
                let current = '';
                for (const item of toc) {
                    if (Number.isInteger(item?.page) && item.page <= page && item.title) current = item.title;
                }
                return current ? t('common.page', { page }) + ' · ' + current : t('common.page', { page });
            };
            await pdfText.eachPageText({
                bookId: target.id,
                pdfPath: filePath,
                signal,
                onPage: async (page, total, read) => {
                    const text = pdfSearchText(await read()).replace(/\s+/gu, ' ').trim();
                    if (!text) emptyPages++;
                    sections.push({ index: page - 1, page, title: titleForPage(page), text });
                }
            });
        } else {
            const texts = isArchive(target)
                ? await archiveTexts(filePath, isEpub(target))
                : [htmlText(await fs.readFile(filePath, { encoding: 'utf8', signal }))];
            const toc = books.toc?.(book.id) || [];
            for (let i = 0; i < texts.length; i++) {
                const text = String(texts[i] || '').replace(/\s+/gu, ' ').trim();
                const tocMatch = toc[i]?.title ? clean(toc[i].title) : '';
                const chapter = t('common.chapter', { number: i + 1 });
                const label = tocMatch && isEpub(target) && toc.length === texts.length
                    ? `${chapter} · ${tocMatch}`
                    : isEpub(target) ? chapter : t('textLayer.menu');
                sections.push({ index: i, page: null, title: label, text });
            }
        }

        signal?.throwIfAborted();
        return keepCached(key, {
            pdf,
            sections,
            emptyPages,
            hasText: sections.some(s => s.text.length > 0),
            foldedFull: new Map()
        });
    }

    function resolveAccess(book, { activeId, currentContext, scopeMode, scopeBooks, spoilerMode, series, closed = false }) {
        const activeSeries = activeId ? series.seriesOf(activeId) : null;
        const activeGroup = activeId ? series.groupOf(activeId) : null;
        const mySeries = series.seriesOf(book.id);
        const myGroup = series.groupOf(book.id);
        const sameNumberedSeries = !!(activeSeries && mySeries && activeSeries.series === mySeries.series);
        const sameGroup = !!(activeGroup && myGroup && activeGroup === myGroup);
        const isCurrent = book.id === activeId;
        const isSelected = scopeBooks.includes(book.id);
        const later = sameNumberedSeries && mySeries.volume > activeSeries.volume && !isSelected && !book.finishedAt;

        let inScope = false;
        if (scopeMode === 'library') inScope = true;
        else if (scopeMode === 'selected') inScope = isSelected || isCurrent;
        else if (scopeMode === 'series') inScope = isCurrent || sameNumberedSeries || sameGroup;
        else if (scopeMode === 'book') inScope = isCurrent;
        else inScope = isCurrent || (sameNumberedSeries && mySeries.volume <= activeSeries.volume) || !activeId;

        let maxPage = Infinity;
        let maxSection = Infinity;
        let activeEndSnippet = '';
        let activeRatio = 1;
        let boundaryNote = 'full text';

        if (spoilerMode === 'reading') {
            if (later) {
                boundaryNote = 'later volume (spoiler protection)';
            } else if (book.finishedAt) {
                boundaryNote = 'read (full text)';
            } else if (sameNumberedSeries && mySeries.volume < activeSeries.volume) {
                boundaryNote = 'earlier volume (full text)';
            } else if (isCurrent) {
                const pos = book.readerPosition;
                if (isPdf(book)) {
                    const livePage = Number(currentContext?.page) || 0;
                    const savedPage = Number(pos?.globalPage ?? book.pageIndex) || 0;
                    maxPage = Math.max(1, livePage, savedPage);
                    boundaryNote = `up to the end of page ${maxPage}`;
                } else if (isEpub(book)) {
                    const liveCh = Number.isSafeInteger(currentContext?.chapterIndex) ? currentContext.chapterIndex : -1;
                    const savedCh = Number.isSafeInteger(pos?.chapterIndex) ? pos.chapterIndex : (Number.isSafeInteger(book.chapterIndex) ? book.chapterIndex : -1);
                    maxSection = Math.max(0, liveCh, savedCh);
                    if (liveCh >= savedCh && liveCh >= 0) {
                        activeEndSnippet = clean(currentContext?.chapterEndSnippet || '');
                        activeRatio = Number.isFinite(currentContext?.chapterRatio) ? Math.max(0.05, Math.min(1, currentContext.chapterRatio)) : 1;
                    } else if (pos?.scrollRatio != null) {
                        activeRatio = Math.max(0.05, Math.min(1, Number(pos.scrollRatio) + 0.12));
                    }
                    boundaryNote = `up to the place read in section ${maxSection + 1}`;
                } else {
                    maxSection = 0;
                    activeEndSnippet = clean(currentContext?.chapterEndSnippet || '');
                    activeRatio = Number.isFinite(currentContext?.chapterRatio)
                        ? Math.max(0.05, Math.min(1, currentContext.chapterRatio))
                        : (book.readerPosition?.scrollRatio != null ? Math.max(0.1, Math.min(1, Number(book.readerPosition.scrollRatio) + 0.12)) : 1);
                    boundaryNote = 'up to the place read';
                }
            } else {
                const progress = Number(book.progress) || 0;
                const pos = book.readerPosition;
                if ((closed || progress > 5) && progress < 95 && pos) {
                    if (isPdf(book)) {
                        maxPage = Math.max(1, Number(pos.globalPage ?? book.pageIndex) || 1);
                        boundaryNote = `up to the end of page ${maxPage} (%${Math.round(progress)})`;
                    } else if (isEpub(book) && Number.isSafeInteger(pos.chapterIndex)) {
                        maxSection = Math.max(0, pos.chapterIndex);
                        if (pos.scrollRatio != null) activeRatio = Math.max(0.05, Math.min(1, Number(pos.scrollRatio) + 0.12));
                        boundaryNote = `up to the place read in section ${maxSection + 1} (%${Math.round(progress)})`;
                    }
                }
            }
        }

        const canOpenOnDemand = scopeMode === 'auto' || scopeMode === 'library' ||
            (scopeMode === 'series' && (sameNumberedSeries || sameGroup)) || inScope;
        const futureSeriesVolume = spoilerMode === 'reading' && later;

        return {
            allowed: !futureSeriesVolume && canOpenOnDemand,
            canInspectFull: canOpenOnDemand,
            futureSeriesVolume,
            closed,
            spoilerMode,
            inScope,
            canOpenOnDemand,
            sameSeries: sameNumberedSeries || sameGroup,
            volume: mySeries?.volume ?? null,
            seriesName: mySeries?.series || myGroup || null,
            maxPage,
            maxSection,
            activeEndSnippet,
            activeRatio,
            boundaryNote
        };
    }

    function sectionCutoff(loaded, section, access) {
        if (access.futureSeriesVolume) return 0;
        if (loaded.pdf) return section.page > access.maxPage ? 0 : section.text.length;
        if (section.index > access.maxSection) return 0;
        if (section.index < access.maxSection || access.maxSection === Infinity) return section.text.length;
        const text = section.text;
        if (!text) return 0;
        if (access.activeEndSnippet && access.activeEndSnippet.length >= 12) {
            const needle = foldQuery(access.activeEndSnippet.slice(-80));
            if (needle.length >= 8) {
                const folded = foldText(text);
                const idx = folded.text.indexOf(needle);
                if (idx >= 0) {
                    const last = folded.map[idx + needle.length - 1];
                    return Math.min(text.length, last + 2);
                }
            }
        }
        if (access.activeRatio < 1) {
            return Math.min(text.length, Math.max(400, Math.ceil(text.length * access.activeRatio)));
        }
        return text.length;
    }

    function isSectionBeyondBoundary(loaded, section, access, matchOffset = 0) {
        if (!access || access.spoilerMode === 'full') return false;
        if (access.futureSeriesVolume) return true;
        if (loaded.pdf) return section.page > access.maxPage;
        if (section.index > access.maxSection) return true;
        if (section.index < access.maxSection || access.maxSection === Infinity) return false;
        return matchOffset >= sectionCutoff(loaded, section, access);
    }

    /** The text a catalog entry may show: a closed one ends where reading stands. */
    async function entrySections(entry, signal) {
        const loaded = await loadSections(entry.book, signal);
        if (!entry.access.closed) return loaded;
        const sections = loaded.sections.flatMap(section => {
            const end = sectionCutoff(loaded, section, entry.access);
            return end ? [end < section.text.length ? { ...section, text: section.text.slice(0, end) } : section] : section.text ? [] : [section];
        });
        const last = sections.findLastIndex(section => section.text);
        return { ...loaded, sections: sections.slice(0, last + 1), foldedFull: new Map() };
    }

    /** `knownBooks` closes the catalog: only these books, and none of their text past the reading position. */
    async function buildCatalog(uid, { activeBookId = null, currentContext = null, scopeMode = 'auto', scopeBooks = [], spoilerMode = 'reading', knownBooks = null } = {}) {
        const shelf = books.forUser(uid).filter(b => visibleBook(b, uid));
        const raw = knownBooks ? shelf.filter(b => knownBooks.has(b.id)) : shelf;
        const activeBook = canonicalBook(activeBookId ? raw.find(b => b.id === activeBookId) || books.get(activeBookId) : null);
        const activeId = activeBook && visibleBook(activeBook, uid) ? activeBook.id : null;
        const series = analyzeSeries(shelf);

        const entries = raw.map(book => ({
            book,
            access: resolveAccess(book, { activeId, currentContext, scopeMode, scopeBooks, spoilerMode, series, closed: !!knownBooks })
        }));

        entries.sort((a, b) => {
            if (a.book.id === activeId) return -1;
            if (b.book.id === activeId) return 1;
            if (a.access.inScope !== b.access.inScope) return a.access.inScope ? -1 : 1;
            if (a.access.sameSeries !== b.access.sameSeries) return a.access.sameSeries ? -1 : 1;
            if (a.access.volume != null && b.access.volume != null && a.access.sameSeries && b.access.sameSeries) {
                return a.access.volume - b.access.volume;
            }
            return (b.book.positionUpdatedAt || b.book.addedAt || 0) - (a.book.positionUpdatedAt || a.book.addedAt || 0);
        });

        const byRef = new Map();
        const byId = new Map();
        const items = entries.map((entry, idx) => {
            const ref = 'B' + idx;
            const item = {
                ref,
                id: entry.book.id,
                title: entry.book.title,
                pdf: isPdf(entry.book),
                active: entry.book.id === activeId,
                access: entry.access,
                book: entry.book
            };
            byRef.set(ref, item);
            byId.set(entry.book.id, item);
            return item;
        });

        return {
            activeRef: activeId ? byId.get(activeId)?.ref || null : null,
            closed: !!knownBooks,
            items,
            resolve(token) {
                if (typeof token !== 'string') return null;
                const key = token.trim();
                if (!key) return null;
                if (key === 'current' && activeId) return byId.get(activeId) || null;
                const direct = byRef.get(key.toUpperCase()) || byId.get(key);
                if (direct) return direct;
                if (/^B\d+$/i.test(key) || key === 'current') return null;
                const folded = normalizeSeriesName(key);
                if (!folded) return null;
                const exact = items.find(item => normalizeSeriesName(item.title) === folded);
                if (exact) return exact;
                const target = seriesInfo(key) || parseTrailingVolume(key);
                if (target) {
                    const seriesName = normalizeSeriesName(target.series);
                    return items.find(item => item.access.seriesName === seriesName && item.access.volume === target.volume) || null;
                }
                return items.find(item => normalizeSeriesName(item.title).includes(folded)) || null;
            },
            summaryList(offset = 0) {
                return items.slice(offset, offset + 80).map(item => ({
                    ref: item.ref,
                    title: item.title,
                    type: item.pdf ? 'pdf' : 'epub',
                    active: item.active,
                    inScope: item.access.inScope,
                    openable: item.access.allowed,
                    inspectable: item.access.canInspectFull,
                    series: item.access.seriesName,
                    volume: item.access.volume,
                    boundary: item.access.boundaryNote
                }));
            }
        };
    }

    async function searchBook(entry, query, signal) {
        if (!entry.access.canInspectFull) {
            return { ref: entry.ref, title: entry.title, blocked: true, error: entry.access.boundaryNote };
        }
        const foldedQuery = foldQuery(String(query || '').slice(0, 300));
        if (!foldedQuery || foldedQuery.length < 2) {
            return { ref: entry.ref, title: entry.title, hits: [], error: 'Arama ifadesi en az iki karakter olmalı.' };
        }
        const loaded = await entrySections(entry, signal);
        if (!loaded.hasText) {
            return {
                ref: entry.ref,
                title: entry.title,
                hits: [],
                warning: loaded.pdf
                    ? 'Bu PDF’in taranmış sayfalarında henüz okunabilir metin katmanı yok (kitap kartının Metin menüsünden metin katmanı oluşturulabilir).'
                    : 'Kitapta okunabilir metin bulunamadı.'
            };
        }

        const hits = [];
        for (const section of loaded.sections) {
            signal?.throwIfAborted();
            const text = section.text;
            if (!text) continue;
            let folded = loaded.foldedFull.get(section.index);
            if (!folded) {
                folded = foldText(text);
                loaded.foldedFull.set(section.index, folded);
            }
            const found = sectionHits({ source: text, folded }, foldedQuery, section.index, 6);
            let lastCenter = -1000;
            for (const match of found) {
                if (match.start - lastCenter < 350) continue;
                lastCenter = match.start;
                const half = Math.floor(MAX_SNIPPET_CHARS / 2);
                const start = Math.max(0, match.start - half);
                const end = Math.min(text.length, match.end + half);
                hits.push({
                    bookId: entry.id,
                    title: entry.title,
                    isPdf: loaded.pdf,
                    page: section.page,
                    sectionIndex: section.index,
                    label: `${entry.title} · ${section.title}`,
                    sectionTitle: section.title,
                    offset: match.start,
                    snippet: (start > 0 ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : ''),
                    quote: text.slice(Math.max(0, match.start - 20), Math.min(text.length, match.end + 60)).trim().slice(0, 120),
                    beyondBoundary: isSectionBeyondBoundary(loaded, section, entry.access, match.start)
                });
                if (hits.length >= MAX_SEARCH_HITS_PER_BOOK) break;
            }
            if (hits.length >= MAX_SEARCH_HITS_PER_BOOK) break;
        }

        if (!hits.length) {
            const tokens = [...new Set(foldedQuery.split(/\s+/).filter(t => t.length >= 2))];
            if (tokens.length >= 2) {
                const candidates = [];
                for (const section of loaded.sections) {
                    if (!section.text) continue;
                    let folded = loaded.foldedFull.get(section.index);
                    if (!folded) {
                        folded = foldText(section.text);
                        loaded.foldedFull.set(section.index, folded);
                    }
                    const matched = tokens.map(t => ({ token: t, at: folded.text.indexOf(t) })).filter(x => x.at >= 0);
                    if (matched.length < Math.min(tokens.length, 2)) continue;
                    matched.sort((a, b) => a.at - b.at);
                    const srcAt = folded.map[matched[0].at] ?? 0;
                    const start = Math.max(0, srcAt - 120);
                    const end = Math.min(section.text.length, srcAt + MAX_SNIPPET_CHARS - 120);
                    candidates.push({
                        score: matched.length,
                        hit: {
                            bookId: entry.id,
                            title: entry.title,
                            isPdf: loaded.pdf,
                            page: section.page,
                            sectionIndex: section.index,
                            label: `${entry.title} · ${section.title}`,
                            sectionTitle: section.title,
                            offset: srcAt,
                            snippet: (start > 0 ? '…' : '') + section.text.slice(start, end).trim() + (end < section.text.length ? '…' : ''),
                            quote: section.text.slice(srcAt, Math.min(section.text.length, srcAt + 80)).trim(),
                            beyondBoundary: isSectionBeyondBoundary(loaded, section, entry.access, srcAt)
                        }
                    });
                }
                candidates.sort((a, b) => b.score - a.score);
                for (const c of candidates.slice(0, 5)) hits.push(c.hit);
            }
        }

        return {
            ref: entry.ref,
            title: entry.title,
            boundary: entry.access.boundaryNote,
            hits,
            ...(loaded.pdf && loaded.emptyPages > 0 && !hits.length ? { note: `Not: ${loaded.emptyPages} sayfada metin katmanı yok.` } : {})
        };
    }

    async function readBook(entry, { from = 1, to = null, offset = 0 } = {}, signal) {
        if (!entry.access.canInspectFull) {
            return { ref: entry.ref, title: entry.title, blocked: true, error: entry.access.boundaryNote };
        }
        const loaded = await entrySections(entry, signal);
        if (!loaded.hasText) {
            return {
                ref: entry.ref,
                title: entry.title,
                text: '',
                warning: loaded.pdf
                    ? 'Bu PDF taranmış görünüyor; okunabilir metin katmanı bulunamadı.'
                    : 'Kitapta okunabilir metin bulunamadı.'
            };
        }
        const startNum = Math.max(1, Number(from) || 1);
        const endNum = Math.max(startNum, Number(to) || startNum);
        const charOffset = Math.max(0, Number(offset) || 0);

        const chunks = [];
        const sources = [];
        let remaining = MAX_READ_CHARS;
        let nextOffset = null;
        let beyondBoundary = false;

        for (let num = startNum; num <= endNum && remaining > 0; num++) {
            const section = loaded.sections[num - 1];
            if (!section) break;
            const text = section.text;
            const sliceFrom = num === startNum ? Math.min(charOffset, text.length) : 0;
            const piece = text.slice(sliceFrom, sliceFrom + remaining);
            if (sliceFrom + piece.length < text.length) {
                nextOffset = { section: num, offset: sliceFrom + piece.length };
            }
            const pastBoundary = isSectionBeyondBoundary(loaded, section, entry.access, sliceFrom + piece.length);
            if (pastBoundary) beyondBoundary = true;
            if (piece) {
                const tag = pastBoundary ? ' · BEYOND READING POSITION' : '';
                chunks.push(`[${section.title}${tag}]\n${piece}`);
                sources.push({
                    bookId: entry.id,
                    title: entry.title,
                    isPdf: loaded.pdf,
                    page: section.page,
                    sectionIndex: section.index,
                    label: `${entry.title} · ${section.title}`,
                    sectionTitle: section.title,
                    offset: sliceFrom,
                    quote: piece.slice(0, 100).trim(),
                    beyondBoundary: pastBoundary
                });
                remaining -= piece.length;
            }
        }

        return {
            ref: entry.ref,
            title: entry.title,
            boundary: entry.access.boundaryNote,
            boundaryReached: false,
            beyondBoundary,
            nextOffset,
            text: chunks.join('\n\n'),
            sources
        };
    }

    async function tocBook(entry, signal) {
        if (!entry.access.canInspectFull) {
            return { ref: entry.ref, title: entry.title, blocked: true, error: entry.access.boundaryNote };
        }
        const loaded = await entrySections(entry, signal);
        const sections = loaded.sections.map(section => ({
            number: section.index + 1,
            title: section.title,
            chars: section.text.length,
            ...(isSectionBeyondBoundary(loaded, section, entry.access, 0) ? { beyondBoundary: true } : {})
        }));
        return {
            ref: entry.ref,
            title: entry.title,
            totalSections: loaded.sections.length,
            allowedSections: sections.length,
            boundary: entry.access.boundaryNote,
            sections: sections.slice(0, 120)
        };
    }

    return {
        visibleBook,
        canonicalBook,
        readablePdfBook,
        buildCatalog,
        chapterTitles,
        authorOf,
        loadSections,
        isSectionBeyondBoundary,
        searchBook,
        readBook,
        tocBook,
        listUserBooks(uid) {
            return books.forUser(uid).filter(b => visibleBook(b, uid)).map(b => ({
                id: b.id,
                title: b.title,
                pdf: isPdf(b),
                progress: Number(b.progress) || 0,
                page: b.readerPosition?.globalPage ?? b.pageIndex ?? null
            }));
        }
    };
}

module.exports = { createAiBooks, createChatBooks: createAiBooks, analyzeSeries, visibleBook, isPdf, isEpub, isArchive };
