'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { review, synthesize, generateVisualMap } = require('./src/services/ai/wiki/library-agent.service');
const { wikiScope, parseModularWiki, tagEvidencePassages, excerptForPassage } = require('./src/services/ai/wiki/wiki.service');
const { WIKI_AGENT_SYSTEM_PROMPT, PROMPT_SCHEMA_VERSION } = require('./src/services/ai/wiki/prompts');
const { filterLibraryMapForSpoilers, filterModularWiki } = require('../reader-core/wiki-filter.js');

test('single-pass review extracts both modular wiki groups and independent map themes/concepts with accurate EPUB sectionRatio and language cache keys', async () => {
    const ch1Text = 'Harry found a fifty-year-old diary in Moaning Myrtle’s bathroom. Later he discovered the Chamber of Secrets.';
    const sources = [{
        id: 'C1',
        text: ch1Text,
        meta: {
            bookId: 'hp2',
            pdf: false,
            section: 0,
            sectionStartChar: 0,
            sectionLength: ch1Text.length,
            sectionRatio: 0,
            startChar: 0,
            totalChars: ch1Text.length * 4,
            totalPages: 100,
            ratio: 0
        }
    }];

    const cacheKeys = [];
    const seenPrompts = [];
    const mockRun = async prompt => {
        seenPrompts.push(prompt);
        const payload = JSON.parse(prompt.split('\n').at(-1));
        assert.equal(payload.evidence[0].id, 'C1');
        return JSON.stringify({
            wiki: {
                groups: [{
                    title: 'Objects',
                    articles: [{
                        title: 'Tom Riddle Diary',
                        paragraphs: [{
                            text: 'A blank fifty-year-old diary linked to [[Chamber of Secrets]].',
                            source: 'C1',
                            quote: 'fifty-year-old diary'
                        }]
                    }]
                }]
            },
            map: {
                themes: [{
                    title: 'Hidden Legacy and Memory',
                    summary: 'Preserved memories shape present events.',
                    source: 'C1',
                    quote: 'fifty-year-old diary'
                }],
                concepts: [{
                    title: 'Discovery of the Chamber of Secrets',
                    kind: 'event',
                    summary: 'Harry uncovers the hidden chamber.',
                    source: 'C1',
                    quote: 'discovered the Chamber of Secrets',
                    wikiArticle: 'Tom Riddle Diary'
                }]
            }
        });
    };

    const cached = async (key, compute) => {
        cacheKeys.push(key);
        return compute();
    };

    const trRes = await review({
        title: 'Harry Potter 2',
        sources,
        language: 'Türkçe',
        run: mockRun,
        cached,
        report() {},
        signal: new AbortController().signal
    });

    assert.equal(trRes.language, 'Türkçe');
    assert.equal(trRes.wikiGroups.length, 1);
    assert.equal(trRes.wikiGroups[0].articles[0].title, 'Tom Riddle Diary');
    assert.equal(trRes.themes.length, 1);
    assert.equal(trRes.themes[0].title, 'Hidden Legacy and Memory');
    assert.equal(trRes.notes.length, 1);
    assert.equal(trRes.notes[0].wikiArticle, 'Tom Riddle Diary');
    // Verify intra-chapter sectionRatio distinguishes earlier quote vs later quote in the same chapter!
    const diaryPos = trRes.wikiGroups[0].articles[0].paragraphs[0].pos;
    const chamberPos = trRes.notes[0].pos;
    assert.equal(diaryPos.section, 0);
    assert.ok(diaryPos.sectionRatio < chamberPos.sectionRatio, 'later quote in same chapter has larger sectionRatio');
    assert.match(seenPrompts[0], /STRICTLY MANDATORY.*in Türkçe/);

    const enRes = await review({
        title: 'Harry Potter 2',
        sources,
        language: 'English',
        run: mockRun,
        cached,
        report() {},
        signal: new AbortController().signal
    });
    assert.equal(enRes.language, 'English');
    assert.match(seenPrompts[1], /STRICTLY MANDATORY.*in English/);
    assert.notEqual(cacheKeys[0], cacheKeys[1], 'switching language MUST invalidate chunk cache digest');

    // Verify wikiScope key also changes with language
    const book = { id: 'hp2', title: 'Harry Potter 2 - Chamber of Secrets', fileName: 'hp2.epub' };
    const sTr = wikiScope(book, { modular: true, language: 'Türkçe' });
    const sEn = wikiScope(book, { modular: true, language: 'English' });
    assert.notEqual(sTr.key, sEn.key);
    for (const prompt of [WIKI_AGENT_SYSTEM_PROMPT, ...seenPrompts]) {
        assert.doesNotMatch(prompt, /araç veya internet kullanma|Türkçe ve doğrudan yanıt ver/);
    }
});

