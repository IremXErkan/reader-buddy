'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { transaction } = require('../config/database');
const { httpError } = require('../utils/http-error');
const { sendError } = require('../middleware/error.middleware');
const positionRules = require('../../../reader-core/reader-position.js');
const { cleanSettings } = require('../../../reader-core/reader-device.js');
const { LIBRARY_BOOK_TYPES, canClassifyLibraryBook, classifyLibraryUpload } = require('../../../reader-core/book-metadata.js');
const { t } = require('../utils/locale');

const BOOK_FILE = /\.(?:epub|pdf|html?|htmlz|zip)$/i;
const validNoteText = value => typeof value === 'string' && value.trim() && value.length <= 4000;

function removeTemporaryUploads(req) {
    for (const file of Object.values(req.files || {}).flat()) {
        fs.promises.rm(file.path, { force: true }).catch(() => {});
    }
}

function parseToc(value) {
    if (value === undefined || value === '') return [];
    let toc;
    try { toc = JSON.parse(value); } catch { toc = null; }
    if (!Array.isArray(toc) || toc.length > 10000 || toc.some(item => !item || typeof item.title !== 'string' || typeof item.link !== 'string')) {
        throw httpError(400, t('server.badToc'));
    }
    return toc.map(({ title, link }) => ({ title, link }));
}

