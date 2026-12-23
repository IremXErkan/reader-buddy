'use strict';
// Book characters for the chat: who can be talked to up to the reading position, their drawings and voices.
// A drawing takes up to a few minutes, so it runs on after the request; the page asks how it stands.

const path = require('node:path');
const { httpError } = require('../utils/http-error');
const { PROVIDERS } = require('../services/ai/registry.service');
const { t } = require('../utils/locale');

const VOICE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]+){1,3}Neural$/;

function createAiCharactersController({ coordinator, piDriver, characters, chatBooks, sendError }) {
    // uid -> { id, style, status } while drawing, { id, style, error } after a failure
    const drawings = new Map();

    const bookOf = (req, bookId) => {
        if (!characters) throw httpError(503, t('server.charactersNotReady'));
        const book = coordinator.requireOwnedBook(req, bookId);
        return (chatBooks?.canonicalBook(book) || book).id;
    };
    const reach = mode => ({ unlimited: mode === 'full' });

    function list(req, res) {
        try {
            const bookId = bookOf(req, req.query.bookId);
            res.json({ ...characters.list(req.user.uid, bookId, reach(req.query.spoilerMode)), drawing: drawings.get(req.user.uid) || null });
        } catch (error) { sendError(res, error); }
    }

    const drawing = (req, res) => res.json({ drawing: drawings.get(req.user.uid) || null });

    function art(req, res) {
        try {
            if (!characters) throw httpError(503, t('server.charactersNotReady'));
            res.json(characters.art(req.user.uid, req.params.id, req.params.style));
        } catch (error) { sendError(res, error); }
    }

    function update(req, res) {
        try {
            const { voice, bookId, spoilerMode } = req.body || {};
            if (typeof voice !== 'string' || voice.length > 100 || !VOICE.test(voice)) throw httpError(400, t('server.badVoice'));
            const { id } = characters.open(req.user.uid, req.params.id, bookOf(req, bookId), reach(spoilerMode));
            res.json({ character: characters.setVoice(req.user.uid, id, voice) });
        } catch (error) { sendError(res, error); }
    }

    async function draw(req, res) {
        const uid = req.user.uid;
        const { characterId, style, provider = 'gemini', spoilerMode } = req.body || {};
        let lock;
        try {
            if (!Object.hasOwn(PROVIDERS, provider)) throw httpError(400, t('server.badAccount'));
            if (!['svg', 'image'].includes(style)) throw httpError(400, t('server.badDrawStyle'));
            const bookId = bookOf(req, req.body.bookId);
            const { id } = characters.open(uid, characterId, bookId, reach(spoilerMode));
            lock = coordinator.acquireLock(uid, provider, 'draw');
            const { signal } = lock;
            const account = await coordinator.providerState(uid, provider, signal);
            if (!account.linked) throw httpError(409, t('server.linkFirst'));
            if (style === 'image' && provider !== 'gpt' && !(provider === 'gemini' && account.piProLinked)) {
                throw httpError(409, t('server.noImages'));
            }
            const model = piDriver.chooseModel(provider, req.body.model, { models: account.models, defaultModel: account.defaultModel }).id;
            const state = { id, style, status: t('server.drawQueued') };
            drawings.set(uid, state);
            res.status(202).json({ drawing: state });
            await finish(uid, state, { bookId, provider, model, lock, unlimited: spoilerMode === 'full' });
        } catch (error) {
            if (!res.headersSent) sendError(res, error);
        } finally {
            lock?.release();
        }
    }

    async function finish(uid, state, { bookId, provider, model, lock: { signal }, unlimited }) {
        const { piHome } = coordinator.pathsFor(uid);
        let runner;
        try {
            await coordinator.withLibrarySlot(provider, signal, () => {
                state.status = t('server.drawFace');
                if (state.style === 'svg') runner = piDriver.createPromptRunner(provider, piHome, { model });
                return characters.draw(uid, {
                    id: state.id, bookId, style: state.style, unlimited, signal,
                    agyHome: path.join(piHome, 'antigravity'),
                    run: prompt => runner.run({ prompt, label: t('server.callDrawing'), bookId, signal, emit() {} }),
                    ...(provider === 'gpt' ? { tool: work => piDriver.drawPictures(provider, piHome, { label: t('server.callDrawing'), bookId, model, size: '1024x1024', signal }, work) } : {}),
                    record: work => piDriver.recordCall(piHome, { label: t('server.callDrawing'), bookId, provider, model, signal }, work),
                    report: status => { state.status = status; }
                });
            });
            if (drawings.get(uid) === state) drawings.delete(uid);
        } catch (error) {
            if (!error.statusCode) console.warn('[portrait]', error.message);
            const message = signal.aborted ? t('server.drawStopped') : error.statusCode ? error.message : t('server.drawFailed');
            if (drawings.get(uid) === state) drawings.set(uid, { id: state.id, style: state.style, error: message });
        } finally {
            await runner?.dispose?.().catch(() => {});
        }
    }

    return { list, drawing, art, update, draw };
}

module.exports = { createAiCharactersController };
