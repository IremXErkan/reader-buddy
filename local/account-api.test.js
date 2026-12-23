'use strict';

// The real server in VPS mode on loopback with an isolated DATA_DIR: per-device settings,
// revisioned reading positions, bookmarks, the admin API and the worker's queue view.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { once } = require('events');
const { openLibraryStore } = require('./library-store');
const { createLibraryShelves } = require('./src/models/library-shelf.model');
const { createBookNotes } = require('./src/models/book-note.model');

const root = path.resolve(__dirname, '..');
const SECRET = 'account-api-test-worker-secret-0123456789abcdef';
const phone = { id: 'phone-device-0001', kind: 'phone', label: 'Telefon · Chrome · Android' };
const tablet = { id: 'tablet-device-001', kind: 'tablet', label: 'Tablet · Chrome · Android' };
// Firebase Admin is the stub of tests/helpers/firebase-admin-stub.cjs; this made-up key goes nowhere.
const PROJECT = 'reader-admin-test';
const KEY = { type: 'service_account', project_id: PROJECT, client_email: `reader-admin@${PROJECT}.iam.gserviceaccount.com`,
    private_key: 'TEST-ONLY-PRIVATE-KEY-MATERIAL' };

async function freePort() {
    const server = net.createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

// firebase: the Firebase stub's data; the server then has a Firebase Admin key (service-account.json in its data folder).
async function startServer(t, { env = {}, accounts = null, library = null, firebase = null } = {}) {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-account-api-'));
    await fs.mkdir(path.join(data, 'uploads', 'pdf', 'book_two_pdf'), { recursive: true });
    const pdf = path.join(root, 'tests', 'fixtures', 'typography-outline.pdf');
    const books = [];
    for (const [id, userId] of [['book_mine_pdf', 'local_user'], ['book_two_pdf', 'user_two'], ['book_legacy_pdf', undefined]]) {
        const fileName = `${id}_typography-outline.pdf`;
        await fs.copyFile(pdf, path.join(data, 'uploads', fileName));
        books.push({ id, userId, title: id, fileName, bookUrl: '/uploads/' + fileName, coverUrl: null, toc: [], addedAt: 1 });
    }
    await fs.writeFile(path.join(data, 'uploads', 'pdf', 'book_two_pdf', 'page-1-v15.json'), 'x'.repeat(1000));
    const { db, books: store } = openLibraryStore(data);
    for (const book of (library ? library(books) : books)) store.add(book);
    if (accounts) {
        const insertAccount = db.prepare('INSERT INTO accounts (uid, data) VALUES (?, ?)');
        for (const [uid, entry] of Object.entries(accounts)) insertAccount.run(uid, JSON.stringify(entry));
    }
    db.close();
    await fs.writeFile(path.join(data, 'empty.env'), '');
    const firebaseCalls = path.join(data, 'firebase-calls.jsonl');
    const firebaseEnv = { FIREBASE_SERVICE_ACCOUNT_FILE: '' };
    if (firebase) {
        await fs.writeFile(path.join(data, 'firebase-stub.json'), JSON.stringify(firebase));
        await fs.writeFile(path.join(data, 'service-account.json'), JSON.stringify(KEY));
        Object.assign(firebaseEnv, { FIREBASE_SERVICE_ACCOUNT_FILE: path.join(data, 'service-account.json'), FIREBASE_PROJECT_ID: PROJECT,
            FIREBASE_STUB_STATE: path.join(data, 'firebase-stub.json'), FIREBASE_STUB_LOG: firebaseCalls });
    }
    const port = await freePort();
    const child = spawn(process.execPath, [...(firebase ? ['--require', path.join(root, 'tests', 'helpers', 'firebase-admin-stub.cjs')] : []),
        path.join(root, 'vps', 'server.js')], {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: data, READER_ENV_FILE: path.join(data, 'empty.env'),
            DISABLE_AUTH: 'true', OCR_PYTHON: path.join(data, 'no-ocr-runtime'), WORKER_SECRET: SECRET,
            ADMIN_UIDS: '', ADMIN_EMAILS: '', ...firebaseEnv, ...env }
    });
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-8000); });
    t.after(async () => {
        if (child.exitCode === null) {
            const exited = once(child, 'exit');
            child.kill('SIGTERM');
            await exited;
        }
        await fs.rm(data, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 150; attempt++) {
        if (child.exitCode !== null) throw new Error('Server exited:\n' + logs);
        try {
            if ((await fetch(base + '/api/runtime-config')).ok) {
                return { base, data, logs: () => logs,
                    firebaseCalls: async () => (await fs.readFile(firebaseCalls, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line)) };
            }
        } catch { /* Starting. */ }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Server did not start:\n' + logs);
}

async function call(base, method, url, body, headers = {}) {
    const response = await fetch(base + url, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null), headers: Object.fromEntries(response.headers) };
}

const position = (section, char, extra = {}) => ({ progress: 10 + section, pageIndex: section + 1,
    readerPosition: { chapterIndex: 0, localPage: section, globalPage: section + 1, scrollRatio: 0, layoutKey: 'k',
        readingMode: 'paged', anchor: { char, top: 0, paged: true }, locator: { section, char, ratio: 0 } }, ...extra });

test('a text-layer PDF and its source keep one reading position', async t => {
    const { base } = await startServer(t, { library: books => [...books, { ...books[0], id: 'book_mine_pdf_text_0001',
        editionOf: 'book_mine_pdf', editionKind: 'text-layer', fileName: 'book_mine_pdf_text_0001_text.pdf',
        bookUrl: '/uploads/book_mine_pdf_text_0001_text.pdf' }] });
    const initial = await call(base, 'PUT', '/api/books/book_mine_pdf/progress',
        { ...position(7, 0), sync: { base: 0, intent: 'read', device: tablet } });
    assert.equal(initial.status, 200);
    const editionView = (await call(base, 'GET', '/api/books/book_mine_pdf_text_0001')).body;
    assert.deepEqual([editionView.readerPosition.locator.section, editionView.progress], [7, 17]);
    const saved = await call(base, 'PUT', '/api/books/book_mine_pdf_text_0001/progress',
        { ...position(9, 0), sync: { base: editionView.positionRevision, intent: 'read', device: phone } });
    assert.equal(saved.status, 200);
    for (const id of ['book_mine_pdf', 'book_mine_pdf_text_0001']) {
        const book = (await call(base, 'GET', '/api/books/' + id)).body;
        assert.deepEqual([book.readerPosition.locator.section, book.positionRevision], [9, saved.body.revision], id);
    }
    const listed = (await call(base, 'GET', '/api/books')).body.find(book => book.id === 'book_mine_pdf_text_0001');
    assert.equal(listed.readerPosition.locator.section, 9);
});

test('resetting the progress leaves a book as one never opened and keeps its bookmark', async t => {
    const { base } = await startServer(t);
    const url = '/api/books/book_mine_pdf';
    const { body: { revision } } = await call(base, 'PUT', url + '/progress', { ...position(7, 0), sync: { base: 0, intent: 'read', device: tablet } });
    await call(base, 'PUT', '/api/books/finished', { finished: ['book_mine_pdf'] });
    const bookmark = { anchor: { char: 3 }, locator: { section: 2, char: 3, ratio: 0 }, chapterIndex: 0, localPage: 2 };
    assert.equal((await call(base, 'PUT', url + '/bookmark', { bookmark })).status, 200);

    const reset = await call(base, 'DELETE', url + '/progress');
    assert.equal(reset.status, 200);
    assert.equal(reset.body.position.positionRevision, revision + 1);
    const book = (await call(base, 'GET', url)).body;
    assert.deepEqual([book.progress, book.pageIndex, book.readerPosition ?? null, book.positionUpdatedAt ?? null, book.finishedAt ?? null], [0, 1, null, null, null]);
    assert.equal(book.bookmark.locator.section, 2);
    assert.equal((await call(base, 'PUT', url + '/progress', { ...position(1, 0), sync: { base: revision + 1, intent: 'read', device: tablet } })).status, 200);
    assert.equal((await call(base, 'DELETE', '/api/books/not_there/progress')).status, 404);
});

test('reader settings are stored in cookies, not server account endpoints or SQLite', async t => {
    const { base, data } = await startServer(t, {
        accounts: {
            local_user: {
                uid: 'local_user', email: 'local@example.test', createdAt: 1, lastSeenAt: 2, blocked: false,
                settings: { devices: { [phone.id]: { kind: 'phone', settings: { fontSize: '17' } } }, defaults: {} }
            }
        }
    });
    assert.equal((await call(base, 'GET', '/api/account/settings')).status, 404);
    assert.equal((await call(base, 'PUT', '/api/account/settings/devices/' + phone.id, { kind: 'phone', settings: {} })).status, 404);
    const { db } = openLibraryStore(data);
    try {
        const stored = JSON.parse(db.prepare('SELECT data FROM accounts WHERE uid = ?').get('local_user').data);
        assert.equal('settings' in stored, false, 'Legacy settings must be stripped from reader.db on server startup');
    } finally {
        db.close();
    }
});

test('a device that missed newer reading elsewhere cannot move the position back', async t => {
    const { base } = await startServer(t);
    const progress = (body, sync) => call(base, 'PUT', '/api/books/book_mine_pdf/progress', { ...body, sync });
    const first = await progress(position(5, 300), { base: 0, intent: 'read', device: tablet });
    assert.deepEqual([first.status, first.body.revision], [200, 1]);
    const stale = await progress(position(2, 10), { base: 0, intent: 'read', device: phone });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'position-conflict');
    assert.deepEqual(stale.body.position.readerPosition.locator, { section: 5, char: 300, ratio: 0 });
    assert.equal(stale.body.position.positionDevice.label, tablet.label);
    assert.equal((await progress(position(5, 400), { base: 0, intent: 'read', device: phone })).body.revision, 2, 'Moving forward is fine');
    assert.equal((await progress(position(1, 0), { base: null, intent: 'navigate', device: phone })).body.revision, 3, 'An explicit jump is the reader’s choice');
    assert.equal((await progress(position(0, 0), { base: 3, intent: 'read', device: phone })).body.revision, 4, 'A current device may read back');
    const book = (await call(base, 'GET', '/api/books/book_mine_pdf')).body;
    assert.deepEqual([book.positionRevision, book.positionDevice.id, book.readerPosition.locator.section], [4, phone.id, 0]);
    assert.equal((await call(base, 'PUT', '/api/books/book_mine_pdf/progress', position(9, 0))).status, 400, 'Progress writes require sync information');
    assert.equal((await call(base, 'GET', '/api/books/book_two_pdf')).status, 404, 'Another account’s book stays private');
});

