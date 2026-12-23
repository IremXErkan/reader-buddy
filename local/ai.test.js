'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const express = require('express');
const { registerAiRoutes, accessPolicy } = require('./src/routes/ai.routes');
const { buildStatelessPrompt } = require('./src/controllers/ai-chats.controller');
const { extractAgyLoginLink, parseAgyIdentity } = require('./src/services/ai/providers/agy-cli.service');
const registry = require('./src/services/ai/registry.service');

test('local access stays on loopback and a public address always requires accounts', () => {
    const canUse = accessPolicy({ mode: 'local', origin: 'https://books.example', accountsDisabled: () => true });
    const req = (host, ip, other = {}) => ({ get: name => name === 'Host' ? host : other[name], secure: true, socket: { remoteAddress: ip } });
    assert.ok(canUse(req('localhost:3000', '127.0.0.1')));
    assert.ok(!canUse(req('localhost:3000', '10.0.0.1')));
    assert.ok(!canUse(req('localhost:3000', '127.0.0.1', { 'CF-Connecting-IP': '10.0.0.1' })));
    assert.ok(!canUse(req('books.example', '127.0.0.1')));
    assert.throws(() => accessPolicy({ origin: 'http://books.example' }));
});

test('agy helper only admits official Google Antigravity OAuth URLs and hashes user email identities', () => {
    const validLink = 'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc';
    assert.equal(extractAgyLoginLink('Open: ' + validLink), validLink);
    assert.equal(extractAgyLoginLink(validLink.replace('accounts.google.com', 'accounts.google.com.evil.example')), null);
    assert.equal(extractAgyLoginLink(validLink.replace('antigravity.google', 'localhost')), null);
    const idA = parseAgyIdentity('Signed in as a@example.org (Google OAuth).', '', 0);
    const idB = parseAgyIdentity('Signed in as b@example.org (Google OAuth).', '', 0);
    assert.ok(idA && idB);
    assert.notEqual(idA, idB);
    assert.doesNotMatch(idA, /@/);
    assert.equal(parseAgyIdentity('Signed in as a@example.org (Google OAuth).', '', 1), null);
});

test('stateless chat prompt uses only owned book title and reader position and validates inputs', () => {
    const prompt = buildStatelessPrompt(
        { mode: 'chat', question: 'Nedir?', excerpt: 'semaphore', page: 25, section: '9.7', title: 'spoof' },
        { title: 'Operating Systems', userId: 'private' }
    );
    const data = JSON.parse(prompt.split('\n').at(-1));
    assert.deepEqual(data.book, { title: 'Operating Systems', page: 25, section: '9.7' });
    assert.equal(data.passage, 'semaphore');
    assert.doesNotMatch(prompt, /private|spoof/);
    assert.throws(() => buildStatelessPrompt({ mode: 'chat', question: '?', page: -1 }));
    assert.throws(() => buildStatelessPrompt({ mode: 'wiki', excerpt: ' ' }));
    assert.throws(() => buildStatelessPrompt({ mode: 'chat', question: 'x'.repeat(3001) }));
});

