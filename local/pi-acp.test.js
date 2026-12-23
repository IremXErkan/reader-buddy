'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const piAcp = require('./src/services/ai/providers/acp-provider.service');
const piAiAdapter = require('./src/services/ai/providers/pi-runtime.service');

test('AcpRpcConnection handles JSON-RPC request/response, notifications, reverse requests, and cancellation', async () => {
    const clientOut = new PassThrough();
    const clientIn = new PassThrough();
    const clientRpc = new piAcp.AcpRpcConnection(clientIn, clientOut);
    const serverRpc = new piAcp.AcpRpcConnection(clientOut, clientIn);

    const seenUpdates = [];
    clientRpc.onNotification('session/update', params => seenUpdates.push(params));
    clientRpc.onRequest('session/request_permission', async params => ({
        outcome: params?.toolCall?.name === 'call_mcp_tool'
            ? { outcome: 'selected', optionId: 'allow_once' }
            : { outcome: 'cancelled' }
    }));

    serverRpc.onRequest('initialize', async params => ({
        protocolVersion: params.protocolVersion,
        agentInfo: { name: 'Mock AGY ACP' }
    }));
    serverRpc.onRequest('prompt', async params => {
        serverRpc.notify('session/update', { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Selam' } } });
        const perm = await serverRpc.request('session/request_permission', { toolCall: { name: 'call_mcp_tool' } });
        assert.equal(perm.outcome.optionId, 'allow_once');
        return { stopReason: 'end_turn', echoed: params.text };
    });

    const init = await clientRpc.request('initialize', { protocolVersion: 1 });
    assert.equal(init.agentInfo.name, 'Mock AGY ACP');
    const res = await clientRpc.request('prompt', { text: 'Merhaba' });
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(res.echoed, 'Merhaba');
    assert.equal(seenUpdates.length, 1);

    const ac = new AbortController();
    serverRpc.onRequest('slow', () => new Promise(() => {}));
    const pendingAbort = clientRpc.request('slow', {}, { signal: ac.signal });
    ac.abort();
    await assert.rejects(pendingAbort, /aborted/i);

    clientRpc.close();
    serverRpc.close();
});

test('PiMcpToolBridge enforces Bearer auth, serves tools/list, and suspends/resolves tools/call over loopback HTTP', async t => {
    const bridge = new piAcp.PiMcpToolBridge('pi');
    t.after(() => bridge.stop());

    bridge.setTools([
        { name: 'book_search', description: 'Search books', parameters: { type: 'object', properties: { query: { type: 'string' } } } }
    ]);
    const url = await bridge.start();
    const cfg = bridge.getAcpServerConfig();
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    const unauth = await fetch(url, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    const headers = { Authorization: cfg.headers[0].value, 'Content-Type': 'application/json' };
    const initRes = await (await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    })).json();
    assert.equal(initRes.result.serverInfo.name, 'reader-pi-tools');

    const listRes = await (await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    })).json();
    assert.equal(listRes.result.tools.length, 1);
    assert.equal(listRes.result.tools[0].name, 'book_search');

    bridge.setToolCallHandler(call => {
        assert.equal(call.name, 'book_search');
        assert.equal(call.arguments.query, 'Hogwarts');
        setTimeout(() => {
            call.resolve({ content: [{ type: 'text', text: '[S1] Hogwarts Express' }] });
        }, 20);
    });

    const callRes = await (await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'book_search', arguments: { query: 'Hogwarts' } } })
    })).json();
    assert.equal(callRes.result.content[0].text, '[S1] Hogwarts Express');
});

test('decidePermission only allows Reader pi MCP bridge calls and schema reads inside agyHome', () => {
    const agyHome = path.resolve('/tmp/user-a/pi/antigravity');
    const options = [
        { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'deny', kind: 'reject_once', name: 'Reject' }
    ];

    const mcpCall = piAcp.decidePermission({
        toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'pi', ToolName: 'book_search' } },
        options
    }, { agyHome });
    assert.deepEqual(mcpCall, { outcome: { outcome: 'selected', optionId: 'allow' } });

    const directPrefixed = piAcp.decidePermission({
        toolCall: { name: 'mcp__pi__grep', rawInput: {} },
        options
    }, { agyHome });
    assert.deepEqual(directPrefixed, { outcome: { outcome: 'selected', optionId: 'allow' } });

    const singleUnderscore = piAcp.decidePermission({ toolCall: { name: 'mcp_pi_ls', rawInput: {} }, options }, { agyHome });
    assert.deepEqual(singleUnderscore, { outcome: { outcome: 'selected', optionId: 'allow' } });
    const refused = { outcome: { outcome: 'cancelled' } };
    assert.deepEqual(piAcp.decidePermission({ toolCall: { name: 'mcp_pirate_ls' }, options }, { agyHome }), refused);
    assert.deepEqual(piAcp.decidePermission({ toolCall: { name: 'mcp_pi_ls' }, options }, { agyHome, allowTools: false }), refused);

    const schemaRead = piAcp.decidePermission({
        toolCall: { name: 'read_file', rawInput: { Path: path.join(agyHome, '.gemini', 'antigravity', 'mcp', 'pi', 'tools.json') } },
        options
    }, { agyHome });
    assert.deepEqual(schemaRead, { outcome: { outcome: 'selected', optionId: 'allow' } });

    const outsideSchemaTrap = piAcp.decidePermission({
        toolCall: { name: 'read_file', rawInput: { Path: path.resolve('/etc/mcp/pi/secret.json') } },
        options
    }, { agyHome });
    assert.deepEqual(outsideSchemaTrap, refused);

    const shellCall = piAcp.decidePermission({
        toolCall: { name: 'run_command', rawInput: { CommandLine: 'cat /etc/passwd' } },
        options
    }, { agyHome });
    assert.deepEqual(shellCall, refused);
});

