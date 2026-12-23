'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('./src/config/database');
const { createWikiModel } = require('./src/models/wiki.model');
const { createWikiPageModel } = require('./src/models/wiki-page.model');
const { createWikiPages } = require('./src/services/ai/wiki/wiki-pages.service');
const { createSeriesWikis } = require('./src/services/ai/wiki/series-wiki.service');
const { writePages, readPages } = require('./src/services/ai/wiki/page-writer.service');
const { PAGE_VERSION } = require('./src/services/ai/wiki/prompts');
const { placeSources } = require('./src/services/ai/wiki/wiki.service');
const { createCanvas } = require('@napi-rs/canvas');

// A small book of three chapters; every paragraph is one passage.
const CHAPTERS = [
    ['Edda Marsh kept the lamp of Grey Holm. She was tall and stooped, with short white hair.',
        'One night a ship broke on the rocks, and Edda carried the boy Tobias up the stair.'],
    ['Tobias ate at her table for a week. “Mind the wick,” said Edda, and gave him the brass lantern.',
        'His mother came at last from the mainland. She wept when she saw the boy.'],
    ['Edda told Tobias that she had put out the lamp herself on the night of the wreck.']
];
const PARTS = CHAPTERS.map((paragraphs, i) => ({ id: 'C' + (i + 1), text: paragraphs.join('\n\n') }));
const sources = () => placeSources(PARTS, { bookId: 'lamp', pdf: false }).sources;
const note = (chapter, quote, text = quote) => ({
    text, quote, source: 'C' + (chapter + 1),
    pos: { pdf: false, bookId: 'lamp', section: chapter, sectionChar: PARTS[chapter].text.indexOf(quote), ratio: chapter / 3 }
});
const GROUPS = [{
    title: 'Bölüm 1 kişileri',
    articles: [
        { title: 'Edda Marsh', character: 'female', paragraphs: [note(0, 'Edda Marsh kept the lamp'), note(2, 'put out the lamp herself')] },
        { title: 'Tobias', character: 'male', paragraphs: [note(0, 'the boy Tobias')] }
    ]
}, { title: 'Eşyalar', articles: [{ title: 'Pirinç fener', paragraphs: [note(1, 'the brass lantern')] }] }];
const NAMES = JSON.stringify({
    names: { 0: ['Edda', 'Marsh'], 1: ['Tobias'], 2: ['lantern'] }, describing: { beings: ['tall', 'hair'], things: ['brass'] },
    groups: [{ title: 'Kişiler', subjects: [0, 1] }, { title: 'Nesneler', subjects: [2] }]
});

/** The number a passage carries in this prompt. */
const numberOf = (prompt, words) => {
    const { passages } = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"title"')));
    const line = passages.flatMap(({ text }) => text.split('\n')).find(entry => entry.includes(words));
    return line && /^\[(\d+)\]/u.exec(line)[1];
};
const subjectsIn = prompt => JSON.parse(prompt.split('\n').find(line => line.startsWith('{"title"'))).subjects;
const pageOf = {
    'Edda Marsh': n => ['@type fener bekçisi', `@quote “Mind the wick,” said Edda [${n('Mind the wick')}]`, '@by Edda Marsh',
        `@lead Edda Marsh, Grey Holm’un fenerine bakar. [${n('kept the lamp')}] Kaza gecesi feneri kendisi söndürmüştür. [${n('put out')}]`,
        `@fact Saç | kısa ve beyaz [${n('tall and stooped')}]`, '@look Fenerin başındaki kadın', `Uzun boylu ve kamburdur. [${n('tall and stooped')}]`,
        '@personality Az söz', `“Mind the wick,” der ve feneri uzatır. [${n('Mind the wick')}]`,
        '@story Kaza gecesi', `Tobias’ı merdivenlerden yukarı taşır. [${n('ship broke')}]`, `Feneri kendisinin söndürdüğünü Tobias’a anlatır. [${n('put out')}]`,
        `@link koruduğu çocuk | Tobias [${n('ship broke')}]`, `@link eşyası | Lantern [${n('Mind the wick')}]`, '@link yaşadığı ada | Grey Holm [101]',
        `@picture Uzun, kambur, beyaz saçlı bir kadın. [${n('tall and stooped')}]`],
    Tobias: n => ['@type kazazede çocuk', `@quote I never saw the sea again. [${n('ship broke')}]`, `@lead Tobias kazadan sağ çıkar. [${n('ship broke')}]`,
        `@fact Yaş | çocuk [${n('ship broke')}]`, '@story Kurtuluş', `Edda onu kayalıklardan alır. [${n('ship broke')}]`,
        `@link annesi | Edda Marsh [${n('His mother came')}]`, `@link armağanı | Pirinç fener [${n('Mind the wick')}]`],
    'Pirinç fener': n => ['@type fener', `@lead Edda’nın Tobias’a verdiği fenerdir. [${n('Mind the wick')}]`, `@fact Malzeme | pirinç [${n('Mind the wick')}]`,
        '@look Pirinç gövde', `Pirinçten yapılmıştır. [${n('Mind the wick')}]`, `@link sahibi | Tobias [${n('Mind the wick')}]`]
};
const answer = prompt => [...subjectsIn(prompt).flatMap(({ id, title }) => ['@page ' + id, ...pageOf[title](words => numberOf(prompt, words))]), '@end'].join('\n');

