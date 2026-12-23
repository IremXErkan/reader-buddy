'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');

const PYTHON = process.env.OCR_PYTHON || path.join(__dirname, '.venv-ocr', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const WORKER = path.join(__dirname, 'document-ocr-worker.py');
const MAX_QUEUED = 8;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = Number(process.env.OCR_REQUEST_TIMEOUT_MS || 30 * 60 * 1000);
if (!Number.isSafeInteger(REQUEST_TIMEOUT_MS) || REQUEST_TIMEOUT_MS < 1000) {
    throw new Error('OCR_REQUEST_TIMEOUT_MS must be a positive integer of at least 1000 milliseconds.');
}

let languagePatternPromise;
const getLanguagePattern = () => (languagePatternPromise ??= import('./text-layer/tesseract.mjs').then(mod => mod.LANGUAGE_PATTERN));

function createOcrClient() {
    let child;
    let pending;
    let serial = Promise.resolve();
    let queued = 0;
    let nextId = 1;
    let stopped = false;
    let stderr = '';

    function start() {
        if (child) return;
        if (!fs.existsSync(PYTHON)) {
            throw new Error('Document OCR is not installed. Run npm run ocr:setup (CUDA GPU or OCR_DEVICE=cpu).');
        }
        stderr = '';
        const processChild = spawn(PYTHON, ['-u', WORKER], {
            cwd: __dirname, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
        });
        child = processChild;
        const lines = readline.createInterface({ input: processChild.stdout });
        processChild.stderr.on('data', chunk => {
            const text = chunk.toString();
            stderr = (stderr + text).slice(-8192);
            process.stderr.write(text);
        });
        lines.on('line', line => {
            if (child !== processChild) return;
            try {
                const response = JSON.parse(line);
                if (!pending || response.id !== pending.id) throw new Error('Unexpected document OCR worker response.');
                const active = pending;
                pending = undefined;
                clearTimeout(active.timer);
                if (response.error) active.reject(new Error(response.error));
                else active.resolve(response.result);
            } catch (error) {
                if (pending) {
                    clearTimeout(pending.timer);
                    pending.reject(error);
                    pending = undefined;
                }
                processChild.kill();
            }
        });
        function failed(error) {
            lines.close();
            if (child !== processChild) return;
            child = undefined;
            if (pending) {
                clearTimeout(pending.timer);
                pending.reject(error);
                pending = undefined;
            }
        }
        processChild.on('error', failed);
        processChild.on('exit', (code, signal) => failed(new Error(`Document OCR worker exited (${signal || code}). ${stderr.trim()}`)));
        // Broken pipes are reported through the in-flight request, never as uncaught events.
        processChild.stdin.on('error', failed);
    }

    function transaction(work) {
        if (stopped) return Promise.reject(new Error('Document OCR has shut down.'));
        if (queued >= MAX_QUEUED) return Promise.reject(new Error('Document OCR queue is full.'));
        queued++;
        const job = serial.then(() => {
            if (stopped) throw new Error('Document OCR has shut down.');
            return work();
        });
        serial = job.catch(() => {}).finally(() => { queued--; });
        return job;
    }

    function request(op, payload = {}) {
        if (stopped) return Promise.reject(new Error('Document OCR has shut down.'));
        start();
        return new Promise((resolve, reject) => {
            const id = nextId++;
            const timer = setTimeout(() => {
                if (!pending || pending.id !== id) return;
                pending = undefined;
                const stale = child;
                child = undefined;
                reject(new Error('Document OCR timed out; its worker was stopped.'));
                stale?.kill();
            }, REQUEST_TIMEOUT_MS);
            pending = { id, resolve, reject, timer };
            child.stdin.write(JSON.stringify({ id, op, ...payload }) + '\n');
        });
    }

    function imagePayload({ imageBuffer, width, height }) {
        if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length || imageBuffer.length > MAX_IMAGE_BYTES) {
            throw new Error('Document OCR requires a PNG buffer no larger than 32 MiB.');
        }
        if ((width !== undefined && (!Number.isInteger(width) || width <= 0)) ||
            (height !== undefined && (!Number.isInteger(height) || height <= 0))) {
            throw new Error('Document OCR source dimensions must be positive integers.');
        }
        return { image: imageBuffer.toString('base64'), ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }) };
    }

    // Text-layer pipeline: whole crops (lines, single glyphs, formula regions) read in GPU-sized batches, and
    // layout regions of a page without loading GLM-OCR (the CPU-only tier needs only the layout model).
    function timed(op, payload) {
        return transaction(async () => {
            const started = Date.now();
            const result = await request(op, payload);
            return { result, ms: Date.now() - started };
        });
    }
    function cropsPayload(buffers) {
        if (!Array.isArray(buffers) || buffers.some(buffer => !Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_IMAGE_BYTES)) {
            throw new Error('Text-layer OCR requires PNG buffers no larger than 32 MiB each.');
        }
        return { images: buffers.map(buffer => buffer.toString('base64')) };
    }
    async function recognizeLines(buffers) {
        if (!buffers.length) return { texts: [], ms: 0 };
        const { result, ms } = await timed('lines', cropsPayload(buffers));
        return { texts: result, ms };
    }
    async function recognizeFormulas(buffers) {
        if (!buffers.length) return { results: [], ms: 0 };
        const { result, ms } = await timed('formulas', cropsPayload(buffers));
        return { results: result, ms };
    }
    async function recognizeCpuFormulas(buffers) {
        if (!buffers.length) return { results: [], ms: 0 };
        const { result, ms } = await timed('cpu_formulas', cropsPayload(buffers));
        return { results: result, ms };
    }
    async function detectLayout(imageBuffer) {
        const { result, ms } = await timed('detect', imagePayload({ imageBuffer }));
        return { detections: result, ms };
    }
    /** The Tesseract levels' second reader (CPU; line crops, or word crops in Arabic and Hebrew): texts in reading
     * order, or null when the language has no model here. */
    async function recognizeSecond(buffers, language) {
        if (!buffers.length) return { texts: [], ms: 0 };
        const languagePattern = await getLanguagePattern();
        if (typeof language !== 'string' || !languagePattern.test(language)) {
            throw new Error('A Tesseract language code is required for the second reader.');
        }
        const { result, ms } = await timed('second', { ...cropsPayload(buffers), language });
        return { texts: Array.isArray(result) ? result : null, ms };
    }

    /** Scanned pages: PP-OCR's text-line boxes of one page PNG (pixels) and, with `recognize`, its lines and words
     * and the language code read ('auto': detected by script; null for a Latin-script page); lines null where no
     * PP-OCR model reads it (`boxes` then); with `layout`, the layout model's regions of the same image; with `orient`,
     * `orientation` {turn, skew, vertical} for a page whose lines do not run level, left to right as it stands (`own`:
     * boxes [x0, y0, x1, y1] of the page's own text there, which tells nothing of it); `vertical`: the image is a vertical
     * CJK page turned 270 degrees (its rows are columns). */
    async function recognizePage(imageBuffer, language = 'auto', { layout = false, recognize = true, orient = true, vertical = false, own = [] } = {}) {
        const languagePattern = await getLanguagePattern();
        if (language !== 'auto' && (typeof language !== 'string' || !languagePattern.test(language))) {
            throw new Error('A Tesseract language code or auto is required for page reading.');
        }
        const boxes = Array.isArray(own) ? own.filter(box => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite)).map(box => box.map(v => Math.round(v))) : [];
        const { result, ms } = await timed('page', { ...imagePayload({ imageBuffer }), language, layout: Boolean(layout), recognize: Boolean(recognize), orient: orient !== false,
            vertical: Boolean(vertical), own: boxes });
        return { ...result, ms };
    }

    async function shutdown() {
        if (stopped) return;
        stopped = true;
        if (pending) {
            clearTimeout(pending.timer);
            pending.reject(new Error('Document OCR has shut down.'));
            pending = undefined;
        }
        if (child) {
            const processChild = child;
            child = undefined;
            await new Promise(resolve => {
                if (processChild.exitCode !== null || processChild.signalCode !== null) return resolve();
                processChild.once('exit', resolve);
                processChild.kill();
            });
        }
        await serial;
    }

    return {
        api: { recognizeLines, recognizeFormulas, recognizeCpuFormulas, detectLayout, recognizeSecond, recognizePage, shutdown },
        prepare: () => transaction(() => request('prepare'))
    };
}

