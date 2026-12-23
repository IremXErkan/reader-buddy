'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createWikiTools } = require('./src/services/ai/wiki/tools.service');
const pi = require('./src/services/ai/providers/pi-runtime.service');
const acp = require('./src/services/ai/providers/acp-provider.service');
const { parseModularWiki } = require('./src/services/ai/wiki/wiki.service');

const data = response => JSON.parse(response.content[0].text);
const source = (id, text, bookId = 'own') => ({ id, text, meta: {
    bookId, pdf: false, section: 3, sectionStartChar: 120, sectionLength: 1000,
    startChar: 2120, totalChars: 10000, totalPages: 100
} });

async function toolsFor(context, webOptions) {
    const { Type } = await pi.loadPi();
    return Object.fromEntries(createWikiTools(Type, () => context, null, webOptions).map(tool => [tool.name, tool]));
}

test('book research searches outside the current chunk and retains exact source positions without opening OS paths', async () => {
    const initial = source('C1', 'The first clue is introduced.');
    const later = source('C2', 'At last the diary reveals the hidden chamber.');
    const ctx = { sources: [initial], bookSources: [initial, later], signal: new AbortController().signal };
    const tools = await toolsFor(ctx);
    const hits = data(await tools.grep.execute('g', { pattern: 'diary.*chamber' })).hits;
    assert.equal(hits[0].source, 'C2');
    assert.match(hits[0].text, /diary reveals/);
    assert.equal(ctx.sources[1], later, 'retrieved canonical source is registered, not a copied snippet');
    const parsed = parseModularWiki(JSON.stringify({ groups: [{ title: 'Clues', articles: [{ title: 'Diary',
        paragraphs: [{ text: 'A chamber is revealed.', source: 'C2', quote: 'diary reveals' }]
    }] }] }), ctx.sources);
    assert.equal(parsed.groups[0].articles[0].firstPos.sectionChar, 132);
    assert.equal(parsed.groups[0].articles[0].firstPos.bookId, 'own');
    for (const target of ['../reader.db', 'C:/Windows/system.ini', '/etc/passwd', '.env', 'other/C2']) {
        await assert.rejects(tools.read.execute('r', { path: target }), /çalışma alanında/);
    }
    assert.equal(data(await tools.read.execute('r', { path: 'C2', offset: 12, limit: 13 })).text, 'diary reveals');
    await assert.rejects(tools.read.execute('r', { path: 'C2', book: 'another-user' }), /çalışma alanında/);
    assert.deepEqual(data(await tools.ls.execute('l', { limit: 1 })).sources.map(s => s.path), ['C1']);
    assert.equal(data(await tools.ls.execute('l', { limit: 1 })).nextOffset, 1);
    assert.deepEqual(data(await tools.ls.execute('l', { offset: 1 })).sources.map(s => s.path), ['C2']);
});

test('search pagination, invalid regex, cancellation and pathological regex are bounded', async () => {
    const controller = new AbortController();
    const ctx = { sources: [], bookSources: [source('C1', 'one one one')], signal: controller.signal };
    const tools = await toolsFor(ctx);
    const first = data(await tools.grep.execute('g', { pattern: 'one', limit: 1 }));
    assert.equal(first.nextOffset, 1);
    assert.equal(data(await tools.grep.execute('g', { pattern: 'one', offset: 2, limit: 1 })).nextOffset, null);
    await assert.rejects(tools.grep.execute('g', { pattern: '[' }), /Geçersiz/);
    assert.equal(data(await tools.grep.execute('g', { pattern: '[', literal: true })).hits.length, 0);
    ctx.bookSources = [source('C1', 'a'.repeat(50000) + '!')];
    await assert.rejects(tools.grep.execute('g', { pattern: '(a+)+$' }), /süre sınırını/);
    const pending = tools.grep.execute('g', { pattern: '(a+)+$' });
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await assert.rejects(tools.read.execute('r', { path: 'C1' }), { name: 'AbortError' });
});