/** A model that answers as `pageOf` says; `calls` holds what it was asked. */
function model({ write = answer } = {}) {
    const calls = [];
    return {
        calls,
        async run(prompt, meta) {
            calls.push(prompt);
            if (prompt.startsWith('Below are the subjects')) return NAMES;
            const text = await write(prompt, meta);
            for (let more = text; ;) {
                const next = meta.followUp?.(more);
                if (!next) return more;
                calls.push(next);
                more = await write(next, meta, prompt);
            }
        }
    };
}
async function written(options = {}) {
    const pages = new Map(), moved = new Map(), cache = new Map(), { run, calls } = options.model || model();
    const result = await writePages({
        title: 'The Lamp', groups: GROUPS, sources: sources(), language: 'Türkçe', run,
        cached: async (key, compute) => { if (!cache.has(key)) cache.set(key, await compute()); return structuredClone(cache.get(key)); },
        save: (title, page) => pages.set(title, page), amend: (title, { group }) => moved.set(title, group), ...options
    });
    return { result, pages, moved, cache, calls };
}

test('a page is read line by line, each sentence of the introduction with its own passages', () => {
    const [page, second, ...none] = readPages([
        '```', '@page 0', '@type bekçi', '@lead Birinci cümle. [101] İkinci cümle [102, 104].', 'Üçüncü cümle. [105]', '@fact Saç | **beyaz** [101]', '@fact boş satır',
        '@story Kaza', 'İlk paragraf [101-103].', '@endsection', 'Sonraki paragraf. [104]', '@link dost | Tobias [101]', '@link ada: Grey Holm [101]',
        '@page 1', '@lead Kısa. [101]', 'goblinler | bankanın işletmecileri [101]', 'P(A | B) için koşul gerekir. [102]', '@end', 'Not: bitti.', '```'
    ].join('\n'));
    assert.deepEqual(page.lead, [{ text: 'Birinci cümle.', refs: ['101'] }, { text: 'İkinci cümle.', refs: ['102', ' 104'] }, { text: 'Üçüncü cümle.', refs: ['105'] }]);
    assert.deepEqual(page.card, [{ label: 'Saç', value: 'beyaz', refs: ['101'] }]);
    assert.deepEqual(page.sections, [{ title: 'Kaza', about: 'story', paragraphs: [{ text: 'İlk paragraf.', refs: ['101-103'] }, { text: 'Sonraki paragraf.', refs: ['104'] }] }]);
    assert.deepEqual(page.links.map(({ relation, to }) => [relation, to]), [['dost', 'Tobias'], ['ada', 'Grey Holm']]);
    // A pair that lost its tag is no prose; it is left out, and asked for again as missing.
    assert.deepEqual([second.lead.map(({ text }) => text), none.length], [['Kısa.', 'P(A | B) için koşul gerekir.'], 0]);
});

test('a source named in words is not read out, and its numbers still count', () => {
    const [{ lead, card, sections }] = readPages([
        '@page 0', '@lead Kurtadam olarak yaşar. [before] Tonks’la evlidir. [101] Oğlu olur. [102–104]', '@fact Tür | Kurtadam [before]', '@fact Köpeği | Fang [1]', '@fact İlk öge | `argv[0]` [104]',
        '@story Duruşma', 'Suçlamalardan aklanır. [noted, 129, 130]', '`argv[0]` ve [[Fang]] kalır [105].', '@end'
    ].join('\n'));
    assert.deepEqual(lead.map(({ text, refs }) => [text, refs]), [['Kurtadam olarak yaşar. Tonks’la evlidir.', ['101']], ['Oğlu olur.', ['102–104']]]);
    assert.deepEqual(card.map(({ value, refs }) => [value, refs.length]), [['Kurtadam', 0], ['Fang', 0], ['`argv[0]`', 1]]);
    assert.deepEqual(sections[0].paragraphs.map(({ text, refs }) => [text, refs.map(Number)]), [['Suçlamalardan aklanır.', [129, 130]], ['`argv[0]` ve [[Fang]] kalır.', [105]]]);
});

test('what an answer says again when it is asked for more stands once', () => {
    const page = ['@page 0', '@lead Birinci cümle. [101] İkinci cümle. [102]', '@fact Saç | beyaz [101]', '@story Kaza', 'İlk paragraf. [101]'];
    const [{ lead, card, links, sections }, ...none] = readPages([...page, '', ...page, 'Sonraki paragraf. [103]', '@lead Birinci cümle. [101]', '@link dost | Tobias [101]', '@look Kaza', 'İlk paragraf. [101]', '@end'].join('\n'));
    assert.deepEqual([lead.map(({ text }) => text), card.length, links.length, none.length], [['Birinci cümle.', 'İkinci cümle.'], 1, 1, 0]);
    assert.deepEqual(sections.map(({ about, title, paragraphs }) => [about, title, paragraphs.map(({ text }) => text)]),
        [['story', 'Kaza', ['İlk paragraf.', 'Sonraki paragraf.']], ['look', 'Kaza', ['İlk paragraf.']]]);
});