test('books that the reader calls read are marked for their owner, and the reading position stays as it is', async t => {
    const { base } = await startServer(t, { library: books => [...books, { ...books[0], id: 'book_mine_pdf_text_0001',
        editionOf: 'book_mine_pdf', editionKind: 'text-layer', fileName: 'book_mine_pdf_text_0001_text.pdf',
        bookUrl: '/uploads/book_mine_pdf_text_0001_text.pdf' }] });
    const book = async id => (await call(base, 'GET', '/api/books')).body.find(item => item.id === id);
    const saved = await call(base, 'PUT', '/api/books/book_mine_pdf/progress', { ...position(7, 0), sync: { base: 0, intent: 'read', device: tablet } });
    const marked = await call(base, 'PUT', '/api/books/finished', { finished: ['book_mine_pdf'], unfinished: ['book_legacy_pdf'] });
    assert.equal(marked.status, 200);
    const read = await book('book_mine_pdf');
    assert.deepEqual([read.finishedAt, read.readerPosition.locator.section, read.positionRevision], [marked.body.finishedAt, 7, saved.body.revision]);
    assert.equal((await book('book_mine_pdf_text_0001')).finishedAt, marked.body.finishedAt, 'a book and its text layer are one book to the reader');
    assert.equal((await book('book_legacy_pdf')).finishedAt, undefined);

    const next = await call(base, 'PUT', '/api/books/book_mine_pdf/progress', { ...position(8, 0), sync: { base: saved.body.revision, intent: 'read', device: tablet } });
    assert.equal(next.status, 200);
    assert.equal((await book('book_mine_pdf')).finishedAt, marked.body.finishedAt, 'reading on does not take the mark away');

    const foreign = await call(base, 'PUT', '/api/books/finished', { finished: ['book_legacy_pdf', 'book_two_pdf'], unfinished: ['book_mine_pdf'] });
    assert.ok([403, 404].includes(foreign.status), String(foreign.status));
    assert.deepEqual([(await book('book_legacy_pdf')).finishedAt, (await book('book_mine_pdf')).finishedAt], [undefined, marked.body.finishedAt], 'one foreign book, and nothing changes');
    for (const body of [{}, { finished: 'book_mine_pdf' }, { finished: [7] }]) assert.equal((await call(base, 'PUT', '/api/books/finished', body)).status, 400);

    await call(base, 'PUT', '/api/books/finished', { unfinished: ['book_mine_pdf'] });
    const again = await book('book_mine_pdf');
    assert.deepEqual([again.finishedAt, again.readerPosition.locator.section], [undefined, 8]);
});

