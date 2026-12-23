'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { registerAiRoutes } = require('./src/routes/ai.routes');
const { userAiPaths, specFor } = require('./src/services/ai/registry.service');

/** The AI routes over a driver whose logins are files, as the real ones are: Gemini's folder and an entry of `auth.json`. */
async function harness(t) {
    const data = await fsp.mkdtemp(path.join(os.tmpdir(), 'reader-slots-'));
    const { piHome } = userAiPaths(data, 'u1'), auth = path.join(piHome, 'auth.json'), linked = path.join(piHome, 'antigravity', 'linked');
    const readAuth = () => { try { return JSON.parse(fs.readFileSync(auth, 'utf8')); } catch { return {}; } };
    const next = { owner: '', fails: false, hold: null };
    const driver = {
        modelsFor: () => [], defaultModelFor: () => null, chooseModel: (_id, m) => ({ id: m }),
        async geminiModes() {
            const on = fs.existsSync(linked);
            return { proAvailable: true, proLinked: on, ultraLinked: false, activeMode: on ? 'pro' : null };
        },
        status: async id => (id === 'gemini' ? fs.existsSync(linked) : !!readAuth()[specFor(id).piProvider]) ? 'pi' : null,
        async login(id) {
            await fsp.mkdir(piHome, { recursive: true });
            if (next.fails) throw Object.assign(new Error('not this time'), { statusCode: 409 });
            if (id !== 'gemini') return fsp.writeFile(auth, JSON.stringify({ ...readAuth(), [specFor(id).piProvider]: { type: 'oauth', accountId: next.owner } }));
            await fsp.mkdir(path.dirname(linked), { recursive: true });
            await fsp.writeFile(linked, next.owner);
        },
        async disconnect(id) {
            if (id === 'gemini') return fsp.rm(path.dirname(linked), { recursive: true, force: true });
            const left = readAuth();
            delete left[specFor(id).piProvider];
            await fsp.writeFile(auth, JSON.stringify(left));
        },
        async runPrompt() { await next.hold; throw Object.assign(new Error('used up'), { statusCode: 429 }); }
    };
    const app = express();
    app.use(express.json());
    const ai = registerAiRoutes(app, {
        DATA_DIR: data, canUse: () => true, ownedBook() {},
        requireAuth(req, _res, go) { req.user = { uid: 'u1' }; go(); },
        sendError(res, error) { res.status(error.statusCode || 500).json({ error: error.message }); }
    }, driver);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await ai.stop();
        server.closeAllConnections();
        server.close();
        await fsp.rm(data, { recursive: true, force: true, maxRetries: 3 });
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async (method, route, body) => {
        const res = await fetch(base + '/api/ai/' + route, {
            method, headers: { 'X-Reader-AI': '1', Origin: base, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {})
        });
        return { status: res.status, text: await res.text() };
    };
    return {
        next, call, readAuth,
        async login(id, owner, body = {}) { next.owner = owner; return call('POST', `accounts/${id}/connect`, body); },
        async state(id) {
            const { linked: on, account, others } = JSON.parse((await call('GET', 'accounts')).text).find(item => item.id === id);
            return { on, account: account.name || account.number, others: others.map(other => other.name || other.number) };
        }
    };
}

test('a second account waits beside the one in use and takes its place when asked', async t => {
    const { login, call, state } = await harness(t);
    await login('gemini', 'one@x.test');
    assert.deepEqual(await state('gemini'), { on: true, account: 'one@x.test', others: [] });
    assert.equal((await login('gemini', 'two@x.test', { method: 'pro' })).status, 409, 'a plain login does not push the account out');
    assert.match((await login('gemini', 'two@x.test', { method: 'pro', add: true })).text, /"done":true/);
    assert.deepEqual(await state('gemini'), { on: true, account: 'two@x.test', others: ['one@x.test'] });
    assert.equal((await call('POST', 'accounts/gemini/switch', { account: 1 })).status, 200);
    assert.deepEqual(await state('gemini'), { on: true, account: 'one@x.test', others: ['two@x.test'] });
    assert.equal((await call('POST', 'accounts/gemini/switch', { account: 7 })).status, 404);
    await call('DELETE', 'accounts/gemini?mode=all');
    assert.deepEqual(await state('gemini'), { on: true, account: 'two@x.test', others: [] }, 'the waiting one follows');
});

test('a login that fails or brings the same account leaves everything as it was', async t => {
    const { next, login, state } = await harness(t);
    await login('gemini', 'one@x.test');
    next.fails = true;
    assert.match((await login('gemini', 'two@x.test', { add: true })).text, /not this time/);
    next.fails = false;
    assert.match((await login('gemini', 'one@x.test', { add: true })).text, /"error"/);
    assert.deepEqual(await state('gemini'), { on: true, account: 'one@x.test', others: [] });
});

test('accounts kept in the shared login file change without touching another provider', async t => {
    const { login, call, state, readAuth } = await harness(t);
    await login('claude', 'mine');
    await login('gpt', 'first');
    await login('gpt', 'second', { add: true });
    const of = id => readAuth()[specFor(id).piProvider]?.accountId;
    assert.deepEqual([of('gpt'), of('claude')], ['second', 'mine']);
    await call('POST', 'accounts/gpt/switch', { account: 1 });
    assert.deepEqual([of('gpt'), of('claude')], ['first', 'mine']);
    await call('DELETE', 'accounts/gpt?account=2');
    assert.deepEqual(await state('gpt'), { on: true, account: 1, others: [] });
});

test('a used-up quota is told apart, and the account stays put while something runs on it', async t => {
    const { next, login, call } = await harness(t);
    await login('gemini', 'one@x.test');
    await login('gemini', 'two@x.test', { add: true });
    let go;
    next.hold = new Promise(resolve => { go = resolve; });
    const asked = call('POST', 'gemini/ask', { question: 'Hi', mode: 'chat' });
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((await call('POST', 'accounts/gemini/switch', { account: 1 })).status, 409);
    go();
    assert.match((await asked).text, /"limited":true/);
    assert.equal((await call('POST', 'accounts/gemini/switch', { account: 1 })).status, 200);
});
