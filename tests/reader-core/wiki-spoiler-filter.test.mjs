import test from 'node:test';
import assert from 'node:assert/strict';
import { seriesInfo, groupLibrarySeries } from '../../reader-core/wiki-sources.js';
import { normalizeBookCutoff, isWikiPosVisible, filterModularWiki, filterLibraryMapForSpoilers, filterWikiPage, composeSeriesPage, joinPages, seriesProgress, placeAtShare } from '../../reader-core/wiki-filter.js';
import { buildLibraryMapEntries, computeContextMaps, sliceGraphToContextMap, computeCrossMapLinks, buildStoryArcLanes, shortBookColumnTitle } from '../../reader-core/wiki-library.js';
import { isCrossBookBridge } from '../../reader-core/wiki-map.js';

test('seriesInfo detects titled volumes and rejects chapter/year false positives', () => {
    assert.deepEqual(seriesInfo("Harry Potter 1 - Harry Potter and the Sorcerer's Stone"), {
        series: 'Harry Potter', volume: 1, edition: ''
    });
    assert.deepEqual(seriesInfo('Harry Potter 5 - Zümrüdüanka Yoldaşlığı.epub'), {
        series: 'Harry Potter', volume: 5, edition: ''
    });
    assert.deepEqual(seriesInfo('Dune, Vol. 2: Dune Messiah'), {
        series: 'Dune', volume: 2, edition: ''
    });
    assert.deepEqual(seriesInfo('Mistborn Book 3'), {
        series: 'Mistborn', volume: 3, edition: ''
    });
    assert.equal(seriesInfo('Chapter 13 SOCKET'), null);
    assert.equal(seriesInfo('RLbook2018.pdf'), null);
});

test('groupLibrarySeries groups numbered books plus unnumbered sequels in reading order', () => {
    const books = [
        { id: 'hp6', title: 'Harry Potter 6 - Half-Blood Prince' },
        { id: 'hp1', title: "Harry Potter 1 - Sorcerer's Stone" },
        { id: 'hp8', title: 'Harry Potter and the Cursed Child' },
        { id: 'hp2', title: 'Harry Potter 2 - Chamber of Secrets' },
        { id: 'solo', title: 'Introduction to Algorithms' }
    ];
    const series = groupLibrarySeries(books);
    assert.equal(series.length, 1);
    assert.equal(series[0].name, 'Harry Potter');
    assert.deepEqual(series[0].books.map(b => b.bookId), ['hp1', 'hp2', 'hp6', 'hp8']);
});

test('EPUB intra-chapter sectionRatio prevents apples-to-oranges spoiler leak without totalPages', () => {
    // Reader is in Chapter 5 (section 4) at 30% scroll ratio inside Chapter 5.
    const book = {
        id: 'epub1',
        fileName: 'novel.epub',
        progress: 45,
        readerPosition: {
            chapterIndex: 4,
            globalPage: 300, // Phone reflowed screen page — must NOT override section math!
            scrollRatio: 0.30,
            locator: { section: 4, char: 1200, ratio: 0.30 }
        }
    };
    const cutoff = normalizeBookCutoff(book, { pdf: false });
    assert.equal(cutoff.section, 4);
    assert.equal(cutoff.sectionRatio, 0.30);

    // Earlier in Chapter 5 (20%) -> visible
    assert.equal(isWikiPosVisible({ pdf: false, section: 4, sectionChar: 800, sectionRatio: 0.20, ratio: 0.42 }, cutoff), true);
    // Later in Chapter 5 (80%) -> MUST be hidden even though whole-book ratio (0.44) < progress (0.45)!
    assert.equal(isWikiPosVisible({ pdf: false, section: 4, sectionChar: 3200, sectionRatio: 0.80, ratio: 0.44 }, cutoff), false);
    // Future Chapter 6 -> hidden
    assert.equal(isWikiPosVisible({ pdf: false, section: 5, sectionChar: 10, sectionRatio: 0.01, ratio: 0.50 }, cutoff), false);
});

test('legacy books.data without locator falls back safely to progress or chapterIndex', () => {
    const legacyEpub = { id: 'old', fileName: 'old.epub', progress: 25 };
    const cutoff = normalizeBookCutoff(legacyEpub);
    assert.equal(cutoff.unread, false);
    assert.equal(cutoff.wholeBookRatio, 0.25);
    assert.equal(isWikiPosVisible({ pdf: false, section: 1, ratio: 0.20 }, cutoff), true);
    assert.equal(isWikiPosVisible({ pdf: false, section: 4, ratio: 0.60 }, cutoff), false);

    const unreadEpub = { id: 'new', fileName: 'new.epub', progress: 0 };
    const unreadCutoff = normalizeBookCutoff(unreadEpub);
    assert.equal(unreadCutoff.unread, true);
    assert.equal(isWikiPosVisible({ pdf: false, section: 0, ratio: 0.01 }, unreadCutoff), false);
});

