// Stepped load test of virtual readers against a server started with tools/load/preload.cjs (see README.md).
//   node tools/load/run.mjs --base http://127.0.0.1:3900 --seed <dir> --stages 50,100,250 --duration 120 --metrics <file>
// A virtual reader opens the reader (page, assets as a browser caches them, library, settings, covers), opens one
// of its books and reads: a position write every ~5 s, an EPUB chapter or a PDF page (warm or cold cache) every
// ~30 s with the PDF source's Range read, now and then a bookmark, rarely a search. Speech is not sent: it goes
// to Microsoft's service. The stage passes when the service level holds (see SLO below).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Agent, request } = require('../../local/node_modules/undici');

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i === -1 ? fallback : args[i + 1]; };
const BASE = option('base', 'http://127.0.0.1:3900');
const SEED = path.resolve(option('seed'));
const STAGES = option('stages', '50,100,250,500,1000,2000,5000').split(',').map(Number);
const DURATION = Number(option('duration', 120)) * 1000;
const METRICS = option('metrics');
const OUT = option('out');
const PROJECT = option('project', 'reader-load');
const KEEP_GOING = args.includes('--keep-going');
const SLO = { p95: 300, p99: 1000, errors: 0.001, loopP99: 50 };
// Requests the service level is judged on: cached reads and position writes. Cold PDF pages and search are reported.
const JUDGED = new Set(['page', 'static', 'books', 'book', 'settings', 'config', 'cover', 'progress', 'bookmark',
    'epub-chapter', 'pdf-describe', 'pdf-page-warm', 'pdf-range', 'text-layer']);

const seed = JSON.parse(fs.readFileSync(path.join(SEED, 'readers.json'), 'utf8'));
const key = crypto.createPrivateKey(fs.readFileSync(path.join(SEED, 'key.pem')));
const dispatcher = new Agent({ connections: null, keepAliveTimeout: 60_000, pipelining: 1 });

function token(uid) {
    const now = Math.floor(Date.now() / 1000);
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const body = `${encode({ alg: 'RS256', kid: seed.kid, typ: 'JWT' })}.${encode({ sub: uid, aud: PROJECT,
        iss: `https://securetoken.google.com/${PROJECT}`, iat: now - 10, exp: now + 3600, auth_time: now - 10, email: `${uid}@load.test` })}`;
    return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}

let samples = new Map();
let counts = new Map();
const record = (kind, ms, status) => {
    if (!samples.has(kind)) { samples.set(kind, []); counts.set(kind, { ok: 0, error: 0, limited: 0 }); }
    samples.get(kind).push(ms);
    const count = counts.get(kind);
    if (status < 400) count.ok++;
    else if (status === 429 || status === 503) count.limited++;
    else count.error++;
};

// Answers nothing here reads (files, chapters, covers, PDF ranges): asked for compressed, as a browser does, and
// taken without decoding (decoding 1.6 MB of scripts for every reader saturated this one thread, not the server).
const UNREAD = new Set(['static', 'cover', 'epub-chapter', 'pdf-range']);

// One browser's HTTP cache: immutable or fresh max-age entries are not asked for again, others are revalidated.
async function get(reader, kind, url, { headers = {}, method = 'GET', body, cache = true } = {}) {
    const cached = cache && reader.cache.get(url);
    if (cached?.freshUntil > Date.now()) return { status: 200, body: null, cached: true };
    const all = { ...headers };
    if (cached?.etag) all['if-none-match'] = cached.etag;
    if (reader.auth) all.authorization = `Bearer ${reader.auth}`;
    if (body !== undefined) all['content-type'] = 'application/json';
    if (UNREAD.has(kind)) all['accept-encoding'] = 'br, gzip';
    const started = performance.now();
    let status = 0;
    let text = null;
    try {
        const response = await request(BASE + url, { method, headers: all, body: body === undefined ? undefined : JSON.stringify(body),
            dispatcher, headersTimeout: 60_000, bodyTimeout: 60_000 });
        status = response.statusCode;
        if (UNREAD.has(kind) && status < 400) await response.body.dump({ limit: Infinity });
        else text = await response.body.text();
        const control = String(response.headers['cache-control'] || '');
        if (cache && status === 200 && !/no-store/.test(control)) {
            const maxAge = Number(control.match(/max-age=(\d+)/)?.[1] || 0);
            reader.cache.set(url, { etag: response.headers.etag, freshUntil: maxAge ? Date.now() + maxAge * 1000 : 0 });
        }
    } catch (error) {
        status = 599;
        if (!stage.errorsShown++) console.error(`  ${kind} ${url}: ${error.code || error.message}`);
    }
    record(kind, performance.now() - started, status);
    if (status >= 400 && status !== 429 && status !== 503 && stage.errorsShown++ < 5) console.error(`  ${kind} ${url}: HTTP ${status} ${String(text).slice(0, 120)}`);
    return { status, body: text };
}