test('every text of a page leads to its place in the book and names the other subjects', async () => {
    const { result, pages } = await written();
    assert.deepEqual(result, { written: 3, missing: 0 });
    const edda = pages.get('Edda Marsh'), at = ({ refs }) => refs.map(i => edda.refs[i].pos.section);
    assert.deepEqual([edda.type, edda.language, edda.version, edda.group], ['fener bekçisi', 'Türkçe', PAGE_VERSION, 'Kişiler']);
    assert.deepEqual(edda.lead.map(at), [[0], [2]], 'the sentence that gives the secret away stands on its own');
    assert.ok(edda.refs[edda.card[0].refs[0]].quote.includes('short white hair'));
    assert.deepEqual(edda.sections.map(({ about }) => about), ['look', 'personality', 'story']);
    assert.ok(edda.sections[2].paragraphs[0].text.startsWith('[[Tobias]]’ı'));
    assert.ok(!edda.sections[2].paragraphs[1].text.includes('[['), 'a subject is linked where the page first names it');
    // What the book does not print is no quotation, and of "…," said Edda only what is said remains.
    assert.deepEqual([edda.quote.text, edda.quote.by, at(edda.quote)], ['Mind the wick', 'Edda Marsh', [1]]);
    assert.equal(pages.get('Tobias').quote, null);
});

test('names of code lead to their page as they stand, a line of a program stays as it is', async () => {
    const at = quote => ({ ...note(0, 'Edda Marsh kept'), quote });
    const { pages } = await written({
        groups: [{ title: 'Çağrılar', articles: [{ title: 'fork', paragraphs: [at('x')] }, { title: 'Süreç', paragraphs: [at('y')] }] }],
        run: async prompt => (prompt.startsWith('Below are the subjects')
            ? JSON.stringify({ names: { 0: ['fork'], 1: ['process'] }, describing: { beings: [], things: [] }, groups: [{ title: 'Süreçler', subjects: [0, 1] }] })
            : ['@page 0', '@type `sistem çağrısı`', '@lead Yeni bir `süreç` oluşturur. [101]', '@fact Biçimi | `fork()` [101]', '@section `fork` nasıl çalışır', 'İki kez döner. [101]',
                '@link oluşturduğu | `Süreç` [101]', '@page 1', '@lead `if (fork() == 0)` satırında çocuk ayrılır, `fork()` çağrısı ikisine de döner. [101]', '@end'].join('\n'))
    });
    const fork = pages.get('fork');
    assert.deepEqual([fork.type, fork.lead[0].text, fork.card[0].value, fork.sections[0].title, fork.links[0].to],
        ['sistem çağrısı', 'Yeni bir [[Süreç|süreç]] oluşturur.', '`fork()`', 'fork nasıl çalışır', 'Süreç']);
    assert.equal(pages.get('Süreç').lead[0].text, '`if (fork() == 0)` satırında çocuk ayrılır, [[fork|fork()]] çağrısı ikisine de döner.');
});

test('a short name stands for whom the text has called by their full name', async () => {
    const at = quote => ({ ...note(0, 'Edda Marsh kept'), quote }), names = ['Edda Marsh', 'Edda Holm', 'Tobias', 'Edda ve Tobias'];
    const { pages } = await written({
        groups: [{ title: 'Kişiler', articles: names.map(title => ({ title, character: 'other', paragraphs: [at(title)] })) }],
        // The model gives the short name to one of the two alone.
        run: async prompt => (prompt.startsWith('Below are the subjects')
            ? JSON.stringify({ names: { 0: ['Edda Marsh'], 1: ['Edda Holm', 'Edda'], 2: ['Tobias'], 3: [] }, describing: { beings: [], things: [] }, groups: [{ title: 'Kişiler', subjects: [0, 1, 2, 3] }] })
            : ['@page 0', '@lead Edda feneri bekler. [101]', '@page 1', '@lead Edda adaya gelir. [101]',
                '@page 2', '@lead Tobias’ı Edda Marsh kurtarır, sonra Edda uyur. [101]', '@fact Dostu | Edda [101]',
                '@page 3', '@lead İkisi adada yaşar: Edda feneri bekler. [101]', '@end'].join('\n'))
    });
    assert.equal(pages.get('Edda Marsh').lead[0].text, 'Edda feneri bekler.', 'on a page of her own she is meant herself');
    assert.equal(pages.get('Tobias').lead[0].text, 'Tobias’ı [[Edda Marsh]] kurtarır, sonra Edda uyur.');
    assert.equal(pages.get('Tobias').card[0].value, '[[Edda Holm|Edda]]', 'where nobody is named in full the name goes to its owner');
    assert.equal(pages.get('Edda ve Tobias').lead[0].text, 'İkisi adada yaşar: [[Edda Holm|Edda]] feneri bekler.');
});