test('library wiki paragraphs and visual traits respect source IDs and unread cutoffs on older records', () => {
    const paragraphs = [
        { source: 'P1', text: 'First' },
        { source: 'P9', text: 'Later', visualTraits: ['red hood'], visualQuery: 'Traveler red hood' }
    ];
    const documents = [{ id: 'story', pdf: true, total: 10, kind: 'fiction', wikiGroups: [{ articles: [{ paragraphs }] }] }];
    const filtered = filterLibraryMapForSpoilers({ documents }, { story: { targetPage: 4 } });
    assert.deepEqual(filtered.graph.documents[0].wikiGroups[0].articles[0].paragraphs, [paragraphs[0]]);
    assert.doesNotMatch(JSON.stringify(filtered.graph), /red hood/);
    paragraphs.push({ text: 'No position', visualTraits: ['blue'] });
    const locked = filterLibraryMapForSpoilers({ documents }, { story: { unread: true } });
    assert.deepEqual(locked.graph.documents[0].wikiGroups, []);
    assert.equal(paragraphs.length, 3);
});

test('filterLibraryMapForSpoilers hides unread fiction concepts, future themes, and links with any unread endpoint while keeping nonfiction full', () => {
    const graph = {
        groups: [{ title: 'All', books: [0, 1, 2] }],
        documents: [
            {
                id: 'hp2', title: 'Harry Potter 2', kind: 'fiction', pdf: false,
                notes: [
                    { title: 'Diary Found', text: 'Found in bathroom', source: 'C10', quote: 'fifty-year-old diary', pos: { pdf: false, section: 9, sectionRatio: 0.2, ratio: 0.4 } },
                    { title: 'Basilisk Slain', text: 'End of book 2', source: 'C18', quote: 'sword of Gryffindor', pos: { pdf: false, section: 17, sectionRatio: 0.8, ratio: 0.95 } }
                ]
            },
            {
                id: 'hp6', title: 'Harry Potter 6', kind: 'fiction', pdf: false,
                notes: [
                    { title: 'Horcrux Secret', text: 'Seven-part soul', source: 'C23', quote: 'split the soul', pos: { pdf: false, section: 22, sectionRatio: 0.5, ratio: 0.8 } }
                ]
            },
            {
                id: 'algo', title: 'Algorithms', kind: 'nonfiction', study: true, pdf: true,
                notes: [
                    { title: 'Dynamic Programming', text: 'Optimal substructure', source: 'P350', quote: 'overlapping subproblems', pos: { pdf: true, page: 350, ratio: 0.9 } }
                ]
            }
        ],
        themes: [
            { title: 'Soul Division', summary: 'Horcruxes in HP6', refs: [{ book: 1, note: 0 }], books: [1] },
            { title: 'Hidden Artifacts', summary: 'Diary & DP', refs: [{ book: 0, note: 0 }, { book: 2, note: 0 }], books: [0, 2] },
            { title: 'A Diary With a Soul', summary: 'It holds a piece of a soul', refs: [{ book: 0, note: 0 }, { book: 1, note: 0 }], books: [0, 1] },
            { title: 'Souls Kept in Objects', summary: 'From diary to Horcrux', refs: [{ book: 0, note: 0 }, { book: 2, note: 0 }, { book: 1, note: 0 }], books: [0, 1, 2] }
        ],
        links: [
            // HP2 Diary (read) -> HP6 Horcrux (UNREAD): MUST be hidden so Book 6 twist does not leak!
            { from: { book: 0, note: 0 }, to: { book: 1, note: 0 }, relation: 'Örnek ve kuram', why: 'Diary turns out to be a Horcrux in Book 6.' },
            // HP2 Diary (read) -> Nonfiction Algorithms (exempt): MUST remain visible!
            { from: { book: 0, note: 0 }, to: { book: 2, note: 0 }, relation: 'Analoji', why: 'Stateful memory analogy.' }
        ],
        paths: []
    };

    const cutoffs = new Map([
        ['hp2', { pdf: false, unread: false, section: 12, sectionRatio: 0.5, wholeBookRatio: 0.55 }],
        ['hp6', { pdf: false, unread: true, section: -1, sectionRatio: 0, wholeBookRatio: 0 }],
        ['algo', { pdf: true, unread: true, targetPage: 0 }] // Nonfiction MUST ignore unread cutoff!
    ]);

    const { graph: filtered, hiddenNotes, hiddenLinks, hiddenThemes } = filterLibraryMapForSpoilers(graph, cutoffs);

    assert.deepEqual(filtered.documents[0].notes.map(n => n.title), ['Diary Found']);
    assert.deepEqual(filtered.documents[1].notes, []);
    assert.equal(filtered.documents[1].spoilerLocked, true);
    assert.deepEqual(filtered.documents[2].notes.map(n => n.title), ['Dynamic Programming']); // nonfiction exempt!
    assert.equal(hiddenNotes, 2);
    assert.equal(hiddenLinks, 1);
    assert.equal(filtered.links.length, 1);
    assert.equal(filtered.links[0].to.book, 2);
    assert.equal(hiddenThemes, 2); // HP6 is unread: 'Soul Division' has no step yet, 'A Diary With a Soul' a single one
    assert.deepEqual(filtered.themes.map(t => [t.title, t.summary, t.refs.length]), [
        ['Hidden Artifacts', 'Diary & DP', 2],
        ['Diary Found…', undefined, 2] // its own name and summary tell how the unread book ends the thread
    ]);
});

