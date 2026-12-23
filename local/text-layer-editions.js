'use strict';
// Text-layer PDFs: a PDF's copy with an invisible, word-exact text layer over chosen pages (local/text-layer), kept as
// a hidden edition book (editionKind 'text-layer', id `<pdf>_text_<8 hex>`, file `<id>_text.pdf`) and read through the
// PDF's own-text path. Each finished job adds its pages' plans to the book's plan store
// (uploads/pdf/<pdf id>/text-layer-plans.json); the edition is then written again from the source and every stored
// page, so pages can be added or made again at another tier; pages a long job has finished are written in now and
// then, so they can be read while the rest are made. Jobs (text-layer-jobs.js) run in a background process
// ('local' / 'vps') or on the outbound home GPU worker ('compute'), which sends back the plan of its pages. Every tier
// reads in a chosen language or detects it ('auto') among the Tesseract languages installed where it runs: PP-OCR
// reads where it has a model for the language (mid, high), Tesseract otherwise (and in low); GLM-OCR (high) reads
// formulas.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const createDocumentOcr = require('./document-ocr');
const { textLayerCapabilities, processingPlace } = require('./text-layer-targets');
const { runTextLayerProcess } = require('./text-layer-process');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { httpError, isSafeBookId } = require('./src/utils/http-error');
const { writeAtomic } = require('./src/utils/atomic-file');
const { TIERS, tierTitle, languageName } = require('../reader-core/text-layer-meta.mjs');
const { t } = require('./src/utils/locale');

const STORE_VERSION = 1;
// A running job's finished pages are written in after a minute, then again no sooner than a minute and five times
// as long as the last rewrite took: each one writes the whole edition again. TEXT_LAYER_PARTIAL_WAIT_MS: that minute.
const PARTIAL_WAIT_MS = Number(process.env.TEXT_LAYER_PARTIAL_WAIT_MS ?? 60_000);

function requestedPages(value, total) {
    if (value == null || value === 'all') return Array.from({ length: total }, (_, index) => index + 1);
    const invalid = () => httpError(400, t('server.pagesBetween', { total }));
    const valid = page => Number.isSafeInteger(page) && page >= 1 && page <= total;
    if (Array.isArray(value)) {
        if (!value.length || value.length > total || !value.every(valid)) throw invalid();
        return [...new Set(value)];
    }
    if (typeof value !== 'string') throw invalid();
    const ranges = value.split(',');
    if (ranges.length > total) throw invalid();
    const bounds = ranges.map(range => {
        if (!/^\d+(?:-\d+)?$/.test(range)) throw invalid();
        const [from, to = from] = range.split('-').map(Number);
        if (!valid(from) || !valid(to) || from > to) throw invalid();
        return [from, to];
    }).sort((a, b) => a[0] - b[0]);
    const pages = [];
    let last = 0;
    for (const [from, to] of bounds) {
        for (let page = Math.max(from, last + 1); page <= to; page++) pages.push(page);
        last = Math.max(last, to);
    }
    return pages;
}

/** A plan page as the writer needs it; anything else in a worker's answer is rejected. */
function checkedPagePlan(page, allowed) {
    const finite = value => typeof value === 'number' && Number.isFinite(value);
    const transform = matrix => Array.isArray(matrix) && matrix.length === 6 && matrix.every(finite);
    if (!page || !allowed.has(page.page) || !transform(page.viewportTransform) || ![undefined, 0, 90, 180, 270].includes(page.rotation) ||
        !Array.isArray(page.lines) ||
        (page.pictures !== undefined && !(Array.isArray(page.pictures) && page.pictures.every(box => box && ['x0', 'y0', 'x1', 'y1'].every(key => finite(box[key])) && box.x1 > box.x0 && box.y1 > box.y0))) ||
        !page.lines.every(line => line && Array.isArray(line.items) && finite(line.baseline ?? 0) &&
            (line.layoutLabel === undefined || typeof line.layoutLabel === 'string') &&
            (line.viewportTransform === undefined || transform(line.viewportTransform)) && (line.regionTransform === undefined || transform(line.regionTransform)) &&
            line.items.every(item => item && typeof item.text === 'string' && finite(item.x0) && finite(item.x1) && finite(item.size) &&
                typeof item.face === 'string' && (item.baseline === undefined || finite(item.baseline))))) {
        throw httpError(400, t('server.badPlan'));
    }
    return page;
}