function createBooksController({
    db,
    books,
    accounts,
    libraryShelves,
    bookNotes,
    uploadsDir,
    coversDir,
    bookContent,
    deleteBookRecord,
    onBookAdded = null
}) {
    const classifyingOwners = new Set();

    async function serveProtectedUpload(req, res) {
        try {
            const relative = req.params[0];
            if (!relative || relative.includes('\\') || relative.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) {
                return res.status(404).json({ error: t('server.noFile') });
            }
            const url = '/uploads/' + relative;
            const generated = relative.match(/^pdf\/([A-Za-z0-9_-]{1,128})\/page-[1-9]\d*-v[1-9]\d*-native(?:-region-[1-9]\d*)?\.png$/);
            const found = generated ? books.get(generated[1]) : books.byUrl(url);
            const book = found && (!found.userId || found.userId === req.user.uid) ? found : null;
            if (!book) return res.status(404).json({ error: t('server.noFile') });
            const filename = path.join(uploadsDir, relative);
            const real = await fs.promises.realpath(filename);
            if (real !== filename || !(await fs.promises.lstat(filename)).isFile()) {
                return res.status(404).json({ error: t('server.noFile') });
            }
            res.set('Cache-Control', book.coverUrl === url ? 'private, max-age=2592000, immutable' : 'private, no-cache');
            return res.sendFile(filename);
        } catch (error) {
            if (error.code === 'ENOENT') return res.status(404).json({ error: t('server.noFile') });
            sendError(res, error);
        }
    }

    function listBooks(req, res) {
        const uid = req.user.uid;
        const memberships = libraryShelves.memberships(uid);
        const toRead = books.toRead(uid);
        res.json(books.forUser(uid).map(book => ({
            ...books.withPosition(book), toc: books.toc(book.id),
            libraryShelfId: memberships.get(book.id) || null,
            libraryToRead: toRead.has(book.id)
        })));
    }

    function listShelves(req, res) {
        res.set('Cache-Control', 'private, no-store');
        res.json(libraryShelves.list(req.user.uid));
    }

    function createShelf(req, res) {
        try {
            const name = typeof req.body?.name === 'string' ? req.body.name.replace(/\s+/gu, ' ').trim() : '';
            if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
                throw httpError(400, t('server.shelfName'));
            }
            res.json(libraryShelves.create(req.user.uid, name));
        } catch (error) {
            sendError(res, error);
        }
    }

    function deleteShelf(req, res) {
        if (!libraryShelves.removeOne(req.user.uid, req.params.shelfId)) return sendError(res, httpError(404, t('server.noShelf')));
        res.json({ ok: true });
    }

    function getOrder(req, res) {
        res.set('Cache-Control', 'private, no-store');
        res.json(libraryShelves.order(req.user.uid));
    }

    function updateOrder(req, res) {
        const { librarySort, libraryOrder } = cleanSettings(req.body);
        if (!librarySort || (req.body.libraryOrder !== undefined && !libraryOrder)) return sendError(res, httpError(400, t('server.badOrder')));
        res.json(libraryShelves.saveOrder(req.user.uid, { librarySort, libraryOrder }));
    }

    async function classifyLibrary(req, res) {
        const owner = req.user.uid;
        if (classifyingOwners.has(owner)) return sendError(res, httpError(409, t('server.classifyBusy')));
        const abort = new AbortController();
        const disconnect = () => abort.abort();
        res.once('close', disconnect);
        classifyingOwners.add(owner);
        const eligible = () => books.forUser(owner).filter(book => canClassifyLibraryBook(book, owner));
        let classified = 0;
        try {
            for (const book of eligible().slice(0, 12)) {
                abort.signal.throwIfAborted();
                if (!canClassifyLibraryBook(book, owner)) continue;
                const { id, title, fileName } = book;
                const headings = books.toc(id).slice(0, 24).map(entry => entry.title);
                const type = await bookContent.classifyLibraryBook(book, headings, abort.signal);
                abort.signal.throwIfAborted();
                const current = books.get(id);
                if (!canClassifyLibraryBook(current, owner) || current.title !== title || current.fileName !== fileName) continue;
                current.libraryType = type;
                try {
                    books.save(current);
                } catch (error) {
                    delete current.libraryType;
                    throw error;
                }
                classified++;
            }
            res.json({ classified, remaining: eligible().length });
        } catch (error) {
            if (!abort.signal.aborted) sendError(res, error);
        } finally {
            classifyingOwners.delete(owner);
            res.off('close', disconnect);
        }
    }

    async function createBook(req, res) {
        const placed = [];
        try {
            const bookFile = req.files?.bookFile?.[0];
            const coverFile = req.files?.coverBlob?.[0];
            if (!bookFile) throw httpError(400, t('server.noBookFile'));
            const fileName = String(req.body.fileName || bookFile.originalname || '');
            if (!BOOK_FILE.test(fileName)) throw httpError(415, t('server.badFormat'));
            const originalFileName = String(req.body.originalFileName || fileName)
                .split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f]/g, '').slice(-1000);
            const toc = parseToc(req.body.toc);
            const title = String(req.body.title || '').trim().slice(0, 1000) || t('server.unknownBook');
            const libraryType = req.body.libraryType ?? classifyLibraryUpload({ fileName, title, headings: toc.slice(0, 24).map(entry => entry.title) });
            if (!LIBRARY_BOOK_TYPES.includes(libraryType)) throw httpError(400, t('server.badType'));
            const id = `book_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
            const safeFileName = id + '_' + fileName.replace(/[^a-zA-Z0-9.\-]/g, '_').slice(-160);
            const bookPath = path.join(uploadsDir, safeFileName);
            await fs.promises.rename(bookFile.path, bookPath);
            placed.push(bookPath);

            let coverUrl = null;
            if (coverFile) {
                const coverFileName = id + '_cover.jpg';
                const coverPath = path.join(coversDir, coverFileName);
                await fs.promises.rename(coverFile.path, coverPath);
                placed.push(coverPath);
                coverUrl = `/uploads/covers/${coverFileName}`;
            }

            const newBook = {
                id,
                userId: req.user.uid,
                title,
                libraryType,
                fileName: safeFileName,
                originalFileName,
                bookUrl: `/uploads/${safeFileName}`,
                coverUrl,
                toc,
                progress: 0,
                chapterIndex: 0,
                pageIndex: 1,
                addedAt: Date.now()
            };

            if (accounts.isBlocked(req.user.uid)) throw httpError(403, t('server.accountClosed'));
            books.add(newBook);
            bookContent.prepareBook(newBook);
            onBookAdded?.(req);
            res.json({ success: true, book: { ...newBook, toc } });
        } catch (error) {
            removeTemporaryUploads(req);
            for (const file of placed) fs.promises.rm(file, { force: true }).catch(() => {});
            if (!Number.isInteger(error.statusCode)) console.error('Upload error:', error);
            sendError(res, Number.isInteger(error.statusCode) ? error : httpError(500, t('server.uploadFailed')));
        }
    }

    async function updateBook(req, res) {
        let placed = null;
        try {
            const book = books.requireOwned(req.params.id, req.user.uid);
            if (book.editionOf) throw httpError(400, t('server.editionName'));
            if (req.files?.bookFile) throw httpError(400, t('server.fileFixed'));
            const title = String(req.body.title ?? book.title).trim().slice(0, 1000);
            if (!title) throw httpError(400, t('server.noTitle'));
            const libraryType = req.body.libraryType;
            if (libraryType !== undefined && libraryType !== '' && !LIBRARY_BOOK_TYPES.includes(libraryType)) {
                throw httpError(400, t('server.badType'));
            }
            const shelfId = req.body.libraryShelfId;
            if (shelfId !== undefined && shelfId !== '' &&
                (typeof shelfId !== 'string' || !libraryShelves.has(req.user.uid, shelfId))) {
                throw httpError(404, t('server.noShelf'));
            }
            const toRead = req.body.libraryToRead;
            if (toRead !== undefined && toRead !== 'true' && toRead !== 'false') {
                throw httpError(400, t('server.badToRead'));
            }
            const coverFile = req.files?.coverBlob?.[0];
            let coverUrl = book.coverUrl;
            if (coverFile) {
                const handle = await fs.promises.open(coverFile.path, 'r');
                const head = Buffer.alloc(3);
                try { await handle.read(head, 0, 3, 0); } finally { await handle.close(); }
                if (!head.equals(Buffer.from([0xff, 0xd8, 0xff]))) throw httpError(415, t('server.coverJpeg'));
                const coverFileName = `${book.id}_cover_${Date.now()}.jpg`;
                placed = path.join(coversDir, coverFileName);
                await fs.promises.mkdir(coversDir, { recursive: true });
                await fs.promises.rename(coverFile.path, placed);
                coverUrl = `/uploads/covers/${coverFileName}`;
            } else if (req.body.removeCover === 'true') {
                coverUrl = null;
            }
            const editions = books.editions(book.id);
            const before = [book, ...editions].map(item => [item, item.title]);
            const previousCover = book.coverUrl;
            const previousType = book.libraryType;
            book.title = title;
            book.coverUrl = coverUrl;
            if (libraryType) book.libraryType = libraryType;
            else if (libraryType === '') book.libraryType = null;
            for (const edition of editions) {
                edition.title = `${title} (${edition.editionKind === 'epub' ? 'EPUB' : 'Metinli PDF'})`;
            }
            try {
                transaction(db, () => {
                    if (shelfId !== undefined) libraryShelves.assign(req.user.uid, book.id, shelfId);
                    if (toRead !== undefined) books.setToRead(req.user.uid, book.id, toRead === 'true');
                    for (const item of [book, ...editions]) books.save(item);
                });
            } catch (error) {
                for (const [item, oldTitle] of before) item.title = oldTitle;
                book.coverUrl = previousCover;
                if (previousType === undefined) delete book.libraryType;
                else book.libraryType = previousType;
                throw error;
            }
            placed = null;
            const oldCover = typeof previousCover === 'string' && previousCover.startsWith('/uploads/covers/')
                ? path.basename(previousCover)
                : null;
            if (oldCover && previousCover !== coverUrl && oldCover.startsWith(`${book.id}_cover`)) {
                fs.promises.rm(path.join(coversDir, oldCover), { force: true }).catch(() => {});
            }
            res.json({
                ...books.withToc(book),
                libraryShelfId: libraryShelves.membership(req.user.uid, book.id),
                libraryToRead: books.isToRead(req.user.uid, book.id)
            });
        } catch (error) {
            removeTemporaryUploads(req);
            if (placed) fs.promises.rm(placed, { force: true }).catch(() => {});
            sendError(res, error);
        }
    }

    function getBook(req, res) {
        try {
            res.set('Cache-Control', 'private, no-store');
            const book = books.requireOwned(req.params.id, req.user.uid);
            res.json({
                ...books.withPosition(book), toc: books.toc(req.params.id),
                libraryShelfId: libraryShelves.membership(req.user.uid, book.id),
                libraryToRead: books.isToRead(req.user.uid, book.id)
            });
        } catch (error) { sendError(res, error); }
    }

    function listLibraryNotes(req, res) {
        try {
            const uid = req.user.uid;
            const shelves = libraryShelves.list(uid);
            const memberships = libraryShelves.memberships(uid);
            const notes = [];
            for (const note of bookNotes.listLibrary(uid)) {
                const book = books.visible(note.bookId, uid);
                if (!book) continue;
                const libraryBook = (book.editionOf && books.visible(book.editionOf, uid)) || book;
                notes.push({
                    ...note,
                    libraryBookId: libraryBook.id,
                    bookTitle: libraryBook.title,
                    libraryShelfId: memberships.get(libraryBook.id) || null
                });
            }
            res.set('Cache-Control', 'private, no-store');
            res.json({ notes, shelves });
        } catch (error) {
            sendError(res, error);
        }
    }

    function listNotes(req, res) {
        try {
            const book = books.requireOwned(req.params.id, req.user.uid);
            res.set('Cache-Control', 'private, no-store');
            // A PDF opens as its text-layer PDF once it has one: the notes made in the source before that stay in view.
            const source = books.positionHolder(book);
            const notes = [book, ...(source === book ? [] : [source])].flatMap(({ id }) => bookNotes.list(req.user.uid, id));
            res.json(notes.sort((a, b) => b.createdAt - a.createdAt));
        } catch (error) {
            sendError(res, error);
        }
    }

    function createNote(req, res) {
        try {
            const book = books.requireOwned(req.params.id, req.user.uid);
            const { quote, text, position } = req.body || {};
            if (!validNoteText(quote) || !validNoteText(text)) {
                throw httpError(400, t('server.noteLength'));
            }
            let anchor;
            try { anchor = positionRules.cleanBookmark(position); }
            catch { throw httpError(400, t('server.notePosition')); }
            if (!anchor || anchor.anchor.char !== anchor.locator.char) throw httpError(400, t('server.notePosition'));
            res.status(201).json(bookNotes.create(req.user.uid, book.id, {
                quote: quote.trim(), text: text.trim(), position: anchor
            }));
        } catch (error) {
            sendError(res, error);
        }
    }

    function updateNote(req, res) {
        try {
            const uid = req.user.uid;
            const book = books.requireOwned(req.params.id, uid);
            const text = req.body?.text;
            if (!validNoteText(text)) throw httpError(400, t('server.noteText'));
            const note = bookNotes.update(uid, book.id, req.params.noteId, text.trim());
            if (!note) throw httpError(404, t('server.noNote'));
            res.json(note);
        } catch (error) {
            sendError(res, error);
        }
    }

    function deleteNote(req, res) {
        try {
            const uid = req.user.uid;
            const book = books.requireOwned(req.params.id, uid);
            if (!bookNotes.deleteNote(uid, book.id, req.params.noteId)) throw httpError(404, t('server.noNote'));
            res.sendStatus(204);
        } catch (error) {
            sendError(res, error);
        }
    }

    function updateProgress(req, res) {
        try {
            const book = books.positionHolder(books.requireOwned(req.params.id, req.user.uid));
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            if (Object.hasOwn(body, 'readerPosition') && body.readerPosition !== null &&
                (typeof body.readerPosition !== 'object' || Array.isArray(body.readerPosition))) {
                throw httpError(400, t('server.badPosition'));
            }
            const sync = positionRules.cleanSync(body.sync);
            if (!sync) throw httpError(400, t('server.badSync'));
            if (!positionRules.progressVerdict(book, body, sync).accept) {
                return res.status(409).json({
                    error: t('server.newerElsewhere'),
                    code: 'position-conflict',
                    position: positionRules.storedPosition(book)
                });
            }
            for (const field of ['progress', 'chapterIndex', 'pageIndex']) {
                if (body[field] !== undefined) book[field] = body[field];
            }
            if (body.readerPosition !== undefined) {
                book.readerPosition = body.readerPosition === null ? null : { ...body.readerPosition };
            }
            book.positionRevision = positionRules.positionRevision(book) + 1;
            book.positionUpdatedAt = Date.now();
            book.positionDevice = sync.device || null;
            books.saveSoon(book);
            res.json({ success: true, revision: book.positionRevision, updatedAt: book.positionUpdatedAt });
        } catch (error) { sendError(res, error); }
    }

    /** The book is as one never opened. Its notes and its bookmark stay. The revision goes on, so that a device that
     *  still shows the old place is told apart. */
    function resetProgress(req, res) {
        try {
            const book = books.positionHolder(books.requireOwned(req.params.id, req.user.uid));
            Object.assign(book, {
                progress: 0, chapterIndex: 0, pageIndex: 1, readerPosition: null,
                positionRevision: positionRules.positionRevision(book) + 1
            });
            for (const field of ['positionUpdatedAt', 'positionDevice', 'finishedAt']) delete book[field];
            books.save(book);
            res.json({ position: positionRules.storedPosition(book) });
        } catch (error) { sendError(res, error); }
    }

    /** What the reader says about whole books: `finished` they have read, `unfinished` they have not. A series is marked in
     *  one go, for only together do the marks say how far they are. */
    function updateFinished(req, res) {
        try {
            const { finished = [], unfinished = [] } = req.body && typeof req.body === 'object' ? req.body : {};
            const ids = [finished, unfinished].flat();
            if (![finished, unfinished].every(Array.isArray) || !ids.length || ids.length > 300 || ids.some(id => typeof id !== 'string')) {
                throw httpError(400, t('server.badBookList'));
            }
            const holders = list => list.map(id => books.positionHolder(books.requireOwned(id, req.user.uid)));
            const [read, unread] = [holders(finished), holders(unfinished)], finishedAt = Date.now();
            for (const book of read) book.finishedAt = finishedAt;
            for (const book of unread) delete book.finishedAt;
            for (const book of [...read, ...unread]) books.save(book);
            res.json({ finishedAt });
        } catch (error) { sendError(res, error); }
    }

    function updateBookmark(req, res) {
        try {
            const book = books.positionHolder(books.requireOwned(req.params.id, req.user.uid));
            if (!req.body || !Object.hasOwn(req.body, 'bookmark')) throw httpError(400, t('server.noBookmark'));
            let bookmark;
            try { bookmark = positionRules.cleanBookmark(req.body.bookmark); }
            catch (error) { throw httpError(400, error.message); }
            if (bookmark) book.bookmark = bookmark;
            else delete book.bookmark;
            books.saveSoon(book);
            res.json({ success: true, bookmark: book.bookmark ?? null });
        } catch (error) { sendError(res, error); }
    }

    async function deleteBook(req, res) {
        const book = books.visible(req.params.id, req.user.uid);
        if (!book) return res.status(404).json({ error: t('server.noBook') });
        try { await deleteBookRecord(book); } catch (error) {
            console.error('Book deletion error:', error);
            return res.status(500).json({ error: t('server.deleteFailed') });
        }
        return res.json({ success: true });
    }

    return {
        serveProtectedUpload,
        listBooks,
        listShelves,
        createShelf,
        deleteShelf,
        getOrder,
        updateOrder,
        classifyLibrary,
        createBook,
        updateBook,
        getBook,
        listLibraryNotes,
        listNotes,
        createNote,
        updateNote,
        deleteNote,
        updateProgress,
        resetProgress,
        updateFinished,
        updateBookmark,
        deleteBook
    };
}

module.exports = { createBooksController, removeTemporaryUploads };