test('a written page shows only what rests on passages the reader has passed', () => {
    const refs = [1, 4, 9].map(section => ({ quote: 'alıntı ' + section, pos: { section } }));
    const page = {
        type: 'character', group: 'Kişiler', refs,
        quote: { text: 'Söz', by: 'Ron', refs: [2] },
        lead: [{ text: 'Harry’nin yol arkadaşıdır.', refs: [0] }, { text: 'Sonunda taşı bulur.', refs: [2] }],
        card: [{ label: 'Saçı', value: 'kızıl', refs: [0] }, { label: 'Görevi', value: 'sınıf başkanı', refs: [2] }],
        links: [{ to: 'Harry Potter', relation: 'arkadaşı', refs: [0] }, { to: 'Voldemort', relation: 'düşmanı', refs: [2] }],
        picture: { text: 'Kızıl saçlı bir çocuk', refs: [1] },
        sections: [
            { title: 'Trende', about: 'story', paragraphs: [{ text: 'Tanışırlar.', refs: [0, 1] }, { text: 'Bağları sonra sınanır.', refs: [1, 2] }] },
            { title: 'Satranç', about: 'story', paragraphs: [{ text: 'Kendini feda eder.', refs: [2] }, { text: 'Kaynağı bilinmeyen metin.', refs: [], pos: { section: 9 } }] }
        ]
    };
    const upTo = last => filterWikiPage(page, pos => pos.section <= last);
    const middle = upTo(4);
    assert.deepEqual(middle.lead.map(({ text }) => text), ['Harry’nin yol arkadaşıdır.']);
    assert.deepEqual([middle.quote, middle.picture.text, middle.card.length, middle.links.map(({ to }) => to)], [null, 'Kızıl saçlı bir çocuk', 1, ['Harry Potter']]);
    // One passage ahead of the reader hides the paragraph, and a heading with nothing under it goes too. A heading over
    // text that is still ahead could tell how it ends.
    assert.deepEqual(middle.sections.map(({ title, paragraphs }) => [title, paragraphs.map(({ text }) => text)]), [['Hikâyesi', ['Tanışırlar.']]]);
    assert.deepEqual([middle.type, middle.group, middle.refs], [page.type, page.group, refs], 'numbers of passages keep their meaning');
    assert.deepEqual(upTo(9), page);
    assert.deepEqual([upTo(0).lead, upTo(0).sections, upTo(0).picture], [[], [], null]);
});