/** `tesseract`: the text-layer/tesseract.mjs module (default; tests pass one with chosen languages). */
function createTextLayerEditions({ books, uploadsDir, pdfText, jobs, mode, pdfPathFor, workerSecret = '', tesseract: givenTesseract = null,
    ocrInstalled = createDocumentOcr.installed }) {
    let pipeline = null;
    const loadPipeline = () => (pipeline ||= import('./text-layer/pipeline.mjs'));
    let tesseract = givenTesseract && Promise.resolve(givenTesseract);
    const loadTesseract = () => (tesseract ||= import('./text-layer/tesseract.mjs'));
    let draining = null, stopping = false, active = null;
    const writes = new Map();   // book id -> serialized store update and edition rewrite
    const partials = new Map(); // job id -> its finished pages not yet written, and when the next rewrite may start

    const editionOf = book => books.editions(book.id).find(item => item.editionKind === 'text-layer') || null;
    /** What a client may know of an edition (no server paths). */
    function publicEdition(edition) {
        if (!edition) return null;
        const { id, title, fileName, bookUrl, editionOf: of, editionKind, textLayer, progress, addedAt } = edition;
        return { id, title, fileName, bookUrl, editionOf: of, editionKind, textLayer, progress, addedAt };
    }
    async function capabilities() {
        const languages = await (await loadTesseract()).tesseractLanguages();
        return textLayerCapabilities({ mode, installed: ocrInstalled(), languages, remote: mode === 'vps' && workerSecret.length >= 32 });
    }

    // --- The plan store: one entry per page that has text, with the tier it was made at ---
    const storePath = book => path.join(pdfText.cacheDirectory(book.id), 'text-layer-plans.json');
    async function readStore(book, sourceVersion, pipelineVersion) {
        try {
            const store = JSON.parse(await fs.promises.readFile(storePath(book), 'utf8'));
            // Plans of another source file or pipeline do not fit this PDF.
            if (store.version === STORE_VERSION && store.sourceVersion === sourceVersion && store.pipelineVersion === pipelineVersion &&
                store.pages && typeof store.pages === 'object') return store;
        } catch (_) {}
        return { version: STORE_VERSION, sourceVersion, pipelineVersion, pages: {} };
    }
    async function writeStore(book, store) {
        await writeAtomic(storePath(book), JSON.stringify(store), { mkdir: true });
    }

    async function sourceOf(book) {
        return pdfText.describePdf({ bookId: book.id, pdfPath: pdfPathFor(book) });
    }
    /** Queue pages that still need text at the requested tier and language. */
    async function request(book, { tier, place, pages = null, language = 'auto', regenerate = false }) {
        if (book.editionOf) throw httpError(400, t('server.textSourceOnly'));
        pdfPathFor(book);
        if (!TIERS.includes(tier)) throw httpError(400, t('server.badTier'));
        const can = await capabilities();
        const jobMode = processingPlace(tier, place, can);
        const { LANGUAGE_PATTERN } = await loadTesseract();
        if ((language ?? 'auto') === 'auto') language = 'auto';
        else if (typeof language !== 'string' || !LANGUAGE_PATTERN.test(language)) throw httpError(400, t('server.badLanguage'));
        else if (jobMode !== 'compute') {
            // Tesseract runs here: every named language must be installed (the home worker checks its own).
            const missing = language.split('+').filter(code => !can.languages.some(entry => entry.code === code));
            if (missing.length) throw httpError(400, t('server.noLanguageModel', { language: languageName(missing.join('+')) }));
        }
        const { totalPages, sourceVersion } = await sourceOf(book);
        const wanted = requestedPages(pages, totalPages);
        const { PIPELINE_VERSION } = await loadPipeline();
        const store = await readStore(book, sourceVersion, PIPELINE_VERSION);
        // A page is done when it has text at this tier; a named language must be the one it was read in.
        const done = entry => entry?.tier === tier && (language === null || language === 'auto' || entry.language === language || entry.languageUsed === language);
        const missing = regenerate ? wanted : wanted.filter(page => !done(store.pages[page]));
        const job = missing.length ? jobs.request({ bookId: book.id, owner: book.userId || '', tier, language, mode: jobMode, sourceVersion, pages: missing }) : null;
        if (job) wake();
        return { job, jobs: jobs.status(book.id), edition: publicEdition(editionOf(book)), skippedPages: wanted.length - missing.length };
    }
    async function status(book) {
        return { jobs: jobs.status(book.id), edition: publicEdition(editionOf(book)), capabilities: await capabilities() };
    }
    /** Cancel one job (or every job) of a book; a job running here stops. */
    function cancel(book, jobId = null) {
        const canceled = jobs.cancel(book.id, jobId);
        if (active && canceled.some(job => job.id === active.job.id)) active.controller.abort(httpError(410, t('server.textCancelled')));
        return { canceled, jobs: jobs.status(book.id) };
    }

    /** Add a job's page plans to the store and write the edition PDF again from the source and every stored page.
     * `pages`: the pages the result stands for (default: the whole job; a page without a plan has no text). */
    function saveResult(book, job, result, pages = job.pages) {
        const previous = writes.get(book.id) || Promise.resolve();
        const work = previous.catch(() => {}).then(() => writeResult(book, job, result, pages));
        writes.set(book.id, work);
        const clear = () => { if (writes.get(book.id) === work) writes.delete(book.id); };
        work.then(clear, clear);
        return work;
    }
    async function writeResult(book, job, { plan, report }, pages) {
        if (!books.has(book)) throw httpError(410, t('server.bookDeleted'));
        jobs.getLease(job.id, job.leaseToken, job.mode);
        const pdfPath = pdfPathFor(book);
        const { sourceVersion, totalPages } = await sourceOf(book);
        if (sourceVersion !== job.sourceVersion) throw httpError(409, t('server.pdfChanged'));
        const { PIPELINE_VERSION } = await loadPipeline();
        if (report?.pipelineVersion !== PIPELINE_VERSION) throw httpError(409, t('server.pipelineVersion', { version: PIPELINE_VERSION }));
        const allowed = new Set(job.pages);
        const planned = (plan?.pages || []).map(page => checkedPagePlan(page, allowed));
        const quality = new Map((report.pageQuality || []).map(entry => [entry.page, entry]));
        const { LANGUAGE_PATTERN } = await loadTesseract();
        const languageUsed = typeof report.language?.used === 'string' && LANGUAGE_PATTERN.test(report.language.used) ? report.language.used : null;
        const store = await readStore(book, sourceVersion, PIPELINE_VERSION);
        for (const page of pages) {
            const pagePlan = planned.find(entry => entry.page === page);
            const entry = quality.get(page) || {};
            const entryLang = typeof entry.language === 'string' && LANGUAGE_PATTERN.test(entry.language) ? entry.language : languageUsed;
            // A page without drawn text has an empty plan: it is done, it only stays an image.
            store.pages[page] = { tier: job.tier, language: job.language ?? null, languageUsed: entryLang, createdAt: Date.now(), plan: pagePlan || null,
                quality: { words: Number(entry.words) || 0, unverifiedWords: Number(entry.unverifiedWords) || 0, textFormulas: Number(entry.textFormulas) || 0 } };
        }
        const entries = Object.entries(store.pages).map(([page, entry]) => ({ page: Number(page), ...entry }));
        let edition = editionOf(book);
        const id = edition?.id || `${book.id}_text_${crypto.randomBytes(4).toString('hex')}`;
        if (!isSafeBookId(id) || !id.startsWith('book_') || id.length <= 5) throw httpError(400, t('server.noEditionFor'));
        const fileName = `${id}_text.pdf`;
        const destination = path.join(uploadsDir, fileName);
        const temporary = path.join(uploadsDir, `.${id}.${crypto.randomUUID()}.tmp`);
        try {
            await runTextLayerProcess({ operation: 'write', pdfPath, outputPath: temporary,
                pages: entries.map(entry => entry.plan).filter(Boolean), tiers: entries.map(entry => entry.tier) }, { mode });
            jobs.getLease(job.id, job.leaseToken, job.mode);
            if (!books.has(book)) throw httpError(410, t('server.bookDeleted'));
            await fs.promises.rename(temporary, destination);
            // Invalidate existing page cache AFTER the new PDF is atomically in place so a failed rename keeps the old cache valid.
            if (edition) await pdfText.deleteBookCache(edition.id).catch(() => {});
            await writeStore(book, store);
        } finally {
            await fs.promises.rm(temporary, { force: true });
        }
        if (!books.has(book) || (edition && !books.has(edition))) {
            await fs.promises.rm(destination, { force: true });
            throw httpError(410, t('server.bookDeleted'));
        }
        if (!edition) {
            edition = { id, userId: book.userId, title: '', fileName, bookUrl: `/uploads/${fileName}`, coverUrl: null,
                progress: 0, chapterIndex: 0, pageIndex: 1, addedAt: Date.now(), editionOf: book.id, editionKind: 'text-layer', toc: [] };
            books.add(edition);
        }
        const pageQuality = entries.sort((a, b) => a.page - b.page).map(entry => ({ page: entry.page, tier: entry.tier,
            language: entry.languageUsed ?? null, ...entry.quality }));
        const tiers = {};
        for (const entry of pageQuality) tiers[entry.tier] = (tiers[entry.tier] || 0) + 1;
        const single = Object.keys(tiers).length === 1 ? Object.keys(tiers)[0] : null;
        Object.assign(edition, {
            title: `${book.title} (Metinli PDF)`, fileName, bookUrl: `/uploads/${fileName}`, toc: books.toc(book.id),
            textLayer: { sourceVersion, pipelineVersion: PIPELINE_VERSION, updatedAt: Date.now(), totalPages, pages: pageQuality.length, tiers,
                tier: single, tierTitle: tierTitle(single),
                languages: [...new Set(pageQuality.map(p => p.language).filter(Boolean))].map(code => ({ code, name: languageName(code) })),
                words: pageQuality.reduce((sum, p) => sum + p.words, 0), unverifiedWords: pageQuality.reduce((sum, p) => sum + p.unverifiedWords, 0),
                pageQuality }
        });
        books.save(edition);
        return edition;
    }
    /** Pages a running job (here or on the home worker) has finished: written into the edition now and then. A failed
     * rewrite waits for the next pages; the job's own result writes every page again. */
    function addPartial(book, job, { plan, report } = {}) {
        if (!Array.isArray(plan?.pages) || !Array.isArray(report?.pageQuality)) throw httpError(400, t('server.badPlan'));
        const allowed = new Set(job.pages);
        const validated = plan.pages.map(page => checkedPagePlan(page, allowed));
        let entry = partials.get(job.id);
        if (!entry) partials.set(job.id, entry = { pages: new Map(), quality: new Map(), report: null, ready: Date.now() + PARTIAL_WAIT_MS, writing: false });
        for (const page of validated) entry.pages.set(page.page, page);
        for (const quality of report.pageQuality) if (allowed.has(quality?.page)) entry.quality.set(quality.page, quality);
        entry.report = report;
        if (entry.writing || Date.now() < entry.ready || !jobs.isActive(job.id, job.leaseToken, job.mode)) return;
        const snapshotPages = [...entry.pages.entries()];
        const snapshotQuality = [...entry.quality.entries()];
        const batch = { plan: { pages: snapshotPages.map(([, p]) => p) }, report: { ...report, pageQuality: snapshotQuality.map(([, q]) => q) } };
        const pages = snapshotPages.map(([num]) => num);
        entry.writing = true;
        const started = Date.now();
        saveResult(book, job, batch, pages)
            .then(() => {
                // Only drop written entries once persisted, keeping any newer arrivals intact.
                for (const [num, p] of snapshotPages) if (entry.pages.get(num) === p) entry.pages.delete(num);
                for (const [num, q] of snapshotQuality) if (entry.quality.get(num) === q) entry.quality.delete(num);
            })
            .catch(error => console.warn('Text-layer pages could not be written yet:', error.message))
            .finally(() => { entry.writing = false; entry.ready = Date.now() + Math.max(PARTIAL_WAIT_MS, 5 * (Date.now() - started)); });
    }
    /** The job ended: its unwritten pages are left to its result. */
    function dropPartial(jobId) {
        partials.delete(jobId);
    }

    /** Forget the book's text: its jobs, plans and text-layer PDF (the caller removes the edition record). */
    async function clear(book) {
        cancel(book);
        await writes.get(book.id)?.catch(() => {});
        await fs.promises.rm(storePath(book), { force: true });
    }

    async function runHere(job) {
        const book = books.get(job.bookId);
        if (!book) throw httpError(410, t('server.bookDeleted'));
        const controller = new AbortController();
        active = { job, controller };
        let workDir;
        try {
            workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'reader-text-layer-'));
            const result = await runTextLayerProcess({ operation: 'plan', pdfPath: pdfPathFor(book), pages: job.pages,
                tier: job.tier, language: job.language || 'auto', workDir }, {
                mode, signal: controller.signal,
                onProgress: progress => jobs.progress(job.id, job.leaseToken, job.mode, progress),
                onPartial: partial => addPartial(book, job, partial)
            });
            jobs.progress(job.id, job.leaseToken, job.mode, { stage: 'write', done: 0, total: 1 });
            await jobs.complete(job.id, job.leaseToken, job.mode, async () => { await saveResult(book, job, result); });
        } finally {
            active = null;
            dropPartial(job.id);
            if (workDir) await fs.promises.rm(workDir, { recursive: true, force: true });
        }
    }
    async function drain() {
        await nextTurn();
        while (!stopping) {
            const job = jobs.claim(mode);
            if (!job) return;
            try {
                await runHere(job);
            } catch (error) {
                if (jobs.isActive(job.id, job.leaseToken, job.mode)) jobs.fail(job.id, job.leaseToken, job.mode, error.message, stopping);
                if (!error.statusCode || error.statusCode >= 500) console.warn('Text-layer job failed:', error.message);
            }
        }
    }
    function wake() {
        if (draining || stopping || !mode) return;
        draining = drain().catch(error => console.error('OCR queue could not run:', error.message))
            .finally(() => { draining = null; });
    }
    function forget(bookId) {
        if (active?.job.bookId === bookId) active.controller.abort(httpError(410, t('server.bookDeleted')));
        jobs.deleteBook(bookId);
    }
    async function stop() {
        stopping = true;
        active?.controller.abort(httpError(410, 'OCR sunucusu durduruldu.'));
        await draining;
        await Promise.allSettled(writes.values());
    }
    return { editionOf, capabilities, request, status, cancel, saveResult, addPartial, dropPartial, clear, wake, forget, stop };
}

module.exports = createTextLayerEditions;
