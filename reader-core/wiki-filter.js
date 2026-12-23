// Pure progress-based filtering for modular full-book / full-series wikis.
// Shared between the Node server/tests and the browser Wiki UI.

import { t } from '../frontend/src/i18n/index.js';

/** The place that lies `share` (0..1) of the way through a book, by the lengths of its sections that a wiki keeps in
 *  its `sources`: { section, sectionRatio }. Null for a wiki that was saved without them. */
export function placeAtShare(sources, bookId, share) {
    const sections = Object.values(sources || {})
        .filter(meta => meta?.bookId === bookId && Number.isInteger(meta.section) && Number.isFinite(meta.startChar) && meta.sectionLength > 0)
        .sort((a, b) => a.section - b.section);
    if (!(sections[0]?.totalChars > 0)) return null;
    const reached = share * sections[0].totalChars;
    const { section, startChar, sectionLength } = sections.findLast(meta => meta.startChar <= reached) || sections[0];
    return { section, sectionRatio: Math.max(0, Math.min(1, (reached - startChar) / sectionLength)) };
}

export function compareWikiPos(a, b) {
    if (!a && !b) return 0;
    if (!a) return 1;
    if (!b) return -1;
    const va = a.externalVolume ?? a.volume ?? 0;
    const vb = b.externalVolume ?? b.volume ?? 0;
    if (va !== vb) return va - vb;
    if (a.externalVolume != null || b.externalVolume != null) {
        return (a.externalVolume != null ? -1 : 0) - (b.externalVolume != null ? -1 : 0);
    }
    if (!a.pdf && !b.pdf && Number.isInteger(a.section) && Number.isInteger(b.section) && a.section !== b.section) {
        return a.section - b.section;
    }
    if (!a.pdf && !b.pdf && Number.isInteger(a.section) && a.section === b.section) {
        if (Number.isFinite(a.sectionChar) && Number.isFinite(b.sectionChar) && a.sectionChar !== b.sectionChar) {
            return a.sectionChar - b.sectionChar;
        }
        if (Number.isFinite(a.sectionRatio) && Number.isFinite(b.sectionRatio) && Math.abs(a.sectionRatio - b.sectionRatio) > 1e-6) {
            return a.sectionRatio - b.sectionRatio;
        }
    }
    const ra = Number.isFinite(a.ratio) ? a.ratio : (Number.isFinite(a.page) ? a.page : 0);
    const rb = Number.isFinite(b.ratio) ? b.ratio : (Number.isFinite(b.page) ? b.page : 0);
    if (ra !== rb) return ra - rb;
    return (Number(a.page) || 0) - (Number(b.page) || 0);
}

export function earliestWikiPos(positions) {
    let best = null;
    for (const pos of positions || []) {
        if (!pos) continue;
        if (!best || compareWikiPos(pos, best) < 0) best = pos;
    }
    return best;
}

const normalizedQuote = value => String(value || '').normalize('NFKC').replace(/\s+/gu, ' ').trim();

const clamp01 = n => Math.max(0, Math.min(1, n));

