'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const JSZip = require('../reader-core/libs/jszip.min.js');
const { openLibraryStore } = require('./library-store');
const { createWikiModel } = require('./src/models/wiki.model');
const { createWikiPageModel } = require('./src/models/wiki-page.model');
const { createChatBooks } = require('./src/services/ai/books.service');
const { createLibraryWiki } = require('./src/services/ai/wiki/library.service');
const { createSeriesWikis } = require('./src/services/ai/wiki/series-wiki.service');
const { createWikiPages } = require('./src/services/ai/wiki/wiki-pages.service');
const { createWikiRemarks } = require('./src/services/ai/wiki/wiki-remarks.service');
const sessions = require('./src/services/ai/providers/pi-sessions.service');
const { userAiPaths } = require('./src/services/ai/registry.service');
const { registerAiRoutes } = require('./src/routes/ai.routes');
const { scriptedPi } = require('../tests/helpers/scripted-pi.cjs');

// Two chapters, each read on its own; every paragraph is a passage.
const CHAPTERS = [
    ['Mara rowed the ferry over the Sill every evening, with copper hair under her hood and one grey eye on the current, and she never asked a passenger for a name or told them hers, whatever the hour was.',
        'Old Pell kept the toll in the hut by the landing, where he counted the coins twice by candlelight and wrote them into a ledger that nobody else on the river had ever been allowed to open or to touch.'],
    ['On the third night the Nameless One stood on the bank, asked for no light, paid with a black coin that was cold to the hand and looked at Mara the whole way over as if he had known her for years.',
        'The mill burned before dawn, and Mara saw the fire from the water and rowed towards it as fast as she could, but when she came to the landing nobody there could say who had lit it or why it had burned.']
];
const READING = {
    1: words => ({ groups: [{ title: 'Kişiler', articles: [
        { title: 'Mara', character: 'female', paragraphs: [{ text: 'Mara kayıkçıdır.', source: words('Mara rowed') }] },
        { title: 'Pell', character: 'male', paragraphs: [{ text: 'Pell geçiş parasını toplar.', source: words('Old Pell') }] }] }] }),
    // Overlooks the Nameless One and has Mara light the fire.
    2: words => ({ groups: [
        { title: 'Kişiler', articles: [{ title: 'Mara', character: 'female', paragraphs: [
            { text: 'Mara değirmeni yakar.', source: words('The mill burned') }, { text: 'Mara üçüncü gece de kayıktadır.', source: words('Nameless One') }] }] },
        { title: 'Yerler', articles: [{ title: 'Değirmen', paragraphs: [{ text: 'Değirmen şafaktan önce yanar.', source: words('The mill burned') }] }] }] })
};

const said = ({ content }) => (typeof content === 'string' ? content : content.map(({ text }) => text || '').join(''));
/** The tag or number that stands before a passage in a prompt. */
const before = (prompt, words) => new RegExp('\\[([^\\]\\[]+)\\] [^\\[]*?' + words, 'u').exec(prompt)?.[1];

/** A reader with one book, a wiki of it whose pages are written, and the app's own routes. `remark` answers what is asked
 *  after that: the agent that receives a remark, and the sessions it asks. */
