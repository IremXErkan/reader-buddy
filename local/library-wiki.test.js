'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openLibraryStore } = require('./library-store');
const { chooseModel, GEMINI_VARIANT_MODELS } = require('./src/services/ai/registry.service');
const { chunks, chunkLimitForModelLimits, review, weave, notesFrom, topicsFrom, buildTopicIndex, synthesize, synthesizeIncremental } = require('./src/services/ai/wiki/library-agent.service');
const { createLibraryWiki, plan } = require('./src/services/ai/wiki/library.service');
const { readingUnits, earlierVolumes } = require('./src/services/ai/wiki/series-order.service');
const { readJsonObject } = require('./src/utils/text');
const { loadVisibleWikiEntries } = require('./src/services/ai/wiki/overlay.service');
const { archiveTexts, archiveChapters } = require('./book-search');
const { createWiki } = require('./src/services/ai/wiki/wiki.service');
const { createVaultSearch } = require('./src/services/ai/vault/search.service');
const JSZip = require('../reader-core/libs/jszip.min.js');

test('only allowlisted provider models are selectable and cross-provider models are rejected', () => {
    assert.equal(chooseModel('gemini').id, 'gemini-4-neon-low');
    for (const { id } of GEMINI_VARIANT_MODELS) assert.equal(chooseModel('gemini', id).id, id);
    for (const id of ['--settings', 'arbitrary', '../tool', {}, ['gemini-4-neon-low']]) assert.throws(() => chooseModel('gemini', id), { statusCode: 400 });
    assert.equal(chooseModel('gpt', '').id, 'gpt-6.2-sol');
    assert.throws(() => chooseModel('claude', 'gemini-4-carbon-high'), { statusCode: 400 });
});

test('library uses every character across long chapter splits and never fabricates evidence or opens arbitrary pages', () => {
    const text = ('Birinci sayfa 😃 çok uzun. ').repeat(6200) + 'SON';
    const sources = [{ id: 'C1', text }, { id: 'C2', text: 'Satır sonunda ödül.' }];
    const batches = chunks(sources);
    assert.equal(chunks([{ id: 'C1', text: 'x'.repeat(60000) + ' son' }])[0][0].text.length, 60000);
    assert.ok(batches.length >= 3);
    assert.equal(batches.flat().map(x => x.text).join(''), text + sources[1].text);
    assert.ok(batches.every(batch => batch.reduce((n, s) => n + s.text.length, 0) <= 60000));
    const note = { title: 'Kanıt', text: 'Bir sonuç.', quote: 'Satır sonunda', source: 'C2' };
    assert.deepEqual(notesFrom({ notes: [note, { ...note, quote: 'Yanlış alıntı' }, { ...note, source: 'C1' }] }, sources), [note]);
});

test('EPUB evidence stops at the completed spine items', async t => {
    const zip = new (require('../reader-core/libs/jszip.min.js'))();
    zip.file('META-INF/container.xml', '<rootfile full-path="book.opf"/>');
    zip.file('book.opf', '<item id="a" href="a.html"/><item id="b" href="b.html"/><spine><itemref idref="a"/><itemref idref="b"/></spine>');
    zip.file('a.html', '<p>Tamamlanan bölüm</p>');
    zip.file('b.html', '<p>Sonraki olay</p>');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-evidence-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'a.epub');
    fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
    assert.deepEqual((await archiveTexts(file, true, 1)).map(s => s.trim()), ['Tamamlanan bölüm']);
    assert.equal((await archiveTexts(file, true)).length, 2);
});

test('chapters carry the names of the book\'s own contents, counted like its texts', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-chapters-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const book = async (name, contents) => {
        const zip = new JSZip();
        zip.file('META-INF/container.xml', '<rootfile full-path="OEBPS/book.opf"/>');
        zip.file('OEBPS/book.opf', `<manifest>${['kapak', 'bir', 'bir-devam', 'iki'].map(id => `<item id="${id}" href="text/${id}.xhtml"/>`).join('')}${contents.item}</manifest>
            <spine>${['kapak', 'bir', 'bir-devam', 'iki'].map(id => `<itemref idref="${id}"/>`).join('')}</spine>`);
        zip.file('OEBPS/' + contents.name, contents.text);
        const file = path.join(dir, name + '.epub');
        fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
        return file;
    };
    const named = [{ section: 1, title: 'Birinci Bölüm' }, { section: 3, title: 'İkinci & Son Bölüm' }];
    const ncx = await book('eski', {
        name: 'toc.ncx', item: '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
        text: `<ncx><docTitle><text>Kitabın adı</text></docTitle><navMap>
            <navPoint><navLabel><text>Birinci
                Bölüm</text></navLabel><content src="text/bir.xhtml"/><navPoint><navLabel><text>Alt başlık</text></navLabel><content src="text/bir.xhtml#alt"/></navPoint></navPoint>
            <navPoint><navLabel><text>İkinci &amp; Son Bölüm</text></navLabel><content src="text/iki.xhtml#bas"/></navPoint>
            <navPoint><navLabel><text>Kitapta olmayan</text></navLabel><content src="text/yok.xhtml"/></navPoint></navMap></ncx>`
    });
    assert.deepEqual(await archiveChapters(ncx), named);
    const nav = await book('yeni', {
        name: 'text/nav.xhtml', item: '<item id="nav" href="text/nav.xhtml" properties="nav"/>',
        text: `<nav epub:type="toc"><ol><li><a href="bir.xhtml">Birinci <b>Bölüm</b></a></li><li><a href="iki.xhtml">İkinci &amp; Son Bölüm</a></li></ol></nav>
            <nav epub:type="landmarks"><a href="kapak.xhtml">Kapak</a></nav>`
    });
    assert.deepEqual(await archiveChapters(nav), named);
    const none = await book('adsiz', { name: 'not.txt', item: '', text: '' });
    assert.deepEqual(await archiveChapters(none), []);
});

test('semantic connections must cite two real notes, invalid and duplicate links never reach the map', async () => {
    const doc = { title: 'A', notes: [{ title: 'X', quote: 'Kanıtlar' }] };
    const graph = await synthesize([doc, { ...doc, title: 'B' }], async () => JSON.stringify({
        groups: [{ title: 'Küme', books: ['B9', 'B0', 'B0', 'B1'] }],
        links: [
            { from: 'B0N0', to: 'B1N0', why: 'Önkoşul' }, { from: 'B1N0', to: 'B0N0', why: 'Yinelenen' },
            { from: 'B0N0', to: 'B0N0', why: 'Kendisi' }, { from: 'B0N0', to: 'B1N1', why: 'Olmayan not' }
        ],
        paths: [{ title: 'Konu', steps: [{ ref: 'B1N0', task: 'Çöz' }] }]
    }));
    assert.deepEqual(graph.groups[0].books, [0, 1]);
    assert.deepEqual(graph.links, [{ from: { book: 0, note: 0 }, to: { book: 1, note: 0 }, why: 'Önkoşul' }]);
    assert.equal(graph.paths, undefined, 'study paths are never emitted');
});

test('edition matching covers both inventories, accepts split concepts and reuses results after reordering', async () => {
    const { buildLibraryMapEntries } = await import('../reader-core/wiki-library.js');
    const { editionLayout, expandedAtlasNeighborhood, overviewNodes } = await import('../reader-core/wiki-map.js');
    const notes = Array.from({ length: 5 }, (_, i) => ({ title: 'Konu ' + i, quote: 'Metin ' + i }));
    const documents = [
        { id: 'a', title: 'İlk baskı', notes: [...notes, { title: 'Soru', exercise: true, quote: 'Soru metni' }] },
        { id: 'b', title: 'Translation', notes: notes.map(n => ({ ...n, title: 'Other ' + n.title })) }
    ];
    let attempts = 0;
    const graph = await synthesize(documents, async prompt => {
        const input = JSON.parse(prompt.split('\n').at(-1));
        if (Array.isArray(input)) return JSON.stringify({
            groups: [{ title: 'Küme', books: ['B0', 'B1'] }],
            editionPairs: [['B0', 'B1'], ['B1', 'B0'], ['B2', 'B1'], ['B0', 'B0']]
        });
        assert.equal(input.left.length, 5);
        attempts++;
        const matches = [0, 1, 2, 3].map(i => ['A' + i, 'B' + i, 'Ortak tez ' + i]);
        matches.push(['A3', 'B4', 'İkinci örnek'], matches[0]);
        return JSON.stringify({ sameWork: true, matches, unmatched: attempts === 1 ? [] : ['A4'] });
    });
    assert.equal(attempts, 2, 'a silently omitted concept must be retried');
    assert.equal(graph.links.length, 5);
    assert.equal(graph.editionPairs.length, 1);
    const reordered = [...documents].reverse();
    const next = await synthesizeIncremental({
        documents: reordered, prevGraph: { ...graph, documents }, run: () => assert.fail('unchanged editions')
    });
    assert.equal(next.synthesisCalls, 0);
    assert.equal(next.links[0].from.book, 1);
    assert.equal(next.links.length, 5);
    const { entries, noteNodeIdByKey } = buildLibraryMapEntries({ ...next, documents: reordered });
    assert.deepEqual(overviewNodes(entries).map(e => e.kind), ['book', 'book']);
    const split = entries[noteNodeIdByKey.get('1:3')];
    const neighborhood = expandedAtlasNeighborhood(split, entries);
    assert.equal(neighborhood.filter(e => e.kind === 'book').length, 2);
    assert.equal(neighborhood.filter(e => e.kind === 'note').length, 3);
    for (const width of [320, 820]) {
        const paired = editionLayout(entries, width);
        assert.equal(paired.matches, 5);
        assert.equal(paired.positions.size, entries.length);
        assert.equal(new Set([...paired.positions.values()].map(p => [p.x, p.y].join(','))).size, entries.length);
    }
});

test('legacy translation links trigger bounded source lookup and only literal evidence creates a counterpart', async () => {
    const documents = [
        { id: 'a', title: 'Özgün', read: 1, notes: [
            { title: 'Ortak tez', quote: 'Özgün kanıt' },
            { title: 'Beklenmeyen sonuç', quote: 'İkinci kanıt' },
            { title: 'Özel önsöz', quote: 'Önsözdeki söz' }
        ] },
        { id: 'b', title: 'Translation', read: 6, notes: [{ title: 'Claim', quote: 'Claim evidence' }] }
    ];
    const prevGraph = {
        documents: structuredClone(documents), groups: [{ title: 'Küme', books: [0, 1] }], paths: [],
        links: [{ from: { book: 0, note: 0 }, to: { book: 1, note: 0 }, relation: 'Aynı eserin çevirisi', why: 'Ortak tez' }]
    };
    let checks = 0;
    const result = await synthesizeIncremental({
        prevGraph, documents,
        loadSources: async doc => {
            assert.equal(doc.id, 'b');
            return Array.from({ length: 6 }, (_, i) => ({ id: 'P' + (i + 1), text: i === 5 ? 'The experiment failed unexpectedly.' : 'The experiment' }));
        },
        run: async prompt => {
            const input = JSON.parse(prompt.split('\n').at(-1));
            if (input.left) return JSON.stringify({ sameWork: true, matches: [['A0', 'B0', 'Ortak tez']], unmatched: ['A1', 'A2'] });
            if (input.items) return JSON.stringify({ searches: { A1: ['experiment', 'unexpectedly'], A2: [] } });
            assert.equal(input.requests.length, 1);
            assert.equal(input.requests[0].hits[0].id, 'P6');
            checks++;
            return JSON.stringify({ notes: { A1: {
                title: 'Deneyin sonucu', text: 'Deney başarısız oldu.', source: 'P6',
                quote: checks === 1 ? 'Uydurma alıntı' : 'experiment failed unexpectedly', why: 'Aynı deney.'
            } } });
        }
    });
    assert.equal(checks, 2);
    assert.equal(documents[1].notes.length, 2);
    assert.equal(documents[1].notes[1].source, 'P6');
    assert.equal(prevGraph.documents[1].notes.length, 1);
    assert.equal(result.links.length, 2);
    assert.equal(result.mode, 'incremental');
    assert.deepEqual(result.links[1].to, { book: 1, note: 1 });
});

test('a series is followed volume by volume and carries links, threads and open details forward', async () => {
    const paragraph = (text, section) => ({ text, source: 'C' + section, quote: 'Kanıt ' + text, pos: { pdf: false, section, ratio: section / 10 } });
    const volume = (id, title, notes, paragraphs) => ({
        id, title,
        notes: notes.map(([name, section]) => ({ title: name, text: name + ' anlatılır.', source: 'C' + section, quote: name + ' alıntısı', pos: { pdf: false, section, ratio: section / 10 } })),
        wikiGroups: [{ title: 'Nesneler', articles: [{ title: 'Dolap', paragraphs }] }]
    });
    // Stored out of reading order on purpose.
    const documents = [
        volume('c3', 'Seri 3', [['Dolap savaşı', 2]], [paragraph('Dolap parçalanır.', 4)]),
        volume('c1', 'Seri 1', [['Kırık dolap', 1]], [paragraph('Dolap bir köşede unutulur.', 3)]),
        volume('c2', 'Seri 2', [['Onarılan dolap', 5]], [paragraph('Dolabın eşi bulunur.', 2)])
    ];
    const base = JSON.stringify({
        groups: [{ title: 'Seri', books: ['B0', 'B1', 'B2'] }],
        series: [{ name: 'Seri', books: [{ book: 'B1', order: 1 }, { book: 'B2', order: 2 }, { book: 'B0', order: 3 }] }],
        themes: [{ title: 'Dolabın izi', summary: 'İlk özet.', refs: ['B1N0', 'B2N0'] }],
        links: [{ from: 'B1N0', to: 'B2N0', relation: 'aynı dolap', why: 'Dolap iki ciltte de geçer.' }]
    });
    const payloads = [];
    const run = async (prompt, meta) => {
        const input = JSON.parse(prompt.split('\n').at(-1));
        if (!input.volumes) return base;
        assert.equal(meta.tools, false, 'the question holds everything it needs');
        payloads.push(input);
        if (payloads.length === 1) return JSON.stringify({
            links: [
                { from: 'B1P0', to: 'B2P0', relation: 'eşini bulma', why: 'Unutulan dolabın eşi ortaya çıkar.' },
                { from: 'B1N0', to: 'B1P0', why: 'Aynı kitap.' }, { from: 'B1N0', to: 'B9N9', why: 'Olmayan yer.' }
            ],
            labels: { B1P0: 'Dolabın unutulması' }, threads: [], open: [{ id: 'B1P0', watch: 'dolap geri dönebilir' }, { id: 'B7P7', watch: 'yok' }]
        });
        return JSON.stringify({
            links: [{ from: 'B1P0', to: 'B0N0', relation: 'geri dönüş', why: 'Unutulan dolap savaşın yolu olur.' }],
            threads: [{ id: 'T0', refs: ['B0N0'], summary: 'Güncel özet.' }, { title: 'Aynı hat', summary: 'Tekrar.', refs: ['B1N0', 'B2N0', 'B0P0'] }]
        });
    };
    const two = JSON.stringify(['B1N0', 'Kırık dolap', 'Kırık dolap anlatılır.']).length * 4 + 40;
    const graph = await synthesizeIncremental({ documents, run, seriesLimit: two });
    assert.equal(payloads.length, 2);
    assert.deepEqual(payloads[0].volumes.map(v => [v.volume, v.title, v.passages.map(p => p[0])]),
        [[1, 'Seri 1', ['B1N0', 'B1P0']], [2, 'Seri 2', ['B2P0', 'B2N0']]], 'volumes and passages come in reading order');
    assert.deepEqual(payloads[1].volumes.map(v => v.volume), [3]);
    assert.deepEqual(payloads[1].earlier.map(p => [p[0], p[3]]), [['B1N0', undefined], ['B1P0', 'dolap geri dönebilir'], ['B2N0', undefined]]);
    assert.ok(payloads[1].known.some(pair => pair.join() === 'B1P0,B2P0'), 'links found so far are not asked for again');

    const label = side => documents[side.book].id + ':' + documents[side.book].notes[side.note].title;
    assert.deepEqual(graph.links.map(l => [label(l.from), label(l.to)]), [
        ['c1:Dolabın unutulması', 'c2:Dolap'], ['c1:Dolabın unutulması', 'c3:Dolap savaşı']
    ], 'what ties the volumes together comes from reading them in order, not from the overview');
    assert.equal(documents[1].notes.length, 2, 'a paragraph used twice becomes one note');
    assert.deepEqual(documents[1].notes[1].pos, documents[1].wikiGroups[0].articles[0].paragraphs[0].pos, 'the note keeps its place for the spoiler filter');
    assert.equal(graph.themes.length, 1, 'the same storyline is not listed twice');
    assert.equal(graph.themes[0].summary, 'Güncel özet.');
    assert.deepEqual(graph.themes[0].refs.map(label), ['c1:Kırık dolap', 'c2:Onarılan dolap', 'c3:Dolap savaşı', 'c3:Dolap']);

    // Nothing changed: the saved map stays as it is. One changed volume: its series is followed again.
    const prevGraph = { ...graph, documents: structuredClone(documents) };
    const same = await synthesizeIncremental({ documents, prevGraph, run: () => assert.fail('unchanged series') });
    assert.equal(same.links.length, 2);
    let followed = 0;
    const next = await synthesizeIncremental({ documents, prevGraph, contentChangedIds: new Set(['c3']), run: async prompt => {
        if (!JSON.parse(prompt.split('\n').at(-1)).volumes) return JSON.stringify({ assignments: [], links: [] });
        followed++;
        return JSON.stringify({ links: [{ from: 'B2P0', to: 'B0P0', why: 'Eşi bulunan dolap parçalanır.' }], threads: [] });
    } });
    assert.equal(followed, 1);
    assert.deepEqual(next.links.map(({ why }) => why), ['Unutulan dolabın eşi ortaya çıkar.', 'Eşi bulunan dolap parçalanır.'], 'links of the unchanged volumes stay, the new one is added');
});