test('the bookmark is one sentence and can be removed', async t => {
    const { base } = await startServer(t);
    const bookmark = { chapterIndex: 0, localPage: 2, globalPage: 3, scrollRatio: 0, layoutKey: 'k', readingMode: 'scroll',
        anchor: { char: 42, top: 0, paged: false }, length: 30, excerpt: 'He whispered: remember me.', locator: { section: 2, char: 42 },
        createdAt: 1, device: phone };
    assert.equal((await call(base, 'PUT', '/api/books/book_mine_pdf/bookmark', { bookmark })).status, 200);
    assert.equal((await call(base, 'GET', '/api/books/book_mine_pdf')).body.bookmark.excerpt, bookmark.excerpt);
    assert.equal((await call(base, 'PUT', '/api/books/book_mine_pdf/bookmark', { bookmark: { anchor: {} } })).status, 400);
    assert.equal((await call(base, 'PUT', '/api/books/book_mine_pdf/bookmark', { bookmark: null })).status, 200);
    assert.equal('bookmark' in (await call(base, 'GET', '/api/books/book_mine_pdf')).body, false);
});

test('a book’s name, cover and library type are edited by its owner; its derived books follow the name', async t => {
    const { base, data } = await startServer(t);
    const edit = (id, fields, cover) => {
        const form = new FormData();
        for (const [key, value] of Object.entries(fields)) form.append(key, value);
        if (cover) form.append('coverBlob', new Blob([cover], { type: 'image/jpeg' }), 'cover.jpg');
        return fetch(`${base}/api/books/${id}`, { method: 'PATCH', body: form }).then(async response => ({ status: response.status, body: await response.json() }));
    };
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]);
    const renamed = await edit('book_mine_pdf', { title: '  Yeni ad  ', libraryType: 'notes' }, jpeg);
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.title, 'Yeni ad');
    assert.equal(renamed.body.libraryType, 'notes');
    assert.match(renamed.body.coverUrl, /^\/uploads\/covers\/book_mine_pdf_cover_\d+\.jpg$/u);
    const served = await fetch(base + renamed.body.coverUrl);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), jpeg);
    // A new cover replaces the old file; removing it leaves no cover.
    const recovered = await edit('book_mine_pdf', { title: 'Yeni ad' }, jpeg);
    assert.equal(recovered.body.libraryType, 'notes');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal((await fetch(base + renamed.body.coverUrl)).status, 404);
    const removed = await edit('book_mine_pdf', { title: 'Yeni ad', removeCover: 'true' });
    assert.equal(removed.body.coverUrl, null);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal((await fetch(base + recovered.body.coverUrl)).status, 404);
    assert.equal((await edit('book_mine_pdf', { title: '   ' })).status, 400, 'A book keeps a name');
    assert.equal((await edit('book_mine_pdf', { title: 'x' }, Buffer.from('<html>'))).status, 415, 'A cover is a JPEG');
    assert.equal((await edit('book_two_pdf', { title: 'Başkasının' })).status, 404, 'Another account’s book stays theirs');
    assert.equal((await call(base, 'GET', '/api/books/book_mine_pdf')).body.title, 'Yeni ad');
    assert.equal((await edit('book_mine_pdf', { libraryType: 'invalid' })).status, 400);
    const library = (await call(base, 'GET', '/api/books')).body;
    assert.equal(library.find(book => book.id === 'book_mine_pdf').libraryType, 'notes');
    const unassigned = await edit('book_mine_pdf', { libraryType: '' });
    assert.equal(unassigned.status, 200);
    assert.equal(unassigned.body.libraryType, null);
    // A replaced cover goes with its book (the file itself: the address stops answering with the record).
    const last = await edit('book_mine_pdf', { title: 'Yeni ad' }, jpeg);
    const coverFile = path.join(data, last.body.coverUrl);
    assert.equal((await fs.stat(coverFile)).size, jpeg.length);
    assert.equal((await call(base, 'DELETE', '/api/books/book_mine_pdf')).status, 200);
    await assert.rejects(fs.stat(coverFile), { code: 'ENOENT' }, 'The cover file is removed with the book');
});

test('a book with a very long file name is stored under a name the file system takes', async t => {
    const { base } = await startServer(t);
    const form = new FormData();
    const name = 'uzun-ad-'.repeat(40) + '.epub';
    form.append('fileName', name);
    form.append('originalFileName', 'Şehir Okumaları.EPUB');
    form.append('title', 'Uzun');
    form.append('bookFile', new Blob(['PK']), name);
    const response = await fetch(base + '/api/books', { method: 'POST', body: form });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.ok(body.book.fileName.endsWith('.epub') && Buffer.byteLength(body.book.fileName) <= 255);
    assert.equal(body.book.originalFileName, 'Şehir Okumaları.EPUB');
    assert.equal(body.book.libraryType, 'book');
    assert.equal((await call(base, 'GET', `/api/books/${body.book.id}`)).body.libraryType, 'book');
    assert.equal((await fetch(base + body.book.bookUrl)).status, 200);
});

