'use strict';
// AI Wiki & Library Atlas MVC Controller:
// Book/series wikis, library classification & atlas synthesis jobs, Obsidian vault export & search.

const { httpError } = require('../utils/http-error');
const { t } = require('../utils/locale');
const { PROVIDERS } = require('../services/ai/registry.service');
const { wikiScope } = require('../services/ai/wiki/wiki.service');
const { isSeriesId } = require('../services/ai/wiki/series-wiki.service');

function createAiWikiController({ coordinator, piDriver, wiki, seriesWikis = null, library, chatBooks = null, pages = null, sendError }) {
    const activeLibraryJobs = new Map();

    // ---- Book / Series Wikis ----
    function listWikis(req, res) {
        try { library?.ensureAtlasWikisSynced?.(req.user.uid); } catch {}
        res.json({ versions: savedWikis(req.user.uid) });
    }

    const savedWikis = uid => [...(seriesWikis?.list(uid) || []), ...wiki.list(uid)];

    async function getSavedWiki(req, res) {
        try {
            try { library?.ensureAtlasWikisSynced?.(req.user.uid); } catch {}
            const bookId = req.params.bookId || req.body?.bookId;
            const versionId = req.params.versionId || req.query?.versionId || req.body?.versionId;
            const book = coordinator.requireOwnedBook(req, bookId);
            if (isSeriesId(versionId)) {
                const data = seriesWikis.record(req.user.uid, versionId, { all: req.query?.all === '1' || req.body?.all === true });
                // A chapter's title may give away what happens in it, so those of a volume not reached yet stay here too.
                const books = await Promise.all(data.books.map(async item => (item.locked ? item
                    : { ...item, chapters: await chatBooks?.chapterTitles(coordinator.requireOwnedBook(req, item.bookId)) || [] })));
                return res.json({ wiki: { ...data, books } });
            }
            const data = versionId !== undefined
                ? wiki.version(req.user.uid, book, versionId)
                : wiki.saved(req.user.uid, book, wikiScope(book, req.body || {}));
            // Read from the book each time: also a wiki saved long ago names its places as the book does.
            res.json({ wiki: data && { ...data, chapters: await chatBooks?.chapterTitles(book) || [] } });
        } catch (error) { sendError(res, error); }
    }

    function deleteWiki(req, res) {
        try {
            const bookId = req.params.bookId || req.body?.bookId;
            const versionId = req.params.versionId || req.body?.versionId;
            wiki.remove(req.user.uid, coordinator.requireOwnedBook(req, bookId), versionId);
            void library?.syncUserVault?.(req.user.uid, 'wiki').catch(() => {});
            res.json({ versions: savedWikis(req.user.uid) });
        } catch (error) { sendError(res, error); }
    }

    function contextOptions(mode = 'stateless') {
        if (!['stateless', 'auto-compact'].includes(mode)) throw httpError(400, t('server.badContextMode'));
        return { singleSession: mode === 'auto-compact', nativeCompaction: mode === 'auto-compact' };
    }

    async function generateWiki(req, res) {
        const body = req.body || {};
        const id = req.params.provider || body.provider || 'gemini';
        const uid = req.user.uid;
        if (!Object.hasOwn(PROVIDERS, id)) {
            return sendError(res, httpError(404, t('server.unknownProvider')));
        }
        let lock;
        try {
            lock = coordinator.acquireLock(uid, id);
        } catch (err) {
            return sendError(res, err);
        }
        const { controller, signal, release } = lock;
        const { piHome } = coordinator.pathsFor(uid);
        res.once('close', () => { if (!res.writableEnded) controller.abort(); });

        let stream = null;
        let runner = null;
        try {
            const state = await coordinator.providerState(uid, id, signal);
            const model = piDriver.chooseModel(id, body.model, { models: state.models, defaultModel: state.defaultModel }).id;
            const book = coordinator.requireOwnedBook(req, body.bookId);
            const scope = wikiScope(book, body);
            if (!state.linked) throw httpError(409, t('server.signInFirst'));
            signal.throwIfAborted();

            runner = typeof piDriver.createPromptRunner === 'function'
                ? piDriver.createPromptRunner(id, piHome, { model, ...contextOptions(body.contextMode), wikiTools: true })
                : null;
            stream = coordinator.beginNdjson(res, signal);
            const result = await wiki.generate({
                uid,
                book,
                scope,
                provider: PROVIDERS[id].name,
                model,
                signal,
                emit: stream.emit,
                run: (input, meta) => {
                    let chars = 0, lastTick = 0;
                    const emit = ev => {
                        if (ev?.status) return stream.emit({ status: ev.status });
                        if (typeof ev?.delta === 'string') {
                            chars += ev.delta.length;
                            const now = Date.now();
                            if (now - lastTick >= 1500) {
                                lastTick = now;
                                stream.emit({ status: t('server.writingEntries', { size: (chars / 1024).toFixed(1) }) });
                            }
                        }
                    };
                    return runner
                        ? runner.run({ ...meta, prompt: input, signal, emit })
                        : piDriver.runPrompt(id, piHome, { prompt: input, model, signal, emit });
                }
            });
            stream.emit({ wiki: result });
            void library?.syncUserVault?.(uid, 'wiki').catch(() => {});
            stream.finish();
        } catch (err) {
            stream?.cleanup();
            if (signal.aborted) {
                if (!res.destroyed) res.end();
            } else {
                const error = err.statusCode ? err : httpError(500, t('server.wikiFailed'));
                if (res.headersSent) { stream?.emit({ error: error.message }); res.end(); }
                else sendError(res, error);
            }
        } finally {
            await runner?.dispose?.().catch(() => {});
            release();
        }
    }

    // ---- Library Atlas & Vault ----
    function getLibraryStatus(req, res) {
        try { library?.ensureAtlasWikisSynced?.(req.user.uid); } catch {}
        const wikiEntries = library.wikiEntries ? library.wikiEntries(req.user.uid) : [];
        const current = library.status(req.user.uid, wikiEntries);
        const kinds = library.bookKinds?.(req.user.uid, wiki?.list(req.user.uid)) || [];
        res.json({
            ...current,
            ...(wikiEntries.length && { wikiEntries }),
            ...(kinds.length && { kinds }),
            pages: pages?.status(req.user.uid) || null
        });
    }

    async function runLibraryAction(req, res, isClassify) {
        const uid = req.user.uid;
        const { provider: id = 'gemini', model: requestedModel } = req.body || {};
        if (typeof id !== 'string' || !Object.hasOwn(PROVIDERS, id)
            || (requestedModel != null && typeof requestedModel !== 'string')) {
            return res.status(400).json({ error: t('server.badAccountModel') });
        }
        let lock;
        try {
            lock = coordinator.acquireLock(uid, id);
        } catch (err) {
            return sendError(res, err);
        }
        const { controller, signal, release } = lock;
        const { piHome } = coordinator.pathsFor(uid);
        if (isClassify) res.once('close', () => { if (!res.writableEnded) controller.abort(); });
        let runner = null;
        const cleanupRunner = () => runner ? runner.dispose().catch(() => {}) : Promise.resolve();
        try {
            const state = await coordinator.providerState(uid, id, signal);
            const model = piDriver.chooseModel(id, requestedModel, { models: state.models, defaultModel: state.defaultModel }).id;
            if (!state.linked) throw httpError(409, t('server.linkNamed', { name: state.name }));
            // A reading writes the entries anew that a remark is just changing.
            if (!isClassify && pages?.correcting?.(uid)) throw httpError(409, t('server.remarkBusy'));
            // The reading goes first; the pages go on after it with whatever is missing then.
            if (!isClassify) await coordinator.abortJobs(uid, { kind: 'pages' });
            signal.throwIfAborted();
            const context = contextOptions(req.body?.contextMode);
            const concurrency = context.singleSession ? 1 : coordinator.libraryConcurrency(id);
            if (!isClassify) {
                const options = { model, ...context, wikiTools: true };
                if (typeof piDriver.createPromptRunnerPool === 'function') {
                    runner = piDriver.createPromptRunnerPool(id, piHome, { ...options, concurrency });
                } else if (typeof piDriver.createPromptRunner === 'function') {
                    runner = piDriver.createPromptRunner(id, piHome, options);
                }
            }
            let activeProvider = id;
            let activeModel = model;
            const run = (prompt, meta) => coordinator.withLibrarySlot(activeProvider, signal, () => {
                const label = meta?.label || t(isClassify ? 'server.callKinds' : 'server.callMap');
                return runner
                    ? runner.run({ ...meta, label, prompt, summaryLabel: meta?.label || null, signal, emit() {} })
                    : piDriver.runPrompt(activeProvider, piHome, { prompt, label, model: activeModel, signal, emit() {} });
            });
            if (isClassify) {
                const kinds = await library.classify(uid, wiki?.list(uid), run, signal, {
                    web: req.body?.web === true,
                    retry: Array.isArray(req.body?.retry) ? req.body.retry : []
                });
                signal.throwIfAborted();
                release();
                return res.json({ kinds });
            }
            const modelLimits = typeof piDriver.resolveModelLimits === 'function'
                ? await piDriver.resolveModelLimits(id, piHome, model, { signal }).catch(() => null)
                : null;
            const { state: libState, task } = library.start(uid, {
                full: req.body?.full,
                language: req.body?.language,
                contextMode: req.body?.contextMode || 'stateless',
                provider: id,
                engine: 'pi',
                model,
                contextWindow: modelLimits?.contextWindow ?? null,
                maxTokens: modelLimits?.maxTokens ?? null,
                controller,
                scopes: req.body?.scopes,
                fullRebuild: req.body?.fullRebuild === true,
                concurrency,
                run
            });
            const jobHandle = {
                lock,
                runner,
                setTarget(nextId, nextModel) {
                    activeProvider = nextId;
                    activeModel = nextModel;
                    runner?.setTarget?.({ id: nextId, model: nextModel });
                }
            };
            activeLibraryJobs.set(uid, jobHandle);
            task.finally(() => {
                if (activeLibraryJobs.get(uid) === jobHandle) activeLibraryJobs.delete(uid);
                return cleanupRunner();
            }).then(release, release).then(() => {
                if (libState.status !== 'ready') return;
                return pages?.start(uid, {
                    provider: activeProvider, model: activeModel,
                    wanted: libState.targets.map(({ id: bookId }) => ({ bookId, versionId: 'unified:' + bookId }))
                });
            }).catch(error => console.warn('[wiki-pages]', error.message));
            return res.status(202).json({ state: libState });
        } catch (err) {
            await cleanupRunner();
            release();
            if (signal.aborted && res.destroyed) return;
            return sendError(res, err.statusCode ? err : httpError(500, t('server.reviewNotStarted')));
        }
    }

    const classifyLibrary = (req, res) => runLibraryAction(req, res, true);
    const startLibrary = (req, res) => runLibraryAction(req, res, false);

    async function switchLibraryModel(req, res) {
        const uid = req.user.uid;
        const { provider: id = 'gemini', model: requestedModel } = req.body || {};
        if (typeof id !== 'string' || !Object.hasOwn(PROVIDERS, id)
            || (requestedModel != null && typeof requestedModel !== 'string')) {
            return sendError(res, httpError(400, t('server.badAccountModel')));
        }
        const active = activeLibraryJobs.get(uid);
        if (!active || library.status?.(uid)?.state?.status !== 'running') {
            return sendError(res, httpError(409, t('server.noLibraryJob')));
        }
        const { piHome } = coordinator.pathsFor(uid);
        try {
            const state = await coordinator.providerState(uid, id);
            const model = piDriver.chooseModel(id, requestedModel, { models: state.models, defaultModel: state.defaultModel }).id;
            if (!state.linked) throw httpError(409, t('server.linkNamed', { name: state.name }));
            const modelLimits = typeof piDriver.resolveModelLimits === 'function'
                ? await piDriver.resolveModelLimits(id, piHome, model).catch(() => null)
                : null;
            coordinator.switchLock?.(active.lock.job, id);
            active.setTarget(id, model);
            const libState = typeof library.switchModel === 'function'
                ? library.switchModel(uid, {
                    provider: id,
                    model,
                    contextWindow: modelLimits?.contextWindow ?? null,
                    maxTokens: modelLimits?.maxTokens ?? null
                })
                : { provider: id, model, status: 'running' };
            return res.json({ state: libState });
        } catch (err) {
            return sendError(res, err.statusCode ? err : httpError(500, t('server.modelNotChanged')));
        }
    }

    function cancelLibrary(req, res) {
        library.cancel(req.user.uid);
        res.json({ done: true });
    }

    async function deleteLibrary(req, res) {
        if (library.status(req.user.uid).state?.status === 'running') {
            return res.status(409).json({ error: t('server.stopReviewFirst') });
        }
        try {
            await library.forget(req.user.uid);
            return res.json({ done: true });
        } catch (error) {
            return sendError(res, error);
        }
    }

    function listLibraryVersions(req, res) {
        try {
            res.json({ versions: library.listVersions ? library.listVersions(req.user.uid) : [] });
        } catch (error) { sendError(res, error); }
    }

    function getLibraryVersion(req, res) {
        try {
            const versionId = req.params.versionId || req.body?.versionId;
            if (!library.getVersion) throw httpError(404, t('server.noMapRecord'));
            res.json({ version: library.getVersion(req.user.uid, versionId) });
        } catch (error) { sendError(res, error); }
    }

    function deleteLibraryVersion(req, res) {
        try {
            const versionId = req.params.versionId || req.body?.versionId;
            if (!library.deleteVersion) throw httpError(404, t('server.noMapRecord'));
            res.json({ versions: library.deleteVersion(req.user.uid, versionId) });
        } catch (error) { sendError(res, error); }
    }

    async function generateVisual(req, res) {
        const uid = req.user.uid;
        const body = req.body || {};
        const id = body.provider || library.status(uid)?.state?.provider || 'gemini';
        let lock, runner;
        try {
            if (!Object.hasOwn(PROVIDERS, id)) throw httpError(400, t('server.badAccount'));
            lock = coordinator.acquireLock(uid, id);
            const { signal, controller } = lock;
            res.once('close', () => { if (!res.writableEnded) controller.abort(); });
            const account = await coordinator.providerState(uid, id, signal);
            if (!account.linked) throw httpError(409, t('server.linkFirst'));
            const model = piDriver.chooseModel(id, body.model, { models: account.models, defaultModel: account.defaultModel }).id;
            const { piHome } = coordinator.pathsFor(uid);
            runner = piDriver.createPromptRunner(id, piHome, { model });
            const visual = await coordinator.withLibrarySlot(id, signal, () => library.generateVisual(uid, {
                bookIds: body.bookIds, cutoffs: body.cutoffs, language: body.language, signal,
                run: prompt => runner.run({ prompt, label: t('server.callVisual'), signal })
            }));
            signal.throwIfAborted();
            res.json(visual);
        } catch (error) {
            if (!res.destroyed) sendError(res, error);
        } finally {
            await runner?.dispose?.().catch(() => {});
            lock?.release();
        }
    }

    async function getVaultInfo(req, res) {
        try {
            res.json({ vault: library.vaultInfo ? await library.vaultInfo(req.user.uid) : null });
        } catch (error) { sendError(res, error); }
    }

    async function exportVaultZip(req, res) {
        try {
            if (!library.exportVaultZip) throw httpError(404, t('server.noObsidian'));
            const buf = await library.exportVaultZip(req.user.uid);
            res.set({
                'Content-Type': 'application/zip',
                'Content-Disposition': 'attachment; filename="reader-obsidian-vault.zip"',
                'Cache-Control': 'no-store'
            });
            res.end(buf);
        } catch (error) { sendError(res, error); }
    }

    async function setSearchMode(req, res) {
        try {
            res.json(await library.setHybrid(req.user.uid, req.body?.enabled));
        } catch (error) { sendError(res, error); }
    }

    async function searchNotes(req, res) {
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        try {
            res.json(await library.searchNotes(req.user.uid, req.body?.query, controller.signal));
        } catch (error) {
            if (!res.destroyed) sendError(res, error);
        }
    }

    return {
        listWikis,
        getSavedWiki,
        deleteWiki,
        generateWiki,
        getLibraryStatus,
        classifyLibrary,
        startLibrary,
        switchLibraryModel,
        cancelLibrary,
        deleteLibrary,
        listLibraryVersions,
        getLibraryVersion,
        deleteLibraryVersion,
        generateVisual,
        getVaultInfo,
        exportVaultZip,
        setSearchMode,
        searchNotes
    };
}

module.exports = { createAiWikiController };
