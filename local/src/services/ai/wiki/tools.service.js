'use strict';

const { Worker } = require('node:worker_threads');
const { t } = require('../../../utils/locale');
const { createWebTools } = require('../chat/tools-web.service');
const { DESCRIPTION, HOW } = require('../terminal/library-shell.service');

const bounded = (value, fallback, min, max) => Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
const result = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], details: {} });

async function searchSources(sources, params, signal) {
    signal?.throwIfAborted();
    const pattern = String(params.pattern || '');
    if (!pattern || pattern.length > 1000) throw new Error('Arama ifadesi 1–1000 karakter olmalı.');
    const worker = new Worker(require.resolve('./source-search.worker'), { resourceLimits: {
        maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16
    }, workerData: {
        texts: sources.map(source => source.text), pattern,
        literal: params.literal === true, ignoreCase: params.ignoreCase !== false,
        skip: bounded(params.offset, 0, 0, Number.MAX_SAFE_INTEGER),
        limit: bounded(params.limit, 20, 1, 80)
    } });
    let timer, abort;
    try {
        return await new Promise((resolve, reject) => {
            abort = () => reject(signal.reason);
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted) return abort();
            timer = setTimeout(() => reject(new Error('Arama süre sınırını aştı. Daha dar bir ifade veya literal: true kullan.')), 2000);
            worker.once('message', data => data.error ? reject(new Error(data.error)) : resolve(data));
            worker.once('error', reject);
            worker.once('exit', code => reject(new Error('Arama işçisi kapandı (' + code + ').')));
        });
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        await worker.terminate();
    }
}

// Virtual book source IDs, never OS paths. The caller supplies only owned book text.
// Only passages actually returned by a tool enter the turn's citation evidence.
function createWikiTools(Type, getContext, searchVault, webOptions = {}) {
    async function sourceSet(context, book) {
        context?.signal?.throwIfAborted();
        const available = context?.bookSources || context?.sources || [];
        if (!book) return available;
        if (context?.loadBookSources && context?.books?.some(item => item.id === book)) {
            return context.loadBookSources(book);
        }
        const matches = available.filter(source => source.meta?.bookId === book);
        if (!matches.length) throw new Error('Bu kitap çalışma alanında bulunmuyor.');
        return matches;
    }
    function expose(context, source, start, end) {
        if (!context.sources.includes(source)) context.sources.push(source);
        return { path: source.id, source: source.id, label: source.label, meta: source.meta,
            offset: start, text: source.text.slice(start, end),
            nextOffset: end < source.text.length ? end : null };
    }
    const bookField = () => Type.Optional(Type.String({ description: 'Optional owned book ID from ls; omitted means current book(s).' }));
    return [{
        name: 'ls', label: 'Kitap kaynaklarını listele',
        description: 'List available books and their source IDs. Paths are virtual source IDs, not server files. Paginate with offset.',
        parameters: Type.Object({ book: bookField(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) }),
        async execute(_id, params) {
            const context = getContext();
            const sources = await sourceSet(context, params.book);
            const offset = bounded(params.offset, 0, 0, sources.length);
            const limit = bounded(params.limit, 80, 1, 200);
            return result({ books: context.books || [], sources: sources.slice(offset, offset + limit).map(source => ({
                path: source.id, label: source.label, meta: source.meta, chars: source.text.length
            })), nextOffset: offset + limit < sources.length ? offset + limit : null });
        }
    }, {
        name: 'grep', label: 'Kitap metninde ara',
        description: 'Search the complete available book text, not just the current prompt chunk. Supports regex or literal text. Returns exact excerpts with citable source IDs. Never executes shell commands.',
        parameters: Type.Object({
            pattern: Type.String(), book: bookField(), path: Type.Optional(Type.String({ description: 'Optional exact source ID from ls; omit to search all sources.' })),
            literal: Type.Optional(Type.Boolean()), ignoreCase: Type.Optional(Type.Boolean()),
            offset: Type.Optional(Type.Number({ description: 'Number of matches to skip for pagination.' })), limit: Type.Optional(Type.Number())
        }),
        async execute(_id, params) {
            const context = getContext();
            const available = await sourceSet(context, params.book);
            const sources = params.path ? available.filter(source => source.id === params.path) : available;
            context.emit?.({ status: t('server.toolSearch') });
            const found = await searchSources(sources, params, context.signal);
            return result({ hits: found.hits.map(hit => {
                const source = sources[hit.index];
                const start = Math.max(0, hit.offset - 160);
                return expose(context, source, start, Math.min(source.text.length, hit.offset + Math.min(hit.length, 400) + 400));
            }), nextOffset: found.nextOffset });
        }
    }, {
        name: 'read', label: 'Kitap kaynağını oku',
        description: 'Read an exact book source ID from ls/grep, with surrounding text. offset is a zero-based character position; limit is characters. No access to server files.',
        parameters: Type.Object({ path: Type.String(), book: bookField(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) }),
        async execute(_id, params) {
            const context = getContext();
            const sources = await sourceSet(context, params.book);
            const source = sources.find(item => item.id === params.path);
            if (!source) throw new Error('Kaynak çalışma alanında bulunmuyor.');
            const offset = bounded(params.offset, 0, 0, source.text.length);
            const limit = bounded(params.limit, 6000, 1, 18000);
            return result(expose(context, source, offset, Math.min(source.text.length, offset + limit)));
        }
    }, ...(getContext()?.shell ? [{
        name: 'bash', label: 'Kütüphanede komut çalıştır',
        description: `${DESCRIPTION}. Of the series of the book in work only this volume and the earlier ones are there. ${HOW} `
            + 'To cite a passage you found, look it up with "grep" in the book in work: file names and line numbers are no sources.',
        parameters: Type.Object({ command: Type.String({ description: 'The bash command' }) }),
        async execute(_id, params) {
            const context = getContext(); context?.signal?.throwIfAborted();
            const command = String(params.command || '');
            context.emit?.({ status: t('server.runningCommand', { command: command.replace(/\s+/g, ' ').slice(0, 80) }) });
            return { content: [{ type: 'text', text: await context.shell.run(command, context.signal) }], details: {} };
        }
    }] : []), ...(searchVault ? [{
        name: 'wiki_search_vault', label: 'Bilgi kasasında ara',
        description: 'Search this user’s knowledge vault for cross-book relationships.',
        parameters: Type.Object({ query: Type.String() }),
        async execute(_id, params) {
            const context = getContext(); context?.signal?.throwIfAborted();
            return result(await searchVault(params.query, context?.signal));
        }
    }] : []), ...createWebTools({ ...webOptions, Type, getContext })];
}

module.exports = { createWikiTools };
