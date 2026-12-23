'use strict';
// The written pages and pictures of a wiki, and what a reader has it put right. All of it takes minutes, so it runs on
// after the request; the screen asks how it stands.

const path = require('node:path');
const { httpError } = require('../utils/http-error');
const { textKey, t, worded } = require('../utils/locale');
const { PROVIDERS } = require('../services/ai/registry.service');
const { isSeriesId } = require('../services/ai/wiki/series-wiki.service');
const { chunkLimitForModelLimits } = require('../services/ai/wiki/library-agent.service');
const sessions = require('../services/ai/providers/pi-sessions.service');

const MAX_REMARK = 2000;

/** What the calls of a job have used, for the server's log. */
function logUse(name, provider, runners) {
    const used = runners.flatMap(runner => runner.getStats?.() || []).reduce((sum, { usage }) => ({
        calls: sum.calls + usage.calls, input: sum.input + usage.input + usage.cacheRead, cached: sum.cached + usage.cacheRead, output: sum.output + usage.output
    }), { calls: 0, input: 0, cached: 0, output: 0 });
    if (used.calls) console.log(`[${name}] ${provider} · ${used.calls} çağrı · ${used.input} token girdi (${used.cached} önbellekten) · ${used.output} token çıktı`);
}

function createAiWikiPagesController({ coordinator, piDriver, pages, remarks = null, library = null, seriesWikis = null, portraits, sendError }) {
    // uid -> the writing of pages that runs now, as `start` was asked for it, with those that wait for it in `next`; and the one
    // that a remark or a reading has interrupted
    const writing = new Map(), paused = new Map();
    // uid -> Map of picture key -> { bookId, title, provider } while drawing, with `error` after a failure
    const drawings = new Map();

    const pictureKey = (bookId, title) => bookId + '\n' + title;
    const drawingsOf = uid => [...(drawings.get(uid)?.values() || [])];
    const inWords = ({ status, error, ...drawing }) => ({ ...drawing, ...(status ? { status: worded(status) } : {}), ...(error ? { error: worded(error) } : {}) });
    /** The entries asked for one by one that are being written or wait: [{ versionId, title }], without a title a book's own page. */
    const askedOf = uid => {
        const job = writing.get(uid);
        return job ? [job, ...job.next].flatMap(({ asked }) => asked || []) : [];
    };
    const work = uid => ({ pages: pages.status(uid), asked: askedOf(uid), pictures: drawingsOf(uid).map(inWords), remark: remarks?.status(uid) || null });

    const progress = (req, res) => res.json(work(req.user.uid));

    const provider = id => {
        if (typeof id !== 'string' || !Object.hasOwn(PROVIDERS, id)) throw httpError(400, t('server.badAccount'));
        return id;
    };
    const text = (value, problem, max = 300) => {
        if (typeof value !== 'string' || !value.trim() || value.length > max) throw httpError(400, t(problem));
        return value;
    };

    /** Writes what is missing in `wanted`, beside the account's chats. False when nothing is missing. One job per account: a
     *  single entry (`asked`) waits for the one that runs, a whole wiki takes its place and leaves the single ones for after. */
    async function start(uid, { provider: id, model, wanted, asked = null, next = [] }) {
        const open = pages.open(uid, wanted), now = writing.get(uid);
        if (!open.length) return false;
        if (asked && now) {
            if (!askedOf(uid).some(({ versionId, title }) => versionId === asked.versionId && title === asked.title)) now.next.push({ provider: id, model, wanted, asked, next: [] });
            return true;
        }
        const left = now ? [...(now.asked ? [{ ...now, next: [] }] : []), ...now.next] : [];
        await coordinator.abortJobs(uid, { kind: 'pages' });
        const { signal, release } = coordinator.acquireLock(uid, id, 'pages');
        const concurrency = coordinator.libraryConcurrency(id);
        const runner = piDriver.createPromptRunnerPool(id, coordinator.pathsFor(uid).piHome, { model, concurrency });
        const job = { provider: id, model, wanted, asked, next: [...next, ...left] };
        writing.set(uid, job);
        const task = pages.write(uid, open, {
            concurrency, signal, stamp: id + ':' + model,
            run: (prompt, meta) => coordinator.withLibrarySlot(id, signal, () => runner.run({ ...meta, prompt, signal, emit() {} }))
        }).finally(async () => {
            logUse('wiki-pages', id, [runner]);
            await runner.dispose().catch(() => {});
            if (writing.get(uid) === job) writing.delete(uid);
            release();
        });
        // What has stopped one, such as a used-up account, would stop those after it too.
        task.then(async () => {
            if (signal.aborted || pages.status(uid)?.error) return;
            for (let [first, ...rest] = job.next; first; [first, ...rest] = rest) if (await start(uid, { ...first, next: rest })) return;
        }).catch(error => console.warn('[wiki-pages]', error.message));
        return true;
    }

    const modelOf = (id, wanted, { models, defaultModel }) => piDriver.chooseModel(id, wanted, { models, defaultModel }).id;

    async function write(req, res) {
        try {
            const uid = req.user.uid, body = req.body || {};
            const id = provider(body.provider);
            const { id: bookId } = coordinator.requireOwnedBook(req, req.params.bookId);
            const state = await coordinator.providerState(uid, id);
            if (!state.linked) throw httpError(409, t('server.linkFirst'));
            const versionId = text(body.versionId, 'server.badWikiRecord', 100);
            const series = isSeriesId(versionId), title = body.title ? text(body.title, 'server.badEntry') : '', single = !!title || body.about === true;
            const wanted = series ? (title ? seriesWikis.partsOf(uid, versionId, title, { all: body.all === true }) : seriesWikis.parts(uid, versionId))
                : [{ bookId, versionId, ...(single ? { titles: title ? [title] : [], about: !title } : {}) }];
            const asked = single ? { versionId, title } : null;
            if (!await start(uid, { provider: id, model: modelOf(id, body.model, state), wanted, asked })) pages.dismiss(uid);
            res.status(202).json(work(uid));
        } catch (error) { sendError(res, error); }
    }

    async function stop(req, res) {
        try {
            paused.delete(req.user.uid);
            await coordinator.abortJobs(req.user.uid, { kind: 'pages' });
            pages.dismiss(req.user.uid);
            res.json(work(req.user.uid));
        } catch (error) { sendError(res, error); }
    }

    /** Stops the writing of pages while the wiki they are written from changes; `goOnWriting` takes it up again. */
    async function interrupt(uid) {
        if (writing.has(uid)) paused.set(uid, writing.get(uid));
        await coordinator.abortJobs(uid, { kind: 'pages' });
    }

    /** Has the model see to a remark, then writes the pages of the entries it has changed. */
    async function seeTo(uid, { provider: id, model, limit, ...remark }, signal) {
        const { piHome } = coordinator.pathsFor(uid);
        const readers = piDriver.createPromptRunnerPool(id, piHome, { model, wikiTools: true, concurrency: coordinator.libraryConcurrency(id) });
        const runners = [readers];
        await remarks.see(uid, remark, {
            signal, limit,
            converse(kit, prompt, meta) {
                const agent = piDriver.createPromptRunner(id, piHome, { model, kit });
                runners.push(agent);
                return agent.run({ ...meta, prompt, signal });
            },
            run: (prompt, meta) => coordinator.withLibrarySlot(id, signal, () => readers.run({ ...meta, prompt, signal })),
            keptSession: async (bookId, key) => (await sessions.list(piHome)).find(call => call.bookId === bookId && call.key === key && call.status === 'done'),
            // The pages are written from the entries, so the writing waits while those change.
            interrupt: () => interrupt(uid),
            finish: rewrite => goOnWriting(uid, { provider: id, model, wanted: rewrite })
        });
        logUse('wiki-remark', id, runners);
        await Promise.all(runners.map(runner => runner.dispose().catch(() => {})));
    }

    /** Takes up the writing of pages that was interrupted, together with what a remark leaves to write. */
    async function goOnWriting(uid, job) {
        const before = paused.get(uid), wanted = [...(before?.wanted || []), ...(job?.wanted || [])];
        paused.delete(uid);
        if (wanted.length) await start(uid, { ...job, ...before, wanted });
    }

    /** The reader says what is missing or wrong in a wiki. */
    async function remark(req, res) {
        try {
            const uid = req.user.uid, body = req.body || {};
            const id = provider(body.provider), { id: bookId } = coordinator.requireOwnedBook(req, req.params.bookId);
            const words = text(body.text, 'server.badRemark', MAX_REMARK).trim(), versionId = text(body.versionId, 'server.badWikiRecord', 100);
            const open = body.title ? text(body.title, 'server.badEntry') : '';
            const state = await coordinator.providerState(uid, id);
            if (!state.linked) throw httpError(409, t('server.linkFirst'));
            const model = modelOf(id, body.model, state);
            const limits = await piDriver.resolveModelLimits?.(id, coordinator.pathsFor(uid).piHome, model).catch(() => null);
            if (library.busy(uid)) throw httpError(409, t('server.libraryBusy'));
            if (remarks.status(uid)?.running) throw httpError(409, t('server.remarkBusy'));
            const parts = isSeriesId(versionId) ? seriesWikis.parts(uid, versionId) : [{ bookId, versionId }];
            const lock = coordinator.acquireLock(uid, id, 'remark');
            seeTo(uid, { provider: id, model, limit: chunkLimitForModelLimits(limits), text: words, open, bookId, versionId, parts }, lock.signal)
                .catch(error => console.warn('[wiki-remarks]', error)).finally(lock.release);
            res.status(202).json(work(uid));
        } catch (error) { sendError(res, error); }
    }

    /** Calls off a remark or puts away what came of it. */
    async function dropRemark(req, res) {
        try {
            await coordinator.abortJobs(req.user.uid, { kind: 'remark' });
            remarks.dismiss(req.user.uid);
            await goOnWriting(req.user.uid);
            res.json(work(req.user.uid));
        } catch (error) { sendError(res, error); }
    }

    function picture(req, res) {
        try {
            const { id } = coordinator.requireOwnedBook(req, req.params.bookId);
            const found = pages.picture(req.user.uid, id, text(req.query.title, 'server.badEntry'));
            if (!found) throw httpError(404, t('server.noPictureFound'));
            res.set('Cache-Control', 'private, max-age=604800').type(found.mime).send(Buffer.from(found.image));
        } catch (error) { sendError(res, error); }
    }

    function removePicture(req, res) {
        try {
            const { id } = coordinator.requireOwnedBook(req, req.params.bookId);
            if (!pages.removePicture(req.user.uid, id, text(req.query.title, 'server.badEntry'))) throw httpError(404, t('server.noPictureFound'));
            res.json({ done: true });
        } catch (error) { sendError(res, error); }
    }

    /** The account that draws: the one asked for, if it can, else any other of the user's that can. */
    async function painter(uid, preferred) {
        for (const id of [...new Set([preferred, 'gpt', 'gemini'])]) {
            if (!['gpt', 'gemini'].includes(id)) continue;
            const state = await coordinator.providerState(uid, id);
            if (id === 'gemini' ? state.piProLinked : state.linked) return { id, state };
        }
        throw httpError(409, t('server.linkToDraw'));
    }

    async function draw(req, res) {
        const uid = req.user.uid, body = req.body || {};
        let lock;
        try {
            const { id: bookId } = coordinator.requireOwnedBook(req, req.params.bookId);
            const title = text(body.title, 'server.badEntry');
            const wanted = pages.pictureOf(uid, bookId, { title, versionId: text(body.versionId, 'server.badWikiRecord', 100), view: body.view });
            const { id, state: linked } = await painter(uid, body.provider);
            const key = pictureKey(bookId, title);
            lock = coordinator.acquireLock(uid, id, 'picture:' + key);
            const state = { bookId, title, provider: id, status: textKey('server.drawQueued') };
            if (!drawings.has(uid)) drawings.set(uid, new Map());
            drawings.get(uid).set(key, state);
            res.status(202).json(work(uid));
            const model = modelOf(id, id === body.provider ? body.model : undefined, linked);
            await finish(uid, key, state, { ...wanted, model, signal: lock.signal });
        } catch (error) {
            if (!res.headersSent) sendError(res, error);
        } finally {
            lock?.release();
        }
    }

    async function finish(uid, key, state, { prompt, size, model, signal }) {
        const { piHome } = coordinator.pathsFor(uid);
        const mine = drawings.get(uid);
        try {
            const drawn = await coordinator.withLibrarySlot(state.provider, signal, () => {
                state.status = textKey('server.drawingPicture');
                const about = { label: `${state.title} · ${t('server.callPicture')}`, bookId: state.bookId, model, signal };
                return state.provider === 'gemini'
                    ? piDriver.recordCall(piHome, { ...about, provider: state.provider }, async turn =>
                        portraits.picture({ prompt, agyHome: path.join(piHome, 'antigravity'), signal, turn }))
                    : piDriver.drawPicture(state.provider, piHome, { ...about, prompt, size });
            });
            await pages.savePicture(uid, state.bookId, state.title, drawn);
            mine.delete(key);
        } catch (error) {
            if (!error.statusCode && !signal.aborted) console.warn('[wiki-picture]', error.message);
            if (signal.aborted) mine.delete(key);
            else mine.set(key, { bookId: state.bookId, title: state.title, error: error.statusCode ? error.message : textKey('server.pictureNotMade') });
        }
    }

    return { progress, write, stop, remark, dropRemark, picture, removePicture, draw, interrupt, resume: uid => goOnWriting(uid), forget: uid => paused.delete(uid), status: uid => pages.status(uid), correcting: uid => !!remarks?.status(uid)?.running };
}

module.exports = { createAiWikiPagesController };
