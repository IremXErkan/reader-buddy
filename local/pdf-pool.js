'use strict';
// The server's PDF work: the same interface as pdf-text.js, with the CPU work (PDF.js parsing, page layout, drawing,
// page text for search) in worker threads, so a page made for one reader does not stall everyone else's requests.
// A book's requests go to one worker, which keeps its parsed document; a page already cached is read here. Each
// worker takes at most PDF_QUEUE foreground requests (or 2x for background search/render) before answering 503.
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const createPdfText = require('./pdf-text');
const { t } = require('./src/utils/locale');

function createPdfPool(uploadsDir, {
    size = Number(process.env.PDF_WORKERS) || Math.max(1, Math.min(4, os.availableParallelism() - 1)),
    maxQueue = Number(process.env.PDF_QUEUE) || 32
} = {}) {
    const local = createPdfText(uploadsDir);
    const maxBackgroundQueue = Math.max(maxQueue * 2, 64);
    let nextId = 0;
    let stopping = false;
    const workers = new Array(size).fill(null);

    function start(index) {
        const worker = new Worker(path.join(__dirname, 'pdf-worker.js'), { workerData: { uploadsDir } });
        worker.pending = new Map();
        worker.on('message', ({ id, result, error }) => {
            const request = worker.pending.get(id);
            if (!request) return;
            worker.pending.delete(id);
            if (error) request.reject(Object.assign(new Error(error.message), { statusCode: error.statusCode, name: error.name }));
            else request.resolve(result);
        });
        worker.on('error', error => console.error('PDF worker failed:', error));
        worker.on('exit', () => {
            for (const request of worker.pending.values()) {
                request.reject(Object.assign(new Error('The PDF worker stopped.'), { statusCode: 503, retryAfter: 2 }));
            }
            worker.pending.clear();
            if (workers[index] === worker) workers[index] = null;
        });
        workers[index] = worker;
        return worker;
    }

    function indexOf(bookId) {
        let hash = 0;
        for (let i = 0; i < bookId.length; i++) hash = (hash * 31 + bookId.charCodeAt(i)) >>> 0;
        return hash % size;
    }
    const workerOf = bookId => workers[indexOf(bookId)] || start(indexOf(bookId));

    function run(bookId, op, args, { limit = maxQueue } = {}) {
        if (stopping) return Promise.reject(Object.assign(new Error('PDF processing is shutting down.'), { statusCode: 503 }));
        const worker = workerOf(String(bookId));
        if (limit && worker.pending.size >= limit) {
            return Promise.reject(Object.assign(new Error(t('server.busy')), { statusCode: 503, retryAfter: 2 }));
        }
        return send(worker, op, args);
    }

    function send(worker, op, args) {
        return new Promise((resolve, reject) => {
            const id = ++nextId;
            worker.pending.set(id, { resolve, reject });
            worker.postMessage({ id, op, args });
        });
    }

    // Requests for the same page that is being made share one job.
    const making = new Map();
    async function getPdfPage(args) {
        const cached = await local.cachedPdfPage(args);
        if (cached && (!args.expectedSourceVersion || cached.sourceVersion === args.expectedSourceVersion)) return cached;
        const key = `${args.bookId}:${args.page}:${args.expectedSourceVersion || ''}`;
        let job = making.get(key);
        if (!job) {
            job = run(args.bookId, 'getPdfPage', args);
            making.set(key, job);
            const clear = () => { if (making.get(key) === job) making.delete(key); };
            job.then(clear, clear);
        }
        return job;
    }

    return {
        getPdfPage,
        pageTextItems: args => run(args.bookId, 'pageTextItems', args, { limit: maxBackgroundQueue }),
        describePdf: args => run(args.bookId, 'describePdf', args),
        async renderPageImage(args) {
            const result = await run(args.bookId, 'renderPageImage', args, { limit: maxBackgroundQueue });
            return { ...result, image: Buffer.from(result.image.buffer, result.image.byteOffset, result.image.byteLength) };
        },
        /** Every page in order: onPage(page, pageCount, read), read() gives the page's text items. Stops on abort. */
        async eachPageText({ bookId, pdfPath, signal, onPage }) {
            const { pages } = await run(bookId, 'pageTextItems', { bookId, pdfPath, page: 0 }, { limit: maxBackgroundQueue });
            for (let page = 1; page <= pages && !signal?.aborted; page++) {
                await onPage(page, pages, async () => (await run(bookId, 'pageTextItems', { bookId, pdfPath, page }, { limit: maxBackgroundQueue })).items);
            }
        },
        getSource: args => local.getSource(args),
        async deleteBookCache(bookId) {
            making.forEach((job, key) => { if (key.startsWith(`${bookId}:`)) making.delete(key); });
            if (!workers[indexOf(String(bookId))]) return local.deleteBookCache(bookId);
            await run(bookId, 'deleteBookCache', bookId, { limit: 0 });
        },
        cacheDirectory: local.cacheDirectory,
        pipelineVersion: local.pipelineVersion,
        nativeLayoutVersion: local.nativeLayoutVersion,
        async shutdown() {
            stopping = true;
            await Promise.allSettled(workers.filter(Boolean).map(worker => send(worker, 'shutdown').catch(() => {}).then(() => worker.terminate())));
            await local.shutdown();
        }
    };
}

module.exports = createPdfPool;