test('volumes mapped from their own saved wiki join the series and hide links beyond the reading place', async () => {
    const { filterLibraryMapForSpoilers } = await import('../reader-core/wiki-filter.js');
    const pos = (bookId, section) => ({ pdf: false, bookId, section, sectionRatio: 0, ratio: section / 10 });
    const entry = (bookId, i, title, section) => ({
        id: bookId + ':' + i, wikiId: bookId, articleIndex: i, bookId, bookIds: [bookId], title, pos: pos(bookId, section),
        excerpt: title, quote: 'Kanıt', paragraphs: [{ text: '[[' + title + ']] burada anlatılır.' }]
    });
    const documents = [
        { id: 'c1', title: 'Seri 1', notes: [], reusedWiki: true, wikiEntries: [entry('c1', 0, 'Son sır', 8), entry('c1', 1, 'Eski anahtar', 1)] },
        { id: 'c2', title: 'Seri 2', notes: [], reusedWiki: true, wikiEntries: [entry('c2', 0, 'Kilitli kapı', 2)] }
    ];
    let seen;
    const graph = await synthesizeIncremental({ documents, run: async prompt => {
        const input = JSON.parse(prompt.split('\n').at(-1));
        if (!input.volumes) return JSON.stringify({ groups: [{ title: 'Seri', books: ['B0', 'B1'] }], series: [{ name: 'Seri', books: ['B0', 'B1'] }], links: [] });
        seen = input.volumes.map(v => v.passages);
        return JSON.stringify({ links: [{ from: 'B0W1', to: 'B1W0', why: 'Anahtar kapıyı açar.' }, { from: 'B0W0', to: 'B1W0', why: 'Sır kapının ardındadır.' }], threads: [] });
    } });
    assert.deepEqual(seen, [[['B0W1', 'Eski anahtar', 'Eski anahtar burada anlatılır.'], ['B0W0', 'Son sır', 'Son sır burada anlatılır.']],
        [['B1W0', 'Kilitli kapı', 'Kilitli kapı burada anlatılır.']]]);
    assert.deepEqual(graph.links.map(l => [l.from.wikiTitle, l.to.wikiTitle]), [['Eski anahtar', 'Kilitli kapı'], ['Son sır', 'Kilitli kapı']]);
    const cutoff = section => ({ pdf: false, unread: false, section, sectionRatio: 0.5, wholeBookRatio: section / 10 });
    const visible = filterLibraryMapForSpoilers({ ...graph, documents }, { c1: cutoff(4), c2: cutoff(4) }).graph.links;
    assert.deepEqual(visible.map(l => l.from.wikiTitle), ['Eski anahtar']);
});

test('a textbook series is followed like a novel series, exercises and copies stay out', async () => {
    const lesson = (id, title, notes, extra) => ({ id, title, kind: 'nonfiction', course: 'Sistemler', notes, ...extra });
    const note = (title, exercise) => ({ title, text: title + ' açıklanır.', quote: title + ' kanıtı', source: 'C1', ...(exercise ? { exercise } : {}) });
    const documents = [
        lesson('d1', 'Ders 1', [note('Süreç kavramı'), note('Alıştırma 1', true)]),
        lesson('d2', 'Ders 2', [note('Zamanlama')]),
        lesson('d1k', 'Ders 1 kopya', [note('Süreç kavramı')], { duplicateOf: 'd1' })
    ];
    let seen;
    const graph = await synthesizeIncremental({ documents, run: async prompt => {
        const input = JSON.parse(prompt.split('\n').at(-1));
        if (!input.volumes) return JSON.stringify({ groups: [{ title: 'Sistemler', books: ['B0', 'B1', 'B2'] }],
            series: [{ name: 'Sistemler', books: [{ book: 'B0', order: 1 }, { book: 'B1', order: 2 }, { book: 'B2', order: 3 }] }], links: [] });
        seen = input.volumes.map(v => [v.title, v.passages.map(p => p[1])]);
        return JSON.stringify({ links: [{ from: 'B0N0', to: 'B1N0', relation: 'üzerine kurulur', why: 'Zamanlama, süreç tanımını kullanır.' }], threads: [] });
    } });
    assert.deepEqual(seen, [['Ders 1', ['Süreç kavramı']], ['Ders 2', ['Zamanlama']]]);
    assert.deepEqual(graph.links.map(l => l.relation), ['üzerine kurulur']);
});

test('an update adds a new series and theme to the known ones and lets a new volume join its series', async () => {
    const book = (id, title) => ({ id, title, notes: [{ title: title + ' konusu', text: title + ' anlatılır.', quote: 'Kanıt', source: 'C1' }] });
    const answer = data => JSON.stringify({ groups: [{ title: 'Hepsi', books: data.all }], links: [], ...data });
    const run = reply => async prompt => {
        const input = JSON.parse(prompt.split('\n').at(-1));
        return input.volumes ? JSON.stringify({ links: [], threads: [] }) : answer(reply(input));
    };
    const first = [book('r1', 'Roman 1'), book('r2', 'Roman 2')];
    const prevGraph = { documents: first, ...await synthesizeIncremental({ documents: first, run: run(() => ({ all: ['B0', 'B1'],
        series: [{ name: 'Roman', books: ['B0', 'B1'] }], themes: [{ title: 'Kayıp mektup', summary: 'Mektup aranır.', refs: ['B0N0', 'B1N0'] }] })) }) };
    const documents = [...first, book('r3', 'Roman 3'), book('d1', 'Ders 1'), book('d2', 'Ders 2')];
    let known;
    const graph = await synthesizeIncremental({ documents, prevGraph, contentChangedIds: new Set(['r3', 'd1', 'd2']), run: run(input => {
        known = input.existingSeries;
        return { all: [], newGroups: [{ title: 'Yeni', books: ['B2', 'B3', 'B4'] }],
            series: [{ name: 'Roman', books: [{ book: 'B2', order: 3 }]}, { name: 'Roman', books: [{ book: 'B1', order: 2 }, { book: 'B2', order: 3 }] },
                { name: 'Ders', books: ['B3', 'B4'] }],
            themes: [{ title: 'Tanımlar', summary: 'Tanımlar gelişir.', refs: ['B3N0', 'B4N0'] }] };
    }) });
    assert.deepEqual(known, [{ name: 'Roman', books: [{ book: 'B0', title: 'Roman 1', order: 1 }, { book: 'B1', title: 'Roman 2', order: 2 }] }]);
    assert.deepEqual(graph.series.map(s => [s.name, s.books.map(b => b.bookId)]), [['Roman', ['r1', 'r2', 'r3']], ['Ders', ['d1', 'd2']]]);
    assert.deepEqual(graph.themes.map(x => x.title), ['Kayıp mektup', 'Tanımlar']);
});

test('an unusable series answer keeps the map and names the series', async () => {
    const documents = ['a', 'b'].map(id => ({ id, title: 'Cilt ' + id, notes: [{ title: 'Olay ' + id, text: 'Olur.', quote: 'Alıntı ' + id, source: 'C1' }] }));
    let tries = 0;
    const graph = await synthesizeIncremental({ documents, run: async prompt => {
        if (JSON.parse(prompt.split('\n').at(-1)).volumes) { tries++; return 'Üzgünüm.'; }
        return JSON.stringify({ groups: [{ title: 'Seri', books: ['B0', 'B1'] }], series: [{ name: 'Cilt', books: ['B0', 'B1'] }], links: [{ from: 'B0N0', to: 'B1N0', why: 'Biri ötekini doğurur.' }] });
    } });
    assert.equal(tries, 2);
    assert.deepEqual([graph.groups[0].title, graph.series[0].name, graph.links], ['Seri', 'Cilt', []]);
    assert.deepEqual(graph.seriesMissing, ['Cilt']);
});

test('a short stretch without anything to report does not stop the library, a long one is halved', async () => {
    const story = 'Ada kapıyı açtı ve içeri girdi. ', names = 'Taylor, Elizabeth, 164 Thom, Réne, 83 ';
    const nothing = JSON.stringify({ concepts: [], links: [], groups: [] });
    const read = async (end, answerFor) => {
        const asked = [];
        const result = await review({ title: 'Kitap', signal: new AbortController().signal, report() {}, chunkLimit: 60000,
            sources: [{ id: 'C1', text: story.repeat(2000).slice(0, 60000) }, { id: 'C2', text: end }],
            cached: (_, compute) => compute(),
            run: async (prompt, meta) => {
                const size = meta.sources.reduce((n, { text }) => n + text.length, 0);
                let text;
                for (let question = prompt; question; question = meta.followUp(text)) {
                    asked.push(size);
                    text = meta.sources[0].id === 'C1' ? JSON.stringify({ concepts: [{ title: 'Ada', text: 'Kapıyı açar.', source: 'C1', quote: 'Ada kapıyı açtı' }], groups: [] }) : answerFor(size);
                }
                return text;
            } });
        return { result, asked };
    };
    const index = await read(names.repeat(300), () => nothing);
    assert.deepEqual(index.result.notes.map(({ title }) => title), ['Ada']);
    assert.equal(index.result.parts, 2, 'the index counts as read');
    assert.equal(index.asked.length, 5, 'it was asked for twice, each time once more');
    const long = await read(names.repeat(1000), size => size > 20000 ? nothing : JSON.stringify({ concepts: [{ title: 'Taylor', text: 'Bir ad.', source: 'C2', quote: 'Taylor, Elizabeth' }], groups: [] }));
    assert.ok(long.result.notes.some(({ title }) => title === 'Taylor'), 'a long stretch is not given up');
    // No entry that is right, or no list at all, is a bad answer as before.
    await assert.rejects(read(names, () => JSON.stringify({ concepts: [{ title: 'X', text: 'Y.', source: 'C9', quote: 'yok böyle bir şey' }], groups: [] })), { statusCode: 422 });
    await assert.rejects(read(names, () => '{}'), { statusCode: 422 });
});

test('a series is asked for what the first answer left out, in the same conversation', async () => {
    const asked = [];
    const follow = (...answers) => synthesizeIncremental({
        documents: ['a', 'b'].map(id => ({ id, title: 'Cilt ' + id, notes: ['Olay ', 'Söz '].map(kind => ({ title: kind + id, text: 'Olur.', quote: 'Alıntı ' + kind + id, source: 'C1' })) })),
        run: async (prompt, meta) => {
            if (!JSON.parse(prompt.split('\n').at(-1)).volumes) return JSON.stringify({ groups: [{ title: 'Seri', books: ['B0', 'B1'] }], series: [{ name: 'Cilt', books: ['B0', 'B1'] }], links: [] });
            // Like the runner: every answer is handed over, and what comes back is the next question.
            let text;
            for (let question = prompt; question; question = meta.followUp(text)) { asked.push(question); text = answers.shift() ?? '{}'; }
            return text;
        }
    });
    const nothing = JSON.stringify({ links: [], labels: {}, threads: [], open: [] });
    const both = ['B0N0', 'B1N0'];
    const graph = await follow(nothing, JSON.stringify({ links: [{ from: 'B0N0', to: 'B1N0', why: 'Biri ötekini doğurur.' }], threads: [{ title: 'Olayların izi', summary: 'İlk.', refs: both }] }),
        JSON.stringify({ links: [{ from: 'B0N1', to: 'B1N0', why: 'Eski söz tutulur.' }], threads: [{ title: 'Olayların izi', summary: 'Aynı hat.', refs: ['B0N1'] }] }));
    assert.equal(asked.length, 3, 'empty: asked once more; answered: asked what it has missed');
    assert.ok(asked.slice(1).every(question => !/Olay a/u.test(question)), 'the volumes are not sent again');
    assert.deepEqual(graph.links.map(({ why }) => why), ['Biri ötekini doğurur.', 'Eski söz tutulur.']);
    assert.deepEqual(graph.themes.map(({ title, refs }) => [title, refs.length]), [['Olayların izi', 3]], 'one storyline with its new step');

    asked.length = 0;
    const none = await follow(nothing);
    assert.equal(asked.length, 2, 'nothing again is believed');
    assert.deepEqual([none.links.length, none.seriesMissing], [0, undefined]);
});

test('edition comparison includes later visible wiki entries and rejects unrelated works', async () => {
    const documents = ['a', 'b'].map(id => ({ id, title: id, notes: [], wikiEntries: Array.from({ length: 20 }, (_, i) =>
        ({ id: id + i, wikiId: id, articleIndex: i, title: 'Konu ' + i, excerpt: 'Kayıtlı açıklama' })) }));
    const graph = await synthesize(documents, async prompt => {
        const input = JSON.parse(prompt.split('\n').at(-1));
        if (Array.isArray(input)) return JSON.stringify({
            groups: [{ title: 'Küme', books: ['B0', 'B1'] }], editionPairs: [['B0', 'B1']]
        });
        assert.equal(input.right.length, 20);
        return JSON.stringify({ sameWork: false });
    });
    assert.equal(graph.links.length, 0);
    assert.equal(graph.editionPairs[0].sameWork, false);
});

test('a second map pass only adds new evidence-backed pairs across topic groups', async () => {
    const docs = ['Bir', 'İki', 'Üç'].map(title => ({ title, notes: [{ title, quote: 'Metin var' }] }));
    const link = (from, to) => ({ from: 'B' + from + 'N0', to: 'B' + to + 'N0', why: 'İlişki' });
    const result = await synthesize(docs, async prompt => {
        const data = JSON.parse(prompt.split('\n').at(-1));
        if (Array.isArray(data)) return JSON.stringify({
            groups: [{ title: 'Sistem', books: ['B0', 'B1'] }, { title: 'Ağ', books: ['B2'] }], links: [link(1, 2)]
        });
        assert.deepEqual(data.existing, [['B1', 'B2']]);
        return JSON.stringify({ links: [link(0, 1), link(2, 1), link(0, 2), link(0, 9)] });
    });
    assert.deepEqual(result.links.map(l => [l.from.book, l.to.book]), [[1, 2], [0, 2]]);
});

test('a library job requests missing OCR, verifies model-directed reads, deduplicates content and resumes by account and model', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-map-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const add = (id, userId, text, extra) => {
        const book = { id, title: id, userId, fileName: id + '.pdf', bookUrl: '/uploads/' + id + '.pdf', pageIndex: 1, ...extra };
        books.add(book);
        fs.writeFileSync(path.join(dir, book.fileName), text);
        return book;
    };
    const a = add('book_a', 'u', 'identical');
    add('book_copy', 'u', 'identical');
    add('book_b', 'u', 'different');
    add('other', 'someone', 'foreign');
    const requests = [], reads = [];
    const edition = { id: 'layer', fileName: 'layer.pdf', editionKind: 'text-layer', editionOf: a.id, userId: 'u',
        textLayer: { pages: 1, pageQuality: [{ page: 2, unverifiedWords: 3 }, { page: 3, unverifiedWords: 9 }] } };
    const services = {
        db, books, pdfPathFor: b => path.join(dir, b.fileName),
        textLayers: {
            editionOf: b => requests.length && b.id === a.id ? edition : null,
            async request(b, opts) {
                requests.push([b.id, opts.pages]);
                return { job: { id: 'j' } };
            }
        },
        textLayerJobs: { status: () => [{ id: 'j', status: 'completed' }] },
        pdfText: { async describePdf() { return { textLayer: 'native' }; }, async eachPageText({ bookId, onPage }) {
            for (let n = 1; n <= 2; n++) await onPage(n, 2, async () => {
                reads.push([bookId, n]);
                return [{ str: n === 1 ? 'Ödül örneği ilk sayfa.' : bookId === a.id ? '' : 'İkinci kaynak kanıtı.' }];
            });
        } }
    };
    const full = ['book_a', 'book_copy'];
    assert.throws(() => plan(books, 'u', ['other']), { statusCode: 400 });
    let calls = 0;
    const told = [];
    const run = async prompt => {
        calls++;
        told.push(lib.status('u').state.timeLeft);
        const data = JSON.parse(prompt.split('\n').at(-1));
        if (Array.isArray(data)) {
            assert.equal(data.length, 3);
            return JSON.stringify({ groups: [{ title: 'Dersler', books: data.map(d => d.id) }], links: [],
                paths: [{ title: 'Yol', steps: [{ ref: 'B0N0', task: 'Düşün.' }] }] });
        }
        if (!data.concepts && data.title === 'book_a') assert.equal(data.evidence.length, 2);
        if (!data.concepts && data.title === 'book_b') assert.equal(data.evidence.length, 2);
        if (data.concepts) assert.equal(data.evidence[0].id, 'P1');
        return JSON.stringify({ notes: [{ title: 'Ödül', text: 'Kısa bir not.', source: 'P1', quote: 'Ödül örneği' }],
            requests: [{ read: 'P1' }, { read: 'P900' }] });
    };
    const start = (lib, model = 'gemini-4-neon-low') => lib.start('u', { controller: new AbortController(), model, full, run });
    const lib = createLibraryWiki(services);
    const job = start(lib);
    assert.throws(() => start(lib), { statusCode: 409 });
    await job.task;
    const { graph, state } = lib.status('u');
    assert.equal(state.status, 'ready', state.message);
    assert.equal(graph.provider, 'gemini');
    assert.deepEqual(lib.status('someone'), { state: null, graph: null });
    assert.equal(graph.documents[1].duplicateOf, a.id);
    assert.equal(graph.links.length, 1);
    assert.equal(graph.paths, undefined, 'legacy full[] input never produces study paths');
    assert.ok(!graph.documents[0].notes.some(n => n.exercise), 'no revisit/exercise questions emitted');
    assert.deepEqual(graph.documents[0].uncertain, [{ page: 2, words: 3 }]);
    assert.deepEqual(requests, [['book_a', [2]]]);
    assert.ok(reads.some(([id, n]) => id === 'book_b' && n === 2));
    assert.equal(calls, 3);
    assert.deepEqual([told[0], typeof told[1].ms, told[2]], [{ ms: null, ocr: false }, 'number', null], 'the time left is told while books are read');
    assert.equal('timeLeft' in state, false);
    const restarted = createLibraryWiki(services);
    assert.deepEqual(restarted.status('u').graph, graph);
    await start(restarted).task;
    // Nothing changed: the incremental update reuses every book and makes no model call.
    assert.equal(calls, 3);
    assert.equal(restarted.status('u').graph.updateStats.mode, 'noop');
    assert.equal(restarted.status('u').graph.updateStats.reusedBooks, 3);
    // A forced rebuild re-synthesizes; per-chunk reviews still come from library_notes.
    await restarted.start('u', { controller: new AbortController(), model: 'gemini-4-neon-low', full, run, fullRebuild: true }).task;
    assert.equal(calls, 4);
    assert.equal(restarted.status('u').graph.updateStats.mode, 'full');
    // Switching models/providers preserves completed books and cached chunks instead of redoing them;
    // fullRebuild re-synthesizes with the new model while still reusing cached per-chunk notes.
    await start(restarted, 'gemini-4-hydrogen-medium').task;
    assert.equal(calls, 4);
    assert.equal(restarted.status('u').graph.model, 'gemini-4-hydrogen-medium');
    assert.equal(restarted.status('u').graph.updateStats.mode, 'noop');
    const paused = start(restarted);
    restarted.cancel('u');
    await paused.task;
    assert.equal(restarted.status('u').state.status, 'paused');
    assert.equal(restarted.status('u').graph.model, 'gemini-4-hydrogen-medium');
    for (const provider of ['claude', 'grok']) {
        const before = calls;
        await restarted.start('u', { provider, engine: 'pi', model: null, controller: new AbortController(), full, run, fullRebuild: true }).task;
        assert.equal(restarted.status('u').graph.provider, provider);
        assert.equal(restarted.status('u').state.provider, provider);
        assert.equal(calls - before, 1, 'cross-model fullRebuild reuses cached per-chunk notes and only re-synthesizes');
    }
    books.remove(a);
    assert.equal(restarted.status('u').graph, null);
    restarted.forget('u');
    assert.equal(restarted.status('u').state, null);
    assert.equal(db.prepare('select count(*) n from library_notes').get().n, 0);
});

