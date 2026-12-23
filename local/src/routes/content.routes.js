'use strict';

const express = require('express');

function createContentRouter({ auth, controller }) {
    const router = express.Router();
    router.get('/api/books/:id/epub/*', auth.requireAssetAuth, controller.serveEpubEntry);
    router.get('/api/books/:id/layout', auth.requireAuth, controller.getLayoutBundle);
    router.get('/api/books/:id/pdf', auth.requireAuth, controller.getPdfDescriptor);
    router.get('/api/books/:id/pdf/pages/:page', auth.requireAuth, controller.getPdfPage);
    return router;
}

module.exports = { createContentRouter };
