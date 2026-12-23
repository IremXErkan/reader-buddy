'use strict';

// Single SQLite database connection (DATA_DIR/reader.db, WAL mode) and centralized
// schema migrations for every Reader subsystem (books, accounts, OCR jobs/usage,
// persistent AI chats, book wikis, and library maps/notes).

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');

const SCHEMA_VERSION = 5;
const databases = new Map();

function migrate(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS books (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            id TEXT NOT NULL UNIQUE,
            user_id TEXT,
            edition_of TEXT,
            book_url TEXT,
            cover_url TEXT,
            data TEXT NOT NULL,
            toc TEXT
        );
        CREATE INDEX IF NOT EXISTS books_user ON books(user_id);
        CREATE INDEX IF NOT EXISTS books_edition_of ON books(edition_of);
        CREATE INDEX IF NOT EXISTS books_book_url ON books(book_url);
        CREATE INDEX IF NOT EXISTS books_cover_url ON books(cover_url);

        CREATE TABLE IF NOT EXISTS accounts (uid TEXT PRIMARY KEY, data TEXT NOT NULL);

        CREATE TABLE IF NOT EXISTS library_shelves (
            uid TEXT NOT NULL,
            id TEXT NOT NULL,
            name TEXT NOT NULL,
            name_key TEXT NOT NULL,
            PRIMARY KEY (uid, id),
            UNIQUE (uid, name_key)
        );

        CREATE TABLE IF NOT EXISTS library_shelf_members (
            uid TEXT NOT NULL,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            shelf_id TEXT NOT NULL,
            PRIMARY KEY (uid, book_id),
            FOREIGN KEY (uid, shelf_id) REFERENCES library_shelves(uid, id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS library_shelf_members_book ON library_shelf_members(book_id);
        CREATE INDEX IF NOT EXISTS library_shelf_members_shelf ON library_shelf_members(uid, shelf_id);

        CREATE TABLE IF NOT EXISTS library_order (uid TEXT PRIMARY KEY, data TEXT NOT NULL);

        CREATE TABLE IF NOT EXISTS library_to_read (
            uid TEXT NOT NULL,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            PRIMARY KEY (uid, book_id)
        );
        CREATE INDEX IF NOT EXISTS library_to_read_book ON library_to_read(book_id);

        CREATE TABLE IF NOT EXISTS reader_book_notes (
            id TEXT PRIMARY KEY,
            uid TEXT NOT NULL,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS reader_book_notes_owner_book ON reader_book_notes(uid, book_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS reader_book_notes_book ON reader_book_notes(book_id);

        CREATE TABLE IF NOT EXISTS text_layer_usage (
            user_id TEXT NOT NULL,
            month TEXT NOT NULL,
            tier TEXT NOT NULL,
            mode TEXT NOT NULL,
            pages INTEGER NOT NULL,
            PRIMARY KEY (user_id, month, tier, mode)
        );

        CREATE TABLE IF NOT EXISTS text_layer_jobs (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            id TEXT NOT NULL UNIQUE,
            book_id TEXT NOT NULL,
            mode TEXT NOT NULL,
            status TEXT NOT NULL,
            data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS text_layer_jobs_book ON text_layer_jobs(book_id, seq);
        CREATE INDEX IF NOT EXISTS text_layer_jobs_mode_status ON text_layer_jobs(mode, status, seq);

        CREATE TABLE IF NOT EXISTS reader_chats (
            id TEXT PRIMARY KEY,
            uid TEXT NOT NULL,
            title TEXT NOT NULL,
            book_id TEXT,
            provider TEXT NOT NULL DEFAULT 'gemini',
            model TEXT,
            scope_mode TEXT NOT NULL DEFAULT 'auto',
            scope_books TEXT,
            spoiler_mode TEXT NOT NULL DEFAULT 'reading',
            character_id TEXT,
            summary TEXT NOT NULL DEFAULT '',
            summarized_until_seq INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS reader_chats_uid ON reader_chats(uid, updated_at DESC);

        CREATE TABLE IF NOT EXISTS reader_chat_messages (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_id TEXT NOT NULL REFERENCES reader_chats(id) ON DELETE CASCADE,
            role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
            content TEXT NOT NULL,
            book_id TEXT,
            page INTEGER,
            section TEXT,
            sources TEXT,
            provider TEXT,
            model TEXT,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS reader_chat_messages_chat ON reader_chat_messages(chat_id, seq);

        CREATE TABLE IF NOT EXISTS reader_characters (
            id TEXT PRIMARY KEY,
            uid TEXT NOT NULL,
            scope TEXT NOT NULL,
            name TEXT NOT NULL,
            gender TEXT,
            voice TEXT,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS reader_characters_uid ON reader_characters(uid);

        CREATE TABLE IF NOT EXISTS reader_character_art (
            character_id TEXT NOT NULL REFERENCES reader_characters(id) ON DELETE CASCADE,
            style TEXT NOT NULL,
            mime TEXT NOT NULL,
            idle BLOB NOT NULL,
            talk BLOB NOT NULL,
            blink BLOB NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (character_id, style)
        );

        CREATE TABLE IF NOT EXISTS reader_wikis (
            uid TEXT NOT NULL,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            scope TEXT NOT NULL,
            data TEXT NOT NULL,
            PRIMARY KEY (uid, book_id, scope)
        );

        CREATE TABLE IF NOT EXISTS reader_wiki_pages (
            uid TEXT NOT NULL,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            subject TEXT NOT NULL,
            data TEXT NOT NULL,
            PRIMARY KEY (uid, book_id, subject)
        );

        CREATE TABLE IF NOT EXISTS reader_wiki_pictures (
            uid TEXT NOT NULL,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            subject TEXT NOT NULL,
            mime TEXT NOT NULL,
            image BLOB NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (uid, book_id, subject)
        );

        CREATE TABLE IF NOT EXISTS library_maps (
            uid TEXT PRIMARY KEY,
            state TEXT NOT NULL,
            graph TEXT
        );

        CREATE TABLE IF NOT EXISTS library_map_versions (
            uid TEXT NOT NULL,
            id TEXT NOT NULL,
            created INTEGER NOT NULL,
            meta TEXT NOT NULL,
            graph TEXT NOT NULL,
            PRIMARY KEY (uid, id)
        );
        CREATE INDEX IF NOT EXISTS idx_library_map_versions_uid_created ON library_map_versions (uid, created DESC);

        CREATE TABLE IF NOT EXISTS library_notes (
            uid TEXT NOT NULL,
            book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
            digest TEXT NOT NULL,
            data TEXT NOT NULL,
            PRIMARY KEY (uid, book_id, digest)
        );
    `);
    // Chats from before version 4 were all with the book assistant.
    if (!db.prepare('PRAGMA table_info(reader_chats)').all().some(column => column.name === 'character_id')) {
        db.exec('ALTER TABLE reader_chats ADD COLUMN character_id TEXT');
    }
    const current = db.prepare('PRAGMA user_version').get()?.user_version || 0;
    if (current < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

/** One connection per database file, shared by every store. */
function openDatabase(file) {
    if (file !== ':memory:') file = path.resolve(file);
    let db = databases.get(file);
    try { db?.exec('SELECT 1'); if (db) return db; } catch { /* Closed: open it again. */ }
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    db = new DatabaseSync(file);
    // The write-ahead log is copied into the database (and synced) by a worker thread, not by whichever commit
    // reaches 1000 pages: on the VPS disk that copy held the server for tens of milliseconds.
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;
        PRAGMA wal_autocheckpoint = ${file === ':memory:' ? 1000 : 0};`);
    migrate(db);
    if (file !== ':memory:') {
        databases.set(file, db);
        const checkpoints = new Worker(`const { workerData } = require('node:worker_threads');
            const db = new (require('node:sqlite').DatabaseSync)(workerData);
            db.exec('PRAGMA busy_timeout = 5000');
            setInterval(() => { try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch (error) { console.warn('reader.db checkpoint:', error.message); } }, 5000);`,
            { eval: true, workerData: file });
        let closed = false;
        checkpoints.unref();
        checkpoints.on('error', error => { if (!closed) console.error('reader.db checkpoint worker:', error); });
        const close = db.close.bind(db);
        db.close = () => {
            closed = true;
            if (databases.get(file) === db) databases.delete(file);
            void checkpoints.terminate();
            return close();
        };
    }
    return db;
}

function transaction(db, work) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = work();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

/** A consistent copy of reader.db (the deploy backs it up before restarting the server). */
function backup(dataDir, destination) {
    const db = openDatabase(path.join(dataDir, 'reader.db'));
    db.prepare('VACUUM INTO ?').run(path.resolve(destination));
}

module.exports = { openDatabase, transaction, backup, migrate, SCHEMA_VERSION };