// Normalize a saved book record (modern `readerPosition.locator` OR legacy `chapterIndex`/`pageIndex`/`progress`)
// into a format-safe spoiler cutoff without relying on reflowed screen `totalPages`.
export function normalizeBookCutoff(book, meta = {}) {
    if (!book) return { unread: true, wholeBookRatio: 0 };
    const pdf = meta.pdf ?? /\.pdf$/i.test(book.fileName || '');
    // The reader said that they have read it, wherever they may have left it open.
    if (book.finishedAt) {
        const totalPages = Number(meta.totalPages || book.totalPages || 0) || null;
        return { pdf, unread: false, unlimited: true, wholeBookRatio: 1, ...(pdf ? { targetPage: totalPages || Infinity, totalPages } : {}) };
    }
    const rp = book.readerPosition && typeof book.readerPosition === 'object' ? book.readerPosition : null;
    const loc = rp?.locator && typeof rp.locator === 'object' ? rp.locator : null;
    const rawProgress = Number(book.progress);
    const hasProgress = Number.isFinite(rawProgress) && rawProgress > 0;

    if (pdf) {
        const totalPages = Number(meta.totalPages || book.totalPages || 0) || null;
        let page = null;
        if (Number.isInteger(loc?.section) && loc.section >= 0) page = loc.section + 1;
        else if (Number.isFinite(Number(rp?.globalPage)) && Number(rp.globalPage) > 0) page = Math.floor(Number(rp.globalPage));
        else if (Number.isFinite(Number(book.pageIndex)) && Number(book.pageIndex) > 0) page = Math.floor(Number(book.pageIndex));
        else if (hasProgress && totalPages) page = Math.max(1, Math.round((rawProgress / 100) * totalPages));

        if (!page && !hasProgress) {
            return { pdf: true, unread: true, targetPage: 0, totalPages, wholeBookRatio: 0 };
        }
        const safePage = Math.max(1, page || 1);
        const wholeBookRatio = totalPages ? clamp01(safePage / totalPages) : (hasProgress ? clamp01(rawProgress / 100) : null);
        return { pdf: true, unread: false, targetPage: safePage, totalPages, wholeBookRatio };
    }

    // Reflowable EPUB / HTMLZ: prefer exact spine section + intra-chapter char/ratio, falling back to progress %.
    const section = Number.isInteger(loc?.section) && loc.section >= 0
        ? loc.section
        : (Number.isInteger(rp?.chapterIndex) && rp.chapterIndex >= 0
            ? rp.chapterIndex
            : (Number.isInteger(book.chapterIndex) && book.chapterIndex >= 0 ? book.chapterIndex : null));
    const sectionChar = Number.isInteger(loc?.char) && loc.char >= 0 ? loc.char : null;
    const rawSecRatio = Number.isFinite(loc?.ratio) ? loc.ratio : (Number.isFinite(rp?.scrollRatio) ? rp.scrollRatio : null);
    const sectionRatio = rawSecRatio != null ? clamp01(rawSecRatio) : null;
    const wholeBookRatio = hasProgress ? clamp01(rawProgress / 100) : null;

    const unread = !hasProgress && (section == null || (section === 0 && (sectionChar ?? 0) === 0 && (sectionRatio ?? 0) <= 0.001));
    if (unread) {
        return { pdf: false, unread: true, section: -1, sectionChar: 0, sectionRatio: 0, wholeBookRatio: 0 };
    }
    return {
        pdf: false,
        unread: false,
        section,
        sectionChar,
        sectionRatio: sectionRatio ?? 1,
        wholeBookRatio
    };
}

/** From here on a book counts as read to its end; what follows is an imprint or an advertisement. */
const FINISHED_FROM = 0.995;

/** How far a reader has come in a series, `books` being its volumes in order: the volume they are in and the limit within
 *  it; everything before that volume is read. A volume they marked as read counts with all before it, and after it only
 *  what they have read since. Without a mark it is the furthest volume they have begun. */
export function seriesProgress(books) {
    const places = books.map(book => normalizeBookCutoff(book && { ...book, finishedAt: null }));
    const marked = books.findLastIndex(book => book?.finishedAt);
    let index = marked;
    if (marked < 0) index = Math.max(0, places.findLastIndex(place => !place.unread));
    else while (index + 1 < books.length && !places[index + 1].unread && books[index + 1].positionUpdatedAt > books[marked].finishedAt) {
        index++;
        if (!(places[index].wholeBookRatio >= FINISHED_FROM)) break;
    }
    return { index, cutoff: index === marked ? normalizeBookCutoff(books[index]) : places[index] || { unread: true, wholeBookRatio: 0 } };
}