test('a tie leads to a subject of the wiki or names somebody without a page, and to a person only where the book names them', async () => {
    const { pages } = await written();
    const ties = title => pages.get(title).links.map(({ relation, to, outside }) => relation + ' → ' + to + (outside ? ' (sayfasız)' : ''));
    assert.deepEqual(ties('Edda Marsh'), ['koruduğu çocuk → Tobias', 'eşyası → Pirinç fener', 'yaşadığı ada → Grey Holm (sayfasız)']);
    // The passage speaks of a mother the list does not hold; its neighbours name Edda, a page further on they do not.
    const far = structuredClone(CHAPTERS);
    far[1].splice(1, 1, 'The storm went on.', 'Nobody spoke for a while.', 'His mother came at last from the mainland.', 'She wept when she saw the boy.', 'The boat left at noon.');
    const { sources: apart } = placeSources(far.map((paragraphs, i) => ({ id: 'C' + (i + 1), text: paragraphs.join('\n\n') })), { bookId: 'lamp', pdf: false });
    const groups = structuredClone(GROUPS);
    groups[0].articles[1].paragraphs.push({ ...note(1, 'Tobias ate'), quote: 'His mother came', pos: { ...note(1, 'Tobias ate').pos, sectionChar: far[1].join('\n\n').indexOf('His mother') } });
    const wrong = await written({ groups, sources: apart });
    assert.deepEqual(wrong.pages.get('Tobias').links.map(({ to }) => to), ['Pirinç fener']);
});

test('what an answer leaves out or breaks off is asked for in the same conversation', async () => {
    const whole = new Map();
    const { calls, pages, result } = await written({
        model: model({
            write(prompt, meta, first) {
                if (!first) {
                    const lines = answer(prompt).split('\n');
                    whole.set(meta, lines);
                    // Without its introduction, and broken off in the middle of a line, before the ties.
                    const cut = lines.findIndex(line => line.startsWith('@link'));
                    return [...lines.slice(0, cut).filter(line => !line.startsWith('@lead')), lines[cut].slice(0, 9)].join('\n');
                }
                const lines = whole.get(meta);
                if (prompt.startsWith('Your answer broke off')) return '@page 0\n' + lines.filter(line => line.startsWith('@picture')).join('\n') + '\n@end';
                assert.match(prompt, /^Still missing: the @lead of @page 0, .*the @link lines of @page 0/u);
                // A model may go straight to the lines it was asked for, without naming their page again.
                return lines.filter(line => /^@(?:lead|link|page|end)/u.test(line)).slice(1).join('\n');
            }
        })
    });
    assert.deepEqual(result, { written: 3, missing: 0 });
    assert.ok(calls.some(prompt => prompt.startsWith('Your answer broke off')));
    assert.deepEqual(pages.get('Edda Marsh').links.map(({ to }) => to), ['Tobias', 'Pirinç fener', 'Grey Holm']);
    assert.ok([...pages.values()].every(page => page.lead.length), 'every page has its introduction');
});

test('a job that goes on asks nothing twice, and a page written before only takes its new heading', async () => {
    const { cache } = await written();
    const again = await written({
        cached: async (key, compute) => (cache.has(key) ? structuredClone(cache.get(key)) : compute()), skip: title => title === 'Tobias'
    });
    assert.deepEqual([again.result, [...again.pages.keys()].includes('Tobias'), again.moved.get('Tobias')], [{ written: 2, missing: 0 }, false, 'Kişiler']);
    assert.ok(!again.calls.some(prompt => prompt.startsWith('Below are the subjects')));
});

