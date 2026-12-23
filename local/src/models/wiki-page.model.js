'use strict';
// The written page and the picture of each wiki subject. They belong to the book and the subject's name,
// so a new map or another saved version of the wiki finds them again.

const { clean } = require('../utils/text');

/** The key of the page about the book itself; no subject's name can become this one. */
const BOOK_KEY = '#book';
const subjectKey = title => clean(String(title || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' '));

/** Under which entry of a series a title stands, `volumes` being the pages of its volumes in order. A page that goes on
 *  from another entry hands its own title on to it: where the fifth volume says "Hagrid", so may the sixth. */
function entryTitles(volumes) {
    const known = new Map();
    const entryOf = title => {
        let at = subjectKey(title);
        while (known.has(at)) at = known.get(at);
        return at;
    };
    for (const pages of volumes) for (const { title, continues } of pages.values()) {
        const own = continues && subjectKey(title);
        if (own && !known.has(own) && entryOf(continues) !== own) known.set(own, entryOf(continues));
    }
    return entryOf;
}

function createWikiPageModel(db) {
    const listPages = db.prepare('SELECT subject, data FROM reader_wiki_pages WHERE uid = ? AND book_id = ?');
    const getPage = db.prepare('SELECT data FROM reader_wiki_pages WHERE uid = ? AND book_id = ? AND subject = ?');
    const putPage = db.prepare('INSERT OR REPLACE INTO reader_wiki_pages (uid, book_id, subject, data) VALUES (?, ?, ?, ?)');
    const dropPage = db.prepare('DELETE FROM reader_wiki_pages WHERE uid = ? AND book_id = ? AND subject = ?');
    const listPictures = db.prepare('SELECT subject, created_at AS created FROM reader_wiki_pictures WHERE uid = ? AND book_id = ?');
    const getPicture = db.prepare('SELECT mime, image FROM reader_wiki_pictures WHERE uid = ? AND book_id = ? AND subject = ?');
    const putPicture = db.prepare(`INSERT OR REPLACE INTO reader_wiki_pictures (uid, book_id, subject, mime, image, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`);
    const dropPicture = db.prepare('DELETE FROM reader_wiki_pictures WHERE uid = ? AND book_id = ? AND subject = ?');
    const forget = ['reader_wiki_pages', 'reader_wiki_pictures'].map(table => db.prepare(`DELETE FROM ${table} WHERE uid = ?`));
    const forgetBook = ['reader_wiki_pages', 'reader_wiki_pictures'].map(table => db.prepare(`DELETE FROM ${table} WHERE uid = ? AND book_id = ?`));

    return {
        pages: (uid, bookId) => new Map(listPages.all(uid, bookId).map(row => [row.subject, JSON.parse(row.data)])),
        page(uid, bookId, title) {
            const row = getPage.get(uid, bookId, subjectKey(title));
            return row ? JSON.parse(row.data) : null;
        },
        savePage: (uid, bookId, title, page) => putPage.run(uid, bookId, subjectKey(title), JSON.stringify(page)),
        removePage: (uid, bookId, title) => dropPage.run(uid, bookId, subjectKey(title)).changes > 0,
        bookPage(uid, bookId) {
            const row = getPage.get(uid, bookId, BOOK_KEY);
            return row ? JSON.parse(row.data) : null;
        },
        saveBookPage: (uid, bookId, page) => putPage.run(uid, bookId, BOOK_KEY, JSON.stringify(page)),
        /** subject -> when its picture was made */
        pictures: (uid, bookId) => new Map(listPictures.all(uid, bookId).map(row => [row.subject, row.created])),
        picture: (uid, bookId, title) => getPicture.get(uid, bookId, subjectKey(title)) || null,
        savePicture(uid, bookId, title, { mime, image }) {
            const created = Date.now();
            putPicture.run(uid, bookId, subjectKey(title), mime, image, created);
            return created;
        },
        removePicture: (uid, bookId, title) => dropPicture.run(uid, bookId, subjectKey(title)).changes > 0,
        forget: uid => forget.forEach(statement => statement.run(uid)),
        forgetBook: (uid, bookId) => forgetBook.forEach(statement => statement.run(uid, bookId))
    };
}

module.exports = { createWikiPageModel, subjectKey, entryTitles };