// Exercise the streaming HTTP protocol for Pi accounts without requiring a live subscription.
async function fixture(t, { loginTimeoutMs } = {}) {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-ai-test-'));
    const app = express();
    app.use(express.json());
    const calls = [];
    const linked = new Map();

    const mockPi = {
        modelsFor: registry.modelsFor,
        defaultModelFor: registry.defaultModelFor,
        chooseModel: registry.chooseModel,
        async status(id, piHome) {
            if (id === 'grok') return null;
            return linked.get(`${piHome}:${id}`) || null;
        },
        async login(id, piHome, { onInput, signal, emit }) {
            if (id === 'grok') throw Object.assign(new Error('Shared session'), { statusCode: 409 });
            emit({ url: 'https://accounts.google.com/o/oauth2/v2/auth' });
            const code = await new Promise((resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                onInput(resolve, { label: 'Paste code', placeholder: 'code' });
            });
            assert.match(code, /^(approved|http:\/\/127\.0\.0\.1:51234\/oauth2callback\?)/);
            linked.set(`${piHome}:${id}`, 'pi:oauth');
            return 'pi:oauth';
        },
        async disconnect(id, piHome) {
            linked.delete(`${piHome}:${id}`);
        },
        async disposeUserSessions(piHome) {
            for (const key of [...linked.keys()]) {
                if (key.startsWith(`${piHome}:`)) linked.delete(key);
            }
        },
        async disposeAllSessions() {},
        async runPrompt(id, piHome, { prompt, model, emit }) {
            calls.push({ id, piHome, prompt, model });
            emit({ text: 'answer' });
            return 'answer';
        }
    };

    const ai = registerAiRoutes(app, {
        DATA_DIR: data,
        loginTimeoutMs,
        canUse: () => true,
        requireAuth(req, _res, next) { req.user = { uid: req.get('X-Test-Account') }; next(); },
        ownedBook() {},
        sendError(res, error) { res.status(error.statusCode || 500).json({ error: error.message }); }
    }, mockPi);

    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await ai.stop();
        server.closeAllConnections();
        server.close();
        await fs.rm(data, { recursive: true, force: true, maxRetries: 3 });
    });

    const base = 'http://127.0.0.1:' + server.address().port;
    const request = (user, route, body = {}, method = null) => {
        const m = method || (route === 'accounts' ? 'GET' : 'POST');
        const headers = { 'X-Test-Account': user, 'X-Reader-AI': '1', Origin: base };
        if (m !== 'GET' && m !== 'DELETE') headers['Content-Type'] = 'application/json';
        return fetch(base + '/api/ai/' + route, {
            method: m,
            headers,
            body: (m === 'GET' || m === 'DELETE') ? undefined : JSON.stringify(body)
        });
    };

    async function start(user, provider = 'gemini') {
        const response = await request(user, `accounts/${provider}/connect`, {});
        const stream = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let flow = null;
        while (!flow) {
            const chunk = await stream.read();
            if (chunk.done) break;
            for (const line of chunk.value.trim().split('\n').filter(Boolean)) {
                const ev = JSON.parse(line);
                if (ev.flow) flow = ev.flow;
            }
        }
        return { stream, confirmation: { flow, code: 'approved' } };
    }

    return { request, start, calls, ai };
}

test('two simultaneous Pi logins have separate profiles, one-use confirmations and independent RESTful disconnects', async t => {
    const { request, start, calls, ai } = await fixture(t);
    const a = await start('a'), b = await start('b');
    assert.notEqual(a.confirmation.flow, b.confirmation.flow);
    assert.equal((await request('b', 'accounts/gemini/confirm', a.confirmation)).status, 409);
    assert.equal((await request('a', 'accounts/gemini/confirm', { ...a.confirmation, code: 'bad\ninput' })).status, 400);

    for (const [uid, login] of [['a', a], ['b', b]]) {
        assert.equal((await request(uid, 'accounts/gemini/confirm', login.confirmation)).status, 200);
        assert.ok(JSON.parse((await login.stream.read()).value).done);
        assert.equal((await request(uid, 'accounts/gemini/confirm', login.confirmation)).status, 409);
        const model = uid === 'a' ? 'gemini-4-hydrogen-high' : 'gemini-4-carbon-medium';
        const result = await request(uid, 'chats/ask', { provider: 'gemini', mode: 'chat', question: 'Question ' + uid, model });
        assert.deepEqual((await result.text()).trim().split('\n').map(JSON.parse), [{ text: 'answer' }, { done: true }]);
    }

    assert.notEqual(calls[0].piHome, calls[1].piHome);
    assert.deepEqual(calls.map(c => c.model), ['gemini-4-hydrogen-high', 'gemini-4-carbon-medium']);
    assert.equal((await request('a', 'chats/ask', { provider: 'gemini', mode: 'chat', question: 'Test', model: '--settings' })).status, 400);
    assert.equal(calls.length, 2);
    assert.doesNotMatch(calls[1].prompt, /Question a/);

    // RESTful DELETE /api/ai/accounts/:provider
    assert.equal((await request('a', 'accounts/gemini', {}, 'DELETE')).status, 200);
    const linkedState = async uid => (await (await request(uid, 'accounts')).json()).find(item => item.id === 'gemini').linked;
    assert.equal(await linkedState('a'), false);
    assert.equal(await linkedState('b'), true);
    await ai.forget('b');
    assert.equal(await linkedState('b'), false);
});

