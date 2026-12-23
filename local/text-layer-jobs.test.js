'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const createTextLayerJobs = require('./src/models/text-layer-job.model');
const createTextLayerEditions = require('./text-layer-editions');
const { openDatabase, createBookStore } = require('./library-store');

function store(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-text-jobs-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return path.join(directory, 'text-layer-jobs.json');
}

test('page requests of one level and place share a waiting job; others queue separately', t => {
    const jobs = createTextLayerJobs(store(t));
    const first = jobs.request({ bookId: 'book_a', tier: 'mid', mode: 'vps', sourceVersion: 'v1', pages: [3, 1] });
    assert.deepEqual(first.pages, [1, 3]);
    const joined = jobs.request({ bookId: 'book_a', tier: 'mid', mode: 'vps', sourceVersion: 'v1', pages: [2, 3] });
    assert.equal(joined.id, first.id);
    assert.deepEqual(joined.pages, [1, 2, 3]);
    const high = jobs.request({ bookId: 'book_a', tier: 'high', mode: 'compute', sourceVersion: 'v1', pages: [5] });
    assert.notEqual(high.id, first.id);
    assert.deepEqual(jobs.status('book_a').map(job => [job.tier, job.pages]), [['mid', [1, 2, 3]], ['high', [5]]]);
    assert.throws(() => jobs.request({ bookId: 'book_a', tier: 'mid', mode: 'vps', sourceVersion: 'v1', pages: [0] }), /sayfa/u);
    // A running job takes no more pages: a new request waits in a job of its own.
    const claimed = jobs.claim('vps');
    assert.equal(claimed.id, first.id);
    const later = jobs.request({ bookId: 'book_a', tier: 'mid', mode: 'vps', sourceVersion: 'v1', pages: [4] });
    assert.notEqual(later.id, first.id);
    // A changed source drops the waiting jobs of the old file, never the running one.
    jobs.request({ bookId: 'book_a', tier: 'low', mode: 'vps', sourceVersion: 'v2', pages: [1] });
    assert.deepEqual(jobs.status('book_a').map(job => [job.tier, job.status]), [['mid', 'processing'], ['low', 'pending']]);
});

test('a Tesseract language is part of a job: another language waits apart, invalid codes are refused', t => {
    const jobs = createTextLayerJobs(store(t));
    const auto = jobs.request({ bookId: 'book_a', tier: 'low', language: 'auto', mode: 'vps', sourceVersion: 'v1', pages: [1] });
    const turkish = jobs.request({ bookId: 'book_a', tier: 'low', language: 'tur', mode: 'vps', sourceVersion: 'v1', pages: [2] });
    assert.notEqual(turkish.id, auto.id);
    assert.equal(jobs.request({ bookId: 'book_a', tier: 'low', language: 'tur', mode: 'vps', sourceVersion: 'v1', pages: [3] }).id, turkish.id);
    assert.equal(jobs.request({ bookId: 'book_a', tier: 'low', language: 'tur+eng', mode: 'vps', sourceVersion: 'v1', pages: [4] }).language, 'tur+eng');
    assert.deepEqual(jobs.status('book_a').map(job => [job.language, job.pages]), [['auto', [1]], ['tur', [2, 3]], ['tur+eng', [4]]]);
    assert.equal(jobs.claim('vps').language, 'auto');
    for (const language of ['TUR', 'tr', 'tur eng', '../tur', 'tur+eng+deu+fra+spa', 7]) {
        assert.throws(() => jobs.request({ bookId: 'book_a', tier: 'low', language, mode: 'vps', sourceVersion: 'v1', pages: [5] }), /dil/u);
    }
});

