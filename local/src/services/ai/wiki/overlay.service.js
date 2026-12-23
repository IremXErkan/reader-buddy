'use strict';
// Resolves spoiler-safe visible book wiki entries for the Library Atlas / Obsidian vault overlay.

const { isEarlier } = require('../../../models/wiki.model');
const { seriesInfo } = require('../../../../../reader-core/wiki-sources.js');
const { filterModularWiki, normalizeBookCutoff } = require('../../../../../reader-core/wiki-filter.js');
const { clean, stripWikiMarkup } = require('../../../utils/text');

function visibleBook(book, uid) {
    return !!(book && (!book.userId || book.userId === uid) && book.editionKind !== 'text-layer');
}

function bookReadPosition(book, scope) {
    const info = seriesInfo(book.title || '');
    const page = Number(scope?.page ?? book.readerPosition?.globalPage ?? book.pageIndex) || 1;
    const totalPages = Number(book.readerPosition?.totalPages) || null;
    return {
        bookId: book.id,
        volume: info?.volume ?? null,
        page: Math.max(1, page),
        totalPages
    };
}

// Load every visible saved wiki entry for the user's books.
// Fiction modular wikis are filtered to the user's current reading position; nonfiction stays unlimited.
function loadVisibleWikiEntries({ db, books, uid, targets = [], includeAll = false, includeUnified = false }) {
    const scopes = new Map(targets.map(t => [t.id, t]));
    const userBooks = (typeof books?.forUser === 'function' ? books.forUser(uid) : [])
        .filter(b => visibleBook(b, uid));
    const bookById = new Map(userBooks.map(b => [b.id, b]));
    if (!userBooks.length) return [];

    let rows = [];
    try {
        rows = db.prepare('SELECT book_id AS bookId, scope AS id, data FROM reader_wikis WHERE uid=? ORDER BY rowid DESC').all(uid);
    } catch {
        return [];
    }

    const seenBookIds = new Set();
    const entries = [];

    for (const row of rows) {
        const rowId = String(row.id || '');
        if (rowId.startsWith('atlas:') || isEarlier(rowId)) continue;
        if (!includeUnified && rowId.startsWith('unified:')) continue;
        const ownerBook = bookById.get(row.bookId);
        if (!ownerBook) continue;
        let wiki;
        try { wiki = JSON.parse(row.data); } catch { continue; }
        if (wiki?.fromAtlas) continue;
        if (!includeUnified && wiki?.unified) continue;
        if (!Array.isArray(wiki?.groups) || !wiki.groups.length) continue;

        const memberBooks = (wiki.modular && Array.isArray(wiki.books) && wiki.books.length)
            ? wiki.books.map(b => bookById.get(b.bookId)).filter(Boolean)
            : [ownerBook];
        const freshMembers = memberBooks.filter(b => !seenBookIds.has(b.id));
        if (!freshMembers.length) continue;
        for (const m of freshMembers) seenBookIds.add(m.id);

        if (wiki.modular) {
            let highestVol = null;
            let highestPage = 1;
            let bestBook = ownerBook;
            for (const m of memberBooks) {
                const scope = scopes.get(m.id);
                const pos = bookReadPosition(m, scope);
                const progress = scope?.page || Number(m.progress) || 0;
                if (pos.volume != null) {
                    if (highestVol == null || (progress > 0 && pos.volume > highestVol) || (pos.volume === highestVol && pos.page > highestPage)) {
                        highestVol = pos.volume;
                        highestPage = pos.page;
                        bestBook = m;
                    }
                } else if (pos.page > highestPage) {
                    highestPage = pos.page;
                    bestBook = m;
                }
            }
            const scope = scopes.get(bestBook.id);
            const viewPos = bookReadPosition(bestBook, scope);
            const bookMeta = (wiki.books || []).find(b => b.bookId === bestBook.id) || {};
            const normCutoff = normalizeBookCutoff(bestBook, { pdf: bookMeta.pdf, totalPages: bookMeta.totalPages });
            const filtered = filterModularWiki(wiki, {
                mode: includeAll ? 'nonfiction' : scope?.kind === 'unknown' ? 'fiction' : scope?.kind,
                bookId: bestBook.id,
                volume: highestVol ?? viewPos.volume,
                ...(scope?.page != null
                    ? { page: scope.page, totalPages: viewPos.totalPages }
                    : (normCutoff.pdf
                        ? { page: normCutoff.targetPage, totalPages: normCutoff.totalPages, unread: normCutoff.unread }
                        : {
                            section: normCutoff.section,
                            sectionChar: normCutoff.sectionChar,
                            sectionRatio: normCutoff.sectionRatio,
                            wholeBookRatio: normCutoff.wholeBookRatio,
                            unread: normCutoff.unread
                        }))
            });

            let articleIndex = 0;
            for (const group of filtered.groups) {
                for (const article of (group.articles || [])) {
                    const firstP = article.paragraphs?.[0];
                    const pos = article.firstPos || firstP?.pos || wiki.sources?.[firstP?.source] || null;
                    const primaryBookId = (pos?.bookId && bookById.has(pos.bookId)) ? pos.bookId : ownerBook.id;
                    const primaryBook = bookById.get(primaryBookId) || ownerBook;
                    const bookIds = new Set([primaryBookId]);
                    for (const p of (article.paragraphs || [])) {
                        const pPos = p.pos || wiki.sources?.[p.source];
                        if (pPos?.bookId && bookById.has(pPos.bookId)) bookIds.add(pPos.bookId);
                    }
                    entries.push({
                        id: `${row.id}:${articleIndex}`,
                        wikiId: row.id,
                        wikiOwnerBookId: row.bookId,
                        articleIndex,
                        bookId: primaryBookId,
                        bookTitle: primaryBook.title,
                        bookIds: [...bookIds],
                        title: clean(article.title),
                        category: clean(group.title),
                        kind: includeAll ? wiki.kind : filtered.effectiveKind,
                        complete: !wiki.sampled,
                        page: pos?.page || firstP?.pos?.page || null,
                        volume: pos?.volume ?? firstP?.pos?.volume ?? null,
                        pos: pos || null,
                        excerpt: stripWikiMarkup(firstP?.text || '').slice(0, 260),
                        quote: clean(firstP?.quote || ''),
                        paragraphs: (article.paragraphs || []).map(p => ({
                            text: String(p.text || '').trim(),
                            quote: clean(p.quote || ''),
                            source: p.source || null
                        })).filter(p => p.text)
                    });
                    articleIndex++;
                }
            }
        } else {
            let articleIndex = 0;
            for (const group of wiki.groups) {
                for (const article of (group.articles || [])) {
                    const firstP = article.paragraphs?.[0];
                    const pNum = typeof firstP?.source === 'string' && firstP.source.startsWith('P')
                        ? Number(firstP.source.slice(1)) || null
                        : null;
                    const scope = scopes.get(ownerBook.id);
                    if (!includeAll && scope?.kind && scope.kind !== 'nonfiction' && pNum > bookReadPosition(ownerBook, scope).page) {
                        articleIndex++;
                        continue;
                    }
                    entries.push({
                        id: `${row.id}:${articleIndex}`,
                        wikiId: row.id,
                        wikiOwnerBookId: row.bookId,
                        articleIndex,
                        bookId: ownerBook.id,
                        bookTitle: ownerBook.title,
                        bookIds: [ownerBook.id],
                        title: clean(article.title),
                        category: clean(group.title),
                        kind: 'legacy',
                        page: pNum,
                        volume: wiki.boundary?.volume ?? null,
                        excerpt: stripWikiMarkup(firstP?.text || '').slice(0, 260),
                        quote: clean(firstP?.quote || ''),
                        paragraphs: (article.paragraphs || []).map(p => ({
                            text: String(p.text || '').trim(),
                            quote: clean(p.quote || ''),
                            source: p.source || null
                        })).filter(p => p.text)
                    });
                    articleIndex++;
                }
            }
        }
    }

    return entries;
}

function wikiRefVisible(entries) {
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    return side => {
        if (!side.wikiEntryId && !side.wikiId) return true;
        const entry = byId.get(side.wikiEntryId || `${side.wikiId}:${side.articleIndex}`);
        return !!entry && (!side.wikiTitle || side.wikiTitle === entry.title);
    };
}

module.exports = { loadVisibleWikiEntries, wikiRefVisible };