test('a scan with selectable annotations gets OCR across the entire book', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-scanned-map-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const book = { id: 'book_scan', userId: 'u', title: 'Ders', fileName: 'scan.pdf', bookUrl: '/uploads/scan.pdf', pageIndex: 2 };
    const file = path.join(dir, book.fileName);
    books.add(book);
    fs.writeFileSync(file, 'scan with annotations');
    const reads = [];
    let pages;
    const library = createLibraryWiki({
        db, books, pdfPathFor: () => file,
        pdfText: {
            async describePdf() { return { textLayer: 'scanned' }; },
            async eachPageText({ onPage }) {
                for (let n = 1; n <= 3; n++) await onPage(n, 3, () => {
                    reads.push(n);
                    return [{ str: n === 1 ? 'Annotation' : '' }];
                });
            }
        },
        textLayers: {
            editionOf: () => null,
            async request(book, options) {
                pages = options.pages;
                throw Object.assign(new Error('Test OCR error'), { statusCode: 503 });
            }
        },
        textLayerJobs: { status: () => [] }
    });
    await library.start('u', { controller: new AbortController(), model: 'gemini-4-neon-low', full: [],
        run: () => assert.fail('must not submit a failed OCR result') }).task;
    assert.deepEqual(pages, [1, 2, 3]);
    assert.deepEqual(reads, [1, 2, 3]);
    assert.equal(library.status('u').state.status, 'failed');
    assert.equal(library.status('u').state.calls, 0);
});

test('library map includes spoiler-filtered wiki entries and lets the model link and classify them via relation', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-map-wikis-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    db.exec('CREATE TABLE IF NOT EXISTS reader_wikis (uid TEXT NOT NULL, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, scope TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (uid,book_id,scope))');

    books.add({ id: 'sim', userId: 'u', title: 'Simülakrlar ve Simülasyon', fileName: 'sim.epub', bookUrl: '/uploads/sim.epub', pageIndex: 10 });
    books.add({ id: 'sap', userId: 'u', title: 'Sapiens', fileName: 'sap.epub', bookUrl: '/uploads/sap.epub', pageIndex: 20 });
    books.add({ id: 'nov', userId: 'u', title: 'Roman', fileName: 'nov.pdf', bookUrl: '/uploads/nov.pdf', pageIndex: 100 });

    const insertWiki = db.prepare('INSERT INTO reader_wikis(uid, book_id, scope, data) VALUES(?,?,?,?)');
    insertWiki.run('u', 'sim', 'w_sim', JSON.stringify({
        modular: true, kind: 'nonfiction', books: [{ bookId: 'sim', title: 'Simülakrlar ve Simülasyon', volume: null, pdf: false, totalPages: 200 }],
        groups: [{ title: 'Kavramlar', articles: [{ title: 'Hipergerçeklik', firstPos: { bookId: 'sim', page: 180, ratio: 0.9, totalPages: 200 }, paragraphs: [{ text: 'Gerçeğin yerini alan simülasyon.', quote: 'Hipergerçeklik modeli', source: 'B0_C9', pos: { bookId: 'sim', page: 180, ratio: 0.9, totalPages: 200 } }] }] }]
    }));
    insertWiki.run('u', 'sap', 'w_sap', JSON.stringify({
        modular: true, kind: 'nonfiction', books: [{ bookId: 'sap', title: 'Sapiens', volume: null, pdf: false, totalPages: 400 }],
        groups: [{ title: 'Kavramlar', articles: [{ title: 'Hayali Düzen', firstPos: { bookId: 'sap', page: 120, ratio: 0.3, totalPages: 400 }, paragraphs: [{ text: 'İnsanların kolektif kurguları.', quote: 'Hayali düzen inancı', source: 'B0_C3', pos: { bookId: 'sap', page: 120, ratio: 0.3, totalPages: 400 } }] }] }]
    }));
    insertWiki.run('u', 'nov', 'w_nov', JSON.stringify({
        modular: true, kind: 'fiction', books: [{ bookId: 'nov', title: 'Roman', volume: null, pdf: true, totalPages: 300 }],
        groups: [{ title: 'Kişiler', articles: [
            { title: 'Erken', firstPos: { bookId: 'nov', pdf: true, page: 40 }, paragraphs: [{ text: 'Başta gelir.', quote: 'Erken sahne', source: 'B0_P40', pos: { bookId: 'nov', pdf: true, page: 40 } }] },
            { title: 'GizliSon', firstPos: { bookId: 'nov', pdf: true, page: 220 }, paragraphs: [{ text: 'Sonda çıkar.', quote: 'GizliSon ortaya çıkar', source: 'B0_P220', pos: { bookId: 'nov', pdf: true, page: 220 } }] }
        ] }]
    }));

    const entries = loadVisibleWikiEntries({ db, books, uid: 'u' });
    assert.deepEqual(entries.map(e => e.title).sort(), ['Erken', 'Hayali Düzen', 'Hipergerçeklik']);

    const docs = [
        { id: 'sim', title: 'Simülakrlar ve Simülasyon', notes: [], wikiEntries: entries.filter(e => e.bookId === 'sim') },
        { id: 'sap', title: 'Sapiens', notes: [], wikiEntries: entries.filter(e => e.bookId === 'sap') }
    ];
    const graph = await synthesize(docs, async prompt => {
        const data = JSON.parse(prompt.split('\n').at(-1));
        assert.equal(data[0].concepts[0].id, 'B0W0');
        assert.equal(data[1].concepts[0].id, 'B1W0');
        return JSON.stringify({
            groups: [{ title: 'Düşünce Tarihi', books: ['B0', 'B1'] }],
            links: [{ from: 'B0W0', to: 'B1W0', relation: 'Felsefi paralellik', why: 'İkisi de kolektif gerçeklik inşasını inceler.' }],
            paths: []
        });
    });

    assert.equal(graph.links.length, 1);
    assert.equal(graph.links[0].relation, 'Felsefi paralellik');
    assert.equal(graph.links[0].from.wikiTitle, 'Hipergerçeklik');
    assert.equal(graph.links[0].to.wikiTitle, 'Hayali Düzen');
    assert.equal(graph.links[0].from.wikiId, 'w_sim');
    assert.equal(graph.links[0].to.wikiId, 'w_sap');
});

test('vault materializes an existing graph, keeps search and export current, and isolates accounts', async t => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-vault-'));
    const { db, books } = openLibraryStore(dataDir);
    const vaultSearch = createVaultSearch();
    t.after(async () => {
        await vaultSearch.closeAll();
        db.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    createWiki({ db, books });
    const library = createLibraryWiki({ db, books, dataDir, vaultSearch });
    for (const [id, userId] of [['roman', 'a'], ['diger', 'b']]) {
        books.add({ id, userId, title: id, fileName: id + '.pdf', pageIndex: 3 });
    }
    const wiki = db.prepare('INSERT INTO reader_wikis(uid, book_id, scope, data) VALUES(?,?,?,?)');
    const article = (title, page) => {
        const pos = { bookId: 'roman', pdf: true, page };
        return { title, firstPos: pos, paragraphs: [{ text: title, quote: title, pos }] };
    };
    wiki.run('a', 'roman', 'roman-wiki', JSON.stringify({ modular: true, kind: 'fiction',
        books: [{ bookId: 'roman', pdf: true, totalPages: 10 }],
        groups: [{ title: 'Sahneler', articles: [article('Çözümleme', 2), article('GizliZeplin', 8)] }] }));
    wiki.run('b', 'diger', 'diger-wiki', JSON.stringify({ groups: [{ title: 'Kavramlar', articles: [article('SadeceDiğerHesap', 1)] }] }));
    const staleEntry = { id: 'roman-wiki:1', wikiId: 'roman-wiki', articleIndex: 1,
        title: 'GizliZeplin', excerpt: 'GizliZeplin', bookId: 'roman', bookIds: ['roman'] };
    db.prepare('INSERT INTO library_maps VALUES(?,?,?)').run('a', JSON.stringify({ status: 'ready' }), JSON.stringify({
        created: 1, documents: [{ id: 'roman', title: 'Roman', wikiEntries: [staleEntry] }],
        groups: [{ title: 'Kurgu', books: [0] }],
        links: [{ from: { book: 0 }, to: { book: 0, wikiEntryId: staleEntry.id, wikiTitle: staleEntry.title }, why: 'GizliZeplin' }],
        paths: [{ title: 'GizliZeplin görevi', steps: [{ book: 0, wikiEntryId: staleEntry.id, task: 'GizliZeplin' }] }]
    }));

    const [info, exported] = await Promise.all([library.vaultInfo('a'), library.exportVaultZip('a')]);
    assert.equal(info.engine, 'fts5');
    assert.equal(info.wikiFiles, 2);
    assert.equal(info.pathFiles, 0);
    const zip = await JSZip.loadAsync(exported);
    assert.ok(zip.file('.obsidian/graph.json'));
    assert.match(await zip.file('_index.md').async('string'), /GizliZeplin/);
    assert.doesNotMatch(await zip.file('_index.md').async('string'), /Çalışma Yolları|study_paths/);
    assert.equal(zip.file(/^paths\//).length, 0);
    assert.doesNotMatch(await zip.file('_index.md').async('string'), /SadeceDiğerHesap/);
    assert.equal(zip.file(/\.sqlite/).length, 0);
    const dir = await library.syncUserVault('a');
    const search = query => vaultSearch.searchVault(dir, query).then(result => result.results);
    assert.ok((await search('cozumleme')).some(hit => hit.wikiId === 'roman-wiki'));
    assert.ok((await search('GizliZeplin')).some(hit => hit.wikiId === 'roman-wiki'));
    assert.deepEqual(await search('SadeceDiğerHesap'), []);

    books.get('roman').pageIndex = 8;
    assert.equal((await library.vaultInfo('a')).wikiFiles, 2);
    assert.ok((await search('GizliZeplin')).some(hit => hit.wikiId === 'roman-wiki'));
    db.prepare('DELETE FROM reader_wikis WHERE uid=?').run('a');
    assert.equal((await library.vaultInfo('a')).wikiFiles, 0);
    assert.deepEqual(await search('GizliZeplin'), []);
    assert.equal((await library.vaultInfo('b')).wikiFiles, 1);
});

test('scope classification reuses modular wiki kinds, validates owners and keeps reading progress independent', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-kinds-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    for (const [id, userId, file] of [['course', 'u', 'pdf'], ['story', 'u', 'pdf'], ['novel', 'u', 'epub'], ['secret', 'other', 'pdf']]) {
        books.add({ id, title: id, userId, fileName: id + '.' + file, pageIndex: 4 });
    }
    const lib = createLibraryWiki({ db, books });
    const saved = [{ bookId: 'novel', modular: true, kind: 'fiction' }];
    const run = async prompt => {
        const { titles } = JSON.parse(prompt.split('\n').at(-1));
        assert.deepEqual(titles.map(t => t.title).sort(), ['course', 'story']);
        return JSON.stringify({ kinds: Object.fromEntries(titles.map(b => [b.id, b.title === 'course' ? 'nonfiction' : 'fiction'])) });
    };
    const signal = new AbortController().signal;
    const kinds = await lib.classify('u', saved, run, signal);
    assert.equal(kinds.length, 3);
    assert.equal((await lib.classify('u', saved, assert.fail, signal)).length, 3);
    assert.deepEqual(lib.bookKinds('other'), []);
    const scopes = kinds.map(k => k.id === 'novel' ? { ...k, page: 20, sections: 3 } : k.id === 'story' ? { ...k, page: 2 } : k);
    const targets = plan(books, 'u', [], scopes);
    assert.deepEqual(Object.fromEntries(targets.map(t => [t.id, t.boundary])), { course: null, story: null, novel: null });
    assert.equal(books.get('story').pageIndex, 4);
    // Legacy `full: ['story']` is ignored for fiction/nonfiction rules (no longer forces study/nonfiction).
    assert.equal(plan(books, 'u', ['story'], scopes).find(t => t.id === 'story').study, false);
    for (const bad of [{ id: 'secret' }, { kind: 'other' }, { page: 0 }, { page: 1.5 }]) {
        assert.throws(() => plan(books, 'u', [], scopes.map(s => s.id === 'story' ? { ...s, ...bad } : s)), { statusCode: 400 });
    }
});

test('classification sends only ambiguous titles to web search and keeps evidence, owners and cached kinds separate', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-genre-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    for (const [id, title] of Object.entries({
        novel: 'A novel', known: 'Already classified', a: 'Yol', b: 'Yol', c: 'Ada', d: 'Sis',
        private: 'Notes for me@example.org', foreign: 'Other user'
    })) {
        books.add({ id, title, userId: id === 'foreign' ? 'other' : 'u', fileName: id + '.pdf', progress: 71 });
    }
    const searches = [], calls = [];
    const lib = createLibraryWiki({ db, books, searchWeb: async (query, { limit, signal }) => {
        searches.push({ query, limit, signal });
        if (query === 'Sis') throw new Error('offline');
        if (query === 'Ada') return { results: [] };
        return { results: [{ title: 'Yol', snippet: 'A history textbook. ' + 'x'.repeat(2000), url: 'https://example.org/internal' }] };
    } });
    const run = async prompt => {
        const { titles } = JSON.parse(prompt.split('\n').at(-1));
        calls.push(titles);
        return JSON.stringify({ kinds: Object.fromEntries(titles.map(b =>
            [b.id, b.title === 'A novel' ? 'fiction' : b.results?.length ? 'nonfiction' : 'unknown'])) });
    };
    const saved = [{ bookId: 'known', modular: true, kind: 'nonfiction' }];
    const signal = new AbortController().signal;
    const kinds = await lib.classify('u', saved, run, signal);
    assert.deepEqual(searches.map(s => s.query).sort(), ['Ada', 'Sis', 'Yol']);
    assert.ok(searches.every(s => s.limit <= 3 && s.signal instanceof AbortSignal));
    assert.equal(calls.length, 2);
    assert.ok(calls[0].every(b => Object.keys(b).sort().join() === 'id,title'));
    assert.deepEqual(calls[1].map(t => t.title), ['Yol', 'Yol'], 'same-title books share one search but keep their own catalog identity');
    assert.match(JSON.stringify(calls[1]), /history textbook/);
    assert.doesNotMatch(JSON.stringify(calls[1]), /https:|x{500}/);
    assert.deepEqual(Object.fromEntries(kinds.map(k => [k.id, k.kind])), {
        known: 'nonfiction', novel: 'fiction', a: 'nonfiction', b: 'nonfiction', c: 'unknown', d: 'unknown', private: 'unknown'
    });
    await lib.classify('u', saved, assert.fail, signal);
    assert.equal(searches.length, 3);
    await lib.classify('other', [], run, signal, { web: false });
    assert.equal(searches.length, 3);
    books.add({ id: 'shared', title: 'Unassigned', fileName: 'old.pdf' });
    const retried = await lib.classify('u', saved, run, signal, { retry: ['shared', 'd', 'novel', 'foreign'] });
    assert.deepEqual(calls.at(-1), [{ id: 'B0', title: 'Sis' }]);
    assert.deepEqual(searches.slice(3).map(s => s.query), ['Sis']);
    assert.deepEqual(retried.find(b => b.id === 'shared'), { id: 'shared', kind: 'unknown', manualOnly: true });
    assert.equal(retried.find(b => b.id === 'novel').kind, 'fiction');
    const updated = await lib.classify('u', saved, async () => '{"kinds":{"B0":"fiction"}}', signal, { retry: ['d'], web: false });
    assert.equal(updated.find(b => b.id === 'd').kind, 'fiction');
    assert.equal(lib.bookKinds('u').find(b => b.id === 'd').kind, 'fiction');
    assert.equal(searches.length, 4);
});

test('classification refreshes changed text layers, ignores other owners and gives an existing wiki priority over an unknown target', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-kinds-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    books.add({ id: 'source', title: 'Ada', userId: 'u', fileName: 'source.pdf' });
    const layer = { editionOf: 'source', id: 'text', userId: 'other', fileName: 'text.pdf', textLayer: { updatedAt: 1 } };
    const opened = [];
    const lib = createLibraryWiki({
        db, books, textLayers: { editionOf: () => layer }, pdfPathFor: book => book.fileName,
        pdfText: { pageTextItems: async ({ page, bookId }) => {
            if (page) opened.push(bookId);
            return { pages: 1, items: [] };
        } }
    });
    const classify = () => lib.classify('u', [], async () => '{"kinds":{"B0":"unknown"}}', new AbortController().signal, { web: false });
    await classify();
    await classify();
    assert.deepEqual(opened, ['source']);
    layer.userId = 'u';
    await classify();
    assert.deepEqual(opened, ['source', 'text']);
    layer.textLayer.updatedAt++;
    assert.deepEqual(lib.bookKinds('u'), []);
    db.prepare('INSERT INTO library_maps(uid, state) VALUES(?, ?)').run('u', JSON.stringify({
        targets: [{ id: 'source', title: 'Ada', kind: 'unknown' }]
    }));
    const wiki = [{ bookId: 'source', modular: true, kind: 'fiction' }];
    assert.deepEqual(lib.bookKinds('u', wiki), [{ id: 'source', kind: 'fiction' }]);
});

