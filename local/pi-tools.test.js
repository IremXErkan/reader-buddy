'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { openLibraryStore } = require('./library-store');
const { createChatBooks } = require('./src/services/ai/books.service');
const { isPrivateIp, assertPublicUrl, webSearch, webFetch } = require('./src/services/ai/chat/tools-web.service');
const { safeWorkspacePath } = require('./src/services/ai/chat/tools-workspace.service');
const { createPiTools } = require('./src/services/ai/chat/tools.service');
const aiPi = require('./src/services/ai/providers/pi-runtime.service');

async function makeEpub(filePath, chapters) {
    const JSZip = require('../reader-core/libs/jszip.min.js');
    const zip = new JSZip();
    zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>');
    const manifest = chapters.map((_, i) => `<item id="c${i}" href="c${i}.html"/>`).join('');
    const spine = chapters.map((_, i) => `<itemref idref="c${i}"/>`).join('');
    zip.file('book.opf', `<package><manifest>${manifest}</manifest><spine>${spine}</spine></package>`);
    chapters.forEach((html, i) => zip.file(`c${i}.html`, html));
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
}

test('SSRF guards block loopback, private, link-local, DNS rebinding, and malicious redirects', async () => {
    assert.equal(isPrivateIp('127.0.0.1'), true);
    assert.equal(isPrivateIp('10.20.30.40'), true);
    assert.equal(isPrivateIp('169.254.169.254'), true);
    assert.equal(isPrivateIp('::1'), true);
    assert.equal(isPrivateIp('93.184.216.34'), false);

    const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await assert.rejects(() => assertPublicUrl('http://127.0.0.1:3000/secret', pubLookup));
    await assert.rejects(() => assertPublicUrl('http://localhost/admin', pubLookup));
    await assert.rejects(() => assertPublicUrl('http://169.254.169.254/latest/meta-data', pubLookup));
    await assert.rejects(() => assertPublicUrl('file:///etc/passwd', pubLookup));
    await assert.rejects(() => assertPublicUrl('https://user:pass@example.com/', pubLookup));
    await assert.rejects(() => assertPublicUrl('https://evil.example/', async () => [{ address: '10.0.0.5', family: 4 }]));

    await assert.rejects(() => webFetch('https://public.example/start', {
        lookupFn: pubLookup,
        fetchFn: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } })
    }), /özel veya yerel/i);

    const fetched = await webFetch('https://public.example/article', {
        lookupFn: pubLookup,
        fetchFn: async () => new Response('<html><body><h1>Sapiens</h1><p>Peugeot örneği.</p></body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' }
        })
    });
    assert.match(fetched.text, /Peugeot örneği/);
});

