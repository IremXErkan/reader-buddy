'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { httpError, isSafeBookId } = require('../utils/http-error');
const { writeAtomic } = require('../utils/atomic-file');
const { sendError } = require('../middleware/error.middleware');
const { t } = require('../utils/locale');

function createEditionsController({
    books,
    textLayers,
    pdfEpubs,
    bookContent,
    deleteBookRecord,
    uploadsDir
}) {
    const isPdfBook = book => typeof book.fileName === 'string' && book.fileName.toLowerCase().endsWith('.pdf');
    const epubOf = book => books.editions(book.id).find(item => item.editionKind === 'epub') || null;
    const epubBuilds = new Map();

    function sourcePdfOf(req) {
        const book = books.requireOwned(req.params.id, req.user.uid);
        const source = book.editionOf ? books.get(book.editionOf) : book;
        if (!source || !isPdfBook(source) || (book.editionOf && book.editionKind !== 'text-layer')) {
            throw httpError(400, t('server.textPdfOnly'));
        }
        if (book.editionOf && source.userId !== book.userId) throw httpError(404, t('server.noBook'));
        return source;
    }

    function publicEpub(edition) {
        if (!edition) return null;
        const { id, title, fileName, bookUrl, editionOf, editionKind, editionPages, progress, addedAt } = edition;
        return { id, title, fileName, bookUrl, editionOf, editionKind, editionPages, progress, addedAt };
    }

    async function currentEpub(book) {
        const textBook = textLayers.editionOf(book) || book;
        const pdfPath = bookContent.pdfPathFor(textBook);
        const signature = await pdfEpubs.signature({ book, textBook, pdfPath });
        let edition = epubOf(book);
        const existing = edition && bookContent.getBookArchivePath(edition);
        if (edition && edition.editionSignature === signature && existing && fs.existsSync(existing)) return edition;
        const id = edition?.id || `${book.id}_epub_${crypto.randomBytes(4).toString('hex')}`;
        if (!isSafeBookId(id) || !id.startsWith('book_')) throw httpError(400, t('server.noEpubFor'));
        const title = `${book.title} (EPUB)`;
        const built = await pdfEpubs.build({
            book, textBook, pdfPath, id, title,
            isCurrent: () => books.has(book) && books.has(textBook)
        });
        if (!books.has(book)) throw httpError(410, t('server.bookDeleted'));
        const fileName = `${id}.epub`;
        const destination = path.join(uploadsDir, fileName);
        await writeAtomic(destination, built.epub, { beforeRename: () => bookContent.epubArchives.forget(destination) });
        if (!books.has(book) || (edition && !books.has(edition))) {
            await fs.promises.rm(destination, { force: true });
            throw httpError(410, t('server.bookDeleted'));
        }
        if (!edition) {
            edition = {
                id, userId: book.userId, title, fileName, bookUrl: `/uploads/${fileName}`, coverUrl: null,
                progress: 0, chapterIndex: 0, pageIndex: 1, addedAt: Date.now(), editionOf: book.id, editionKind: 'epub'
            };
            books.add(edition);
        }
        Object.assign(edition, {
            title, toc: built.toc, editionSignature: signature,
            editionPages: { text: built.textPages, total: built.totalPages }, editionUpdatedAt: Date.now()
        });
        books.save(edition);
        bookContent.prepareBook(edition);
        return edition;
    }

    async function getTextLayerStatus(req, res) {
        try {
            const book = sourcePdfOf(req);
            res.set('Cache-Control', 'private, no-store');
            res.json({ ...await textLayers.status(book), source: await bookContent.describeBook(book), epub: publicEpub(epubOf(book)) });
        } catch (error) { sendError(res, error); }
    }

    async function requestTextLayer(req, res) {
        try {
            const book = sourcePdfOf(req);
            const body = req.body || {};
            res.set('Cache-Control', 'private, no-store');
            const result = await textLayers.request(book, {
                tier: body.tier,
                place: body.place,
                pages: body.pages,
                language: body.language,
                regenerate: body.regenerate === true
            });
            res.status(result.job ? 202 : 200).json(result);
        } catch (error) {
            if (!Number.isInteger(error.statusCode)) console.error('Text-layer request error:', error);
            sendError(res, error);
        }
    }

    function cancelTextLayerJob(req, res) {
        try { res.json(textLayers.cancel(sourcePdfOf(req), req.params.jobId || null)); }
        catch (error) { sendError(res, error); }
    }

    async function clearTextLayer(req, res) {
        try {
            const book = sourcePdfOf(req);
            await textLayers.clear(book);
            for (const edition of books.editions(book.id)) await deleteBookRecord(edition);
            res.json({ ...await textLayers.status(book), epub: null });
        } catch (error) { sendError(res, error); }
    }

    async function buildEpub(req, res) {
        try {
            const book = sourcePdfOf(req);
            let build = epubBuilds.get(book.id);
            if (!build) {
                build = currentEpub(book).finally(() => epubBuilds.delete(book.id));
                epubBuilds.set(book.id, build);
            }
            res.set('Cache-Control', 'private, no-store');
            res.json(publicEpub(await build));
        } catch (error) {
            if (!Number.isInteger(error.statusCode)) console.error('EPUB build error:', error);
            sendError(res, error);
        }
    }

    return { getTextLayerStatus, requestTextLayer, cancelTextLayerJob, clearTextLayer, buildEpub };
}

module.exports = { createEditionsController };