test('Pi AgentSession + registerProviderOnRuntime loops real book_search over loopback MCP HTTP bridge with Antigravity ACP', async t => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-pi-acp-e2e-'));
    const piHome = path.join(workDir, 'pi');
    await fs.mkdir(piHome, { recursive: true });
    t.after(() => fs.rm(workDir, { recursive: true, force: true, maxRetries: 3 }));

    const { agentPkg, aiPkg, Type } = await piAiAdapter.loadPi();
    const runtime = await agentPkg.ModelRuntime.create({
        authPath: path.join(piHome, 'auth.json'),
        modelsPath: path.join(piHome, 'models.json'),
        modelsStorePath: path.join(piHome, 'models-store.json'),
        refreshOnCreate: false,
        allowModelNetwork: false
    });

    let seenSystemAppend = '';
    let seenPromptCount = 0;
    let acpShutDown = false;

    const acpHandle = piAcp.registerProviderOnRuntime(runtime, aiPkg, {
        piHome,
        cwd: workDir,
        clientFactory() {
            let mcpCfg = null;
            let permHandler = null;
            const listeners = new Set();
            return {
                isAlive: true,
                setPermissionHandler(h) { permHandler = h; },
                onSessionUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn); },
                async start() { return { protocolVersion: 1 }; },
                async newSession(params) {
                    seenSystemAppend = params?._meta?.antigravity?.systemPrompt?.append || '';
                    mcpCfg = params.mcpServers.find(s => s.name === 'pi');
                    assert.ok(mcpCfg?.url, 'ACP session must receive loopback Pi MCP bridge');
                    return {
                        sessionId: 'acp_sess_1',
                        configOptions: [
                            { id: 'model', category: 'model', currentValue: 'gemini-4-neon-low', options: [{ value: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' }, { value: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }] }
                        ]
                    };
                },
                async setConfigOption(sid, cid, val) {
                    return { configOptions: [{ id: cid, category: cid, currentValue: val, options: [] }] };
                },
                async setModel() {},
                async prompt(params) {
                    seenPromptCount++;
                    // Verify prior ChatGPT context handoff AND system prompt spoiler rules reached ACP
                    assert.match(seenSystemAppend, /SPOILER PROTECTION/);
                    assert.ok(params.prompt.some(b => /Prior turns in this chat/i.test(b.text) && /Onceki GPT yaniti/.test(b.text)));

                    // Verify permission gate blocks dangerous shell even during session
                    const blocked = await permHandler({ toolCall: { name: 'run_command' }, options: [{ optionId: 'a', kind: 'allow_once', name: 'Allow' }] });
                    assert.equal(blocked.outcome.outcome, 'cancelled');

                    // Call Reader's real registered Pi tool via the loopback HTTP MCP bridge!
                    const toolResp = await (await fetch(mcpCfg.url, {
                        method: 'POST',
                        headers: { Authorization: mcpCfg.headers[0].value, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'book_search', arguments: { query: 'Hogwarts' } } })
                    })).json();

                    const textOut = toolResp.result?.content?.[0]?.text || '';
                    assert.match(textOut, /Hogwarts Ekspresi/);
                    for (const fn of listeners) {
                        fn({ sessionId: 'acp_sess_1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Öğrenciler okula Hogwarts Ekspresi [S1] ile gider.' } } });
                    }
                    return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 12 } };
                },
                cancel() {},
                async closeSession() {},
                async stop() { acpShutDown = true; this.isAlive = false; }
            };
        }
    });
    t.after(() => acpHandle.shutdown());

    const systemPrompt = piAiAdapter.buildStaticSystemPrompt({ spoilerMode: 'reading', hasWorkspaceMcp: false })
        + '\n\n'
        + piAiAdapter.buildTurnContextBlock({
            catalog: { activeRef: 'B1', resolve: () => ({ access: { boundaryNote: 'page 50' } }), summaryList: () => [{ ref: 'B0', title: 'HP 1' }] },
            canonical: { id: 'b5', title: 'HP 5' },
            currentContext: { page: 50, section: '5. Bölüm' },
            summary: null
        }).text;

    const resourceLoader = new agentPkg.DefaultResourceLoader({
        cwd: workDir,
        agentDir: piHome,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPromptOverride: () => systemPrompt,
        appendSystemPromptOverride: () => []
    });
    await resourceLoader.reload();

    const sessionManager = agentPkg.SessionManager.inMemory(workDir);
    piAiAdapter.seedSessionMessages(sessionManager, [
        { role: 'user', content: 'Merhaba GPT', provider: 'gpt', createdAt: 1000 },
        { role: 'assistant', content: 'Onceki GPT yaniti', provider: 'gpt', model: 'gpt-6.2-sol', createdAt: 2000 }
    ], runtime);

    const modelObj = runtime.getModel('antigravity', 'gemini-4-neon');
    assert.ok(modelObj);

    const customTools = [
        {
            name: 'book_search',
            label: 'Kitap Ara',
            description: 'Search across library books',
            parameters: Type.Object({ query: Type.String() }),
            async execute(_id, params) {
                assert.equal(params.query, 'Hogwarts');
                return { content: [{ type: 'text', text: '[S1] HP 1 s.94: Hogwarts Ekspresi King\'s Cross 9¾ peronundan kalkar.' }], details: {} };
            }
        }
    ];

    const { session } = await agentPkg.createAgentSession({
        cwd: workDir,
        agentDir: piHome,
        model: modelObj,
        thinkingLevel: 'high',
        modelRuntime: runtime,
        settingsManager: agentPkg.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }, { projectTrusted: false }),
        sessionManager,
        resourceLoader,
        noTools: 'builtin',
        customTools
    });

    await session.prompt('Hangi trenle Hogwarts\'a gidiyorlardı?', { expandPromptTemplates: false });
    const answer = session.getLastAssistantText();
    assert.equal(seenPromptCount, 1);
    assert.match(answer, /Hogwarts Ekspresi \[S1\]/);

    session.dispose();
    await acpHandle.shutdown();
    assert.equal(acpShutDown, true);
});

