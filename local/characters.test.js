'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createCanvas } = require('@napi-rs/canvas');
const { openDatabase, migrate } = require('./src/config/database');
const { createChatStore } = require('./src/models/chat.model');
const { createCharacterModel } = require('./src/models/character.model');
const { createWikiModel } = require('./src/models/wiki.model');
const { createWikiPageModel } = require('./src/models/wiki-page.model');
const { createCharacters } = require('./src/services/ai/characters/character.service');
const { createPortraits } = require('./src/services/ai/characters/portrait.service');
const { buildSvgFrames } = require('./src/services/ai/characters/svg-frames');
const { createChatAgent } = require('./src/services/ai/chat/chat-agent.service');
const { createChatBooks } = require('./src/services/ai/books.service');
const { createPiTools } = require('./src/services/ai/chat/tools.service');
const { buildStaticSystemPrompt, storyNow } = require('./src/services/ai/chat/prompts.service');

const layered = (extra = '', root = '') => `Here it is:
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" data-voice="female" ${root}>
  <defs><linearGradient id="skin"><stop offset="0" stop-color="#fff"/></linearGradient></defs>
  <rect width="512" height="512" fill="#0f1715"/>
  <circle cx="256" cy="215" r="100" fill="url(#skin)"/>
  <g id="eyes-open"><circle cx="220" cy="200" r="9" style="fill:#123456"/></g>
  <g id="eyes-closed" opacity="0"><path d="M210 200h20"/></g>
  <g id="mouth-closed"><path d="M230 270h50"/></g>
  <g id="mouth-open" style="opacity:0"><ellipse cx="256" cy="275" rx="20" ry="12"/></g>
  ${extra}
</svg>`;

test('one layered drawing becomes three frames that differ only in mouth and eyes', () => {
    const { frames, gender } = buildSvgFrames(layered());
    assert.equal(gender, 'female');
    const shown = Object.fromEntries(Object.entries(frames).map(([name, svg]) => [name,
        ['eyes-open', 'eyes-closed', 'mouth-open', 'mouth-closed'].filter(id => svg.includes(`id="${id}"`))]));
    assert.deepEqual(shown, {
        idle: ['eyes-open', 'mouth-closed'], talk: ['eyes-open', 'mouth-open'], blink: ['eyes-closed', 'mouth-closed']
    });
    assert.ok(frames.talk.includes('fill="#123456"') && frames.talk.includes('fill="url(#skin)"'));
    assert.ok(!/opacity="0"/.test(frames.talk + frames.blink), 'a layer the model hid is visible in its own frame');
});

test('nothing that runs or loads survives in a drawing', () => {
    const { frames } = buildSvgFrames(layered(`<script>alert(1)</script><g onclick="x()"><path d="M0 0" onload='y()' fill="url(http://evil/a)"/></g>
        <foreignObject><div>gizli</div></foreignObject><image href="http://evil/b.png"/><use href="https://evil/c#d"/><style>@import url(http://evil)</style>
        <path d="M1 1" style="fill:url(//evil/e);stroke:#fff"/>`, 'onload="z()"'));
    for (const svg of Object.values(frames)) {
        assert.ok(!/script|onload|onclick|evil|foreignObject|<image|<style|gizli|alert/i.test(svg), svg);
        assert.ok(svg.includes('stroke="#fff"'));
    }
});

test('an answer without a complete layered drawing is refused', () => {
    for (const raw of ['Üzgünüm, çizemem.', '<svg viewBox="0 0 1 1"><g></svg>', layered().replace('id="mouth-open"', 'id="mouth"'),
        layered().replace('<path d="M210 200h20"/>', ''), layered().replace('viewBox="0 0 512 512"', '')]) {
        assert.throws(() => buildSvgFrames(raw), { statusCode: 502, reason: 'invalid_svg' });
    }
});

const at = (bookId, section) => ({ pdf: false, bookId, section, ratio: section / 10 });
const paragraph = (bookId, section, text, more = {}) => ({ text, source: 'C1', pos: at(bookId, section), quote: text, ...more });