test('bulk library classification fills missing types and preserves manual choices and ownership', async t => {
    const { base, data } = await startServer(t, { library: ([mine, other, legacy]) => [
        { ...mine, title: 'Mimarlık ders notları' },
        { ...other, title: 'Araştırma makalesi' },
        { ...legacy, libraryType: 'article' },
        { ...mine, id: 'book_manual_blank', libraryType: null },
        { ...mine, id: 'book_derived', editionOf: mine.id }
    ] });
    const classify = () => call(base, 'POST', '/api/books/classify');
    const result = await classify();
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { classified: 1, remaining: 0 });
    assert.equal((await call(base, 'GET', '/api/books/book_mine_pdf')).body.libraryType, 'notes');
    assert.equal((await call(base, 'GET', '/api/books/book_legacy_pdf')).body.libraryType, 'article');
    assert.equal((await call(base, 'GET', '/api/books/book_manual_blank')).body.libraryType, null);
    assert.equal((await call(base, 'GET', '/api/books/book_derived')).body.libraryType, undefined);
    assert.equal((await call(base, 'GET', '/api/books/book_two_pdf')).status, 404);
    assert.deepEqual((await classify()).body, { classified: 0, remaining: 0 });
    const { db, books } = openLibraryStore(data);
    try {
        assert.equal(books.get('book_two_pdf').libraryType, undefined);
    } finally {
        db.close();
    }
});

test('course shelves persist per account and books can move or leave a shelf', async t => {
    const { base, data } = await startServer(t);
    const { db } = openLibraryStore(data);
    const foreign = createLibraryShelves(db).create('user_two', 'Özel raf');
    db.close();
    const route = '/api/books/shelves';
    assert.equal((await call(base, 'POST', route, { name: '   ' })).status, 400);
    const first = await call(base, 'POST', route, { name: '  İşletim   Sistemleri  ' });
    assert.equal(first.status, 200);
    assert.equal(first.body.name, 'İşletim Sistemleri');
    assert.equal((await call(base, 'POST', route, { name: 'işletim sistemleri' })).body.id, first.body.id);
    const second = await call(base, 'POST', route, { name: 'Veri Yapıları' });
    assert.deepEqual((await call(base, 'GET', route)).body.map(shelf => shelf.id), [first.body.id, second.body.id]);

    async function edit(id, values) {
        const form = new FormData();
        for (const [key, value] of Object.entries(values)) form.append(key, value);
        const response = await fetch(`${base}/api/books/${id}`, { method: 'PATCH', body: form });
        return { status: response.status, body: await response.json() };
    }
    assert.equal((await edit('book_mine_pdf', { libraryShelfId: first.body.id })).body.libraryShelfId, first.body.id);
    assert.equal((await edit('book_legacy_pdf', { libraryShelfId: first.body.id })).body.libraryShelfId, first.body.id);
    assert.equal((await edit('book_two_pdf', { libraryShelfId: first.body.id })).status, 404);
    assert.equal((await edit('book_mine_pdf', { libraryShelfId: foreign.id })).status, 404);
    assert.equal((await edit('book_mine_pdf', { title: 'Yeni başlık' })).body.libraryShelfId, first.body.id);
    assert.equal((await edit('book_mine_pdf', { libraryShelfId: second.body.id })).body.libraryShelfId, second.body.id);
    assert.equal((await call(base, 'GET', '/api/books/book_mine_pdf')).body.libraryShelfId, second.body.id);
    assert.equal((await call(base, 'GET', '/api/books')).body.find(book => book.id === 'book_mine_pdf').libraryShelfId, second.body.id);
    assert.equal((await edit('book_mine_pdf', { libraryShelfId: '' })).body.libraryShelfId, null);

    assert.equal((await call(base, 'DELETE', `${route}/${foreign.id}`)).status, 404);
    assert.equal((await call(base, 'DELETE', `${route}/${first.body.id}`)).status, 200);
    assert.equal((await call(base, 'DELETE', `${route}/${first.body.id}`)).status, 404);
    assert.deepEqual((await call(base, 'GET', route)).body.map(shelf => shelf.id), [second.body.id]);
    const kept = (await call(base, 'GET', '/api/books')).body.find(book => book.id === 'book_legacy_pdf');
    assert.equal(kept.libraryShelfId, null, 'the book stays after its shelf is deleted');
});

test('the library order belongs to the account, not to the device that made it', async t => {
    const { base, data } = await startServer(t);
    const route = '/api/books/order';
    const { db } = openLibraryStore(data);
    const theirs = { librarySort: 'title', libraryOrder: ['book_two_pdf'] };
    createLibraryShelves(db).saveOrder('user_two', theirs);
    db.close();
    assert.deepEqual((await call(base, 'GET', route)).body, {}, 'an account without an order says so');
    const own = { librarySort: 'custom', libraryOrder: ['book_legacy_pdf', 'book_mine_pdf'] };
    assert.deepEqual((await call(base, 'PUT', route, own)).body, own);
    assert.deepEqual((await call(base, 'GET', route)).body, own);
    for (const bad of [{}, { librarySort: 'random' }, { ...own, libraryOrder: 'book_mine_pdf' }, { ...own, libraryOrder: ['../x'] }]) {
        assert.equal((await call(base, 'PUT', route, bad)).status, 400);
    }
    assert.deepEqual((await call(base, 'GET', route)).body, own);
    const after = openLibraryStore(data);
    const shelves = createLibraryShelves(after.db);
    assert.deepEqual(shelves.order('user_two'), theirs);
    shelves.remove('user_two');
    assert.deepEqual(shelves.order('user_two'), {}, 'a deleted account leaves no order behind');
    after.db.close();
});

