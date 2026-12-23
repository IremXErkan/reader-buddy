'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { openLibraryStore, openDatabase } = require('./library-store');

function directory(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-library-store-'));
    t.after(() => {
        const file = path.join(dir, 'reader.db');
        if (fs.existsSync(file)) openDatabase(file).close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return dir;
}
const record = (id, userId, extra = {}) => ({ id, userId, title: id, fileName: `${id}_x.epub`, bookUrl: `/uploads/${id}_x.epub`,
    coverUrl: `/uploads/covers/${id}_cover.jpg`, toc: [{ title: 'One', link: 'a.xhtml' }], progress: 3, addedAt: 1, ...extra });

test('the store indexes books by user, url and edition and keeps tables of contents on disk', t => {
    const dir = directory(t);
    const seed = [record('book_a', 'u1'), record('book_b', undefined), record('book_c', 'u2'),
        record('book_a_epub_1', 'u1', { editionOf: 'book_a', editionKind: 'epub', toc: [] })];
    delete seed[1].userId;
    const expected = seed.map(book => ({ ...book }));
    const { db, books } = openLibraryStore(dir);
    for (const book of seed) books.add(book);
    assert.equal(books.size(), 4);
    assert.deepEqual(books.forUser('u1').map(book => book.id), ['book_a', 'book_b', 'book_a_epub_1'], 'Own and ownerless books, in library order');
    assert.deepEqual(books.forUser('u1').map(book => ({ ...book, toc: books.toc(book.id) })), [expected[0], expected[1], expected[3]]);
    assert.equal(books.get('book_a').toc, undefined, 'The table of contents is not kept in memory');
    assert.deepEqual(books.editions('book_a').map(book => book.id), ['book_a_epub_1']);
    assert.equal(books.byUrl('/uploads/covers/book_c_cover.jpg').id, 'book_c');

    // Changes persist across restarts.
    books.get('book_a').progress = 50;
    books.save(books.get('book_a'));
    db.close();
    const reopened = openLibraryStore(dir);
    assert.equal(reopened.books.size(), 4);
    assert.equal(reopened.books.get('book_a').progress, 50);
    assert.deepEqual(reopened.books.toc('book_a'), [{ title: 'One', link: 'a.xhtml' }]);
});

test('position writes of many books land in one flush; a removed book is not written back', t => {
    const dir = directory(t);
    const { books } = openLibraryStore(dir, { flushDelay: 10 });
    for (let i = 0; i < 200; i++) books.add(record(`book_${i}`, `u${i % 7}`));
    const removed = books.get('book_5');
    for (let round = 0; round < 5; round++) {
        for (let i = 0; i < 200; i++) {
            const book = books.get(`book_${i}`) || removed;
            book.progress = round;
            books.saveSoon(book);
        }
    }
    books.remove(removed);
    books.flush();
    const rows = openDatabase(path.join(dir, 'reader.db')).prepare('SELECT id, data FROM books').all();
    assert.equal(rows.length, 199);
    assert.ok(rows.every(row => JSON.parse(row.data).progress === 4));
});

test('a server killed while writing leaves a consistent database', async t => {
    const dir = directory(t);
    const writer = `
        const { openLibraryStore } = require(${JSON.stringify(path.join(__dirname, 'library-store.js'))});
        const { books } = openLibraryStore(${JSON.stringify(dir)}, { flushDelay: 1 });
        for (let i = 0; i < 2000; i++) books.add({ id: 'book_' + i, userId: 'u' + (i % 50), title: 't', progress: 0, toc: [] });
        process.stdout.write('ready\\n');
        let n = 0;
        setInterval(() => { for (let i = 0; i < 2000; i++) { const b = books.get('book_' + i); b.progress = ++n; b.pad = 'x'.repeat(i % 900); books.saveSoon(b); } }, 1);`;
    const child = spawn(process.execPath, ['-e', writer], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise(resolve => child.stdout.once('data', resolve));
    await new Promise(resolve => setTimeout(resolve, 300 + Math.random() * 300));
    child.kill('SIGKILL');
    await new Promise(resolve => child.once('exit', resolve));
    const db = openDatabase(path.join(dir, 'reader.db'));
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const { books } = openLibraryStore(dir);
    assert.equal(books.size(), 2000);
    assert.ok(books.all().every(book => Number.isInteger(book.progress)));
});

test('an idle account’s records leave memory and come back on use; a held record still counts and saves', t => {
    const dir = directory(t);
    const { books } = openLibraryStore(dir, { idleMs: 0 });
    books.add(record('book_a', 'u1'));
    books.add(record('book_b', 'u2'));
    const held = books.get('book_a');
    books.sweep();
    assert.equal(books.loaded(), 0, 'Idle accounts are dropped');
    assert.ok(books.has(held), 'A dropped record still exists');
    assert.equal(books.get('book_a'), held, 'A record something still holds comes back as the same object');
    held.progress = 77;
    books.save(held);
    books.sweep();
    assert.equal(books.get('book_a').progress, 77);
    const pending = books.get('book_b');
    pending.progress = 5;
    books.saveSoon(pending);
    books.sweep();
    assert.equal(books.get('book_b'), pending, 'A record waiting to be written stays');
    books.flush();
    books.remove(pending);
    assert.equal(books.has(pending), false);
    assert.deepEqual(books.forUser('u2'), []);
});

test('a record a long job holds is the record again after its account left memory: no change is lost between the two', t => {
    const dir = directory(t);
    const { db, books } = openLibraryStore(dir, { idleMs: 0 });
    const stored = id => JSON.parse(db.prepare('SELECT data FROM books WHERE id = ?').get(id).data);
    books.add(record('book_a', 'u1'));
    const held = books.get('book_a');           // an EPUB build or a text job keeps the record while it works
    books.sweep();
    assert.equal(books.loaded(), 0);
    const reader = books.get('book_a');         // meanwhile the account's reader opens the book
    reader.progress = 50;
    books.saveSoon(reader);
    books.flush();
    held.title = 'Renamed by the job';
    books.save(held);                           // the job finishes and writes what it holds
    assert.deepEqual([stored('book_a').progress, stored('book_a').title], [50, 'Renamed by the job'],
        'The job’s write keeps the position read meanwhile');

    // A position written through a held record after its account left memory is written, not dropped.
    books.sweep();
    held.progress = 80;
    books.saveSoon(held);
    books.flush();
    assert.equal(stored('book_a').progress, 80);
    // A deleted book is still not written back.
    books.sweep();
    const gone = books.get('book_a');
    books.remove(gone);
    gone.progress = 99;
    books.saveSoon(gone);
    books.flush();
    assert.equal(db.prepare('SELECT count(*) AS n FROM books').get().n, 0);
});

test('positions that could not be written wait for the next flush', t => {
    const dir = directory(t);
    const { db, books } = openLibraryStore(dir);
    books.add(record('book_a', 'u1'));
    db.exec('PRAGMA busy_timeout = 20');
    const other = new (require('node:sqlite').DatabaseSync)(path.join(dir, 'reader.db'));
    other.exec('BEGIN IMMEDIATE');              // another writer holds the database
    const book = books.get('book_a');
    book.progress = 42;
    books.saveSoon(book);
    assert.throws(() => books.flush(), /locked|busy/i);
    other.exec('COMMIT');
    other.close();
    books.flush();
    assert.equal(JSON.parse(db.prepare('SELECT data FROM books WHERE id = ?').get('book_a').data).progress, 42);
});

test('a position rewrites only the record’s data; a changed cover, owner or table of contents rewrites its row', t => {
    const dir = directory(t);
    const { db, books } = openLibraryStore(dir);
    const row = id => db.prepare('SELECT user_id, edition_of, book_url, cover_url, data, toc FROM books WHERE id = ?').get(id);
    books.add(record('book_a', 'u1'));
    const book = books.get('book_a');
    const before = row('book_a');
    book.progress = 61;
    book.title = 'Renamed';
    books.saveSoon(book);
    books.flush();
    assert.deepEqual({ ...row('book_a'), data: null }, { ...before, data: null }, 'Columns and contents stand');
    assert.deepEqual([JSON.parse(row('book_a').data).progress, JSON.parse(row('book_a').data).title], [61, 'Renamed']);
    book.coverUrl = '/uploads/covers/book_a_cover_2.jpg';
    books.saveSoon(book);
    books.flush();
    assert.equal(row('book_a').cover_url, '/uploads/covers/book_a_cover_2.jpg');
    assert.equal(books.byUrl('/uploads/covers/book_a_cover_2.jpg'), book);
    book.toc = [{ title: 'Two', link: 'b.xhtml' }];
    books.save(book);
    assert.deepEqual(books.toc('book_a'), [{ title: 'Two', link: 'b.xhtml' }]);
    assert.equal(JSON.parse(row('book_a').data).toc, undefined);
    // After its account left memory and came back, the record still knows its row.
    books.sweep();
    const again = openLibraryStore(dir, { idleMs: 0 }).books;
    again.sweep();
    const loaded = again.get('book_a');
    loaded.progress = 62;
    loaded.coverUrl = null;
    again.saveSoon(loaded);
    again.flush();
    assert.deepEqual([row('book_a').cover_url, JSON.parse(row('book_a').data).progress], [null, 62]);
});