function library(t, { portraits = {}, progress = {} } = {}) {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    const titles = { hp1: 'Harry Potter 1 - Harry Potter and the Stone', hp2: 'Harry Potter 2 - Harry Potter and the Chamber',
        hp3: 'Harry Potter 3 - Harry Potter and the Prisoner', play: 'Harry Potter and the Cursed Child' };
    const shelf = Object.entries(titles).map(([id, title]) => ({ id, userId: 'reader', title, fileName: id + '.epub', ...(progress[id] || {}) }));
    const insert = db.prepare('INSERT INTO books (id, user_id, data) VALUES (?, ?, ?)');
    for (const book of shelf) insert.run(book.id, book.userId, JSON.stringify(book));
    const wikis = createWikiModel(db);
    const save = (bookId, articles, more = {}) => wikis.upsert('reader', bookId, 'unified:' + bookId, JSON.stringify({
        modular: true, unified: true, kind: 'fiction', books: [{ bookId, title: bookId }], groups: [{ title: 'Kişiler', articles }], ...more
    }));
    const model = createCharacterModel(db), pageModel = createWikiPageModel(db);
    const books = { forUser: uid => shelf.filter(book => book.userId === uid), get: id => shelf.find(book => book.id === id) };
    return { db, shelf, save, model, pageModel, books, characters: createCharacters({ books, wikiModel: wikis, pageModel, model, portraits }) };
}
const reading = (chapterIndex, percent = 40) => ({ progress: percent, readerPosition: { chapterIndex, scrollRatio: 1 } });

test('the open volume and the ones before it give all their people, each one person', t => {
    const { save, characters } = library(t, { progress: { hp1: reading(9, 100), hp2: reading(4) } });
    save('hp1', [
        { title: 'Harry Potter', character: true, paragraphs: [paragraph('hp1', 2, 'Merdiven altında yaşar.'), paragraph('hp1', 3, 'Açık sözlüdür.', { personaTraits: ['blurted out'] })] },
        { title: 'Hogwarts', paragraphs: [paragraph('hp1', 3, 'Okul.')] }
    ]);
    save('hp2', [
        { title: 'HARRY POTTER', character: true, paragraphs: [paragraph('hp2', 1, 'Dobby ile tanışır.'), paragraph('hp2', 8, 'Sırlar Odası’na iner.')] },
        { title: 'Tom Riddle', character: 'male', paragraphs: [paragraph('hp2', 7, 'Günlükteki anı.')] }
    ]);
    save('hp3', [{ title: 'Sirius Black', character: true, paragraphs: [paragraph('hp3', 1, 'Azkaban’dan kaçar.')] }]);

    const { characters: people, hasWiki } = characters.list('reader', 'hp2');
    assert.equal(hasWiki, true);
    assert.deepEqual(people.map(person => person.name.toLowerCase()), ['harry potter', 'tom riddle'], 'also who comes later in the open book, but nobody of a later volume');
    characters.open('reader', people[0].id, 'hp2');
    const { profile } = characters.profile('reader', people[0].id, 'hp2');
    assert.ok(profile.includes('Merdiven') && profile.includes('Dobby') && profile.includes('blurted out'));
    assert.ok(/Dobby[^]*NOT READ YET[^]*Sırlar Odası/.test(profile), profile);
    assert.ok(!characters.profile('reader', people[0].id, 'hp2', { unlimited: true }).profile.includes('NOT READ YET'));

    assert.equal(characters.list('reader', 'hp2', { unlimited: true }).characters.find(person => person.name === 'Tom Riddle').gender, 'male');
    const all = characters.list('reader', 'hp2', { unlimited: true }).characters.map(person => person.name.toLowerCase()).sort();
    assert.deepEqual(all, ['harry potter', 'sirius black', 'tom riddle']);
    assert.throws(() => characters.open('reader', characters.list('reader', 'hp2', { unlimited: true }).characters
        .find(person => person.name === 'Sirius Black').id, 'hp2'), { statusCode: 404 }, 'a character of a later volume cannot be opened');
});

test('a side book without a volume number says nothing in a numbered volume, and the reverse holds what was read', t => {
    const { save, characters } = library(t, { progress: { hp1: reading(5), play: reading(9) } });
    save('hp1', [{ title: 'Harry Potter', character: true, paragraphs: [paragraph('hp1', 2, 'On bir yaşındadır.'), paragraph('hp1', 8, 'Taşı bulur.')] }]);
    save('play', [
        { title: 'Harry Potter', character: true, paragraphs: [paragraph('play', 1, 'Üç çocuk babasıdır.')] },
        { title: 'Scorpius Malfoy', character: true, paragraphs: [paragraph('play', 1, 'Draco’nun oğludur.')] }
    ]);
    const about = bookId => {
        const people = characters.list('reader', bookId).characters;
        const harry = people.find(person => person.name === 'Harry Potter');
        characters.open('reader', harry.id, bookId);
        return [people.map(person => person.name).sort(), characters.profile('reader', harry.id, bookId).profile];
    };
    const [inFirst, young] = about('hp1');
    assert.deepEqual(inFirst, ['Harry Potter']);
    assert.ok(young.includes('On bir') && /NOT READ YET[^]*Taşı bulur/.test(young) && !young.includes('babasıdır'));
    const [inPlay, grown] = about('play');
    assert.deepEqual(inPlay, ['Harry Potter', 'Scorpius Malfoy']);
    assert.ok(grown.includes('babasıdır') && grown.includes('On bir'));
});

