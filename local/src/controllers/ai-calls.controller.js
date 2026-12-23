'use strict';
// What the app asks a model in the background: the calls can be watched while they run, read again, and asked on.

const { httpError } = require('../utils/http-error');
const { t } = require('../utils/locale');
const sessions = require('../services/ai/providers/pi-sessions.service');
const { PROVIDERS } = require('../services/ai/registry.service');

const MAX_QUESTION = 8000;

function createAiCallsController({ coordinator, piDriver, wikiPages = null, libraryShell = null, sendError }) {
    const homeOf = uid => coordinator.pathsFor(uid).piHome;
    const nameOf = ({ provider, model }) => PROVIDERS[provider]?.models.find(({ id }) => id === model)?.name || model;

    async function opened(uid, id) {
        const call = await sessions.open(homeOf(uid), id);
        if (!call) throw httpError(404, t('server.noCall'));
        return call;
    }

    async function list(req, res) {
        try {
            const calls = await sessions.list(homeOf(req.user.uid));
            res.json({ calls: calls.map(call => ({ ...call, modelName: nameOf(call) })) });
        } catch (error) { sendError(res, error); }
    }

    async function follow(req, res) {
        const closed = new AbortController();
        res.once('close', () => closed.abort());
        let stream;
        try {
            const call = await opened(req.user.uid, req.params.id);
            stream = coordinator.beginNdjson(res, closed.signal);
            await sessions.follow(call, stream.emit, closed.signal);
            stream.finish();
        } catch (error) {
            stream?.cleanup();
            if (!res.headersSent) sendError(res, error);
            else if (!res.destroyed) res.end();
        }
    }

    /** One more question in the conversation of a finished call. The answer comes after the request, like that of any other call. */
    async function ask(req, res) {
        const uid = req.user.uid, text = req.body?.text;
        let lock, runner;
        const close = async () => {
            await runner?.dispose().catch(() => {});
            lock?.release();
        };
        try {
            if (typeof text !== 'string' || !text.trim() || text.length > MAX_QUESTION) throw httpError(400, t('server.badQuestionText'));
            const call = await opened(uid, req.params.id);
            if (call.status === 'running') throw httpError(409, t('server.askBusy'));
            const state = await coordinator.providerState(uid, call.provider);
            if (!state.linked) throw httpError(409, t('server.linkFirst'));
            lock = coordinator.acquireLock(uid, call.provider, 'ask:' + call.id);
            // A call that could look things up in its book can still do so.
            const bookSources = call.tools && call.bookId && wikiPages ? await wikiPages.sourcesOf(uid, call.bookId, lock.signal) : undefined;
            runner = piDriver.createPromptRunner(call.provider, homeOf(uid), { model: call.model, wikiTools: !!call.tools });
            await new Promise((begun, failed) => {
                runner.run({ prompt: text.trim(), session: call.id, bookSources, shell: call.tools && call.bookId ? libraryShell?.forBook(uid, call.bookId) : undefined, signal: lock.signal, emit: event => { if (event.call) begun(); } })
                    .then(begun, failed).finally(close);
            });
            res.status(202).json({ id: call.id });
        } catch (error) {
            if (!runner) lock?.release();
            sendError(res, error);
        }
    }

    return { list, follow, ask };
}

module.exports = { createAiCallsController };
