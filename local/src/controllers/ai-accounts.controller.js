'use strict';
// AI Accounts MVC Controller (Pi-only OAuth + Gemini Pro Antigravity ACP).

const { randomUUID } = require('node:crypto');
const { httpError } = require('../utils/http-error');
const { PROVIDERS } = require('../services/ai/registry.service');
const slots = require('../services/ai/providers/account-slots.service');
const { t } = require('../utils/locale');

function createAiAccountsController({ coordinator, piDriver, sendError, loginTimeoutMs = 5 * 60_000 }) {
    async function listAccounts(req, res) {
        try {
            const accounts = await coordinator.listProviderStates(req.user.uid);
            res.json(accounts);
        } catch {
            sendError(res, httpError(500, 'Hesaplar kontrol edilemedi.'));
        }
    }

    function requireIdle(uid, id, job) {
        if (coordinator.isBusy(uid, id, job)) throw httpError(409, t('server.accountBusy', { name: PROVIDERS[id].name }));
    }

    /** Puts one of the reader's waiting accounts in the place of the one in use. */
    async function change(req, res) {
        const id = req.params.provider, uid = req.user.uid, number = Number(req.body?.account);
        let lock;
        try {
            if (!Object.hasOwn(PROVIDERS, id)) throw httpError(404, t('server.unknownProvider'));
            lock = coordinator.acquireLock(uid, id, 'switch');
            requireIdle(uid, id, lock.job);
            const { piHome } = coordinator.pathsFor(uid);
            if (!slots.list(piHome, id).others.some(other => other.number === number)) throw httpError(404, t('server.noSuchAccount'));
            await piDriver.disposeUserSessions?.(piHome).catch(() => {});
            const linked = await piDriver.status(id, piHome).catch(() => null), before = await slots.park(piHome, id);
            if (!linked) await slots.drop(piHome, id, before);
            await slots.bring(piHome, id, number);
            res.json(await coordinator.providerState(uid, id));
        } catch (err) {
            sendError(res, err.statusCode ? err : httpError(500, t('server.switchFailed')));
        } finally {
            lock?.release();
        }
    }

    async function connect(req, res) {
        const id = req.params.provider;
        const uid = req.user.uid;
        if (!Object.hasOwn(PROVIDERS, id)) {
            return sendError(res, httpError(404, t('server.unknownProvider')));
        }
        // A fresh login may replace the same user's abandoned login. Wait for
        // provider cleanup before opening the same isolated credential profile.
        let lock;
        try {
            const previous = coordinator.getActiveJob(uid, id);
            if (previous?.kind === 'connect') {
                previous.controller.abort(httpError(409, t('server.loginReplaced')));
                await previous.promise;
                if (res.destroyed) return;
            }
            lock = coordinator.acquireLock(uid, id, 'connect');
        } catch (err) {
            return sendError(res, err);
        }

        const { job, controller, signal, release } = lock;
        const { piHome } = coordinator.pathsFor(uid);
        const requestedMethod = (id === 'gemini' && (req.body?.method === 'pro' || req.body?.method === 'ultra'))
            ? req.body.method
            : undefined;
        res.once('close', () => { if (!res.writableEnded) controller.abort(); });
        const timer = setTimeout(() => controller.abort(httpError(504, t('server.loginTimeout'))), loginTimeoutMs);
        timer.unref?.();

        let stream = null, parked = null;
        try {
            // Another account beside the one in use, which waits meanwhile and comes back if this login fails.
            if (req.body?.add === true && await piDriver.status(id, piHome, { signal }).catch(() => null)) {
                if (slots.list(piHome, id).others.length + 1 >= slots.MAX_ACCOUNTS) throw httpError(409, t('server.accountsFull', { count: slots.MAX_ACCOUNTS }));
                requireIdle(uid, id, job);
                await piDriver.disposeUserSessions?.(piHome).catch(() => {});
                parked = await slots.park(piHome, id);
            }
            if (id === 'gemini' && requestedMethod && piDriver.geminiModes) {
                const modes = await piDriver.geminiModes(piHome, { signal }).catch(() => null);
                if (requestedMethod === 'pro' && modes?.proLinked) {
                    throw httpError(409, t('server.unlinkPro'));
                }
                if (requestedMethod === 'ultra' && modes?.ultraLinked) {
                    throw httpError(409, t('server.unlinkUltra'));
                }
            } else if (await piDriver.status(id, piHome, { signal }).catch(() => null)) {
                throw httpError(409, t('server.unlinkPi'));
            }
            signal.throwIfAborted();
            stream = coordinator.beginNdjson(res, signal);
            await piDriver.login(id, piHome, {
                signal,
                emit: stream.emit,
                method: requestedMethod,
                onInput(input, meta = {}) {
                    job.flow = randomUUID();
                    job.input = input;
                    stream.emit({
                        flow: job.flow,
                        ...(meta.label ? { promptLabel: meta.label } : {}),
                        ...(meta.placeholder ? { promptPlaceholder: meta.placeholder } : {})
                    });
                }
            });
            signal.throwIfAborted();
            if (slots.isDouble(piHome, id)) throw httpError(409, t('server.accountTwice'));
            parked = null;
            job.input = null;
            stream.finish();
        } catch (err) {
            stream?.cleanup();
            if (parked) {
                await piDriver.disconnect(id, piHome, { mode: 'all' }).catch(() => {});
                await slots.bring(piHome, id, parked).catch(error => console.warn('[accounts]', error.message));
            }
            if (signal.aborted) {
                if (!res.destroyed && !res.writableEnded) {
                    const reason = signal.reason;
                    if (reason?.statusCode) {
                        if (res.headersSent) res.end(JSON.stringify({ error: reason.message }) + '\n');
                        else sendError(res, reason);
                    } else res.end();
                }
            } else {
                const error = err.statusCode ? err : httpError(500, t('server.linkFailed'));
                if (res.headersSent) { stream?.emit({ error: error.message }); res.end(); }
                else sendError(res, error);
            }
        } finally {
            clearTimeout(timer);
            job.input = null;
            release();
        }
    }

    function confirm(req, res) {
        const id = req.params.provider;
        const uid = req.user.uid;
        if (!Object.hasOwn(PROVIDERS, id)) {
            return sendError(res, httpError(404, t('server.unknownProvider')));
        }
        const pending = coordinator.getActiveJob(uid, id);
        if (!pending?.input || pending.uid !== uid || pending.flow !== req.body?.flow || pending.controller.signal.aborted) {
            return res.status(409).json({ error: t('server.noPendingLogin') });
        }
        const rawCode = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
        if (!/^[a-zA-Z0-9._~%+#=\/:?&@-]{6,2048}$/.test(rawCode)) {
            return res.status(400).json({ error: t('server.codeOnly') });
        }
        const accept = pending.input;
        pending.input = null;
        accept(rawCode);
        return res.json({ done: true });
    }

    async function disconnect(req, res) {
        const id = req.params.provider;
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
        const { job, signal, release } = lock;
        const { piHome } = coordinator.pathsFor(uid);
        const other = Number(req.body?.account || req.query?.account);
        const mode = req.body?.mode || req.query?.mode || 'all';
        try {
            if (other) {
                if (slots.list(piHome, id).others.some(({ number }) => number === other)) await slots.drop(piHome, id, other);
                return res.json({ done: true });
            }
            await coordinator.abortJobs(uid, { providerId: id, except: job });
            await piDriver.disposeUserSessions?.(piHome).catch(() => {});
            await piDriver.disconnect(id, piHome, { signal, mode }).catch(() => {});
            const [next] = slots.list(piHome, id).others;
            if (next && !await piDriver.status(id, piHome, { signal }).catch(() => null)) await slots.bring(piHome, id, next.number);
            res.json({ done: true });
        } catch (err) {
            sendError(res, err.statusCode ? err : httpError(500, t('server.unlinkFailed')));
        } finally {
            release();
        }
    }

    return { listAccounts, connect, confirm, change, disconnect };
}

module.exports = { createAiAccountsController };
