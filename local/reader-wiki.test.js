'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { openDatabase } = require('./src/config/database');
const { wikiScope, createWiki, parseModularWiki } = require('./src/services/ai/wiki/wiki.service');
const { seriesInfo } = require('../reader-core/wiki-sources.js');
const { wikiLinks } = require('../reader-core/wiki-links.js');
const { filterModularWiki } = require('../reader-core/wiki-filter.js');

const book = { id: 'book_a', title: 'Example, Vol. 28', fileName: 'a.epub', userId: 'a' };
const body = { modular: true, page: 30 };
const article = { title: 'Elif', paragraphs: [{ text: 'Bir zarf bulur.', source: 'P30', quote: 'Elif bir zarf' }] };
const encode = articles => JSON.stringify({ groups: [{ title: 'Kişiler', articles }] });
const addBooks = (db, ...ids) => ids.forEach(id => db.prepare("INSERT INTO books (id, user_id, data) VALUES (?, 'u', '{}')").run(id));

test('wiki scope rejects page-limited generation and keeps page changes out of modular cache keys', () => {
    assert.deepEqual(seriesInfo('Example 28. Cilt.epub'), seriesInfo(book.title));
    assert.equal(seriesInfo('Chapter 13 SOCKET'), null);
    assert.equal(seriesInfo('RLbook2018.pdf'), null);
    const scope = changes => wikiScope(book, { ...body, ...changes });
    for (const changes of [{ modular: false }, { modular: undefined }, { page: 0 },
        { passages: [{ page: 2, text: 'old excerpt' }] }, { sampled: false }, { kindHint: 'not-a-kind' }]) {
        assert.throws(() => scope(changes), { statusCode: 400 });
    }
    assert.equal(scope({}).key, scope({ page: 31 }).key);
    assert.notEqual(scope({}).key, scope({ language: 'English' }).key);
});

test('wiki omits missing titles, fabricated quotations, invalid citations and duplicates', () => {
    const invalid = [{ ...article, title: '' },
        { ...article, paragraphs: [{ ...article.paragraphs[0], quote: 'Başka alıntı' }] },
        { ...article, paragraphs: [{ ...article.paragraphs[0], source: 'P31' }] }];
    const evidence = [{ id: 'P30', text: 'Elif bir zarf buldu.' }];
    assert.throws(() => parseModularWiki(encode(invalid), evidence), { statusCode: 422 });
    const entries = parseModularWiki(encode([...invalid, article, article]), evidence).groups[0].articles;
    assert.deepEqual(entries.map(a => a.title), ['Elif']);
});

test('a full PDF wiki omits chat history, filters future pages on display and stays scoped to its owner', async t => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    addBooks(db, 'book_a');
    const pdf = { ...book, fileName: 'a.pdf' };
    const read = [];
    const wiki = createWiki({
        db, books: { get: () => pdf, editions: () => [] }, pdfPathFor: () => 'a.pdf',
        pdfText: { async eachPageText({ onPage }) {
            for (let page = 1; page <= 10; page++) await onPage(page, 10, () => {
                read.push(page);
                return [{ str: 'Elif bir zarf buldu.' }];
            });
        } }
    });
    const scope = wikiScope(pdf, { modular: true, page: 3, history: [{ question: 'private' }] });
    const result = await wiki.generate({ uid: 'a', book: pdf, scope, provider: 'Gemini',
        signal: new AbortController().signal, emit() {}, run: async prompt => {
            assert.doesNotMatch(prompt, /private|araç veya internet kullanma/);
            assert.equal(JSON.parse(prompt.split('\n').at(-1)).evidence.length, 10);
            return encode([article]).replace('P30', 'B0_P3');
        } });
    assert.deepEqual(read, Array.from({ length: 10 }, (_, i) => i + 1));
    assert.deepEqual(wiki.saved('a', pdf, scope), result);
    assert.equal(wiki.saved('b', pdf, scope), null);
    assert.equal(filterModularWiki(result, { page: 2 }).hiddenArticles, 1);
    assert.equal(filterModularWiki(result, { page: 3 }).hiddenArticles, 0);
    wiki.forget('a');
    assert.equal(wiki.saved('a', pdf, scope), null);
});

