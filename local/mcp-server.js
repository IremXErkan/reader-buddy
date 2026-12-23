#!/usr/bin/env node
'use strict';

// ============================================================================
// Ink Reader — Minimal Full-Function MCP Server (Zero External Dependencies)
// ============================================================================
// Protocol: Model Context Protocol (MCP) — JSON-RPC 2.0 over newline-delimited
// stdio (stdin -> requests, stdout -> ONLY valid JSON-RPC frames, stderr -> logs).
//
// How to connect from any MCP client (omp, Codex, Claude Desktop, Cursor):
//   Command: node local/mcp-server.js --data-dir local --uid local_user
//   (In omp: `o2ctl mcp mount reader -- node local/mcp-server.js`)
//
// Design invariants:
//   - Direct read-only SQLite access on DATA_DIR/reader.db (WAL-safe, no 10-min
//     stale memory cache, no competing WAL checkpoint worker or QMD LlamaCpp fork).
//   - Scoped strictly to one UID (defaults to 'local_user', matching Local auth).
//   - Respects live SQLite reading progress for fiction spoiler protection.
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

// Load .env silently so dotenv v17 never writes banners to stdout.
try {
    const dotenv = require('dotenv');
    const envPath = path.join(__dirname, '.env');
    if (fs.existsSync(envPath)) dotenv.config({ path: envPath, quiet: true });
} catch {}

const SERVER_INFO = { name: 'ink-reader', version: '1.0.0' };
const DEFAULT_PROTOCOL = '2025-03-26';

function parseCliArgs(argv) {
    const opts = {
        dataDir: process.env.READER_MCP_DATA_DIR || process.env.DATA_DIR || __dirname,
        uid: process.env.READER_MCP_UID || '',
        email: process.env.READER_MCP_EMAIL || '',
        explicitUid: Boolean(process.env.READER_MCP_UID)
    };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--data-dir' && argv[i + 1]) opts.dataDir = argv[++i];
        else if (argv[i] === '--uid' && argv[i + 1]) { opts.uid = argv[++i]; opts.explicitUid = true; }
        else if (argv[i] === '--email' && argv[i + 1]) opts.email = argv[++i];
    }
    opts.dataDir = path.resolve(opts.dataDir);
    return opts;
}

function vaultDirFor(dataDir, uid) {
    const hash = crypto.createHash('sha256').update(String(uid || 'local_user')).digest('hex').slice(0, 24);
    return path.join(path.resolve(dataDir), 'vaults', hash);
}

// Lazily import shared ESM modules from reader-core (single source of truth).
let sharedCorePromise = null;
function loadSharedCore() {
    if (!sharedCorePromise) {
        sharedCorePromise = Promise.all([
            import('../reader-core/wiki-sources.js'),
            import('../reader-core/wiki-filter.js')
        ]).then(([sources, filter]) => ({
            seriesInfo: sources.seriesInfo,
            groupLibrarySeries: sources.groupLibrarySeries,
            normalizeBookCutoff: filter.normalizeBookCutoff,
            filterModularWiki: filter.filterModularWiki,
            filterLibraryMapForSpoilers: filter.filterLibraryMapForSpoilers
        }));
    }
    return sharedCorePromise;
}

