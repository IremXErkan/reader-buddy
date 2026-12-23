'use strict';
// RESTful AI Router (SE 3355 MVC structure) + transitional compatibility aliases for legacy UI paths.

const express = require('express');
const { createRateLimit } = require('../middleware/rate-limit.middleware');
const { createAiCoordinator, accessPolicy } = require('../services/ai/coordinator.service');
const defaultPi = require('../services/ai/providers/pi-runtime.service');
const { createAiAccountsController } = require('../controllers/ai-accounts.controller');
const { createAiChatsController } = require('../controllers/ai-chats.controller');
const { createAiWikiController } = require('../controllers/ai-wiki.controller');
const { createAiWikiPagesController } = require('../controllers/ai-wiki-pages.controller');
const { createAiCharactersController } = require('../controllers/ai-characters.controller');
const { createAiCallsController } = require('../controllers/ai-calls.controller');
const { t } = require('../utils/locale');

function registerAiRoutes(app, {
    DATA_DIR,
    requireAuth,
    books = null,
    ownedBook = null,
    sendError,
    canUse,
    wiki,
    library,
    chatStore,
    chatBooks,
    chatAgent,
    characters = null,
    wikiPages = null,
    wikiRemarks = null,
    seriesWikis = null,
    portraits = null,
    libraryShell = null,
    loginTimeoutMs
}, piDriver = defaultPi) {
    const limits = {
        inference: createRateLimit('ai', { perMinute: 20, burst: 8, concurrency: 4, queueSize: 16, queueTimeoutMs: 30_000 }),
        connect: createRateLimit('ai_connect', { perMinute: 12, burst: 6, concurrency: 8 }),
        checks: createRateLimit('ai_accounts', { perMinute: 24, burst: 8, concurrency: 6, queueSize: 24, queueTimeoutMs: 10_000 }),
        chats: createRateLimit('ai_chats', { perMinute: 60, burst: 25, concurrency: 6, queueSize: 24, queueTimeoutMs: 10_000 }),
        // A saved wiki or map comes from the database: leafing through them is no use of a model.
        reads: createRateLimit('ai_reads', { perMinute: 120, burst: 40, concurrency: 8, queueSize: 24, queueTimeoutMs: 10_000 }),
        // Watching a call keeps its request open for as long as the call runs.
        watch: createRateLimit('ai_watch', { perMinute: 60, burst: 20 }),
        confirms: createRateLimit('ai_confirm', { perMinute: 12, burst: 6 })
    };

    const coordinator = createAiCoordinator({
        dataDir: DATA_DIR,
        piDriver,
        books,
        ownedBook,
        wiki,
        library,
        chatStore,
        characters
    });

    const accountsCtrl = createAiAccountsController({ coordinator, piDriver, sendError, loginTimeoutMs });
    const chatsCtrl = createAiChatsController({ coordinator, piDriver, chatStore, chatBooks, chatAgent, library, sendError });
    const wikiPagesCtrl = wikiPages && createAiWikiPagesController({ coordinator, piDriver, pages: wikiPages, remarks: wikiRemarks, library, seriesWikis, portraits, sendError });
    const wikiCtrl = createAiWikiController({ coordinator, piDriver, wiki, seriesWikis, library, chatBooks, pages: wikiPagesCtrl, sendError });
    const charactersCtrl = createAiCharactersController({ coordinator, piDriver, characters, chatBooks, sendError });

    const callsCtrl = createAiCallsController({ coordinator, piDriver, wikiPages, libraryShell, sendError });

    const router = express.Router();

    // Strict same-origin + X-Reader-AI header + auth gate on every AI route.
    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        const isSafeMethod = req.method === 'GET' || req.method === 'HEAD';
        const expectsJson = !isSafeMethod && req.method !== 'DELETE';
        const originOk = isSafeMethod || req.get('Origin') === req.protocol + '://' + req.get('Host');
        const contentTypeOk = !expectsJson || req.is('application/json');
        if (!canUse(req) || req.get('X-Reader-AI') !== '1' || req.query.token
            || !['same-origin', undefined].includes(req.get('Sec-Fetch-Site'))
            || !originOk || !contentTypeOk) {
            return res.status(403).json({ error: t('server.aiOrigin') });
        }
        return requireAuth(req, res, next);
    });

    // ---- RESTful AI Accounts ----
    router.get('/accounts', limits.checks.middleware, accountsCtrl.listAccounts);
    router.post('/accounts/:provider/connect', limits.connect.middleware, accountsCtrl.connect);
    router.post('/accounts/:provider/confirm', limits.confirms.middleware, accountsCtrl.confirm);
    router.post('/accounts/:provider/switch', limits.connect.middleware, accountsCtrl.change);
    router.delete('/accounts/:provider', limits.connect.middleware, accountsCtrl.disconnect);

    // ---- RESTful AI Chats ----
    router.get('/chats', limits.chats.middleware, chatsCtrl.list);
    router.post('/chats', limits.chats.middleware, chatsCtrl.create);
    router.post('/chats/ask', limits.inference.middleware, chatsCtrl.ask);
    // Transitional legacy chat RPC aliases
    router.post('/chats/list', limits.chats.middleware, chatsCtrl.list);
    router.post('/chats/get', limits.chats.middleware, chatsCtrl.get);
    router.post('/chats/create', limits.chats.middleware, chatsCtrl.create);
    router.post('/chats/update', limits.chats.middleware, chatsCtrl.update);
    router.post('/chats/delete', limits.chats.middleware, chatsCtrl.remove);
    // RESTful parameterized chat routes
    router.get('/chats/:chatId', limits.chats.middleware, chatsCtrl.get);
    router.patch('/chats/:chatId', limits.chats.middleware, chatsCtrl.update);
    router.delete('/chats/:chatId', limits.chats.middleware, chatsCtrl.remove);

    // ---- Book characters: who can be talked to, their drawings and voices ----
    router.get('/characters', limits.checks.middleware, charactersCtrl.list);
    router.post('/characters/drawing', limits.inference.middleware, charactersCtrl.draw);
    router.get('/characters/drawing', limits.chats.middleware, charactersCtrl.drawing);
    router.get('/characters/:id/art/:style', limits.chats.middleware, charactersCtrl.art);
    router.patch('/characters/:id', limits.chats.middleware, charactersCtrl.update);

    // ---- What the app asks a model in the background ----
    router.get('/calls', limits.reads.middleware, callsCtrl.list);
    router.get('/calls/:id', limits.watch.middleware, callsCtrl.follow);
    router.post('/calls/:id/ask', limits.inference.middleware, callsCtrl.ask);

    // ---- RESTful Book Wikis ----
    router.get('/wikis', limits.reads.middleware, wikiCtrl.listWikis);
    router.post('/wikis', limits.inference.middleware, wikiCtrl.generateWiki);
    if (wikiPagesCtrl) {
        router.get('/wikis/work', limits.reads.middleware, wikiPagesCtrl.progress);
        router.post('/wikis/:bookId/pages', limits.inference.middleware, wikiPagesCtrl.write);
        router.delete('/wikis/work', limits.checks.middleware, wikiPagesCtrl.stop);
        if (wikiRemarks) {
            router.post('/wikis/:bookId/remarks', limits.inference.middleware, wikiPagesCtrl.remark);
            router.delete('/wikis/remark', limits.checks.middleware, wikiPagesCtrl.dropRemark);
        }
        router.get('/wikis/:bookId/pictures', limits.reads.middleware, wikiPagesCtrl.picture);
        router.post('/wikis/:bookId/pictures', limits.inference.middleware, wikiPagesCtrl.draw);
        router.delete('/wikis/:bookId/pictures', limits.checks.middleware, wikiPagesCtrl.removePicture);
    }
    router.get('/wikis/:bookId/:versionId', limits.reads.middleware, wikiCtrl.getSavedWiki);
    router.delete('/wikis/:bookId/:versionId', limits.checks.middleware, wikiCtrl.deleteWiki);
    // Transitional legacy wiki RPC aliases
    router.post('/wiki/list', limits.reads.middleware, wikiCtrl.listWikis);
    router.post('/wiki/saved', limits.reads.middleware, wikiCtrl.getSavedWiki);
    router.post('/wiki/delete', limits.checks.middleware, wikiCtrl.deleteWiki);

    // ---- RESTful Library Atlas & Obsidian Vault ----
    router.get('/library/status', limits.reads.middleware, wikiCtrl.getLibraryStatus);
    router.post('/library/status', limits.reads.middleware, wikiCtrl.getLibraryStatus);
    router.get('/library/versions', limits.reads.middleware, wikiCtrl.listLibraryVersions);
    router.get('/library/versions/:versionId', limits.reads.middleware, wikiCtrl.getLibraryVersion);
    router.delete('/library/versions/:versionId', limits.checks.middleware, wikiCtrl.deleteLibraryVersion);
    router.post('/library/classify', limits.inference.middleware, wikiCtrl.classifyLibrary);
    router.post('/library/jobs', limits.inference.middleware, wikiCtrl.startLibrary);
    router.patch('/library/jobs', limits.checks.middleware, wikiCtrl.switchLibraryModel);
    router.delete('/library/jobs', limits.checks.middleware, wikiCtrl.cancelLibrary);
    router.post('/library/start', limits.inference.middleware, wikiCtrl.startLibrary);
    router.post('/library/model', limits.checks.middleware, wikiCtrl.switchLibraryModel);
    router.post('/library/cancel', limits.checks.middleware, wikiCtrl.cancelLibrary);
    router.delete('/library', limits.checks.middleware, wikiCtrl.deleteLibrary);
    router.post('/library/delete', limits.checks.middleware, wikiCtrl.deleteLibrary);
    router.get('/library/vault', limits.reads.middleware, wikiCtrl.getVaultInfo);
    router.post('/library/vault', limits.reads.middleware, wikiCtrl.getVaultInfo);
    router.get('/library/vault.zip', limits.checks.middleware, wikiCtrl.exportVaultZip);
    router.put('/library/search-mode', limits.checks.middleware, wikiCtrl.setSearchMode);
    router.post('/library/search-mode', limits.checks.middleware, wikiCtrl.setSearchMode);
    router.post('/library/search', limits.inference.middleware, wikiCtrl.searchNotes);
    router.post('/library/visual', limits.inference.middleware, wikiCtrl.generateVisual);

    // ---- Transitional Provider-Action Aliases (POST /api/ai/:provider/:action) ----
    router.post('/:provider/connect', limits.connect.middleware, accountsCtrl.connect);
    router.post('/:provider/confirm', limits.confirms.middleware, accountsCtrl.confirm);
    router.post('/:provider/switch', limits.connect.middleware, accountsCtrl.change);
    router.post('/:provider/disconnect', limits.connect.middleware, accountsCtrl.disconnect);
    router.post('/:provider/ask', limits.inference.middleware, chatsCtrl.ask);
    router.post('/:provider/wiki', limits.inference.middleware, wikiCtrl.generateWiki);

    app.use('/api/ai', router);

    return {
        stop: () => coordinator.stop(),
        forget: uid => coordinator.forget(uid),
        onBookDeleted: (uid, bookId) => coordinator.onBookDeleted(uid, bookId)
    };
}

module.exports = { registerAiRoutes, accessPolicy };