export function isWikiPosVisible(pos, cutoff, quote) {
    if (!cutoff) return true;
    if (cutoff.unlimited) return true;
    if (!pos) return !cutoff.unread;

    const {
        targetVolume,
        targetPage,
        refTotalPages,
        completedSections,
        bookId,
        visibleText,
        section,
        sectionChar,
        sectionRatio,
        wholeBookRatio
    } = cutoff;

    if (pos.externalVolume != null) {
        return targetVolume == null || pos.externalVolume < targetVolume;
    }
    if (targetVolume != null && pos.volume != null) {
        if (pos.volume < targetVolume) return true;
        if (pos.volume > targetVolume) return false;
    }
    // Asked after the volumes: whoever stands at the first page of one has the earlier ones behind them.
    if (cutoff.unread) return false;

    // Exact EPUB spine-section + intra-chapter offset/ratio comparison (avoids apples-to-oranges whole-book ratio leaks).
    if (!pos.pdf && Number.isInteger(section) && Number.isInteger(pos.section) && (!pos.bookId || !bookId || pos.bookId === bookId)) {
        if (pos.section < section) return true;
        if (pos.section > section) return false;
        if (Number.isFinite(sectionChar) && Number.isFinite(pos.sectionChar)) {
            return pos.sectionChar <= sectionChar;
        }
        if (Number.isFinite(sectionRatio) && Number.isFinite(pos.sectionRatio)) {
            return pos.sectionRatio <= sectionRatio + 1e-6;
        }
        return true;
    }

    // Whole-book normalized ratio cutoff (e.g. legacy EPUB rows without locator or ratio slider).
    if (!pos.pdf && Number.isFinite(wholeBookRatio) && Number.isFinite(pos.ratio) && !Number.isFinite(targetPage)) {
        return pos.ratio <= wholeBookRatio + 1e-6;
    }

    if (!Number.isFinite(targetPage)) return true;

    if (!pos.pdf && Number.isInteger(completedSections) && Number.isInteger(pos.section) && (!pos.bookId || pos.bookId === bookId)) {
        if (pos.section < completedSections) return true;
        const evidence = normalizedQuote(quote);
        return pos.section === completedSections && evidence.length >= 6 && typeof visibleText === 'string' && visibleText.includes(evidence);
    }

    if (pos.pdf && Number.isFinite(pos.page)) {
        return pos.page <= targetPage;
    }
    if (Number.isFinite(pos.ratio)) {
        const total = Number.isFinite(refTotalPages) && refTotalPages > 0
            ? refTotalPages
            : (Number.isFinite(pos.totalPages) && pos.totalPages > 0 ? pos.totalPages : null);
        if (total) {
            if (targetPage >= total) return true;
            const approxPage = Math.max(1, Math.ceil(pos.ratio * total));
            return approxPage <= targetPage;
        }
    }
    if (Number.isFinite(pos.page)) {
        return pos.page <= targetPage;
    }
    return true;
}

/** The volumes of a series with the pages about the books themselves, as far as `visible` goes. */
const volumePages = ({ books }, visible) => books.map(({ page, ...book }) => (page ? {
    ...book, page: filterWikiPage(page, (pos, quote) => visible(pos && { ...pos, volume: book.volume, bookId: book.bookId }, quote))
} : book));

export function filterModularWiki(wiki, viewFilter = {}) {
    const rawGroups = Array.isArray(wiki?.groups) ? wiki.groups : [];
    const totalArticles = rawGroups.reduce((n, g) => n + (Array.isArray(g?.articles) ? g.articles.length : 0), 0);

    if (!wiki?.modular) {
        return {
            groups: rawGroups,
            effectiveKind: 'legacy',
            hiddenArticles: 0,
            hiddenParagraphs: 0,
            totalArticles
        };
    }

    const effectiveKind = viewFilter.mode === 'nonfiction'
        ? 'nonfiction'
        : viewFilter.mode === 'fiction'
            ? 'fiction'
            : (wiki.kind === 'nonfiction' ? 'nonfiction' : 'fiction');

    if (effectiveKind === 'nonfiction') {
        return {
            groups: rawGroups.map(group => ({ ...group, articles: (group.articles || []).map(article => (article.layers ? withPage(article, () => true) : article)) })),
            ...(wiki.series ? { books: wiki.books } : {}),
            effectiveKind: 'nonfiction',
            hiddenArticles: 0,
            hiddenParagraphs: 0,
            totalArticles
        };
    }

    const rawVol = Number(viewFilter?.volume);
    const targetVolume = Number.isFinite(rawVol) && rawVol > 0 ? rawVol : null;
    const rawPage = Number(viewFilter?.page);
    const targetPage = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : Infinity;

    const books = Array.isArray(wiki.books) ? wiki.books : [];
    const matchedBook = (viewFilter?.bookId && books.find(b => b.bookId === viewFilter.bookId))
        || (targetVolume != null && books.find(b => b.volume === targetVolume))
        || books[0]
        || null;
    const rawTotal = Number(viewFilter?.totalPages);
    const refTotalPages = (Number.isFinite(rawTotal) && rawTotal > 0)
        ? rawTotal
        : (Number.isFinite(matchedBook?.totalPages) && matchedBook.totalPages > 0 ? matchedBook.totalPages : null);

    const cutoff = {
        targetVolume,
        targetPage: Number.isFinite(rawPage) && rawPage > 0 ? rawPage : (viewFilter.section != null || viewFilter.wholeBookRatio != null ? NaN : Infinity),
        refTotalPages,
        completedSections: viewFilter.completedSections,
        bookId: matchedBook?.bookId,
        visibleText: normalizedQuote(viewFilter.visibleText),
        unread: !!viewFilter.unread,
        section: Number.isInteger(viewFilter.section) ? viewFilter.section : undefined,
        sectionChar: Number.isFinite(viewFilter.sectionChar) ? viewFilter.sectionChar : undefined,
        sectionRatio: Number.isFinite(viewFilter.sectionRatio) ? viewFilter.sectionRatio : undefined,
        wholeBookRatio: Number.isFinite(viewFilter.wholeBookRatio) ? viewFilter.wholeBookRatio : undefined
    };
    return {
        ...filterWikiGroups(rawGroups, cutoff, p => p.pos || wiki.sources?.[p.source]),
        ...(wiki.series ? { books: volumePages(wiki, (pos, quote) => isWikiPosVisible(pos, cutoff, quote)) } : {}),
        effectiveKind: 'fiction',
        totalArticles
    };
}