test('a later volume goes on from the pages of the ones before', async () => {
    const lines = ['Edda lit the lamp of Grey Holm.', 'Old Edda climbed the stair.', 'The sea was calm.'];
    const before = (title, extra, titles = [title]) => ({ title, titles, character: 'female', group: 'Kişiler', page: {
        lead: [{ text: title + ' [[Grey Holm|adada]] yaşar.', refs: [0] }], card: [{ label: 'Yaş', value: '60', refs: [0] }],
        sections: [{ title: 'Görünüş', about: 'look', paragraphs: [{ text: 'Uzundur.', refs: [0] }] }, { title: 'Fırtına', about: 'story', paragraphs: [{ text: 'Eski olay.', refs: [1] }] }],
        refs: lines.map(quote => ({ quote, pos: {} })), ...extra
    } });
    const asked = [], amended = new Map();
    const { pages } = await written({
        // The lantern is taken for a person who has an entry of their own in this volume; a stranger shares no name with anybody.
        earlier: [before('Yaşlı Edda'), before('Tobias'), before('Kaptan', { refs: [{ quote: 'The captain slept.', pos: {} }, { quote: 'The captain woke.', pos: {} }] })],
        run: async (prompt, meta) => {
            asked.push(prompt);
            if (prompt.startsWith('Below are the subjects')) return JSON.stringify({ ...JSON.parse(NAMES), same: { 0: 'Yaşlı Edda', 2: 'Tobias' } });
            return model().run(prompt, meta);
        }
    });
    assert.deepEqual(JSON.parse(asked[0].split('\n').at(-1)).earlier, { titles: ['Yaşlı Edda', 'Tobias', 'Kaptan'], headings: ['Kişiler'] });
    const subjects = new Map(asked.slice(1).flatMap(subjectsIn).map(subject => [subject.title, subject]));
    assert.deepEqual(subjects.get('Edda Marsh').before, { lead: 'Yaşlı Edda adada yaşar.', facts: ['Yaş | 60'], look: 'Uzundur.' }, 'the old story is not told again');
    assert.deepEqual([subjects.get('Tobias').before.lead, subjects.get('Pirinç fener').before], ['Tobias adada yaşar.', undefined]);
    assert.deepEqual([...pages].map(([title, { continues }]) => [title, continues]).sort(), [['Edda Marsh', 'Yaşlı Edda'], ['Pirinç fener', undefined], ['Tobias', undefined]]);

    // Another name alone is not enough: the lines under the entry have to use a name of the subject.
    const stranger = await written({
        earlier: [before('Kaptan', { refs: [{ quote: 'The captain slept.', pos: {} }, { quote: 'The captain woke.', pos: {} }] })], skip: title => title === 'Tobias',
        amend: (title, change) => amended.set(title, change),
        run: async (prompt, meta) => (prompt.startsWith('Below are the subjects') ? JSON.stringify({ ...JSON.parse(NAMES), same: { 0: 'Kaptan' } }) : model().run(prompt, meta))
    });
    assert.equal(stranger.pages.get('Edda Marsh').continues, undefined);
    assert.deepEqual(amended.get('Tobias'), { group: 'Kişiler' });

    // Nobody has to say it where an entry has borne the title before, or where the title is a part of only one person's name.
    const goesOn = async (...earlier) => (await written({ earlier })).pages.get('Tobias').continues;
    const boy = title => before(title, { refs: ['Tobias ate at her table.', 'The boy Tobias slept.'].map(quote => ({ quote, pos: {} })) });
    assert.equal(await goesOn(before('Kazazede çocuk', {}, ['Kazazede çocuk', 'Tobias'])), 'Kazazede çocuk');
    assert.equal(await goesOn(boy('Tobias Hale')), 'Tobias Hale');
    assert.equal(await goesOn(boy('Tobias Hale'), boy('Kaptan Tobias')), undefined, 'two people bear that name');
    assert.equal(await goesOn({ ...boy('Tobias Feneri'), character: null }), undefined, 'a person does not go on from a thing');
    assert.equal(await goesOn(boy('Edda ve Tobias')), undefined, 'nor from a page about two');
    assert.equal(await goesOn(before('Tobias Hale')), undefined, 'the lines under the entry do not know him');
});

test('a subject that the headings leave out stands where its like stand', async () => {
    const headed = async groups => new Map([...(await written({
        run: async (prompt, meta) => (prompt.startsWith('Below are the subjects') ? JSON.stringify({ ...JSON.parse(NAMES), groups }) : model().run(prompt, meta))
    })).pages].map(([title, { group }]) => [title, group]));
    assert.deepEqual([...await headed([{ title: 'Kişiler', subjects: [0] }])].sort(), [['Edda Marsh', 'Kişiler'], ['Pirinç fener', 'Eşyalar'], ['Tobias', 'Kişiler']]);
});

test('the book itself gets a page from what was noted about it', async () => {
    let own = null, asked = '';
    const notes = [note(0, 'Edda Marsh kept the lamp', 'Edda feneri bekler.'), note(2, 'put out the lamp herself', 'Feneri kendisi söndürmüştür.')].map(item => ({ title: 'Edda Marsh', ...item }));
    const { result } = await written({
        skip: () => true, own: { notes, author: 'Marsh, E.', before: [{ title: 'Grey Holm ve Fırtına', author: 'E. Marsh' }], save: page => { own = page; } },
        run: async prompt => {
            if (prompt.startsWith('Below are the subjects')) return NAMES;
            asked = prompt;
            return ['@title Fener', '@author E. Marsh', '@year 1997', '@lead Edda Marsh bir fenere bakar.[101] Adada yalnızdır.', '', '@story', 'Fener sönüyor', 'Edda Marsh feneri kendisi söndürür.[101,102]', '@end',
                '@story Son', 'Bunu Tobias’a anlatır.[102]'].join('\n');
        }
    });
    assert.deepEqual(result, { written: 1, missing: 0 });
    assert.ok(asked.includes('[101] Edda Marsh: Edda feneri bekler.') && asked.includes('"author":"Marsh, E."'));
    assert.ok(asked.includes('"before":[{"title":"Grey Holm ve Fırtına","author":"E. Marsh"}]'), 'the volumes of a series are called alike');
    assert.deepEqual([own.name, own.author, own.year, own.version], ['Fener', 'E. Marsh', '1997', PAGE_VERSION]);
    assert.deepEqual(own.sections.map(({ title, paragraphs }) => [title, paragraphs[0].text, paragraphs[0].refs.map(i => own.refs[i].pos.section)]),
        [['Fener sönüyor', 'Edda Marsh feneri kendisi söndürür.', [0, 2]], ['Son', 'Bunu [[Tobias]]’a anlatır.', [2]]]);
    assert.equal(own.lead[0].text, '[[Edda Marsh]] bir fenere bakar.');
    assert.deepEqual(own.lead[1].pos, notes[1].pos, 'a sentence without a source waits for the end');
});

