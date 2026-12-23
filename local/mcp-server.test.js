'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { openDatabase } = require('./src/config/database');

function seedTestDb(dir) {
    const db = openDatabase(path.join(dir, 'reader.db'));
    // 1. Ownerless fiction book (local mode includes NULL user_id for 'local_user')
    db.prepare('INSERT INTO books(id, user_id, data) VALUES (?, ?, ?)').run(
        'hp2',
        null,
        JSON.stringify({
            id: 'hp2',
            title: 'Harry Potter 2 - Chamber of Secrets',
            fileName: 'hp2.epub',
            progress: 40,
            readerPosition: { locator: { section: 9, char: 500, ratio: 0.35 } }
        })
    );
    // 2. Unread sequel owned by 'local_user'
    db.prepare('INSERT INTO books(id, user_id, data) VALUES (?, ?, ?)').run(
        'hp6',
        'local_user',
        JSON.stringify({
            id: 'hp6',
            title: 'Harry Potter 6 - Half-Blood Prince',
            fileName: 'hp6.epub',
            progress: 0
        })
    );
    // 3. Nonfiction book (must never be spoiler-filtered)
    db.prepare('INSERT INTO books(id, user_id, data) VALUES (?, ?, ?)').run(
        'algo',
        'local_user',
        JSON.stringify({
            id: 'algo',
            title: 'Introduction to Algorithms',
            fileName: 'algo.pdf',
            progress: 0
        })
    );
    // 4. Another user's private book (MUST NOT leak to 'local_user')
    db.prepare('INSERT INTO books(id, user_id, data) VALUES (?, ?, ?)').run(
        'other_book',
        'someone_else',
        JSON.stringify({ id: 'other_book', title: 'Private Diary', fileName: 'secret.pdf', progress: 50 })
    );

    // Unified modular wiki for hp2
    db.prepare('INSERT INTO reader_wikis(uid, book_id, scope, data) VALUES (?, ?, ?, ?)').run(
        'local_user',
        'hp2',
        'unified:hp2',
        JSON.stringify({
            modular: true,
            unified: true,
            kind: 'fiction',
            language: 'Türkçe',
            books: [{ bookId: 'hp2', title: 'Harry Potter 2 - Chamber of Secrets', pdf: false, totalPages: 120 }],
            groups: [{
                title: 'Nesneler',
                articles: [{
                    title: 'Tom Riddle Günlüğü',
                    firstPos: { bookId: 'hp2', pdf: false, section: 9, sectionChar: 200, sectionRatio: 0.15, ratio: 0.35 },
                    paragraphs: [
                        { text: 'Tuvalette bulunan boş günlük.', source: 'C10', quote: 'boş günlük', pos: { bookId: 'hp2', pdf: false, section: 9, sectionChar: 200, sectionRatio: 0.15, ratio: 0.35 } },
                        { text: 'Sırlar Odasındaki son yüzleşme.', source: 'C18', quote: 'son yüzleşme', pos: { bookId: 'hp2', pdf: false, section: 17, sectionChar: 400, sectionRatio: 0.8, ratio: 0.95 } }
                    ]
                }]
            }]
        })
    );

    // Library concept map
    db.prepare('INSERT INTO library_maps(uid, state, graph) VALUES (?, ?, ?)').run(
        'local_user',
        JSON.stringify({ status: 'ready', language: 'Türkçe' }),
        JSON.stringify({
            language: 'Türkçe',
            groups: [{ title: 'Hogwarts', books: [0, 1] }, { title: 'Bilgisayar Bilimi', books: [2] }],
            documents: [
                {
                    id: 'hp2', title: 'Harry Potter 2 - Chamber of Secrets', kind: 'fiction', pdf: false,
                    notes: [{ title: 'Tom Riddle Günlüğü', text: 'Büyülü günlük', source: 'C10', quote: 'günlük', pos: { pdf: false, section: 9, sectionChar: 200, sectionRatio: 0.15, ratio: 0.35 } }]
                },
                {
                    id: 'hp6', title: 'Harry Potter 6 - Half-Blood Prince', kind: 'fiction', pdf: false,
                    notes: [{ title: 'Hortkuluk Sırrı', text: 'Yedi parçalı ruh', source: 'C23', quote: 'yedi parça', pos: { pdf: false, section: 22, sectionRatio: 0.5, ratio: 0.8 } }]
                },
                {
                    id: 'algo', title: 'Introduction to Algorithms', kind: 'nonfiction', study: true, pdf: true,
                    notes: [{ title: 'Dinamik Programlama', text: 'Alt problem paylaşımı', source: 'P350', quote: 'alt problem', pos: { pdf: true, page: 350, ratio: 0.9 } }]
                }
            ],
            themes: [
                { title: 'Ruhun Parçalanması', summary: 'Hortkuluk teması', refs: [{ book: 1, note: 0 }], books: [1] }
            ],
            links: [
                { from: { book: 0, note: 0 }, to: { book: 1, note: 0 }, relation: 'Örnek ve kuram', why: 'Günlük 6. kitapta Hortkuluk çıkar.' }
            ],
            paths: []
        })
    );
    db.close();
}