test('a character is who the open volume shows, with the volumes before it behind and none after', t => {
    const { save, characters, pageModel } = library(t, { progress: { hp1: reading(9, 100), hp2: reading(4) } });
    const refs = bookId => [1, 3, 8].map(section => ({ quote: 'alıntı', pos: at(bookId, section) }));
    const page = (bookId, title, more) => pageModel.savePage('reader', bookId, title, {
        type: 'character', title, group: 'Kişiler', quote: null, lead: [], card: [], sections: [], links: [], picture: null, refs: refs(bookId), ...more
    });
    save('hp1', [{ title: 'Harry Potter', character: true, paragraphs: [paragraph('hp1', 2, 'Kısa notta kalan eski cümle.')] }]);
    save('hp2', [{ title: 'HARRY POTTER', character: true, paragraphs: [
        paragraph('hp2', 1, 'Yalnız notlarda duran cümle.'), paragraph('hp2', 8, 'Kolu sarılı.', { visualTraits: ['bandaged arm'] })
    ] }]);
    save('hp3', [{ title: 'Harry Potter', character: true, paragraphs: [paragraph('hp3', 1, 'Sonraki kitap.')] }]);
    page('hp1', 'Harry Potter', {
        quote: { text: 'Ben sadece Harry’yim.', by: 'Harry Potter', refs: [0] },
        links: [{ to: 'Ron Weasley', relation: 'arkadaşı', refs: [1] }],
        sections: [
            { title: 'Mizacı', about: 'personality', paragraphs: [{ text: 'Haksızlığa hemen karşı çıkar.', refs: [1] }] },
            { title: 'Görünüşü', about: 'look', paragraphs: [{ text: 'Dağınık siyah saçları vardır.', refs: [0] }] },
            { title: 'Taşın peşinde', about: 'story', paragraphs: [{ text: 'Aynanın önünde taşı bulur.', refs: [2] }] }
        ]
    });
    page('hp2', 'HARRY POTTER', {
        lead: [{ text: 'Odayı kapatan ikinci sınıf öğrencisi.', refs: [2] }],
        links: [{ to: 'Tom Riddle', relation: 'düşmanı', refs: [2] }],
        sections: [
            { title: 'Mizacı', about: 'personality', paragraphs: [{ text: 'Artık yalnız davranmaz.', refs: [2] }] },
            { title: 'İkinci yıl', about: 'story', paragraphs: [{ text: 'Okula arabayla gelir.', refs: [1] }, { text: 'Basiliski öldürür.', refs: [2] }] }
        ]
    });
    const id = characters.list('reader', 'hp2').characters[0].id;
    characters.open('reader', id, 'hp2');
    const { profile } = characters.profile('reader', id, 'hp2');
    const order = ['WHO YOU ARE NOW', 'Artık yalnız davranmaz', 'Appearance:\n- Kolu sarılı', '“bandaged arm”', 'NOT READ YET):\n- Odayı kapatan', 'NOT READ YET):\nTom Riddle (düşmanı)',
        'WHO YOU WERE EARLIER', 'Haksızlığa hemen', '“Ben sadece Harry’yim.”', 'Dağınık siyah', 'ties:\nRon Weasley (arkadaşı)',
        'taşı bulur', 'Events:\n- Okula arabayla gelir', 'NOT READ YET):\n- Basiliski'].map(text => [text, profile.indexOf(text)]);
    assert.ok(order.every(([, place], i) => place >= 0 && (!i || place > order[i - 1][1])), JSON.stringify(order) + '\n' + profile);
    assert.ok(!/Kısa notta kalan|Yalnız notlarda|Sonraki kitap/.test(profile), 'a page takes the place of the notes it covers, and no later volume speaks');
});