test('a used-up account stops the work; any other failure only leaves its pages missing', async () => {
    const failing = statusCode => model({ write() { throw Object.assign(new Error('olmadı'), { statusCode }); } });
    await assert.rejects(written({ model: failing(429) }), { statusCode: 429 });
    assert.deepEqual((await written({ model: failing(502) })).result, { written: 0, missing: 3 });
});

function library(t, { kind = 'fiction', books: wikiBooks = [{ bookId: 'lamp' }] } = {}) {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    const book = { id: 'lamp', userId: 'reader', title: 'The Lamp', fileName: 'lamp.epub' };
    db.prepare('INSERT INTO books (id, user_id, data) VALUES (?, ?, ?)').run(book.id, book.userId, JSON.stringify(book));
    createWikiModel(db).upsert('reader', 'lamp', 'unified:lamp', JSON.stringify({ modular: true, unified: true, kind, language: 'Türkçe', books: wikiBooks, groups: GROUPS }));
    const sections = PARTS.map(({ text }) => ({ text }));
    const books = { get: id => (id === 'lamp' ? book : null), forUser: uid => (uid === 'reader' ? [book] : []) };
    const pages = createWikiPages({ db, books, chatBooks: { loadSections: async () => ({ sections }), authorOf: async () => '' }, seriesWikis: createSeriesWikis({ db, books }) });
    const wanted = [{ bookId: 'lamp', versionId: 'unified:lamp' }];
    const write = (run, signal = new AbortController().signal) => pages.write('reader', wanted, { run, concurrency: 1, stamp: 'test', signal });
    return { db, pages, wanted, write, model: createWikiPageModel(db) };
}

test('whoever stands beside everyone is described by their own sentence, however much was noted about them', async () => {
    const own = 'Nobody looked twice at the ferry that year. Mara had copper hair and one grey eye.';
    const filler = 'The river was high after the rains, the rope creaked in its iron ring, and the lamp on the far bank burned until the bell of the mill had counted the last hour of the night.';
    const passengers = Array.from({ length: 60 }, (_, i) =>
        `Passenger ${i} was tall, thin and pale, with black hair, green eyes and a long red beard. “Where to?” asked Mara. ${filler}`);
    const text = [...passengers.slice(0, 31), own, ...passengers.slice(31)].join('\n\n');
    const { sources: parts } = placeSources([{ id: 'C1', text }], { bookId: 'ferry', pdf: false });
    const noted = i => ({ text: 'Mara bir yolcuyu karşıya geçirir.', quote: `Passenger ${i} was tall`, source: 'C1',
        pos: { pdf: false, bookId: 'ferry', section: 0, sectionChar: text.indexOf(`Passenger ${i} was`), ratio: 0 } });
    let asked = '';
    const read = async count => {
        await writePages({
            title: 'The Ferry', language: 'Türkçe', sources: parts, cached: (hash, compute) => compute(), save() {},
            groups: [{ title: 'Kişiler', articles: [{ title: 'Mara', character: 'female', paragraphs: Array.from({ length: count }, (_, i) => noted(i * 2)) }] }],
            run: async prompt => {
                if (prompt.startsWith('Below are the subjects')) return JSON.stringify({ names: { 0: ['Mara'] },
                    describing: { beings: ['hair', 'eye', 'eyes', 'beard', 'tall', 'thin', 'pale', 'black', 'green', 'long', 'red', 'copper', 'grey'], things: ['rope', 'iron', 'bank'] }, groups: [] });
                asked = prompt;
                return '@page 0\n@lead Mara kayıkçıdır. [101]\n@end';
            }
        });
        return asked;
    };
    assert.ok(numberOf(await read(1), 'Passenger 0 was') && !numberOf(asked, 'Passenger 45 was'), 'the page rests on a choice, not on the whole book');
    assert.ok(numberOf(asked, 'Mara had copper hair'));
    assert.ok(numberOf(await read(28), 'Mara had copper hair'), 'notes do not crowd the description out');
});

test('the pages of a book are written once, and what is missing stays on record', async t => {
    const { pages, wanted, write, model: saved } = library(t);
    assert.equal(pages.open('reader', wanted).length, 1);
    assert.equal(pages.open('somebody', wanted).length, 0, 'another account has no such book');
    await write(model({ write() { throw Object.assign(new Error('olmadı'), { statusCode: 502 }); } }).run);
    assert.deepEqual(pages.status('reader'), { running: false, bookId: 'lamp', title: 'The Lamp', missing: 3 });
    await write(model().run);
    assert.equal(pages.status('reader'), null);
    assert.equal(pages.open('reader', wanted).length, 0);
    assert.equal(saved.pages('reader', 'lamp').size, 3);
});