function createReaderStore({ dataDir, uid: initialUid, email = '', explicitUid = false }) {
    const dbPath = path.join(dataDir, 'reader.db');

    function withDb(fn) {
        if (!fs.existsSync(dbPath)) return null;
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            db.exec('PRAGMA busy_timeout = 5000');
            return fn(db);
        } finally {
            db.close();
        }
    }

    // Resolve target UID safely without ever mixing multiple users' accounts:
    // 1) Explicit --uid / READER_MCP_UID
    // 2) Explicit --email / READER_MCP_EMAIL matched against `accounts` table
    // 3) Default 'local_user' if it owns books/maps, else auto-pick ONLY if reader.db has exactly 1 account.
    function resolveUid() {
        if (explicitUid && initialUid) return { uid: initialUid, ambiguous: false };
        if (email) {
            const needle = String(email).trim().toLowerCase();
            const matched = withDb(db => {
                const rows = db.prepare('SELECT uid, data FROM accounts').all();
                for (const row of rows) {
                    try {
                        const acc = JSON.parse(row.data);
                        if (String(acc?.email || '').trim().toLowerCase() === needle) return row.uid;
                    } catch {}
                }
                return null;
            });
            if (matched) return { uid: matched, ambiguous: false };
            throw new Error(`No account found matching --email "${email}".`);
        }
        const localHasData = withDb(db => {
            const c = db.prepare("SELECT COUNT(*) AS n FROM books WHERE user_id = 'local_user' OR user_id IS NULL OR user_id = ''").get();
            return (c?.n || 0) > 0;
        });
        if (localHasData) return { uid: 'local_user', ambiguous: false };
        const distinct = withDb(db =>
            db.prepare("SELECT DISTINCT user_id AS uid FROM books WHERE user_id IS NOT NULL AND user_id != ''").all().map(r => r.uid)
        ) || [];
        if (distinct.length === 1) return { uid: distinct[0], ambiguous: false };
        return { uid: 'local_user', ambiguous: distinct.length > 1, accountCount: distinct.length };
    }

    function listBooksRaw() {
        const { uid } = resolveUid();
        return withDb(db => {
            const rows = uid === 'local_user'
                ? db.prepare("SELECT id, user_id, data FROM books WHERE user_id = ? OR user_id IS NULL OR user_id = '' ORDER BY seq DESC").all(uid)
                : db.prepare('SELECT id, user_id, data FROM books WHERE user_id = ? ORDER BY seq DESC').all(uid);
            const books = [];
            for (const row of rows) {
                try {
                    const data = JSON.parse(row.data);
                    if (data?.editionKind === 'text-layer') continue;
                    books.push({ ...data, id: row.id, userId: row.user_id || data.userId || null });
                } catch {}
            }
            return books;
        }) || [];
    }

    function getLibraryMapRaw() {
        const { uid } = resolveUid();
        return withDb(db => {
            const row = db.prepare('SELECT state, graph FROM library_maps WHERE uid = ?').get(uid);
            if (!row?.graph) return null;
            try { return JSON.parse(row.graph); } catch { return null; }
        });
    }

    function listWikiRows() {
        const { uid } = resolveUid();
        return withDb(db => {
            return db.prepare('SELECT book_id AS bookId, scope, data FROM reader_wikis WHERE uid = ? ORDER BY rowid DESC').all(uid);
        }) || [];
    }

    function getBestWikiForBook(bookId) {
        const { uid } = resolveUid();
        const rows = withDb(db =>
            db.prepare('SELECT book_id AS bookId, scope, data FROM reader_wikis WHERE uid = ? AND book_id = ? ORDER BY rowid DESC').all(uid, bookId)
        ) || [];
        // Prefer: 1) standalone user-generated wiki, 2) unified single-pass wiki, 3) legacy atlas wiki
        const parsed = rows.map(r => {
            try { return { scope: r.scope, wiki: JSON.parse(r.data) }; } catch { return null; }
        }).filter(Boolean);
        const dedicated = parsed.find(x => !x.scope.startsWith('unified:') && !x.scope.startsWith('atlas:') && !x.wiki.fromAtlas && !x.wiki.unified);
        const unified = parsed.find(x => x.scope.startsWith('unified:') || x.wiki.unified);
        const legacy = parsed.find(x => x.scope.startsWith('atlas:') || x.wiki.fromAtlas);
        return dedicated || unified || legacy || null;
    }

    function searchFtsVault(query, limit = 8) {
        const { uid } = resolveUid();
        const ftsPath = path.join(vaultDirFor(dataDir, uid), '.fts-index.sqlite');
        if (!fs.existsSync(ftsPath)) return [];
        const db = new DatabaseSync(ftsPath, { readOnly: true });
        try {
            db.exec('PRAGMA busy_timeout = 3000');
            const terms = String(query || '').trim().split(/\s+/).filter(Boolean).slice(0, 8);
            if (!terms.length) return [];
            const ftsQuery = terms.map(t => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
            const rows = db.prepare(`
                SELECT path, title, snippet(notes_fts, 2, '[', ']', '…', 24) AS snippet
                FROM notes_fts
                WHERE notes_fts MATCH ?
                ORDER BY bm25(notes_fts)
                LIMIT ?
            `).all(ftsQuery, Math.max(1, Math.min(20, limit)));
            return rows.map(r => ({ source: 'vault-fts', path: r.path, title: r.title, snippet: r.snippet }));
        } catch {
            return [];
        } finally {
            db.close();
        }
    }

    return { resolveUid, listBooksRaw, getLibraryMapRaw, listWikiRows, getBestWikiForBook, searchFtsVault };
}