test('aborted login never enables model calls and failed provider login returns 409', async t => {
    const { request, start, calls, ai } = await fixture(t);
    const grokRes = await request('a', 'accounts/grok/connect', {});
    const grokBody = await grokRes.text();
    assert.match(grokBody, /Shared session/);

    const { stream, confirmation } = await start('a');
    await stream.cancel();
    await ai.forget('a');
    assert.equal((await request('a', 'accounts/gemini/confirm', confirmation)).status, 409);
    assert.equal((await request('a', 'chats/ask', { provider: 'gemini', mode: 'chat', question: 'Test' })).status, 409);
    assert.deepEqual(calls, []);
});

test('an abandoned login cannot block another user and retry replaces only the same login', async t => {
    const { request, start } = await fixture(t);
    const abandoned = await start('a');
    const independent = await start('b');
    const retry = await start('a');
    assert.notEqual(retry.confirmation.flow, abandoned.confirmation.flow);
    assert.match((await abandoned.stream.read()).value, /önceki bekleyen girişi iptal etti/);
    assert.equal((await request('a', 'accounts/gemini/confirm', abandoned.confirmation)).status, 409);
    for (const [uid, login] of [['b', independent], ['a', retry]]) {
        assert.equal((await request(uid, 'accounts/gemini/confirm', login.confirmation)).status, 200);
        assert.ok(JSON.parse((await login.stream.read()).value).done);
    }
});

test('an unconfirmed login times out, invalidates its code and releases the lock', async t => {
    const { request, start } = await fixture(t, { loginTimeoutMs: 300 });
    const abandoned = await start('a');
    assert.match((await abandoned.stream.read()).value, /süre doldu/);
    assert.equal((await request('a', 'accounts/gemini/confirm', abandoned.confirmation)).status, 409);
    const retry = await start('a');
    assert.equal((await request('a', 'accounts/gemini/confirm', retry.confirmation)).status, 200);
    assert.ok(JSON.parse((await retry.stream.read()).value).done);
});