test('across a series a page stands as the last finished volume left it, with what has come out since', () => {
    const at = section => ({ pdf: false, section, bookId: 'eski', volume: null });
    const written = (sections, parts) => ({ type: 'fare', group: 'Hayvanlar', language: 'Türkçe', quote: null, picture: null, lead: [], card: [], links: [], sections: [],
        refs: sections.map(section => ({ quote: 'satır ' + section, pos: at(section) })), ...parts });
    const one = written([1, 2], {
        lead: [{ text: 'Ron’un yaşlı faresidir.', refs: [0] }],
        card: [{ label: 'Sahibi', value: 'Ron', refs: [0] }, { label: 'Hâli', value: 'şişman', refs: [1] }],
        sections: [{ title: 'Uykucu fare', about: 'look', paragraphs: [{ text: 'Şişmandır.', refs: [0] }] }, { title: 'Trende', about: 'story', paragraphs: [{ text: 'Goyle’u ısırır.', refs: [1] }] }],
        links: [{ to: 'Ron Weasley', relation: 'sahibi', refs: [0] }]
    });
    const three = written([4, 19], {
        type: 'Animagus',
        lead: [{ text: 'Peter Pettigrew’un büründüğü faredir.', refs: [1] }, { text: 'Ron’un faresi sanılırdı.', refs: [], pos: at(19) }],
        card: [{ label: 'Hâli', value: 'zayıflamış', refs: [0] }, { label: 'Kimliği', value: 'Peter Pettigrew', refs: [1] }],
        sections: [{ title: 'Zayıflayan fare', about: 'look', paragraphs: [{ text: 'Tüyleri dökülmüştür.', refs: [1] }] },
            { title: 'Farenin gerçek yüzü', about: 'story', paragraphs: [{ text: 'Mısır’dan beri hastadır.', refs: [0] }, { text: 'İnsana dönüşür.', refs: [1] }] }],
        links: [{ to: 'Ron Weasley', relation: 'eski sahibi', refs: [1] }, { to: 'Peter Pettigrew', relation: 'gerçek kimliği', refs: [1] }]
    });
    const layers = [{ volume: 1, bookId: 'k1', page: one }, { volume: 2, bookId: 'k2', page: null, notes: [{ text: 'Kısa not.', quote: 'satır', pos: at(3) }] }, { volume: 3, bookId: 'k3', page: three }];
    const upTo = (volume, section) => composeSeriesPage(layers, pos => pos.volume < volume || (pos.volume === volume && pos.section <= section));
    const facts = page => page.card.map(({ label, value }) => `${label}: ${value}`);
    const told = page => page.sections.map(({ title, volume, paragraphs }) => [volume, title, paragraphs.length]);

    assert.equal(upTo(1, 0), null, 'nothing has been read of it');
    const first = upTo(1, 1);
    assert.deepEqual([first.type, first.lead.length, facts(first), told(first)], ['fare', 1, ['Sahibi: Ron'], [[1, 'Uykucu fare', 1]]]);

    // Inside the third volume: what stood after the second, the fact that has changed, and the part of the story read so far.
    const inside = upTo(3, 4);
    assert.deepEqual([inside.type, inside.lead[0].text, facts(inside)], ['fare', 'Ron’un yaşlı faresidir.', ['Sahibi: Ron', 'Hâli: zayıflamış']]);
    assert.deepEqual(told(inside), [[1, 'Uykucu fare', 1], [1, 'Trende', 1], [2, 'Notlar', 1], [3, 'Hikâyesi', 1]]);
    assert.deepEqual(inside.links.map(({ to, relation }) => [to, relation]), [['Ron Weasley', 'sahibi']]);
    assert.ok(!/Pettigrew|Animagus|gerçek yüzü/u.test(JSON.stringify({ ...inside, refs: null })), 'the turn of the third volume stays hidden');

    // Its end replaces how things stand; the story of the earlier volumes stays.
    const end = upTo(3, 19);
    assert.deepEqual([end.type, end.lead.length, facts(end)], ['Animagus', 2, ['Hâli: zayıflamış', 'Kimliği: Peter Pettigrew']]);
    assert.deepEqual(told(end), [[3, 'Zayıflayan fare', 1], [1, 'Trende', 1], [2, 'Notlar', 1], [3, 'Farenin gerçek yüzü', 2]]);
    assert.deepEqual(end.links.map(({ to, relation }) => [to, relation]), [['Ron Weasley', 'eski sahibi'], ['Peter Pettigrew', 'gerçek kimliği']]);
    // Every text still leads to its own line, now in the book of its volume.
    assert.deepEqual(end.sections[1].paragraphs[0].refs.map(i => [end.refs[i].quote, end.refs[i].pos.bookId, end.refs[i].pos.volume]), [['satır 2', 'k1', 1]]);
    assert.deepEqual(end.card[1].refs.map(i => end.refs[i].pos.section), [19]);
});