test('a message longer than one agy turn arrives whole, and a refused tool does not cost the answer', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-acp-long-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const { agentPkg, aiPkg } = await piAiAdapter.loadPi();
    const runtime = await agentPkg.ModelRuntime.create({
        authPath: path.join(dir, 'auth.json'), modelsPath: path.join(dir, 'models.json'),
        modelsStorePath: path.join(dir, 'models-store.json'), refreshOnCreate: false, allowModelNetwork: false
    });
    const seen = [], listeners = new Set();
    let permit;
    const acpHandle = piAcp.registerProviderOnRuntime(runtime, aiPkg, {
        piHome: dir, cwd: dir,
        clientFactory: () => ({
            isAlive: true, setPermissionHandler(fn) { permit = fn; }, async start() {}, async setModel() {}, cancel() {}, async closeSession() {}, async stop() {},
            onSessionUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn); },
            async newSession() { return { sessionId: 'long', models: { availableModels: [{ modelId: 'gemini-4-neon-low' }], currentModelId: 'gemini-4-neon-low' } }; },
            async prompt({ sessionId, prompt }) {
                seen.push(prompt);
                if (/^araç/.test(prompt[0].text)) {
                    await permit({ toolCall: { name: 'run_command' }, options: [{ optionId: 'allow', kind: 'allow_once' }] });
                    return { stopReason: 'end_turn' };
                }
                if (/not available here/.test(prompt[0].text)) {
                    for (const fn of listeners) fn({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Araçsız yanıt' } } });
                    return { stopReason: 'end_turn' };
                }
                const text = /, the last one\./.test(prompt[0].text) ? 'Bütün yanıt' : 'OK';
                for (const fn of listeners) fn({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text } } });
                return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 1 } };
            }
        })
    });
    t.after(() => acpHandle.shutdown());
    // Two-byte letters and emoji: the limit is one of bytes, and no character may be torn.
    const long = Array.from({ length: 9000 }, (_, i) => `[C1#${i}] Şöyle güçlü bir ışık çığ gibi büyüdü 🧙`).join('\n') + '🧙'.repeat(60000);
    const answer = await runtime.streamSimple(runtime.getModel('antigravity', 'gemini-4-neon'),
        { systemPrompt: 'test', messages: [{ role: 'user', content: [{ type: 'text', text: long }], timestamp: 1 }], tools: [] }).result();
    assert.ok(seen.length > 2);
    assert.equal(seen.flatMap(([, ...blocks]) => blocks.map(b => b.text)).join(''), long, 'nothing is lost or changed');
    for (const prompt of seen) assert.ok(Buffer.byteLength(prompt.map(b => b.text).join('')) < 190000);
    assert.equal(answer.content.map(b => b.text).join(''), 'Bütün yanıt', 'the word between the parts is no answer');
    assert.equal(answer.usage.input, 100 * seen.length);

    seen.length = 0;
    const second = await runtime.streamSimple(runtime.getModel('antigravity', 'gemini-4-neon'),
        { systemPrompt: 'test', messages: [{ role: 'user', content: [{ type: 'text', text: 'araç' }], timestamp: 2 }], tools: [] }).result();
    assert.equal(seen.length, 2);
    assert.equal(second.content.map(b => b.text).join(''), 'Araçsız yanıt');
});