test('MCP stdio server completes JSON-RPC handshake, tools, resources, UID isolation, and spoiler filtering with clean stdout', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-mcp-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    seedTestDb(dir);

    const proc = spawn(process.execPath, [path.join(__dirname, 'mcp-server.js'), '--data-dir', dir], {
        stdio: ['pipe', 'pipe', 'pipe']
    });
    t.after(() => proc.kill());

    let stdoutBuf = '';
    const responses = new Map();
    const waiters = new Map();
    const rawLines = [];

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
        stdoutBuf += chunk;
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
            const line = stdoutBuf.slice(0, nl).trim();
            stdoutBuf = stdoutBuf.slice(nl + 1);
            if (!line) continue;
            rawLines.push(line);
            const msg = JSON.parse(line); // throws if stdout is polluted with non-JSON!
            responses.set(msg.id, msg);
            const resolve = waiters.get(msg.id);
            if (resolve) { waiters.delete(msg.id); resolve(msg); }
        }
    });

    const rpc = (id, method, params = {}) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
        waiters.set(id, msg => { clearTimeout(timer); resolve(msg); });
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

    // 1. Handshake
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'ink-reader');
    assert.equal(init.result.protocolVersion, '2025-03-26');
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    // 2. Tools list
    const toolsList = await rpc(2, 'tools/list');
    assert.deepEqual(toolsList.result.tools.map(x => x.name), ['list_books', 'search_library', 'get_book_wiki', 'get_concept_map']);

    // 3. list_books — respects local_user + NULL user_id, excludes 'someone_else', groups Harry Potter series
    const booksRes = await rpc(3, 'tools/call', { name: 'list_books', arguments: {} });
    const booksData = JSON.parse(booksRes.result.content[0].text);
    assert.equal(booksData.totalBooks, 3);
    assert.ok(!booksData.books.some(b => b.id === 'other_book'));
    assert.equal(booksData.series.length, 1);
    assert.equal(booksData.series[0].name, 'Harry Potter');

    // 4. get_book_wiki — spoilerFree: true hides Chapter 18, spoilerFree: false shows both paragraphs
    const wikiSafe = JSON.parse((await rpc(4, 'tools/call', { name: 'get_book_wiki', arguments: { bookId: 'hp2', spoilerFree: true } })).result.content[0].text);
    assert.equal(wikiSafe.groups[0].articles[0].paragraphs.length, 1);
    assert.equal(wikiSafe.hiddenParagraphs, 1);

    const wikiFull = JSON.parse((await rpc(5, 'tools/call', { name: 'get_book_wiki', arguments: { bookId: 'hp2', spoilerFree: false } })).result.content[0].text);
    assert.equal(wikiFull.groups[0].articles[0].paragraphs.length, 2);

    // 5. get_concept_map — spoilerFree hides HP6 Horcrux, theme & HP2->HP6 link while keeping nonfiction Algorithms
    const mapSafe = JSON.parse((await rpc(6, 'tools/call', { name: 'get_concept_map', arguments: { spoilerFree: true } })).result.content[0].text);
    assert.equal(mapSafe.hiddenLinks, 1);
    assert.equal(mapSafe.hiddenThemes, 1);
    assert.equal(mapSafe.links.length, 0);
    assert.equal(mapSafe.documents[2].concepts.length, 1); // Algorithms nonfiction preserved!

    // 6. search_library — finds Diary safely, hides unread Hortkuluk when spoilerFree: true
    const searchSafe = JSON.parse((await rpc(7, 'tools/call', { name: 'search_library', arguments: { query: 'Hortkuluk', spoilerFree: true } })).result.content[0].text);
    assert.equal(searchSafe.count, 0);
    const searchFull = JSON.parse((await rpc(8, 'tools/call', { name: 'search_library', arguments: { query: 'Hortkuluk', spoilerFree: false } })).result.content[0].text);
    assert.ok(searchFull.count >= 1);

    // 7. Resources list & read
    const resList = await rpc(9, 'resources/list');
    assert.ok(resList.result.resources.some(r => r.uri === 'reader://library/index'));
    assert.ok(resList.result.resources.some(r => r.uri === 'reader://book/hp2/wiki'));

    const resWiki = await rpc(10, 'resources/read', { uri: 'reader://book/hp2/wiki' });
    assert.match(resWiki.result.contents[0].text, /Tom Riddle Günlüğü/);
    assert.doesNotMatch(resWiki.result.contents[0].text, /Sırlar Odasındaki son yüzleşme/);

    assert.equal(rawLines.length, 10, 'every single stdout line is a valid JSON-RPC reply with zero notification/log noise');
});