/** What a section is called while part of it still lies ahead: its own heading may tell how it ends. */
const PLAIN_HEADINGS = ['look', 'personality', 'story', 'notes'];
const plainHeading = about => t('wikiPage.' + (PLAIN_HEADINGS.includes(about) ? about : 'details'));

/** A written page as far as the reader has come: a text shows once every place it rests on lies behind them. */
export function filterWikiPage(page, visible) {
    const refs = page.refs || [];
    const shown = entry => (entry?.refs?.length
        ? entry.refs.every(i => visible(refs[i]?.pos, refs[i]?.quote))
        : !!entry && visible(entry.pos));
    const only = entry => (shown(entry) ? entry : null);
    return {
        ...page,
        quote: only(page.quote),
        lead: (page.lead || []).filter(shown),
        picture: only(page.picture),
        card: (page.card || []).filter(shown),
        links: (page.links || []).filter(shown),
        sections: (page.sections || []).flatMap(section => {
            const paragraphs = section.paragraphs.filter(shown);
            if (!paragraphs.length) return [];
            const whole = section.title && paragraphs.length === section.paragraphs.length;
            return [{ ...section, ...(whole ? {} : { title: plainHeading(section.about) }), paragraphs }];
        })
    };
}

const statements = ({ lead, card, links, sections }) =>
    lead.length + card.length + links.length + sections.reduce((sum, { paragraphs }) => sum + paragraphs.length, 0);
const nameOf = text => String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** What a volume without a written page contributes: its notes. */
const notesPage = notes => ({
    lead: [], card: [], links: [], refs: notes.map(({ quote, pos }) => ({ quote, pos })),
    sections: notes.length ? [{ title: plainHeading('notes'), about: 'notes', paragraphs: notes.map(({ text }, i) => ({ text, refs: [i] })) }] : []
});

/** One page out of those that two subjects of the same volume have although they are the same: the fuller one, and from the
 *  other the ties it lacks and the stretches of the book it says nothing about. */