test('classification protects private or truncated titles and keeps earlier decisions on malformed refinement', async () => {
    const { classifyBooks } = require('./src/services/ai/wiki/library-agent.service');
    const books = ['Novel', 'Yol', 'book.pdf', '555 123 45 67', 'x'.repeat(351), 'token=secret'].map(title => ({ title }));
    const searched = [];
    let calls = 0;
    const result = await classifyBooks(books, async () => {
        calls++;
        return calls === 1 ? '{"kinds":{"B0":"fiction","B1":"unknown","B2":"unknown","B3":"unknown","B4":"unknown","B5":"unknown"}}' : '{"kinds":{}}';
    }, { searchWeb: async query => {
        searched.push(query);
        return { results: [{ title: 'Yol' }] };
    } });
    assert.equal(calls, 3);
    assert.deepEqual(searched, ['Yol']);
    assert.deepEqual(result, ['fiction', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
    await assert.rejects(classifyBooks(books, async () => '{}'), { statusCode: 422 });
    const abort = new AbortController();
    let attempts = 0;
    await assert.rejects(classifyBooks(books, async () => {
        attempts++;
        abort.abort();
        return '{}';
    }, { signal: abort.signal }), { name: 'AbortError' });
    assert.equal(attempts, 1);
});

test('genre classification reads PDF and EPUB catalog data before limited samples, then searches the unresolved title only', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-genre-files-'));
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads);
    const { db, books } = openLibraryStore(dir);
    const pool = require('./pdf-pool')(uploads, { size: 1 });
    t.after(async () => {
        await pool.shutdown();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const filePath = b => path.join(uploads, b.fileName);
    const { PDFDocument } = require('pdf-lib');
    const pdf = await PDFDocument.create();
    pdf.setTitle('Tides');
    pdf.setAuthor('J. Coast');
    for (let i = 1; i <= 10; i++) {
        const page = pdf.addPage();
        if (i > 1) page.drawText(i === 2 ? 'The estuary carries fine silt.' : 'Page ' + i);
    }
    fs.writeFileSync(path.join(uploads, 'tides.pdf'), await pdf.save());
    books.add({ id: 'pdf', userId: 'u', title: 'Tides', fileName: 'tides.pdf', toc: [{ title: 'Water', link: 'private-link' }] });
    for (const title of ['Amber', 'Silver']) {
        const zip = new JSZip();
        zip.file('META-INF/container.xml', '<rootfile full-path="book.opf"/>');
        zip.file('book.opf', '<package><metadata><dc:creator>A. B.</dc:creator><dc:subject>' +
            (title === 'Amber' ? 'Historical fiction' : 'Art') + '</dc:subject></metadata>' +
            '<manifest><item id="a" href="a.html"/><item id="toc" properties="nav" href="nav.xhtml"/></manifest>' +
            '<spine><itemref idref="a"/></spine></package>');
        zip.file('nav.xhtml', '<nav epub:type="toc"><ol><li><a href="a.html">First <em>crossing</em></a></li></ol></nav>');
        zip.file('a.html', '<p>' + (title === 'Amber' ? 'Never read this passage' : 'A private sample. '.repeat(100)) + '</p>');
        fs.writeFileSync(path.join(uploads, title + '.epub'), await zip.generateAsync({ type: 'nodebuffer' }));
        books.add({ id: title, userId: 'u', title, fileName: title + '.epub' });
    }
    const searches = [], stages = [], pages = [];
    const lib = createLibraryWiki({
        db, books, pdfPathFor: filePath, archivePathFor: filePath,
        pdfText: { pageTextItems(args) { pages.push(args.page); return pool.pageTextItems(args); } },
        searchWeb: async title => {
            searches.push(title);
            return { results: [{ title: 'Silver', snippet: 'Conflicting titles' }] };
        }
    });
    const kinds = await lib.classify('u', [], async prompt => {
        const { titles } = JSON.parse(prompt.split('\n').at(-1));
        stages.push(Object.fromEntries(titles.map(b => [b.title, b])));
        return JSON.stringify({ kinds: Object.fromEntries(titles.map(b => [
            b.id, b.metadata?.subject === 'Historical fiction' ? 'fiction' :
                b.sample?.includes('estuary') ? 'nonfiction' : 'unknown'
        ])) });
    }, new AbortController().signal);
    assert.equal(stages.length, 3);
    assert.equal(stages[0].Tides.metadata.author, 'J. Coast');
    assert.deepEqual(stages[0].Tides.headings, ['Water']);
    assert.equal(stages[0].Amber.metadata.author, 'A. B.');
    assert.deepEqual(stages[0].Amber.headings, ['First crossing']);
    assert.doesNotMatch(JSON.stringify(stages[0]), /sample|private-link|estuary/);
    assert.deepEqual(pages, [0, 1, 2, 3, 4]);
    assert.deepEqual(Object.keys(stages[1]).sort(), ['Silver', 'Tides']);
    assert.match(stages[1].Silver.sample, /private sample/);
    assert.ok(stages[1].Silver.sample.length <= 800);
    assert.deepEqual(searches, ['Silver']);
    assert.deepEqual(Object.keys(stages[2]), ['Silver']);
    assert.equal(stages[2].Silver.sample, undefined);
    assert.deepEqual(Object.fromEntries(kinds.map(k => [k.id, k.kind])), { Amber: 'fiction', Silver: 'unknown', pdf: 'nonfiction' });
});

test('classification abort during a title search is not treated as an unknown genre', async () => {
    const { classifyBooks } = require('./src/services/ai/wiki/library-agent.service');
    const controller = new AbortController();
    const run = async () => '{"kinds":{"B0":"unknown"}}';
    await assert.rejects(classifyBooks([{ title: 'Yol' }], run, {
        signal: controller.signal, searchWeb: async () => { controller.abort(); throw new Error('cancel'); }
    }), { name: 'AbortError' });
});

test('unread fiction and nonfiction EPUBs are reviewed through their last chapter', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-epub-scope-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const zip = new JSZip();
    zip.file('META-INF/container.xml', '<rootfile full-path="book.opf"/>');
    zip.file('book.opf', '<item id="a" href="a.html"/><item id="b" href="b.html"/><item id="c" href="c.html"/>' +
        '<spine><itemref idref="a"/><itemref idref="b"/><itemref idref="c"/></spine>');
    zip.file('a.html', '<img src="cover.jpg">');
    zip.file('b.html', '<p>Birinci okunabilir metin</p>');
    zip.file('c.html', '<p>Son bölümün metni</p>');
    const epub = await zip.generateAsync({ type: 'nodebuffer' });
    for (const id of ['course', 'story']) {
        books.add({ id, title: id, userId: 'u', fileName: id + '.epub', pageIndex: 1, chapterIndex: 0 });
        fs.writeFileSync(path.join(dir, id + '.epub'), epub);
    }
    const lib = createLibraryWiki({ db, books, archivePathFor: b => path.join(dir, b.fileName) });
    const job = lib.start('u', {
        provider: 'gpt', model: 'gpt-6-luna', controller: new AbortController(), full: [],
        scopes: [{ id: 'course', kind: 'nonfiction' }, { id: 'story', kind: 'fiction' }],
        async run(prompt) {
            const input = JSON.parse(prompt.split('\n').at(-1));
            if (Array.isArray(input)) return JSON.stringify({ groups: [{ title: 'Kitaplar', books: ['B0', 'B1'] }], links: [] });
            assert.ok(['course', 'story'].includes(input.title));
            assert.deepEqual(input.evidence.map(e => e.id), ['C2', 'C3']);
            return JSON.stringify({ notes: [{ title: 'Not', text: 'Son bölüm okunabildi.', source: 'C3', quote: 'Son bölümün metni' }] });
        }
    });
    await job.task;
    const { graph, state } = lib.status('u');
    assert.equal(state.status, 'ready', state.message);
    assert.deepEqual(graph.documents.map(d => [d.id, d.boundary, d.read]), [['course', null, 2], ['story', null, 2]]);
    assert.equal(books.get('course').pageIndex, 1);
});

test('independent books are reviewed side by side within the limit, keep their order, and a failure keeps finished work', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-parallel-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const ids = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];
    const services = {
        db, books, pdfPathFor: b => path.join(dir, b.fileName),
        textLayers: { editionOf: () => null }, textLayerJobs: { status: () => [] },
        pdfText: { async describePdf() { return { textLayer: 'native' }; }, async eachPageText({ bookId, onPage }) {
            await onPage(1, 1, async () => [{ str: bookId + ' kitabının okunabilir kanıtı ' + 'uzun '.repeat(bookId === 'b6' ? 400 : 10) }]);
        } }
    };
    for (const id of ids) {
        books.add({ id, title: id, userId: 'u', fileName: id + '.pdf', pageIndex: 1 });
        // b3 is a byte-for-byte copy of b2.
        fs.writeFileSync(path.join(dir, id + '.pdf'), id === 'b3' ? 'b2' : id);
    }
    const lib = createLibraryWiki(services);
    let open = 0, peak = 0, failing = true;
    const reviewed = [], active = [];
    const start = () => lib.start('u', {
        provider: 'gpt', model: 'gpt-6-luna', controller: new AbortController(), full: [], concurrency: 3,
        scopes: ids.map(id => ({ id, kind: 'fiction' })),
        async run(prompt) {
            const input = JSON.parse(prompt.split('\n').at(-1));
            if (Array.isArray(input) || !input.evidence) return JSON.stringify({ groups: [{ title: 'Kitaplar', books: ids.map((_, i) => 'B' + i) }], links: [] });
            peak = Math.max(peak, ++open);
            active.push(lib.status('u').state.progress.active?.length || 1);
            await new Promise(resolve => setTimeout(resolve, 20));
            open--;
            if (failing && input.title === 'b4') throw Object.assign(new Error('Kota doldu.'), { statusCode: 429 });
            reviewed.push(input.title);
            return JSON.stringify({ notes: [{ title: input.title + ' notu', text: 'Özet.', source: 'P1#1' }] });
        }
    });
    await start().task;
    assert.equal(lib.status('u').state.status, 'failed');
    assert.equal(lib.status('u').state.message, 'Kota doldu.');
    assert.equal(peak, 3);
    assert.ok(active.includes(3), 'progress names the books being read at the same time');
    assert.equal(open, 0, 'open calls settle before the job ends');
    const saved = [...reviewed];
    assert.ok(saved.length >= 1);

    failing = false;
    reviewed.length = 0;
    await start().task;
    const { state, graph } = lib.status('u');
    assert.equal(state.status, 'ready', state.message);
    assert.deepEqual(graph.documents.map(d => d.id), ids);
    assert.equal(graph.documents[2].duplicateOf, 'b2');
    assert.ok(!reviewed.some(id => saved.includes(id)), 'calls that finished before the failure are not repeated');
    assert.ok(!reviewed.includes('b3'));
});

test('volumes of a series are read one by one in order with the earlier notes at hand, other books run beside them', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-series-order-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const titles = { c: 'Kayıp Ada 3 - Dönüş', a: 'Kayıp Ada 1 - Harita', x: 'Tek Kitap', b: 'Kayıp Ada 2 - Fener', y: 'Başka Kitap', a2: 'Kayıp Ada 1 kopya' };
    const lib = createLibraryWiki({
        db, books, pdfPathFor: b => path.join(dir, b.fileName),
        textLayers: { editionOf: () => null }, textLayerJobs: { status: () => [] },
        pdfText: { async describePdf() { return { textLayer: 'native' }; }, async eachPageText({ bookId, onPage }) {
            await onPage(1, 1, async () => [{ str: titles[bookId] + ' kitabının okunabilir kanıtı' }]);
        } }
    });
    for (const [id, title] of Object.entries(titles)) {
        books.add({ id, title, userId: 'u', fileName: id + '.pdf', pageIndex: 1 });
        fs.writeFileSync(path.join(dir, id + '.pdf'), id === 'a2' ? 'a' : id);
    }
    const started = [], open = new Set(), together = [], inputs = {};
    await lib.start('u', {
        provider: 'gpt', model: 'gpt-6-luna', controller: new AbortController(), full: [], concurrency: 3,
        scopes: Object.keys(titles).map(id => ({ id, kind: 'fiction' })),
        async run(prompt) {
            const input = JSON.parse(prompt.split('\n').at(-1));
            if (Array.isArray(input) || !input.evidence) return JSON.stringify({ groups: [{ title: 'Kitaplar', books: Object.keys(titles).map((_, i) => 'B' + i) }], links: [] });
            inputs[input.title] = input;
            started.push(input.title);
            open.add(input.title);
            together.push([...open]);
            await new Promise(resolve => setTimeout(resolve, 20));
            open.delete(input.title);
            return JSON.stringify({
                map: { concepts: [{ title: input.title + ' sırrı', kind: 'sır', summary: 'Bekçi anahtarı saklar.', source: 'P1#1' }] }
            });
        }
    }).task;
    const { state, graph } = lib.status('u');
    assert.equal(state.status, 'ready', state.message);
    assert.deepEqual(started.filter(title => title.startsWith('Kayıp')), [titles.a, titles.b, titles.c]);
    assert.ok(together.every(set => set.filter(title => title.startsWith('Kayıp')).length <= 1), 'never two volumes at once');
    assert.ok(together.some(set => set.length === 3), 'single books are read beside the series');
    assert.equal(inputs[titles.a].earlierVolumes, undefined);
    assert.equal(inputs[titles.x].earlierVolumes, undefined);
    assert.deepEqual(inputs[titles.c].earlierVolumes, [titles.a, titles.b].map(title => ({
        title, concepts: [{ title: title + ' sırrı', summary: 'Bekçi anahtarı saklar.' }]
    })));
    assert.deepEqual(graph.documents.map(d => d.id), Object.keys(titles), 'the map keeps the library order');
    assert.equal(graph.documents.at(-1).duplicateOf, 'a');
});

test('a long series keeps every earlier title and gives up the oldest summaries first', () => {
    const volume = n => ({ title: 'Cilt ' + n, notes: Array.from({ length: 20 }, (_, i) => ({ title: `Not ${n}.${i}`, text: 'İlk cümle. ' + 'Ayrıntı '.repeat(12) + '.' })) });
    const shown = earlierVolumes([volume(1), volume(2), volume(3)], 5000);
    assert.ok(JSON.stringify(shown).length <= 5000);
    assert.deepEqual(shown.map(v => v.concepts.length), [20, 20, 20]);
    assert.ok(!shown[0].concepts[0].summary || shown[0].concepts[0].summary === 'İlk cümle.');
    assert.match(shown[2].concepts[0].summary, /Ayrıntı/u);
    const units = readingUnits([{ id: 'p', title: 'Kum' }, { id: 'q', title: 'Tek' }, { id: 'r', title: 'Kumun Mesihi' }],
        [{ name: 'Kum', books: [{ bookId: 'r', order: 2 }, { bookId: 'p', order: 1 }] }]);
    assert.deepEqual(units.map(unit => unit.map(({ target }) => target.id)), [['p', 'r'], ['q']]);
});

test('stretches read side by side are tied together afterwards, and repeated cards are folded into the first', async () => {
    const note = (title, text = title) => ({ title, text, source: 'P1' });
    const book = { title: 'Ada', parts: 2, notes: [note('Fener'), note('Bekçi'), note('Fener yine'), note('Yangın')], links: [{ from: 1, to: 0, relation: 'yakar', why: 'Bekçi feneri yakar.' }] };
    const asked = [];
    const tie = answer => weave(book, { cached: (_key, compute) => compute(), run: async prompt => { asked.push(JSON.parse(prompt.split('\n').at(-1))); return answer; } });
    const woven = await tie(JSON.stringify({
        links: [
            { from: 'N2', to: 'N3', relation: 'başlatır', why: 'Yangın fenerden çıkar.' },
            { from: 'N0', to: 'N1', relation: 'aynı çift', why: 'Tekrar.' },
            { from: 'N0', to: 'N99', relation: 'yok', why: 'Olmayan kart.' }
        ],
        repeats: [['N0', 'N2'], ['N7', 'N8']]
    }));
    assert.deepEqual(asked[0].notes[1], ['N1', 'Bekçi', 'Bekçi']);
    assert.deepEqual(asked[0].known, [['N1', 'N0']]);
    assert.deepEqual(woven.notes.map(n => n.title), ['Fener', 'Bekçi', 'Yangın']);
    assert.deepEqual(woven.links.map(({ from, to }) => [from, to]), [[1, 0], [0, 2]]);
    asked.length = 0;
    assert.deepEqual((await tie('bozuk')).notes, book.notes, 'an unusable answer keeps the book as it was read');
    assert.equal(asked.length, 2);
    const article = (title, source, text = title) => ({ title, paragraphs: [{ text, source, quote: source, pos: { pdf: true, page: Number(source.slice(1)) } }] });
    const named = await weave({ ...book, topics: [{ title: 'Ada', wikiArticle: 'Fener Bekçisi' }], wikiGroups: [
        { title: 'Kişiler', articles: [article('Bekçi', 'P1')] },
        { title: 'Karakterler', articles: [article('Fener Bekçisi', 'P9'), article('Kaptan', 'P8', '[[Fener Bekçisi]] ile konuşur.')] }
    ] }, { cached: (_key, compute) => compute(), run: async () => JSON.stringify({ links: [], sameArticles: [['A0', 'A1'], ['A9', 'A1']], sameCategories: [['Kişiler', 'Karakterler'], ['Yok', 'Kişiler']] }) });
    assert.deepEqual(named.wikiGroups.map(g => [g.title, g.articles.map(a => [a.title, a.paragraphs.length])]), [['Kişiler', [['Bekçi', 2], ['Kaptan', 1]]]]);
    assert.equal(named.wikiGroups[0].articles[1].paragraphs[0].text, '[[Bekçi]] ile konuşur.');
    assert.equal(named.topics[0].wikiArticle, 'Bekçi');
    assert.equal(await weave({ ...book, parts: 1 }, {}).then(({ notes }) => notes.length), 4);
});

test('everything readable in a damaged JSON answer is kept, and only the damaged entry is set aside', () => {
    assert.deepEqual(readJsonObject('Yanıt: {"notes":[{"title":"O "yedi" sırrı","text":"Bir\nsatır, \\d ve "kapı", dedi."},]} Bitti.').data,
        { notes: [{ title: 'O "yedi" sırrı', text: 'Bir\nsatır, \\d ve "kapı", dedi.' }] });
    assert.deepEqual(readJsonObject('{"a":"b","c":["d","e"],"f":"\\"g\\", h"}'), { data: { a: 'b', c: ['d', 'e'], f: '"g", h' }, broken: [], cut: false, unclosed: false });

    const card = n => `{"title":"Kart ${n}","source":"P${n}#1"}`;
    const damaged = readJsonObject(`{"map":{"concepts":[${card(1)},{"title" "Kart 2","source":"P2#1"},${card(3)}],"links":[]},"wiki":{"groups":[{"title":"Kişiler","articles":[{"title":"Bekçi","paragraphs":[{"text":Ada,"source":"P1#1"},{"text":"Yaşlı.","source":"P1#2"}]}]}]}}`);
    assert.deepEqual(damaged.data.map.concepts.map(c => c.title), ['Kart 1', 'Kart 3']);
    assert.deepEqual(damaged.data.wiki.groups[0].articles[0].paragraphs, [{ text: 'Yaşlı.', source: 'P1#2' }]);
    assert.deepEqual(damaged.broken.map(b => b.place), ['map › concepts', 'wiki › groups › Kişiler › articles › Bekçi › paragraphs']);

    // A forgotten bracket is closed where the next one shows it; two entries are never read as one.
    assert.deepEqual(readJsonObject(`{"notes":[${card(1).slice(0, -1)},${card(2)}],"links":[{"from":"Kart 1"}`).data.notes.length, 2);
    const joined = readJsonObject('{"notes":[{"title":"A","source":"P1#1","title":"B","source":"P2#1"},{"title":"C"},{"title" "D"}]}');
    assert.deepEqual([joined.data.notes.map(n => n.title), joined.broken.length], [['C'], 2]);

    // Behind an extra bracket the answer goes on, and one that only lacks its last brackets is not cut off.
    const early = readJsonObject(`{"map":{"concepts":[${card(1)}},${card(2)}],"links":[{"from":"Kart 1","to":"Kart 2"}]},"wiki":{"groups":[{"title":"Kişiler","articles":[]}]}}`);
    assert.deepEqual([early.data.map.concepts.map(c => c.title), early.data.links.length, early.data.wiki.groups.length, early.cut], [['Kart 1', 'Kart 2'], 1, 1, false]);
    const open = readJsonObject('{"wiki":{"groups":[{"title":"Kişiler","articles":[{"title":"Bekçi","paragraphs":[{"text":"Yaşlı.","source":"P1#1"}]}');
    assert.deepEqual([open.data.wiki.groups[0].articles.length, open.cut, open.unclosed], [1, false, true]);

    // A missing quote never carries the paragraphs of one article over to the one before it.
    const people = '{"wiki":{"groups":[{"title":"Kişiler","articles":[{"title":"Bekçi","paragraphs":[{"text":"Yaşlı.","visualTraits":["gri sakal"]}]},{"title":"Kaptan","paragraphs":[{"text":"Genç."},{"text":"Uzun."}]}]}]}}';
    const owner = new Map([['Yaşlı.', 'Bekçi'], ['Genç.', 'Kaptan'], ['Uzun.', 'Kaptan']]);
    for (let i = people.indexOf('"'); i >= 0; i = people.indexOf('"', i + 1)) {
        const { data } = readJsonObject(people.slice(0, i) + people.slice(i + 1));
        const articles = (data?.wiki?.groups || []).flatMap(g => g.articles || []).filter(item => item.paragraphs);
        for (const item of articles) for (const p of item.paragraphs) {
            if (owner.has(p.text) && ['Bekçi', 'Kaptan'].includes(item.title)) assert.equal(item.title, owner.get(p.text), 'quote at ' + i);
        }
    }

    const cut = readJsonObject(`{"map":{"concepts":[${card(1)},{"title":"Kart 2","source":"P2`);
    assert.deepEqual([cut.data.map.concepts.length, cut.cut], [1, true], 'the entry it stops in is not guessed');
    assert.deepEqual([readJsonObject('gizli metin').data, readJsonObject('gizli metin').error, readJsonObject('').error], [null, 'no object', 'empty']);
    assert.doesNotMatch(readJsonObject('{"gizli":metin}').error, /metin/);
});