test('two pages of one subject in the same volume become one, and nothing is told twice', () => {
    const page = (title, places, { look, links = [] } = {}) => ({
        title, quote: null, picture: null, lead: [{ text: title + ' anlatılır.', refs: [0] }], card: [{ label: 'Adı', value: title, refs: [0] }], links: links.map(to => ({ to, relation: 'dostu', refs: [0] })),
        refs: places.map(section => ({ quote: 'satır ' + section, pos: { pdf: false, section, ratio: section / 20 } })),
        sections: [...(look ? [{ title: 'Görünüşü', about: 'look', paragraphs: [{ text: look, refs: [0] }] }] : []),
            ...places.map((section, i) => ({ title: `${section}. bölüm`, about: 'story', paragraphs: [{ text: 'Burada bir olay olur.', refs: [i] }] }))]
    });
    const long = page('Rubeus Hagrid', [3, 9, 15], { links: ['Aragog'] }), short = page('Hagrid', [9, 12], { look: 'İri yarıdır.', links: ['Aragog', 'Fang'] });
    assert.equal(joinPages([long]), long);
    const one = joinPages([short, long]);
    assert.deepEqual([one.title, one.lead.length, one.card.length], ['Rubeus Hagrid', 1, 1], 'the fuller page speaks');
    assert.deepEqual(one.sections.map(({ title }) => title), ['Görünüşü', '3. bölüm', '9. bölüm', '12. bölüm', '15. bölüm'], 'the other adds what it alone tells, in the order of the book');
    assert.deepEqual(one.links.map(({ to }) => to), ['Aragog', 'Fang']);
    for (const { title, paragraphs: [{ refs: [i] }] } of one.sections.slice(1)) assert.equal(one.refs[i].quote, 'satır ' + parseInt(title, 10));
    assert.deepEqual([long.refs.length, long.sections.length], [3, 3], 'the pages themselves stay as they are');
});

test('a subject of a series is drawn from its volumes, and its picture belongs to the newest one the reader knows', () => {
    const page = text => ({ refs: [{ quote: 'q', pos: { pdf: false, section: 1 } }], quote: null, picture: null, lead: [{ text, refs: [0] }], card: [], links: [], sections: [] });
    const noted = volume => ({ text: 'not', quote: 'q', source: 'C1', pos: { bookId: 'k' + volume, volume, pdf: false, section: 1, ratio: 0.1 } });
    const wiki = { modular: true, kind: 'fiction', books: [1, 2].map(volume => ({ bookId: 'k' + volume, volume })), groups: [{ title: 'Kişiler', articles: [{
        title: 'Hagrid', paragraphs: [noted(1), noted(2)],
        layers: [{ volume: 1, bookId: 'k1', title: 'Hagrid', page: page('bir'), picture: 5 }, { volume: 2, bookId: 'k2', title: 'Rubeus Hagrid', page: page('iki'), picture: 9 }]
    }] }] };
    const seen = filter => filterModularWiki(wiki, filter).groups[0].articles[0];
    const one = seen({ mode: 'fiction', volume: 1, bookId: 'k1', section: 3, sectionRatio: 1 });
    assert.deepEqual([one.page.lead[0].text, one.picture, one.home], ['bir', 5, { bookId: 'k1', volume: 1, title: 'Hagrid' }]);
    const both = seen({ mode: 'nonfiction' });
    assert.deepEqual([both.page.lead[0].text, both.picture, both.home.title, both.layers], ['iki', 9, 'Rubeus Hagrid', undefined]);
});

test('how far a series is read follows the reader’s word first, then where they went on', () => {
    const at = (progress, positionUpdatedAt = 1) => ({ fileName: 'b.epub', progress, chapterIndex: Math.floor(progress / 10), positionUpdatedAt });
    const fresh = { fileName: 'b.epub', progress: 0 }, read = finishedAt => ({ ...fresh, finishedAt });
    const progress = (...books) => { const { index, cutoff } = seriesProgress(books); return [index, !!cutoff.unlimited, !!cutoff.unread]; };
    assert.deepEqual(progress(fresh, fresh), [0, false, true], 'nothing is read');
    assert.deepEqual(progress(fresh, at(40), fresh), [1, false, false], 'whoever is in the second volume knows the first');
    assert.deepEqual(progress(read(5), read(5), read(5), fresh), [2, true, false]);
    // A place left open further on, from before they said so, gives nothing away; reading on from there does.
    assert.deepEqual(progress(read(5), read(5), at(40, 2), at(10, 2)), [1, true, false]);
    assert.deepEqual(progress(read(5), read(5), at(40, 9), at(10, 9)), [2, false, false]);
    assert.deepEqual(progress(read(5), at(100, 9), at(10, 9), fresh), [2, false, false], 'a finished volume leads on to the next');
    assert.equal(isWikiPosVisible({ section: 40, ratio: 1 }, normalizeBookCutoff({ ...at(20), finishedAt: 5 })), true);
});