test('a character whom a later volume calls by another name stays one person', t => {
    const { save, characters, pageModel } = library(t, { progress: { hp1: reading(9, 100), hp2: reading(4) } });
    const page = (bookId, title, more) => pageModel.savePage('reader', bookId, title, {
        type: 'character', title, group: 'Kişiler', quote: null, card: [], sections: [], links: [], picture: null, refs: [{ quote: 'alıntı', pos: at(bookId, 1) }],
        lead: [{ text: title + ' sayfası.', refs: [0] }], ...more
    });
    save('hp1', [{ title: 'Rubeus Hagrid', character: 'male', paragraphs: [paragraph('hp1', 1, 'Bekçidir.')] }]);
    save('hp2', [{ title: 'Hagrid', character: 'male', paragraphs: [paragraph('hp2', 1, 'Götürülür.')] }, { title: 'Rubeus Hagrid', character: 'male', paragraphs: [paragraph('hp2', 2, 'Döner.')] }]);
    page('hp1', 'Rubeus Hagrid');
    page('hp2', 'Hagrid', { continues: 'Rubeus Hagrid' });
    const { characters: people } = characters.list('reader', 'hp2');
    assert.deepEqual(people.map(({ name }) => name), ['Rubeus Hagrid']);
    characters.open('reader', people[0].id, 'hp2');
    assert.ok(characters.profile('reader', people[0].id, 'hp2').profile.includes('Hagrid sayfası.'));
});

test('a book names its characters from the start', t => {
    const { save, characters } = library(t);
    save('hp1', [{ title: 'Harry Potter', character: true, paragraphs: [paragraph('hp1', 0, 'Bebektir.')] }]);
    assert.deepEqual(characters.list('reader', 'hp1').characters.map(({ name }) => name), ['Harry Potter']);
    assert.deepEqual(characters.list('reader', 'play').characters, [], 'an unopened sibling without a number stays out');
});

test('a wiki from before character marks offers its character group', t => {
    const { save, characters } = library(t, { progress: { hp1: reading(5) } });
    save('hp1', [], { groups: [
        { title: 'Karakterler', articles: [{ title: 'Ron Weasley', paragraphs: [paragraph('hp1', 2, 'Kızıl saçlıdır.')] }] },
        { title: 'Yerler', articles: [{ title: 'Hogwarts', paragraphs: [paragraph('hp1', 2, 'Okul.')] }] }
    ] });
    assert.deepEqual(characters.list('reader', 'hp1').characters.map(person => person.name), ['Ron Weasley']);
});

test('drawings and voices belong to one reader and go with the character', async t => {
    const svg = Buffer.from('<svg/>');
    let look;
    const { save, characters, db } = library(t, {
        progress: { hp1: reading(5) },
        portraits: { svg: async request => { look = request.look; return { mime: 'image/svg+xml', gender: 'male', frames: { idle: svg, talk: svg, blink: svg } }; } }
    });
    save('hp1', [{ title: 'Harry Potter', character: true, paragraphs: [paragraph('hp1', 2, 'Gözlüklüdür.', { visualTraits: ['round glasses'] }), paragraph('hp1', 8, 'Sonra yaralanır.')] }]);
    const { id } = characters.list('reader', 'hp1').characters[0];
    await characters.draw('reader', { id, bookId: 'hp1', style: 'svg' });
    assert.ok(look.evidence.includes('round glasses') && look.evidence[0] === 'round glasses');
    characters.setVoice('reader', id, 'tr-TR-AhmetNeural');
    assert.deepEqual(characters.list('reader', 'hp1').characters[0], { id, name: 'Harry Potter', gender: 'male', voice: 'tr-TR-AhmetNeural', art: ['svg'] });
    assert.match(characters.art('reader', id, 'svg').talk, /^data:image\/svg\+xml;base64,/);
    assert.throws(() => characters.art('reader', id, 'image'), { statusCode: 404 });
    assert.throws(() => characters.art('stranger', id, 'svg'), { statusCode: 404 });
    characters.forget('reader');
    assert.equal(db.prepare('SELECT count(*) AS n FROM reader_character_art').get().n, 0);
});