test('both wiki paths keep visual evidence on its own paragraph and cannot leak later traits into a filtered map', async () => {
    const sources = ['Bir yolcu geldi.', 'Yolcunun kızıl saçları ve gri ceketi vardı.'].map((text, i) => ({
        id: 'P' + (i + 1), text, meta: { pdf: true, bookId: 'b', page: i + 1, totalPages: 2 }
    }));
    const article = { title: 'Yolcu', paragraphs: [
        { text: 'Yolcu gelir.', source: 'P1', quote: sources[0].text, visualTraits: ['gri ceket'], visualQuery: 'uydurma' },
        { text: 'Yolcu kızıl saçlıdır ve gri bir ceket giyer.', source: 'P2', quote: sources[1].text,
            visualTraits: ['kızıl saçları', 'mavi', null, 'gri ceketi', 'gri ceketi'], visualQuery: 'https://invalid.example/' },
        { text: 'Hayal.', source: 'P1', quote: 'Mor ayakkabılar', visualTraits: ['Mor'] }
    ] };
    const wiki = { kind: 'fiction', groups: [{ title: 'Kişiler', articles: [article] }] };
    const standalone = parseModularWiki(JSON.stringify(wiki), sources);
    const doc = await review({
        title: 'Öykü', kind: 'fiction', sources, run: async () => JSON.stringify({ wiki, map: {} }),
        cached: (_key, compute) => compute(), report() {}, signal: new AbortController().signal
    });
    assert.deepEqual(doc.wikiGroups, standalone.groups);
    const [first, second, hallucination] = standalone.groups[0].articles[0].paragraphs;
    assert.equal(hallucination, undefined);
    assert.equal(first.visualTraits, undefined);
    assert.equal(first.visualQuery, undefined);
    assert.deepEqual(second.visualTraits, ['kızıl saçları', 'gri ceketi']);
    assert.equal(second.visualQuery, 'Yolcu kızıl saçları gri ceketi');
    assert.equal(second.pos.page, 2);
    const early = filterModularWiki({ ...standalone, modular: true }, { page: 1 });
    assert.deepEqual(early.groups[0].articles[0].paragraphs, [first]);
    const graph = { documents: [{ ...doc, id: 'b', pdf: true, kind: 'fiction' }] };
    const filtered = filterLibraryMapForSpoilers(graph, { b: { targetPage: 1 } });
    assert.deepEqual(filtered.graph.documents[0].wikiGroups, early.groups);
    assert.doesNotMatch(JSON.stringify(filtered.graph), /kızıl|gri ceketi|visualQuery/);
    assert.equal(graph.documents[0].wikiGroups[0].articles[0].paragraphs.length, 2);
});

test('synthesis parses overarching cross-book themes and series groupings alongside links', async () => {
    const documents = [
        {
            id: 'hp2', title: 'Harry Potter 2 - Chamber of Secrets',
            themes: [{ title: 'Soul Division' }],
            notes: [{ title: 'Tom Riddle Diary', text: 'Blank diary', source: 'C10', quote: 'blank diary' }]
        },
        {
            id: 'hp6', title: 'Harry Potter 6 - Half-Blood Prince',
            themes: [{ title: 'Soul Division' }],
            notes: [{ title: 'Horcrux Secret', text: 'Seven-part soul', source: 'C23', quote: 'seven-part soul' }]
        }
    ];
    const graph = await synthesize(documents, async () => JSON.stringify({
        groups: [{ title: 'Hogwarts', books: ['B0', 'B1'] }],
        series: [{ name: 'Harry Potter', books: [{ book: 'B0', order: 2 }, { book: 'B1', order: 6 }] }],
        themes: [{ title: 'Soul Division & Immortality', summary: 'Spanning Book 2 to Book 6.', refs: ['B0N0', 'B1N0'] }],
        editionPairs: [],
        links: [{ from: 'B0N0', to: 'B1N0', relation: 'Foreshadowing', why: 'The diary in Book 2 is revealed as a Horcrux in Book 6.' }]
    }));
    assert.equal(graph.paths, undefined, 'study paths are omitted from synthesized graph');

    assert.equal(graph.themes.length, 1);
    assert.equal(graph.themes[0].title, 'Soul Division & Immortality');
    assert.deepEqual(graph.themes[0].books, [0, 1]);
    assert.equal(graph.series.length, 1);
    assert.equal(graph.series[0].name, 'Harry Potter');
    assert.deepEqual(graph.series[0].books.map(b => b.bookId), ['hp2', 'hp6']);
});