test('a share of the way through a book follows the length of its chapters', () => {
    const source = (section, startChar, sectionLength) => ({ bookId: 'b', section, startChar, sectionLength, totalChars: 1000 });
    const sources = { C3: source(2, 400, 600), C1: source(0, 0, 100), C2: source(1, 100, 300), other: { ...source(0, 0, 1000), bookId: 'x' } };
    assert.deepEqual(placeAtShare(sources, 'b', 0.25), { section: 1, sectionRatio: 0.5 });
    assert.deepEqual(placeAtShare(sources, 'b', 0.7), { section: 2, sectionRatio: 0.5 }, 'not the third of three equal parts');
    assert.deepEqual(placeAtShare(sources, 'b', 0), { section: 0, sectionRatio: 0 });
    assert.equal(placeAtShare({ C1: { bookId: 'b', section: 0 } }, 'b', 0.5), null, 'an older wiki does not know the lengths');
});

test('filterModularWiki supports exact EPUB section/sectionRatio filtering', () => {
    const wiki = {
        modular: true,
        kind: 'fiction',
        books: [{ bookId: 'b1', title: 'Novel', pdf: false, totalPages: 100 }],
        groups: [{
            title: 'Characters',
            articles: [{
                title: 'Hero',
                firstPos: { bookId: 'b1', pdf: false, section: 0, sectionRatio: 0.1, ratio: 0.05 },
                paragraphs: [
                    { text: 'Early intro', source: 'C1', quote: 'intro', pos: { bookId: 'b1', pdf: false, section: 0, sectionRatio: 0.1, ratio: 0.05 } },
                    { text: 'Late chapter 1 twist', source: 'C1', quote: 'twist', pos: { bookId: 'b1', pdf: false, section: 0, sectionRatio: 0.9, ratio: 0.15 } }
                ]
            }]
        }]
    };
    const res = filterModularWiki(wiki, { mode: 'fiction', bookId: 'b1', section: 0, sectionRatio: 0.4 });
    assert.equal(res.groups[0].articles[0].paragraphs.length, 1);
    assert.equal(res.groups[0].articles[0].paragraphs[0].text, 'Early intro');
    assert.equal(res.hiddenParagraphs, 1);
});

test('computeContextMaps splits disconnected domains (e.g. Harry Potter vs History vs isolated book)', () => {
    const docs = [
        { id: 'hp1', title: 'Harry Potter 1 - Sorcerer Stone', notes: [{ title: 'Horcrux' }] },
        { id: 'hp2', title: 'Harry Potter 2 - Chamber of Secrets', notes: [{ title: 'Diary' }] },
        { id: 'hist1', title: 'Ottoman Empire History', notes: [{ title: 'Tanzimat' }] },
        { id: 'hist2', title: 'Modern Turkish History', notes: [{ title: 'Republic' }] },
        { id: 'cook', title: 'Sourdough Bread Guide', notes: [{ title: 'Starter' }] }
    ];
    const links = [
        { from: { book: 0, note: 0 }, to: { book: 1, note: 0 }, relation: 'foreshadows' },
        { from: { book: 2, note: 0 }, to: { book: 3, note: 0 }, relation: 'leads to' }
    ];
    const groups = [
        { title: 'Wizarding World', books: [0, 1] },
        { title: 'Tarih', books: [2, 3] },
        { title: 'Mutfak', books: [4] }
    ];

    const maps = computeContextMaps({ documents: docs, groups, links });
    assert.equal(maps.length, 3);
    assert.deepEqual(maps[0].bookIndices, [0, 1]);
    assert.equal(maps[0].title, 'Harry Potter');
    assert.deepEqual(maps[1].bookIndices, [2, 3]);
    assert.equal(maps[1].title, 'Tarih');
    assert.equal(maps[2].isolated, true);
    assert.deepEqual(maps[2].bookIndices, [4]);

    const historySlice = sliceGraphToContextMap({ documents: docs, groups, links, themes: [], paths: [] }, maps[1]);
    assert.equal(historySlice.documents.length, 2);
    assert.equal(historySlice.documents[0].id, 'hist1');
    assert.equal(historySlice.links.length, 1);
    assert.equal(historySlice.links[0].from.book, 0);
    assert.equal(historySlice.links[0].to.book, 1);
});

test('buildLibraryMapEntries assigns chronological reading order (1..N) to series books including unnumbered sequels', () => {
    const docs = [
        { id: 'hp5', title: 'Harry Potter 5 - Order of the Phoenix', notes: [] },
        { id: 'hp8', title: 'Harry Potter and the Cursed Child', notes: [] },
        { id: 'hp1', title: 'Harry Potter 1 - Sorcerer Stone', notes: [] },
        { id: 'hp2', title: 'Harry Potter 2 - Chamber of Secrets', notes: [] }
    ];
    const { entries } = buildLibraryMapEntries({ documents: docs, includeEntries: false });
    assert.equal(entries[2].order, 1); // HP 1
    assert.equal(entries[3].order, 2); // HP 2
    assert.equal(entries[0].order, 3); // HP 5 (3rd in provided subset)
    assert.equal(entries[1].order, 4); // Cursed Child (sequel at end)
});

