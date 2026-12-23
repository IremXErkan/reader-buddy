'use strict';

const express = require('express');

function createAccountRouter({ auth, controller }) {
    const router = express.Router();
    router.post('/api/auth/asset-session', auth.requireAuth, controller.createAssetSession);
    router.delete('/api/auth/asset-session', controller.clearAssetSession);
    return router;
}

module.exports = { createAccountRouter };
