'use strict';

const express = require('express');

function createSpeechSearchRouter({ auth, limits, controller }) {
    const router = express.Router();
    router.get('/api/speech/voices', auth.requireSpeechAuth, controller.getVoices);
    router.get('/api/speech/connection', auth.requireSpeechAuth, controller.getConnection);
    router.post('/api/speech', auth.requireSpeechAuth, limits.speech.middleware, controller.streamSpeech);
    router.get('/api/books/:id/search', auth.requireAuth, limits.search.middleware, controller.searchBook);
    return router;
}

module.exports = { createSpeechSearchRouter };
