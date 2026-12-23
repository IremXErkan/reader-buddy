'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openLibraryStore } = require('./library-store');
const { createChatStore, buildContextWindow, compactOverflow } = require('./src/models/chat.model');
const { createChatBooks, analyzeSeries } = require('./src/services/ai/books.service');
const { createChatAgent } = require('./src/services/ai/chat/chat-agent.service');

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

test('persistent chats keep full history across reopen, isolate users, and delete individually', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-chat-store-'));
    const openDbs = [];
    t.after(async () => {
        for (const db of openDbs) try { db.close(); } catch {}
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    let store1 = openLibraryStore(dir);
    openDbs.push(store1.db);
    let chats1 = createChatStore(store1.db);
    const a1 = chats1.create('user_a', { bookId: 'book_sapiens', provider: 'gemini', model: 'gemini-4-neon-low' });
    const a2 = chats1.create('user_a', { title: 'Ders Notları', scopeMode: 'selected', scopeBooks: ['book_ipc', 'book_proc'], spoilerMode: 'full' });
    const b1 = chats1.create('user_b', { bookId: 'book_other' });

    for (let i = 1; i <= 8; i++) {
        chats1.appendTurn('user_a', a1.id, {
            user: { content: `Soru ${i}: kavram nedir?`, bookId: 'book_sapiens', page: 100 + i },
            assistant: { content: `Yanıt ${i}: detay.`, bookId: 'book_sapiens', page: 100 + i, sources: [{ sourceId: 'S2', bookId: 'book_sapiens', title: 'Sapiens', sectionIndex: 1, label: 'Sapiens · Bölüm 2' }] },
            provider: 'gemini',
            model: 'gemini-4-neon-low'
        });
    }
    store1.db.close();

    const store2 = openLibraryStore(dir);
    openDbs.push(store2.db);
    const chats2 = createChatStore(store2.db);

    const listA = chats2.list('user_a');
    assert.equal(listA.length, 2);
    const loaded = chats2.get('user_a', a1.id);
    assert.equal(loaded.messages.length, 16);
    assert.equal(loaded.chat.title, 'Soru 1: kavram nedir?');
    assert.equal(loaded.messages[1].sources[0].label, 'Sapiens · Bölüm 2');

    // Cross-user isolation
    assert.throws(() => chats2.get('user_b', a1.id), { statusCode: 404 });
    assert.throws(() => chats2.remove('user_b', a1.id), { statusCode: 404 });
    assert.throws(() => chats2.update('user_b', a1.id, { title: 'hijack' }), { statusCode: 404 });

    // Individual deletion preserves other chats
    chats2.remove('user_a', a2.id);
    assert.deepEqual(chats2.list('user_a').map(c => c.id), [a1.id]);
    assert.equal(chats2.list('user_b').length, 1);

    chats2.forget('user_b');
    assert.equal(chats2.list('user_b').length, 0);
    assert.throws(() => chats2.get('user_a', b1.id), { statusCode: 404 });
    assert.throws(() => chats2.get('user_b', b1.id), { statusCode: 404 });
});

test('long conversations compact overflowed turns into rolling summary without losing early context', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-chat-compact-'));
    const { db } = openLibraryStore(dir);
    t.after(async () => {
        try { db.close(); } catch {}
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const store = createChatStore(db);
    const chat = store.create('user_a', { bookId: 'book_1' });

    for (let i = 1; i <= 12; i++) {
        store.appendTurn('user_a', chat.id, {
            user: { content: `Turn ${i}: ` + 'uzun soru '.repeat(40) },
            assistant: { content: `Cevap ${i}: ` + 'detaylı açıklama '.repeat(80) }
        });
    }

    const { chat: current, messages } = store.get('user_a', chat.id);
    const win = buildContextWindow(messages, current, { charBudget: 6000, minRecent: 4 });
    assert.ok(win.overflow.length >= 6);
    assert.ok(win.recent.length >= 4);

    let compactCalls = 0;
    const summary = await compactOverflow({
        chat: current,
        overflow: win.overflow,
        chatStore: store,
        uid: 'user_a',
        run: async prompt => {
            compactCalls++;
            assert.match(prompt, /Turn 1/);
            return 'Turn 1..N özeti: Peugeot ve tarım devrimi konuşuldu.';
        }
    });
    assert.equal(compactCalls, 1);
    assert.match(summary, /Peugeot/);

    const updated = store.get('user_a', chat.id);
    assert.equal(updated.chat.summary, summary);
    assert.equal(updated.chat.summarizedUntilSeq, win.overflow.at(-1).seq);
    const win2 = buildContextWindow(updated.messages, updated.chat, { charBudget: 6000, minRecent: 4 });
    assert.equal(win2.overflow.length, 0);
    assert.equal(win2.summary, summary);
});

test('agentic chat searches earlier chapters of an EPUB (Sapiens Peugeot) and respects spoiler boundary', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-chat-sapiens-'));
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads, { recursive: true });
    const { db, books } = openLibraryStore(dir);
    t.after(async () => {
        try { db.close(); } catch {}
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    const epubPath = path.join(uploads, 'book_sapiens.epub');
    await makeEpub(epubPath, [
        '<p>Chapter 1: Humans settled everywhere.</p>',
        '<p>Chapter 2: The Legend of Peugeot. Armand Peugeot created an imagined reality called Peugeot S.A., a limited liability company.</p>',
        '<p>Chapter 3: Future secret revelation after reading spot.</p>',
        '<p>Index: Nader Shah 316, nationalism 25, Neanderthals 8, New Guinea 35.</p>'
    ]);
    books.add({
        id: 'book_sapiens',
        userId: 'user_a',
        title: 'Sapiens [Tenth Anniversary Edition]',
        fileName: 'book_sapiens.epub',
        bookUrl: '/uploads/book_sapiens.epub',
        progress: 98,
        readerPosition: { chapterIndex: 3, scrollRatio: 1 },
        toc: [{ title: 'Chapter 1' }, { title: 'The Legend of Peugeot' }, { title: 'Secret' }, { title: 'Index' }],
        addedAt: 1
    });

    const chatStore = createChatStore(db);
    const chatBooks = createChatBooks({
        books,
        pdfText: { eachPageText: async () => {} },
        pdfPathFor: b => path.join(uploads, b.fileName),
        archivePathFor: b => path.join(uploads, b.fileName),
        textLayers: null
    });
    const agent = createChatAgent({ chatStore, chatBooks });

    const events = [];
    const piDriver = {
        async runChatTurn({ catalog, addSource, chatBooks: booksHelper, emit, signal }) {
            const hit = await booksHelper.searchBook(catalog.resolve('B0'), 'peugeot', signal);
            assert.equal(hit.hits.length, 1);
            assert.match(hit.hits[0].snippet, /Armand Peugeot/);
            const sid = addSource(hit.hits[0]);
            const answer = `Peugeot, Sapiens’te Armand Peugeot’nun kurduğu ve hukuki kurguyla var olan sınırlı sorumlu bir şirket örneği olarak anlatılır [${sid}].`;
            emit({ delta: answer });
            return answer;
        }
    };

    const res = await agent.runTurn({
        uid: 'user_a',
        providerId: 'gemini',
        model: 'gemini-4-neon-low',
        question: 'peugeot ne',
        excerpt: 'Index: Nader Shah 316, nationalism 25, Neanderthals 8.',
        activeBook: books.get('book_sapiens'),
        currentContext: { page: 770, section: 'Index', chapterIndex: 3, chapterRatio: 1, chapterEndSnippet: 'New Guinea 35.' },
        piDriver,
        piHome: path.join(dir, 'pi'),
        emit: ev => events.push(ev),
        signal: new AbortController().signal
    });

    assert.match(res.messages.at(-1).content, /hukuki kurgu/);
    assert.equal(res.sources.length, 1);
    assert.equal(res.sources[0].bookId, 'book_sapiens');
    assert.equal(res.sources[0].sectionIndex, 1);

    // Spoiler metadata test: when user is at chapter 1 (index 0), Chapter 3 secret is flagged beyondBoundary (no hard block)
    const midBook = { ...books.get('book_sapiens'), progress: 25, readerPosition: { chapterIndex: 0, scrollRatio: 0.5 } };
    books.get('book_sapiens').readerPosition = midBook.readerPosition;
    const midCat2 = await chatBooks.buildCatalog('user_a', {
        activeBookId: 'book_sapiens',
        currentContext: { page: 10, chapterIndex: 0, chapterRatio: 0.5 },
        scopeMode: 'auto',
        spoilerMode: 'reading'
    });
    const secretHit = await chatBooks.searchBook(midCat2.resolve('B0'), 'revelation');
    assert.equal(secretHit.hits.length, 1);
    assert.equal(secretHit.hits[0].beyondBoundary, true);
    const readPast = await chatBooks.readBook(midCat2.resolve('B0'), { from: 3, to: 3 });
    assert.equal(readPast.beyondBoundary, true);
});

test('series detection finds earlier volumes (Harry Potter 5 -> 1), blocks future volumes, and unlocks course PDFs via text-layer', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-chat-series-'));
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads, { recursive: true });
    const { db, books } = openLibraryStore(dir);
    t.after(async () => {
        try { db.close(); } catch {}
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    await makeEpub(path.join(uploads, 'hp1.epub'), [
        '<p>Chapter 1: The Boy Who Lived.</p>',
        '<p>Chapter 6: Harry boarded the Hogwarts Express train at King’s Cross Platform Nine and Three-Quarters.</p>'
    ]);
    await makeEpub(path.join(uploads, 'hp5.epub'), [
        '<p>Chapter 1: Dudleys and Dementors.</p>',
        '<p>Chapter 2: Owls at Privet Drive.</p>'
    ]);
    await makeEpub(path.join(uploads, 'hp6.epub'), [
        '<p>Chapter 1: Future Book 6 secret spoiler.</p>'
    ]);
    fs.writeFileSync(path.join(uploads, 'book_ipc.pdf'), '%PDF');
    fs.writeFileSync(path.join(uploads, 'book_ipc_text.pdf'), '%PDF');

    books.add({ id: 'book_hp1', userId: 'u1', title: 'Harry Potter 1 - Felsefe Taşı', fileName: 'hp1.epub', bookUrl: '/uploads/hp1.epub', pageIndex: 1, progress: 1, addedAt: 1 });
    books.add({ id: 'book_hp5', userId: 'u1', title: 'Harry Potter 5 - Zümrüdüanka Yoldaşlığı', fileName: 'hp5.epub', bookUrl: '/uploads/hp5.epub', progress: 20, readerPosition: { chapterIndex: 1, scrollRatio: 0.5 }, addedAt: 2 });
    books.add({ id: 'book_hp6', userId: 'u1', title: 'Harry Potter 6 - Melez Prens', fileName: 'hp6.epub', bookUrl: '/uploads/hp6.epub', addedAt: 3 });
    books.add({ id: 'book_ipc', userId: 'u1', title: 'Operating Systems - IPC', fileName: 'book_ipc.pdf', bookUrl: '/uploads/book_ipc.pdf', addedAt: 4 });
    books.add({ id: 'book_ipc_text', userId: 'u1', editionOf: 'book_ipc', editionKind: 'text-layer', title: 'Operating Systems - IPC', fileName: 'book_ipc_text.pdf', bookUrl: '/uploads/book_ipc_text.pdf', addedAt: 5 });

    // Also test unnumbered sibling series grouping
    const unnumbered = await analyzeSeries([
        { id: '1', title: "Harry Potter and the Philosopher's Stone.epub" },
        { id: '2', title: 'Harry Potter and the Order of the Phoenix.epub' },
        { id: '3', title: 'Sapiens.epub' }
    ]);
    assert.equal(unnumbered.groupOf('1'), unnumbered.groupOf('2'));
    assert.equal(unnumbered.groupOf('3'), null);

    const chatStore = createChatStore(db);
    const chatBooks = createChatBooks({
        books,
        pdfPathFor: b => path.join(uploads, b.fileName),
        archivePathFor: b => path.join(uploads, b.fileName),
        textLayers: { editionOf: b => b.id === 'book_ipc' ? books.get('book_ipc_text') : null },
        pdfText: {
            async eachPageText({ bookId, onPage }) {
                assert.equal(bookId, 'book_ipc_text', 'should read from text-layer edition transparently');
                await onPage(1, 2, async () => [{ str: 'Pipes and shared memory allow inter-process communication.' }]);
                await onPage(2, 2, async () => [{ str: 'Semaphores prevent race conditions.' }]);
            }
        }
    });

    // Hidden text-layer edition is not listed as duplicate book
    assert.equal(chatBooks.listUserBooks('u1').some(b => b.id === 'book_ipc_text'), false);

    const catalog = await chatBooks.buildCatalog('u1', {
        activeBookId: 'book_hp5',
        currentContext: { page: 25, chapterIndex: 1, chapterRatio: 0.5 },
        scopeMode: 'auto',
        spoilerMode: 'reading'
    });

    const hp1 = catalog.resolve('Harry Potter 1');
    const hp6 = catalog.resolve('Harry Potter 6');
    assert.ok(hp1.access.inScope);
    assert.equal(hp1.access.allowed, true);
    assert.equal(hp6.access.allowed, false, 'later volume must be blocked in reading mode');

    // Token proximity search across Book 1 even though Book 1 had pageIndex: 1
    const hp1Search = await chatBooks.searchBook(hp1, 'hogwarts train');
    assert.equal(hp1Search.hits.length, 1);
    assert.match(hp1Search.hits[0].snippet, /Hogwarts Express/);

    // Verify Book 6 is flagged beyondBoundary in reading mode and cleared in full mode
    const hp6Reading = await chatBooks.searchBook(hp6, 'secret');
    assert.equal(hp6Reading.hits.length, 1);
    assert.equal(hp6Reading.hits[0].beyondBoundary, true);
    const fullCatalog = await chatBooks.buildCatalog('u1', {
        activeBookId: 'book_hp5',
        scopeMode: 'selected',
        scopeBooks: ['book_ipc', 'book_hp6'],
        spoilerMode: 'full'
    });
    const hp6Full = await chatBooks.searchBook(fullCatalog.resolve('book_hp6'), 'secret');
    assert.equal(hp6Full.hits.length, 1);
    assert.equal(hp6Full.hits[0].beyondBoundary, false);
    const ipcHit = await chatBooks.searchBook(fullCatalog.resolve('book_ipc'), 'shared memory');
    assert.equal(ipcHit.hits.length, 1);
    assert.equal(ipcHit.hits[0].page, 1);

    // Run full Pi agent turn from HP5 asking about HP1 train
    const agent = createChatAgent({ chatStore, chatBooks });
    const result = await agent.runTurn({
        uid: 'u1',
        providerId: 'gemini',
        model: 'gemini-4-neon-low',
        question: '1. kitapta Hogwarts’a hangi trenle gelmişlerdi?',
        excerpt: 'Chapter 2: Owls at Privet Drive.',
        activeBook: books.get('book_hp5'),
        currentContext: { page: 25, chapterIndex: 1, chapterRatio: 0.5 },
        piDriver: {
            async runChatTurn({ catalog: turnCat, addSource, chatBooks: booksHelper, emit, signal }) {
                const entry = turnCat.resolve('Harry Potter 1');
                assert.ok(entry);
                const hit = await booksHelper.searchBook(entry, 'hogwarts', signal);
                assert.match(hit.hits[0].snippet, /Hogwarts Express/);
                const sid = addSource(hit.hits[0]);
                const reply = `Birinci kitapta King’s Cross 9¾ peronundan **Hogwarts Ekspresi** treniyle gelmişlerdi [${sid}].`;
                emit({ text: reply });
                return reply;
            }
        },
        piHome: path.join(dir, 'pi'),
        emit() {},
        signal: new AbortController().signal
    });
    assert.match(result.messages.at(-1).content, /Hogwarts Ekspresi/);
    assert.equal(result.sources[0].bookId, 'book_hp1');
    assert.equal(result.sources[0].sectionIndex, 1);
});

test('chat-agent keeps same conversation across Gemini -> GPT -> Claude switches in Pi', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-chat-switch-'));
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads, { recursive: true });
    const { db, books } = openLibraryStore(dir);
    t.after(async () => {
        try { db.close(); } catch {}
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    await makeEpub(path.join(uploads, 'book.epub'), [
        '<p>Chapter 1: Socrates asked questions in Athens.</p>',
        '<p>Chapter 2: Later secret conclusion about Athens.</p>'
    ]);
    books.add({
        id: 'book_phil',
        userId: 'u1',
        title: 'Felsefe',
        fileName: 'book.epub',
        bookUrl: '/uploads/book.epub',
        progress: 25,
        readerPosition: { chapterIndex: 0, scrollRatio: 0.5 },
        addedAt: 1
    });

    const chatStore = createChatStore(db);
    const chatBooks = createChatBooks({
        books,
        pdfText: { eachPageText: async () => {} },
        pdfPathFor: b => path.join(uploads, b.fileName),
        archivePathFor: b => path.join(uploads, b.fileName),
        textLayers: null
    });
    const agent = createChatAgent({ chatStore, chatBooks });

    const seenTurns = [];
    const piDriver = {
        async runChatTurn({ providerId, model, win, question, chat, emit }) {
            seenTurns.push({ providerId, model, historyLen: win.recent.length, spoilerMode: chat.spoilerMode, question });
            const reply = `${providerId} cevabı: ${question}`;
            emit({ delta: reply });
            return reply;
        }
    };

    const t1 = await agent.runTurn({
        uid: 'u1',
        providerId: 'gemini',
        model: 'gemini-4-neon-low',
        question: 'Sokrates kimdir?',
        activeBook: books.get('book_phil'),
        currentContext: { chapterIndex: 0, page: 1 },
        piDriver,
        piHome: path.join(dir, 'pi'),
        emit() {},
        signal: new AbortController().signal
    });
    assert.equal(seenTurns[0].providerId, 'gemini');
    assert.equal(seenTurns[0].historyLen, 0);

    const t2 = await agent.runTurn({
        uid: 'u1',
        chatId: t1.chat.id,
        providerId: 'gpt',
        model: 'gpt-6.2-sol',
        question: 'Devamında Atina ile bağını kur.',
        activeBook: books.get('book_phil'),
        currentContext: { chapterIndex: 0, page: 1 },
        piDriver,
        piHome: path.join(dir, 'pi'),
        emit() {},
        signal: new AbortController().signal
    });
    assert.equal(t2.chat.id, t1.chat.id);
    assert.equal(seenTurns[1].providerId, 'gpt');
    assert.equal(seenTurns[1].historyLen, 2);
    assert.equal(t2.messages.length, 4);

    const t3 = await agent.runTurn({
        uid: 'u1',
        chatId: t1.chat.id,
        providerId: 'claude',
        model: 'claude-sonnet-4-6',
        question: 'Özetle',
        activeBook: books.get('book_phil'),
        currentContext: { chapterIndex: 0, page: 1 },
        piDriver,
        piHome: path.join(dir, 'pi'),
        emit() {},
        signal: new AbortController().signal
    });
    assert.equal(seenTurns[2].providerId, 'claude');
    assert.equal(seenTurns[2].historyLen, 4);
    assert.equal(t3.messages.length, 6);
});