test('new, regenerated and original wikis survive a restart and open without the book layout or a model', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-wiki-test-'));
    const file = path.join(directory, 'reader.db');
    let db = openDatabase(file);
    t.after(() => {
        db.close();
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    });
    addBooks(db, 'book_a');
    const books = { get: () => book };
    const writer = createWiki({ db, books, chatBooks: {
        loadSections: async () => ({ sections: [{ index: 0, title: 'Başlangıç', text: 'Elif bir zarf buldu.' }] })
    } });
    const scope = wikiScope(book, body);
    const old = { created: 7, provider: 'Gemini', ...JSON.parse(encode([article])) };
    db.prepare('INSERT INTO reader_wikis(uid, book_id, scope, data) VALUES(?,?,?,?)')
        .run('a', book.id, 'legacy-page-30', JSON.stringify(old));
    const generate = () => writer.generate({ uid: 'a', book, scope, provider: 'Gemini', emit() {},
        signal: new AbortController().signal, run: async () => encode([article]).replace('P30', 'B0_C1') });
    const one = await generate(), two = await generate();
    assert.notEqual(one.id, two.id);
    db.close();
    db = openDatabase(file);
    const reader = createWiki({ db, books });
    const versions = reader.list('a');
    assert.deepEqual(versions.map(v => v.id), [two.id, one.id, 'legacy-page-30']);
    assert.equal(versions.at(-1).boundary, null);
    assert.equal(versions[0].boundary.page, 30);
    assert.equal(versions[0].boundary.volume, 28);
    assert.doesNotMatch(JSON.stringify(versions), /Elif|paragraphs|groups/);
    assert.deepEqual(reader.version('a', book, 'legacy-page-30'), { ...old, id: 'legacy-page-30' });
    assert.deepEqual(reader.version('a', { ...book, title: 'renamed' }, one.id), one);
    assert.deepEqual(reader.saved('a', book, scope), two);
    assert.deepEqual(reader.list('b'), []);
    assert.equal(reader.version('b', book, two.id), null);
    assert.equal(reader.version('a', { id: 'book_b' }, two.id), null);
    assert.throws(() => reader.remove('b', book, two.id), { statusCode: 404 });
    assert.throws(() => reader.remove('a', { id: 'book_b' }, two.id), { statusCode: 404 });
    assert.throws(() => reader.remove('a', book, ''), { statusCode: 400 });
    reader.remove('a', book, two.id);
    assert.equal(reader.version('a', book, two.id), null);
    assert.deepEqual(reader.list('a').map(v => v.id), [one.id, 'legacy-page-30']);
    assert.deepEqual(reader.saved('a', book, scope), one);
    reader.remove('a', book, 'legacy-page-30');
    assert.deepEqual(reader.list('a').map(v => v.id), [one.id]);
    db.exec('DELETE FROM books');
    assert.equal(reader.version('a', book, one.id), null);
});