test('pictures are taken only from the session’s own folder and cleaned up', async t => {
    const agyHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'reader-portrait-test-'));
    t.after(() => fsp.rm(agyHome, { recursive: true, force: true }));
    const session = path.join(agyHome, '.gemini', 'antigravity-cli', 'brain', 's1');
    await fsp.mkdir(session, { recursive: true });
    const picture = await createCanvas(64, 80).encode('jpeg');
    const outside = path.join(agyHome, 'private.jpg');
    await fsp.writeFile(outside, picture);
    let permission, update, step = 0, leak = false;
    const createClient = () => ({
        setPermissionHandler: handler => { permission = handler; }, onSessionUpdate: handler => { update = handler; },
        start: async () => {}, newSession: async () => ({ sessionId: 's1' }), closeSession: async () => {}, stop: async () => {},
        prompt: async () => {
            const file = leak ? outside : path.join(session, `portrait_${++step}.jpg`);
            if (!leak) await fsp.writeFile(file, picture);
            update({ update: { sessionUpdate: 'agent_message_chunk', content: { text: `VOICE: male\n![](${pathToFileURL(file)})` } } });
        }
    });
    const portraits = createPortraits({ createClient });
    const look = { name: 'Harry', book: 'HP', evidence: [] };
    const { frames, gender, mime } = await portraits.image({ look, agyHome });
    assert.deepEqual([Object.keys(frames), gender, mime], [['idle', 'talk', 'blink'], 'male', 'image/webp']);
    assert.equal(frames.idle.subarray(8, 12).toString(), 'WEBP');
    await assert.rejects(fsp.stat(session));

    const options = [{ kind: 'allow_once', optionId: 'yes' }];
    assert.equal((await permission({ toolCall: { name: 'generate_image' }, options })).outcome.optionId, 'yes');
    assert.equal((await permission({ toolCall: { name: 'run_command' }, options })).outcome.outcome, 'cancelled');
    leak = true;
    await assert.rejects(portraits.image({ look, agyHome }), { statusCode: 502 });
    await fsp.stat(outside);
});

test('an image tool that remembers nothing gets the first picture along with each change of it', async () => {
    const canvas = createCanvas(8, 8), asked = [];
    const first = canvas.toBuffer('image/png');
    const portraits = createPortraits({ createClient: () => assert.fail('Antigravity was started') });
    const { frames, gender } = await portraits.image({
        look: { name: 'Luna', book: 'HP', evidence: ['silver eyes'] },
        tool: work => work(async (prompt, { reference }) => {
            asked.push([/silver eyes/.test(prompt), reference]);
            return { picture: asked.length === 1 ? first : canvas.toBuffer('image/png'), text: 'VOICE: female' };
        })
    });
    assert.deepEqual([Object.keys(frames), gender], [['idle', 'talk', 'blink'], 'female']);
    assert.deepEqual(asked.map(([look]) => look), [true, false, false]);
    assert.ok(asked[0][1] === null && asked[1][1] === first && asked[2][1] === first);
});

test('a character chat keeps its character and passes the profile to the model', async t => {
    const { save, characters, books, db } = library(t, { progress: { hp1: reading(5) } });
    save('hp1', [{ title: 'Harry Potter', character: true, paragraphs: [paragraph('hp1', 2, 'Açık sözlüdür.', { personaTraits: ['blurted'] })] }]);
    const chatStore = createChatStore(db);
    const seen = [];
    const agent = createChatAgent({
        chatStore, characters,
        chatBooks: { canonicalBook: book => book, buildCatalog: async () => ({ items: [] }) }
    });
    const turn = more => agent.runTurn({
        uid: 'reader', providerId: 'gemini', model: 'm', question: 'Selam', activeBook: books.get('hp1'), piHome: 'x',
        piDriver: { runChatTurn: async options => { seen.push(options.character); return 'Selam!'; } }, ...more
    });
    const { id } = characters.list('reader', 'hp1').characters[0];
    const { chat } = await turn({ characterId: id });
    await turn({ chatId: chat.id });
    await turn({});
    assert.deepEqual(seen.map(character => character?.name), ['Harry Potter', 'Harry Potter', undefined]);
    assert.ok(seen[1].profile.includes('Açık sözlüdür.'));
    assert.deepEqual(chatStore.list('reader').map(row => row.characterName).sort(), ['Harry Potter', undefined]);
    await assert.rejects(turn({ characterId: 'someone-else' }), { statusCode: 404 });

    const role = buildStaticSystemPrompt({ characterName: 'Harry Potter', hasVault: true, hasWorkspaceMcp: true });
    assert.ok(role.includes('"Harry Potter"') && role.includes('WHERE THE STORY STANDS') && !role.includes('Cite the ids'));
    assert.ok(!/web_search|vault_search|`grep`|mcp__|SPOILERS ALLOWED/.test(role), 'it names no tool a character does not have');
    assert.ok(/web_search/.test(buildStaticSystemPrompt({ characterName: 'Harry Potter', spoilerMode: 'full' })));
    assert.ok(!buildStaticSystemPrompt().includes('character_profile'));
});