test('the reading list is private per account and book edits preserve membership unless requested', async t => {
    const { base, data } = await startServer(t);
    const id = 'book_legacy_pdf';
    const route = '/api/books/' + id;
    const { db, books } = openLibraryStore(data);
    books.setToRead('user_two', id, true);
    db.close();

    async function edit(url, fields) {
        const form = new FormData();
        for (const [key, value] of Object.entries(fields)) form.append(key, value);
        const response = await fetch(base + url, { method: 'PATCH', body: form });
        return { status: response.status, body: await response.json() };
    }

    assert.equal((await call(base, 'GET', route)).body.libraryToRead, false);
    assert.equal((await edit(route, { libraryToRead: 'true' })).body.libraryToRead, true);
    assert.equal((await edit(route, { title: 'Yeni ad' })).body.libraryToRead, true);
    const shelf = (await call(base, 'POST', '/api/books/shelves', { name: 'Tarih' })).body;
    assert.equal((await edit(route, { libraryShelfId: shelf.id })).body.libraryToRead, true);
    const listed = (await call(base, 'GET', '/api/books')).body.find(book => book.id === id);
    assert.equal(listed.libraryToRead, true);
    assert.equal(listed.libraryShelfId, shelf.id);
    assert.equal((await edit(route, { libraryToRead: 'invalid' })).status, 400);
    assert.equal((await edit('/api/books/book_two_pdf', { libraryToRead: 'true' })).status, 404);
    assert.equal((await edit(route, { libraryToRead: 'false' })).body.libraryToRead, false);
    assert.equal((await call(base, 'GET', route)).body.libraryShelfId, shelf.id);
    const after = openLibraryStore(data);
    try {
        assert.equal(after.books.isToRead('user_two', id), true);
    } finally {
        after.db.close();
    }
});

test('quote notes keep a source anchor without changing progress or sharing account notes', async t => {
    const { base, data } = await startServer(t);
    const uid = 'user_two';
    const { db } = openLibraryStore(data);
    const anchor = { ...position(2, 15).readerPosition, length: 12, excerpt: 'Sample quote' };
    const notes = createBookNotes(db);
    const foreign = notes.create(uid, 'book_legacy_pdf', { quote: 'Foreign', text: 'Foreign note', position: anchor });
    db.close();

    const id = 'book_legacy_pdf';
    const route = `/api/books/${id}/notes`;
    const prior = (await call(base, 'GET', `/api/books/${id}`)).body;
    assert.deepEqual((await call(base, 'GET', route)).body, []);
    const payload = { quote: 'Sample quote', text: 'Personal note', position: anchor };
    const result = await call(base, 'POST', route, payload);
    assert.equal(result.status, 201);
    assert.equal(result.body.position.locator.char, 15);
    assert.equal(result.body.position.globalPage, 3);
    assert.equal(result.body.quote, payload.quote);
    assert.equal(result.body.text, payload.text);
    assert.equal((await call(base, 'GET', route)).body[0].id, result.body.id);
    assert.deepEqual((await call(base, 'GET', `/api/books/${id}`)).body, prior);
    assert.equal((await call(base, 'POST', route, { ...payload, position: null })).status, 400);
    assert.equal((await call(base, 'POST', '/api/books/book_two_pdf/notes', payload)).status, 404);
    assert.equal((await call(base, 'GET', '/api/books/book_two_pdf/notes')).status, 404);

    const shelf = (await call(base, 'POST', '/api/books/shelves', { name: 'Fizik' })).body;
    const form = new FormData();
    form.append('libraryShelfId', shelf.id);
    const edited = await fetch(`${base}/api/books/${id}`, { method: 'PATCH', body: form });
    assert.equal(edited.status, 200);
    const other = (await call(base, 'POST', '/api/books/book_mine_pdf/notes', payload)).body;
    const library = (await call(base, 'GET', '/api/books/notes')).body;
    assert.deepEqual(library.shelves, [shelf]);
    assert.deepEqual(library.notes.map(note => [note.id, note.bookId, note.libraryBookId, note.libraryShelfId]), [
        [other.id, 'book_mine_pdf', 'book_mine_pdf', null],
        [result.body.id, id, id, shelf.id]
    ]);
    assert.equal(library.notes[1].bookTitle, prior.title);
    assert.deepEqual(library.notes[1].position, result.body.position);

    const noteRoute = route + '/' + result.body.id;
    const foreignRoute = route + '/' + foreign.id;
    const wrongBookRoute = '/api/books/book_mine_pdf/notes/' + result.body.id;
    assert.equal((await call(base, 'PATCH', noteRoute, { text: '   ' })).status, 400);
    assert.equal((await call(base, 'PATCH', noteRoute, { text: 'x'.repeat(4001) })).status, 400);
    for (const unavailable of [foreignRoute, wrongBookRoute]) {
        assert.equal((await call(base, 'PATCH', unavailable, { text: 'Changed' })).status, 404);
        assert.equal((await call(base, 'DELETE', unavailable)).status, 404);
    }
    const change = await call(base, 'PATCH', noteRoute, { text: '  Updated note  ', quote: 'Changed', position: null });
    assert.equal(change.status, 200);
    assert.deepEqual(change.body, { ...result.body, text: 'Updated note' });
    assert.deepEqual((await call(base, 'GET', route)).body, [change.body]);
    assert.equal((await call(base, 'GET', '/api/books/notes')).body.notes[1].text, 'Updated note');
    assert.equal((await call(base, 'DELETE', noteRoute)).status, 204);
    assert.deepEqual((await call(base, 'GET', route)).body, []);
    assert.deepEqual((await call(base, 'GET', '/api/books/notes')).body.notes.map(note => note.id), [other.id]);

    const after = openLibraryStore(data);
    try {
        assert.deepEqual(createBookNotes(after.db).list(uid, id), [foreign]);
    } finally {
        after.db.close();
    }
});