test('review accepts unconstrained free-form kinds and intra-book natural links; generateVisualMap filters spoilers server-side and enforces CSP', async () => {
    const text = 'Albus Dumbledore guided Harry Potter at Hogwarts, while the Horcrux bound Harry to Voldemort.';
    const sources = [{
        id: 'C1',
        text,
        meta: { bookId: 'hp6', pdf: false, section: 0, sectionStartChar: 0, sectionLength: text.length, sectionRatio: 0, startChar: 0, totalChars: text.length, totalPages: 50, ratio: 0 }
    }];
    const reviewed = await review({
        title: 'Harry Potter 6',
        sources,
        language: 'Türkçe',
        run: async () => JSON.stringify({
            wiki: { groups: [] },
            map: {
                concepts: [
                    { title: 'Albus Dumbledore', kind: 'akıl hocası', summary: 'Yol gösterici.', source: 'C1', quote: 'Albus Dumbledore guided Harry Potter' },
                    { title: 'Harry Potter', kind: 'taşıyıcı', summary: 'Bağlı kahraman.', source: 'C1', quote: 'Horcrux bound Harry to Voldemort' }
                ],
                links: [
                    { from: 'Albus Dumbledore', to: 'Harry Potter', relation: 'öğretmen–öğrenci', why: 'Dumbledore Harry\'ye rehberlik eder.' }
                ],
                themes: []
            }
        }),
        cached: async (_k, fn) => fn(),
        report() {},
        signal: new AbortController().signal
    });

    assert.equal(reviewed.notes[0].kind, 'akıl hocası');
    assert.equal(reviewed.links.length, 1);
    assert.equal(reviewed.links[0].relation, 'öğretmen–öğrenci');
    assert.equal(reviewed.links[0].from, 0);
    assert.equal(reviewed.links[0].to, 1);

    // Server-side spoiler filtering + CSP sandbox enforcement in generateVisualMap
    const graph = {
        language: 'Türkçe',
        documents: [{
            id: 'hp6',
            title: 'Harry Potter 6',
            kind: 'fiction',
            pdf: true,
            total: 100,
            notes: [
                { title: 'Erken Sahne', text: 'Başlangıç.', source: 'P5', quote: 'early', pos: { pdf: true, page: 5 } },
                { title: 'Büyük Sürpriz', text: 'Final.', source: 'P95', quote: 'late', pos: { pdf: true, page: 95 } }
            ],
            links: [{ from: 0, to: 1, relation: 'öncül', why: 'Finalle bağlanır.' }]
        }],
        links: [],
        themes: []
    };
    let capturedPrompt = '';
    const visual = await generateVisualMap({
        graph,
        bookIds: ['hp6'],
        cutoffs: { hp6: { pdf: true, targetPage: 20, totalPages: 100 } },
        language: 'Türkçe',
        run: async prompt => {
            capturedPrompt = prompt;
            return JSON.stringify({
                title: 'Güvenli Görsel',
                html: '<!DOCTYPE html><html><head><title>x</title></head><body><svg viewBox="0 0 400 200"><text>Erken Sahne</text></svg></body></html>'
            });
        }
    });
    assert.ok(capturedPrompt.includes('Erken Sahne'));
    assert.ok(!capturedPrompt.includes('Büyük Sürpriz'), 'future spoilers must be stripped BEFORE visual prompt');
    assert.match(visual.html, /Content-Security-Policy/i);
    assert.match(visual.html, /default-src 'none'/i);
});

