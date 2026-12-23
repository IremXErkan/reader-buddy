'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { listVaultMarkdownFiles, parseFrontmatter, readVaultGraph } = require('./obsidian.service');
const { httpError } = require('../../../utils/http-error');
const { foldTurkish, buildQmdQueries } = require('../../../utils/text');
const { t } = require('../../../utils/locale');

const DEFAULT_MAX_OPEN_VAULTS = 16;
const VAULT_IGNORE = ['.qmd/**', '.obsidian/**', '_log.md', '.vault-fts.sqlite*', '.hybrid-enabled'];
const QMD_WORKER_PATH = path.join(__dirname, 'qmd-worker.mjs');

function foldText(text) {
    return foldTurkish(text);
}

function ftsTokens(query) {
    const tokens = foldText(query)
        .split(/[^\p{L}\p{N}\p{M}]+/u)
        .map(t => t.trim())
        .filter(t => t.length >= 2)
        .slice(0, 12);
    return [...new Set(tokens)];
}

function makeSnippet(body, query, maxLen = 240) {
    const clean = String(body || '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    const tokens = ftsTokens(query);
    if (!tokens.length) return clean.slice(0, maxLen);
    const folded = foldText(clean);
    let bestPos = -1;
    for (const tok of tokens) {
        const idx = folded.indexOf(tok);
        if (idx >= 0 && (bestPos < 0 || idx < bestPos)) bestPos = idx;
    }
    if (bestPos < 0) return clean.slice(0, maxLen);
    const start = Math.max(0, bestPos - 60);
    const slice = clean.slice(start, start + maxLen);
    return (start > 0 ? '…' : '') + slice + (start + maxLen < clean.length ? '…' : '');
}

function collectionNameFor(root) {
    return 'v_' + crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 24);
}

function stripCollectionPrefix(filePath, collection) {
    const normalized = String(filePath || '').replace(/\\/g, '/');
    const escaped = collection.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return normalized.replace(new RegExp(`^(?:qmd://)?(?:${escaped}|vault)/`), '');
}

function touchLru(map, key, value, maxSize, onEvict) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > maxSize) {
        const oldestKey = map.keys().next().value;
        const oldestVal = map.get(oldestKey);
        map.delete(oldestKey);
        onEvict?.(oldestVal, oldestKey);
    }
    return value;
}

