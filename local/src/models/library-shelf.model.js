'use strict';

const { randomUUID } = require('node:crypto');

function createLibraryShelves(db) {
    const list = db.prepare('SELECT id, name FROM library_shelves WHERE uid = ?');
    const byName = db.prepare('SELECT id, name FROM library_shelves WHERE uid = ? AND name_key = ?');
    const exists = db.prepare('SELECT 1 FROM library_shelves WHERE uid = ? AND id = ?');
    const insert = db.prepare('INSERT INTO library_shelves (uid, id, name, name_key) VALUES (?, ?, ?, ?) ON CONFLICT(uid, name_key) DO NOTHING');
    const members = db.prepare('SELECT book_id, shelf_id FROM library_shelf_members WHERE uid = ?');
    const member = db.prepare('SELECT shelf_id FROM library_shelf_members WHERE uid = ? AND book_id = ?');
    const assign = db.prepare(`
        INSERT INTO library_shelf_members (uid, book_id, shelf_id) VALUES (?, ?, ?)
        ON CONFLICT(uid, book_id) DO UPDATE SET shelf_id = excluded.shelf_id
    `);
    const unassign = db.prepare('DELETE FROM library_shelf_members WHERE uid = ? AND book_id = ?');
    const removeOne = db.prepare('DELETE FROM library_shelves WHERE uid = ? AND id = ?');
    const remove = db.prepare('DELETE FROM library_shelves WHERE uid = ?');
    const order = db.prepare('SELECT data FROM library_order WHERE uid = ?');
    const saveOrder = db.prepare('INSERT INTO library_order (uid, data) VALUES (?, ?) ON CONFLICT(uid) DO UPDATE SET data = excluded.data');
    const removeOrder = db.prepare('DELETE FROM library_order WHERE uid = ?');

    return {
        list: uid => list.all(uid).sort((a, b) => a.name.localeCompare(b.name, 'tr', { numeric: true })),
        has: (uid, id) => Boolean(exists.get(uid, id)),
        create(uid, name) {
            const key = name.normalize('NFKC').toLocaleLowerCase('tr');
            insert.run(uid, randomUUID(), name, key);
            return byName.get(uid, key);
        },
        memberships: uid => new Map(members.all(uid).map(row => [row.book_id, row.shelf_id])),
        membership: (uid, bookId) => member.get(uid, bookId)?.shelf_id || null,
        assign(uid, bookId, shelfId) {
            if (shelfId) assign.run(uid, bookId, shelfId);
            else unassign.run(uid, bookId);
        },
        // Memberships go with the shelf (ON DELETE CASCADE), the books stay.
        removeOne: (uid, id) => removeOne.run(uid, id).changes > 0,
        // How the account's library is sorted, and the reader's own order of the books: { librarySort, libraryOrder? }.
        order: uid => JSON.parse(order.get(uid)?.data || '{}'),
        saveOrder(uid, value) {
            saveOrder.run(uid, JSON.stringify(value));
            return value;
        },
        remove(uid) {
            remove.run(uid);
            removeOrder.run(uid);
        }
    };
}

module.exports = { createLibraryShelves };
