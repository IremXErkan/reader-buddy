// Isolated single-process QMD runner. Shares one LlamaCpp model runtime across
// all users while partitioning every user's Markdown vault into its own QMD
// collection, and exits after inactivity so the OS reclaims 100% of model RAM.
import fs from 'node:fs/promises';
import path from 'node:path';
import textUtils from '../../../utils/text.js';

const { buildQmdQueries } = textUtils;

const IDLE_MS = Math.max(5_000, Number(process.env.QMD_WORKER_IDLE_MS) || 4 * 60 * 1000);
const FULL_RERANK = process.env.READER_QMD_FULL_RERANK === 'true';
const VAULT_IGNORE = ['.qmd/**', '.obsidian/**', '_log.md', '.vault-fts.sqlite*', '.hybrid-enabled'];

let dbPath = null;
let store = null;
let storeOpening = null;
const knownCollections = new Map(); // collectionName -> resolvedRoot
const activeControllers = new Map(); // requestId -> AbortController
let inFlight = 0;
let idleTimer = null;
let closing = false;

function scheduleIdleExit() {
    clearTimeout(idleTimer);
    if (closing || inFlight > 0) return;
    idleTimer = setTimeout(() => { void shutdown(0); }, IDLE_MS);
    idleTimer.unref?.();
}

async function getStore(targetDbPath) {
    if (closing) throw new Error('QMD worker is shutting down.');
    if (store) return store;
    if (!storeOpening) {
        dbPath = targetDbPath;
        storeOpening = (async () => {
            await fs.mkdir(path.dirname(dbPath), { recursive: true });
            const { createStore } = await import('@tobilu/qmd');
            const created = await createStore({ dbPath });
            store = created;
            return created;
        })().catch(error => {
            storeOpening = null;
            throw error;
        });
    }
    return storeOpening;
}

async function ensureCollection(activeStore, collection, root) {
    const resolved = path.resolve(root);
    if (knownCollections.get(collection) === resolved) return;
    await activeStore.addCollection(collection, {
        path: resolved,
        pattern: '**/*.md',
        ignore: VAULT_IGNORE
    });
    knownCollections.set(collection, resolved);
}

async function syncCollection(activeStore, collection, root, signal) {
    await ensureCollection(activeStore, collection, root);
    const update = await activeStore.update({ collections: [collection], signal });
    if (update.needsEmbedding) await activeStore.embed({ collection, signal });
    const status = await activeStore.getStatus();
    if (!status.hasVectorIndex) {
        const err = new Error('QMD vektör dizini tamamlanamadı.');
        err.statusCode = 503;
        throw err;
    }
    return update;
}

async function runQuery(activeStore, collection, query, limit, fullRerank, signal) {
    const useFull = fullRerank === true || (fullRerank !== false && FULL_RERANK);
    const structured = useFull ? null : buildQmdQueries(query);
    if (!useFull && !structured.length) return [];
    const hits = useFull
        ? await activeStore.search({ collection, query, limit, rerank: true, signal })
        : await activeStore.search({
            collection,
            queries: structured,
            rerank: false,
            limit,
            signal
        });
    const prefix = new RegExp(`^(?:qmd://)?${collection.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`);
    return (hits || []).map(hit => ({
        path: String(hit.displayPath || hit.file || '').replace(/\\/g, '/').replace(prefix, ''),
        title: hit.title || '',
        score: Number(hit.score) || 0,
        body: hit.bestChunk || hit.body || ''
    }));
}

async function shutdown(code = 0) {
    if (closing) return;
    closing = true;
    clearTimeout(idleTimer);
    for (const controller of activeControllers.values()) controller.abort();
    activeControllers.clear();
    try {
        const active = store || (storeOpening ? await storeOpening.catch(() => null) : null);
        if (active) await active.close();
    } catch { /* ignore shutdown errors */ }
    process.exit(code);
}

let queue = Promise.resolve();

function send(message) {
    if (typeof process.send === 'function' && process.connected) {
        try { process.send(message); } catch { /* parent disconnected */ }
    }
}

process.on('message', message => {
    if (!message || typeof message !== 'object') return;
    if (message.op === 'close') {
        void shutdown(0);
        return;
    }
    if (message.op === 'cancel') {
        activeControllers.get(message.targetId)?.abort();
        return;
    }
    const { id, op } = message;
    const controller = new AbortController();
    activeControllers.set(id, controller);
    inFlight++;
    clearTimeout(idleTimer);

    const task = queue.then(async () => {
        if (controller.signal.aborted) {
            const err = new Error('İstek iptal edildi.');
            err.name = 'AbortError';
            throw err;
        }
        if (op === 'removeCollection') {
            if (!store && !storeOpening) return { removed: false };
            const activeStore = await getStore(message.dbPath);
            knownCollections.delete(message.collection);
            const removed = await activeStore.removeCollection(message.collection);
            return { removed };
        }
        const activeStore = await getStore(message.dbPath);
        if (op === 'sync') {
            await syncCollection(activeStore, message.collection, message.root, controller.signal);
            return { ok: true };
        }
        if (op === 'search') {
            if (!message.skipSync) {
                await syncCollection(activeStore, message.collection, message.root, controller.signal);
            } else {
                await ensureCollection(activeStore, message.collection, message.root);
            }
            const hits = await runQuery(
                activeStore,
                message.collection,
                message.query,
                message.limit,
                message.fullRerank,
                controller.signal
            );
            return { hits };
        }
        throw new Error('Bilinmeyen QMD işlemi: ' + op);
    });

    queue = task.catch(() => {});
    task.then(
        result => send({ id, ok: true, result }),
        error => send({
            id,
            ok: false,
            aborted: controller.signal.aborted || error?.name === 'AbortError',
            statusCode: error?.statusCode || null,
            error: error?.message || String(error)
        })
    ).finally(() => {
        activeControllers.delete(id);
        inFlight = Math.max(0, inFlight - 1);
        scheduleIdleExit();
    });
});

process.on('disconnect', () => { void shutdown(0); });
process.on('SIGTERM', () => { void shutdown(0); });
process.on('SIGINT', () => { void shutdown(0); });
scheduleIdleExit();