export function joinPages(pages) {
    const length = ({ lead, sections }) => [...lead, ...sections.flatMap(({ paragraphs }) => paragraphs)].reduce((sum, { text }) => sum + text.length, 0);
    const [main, ...others] = [...pages].sort((a, b) => length(b) - length(a));
    if (!others.length) return main;
    const lasting = ({ about }) => about === 'look' || about === 'personality';
    const placesOf = ({ refs }, { paragraphs }) => paragraphs.flatMap(entry => (entry.refs || []).flatMap(i => refs[i]?.pos || []));
    const stretch = pos => pos.section ?? pos.page;
    const told = new Set(main.sections.flatMap(section => placesOf(main, section)).map(stretch));
    const refs = [...main.refs], links = [...main.links], more = [];
    let { quote, picture } = main;
    for (const page of others) {
        const first = refs.length, at = entry => entry && { ...entry, refs: (entry.refs || []).map(i => i + first) };
        refs.push(...page.refs);
        quote ||= at(page.quote);
        picture ||= at(page.picture);
        links.push(...page.links.filter(({ to }) => !links.some(link => nameOf(link.to) === nameOf(to))).map(at));
        more.push(...page.sections.filter(section => {
            if (lasting(section)) return ![...main.sections, ...more].some(({ about }) => about === section.about);
            const places = placesOf(page, section);
            return places.filter(pos => !told.has(stretch(pos))).length * 2 > places.length;
        }).map(section => ({ ...section, paragraphs: section.paragraphs.map(at) })));
    }
    const joined = { ...main, quote, picture, refs, links }, sections = [...main.sections, ...more];
    const begins = section => earliestWikiPos(placesOf(joined, section));
    return {
        ...joined,
        sections: more.some(section => !lasting(section)) ? [...sections.filter(lasting), ...sections.filter(section => !lasting(section))
            .sort((a, b) => compareWikiPos(begins(a), begins(b)))] : sections
    };
}

/** One page for a subject out of what the volumes of a series say about it: how the last volume read to its end leaves it,
 *  what the volume being read has added so far, and the story volume by volume. `layers` stand in the order of the volumes:
 *  { volume, bookId, page, notes }. Null while nothing of it may show. */
export function composeSeriesPage(layers, visible) {
    const refs = [];
    const parts = layers.flatMap(({ volume, bookId, page, notes = [] }) => {
        const full = page || notesPage(notes);
        const seen = filterWikiPage(full, (pos, quote) => visible(pos && { ...pos, volume, bookId }, quote));
        if (!statements(seen)) return [];
        const first = refs.length;
        refs.push(...full.refs.map(ref => ({ ...ref, pos: ref.pos && { ...ref.pos, volume, bookId } })));
        const at = entry => entry && { ...entry, refs: (entry.refs || []).map(i => i + first) };
        return [{
            written: !!page, whole: statements(seen) === statements(full), type: seen.type, group: seen.group, language: seen.language,
            quote: at(seen.quote), picture: at(seen.picture), lead: seen.lead.map(at), card: seen.card.map(at), links: seen.links.map(at),
            sections: seen.sections.map(section => ({ ...section, volume, bookId, paragraphs: section.paragraphs.map(at) }))
        }];
    });
    const written = parts.filter(part => part.written);
    if (!written.length) return null;
    // A page of a later volume goes on from the one before and tells how things stand at its own end: until that end is
    // reached the earlier one holds, and only the facts that have come out since stand beside it.
    const base = written.findLast(({ whole }) => whole) || written[0];
    const since = parts.slice(parts.indexOf(base) + 1);
    const card = new Map([base, ...since].flatMap(part => part.card.map(row => [nameOf(row.label), row])));
    const links = new Map();
    for (const link of [...parts].reverse().flatMap(part => part.links)) if (!links.has(nameOf(link.to))) links.set(nameOf(link.to), link);
    const lasting = about => [base, ...since].map(part => part.sections.filter(section => section.about === about)).find(found => found.length) || [];
    const first = field => written.map(part => part[field]).find(Boolean);
    return {
        type: base.type, group: first('group'), language: first('language'),
        quote: base.quote || since.map(({ quote }) => quote).find(Boolean) || null,
        picture: base.picture || since.map(({ picture }) => picture).find(Boolean) || null,
        lead: base.lead, card: [...card.values()], links: [...links.values()], refs,
        sections: [...lasting('look'), ...lasting('personality'),
            ...parts.flatMap(({ sections }) => sections.filter(({ about }) => about !== 'look' && about !== 'personality'))]
    };
}

/** An article with its page as far as `visible` goes; in a series also `home`, the newest volume that tells of it, the
 *  volume its `picture` was drawn for (`pictured`), and `unwritten`: how many of its open volumes only have notes. */