test('library map jobs and classification respect the selected Pi account', async t => {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-map-route-'));
    const app = express();
    app.use(express.json());
    const calls = [];
    const seenLimits = [];
    let runnersCreated = 0;
    let runnersDisposed = 0;
    const pi = {
        ...registry,
        geminiModes: async () => ({ activeMode: 'pro', proAvailable: true, proLinked: true, ultraLinked: false }),
        status: async id => (id !== 'grok' ? 'pi:oauth' : null),
        async resolveModelLimits(_id, _home, model) {
            return model === 'gpt-6-luna'
                ? { contextWindow: 272000, maxTokens: 128000 }
                : { contextWindow: 1000000, maxTokens: 65536 };
        },
        createPromptRunner(id, _home, { model }) {
            runnersCreated++;
            return {
                async run({ prompt }) {
                    calls.push([id, model, prompt]);
                    return 'ok';
                },
                async dispose() { runnersDisposed++; }
            };
        },
        async runPrompt(id, _home, { model, prompt }) {
            calls.push([id, model, prompt]);
            if (id === 'claude') throw Object.assign(new Error('Pi offline'), { statusCode: 502 });
            return 'ok';
        }
    };
    const classificationOptions = [];
    const library = {
        async classify(_uid, _versions, run, _signal, options) {
            classificationOptions.push(options);
            await run('classify');
            return [];
        },
        start(_uid, { provider, engine, model, contextWindow, maxTokens, run, fullRebuild }) {
            seenLimits.push({ contextWindow, maxTokens });
            return { state: { provider, engine, model }, task: run(fullRebuild ? 'rebuild' : 'incremental') };
        }
    };
    const ai = registerAiRoutes(app, {
        DATA_DIR: data,
        library,
        canUse: () => true,
        requireAuth(req, _res, next) { req.user = { uid: 'u' }; next(); },
        sendError(res, e) { res.status(e.statusCode || 500).json({ error: e.message }); }
    }, pi);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await ai.stop();
        server.closeAllConnections();
        server.close();
        await fs.rm(data, { recursive: true, force: true });
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = (body, action = 'jobs') => fetch(base + '/api/ai/library/' + action, {
        method: 'POST',
        headers: { 'X-Reader-AI': '1', Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({ full: [], ...body })
    });
    const gpt = { provider: 'gpt', model: 'gpt-6-luna' };
    for (const fullRebuild of [false, true]) {
        const res = await request({ ...gpt, fullRebuild });
        assert.equal(res.status, 202);
        assert.deepEqual((await res.json()).state, { ...gpt, engine: 'pi' });
    }
    assert.equal((await request(gpt, 'classify')).status, 200);
    assert.equal((await request({ provider: 'claude', web: true, retry: ['book_a'] }, 'classify')).status, 502);
    assert.deepEqual(classificationOptions, [{ web: false, retry: [] }, { web: true, retry: ['book_a'] }]);
    assert.equal((await request({ provider: 'grok' })).status, 409);
    assert.equal((await request({ provider: 'constructor' })).status, 400);
    assert.equal((await request({ ...gpt, model: 'gemini-4-neon-low' })).status, 400);
    assert.deepEqual(calls, [
        ['gpt', 'gpt-6-luna', 'incremental'],
        ['gpt', 'gpt-6-luna', 'rebuild'],
        ['gpt', 'gpt-6-luna', 'classify'],
        ['claude', registry.defaultModelFor('claude'), 'classify']
    ]);
    assert.equal(runnersCreated, 2);
    assert.equal(runnersDisposed, 2);
    assert.deepEqual(seenLimits, [
        { contextWindow: 272000, maxTokens: 128000 },
        { contextWindow: 272000, maxTokens: 128000 }
    ]);
});

test('POST /api/ai/library/model switches provider and model live mid-job, transfers lock, and rejects unlinked accounts', async t => {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-map-switch-route-'));
    const app = express();
    app.use(express.json());
    const targetSwitches = [];
    let releaseJob;
    let currentState = null;

    const pi = {
        ...registry,
        geminiModes: async () => ({ activeMode: 'pro', proAvailable: true, proLinked: true, ultraLinked: false }),
        status: async id => (id !== 'grok' ? 'pi:oauth' : null),
        resolveModelLimits: async (id) => id === 'gpt'
            ? { contextWindow: 272000, maxTokens: 128000 }
            : { contextWindow: 1048576, maxTokens: 65536 },
        createPromptRunner(id, _home, { model }) {
            return {
                setTarget(next) { targetSwitches.push(next); },
                async run() { return 'ok'; },
                async dispose() {}
            };
        },
        async runPrompt() { return 'ok'; }
    };
    const library = {
        status: () => ({ state: currentState, graph: null }),
        start(_uid, { provider, engine, model }) {
            currentState = { status: 'running', provider, engine, model };
            const task = new Promise(resolve => { releaseJob = resolve; }).then(() => { currentState = { ...currentState, status: 'ready' }; });
            return { state: currentState, task };
        },
        switchModel(_uid, { provider, model, contextWindow, maxTokens }) {
            currentState = { ...currentState, provider, model, contextWindow, maxTokens };
            return currentState;
        }
    };
    const ai = registerAiRoutes(app, {
        DATA_DIR: data,
        library,
        canUse: () => true,
        requireAuth(req, _res, next) { req.user = { uid: 'u' }; next(); },
        sendError(res, e) { res.status(e.statusCode || 500).json({ error: e.message }); }
    }, pi);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        releaseJob?.();
        await ai.stop();
        server.closeAllConnections();
        server.close();
        await fs.rm(data, { recursive: true, force: true });
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    const post = (p, body) => fetch(base + p, {
        method: 'POST',
        headers: { 'X-Reader-AI': '1', Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });

    // No running job -> 409
    assert.equal((await post('/api/ai/library/model', { provider: 'gpt', model: 'gpt-6-luna' })).status, 409);

    // Start job on Gemini
    const started = await post('/api/ai/library/jobs', { provider: 'gemini', model: 'gemini-4-neon-low', full: [] });
    assert.equal(started.status, 202);

    // Unlinked provider -> 409, job keeps running cleanly
    assert.equal((await post('/api/ai/library/model', { provider: 'grok' })).status, 409);

    // Live cross-provider switch Gemini -> GPT transfers lock and switches runner target
    const switched = await post('/api/ai/library/model', { provider: 'gpt', model: 'gpt-6-luna' });
    assert.equal(switched.status, 200);
    const body = await switched.json();
    assert.equal(body.state.provider, 'gpt');
    assert.equal(body.state.model, 'gpt-6-luna');
    assert.equal(body.state.contextWindow, 272000);
    assert.deepEqual(targetSwitches, [{ id: 'gpt', model: 'gpt-6-luna' }]);

    // After transfer, GPT is now locked (409) while Gemini is free
    assert.equal((await post('/api/ai/library/classify', { provider: 'gpt' })).status, 409);

    releaseJob();
});

test('Gemini supports separate Google AI Pro (method: pro) and Ultra (method: ultra) modes in Pi routes', async t => {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-ai-gemini-modes-'));
    const app = express();
    app.use(express.json());
    const linkedModes = new Map();
    const calls = [];
    const mockPi = {
        modelsFor: () => [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' }],
        defaultModelFor: () => 'gemini-4-neon-low',
        chooseModel: (_id, m) => ({ id: m || 'gemini-4-neon-low', modelId: 'gemini-4-neon', thinkingLevel: 'low' }),
        async geminiModes(piHome) {
            const proLinked = linkedModes.has(`${piHome}:pro`);
            const ultraLinked = linkedModes.has(`${piHome}:ultra`);
            return { proAvailable: true, proLinked, ultraLinked, activeMode: proLinked ? 'pro' : ultraLinked ? 'ultra' : null };
        },
        async status(id, piHome) {
            if (id !== 'gemini') return null;
            return linkedModes.get(`${piHome}:pro`) || linkedModes.get(`${piHome}:ultra`) || null;
        },
        async login(id, piHome, { method }) {
            calls.push({ op: 'login', id, method });
            linkedModes.set(`${piHome}:${method || 'pro'}`, method === 'ultra' ? 'pi:oauth' : 'pi:acp');
        },
        async disconnect(id, piHome, { mode } = {}) {
            calls.push({ op: 'disconnect', id, mode });
            if (mode === 'pro' || mode === 'all' || !mode) linkedModes.delete(`${piHome}:pro`);
            if (mode === 'ultra' || mode === 'all' || !mode) linkedModes.delete(`${piHome}:ultra`);
        },
        async runPrompt() { return 'ok'; }
    };
    const ai = registerAiRoutes(app, {
        DATA_DIR: data,
        canUse: () => true,
        requireAuth(req, _res, next) { req.user = { uid: 'u1' }; next(); },
        ownedBook() {},
        sendError(res, e) { res.status(e.statusCode || 500).json({ error: e.message }); }
    }, mockPi);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await ai.stop();
        server.closeAllConnections();
        server.close();
        await fs.rm(data, { recursive: true, force: true, maxRetries: 3 });
    });

    const base = 'http://127.0.0.1:' + server.address().port;
    const req = (route, body, method = null) => {
        const m = method || (route === 'accounts' ? 'GET' : 'POST');
        return fetch(base + '/api/ai/' + route, {
            method: m,
            headers: { 'X-Reader-AI': '1', Origin: base, ...(m === 'GET' || m === 'DELETE' ? {} : { 'Content-Type': 'application/json' }) },
            body: (m === 'GET' || m === 'DELETE') ? undefined : JSON.stringify(body || {})
        });
    };

    await (await req('accounts/gemini/connect', { method: 'pro' })).text();
    await (await req('accounts/gemini/connect', { method: 'ultra' })).text();
    const acc = (await (await req('accounts')).json()).find(a => a.id === 'gemini');
    assert.equal(acc.piProAvailable, true);
    assert.equal(acc.piProLinked, true);
    assert.equal(acc.piUltraLinked, true);
    assert.equal(acc.piMode, 'pro');

    assert.equal((await req('accounts/gemini?mode=pro', null, 'DELETE')).status, 200);
    const afterDiscPro = (await (await req('accounts')).json()).find(a => a.id === 'gemini');
    assert.equal(afterDiscPro.piProLinked, false);
    assert.equal(afterDiscPro.piUltraLinked, true);
    assert.equal(afterDiscPro.piMode, 'ultra');
    assert.ok(calls.some(c => c.op === 'login' && c.method === 'pro'));
    assert.ok(calls.some(c => c.op === 'disconnect' && c.mode === 'pro'));
});

test('RESTful chat CRUD, session eviction on delete/disconnect/stop, and wrapper stripping', async t => {
    const { openLibraryStore } = require('./library-store');
    const { createChatStore } = require('./src/models/chat.model');
    const { createChatBooks } = require('./src/services/ai/books.service');
    const { createChatAgent } = require('./src/services/ai/chat/chat-agent.service');

    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-ai-hide-ui-'));
    const { db, books } = openLibraryStore(data);
    books.add({ id: 'b1', userId: 'u1', title: 'Sapiens', fileName: 's.epub', bookUrl: '/uploads/s.epub', addedAt: 1 });
    const chatStore = createChatStore(db);
    const chatBooks = createChatBooks({ books, pdfText: { eachPageText: async () => {} }, pdfPathFor: () => path.join(data, 's.epub'), archivePathFor: () => path.join(data, 's.epub') });
    const chatAgent = createChatAgent({ chatStore, chatBooks });

    const evicted = [];
    const mockPi = {
        modelsFor: () => [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
        defaultModelFor: () => 'claude-sonnet-4-6',
        chooseModel: (_id, m) => ({ id: m || 'claude-sonnet-4-6', modelId: 'claude-sonnet-4-6', thinkingLevel: 'low' }),
        async status(id) { return id === 'claude' ? 'pi:oauth' : null; },
        async runChatTurn({ question, emit }) {
            const raw = `<reader_context>\n[Güncel Okuma Konumu] Sayfa 770\n</reader_context>\nGörünür yanıt: ${question}`;
            emit({ delta: 'Görünür yanıt: ' + question });
            return raw;
        },
        async disconnect() {},
        async disposeChatSession(_piHome, chatId) { evicted.push(['chat', chatId]); },
        async disposeUserSessions(piHome) { evicted.push(['user', piHome]); },
        async disposeAllSessions() { evicted.push(['all']); }
    };

    const app = express();
    app.use(express.json());
    const ai = registerAiRoutes(app, {
        DATA_DIR: data,
        canUse: () => true,
        requireAuth(req, _res, next) { req.user = { uid: 'u1' }; next(); },
        books,
        sendError(res, e) { res.status(e.statusCode || 500).json({ error: e.message }); },
        chatStore,
        chatBooks,
        chatAgent
    }, mockPi);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await ai.stop();
        server.closeAllConnections();
        server.close();
        try { db.close(); } catch {}
        await fs.rm(data, { recursive: true, force: true, maxRetries: 5 });
    });

    const base = 'http://127.0.0.1:' + server.address().port;
    const req = (route, body = null, method = 'POST') => fetch(base + '/api/ai/' + route, {
        method,
        headers: { 'X-Reader-AI': '1', Origin: base, ...(method === 'GET' || method === 'DELETE' ? {} : { 'Content-Type': 'application/json' }) },
        body: (method === 'GET' || method === 'DELETE') ? undefined : JSON.stringify(body || {})
    });

    const ndjson = await (await req('chats/ask', {
        provider: 'claude',
        persistent: true,
        bookId: 'b1',
        question: 'Peugeot nedir?',
        excerpt: 'Ekrandaki pasaj',
        page: 770,
        section: 'Dizin'
    })).text();
    const events = ndjson.trim().split('\n').map(l => JSON.parse(l));
    const chatEvt = events.find(e => e.chat);
    assert.ok(chatEvt?.chat?.id);

    // RESTful GET /api/ai/chats & GET /api/ai/chats/:id & PATCH /api/ai/chats/:id
    const listed = await (await req('chats', null, 'GET')).json();
    assert.equal(listed.chats.length, 1);
    const loaded = await (await req(`chats/${chatEvt.chat.id}`, null, 'GET')).json();
    assert.equal(loaded.messages.length, 2);
    assert.equal(loaded.messages[0].content, 'Peugeot nedir?');
    assert.doesNotMatch(loaded.messages[0].content, /<reader_context>|SPOILER|Okuma Konumu|Pasaj/);
    assert.equal(loaded.messages[1].content, 'Görünür yanıt: Peugeot nedir?');
    assert.doesNotMatch(loaded.messages[1].content, /<reader_context>|Sayfa 770/);

    const patched = await (await req(`chats/${chatEvt.chat.id}`, { title: 'Yeni Başlık' }, 'PATCH')).json();
    assert.equal(patched.chat.title, 'Yeni Başlık');

    // RESTful DELETE /api/ai/chats/:id
    assert.equal((await req(`chats/${chatEvt.chat.id}`, null, 'DELETE')).status, 200);
    assert.ok(evicted.some(([k, v]) => k === 'chat' && v === chatEvt.chat.id));

    assert.equal((await req('accounts/claude', null, 'DELETE')).status, 200);
    assert.ok(evicted.some(([k]) => k === 'user'));

    await ai.stop();
    assert.ok(evicted.some(([k]) => k === 'all'));
});

