'use strict';
// SQLite model for per-user library knowledge map (`library_maps`), snapshot history (`library_map_versions`),
// and cached book review notes (`library_notes`).

function createLibraryModel(db) {
    db.exec(`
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

    const stmtPutState = db.prepare('INSERT INTO library_maps (uid, state) VALUES (?, ?) ON CONFLICT(uid) DO UPDATE SET state = excluded.state');
    const stmtPutGraph = db.prepare('UPDATE library_maps SET state = ?, graph = ? WHERE uid = ?');
    const stmtGetMap = db.prepare('SELECT state, graph FROM library_maps WHERE uid = ?');
    const stmtDeleteMap = db.prepare('DELETE FROM library_maps WHERE uid = ?');
    const stmtListVersions = db.prepare('SELECT id, created, meta FROM library_map_versions WHERE uid = ? ORDER BY created DESC, id DESC');
    const stmtGetVersion = db.prepare('SELECT id, created, meta, graph FROM library_map_versions WHERE uid = ? AND id = ?');
    const stmtSaveVersion = db.prepare('INSERT OR IGNORE INTO library_map_versions (uid, id, created, meta, graph) VALUES (?, ?, ?, ?, ?)');
    const stmtAmendVersion = db.prepare('UPDATE library_map_versions SET graph = ? WHERE uid = ? AND created = ?');
    const stmtDeleteVersion = db.prepare('DELETE FROM library_map_versions WHERE uid = ? AND id = ?');
    const stmtDeleteVersions = db.prepare('DELETE FROM library_map_versions WHERE uid = ?');
    const stmtGetNote = db.prepare('SELECT data FROM library_notes WHERE uid = ? AND book_id = ? AND digest = ?');
    const stmtSaveNote = db.prepare('INSERT OR REPLACE INTO library_notes (uid, book_id, digest, data) VALUES (?, ?, ?, ?)');
    const stmtDeleteNotes = db.prepare('DELETE FROM library_notes WHERE uid = ?');

    return {
        getMap: uid => stmtGetMap.get(uid) || null,
        saveState: (uid, stateJson) => stmtPutState.run(uid, stateJson),
        saveMapAndGraph: (uid, stateJson, graphJson) => stmtPutGraph.run(stateJson, graphJson, uid),
        deleteMap: uid => stmtDeleteMap.run(uid),
        listVersions: uid => stmtListVersions.all(uid),
        getVersion: (uid, id) => stmtGetVersion.get(uid, id) || null,
        saveVersion: (uid, { id, created, metaJson, graphJson }) => stmtSaveVersion.run(uid, id, created, metaJson, graphJson),
        amendVersion: (uid, created, graphJson) => stmtAmendVersion.run(graphJson, uid, created),
        deleteVersion: (uid, id) => stmtDeleteVersion.run(uid, id).changes > 0,
        forgetVersions: uid => stmtDeleteVersions.run(uid),
        getNote: (uid, bookId, digest) => stmtGetNote.get(uid, bookId, digest)?.data || null,
        saveNote: (uid, bookId, digest, dataJson) => stmtSaveNote.run(uid, bookId, digest, dataJson),
        forget(uid) {
            stmtDeleteMap.run(uid);
            stmtDeleteVersions.run(uid);
            stmtDeleteNotes.run(uid);
        }
    };
}

module.exports = { createLibraryModel };