const TOOLS = [
    {
        name: 'list_books',
        description: 'List the user’s books, detected series groupings, format (PDF/EPUB), and live reading progress from Ink Reader.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Optional substring filter on book title.' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'search_library',
        description: 'Search across the user’s Ink Reader concept map, book wikis, and Obsidian Markdown vault notes (FTS5, lock-free).',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Search query (required, 1–260 chars).' },
                limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Max results (default 8).' },
                spoilerFree: { type: 'boolean', description: 'Hide unread fiction concepts/wiki entries based on live reading progress (default true).' }
            },
            required: ['query'],
            additionalProperties: false
        }
    },
    {
        name: 'get_book_wiki',
        description: 'Retrieve a book’s saved encyclopedia wiki. For fiction books, automatically applies spoiler filtering to the user’s live reading progress unless spoilerFree is false.',
        inputSchema: {
            type: 'object',
            properties: {
                bookId: { type: 'string', description: 'Book ID from list_books.' },
                spoilerFree: { type: 'boolean', description: 'Apply live reading-position spoiler filter for fiction books (default true).' },
                page: { type: 'integer', minimum: 1, description: 'Optional explicit PDF page limit override.' },
                ratio: { type: 'number', minimum: 0, maximum: 1, description: 'Optional explicit EPUB whole-book progress override (0.0–1.0).' }
            },
            required: ['bookId'],
            additionalProperties: false
        }
    },
    {
        name: 'get_concept_map',
        description: 'Retrieve the cross-book Knowledge Constellation Map (clusters, series, overarching themes, concepts, cross-book links, and study paths).',
        inputSchema: {
            type: 'object',
            properties: {
                spoilerFree: { type: 'boolean', description: 'Filter unread fiction concepts, themes, and cross-book links using live reading progress (default true). Nonfiction books are never filtered.' },
                query: { type: 'string', description: 'Optional keyword to filter concepts, themes, and links.' }
            },
            additionalProperties: false
        }
    }
];