function withPage({ layers, ...article }, visible) {
    if (!layers) return article.page ? { ...article, page: filterWikiPage(article.page, visible) } : article;
    const page = composeSeriesPage(layers, visible);
    const seen = layers.filter(({ volume, bookId, page: own }) => own && composeSeriesPage([{ volume, bookId, page: own }], visible));
    const drawn = seen.findLast(({ picture }) => picture), placed = ({ bookId, volume, title }) => ({ bookId, volume, title });
    const unwritten = layers.filter(({ volume, bookId, page: own, notes = [] }) => !own
        && notes.some(({ pos, quote }) => visible(pos && { ...pos, volume, bookId }, quote))).length;
    return {
        ...article, unwritten, ...(page ? { page } : {}), ...(seen.length ? { home: placed(seen.at(-1)) } : {}),
        ...(drawn ? { picture: drawn.picture, pictured: placed(drawn) } : {})
    };
}

function filterWikiGroups(rawGroups, cutoff, positionOf) {
    let hiddenArticles = 0;
    let hiddenParagraphs = 0;
    const groups = [];

    for (const group of rawGroups) {
        const articles = [];
        for (const article of (group.articles || [])) {
            const allParagraphs = Array.isArray(article.paragraphs) ? article.paragraphs : [];
            const firstPos = article.firstPos || earliestWikiPos(allParagraphs.map(positionOf));
            const firstParagraph = allParagraphs.find(p => compareWikiPos(positionOf(p), firstPos) === 0);
            if (firstPos && !isWikiPosVisible(firstPos, cutoff, firstParagraph?.quote)) {
                hiddenArticles++;
                hiddenParagraphs += allParagraphs.length;
                continue;
            }
            const visibleParagraphs = allParagraphs.filter(p => isWikiPosVisible(positionOf(p), cutoff, p.quote));
            hiddenParagraphs += (allParagraphs.length - visibleParagraphs.length);
            if (!visibleParagraphs.length) {
                hiddenArticles++;
                continue;
            }
            articles.push(withPage({ ...article, paragraphs: visibleParagraphs }, (pos, quote) => isWikiPosVisible(pos, cutoff, quote)));
        }
        if (articles.length) groups.push({ title: group.title, articles });
    }

    return { groups, hiddenArticles, hiddenParagraphs };
}

function resolveDocNotePos(doc, note) {
    if (note?.pos) return note.pos;
    if (!note?.source) return null;
    if (doc?.pdf) {
        const m = String(note.source).match(/^P(\d+)$/u);
        if (m) {
            const page = Number(m[1]);
            return { pdf: true, page, totalPages: doc.total || null, ratio: doc.total ? page / doc.total : null };
        }
    }
    const sp = doc?.sourcePositions?.[note.source];
    if (sp) return { pdf: false, ...sp };
    const m = String(note.source).match(/^C(\d+)$/u);
    if (m) {
        const sec = Number(m[1]) - 1;
        return { pdf: false, section: sec, ratio: doc?.total ? sec / Math.max(1, doc.total) : null };
    }
    return null;
}