test('accounts endpoint serves dynamic discovered models and rejects stale models not in live catalog', async t => {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-ai-dyn-'));
    const app = express();
    app.use(express.json());
    const liveModels = [
        { id: 'gemini-helium-low', name: 'Gemini Helium (Low)', modelId: 'gemini-helium', thinkingLevel: 'low', reasoning: true }
    ];
    const mockPi = {
        modelsFor: registry.modelsFor,
        defaultModelFor: registry.defaultModelFor,
        chooseModel: registry.chooseModel,
        async listModelsForUser(id) {
            if (id === 'gemini') return { models: liveModels, defaultModel: 'gemini-helium-low', source: 'acp' };
            return { models: registry.modelsFor(id), defaultModel: registry.defaultModelFor(id), source: 'fallback' };
        },
        async status(id) { return id === 'gemini' ? 'pi:acp' : null; },
        async disposeAllSessions() {},
        async runPrompt(_id, _piHome, { model, emit }) {
            emit({ text: 'ok:' + model });
            return 'ok:' + model;
        }
    };
    const ai = registerAiRoutes(app, {
        DATA_DIR: data,
        canUse: () => true,
        requireAuth(req, _res, next) { req.user = { uid: 'u1' }; next(); },
        ownedBook() {},
        sendError(res, error) { res.status(error.statusCode || 500).json({ error: error.message }); }
    }, mockPi);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await ai.stop();
        server.closeAllConnections();
        server.close();
        await fs.rm(data, { recursive: true, force: true, maxRetries: 5 });
    });

    const base = 'http://127.0.0.1:' + server.address().port;
    const headers = { 'X-Reader-AI': '1', Origin: base, 'Content-Type': 'application/json' };
    const accounts = await (await fetch(base + '/api/ai/accounts', { headers: { 'X-Reader-AI': '1' } })).json();
    const gemini = accounts.find(a => a.id === 'gemini');
    assert.deepEqual(gemini.models.map(m => m.id), ['gemini-helium-low']);
    assert.equal(gemini.defaultModel, 'gemini-helium-low');
    assert.equal(gemini.modelSource, 'acp');

    const bad = await fetch(base + '/api/ai/chats/ask', {
        method: 'POST', headers,
        body: JSON.stringify({ provider: 'gemini', model: 'gemini-3.5-flash-lite', mode: 'chat', question: 'Hi' })
    });
    assert.equal(bad.status, 400);

    const goodRes = await fetch(base + '/api/ai/chats/ask', {
        method: 'POST', headers,
        body: JSON.stringify({ provider: 'gemini', model: 'gemini-helium-low', mode: 'chat', question: 'Hi' })
    });
    assert.equal(goodRes.status, 200);
    assert.match(await goodRes.text(), /ok:gemini-helium-low/);
});
