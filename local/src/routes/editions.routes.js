'use strict';

const express = require('express');

function createEditionsRouter({ auth, limits, controller }) {
    const router = express.Router();
    const limitEpub = limits.epub?.middleware || ((req, res, next) => next());
    router.get('/api/books/:id/text-layer', auth.requireAuth, controller.getTextLayerStatus);
    router.post('/api/books/:id/text-layer', auth.requireAuth, limits.textLayer.middleware, controller.requestTextLayer);
    router.delete('/api/books/:id/text-layer/jobs/:jobId', auth.requireAuth, controller.cancelTextLayerJob);
    router.delete('/api/books/:id/text-layer/jobs', auth.requireAuth, controller.cancelTextLayerJob);
    router.delete('/api/books/:id/text-layer', auth.requireAuth, controller.clearTextLayer);
    router.post('/api/books/:id/epub', auth.requireAuth, limitEpub, controller.buildEpub);
    return router;
}

module.exports = { createEditionsRouter };