test('one reading writes map and wiki; a cut answer goes on in its conversation and faulty entries go back alone', async () => {
    const text = n => `Bekçi ${n}. gece feneri yaktı ve adaya bakan pencereyi kapattı.`;
    const sources = [1, 2, 3].map(n => ({ id: 'P' + n, text: text(n), meta: { pdf: true, page: n, totalPages: 3 } }));
    const note = (n, more) => ({ title: 'Gece ' + n, kind: 'olay', summary: 'Fener yanar.', source: `P${n}#1`, ...more });
    const article = (title, n, more) => ({ title, paragraphs: [{ text: 'Bekçi ' + n + '. gece yaktı.', source: `P${n}#1` }], ...more });
    const long = 'Uzun bir özet. '.repeat(200).trim();
    const first = JSON.stringify({ map: { concepts: [note(1, { summary: long }), note(2, { source: 'P99#4' })], links: [{ from: 'Gece 1', to: 'Gece 3', relation: 'önce', why: '' }], themes: [] },
        wiki: { groups: [{ title: 'Kişiler', articles: [article('Bekçi', 1), article('Bekçi', 2)] }] } });
    const calls = [];
    const saved = new Map();
    const read = run => review({ title: 'Ada', sources, chunkLimit: 5000, signal: new AbortController().signal, report() {}, run,
        cached: async (key, compute) => { if (!saved.has(key)) saved.set(key, await compute()); return saved.get(key); } });
    const run = async (prompt, meta) => {
        const data = JSON.parse(prompt.split('\n').at(-1));
        calls.push({ prompt, data, meta });
        if (data.entries) {
            meta.sources.push(meta.bookSources[1]);
            return JSON.stringify({ map: { concepts: [note(2, { source: 'P2', quote: 'Bekçi 2. gece feneri yaktı' })] } });
        }
        // The answer breaks off inside the wiki; the runner hands every answer over and asks what comes next.
        const next = meta.followUp(first.slice(0, first.lastIndexOf('{"title":"Bekçi"') + 30));
        assert.match(next, /broke off/);
        assert.equal(meta.followUp(JSON.stringify({ map: { concepts: [note(3)] }, wiki: { groups: [{ title: 'Kişiler', articles: [article('Bekçi', 2)] }] } })), null);
        return 'son yanıt';
    };
    const book = await read(run);
    assert.equal(calls.length, 2, 'the book was sent once');
    assert.doesNotMatch(calls[1].prompt, /pencereyi/, 'the repair carries no book text');
    assert.match(calls[1].prompt, /grep/);
    assert.deepEqual(calls[1].data.entries.map(({ place, problem }) => [place, problem]), [['map › concepts', '"source" does not name a passage of this book']]);
    assert.deepEqual(book.notes.map(n => [n.title, n.source]).sort(), [['Gece 1', 'P1'], ['Gece 2', 'P2'], ['Gece 3', 'P3']]);
    assert.equal(book.notes[0].text, long, 'length is no reason to drop a card');
    assert.deepEqual(book.links.map(({ from, to, relation }) => [book.notes[from].title, book.notes[to].title, relation]), [['Gece 1', 'Gece 3', 'önce']]);
    assert.deepEqual(book.wikiGroups[0].articles.map(a => [a.title, a.paragraphs.length]), [['Bekçi', 2]], 'two articles with one name become one');
    assert.equal(book.unfinished, undefined);
    await read(run);
    assert.equal(calls.length, 2, 'the mended stretch is saved');

    // Without a second chance the good part still counts, and the book says that it is incomplete.
    saved.clear();
    const cutShort = await read(async (_prompt, meta) => {
        if (meta.sources.length && calls.push(0) === 3) return first.slice(0, 5 + first.indexOf(',{"title":"Gece 2"'));
        throw Object.assign(new Error('kota'), { statusCode: 429 });
    });
    assert.deepEqual([cutShort.notes.length, cutShort.unfinished], [1, 1]);
});