test('passage tags omit model quotes, restore canonical source IDs, real excerpts, accurate offsets and scoped visualTraits', async () => {
    const p1 = 'First paragraph introduces the quiet railway station at dusk.';
    const p2 = 'Second paragraph introduces a stranger wearing a crimson scarf and carrying a brass compass.';
    const chText = p1 + '\n\n' + p2;
    const sources = [{
        id: 'C1',
        text: chText,
        meta: {
            bookId: 'bk1',
            pdf: false,
            section: 0,
            sectionStartChar: 0,
            sectionLength: chText.length,
            sectionRatio: 0,
            startChar: 0,
            totalChars: chText.length * 2,
            totalPages: 40,
            ratio: 0
        }
    }];

    let seenPayload = null;
    let seenPrompt = '';
    const res = await review({
        title: 'Night Train',
        kind: 'nonfiction',
        sources,
        language: 'Türkçe',
        cached: async (_k, compute) => compute(),
        report() {},
        signal: new AbortController().signal,
        run: async prompt => {
            seenPrompt ||= prompt;
            seenPayload ||= JSON.parse(prompt.split('\n').at(-1));
            return JSON.stringify({
                wiki: {
                    groups: [{
                        title: 'Kişiler',
                        articles: [{
                            title: 'Yabancı', character: 'male',
                            paragraphs: [
                                { text: 'İstasyon görünür.', source: '[C1#1]', visualTraits: ['crimson scarf'] },
                                { text: 'Yabancı gelir.', source: 'C1#2', visualTraits: ['crimson scarf', 'brass compass', 'invented hat'],
                                    personaTraits: ['a stranger', 'cruel laugh'] },
                                { text: 'Uydurma etiket.', source: 'C1#99' }
                            ]
                        }]
                    }]
                },
                map: {
                    concepts: [
                        { title: 'İstasyon', kind: 'mekân', summary: 'Akşam istasyonu.', source: 'C1#1' },
                        { title: 'Pusula', kind: 'nesne', summary: 'Pirinç pusula.', source: 'C1#2' }
                    ],
                    themes: [{ title: 'Yolculuk', summary: 'İstasyonla başlar.', source: 'C1#1' }]
                },
                topics: [{ title: 'Demiryolu', source: 'C1#1' }]
            });
        }
    });

    assert.equal(PROMPT_SCHEMA_VERSION, 'v9-character-voice');
    assert.match(seenPrompt, /OMIT "quote"/);
    assert.equal(seenPayload.evidence[0].text, `[C1#1] ${p1}\n[C1#2] ${p2}`);

    const paras = res.wikiGroups[0].articles[0].paragraphs;
    assert.equal(paras.length, 2, 'invalid tag C1#99 must be rejected');
    assert.equal(paras[0].source, 'C1');
    assert.equal(paras[0].quote, p1);
    assert.equal(paras[0].visualTraits, undefined, 'trait from C1#2 must not leak onto C1#1');
    assert.equal(paras[1].source, 'C1');
    assert.equal(paras[1].quote, p2);
    assert.deepEqual(paras[1].visualTraits, ['crimson scarf', 'brass compass']);
    assert.deepEqual(paras[1].personaTraits, ['a stranger'], 'a persona phrase that is not in the passage is dropped');
    assert.equal(res.wikiGroups[0].articles[0].character, 'male');
    assert.ok(paras[0].pos.sectionRatio < paras[1].pos.sectionRatio);
    assert.equal(res.notes[0].source, 'C1');
    assert.equal(res.notes[0].quote, p1);
    assert.equal(res.themes[0].source, 'C1');
    assert.equal(res.themes[0].quote, p1);
    assert.equal(res.topics[0].source, 'C1');
    assert.equal(res.topics[0].quote, p1);

    // Modular single-book wiki path shares the exact same tag helper
    const tagged = tagEvidencePassages([{ id: 'B0_P1', text: p1 + '\n' + p2, meta: { pdf: true, bookId: 'b', page: 1, totalPages: 2 } }]);
    const standalone = parseModularWiki(JSON.stringify({
        kind: 'fiction',
        groups: [{ title: 'Kişiler', articles: [{ title: 'Yabancı', paragraphs: [{ text: 'Geldi.', source: 'B0_P1#2', visualTraits: ['crimson scarf'] }] }] }]
    }), [{ id: 'B0_P1', text: p1 + '\n' + p2, meta: { pdf: true, bookId: 'b', page: 1, totalPages: 2 } }], { tagIndex: tagged.index });
    assert.equal(standalone.groups[0].articles[0].paragraphs[0].source, 'B0_P1');
    assert.equal(standalone.groups[0].articles[0].paragraphs[0].quote, p2);
    assert.deepEqual(standalone.groups[0].articles[0].paragraphs[0].visualTraits, ['crimson scarf']);

    // Long passage excerpt keeps verified visualTrait visible inside the clipped quote
    const longPassage = 'Beginning '.repeat(28) + 'silver monocle gleaming softly' + ' ending'.repeat(12);
    const clipped = excerptForPassage(longPassage, ['silver monocle'], 160);
    assert.ok(clipped.length <= 162);
    assert.ok(clipped.includes('silver monocle'));
});

test('an entry written into the list before it is put where its kind belongs, and nothing is dropped unheard', () => {
    const text = n => `Bekçi ${n}. gece feneri yaktı ve adaya bakan pencereyi kapattı.`;
    const { evidence, index } = tagEvidencePassages([1, 2, 3].map(n => ({ id: 'P' + n, text: text(n), meta: { pdf: true, page: n, totalPages: 3 } })));
    const par = n => `{"text":"${n}. gece yandı.","source":"P${n}#1"}`;
    // "Kişiler" is not closed before "Yerler", and "Bekçi" not before "Kaptan".
    const raw = `{"groups":[{"title":"Kişiler","articles":[{"title":"Bekçi","character":"male","paragraphs":[${par(1)},{"title":"Kaptan","paragraphs":[${par(2)}]}]},`
        + `{"title":"Yerler","articles":[{"title":"Ada","paragraphs":[${par(3)}]}]}]}`;
    assert.deepEqual(parseModularWiki(raw, evidence, { kindHint: 'fiction', tagIndex: index }).groups.map(g => [g.title, g.articles.map(a => [a.title, a.paragraphs.length])]),
        [['Kişiler', [['Bekçi', 1], ['Kaptan', 1]]], ['Yerler', [['Ada', 1]]]]);
});