test('AcpSessionManager reuses live ACP session for sequential Pro turns and resets only after cross-provider turns', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-acp-switch-'));
    t.after(async () => {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const { agentPkg, aiPkg } = await piAiAdapter.loadPi();
    const { runtime } = await (async () => {
        const authPath = path.join(dir, 'auth.json');
        const rt = await agentPkg.ModelRuntime.create({
            authPath,
            modelsPath: path.join(dir, 'models.json'),
            modelsStorePath: path.join(dir, 'models-store.json'),
            refreshOnCreate: false,
            allowModelNetwork: false
        });
        return { runtime: rt };
    })();

    let newSessionCount = 0;
    const promptsSeen = [];
    const acpHandle = piAcp.registerProviderOnRuntime(runtime, aiPkg, {
        piHome: dir,
        cwd: dir,
        clientFactory() {
            const listeners = new Set();
            return {
                isAlive: false,
                setPermissionHandler() {},
                onSessionUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn); },
                async start() { this.isAlive = true; },
                async newSession() {
                    newSessionCount++;
                    return { sessionId: `acp_${newSessionCount}`, models: { availableModels: [{ modelId: 'gemini-4-neon-low' }], currentModelId: 'gemini-4-neon-low' } };
                },
                async setConfigOption(_sid, cid, val) {
                    return { configOptions: [{ id: cid, category: cid, currentValue: val, options: [] }] };
                },
                async setModel() {},
                async prompt(params) {
                    promptsSeen.push(params);
                    const textOut = `ACP tur ${promptsSeen.length}`;
                    for (const fn of listeners) {
                        fn({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: textOut } } });
                    }
                    return { stopReason: 'end_turn' };
                },
                cancel() {},
                async closeSession() {},
                async stop() { this.isAlive = false; }
            };
        }
    });
    t.after(() => acpHandle.shutdown());

    const modelObj = runtime.getModel('antigravity', 'gemini-4-neon');
    const runTurn = async (messages) => {
        const stream = modelObj ? runtime.streamSimple(modelObj, { systemPrompt: 'test', messages, tools: [] }) : null;
        return stream.result();
    };

    const r1 = await runTurn([{ role: 'user', content: [{ type: 'text', text: 'Soru 1' }], timestamp: 1 }]);
    assert.equal(newSessionCount, 1);
    assert.match(r1.content[0].text, /ACP tur 1/);

    // Sequential ACP turn -> reuses same ACP session cleanly without extra handoff
    const r2 = await runTurn([
        { role: 'user', content: [{ type: 'text', text: 'Soru 1' }], timestamp: 1 },
        { ...r1 },
        { role: 'user', content: [{ type: 'text', text: 'Soru 2' }], timestamp: 2 }
    ]);
    assert.equal(newSessionCount, 1);
    assert.equal(promptsSeen[1].sessionId, 'acp_1');
    assert.ok(!promptsSeen[1].prompt.some(b => /pi_conversation_context/.test(b.text)));
    assert.match(r2.content[0].text, /ACP tur 2/);

    // Cross-provider turn happened in between (GPT replied) -> ACP opens a fresh synced session with handoff
    const r3 = await runTurn([
        { role: 'user', content: [{ type: 'text', text: 'Soru 1' }], timestamp: 1 },
        { ...r1 },
        { role: 'user', content: [{ type: 'text', text: 'Soru 2' }], timestamp: 2 },
        { ...r2 },
        { role: 'user', content: [{ type: 'text', text: 'GPT sorusu' }], timestamp: 3 },
        { role: 'assistant', content: [{ type: 'text', text: 'GPT yanıtı burada' }], provider: 'openai-codex', model: 'gpt-6.2-sol', api: 'openai-codex-responses', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 4 },
        { role: 'user', content: [{ type: 'text', text: 'Soru 3 Gemini Pro ile' }], timestamp: 5 }
    ]);
    assert.equal(newSessionCount, 2);
    assert.equal(promptsSeen[2].sessionId, 'acp_2');
    assert.ok(promptsSeen[2].prompt.some(b => /GPT yanıtı burada/.test(b.text)));
    assert.match(r3.content[0].text, /ACP tur 3/);
});