test('leases: progress renews a worker lease, expiry requeues, cancel revokes, failures retry, restart resets local work', async t => {
    let clock = 1000;
    const filename = store(t);
    const jobs = createTextLayerJobs(filename, { leaseSeconds: 30, now: () => clock });
    const job = jobs.request({ bookId: 'book_b', tier: 'high', mode: 'compute', sourceVersion: 'v1', pages: [1, 2] });
    const lease = jobs.claim('compute');
    clock += 25000;
    jobs.progress(job.id, lease.leaseToken, 'compute', { stage: 'read', done: 1, total: 4 });
    clock += 25000;
    assert.equal(jobs.isActive(job.id, lease.leaseToken, 'compute'), true, 'Progress renewed the lease');
    clock += 31000;
    assert.equal(jobs.status('book_b')[0].status, 'pending', 'An expired lease puts the pages back');
    const second = jobs.claim('compute');
    assert.throws(() => jobs.getLease(job.id, lease.leaseToken, 'compute'), error => error.statusCode === 409);
    await assert.rejects(jobs.complete(job.id, second.leaseToken, 'compute', async () => { throw Object.assign(new Error('bad plan'), { statusCode: 400 }); }));
    assert.equal(jobs.status('book_b')[0].status, 'failed');
    assert.equal(jobs.overview('compute')[0].counts.failed, 2);
    assert.equal(jobs.retryFailed('compute'), 1);
    const third = jobs.claim('compute');
    const done = await jobs.complete(job.id, third.leaseToken, 'compute', async () => {});
    assert.equal(done.status, 'completed');
    // Cancel: the job is gone and its lease no longer delivers.
    const other = jobs.request({ bookId: 'book_b', tier: 'high', mode: 'compute', sourceVersion: 'v1', pages: [3] });
    const otherLease = jobs.claim('compute');
    assert.deepEqual(jobs.cancel('book_b', other.id).map(item => item.id), [other.id]);
    assert.throws(() => jobs.getLease(other.id, otherLease.leaseToken, 'compute'), error => error.statusCode === 410);
    assert.throws(() => jobs.cancel('book_b', other.id), error => error.statusCode === 404);
    // A restart ends this process's own leases; the jobs stay.
    jobs.request({ bookId: 'book_c', tier: 'low', mode: 'local', sourceVersion: 'v1', pages: [1] });
    jobs.claim('local');
    const reopened = createTextLayerJobs(filename, { leaseSeconds: 30, now: () => clock });
    assert.equal(reopened.status('book_c')[0].status, 'pending');
    assert.deepEqual(reopened.books().sort(), ['book_b', 'book_c']);
    reopened.deleteBook('book_c');
    assert.deepEqual(reopened.status('book_c'), []);
});

test('text requests: a named language must be installed where Tesseract runs; pages are made again only in another named language', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-text-languages-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const jobs = createTextLayerJobs(path.join(directory, 'text-layer-jobs.json'));
    const book = { id: 'book_lang', title: 'Dil', fileName: 'book_lang.pdf' };
    const pdfText = { describePdf: async () => ({ totalPages: 3, sourceVersion: 'v1' }),
        cacheDirectory: id => path.join(directory, 'pdf', id) };
    const { LANGUAGE_PATTERN } = await import(pathToFileURL(path.join(__dirname, 'text-layer', 'tesseract.mjs')).href);
    const { PIPELINE_VERSION } = await import(pathToFileURL(path.join(__dirname, 'text-layer', 'pipeline.mjs')).href);
    const books = createBookStore(openDatabase(':memory:'));
    books.add(book);
    const editions = createTextLayerEditions({ books, uploadsDir: directory, pdfText, jobs, mode: 'vps',
        pdfPathFor: () => path.join(directory, book.fileName), workerSecret: 'x'.repeat(32),
        ocrInstalled: () => false, tesseract: { LANGUAGE_PATTERN, tesseractLanguages: async () => ['eng', 'tur'] } });
    await editions.stop();   // Requests only queue here; nothing runs.
    assert.deepEqual((await editions.capabilities()).languages, [{ code: 'eng', name: 'İngilizce' }, { code: 'tur', name: 'Türkçe' }]);

    // Page 1 was read with detection (it found Turkish), page 2 in English by request.
    fs.mkdirSync(pdfText.cacheDirectory(book.id), { recursive: true });
    fs.writeFileSync(path.join(pdfText.cacheDirectory(book.id), 'text-layer-plans.json'), JSON.stringify({ version: 1, sourceVersion: 'v1',
        pipelineVersion: PIPELINE_VERSION, pages: { 1: { tier: 'low', language: 'auto', languageUsed: 'tur', plan: null }, 2: { tier: 'low', language: 'eng', languageUsed: 'eng', plan: null } } }));
    const auto = await editions.request(book, { tier: 'low', pages: [1, 2] });
    assert.deepEqual([auto.job, auto.skippedPages], [null, 2], 'Without a named language any reading at this tier counts');
    const turkish = await editions.request(book, { tier: 'low', pages: [1, 2, 3], language: 'tur' });
    assert.deepEqual([turkish.job.pages, turkish.job.language, turkish.skippedPages], [[2, 3], 'tur', 1]);
    const mixed = await editions.request(book, { tier: 'low', pages: [3], language: 'tur+eng' });
    assert.notEqual(mixed.job.id, turkish.job.id);

    // Tesseract runs on this server for Ekonomik: only its languages; the home worker checks its own (Dengeli there).
    await assert.rejects(editions.request(book, { tier: 'low', pages: [1], language: 'deu' }), error => error.statusCode === 400 && /Almanca/u.test(error.message));
    await assert.rejects(editions.request(book, { tier: 'low', pages: [1], language: 'tur+deu' }), error => error.statusCode === 400 && /Almanca/u.test(error.message));
    await assert.rejects(editions.request(book, { tier: 'low', pages: [1], language: 'Türkçe' }), error => error.statusCode === 400 && /Geçersiz/u.test(error.message));
    const remote = await editions.request(book, { tier: 'mid', place: 'compute', pages: [1], language: 'deu' });
    assert.deepEqual([remote.job.mode, remote.job.language], ['compute', 'deu']);
    // Every level reads in the document's language (PP-OCR or Tesseract; GLM-OCR reads only formulas).
    const glm = await editions.request(book, { tier: 'high', place: 'compute', pages: [1], language: 'tur' });
    assert.equal(glm.job.language, 'tur');
    await assert.rejects(editions.request(book, { tier: 'mid', place: 'vps', pages: [1] }), error => error.statusCode === 503 && /PP-OCR/u.test(error.message));
    await assert.rejects(editions.request(book, { tier: 'high', place: 'vps', pages: [1] }), error => error.statusCode === 503 && /GLM-OCR/u.test(error.message));
});