test('Markdown sync preserves unchanged files and hybrid mode is opt-in per user, persistent and never silently downgraded', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-search-mode-'));
    const { syncVault } = require('./src/services/ai/vault/obsidian.service');
    let created = 0;
    const loadQmd = async () => ({ createStore: async () => { created++; throw new Error('offline'); } });
    const vault = createVaultSearch({ loadQmd });
    const a = path.join(dir, 'a'), b = path.join(dir, 'b');
    t.after(async () => { await vault.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
    const graph = { created: 1, documents: [{ id: 'b1', title: 'Felsefe', notes: [] }], links: [], groups: [], paths: [] };
    await syncVault({ vaultDir: a, graph });
    const stats = await syncVault({ vaultDir: a, graph });
    assert.equal(stats.written, 0);
    assert.equal((await vault.searchVault(a, 'felsefe')).engine, 'fts5');
    await vault.setHybrid(a, true);
    assert.equal((await createVaultSearch({ loadQmd }).status(a)).hybridEnabled, true);
    assert.equal((await vault.status(b)).hybridEnabled, false);
    assert.equal(created, 0);
    await assert.rejects(vault.searchVault(a, 'felsefe'), { statusCode: 503 });
    assert.equal(created, 1);
    await vault.setHybrid(a, false);
    const result = await vault.searchVault(a, 'felsefe');
    assert.equal(result.engine, 'fts5');
    assert.ok(result.results.some(r => r.bookId === 'b1'));
    assert.equal(created, 1);
    await assert.rejects(vault.setHybrid(a, 'false'), { statusCode: 400 });
});

test('the library map hides leaves on the overview but keeps a handle for isolated pairs and sparse maps', async () => {
    const { overviewNodes } = await import('../reader-core/wiki-map.js');
    const entries = [[1, 2, 3], [0], [0], [0], [5], [4], []].map((links, id) =>
        ({ id, kind: id === 4 ? 'wiki' : 'book', links: new Map(links.map(target => [target, 'out'])) }));
    assert.deepEqual(overviewNodes(entries).map(e => e.id), [0, 5]);
    assert.deepEqual(overviewNodes([entries[6]]), [entries[6]]);
});

test('incremental synthesis sends what was noted about every concept and preserves links between unchanged books', async () => {
    const book = (id, quote) => ({ id, title: id, notes: [{ title: id, text: 'Özet ' + quote, quote }] });
    const documents = [book('a', 'Kanıt deseni A'), book('b', 'Kanıt deseni B'), book('c', 'Kanıt deseni C'), book('d', 'Yeni kanıt D')];
    const existing = { from: { book: 0, note: 0 }, to: { book: 1, note: 0 }, why: 'Önceki bağlantı' };
    const result = await synthesizeIncremental({
        prevGraph: { documents: documents.slice(0, 3), groups: [{ title: 'Kavramlar', books: [0, 1, 2] }], links: [existing] },
        documents,
        contentChangedIds: new Set(['d']),
        vaultCandidates: new Map([['d', [{ bookId: 'a', matchedTitle: 'a' }]]]),
        async run(prompt) {
            const { changedBooks, unchangedBooks } = JSON.parse(prompt.split('\n').at(-1));
            assert.equal(changedBooks[0].concepts[0].summary, 'Özet Yeni kanıt D');
            assert.deepEqual(changedBooks[0].vaultMatches, [{ book: 'B0', matched: 'a' }]);
            assert.equal(unchangedBooks[0].concepts[0].summary, 'Özet Kanıt deseni A');
            return JSON.stringify({ assignments: [{ book: 'B3', group: 'G0' }], links: [
                { from: 'B3N0', to: 'B0N0', relation: 'Ortak yöntem', why: 'Yeni bağlantı' },
                { from: 'B1N0', to: 'B2N0', relation: 'Kapsam dışı', why: 'İkisi de önceki kitap' }
            ] });
        }
    });
    assert.equal(result.mode, 'incremental');
    assert.equal(result.synthesisCalls, 1);
    assert.equal(result.links.length, 2);
    assert.deepEqual(result.links[0], existing);
    assert.equal(result.links[1].relation, 'Ortak yöntem');
});

test('shared QMD store reuses one model instance across users, isolates collections, batches related lookup and removes collection on disable', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-qmd-shared-'));
    const { syncVault } = require('./src/services/ai/vault/obsidian.service');
    let storesCreated = 0, updates = 0, closed = 0;
    const collections = new Map();
    const searchCalls = [];
    const removed = [];
    const loadQmd = async () => ({
        async createStore() {
            storesCreated++;
            return {
                async addCollection(name, cfg) { collections.set(name, cfg); },
                async removeCollection(name) { collections.delete(name); removed.push(name); return true; },
                async update({ collections: cols }) { updates++; return { collections: cols.length, needsEmbedding: 0 }; },
                async embed() {},
                async getStatus() { return { hasVectorIndex: true, needsEmbedding: 0 }; },
                async search(opts) {
                    searchCalls.push(opts);
                    const cfg = collections.get(opts.collection);
                    if (!cfg) return [];
                    const isA = cfg.path.endsWith(path.sep + 'a');
                    return isA
                        ? [{ displayPath: `${opts.collection}/books/felsefe.md`, title: 'Felsefe', score: 0.9, body: 'A kullanıcısı notu' }]
                        : [{ displayPath: `${opts.collection}/books/tarih.md`, title: 'Tarih', score: 0.9, body: 'B kullanıcısı notu' }];
                },
                async close() { closed++; }
            };
        }
    });
    const vault = createVaultSearch({ loadQmd, sharedDbDir: path.join(dir, '.qmd-shared') });
    const a = path.join(dir, 'a'), b = path.join(dir, 'b');
    t.after(async () => { await vault.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
    await syncVault({ vaultDir: a, graph: { created: 1, documents: [{ id: 'b1', title: 'Felsefe', notes: [] }, { id: 'b2', title: 'Mantık', notes: [] }], links: [], groups: [], paths: [] } });
    await syncVault({ vaultDir: b, graph: { created: 1, documents: [{ id: 'b9', title: 'Tarih', notes: [] }], links: [], groups: [], paths: [] } });
    await vault.setHybrid(a, true);
    await vault.setHybrid(b, true);

    const hitA = await vault.searchVault(a, 'felsefe');
    const hitB = await vault.searchVault(b, 'tarih');
    assert.equal(storesCreated, 1, 'Both users share one QMD store/model runtime');
    assert.equal(collections.size, 2, 'Each user vault gets its own isolated collection');
    assert.equal(hitA.engine, 'qmd-hybrid');
    assert.equal(hitB.engine, 'qmd-hybrid');
    assert.equal(searchCalls[0].rerank, false, 'Default hybrid search uses lightweight lex+vec without 3-model rerank');
    assert.deepEqual(searchCalls[0].queries.map(q => q.type), ['lex', 'vec']);
    assert.notEqual(searchCalls[0].collection, searchCalls[1].collection);

    const beforeUpdates = updates;
    await vault.findRelatedForBooks(a, [
        { bookId: 'b1', title: 'Felsefe', concepts: [] },
        { bookId: 'b2', title: 'Mantık', concepts: [] }
    ]);
    assert.equal(updates - beforeUpdates, 1, 'Batch lookup updates/embeds the collection once across multiple books');

    await vault.setHybrid(a, false);
    assert.equal(removed.length, 1, 'Disabling hybrid removes that user collection from the shared store');
    await vault.closeAll();
    assert.equal(closed, 1);
});

test('sublinear contextWindow/maxTokens chunking scales smoothly to 5M+ models, keeps every stretch reusable, and adapts on failure', async () => {
    // 1. Sublinear dynamic scaling from 32K through 10M without hardcoded provider tables
    assert.equal(chunkLimitForModelLimits({ contextWindow: 32000 }), 20000);
    assert.equal(chunkLimitForModelLimits({ contextWindow: 64000 }), 40000);
    assert.equal(chunkLimitForModelLimits({ contextWindow: 128000 }), 80000);
    assert.equal(chunkLimitForModelLimits({ contextWindow: 200000 }), 120000);
    assert.equal(chunkLimitForModelLimits({ contextWindow: 272000 }), 160000);
    assert.equal(chunkLimitForModelLimits({ contextWindow: 500000 }), 200000);
    assert.equal(chunkLimitForModelLimits({ contextWindow: 1000000 }), 200000);
    assert.equal(chunkLimitForModelLimits({ contextWindow: 1048576 }), 210000);
    assert.equal(chunkLimitForModelLimits({ contextWindow: 5000000, maxTokens: 65536 }), 450000);
    assert.equal(chunkLimitForModelLimits({ contextWindow: 10000000, maxTokens: 128000 }), 640000);
    assert.equal(chunkLimitForModelLimits(null), 60000);

    // Output token capacity guard + explicit/env safety-valve cap
    assert.equal(chunkLimitForModelLimits({ contextWindow: 1000000, maxTokens: 4096 }), 80000);
    assert.equal(chunkLimitForModelLimits({ contextWindow: 5000000, maxTokens: 128000 }, { maxChunkChars: 250000 }), 250000);
    const prevEnv = process.env.READER_LIBRARY_MAX_CHUNK_CHARS;
    try {
        process.env.READER_LIBRARY_MAX_CHUNK_CHARS = '300000';
        assert.equal(chunkLimitForModelLimits({ contextWindow: 5000000 }), 300000);
    } finally {
        if (prevEnv === undefined) delete process.env.READER_LIBRARY_MAX_CHUNK_CHARS;
        else process.env.READER_LIBRARY_MAX_CHUNK_CHARS = prevEnv;
    }

    // 250 short PDF pages (500 chars each = 125K chars) fit in one 210K chunk instead of splitting at 100 pages
    const shortPages = Array.from({ length: 250 }, (_, i) => ({ id: 'P' + (i + 1), text: 'a'.repeat(500) }));
    assert.equal(chunks(shortPages, 210000).length, 1);
    assert.equal(chunks(shortPages, 60000).length, 3);

    // 2. Stretches are read side by side, keep their order, and hit the cache one by one when a job resumes
    const sources = [
        { id: 'P1', text: 'İlk bölümde toplumsal yabancılaşma ve dayanışma kavramı incelenir.' },
        { id: 'P2', text: 'İkinci bölümde kurumların çözülmesi ve kolektif hafıza tartışılır.' },
        { id: 'P3', text: 'Üçüncü bölümde kamusal alanın daralması ve yeniden inşa önerilir.' }
    ];
    const seenPayloads = [];
    let running = 0, open = 0;
    const noteCache = new Map();
    const cached = async (digest, compute) => {
        if (noteCache.has(digest)) return noteCache.get(digest);
        const val = await compute();
        noteCache.set(digest, val);
        return val;
    };
    const run = async prompt => {
        const data = JSON.parse(prompt.split('\n').at(-1));
        seenPayloads.push(data);
        open = Math.max(open, ++running);
        await new Promise(resolve => setTimeout(resolve, data.evidence[0].id === 'P1' ? 15 : 5));
        running--;
        if (data.evidence[0].id === 'P1') {
            return JSON.stringify({
                notes: [
                    { title: 'Toplumsal yabancılaşma', text: 'İlk kavram.', source: 'P1', quote: 'toplumsal yabancılaşma' },
                    { title: 'Dayanışma', text: 'İkinci kavram.', source: 'P1', quote: 'dayanışma kavramı' }
                ],
                requests: []
            });
        }
        if (data.evidence[0].id === 'P2') {
            return JSON.stringify({
                notes: [
                    { title: 'Dayanışma', text: 'Tekrar eden başlık tekilleşir.', source: 'P2', quote: 'kurumların çözülmesi' },
                    { title: 'Kolektif hafıza', text: 'Yeni kavram.', source: 'P2', quote: 'kolektif hafıza' }
                ],
                requests: []
            });
        }
        return JSON.stringify({
            notes: [{ title: 'Kamusal alan', text: 'Son kavram.', source: 'P3', quote: 'kamusal alanın daralması' }],
            requests: []
        });
    };

    const res = await review({
        title: 'Hasta Toplumlar',
        sources,
        run,
        cached,
        report() {},
        signal: new AbortController().signal,
        chunkLimit: 80,
        parallel: 3
    });
    assert.equal(res.parts, 3);
    assert.equal(seenPayloads.length, 3);
    assert.equal(open, 3);
    assert.deepEqual(res.notes.map(note => note.source), ['P1', 'P1', 'P2', 'P2', 'P3'], 'reading order, whichever answer came first');
    assert.ok(seenPayloads.every(payload => !payload.part && !payload.priorConcepts), 'a prompt depends on its own stretch only');

    // Re-running with cached notes hits cache on every part (0 model calls)
    const beforeCalls = seenPayloads.length;
    const cachedRes = await review({
        title: 'Hasta Toplumlar',
        sources,
        run,
        cached,
        report() {},
        signal: new AbortController().signal,
        chunkLimit: 80,
        parallel: 3
    });
    assert.equal(seenPayloads.length, beforeCalls, 'finished stretches are not read again');
    assert.equal(cachedRes.notes.length, res.notes.length);

    // 3. Adaptive runtime bisection:
    //    - A validation failure (422) splits ONLY the failing chunk locally without ratcheting
    //      adaptiveState down across the rest of the book or remaining library.
    //    - A real context/payload limit error (413) backs off adaptiveState for the rest of the job.
    const longSources = [
        { id: 'P1', text: 'Birinci sayfa ekonomi ve toplumsal kurumlar üzerine uzun bir inceleme metnidir.' },
        { id: 'P2', text: 'İkinci sayfa kentleşme ve üretim ilişkilerinin tarihsel dönüşümünü anlatır.' },
        { id: 'P3', text: 'Üçüncü sayfa eğitim sistemleri ile kültürel sermaye arasındaki bağı inceler.' },
        { id: 'P4', text: 'Dördüncü sayfa demokratik katılım ve yerel yönetim deneyimini tartışır.' }
    ];
    const validationAdaptiveState = { limit: 350 };
    const adaptiveSizes = [];
    const adaptiveRes = await review({
        title: 'Adaptif Kitap',
        sources: longSources,
        study: false,
        chunkLimit: 350,
        minAdaptiveChunk: 80,
        adaptiveState: validationAdaptiveState,
        cached: async (_digest, compute) => compute(),
        report() {},
        signal: new AbortController().signal,
        run: async prompt => {
            const data = JSON.parse(prompt.split('\n').at(-1));
            const len = data.evidence.reduce((n, s) => n + s.text.length, 0);
            adaptiveSizes.push(len);
            if (len > 160) return JSON.stringify({ notes: [{ title: 'Hata', text: 'Uydurma', source: data.evidence[0].id, quote: 'metinde olmayan uydurma alıntı' }], requests: [] });
            const first = data.evidence[0];
            return JSON.stringify({
                notes: [{ title: `Not ${first.id}`, text: 'Geçerli çıkarım.', source: first.id + '#1' }],
                requests: []
            });
        }
    });
    assert.ok(adaptiveSizes.some(len => len > 160), 'first tried the full large chunk');
    assert.equal(validationAdaptiveState.limit, 350, '422 validation failure must not poison adaptiveState for remaining books');
    assert.ok(adaptiveRes.notes.length >= 2 && adaptiveRes.parts >= 2, 'bisected chunks succeeded and extracted all notes');

    const contextAdaptiveState = { limit: 350 };
    const contextRes = await review({
        title: 'Bağlam Sınırı Kitabı',
        sources: longSources,
        study: false,
        chunkLimit: 350,
        minAdaptiveChunk: 80,
        adaptiveState: contextAdaptiveState,
        cached: async (_digest, compute) => compute(),
        report() {},
        signal: new AbortController().signal,
        run: async prompt => {
            const data = JSON.parse(prompt.split('\n').at(-1));
            const len = data.evidence.reduce((n, s) => n + s.text.length, 0);
            if (len > 160) throw Object.assign(new Error('Payload too large.'), { statusCode: 413 });
            const first = data.evidence[0];
            return JSON.stringify({
                notes: [{ title: `Not ${first.id}`, text: 'Geçerli çıkarım.', source: first.id + '#1' }],
                requests: []
            });
        }
    });
    assert.ok(contextAdaptiveState.limit <= 160, `413 context error backed off adaptiveState (${contextAdaptiveState.limit})`);
    assert.ok(contextRes.notes.length >= 2 && contextRes.parts >= 2, 'context-limited chunks succeeded after backoff');

    // Non-retryable rate-limit error (429) must NOT trigger bisection
    let rateLimitCalls = 0;
    await assert.rejects(() => review({
        title: 'Kota Kitabı',
        sources: longSources,
        study: false,
        chunkLimit: 350,
        minAdaptiveChunk: 80,
        cached: async (_digest, compute) => compute(),
        report() {},
        signal: new AbortController().signal,
        run: async () => {
            rateLimitCalls++;
            throw Object.assign(new Error('Kullanım sınırına ulaşıldı.'), { statusCode: 429 });
        }
    }), { statusCode: 429 });
    assert.equal(rateLimitCalls, 1, '429 rate-limit error propagates immediately without splitting');
});

test('live library.switchModel updates provider, model, chunk limit, and reviewedBy mid-job while preserving completed parts', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-map-live-switch-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const b1 = { id: 'b1', title: 'Uzun Kitap', userId: 'u', fileName: 'b1.pdf', bookUrl: '/uploads/b1.pdf', pageIndex: 3 };
    books.add(b1);
    fs.writeFileSync(path.join(dir, b1.fileName), 'pdf-b1');

    const lib = createLibraryWiki({
        db,
        books,
        pdfPathFor: () => path.join(dir, b1.fileName),
        textLayers: { editionOf: () => null, async request() { return {}; } },
        textLayerJobs: { status: () => [] },
        pdfText: {
            async describePdf() { return { textLayer: 'native' }; },
            async eachPageText({ onPage }) {
                await onPage(1, 2, async () => [{ str: 'Birinci sayfa ekonomi ve toplum üzerine uzun metin. ' + 'x'.repeat(80) }]);
                await onPage(2, 2, async () => [{ str: 'İkinci sayfa siyaset ve tarih üzerine uzun metin. ' + 'y'.repeat(80) }]);
            }
        }
    });

    const seenLabels = [];
    let partCalls = 0;
    const job = lib.start('u', {
        controller: new AbortController(),
        provider: 'gemini',
        model: 'gemini-4-neon-low',
        chunkLimit: 140,
        full: ['b1'],
        run: async (prompt, meta) => {
            if (meta?.label) seenLabels.push(meta.label);
            const data = JSON.parse(prompt.split('\n').at(-1));
            if (Array.isArray(data)) {
                return JSON.stringify({
                    groups: [{ title: 'Genel', books: ['B0'] }],
                    links: [],
                    paths: [{ title: 'Yol', steps: [{ ref: 'B0N0', task: 'Oku' }] }]
                });
            }
            if (data.notes) return JSON.stringify({ links: [] });
            partCalls++;
            if (partCalls === 1) {
                const switched = lib.switchModel('u', { provider: 'gpt', model: 'gpt-6-luna', contextWindow: 272000, maxTokens: 128000 });
                assert.equal(switched.provider, 'gpt');
                assert.equal(switched.model, 'gpt-6-luna');
            }
            const first = data.evidence[0];
            return JSON.stringify({
                notes: [{ title: 'Kavram ' + first.id, text: 'Açıklama', source: first.id + '#1' }],
                requests: data.concepts ? [] : [{ read: first.id }]
            });
        }
    });
    await job.task;
    const { graph, state } = lib.status('u');
    assert.equal(state.status, 'ready', state.message);
    assert.equal(graph.provider, 'gpt');
    assert.equal(graph.model, 'gpt-6-luna');
    assert.deepEqual(graph.documents[0].reviewedBy, ['gemini:gemini-4-neon-low', 'gpt:gpt-6-luna']);
    assert.ok(seenLabels.some(l => /Uzun Kitap/.test(l)), 'compact summary labels forwarded to single-session runner');
});

test('QMD structured queries sanitize negation, newlines and unmatched quotes without breaking lex exclusions or dashed book titles', async t => {
    const { buildQmdQueries } = require('./src/utils/text');
    const { syncVault } = require('./src/services/ai/vault/obsidian.service');

    // Exclusions stay in lex while vec omits them so QMD validateSemanticQuery never rejects.
    assert.deepEqual(buildQmdQueries('ilerleme -hegel'), [
        { type: 'lex', query: 'ilerleme -hegel' },
        { type: 'vec', query: 'ilerleme' }
    ]);
    assert.deepEqual(buildQmdQueries('ilerleme -"tarih sonu"'), [
        { type: 'lex', query: 'ilerleme -"tarih sonu"' },
        { type: 'vec', query: 'ilerleme' }
    ]);
    // Purely dashed tokens still produce a valid semantic query instead of empty/negated.
    assert.deepEqual(buildQmdQueries('-O2'), [
        { type: 'lex', query: '-O2' },
        { type: 'vec', query: 'O2' }
    ]);
    // Intra-word hyphens stay untouched in both lex and vec.
    assert.deepEqual(buildQmdQueries('real-time z-library'), [
        { type: 'lex', query: 'real-time z-library' },
        { type: 'vec', query: 'real-time z-library' }
    ]);
    // Multi-line input and unmatched quotes are sanitized for QMD validateLexQuery.
    const messy = buildQmdQueries('Bu algı -Sokratik\n"açık tırnak\n-hegel');
    assert.equal(messy.length, 2);
    assert.doesNotMatch(messy[0].query, /[\r\n]/);
    assert.equal((messy[0].query.match(/"/g) || []).length % 2, 0);
    assert.doesNotMatch(messy[1].query, /(^|\s)-[\w"]/);

    // End-to-end through createVaultSearch (and DB-only createStore without wiping collections).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-qmd-sanitize-'));
    const storeOptions = [];
    const seenSearches = [];
    const loadQmd = async () => ({
        async createStore(opts) {
            storeOptions.push(opts);
            return {
                async addCollection() {},
                async update() { return { collections: 1, needsEmbedding: 0 }; },
                async embed() {},
                async getStatus() { return { hasVectorIndex: true, needsEmbedding: 0 }; },
                async search(opts) {
                    for (const q of opts.queries || []) {
                        if (q.type === 'vec' && /(^|\s)-[\w"]/.test(q.query)) {
                            throw new Error('Structured search (vec): Negation (-term) is not supported in vec/hyde queries.');
                        }
                        if (q.type === 'lex' && (/[\r\n]/.test(q.query) || ((q.query.match(/"/g) || []).length % 2 === 1))) {
                            throw new Error('Invalid lex query');
                        }
                    }
                    seenSearches.push(opts.queries);
                    return [{ displayPath: `${opts.collection}/books/kitap.md`, title: 'Kitap', score: 0.9, body: 'İlerleme ve Sokratik algı' }];
                },
                async close() {}
            };
        }
    });
    const vault = createVaultSearch({ loadQmd, sharedDbDir: path.join(dir, '.qmd-shared') });
    const userVault = path.join(dir, 'u1');
    t.after(async () => { await vault.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); });
    await syncVault({ vaultDir: userVault, graph: { created: 1, documents: [{ id: 'b1', title: 'Kitap', notes: [] }], links: [], groups: [], paths: [] } });
    await vault.setHybrid(userVault, true);

    const hit = await vault.searchVault(userVault, 'ilerleme -hegel\n"kırık');
    assert.equal(hit.engine, 'qmd-hybrid');
    assert.equal(storeOptions[0].config, undefined, 'Shared store opens in DB-only mode so restarts do not wipe other collections');

    await vault.findRelatedForBook(userVault, { title: 'Süreçler -Fork', concepts: [{ title: '-Sokratik algı' }] });
    const relQueries = seenSearches.at(-1);
    assert.equal(relQueries[0].query, 'Süreçler Fork Sokratik algı', 'Auto-assembled book title dashes are not turned into lex exclusions');
    assert.equal(relQueries[1].query, 'Süreçler Fork Sokratik algı');
});

test('bidirectional wiki–atlas sync: dedicated wikis skip re-reading, map notes sync into reader_wikis without duplication, and existing maps backfill once', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-wiki-atlas-sync-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

    const wikiSvc = createWiki({ db, books });
    const bookA = { id: 'book_with_wiki', userId: 'u', title: 'Sapiens', fileName: 'sapiens.pdf', pageIndex: 5 };
    const bookB = { id: 'book_map_only', userId: 'u', title: 'Brain: The Story of You', fileName: 'brain.pdf', pageIndex: 5 };
    books.add(bookA);
    books.add(bookB);
    fs.writeFileSync(path.join(dir, bookA.fileName), 'pdf-a');
    fs.writeFileSync(path.join(dir, bookB.fileName), 'pdf-b');

    // Book A already has a dedicated modular wiki in reader_wikis.
    db.prepare('INSERT INTO reader_wikis(uid, book_id, scope, data) VALUES(?,?,?,?)').run('u', bookA.id, 'w_sapiens', JSON.stringify({
        modular: true,
        kind: 'nonfiction',
        books: [{ bookId: bookA.id, title: bookA.title, volume: null, pdf: true, totalPages: 400 }],
        sources: { B0_P20: { bookId: bookA.id, pdf: true, page: 20, totalPages: 400, title: bookA.title } },
        groups: [{
            title: 'Temel Kavramlar',
            articles: [{
                title: 'Hayali Düzen',
                firstPos: { bookId: bookA.id, pdf: true, page: 20, totalPages: 400 },
                paragraphs: [{ text: 'Kolektif kurgular toplumları bir arada tutar.', quote: 'Hayali düzen', source: 'B0_P20', pos: { bookId: bookA.id, pdf: true, page: 20 } }]
            }]
        }],
        created: 1000,
        provider: 'Gemini',
        model: 'gemini-4-neon-low'
    }));

    const pdfReads = [];
    const lib = createLibraryWiki({
        db,
        books,
        pdfPathFor: b => path.join(dir, b.fileName),
        textLayers: { editionOf: () => null },
        textLayerJobs: { status: () => [] },
        pdfText: {
            async describePdf() { return { textLayer: 'native' }; },
            async eachPageText({ bookId, onPage }) {
                pdfReads.push(bookId);
                await onPage(1, 2, () => [{ str: 'İçsel modeller algıyı ve bilinci şekillendirir. Hayali Düzen gibi yapılar zihinde kurulur.' }]);
                await onPage(2, 2, () => [{ str: 'Nöroplastisite yaşam boyu bağlantıları yeniden örer.' }]);
            }
        }
    });

    const reviewedTitles = [];
    let synthesisCalls = 0;
    const run = async prompt => {
        const data = JSON.parse(prompt.split('\n').at(-1));
        if (Array.isArray(data)) {
            synthesisCalls++;
            const idxA = data.findIndex(d => d.title === bookA.title);
            const idxB = data.findIndex(d => d.title === bookB.title);
            assert.equal(data[idxA].concepts[0].kind, 'wiki', 'Book A uses its dedicated wiki entries');
            assert.equal(data[idxB].concepts[0].title, 'İçsel Modeller', 'Book B uses extracted concept notes');
            return JSON.stringify({
                groups: [{ title: 'Zihin ve Toplum', books: data.map(d => d.id) }],
                links: [{ from: `B${idxA}W0`, to: `B${idxB}N0`, relation: 'Örtüşen kavram', why: 'İkisi de zihinsel gerçeklik modellerini inceler.' }],
                paths: []
            });
        }
        reviewedTitles.push(data.title);
        return JSON.stringify({
            notes: [
                { title: 'İçsel Modeller', text: 'Beyin dünyayı içsel modeller üzerinden algılar.', source: 'P1', quote: 'İçsel modeller algıyı' },
                { title: 'Nöroplastisite', text: 'Sinir ağları deneyimle yeniden şekillenir.', source: 'P2', quote: 'Nöroplastisite yaşam boyu' }
            ],
            requests: []
        });
    };

    await lib.start('u', {
        controller: new AbortController(),
        model: 'gemini-4-neon-low',
        full: [],
        scopes: [{ id: bookA.id, kind: 'nonfiction' }, { id: bookB.id, kind: 'nonfiction' }],
        run
    }).task;

    // 1. Dedicated wiki book (Book A) was NEVER read from PDF or reviewed a second time!
    assert.deepEqual(pdfReads, [bookB.id], 'Book A with dedicated wiki skips PDF read completely');
    assert.deepEqual(reviewedTitles, [bookB.title], 'Book A with dedicated wiki skips model review completely');
    assert.equal(synthesisCalls, 1);

    const { graph } = lib.status('u', lib.wikiEntries('u'));
    const docA = graph.documents.find(d => d.id === bookA.id);
    const docB = graph.documents.find(d => d.id === bookB.id);
    assert.equal(docA.reusedWiki, true);
    assert.equal(docB.reusedWiki, undefined);
    assert.equal(docB.notes.length, 2);

    // 2. Book B's map notes automatically synced into reader_wikis as a modular fromAtlas wiki;
    //    Book A did NOT get a redundant atlas: copy because it already has its dedicated wiki.
    const versions = wikiSvc.list('u');
    assert.equal(versions.filter(v => v.bookId === bookA.id).length, 1);
    assert.equal(versions.find(v => v.bookId === bookA.id).fromAtlas, false);
    const syncedB = versions.find(v => v.bookId === bookB.id);
    assert.ok(syncedB, 'Book B map notes appear in reader_wikis automatically');
    assert.equal(syncedB.id, 'atlas:' + bookB.id);
    assert.equal(syncedB.fromAtlas, true);
    assert.equal(syncedB.modular, true);

    const loadedB = wikiSvc.version('u', bookB, syncedB.id);
    assert.equal(loadedB.fromAtlas, true);
    assert.equal(loadedB.groups[0].articles.length, 2);
    assert.equal(loadedB.sources.P1.page, 1);

    // 3. loadVisibleWikiEntries skips fromAtlas rows so map notes are never duplicated as wikiEntries.
    const overlayEntries = loadVisibleWikiEntries({ db, books, uid: 'u' });
    assert.deepEqual(overlayEntries.map(e => e.title), ['Hayali Düzen']);

    // 4. Re-running with nothing changed is a 0-call noop.
    const callsBeforeNoop = reviewedTitles.length + synthesisCalls;
    await lib.start('u', {
        controller: new AbortController(),
        model: 'gemini-4-neon-low',
        full: [],
        scopes: [{ id: bookA.id, kind: 'nonfiction' }, { id: bookB.id, kind: 'nonfiction' }],
        run
    }).task;
    assert.equal(reviewedTitles.length + synthesisCalls, callsBeforeNoop);
    assert.equal(lib.status('u').graph.updateStats.mode, 'noop');

    // 5. Lazy one-time backfill for pre-upgrade maps: strip flag + delete synced row -> backfills once,
    //    then deleting it again does NOT resurrect it.
    wikiSvc.remove('u', bookB, 'atlas:' + bookB.id);
    const rawRow = db.prepare('SELECT state, graph FROM library_maps WHERE uid=?').get('u');
    const legacyGraph = JSON.parse(rawRow.graph);
    delete legacyGraph.atlasWikisSynced;
    db.prepare('UPDATE library_maps SET graph=? WHERE uid=?').run(JSON.stringify(legacyGraph), 'u');

    assert.equal(lib.ensureAtlasWikisSynced('u'), 1, 'Pre-upgrade map backfills reader_wikis with 0 model calls');
    assert.ok(wikiSvc.list('u').some(v => v.id === 'atlas:' + bookB.id));
    wikiSvc.remove('u', bookB, 'atlas:' + bookB.id);
    assert.equal(lib.ensureAtlasWikisSynced('u'), 0, 'Deleted atlas wiki does not resurrect after one-time backfill');
    assert.ok(!wikiSvc.list('u').some(v => v.id === 'atlas:' + bookB.id));

    // 6. Deleting Book A's dedicated wiki causes the next map run to review Book A normally.
    wikiSvc.remove('u', bookA, 'w_sapiens');
    await lib.start('u', {
        controller: new AbortController(),
        model: 'gemini-4-neon-low',
        full: [],
        scopes: [{ id: bookA.id, kind: 'nonfiction' }, { id: bookB.id, kind: 'nonfiction' }],
        async run(prompt) {
            const data = JSON.parse(prompt.split('\n').at(-1));
            if (Array.isArray(data)) {
                return JSON.stringify({ groups: [{ title: 'Zihin ve Toplum', books: data.map(d => d.id) }], links: [], paths: [] });
            }
            reviewedTitles.push(data.title);
            return JSON.stringify({
                notes: [{ title: 'Bilişsel Devrim', text: 'Ortak anlatılar.', source: 'P1', quote: 'İçsel modeller algıyı' }],
                requests: []
            });
        }
    }).task;
    assert.ok(reviewedTitles.includes(bookA.title), 'Book A is reviewed once its dedicated wiki is deleted');
    assert.ok(wikiSvc.list('u').some(v => v.id === 'atlas:' + bookA.id), 'Reviewed Book A syncs into reader_wikis');
});

test('concept note nodes, cross-book shared concepts, atlasDocToWiki and concept-to-books neighborhood selection', async () => {
    const { atlasDocToWiki, buildLibraryMapEntries } = await import('../reader-core/wiki-library.js');
    const { overviewNodes, expandedAtlasNeighborhood } = await import('../reader-core/wiki-map.js');
    const { wikiLinks } = await import('../reader-core/wiki-links.js');
    const { filterModularWiki } = await import('../reader-core/wiki-filter.js');

    const docs = [
        {
            id: 'b_brain', title: 'Brain: The Story of You', pdf: true, total: 240, read: 240, boundary: null, kind: 'nonfiction',
            reviewedBy: ['gemini:gemini-4-neon-low'],
            notes: [
                { title: 'Bilinç', text: 'Bilinç, İçsel Modeller üzerinden çalışır.', source: 'P12', quote: 'Bilinç nedir' },
                { title: 'Bilinç', text: 'Bilinç yalnızca küçük bir kesittir.', source: 'P48', quote: 'küçük bir kesit' },
                { title: 'İçsel Modeller', text: 'Beyin gerçeği simüle eder.', source: 'P30', quote: 'gerçeği simüle' },
                { title: 'Giriş', text: 'Genel giriş notu.', source: 'P1', quote: 'giriş' },
                { title: 'Nöroplastisite', text: 'Tek kitapta geçen kavram.', source: 'P90', quote: 'nöroplastisite' },
                { title: 'Alıştırma', text: 'Soru cevabı.', source: 'P95', quote: 'alıştırma', exercise: true }
            ]
        },
        {
            id: 'b_sim', title: 'Simülakrlar ve Simülasyon', pdf: false, total: 10, read: 10, boundary: null, kind: 'nonfiction',
            notes: [
                { title: 'Hipergerçeklik', text: 'Modeller gerçeğin önüne geçer.', source: 'C2', quote: 'modeller gerçeğin' },
                { title: 'Giriş', text: 'Başka kitabın giriş notu.', source: 'C1', quote: 'başka giriş' }
            ]
        },
        {
            id: 'b_homo', title: 'Homo Deus', pdf: false, total: 12, read: 12, boundary: null, kind: 'nonfiction',
            notes: [
                { title: 'Bilinç', text: 'Zekâ ve bilinç ayrışıyor.', source: 'C4', quote: 'zekâ ve bilinç' }
            ]
        }
    ];
    const groups = [
        { title: 'Sinirbilim', books: [0] },
        { title: 'Felsefe', books: [1, 2] }
    ];
    const links = [
        { from: { book: 0, note: 2 }, to: { book: 1, note: 0 }, relation: 'Felsefi paralellik', why: 'İkisi de gerçekliğin modellenmesini tartışır.' }
    ];

    // 1. atlasDocToWiki merges duplicate note titles, drops exercises, supports PDF P<n> and EPUB C<n>,
    //    and integrates directly with filterModularWiki + wikiLinks.
    const brainWiki = atlasDocToWiki(docs[0], { created: 2000, provider: 'gemini', model: 'gemini-4-neon-low' });
    assert.equal(brainWiki.id, 'atlas:b_brain');
    assert.equal(brainWiki.fromAtlas, true);
    assert.equal(brainWiki.modular, true);
    assert.equal(brainWiki.kind, 'nonfiction');
    assert.deepEqual(brainWiki.groups.map(g => g.title), ['Kavramlar']);
    assert.ok(!brainWiki.groups[0].articles.some(a => a.title === 'Alıştırma'));
    const bilincArticle = brainWiki.groups[0].articles.find(a => a.title === 'Bilinç');
    assert.equal(bilincArticle.paragraphs.length, 2, 'Duplicate same-title notes merge into chronological paragraphs');
    assert.equal(brainWiki.sources.P12.page, 12);
    const linkedArticles = wikiLinks(filterModularWiki(brainWiki, {}).groups);
    assert.ok(linkedArticles[0].links.size >= 1, 'wikiLinks auto-links mentions of other concept notes');

    const epubWiki = atlasDocToWiki(docs[1], { created: 2000 });
    assert.equal(epubWiki.sources.C2.chapter, 2);
    assert.equal(epubWiki.sources.C2.pdf, false);
    assert.equal(atlasDocToWiki({ id: 'empty', title: 'Boş', notes: [] }), null);

    // 2. buildLibraryMapEntries creates concept nodes, excludes exercises, wires explicit + same-title shared links,
    //    and skips generic titles like "Giriş".
    const built = buildLibraryMapEntries({ documents: docs, groups, links, wikiEntries: [], includeEntries: true });
    assert.ok(!built.entries.some(e => e.title === 'Alıştırma'), 'Exercise notes are omitted from map concept nodes');
    const brainModelNode = built.entries.find(e => e.kind === 'note' && e.title === 'İçsel Modeller');
    const simHyperNode = built.entries.find(e => e.kind === 'note' && e.title === 'Hipergerçeklik');
    const brainBilincNode = built.entries.find(e => e.kind === 'note' && e.bookIndex === 0 && e.title === 'Bilinç');
    const homoBilincNode = built.entries.find(e => e.kind === 'note' && e.bookIndex === 2 && e.title === 'Bilinç');
    const neuroLeafNode = built.entries.find(e => e.kind === 'note' && e.title === 'Nöroplastisite');
    const brainGiris = built.entries.find(e => e.kind === 'note' && e.bookIndex === 0 && e.title === 'Giriş');
    const simGiris = built.entries.find(e => e.kind === 'note' && e.bookIndex === 1 && e.title === 'Giriş');

    assert.equal(brainModelNode.category, 0, 'Concept inherits owning book topic category');
    assert.equal(brainModelNode.links.get(simHyperNode.id), 'out');
    assert.equal(brainBilincNode.links.get(homoBilincNode.id), 'shared', 'Same-title concepts across books auto-link');
    assert.equal(brainGiris.links.has(simGiris.id), false, 'Generic structural titles like Giriş are not falsely linked');
    assert.deepEqual([...brainModelNode.relatedBookIds].sort(), [0, 1]);
    assert.deepEqual([...brainBilincNode.relatedBookIds].sort(), [0, 2]);

    // 3. Overview keeps bridge concepts (links.size >= 2) and hides single-book leaves (Nöroplastisite).
    const overviewIds = new Set(overviewNodes(built.entries).map(e => e.id));
    assert.ok(overviewIds.has(brainModelNode.id), 'Cross-book bridge concept appears on overview');
    assert.ok(overviewIds.has(brainBilincNode.id), 'Shared-title concept appears on overview');
    assert.ok(!overviewIds.has(neuroLeafNode.id), 'Single-book leaf concept stays hidden on overview');

    // 4. Focusing a concept node surfaces EVERY book that covers it alongside its linked concepts!
    const modelNeighborhood = expandedAtlasNeighborhood(brainModelNode, built.entries);
    assert.equal(modelNeighborhood[0].id, brainModelNode.id);
    assert.deepEqual(
        modelNeighborhood.filter(e => e.kind === 'book').map(e => e.bookIndex),
        [0, 1],
        'Focusing İçsel Modeller selects both Brain and Simülakrlar book nodes'
    );
    assert.ok(modelNeighborhood.some(e => e.id === simHyperNode.id));

    const bilincNeighborhood = expandedAtlasNeighborhood(brainBilincNode, built.entries);
    assert.deepEqual(
        bilincNeighborhood.filter(e => e.kind === 'book').map(e => e.bookIndex),
        [0, 2],
        'Focusing shared Bilinç selects both Brain and Homo Deus book nodes'
    );

    // 5. Disabling includeEntries drops concept nodes cleanly.
    const booksOnly = buildLibraryMapEntries({ documents: docs, groups, links, wikiEntries: [], includeEntries: false });
    assert.equal(booksOnly.entries.length, 3);
    assert.equal(booksOnly.entries[0].links.get(1), 'out');
});

test('legacy full[], graph.paths, exercise notes, and stale vault paths/*.md are ignored/stripped safely with index remapping', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-no-study-'));
    const { db, books } = openLibraryStore(dir);
    const { syncVault, vaultDirFor } = require('./src/services/ai/vault/obsidian.service');
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    books.add({ id: 'b1', userId: 'u', title: 'Roman 1', fileName: 'b1.pdf' });
    books.add({ id: 'b2', userId: 'u', title: 'Roman 2', fileName: 'b2.pdf' });
    const legacyGraph = {
        created: 1,
        documents: [
            {
                id: 'b1', title: 'Roman 1', kind: 'fiction', study: true,
                notes: [
                    { title: 'Eski Soru', text: 'Soru.', source: 'P1', quote: 'soru', exercise: true },
                    { title: 'Gerçek Kavram A', text: 'Kavram.', source: 'P2', quote: 'kavram' },
                    { title: 'Gerçek Kavram B', text: 'Kavram B.', source: 'P3', quote: 'kavram b' }
                ],
                links: [{ from: 1, to: 2, relation: 'bağ', why: 'İlişkili.' }, { from: 0, to: 1, relation: 'soru', why: 'Silinmeli.' }]
            },
            {
                id: 'b2', title: 'Roman 2', kind: 'fiction',
                notes: [{ title: 'Hedef', text: 'Hedef.', source: 'P1', quote: 'hedef' }]
            }
        ],
        groups: [{ title: 'Kurgu', books: [0, 1] }],
        links: [
            { from: { book: 0, note: 1 }, to: { book: 1, note: 0 }, relation: 'sürer', why: 'İndeks 1 -> 0 kaymalı.' },
            { from: { book: 0, note: 0 }, to: { book: 1, note: 0 }, relation: 'soru', why: 'Düşmeli.' }
        ],
        themes: [{ title: 'Tema', summary: 'S', refs: [{ book: 0, note: 1 }, { book: 1, note: 0 }], books: [0, 1] }],
        paths: [{ title: 'Eski Yol', steps: [{ book: 0, note: 1, task: 'Oku' }] }]
    };
    db.prepare('INSERT INTO library_maps VALUES(?,?,?)').run('u', JSON.stringify({ status: 'ready' }), JSON.stringify(legacyGraph));
    const lib = createLibraryWiki({ db, books, dataDir: dir });
    const { graph } = lib.status('u');
    assert.equal(graph.paths, undefined);
    assert.deepEqual(graph.documents[0].notes.map(n => n.title), ['Gerçek Kavram A', 'Gerçek Kavram B']);
    assert.deepEqual(graph.documents[0].links, [{ from: 0, to: 1, relation: 'bağ', why: 'İlişkili.' }]);
    assert.equal(graph.links.length, 1);
    assert.deepEqual(graph.links[0].from, { book: 0, note: 0 });
    assert.deepEqual(graph.themes[0].refs, [{ book: 0, note: 0 }, { book: 1, note: 0 }]);

    const vDir = vaultDirFor(dir, 'u');
    fs.mkdirSync(path.join(vDir, 'paths'), { recursive: true });
    fs.writeFileSync(path.join(vDir, 'paths', 'old-path--p1.md'), '# Eski Yol\n');
    const synced = await syncVault({ vaultDir: vDir, graph: legacyGraph });
    assert.equal(synced.pathFiles, 0);
    assert.equal(fs.existsSync(path.join(vDir, 'paths', 'old-path--p1.md')), false);
    assert.equal(fs.existsSync(path.join(vDir, 'paths')), false);
    const bookMd = fs.readFileSync(path.join(vDir, 'books', fs.readdirSync(path.join(vDir, 'books'))[0]), 'utf8');
    assert.match(bookMd, /## Kavramlar/);
    assert.doesNotMatch(bookMd, /Konu Notları|Çalışma Soruları|Ders notu/);
});

test('course grouping, topicIndex ordering, fiction exclusion, grounded topics, and visual-trait wiki prompts', async t => {
    const {
        buildUnifiedChunkPrompt,
        buildModularWikiPrompt
    } = require('./src/services/ai/wiki/prompts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-topics-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

    // 1. Both paths request grounded visual traits. The payload remains the final line.
    const ev = [{ id: 'P1', label: 'P1', text: 'Uzun kızıl saçlı gezgin taş kemerin altından geçti.' }];
    const pUnifiedCourse = buildUnifiedChunkPrompt({ title: 'OS', kind: 'nonfiction', course: 'OS & Networks', evidence: ev });
    const pUnifiedGeneral = buildUnifiedChunkPrompt({ title: 'Sapiens', kind: 'nonfiction', evidence: ev });
    const pUnifiedFiction = buildUnifiedChunkPrompt({ title: 'HP1', kind: 'fiction', evidence: ev });
    const pModular = buildModularWikiPrompt({ seriesTitle: 'S', booksMeta: [], evidence: ev });
    for (const p of [pUnifiedCourse, pUnifiedGeneral, pUnifiedFiction, pModular]) {
        assert.match(p, /visualTraits/);
        assert.doesNotMatch(p, /6–12|2–4/);
        assert.doesNotThrow(() => JSON.parse(p.split('\n').at(-1)));
    }
    assert.match(pUnifiedCourse, /OS & Networks/);
    assert.match(pUnifiedGeneral, /"topics"/);
    assert.doesNotMatch(pUnifiedFiction, /"topics"/);

    // 2. plan() accepts optional course (trimmed, max 80) on nonfiction only, ignores course on fiction.
    const osBook = { id: 'b_os', userId: 'u', title: 'OS Notes', fileName: 'os.pdf' };
    const rlBook = { id: 'b_rl', userId: 'u', title: 'RL Notes', fileName: 'rl.pdf' };
    const genBook = { id: 'b_gen', userId: 'u', title: 'Sapiens', fileName: 'sapiens.pdf' };
    const ficBook = { id: 'b_fic', userId: 'u', title: 'Harry Potter', fileName: 'hp.pdf' };
    for (const b of [osBook, rlBook, genBook, ficBook]) books.add(b);
    const longCourse = '  ' + 'A'.repeat(95) + '  ';
    const targets = plan(books, 'u', [], [
        { id: 'b_os', kind: 'nonfiction', course: '  OS & Networks  ' },
        { id: 'b_rl', kind: 'nonfiction', course: longCourse },
        { id: 'b_gen', kind: 'nonfiction' },
        { id: 'b_fic', kind: 'fiction', course: 'Should Be Ignored' }
    ]);
    assert.equal(targets.find(x => x.id === 'b_os').course, 'OS & Networks');
    assert.equal(targets.find(x => x.id === 'b_rl').course.length, 80);
    assert.equal(targets.find(x => x.id === 'b_gen').course, undefined);
    assert.equal(targets.find(x => x.id === 'b_fic').course, undefined);

    // 3. topicsFrom verifies verbatim quotes and drops hallucinated entries.
    const sources = [{ id: 'P1', text: 'Processes, IPC, and Semaphore synchronize concurrent work.' }];
    const parsedTopics = topicsFrom([
        { title: 'Giriş', source: 'P1', quote: 'Processes, IPC' },
        { title: 'Özet', source: 'P1', quote: 'Processes, IPC' },
        { title: '1. GİRİŞ', source: 'P1', quote: 'Processes, IPC' },
        { title: 'Bölüm 3 – Özet', source: 'P1', quote: 'Processes, IPC' },
        { title: 'Chapter 2', source: 'P1', quote: 'Processes, IPC' },
        { title: 'Processes', source: 'P1', quote: 'Processes, IPC', wikiArticle: 'Process' },
        { title: 'Processes', source: 'P1', quote: 'Processes, IPC' },
        { title: 'Hallucinated', source: 'P1', quote: 'not inside source' }
    ], sources);
    assert.equal(parsedTopics.length, 1);
    assert.equal(parsedTopics[0].wikiArticle, 'Process');

    // 4. review() collects grounded topics for nonfiction only (ignores topics emitted for fiction).
    const mockRun = async () => JSON.stringify({
        map: { concepts: [{ title: 'Process', kind: 'kavram', summary: 'Tanım.', source: 'P1', quote: 'Processes, IPC' }], links: [], themes: [] },
        topics: [{ title: 'Processes', source: 'P1', quote: 'Processes, IPC', wikiArticle: 'Process' }]
    });
    const nfRes = await review({
        title: 'OS', sources, kind: 'nonfiction', course: 'OS & Networks',
        run: mockRun, cached: async (_d, fn) => fn(), report() {}, signal: new AbortController().signal
    });
    const ficRes = await review({
        title: 'HP1', sources, kind: 'fiction',
        run: mockRun, cached: async (_d, fn) => fn(), report() {}, signal: new AbortController().signal
    });
    assert.equal(nfRes.topics?.length, 1);
    assert.equal(ficRes.topics, undefined);

    // 5. Detailed courses first, then all supported general topics. Never pad an empty index with concepts.
    const index = buildTopicIndex([
        {
            id: 'b_os', title: 'OS Notes', kind: 'nonfiction', course: 'OS & Networks',
            topics: Array.from({ length: 7 }, (_, i) => ({ title: `OS Topic ${i + 1}`, source: 'P1' })),
            wikiGroups: [{ title: 'Kavramlar', articles: [{ title: 'OS Topic 1', paragraphs: [] }] }]
        },
        {
            id: 'b_rl', title: 'RL Notes', kind: 'nonfiction', course: 'RL',
            topics: [{ title: 'MDP', source: 'P1', wikiArticle: 'Markov Decision Process' }]
        },
        {
            id: 'b_gen', title: 'Sapiens', kind: 'nonfiction',
            topics: Array.from({ length: 8 }, (_, i) => ({ title: `Gen ${i + 1}`, source: 'P1' }))
        },
        {
            id: 'empty', kind: 'nonfiction', topics: [], notes: [{ title: 'Özet' }, { title: 'A map concept' }]
        },
        {
            id: 'b_fic', title: 'Harry Potter', kind: 'fiction', course: 'Fake Course',
            topics: [{ title: 'Secret Spoiler', source: 'P1' }],
            notes: [{ title: 'Harry', source: 'P1', text: 't', quote: 'q' }]
        }
    ]);
    assert.deepEqual(index.map(g => [g.title, g.isGeneral, g.items.length]), [
        ['OS & Networks', false, 7],
        ['RL', false, 1],
        ['Genel kültür', true, 8]
    ]);
    assert.equal(index[0].items[0].wikiArticle, 'OS Topic 1');
    assert.equal(index[1].items[0].wikiArticle, 'Markov Decision Process');
    assert.ok(!index.some(g => g.items.some(i => i.title === 'Secret Spoiler' || i.bookId === 'b_fic')));
});

test('library_map_versions seeds legacy maps, keeps snapshots without overwriting, supports list/get/delete and isolates users', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-map-versions-'));
    const { db, books } = openLibraryStore(dir);
    const { createAiWikiController } = require('./src/controllers/ai-wiki.controller');
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

    const b1 = { id: 'b1', userId: 'u1', title: 'Kitap 1', fileName: 'b1.pdf' };
    books.add(b1);
    fs.writeFileSync(path.join(dir, b1.fileName), 'pdf bytes');

    // Seed pre-existing legacy map row directly in library_maps (no rows yet in library_map_versions).
    const legacyGraph = {
        created: 1000,
        provider: 'gemini',
        model: 'gemini-4-neon-low',
        language: 'Türkçe',
        documents: [{
            id: 'b1', title: 'Kitap 1', pdf: true, kind: 'nonfiction', total: 1, read: 1, boundary: null,
            notes: [
                { title: 'Eski Soru', text: 'S', source: 'P1', quote: 'birinci', exercise: true },
                { title: 'İlk Kavram', text: 'İlk açıklama.', source: 'P1', quote: 'birinci' }
            ]
        }],
        groups: [{ title: 'Küme', books: [0] }],
        links: [],
        paths: [{ title: 'Eski Yol', steps: [] }]
    };
    db.prepare('INSERT INTO library_maps VALUES(?,?,?)').run(
        'u1',
        JSON.stringify({ status: 'ready', provider: 'gemini', model: 'gemini-4-neon-low', language: 'Türkçe' }),
        JSON.stringify(legacyGraph)
    );

    const services = {
        db, books, pdfPathFor: b => path.join(dir, b.fileName),
        textLayers: { editionOf: () => null, async request() { return { job: null }; } },
        textLayerJobs: { status: () => [] },
        pdfText: {
            async describePdf() { return { textLayer: 'native' }; },
            async eachPageText({ onPage }) {
                await onPage(1, 1, async () => [{ str: 'Birinci kanıt cümlesi ve ikinci kanıt cümlesi.' }]);
            }
        }
    };
    const lib = createLibraryWiki(services);

    // 1. listVersions seeds legacy snapshot immediately and strips exercise/paths on getVersion.
    const initial = lib.listVersions('u1');
    assert.equal(initial.length, 1);
    assert.equal(initial[0].created, 1000);
    assert.equal(initial[0].conceptCount, 1);
    assert.equal(initial[0].isCurrent, true);
    assert.deepEqual(lib.listVersions('u2'), []);
    assert.throws(() => lib.getVersion('u2', initial[0].id), { statusCode: 404 });

    const loadedInitial = lib.getVersion('u1', initial[0].id);
    assert.equal(loadedInitial.graph.paths, undefined);
    assert.deepEqual(loadedInitial.graph.documents[0].notes.map(n => n.title), ['İlk Kavram']);

    // 2. Running a new fullRebuild keeps BOTH old and new snapshots without overwriting!
    const run = async prompt => {
        const data = JSON.parse(prompt.split('\n').at(-1));
        if (Array.isArray(data)) return JSON.stringify({ groups: [{ title: 'Yeni Küme', books: ['B0'] }], links: [] });
        return JSON.stringify({
            wiki: { groups: [{ title: 'Kavramlar', articles: [{ title: 'İkinci', paragraphs: [{ text: 'Özet.', source: 'P1', quote: 'ikinci kanıt cümlesi' }] }] }] },
            map: { concepts: [{ title: 'İkinci Kavram', kind: 'kavram', summary: 'Yeni.', source: 'P1', quote: 'ikinci kanıt cümlesi' }], links: [], themes: [] },
            topics: [{ title: 'İkinci Konu', source: 'P1', quote: 'ikinci kanıt cümlesi' }]
        });
    };
    await lib.start('u1', {
        controller: new AbortController(),
        model: 'gemini-4-hydrogen-medium',
        scopes: [{ id: 'b1', kind: 'nonfiction', course: 'CS101' }],
        fullRebuild: true,
        run
    }).task;

    const afterRebuild = lib.listVersions('u1');
    assert.equal(afterRebuild.length, 2, 'previous and new map snapshots are both kept');
    assert.equal(afterRebuild[0].isCurrent, true);
    assert.equal(afterRebuild[0].model, 'gemini-4-hydrogen-medium');
    assert.equal(afterRebuild[1].id, initial[0].id);
    assert.equal(afterRebuild[1].isCurrent, false);

    // 3. Re-running with nothing changed (pure noop) does NOT spam duplicate versions.
    await lib.start('u1', {
        controller: new AbortController(),
        model: 'gemini-4-hydrogen-medium',
        scopes: [{ id: 'b1', kind: 'nonfiction', course: 'CS101' }],
        run
    }).task;
    assert.equal(lib.listVersions('u1').length, 2);

    // 4. Controller JSON contract matches REST spec.
    // Seed a unified Book Wiki (excluded from map graph wikiEntries) and verify topicIndex resolves wikiRef dynamically.
    db.prepare('INSERT OR REPLACE INTO reader_wikis (uid, book_id, scope, data) VALUES (?, ?, ?, ?)').run(
        'u1', 'b1', 'unified:b1',
        JSON.stringify({
            modular: true, unified: true, kind: 'nonfiction', language: 'Türkçe',
            books: [{ bookId: 'b1', title: 'Kitap 1', pdf: true, totalPages: 1 }],
            sources: { P1: { bookId: 'b1', pdf: true, page: 1, totalPages: 1, ratio: 1 } },
            groups: [{ title: 'Kavramlar', articles: [{ title: 'İkinci Konu', paragraphs: [{ text: 'Özet.', source: 'P1', quote: 'ikinci kanıt cümlesi' }] }] }]
        })
    );
    assert.deepEqual(lib.wikiEntries('u1'), [], 'unified wikis stay out of map graph wikiEntries to prevent duplicate nodes');
    const makeRes = () => ({ body: null, statusCode: 200, json(v) { this.body = v; return this; }, status(c) { this.statusCode = c; return this; } });
    const ctrl = createAiWikiController({
        coordinator: {}, piDriver: {}, wiki: null, library: lib,
        sendError(res, err) { res.status(err.statusCode || 500).json({ error: err.message }); }
    });
    const rList = makeRes();
    ctrl.listLibraryVersions({ user: { uid: 'u1' } }, rList);
    assert.equal(rList.body.versions.length, 2);
    const rGet = makeRes();
    ctrl.getLibraryVersion({ user: { uid: 'u1' }, params: { versionId: afterRebuild[0].id } }, rGet);
    assert.equal(rGet.body.version.graph.topicIndex[0].title, 'CS101');
    assert.deepEqual(rGet.body.version.graph.topicIndex[0].items[0].wikiRef, {
        bookId: 'b1', versionId: 'unified:b1', articleIndex: 0, articleTitle: 'İkinci Konu'
    });
    assert.deepEqual(lib.status('u1', lib.wikiEntries('u1')).graph.topicIndex[0].items[0].wikiRef, {
        bookId: 'b1', versionId: 'unified:b1', articleIndex: 0, articleTitle: 'İkinci Konu'
    });
    assert.ok(Array.isArray(rGet.body.version.wikiEntries));

    // 5. Deleting an older snapshot does NOT touch library_maps current graph.
    const rDelOld = makeRes();
    ctrl.deleteLibraryVersion({ user: { uid: 'u1' }, params: { versionId: initial[0].id } }, rDelOld);
    assert.equal(rDelOld.body.versions.length, 1);
    assert.equal(lib.status('u1').graph.model, 'gemini-4-hydrogen-medium');

    // 6. forget() clears library_map_versions cleanly.
    lib.forget('u1');
    assert.equal(db.prepare('select count(*) n from library_map_versions where uid = ?').get('u1').n, 0);

    // 7. Deleting the current snapshot when an older one exists rolls library_maps back cleanly.
    db.prepare('INSERT INTO library_maps VALUES(?,?,?)').run('u1', JSON.stringify({ status: 'ready', model: 'm2' }), JSON.stringify({ created: 2000, model: 'm2', documents: [], groups: [], links: [] }));
    db.prepare('INSERT INTO library_map_versions VALUES(?,?,?,?,?)').run('u1', '1000-old', 1000, JSON.stringify({ model: 'm1', bookCount: 0, conceptCount: 0, linkCount: 0 }), JSON.stringify({ created: 1000, model: 'm1', documents: [], groups: [], links: [] }));
    db.prepare('INSERT INTO library_map_versions VALUES(?,?,?,?,?)').run('u1', '2000-new', 2000, JSON.stringify({ model: 'm2', bookCount: 0, conceptCount: 0, linkCount: 0 }), JSON.stringify({ created: 2000, model: 'm2', documents: [], groups: [], links: [] }));
    const afterDelCurrent = lib.deleteVersion('u1', '2000-new');
    assert.equal(afterDelCurrent.length, 1);
    assert.equal(afterDelCurrent[0].id, '1000-old');
    assert.equal(afterDelCurrent[0].isCurrent, true);
    assert.equal(lib.status('u1').graph.model, 'm1');
});

/** A library whose map is laid down without a model: `put` stores one as a finished reading does. */
function setupReadings(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-readings-'));
    const { db, books } = openLibraryStore(dir);
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    db.prepare('INSERT INTO books (id, user_id, data) VALUES (?, ?, ?)').run('b1', 'u', JSON.stringify({ id: 'b1', userId: 'u', title: 'Kitap', fileName: 'b1.pdf' }));
    const lib = createLibraryWiki({ db, books, chatBooks: {} });
    lib.put = (uid, created, title) => {
        const groups = [{ title: 'Kavramlar', articles: [{ title, paragraphs: [{ text: title + ' anlatılır.', source: 'P1', quote: 'kanıt cümlesi' }] }] }];
        const graph = JSON.stringify({
            created, language: 'Türkçe', groups: [{ title: 'Tümü', books: [0] }], links: [],
            topicIndex: [{ title: 'Ders', items: [{ title, bookId: 'b1', source: 'P1' }] }],
            documents: [{ id: 'b1', title: 'Kitap', pdf: true, kind: 'nonfiction', notes: [], wikiGroups: groups, sourcePositions: { P1: { section: 0, length: 10, startChar: 0, totalChars: 10, ratio: 1 } } }]
        });
        db.prepare('INSERT OR REPLACE INTO library_maps VALUES (?, ?, ?)').run(uid, JSON.stringify({ status: 'ready' }), graph);
        lib.listVersions(uid);
        lib.ensureAtlasWikisSynced(uid);
    };
    return { db, lib, books };
}

test('a new reading leaves the wiki of the one before among the saved ones, and an earlier map leads to it', t => {
    const { db, lib, books } = setupReadings(t);
    const wiki = createWiki({ db, books });
    const saved = () => wiki.list('u').map(({ id, earlier }) => id + (earlier ? ' (earlier)' : ''));
    lib.put('u', 1000, 'Eski Konu'); lib.put('u', 1500, 'Eski Konu');
    assert.deepEqual(saved(), ['unified:b1'], 'the same wiki in a newer map is no new reading');
    lib.put('u', 2000, 'Yeni Konu');
    assert.deepEqual(saved(), ['unified:b1', 'unified:b1@1500 (earlier)']);
    const title = id => wiki.version('u', { id: 'b1' }, id).groups[0].articles[0].title;
    assert.deepEqual([title('unified:b1'), title('unified:b1@1500')], ['Yeni Konu', 'Eski Konu']);

    const [newest, before] = lib.listVersions('u');
    const { graph } = lib.getVersion('u', before.id);
    assert.equal(graph.documents[0].wikiId, 'unified:b1@1500');
    assert.equal(graph.topicIndex[0].items[0].wikiRef.versionId, 'unified:b1@1500');
    assert.equal(lib.getVersion('u', newest.id).graph.documents[0].wikiId, undefined);

    lib.deleteVersion('u', newest.id);
    assert.equal(title('unified:b1'), 'Eski Konu', 'the wiki goes back with the map');
    assert.deepEqual(saved(), ['unified:b1', 'unified:b1@2000 (earlier)'], 'and the newer one is kept');
});

test('synthesis auto-detects nonfiction courses into doc.autoCourse without clobbering manual overrides or fiction', async () => {
    const { buildTopicIndex, synthesizeIncremental } = require('./src/services/ai/wiki/library-agent.service');
    const { buildSynthesisPrompt } = require('./src/services/ai/wiki/prompts');

    const prompt = buildSynthesisPrompt({ inventory: [{ id: 'B0', title: 'Linux_All_Aug25.pdf', kind: 'nonfiction' }] });
    assert.match(prompt, /"courses"/);
    assert.ok(Array.isArray(JSON.parse(prompt.split('\n').at(-1))));

    const docs = [
        { id: 'linux', title: 'Linux_All_Aug25.pdf', kind: 'nonfiction', topics: [{ title: 'Processes', source: 'P1' }, { title: 'IPC', source: 'P2' }] },
        { id: 'net', title: 'CHAPTER 12 NETWORK PRIMER', kind: 'nonfiction', topics: [{ title: 'Sockets', source: 'P1' }] },
        { id: 'rl', title: 'RLbook2018.pdf', kind: 'nonfiction', course: 'Benim RL Dersim', topics: [{ title: 'MDP', source: 'P1' }] },
        { id: 'sap', title: 'Sapiens', kind: 'nonfiction', topics: [{ title: 'Tarım Devrimi', source: 'P1' }] },
        { id: 'hp', title: 'Harry Potter 1', kind: 'fiction', autoCourse: 'Asla Görünmemeli', topics: [{ title: 'Hogwarts', source: 'P1' }] }
    ];

    const synth = await synthesizeIncremental({
        prevGraph: null,
        documents: docs,
        language: 'Türkçe',
        run: async p => {
            const payload = JSON.parse(p.split('\n').at(-1));
            if (Array.isArray(payload)) {
                return JSON.stringify({
                    groups: [
                        { title: 'Sistem', books: ['B0', 'B1', 'B2'] },
                        { title: 'Genel', books: ['B3', 'B4'] }
                    ],
                    courses: [
                        { title: 'İşletim Sistemleri ve Ağlar', books: ['B0', 'B1'] },
                        { title: 'Yanlış RL', books: ['B2'] },
                        { title: 'Kurgu Hatası', books: ['B4'] }
                    ],
                    links: []
                });
            }
            return JSON.stringify({ links: [] });
        }
    });

    assert.deepEqual(synth.courses, [
        { title: 'İşletim Sistemleri ve Ağlar', books: [0, 1] },
        { title: 'Yanlış RL', books: [2] }
    ]);

    const autoByIdx = new Map();
    for (const c of synth.courses) for (const idx of c.books) autoByIdx.set(idx, c.title);
    docs.forEach((doc, idx) => {
        if (doc.kind !== 'nonfiction' || doc.course) delete doc.autoCourse;
        else if (autoByIdx.has(idx)) doc.autoCourse = autoByIdx.get(idx);
    });
    assert.equal(docs[0].autoCourse, 'İşletim Sistemleri ve Ağlar');
    assert.equal(docs[1].autoCourse, 'İşletim Sistemleri ve Ağlar');
    assert.equal(docs[2].course, 'Benim RL Dersim');
    assert.equal(docs[2].autoCourse, undefined);
    assert.equal(docs[3].autoCourse, undefined);
    assert.equal(docs[4].autoCourse, undefined);

    const index = buildTopicIndex(docs);
    assert.deepEqual(index.map(g => ({ title: g.title, isGeneral: g.isGeneral, items: g.items.map(i => i.title) })), [
        { title: 'İşletim Sistemleri ve Ağlar', isGeneral: false, items: ['Processes', 'IPC', 'Sockets'] },
        { title: 'Benim RL Dersim', isGeneral: false, items: ['MDP'] },
        { title: 'Genel kültür', isGeneral: true, items: ['Tarım Devrimi'] }
    ]);
});

test('map search puts what is named so before what only speaks of it', async () => {
    const { searchEntries } = await import('../reader-core/wiki-map-search.js');
    const entry = (id, title, keywords, links = 0, kind = 'note') => ({ id, title, keywords, kind, ownerBookIds: new Set([0]), links: new Map(Array.from({ length: links }, (_, i) => [100 + i, 'in'])) });
    const entries = [
        { ...entry(0, 'Fluffy Tales', '', 9, 'book') },
        entry(1, 'Nifflers', 'Fluffy Tales Hagrid shows fluffy black creatures.', 8),
        entry(2, 'Past Fluffy and into the Snare', 'Fluffy Tales They pass the dog.', 1),
        entry(3, 'Hagrid’s secret about Fluffy', 'Fluffy Tales Music.', 5),
        entry(4, 'Fluffy the Three-Headed Dog', 'Fluffy Tales It guards the trapdoor.', 1),
        entry(5, 'Imperius Curse', 'Fluffy Tales Control.', 1)
    ];
    const ids = query => searchEntries(entries, query).map(({ entry }) => entry.id);
    assert.deepEqual(ids('fluffy'), [0, 4, 3, 2, 1], 'the name first; a book’s own name does not make its concepts results');
    assert.deepEqual(ids('dog fluffy'), [4, 2], 'words in any order');
    assert.deepEqual(ids('imperius'), [5], 'a capital I is an i, not a Turkish ı');
    assert.equal(searchEntries(entries, 'fluffy').at(-1).named, false);
});

test('the strongest ties of the map leave no book alone and count neither themes nor ties within a book', async () => {
    const { bookTies, strongestTies, strongestFirst } = await import('../reader-core/wiki-map-ties.js');
    const entry = (id, kind, owners = []) => ({ id, kind, title: kind + id, links: new Map(), ownerBookIds: new Set(owners), relatedBookIds: new Set(owners) });
    const link = (a, b, type = 'out') => { a.links.set(b.id, type); b.links.set(a.id, type === 'out' ? 'in' : type); };
    const books = [0, 1, 2, 3].map(id => entry(id, 'book'));
    const notes = [0, 0, 1, 1, 2].map((owner, i) => entry(4 + i, 'note', [owner])), theme = entry(9, 'theme');
    link(books[0], books[1]); link(notes[0], notes[2]); link(notes[1], notes[3]);       // two ties between 0 and 1
    link(notes[2], notes[4], 'shared'); link(notes[0], notes[1], 'local');              // one between 1 and 2
    link(books[2], books[3]);                                                          // linked as a whole
    for (const book of books) link(theme, book);
    const entries = [...books, ...notes, theme], ties = bookTies(entries);
    assert.deepEqual([...ties].sort(), [['0:1', 2], ['1:2', 1], ['2:3', 1]]);
    assert.equal(bookTies(entries, { shared: false }).has('1:2'), false);
    const strongest = strongestTies(ties, books);
    assert.equal(strongest[0].key, '0:1');
    for (const { id } of books) assert.ok(strongest.some(tie => tie.from === id || tie.to === id));
    const edgeMeta = new Map([['0:8', { relation: 'explains' }]]);
    const order = strongestFirst(books[0], [books[2], books[1], notes[0], notes[4]], { ties, edgeMeta, isBridge: () => false });
    assert.deepEqual(order.map(n => n.id), [1, 2, 8, 4], 'the most tied book leads, a concept with a phrase comes before one without');
});

test('what a node is tied to gathers inside the stage, apart from each other and from the direction it comes from', async () => {
    const { ringSlots, assignSlots } = await import('../reader-core/wiki-map-canvas.js');
    for (const [width, height] of [[975, 627], [1500, 765], [319, 470]]) for (const count of [1, 2, 7, 25]) {
        const { slots, center } = ringSlots(width, height, count);
        assert.ok(slots.length >= Math.min(count, 7) && slots.length <= count);
        if (width > 900) assert.equal(slots.length, count);
        for (const [i, a] of slots.entries()) {
            assert.ok(a.x > 40 && a.x < width - 40 && a.y > 20 && a.y < height - 60, 'on the stage');
            for (const b of [center, ...slots.slice(i + 1)]) assert.ok(Math.abs(a.x - b.x) > 70 || Math.abs(a.y - b.y) > 36, `apart at ${width}, ${count}`);
        }
    }
    const { slots } = ringSlots(975, 627, 8), angles = slots.map(slot => slot.angle);
    assert.deepEqual(assignSlots([...angles].reverse(), slots).map(slot => slot.angle), [...angles].reverse());
    assert.equal(new Set(assignSlots([0, null, null, 1, 2, 3, null, -2], slots)).size, 8, 'each has a place of its own');
});