async function shelf(t, remark) {
    const DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-remarks-')), asked = [];
    const { db, books } = openLibraryStore(DATA_DIR);
    const zip = new JSZip();
    zip.file('META-INF/container.xml', '<rootfile full-path="book.opf"/>');
    zip.file('book.opf', '<item id="a" href="a.html"/><item id="b" href="b.html"/><spine><itemref idref="a"/><itemref idref="b"/></spine>');
    CHAPTERS.forEach((paragraphs, i) => zip.file('ab'[i] + '.html', paragraphs.map(text => `<p>${text}</p>`).join('\n')));
    books.add({ id: 'ferry', userId: 'anna', title: 'The Ferry', fileName: 'ferry.epub', pageIndex: 1 });
    await fs.writeFile(path.join(DATA_DIR, 'ferry.epub'), await zip.generateAsync({ type: 'nodebuffer' }));

    async function answer(ai, context, signal) {
        const turns = context.messages.filter(({ role }) => role !== 'system'), prompt = said(turns.at(-1));
        asked.push(turns.map(message => [message.role, said(message)]));
        const given = await remark?.(turns, ai, signal);
        if (given) return given;
        if (prompt.startsWith('You are reading one stretch')) {
            const tag = words => before(prompt, words), part = prompt.includes('Nameless One') ? 2 : 1;
            return JSON.stringify({ wiki: READING[part](tag) });
        }
        const line = prompt.split('\n').findLast(text => text.startsWith('{"title"')), data = line && JSON.parse(line);
        if (prompt.startsWith('Below are the subjects')) {
            const titles = data.subjects.map(({ title }) => title);
            return JSON.stringify({
                names: Object.fromEntries(titles.map((title, i) => [i, [title]])), describing: { beings: ['hair'], things: ['black'] },
                groups: [{ title: 'Kişiler ve yerler', subjects: titles.map((_, i) => i) }]
            });
        }
        if (data?.passages) return [...data.subjects.flatMap(({ id, title }) => ['@page ' + id, '@type madde', `@lead ${title} sayfası. [${/\[(\d+)\]/u.exec(JSON.stringify(data.passages))[1]}]`]), '@end'].join('\n');
        if (prompt.includes('@lead')) return '@page 0\n@lead Kitap bir kayığı anlatır. [101]\n@end';
        // A second look at faulty entries, or the map of the library.
        return turns.length > 1 ? '{}' : JSON.stringify({ groups: [{ title: 'Kitaplar', books: ['B0'] }], links: [] });
    }
    const { driver, agentPkg } = await scriptedPi(Array(60).fill(ai => async (context, options) => {
        const reply = await answer(ai, context, options.signal);
        return typeof reply === 'string' ? ai.fauxAssistantMessage(reply) : reply;
    }));
    const archivePathFor = book => path.join(DATA_DIR, book.fileName);
    const chatBooks = createChatBooks({ books, archivePathFor });
    const library = createLibraryWiki({ db, books, archivePathFor });
    const seriesWikis = createSeriesWikis({ db, books }), wikiPages = createWikiPages({ db, books, chatBooks, seriesWikis });
    const wikiRemarks = createWikiRemarks({ db, books, chatBooks, library, wikiPages });
    const app = express();
    app.use(express.json());
    const ai = registerAiRoutes(app, {
        DATA_DIR, canUse: () => true, books, library, chatBooks, seriesWikis, wikiPages, wikiRemarks,
        requireAuth(req, _res, next) { req.user = { uid: req.get('X-Test-Account') || 'anna' }; next(); },
        sendError(res, error) { res.status(error.statusCode || 500).json({ error: error.message }); }
    }, driver);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { piHome } = userAiPaths(DATA_DIR, 'anna');
    const reader = driver.createPromptRunner('gpt', piHome, { wikiTools: true });
    t.after(async () => {
        await reader.dispose();
        await ai.stop();
        server.closeAllConnections();
        server.close();
        db.close();
        await fs.rm(DATA_DIR, { recursive: true, force: true, maxRetries: 5 });
    });

    const read = async (options = {}) => {
        await library.start('anna', {
            provider: 'gpt', model: 'small', controller: new AbortController(), full: [], scopes: [{ id: 'ferry', kind: 'fiction' }], chunkLimit: 500,
            run: (prompt, meta) => reader.run({ ...meta, prompt }), ...options
        }).task;
        assert.equal(library.status('anna').state.status, 'ready', library.status('anna').state.message);
    };
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = async (method, at, body, account = 'anna') => {
        const response = await fetch(base + '/api/ai/' + at, {
            method, headers: { 'X-Reader-AI': '1', 'X-Test-Account': account, 'Content-Type': 'application/json', Origin: base }, ...(body && { body: JSON.stringify(body) })
        });
        return { status: response.status, ...await response.json() };
    };
    /** How the work stands once nothing is running any more. */
    async function settled() {
        while (wikiPages.status('anna')?.running || wikiRemarks.status('anna')?.running) await new Promise(resolve => setTimeout(resolve, 15));
        return request('GET', 'wikis/work');
    }
    const send = (text, more = {}) => request('POST', 'wikis/ferry/remarks', { versionId: 'unified:ferry', provider: 'gpt', text, ...more });
    const pageModel = createWikiPageModel(db);
    await read();
    await request('POST', 'wikis/ferry/pages', { versionId: 'unified:ferry', provider: 'gpt' });
    await settled();
    return {
        db, library, asked, read, request, settled, send, piHome, agentPkg, pageModel,
        pages: () => pageModel.pages('anna', 'ferry'),
        /** What the tools have told the agent of the last remark. */
        results: () => asked.findLast(([[, text]]) => text.startsWith(TELL)).filter(([role]) => role === 'toolResult').map(([, text]) => JSON.parse(text)),
        /** The entries of the wiki with what their paragraphs say. */
        entries: () => Object.fromEntries(JSON.parse(createWikiModel(db).get('anna', 'ferry', 'unified:ferry').data).groups.flatMap(({ title, articles }) =>
            articles.map(article => [article.title, [title, ...article.paragraphs.map(({ text }) => text)]])))
    };
}