test('a text-layer PDF also lists the notes made in its source, not the other way round', async t => {
    const { base } = await startServer(t, { library: books => [...books, { ...books[0], id: 'book_mine_pdf_text_0001',
        editionOf: 'book_mine_pdf', editionKind: 'text-layer', fileName: 'book_mine_pdf_text_0001_text.pdf',
        bookUrl: '/uploads/book_mine_pdf_text_0001_text.pdf' }] });
    const source = '/api/books/book_mine_pdf/notes', copy = '/api/books/book_mine_pdf_text_0001/notes';
    const note = { quote: 'Sample quote', text: 'Personal note', position: { ...position(2, 15).readerPosition, length: 12, excerpt: 'Sample quote' } };
    const inSource = (await call(base, 'POST', source, note)).body;
    const inCopy = (await call(base, 'POST', copy, note)).body;
    const ids = async route => (await call(base, 'GET', route)).body.map(({ id }) => id).sort();
    assert.deepEqual(await ids(copy), [inSource.id, inCopy.id].sort());
    assert.deepEqual(await ids(source), [inSource.id]);
});

test('the TTS API works in Node without Python and DISABLE_SPEECH turns it off cleanly', async t => {
    const { base } = await startServer(t);
    assert.equal((await call(base, 'GET', '/api/runtime-config')).body.speech, true);
    const conn = await call(base, 'GET', '/api/speech/connection');
    assert.equal(conn.status, 200);
    assert.match(conn.body.url, /^wss:\/\/speech\.platform\.bing\.com\/.+&Sec-MS-GEC=/u);
    assert.ok(conn.body.expires > Date.now());
    assert.equal((await call(base, 'POST', '/api/speech', { text: '', voice: 'tr-TR-EmelNeural' })).status, 400);
    assert.equal((await call(base, 'POST', '/api/speech', { text: 'x'.repeat(2001), voice: 'tr-TR-EmelNeural' })).status, 400);

    const off = await startServer(t, { env: { DISABLE_SPEECH: 'true' } });
    assert.equal((await call(off.base, 'GET', '/api/runtime-config')).body.speech, false);
    const voices = await call(off.base, 'GET', '/api/speech/voices');
    assert.equal(voices.status, 503);
    assert.match(voices.body.error, /TTS API kapalı/u);
});