test('the lanes keep the volumes of a series side by side in a library of several series', () => {
    const book = (id, title, category, seriesName, order) => ({ id, bookIndex: id, kind: 'book', title, category, ...(seriesName ? { seriesName, order } : {}) });
    const { columns } = buildStoryArcLanes({ entries: [
        book(0, 'Ring 2', 1, 'Ring', 2), book(1, 'Loose', 0), book(2, 'Kernel 1', 0, 'Kernel', 1),
        book(3, 'Ring 1', 1, 'Ring', 1), book(4, 'Kernel 2', 0, 'Kernel', 2), book(5, 'Ring 3', 2, 'Ring', 3), book(6, 'Other', 2)
    ] });
    assert.deepEqual(columns.map(c => c.fullTitle), ['Kernel 1', 'Kernel 2', 'Loose', 'Ring 1', 'Ring 2', 'Ring 3', 'Other']);
});

test('buildStoryArcLanes orders columns chronologically, uses authored themes, and IDF-clusters legacy links', () => {
    assert.equal(shortBookColumnTitle("Harry Potter 1 - Harry Potter and the Sorcerer's Stone", 'Harry Potter'), "Sorcerer's Stone");
    assert.equal(shortBookColumnTitle('Harry Potter and the Cursed Child', 'Harry Potter'), 'Cursed Child');

    const docs = [
        { id: 'b6', title: 'Harry Potter 6 - Half-Blood Prince', notes: [{ title: 'Hortkulukların sırrı ve yedi parçalı ruh' }, { title: 'Sahte madalyon ve R.A.B. notu' }] },
        { id: 'b2', title: 'Harry Potter 2 - Chamber of Secrets', notes: [{ title: 'Tom Riddle günlüğü' }, { title: 'Gryffindor kılıcı ve günlüğün yok edilmesi' }] },
        { id: 'b7', title: 'Harry Potter 7 - Deathly Hallows', notes: [{ title: 'Sahte kılıç ve Hortkuluk yok etme' }, { title: 'R.A.B. kimliği ve madalyon' }] }
    ];
    const links = [
        { from: { book: 1, note: 0 }, to: { book: 0, note: 0 }, relation: 'Örnek', why: 'Günlük bir Hortkuluk örneğidir.' },
        { from: { book: 1, note: 1 }, to: { book: 2, note: 0 }, relation: 'Yöntem', why: 'Kılıç Hortkuluk yok etme aracıdır.' },
        { from: { book: 0, note: 1 }, to: { book: 2, note: 1 }, relation: 'Devam', why: 'Sahte madalyon ve R.A.B. gizemi çözülür.' }
    ];
    const built = buildLibraryMapEntries({ documents: docs, links, includeEntries: true });

    // Legacy fallback (no authored themes): IDF clustering merges the 3 Horcrux/madalyon pairs cleanly,
    // and columns stay strictly in reading order (K2 -> K6 -> K7).
    const legacy = buildStoryArcLanes({ entries: built.entries, links, themes: [], resolveLinkNodeId: built.resolveLinkNodeId });
    assert.equal(legacy.authored, false);
    assert.deepEqual(legacy.columns.map(c => c.shortTitle), ['Chamber of Secrets', 'Half-Blood Prince', 'Deathly Hallows']);
    assert.ok(legacy.lanes.length >= 1 && legacy.lanes.length <= 2);
    for (const lane of legacy.lanes) {
        for (let i = 1; i < lane.stops.length; i++) {
            assert.ok(lane.stops[i].col >= lane.stops[i - 1].col, 'stops must be chronologically ordered by book column');
        }
    }

    // Authored themes path: respects explicit multi-book story arcs.
    const themes = [{ title: 'Hortkuluk Arayışı', summary: 'Yedi parçalı ruhun izi.', refs: [{ book: 1, note: 0 }, { book: 0, note: 0 }, { book: 2, note: 1 }], books: [1, 0, 2] }];
    const withThemes = buildLibraryMapEntries({ documents: docs, links, themes, includeEntries: true });
    const authored = buildStoryArcLanes({ entries: withThemes.entries, links, themes, resolveLinkNodeId: withThemes.resolveLinkNodeId });
    assert.equal(authored.authored, true);
    assert.equal(authored.lanes[0].title, 'Hortkuluk Arayışı');
    assert.deepEqual(authored.lanes[0].stops.map(s => s.col), [0, 1, 2]);
});

