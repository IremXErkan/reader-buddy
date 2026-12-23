'use strict';
// One PDF worker thread (pdf-pool.js): PDF.js parsing, layout analysis and drawing for the books routed here.
const os = require('os');
const { parentPort, workerData } = require('worker_threads');
const createPdfText = require('./pdf-text');

// When every core is busy, a page being made waits for the requests that only read: on Linux a thread has its own
// priority (elsewhere it is the whole process's, so nothing is changed there). PDF_WORKER_NICE=0 leaves it.
const NICE = Number(process.env.PDF_WORKER_NICE ?? 10);
if (process.platform === 'linux' && NICE > 0) {
    try { os.setPriority(0, Math.min(19, NICE)); } catch (_) { /* A courtesy, never a requirement. */ }
}

const pdfText = createPdfText(workerData.uploadsDir);
const OPERATIONS = new Set(['getPdfPage', 'describePdf', 'renderPageImage', 'pageTextItems', 'deleteBookCache', 'shutdown']);

parentPort.on('message', async ({ id, op, args }) => {
    try {
        if (!OPERATIONS.has(op)) throw new Error(`Unknown PDF operation ${op}`);
        const result = await pdfText[op](args);
        parentPort.postMessage({ id, result });
    } catch (error) {
        parentPort.postMessage({ id, error: { message: error.message || String(error), statusCode: error.statusCode, name: error.name } });
    }
});
