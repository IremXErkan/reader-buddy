'use strict';

// Book records in memory behind per-user indexes (idle accounts are evicted to keep heap small),
// persisted to DATA_DIR/reader.db with batched position writes.

const path = require('node:path');
const { openDatabase, transaction } = require('../config/database');
const { httpError } = require('../utils/http-error');
const { t } = require('../utils/locale');

const POSITION_FIELDS = ['progress', 'chapterIndex', 'pageIndex', 'readerPosition',
    'positionRevision', 'positionUpdatedAt', 'positionDevice', 'bookmark', 'finishedAt'];

function isBookVisibleTo(book, uid) {
    return Boolean(book && (!book.userId || book.userId === uid));
}

function createBookStore(db, { flushDelay = 1000, idleMs = 10 * 60 * 1000 } = {}) {
    const insert = db.prepare('INSERT INTO books (id, user_id, edition_of, book_url, cover_url, data, toc) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const update = db.prepare('UPDATE books SET user_id = ?, edition_of = ?, book_url = ?, cover_url = ?, data = ?, toc = COALESCE(?, toc) WHERE id = ?');
    const updateData = db.prepare('UPDATE books SET data = ? WHERE id = ?');
    const removeRow = db.prepare('DELETE FROM books WHERE id = ?');
    const tocOf = db.prepare('SELECT toc FROM books WHERE id = ?');
    const listToRead = db.prepare('SELECT book_id FROM library_to_read WHERE uid = ?');
    const findToRead = db.prepare('SELECT 1 FROM library_to_read WHERE uid = ? AND book_id = ?');
    const addToRead = db.prepare('INSERT INTO library_to_read (uid, book_id) VALUES (?, ?) ON CONFLICT DO NOTHING');
    const removeToRead = db.prepare('DELETE FROM library_to_read WHERE uid = ? AND book_id = ?');
    const clearToRead = db.prepare('DELETE FROM library_to_read WHERE uid = ?');

    function columns(book) {
        const { toc, ...data } = book;
        delete book.toc;
        return [book.userId || null, book.editionOf || null, book.bookUrl || null, book.coverUrl || null, JSON.stringify(data),
            toc === undefined ? null : JSON.stringify(toc || [])];
    }

    const written = new WeakMap();
    const indexed = book => `${book.userId || ''}\n${book.editionOf || ''}\n${book.bookUrl || ''}\n${book.coverUrl || ''}`;
    function write(book) {
        if (!('toc' in book) && written.get(book) === indexed(book)) return updateData.run(JSON.stringify(book), book.id);
        update.run(...columns(book), book.id);
        written.set(book, indexed(book));
    }

    const select = {
        user: db.prepare('SELECT seq, id, data FROM books WHERE user_id = ? ORDER BY seq'),
        ownerless: db.prepare('SELECT seq, id, data FROM books WHERE user_id IS NULL ORDER BY seq'),
        owner: db.prepare('SELECT user_id FROM books WHERE id = ?'),
        editions: db.prepare('SELECT id FROM books WHERE edition_of = ? ORDER BY seq'),
        url: db.prepare('SELECT id FROM books WHERE book_url = ? OR cover_url = ? LIMIT 1'),
        kind: db.prepare("SELECT id FROM books INDEXED BY books_edition_of WHERE edition_of IS NOT NULL AND json_extract(data, '$.editionKind') = ? ORDER BY seq"),
        users: db.prepare('SELECT DISTINCT user_id FROM books'),
        count: db.prepare('SELECT count(*) AS n FROM books'),
        rawSummary: db.prepare('SELECT id, user_id, book_url, cover_url, json_extract(data, \'$.fileName\') AS file_name FROM books ORDER BY seq')
    };

    const byId = new Map();
    const seqOf = new Map();
    const byUser = new Map();
    const used = new Map();
    const dropped = new Map();
    const forgotten = new FinalizationRegistry(id => { if (!dropped.get(id)?.deref()) dropped.delete(id); });
    const keyOf = book => book.userId || '';

    function index(book, seq) {
        if (!written.has(book)) written.set(book, indexed(book));
        byId.set(book.id, book);
        seqOf.set(book, seq);
        let set = byUser.get(keyOf(book));
        if (!set) byUser.set(keyOf(book), set = new Set());
        set.add(book);
    }
    function load(user) {
        used.set(user, Date.now());
        if (byUser.has(user)) return byUser.get(user);
        byUser.set(user, new Set());
        for (const row of (user ? select.user.all(user) : select.ownerless.all())) {
            if (byId.has(row.id)) continue;
            const held = dropped.get(row.id)?.deref();
            dropped.delete(row.id);
            index(held || JSON.parse(row.data), row.seq);
        }
        return byUser.get(user);
    }
    function get(id) {
        if (byId.has(id)) { used.set(keyOf(byId.get(id)), Date.now()); return byId.get(id); }
        const row = select.owner.get(id);
        if (!row) return null;
        load(row.user_id || '');
        return byId.get(id) || null;
    }
    function unindex(book) {
        if (byId.get(book.id) === book) byId.delete(book.id);
        seqOf.delete(book);
        byUser.get(keyOf(book))?.delete(book);
    }
    function current(book) {
        if (byId.get(book.id) === book) return true;
        const loaded = get(book.id);
        if (!loaded) return false;
        if (loaded !== book) {
            const seq = seqOf.get(loaded);
            unindex(loaded);
            index(book, seq);
            written.delete(book);
        }
        return true;
    }

    const dirty = new Set();
    let timer = null;
    function flush() {
        clearTimeout(timer);
        timer = null;
        if (!dirty.size) return;
        const list = [...dirty];
        dirty.clear();
        try {
            transaction(db, () => { for (const book of list) if (current(book)) write(book); });
        } catch (error) {
            for (const book of list) dirty.add(book);
            throw error;
        }
    }
    function flushSoon() {
        timer ||= setTimeout(() => {
            try { flush(); } catch (error) { console.error('reader.db yazılamadı:', error); flushSoon(); }
        }, flushDelay);
    }
    function sweep() {
        const before = Date.now() - idleMs;
        for (const [user, at] of used) {
            if (at > before || [...(byUser.get(user) || [])].some(book => dirty.has(book))) continue;
            for (const book of byUser.get(user) || []) {
                unindex(book);
                dropped.set(book.id, new WeakRef(book));
                forgotten.register(book, book.id);
            }
            byUser.delete(user);
            used.delete(user);
        }
    }
    const sweeper = setInterval(sweep, Math.min(60_000, idleMs));
    sweeper.unref();

    function visible(id, uid) {
        const book = get(id);
        return isBookVisibleTo(book, uid) ? book : null;
    }
    function requireOwned(id, uid) {
        const book = visible(id, uid);
        if (!book) throw httpError(404, t('server.noBook'));
        return book;
    }
    function positionHolder(book) {
        return (book.editionKind === 'text-layer' && get(book.editionOf)) || book;
    }
    function withPosition(book) {
        const holder = positionHolder(book);
        if (holder === book) return book;
        const copy = { ...book };
        for (const field of POSITION_FIELDS) if (Object.hasOwn(holder, field)) copy[field] = holder[field];
        return copy;
    }

    return {
        get,
        visible,
        requireOwned,
        positionHolder,
        withPosition,
        has: book => !!book && (byId.get(book.id) === book || !!select.owner.get(book.id)),
        /** Every record (administration): loads every account. */
        all() {
            for (const row of select.users.all()) load(row.user_id || '');
            return [...byId.values()].sort((a, b) => seqOf.get(a) - seqOf.get(b));
        },
        /** Lightweight SQL projection for admin summary without hydrating every user into the heap cache. */
        summaryRows() {
            return select.rawSummary.all().map(row => ({
                id: row.id,
                userId: row.user_id || null,
                bookUrl: row.book_url || null,
                coverUrl: row.cover_url || null,
                fileName: row.file_name || null
            }));
        },
        size: () => select.count.get().n,
        forUser(uid) {
            const own = [...load(uid || '')];
            const ownerless = uid ? load('') : null;
            if (!ownerless?.size) return own;
            return [...own, ...ownerless].sort((a, b) => seqOf.get(a) - seqOf.get(b));
        },
        ownedBy: uid => [...load(uid || '')],
        toRead: uid => new Set(listToRead.all(uid).map(row => row.book_id)),
        isToRead: (uid, id) => Boolean(findToRead.get(uid, id)),
        setToRead(uid, id, enabled) {
            (enabled ? addToRead : removeToRead).run(uid, id);
        },
        clearToRead: uid => clearToRead.run(uid),
        editions: id => select.editions.all(id).map(row => get(row.id)).filter(Boolean),
        byUrl(url) {
            const row = select.url.get(url, url);
            return row ? get(row.id) : null;
        },
        withKind: kind => select.kind.all(kind).map(row => get(row.id)).filter(Boolean),
        toc(id) {
            const row = tocOf.get(id);
            return row?.toc ? JSON.parse(row.toc) : [];
        },
        withToc(book) {
            return { ...book, toc: this.toc(book.id) };
        },
        add(book) {
            if (select.owner.get(book.id)) throw new Error(`Book ${book.id} already exists.`);
            load(keyOf(book));
            const [user, of, url, cover, data, toc] = columns(book);
            const { lastInsertRowid } = insert.run(book.id, user, of, url, cover, data, toc ?? '[]');
            written.set(book, indexed(book));
            index(book, Number(lastInsertRowid));
            return book;
        },
        save(book) {
            if (!current(book)) return;
            dirty.delete(book);
            write(book);
        },
        saveSoon(book) {
            dirty.add(book);
            flushSoon();
        },
        remove(book) {
            const stored = select.owner.get(book.id);
            dirty.delete(book);
            dropped.delete(book.id);
            if (byId.has(book.id)) unindex(byId.get(book.id));
            unindex(book);
            if (!stored) return false;
            removeRow.run(book.id);
            return true;
        },
        flush,
        loaded: () => byId.size,
        sweep
    };
}

function openLibraryStore(dataDir, options = {}) {
    const db = openDatabase(path.join(dataDir, 'reader.db'));
    return { db, books: createBookStore(db, options) };
}

module.exports = { createBookStore, openLibraryStore, isBookVisibleTo, POSITION_FIELDS };