function createMcpHandler(opts) {
    const store = createReaderStore(opts);

    async function buildCutoffs(graph, books) {
        const { normalizeBookCutoff } = await loadSharedCore();
        const bookById = new Map(books.map(b => [b.id, b]));
        const cutoffs = new Map();
        for (const doc of (graph?.documents || [])) {
            if (doc.kind === 'nonfiction' || doc.study) {
                cutoffs.set(doc.id, { unlimited: true });
            } else {
                cutoffs.set(doc.id, normalizeBookCutoff(bookById.get(doc.id), { pdf: doc.pdf, totalPages: doc.totalPages || doc.total }));
            }
        }
        return cutoffs;
    }

    async function callTool(name, args = {}) {
        const core = await loadSharedCore();

        if (name === 'list_books') {
            const resolved = store.resolveUid();
            const q = String(args.query || '').trim().toLowerCase();
            const books = store.listBooksRaw();
            const graph = store.getLibraryMapRaw();
            const docKind = new Map((graph?.documents || []).map(d => [d.id, d.kind || (d.study ? 'nonfiction' : 'unknown')]));
            const wikiRows = store.listWikiRows();
            const booksWithWiki = new Set(wikiRows.map(r => r.bookId));
            const filtered = q ? books.filter(b => String(b.title || '').toLowerCase().includes(q)) : books;
            const series = core.groupLibrarySeries(filtered, graph?.series || []).map(s => ({
                name: s.name,
                books: s.books.map(m => ({ bookId: m.bookId, title: m.title, order: m.order }))
            }));
            return {
                uid: resolved.uid,
                ...(resolved.ambiguous ? { hint: `Multiple accounts (${resolved.accountCount}) exist in reader.db. Pass --email <email> or --uid <uid> (or READER_MCP_EMAIL / READER_MCP_UID) to select yours.` } : {}),
                totalBooks: filtered.length,
                series,
                books: filtered.map(b => {
                    const cutoff = core.normalizeBookCutoff(b);
                    return {
                        id: b.id,
                        title: b.title,
                        format: /\.pdf$/i.test(b.fileName || '') ? 'pdf' : 'epub',
                        kind: docKind.get(b.id) || 'unknown',
                        progressPercent: Number(b.progress) || 0,
                        ...(b.finishedAt ? { finished: true } : {}),
                        hasWiki: booksWithWiki.has(b.id),
                        readingPosition: cutoff.pdf
                            ? { page: cutoff.targetPage || 0, unread: !!cutoff.unread }
                            : { section: cutoff.section, sectionRatio: cutoff.sectionRatio, unread: !!cutoff.unread }
                    };
                })
            };
        }

        if (name === 'get_book_wiki') {
            const bookId = String(args.bookId || '').trim();
            if (!bookId) throw new Error('bookId is required.');
            const books = store.listBooksRaw();
            const book = books.find(b => b.id === bookId);
            if (!book) throw new Error(`Book not found for uid "${store.resolveUid().uid}": ${bookId}`);
            const found = store.getBestWikiForBook(bookId);
            if (!found) return { bookId, title: book.title, exists: false, message: 'No saved wiki for this book yet.' };
            const { wiki, scope } = found;
            const spoilerFree = args.spoilerFree !== false;
            const meta = (wiki.books || []).find(b => b.bookId === bookId) || {};
            const norm = core.normalizeBookCutoff(book, { pdf: meta.pdf, totalPages: meta.totalPages });
            const filterOpts = !spoilerFree
                ? { mode: 'nonfiction' }
                : (Number.isFinite(args.page)
                    ? { mode: wiki.kind || 'fiction', bookId, page: Math.floor(args.page), totalPages: meta.totalPages }
                    : Number.isFinite(args.ratio)
                        ? { mode: wiki.kind || 'fiction', bookId, wholeBookRatio: Math.max(0, Math.min(1, args.ratio)) }
                        : (norm.pdf
                            ? { mode: wiki.kind || 'fiction', bookId, page: norm.targetPage, totalPages: norm.totalPages, unread: norm.unread }
                            : { mode: wiki.kind || 'fiction', bookId, section: norm.section, sectionChar: norm.sectionChar, sectionRatio: norm.sectionRatio, wholeBookRatio: norm.wholeBookRatio, unread: norm.unread }));
            const filtered = core.filterModularWiki(wiki, filterOpts);
            return {
                exists: true,
                bookId,
                title: book.title,
                scope,
                language: wiki.language || 'Türkçe',
                kind: filtered.effectiveKind,
                spoilerFree,
                hiddenArticles: filtered.hiddenArticles,
                hiddenParagraphs: filtered.hiddenParagraphs,
                groups: filtered.groups.map(g => ({
                    title: g.title,
                    articles: (g.articles || []).map(a => ({
                        title: a.title,
                        paragraphs: (a.paragraphs || []).map(p => ({ text: p.text, source: p.source, quote: p.quote }))
                    }))
                }))
            };
        }

        if (name === 'get_concept_map') {
            const rawGraph = store.getLibraryMapRaw();
            if (!rawGraph) return { exists: false, message: 'No library concept map built yet.' };
            const spoilerFree = args.spoilerFree !== false;
            const books = store.listBooksRaw();
            let graph = rawGraph;
            let hidden = { hiddenNotes: 0, hiddenLinks: 0, hiddenThemes: 0 };
            if (spoilerFree) {
                const cutoffs = await buildCutoffs(rawGraph, books);
                const res = core.filterLibraryMapForSpoilers(rawGraph, cutoffs);
                graph = res.graph;
                hidden = { hiddenNotes: res.hiddenNotes, hiddenLinks: res.hiddenLinks, hiddenThemes: res.hiddenThemes };
            }
            const q = String(args.query || '').trim().toLowerCase();
            const matchQ = text => !q || String(text || '').toLowerCase().includes(q);
            const docs = (graph.documents || []).map((doc, idx) => ({
                index: idx,
                id: doc.id,
                title: doc.title,
                kind: doc.kind || (doc.study ? 'nonfiction' : 'fiction'),
                spoilerLocked: !!doc.spoilerLocked,
                concepts: (doc.notes || [])
                    .filter(n => !n.exercise && (matchQ(n.title) || matchQ(n.text) || matchQ(doc.title)))
                    .map(n => ({ title: n.title, kind: n.kind || 'concept', summary: n.text, source: n.source, ...(n.wikiArticle ? { wikiArticle: n.wikiArticle } : {}) }))
            }));
            const themes = (graph.themes || [])
                .filter(t => matchQ(t.title) || matchQ(t.summary))
                .map(t => ({ title: t.title, summary: t.summary, books: (t.books || []).map(i => graph.documents[i]?.title).filter(Boolean) }));
            const links = (graph.links || [])
                .filter(l => matchQ(l.why) || matchQ(l.relation) || matchQ(graph.documents[l.from?.book]?.title) || matchQ(graph.documents[l.to?.book]?.title))
                .map(l => ({
                    fromBook: graph.documents[l.from?.book]?.title,
                    fromConcept: l.from?.note != null ? graph.documents[l.from.book]?.notes?.[l.from.note]?.title : (l.from?.wikiTitle || null),
                    toBook: graph.documents[l.to?.book]?.title,
                    toConcept: l.to?.note != null ? graph.documents[l.to.book]?.notes?.[l.to.note]?.title : (l.to?.wikiTitle || null),
                    relation: l.relation || null,
                    why: l.why
                }));
            const series = core.groupLibrarySeries(books, graph.series || []).map(s => ({
                name: s.name,
                books: s.books.map(m => ({ bookId: m.bookId, title: m.title, order: m.order }))
            }));
            return {
                exists: true,
                language: graph.language || 'Türkçe',
                spoilerFree,
                ...hidden,
                groups: (graph.groups || []).map(g => ({ title: g.title, books: (g.books || []).map(i => graph.documents[i]?.title).filter(Boolean) })),
                series,
                themes,
                documents: docs,
                links
            };
        }

        if (name === 'search_library') {
            const query = String(args.query || '').trim();
            if (!query || query.length > 260) throw new Error('query must be 1–260 characters.');
            const limit = Math.max(1, Math.min(20, Number(args.limit) || 8));
            const spoilerFree = args.spoilerFree !== false;
            const hits = [];
            const needle = query.toLowerCase();

            // 1. Live spoiler-aware search across SQLite concept map & wikis
            const mapData = await callTool('get_concept_map', { spoilerFree, query });
            if (mapData.exists) {
                for (const t of mapData.themes || []) {
                    hits.push({ source: 'theme', title: t.title, snippet: t.summary, books: t.books });
                }
                for (const doc of mapData.documents || []) {
                    for (const c of doc.concepts || []) {
                        if (c.title.toLowerCase().includes(needle) || c.summary.toLowerCase().includes(needle)) {
                            hits.push({ source: 'concept', bookId: doc.id, bookTitle: doc.title, title: c.title, snippet: c.summary, loc: c.source });
                        }
                    }
                }
                for (const l of mapData.links || []) {
                    if (String(l.why || '').toLowerCase().includes(needle) || String(l.relation || '').toLowerCase().includes(needle)) {
                        hits.push({ source: 'link', title: `${l.fromBook} ↔ ${l.toBook}`, relation: l.relation, snippet: l.why });
                    }
                }
            }

            // 2. Complement with FTS5 vault index (read-only, only when spoilerFree is false or hits < limit)
            if (!spoilerFree || hits.length < limit) {
                for (const ftsHit of store.searchFtsVault(query, limit)) {
                    if (!spoilerFree || !hits.some(h => h.title === ftsHit.title)) hits.push(ftsHit);
                }
            }
            return { query, spoilerFree, count: Math.min(limit, hits.length), results: hits.slice(0, limit) };
        }

        throw new Error(`Unknown tool: ${name}`);
    }

    async function listResources() {
        const books = store.listBooksRaw();
        const wikiBookIds = new Set(store.listWikiRows().map(r => r.bookId));
        const resources = [
            {
                uri: 'reader://library/index',
                name: 'Ink Reader Library Index',
                description: 'Overview of books, detected series, and current reading progress.',
                mimeType: 'text/markdown'
            }
        ];
        for (const b of books) {
            if (!wikiBookIds.has(b.id)) continue;
            resources.push({
                uri: `reader://book/${encodeURIComponent(b.id)}/wiki`,
                name: `${b.title} — Wiki`,
                description: 'Spoiler-filtered encyclopedia wiki for this book.',
                mimeType: 'text/markdown'
            });
        }
        return { resources };
    }

    async function readResource(uri) {
        if (uri === 'reader://library/index') {
            const data = await callTool('list_books', {});
            const lines = [`# Ink Reader Library (${data.totalBooks} books)`, ''];
            if (data.series.length) {
                lines.push('## Series', '');
                for (const s of data.series) {
                    lines.push(`- **${s.name}**: ${s.books.map(b => `${b.order}. ${b.title}`).join(' · ')}`);
                }
                lines.push('');
            }
            lines.push('## Books', '');
            for (const b of data.books) {
                lines.push(`- **${b.title}** (\`${b.id}\`) · ${b.format.toUpperCase()} · ${b.kind} · %${Math.round(b.progressPercent)}${b.hasWiki ? ' · Wiki ready' : ''}`);
            }
            return { contents: [{ uri, mimeType: 'text/markdown', text: lines.join('\n') }] };
        }
        const m = String(uri || '').match(/^reader:\/\/book\/([^/]+)\/wiki$/u);
        if (m) {
            const bookId = decodeURIComponent(m[1]);
            const data = await callTool('get_book_wiki', { bookId, spoilerFree: true });
            if (!data.exists) throw new Error(data.message);
            const lines = [`# ${data.title} — Wiki`, `Kind: ${data.kind} · Language: ${data.language}`, ''];
            for (const g of data.groups) {
                lines.push(`## ${g.title}`, '');
                for (const a of g.articles) {
                    lines.push(`### ${a.title}`, '');
                    for (const p of a.paragraphs) {
                        lines.push(p.text, '');
                        if (p.quote) lines.push(`> ${p.quote} (${p.source || ''})`, '');
                    }
                }
            }
            return { contents: [{ uri, mimeType: 'text/markdown', text: lines.join('\n') }] };
        }
        throw new Error(`Unknown resource URI: ${uri}`);
    }

    async function handleMessage(msg) {
        if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
            return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } };
        }
        const { id, method, params = {} } = msg;
        const isNotification = id === undefined;

        try {
            if (method === 'initialize') {
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL,
                        capabilities: { tools: {}, resources: {} },
                        serverInfo: SERVER_INFO
                    }
                };
            }
            if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
                return null;
            }
            if (method === 'ping') {
                return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
            }
            if (method === 'tools/list') {
                return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
            }
            if (method === 'tools/call') {
                try {
                    const data = await callTool(params.name, params.arguments || {});
                    return {
                        jsonrpc: '2.0',
                        id,
                        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
                    };
                } catch (err) {
                    return {
                        jsonrpc: '2.0',
                        id,
                        result: { content: [{ type: 'text', text: err.message || String(err) }], isError: true }
                    };
                }
            }
            if (method === 'resources/list') {
                return { jsonrpc: '2.0', id, result: await listResources() };
            }
            if (method === 'resources/read') {
                return { jsonrpc: '2.0', id, result: await readResource(params.uri) };
            }
            if (isNotification) return null;
            return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
        } catch (err) {
            if (isNotification) return null;
            return { jsonrpc: '2.0', id, error: { code: -32603, message: err.message || 'Internal error' } };
        }
    }

    return { handleMessage, callTool, listResources, readResource };
}

function startStdioServer(opts) {
    const handler = createMcpHandler(opts);
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', async line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
            msg = JSON.parse(trimmed);
        } catch {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
            return;
        }
        const reply = await handler.handleMessage(msg);
        if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
    });
    rl.on('error', err => {
        process.stderr.write(`[ink-reader-mcp] stdin error: ${err.message}\n`);
    });
}

if (require.main === module) {
    startStdioServer(parseCliArgs(process.argv.slice(2)));
}

module.exports = { createMcpHandler, parseCliArgs, TOOLS };
