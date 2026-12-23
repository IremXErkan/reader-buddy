'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { readVaultGraph, vaultSummary } = require('../vault/obsidian.service');
const { createVaultSearch } = require('../vault/search.service');
const { isPrivateIp, assertPublicUrl, htmlToPlainText, webSearch, webFetch, createWebTools } = require('./tools-web.service');
const { safeWorkspacePath, createBookWorkspace, parseSectionMarker } = require('./tools-workspace.service');
const { runCommand } = require('../terminal/terminal.service');
const { DESCRIPTION, HOW, saidOf } = require('../terminal/library-shell.service');
const { t } = require('../../../utils/locale');

const MAX_MARKED = 80;
const MAX_READ_LINES = 250;
const MAX_READ_CHARS = 18_000;

function catalogSignature(catalog) {
    try { return JSON.stringify(catalog?.summaryList?.() || []); }
    catch { return ''; }
}

function createPiTools({ Type, workspaceDir, chatBooks, catalog, addSource, emit, signal, getTurnContext, fetchFn, lookupFn, vaultDir = null, vaultSearch = null }) {
    const turnCtx = () => {
        const live = typeof getTurnContext === 'function' ? getTurnContext() : null;
        return {
            chatBooks: live?.chatBooks || chatBooks,
            catalog: live?.catalog || catalog,
            addSource: live?.addSource || addSource,
            emit: live?.emit || emit,
            signal: live?.signal !== undefined ? live.signal : signal,
            vaultDir: live?.vaultDir !== undefined ? live.vaultDir : vaultDir,
            vaultSearch: live?.vaultSearch !== undefined ? live.vaultSearch : vaultSearch
        };
    };

    let workspacePromise = null;
    let workspaceSig = null;
    const ensureWorkspace = () => {
        const ctx = turnCtx();
        const sig = catalogSignature(ctx.catalog);
        if (!workspacePromise || workspaceSig !== sig) {
            workspaceSig = sig;
            workspacePromise = createBookWorkspace({
                workspaceDir,
                chatBooks: ctx.chatBooks,
                catalog: ctx.catalog
            }).catch(err => {
                workspaceSig = null;
                workspacePromise = null;
                throw err;
            });
        }
        return workspacePromise;
    };

    function registerBookLineSource(entry, lines, targetIdx, quoteText) {
        const ctx = turnCtx();
        let marker = null;
        for (let i = targetIdx; i >= 0; i--) {
            marker = parseSectionMarker(lines[i]);
            if (marker) break;
        }
        const sectionIndex = marker?.sectionIndex ?? 0;
        const page = marker?.page ?? null;
        const sectionTitle = marker?.sectionTitle || (page ? t('common.page', { page }) : t('common.chapter', { number: sectionIndex + 1 }));
        const beyondBoundary = entry.access.spoilerMode === 'reading' && (
            entry.access.futureSeriesVolume ||
            (entry.pdf ? (page != null && page > entry.access.maxPage) : sectionIndex > entry.access.maxSection)
        );
        const sourceId = ctx.addSource({
            bookId: entry.id,
            title: entry.title,
            isPdf: entry.pdf,
            page,
            sectionIndex,
            label: `${entry.title} · ${sectionTitle}`,
            sectionTitle,
            offset: 0,
            quote: String(quoteText || '').replace(/\s+/g, ' ').trim().slice(0, 100),
            beyondBoundary
        });
        return { sourceId, sectionTitle, page, sectionIndex, beyondBoundary };
    }

    const bookCatalogTool = {
        name: 'book_catalog',
        label: 'Kitap Kataloğu',
        description: 'Kullanıcının kütüphanesindeki kitapları, seri/cilt bilgisini, çalışma dizini dosya adlarını ve kullanıcının güncel okuma sınırını listeler.',
        promptSnippet: 'List library books, series relations, and user reading boundaries',
        parameters: Type.Object({
            offset: Type.Optional(Type.Number({ description: 'Sonraki katalog sayfası için önceki yanıttaki nextOffset değeri.' }))
        }),
        async execute(_id, params) {
            const ctx = turnCtx();
            const ws = ctx.catalog.closed ? null : await ensureWorkspace();
            const offset = Number.isSafeInteger(params?.offset) && params.offset > 0 ? params.offset : 0;
            const items = ctx.catalog.summaryList(offset).map(item => ({
                ...item,
                ...(ws ? { workspaceFile: ws.fileByRef.get(item.ref) || null } : {})
            }));
            const next = offset + items.length;
            return {
                content: [{ type: 'text', text: JSON.stringify({ books: items, nextOffset: next < ctx.catalog.items.length ? next : null }) }],
                details: { count: items.length }
            };
        }
    };

    const bookSearchTool = {
        name: 'book_search',
        label: 'Kitapta Ara',
        description: 'Aktif kitapta, serinin diğer kitaplarında veya seçili tüm kütüphanede kelime/ifade arar. Tüm kitapta arayabilir ve her sonuçta okuma sınırı dışındaysa beyondBoundary=true işaretler.',
        promptSnippet: 'Search inside open book, series volumes, or library (returns source IDs S1, S2...)',
        parameters: Type.Object({
            query: Type.String({ description: 'Aranacak kısa kelime veya ifade' }),
            book: Type.Optional(Type.String({ description: 'Hedef kitap (B0, B1, kitap adı, "scope" veya "all")' }))
        }),
        async execute(_id, params) {
            const ctx = turnCtx();
            const query = String(params?.query || '').trim();
            if (!query) return { content: [{ type: 'text', text: 'Arama ifadesi boş.' }], details: {} };
            const targetToken = params?.book;
            let targets = [];
            if (targetToken === 'all') {
                targets = ctx.catalog.items.filter(item => item.access.canInspectFull);
            } else if (targetToken && targetToken !== 'scope') {
                const resolved = ctx.catalog.resolve(String(targetToken));
                if (!resolved) return { content: [{ type: 'text', text: 'Katalogda böyle bir kitap bulunamadı.' }], details: {} };
                targets = [resolved];
            } else {
                targets = ctx.catalog.items.filter(item => item.access.inScope && item.access.canInspectFull);
                if (!targets.length) targets = ctx.catalog.items.filter(item => item.access.canInspectFull).slice(0, 8);
            }
            ctx.emit?.({ status: targets.length === 1 ? t('server.searchingBook', { title: targets[0].title, query }) : t('server.searchingBooks', { count: targets.length, query }) });
            const perBook = [];
            for (const entry of targets.slice(0, 14)) {
                const res = await ctx.chatBooks.searchBook(entry, query, ctx.signal);
                const mappedHits = (res.hits || []).map(h => ({
                    sourceId: ctx.addSource(h),
                    section: h.sectionTitle,
                    number: h.isPdf ? h.page : h.sectionIndex + 1,
                    beyondBoundary: !!h.beyondBoundary,
                    snippet: h.snippet
                }));
                if (mappedHits.length || res.blocked || res.warning || targets.length === 1) {
                    perBook.push({
                        book: res.ref,
                        title: res.title,
                        userBoundary: res.boundary,
                        ...(res.blocked ? { blocked: true, error: res.error } : {}),
                        ...(res.warning ? { warning: res.warning } : {}),
                        ...(res.note ? { note: res.note } : {}),
                        hits: mappedHits
                    });
                }
            }
            return {
                content: [{ type: 'text', text: JSON.stringify({ query, books: perBook }, null, 2) }],
                details: { query, matches: perBook.reduce((n, b) => n + (b.hits?.length || 0), 0) }
            };
        }
    };

    const bookReadTool = {
        name: 'book_read',
        label: 'Kitap Oku',
        description: 'Belirtilen kitabın istenen sayfa (PDF) veya bölüm (EPUB) aralığını okur ve tıklanabilir kaynak kimliği üretir.',
        promptSnippet: 'Read specific pages or chapters of a book with source IDs',
        parameters: Type.Object({
            book: Type.Optional(Type.String({ description: 'Hedef kitap (B0, B1, "current" veya kitap adı)' })),
            from: Type.Optional(Type.Number({ description: 'Başlangıç sayfa veya 1-tabanlı bölüm numarası' })),
            to: Type.Optional(Type.Number({ description: 'Bitiş sayfa veya bölüm numarası' })),
            offset: Type.Optional(Type.Number({ description: 'Bölüm içi karakter başlangıcı' }))
        }),
        async execute(_id, params) {
            const ctx = turnCtx();
            const entry = ctx.catalog.resolve(String(params?.book || 'current'));
            if (!entry) return { content: [{ type: 'text', text: 'Katalogda böyle bir kitap bulunamadı.' }], details: {} };
            const from = Number(params?.from ?? 1) || 1;
            const to = Number(params?.to ?? from) || from;
            const offset = Number(params?.offset ?? 0) || 0;
            ctx.emit?.({ status: t(entry.pdf ? 'server.readingPages' : 'server.readingChapters', { title: entry.title, range: from + (to > from ? '–' + to : '') }) });
            const res = await ctx.chatBooks.readBook(entry, { from, to, offset }, ctx.signal);
            const cited = (res.sources || []).map(s => ctx.addSource(s));
            return {
                content: [{
                    type: 'text',
                    text: JSON.stringify({
                        book: res.ref,
                        title: res.title,
                        sourceIds: cited,
                        userBoundary: res.boundary,
                        beyondBoundary: !!res.beyondBoundary,
                        nextOffset: res.nextOffset,
                        ...(res.blocked ? { blocked: true, error: res.error } : {}),
                        ...(res.warning ? { warning: res.warning } : {}),
                        text: res.text
                    }, null, 2)
                }],
                details: { book: res.ref, cited }
            };
        }
    };

    const bookTocTool = {
        name: 'book_toc',
        label: 'İçindekiler',
        description: 'Kitabın bölüm veya sayfa başlıklarını listeler (okuma sınırı dışındakiler beyondBoundary:true ile işaretlenir).',
        promptSnippet: 'List table of contents / sections for a book',
        parameters: Type.Object({
            book: Type.Optional(Type.String({ description: 'Hedef kitap (B0, "current" veya kitap adı)' }))
        }),
        async execute(_id, params) {
            const ctx = turnCtx();
            const entry = ctx.catalog.resolve(String(params?.book || 'current'));
            if (!entry) return { content: [{ type: 'text', text: 'Katalogda böyle bir kitap bulunamadı.' }], details: {} };
            ctx.emit?.({ status: t('server.checkingToc', { title: entry.title }) });
            const res = await ctx.chatBooks.tocBook(entry, ctx.signal);
            return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], details: { book: res.ref } };
        }
    };

    /** Marks the lines a search has printed as `file:line:` with the source they come from. */
    async function withSources(output) {
        const ws = await ensureWorkspace(), texts = new Map(), lines = output.split('\n');
        let marked = 0;
        for (const [i, line] of lines.entries()) {
            const hit = /^(?:[^:]*\/)?([\w.-]+\.txt)([:-])(\d+)\2/.exec(line), entry = hit && ws.entryByFile.get(hit[1]);
            if (!entry || marked >= MAX_MARKED) continue;
            if (!texts.has(hit[1])) texts.set(hit[1], (await fsp.readFile(path.join(ws.books, hit[1]), 'utf8').catch(() => '')).split('\n'));
            const text = texts.get(hit[1]), at = Number(hit[3]) - 1;
            if (!text[at] || text[at].startsWith('[[SEC:')) continue;
            const { sourceId, beyondBoundary } = registerBookLineSource(entry, text, at, text[at]);
            lines[i] = `[${sourceId}${beyondBoundary ? ' | OKUMA SINIRI DIŞI' : ''}] ${line}`;
            marked++;
        }
        return lines.join('\n');
    }

    const bashTool = {
        name: 'bash',
        label: 'bash',
        description: `${DESCRIPTION}${vaultDir ? ', notes/ (the reader\'s Markdown notes and wiki entries)' : ''}. ${HOW} `
            + 'Search with `grep -rn` or `rg -n`: hits printed as file:line get a citable [S#] mark.',
        promptSnippet: 'Run bash commands (grep, sort, uniq, awk…) over all book texts',
        parameters: Type.Object({ command: Type.String({ description: 'The bash command' }) }),
        async execute(_id, params, callSignal) {
            const ctx = turnCtx(), command = String(params?.command || ''), stop = callSignal || ctx.signal;
            const ws = await ensureWorkspace();
            const missing = await ws.prepare(ws.inspectable, stop);
            ctx.emit?.({ status: t('server.runningCommand', { command: command.replace(/\s+/g, ' ').slice(0, 80) }) });
            const done = await runCommand({ owner: workspaceDir, command, notes: ctx.vaultDir, signal: stop, ...ws.view(ws.inspectable) });
            return {
                content: [{ type: 'text', text: saidOf({ ...done, output: await withSources(done.output) }, missing) }],
                details: { exitCode: done.exitCode }
            };
        }
    };

    const readTool = {
        name: 'read',
        label: 'read',
        description: '`bash` ile bulunan bir kitap metin dosyasının (books/….txt) belirtilen satır aralığını okur ve tıklanabilir [S#] kaynağı verir.',
        promptSnippet: 'Read lines from a workspace book file',
        parameters: Type.Object({
            path: Type.String({ description: 'Çalışma dizini içindeki dosya adı' }),
            offset: Type.Optional(Type.Number({ description: '1-tabanlı başlangıç satır numarası' })),
            limit: Type.Optional(Type.Number({ description: 'Okunacak maksimum satır sayısı' }))
        }),
        async execute(_id, params) {
            const ctx = turnCtx();
            const ws = await ensureWorkspace();
            const targetArg = String(params?.path || '').replace(/^\/library\//, '');
            const base = path.basename(targetArg);
            const maybeEntry = ws.entryByFile.get(base) || ctx.catalog.resolve(targetArg);
            if (maybeEntry) await ws.materializeEntry(maybeEntry);
            const { resolved, rel } = await safeWorkspacePath(ws.books, maybeEntry ? ws.fileByRef.get(maybeEntry.ref) : path.basename(targetArg));
            // Only what this chat may open: the folder is shared with the reader's other chats.
            const raw = maybeEntry ? await fsp.readFile(resolved, 'utf8').catch(() => null) : null;
            if (raw == null) return { content: [{ type: 'text', text: `Dosya bulunamadı: ${rel}` }], details: {} };
            const lines = raw.split('\n');
            const start = Math.max(1, Number(params?.offset) || 1);
            const limit = Math.max(1, Math.min(MAX_READ_LINES, Number(params?.limit) || 120));
            const slice = lines.slice(start - 1, start - 1 + limit);
            const entry = ws.entryByFile.get(path.basename(resolved));
            let header = '';
            if (entry) {
                const quote = slice.find(l => l.trim() && !l.startsWith('[[')) || '';
                const meta = registerBookLineSource(entry, lines, start - 1, quote);
                header = `[${meta.sourceId}: ${entry.title} · ${meta.sectionTitle}${meta.beyondBoundary ? ' · OKUMA SINIRI DIŞI' : ''}]\n`;
            }
            const numbered = slice.map((line, i) => `${start + i}: ${line}`).join('\n').slice(0, MAX_READ_CHARS);
            return {
                content: [{ type: 'text', text: `${header}${numbered}\n[Satır ${start}-${Math.min(lines.length, start + slice.length - 1)} / ${lines.length}]` }],
                details: { file: rel, totalLines: lines.length }
            };
        }
    };

    const bookTools = [bookCatalogTool, bookSearchTool, bookReadTool, bookTocTool];
    // The web, the vault and the full-text files all know how the story ends.
    if (catalog?.closed) return bookTools;

    const tools = [
        ...bookTools,
        bashTool, readTool,
        ...createWebTools({ Type, getContext: turnCtx, fetchFn, lookupFn })
    ];

    if (vaultDir) {
        let fallbackSearch = null;
        const getSearch = ctx => ctx.vaultSearch || (fallbackSearch ||= createVaultSearch());

        const vaultSearchTool = {
            name: 'vault_search',
            label: 'Bilgi Kasasında Ara',
            description: 'Markdown kasasındaki kitap notlarını, görünür wiki maddelerini ve çalışma yollarını kullanıcının seçtiği modda arar ve doğrudan bağlı notları döndürür.',
            promptSnippet: 'Search the user’s Markdown vault and return linked notes. The user controls search mode.',
            parameters: Type.Object({
                query: Type.String({ description: 'Aranacak kavram, terim, kitap adı veya soru' }),
                limit: Type.Optional(Type.Number({ description: 'En fazla sonuç sayısı (1-15, varsayılan 8)' }))
            }),
            async execute(_id, params) {
                const ctx = turnCtx();
                const dir = ctx.vaultDir;
                if (!dir) return { content: [{ type: 'text', text: 'Bilgi kasası henüz oluşturulmamış.' }], details: {} };
                const q = String(params?.query || '').trim();
                if (!q) return { content: [{ type: 'text', text: 'Arama sorgusu boş.' }], details: {} };
                const summary = await vaultSummary(dir);
                if (!summary.exists) {
                    return { content: [{ type: 'text', text: 'Bilgi kasasında henüz kayıtlı harita veya wiki notu yok.' }], details: { count: 0 } };
                }
                ctx.emit?.({ status: t('server.searchingVault', { query: q.slice(0, 40) }) });
                const res = await getSearch(ctx).searchVault(dir, q, {
                    limit: Math.max(1, Math.min(15, Number(params?.limit) || 8)),
                    includeNeighbors: true,
                    signal: ctx.signal
                });
                return {
                    content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
                    details: { engine: res.engine, count: res.results.length }
                };
            }
        };

        const vaultGraphTool = {
            name: 'vault_graph',
            label: 'Bilgi Grafı İncele',
            description: 'Obsidian bilgi kasasının ana dizinini (_index.md) okur, belirli bir notun içeriği ile gelen/giden [[wikilink]] bağlantılarını inceler veya iki kitap/kavram arasındaki en kısa bağlantı yolunu bulur.',
            promptSnippet: 'Inspect Obsidian vault _index.md, note backlinks/outlinks/neighbors, or shortest conceptual path between two notes',
            parameters: Type.Object({
                action: Type.Optional(Type.String({ description: '"index" (varsayılan), "note" (not içeriği ve bağları), "path" (iki not arası en kısa yol)' })),
                note: Type.Optional(Type.String({ description: 'Not yolu, başlığı veya book:<bookId> (action="note" veya "path" başlangıcı)' })),
                to: Type.Optional(Type.String({ description: 'Hedef not yolu veya başlığı (yalnız action="path")' })),
                depth: Type.Optional(Type.Number({ description: 'Komşuluk derinliği (1-2, varsayılan 1)' }))
            }),
            async execute(_id, params) {
                const ctx = turnCtx();
                const dir = ctx.vaultDir;
                if (!dir) return { content: [{ type: 'text', text: 'Bilgi kasası henüz oluşturulmamış.' }], details: {} };
                const summary = await vaultSummary(dir);
                if (!summary.exists) {
                    return { content: [{ type: 'text', text: 'Bilgi kasasında henüz kayıtlı harita veya wiki notu yok.' }], details: { count: 0 } };
                }
                const action = String(params?.action || 'index').toLowerCase();
                ctx.emit?.({ status: t('server.toolGraph') });

                if (action === 'index') {
                    const idxPath = path.join(path.resolve(dir), '_index.md');
                    const content = await fsp.readFile(idxPath, 'utf8').catch(() => '');
                    return {
                        content: [{ type: 'text', text: content ? content.slice(0, MAX_READ_CHARS) : JSON.stringify(summary, null, 2) }],
                        details: summary
                    };
                }

                const searchSvc = getSearch(ctx);
                const graph = typeof searchSvc.getGraph === 'function'
                    ? await searchSvc.getGraph(path.resolve(dir))
                    : await readVaultGraph(dir);

                if (action === 'path') {
                    const chain = graph.shortestPath(params?.note, params?.to);
                    if (!chain) {
                        return { content: [{ type: 'text', text: 'İki not arasında doğrudan veya dolaylı bağlantı yolu bulunamadı.' }], details: { found: false } };
                    }
                    const detailed = chain.map(p => {
                        const n = graph.resolveNode(p);
                        return { path: p, title: n?.title || p, type: n?.type || 'note', bookId: n?.bookId || null };
                    });
                    return {
                        content: [{ type: 'text', text: JSON.stringify({ length: detailed.length - 1, path: detailed }, null, 2) }],
                        details: { found: true, hops: detailed.length - 1 }
                    };
                }

                const target = graph.resolveNode(params?.note);
                if (!target) {
                    return { content: [{ type: 'text', text: `Kasa içinde eşleşen not bulunamadı: ${params?.note || ''}` }], details: { found: false } };
                }
                const { resolved } = await safeWorkspacePath(dir, target.path);
                const raw = await fsp.readFile(resolved, 'utf8').catch(() => '');
                const nbs = graph.neighbors(target.path, Math.max(1, Math.min(2, Number(params?.depth) || 1))).slice(0, 12).map(({ depth, node }) => ({
                    depth, path: node.path, title: node.title, type: node.type, bookId: node.bookId
                }));
                return {
                    content: [{
                        type: 'text',
                        text: JSON.stringify({
                            note: {
                                path: target.path, title: target.title, type: target.type,
                                bookId: target.bookId, group: target.group, page: target.page,
                                outlinks: target.outlinks, backlinks: target.backlinks
                            },
                            neighbors: nbs,
                            content: raw.slice(0, 10000)
                        }, null, 2)
                    }],
                    details: { path: target.path, neighbors: nbs.length }
                };
            }
        };

        tools.push(vaultSearchTool, vaultGraphTool);
    }

    return tools;
}

module.exports = {
    isPrivateIp,
    assertPublicUrl,
    htmlToPlainText,
    webSearch,
    webFetch,
    safeWorkspacePath,
    createBookWorkspace,
    createPiTools
};