test('createPromptRunner keeps one warm ACP agy process across batch calls while opening a clean session per call', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-acp-batch-'));
    t.after(async () => {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    let startCount = 0;
    let stopCount = 0;
    const openedSessions = [];
    const closedSessions = [];
    const seenPrompts = [];

    const makeClientFactory = () => () => {
        const listeners = new Set();
        return {
            isAlive: false,
            setPermissionHandler() {},
            onSessionUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn); },
            async start() { startCount++; this.isAlive = true; },
            async newSession() {
                const sid = `batch_sess_${openedSessions.length + 1}`;
                openedSessions.push(sid);
                return { sessionId: sid, models: { availableModels: [{ modelId: 'gemini-4-neon-low' }], currentModelId: 'gemini-4-neon-low' } };
            },
            async setConfigOption(_sid, cid, val) {
                return { configOptions: [{ id: cid, category: cid, currentValue: val, options: [] }] };
            },
            async setModel() {},
            async prompt(params) {
                seenPrompts.push(params);
                const reply = params.prompt.some(b => /kota dolu/.test(b.text))
                    ? '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h10m37s.'
                    : `Yanıt ${seenPrompts.length}`;
                for (const fn of listeners) {
                    fn({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: reply } } });
                }
                return { stopReason: 'end_turn' };
            },
            cancel() {},
            async closeSession(sid) { closedSessions.push(sid); },
            async stop() { stopCount++; this.isAlive = false; }
        };
    };

    const prepareRuntime = async ({ piHome, cwd, clientFactory }) => {
        const { agentPkg, aiPkg, Type } = await piAiAdapter.loadPi();
        const runtime = await agentPkg.ModelRuntime.create({
            authPath: path.join(piHome, 'auth.json'),
            modelsPath: path.join(piHome, 'models.json'),
            modelsStorePath: path.join(piHome, 'models-store.json'),
            refreshOnCreate: false,
            allowModelNetwork: false
        });
        const acpHandle = piAcp.registerProviderOnRuntime(runtime, aiPkg, { piHome, cwd, clientFactory });
        const modelObj = runtime.getModel('antigravity', 'gemini-4-neon');
        return {
            agentPkg,
            aiPkg,
            Type,
            runtime,
            modelObj,
            chosen: { id: 'gemini-4-neon-low', modelId: 'gemini-4-neon', thinkingLevel: 'low' },
            runtimeProviderId: 'antigravity',
            resetSession: () => acpHandle.resetSession(),
            cleanup: () => acpHandle.shutdown()
        };
    };

    // Unused runner stays lazy and never spawns agy
    const unused = piAiAdapter.createPromptRunner('gemini', dir, {
        model: 'gemini-4-neon-low',
        clientFactory: makeClientFactory(),
        prepareRuntime
    });
    await unused.dispose();
    assert.equal(startCount, 0);

    // Active batch runner starts agy ONCE across 3 sequential prompts, resetting ACP session each time
    const runner = piAiAdapter.createPromptRunner('gemini', dir, {
        model: 'gemini-4-neon-low',
        clientFactory: makeClientFactory(),
        prepareRuntime
    });
    const out1 = await runner.run({ prompt: 'Parça 1 gizli metni' });
    const out2 = await runner.run({ prompt: 'Parça 2 yeni metni' });
    const out3 = await runner.run({ prompt: 'Parça 3 son metni' });
    assert.deepEqual([out1, out2, out3], ['Yanıt 1', 'Yanıt 2', 'Yanıt 3']);
    assert.equal(startCount, 1, 'agy process is spawned only once across the entire batch');
    assert.equal(stopCount, 0, 'agy process remains warm until runner.dispose()');
    assert.deepEqual(openedSessions, ['batch_sess_1', 'batch_sess_2', 'batch_sess_3']);
    assert.deepEqual(closedSessions, ['batch_sess_1', 'batch_sess_2', 'batch_sess_3']);
    assert.ok(!seenPrompts[1].prompt.some(b => /Parça 1|pi_conversation_context/.test(b.text)), 'prompt 2 has zero history from prompt 1');
    assert.ok(!seenPrompts[2].prompt.some(b => /Parça 1|Parça 2|pi_conversation_context/.test(b.text)), 'prompt 3 has zero history from prior prompts');
    // An unfinished answer goes on in the same session; a later turn that fails takes nothing back.
    const heard = [];
    const more = next => text => { heard.push(text); return heard.length % 2 ? next : null; };
    assert.equal(await runner.run({ prompt: 'Parça 4 metni', followUp: more('Devam et') }), 'Yanıt 5');
    assert.deepEqual(heard, ['Yanıt 4', 'Yanıt 5']);
    assert.equal(openedSessions.length, 4);
    assert.equal(seenPrompts[4].sessionId, seenPrompts[3].sessionId);
    assert.ok(!seenPrompts[4].prompt.some(b => /Parça 4/.test(b.text)), 'the book text is not sent again');
    assert.equal(await runner.run({ prompt: 'Parça 5 metni', followUp: more('kota dolu') }), 'Yanıt 6');
    await assert.rejects(runner.run({ prompt: 'Parça 4 kota dolu' }), error => {
        assert.equal(error.statusCode, 429, 'a used-up quota is an error, not an answer');
        assert.match(error.message, /2 saat 10 dakika sonra/);
        return true;
    });

    await runner.dispose();
    assert.equal(stopCount, 1, 'dispose cleanly shuts down the shared agy process');
    const leftovers = (await fs.readdir(dir)).filter(name => name.startsWith('tmp-batch-'));
    assert.deepEqual(leftovers, [], 'temporary batch workDir is removed on dispose');
});