const stage = { running: false, errorsShown: 0 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const jitter = ms => ms * (0.75 + Math.random() * 0.5);
const assetUrls = html => [...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|mjs|css))"/g)].map(match => match[1]);

async function openReader(reader) {
    const page = await get(reader, 'page', '/', { cache: false });
    for (const url of assetUrls(page.body || '')) await get(reader, 'static', url);
    await get(reader, 'config', '/api/runtime-config', { cache: false });
    const books = await get(reader, 'books', '/api/books', { cache: false });
    await get(reader, 'settings', '/api/account/settings', { cache: false });
    const list = books.status === 200 ? JSON.parse(books.body) : [];
    await Promise.all(list.filter(book => book.coverUrl).slice(0, 6).map(book =>
        get(reader, 'cover', `${book.coverUrl}?token=${reader.coverToken}`)));
    return list;
}

async function readBook(reader, until) {
    const roll = Math.random();
    const kind = roll < 0.5 ? 'epub' : roll < 0.75 ? 'warm' : 'cold';
    const id = kind === 'epub' ? reader.ids.epub : kind === 'warm' ? reader.ids.warmPdf : reader.ids.coldPdf;
    const opened = await get(reader, 'book', `/api/books/${id}`, { cache: false });
    let revision = opened.status === 200 ? JSON.parse(opened.body).positionRevision || 0 : 0;
    let section = Math.floor(Math.random() * 10);
    let page = kind === 'warm' ? 1 + Math.floor(Math.random() * (seed.warmPages - 8))
        : seed.warmPages + 1 + Math.floor(Math.random() * (seed.pdfPages - seed.warmPages - 40));
    if (kind !== 'epub') {
        await get(reader, 'pdf-describe', `/api/books/${id}/pdf`, { cache: false });
        await get(reader, 'text-layer', `/api/books/${id}/text-layer`, { cache: false });
    }
    let nextContent = 0;
    let nextBookmark = Date.now() + jitter(120_000);
    let char = 0;
    while (stage.running && Date.now() < until) {
        if (Date.now() >= nextContent) {
            if (kind === 'epub') {
                section = (section + 1) % seed.chapters.length;
                await get(reader, 'epub-chapter', `/api/books/${id}/epub/${seed.chapters[section]}`);
            } else {
                await get(reader, kind === 'warm' ? 'pdf-page-warm' : 'pdf-page-cold', `/api/books/${id}/pdf/pages/${page}`, { cache: false });
                const offset = Math.floor(Math.random() * 3_000_000);
                await get(reader, 'pdf-range', `/uploads/${id}_sample.pdf`,
                    { headers: { range: `bytes=${offset}-${offset + 65535}` }, cache: false });
                page++;
            }
            if (Math.random() < 0.01) await search(reader, id);
            nextContent = Date.now() + jitter(30_000);
            char = 0;
        }
        char += 400;
        const body = { progress: 10 + Math.random(), readerPosition: { chapterIndex: section, localPage: 1, globalPage: section * 10,
            scrollRatio: 0, readingMode: 'paged', locator: { section, char, ratio: 0.2 } },
            sync: { base: revision, intent: 'read', device: { id: reader.device, kind: 'desktop', label: 'Load' } } };
        const saved = await get(reader, 'progress', `/api/books/${id}/progress`, { method: 'PUT', body, cache: false });
        if (saved.status === 200) revision = JSON.parse(saved.body).revision;
        if (Date.now() >= nextBookmark && reader.bookmarks) {
            await get(reader, 'bookmark', `/api/books/${id}/bookmark`, { method: 'PUT', cache: false, body: { bookmark: {
                chapterIndex: section, localPage: 1, anchor: { char, top: 10 }, locator: { section, char, ratio: 0.2 },
                length: 80, excerpt: 'A sentence the reader marked.', readingMode: 'paged' } } });
            nextBookmark = Date.now() + jitter(120_000);
        }
        await sleep(jitter(5_000));
    }
}

