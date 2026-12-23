'use strict';

const { randomUUID } = require('node:crypto');

function createBookNotes(db) {
    const list = db.prepare('SELECT id, created_at, data FROM reader_book_notes WHERE uid = ? AND book_id = ? ORDER BY created_at DESC, rowid DESC');
    const listLibrary = db.prepare('SELECT id, book_id, created_at, data FROM reader_book_notes WHERE uid = ? ORDER BY created_at DESC, rowid DESC');
    const insert = db.prepare('INSERT INTO reader_book_notes (id, uid, book_id, created_at, data) VALUES (?, ?, ?, ?, ?)');
    const update = db.prepare(`
        UPDATE reader_book_notes SET data = json_set(data, '$.text', ?)
        WHERE uid = ? AND book_id = ? AND id = ?
        RETURNING id, created_at, data
    `);
    const deleteNote = db.prepare('DELETE FROM reader_book_notes WHERE uid = ? AND book_id = ? AND id = ?');
    const remove = db.prepare('DELETE FROM reader_book_notes WHERE uid = ?');

    function deserialize(row) {
        return { ...JSON.parse(row.data), id: row.id, createdAt: row.created_at };
    }

    return {
        list: (uid, bookId) => list.all(uid, bookId).map(deserialize),
        listLibrary: uid => listLibrary.all(uid).map(row => ({ ...deserialize(row), bookId: row.book_id })),
        create(uid, bookId, note) {
            const id = randomUUID();
            const createdAt = Date.now();
            insert.run(id, uid, bookId, createdAt, JSON.stringify(note));
            return { ...note, id, createdAt };
        },
        update(uid, bookId, id, text) {
            const row = update.get(text, uid, bookId, id);
            return row ? deserialize(row) : null;
        },
        deleteNote: (uid, bookId, id) => deleteNote.run(uid, bookId, id).changes > 0,
        remove: uid => remove.run(uid)
    };
}

module.exports = { createBookNotes };