// Pure spoiler filter for the Library Concept Map.
// - Nonfiction books (`doc.kind === 'nonfiction'`) are ALWAYS exempt (100% visible).
// - Fiction books filter notes, themes (hidden if all occurrences are unread), and cross-book links
//   (BOTH `from` AND `to` endpoints must pass visibility so future twists never leak via link explanations).
export function filterLibraryMapForSpoilers(graph, cutoffsByBookId = {}) {
    if (!graph || !Array.isArray(graph.documents)) return { graph, hiddenNotes: 0, hiddenLinks: 0, hiddenThemes: 0 };
    const lookup = cutoffsByBookId instanceof Map
        ? id => cutoffsByBookId.get(id)
        : id => cutoffsByBookId?.[id];

    let hiddenNotes = 0;
    const noteIndexMap = []; // docIdx -> Map(oldNoteIdx -> newNoteIdx)
    const visibleDocs = new Set();

    const documents = graph.documents.map((doc, docIdx) => {
        const isNonfiction = doc.kind === 'nonfiction' || doc.study === true;
        const cutoff = isNonfiction ? { unlimited: true } : (lookup(doc.id) || { unlimited: true });
        if (!cutoff.unread) visibleDocs.add(docIdx);

        const indexMap = new Map();
        const notes = [];
        for (const [oldIdx, note] of (doc.notes || []).entries()) {
            const pos = resolveDocNotePos(doc, note);
            if (isNonfiction || isWikiPosVisible(pos, cutoff, note.quote)) {
                indexMap.set(oldIdx, notes.length);
                notes.push(pos && !note.pos ? { ...note, pos } : note);
            } else {
                hiddenNotes++;
            }
        }
        noteIndexMap.push(indexMap);

        const themes = (doc.themes || []).filter(t => {
            if (isNonfiction) return true;
            const pos = resolveDocNotePos(doc, t);
            return isWikiPosVisible(pos, cutoff, t.quote);
        });

        return {
            ...doc,
            notes,
            ...(Array.isArray(doc.wikiGroups) && !cutoff.unlimited ? {
                wikiGroups: filterWikiGroups(doc.wikiGroups, cutoff, p => resolveDocNotePos(doc, p)).groups
            } : {}),
            ...(doc.themes ? { themes } : {}),
            ...(cutoff.unread && !isNonfiction ? { spoilerLocked: true } : {})
        };
    });

    let hiddenLinks = 0;
    for (let docIdx = 0; docIdx < documents.length; docIdx++) {
        const rawDoc = graph.documents[docIdx];
        if (!Array.isArray(rawDoc?.links)) continue;
        const idxMap = noteIndexMap[docIdx];
        const keptLocalLinks = [];
        for (const link of rawDoc.links) {
            const from = idxMap?.get(link?.from);
            const to = idxMap?.get(link?.to);
            if (from != null && to != null && from !== to) {
                keptLocalLinks.push({ ...link, from, to });
            } else {
                hiddenLinks++;
            }
        }
        documents[docIdx] = { ...documents[docIdx], links: keptLocalLinks };
    }

    const remapRef = ref => {
        if (!ref || !Number.isInteger(ref.book)) return null;
        const doc = documents[ref.book];
        if (!doc) return null;
        const isNonfiction = doc.kind === 'nonfiction' || doc.study === true;
        const cutoff = isNonfiction ? { unlimited: true } : (lookup(doc.id) || { unlimited: true });
        if (!isNonfiction && cutoff.unread) return null;
        if (ref.note != null) {
            const nextNote = noteIndexMap[ref.book]?.get(ref.note);
            if (nextNote == null) return null;
            return { ...ref, note: nextNote };
        }
        // An article of a whole-series wiki may start in another volume; its place says nothing about this one.
        if (ref.pos && (!ref.pos.bookId || ref.pos.bookId === doc.id) && !isNonfiction && !isWikiPosVisible(ref.pos, cutoff)) return null;
        if (ref.page != null && doc.pdf && !isNonfiction && !isWikiPosVisible({ pdf: true, page: ref.page }, cutoff)) return null;
        return ref;
    };

    const links = [];
    for (const link of (graph.links || [])) {
        const from = remapRef(link.from);
        const to = remapRef(link.to);
        if (from && to) links.push({ ...link, from, to });
        else hiddenLinks++;
    }

    let hiddenThemes = 0;
    const themes = [];
    const nameOf = ({ book, note, wikiTitle }) => documents[book].notes[note]?.title || wikiTitle || documents[book].title;
    for (const theme of (graph.themes || [])) {
        const steps = theme.refs || [];
        const refs = steps.map(remapRef).filter(Boolean);
        const books = [...new Set(refs.map(r => r.book))];
        // The name and the summary tell the whole storyline, so both wait until its last step has been read.
        // Until then it goes by the step it began with; one step alone is not a line yet.
        if (refs.length === steps.length && (theme.books || []).every(b => visibleDocs.has(b))) {
            themes.push({ ...theme, refs, books: books.length ? books : theme.books || [] });
        } else if (refs.length > 1) {
            const { summary, ...open } = theme;
            themes.push({ ...open, title: nameOf(refs[0]) + '…', refs, books });
        } else {
            hiddenThemes++;
        }
    }

    const paths = (graph.paths || [])
        .map(p => ({ ...p, steps: (p.steps || []).map(s => { const r = remapRef(s); return r ? { ...s, ...r } : null; }).filter(Boolean) }))
        .filter(p => p.steps.length);

    return {
        graph: { ...graph, documents, links, ...(graph.themes ? { themes } : {}), paths },
        hiddenNotes,
        hiddenLinks,
        hiddenThemes
    };
}
