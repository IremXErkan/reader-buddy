// PDF.js reads a book by byte ranges. The browser lets one request at a time use a URL's cache entry, so its own range
// requests wait for each other, a round trip each; a PDF without fonts needs dozens before its first page. Here they go
// side by side, outside that cache, and the file's end (its page index) comes together with its beginning. A long page
// is read piece after piece: the more of them follow each other, the more is fetched ahead.

import { t } from '../frontend/src/i18n/index.js';

const CHUNK = 65536;
const AHEAD = 16;
const KEPT = 64;
const OPENING_TRIES = 3;

function wait(milliseconds, signal) {
    return new Promise(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, milliseconds);
        signal.addEventListener('abort', done, { once: true });
    });
}

/**
 * Opens `url` with PDF.js (`options`: its getDocument options) and resolves to the document; `signal` closes it.
 * `request(url, init)` is the platform's signed-in fetch. In an open book a range lost with the connection is asked for
 * again until it comes; one the server refuses (signed out, deleted) goes to `onError`.
 */
export async function openPdfByRanges(pdfjsLib, url, { request, signal, onError, options }) {
    async function read(range, readSignal) {
        const response = await request(url, { headers: { Range: 'bytes=' + range }, cache: 'no-store', signal: readSignal });
        if (!response.ok) throw Object.assign(new Error(t('bookErrors.pdfUnread', { status: response.status })), { status: response.status });
        const size = Number(response.headers.get('Content-Range')?.split('/')[1]);
        return { data: new Uint8Array(await response.arrayBuffer()), size };
    }

    const [head, tail] = await Promise.all([read('0-' + (CHUNK - 1), signal), read('-' + CHUNK, signal).catch(error => {
        // The server refuses an end longer than the file: the beginning is then all of it.
        if (error.status !== 416) throw error;
        return { data: new Uint8Array() };
    })]);
    const size = head.size || head.data.length;   // no Content-Range: the server sent the whole file
    const tailStart = size - tail.data.length;
    const reading = new AbortController();
    const refused = Promise.withResolvers();
    refused.promise.catch(() => {});
    let opened = false;

    const transport = new pdfjsLib.PDFDataRangeTransport(size, head.data);
    transport.abort = () => reading.abort();
    async function readAgain(from, to) {
        for (let tries = 1; ; tries++) {
            try { return (await read(from + '-' + (to - 1), reading.signal)).data; }
            catch (error) {
                reading.signal.throwIfAborted();
                if ((error.status >= 400 && error.status < 500) || (!opened && tries >= OPENING_TRIES)) throw error;
                await wait(Math.min(500 * 2 ** (tries - 1), 15000), reading.signal);
                reading.signal.throwIfAborted();
            }
        }
    }

    const last = Math.ceil(size / CHUNK);
    const chunks = new Map();   // chunk number -> its data, asked for and not handed over yet
    const runs = new Map();     // chunk number -> how many requests have followed each other up to it
    function fetchChunks(from, to) {
        for (let start = from; start < to; start++) {
            if (chunks.has(start)) continue;
            let end = start + 1;
            while (end < to && !chunks.has(end)) end++;
            const base = start * CHUNK;
            const data = base >= tailStart ? Promise.resolve(tail.data.subarray(base - tailStart))
                : readAgain(base, Math.min(end * CHUNK, size));
            for (let chunk = start; chunk < end; chunk++) {
                const part = data.then(bytes => bytes.subarray(chunk * CHUNK - base, (chunk + 1) * CHUNK - base));
                part.catch(() => chunks.delete(chunk));
                chunks.set(chunk, part);
            }
            start = end - 1;
        }
    }
    transport.requestDataRange = async (begin, end) => {
        const from = Math.floor(begin / CHUNK), to = Math.ceil(end / CHUNK);
        const run = runs.get(from) || 0;
        runs.delete(from);
        runs.set(to, run + 1);
        const ahead = run ? Math.min(2 ** run, AHEAD) : 0;
        // More is fetched ahead when half of it has been used, in one request.
        const more = ahead && !chunks.has(Math.min(to + ahead / 2, last) - 1);
        fetchChunks(from, more ? Math.min(to + ahead, last) : to);
        try {
            const wanted = Array.from({ length: to - from }, (_, i) => chunks.get(from + i));
            while (chunks.size > KEPT) chunks.delete(chunks.keys().next().value);
            const parts = await Promise.all(wanted);
            for (let chunk = from; chunk < to; chunk++) chunks.delete(chunk);
            if (reading.signal.aborted) return;
            const data = new Uint8Array(end - begin);
            let offset = 0;
            for (const part of parts) { data.set(part, offset); offset += part.length; }
            transport.onDataRange(begin, data);
        } catch (error) {
            if (reading.signal.aborted) return;
            if (opened) onError?.(error);
            else refused.reject(error);
        }
    };

    signal.throwIfAborted();
    const task = pdfjsLib.getDocument({ ...options, disableAutoFetch: true, disableStream: true, rangeChunkSize: CHUNK,
        ...(head.data.length >= size ? { data: head.data } : { range: transport }) });
    const close = () => { task.destroy().catch(error => console.error('PDF kapatılamadı:', error)); };
    signal.addEventListener('abort', close, { once: true });
    try {
        const document = await Promise.race([task.promise, refused.promise]);
        opened = true;
        return document;
    } catch (error) {
        signal.removeEventListener('abort', close);
        close();
        throw error;
    }
}
