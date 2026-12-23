'use strict';

const express = require('express');
const multer = require('multer');
const crypto = require('node:crypto');
const { AsyncResource } = require('node:async_hooks');
const { httpError } = require('../utils/http-error');
const { sendError } = require('../middleware/error.middleware');
const { removeTemporaryUploads } = require('../controllers/books.controller');
const { t } = require('../utils/locale');

function createBooksRouter({ mode, uploadsDir, maxUploadMb, auth, limits, controller }) {
    const router = express.Router();
    const upload = multer({
        storage: multer.diskStorage({
            destination: uploadsDir,
            filename: (req, file, callback) => callback(null, `.upload-${crypto.randomUUID()}`)
        }),
        limits: { fileSize: maxUploadMb * 1024 * 1024, files: 2, fields: 8, fieldSize: 2 * 1024 * 1024 }
    }).fields([{ name: 'bookFile', maxCount: 1 }, { name: 'coverBlob', maxCount: 1 }]);

    function receiveUpload(req, res, next) {
        // The form's stream calls back outside the request's context, which holds its language.
        upload(req, res, AsyncResource.bind(error => {
            if (!error) return next();
            removeTemporaryUploads(req);
            sendError(res, error.code === 'LIMIT_FILE_SIZE'
                ? httpError(413, t('server.bookTooBig', { size: maxUploadMb }))
                : error instanceof multer.MulterError
                    ? httpError(400, t('server.badUpload'))
                    : error);
        }));
    }

    if (mode === 'vps') {
        router.get('/uploads/*', auth.requireAssetAuth, controller.serveProtectedUpload);
    }

    router.get('/api/books', auth.requireAuth, controller.listBooks);
    router.post('/api/books', auth.requireAuth, limits.upload.middleware, receiveUpload, controller.createBook);
    router.post('/api/books/classify', auth.requireAuth, limits.libraryClassify.middleware, controller.classifyLibrary);
    router.get('/api/books/shelves', auth.requireAuth, controller.listShelves);
    router.post('/api/books/shelves', auth.requireAuth, limits.libraryClassify.middleware, controller.createShelf);
    router.delete('/api/books/shelves/:shelfId', auth.requireAuth, controller.deleteShelf);
    router.get('/api/books/order', auth.requireAuth, controller.getOrder);
    router.put('/api/books/order', auth.requireAuth, controller.updateOrder);
    router.get('/api/books/notes', auth.requireAuth, controller.listLibraryNotes);
    router.put('/api/books/finished', auth.requireAuth, controller.updateFinished);
    router.get('/api/books/:id', auth.requireAuth, controller.getBook);
    router.patch('/api/books/:id', auth.requireAuth, receiveUpload, controller.updateBook);
    router.put('/api/books/:id/progress', auth.requireAuth, controller.updateProgress);
    router.delete('/api/books/:id/progress', auth.requireAuth, controller.resetProgress);
    router.put('/api/books/:id/bookmark', auth.requireAuth, controller.updateBookmark);
    router.get('/api/books/:id/notes', auth.requireAuth, controller.listNotes);
    router.post('/api/books/:id/notes', auth.requireAuth, controller.createNote);
    router.patch('/api/books/:id/notes/:noteId', auth.requireAuth, controller.updateNote);
    router.delete('/api/books/:id/notes/:noteId', auth.requireAuth, controller.deleteNote);
    router.delete('/api/books/:id', auth.requireAuth, controller.deleteBook);

    return router;
}

module.exports = { createBooksRouter };