test('links use validated entries only and distinguish plain mentions, aliases, backlinks and shared sources', () => {
    const entry = (title, text, source) => ({ title, paragraphs: [{ text, source }] });
    const entries = wikiLinks([{ title: 'Kişiler', articles: [
        entry('Elif', '[[Elif]] bir Sarı Zarf açtı. [[future|Gönderici]] kim? [[ticket|Bileti]] tanıyor.', 'P1'),
        entry('Zarf', 'Elif’in çekmecesinde.', 'P2'),
        entry('Sarı Zarf', 'Zarflar arasındadır.', 'P3'),
        entry('ticket', 'Tren için.', 'P4'),
        entry('Kutu', 'Küçük bir kutu.', 'P1')
    ] }]);
    const parts = entries[0].paragraphs[0].parts;
    assert.deepEqual(parts.filter(p => p.target !== undefined), [{ text: 'Sarı Zarf', target: 2 }, { text: 'Bileti', target: 3 }]);
    assert.doesNotMatch(parts.map(p => p.text).join(''), /future|\[\[/);
    assert.equal(entries[0].links.get(1), 'in');
    assert.equal(entries[0].links.get(2), 'out');
    assert.equal(entries[0].links.get(4), 'P1');
    assert.equal(entries[0].links.has(0), false);
    assert.equal(entries[2].links.has(1), false);
    assert.equal(wikiLinks([{ articles: [entry('Elif', '[[Sarı Zarf]]', 'P1')] }])[0].links.size, 0);
});

test('filterModularWiki filters fiction entries by volume/page/ratio and leaves nonfiction unlimited', () => {
    const modularFiction = {
        modular: true,
        kind: 'fiction',
        books: [
            { bookId: 'b1', title: 'Saga, Vol. 1', volume: 1, pdf: true, totalPages: 250 },
            { bookId: 'b2', title: 'Saga, Vol. 2', volume: 2, pdf: true, totalPages: 300 },
            { bookId: 'b3', title: 'Saga, Vol. 3', volume: 3, pdf: true, totalPages: 280 }
        ],
        sources: {
            B0_P10: { bookId: 'b1', volume: 1, pdf: true, page: 10, totalPages: 250, ratio: 10 / 250 },
            B1_P90: { bookId: 'b2', volume: 2, pdf: true, page: 90, totalPages: 300, ratio: 90 / 300 },
            B1_P200: { bookId: 'b2', volume: 2, pdf: true, page: 200, totalPages: 300, ratio: 200 / 300 },
            B2_P25: { bookId: 'b3', volume: 3, pdf: true, page: 25, totalPages: 280, ratio: 25 / 280 }
        },
        groups: [
            {
                title: 'Karakterler',
                articles: [
                    {
                        title: 'Hero',
                        firstPos: { bookId: 'b1', volume: 1, pdf: true, page: 10 },
                        paragraphs: [
                            { text: 'Starts journey.', source: 'B0_P10', quote: 'Hero starts', pos: { bookId: 'b1', volume: 1, pdf: true, page: 10 } },
                            { text: 'Fights in Vol 2 p90.', source: 'B1_P90', quote: 'Hero fights', pos: { bookId: 'b2', volume: 2, pdf: true, page: 90 } },
                            { text: 'Major twist in Vol 2 p200.', source: 'B1_P200', quote: 'Hero twist', pos: { bookId: 'b2', volume: 2, pdf: true, page: 200 } },
                            { text: 'Vol 3 development.', source: 'B2_P25', quote: 'Hero vol 3', pos: { bookId: 'b3', volume: 3, pdf: true, page: 25 } }
                        ]
                    },
                    {
                        title: 'LateVillain',
                        firstPos: { bookId: 'b2', volume: 2, pdf: true, page: 200 },
                        paragraphs: [
                            { text: 'Appears on page 200.', source: 'B1_P200', quote: 'LateVillain enters', pos: { bookId: 'b2', volume: 2, pdf: true, page: 200 } }
                        ]
                    },
                    {
                        title: 'Vol3Char',
                        firstPos: { bookId: 'b3', volume: 3, pdf: true, page: 25 },
                        paragraphs: [
                            { text: 'Only in Vol 3.', source: 'B2_P25', quote: 'Vol3Char arrives', pos: { bookId: 'b3', volume: 3, pdf: true, page: 25 } }
                        ]
                    }
                ]
            }
        ]
    };

    // At Vol 2, page 100: Hero keeps only Vol 1 p10 & Vol 2 p90; LateVillain (p200) and Vol3Char (Vol 3) are completely hidden!
    const atV2P100 = filterModularWiki(modularFiction, { bookId: 'b2', volume: 2, page: 100 });
    assert.equal(atV2P100.effectiveKind, 'fiction');
    assert.equal(atV2P100.hiddenArticles, 2);
    assert.deepEqual(atV2P100.groups[0].articles.map(a => a.title), ['Hero']);
    assert.deepEqual(atV2P100.groups[0].articles[0].paragraphs.map(p => p.source), ['B0_P10', 'B1_P90']);

    // Advancing to Vol 2, page 200 unlocks LateVillain & Hero's p200 twist, while Vol 3 stays hidden!
    const atV2P200 = filterModularWiki(modularFiction, { bookId: 'b2', volume: 2, page: 200 });
    assert.equal(atV2P200.hiddenArticles, 1);
    assert.deepEqual(atV2P200.groups[0].articles.map(a => a.title), ['Hero', 'LateVillain']);
    assert.deepEqual(atV2P200.groups[0].articles[0].paragraphs.map(p => p.source), ['B0_P10', 'B1_P90', 'B1_P200']);

    // EPUB ratio scaling: chunk at ratio 0.65 on a 200-page device is page 130 -> hidden at 100, shown at 140
    const epubWiki = {
        modular: true,
        kind: 'fiction',
        books: [{ bookId: 'e1', title: 'Novel', volume: null, pdf: false, totalPages: 200 }],
        groups: [{
            title: 'Kişiler',
            articles: [{
                title: 'LateEpub',
                firstPos: { bookId: 'e1', volume: null, pdf: false, ratio: 0.65, totalPages: 200 },
                paragraphs: [{ text: 'Later.', source: 'B0_C2', pos: { bookId: 'e1', volume: null, pdf: false, ratio: 0.65, totalPages: 200 } }]
            }]
        }]
    };
    assert.equal(filterModularWiki(epubWiki, { bookId: 'e1', page: 100, totalPages: 200 }).groups.length, 0);
    assert.equal(filterModularWiki(epubWiki, { bookId: 'e1', page: 140, totalPages: 200 }).groups.length, 1);

    // Nonfiction disables all spoiler limits across every volume and page
    const nonfictionWiki = { ...modularFiction, kind: 'nonfiction' };
    const atEarlyNonfiction = filterModularWiki(nonfictionWiki, { bookId: 'b1', volume: 1, page: 1 });
    assert.equal(atEarlyNonfiction.effectiveKind, 'nonfiction');
    assert.equal(atEarlyNonfiction.hiddenArticles, 0);
    assert.equal(atEarlyNonfiction.groups[0].articles.length, 3);
    assert.equal(atEarlyNonfiction.groups[0].articles[0].paragraphs.length, 4);
});

test('a fiction wiki can use measured completed EPUB sections rather than estimated page ratios', () => {
    const pos = { bookId: 'book', pdf: false, section: 3, ratio: 0.01, totalPages: 200 };
    const wiki = { modular: true, kind: 'fiction', books: [{ bookId: 'book', totalPages: 200 }],
        groups: [{ title: 'Olaylar', articles: [{ title: 'Later event', firstPos: pos, paragraphs: [{ text: 'Later scene', quote: 'the hero arrives', pos }] }] }] };
    assert.equal(filterModularWiki(wiki, { bookId: 'book', page: 40, completedSections: 3 }).hiddenArticles, 1);
    assert.equal(filterModularWiki(wiki, { bookId: 'book', page: 40, completedSections: 4 }).hiddenArticles, 0);
    assert.equal(filterModularWiki(wiki, { bookId: 'book', page: 40, completedSections: 3, visibleText: 'Then the hero arrives at last.' }).hiddenArticles, 0);
    assert.equal(filterModularWiki(wiki, { bookId: 'book', page: 40, completedSections: 2, visibleText: 'Then the hero arrives at last.' }).hiddenArticles, 1);
});

test('a long modular wiki reads every text slice and retains one filtered record', async t => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    addBooks(db, 'long');
    const book = { id: 'long', title: 'Long novel', fileName: 'long.epub', userId: 'u' };
    const text = 'The first and final clue appears here. '.repeat(5000).trim();
    const wiki = createWiki({ db, books: { get: () => book, forUser: () => [book], editions: () => [] },
        chatBooks: { loadSections: async () => ({ sections: [{ index: 0, title: 'Chapter', text }] }) } });
    let consumed = '', calls = 0;
    const scope = wikiScope(book, { modular: true, page: 1, kindHint: 'fiction' });
    const generated = await wiki.generate({ uid: 'u', book, scope, provider: 'Gemini', signal: new AbortController().signal, emit() {},
        run: async (prompt, meta) => {
            calls++;
            const { evidence } = JSON.parse(prompt.split('\n').at(-1));
            assert.deepEqual(meta.sources.map(s => s.id), evidence.map(s => s.id));
            assert.ok(evidence[0].text.startsWith(`[${evidence[0].id}#1] `));
            consumed += meta.sources.map(s => s.text).join('');
            return JSON.stringify({ kind: 'fiction', groups: [{ title: 'Olaylar', articles: [{ title: 'Clue', paragraphs: [{ text: 'A clue appears.', source: evidence[0].id + '#1' }] }] }] });
        }
    });
    assert.ok(calls > 1);
    assert.equal(consumed, text);
    assert.equal(generated.sampled, false);
    assert.equal(wiki.saved('u', book, wikiScope(book, { modular: true, page: 40, kindHint: 'fiction' })).id, generated.id);
});

test('a volume is read alone, whatever else of its series is on the shelf, and found again from any page of it', async t => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    addBooks(db, 'hp1', 'hp2', 'sap');
    const allBooks = [
        { id: 'hp1', title: 'Wizard, Vol. 1', fileName: 'hp1.epub', userId: 'u1' },
        { id: 'hp2', title: 'Wizard, Vol. 2', fileName: 'hp2.epub', userId: 'u1' },
        { id: 'sap', title: 'History of Ideas', fileName: 'sap.epub', userId: 'u1', readerPosition: { totalPages: 300 } }
    ];
    const sectionsByBook = {
        hp2: [{ index: 0, title: 'Ch 1', text: 'Alice discovers the chamber beneath the academy.' }, { index: 1, title: 'Ch 2', text: 'Basilisk wakes up late in book two.' }],
        sap: [{ index: 0, title: 'Part 1', text: 'Cognitive revolution shaped language and cooperation.' }, { index: 1, title: 'Part 2', text: 'Industrial revolution transformed global energy systems.' }]
    };
    const wiki = createWiki({
        db,
        books: { get: id => allBooks.find(b => b.id === id) || null, forUser: uid => allBooks.filter(b => b.userId === uid), editions: () => [] },
        chatBooks: { loadSections: async b => ({ pdf: false, sections: sectionsByBook[b.id], hasText: true }) }
    });
    // What an older page still asks for, all volumes at once with shop texts for the missing ones, is left out.
    const scope = wikiScope(allBooks[1], { modular: true, series: 'Wizard', volume: 2, web: true, page: 50 });
    let calls = 0;
    const generated = await wiki.generate({
        uid: 'u1', book: allBooks[1], scope, provider: 'Gemini', signal: new AbortController().signal, emit() {},
        run: async (prompt, meta) => {
            calls++;
            const { books, evidence } = JSON.parse(prompt.split('\n').at(-1));
            assert.deepEqual(books.map(({ bookId }) => bookId), ['hp2']);
            assert.deepEqual(meta.books.map(({ id }) => id), ['hp2']);
            await assert.rejects(meta.loadBookSources('hp1'), { statusCode: 404 });
            return JSON.stringify({ kind: 'fiction', groups: [{ title: 'Karakterler', articles: [
                { title: 'Alice', paragraphs: [{ text: 'Gizli odayı keşfeder.', source: evidence[0].id, quote: 'Alice discovers the chamber' }] },
                { title: 'Basilisk', paragraphs: [{ text: 'Kitabın sonunda uyanır.', source: evidence.at(-1).id, quote: 'Basilisk wakes up' }] }
            ] }] });
        }
    });
    assert.equal(calls, 1);
    assert.deepEqual([generated.seriesName, generated.books.map(({ bookId, volume }) => [bookId, volume])], ['Wizard', [['hp2', 2]]]);
    assert.equal(wiki.saved('u1', allBooks[1], wikiScope(allBooks[1], { modular: true, page: 180 })).id, generated.id);
    assert.equal(wiki.saved('u1', allBooks[0], wikiScope(allBooks[0], { modular: true })), null);
    assert.deepEqual(filterModularWiki(generated, { bookId: 'hp2', section: 0, sectionRatio: 1 }).groups[0].articles.map(a => a.title), ['Alice']);

    // Standalone nonfiction book runs in 1 call and keeps all entries visible without spoiler limit
    const nfScope = wikiScope(allBooks[2], { modular: true, page: 10, kindHint: 'auto' });
    const nfWiki = await wiki.generate({
        uid: 'u1',
        book: allBooks[2],
        scope: nfScope,
        provider: 'Gemini',
        signal: new AbortController().signal,
        emit() {},
        run: async prompt => {
            const payload = JSON.parse(prompt.split('\n').at(-1));
            return JSON.stringify({
                kind: 'nonfiction',
                groups: [{
                    title: 'Kavramlar',
                    articles: [
                        { title: 'Cognitive revolution', paragraphs: [{ text: 'Dili ve iş birliğini şekillendirir.', source: payload.evidence[0].id, quote: 'Cognitive revolution shaped' }] },
                        { title: 'Industrial revolution', paragraphs: [{ text: 'Enerji sistemlerini dönüştürür.', source: payload.evidence.at(-1).id, quote: 'Industrial revolution transformed' }] }
                    ]
                }]
            });
        }
    });
    assert.equal(nfWiki.kind, 'nonfiction');
    const nfAtPage1 = filterModularWiki(nfWiki, { bookId: 'sap', page: 1 });
    assert.equal(nfAtPage1.effectiveKind, 'nonfiction');
    assert.equal(nfAtPage1.groups[0].articles.length, 2);
});