test('webSearch extracts DuckDuckGo HTML and falls back cleanly to Wikipedia', async () => {
    const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const ddgHtml = `
        <div class="result__body">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fpeugeot">Armand Peugeot Tarihi</a>
            <a class="result__snippet">Armand Peugeot 1896 yılında Peugeot S.A. şirketini kurdu.</a>
        </div>`;
    const ddg = await webSearch('Armand Peugeot', {
        lookupFn: pubLookup,
        fetchFn: async () => new Response(ddgHtml, { status: 200, headers: { 'content-type': 'text/html' } })
    });
    assert.equal(ddg.engine, 'duckduckgo');
    assert.equal(ddg.results[0].url, 'https://example.org/peugeot');
    assert.match(ddg.results[0].snippet, /1896/);

    const wikiFallback = await webSearch('Hogwarts Express', {
        lookupFn: pubLookup,
        fetchFn: async url => {
            if (url.includes('duckduckgo')) return new Response('blocked', { status: 403 });
            return new Response(JSON.stringify({
                query: { search: [{ title: 'Hogwarts Express', snippet: 'Steam <span>locomotive</span> from King Cross.' }] }
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
    });
    assert.equal(wikiFallback.engine, 'wikipedia');
    assert.equal(wikiFallback.results[0].title, 'Hogwarts Express');
    assert.match(wikiFallback.results[0].snippet, /locomotive/);
});

test('workspace tools allow full-book grep/read with boundary flags and block path escapes', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-pi-tools-'));
    const uploads = path.join(dir, 'uploads');
    const ws = path.join(dir, 'workspace');
    fs.mkdirSync(uploads, { recursive: true });
    const { db, books } = openLibraryStore(dir);
    t.after(async () => {
        try { db.close(); } catch {}
        await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    await makeEpub(path.join(uploads, 'sapiens.epub'), [
        '<p>Chapter 1: Humans settled everywhere.</p>',
        '<p>Chapter 2: Armand Peugeot built Peugeot S.A. as an imagined reality.</p>',
        '<p>Chapter 3: Future ending revelation on Mars colony.</p>'
    ]);
    books.add({
        id: 'book_sap',
        userId: 'u1',
        title: 'Sapiens',
        fileName: 'sapiens.epub',
        bookUrl: '/uploads/sapiens.epub',
        progress: 25,
        readerPosition: { chapterIndex: 0, scrollRatio: 0.5 },
        toc: [{ title: 'Chapter 1' }, { title: 'Peugeot' }, { title: 'Ending' }],
        addedAt: 1
    });

    const chatBooks = createChatBooks({
        books,
        pdfText: { eachPageText: async () => {} },
        pdfPathFor: b => path.join(uploads, b.fileName),
        archivePathFor: b => path.join(uploads, b.fileName),
        textLayers: null
    });

    const catalog = await chatBooks.buildCatalog('u1', {
        activeBookId: 'book_sap',
        currentContext: { page: 5, chapterIndex: 0, chapterRatio: 0.5, section: 'Chapter 1' },
        scopeMode: 'auto',
        spoilerMode: 'reading'
    });

    await assert.rejects(() => safeWorkspacePath(ws, '../uploads/sapiens.epub'));
    await assert.rejects(() => safeWorkspacePath(ws, path.resolve(dir, 'reader.db')));

    const { Type } = await aiPi.loadPi();
    const sources = [];
    const tools = createPiTools({
        Type,
        workspaceDir: ws,
        chatBooks,
        catalog,
        addSource: src => {
            const id = 'S' + (sources.length + 1);
            sources.push({ sourceId: id, ...src });
            return id;
        },
        emit() {},
        signal: new AbortController().signal
    });

    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
    const grepRes = await byName.bash.execute('1', { command: 'grep -rn "Mars colony" books' });
    assert.match(grepRes.content[0].text, /Mars colony/);
    assert.match(grepRes.content[0].text, /OKUMA SINIRI DIŞI/);
    assert.equal(sources.at(-1).sectionIndex, 2);
    assert.equal(sources.at(-1).beyondBoundary, true);

    const readRes = await byName.read.execute('2', { path: grepRes.content[0].text.match(/books\/[\w-]+\.txt/)[0], offset: 1, limit: 20 });
    assert.match(readRes.content[0].text, /Humans settled everywhere/);

    const staticPrompt = aiPi.buildStaticSystemPrompt({ spoilerMode: 'reading', hasWorkspaceMcp: true });
    const turnCtx = aiPi.buildTurnContextBlock({
        catalog,
        canonical: books.get('book_sap'),
        currentContext: { page: 5, section: 'Chapter 1' },
        summary: 'Önceki tur özeti',
        includeSummary: true,
        includeCatalog: true
    });
    const promptText = staticPrompt + '\n\n' + turnCtx.text;
    assert.match(promptText, /KULLANICININ GÜNCEL OKUMA KONUMU/);
    assert.match(promptText, /Sayfa 5/);
    assert.match(promptText, /SPOILER KORUMASI/);
    assert.match(promptText, /HARD BLOCK YOK/);
    assert.match(promptText, /KURGU DIŞI ESERLERDE/);
    assert.match(promptText, /açıkça spoiler izni verirse/i);
    assert.match(promptText, /web_search/);
    assert.match(promptText, /mcp/i);

    const staticA = aiPi.buildStaticSystemPrompt({ spoilerMode: 'reading', hasWorkspaceMcp: true });
    const staticB = aiPi.buildStaticSystemPrompt({ spoilerMode: 'reading', hasWorkspaceMcp: true });
    assert.equal(staticA, staticB);
    assert.doesNotMatch(staticA, /Sayfa 5|Chapter 1|Önceki tur özeti/);
    const staticFull = aiPi.buildStaticSystemPrompt({ spoilerMode: 'full', hasWorkspaceMcp: true });
    assert.notEqual(staticA, staticFull);
});

test('series lookup covers later catalog pages and a missing volume never falls through to sibling books', async t => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reader-series-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    const owned = Array.from({ length: 80 }, (_, i) => ({
        id: 'other' + i, userId: 'u', title: 'Other title ' + i, fileName: i + '.epub', addedAt: i + 100
    }));
    for (const n of [6, 7, 50]) owned.push({
        id: 'vol' + n, userId: 'u', title: 'Example, Vol. ' + n, fileName: n + '.epub', addedAt: n
    });
    const chatBooks = createChatBooks({ books: { forUser: () => owned } });
    const catalog = await chatBooks.buildCatalog('u', { scopeMode: 'library' });
    const { Type } = await aiPi.loadPi();
    const booksRead = [];
    const tools = createPiTools({
        Type, catalog, workspaceDir: path.join(dir, 'workspace'), signal: new AbortController().signal,
        chatBooks: { searchBook: async entry => { booksRead.push(entry.id); return { hits: [] }; } }
    });
    const use = async (name, args) => (await tools.find(x => x.name === name).execute('t', args)).content[0].text;
    const first = JSON.parse(await use('book_catalog', {}));
    assert.equal(first.nextOffset, 80);
    const last = JSON.parse(await use('book_catalog', { offset: first.nextOffset }));
    assert.equal(last.nextOffset, null);
    assert.deepEqual(last.books.map(b => b.volume).sort((a, b) => a - b), [6, 7, 50]);
    for (const book of ['Example, Vol. 5', 'B999']) {
        assert.match(await use('book_search', { book, query: 'olay' }), /bulunamadı/);
    }
    assert.deepEqual(booksRead, []);
    await use('book_search', { book: last.books.find(b => b.volume === 6).ref, query: 'olay' });
    assert.deepEqual(booksRead, ['vol6']);
});

test('ai-pi reuses warm chat session with stable system prompt and isolates Anthropic/Codex prompt cache keys', async t => {
    const http = require('node:http');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-pi-warm-'));
    const recordedRequests = [];
    const srv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            const payload = JSON.parse(raw || '{}');
            recordedRequests.push({ url: req.url, payload });
            const replyText = recordedRequests.length === 1
                ? 'Birinci tur cevabı [S1]'
                : 'İkinci turda s. 6 devam cevabı';
            const events = [
                { type: 'message_start', message: { id: `msg_${recordedRequests.length}`, type: 'message', role: 'assistant', model: payload.model, content: [], usage: { input_tokens: 100, cache_read_input_tokens: recordedRequests.length > 1 ? 80 : 0, cache_creation_input_tokens: recordedRequests.length === 1 ? 80 : 10, output_tokens: 12 } } },
                { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } },
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } },
                { type: 'message_stop' }
            ];
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
            for (const ev of events) {
                res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
            }
            res.end();
        });
    });
    const oldTtl = process.env.READER_PI_SESSION_TTL_MS;
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const mockBaseUrl = `http://127.0.0.1:${srv.address().port}`;

    const piHome = path.join(dir, 'pi');
    const workspaceDir = path.join(dir, 'workspace');
    await fsp.mkdir(piHome, { recursive: true });
    await fsp.writeFile(path.join(piHome, 'auth.json'), JSON.stringify({
        anthropic: { type: 'oauth', access: 'fake-access', refresh: 'fake-refresh', expires: Date.now() + 3600_000 }
    }));
    assert.equal(await aiPi.status('claude', piHome), 'pi:oauth');
    await fsp.writeFile(path.join(piHome, 'models.json'), JSON.stringify({
        providers: {
            anthropic: { baseUrl: mockBaseUrl }
        }
    }));

    const { db, books } = openLibraryStore(dir);
    books.add({ id: 'book_1', userId: 'u1', title: 'Deneme Kitap', fileName: 'deneme.epub', bookUrl: '/uploads/deneme.epub', addedAt: 1 });
    t.after(async () => {
        if (oldTtl === undefined) delete process.env.READER_PI_SESSION_TTL_MS;
        else process.env.READER_PI_SESSION_TTL_MS = oldTtl;
        await aiPi.disposeAllSessions();
        try { db.close(); } catch {}
        srv.closeAllConnections?.();
        await new Promise(resolve => srv.close(resolve));
        await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const makeCat = page => ({
        activeRef: 'B0',
        items: [{ id: 'book_1', ref: 'B0', title: 'Deneme Kitap', active: true, pdf: true, access: { inScope: true, canInspectFull: true, spoilerMode: 'reading', maxPage: page, boundaryNote: `Sayfa ${page}` } }],
        resolve: () => ({ id: 'book_1', ref: 'B0', title: 'Deneme Kitap', active: true, pdf: true, access: { inScope: true, canInspectFull: true, spoilerMode: 'reading', maxPage: page, boundaryNote: `Sayfa ${page}` } }),
        summaryList: () => [{ ref: 'B0', title: 'Deneme Kitap', boundary: `Sayfa ${page}` }]
    });
    const fakeBooks = { searchBook: async () => ({ ref: 'B0', title: 'Deneme Kitap', hits: [] }), readBook: async () => ({ ref: 'B0', title: 'Deneme Kitap', text: '', sources: [] }), tocBook: async () => ({ ref: 'B0', items: [] }), loadSections: async () => [] };
    const chat = { id: 'chat-warm-1', spoilerMode: 'reading', scopeMode: 'auto' };

    const turn1 = await aiPi.runChatTurn({
        providerId: 'claude',
        model: 'claude-sonnet-4-6',
        piHome,
        workspaceDir,
        chat,
        win: { recent: [], summary: '' },
        summary: '',
        catalog: makeCat(5),
        canonical: books.get('book_1'),
        currentContext: { page: 5, section: 'Giriş' },
        question: 'İlk soru nedir?',
        excerpt: 'İlk pasaj',
        addSource: () => 'S1',
        chatBooks: fakeBooks,
        messagesCount: 0,
        emit() {},
        signal: new AbortController().signal
    });
    assert.match(turn1, /Birinci tur cevabı/);
    assert.equal(aiPi.getSessionPoolStats().size, 1);

    // Flip to page 6 on same chat -> warm session reused, static system prompt unchanged, prefix preserved
    const turn2 = await aiPi.runChatTurn({
        providerId: 'claude',
        model: 'claude-sonnet-4-6',
        piHome,
        workspaceDir,
        chat,
        win: { recent: [{ role: 'user', content: 'İlk soru nedir?', page: 5 }, { role: 'assistant', content: turn1 }], summary: '' },
        summary: '',
        catalog: makeCat(6),
        canonical: books.get('book_1'),
        currentContext: { page: 6, section: 'Bölüm 2' },
        question: 'İkinci soru nedir?',
        excerpt: 'Sayfa 6 pasajı',
        addSource: () => 'S1',
        chatBooks: fakeBooks,
        messagesCount: 2,
        emit() {},
        signal: new AbortController().signal
    });
    assert.match(turn2, /İkinci turda s\. 6/);
    assert.equal(aiPi.getSessionPoolStats().size, 1);
    assert.equal(recordedRequests.length, 2);

    const req1 = recordedRequests[0].payload;
    const req2 = recordedRequests[1].payload;
    assert.deepEqual(req2.system, req1.system, 'Claude system prompt must stay identical across page turns for prompt caching');
    assert.deepEqual(req2.tools.map(x => x.name), req1.tools.map(x => x.name), 'Tool schema prefix must stay identical');
    assert.ok(req2.messages.length >= 3, 'Warm session retains in-memory prior user & assistant turns');
    assert.match(JSON.stringify(req2.messages.at(-1)), /Sayfa 6/);

    // Deterministic per-user session ID isolation
    assert.equal(aiPi.stableSessionId(piHome, 'c1'), aiPi.stableSessionId(piHome, 'c1'));
    assert.notEqual(aiPi.stableSessionId(piHome, 'c1'), aiPi.stableSessionId(path.join(dir, 'pi2'), 'c1'));

    await aiPi.disposeChatSession(piHome, chat.id);
    assert.equal(aiPi.getSessionPoolStats().size, 0);

    // Idle TTL auto-eviction frees warm session cleanly after inactivity
    process.env.READER_PI_SESSION_TTL_MS = '60';
    await aiPi.runChatTurn({
        providerId: 'claude',
        model: 'claude-sonnet-4-6',
        piHome,
        workspaceDir,
        chat: { id: 'chat-ttl-1', spoilerMode: 'reading', scopeMode: 'auto' },
        win: { recent: [], summary: '' },
        summary: '',
        catalog: makeCat(5),
        canonical: books.get('book_1'),
        currentContext: { page: 5, section: 'Giriş' },
        question: 'TTL testi?',
        excerpt: '',
        addSource: () => 'S1',
        chatBooks: fakeBooks,
        messagesCount: 0,
        emit() {},
        signal: new AbortController().signal
    });
    assert.equal(aiPi.getSessionPoolStats().size, 1);
    await new Promise(r => setTimeout(r, 140));
    assert.equal(aiPi.getSessionPoolStats().size, 0);
});