test('VPS OCR stays on the server unless the user explicitly chooses an available remote worker', () => {
    const { textLayerCapabilities, processingPlace } = require('./text-layer-targets');
    const vps = textLayerCapabilities({ mode: 'vps', installed: true, languages: ['eng'], remote: true });
    const local = textLayerCapabilities({ mode: 'local', installed: true, languages: ['eng'], remote: false });
    for (const tier of ['low', 'mid', 'high']) {
        assert.equal(processingPlace(tier, undefined, vps), 'vps');
        assert.equal(processingPlace(tier, 'vps', vps), 'vps');
        assert.equal(processingPlace(tier, undefined, local), 'local');
    }
    assert.equal(processingPlace('high', 'compute', vps), 'compute');
    assert.throws(() => processingPlace('high', 'compute', local), { statusCode: 400 });
    assert.throws(() => processingPlace('low', 'compute', vps), { statusCode: 400 });
});

test('VPS CPU work has the same bounded threads for Tesseract and the native inference libraries', () => {
    const { vpsEnvironment } = require('./text-layer-process');
    for (const [cores, env, expected] of [[1, {}, '1'], [4, {}, '1'], [6, {}, '2'], [4, { OCR_CPU_THREADS: '200' }, '2']]) {
        const config = vpsEnvironment(cores, { ...env, OCR_DEVICE: 'cuda', TESSERACT_PROCESSES: '40', OMP_NUM_THREADS: '40' });
        assert.equal(config.OCR_DEVICE, 'cpu');
        for (const key of ['OCR_CPU_THREADS', 'TESSERACT_PROCESSES', 'OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS']) {
            assert.equal(config[key], expected, key);
        }
    }
});

test('accounts take turns in the queue, each may keep a limited number of pages waiting, and finished pages are recorded', async t => {
    const completed = [];
    let clock = 1000;
    const jobs = createTextLayerJobs(store(t), { maxPendingPages: 5, now: () => clock++, onCompleted: (job, owner) => completed.push([owner, job.tier, job.pages.length]) });
    jobs.request({ bookId: 'book_a1', owner: 'a', tier: 'low', mode: 'vps', sourceVersion: 'v1', pages: [1, 2] });
    jobs.request({ bookId: 'book_a2', owner: 'a', tier: 'low', mode: 'vps', sourceVersion: 'v1', pages: [1] });
    jobs.request({ bookId: 'book_b1', owner: 'b', tier: 'low', mode: 'vps', sourceVersion: 'v1', pages: [1] });
    assert.throws(() => jobs.request({ bookId: 'book_a3', owner: 'a', tier: 'low', mode: 'vps', sourceVersion: 'v1', pages: [1, 2, 3] }),
        error => error.statusCode === 429, 'An account may not queue more pages than its limit');
    const order = [];
    for (let job; (job = jobs.claim('vps'));) {
        order.push(job.bookId);
        await jobs.complete(job.id, job.leaseToken, 'vps', async () => {});
    }
    assert.deepEqual(order, ['book_a1', 'book_b1', 'book_a2'], 'b is served before a’s second job');
    assert.deepEqual(completed, [['a', 'low', 2], ['b', 'low', 1], ['a', 'low', 1]]);
});