function createVaultSearch({ loadQmd = null, sharedDbDir = null, maxOpenVaults = DEFAULT_MAX_OPEN_VAULTS, idleMs = null } = {}) {
    const maxVaults = Math.max(1, Number(maxOpenVaults) || DEFAULT_MAX_OPEN_VAULTS);
    const ftsDbs = new Map();   // resolvedRoot -> DatabaseSync (LRU)
    const graphs = new Map();   // resolvedRoot -> Promise<Graph> (LRU)
    // Saved inside the owner's vault, excluded from Markdown exports. Only
    // the Reader settings route can change this, never a model tool call.
    const flag = root => path.join(root, '.hybrid-enabled');
    const enabled = root => fs.existsSync(flag(root));
    const sharedDbPathFor = root => path.join(
        sharedDbDir ? path.resolve(sharedDbDir) : path.join(path.dirname(path.resolve(root)), '.qmd-shared'),
        'index.sqlite'
    );

    // --- Shared QMD backend (isolated child process in prod; shared in-process store when loadQmd is injected) ---
    let qmdAvailability = null;
    let inProcessQmd = null;
    let inProcessStore = null;
    let inProcessStoreOpening = null;
    const inProcessCollections = new Map();
    let inProcessQueue = Promise.resolve();

    let worker = null;
    let workerReqId = 0;
    const workerPending = new Map();

    async function isQmdAvailable() {
        if (loadQmd) {
            inProcessQmd ||= Promise.resolve().then(loadQmd).catch(() => null);
            return !!(await inProcessQmd)?.createStore;
        }
        if (qmdAvailability === null) qmdAvailability = (await import('./qmd-resolve.mjs')).canResolveQmd();
        return qmdAvailability;
    }

    function ensureWorker() {
        if (worker && worker.connected && worker.exitCode === null) return worker;
        const env = { ...process.env };
        if (idleMs != null) env.QMD_WORKER_IDLE_MS = String(idleMs);
        const child = fork(QMD_WORKER_PATH, [], {
            stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
            execArgv: [],
            windowsHide: true,
            env
        });
        child.on('message', message => {
            if (!message || typeof message !== 'object') return;
            const pending = workerPending.get(message.id);
            if (!pending) return;
            workerPending.delete(message.id);
            if (message.ok) pending.resolve(message.result);
            else if (message.aborted) pending.reject(Object.assign(new Error(message.error || t('server.cancelled')), { name: 'AbortError' }));
            else pending.reject(message.statusCode ? httpError(message.statusCode, message.error) : new Error(message.error || t('server.qmdError')));
        });
        const failPending = reason => {
            if (worker === child) worker = null;
            for (const [id, pending] of workerPending) {
                workerPending.delete(id);
                pending.reject(reason);
            }
        };
        child.once('error', error => failPending(error));
        child.once('exit', code => failPending(new Error(t('server.qmdClosed', { code: code ?? 'signal' }))));
        worker = child;
        return child;
    }

    function callWorker(payload, signal) {
        signal?.throwIfAborted();
        const child = ensureWorker();
        const id = ++workerReqId;
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                if (child.connected) try { child.send({ op: 'cancel', targetId: id }); } catch {}
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            workerPending.set(id, {
                resolve: value => { signal?.removeEventListener('abort', onAbort); resolve(value); },
                reject: error => { signal?.removeEventListener('abort', onAbort); reject(error); }
            });
            child.send({ id, ...payload }, error => {
                if (!error) return;
                workerPending.delete(id);
                signal?.removeEventListener('abort', onAbort);
                reject(error);
            });
        });
    }

    async function runInProcessQmd(root, action, signal) {
        const task = inProcessQueue.then(async () => {
            signal?.throwIfAborted();
            const qmdMod = await (inProcessQmd ||= Promise.resolve().then(loadQmd));
            const col = collectionNameFor(root);
            if (action.op === 'removeCollection') {
                if (!inProcessStore) return { removed: false };
                inProcessCollections.delete(col);
                if (typeof inProcessStore.removeCollection === 'function') {
                    return { removed: await inProcessStore.removeCollection(col) };
                }
                return { removed: false };
            }
            if (!inProcessStore) {
                if (!inProcessStoreOpening) {
                    const dbPath = sharedDbPathFor(root);
                    inProcessStoreOpening = fsp.mkdir(path.dirname(dbPath), { recursive: true })
                        .then(() => qmdMod.createStore({ dbPath }))
                        .then(created => { inProcessStore = created; return created; })
                        .catch(err => { inProcessStoreOpening = null; throw err; });
                }
                await inProcessStoreOpening;
            }
            if (inProcessCollections.get(col) !== root && typeof inProcessStore.addCollection === 'function') {
                await inProcessStore.addCollection(col, { path: root, pattern: '**/*.md', ignore: VAULT_IGNORE });
                inProcessCollections.set(col, root);
            }
            const sync = async () => {
                const update = await inProcessStore.update({ collections: [col], signal });
                if (update?.needsEmbedding) await inProcessStore.embed({ collection: col, signal });
                const index = await inProcessStore.getStatus();
                if (!index?.hasVectorIndex || index?.needsEmbedding) {
                    throw httpError(503, t('server.qmdIndex'));
                }
            };
            if (action.op === 'sync') {
                await sync();
                return { ok: true };
            }
            if (!action.skipSync) await sync();
            const fullRerank = process.env.READER_QMD_FULL_RERANK === 'true';
            const structured = fullRerank ? null : buildQmdQueries(action.query);
            if (!fullRerank && !structured.length) return { hits: [] };
            const hits = fullRerank
                ? await inProcessStore.search({ collection: col, query: action.query, limit: action.limit, rerank: true, signal })
                : await inProcessStore.search({
                    collection: col,
                    queries: structured,
                    rerank: false,
                    limit: action.limit,
                    signal
                });
            return {
                hits: (hits || []).map(h => ({
                    path: stripCollectionPrefix(h.displayPath || h.file, col),
                    title: h.title || '',
                    score: Number(h.score) || 0,
                    body: h.bestChunk || h.body || ''
                }))
            };
        });
        inProcessQueue = task.catch(() => {});
        return task;
    }

    async function callQmd(root, action, signal) {
        const col = collectionNameFor(root);
        try {
            if (loadQmd) return await runInProcessQmd(root, action, signal);
            return await callWorker({ ...action, dbPath: sharedDbPathFor(root), collection: col, root }, signal);
        } catch (error) {
            signal?.throwIfAborted();
            if (error?.statusCode) throw error;
            console.warn('QMD hibrit arama hatası:', error?.message || error);
            throw httpError(503, t('server.hybridFailed'));
        }
    }

    async function setHybrid(root, value) {
        if (typeof value !== 'boolean') throw httpError(400, t('server.badSearchSetting'));
        const resolved = path.resolve(root);
        if (value) {
            if (!await isQmdAvailable()) throw httpError(503, t('server.noQmd'));
            await fsp.mkdir(resolved, { recursive: true });
            await fsp.writeFile(flag(resolved), '1');
        } else {
            await fsp.rm(flag(resolved), { force: true });
            await callQmd(resolved, { op: 'removeCollection' }).catch(() => {});
        }
    }

    async function hybridSearch(root, query, limit, signal, { skipSync = false } = {}) {
        signal?.throwIfAborted();
        if (!enabled(root)) throw httpError(409, t('server.hybridOff'));
        const res = await callQmd(root, { op: 'search', query, limit, skipSync }, signal);
        return (res?.hits || []).map(h => ({
            path: h.path,
            title: h.title,
            score: h.score,
            snippet: makeSnippet(h.body, query),
            source: 'qmd-hybrid'
        }));
    }

    // --- Bounded SQLite FTS5 index ---
    function openFtsDb(vaultDir) {
        const root = path.resolve(vaultDir);
        const existing = ftsDbs.get(root);
        if (existing) return touchLru(ftsDbs, root, existing, maxVaults, db => { try { db.close(); } catch {} });
        fs.mkdirSync(root, { recursive: true });
        const db = new DatabaseSync(path.join(root, '.vault-fts.sqlite'));
        db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;
            CREATE TABLE IF NOT EXISTS vault_docs (
                rel_path TEXT PRIMARY KEY,
                sha256 TEXT NOT NULL,
                title TEXT NOT NULL,
                tags TEXT NOT NULL,
                body TEXT NOT NULL
            );
            CREATE VIRTUAL TABLE IF NOT EXISTS vault_fts USING fts5(
                rel_path UNINDEXED,
                title,
                tags,
                body,
                tokenize='unicode61 remove_diacritics 2'
            );
        `);
        return touchLru(ftsDbs, root, db, maxVaults, evicted => { try { evicted.close(); } catch {} });
    }

    async function syncFtsIndex(vaultDir) {
        const root = path.resolve(vaultDir);
        const db = openFtsDb(root);
        const files = (await listVaultMarkdownFiles(root)).filter(f => f.rel !== '_log.md');
        const currentRows = new Map(
            db.prepare('SELECT rel_path, sha256 FROM vault_docs').all().map(r => [r.rel_path, r.sha256])
        );
        const activePaths = new Set();
        const toWrite = [];
        let indexed = 0, updated = 0, unchanged = 0, removed = 0;

        for (const file of files) {
            activePaths.add(file.rel);
            const raw = await fsp.readFile(file.full, 'utf8').catch(() => '');
            const digest = crypto.createHash('sha256').update(raw).digest('hex');
            if (currentRows.get(file.rel) === digest) {
                unchanged++;
                continue;
            }
            const { data, body } = parseFrontmatter(raw);
            const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim() || '';
            const title = String(data.title || heading || file.rel);
            const tags = [
                data.type, data.group, data.category, data.kind, data.book_title,
                ...(Array.isArray(data.tags) ? data.tags : [])
            ].filter(Boolean).join(' ');
            toWrite.push({
                rel: file.rel,
                digest,
                title,
                tags,
                body,
                foldedTitle: `${title} ${foldText(title)}`,
                foldedTags: `${tags} ${foldText(tags)}`,
                foldedBody: `${body} ${foldText(body)}`,
                existed: currentRows.has(file.rel)
            });
        }

        const toRemove = [...currentRows.keys()].filter(oldPath => !activePaths.has(oldPath));
        if (toWrite.length || toRemove.length) {
            const upsertDoc = db.prepare('INSERT OR REPLACE INTO vault_docs(rel_path, sha256, title, tags, body) VALUES(?,?,?,?,?)');
            const delFts = db.prepare('DELETE FROM vault_fts WHERE rel_path = ?');
            const insFts = db.prepare('INSERT INTO vault_fts(rel_path, title, tags, body) VALUES(?,?,?,?)');
            const delDoc = db.prepare('DELETE FROM vault_docs WHERE rel_path = ?');
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const item of toWrite) {
                    upsertDoc.run(item.rel, item.digest, item.title, item.tags, item.body);
                    delFts.run(item.rel);
                    insFts.run(item.rel, item.foldedTitle, item.foldedTags, item.foldedBody);
                    if (item.existed) updated++;
                    else indexed++;
                }
                for (const oldPath of toRemove) {
                    delDoc.run(oldPath);
                    delFts.run(oldPath);
                    removed++;
                }
                db.exec('COMMIT');
            } catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
        }

        return { engine: 'fts5', indexed, updated, unchanged, removed, total: activePaths.size };
    }

    function queryFts(vaultDir, query, limit = 8) {
        const root = path.resolve(vaultDir);
        const tokens = ftsTokens(query);
        if (!tokens.length) return [];
        const db = openFtsDb(root);
        const matchExpr = tokens.map(t => `"${t}"*`).join(' OR ');
        const rows = db.prepare(`
            SELECT f.rel_path, d.title, d.body, bm25(vault_fts, 0.0, 4.0, 2.0, 1.0) AS rank
            FROM vault_fts f
            JOIN vault_docs d ON d.rel_path = f.rel_path
            WHERE vault_fts MATCH ?
            ORDER BY rank ASC
            LIMIT ?
        `).all(matchExpr, Math.max(1, Math.min(30, Number(limit) || 8)));
        return rows.map(r => ({
            path: r.rel_path,
            title: r.title,
            score: Number.isFinite(r.rank) ? Math.abs(r.rank) : 0.5,
            snippet: makeSnippet(r.body, query),
            source: 'fts5'
        }));
    }

    async function indexVault(vaultDir, { signal } = {}) {
        signal?.throwIfAborted();
        const root = path.resolve(vaultDir);
        graphs.delete(root);
        return syncFtsIndex(root);
    }

    async function getGraph(root) {
        const existing = graphs.get(root);
        if (existing) return touchLru(graphs, root, existing, maxVaults);
        const promise = readVaultGraph(root).catch(err => {
            if (graphs.get(root) === promise) graphs.delete(root);
            throw err;
        });
        return touchLru(graphs, root, promise, maxVaults);
    }

    async function enrichHits(vaultDir, rawHits, { includeNeighbors = true, limit = 8 } = {}) {
        const graph = await getGraph(path.resolve(vaultDir));
        const byPath = new Map((graph?.nodes || []).map(n => [n.path, n]));
        const seen = new Set();
        const results = [];
        for (const h of rawHits) {
            if (!h.path || h.path === '_log.md' || seen.has(h.path)) continue;
            const node = byPath.get(h.path);
            if (!node) continue;
            seen.add(h.path);
            const neighbors = includeNeighbors
                ? graph.neighbors(node.path, 1).slice(0, 6).map(({ node: nb }) => ({
                    path: nb.path,
                    title: nb.title,
                    type: nb.type,
                    bookId: nb.bookId,
                    page: nb.page
                }))
                : [];
            results.push({
                path: h.path,
                title: node?.title || h.title || h.path,
                type: node?.type || 'note',
                bookId: node?.bookId || null,
                wikiId: node?.wikiId || null,
                articleIndex: node?.articleIndex ?? null,
                page: node?.page ?? null,
                group: node?.group || null,
                category: node?.category || null,
                score: h.score,
                snippet: h.snippet || '',
                source: h.source,
                ...(includeNeighbors ? { neighbors } : {})
            });
            if (results.length >= limit) break;
        }
        return results;
    }

    async function searchVault(vaultDir, query, { limit = 8, includeNeighbors = true, signal, skipSync = false } = {}) {
        const root = path.resolve(vaultDir);
        signal?.throwIfAborted();
        const q = String(query || '').trim();
        if (!q || !fs.existsSync(root)) return { engine: 'none', query: q, results: [] };
        const capped = Math.max(1, Math.min(25, Number(limit) || 8));

        const hybrid = enabled(root);
        if (!hybrid && !ftsDbs.has(root)) await indexVault(root, { signal });
        const rawHits = hybrid
            ? await hybridSearch(root, q, capped + 4, signal, { skipSync })
            : queryFts(root, q, capped + 4);
        return {
            engine: hybrid ? 'qmd-hybrid' : 'fts5',
            query: q,
            results: await enrichHits(root, rawHits, { includeNeighbors, limit: capped })
        };
    }

    function candidatesFromHits(res, excludeBookId, limit) {
        const byBookId = new Map();
        for (const hit of res.results) {
            if (hit.type === 'index' || hit.type === 'study-path') continue;
            if (hit.bookId && hit.bookId !== excludeBookId) {
                const prev = byBookId.get(hit.bookId);
                if (!prev || hit.score > prev.score) {
                    byBookId.set(hit.bookId, { bookId: hit.bookId, score: hit.score, matchedTitle: hit.title, type: hit.type });
                }
            }
            for (const nb of (hit.neighbors || [])) {
                if (!nb.bookId || nb.bookId === excludeBookId || byBookId.has(nb.bookId)) continue;
                byBookId.set(nb.bookId, { bookId: nb.bookId, score: Number((hit.score * 0.7).toFixed(4)), matchedTitle: nb.title, type: nb.type });
            }
        }
        return [...byBookId.values()].sort((a, b) => b.score - a.score).slice(0, limit);
    }

    async function findRelatedForBook(vaultDir, { title, concepts = [], excludeBookId = null, limit = 12, signal, skipSync = false } = {}) {
        const root = path.resolve(vaultDir);
        if (!fs.existsSync(root)) return { engine: 'none', candidates: [] };
        const terms = [
            String(title || '').trim(),
            ...concepts.slice(0, 8).map(c => String(c?.title || '').trim())
        ].filter(Boolean);
        if (!terms.length) return { engine: 'none', candidates: [] };

        const query = terms.join(' ')
            .replace(/(^|\s)-+(?=[\w"\p{L}\p{N}])/gu, '$1')
            .replace(/\s+/gu, ' ')
            .trim()
            .slice(0, 260);
        const res = await searchVault(root, query, { limit: limit + 6, includeNeighbors: true, signal, skipSync });
        return {
            engine: res.engine,
            candidates: candidatesFromHits(res, excludeBookId, limit)
        };
    }

    // Batch lookup for incremental library synthesis: syncs/embeds the vault ONCE
    // before querying for all changed books instead of N cold update+embed cycles.
    async function findRelatedForBooks(vaultDir, requests = [], { limit = 12, signal } = {}) {
        const root = path.resolve(vaultDir);
        const out = new Map();
        if (!requests.length || !fs.existsSync(root)) return out;
        if (enabled(root)) {
            await callQmd(root, { op: 'sync' }, signal);
        } else if (!ftsDbs.has(root)) {
            await indexVault(root, { signal });
        }
        for (const req of requests) {
            signal?.throwIfAborted();
            const rel = await findRelatedForBook(root, {
                title: req.title,
                concepts: req.concepts,
                excludeBookId: req.bookId,
                limit,
                signal,
                skipSync: true
            });
            if (rel?.candidates?.length) out.set(req.bookId, rel.candidates);
        }
        return out;
    }

    async function status(vaultDir) {
        const root = path.resolve(vaultDir);
        const db = ftsDbs.get(root);
        const hybridEnabled = enabled(root);
        return {
            engine: hybridEnabled ? 'qmd-hybrid' : 'fts5',
            hybridEnabled,
            qmdAvailable: await isQmdAvailable(),
            indexedDocs: db?.prepare('SELECT COUNT(*) AS total FROM vault_docs').get().total || 0
        };
    }

    async function closeVault(vaultDir, { removeCollection = false } = {}) {
        const root = path.resolve(vaultDir);
        graphs.delete(root);
        const fts = ftsDbs.get(root);
        if (fts) {
            ftsDbs.delete(root);
            try { fts.close(); } catch {}
        }
        if (removeCollection) {
            await callQmd(root, { op: 'removeCollection' }).catch(() => {});
        }
    }

    async function closeAll() {
        const dirs = [...ftsDbs.keys()];
        await Promise.all(dirs.map(d => closeVault(d)));
        graphs.clear();
        if (inProcessStore || inProcessStoreOpening) {
            const active = inProcessStore || await inProcessStoreOpening.catch(() => null);
            inProcessStore = null;
            inProcessStoreOpening = null;
            inProcessCollections.clear();
            try { await active?.close?.(); } catch {}
        }
        if (worker && worker.exitCode === null) {
            const closingWorker = worker;
            worker = null;
            await new Promise(resolve => {
                const timer = setTimeout(() => {
                    try { closingWorker.kill(); } catch {}
                    resolve();
                }, 3000);
                timer.unref?.();
                closingWorker.once('exit', () => { clearTimeout(timer); resolve(); });
                if (closingWorker.connected) {
                    try { closingWorker.send({ op: 'close' }); } catch { closingWorker.kill(); }
                } else {
                    closingWorker.kill();
                }
            });
        }
    }

    return {
        setHybrid,
        indexVault,
        getGraph,
        searchVault,
        findRelatedForBook,
        findRelatedForBooks,
        status,
        closeVault,
        closeAll
    };
}

module.exports = { createVaultSearch, foldText, ftsTokens, collectionNameFor };