test('ai-pi isolates per-user credentials and seeds Gemini-to-GPT conversation context', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-pi-iso-'));
    const oldOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-host-should-never-leak';
    t.after(async () => {
        if (oldOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = oldOpenAiKey;
        await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    const piHome = path.join(dir, 'pi');
    assert.equal(await aiPi.status('gpt', piHome), null, 'host env API keys must not leak to user profile');

    assert.equal(aiPi.chooseModel('gemini', 'gemini-4-hydrogen-medium').modelId, 'gemini-4-hydrogen');
    assert.equal(aiPi.chooseModel('gemini', 'gemini-4-hydrogen-medium').thinkingLevel, 'medium');
    assert.equal(aiPi.chooseModel('gpt').id, 'gpt-6.2-sol');
    assert.equal(aiPi.chooseModel('claude').id, 'claude-sonnet-4-6');
    assert.equal(aiPi.chooseModel('grok').id, 'grok-4.7');

    const { agentPkg } = await aiPi.loadPi();
    const sm = agentPkg.SessionManager.inMemory(dir);
    aiPi.seedSessionMessages(sm, [
        { role: 'user', content: 'Armand Peugeot kimdir?', page: 25, createdAt: 1000 },
        { role: 'assistant', content: 'Peugeot hukuki kurgu örneğidir.', provider: 'gemini', model: 'gemini-4-neon-low', sources: [{ label: 'Sapiens · Bölüm 2' }], createdAt: 1001 },
        { role: 'user', content: 'Bunu şirketler hukukuyla karşılaştır (GPT).', page: 26, createdAt: 1002 }
    ]);
    const ctx = sm.buildSessionContext();
    assert.equal(ctx.messages.length, 3);
    assert.equal(ctx.messages[1].provider, 'google-ai-ultra');
    assert.equal(ctx.messages[1].model, 'gemini-4-neon');
});