test('web tools return external references without registering them as book evidence and reject private targets', async () => {
    const ctx = { sources: [], signal: new AbortController().signal };
    const tools = await toolsFor(ctx, {
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchFn: async url => {
            if (url.includes('search.brave.com')) return Response.json({ web: { results: [{ title: 'Context', url: 'https://example.org/context', description: 'External context' }] } });
            if (url.includes('tavily.com')) return Response.json({ results: [{ title: 'Context', url: 'https://example.org/context', content: 'External context' }] });
            return new Response(url.includes('duckduckgo')
                ? '<div class="result__body"><a class="result__a" href="https://example.org/context">Context</a><a class="result__snippet">External context</a></div>'
                : '<h1>Context</h1><p>External information</p>', { headers: { 'content-type': 'text/html' } });
        }
    });
    const search = data(await tools.web_search.execute('s', { query: 'context' }));
    assert.equal(search.results[0].url, 'https://example.org/context');
    const page = data(await tools.web_fetch.execute('f', { url: search.results[0].url }));
    assert.match(page.text, /External information/);
    assert.deepEqual(ctx.sources, []);
    await assert.rejects(tools.web_fetch.execute('f', { url: 'http://127.0.0.1/private' }), /Özel veya yerel/);
});

test('stateless Pi runner executes real book and web tools through ACP and never carries previous-turn book access', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-wiki-research-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const originalFetch = global.fetch;
    t.mock.method(global, 'fetch', (url, options) => String(url) === 'https://93.184.216.34/context'
        ? Promise.resolve(new Response('<p>External meaning.</p>', { headers: { 'content-type': 'text/html' } }))
        : originalFetch(url, options));
    let config, requestId = 0, turn = 0;
    const call = async (name, args) => {
        const response = await originalFetch(config.url, {
            method: 'POST', headers: { Authorization: config.headers[0].value, 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method: 'tools/call', params: { name, arguments: args } })
        });
        const message = await response.json();
        if (message.error) throw new Error(JSON.stringify(message.error));
        return message.result;
    };
    const clientFactory = () => {
        const listeners = new Set();
        return {
            isAlive: false, setPermissionHandler() {},
            onSessionUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn); },
            async start() { this.isAlive = true; },
            async newSession(params) {
                config = params.mcpServers.find(server => server.name === 'pi');
                return { sessionId: 'turn-' + (++turn), models: { availableModels: [{ modelId: 'gemini-4-neon-low' }], currentModelId: 'gemini-4-neon-low' } };
            },
            async setConfigOption(_sid, id, value) { return { configOptions: [{ id, category: id, currentValue: value, options: [] }] }; },
            async setModel() {},
            async prompt(params) {
                let answer;
                if (turn === 3) {
                    answer = [config ? 'with tools' : 'without tools', /RESEARCH & VERIFICATION TOOLS/u.test(JSON.stringify(params.prompt)) ? 'told of them' : 'told of none'].join(', ');
                } else if (turn === 1) {
                    const book = data(await call('read', { path: 'C1' }));
                    const web = data(await call('web_fetch', { url: 'https://93.184.216.34/context' }));
                    answer = book.text + ' / ' + web.text;
                } else {
                    const previous = await call('read', { path: 'C1' });
                    assert.ok(previous.isError, 'previous book must not be available in the new turn');
                    answer = data(await call('read', { path: 'C2' })).text;
                }
                for (const fn of listeners) fn({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: answer } } });
                return { stopReason: 'end_turn' };
            },
            cancel() {}, async closeSession() {}, async stop() { this.isAlive = false; }
        };
    };
    const runner = pi.createPromptRunner('gemini', dir, {
        model: 'gemini-4-neon-low', wikiTools: true, clientFactory,
        prepareRuntime: async ({ piHome, cwd }) => {
            const { agentPkg, aiPkg, Type } = await pi.loadPi();
            const runtime = await agentPkg.ModelRuntime.create({ authPath: path.join(piHome, 'auth.json'), modelsPath: path.join(piHome, 'models.json'), modelsStorePath: path.join(piHome, 'models-store.json'), refreshOnCreate: false, allowModelNetwork: false });
            const handle = acp.registerProviderOnRuntime(runtime, aiPkg, { piHome, cwd, clientFactory });
            return { agentPkg, aiPkg, Type, runtime, modelObj: runtime.getModel('antigravity', 'gemini-4-neon'), chosen: { id: 'gemini-4-neon-low', thinkingLevel: 'low' }, runtimeProviderId: 'antigravity', resetSession: () => handle.resetSession(), cleanup: () => handle.shutdown() };
        }
    });
    t.after(() => runner.dispose());
    assert.equal(await runner.run({ prompt: 'Read and check context.', sources: [source('C1', 'A canonical book passage.')] }), 'A canonical book passage. / External meaning.');
    assert.equal(await runner.run({ prompt: 'Read this book only.', sources: [source('C2', 'Different book passage.', 'second')] }), 'Different book passage.');
    assert.equal(await runner.run({ prompt: 'Everything is in here.', tools: false }), 'without tools, told of none');
});