test('entries written one by one leave the others alone, and pay for the names once', async t => {
    const { pages, wanted: [book], model: saved } = library(t), { run, calls } = model({ write: prompt => answer(prompt) });
    const one = title => pages.open('reader', [{ ...book, titles: [title] }]);
    const write = wanted => pages.write('reader', wanted, { run, concurrency: 1, stamp: 'test', signal: new AbortController().signal });
    await write(one('Tobias'));
    assert.deepEqual([[...saved.pages('reader', 'lamp').keys()], pages.status('reader')], [['tobias'], null]);
    assert.deepEqual([one('tobias'), one('Kimse')], [[], []], 'nothing is left to write of it, and nobody writes about a stranger');
    await write(one('Edda Marsh'));
    assert.equal(calls.filter(prompt => prompt.startsWith('Below are the subjects')).length, 1);
    assert.equal(saved.pages('reader', 'lamp').size, 2);
    const both = pages.open('reader', [{ ...book, titles: ['Pirinç fener'] }, book]);
    assert.deepEqual(both, [book], 'the whole wiki takes in what was asked for by itself');
});

test('an entry of a later volume does not ask for the names again when the volumes before got a page', async () => {
    const cache = new Map(), asked = [];
    const cached = async (key, compute) => { if (!cache.has(key)) cache.set(key, await compute()); return structuredClone(cache.get(key)); };
    const before = group => [{ title: 'Kaptan', titles: ['Kaptan'], group, character: null, page: null }];
    const write = (title, group, single) => written({
        cached, single, earlier: before(group), skip: other => other !== title,
        run: (prompt, meta) => { if (prompt.startsWith('Below are the subjects')) asked.push(title); return model().run(prompt, meta); }
    });
    await write('Tobias', '', true);
    await write('Edda Marsh', 'Kişiler', true);
    assert.deepEqual(asked, ['Tobias']);
    await write('Pirinç fener', 'Kişiler', false);
    assert.deepEqual(asked, ['Tobias', 'Pirinç fener'], 'the writing of everything asks with all there is by now');
});

test('while pages are written, the time left covers every page that is missing', async t => {
    const { pages, write } = library(t);
    const told = [], { run } = model();
    await write(async (prompt, meta) => {
        told.push(pages.status('reader').timeLeft);
        await new Promise(resolve => setTimeout(resolve, 20));
        const text = await run(prompt, meta);
        assert.equal(meta.pages, undefined, 'the count is not handed to the model');
        return text;
    });
    assert.deepEqual(told[0], { ms: null, ocr: false }, 'nothing is foretold before the first pages');
    assert.equal(pages.status('reader'), null);
});

test('a wiki across volumes has no pages', t => {
    const { pages, wanted } = library(t, { books: [{ bookId: 'lamp' }, { bookId: 'lamp2' }] });
    assert.equal(pages.open('reader', wanted).length, 0);
});