test('a character cannot look past the reading position, whatever is asked', async t => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reader-character-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const JSZip = require('../reader-core/libs/jszip.min.js');
    const write = async (id, chapters) => {
        const zip = new JSZip();
        zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>');
        zip.file('book.opf', `<package><manifest>${chapters.map((_, i) => `<item id="c${i}" href="c${i}.html"/>`).join('')}</manifest><spine>${chapters.map((_, i) => `<itemref idref="c${i}"/>`).join('')}</spine></package>`);
        chapters.forEach((text, i) => zip.file(`c${i}.html`, `<p>${text}</p>`));
        await fsp.writeFile(path.join(dir, id + '.epub'), await zip.generateAsync({ type: 'nodebuffer' }));
    };
    const filler = 'Sıradan bir gün daha geçti. '.repeat(60);
    await write('hp1', ['Quirrell ilk kitapta yenilir.']);
    await write('hp2', ['Quirrell anılır.', 'Quirrell burada geçer. ' + filler + 'Quirrell gizli sonu.', 'Quirrell son bölümde.']);
    await write('hp3', ['Quirrell üçüncü ciltte.']);
    await write('play', ['Quirrell oyunda.']);
    const { characters, books } = library(t, { progress: { hp1: reading(9), hp2: { progress: 40, readerPosition: { chapterIndex: 1, scrollRatio: 0.3 } }, play: reading(5) } });
    const chatBooks = createChatBooks({ books, archivePathFor: book => path.join(dir, book.id + '.epub') });
    const toolsFor = async knownBooks => {
        const catalog = await chatBooks.buildCatalog('reader', { activeBookId: 'hp2', knownBooks });
        const Type = new Proxy({}, { get: () => () => ({}) });
        const tools = createPiTools({ Type, workspaceDir: path.join(dir, 'work'), chatBooks, catalog, addSource: () => 'S1', emit() {}, vaultDir: dir });
        return Object.fromEntries(tools.map(tool => [tool.name, async input => (await tool.execute('1', input)).content[0].text]));
    };
    const closed = await toolsFor(characters.knownBooks('reader', 'hp2'));
    assert.deepEqual(Object.keys(closed), ['book_catalog', 'book_search', 'book_read', 'book_toc']);
    const everything = (await Promise.all([
        closed.book_catalog({}), closed.book_search({ query: 'Quirrell', book: 'all' }), closed.book_toc({}),
        closed.book_read({ from: 1, to: 9 }), closed.book_read({ book: 'hp3' }), closed.book_read({ book: 'play' })
    ])).join('\n');
    for (const seen of ['ilk kitapta yenilir', 'Quirrell anılır', 'Quirrell burada geçer']) assert.ok(everything.includes(seen), seen);
    for (const hidden of ['gizli sonu', 'son bölümde', 'üçüncü ciltte', 'oyunda', 'Prisoner', 'Cursed']) assert.ok(!everything.includes(hidden), hidden);
    const catalog = await chatBooks.buildCatalog('reader', { activeBookId: 'hp2', knownBooks: new Set(['hp2']) });
    assert.match(storyNow(catalog), /up to the place read in section 2/);
    assert.equal(storyNow(await chatBooks.buildCatalog('reader', { activeBookId: 'hp2' })), null);
    assert.ok((await (await toolsFor(null)).book_read({ from: 3 })).includes('son bölümde'), 'the assistant still sees the whole book');
});

test('a database from before characters gains the chat column', t => {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE reader_chats (id TEXT PRIMARY KEY, uid TEXT NOT NULL, title TEXT NOT NULL, book_id TEXT, provider TEXT NOT NULL DEFAULT 'gemini',
        model TEXT, scope_mode TEXT NOT NULL DEFAULT 'auto', scope_books TEXT, spoiler_mode TEXT NOT NULL DEFAULT 'reading', summary TEXT NOT NULL DEFAULT '',
        summarized_until_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        INSERT INTO reader_chats (id, uid, title, created_at, updated_at) VALUES ('c', 'reader', 'Eski', 1, 1);`);
    migrate(db);
    migrate(db);
    assert.equal(createChatStore(db).get('reader', 'c').chat.characterId, null);
});
