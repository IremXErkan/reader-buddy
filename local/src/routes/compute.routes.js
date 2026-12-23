'use strict';

const express = require('express');

function createComputeRouter({ controller }) {
    const router = express.Router();
    router.get('/api/compute/text-layer/jobs', controller.claimJob);
    router.get('/api/compute/text-layer/jobs/:id/input', controller.downloadInput);
    router.post('/api/compute/text-layer/jobs/:id/progress', controller.reportProgress);
    router.post('/api/compute/text-layer/jobs/:id/partial', controller.submitPartial);
    router.post('/api/compute/text-layer/jobs/:id/complete', controller.completeJob);
    router.post('/api/compute/text-layer/jobs/:id/fail', controller.failJob);
    router.get('/api/compute/queue', controller.getQueue);
    router.post('/api/compute/queue/retry', controller.retryQueue);
    return router;
}

module.exports = { createComputeRouter };