test('buildLibraryMapEntries wires intra-book localLinks with natural edgeMeta without misclassifying as cross-book bridges', () => {
    const docs = [
        {
            id: 'hp1',
            title: 'Harry Potter 1',
            notes: [
                { title: 'Albus Dumbledore', kind: 'akıl hocası', text: 'Okul müdürü.', source: 'C1', quote: 'Dumbledore' },
                { title: 'Harry Potter', kind: 'kahraman', text: 'Sağ kalan çocuk.', source: 'C1', quote: 'Harry Potter' }
            ],
            links: [
                { from: 0, to: 1, relation: 'öğretmen–öğrenci', why: 'Dumbledore Harry\'yi korur ve yönlendirir.' }
            ]
        }
    ];
    const { entries, edgeMeta, noteNodeIdByKey } = buildLibraryMapEntries({ documents: docs, links: [], includeEntries: true });
    const dId = noteNodeIdByKey.get('0:0');
    const hId = noteNodeIdByKey.get('0:1');
    assert.equal(entries[dId].links.get(hId), 'local');
    assert.equal(entries[hId].links.get(dId), 'local');
    const key = dId < hId ? `${dId}:${hId}` : `${hId}:${dId}`;
    assert.equal(edgeMeta.get(key)?.relation, 'öğretmen–öğrenci');
    assert.equal(isCrossBookBridge(entries[dId]), false, 'intra-book local link is not a cross-book bridge');
});

test('computeContextMaps honors authored domain/synthesis maps and computeCrossMapLinks builds cross-map jumps', () => {
    const docs = [
        { id: 'hp1', title: 'Harry Potter 1', notes: [{ title: 'Seçim ve Kader', text: 'Seçimlerimiz bizi belirler.' }] },
        { id: 'hp2', title: 'Harry Potter 2', notes: [{ title: 'Tom Riddle', text: 'Karanlık miras.' }] },
        { id: 'kant', title: 'Ahlak Metafiziği', notes: [{ title: 'Ödev Etiği', text: 'Özgür irade ve ödev.' }] }
    ];
    const fullGraph = {
        documents: docs,
        maps: [
            { title: 'Harry Potter Evreni', books: [0, 1] },
            { title: 'Etik ve Felsefe', books: [2] }
        ],
        links: [
            { from: { book: 0, note: 0 }, to: { book: 1, note: 0 }, relation: 'karşıtlık', why: 'İki farklı seçim.' },
            { from: { book: 0, note: 0 }, to: { book: 2, note: 0 }, relation: 'etik paralellik', why: 'Seçimin ahlaki değeri.' }
        ]
    };
    const contextMaps = computeContextMaps(fullGraph);
    assert.equal(contextMaps.length, 2);
    assert.deepEqual(contextMaps[0].bookIndices, [0, 1]);
    assert.deepEqual(contextMaps[1].bookIndices, [2]);

    const jumps = computeCrossMapLinks(fullGraph, contextMaps, contextMaps[0].id);
    assert.equal(jumps.length, 1);
    assert.equal(jumps[0].relation, 'etik paralellik');
    assert.equal(jumps[0].targetMap.title, 'Etik ve Felsefe');
    assert.equal(jumps[0].outBookId, 'kant');
    assert.equal(jumps[0].outNote, 0);
});

test('the volumes of a series stand on one map, however the model divided them', () => {
    const documents = ['Felsefe Taşı', 'Ahlak Metafiziği', 'Sırlar Odası', 'Azkaban Tutsağı'].map((title, i) => ({ id: 'b' + i, title, notes: [] }));
    const series = [{ name: 'Harry Potter', books: [{ bookId: 'b0', order: 1 }, { bookId: 'b2', order: 2 }, { bookId: 'b3', order: 3 }] }];
    const mapsOf = maps => computeContextMaps({ documents, series, maps }).map(({ title, bookIndices }) => [title, bookIndices]);
    const ethics = { title: 'Etik', books: [1] };
    assert.deepEqual(mapsOf([{ title: 'İlk yıl', books: [0] }, ethics, { title: 'Sırlar Odası', books: [2] }, { title: 'Azkaban', books: [3] }]),
        [['Harry Potter', [0, 2, 3]], ['Etik', [1]]]);
    // A volume left out joins the map of the others, which keeps its name; a map that binds a volume to another book stays.
    assert.deepEqual(mapsOf([{ title: 'Hogwarts', books: [0, 2] }, { title: 'Seçim ve ödev', books: [1, 3] }]),
        [['Hogwarts', [0, 2, 3]], ['Seçim ve ödev', [1, 3]]]);
});
