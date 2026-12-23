'use strict';
// The VPS server's static files (one build folder, immutable, compressed) and the asset cookie that lets covers and
// book resources load without a token, with real Firebase-shaped RS256 tokens (tools/load/preload.cjs answers the
// certificate request with this test's key).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { once } = require('events');
const { openLibraryStore } = require('./library-store');
const JSZip = require('../reader-core/libs/jszip.min.js');

const root = path.resolve(__dirname, '..');
const PROJECT = 'reader-asset-test';

async function freePort() {
    const server = net.createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

async function startServer(t, aiOrigin = '') {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-assets-'));
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    await fs.writeFile(path.join(data, 'certs.json'), JSON.stringify({ k1: publicKey.export({ type: 'spki', format: 'pem' }) }));
    await fs.mkdir(path.join(data, 'uploads', 'covers'), { recursive: true });
    await fs.writeFile(path.join(data, 'uploads', 'covers', 'book_a_cover.jpg'), Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]));
    await fs.writeFile(path.join(data, 'uploads', 'book_a_x.pdf'), '%PDF-1.4 test');
    const { db, books } = openLibraryStore(data);
    books.add({ id: 'book_a', userId: 'user_a', title: 'A', fileName: 'book_a_x.pdf', bookUrl: '/uploads/book_a_x.pdf',
        coverUrl: '/uploads/covers/book_a_cover.jpg', toc: [], addedAt: 1 });
    db.close();
    await fs.writeFile(path.join(data, 'empty.env'), '');
    const port = await freePort();
    const child = spawn(process.execPath, ['-r', path.join(root, 'tools', 'load', 'preload.cjs'), path.join(root, 'vps', 'server.js')], {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: data, READER_ENV_FILE: path.join(data, 'empty.env'),
            FIREBASE_PROJECT_ID: PROJECT, DISABLE_AUTH: 'false', LOAD_CERTS_FILE: path.join(data, 'certs.json'),
            READER_AI_ORIGIN: aiOrigin, READER_AI: 'on', RATE_AI_BURST: '40', RATE_AI_ACCOUNTS_BURST: '40', // This user asks faster than a person.
            OCR_PYTHON: path.join(data, 'no-ocr-runtime') }
    });
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-8000); });
    t.after(async () => {
        if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
        // SQLite keeps the DB and WAL open on Windows until the server exits.
        await fs.rm(data, { recursive: true, force: true, maxRetries: 3 });
    });
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; ; attempt++) {
        if (child.exitCode !== null || attempt > 150) throw new Error('Server did not start:\n' + logs);
        try { if ((await fetch(base + '/api/runtime-config')).ok) break; } catch { /* Not listening yet. */ }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const token = uid => {
        const now = Math.floor(Date.now() / 1000);
        const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
        const body = `${part({ alg: 'RS256', kid: 'k1' })}.${part({ sub: uid, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`, iat: now, exp: now + 3600 })}`;
        return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
    };
    return { base, token, data };
}

test('VPS personal accounts require the configured HTTPS host, a signed Reader user and an owned book', async t => {
    const origin = 'https://books.example.org';
    const { base, token, data } = await startServer(t, origin);
    function request(route, extra = {}, body, method = body ? 'POST' : 'GET') {
        return new Promise((resolve, reject) => {
            const headers = { Host: 'books.example.org', 'X-Forwarded-Proto': 'https', Origin: origin,
                'X-Reader-AI': '1', 'Content-Type': 'application/json', ...extra };
            const req = http.request(base + '/api/' + route, { headers, method }, res => {
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => {
                    const bytes = Buffer.concat(chunks);
                    const data = res.headers['content-type'] === 'application/zip' ? bytes : JSON.parse(bytes.toString('utf8'));
                    resolve({ status: res.statusCode, data, cache: res.headers['cache-control'] });
                });
            });
            req.on('error', reject);
            req.end(body && JSON.stringify(body));
        });
    }
    assert.equal((await request('runtime-config')).data.personalAI, true);
    assert.equal((await request('runtime-config', { Host: 'wrong.example.org' })).data.personalAI, undefined);
    assert.equal((await request('ai/accounts', { 'X-Forwarded-Proto': 'http' })).status, 403);
    assert.equal((await request('ai/accounts')).status, 401);
    const signed = { Authorization: 'Bearer ' + token('user_a') };
    const result = await request('ai/accounts', signed);
    assert.equal(result.status, 200);
    assert.equal(result.cache, 'no-store');
    assert.deepEqual(result.data.map(x => x.linked), [false, false, false, false]);
    assert.ok(result.data.find(x => x.id === 'gemini').models.some(m => m.id === 'gemini-4-hydrogen-medium'));
    const body = { mode: 'chat', bookId: 'book_a', question: 'Elif ne buldu?', excerpt: 'Elif bir zarf buldu.' };
    assert.equal((await request('ai/claude/ask', { ...signed, Origin: 'https://wrong.example.org' }, body)).status, 403);
    assert.equal((await request('ai/claude/ask', { Authorization: 'Bearer ' + token('user_b') }, body)).status, 404);
    assert.equal((await request('ai/claude/ask', signed, body)).status, 409, 'No implicit server account');
    const wiki = { bookId: 'book_a', modular: true, page: 1 };
    const other = { Authorization: 'Bearer ' + token('user_b') };
    for (const route of ['ai/gemini/wiki', 'ai/wiki/saved', 'ai/wiki/delete']) {
        assert.equal((await request(route, other, wiki)).status, 404);
        assert.equal((await request(route, {}, wiki)).status, 401);
    }
    // Pages and pictures of a wiki are reached through the book, by its owner alone, and so is what they have to say about it.
    const page = { provider: 'gpt', versionId: 'saved', title: 'Elif' };
    for (const [route, body, method] of [['pages', page], ['remarks', { ...page, text: 'Elif eksik.' }], ['pictures', page], ['pictures?title=Elif'], ['pictures?title=Elif', undefined, 'DELETE']]) {
        assert.equal((await request('ai/wikis/book_a/' + route, {}, body, method)).status, 401);
        const [stranger, owner] = await Promise.all([other, signed].map(who => request('ai/wikis/book_a/' + route, who, body, method)));
        assert.equal(stranger.status, 404);
        assert.notEqual(stranger.data.error, owner.data.error, route);
    }
    assert.equal((await request('ai/wikis/book_a/pages', signed, page)).status, 409, 'No account linked');
    assert.deepEqual((await request('ai/wikis/work', signed)).data, { pages: null, asked: [], pictures: [], remark: null });
    assert.equal((await request('ai/wikis/remark', {}, undefined, 'DELETE')).status, 401);
    assert.equal((await request('ai/calls')).status, 401);
    const calls = await request('ai/calls', signed);
    assert.deepEqual([calls.data, calls.cache], [{ calls: [] }, 'no-store']);
    assert.equal((await request('ai/calls/unknown', signed)).status, 404);
    assert.equal((await request('ai/calls/unknown/ask', signed, { text: 'Neden?' })).status, 404);
    assert.equal((await request('ai/gemini/wiki', signed, wiki)).status, 409);
    assert.equal((await request('ai/gemini/wiki', signed, { ...wiki, modular: false })).status, 400);
    assert.deepEqual((await request('ai/wiki/saved', signed, wiki)).data, { wiki: null });
    assert.equal((await request('ai/wiki/list', {}, {})).status, 401);
    assert.deepEqual((await request('ai/wiki/list', signed, {})).data, { versions: [] });
    assert.equal((await request('ai/wiki/saved', other, { bookId: 'book_a', versionId: 'saved' })).status, 404);
    assert.deepEqual((await request('ai/wiki/saved', signed, { bookId: 'book_a', versionId: 'saved' })).data, { wiki: null });
    assert.equal((await request('ai/library/status', {}, {})).status, 401);
    assert.deepEqual((await request('ai/library/status', signed, {})).data, { state: null, graph: null, pages: null });
    assert.equal((await request('ai/library/classify', {}, { web: true })).status, 401);
    assert.equal((await request('ai/library/classify', signed, { web: false, retry: ['book_a'] })).status, 409);
    assert.equal((await request('ai/library/vault.zip')).status, 401);
    assert.equal((await request('ai/library/vault.zip', signed)).status, 404);
    assert.equal((await request('ai/library/start', signed, { full: ['book_a'], model: '--bad' })).status, 400);
    assert.equal((await request('ai/library/start', signed, { full: ['book_a'] })).status, 409);
    assert.equal((await request('ai/wiki/delete', signed, { bookId: 'book_a', versionId: 'none' })).status, 404);
    assert.equal((await request('ai/chats/list', {}, {})).status, 401);
    const initialChats = await request('ai/chats/list', signed, {});
    assert.equal(initialChats.status, 200);
    assert.deepEqual(initialChats.data.chats, []);
    assert.deepEqual(initialChats.data.books.map(b => b.id), ['book_a']);
    const createdChat = await request('ai/chats/create', signed, { bookId: 'book_a', title: 'Deneme', scopeMode: 'auto' });
    assert.equal(createdChat.status, 200);
    const chatId = createdChat.data.chat.id;
    assert.equal((await request('ai/chats/get', other, { chatId })).status, 404);
    assert.equal((await request('ai/chats/delete', other, { chatId })).status, 404);
    assert.equal((await request('ai/chats/get', signed, { chatId })).status, 200);
    assert.equal((await request('ai/chats/update', signed, { chatId, spoilerMode: 'full', scopeMode: 'selected', scopeBooks: ['book_a'] })).data.chat.spoilerMode, 'full');
    assert.equal((await request('ai/chats/update', signed, { chatId, scopeBooks: ['book_other'] })).status, 404);
    assert.deepEqual((await request('ai/chats/delete', signed, { chatId })).data.chats, []);
    assert.equal((await fetch(base + '/.reader-ai/linked')).status, 404);
    const { db } = openLibraryStore(data);
    db.prepare('INSERT INTO reader_wikis(uid, book_id, scope, data) VALUES(?,?,?,?)').run('user_a', 'book_a', 'wiki_a', JSON.stringify({
        groups: [{ title: 'Kişiler', articles: [{ title: 'Yalnız Elif', paragraphs: [{ text: 'Elif zarfı buldu.', source: 'P1' }] }] }]
    }));
    db.close();
    const archive = await request('ai/library/vault.zip', signed);
    assert.equal(archive.status, 200);
    assert.equal(archive.cache, 'no-store');
    const zip = await JSZip.loadAsync(archive.data);
    assert.match(await zip.file(/^wiki\/.*\.md$/)[0].async('string'), /Elif zarfı buldu/);
    assert.equal((await request('ai/library/vault.zip', other)).status, 404);
    assert.equal((await request('ai/library/search-mode', {}, { enabled: true })).status, 401);
    assert.equal((await request('ai/library/search', {}, { query: 'Elif' })).status, 401);
    const hit = await request('ai/library/search', signed, { query: 'Elif' });
    assert.equal(hit.status, 200);
    assert.equal(hit.data.engine, 'fts5');
    assert.ok(hit.data.results.some(r => r.wikiId === 'wiki_a'));
    assert.equal((await request('ai/library/search', other, { query: 'Elif' })).status, 404);
    assert.equal((await request('ai/library/search-mode', other, { enabled: false })).data.hybridEnabled, false);
});

test('pages load every file from one immutable, compressed build folder; unversioned paths are revalidated', async t => {
    const { base } = await startServer(t);
    const page = await (await fetch(base + '/')).text();
    const prefix = page.match(/\/v\/([0-9a-f]{12})\/reader-core\/style\.css/)?.[0].replace('/reader-core/style.css', '');
    assert.ok(prefix, 'The page links its styles inside the build folder');
    assert.equal(await (await fetch(base + '/wiki')).text(), page);
    for (const module of ['reader-wiki', 'wiki-library', 'wiki-sources', 'wiki-links', 'wiki-map', 'reader-chat']) {
        assert.equal((await fetch(base + prefix + '/reader-core/' + module + '.js')).status, 200);
    }
    assert.doesNotMatch(page, /["'(]\/(?:reader-core|node_modules|libs)\//, 'No unversioned asset path is left in the page');
    const entryScript = page.match(/type="module"[^>]*src="([^"]+\.js)"/)?.[1];
    assert.ok(entryScript && entryScript.startsWith(prefix + '/'), 'Entry module script is inside the build folder');
    const script = await fetch(base + entryScript, { headers: { 'Accept-Encoding': 'br' } });
    assert.equal(script.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(script.headers.get('content-encoding'), 'br');
    const text = await script.text();
    assert.match(text, new RegExp(`from\\s*['"]${prefix}/reader-core/reader-app\\.js['"]`), 'Entry modules import from the same build');
    const plain = await fetch(base + '/reader-core/reader-app.js', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(plain.headers.get('cache-control'), 'no-cache');
    // fetch() marks a conditional request no-cache, a browser does not: ask plainly.
    const again = await new Promise((resolve, reject) => http.get(base + '/reader-core/reader-app.js',
        { headers: { 'If-None-Match': plain.headers.get('etag') } }, resolve).on('error', reject));
    again.resume();
    assert.equal(again.statusCode, 304);
    const stale = await fetch(base + '/v/000000000000/reader-core/reader-app.js');
    assert.equal(stale.status, 200);
    assert.equal(stale.headers.get('cache-control'), 'no-cache', 'Another build’s path is not cached for good');
    // The library files are compressed in the background right after the start; until then they go out as they are.
    let worker;
    for (let attempt = 0; attempt < 100; attempt++) {
        worker = await fetch(base + prefix + '/node_modules/pdfjs-dist/build/pdf.worker.mjs', { headers: { 'Accept-Encoding': 'gzip' } });
        assert.equal(worker.status, 200);
        assert.ok((await worker.arrayBuffer()).byteLength > 1_000_000, 'The whole file, compressed or not');
        if (worker.headers.get('content-encoding')) break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(worker.headers.get('content-encoding'), 'gzip');
    assert.equal(worker.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const cmap = await fetch(base + prefix + '/node_modules/pdfjs-dist/cmaps/78-H.bcmap');
    assert.equal(cmap.status, 200);
    assert.equal(cmap.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal((await fetch(base + prefix + '/server.js')).status, 404, 'Server source never becomes static');
});

test('an asset cookie loads the account’s covers without a token, never another account’s files and never changes', async t => {
    const { base, token } = await startServer(t);
    const cover = '/uploads/covers/book_a_cover.jpg';
    assert.equal((await fetch(base + cover)).status, 401);
    assert.equal((await fetch(base + '/api/auth/asset-session', { method: 'POST' })).status, 401);
    const session = await fetch(base + '/api/auth/asset-session', { method: 'POST', headers: { Authorization: 'Bearer ' + token('user_a') } });
    const cookie = session.headers.get('set-cookie');
    assert.match(cookie, /reader_assets=.*HttpOnly.*SameSite=Strict/i);
    const value = cookie.split(';')[0];
    const loaded = await fetch(base + cover, { headers: { Cookie: value } });
    assert.equal(loaded.status, 200);
    assert.equal(loaded.headers.get('cache-control'), 'private, max-age=2592000, immutable');
    const book = await fetch(base + '/uploads/book_a_x.pdf', { headers: { Cookie: value } });
    assert.equal(book.headers.get('cache-control'), 'private, no-cache', 'The book file is revalidated');
    assert.equal((await fetch(base + cover, { headers: { Cookie: value.replace(/.$/, c => c === 'A' ? 'B' : 'A') } })).status, 401, 'A changed cookie is refused');
    const other = (await fetch(base + '/api/auth/asset-session', { method: 'POST', headers: { Authorization: 'Bearer ' + token('user_b') } }))
        .headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(base + cover, { headers: { Cookie: other } })).status, 404, 'Another account does not see the cover');
    assert.equal((await fetch(base + '/api/books', { headers: { Cookie: value } })).status, 401, 'The cookie reads files only');
    const write = await fetch(base + '/api/books/book_a/progress', { method: 'PUT', headers: { Cookie: value, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(write.status, 401, 'The cookie never changes anything');
    const signed = token('user_a');
    const library = await fetch(base + '/api/books', { headers: { Authorization: 'Bearer ' + signed, 'Accept-Encoding': 'gzip' } });
    assert.deepEqual((await library.json()).map(entry => entry.id), ['book_a']);
    // A verified token is remembered; another payload under its signature is not.
    assert.equal((await fetch(base + '/api/books', { headers: { Authorization: 'Bearer ' + signed } })).status, 200);
    const [header, payload, signature] = signed.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), sub: 'user_b' })).toString('base64url');
    assert.equal((await fetch(base + '/api/books', { headers: { Authorization: `Bearer ${header}.${forged}.${signature}` } })).status, 401);
});
