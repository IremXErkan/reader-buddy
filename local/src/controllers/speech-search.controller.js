'use strict';

const { sendError } = require('../middleware/error.middleware');
const { t } = require('../utils/locale');

const NDJSON_HEADERS = {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Accel-Buffering': 'no'
};

function failNdjson(res, error, fallback) {
    if (!res.headersSent) sendError(res, error);
    else if (!res.writableEnded) res.end(JSON.stringify({ error: error.message || fallback }) + '\n');
}

function createSpeechSearchController({ books, speech, bookSearch }) {
    async function getVoices(req, res) {
        try {
            res.set('Cache-Control', 'private, max-age=3600');
            res.json(await speech.voices());
        } catch (error) { sendError(res, error); }
    }

    async function getConnection(req, res) {
        try {
            res.set('Cache-Control', 'private, no-store');
            res.json(await speech.connection());
        } catch (error) { sendError(res, error); }
    }

    async function streamSpeech(req, res) {
        let streaming = null;
        try {
            const { text, voice, rate } = req.body || {};
            await speech.check(text, voice, rate);
            res.set(NDJSON_HEADERS);
            res.flushHeaders();
            res.on('close', () => { if (!res.writableFinished) streaming?.cancel(); });
            streaming = speech.stream(text, voice, rate, event => res.write(JSON.stringify(event) + '\n'));
            await streaming.done;
            res.end(JSON.stringify({ done: true }) + '\n');
        } catch (error) {
            failNdjson(res, error, t('server.noAudio'));
        }
    }

    async function searchBook(req, res) {
        const controller = new AbortController();
        try {
            const book = books.requireOwned(req.params.id, req.user.uid);
            const run = await bookSearch.prepare(book, req.query.q);
            res.set(NDJSON_HEADERS);
            res.flushHeaders();
            res.on('close', () => { if (!res.writableFinished) controller.abort(); });
            await run(event => res.write(JSON.stringify(event) + '\n'), controller.signal);
            res.end();
        } catch (error) {
            failNdjson(res, error, t('server.searchFailed'));
        }
    }

    return { getVoices, getConnection, streamSpeech, searchBook };
}

module.exports = { createSpeechSearchController };
