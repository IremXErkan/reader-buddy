'use strict';
// SQLite model for per-user saved book/series wikis (`reader_wikis` table).

function createWikiModel(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS reader_wikis (
        uid TEXT NOT NULL,
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (uid, book_id, scope)
    )`);

    const stmtVersions = db.prepare(`
        SELECT book_id AS bookId, scope AS id,
               json_extract(data, '$.created') AS created,
               json_extract(data, '$.provider') AS provider,
               json_extract(data, '$.model') AS model,
               json_extract(data, '$.boundary') AS boundary,
               json_extract(data, '$.modular') AS modular,
               json_extract(data, '$.kind') AS kind,
               json_extract(data, '$.seriesName') AS seriesName,
               json_extract(data, '$.books') AS booksJson,
               json_extract(data, '$.fromAtlas') AS fromAtlas
        FROM reader_wikis
        WHERE uid = ?
        ORDER BY created DESC, rowid DESC
    `);
    const stmtAllData = db.prepare('SELECT book_id AS bookId, scope AS id, data FROM reader_wikis WHERE uid = ? ORDER BY rowid DESC');
    const stmtFindByLookup = db.prepare(`
        SELECT scope AS id, book_id AS bookId, data FROM reader_wikis
        WHERE uid = ? AND json_extract(data, '$.lookup') = ?
        ORDER BY rowid DESC LIMIT 1
    `);
    const stmtGet = db.prepare('SELECT scope AS id, data FROM reader_wikis WHERE uid = ? AND book_id = ? AND scope = ?');
    const stmtInsert = db.prepare('INSERT INTO reader_wikis (uid, book_id, scope, data) VALUES (?, ?, ?, ?)');
    const stmtUpsert = db.prepare('INSERT OR REPLACE INTO reader_wikis (uid, book_id, scope, data) VALUES (?, ?, ?, ?)');
    const stmtDelete = db.prepare('DELETE FROM reader_wikis WHERE uid = ? AND book_id = ? AND scope = ?');
    const stmtDeleteUser = db.prepare('DELETE FROM reader_wikis WHERE uid = ?');

    return {
        listVersions: uid => stmtVersions.all(uid),
        listAllRaw: uid => stmtAllData.all(uid),
        get: (uid, bookId, scopeId) => stmtGet.get(uid, bookId, scopeId) || null,
        findByLookup: (uid, lookup) => stmtFindByLookup.get(uid, lookup) || null,
        insert: (uid, bookId, scopeId, dataJson) => stmtInsert.run(uid, bookId, scopeId, dataJson),
        upsert: (uid, bookId, scopeId, dataJson) => stmtUpsert.run(uid, bookId, scopeId, dataJson),
        remove: (uid, bookId, scopeId) => stmtDelete.run(uid, bookId, scopeId).changes,
        forget: uid => stmtDeleteUser.run(uid)
    };
}

module.exports = { createWikiModel };