test('resolveModelLimits reads real contextWindow and maxTokens dynamically from Pi ModelRuntime', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-pi-ctx-'));
    t.after(async () => {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    const gemini = await piAiAdapter.resolveModelLimits('gemini', dir, 'gemini-4-neon-low');
    const gptSol = await piAiAdapter.resolveModelLimits('gpt', dir, 'gpt-6.2-sol');
    const gptLuna = await piAiAdapter.resolveModelLimits('gpt', dir, 'gpt-6-luna');
    const claudeSonnet = await piAiAdapter.resolveModelLimits('claude', dir, 'claude-sonnet-4-6');
    const claudeHaiku = await piAiAdapter.resolveModelLimits('claude', dir, 'claude-haiku-4-5');
    const grok = await piAiAdapter.resolveModelLimits('grok', dir, 'grok-4.7');

    assert.ok(gemini.contextWindow >= 1000000 && gemini.maxTokens >= 32000, `Gemini limits from Pi (${JSON.stringify(gemini)})`);
    assert.ok(gptSol.contextWindow > gptLuna.contextWindow && gptLuna.contextWindow >= 200000 && gptSol.maxTokens >= 64000);
    assert.ok(claudeSonnet.contextWindow > claudeHaiku.contextWindow && claudeHaiku.contextWindow >= 200000 && claudeSonnet.maxTokens >= 64000);
    assert.ok(grok.contextWindow >= 256000 && grok.maxTokens >= 30000);
});

test('singleSession createPromptRunner keeps one ACP session across turns, switches models in-place, prunes raw prompts, and auto-compacts dynamically', async t => {
    // 1. Dynamic auto-compact thresholds scale from Pi contextWindow without hardcoding 250K
    assert.equal(piAiAdapter.compactThresholdForContextWindow(200000), 100000);
    assert.equal(piAiAdapter.compactThresholdForContextWindow(500000), 250000);
    assert.ok(piAiAdapter.compactThresholdForContextWindow(1000000) > 300000);
    assert.ok(piAiAdapter.compactThresholdForContextWindow(5000000) > 700000);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-acp-single-'));
    t.after(async () => {
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    let startCount = 0;
    let stopCount = 0;
    const openedSessions = [];
    const closedSessions = [];
    const configModelUpdates = [];
    const seenPrompts = [];

    const clientFactory = () => {
        const listeners = new Set();
        return {
            isAlive: false,
            setPermissionHandler() {},
            onSessionUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn); },
            async start() { startCount++; this.isAlive = true; },
            async newSession() {
                const sid = `single_acp_${openedSessions.length + 1}`;
                openedSessions.push(sid);
                return {
                    sessionId: sid,
                    configOptions: [{
                        id: 'model',
                        category: 'model',
                        currentValue: 'gemini-4-neon-low',
                        options: [
                            { value: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
                            { value: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' }
                        ]
                    }]
                };
            },
            async setConfigOption(_sid, cid, val) {
                if (cid === 'model') configModelUpdates.push(val);
                return { configOptions: [{ id: cid, category: cid, currentValue: val, options: [] }] };
            },
            async setModel() {},
            async prompt(params) {
                seenPrompts.push(params);
                const reply = JSON.stringify({ notes: [{ title: `Kavram ${seenPrompts.length}`, text: 'Not', source: 'P1', quote: 'alıntı' }], requests: [] });
                for (const fn of listeners) {
                    fn({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: reply } } });
                }
                return { stopReason: 'end_turn' };
            },
            cancel() {},
            async closeSession(sid) { closedSessions.push(sid); },
            async stop() { stopCount++; this.isAlive = false; }
        };
    };

    const prepareRuntime = async ({ piHome, cwd, clientFactory: cf }) => {
        const { agentPkg, aiPkg, Type } = await piAiAdapter.loadPi();
        const runtime = await agentPkg.ModelRuntime.create({
            authPath: path.join(piHome, 'auth.json'),
            modelsPath: path.join(piHome, 'models.json'),
            modelsStorePath: path.join(piHome, 'models-store.json'),
            refreshOnCreate: false,
            allowModelNetwork: false
        });
        const acpHandle = piAcp.registerProviderOnRuntime(runtime, aiPkg, { piHome, cwd, clientFactory: cf });
        const modelObj = runtime.getModel('antigravity', 'gemini-4-neon');
        return {
            agentPkg,
            aiPkg,
            Type,
            runtime,
            modelObj,
            chosen: { id: 'gemini-4-neon-low', modelId: 'gemini-4-neon', thinkingLevel: 'low' },
            runtimeProviderId: 'antigravity',
            acpHandle,
            resolveProviderTarget: async () => 'antigravity',
            resetSession: () => acpHandle.resetSession(),
            cleanup: () => acpHandle.shutdown()
        };
    };

    // Use a 10K token compact threshold for fast deterministic auto-compact verification
    const runner = piAiAdapter.createPromptRunner('gemini', dir, {
        model: 'gemini-4-neon-low',
        singleSession: true,
        compactTokenLimit: 10000,
        clientFactory,
        prepareRuntime
    });

    await runner.run({ prompt: 'Büyük ham metin 1 ' + 'a'.repeat(12000), summaryLabel: '[Kitap A · Parça 1/2]' });
    assert.equal(startCount, 1);
    assert.deepEqual(openedSessions, ['single_acp_1']);

    // Switch model live inside the SAME ACP session (Neon -> Hydrogen) without opening a new ACP session
    runner.setTarget({ id: 'gemini', model: 'gemini-4-hydrogen-medium' });
    await runner.run({ prompt: 'Büyük ham metin 2 ' + 'b'.repeat(12000), summaryLabel: '[Kitap A · Parça 2/2]' });
    assert.deepEqual(openedSessions, ['single_acp_1'], 'same live ACP session kept across in-place model switch');
    assert.ok(configModelUpdates.includes('gemini-4-hydrogen-medium'), 'model switched in-place on live ACP session');
    assert.equal(runner.getStats().compactCount, 0);

    // Turn 3 crosses the 10K compact threshold -> compacts prior notes into <library_session_memory>,
    // resets ACP session while keeping the SAME agy process alive (startCount stays 1), and hands off memory!
    await runner.run({ prompt: 'Büyük ham metin 3 ' + 'c'.repeat(15000), summaryLabel: '[Kitap B · Parça 1/1]' });
    assert.equal(startCount, 1, 'same agy process stays alive across auto-compact');
    assert.equal(runner.getStats().compactCount, 1, 'auto-compact triggered cleanly at dynamic threshold');
    assert.deepEqual(openedSessions, ['single_acp_1', 'single_acp_2']);
    assert.deepEqual(closedSessions, ['single_acp_1']);
    const turn3Text = seenPrompts[2].prompt.map(b => b.text).join('\n');
    assert.match(turn3Text, /library_session_memory/, 'compacted session memory handed off to fresh ACP session');
    assert.match(turn3Text, /Kavram 1/, 'extracted note titles survive compaction');
    assert.ok(!turn3Text.includes('a'.repeat(500)), 'pruned bulky raw text is NOT re-sent after compaction');

    await runner.dispose();
    assert.equal(stopCount, 1);
});

test('dynamic ACP model discovery parses live catalogs, generalizes variants, rejects unknown models with no silent fallback', async t => {
    const { parseModelVariant, parseGeminiVariant, chooseModel, PROVIDERS } = require('./src/services/ai/registry.service');

    // Static fallback drops stale gemini-3.5-flash-lite
    assert.ok(!PROVIDERS.gemini.models.some(m => m.id === 'gemini-3.5-flash-lite'));

    // Generalized variant parsing (no hardcoded neon|hydrogen|carbon regex)
    assert.deepEqual(parseGeminiVariant('gemini-helium-low'), { id: 'gemini-helium-low', modelId: 'gemini-helium', thinkingLevel: 'low' });
    assert.deepEqual(parseGeminiVariant('gemini-5-aurora-xhigh'), { id: 'gemini-5-aurora-xhigh', modelId: 'gemini-5-aurora', thinkingLevel: 'xhigh' });
    assert.equal(parseGeminiVariant('gemini-pro-orchestrator-neon'), null);
    assert.deepEqual(parseModelVariant('claude-opus-5-5-medium'), { id: 'claude-opus-5-5-medium', modelId: 'claude-opus-5-5', thinkingLevel: 'medium' });

    const liveSessionResult = {
        models: {
            currentModelId: 'gemini-4-neon-high',
            availableModels: [
                { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
                { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
                { modelId: 'gemini-4-carbon-low', name: 'Gemini Carbon (Low)' },
                { modelId: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
                { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
                { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' }
            ]
        },
        configOptions: [
            {
                id: 'model',
                category: 'model',
                currentValue: 'gemini-4-neon',
                options: [
                    { value: 'gemini-helium', name: 'Gemini Helium' },
                    { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
                    { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
                    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' }
                ]
            },
            {
                id: 'thought_level',
                category: 'thought_level',
                currentValue: 'high',
                options: [
                    { value: 'low', name: 'Low' },
                    { value: 'medium', name: 'Medium' },
                    { value: 'high', name: 'High' },
                    { value: 'xhigh', name: 'Extra' }
                ]
            }
        ]
    };

    const catalog = piAcp.formatAcpModelList(liveSessionResult);
    assert.ok(catalog);
    assert.ok(catalog.models.some(m => m.id === 'gemini-helium-low'));
    assert.ok(!catalog.models.some(m => m.id === 'gemini-3.5-flash-lite'));
    // Safe default falls back when preferred gemini-4-neon-low is absent
    assert.equal(catalog.defaultModel, 'gemini-helium-low');
    assert.equal(chooseModel('gemini', 'gemini-helium-low', catalog).modelId, 'gemini-helium');
    assert.equal(chooseModel('gemini', 'gemini-helium-low', catalog).thinkingLevel, 'low');
    assert.equal(chooseModel('gemini', 'gemini-pro-orchestrator-neon', catalog).thinkingLevel, null);
    assert.throws(() => chooseModel('gemini', 'gemini-3.5-flash-lite', catalog), { statusCode: 400 });
    assert.throws(() => chooseModel('gemini', 'gemini-4-carbon-xhigh', catalog), { statusCode: 400 });

    // AcpSessionManager.syncModelAndThinking switches to helium+low and throws 400 on unknown/unsupported models
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-acp-disc-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    const configUpdates = [];
    const manager = new piAcp.AcpSessionManager({
        agyHome: path.join(dir, 'antigravity'),
        clientFactory: () => ({
            isAlive: false,
            setPermissionHandler() {},
            onSessionUpdate() { return () => {}; },
            async start() { this.isAlive = true; },
            async newSession() { return { sessionId: 's_disc_1', ...liveSessionResult }; },
            async setConfigOption(_sid, cid, val) {
                configUpdates.push([cid, val]);
                return { configOptions: liveSessionResult.configOptions };
            },
            async closeSession() {},
            async stop() { this.isAlive = false; }
        })
    });
    t.after(() => manager.shutdown());
    await manager.ensureSession({ cwd: dir, systemPrompt: 'sys', piTools: [] });

    await manager.syncModelAndThinking({ modelId: 'gemini-helium', thinkingLevel: 'low' });
    assert.deepEqual(configUpdates, [['model', 'gemini-helium'], ['thought_level', 'low']]);

    configUpdates.length = 0;
    await manager.syncModelAndThinking({ modelId: 'gemini-pro-orchestrator-neon', thinkingLevel: null });
    assert.deepEqual(configUpdates, [['model', 'gemini-pro-orchestrator-neon']]);

    await assert.rejects(() => manager.syncModelAndThinking({ modelId: 'gemini-3.5-flash-lite', thinkingLevel: 'low' }), { statusCode: 400 });
    await assert.rejects(() => manager.syncModelAndThinking({ modelId: 'gemini-4-carbon', thinkingLevel: 'xhigh' }), { statusCode: 400 });

    // Pi ModelRuntime dynamic discovery for GPT/Claude/Grok (no network)
    const gptCat = await piAiAdapter.listModelsForUser('gpt', dir);
    const claudeCat = await piAiAdapter.listModelsForUser('claude', dir);
    const grokCat = await piAiAdapter.listModelsForUser('grok', dir);
    assert.equal(gptCat.source, 'pi-runtime');
    assert.equal(claudeCat.source, 'pi-runtime');
    assert.equal(grokCat.source, 'pi-runtime');
    assert.ok(gptCat.models.some(m => m.id === gptCat.defaultModel));
    assert.ok(claudeCat.models.length >= 4 && grokCat.models.length >= 3);
});

test('discoverModels single-flight probe isolates caller abort signals', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-acp-inflight-'));
    t.after(() => {
        piAcp.invalidateModelCache(dir);
        return fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    });

    let startCalls = 0;
    let releaseNewSession;
    const probeStarted = new Promise(resolve => {
        releaseNewSession = resolve;
    });
    let finishProbe;
    const gate = new Promise(resolve => { finishProbe = resolve; });

    const clientFactory = () => ({
        isAlive: false,
        async start(sig) {
            startCalls++;
            assert.ok(!sig?.aborted, 'shared probe signal must not mirror aborted caller');
            this.isAlive = true;
        },
        async newSession(_params, sig) {
            releaseNewSession();
            await gate;
            assert.ok(!sig?.aborted, 'shared probe signal must remain live after caller 1 aborts');
            return {
                sessionId: 's_flight_1',
                models: {
                    currentModelId: 'gemini-helium-low',
                    availableModels: [{ modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' }]
                }
            };
        },
        async closeSession() {},
        async stop() { this.isAlive = false; }
    });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = piAcp.discoverModels(dir, { signal: ac1.signal, clientFactory, shareInFlight: true });
    const p2 = piAcp.discoverModels(dir, { signal: ac2.signal, clientFactory, shareInFlight: true });

    await probeStarted;
    ac1.abort(new Error('caller 1 cancelled'));
    await assert.rejects(p1, /caller 1 cancelled/);

    finishProbe();
    const res2 = await p2;
    assert.equal(startCalls, 1, 'concurrent callers share a single probe');
    assert.deepEqual(res2.models.map(m => m.id), ['gemini-helium-low']);
});

test('a question that sees the whole library is thought about more deeply, where the account offers it', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-thinking-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    for (const [offered, singleSession, expected] of [
        [['low', 'high'], false, ['low', 'high', 'low']], [['low', 'high'], true, ['low', 'high', 'low']], [['low'], false, ['low', 'low', 'low']]
    ]) {
        const options = offered.map(level => ({ value: 'gemini-4-neon-' + level, name: level })), asked = [];
        let current = 'gemini-4-neon-low', sessions = 0;
        const clientFactory = () => {
            const listeners = new Set();
            const configOptions = () => [{ id: 'model', category: 'model', currentValue: current, options }];
            return {
                isAlive: true, async start() {}, setPermissionHandler() {},
                onSessionUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn); },
                async newSession() { current = 'gemini-4-neon-low'; return { sessionId: 's' + ++sessions, configOptions: configOptions() }; },
                async setConfigOption(_sid, _cid, value) { current = value; return { configOptions: configOptions() }; },
                async setModel(_sid, value) { current = value; },
                async prompt({ sessionId }) {
                    asked.push(current.split('-').at(-1));
                    for (const fn of listeners) fn({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Tamam.' } } });
                    return { stopReason: 'end_turn' };
                },
                cancel() {}, async closeSession() {}, async stop() { this.isAlive = false; }
            };
        };
        piAcp.invalidateModelCache(dir);
        const runner = piAiAdapter.createPromptRunner('gemini', dir, {
            model: 'gemini-4-neon-low', singleSession, clientFactory,
            async prepareRuntime({ piHome, cwd }) {
                const { agentPkg, aiPkg, Type } = await piAiAdapter.loadPi();
                const runtime = await agentPkg.ModelRuntime.create({
                    authPath: path.join(piHome, 'auth.json'), modelsPath: path.join(piHome, 'models.json'), modelsStorePath: path.join(piHome, 'models-store.json'),
                    refreshOnCreate: false, allowModelNetwork: false
                });
                const acpHandle = piAcp.registerProviderOnRuntime(runtime, aiPkg, { piHome, cwd, clientFactory });
                return {
                    agentPkg, aiPkg, Type, runtime, modelObj: runtime.getModel('antigravity', 'gemini-4-neon'), acpHandle,
                    chosen: { id: 'gemini-4-neon-low', modelId: 'gemini-4-neon', thinkingLevel: 'low' }, runtimeProviderId: 'antigravity',
                    resolveProviderTarget: async () => 'antigravity', resetSession: () => acpHandle.resetSession(), cleanup: () => acpHandle.shutdown()
                };
            }
        });
        await runner.run({ prompt: 'Bir parça' });
        await runner.run({ prompt: 'Bütün kütüphane', thinking: 'high' });
        await runner.run({ prompt: 'Bir parça daha' });
        await runner.dispose();
        assert.deepEqual(asked, expected);
    }
});