const TELL = 'A reader has looked at the wiki', ASK = 'The wiki that came out of your answer';
/** An agent that asks sessions once, by default that of the second chapter, and then answers `reply`. */
const agent = (ai, turns, { sessions: ids = ['1.2'], message, reply }) => [
    () => ai.fauxAssistantMessage(ai.fauxToolCall('find', { words: ['Nameless One', 'Pell'], session: '1.2' }), { stopReason: 'toolUse' }),
    () => ai.fauxAssistantMessage(ai.fauxToolCall('ask_sessions', { sessions: ids, message }), { stopReason: 'toolUse' }),
    () => ai.fauxAssistantMessage(reply)
][turns.filter(({ role }) => role === 'assistant').length]();

test('a remark goes to the session that has read the place, and what it answers changes the wiki', async t => {
    const wiki = await shelf(t, (turns, ai) => {
        const [first, last] = [turns[0], turns.at(-1)].map(said), tag = words => before(first, words);
        if (first.startsWith(TELL)) return agent(ai, turns, { message: 'The Nameless One has no entry.', reply: 'Adsız Olan’a madde açıldı.' });
        return last.startsWith(ASK) ? JSON.stringify({
            wiki: { groups: [{ title: 'Kişiler', articles: [{ title: 'Adsız Olan', character: 'male', paragraphs: [
                { text: 'Adsız Olan kara bir sikkeyle öder.', source: tag('On the third night') }] },
            { title: 'Kundakçı', paragraphs: [{ text: 'Bu hiçbir yerde yazmaz.', source: 'C9#4' }] }] }] },
            drop: [{ entry: 'Mara', source: tag('The mill burned'), begins: 'Mara değirmeni' }, { entry: 'Pell', source: tag('The mill burned') }],
            say: 'Madde eklendi, yanlış cümle çıkarıldı.'
        }) : null;
    });
    const old = wiki.entries(), pagesBefore = wiki.pages();
    assert.deepEqual(old, {
        Mara: ['Kişiler', 'Mara kayıkçıdır.', 'Mara üçüncü gece de kayıktadır.', 'Mara değirmeni yakar.'],
        Pell: ['Kişiler', 'Pell geçiş parasını toplar.'], 'Değirmen': ['Yerler', 'Değirmen şafaktan önce yanar.']
    });
    assert.equal(pagesBefore.size, 3);
    const read = (await sessions.list(wiki.piHome)).find(({ label }) => label.endsWith('2/2')), count = wiki.asked.length;

    const begun = await wiki.send('Adsız Olan’ı kaçırmışsın.', { title: 'Mara' });
    assert.deepEqual([begun.status, begun.remark.running, begun.remark.text], [202, true, 'Adsız Olan’ı kaçırmışsın.']);
    assert.equal((await wiki.send('Bir şey daha')).status, 409);
    const { remark, pages } = await wiki.settled();
    assert.equal(pages, null);
    assert.deepEqual([remark.answer, remark.error, remark.asked], ['Adsız Olan’a madde açıldı.', undefined, [{ part: 2, parts: 2, call: read.id, running: false }]]);
    assert.deepEqual(remark.changed, [{ bookId: 'ferry', title: 'Mara' }, { bookId: 'ferry', title: 'Adsız Olan', isNew: true }]);
    assert.deepEqual(wiki.entries(), {
        ...old, Mara: ['Kişiler', 'Mara kayıkçıdır.', 'Mara üçüncü gece de kayıktadır.'], 'Adsız Olan': ['Kişiler', 'Adsız Olan kara bir sikkeyle öder.']
    });

    // The agent knows which session has read what, and hears what has come of its question.
    const conversations = wiki.asked.slice(count), told = conversations.find(([[, text]]) => text.startsWith(TELL))[0][1];
    const { books: [{ sessions: listed }], open, remark: asIs } = JSON.parse(told.split('\n').at(-1));
    assert.deepEqual(listed.map(({ session, entries }) => [session, entries]), [['1.1', ['Mara', 'Pell']], ['1.2', ['Mara', 'Değirmen']]]);
    assert.deepEqual([open, asIs], ['Mara', 'Adsız Olan’ı kaçırmışsın.']);
    const results = wiki.results();
    const { passages: [passage, ...more], ...nameless } = results[0][0];
    assert.deepEqual([nameless, more, results[0][1]], [{ word: 'Nameless One', printed: { 1.2: 1 }, entries: [] }, [], { word: 'Pell', printed: { 1.1: 1 }, entries: [{ title: 'Pell' }], passages: [] }]);
    assert.match(passage, /^\[C2#1\] On the third night/u);
    assert.deepEqual(results[1], [{
        session: '1.2', changes: [{ entry: 'Mara', added: 0, dropped: 1 }, { entry: 'Adsız Olan', added: 1, dropped: 0, isNew: true }],
        refused: [{ entry: 'Kundakçı', problem: '"source" does not name a passage of this book' }, { entry: 'Pell', problem: '"drop" does not point to one paragraph of this entry' }],
        says: 'Madde eklendi, yanlış cümle çıkarıldı.'
    }]);
    // The session goes on with the chapter it was given and its own answer before it.
    const session = conversations.find(turns => turns.at(-1)[1].startsWith(ASK));
    assert.deepEqual(session.map(([role]) => role), ['user', 'assistant', 'user']);
    assert.ok(session[0][1].startsWith('You are reading one stretch') && session[1][1].includes('Mara değirmeni yakar.'));

    // Only the entries that have changed are written anew, under the heading the others stand.
    const now = wiki.pages();
    assert.deepEqual([...now.keys()].sort(), ['adsız olan', 'değirmen', 'mara', 'pell']);
    for (const kept of ['pell', 'değirmen']) assert.deepEqual(now.get(kept), pagesBefore.get(kept));
    assert.equal(now.get('adsız olan').group, 'Kişiler ve yerler');
    const written = conversations.map(turns => turns.at(-1)).filter(([role, text]) => role === 'user' && text.includes('"passages"')).map(([, text]) => text).map(text => JSON.parse(text.split('\n').findLast(line => line.startsWith('{"title"'))).subjects.map(({ title }) => title));
    assert.deepEqual(written.flat().sort(), ['Adsız Olan', 'Mara']);

    // The stored answer of the chapter has it too, so a map made anew asks for nothing and keeps it.
    const readings = () => wiki.asked.filter(turns => turns.at(-1)[1].startsWith('You are reading one stretch')).length, readBefore = readings();
    await wiki.read({ fullRebuild: true });
    assert.equal(readings(), readBefore);
    assert.deepEqual([wiki.entries()['Adsız Olan'], wiki.entries().Mara.length], [['Kişiler', 'Adsız Olan kara bir sikkeyle öder.'], 3]);

    assert.equal((await wiki.request('DELETE', 'wikis/remark')).remark, null);
});

test('sessions asked together work side by side on the same entry, and one that fails does not hold up the others', async t => {
    const both = Promise.withResolvers(), river = (text, source) => JSON.stringify({ wiki: { groups: [{ title: 'Yerler', articles: [{ title: 'Nehir', paragraphs: [{ text, source }] }] }] } });
    let answering = 0;
    const wiki = await shelf(t, async (turns, ai) => {
        const [first, last] = [turns[0], turns.at(-1)].map(said), tag = words => before(first, words);
        if (first.startsWith(TELL)) return agent(ai, turns, { sessions: ['1.1', '1.2'], message: 'The river has no entry.', reply: 'Nehre madde açıldı.' });
        if (!last.startsWith(ASK)) return null;
        if (++answering === 2) both.resolve();
        await both.promise;
        if (answering === 3) return ai.fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid_request_error' });
        return tag('Mara rowed') ? river('Nehri her akşam bir kayık geçer.', tag('Mara rowed')) : river('Nehirden yangın görülür.', tag('The mill burned'));
    });
    await wiki.send('Nehri kaçırmışsın.');
    const { remark } = await wiki.settled();
    assert.deepEqual([remark.answer, remark.asked.map(({ part, running }) => [part, running]), remark.changed], ['Nehre madde açıldı.', [[1, false], [2, false]], [{ bookId: 'ferry', title: 'Nehir', isNew: true }]]);
    assert.deepEqual(wiki.entries().Nehir, ['Yerler', 'Nehri her akşam bir kayık geçer.', 'Nehirden yangın görülür.']);
    const made = { entry: 'Nehir', added: 1, dropped: 0, isNew: true };
    assert.deepEqual(wiki.results()[1].map(({ session, changes }) => [session, changes]), [['1.1', [made]], ['1.2', [made]]]);

    await wiki.send('Bir daha bak.');
    await wiki.settled();
    const again = wiki.results()[1];
    assert.deepEqual(again.map(({ error }) => !!error).sort(), [false, true]);
    assert.deepEqual(again.find(({ error }) => !error).changes, [], 'what it says again is there already');
});

test('a chapter whose session is gone is taken up again from its text and what the wiki has of it', async t => {
    const wiki = await shelf(t, (turns, ai) => {
        const first = said(turns[0]);
        if (first.startsWith(TELL)) return agent(ai, turns, { message: 'Look again.', reply: 'Bir şey değişmedi.' });
        return said(turns.at(-1)).startsWith(ASK) ? '{"say":"Metinde bunun için bir neden yok."}' : null;
    });
    const old = wiki.entries(), pages = wiki.pages(), count = wiki.asked.length;
    await fs.rm(sessions.folder(wiki.piHome), { recursive: true });
    for (const turns of [3, 5]) {
        await wiki.send('Bir daha bak.');
        const { remark } = await wiki.settled(), [{ call }] = remark.asked;
        assert.deepEqual([remark.answer, remark.changed], ['Bir şey değişmedi.', []]);
        const kept = (await sessions.list(wiki.piHome)).filter(({ key }) => key);
        assert.deepEqual(kept.map(({ id, label, rebuilt }) => [id, label, rebuilt]), [[call, 'The Ferry · Okuma 2/2', true]]);
        assert.equal(wiki.asked.filter(conversation => conversation.at(-1)[1].startsWith(ASK)).at(-1).length, turns, 'the second question goes on where the first ended');
    }
    const [, [, entries]] = wiki.asked.slice(count).find(conversation => conversation.at(-1)[1].startsWith(ASK));
    assert.ok(entries.includes('Mara değirmeni yakar.') && !entries.includes('Pell'), 'only what rests on this chapter');
    assert.deepEqual([wiki.entries(), wiki.pages()], [old, pages]);
});

test('a remark needs a wiki of the library reading, keeps a new reading waiting and can be called off', async t => {
    const begun = Promise.withResolvers(), reading = Promise.withResolvers();
    let hold = false;
    const wiki = await shelf(t, (turns, ai, signal) => {
        if (!hold) return null;
        begun.resolve();
        // Writes until it is stopped, as a model does.
        return new Promise(resolve => signal.addEventListener('abort', () => resolve('{}'), { once: true }));
    });
    const post = (body, account) => wiki.request('POST', 'wikis/ferry/remarks', { versionId: 'unified:ferry', provider: 'gpt', ...body }, account);
    for (const text of ['', ' ', 'x'.repeat(2001)]) assert.equal((await post({ text })).status, 400);
    assert.equal((await post({ text: 'x' }, 'bert')).status, 404);
    await post({ text: 'x', versionId: 'w_other' });
    assert.match((await wiki.settled()).remark.error, /okuma oturumu yok/u);

    hold = true;
    const old = wiki.entries();
    await wiki.send('Vazgeçeceğim.');
    await begun.promise;
    assert.match((await wiki.request('POST', 'library/jobs', { provider: 'gpt' })).error, /düzeltme isteği zaten sürüyor/u);
    assert.deepEqual([(await wiki.request('DELETE', 'wikis/remark')).remark, wiki.entries()], [null, old]);

    const { task } = wiki.library.start('anna', { provider: 'gpt', controller: new AbortController(), full: [], fullRebuild: true, scopes: [{ id: 'ferry', kind: 'nonfiction' }], run: () => reading.promise });
    assert.match((await wiki.send('Şimdi olmaz.')).error, /okunuyor/u);
    reading.resolve('{}');
    await task;
});

test('pages are written only when asked for: one entry after another, and none after a reading', async t => {
    let hold = null, begun = Promise.withResolvers();
    const wiki = await shelf(t, async (turns, ai, signal) => {
        if (!hold || !JSON.stringify(turns).includes('passages')) return null;
        begun.resolve();
        await Promise.race([hold.promise, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
        return null;
    });
    const written = () => [...wiki.pages().keys()].sort(), titles = Object.keys(wiki.entries());
    const drop = () => titles.forEach(title => wiki.pageModel.removePage('anna', 'ferry', title));
    const write = title => wiki.request('POST', 'wikis/ferry/pages', { versionId: 'unified:ferry', provider: 'gpt', ...(title && { title }) });
    wiki.db.prepare("DELETE FROM library_notes WHERE uid = 'anna'").run();
    drop();
    hold = Promise.withResolvers();
    await write('Mara');
    await begun.promise;
    await write('Pell');
    assert.deepEqual((await write('Pell')).asked.map(({ title }) => title), ['Mara', 'Pell'], 'asked for twice it waits once');
    hold.resolve();
    hold = null;
    while ((await wiki.request('GET', 'wikis/work')).asked.length) await new Promise(resolve => setTimeout(resolve, 15));
    assert.deepEqual(written(), ['mara', 'pell']);

    drop();
    const { status, error } = await wiki.request('POST', 'library/jobs', { provider: 'gpt', scopes: [{ id: 'ferry', kind: 'fiction' }], fullRebuild: true });
    assert.equal(status, 202, error);
    while (wiki.library.busy('anna')) await new Promise(resolve => setTimeout(resolve, 15));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual([written(), (await wiki.request('GET', 'wikis/work')).pages], [[], null]);
});
