'use strict';
// Text-layer jobs: persistent queue for OCR page ranges (local, vps, compute).
// Stores rows in SQLite (`text_layer_jobs` inside reader.db) when given a db connection,
// eliminating full-file writeAtomicSync stalls on every progress tick. Automatically imports
// any existing legacy `text-layer-jobs.json` once, and still supports a JSON file path
// directly when called by standalone unit tests.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { httpError } = require('../utils/http-error');
const { writeAtomicSync } = require('../utils/atomic-file');
const { transaction } = require('../config/database');
const { TIERS } = require('../../../reader-core/text-layer-meta.mjs');
const { LANGUAGE_PATTERN } = require('../../text-layer/tesseract.mjs');
const { t } = require('../utils/locale');

const MODES = ['local', 'vps', 'compute'];
const STATE_VERSION = 2;
const FINISHED_PER_BOOK = 10;
const sortedPages = pages => [...new Set(pages)].sort((a, b) => a - b);

function serializeJob(job) {
    const { savedAt, ...persisted } = job;
    return JSON.stringify(persisted);
}

function createTextLayerJobs(source, { leaseSeconds = 300, now = Date.now, maxPendingPages = Infinity, onCompleted = () => {}, legacyJsonPath = null } = {}) {
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 30) {
        throw new Error('Text-layer lease must be an integer of at least 30 seconds.');
    }

    const db = source && typeof source === 'object' && typeof source.prepare === 'function' ? source : null;
    const filename = typeof source === 'string' ? source : null;
    if (!db && !filename) throw new Error('createTextLayerJobs requires a SQLite db or file path.');

    let jobs = [];
    const completing = new Set();

    let stmtUpsert, stmtDelete, stmtSelectAll;
    if (db) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS text_layer_jobs (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                id TEXT NOT NULL UNIQUE,
                book_id TEXT NOT NULL,
                mode TEXT NOT NULL,
                status TEXT NOT NULL,
                data TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS text_layer_jobs_book ON text_layer_jobs(book_id, seq);
            CREATE INDEX IF NOT EXISTS text_layer_jobs_mode_status ON text_layer_jobs(mode, status, seq);
        `);
        stmtUpsert = db.prepare(`INSERT INTO text_layer_jobs (id, book_id, mode, status, data)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET book_id = excluded.book_id, mode = excluded.mode, status = excluded.status, data = excluded.data`);
        stmtDelete = db.prepare('DELETE FROM text_layer_jobs WHERE id = ?');
        stmtSelectAll = db.prepare('SELECT data FROM text_layer_jobs ORDER BY seq ASC');
        jobs = stmtSelectAll.all().map(row => JSON.parse(row.data));

        // One-time import of legacy text-layer-jobs.json if SQLite table is empty.
        if (!jobs.length && legacyJsonPath && fs.existsSync(legacyJsonPath)) {
            try {
                const stored = JSON.parse(fs.readFileSync(legacyJsonPath, 'utf8'));
                if (Array.isArray(stored.jobs) && stored.version === STATE_VERSION) {
                    jobs = stored.jobs;
                    transaction(db, () => {
                        for (const job of jobs) stmtUpsert.run(job.id, job.bookId, job.mode, job.status, serializeJob(job));
                    });
                }
                fs.renameSync(legacyJsonPath, legacyJsonPath + '.migrated');
            } catch (error) {
                console.warn('Legacy text-layer-jobs.json import skipped:', error.message);
            }
        }
    } else {
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        if (fs.existsSync(filename)) {
            const stored = JSON.parse(fs.readFileSync(filename, 'utf8'));
            if (!Array.isArray(stored.jobs)) throw new Error('Invalid text-layer job file; restore its backup before starting.');
            if (stored.version === STATE_VERSION) jobs = stored.jobs;
        }
    }

    function persistRow(job) {
        if (db) {
            stmtUpsert.run(job.id, job.bookId, job.mode, job.status, serializeJob(job));
        } else {
            writeAtomicSync(filename, JSON.stringify({ version: STATE_VERSION, jobs: jobs.map(j => JSON.parse(serializeJob(j))) }, null, 2));
        }
    }

    function persistRemoved(removedJobs) {
        if (!removedJobs.length) return;
        if (db) {
            transaction(db, () => { for (const job of removedJobs) stmtDelete.run(job.id); });
        } else {
            writeAtomicSync(filename, JSON.stringify({ version: STATE_VERSION, jobs: jobs.map(j => JSON.parse(serializeJob(j))) }, null, 2));
        }
    }

    function persistMany(updatedJobs) {
        if (!updatedJobs.length) return;
        if (db) {
            transaction(db, () => { for (const job of updatedJobs) stmtUpsert.run(job.id, job.bookId, job.mode, job.status, serializeJob(job)); });
        } else {
            writeAtomicSync(filename, JSON.stringify({ version: STATE_VERSION, jobs: jobs.map(j => JSON.parse(serializeJob(j))) }, null, 2));
        }
    }

    function reset(job) {
        job.status = 'pending';
        delete job.leaseToken;
        delete job.expiresAt;
        delete job.error;
        job.progress = null;
    }

    // A restart ends every lease of this process; a worker's lease ends when it expires.
    const resetOnBoot = [];
    for (const job of jobs) {
        if (job.status === 'processing' && job.mode !== 'compute') {
            reset(job);
            resetOnBoot.push(job);
        }
    }
    if (resetOnBoot.length) persistMany(resetOnBoot);
    else if (filename && !fs.existsSync(filename)) {
        writeAtomicSync(filename, JSON.stringify({ version: STATE_VERSION, jobs: [] }, null, 2));
    }

    function recoverExpired() {
        const changed = [];
        for (const job of jobs) {
            if (job.mode === 'compute' && job.status === 'processing' && job.expiresAt <= now()) {
                reset(job);
                changed.push(job);
            }
        }
        if (changed.length) persistMany(changed);
    }

    function publicJob(job) {
        if (!job) return null;
        return {
            id: job.id,
            bookId: job.bookId,
            tier: job.tier,
            language: job.language ?? null,
            mode: job.mode,
            pages: job.pages,
            status: job.status,
            createdAt: job.createdAt,
            progress: job.progress || null,
            ...(job.error ? { error: job.error } : {}),
            ...(job.finishedAt ? { finishedAt: job.finishedAt } : {})
        };
    }

    const unfinished = job => job.status === 'pending' || job.status === 'processing';

    function request({ bookId, owner = '', tier, language = null, mode, sourceVersion, pages }) {
        if (!TIERS.includes(tier)) throw httpError(400, t('server.badTier'));
        if (!MODES.includes(mode)) throw httpError(400, 'Invalid text-layer processing place.');
        if (language !== null && language !== 'auto' && (typeof language !== 'string' || !LANGUAGE_PATTERN.test(language))) {
            throw httpError(400, t('server.badLanguage'));
        }
        if (!Array.isArray(pages) || !pages.length || pages.some(page => !Number.isSafeInteger(page) || page < 1)) {
            throw httpError(400, t('server.badPages'));
        }
        recoverExpired();
        const stale = jobs.filter(job => job.bookId === bookId && job.sourceVersion !== sourceVersion && job.status === 'pending');
        if (stale.length) {
            jobs = jobs.filter(job => !stale.includes(job));
            persistRemoved(stale);
        }
        const uniquePages = sortedPages(pages);
        const waiting = jobs.find(job => job.bookId === bookId && job.status === 'pending' && job.tier === tier &&
            (job.language ?? null) === language && job.mode === mode && job.sourceVersion === sourceVersion);
        const queued = jobs.filter(job => (job.owner || '') === owner && unfinished(job)).reduce((sum, job) => sum + job.pages.length, 0);
        const addedPages = waiting
            ? uniquePages.filter(p => !waiting.pages.includes(p)).length
            : uniquePages.length;
        if (queued + addedPages > maxPendingPages) {
            throw httpError(429, t('server.queueFull', { max: maxPendingPages, queued }));
        }
        if (waiting) {
            waiting.pages = sortedPages([...waiting.pages, ...uniquePages]);
            persistRow(waiting);
            return publicJob(waiting);
        }
        const job = {
            id: crypto.randomUUID(),
            bookId,
            owner,
            tier,
            language,
            mode,
            sourceVersion,
            pages: uniquePages,
            status: 'pending',
            progress: null,
            createdAt: now()
        };
        jobs.push(job);
        persistRow(job);
        return publicJob(job);
    }

    function status(bookId) {
        recoverExpired();
        return jobs.filter(job => job.bookId === bookId).map(publicJob);
    }

    const served = new Map();
    function claim(mode) {
        recoverExpired();
        let job = null;
        for (const candidate of jobs) {
            if (candidate.mode !== mode || candidate.status !== 'pending') continue;
            if (!job || (served.get(candidate.owner || '') || 0) < (served.get(job.owner || '') || 0)) job = candidate;
        }
        if (!job) return null;
        served.set(job.owner || '', now() + served.size * 1e-6);
        job.status = 'processing';
        job.leaseToken = crypto.randomBytes(32).toString('hex');
        job.expiresAt = now() + leaseSeconds * 1000;
        job.progress = null;
        try { persistRow(job); } catch (error) { reset(job); throw error; }
        return { ...job, leaseSeconds };
    }

    function getLease(id, token, mode, allowCompleted = false) {
        recoverExpired();
        const job = jobs.find(candidate => candidate.id === id);
        if (!job) throw httpError(410, 'Text-layer job was canceled.');
        if (job.mode !== mode || typeof token !== 'string' || job.leaseToken !== token ||
            !(job.status === 'processing' || allowCompleted && job.status === 'completed')) {
            throw httpError(409, 'Text-layer lease is no longer owned by this worker.');
        }
        return { ...job };
    }

    function isActive(id, token, mode) {
        try { getLease(id, token, mode); return true; } catch { return false; }
    }

    function progress(id, token, mode, value) {
        getLease(id, token, mode);
        const job = jobs.find(candidate => candidate.id === id);
        job.progress = value && typeof value === 'object'
            ? { stage: String(value.stage || ''), done: Number(value.done) || 0, total: Number(value.total) || 0 }
            : job.progress;
        if (mode === 'compute') job.expiresAt = now() + leaseSeconds * 1000;
        if (!job.savedAt || now() - job.savedAt > 2000 || mode === 'compute') {
            job.savedAt = now();
            persistRow(job);
        }
        return { leaseSeconds };
    }

    function prune(bookId) {
        const finished = jobs.filter(job => job.bookId === bookId && !unfinished(job));
        const old = finished.slice(0, Math.max(0, finished.length - FINISHED_PER_BOOK));
        if (!old.length) return;
        const oldSet = new Set(old);
        jobs = jobs.filter(job => !oldSet.has(job));
        persistRemoved(old);
    }

    async function complete(id, token, mode, commit) {
        const leased = getLease(id, token, mode, true);
        if (leased.status === 'completed') return publicJob(jobs.find(job => job.id === id));
        if (completing.has(id)) throw httpError(409, 'Text-layer result is already being saved.');
        completing.add(id);
        try {
            await commit(leased, () => isActive(id, token, mode));
            getLease(id, token, mode);
            const job = jobs.find(candidate => candidate.id === id);
            Object.assign(job, { status: 'completed', finishedAt: now(), progress: null });
            delete job.error;
            persistRow(job);
            prune(job.bookId);
            try { onCompleted(publicJob(job), job.owner || ''); } catch (error) { console.warn('Text-layer usage could not be recorded:', error.message); }
            return publicJob(job);
        } catch (error) {
            if (isActive(id, token, mode)) fail(id, token, mode, error.message || 'Text-layer result could not be saved.');
            throw error;
        } finally {
            completing.delete(id);
        }
    }

    function fail(id, token, mode, error, requeue = false) {
        getLease(id, token, mode);
        const job = jobs.find(candidate => candidate.id === id);
        if (requeue) reset(job);
        else {
            Object.assign(job, { status: 'failed', error: String(error || t('server.textFailed')).slice(0, 2000), finishedAt: now(), progress: null });
            delete job.leaseToken;
            delete job.expiresAt;
        }
        persistRow(job);
        if (!requeue) prune(job.bookId);
        return publicJob(job);
    }

    function cancel(bookId, jobId = null) {
        const canceled = jobs.filter(job => job.bookId === bookId && (jobId === null || job.id === jobId));
        if (jobId !== null && !canceled.length) throw httpError(404, t('server.noTextJob'));
        if (canceled.length) {
            const set = new Set(canceled);
            jobs = jobs.filter(job => !set.has(job));
            persistRemoved(canceled);
        }
        return canceled.map(publicJob);
    }

    function deleteBook(bookId) {
        cancel(bookId);
    }

    function retryFailed(mode, bookId) {
        const retried = [];
        for (const job of jobs) {
            if (job.mode === mode && job.status === 'failed' && (bookId === undefined || job.bookId === bookId)) {
                reset(job);
                delete job.finishedAt;
                retried.push(job);
            }
        }
        if (retried.length) persistMany(retried);
        return retried.length;
    }

    function overview(mode) {
        recoverExpired();
        const byBook = new Map();
        for (const job of jobs) {
            if (job.mode !== mode) continue;
            const entry = byBook.get(job.bookId) || { bookId: job.bookId, counts: { pending: 0, processing: 0, completed: 0, failed: 0 }, failed: [], jobs: [] };
            entry.counts[job.status] += job.pages.length;
            if (job.status === 'failed') entry.failed.push({ pages: job.pages, error: job.error || '' });
            entry.jobs.push(publicJob(job));
            byBook.set(job.bookId, entry);
        }
        return [...byBook.values()];
    }

    function listBooks() {
        return [...new Set(jobs.map(job => job.bookId))];
    }

    return { request, status, claim, getLease, isActive, progress, complete, fail, cancel, deleteBook, retryFailed, overview, books: listBooks, recoverExpired };
}

module.exports = createTextLayerJobs;