function createDocumentOcr() {
    return createOcrClient().api;
}

async function run(command, args) {
    await new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd: __dirname, windowsHide: true, stdio: 'inherit' });
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}.`)));
    });
}
function shouldUseCpuTorch() {
    if (process.argv.includes('--cpu')) return true;
    if (process.env.OCR_DEVICE === 'cpu') return true;
    if (process.arch === 'arm64') return true;
    try {
        const { execSync } = require('child_process');
        execSync('nvidia-smi', { stdio: 'ignore' });
        return false;
    } catch (_) {
        return true;
    }
}

async function setup() {
    await run('uv', ['venv', '--python', '3.12.14', '--allow-existing', path.join(__dirname, '.venv-ocr')]);
    if (shouldUseCpuTorch()) {
        console.log(`[ocr:setup] CPU PyTorch paketi kuruluyor (Platform: ${process.platform}, Mimari: ${process.arch})...`);
        const indexArgs = process.arch === 'x64' ? ['--index-url', 'https://download.pytorch.org/whl/cpu'] : [];
        await run('uv', ['pip', 'install', '--python', PYTHON, ...indexArgs, '-r', path.join(__dirname, 'document-ocr-cpu-requirements.txt')]);
    } else {
        console.log('[ocr:setup] CUDA 12.8 destekli PyTorch paketi kuruluyor...');
        await run('uv', ['pip', 'install', '--python', PYTHON, '--index-url', 'https://download.pytorch.org/whl/cu128', '-r', path.join(__dirname, 'document-ocr-cuda-requirements.txt')]);
    }
    await run('uv', ['pip', 'install', '--python', PYTHON, '-r', path.join(__dirname, 'document-ocr-requirements.txt')]);
    const { api, prepare } = createOcrClient();
    try {
        console.log(JSON.stringify(await prepare(), null, 2));
    } finally {
        await api.shutdown();
    }
}

module.exports = createDocumentOcr;
module.exports.installed = () => fs.existsSync(PYTHON);
module.exports.textLayerRecognizer = function textLayerRecognizer(ocr, { glm = true } = {}) {
    if (!ocr) return null;
    return {
        lines: glm ? ocr.recognizeLines : null,
        formulas: glm ? ocr.recognizeFormulas : null,
        displayFormulas: ocr.recognizeCpuFormulas,
        layout: ocr.detectLayout,
        second: ({ images, language }) => ocr.recognizeSecond(images, language),
        page: ({ image, language, ...options }) => ocr.recognizePage(image, language, options)
    };
};
module.exports.PYTHON = PYTHON;
if (require.main === module) {
    if (!process.argv.includes('--setup')) {
        console.error('Usage: node document-ocr.js --setup [--cpu]');
        process.exitCode = 1;
    } else {
        setup().catch(error => { console.error(error.message); process.exitCode = 1; });
    }
}