async function search(reader, id) {
    await get(reader, 'search', `/api/books/${id}/search?q=${encodeURIComponent(['the sea', 'island', 'father', 'gods'][Math.floor(Math.random() * 4)])}`, { cache: false });
}

async function virtualReader(index, until, rampMs) {
    await sleep(Math.random() * rampMs);
    const ids = seed.readers[index];
    const auth = token(ids.uid);
    const reader = { ids, auth, coverToken: auth, cache: new Map(), device: `device-${ids.uid}`, bookmarks: Math.random() < 0.3 };
    try {
        await openReader(reader);
        await readBook(reader, until);
    } catch (error) {
        console.error('reader failed', error);
    }
}

function percentile(sorted, p) {
    if (!sorted.length) return 0;
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function serverMetrics(from, to) {
    if (!METRICS || !fs.existsSync(METRICS)) return null;
    // The file may be streamed from another machine: an unfinished last line is skipped.
    const lines = fs.readFileSync(METRICS, 'utf8').trim().split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })
        .filter(line => line.t >= from && line.t <= to);
    if (!lines.length) return null;
    const loops = lines.map(line => line.loopP99).sort((a, b) => a - b);
    const cpus = lines.map(line => line.cpu).sort((a, b) => a - b);
    return { loopP99: percentile(loops, 0.95), loopP99Median: percentile(loops, 0.5), loopMax: Math.max(...lines.map(line => line.loopMax)),
        cpuMean: cpus.reduce((a, b) => a + b, 0) / cpus.length, cpuP95: percentile(cpus, 0.95), rssMax: Math.max(...lines.map(line => line.rss)) };
}

const results = [];
for (const readers of STAGES) {
    if (readers > seed.readers.length) { console.log(`stage ${readers}: only ${seed.readers.length} seeded readers`); break; }
    samples = new Map();
    counts = new Map();
    Object.assign(stage, { running: true, errorsShown: 0 });
    const ramp = Math.min(30_000, DURATION / 4);
    const started = Date.now();
    const until = started + DURATION;
    console.log(`stage ${readers} readers, ${DURATION / 1000} s`);
    const all = Array.from({ length: readers }, (_, i) => virtualReader(i, until, ramp));
    await sleep(DURATION);
    stage.running = false;
    await Promise.race([Promise.all(all), sleep(60_000)]);
    // The service level is judged after the ramp: readers opening at once is not steady reading.
    const server = serverMetrics(started + ramp, until);
    const rows = {};
    let judged = 0;
    let errors = 0;
    let worstP95 = 0;
    let worstP99 = 0;
    for (const [kind, values] of [...samples].sort()) {
        const sorted = values.sort((a, b) => a - b);
        const count = counts.get(kind);
        rows[kind] = { n: sorted.length, p50: Math.round(percentile(sorted, 0.5)), p95: Math.round(percentile(sorted, 0.95)),
            p99: Math.round(percentile(sorted, 0.99)), errors: count.error, limited: count.limited };
        if (JUDGED.has(kind)) {
            judged += sorted.length;
            errors += count.error;
            worstP95 = Math.max(worstP95, rows[kind].p95);
            worstP99 = Math.max(worstP99, rows[kind].p99);
        }
    }
    const errorRate = judged ? errors / judged : 0;
    const pass = worstP95 < SLO.p95 && worstP99 < SLO.p99 && errorRate < SLO.errors && (!server || server.loopP99 < SLO.loopP99);
    console.table(rows);
    console.log(`  judged p95 ${worstP95} ms, p99 ${worstP99} ms, errors ${(errorRate * 100).toFixed(3)} %` +
        (server ? `, loop p99 ${server.loopP99.toFixed(1)} ms (median ${server.loopP99Median.toFixed(1)}, max ${server.loopMax.toFixed(0)}),` +
            ` cpu ${(server.cpuMean * 100).toFixed(0)} % (p95 ${(server.cpuP95 * 100).toFixed(0)} %), rss ${(server.rssMax / 2 ** 20).toFixed(0)} MB` : '') +
        ` -> ${pass ? 'PASS' : 'FAIL'}`);
    results.push({ readers, pass, worstP95, worstP99, errorRate, server, rows, started, until });
    if (OUT) fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
    if (!pass && !KEEP_GOING) break;
    await sleep(5_000);
}
const capacity = results.filter(result => result.pass).at(-1)?.readers || 0;
console.log(`capacity: ${capacity} concurrent readers`);
await dispatcher.close();
