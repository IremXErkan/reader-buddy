'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { httpError } = require('../utils/http-error');
const { sendError } = require('../middleware/error.middleware');
const { t } = require('../utils/locale');

function createContentController({ books, bookContent, pdfText, layoutQueue }) {
    async function serveEpubEntry(req, res) {
        let book;
        try { book = books.requireOwned(req.params.id, req.user.uid); } catch (error) { return sendError(res, error); }
        const entryName = bookContent.normalizeEpubEntryPath(req.params[0]);
        if (!entryName) return res.status(400).json({ error: t('server.badEpubPath') });
        const archivePath = bookContent.getBookArchivePath(book);
        if (!archivePath) return res.status(404).json({ error: t('server.bookFileMissing') });

        let archive;
        try {
            const stats = await fs.promises.stat(archivePath);
            if (!stats.isFile()) return res.status(404).json({ error: t('server.bookFileMissing') });
            archive = await bookContent.epubArchives.get(archivePath, stats);
        } catch (error) {
            if (error.code === 'ENOENT') return res.status(404).json({ error: t('server.bookFileMissing') });
            console.error('EPUB arşivi açılamadı:', error.message);
            return res.status(500).json({ error: t('server.epubUnreadable') });
        }
        const entry = archive.entries.get(entryName);
        if (!entry) return res.status(404).json({ error: t('server.noEpub') });
        if (res.destroyed) return;
        res.status(200).set({
            'Content-Type': bookContent.getEpubEntryMimeType(entryName),
            'Cache-Control': 'private, no-cache',
            ETag: `"${crypto.createHash('sha1').update(`${archive.key}:${entryName}`).digest('base64url')}"`,
            'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
            'X-Content-Type-Options': 'nosniff'
        });
        if (req.fresh) return res.status(304).end();
        res.set('Content-Length', String(entry.uncompressedSize));
        if (req.method === 'HEAD') return res.end();
        archive.zip.openReadStream(entry, (streamError, stream) => {
            if (streamError) {
                if (!res.headersSent) return res.status(500).json({ error: t('server.epubFileUnreadable') });
                return res.destroy(streamError);
            }
            res.once('close', () => stream.destroy());
            stream.once('error', error => res.destroy(error));
            stream.pipe(res);
        });
    }

    async function getLayoutBundle(req, res) {
        try {
            const book = books.requireOwned(req.params.id, req.user.uid);
            const archivePath = bookContent.getBookArchivePath(book);
            if (!archivePath) throw httpError(400, t('server.badArchivePath'));
            const state = await layoutQueue.ensure({ bookId: book.id, archivePath });
            res.set('Cache-Control', 'private, no-store');
            if (state.status === 'ready') {
                res.set({
                    'Content-Type': 'application/zip',
                    'X-Reader-Source-Version': state.sourceVersion,
                    'X-Content-Type-Options': 'nosniff'
                });
                return res.sendFile(state.bundlePath);
            }
            if (state.status === 'failed') {
                return res.status(422).json({ status: state.status, sourceVersion: state.sourceVersion, error: state.error });
            }
            return res.status(202).json({ status: state.status, sourceVersion: state.sourceVersion });
        } catch (error) { sendError(res, error); }
    }

    async function getPdfDescriptor(req, res) {
        try {
            const book = books.requireOwned(req.params.id, req.user.uid);
            return res.json(await bookContent.describeBook(book));
        } catch (error) { sendError(res, error); }
    }

    async function getPdfPage(req, res) {
        try {
            const book = books.requireOwned(req.params.id, req.user.uid);
            if (!/^[1-9]\d*$/.test(req.params.page) || !Number.isSafeInteger(Number(req.params.page))) {
                throw httpError(400, t('server.badPage'));
            }
            const started = performance.now();
            const result = await pdfText.getPdfPage({
                bookId: book.id,
                pdfPath: bookContent.pdfPathFor(book),
                page: Number(req.params.page)
            });
            const took = Math.round(performance.now() - started);
            res.set('Server-Timing', `pdf-page;dur=${took}`);
            if (took > 2000) console.warn(`Yavaş PDF sayfası: ${book.id} s.${req.params.page} ${took} ms`);
            return res.json(result);
        } catch (error) { sendError(res, error); }
    }

    return { serveEpubEntry, getLayoutBundle, getPdfDescriptor, getPdfPage };
}

module.exports = { createContentController };