test('the common wiki of a series holds what the reader has read, and only names the volumes after that', t => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    const shelf = [1, 2, 3].map(n => ({ id: 'v' + n, userId: 'reader', title: `Grey Holm, Vol. ${n}`, fileName: `v${n}.epub` }));
    for (const book of shelf) db.prepare('INSERT INTO books (id, user_id, data) VALUES (?, ?, ?)').run(book.id, book.userId, JSON.stringify(book));
    const wikis = createWikiModel(db), pageModel = createWikiPageModel(db);
    const series = createSeriesWikis({ db, books: { get: id => shelf.find(book => book.id === id), forUser: uid => shelf.filter(book => book.userId === uid) } });
    const pos = (bookId, section) => ({ pdf: false, bookId, section, ratio: section / 10 });
    const volume = (bookId, entries) => {
        wikis.upsert('reader', bookId, 'unified:' + bookId, JSON.stringify({
            modular: true, unified: true, kind: 'fiction', language: 'Türkçe', provider: 'gpt', model: 'm', created: Number(bookId[1]),
            books: [{ bookId, title: bookId, pdf: false, totalSections: 10 }], sources: { C1: { bookId, section: 0, pdf: false } },
            groups: [{ title: 'Kişiler', articles: entries.map(({ title }) => ({ title, character: 'female', paragraphs: [{ text: `${title} ${bookId} notu.`, quote: 'q', source: 'C1', pos: pos(bookId, 2) }] })) }]
        }));
        for (const { title, continues } of entries) pageModel.savePage('reader', bookId, title, {
            title, type: 'kişi', group: 'Kişiler', language: 'Türkçe', ...(continues ? { continues } : {}), refs: [{ quote: 'q', pos: pos(bookId, 2) }],
            quote: null, picture: null, card: [], links: [{ to: entries[0].title, relation: 'tanıdığı', refs: [0] }],
            lead: [{ text: `[[${entries[0].title}]] ${bookId} sayfası.`, refs: [0] }], sections: []
        });
        pageModel.saveBookPage('reader', bookId, { name: bookId + ' adı', author: 'M. Holm', year: '1999', language: 'Türkçe', refs: [{ quote: 'q', pos: pos(bookId, 2) }], lead: [{ text: bookId + ' özeti.', refs: [0] }], sections: [] });
    };
    volume('v1', [{ title: 'Edda' }]);
    assert.deepEqual(series.list('reader'), [], 'one volume is no series yet');
    volume('v2', [{ title: 'Edda Marsh', continues: 'Edda' }, { title: 'Tobias' }]);
    // The third volume has her twice, and says of neither title that it goes on from somebody.
    volume('v3', [{ title: 'Edda Marsh' }, { title: 'Hain' }, { title: 'Edda' }]);
    const [{ id, seriesName, memberBookIds }] = series.list('reader');
    assert.deepEqual([id, seriesName, memberBookIds], ['series:v1', 'Grey Holm', ['v1', 'v2', 'v3']]);
    assert.deepEqual(series.list('somebody'), []);
    assert.throws(() => series.record('somebody', id), { statusCode: 404 });

    shelf[1].finishedAt = 5;
    const two = series.record('reader', id), titles = record => record.groups.flatMap(({ articles }) => articles.map(({ title }) => title));
    assert.deepEqual(titles(two), ['Edda', 'Tobias']);
    assert.deepEqual([two.total, two.pageCount], [3, { written: 8, missing: 0 }], 'the whole series is counted');
    assert.deepEqual(two.books.map(({ name, locked = false, page }) => [name, locked, page?.lead[0].text]),
        [['v1 adı', false, 'v1 özeti.'], ['v2 adı', false, 'v2 özeti.'], ['v3 adı', true, undefined]]);
    assert.doesNotMatch(JSON.stringify(two), /Hain|v3 (?:notu|sayfası|özeti)/, 'nothing of what the third volume tells leaves the server');
    const [edda, tobias] = two.groups[0].articles;
    assert.deepEqual([edda.aliases, edda.layers.map(({ volume: n, title }) => [n, title])], [['Edda', 'Edda Marsh'], [[1, 'Edda'], [2, 'Edda Marsh']]]);
    assert.deepEqual([tobias.layers[0].page.lead[0].text, tobias.layers[0].page.links[0].to], ['[[Edda|Edda Marsh]] v2 sayfası.', 'Edda'], 'a link goes by the one title the subject has in the series');
    assert.deepEqual([edda.layers[1].page.lead[0].text, edda.layers[1].page.links], ['Edda Marsh v2 sayfası.', []], 'and never to the page it stands on');

    const all = series.record('reader', id, { all: true });
    assert.deepEqual(titles(all), ['Edda', 'Tobias', 'Hain'], 'a title that has led to an entry leads there in the volumes after it');
    assert.deepEqual(all.groups[0].articles[0].layers.map(({ volume: n, page }) => [n, !!page]), [[1, true], [2, true], [3, true]], 'one layer for each volume');
    assert.equal(all.groups[0].articles[0].paragraphs.length, 4);
    assert.deepEqual(series.earlier('reader', 'v3').map(({ title, titles: borne, character }) => [title, borne, character]),
        [['Edda', ['Edda', 'Edda Marsh'], 'female'], ['Tobias', ['Tobias'], 'female']]);
    const partsOf = (title, options) => series.partsOf('reader', id, title, options).map(({ bookId, versionId, titles: own }) => [bookId, versionId, own]);
    const first = [['v1', 'unified:v1', ['Edda']], ['v2', 'unified:v2', ['Edda Marsh']]];
    assert.deepEqual([partsOf('Edda'), partsOf('Hain')], [first, []], 'one entry is written for the volumes that are open');
    assert.deepEqual(partsOf('Edda', { all: true }), [...first, ['v3', 'unified:v3', ['Edda Marsh', 'Edda']]]);
    delete shelf[1].finishedAt;
    assert.deepEqual(titles(series.record('reader', id)), ['Edda'], 'without a mark it is the volume that was begun');
});

test('a picture is drawn from what the reader knows, and belongs to one account', async t => {
    const { pages, write } = library(t);
    const ask = (title, view) => pages.pictureOf('reader', 'lamp', { title, versionId: 'unified:lamp', view });
    assert.throws(() => ask('Edda Marsh'), { statusCode: 409 }, 'without a page there is no description');
    await write(model().run);
    const start = { kind: 'fiction', section: 0, sectionRatio: 1 };
    assert.ok(JSON.stringify(ask('Edda Marsh', start)).includes('kambur'));
    assert.throws(() => ask('Pirinç fener', start), { statusCode: 409 }, 'the lantern has not appeared yet');

    const canvas = createCanvas(2000, 1500);
    await pages.savePicture('reader', 'lamp', 'Edda Marsh', canvas.toBuffer('image/png'));
    const { mime, image } = pages.picture('reader', 'lamp', 'Edda Marsh');
    assert.equal(mime, 'image/webp');
    assert.ok(image.length > 0);
    assert.equal(pages.picture('somebody', 'lamp', 'Edda Marsh'), null);
    assert.equal(pages.removePicture('reader', 'lamp', 'Edda Marsh'), true);
    assert.equal(pages.removePicture('reader', 'lamp', 'Edda Marsh'), false);
});
