'use strict';
// AI request policy, per-user provider lock coordination, background library concurrency slot,
// and NDJSON streaming helper shared across AI MVC controllers.

const fs = require('node:fs/promises');
const os = require('node:os');
const { httpError } = require('../../utils/http-error');
const { sha256 } = require('../../utils/text');
const { PROVIDERS, PROVIDER_IDS, userAiPaths } = require('./registry.service');
const { t } = require('../../utils/locale');
const sessions = require('./providers/pi-sessions.service');
const slots = require('./providers/account-slots.service');

function accessPolicy({ mode, origin, accountsDisabled }) {
    let allowed = null;
    if (origin) {
        const url = new URL(origin);
        if (url.protocol !== 'https:' || url.origin !== origin.replace(/\/$/, '')) {
            throw new Error('READER_AI_ORIGIN tam bir HTTPS kökeni olmalı.');
        }
        allowed = url.origin;
    }
    return req => {
        const host = req.get('Host');
        if (allowed && !accountsDisabled() && req.secure && 'https://' + host === allowed) return true;
        return mode === 'local'
            && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
            && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host || '')
            && !req.get('X-Forwarded-For') && !req.get('Forwarded') && !req.get('CF-Connecting-IP');
    };
}

function createAiCoordinator({ dataDir, piDriver, books = null, ownedBook = null, wiki = null, library = null, chatStore = null, characters = null }) {
    const active = new Map();
    // Every Gemini Pro call has its own agy process (~230 MB), so small servers get fewer of them.
    // The other accounts answer over plain HTTP and are counted apart.
    const slotsOf = limit => ({ limit: Math.max(1, Number(process.env.AI_LIBRARY_CONCURRENCY) || limit), running: 0, waiters: [] });
    const agySlots = slotsOf(os.totalmem() < 6 * 1024 ** 3 ? 3 : 4), httpSlots = slotsOf(6);
    const librarySlots = providerId => (providerId === 'gemini' ? agySlots : httpSlots);

    // These run beside the account's chat or reading, so each has a lock of its own and its own words for when that is taken.
    const beside = {
        draw: 'server.drawBusy',
        pages: 'server.pagesBusy',
        picture: 'server.pictureBusy',
        ask: 'server.askBusy',
        remark: 'server.remarkBusy'
    };
    const besideOf = kind => beside[kind?.split(':')[0]];
    const lockKey = (uid, providerId, kind = null) => sha256(uid) + '/' + providerId + (besideOf(kind) ? '#' + kind : '');
    const pathsFor = uid => userAiPaths(dataDir, uid);
    const removeDir = dir => fs.rm(dir, { force: true, recursive: true, maxRetries: 3 });

    async function withLibrarySlot(providerId, signal, fn) {
        const slots = librarySlots(providerId);
        signal?.throwIfAborted();
        if (slots.running >= slots.limit) {
            await new Promise((resolve, reject) => {
                const waiter = { resolve, reject, done: false };
                const onAbort = () => {
                    if (waiter.done) return;
                    waiter.done = true;
                    const idx = slots.waiters.indexOf(waiter);
                    if (idx >= 0) slots.waiters.splice(idx, 1);
                    reject(signal.reason || Object.assign(new Error(t('server.cancelled')), { name: 'AbortError' }));
                };
                waiter.onAbort = onAbort;
                signal?.addEventListener('abort', onAbort, { once: true });
                slots.waiters.push(waiter);
            });
        }
        slots.running++;
        try {
            return await fn();
        } finally {
            slots.running--;
            while (slots.waiters.length) {
                const next = slots.waiters.shift();
                if (next.done) continue;
                next.done = true;
                signal?.removeEventListener('abort', next.onAbort);
                next.resolve();
                break;
            }
        }
    }

    async function providerState(uid, id, signal) {
        const spec = PROVIDERS[id];
        if (!spec) throw httpError(404, t('server.unknownProvider'));
        const { piHome } = pathsFor(uid);
        const geminiInfo = (id === 'gemini' && piDriver?.geminiModes)
            ? await piDriver.geminiModes(piHome, { signal }).catch(() => null)
            : null;
        const piLinked = geminiInfo
            ? !!geminiInfo.activeMode
            : !!await piDriver.status(id, piHome, { signal }).catch(() => null);
        const catalog = typeof piDriver?.listModelsForUser === 'function'
            ? await piDriver.listModelsForUser(id, piHome, { signal }).catch(() => null)
            : null;
        return {
            id,
            name: spec.name,
            installed: true,
            linked: piLinked,
            saved: piLinked,
            engine: piLinked ? 'pi' : null,
            piLinked,
            ...slots.list(piHome, id),
            ...(geminiInfo ? {
                piProAvailable: !!geminiInfo.proAvailable,
                piProLinked: !!geminiInfo.proLinked,
                piUltraLinked: !!geminiInfo.ultraLinked,
                piMode: geminiInfo.activeMode || null
            } : {}),
            models: catalog?.models || piDriver.modelsFor(id),
            defaultModel: catalog?.defaultModel || piDriver.defaultModelFor(id),
            ...(catalog?.source ? { modelSource: catalog.source } : {})
        };
    }

    async function listProviderStates(uid, signal) {
        return Promise.all(PROVIDER_IDS.map(id => providerState(uid, id, signal)));
    }

    function acquireLock(uid, providerId, kind = null) {
        const key = lockKey(uid, providerId, kind);
        if (active.has(key)) {
            throw httpError(409, besideOf(kind) ? t(besideOf(kind)) : t('server.accountBusy', { name: PROVIDERS[providerId]?.name || providerId }));
        }
        const controller = new AbortController();
        const job = { uid, providerId, kind, controller, input: null, flow: null, ...Promise.withResolvers() };
        active.set(key, job);
        const release = () => {
            const currentKey = lockKey(job.uid, job.providerId, job.kind);
            if (active.get(currentKey) === job) active.delete(currentKey);
            job.resolve();
        };
        return { job, controller, signal: controller.signal, release };
    }

    function switchLock(job, nextProviderId) {
        if (!job || !nextProviderId || job.providerId === nextProviderId) return;
        const oldKey = lockKey(job.uid, job.providerId);
        if (active.get(oldKey) !== job) return;
        const nextKey = lockKey(job.uid, nextProviderId);
        if (active.has(nextKey)) {
            throw httpError(409, t('server.accountBusy', { name: PROVIDERS[nextProviderId]?.name || nextProviderId }));
        }
        active.delete(oldKey);
        job.providerId = nextProviderId;
        active.set(nextKey, job);
    }

    function getActiveJob(uid, providerId) {
        return active.get(lockKey(uid, providerId)) || null;
    }

    function requireOwnedBook(req, bookId) {
        if (typeof bookId !== 'string' || !bookId) throw httpError(400, t('server.pickBook'));
        if (books && typeof books.requireOwned === 'function') {
            return books.requireOwned(bookId, req.user.uid);
        }
        if (ownedBook) {
            return ownedBook({ ...req, params: { ...(req.params || {}), id: bookId } });
        }
        throw httpError(500, t('server.noStore'));
    }

    function verifyOwnedBooks(req, ids, chatBooks) {
        if (!Array.isArray(ids)) return [];
        const verified = [];
        for (const id of ids) {
            if (typeof id !== 'string' || !id) throw httpError(400, t('server.badBooks'));
            const book = requireOwnedBook(req, id);
            const canonical = chatBooks?.canonicalBook(book) || book;
            verified.push(canonical?.id || id);
        }
        return [...new Set(verified)];
    }

    function beginNdjson(res, signal) {
        res.set({ 'X-Accel-Buffering': 'no', 'Cache-Control': 'no-store, no-transform' }).type('application/x-ndjson');
        res.flushHeaders();
        const emit = event => {
            if (!res.destroyed && !signal.aborted) res.write(JSON.stringify(event) + '\n');
        };
        const heartbeat = setInterval(() => emit({ waiting: true }), 15000);
        res.once('close', () => clearInterval(heartbeat));
        return {
            emit,
            finish() {
                clearInterval(heartbeat);
                emit({ done: true });
                if (!res.destroyed) res.end();
            },
            cleanup() {
                clearInterval(heartbeat);
            }
        };
    }

    async function stop() {
        for (const job of active.values()) job.controller.abort();
        await Promise.allSettled([
            piDriver?.disposeAllSessions?.(),
            library?.shutdown?.()
        ]);
    }

    /** Whether anything but `except` runs on this account of the reader, beside the chat too. */
    const isBusy = (uid, providerId, except = null) => [...active.values()].some(job => job.uid === uid && job.providerId === providerId && job !== except);

    /** Ends the account's running jobs (of one kind and provider, if given; `except` goes on). */
    async function abortJobs(uid, { providerId = null, kind = null, except = null } = {}) {
        const jobs = [...active.values()].filter(job => job.uid === uid && job !== except
            && (!providerId || job.providerId === providerId) && (!kind || job.kind === kind));
        await Promise.all(jobs.map(job => {
            job.controller.abort();
            return job.promise;
        }));
    }

    async function forget(uid) {
        await abortJobs(uid);
        const { piHome, userDir } = pathsFor(uid);
        await piDriver?.disposeUserSessions?.(piHome).catch(() => {});
        await removeDir(userDir);
        wiki?.forget?.(uid);
        await library?.forget?.(uid, { purgeVault: true });
        chatStore?.forget?.(uid);
        characters?.forget(uid);
    }

    function onBookDeleted(uid, bookId) {
        if (!uid) return;
        void sessions.forgetBook(pathsFor(uid).piHome, bookId).catch(error => console.warn('[pi-sessions]', error.message));
        void library?.syncUserVault?.(uid, 'book-deleted').catch(() => {});
    }

    return {
        pathsFor,
        providerState,
        listProviderStates,
        acquireLock,
        isBusy,
        switchLock,
        getActiveJob,
        abortJobs,
        withLibrarySlot,
        libraryConcurrency: providerId => librarySlots(providerId).limit,
        requireOwnedBook,
        verifyOwnedBooks,
        beginNdjson,
        stop,
        forget,
        onBookDeleted
    };
}

module.exports = { accessPolicy, createAiCoordinator };