test('the read-aloud extension’s origin may ask for speech, nothing else; another site may not; with accounts it signs in', async t => {
    const extension = { Origin: 'chrome-extension://eihojopagnlgfggmnkkebbafdhmdehik' };
    const site = { Origin: 'https://news.example' };
    const speak = { text: '', voice: 'tr-TR-EmelNeural' };
    // A server without accounts: the extension's speech request is checked as the reader's own (an empty text is 400) …
    const { base } = await startServer(t);
    assert.equal((await call(base, 'POST', '/api/speech', speak, extension)).status, 400);
    // Preflight OPTIONS gets CORS headers for the extension origin, never another site; POST reflects the origin.
    const preflight = await call(base, 'OPTIONS', '/api/speech', undefined, extension);
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], extension.Origin);
    assert.match(preflight.headers['access-control-allow-methods'], /POST/);
    const sitePreflight = await call(base, 'OPTIONS', '/api/speech', undefined, site);
    assert.equal(sitePreflight.headers['access-control-allow-origin'], undefined);
    // No other route answers the extension's origin with CORS.
    assert.equal((await call(base, 'GET', '/api/books', undefined, extension)).headers['access-control-allow-origin'], undefined);
    assert.equal((await call(base, 'OPTIONS', '/api/books/book_mine_pdf', undefined, extension)).headers['access-control-allow-origin'], undefined);
    assert.equal((await call(base, 'POST', '/api/speech', speak, extension)).headers['access-control-allow-origin'], extension.Origin);
    // … a news site's page is refused before that, and the extension's origin changes no book.
    const refused = await call(base, 'POST', '/api/speech', speak, site);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /yalnız okuyucunun kendi sayfasından/u);
    assert.equal((await call(base, 'DELETE', '/api/books/book_mine_pdf', undefined, extension)).status, 403);
    assert.equal((await call(base, 'GET', '/api/books/book_mine_pdf')).status, 200);
    // READER_EXTENSION_ORIGINS replaces the extension's own id; empty, no extension may.
    const listed = await startServer(t, { env: { READER_EXTENSION_ORIGINS: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
    assert.equal((await call(listed.base, 'POST', '/api/speech', speak, { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' })).status, 400);
    assert.equal((await call(listed.base, 'POST', '/api/speech', speak, extension)).status, 403);
    const none = await startServer(t, { env: { READER_EXTENSION_ORIGINS: '' } });
    assert.equal((await call(none.base, 'POST', '/api/speech', speak, extension)).status, 403);
    // A server with accounts: no speech without a sign-in, from the extension or anywhere.
    const accounts = await startServer(t, { env: { DISABLE_AUTH: 'false', FIREBASE_PROJECT_ID: 'reader-extension-test' } });
    for (const [method, url, body] of [['GET', '/api/speech/voices'], ['GET', '/api/speech/connection'], ['POST', '/api/speech', speak]]) {
        assert.equal((await call(accounts.base, method, url, body, extension)).status, 401, `${method} ${url}`);
        assert.equal((await call(accounts.base, method, url, body)).status, 401, `${method} ${url}`);
    }
});

test('a renamed PDF renames its EPUB and text-layer PDF', async t => {
    const { base } = await startServer(t, { library: books => [...books,
        { id: 'book_mine_pdf_epub_0000abcd', userId: 'local_user', title: 'book_mine_pdf (EPUB)', fileName: 'x.epub', bookUrl: '/uploads/x.epub',
            editionOf: 'book_mine_pdf', editionKind: 'epub', addedAt: 1 },
        { id: 'book_mine_pdf_text_0000abcd', userId: 'local_user', title: 'book_mine_pdf (Metinli PDF)', fileName: 'x_text.pdf', bookUrl: '/uploads/x_text.pdf',
            editionOf: 'book_mine_pdf', editionKind: 'text-layer', addedAt: 1 }] });
    const form = new FormData();
    form.append('title', 'Ders notları');
    assert.equal((await fetch(`${base}/api/books/book_mine_pdf`, { method: 'PATCH', body: form })).status, 200);
    const titles = Object.fromEntries((await call(base, 'GET', '/api/books')).body.map(book => [book.id, book.title]));
    assert.equal(titles.book_mine_pdf_epub_0000abcd, 'Ders notları (EPUB)');
    assert.equal(titles.book_mine_pdf_text_0000abcd, 'Ders notları (Metinli PDF)');
    const derived = new FormData();
    derived.append('title', 'Kendi adı');
    assert.equal((await fetch(`${base}/api/books/book_mine_pdf_epub_0000abcd`, { method: 'PATCH', body: derived })).status, 400);
});

test('an administrator sees each account’s disk use and deletes an account with its files', async t => {
    const { base, data } = await startServer(t, { env: { ADMIN_UIDS: 'local_user' }, accounts: {
        user_two: { uid: 'user_two', email: 'two@example.test', createdAt: 1, lastSeenAt: 2, blocked: false }
    } });
    assert.equal((await call(base, 'GET', '/api/admin/me')).body.admin, true);
    const summary = (await call(base, 'GET', '/api/admin/summary')).body;
    const two = summary.accounts.find(account => account.uid === 'user_two');
    const pdfSize = (await fs.stat(path.join(root, 'tests', 'fixtures', 'typography-outline.pdf'))).size;
    assert.deepEqual([two.email, two.books, two.usage.file, two.usage.pdfCache], ['two@example.test', 1, pdfSize, 1000]);
    assert.equal(summary.ownerless.books, 1);
    assert.equal(summary.accounts.find(account => account.uid === 'local_user').admin, true);
    // Without a Firebase Admin key the panel is what it was: no Firebase accounts, a deletion stays on this server.
    assert.equal(summary.firebase, false);
    const firebaseOff = await call(base, 'GET', '/api/admin/firebase/users');
    assert.equal(firebaseOff.status, 503);
    assert.match(firebaseOff.body.error, /FIREBASE_SERVICE_ACCOUNT_FILE/u);
    assert.equal((await call(base, 'GET', '/api/admin/accounts/user_two/books')).body.books[0].usage.total, pdfSize + 1000);
    assert.equal((await call(base, 'DELETE', '/api/admin/accounts/local_user')).status, 400, 'An administrator cannot delete themselves');
    const deleted = await call(base, 'DELETE', '/api/admin/accounts/user_two');
    assert.deepEqual([deleted.status, deleted.body.deletedBooks, deleted.body.freedBytes, deleted.body.blocked, deleted.body.firebase],
        [200, 1, pdfSize + 1000, true, null]);
    await assert.rejects(fs.access(path.join(data, 'uploads', 'book_two_pdf_typography-outline.pdf')));
    await assert.rejects(fs.access(path.join(data, 'uploads', 'pdf', 'book_two_pdf')));
    const after = (await call(base, 'GET', '/api/admin/summary')).body.accounts.find(account => account.uid === 'user_two');
    assert.deepEqual([after.books, after.blocked], [0, true]);
    assert.equal((await call(base, 'POST', '/api/admin/accounts/user_two/access', { blocked: false })).body.blocked, false);
    assert.equal((await call(base, 'DELETE', '/api/admin/books/book_legacy_pdf')).status, 200, 'Ownerless books are deleted one by one');
});

test('with the server’s Firebase Admin key an administrator manages the project’s Firebase accounts', async t => {
    const server = await startServer(t, { env: { ADMIN_UIDS: 'local_user' }, firebase: {
        pageSize: 2,
        users: [
            { uid: 'local_user', email: 'local@reader.internal', createdAt: Date.UTC(2026, 0, 1), lastSignInAt: Date.UTC(2026, 9, 1), providers: ['password'] },
            { uid: 'user_two', email: 'two@example.test', createdAt: Date.UTC(2026, 1, 1), lastSignInAt: Date.UTC(2026, 9, 2), providers: ['password'] },
            { uid: 'auth_only', email: 'auth-only@example.test', createdAt: Date.UTC(2026, 2, 1), providers: ['password'], failDelete: true }
        ]
    } });
    const keyFile = path.join(server.data, 'service-account.json');
    const answers = [];
    const api = async (...args) => {
        const answer = await call(server.base, ...args);
        answers.push(JSON.stringify(answer.body));
        return answer;
    };
    assert.equal((await api('GET', '/api/admin/summary')).body.firebase, true);

    // A broken or foreign key is refused without quoting it (JSON.parse would); a fixed key is read on the next request.
    await fs.writeFile(keyFile, JSON.stringify(KEY).replace('"TEST-ONLY', 'TEST-ONLY'));
    assert.equal((await api('GET', '/api/admin/firebase/users')).status, 503);
    await fs.writeFile(keyFile, JSON.stringify({ ...KEY, project_id: 'someone-else' }));
    assert.match((await api('GET', '/api/admin/firebase/users')).body.error, /someone-else/u);
    await fs.writeFile(keyFile, JSON.stringify(KEY));
    const first = (await api('GET', '/api/admin/firebase/users')).body;
    assert.deepEqual(first.users[1], { uid: 'user_two', email: 'two@example.test', disabled: false, createdAt: Date.UTC(2026, 1, 1),
        lastSignInAt: Date.UTC(2026, 9, 2), providers: ['password'] });
    assert.deepEqual([first.users.length, first.nextPageToken], [2, '2']);
    const second = (await api('GET', '/api/admin/firebase/users?pageToken=' + first.nextPageToken)).body;
    assert.deepEqual([second.users.map(user => [user.uid, user.lastSignInAt]), second.nextPageToken], [[['auth_only', null]], null]);
    const search = async text => (await api('GET', '/api/admin/firebase/users?' + new URLSearchParams({ search: text }))).body;
    assert.deepEqual((await search('auth-only@example.test')).users.map(user => user.uid), ['auth_only']);
    assert.deepEqual((await search('user_two')).users.map(user => user.uid), ['user_two']);
    assert.deepEqual(await search('nobody@example.test'), { users: [], nextPageToken: null });

    assert.equal((await api('POST', '/api/admin/firebase/users/user_two/disabled', { disabled: true })).body.disabled, true);
    assert.equal((await api('POST', '/api/admin/firebase/users/user_two/disabled', { disabled: false })).body.disabled, false);
    assert.equal((await api('POST', '/api/admin/firebase/users/user_two/disabled', { disabled: 'yes' })).status, 400);
    assert.equal((await api('POST', '/api/admin/firebase/users/local_user/disabled', { disabled: true })).status, 400, 'Not one’s own account');
    assert.equal((await api('POST', '/api/admin/firebase/users/user_two/revoke')).status, 200);
    assert.equal((await api('POST', '/api/admin/firebase/users/nobody/revoke')).status, 404);

    // Deleting an account also deletes its Firebase account; a Firebase refusal is reported, this server's part is done.
    const deleted = (await api('DELETE', '/api/admin/accounts/user_two')).body;
    assert.deepEqual([deleted.deletedBooks, deleted.firebase], [1, { deleted: true }]);
    const refused = (await api('DELETE', '/api/admin/accounts/auth_only')).body;
    assert.deepEqual([refused.success, refused.firebase.deleted], [true, false]);
    assert.match(refused.firebase.error, /insufficient permission.*IAM/u);
    assert.deepEqual((await api('GET', '/api/admin/firebase/users')).body.users.map(user => user.uid), ['local_user', 'auth_only']);

    const calls = await server.firebaseCalls();
    assert.deepEqual(calls[0], { call: 'initializeApp', name: 'reader-admin', projectId: PROJECT,
        credential: { clientEmail: KEY.client_email, projectId: PROJECT } });
    assert.deepEqual(calls.slice(1).map(entry => [entry.call, entry.uid]),
        [['updateUser', 'user_two'], ['updateUser', 'user_two'], ['revokeRefreshTokens', 'user_two'], ['deleteUser', 'user_two']]);
    for (const text of [...answers, server.logs()]) assert.ok(!text.includes('TEST-ONLY'), 'The key stays on the server: ' + text);
});

test('only administrators reach the Firebase accounts', async t => {
    const routes = [['GET', '/api/admin/firebase/users'], ['POST', '/api/admin/firebase/users/user_two/disabled', { disabled: true }],
        ['POST', '/api/admin/firebase/users/user_two/revoke'],
        ['DELETE', '/api/admin/accounts/user_two']];
    const plain = await startServer(t, { firebase: { users: [{ uid: 'user_two', email: 'two@example.test', createdAt: 1 }] } });
    for (const [method, url, body] of routes) {
        const answer = await call(plain.base, method, url, body);
        assert.deepEqual([answer.status, answer.body.code], [403, 'admin-required'], url);
    }
    assert.deepEqual(await plain.firebaseCalls(), [], 'Nothing reached Firebase');
    const signedOut = await startServer(t, { env: { DISABLE_AUTH: 'false', FIREBASE_PROJECT_ID: PROJECT } });
    for (const [method, url, body] of routes) {
        assert.equal((await call(signedOut.base, method, url, body)).status, 401, url);
        assert.equal((await call(signedOut.base, method, url, body, { Authorization: 'Bearer not-a-token' })).status, 401, url);
    }
});

test('the admin API answers only administrators, and a closed account is turned away', async t => {
    const plain = await startServer(t);
    assert.deepEqual((await call(plain.base, 'GET', '/api/admin/me')).body, { admin: false, uid: 'local_user', email: 'local@reader.internal', mode: 'vps' });
    const denied = await call(plain.base, 'GET', '/api/admin/summary');
    assert.deepEqual([denied.status, denied.body.code], [403, 'admin-required']);
    const closed = await startServer(t, { accounts: { local_user: { uid: 'local_user', email: null, createdAt: 1, lastSeenAt: 1, blocked: true } } });
    const books = await call(closed.base, 'GET', '/api/books');
    assert.deepEqual([books.status, books.body.code], [403, 'account-disabled']);
});

test('the computer worker sees the text queue with book titles and page counts and can retry failed jobs', async t => {
    const { base } = await startServer(t);
    const worker = { Authorization: 'Bearer ' + SECRET };
    assert.equal((await call(base, 'GET', '/api/compute/queue')).status, 401);
    const enqueued = await call(base, 'POST', '/api/books/book_mine_pdf/text-layer', { tier: 'high', place: 'compute', pages: '1' });
    assert.equal(enqueued.status, 202);
    const claim = (await call(base, 'GET', '/api/compute/text-layer/jobs', undefined, worker)).body;
    assert.deepEqual(claim.pages, [1]);
    // The running job takes no more pages: page 2 waits in a job of its own.
    assert.deepEqual((await call(base, 'POST', '/api/books/book_mine_pdf/text-layer', { tier: 'high', place: 'compute', pages: '2' })).body.job.pages, [2]);
    assert.equal((await call(base, 'POST', `/api/compute/text-layer/jobs/${claim.id}/fail`, { leaseToken: claim.leaseToken, error: 'CUDA out of memory' }, worker)).status, 200);
    let queue = (await call(base, 'GET', '/api/compute/queue', undefined, worker)).body;
    assert.deepEqual(queue.books.map(book => [book.title, book.counts.pending, book.counts.failed, book.failed[0].error, book.failed[0].pages]),
        [['book_mine_pdf', 1, 1, 'CUDA out of memory', [1]]]);
    queue = (await call(base, 'POST', '/api/compute/queue/retry', {}, worker)).body;
    assert.deepEqual([queue.retried, queue.totals.pending, queue.totals.failed], [1, 2, 0]);
    assert.equal((await call(base, 'POST', '/api/books/book_two_pdf/text-layer', { tier: 'high', place: 'compute', pages: '1' })).status, 404,
        'Another account’s PDF stays private');
});
