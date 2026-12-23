'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runCommand } = require('./src/services/ai/terminal/terminal.service');
const { createLibraryShell } = require('./src/services/ai/terminal/library-shell.service');
const { createChatBooks } = require('./src/services/ai/books.service');
const { userAiPaths } = require('./src/services/ai/registry.service');
const { loadPi } = require('./src/services/ai/providers/pi-runtime.service');
const { createWikiTools } = require('./src/services/ai/wiki/tools.service');

async function place(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-shell-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    return dir;
}

test('a command sees the books it is given and nothing else of the machine', async t => {
    const dir = await place(t), books = path.join(dir, 'books');
    fs.mkdirSync(books);
    fs.writeFileSync(path.join(books, 'one.txt'), 'Snape met Harry.\nSnape left.\nSnape came back.\n');
    fs.writeFileSync(path.join(books, 'two.txt'), 'Harry slept.\n');
    fs.writeFileSync(path.join(books, 'later.txt'), 'The secret ending.\n');
    fs.writeFileSync(path.join(dir, 'auth.json'), 'top-secret');
    process.env.READER_TEST_KEY = 'top-secret';
    t.after(() => { delete process.env.READER_TEST_KEY; });
    const run = (command, more) => runCommand({ owner: 'a', command, books, visible: ['one.txt', 'two.txt'], catalog: 'two books', ...more });

    const counted = await run("grep -ohE '[A-Z][a-z]+' books/*.txt | sort | uniq -c | sort -rn");
    assert.match(counted.output, /3 Snape\n\s*2 Harry/);
    assert.equal((await run('cat _catalog.md')).output, 'two books');
    assert.doesNotMatch((await run('ls books; cat books/later.txt; grep -r secret .')).output, /later|ending/);

    const outside = await run(`cat ../auth.json; cat ../../auth.json; cat "${path.join(dir, 'auth.json').replace(/\\/g, '/')}"; ls /; env; cat /proc/self/environ; node -e 1; curl http://127.0.0.1`);
    assert.doesNotMatch(outside.output + outside.errors, /top-secret/);

    await run('echo changed > books/one.txt; rm books/two.txt; echo x > books/new.txt');
    assert.deepEqual(fs.readdirSync(books).sort(), ['later.txt', 'one.txt', 'two.txt']);
    assert.match(fs.readFileSync(path.join(books, 'one.txt'), 'utf8'), /^Snape met/);

    assert.notEqual((await run('while true; do :; done')).exitCode, 0);
    const long = await run('seq 1 100000');
    assert.ok(long.output.length < 20_000);
    assert.match(long.output, /^1\n[^]*characters left out[^]*\n100000\n$/);
});

test('a link in the folder does not lead out of it, and a stopped question takes its command along', async t => {
    const dir = await place(t), books = path.join(dir, 'books');
    fs.mkdirSync(books);
    fs.mkdirSync(path.join(dir, 'other'));
    fs.writeFileSync(path.join(dir, 'other', 'x.txt'), 'top-secret');
    fs.symlinkSync(path.join(dir, 'other'), path.join(books, 'link'), 'junction');
    const run = (command, signal) => runCommand({ owner: 'b', command, books, visible: ['link'], signal });
    assert.doesNotMatch((await run('cat books/link/x.txt; grep -r secret books')).output, /top-secret/);

    const stop = new AbortController();
    const first = run('sleep 8', stop.signal), second = run('echo two', stop.signal);
    setTimeout(() => stop.abort(new Error('stopped')), 100);
    for (const { status, reason } of await Promise.allSettled([first, second])) {
        assert.equal(status, 'rejected');
        assert.match(reason.message, /stopped/);
    }
    assert.equal((await run('echo three')).output, 'three\n');
});

test('the wiki terminal shows the whole library but no later volume, writes each text once and keeps 40 books apart', async t => {
    const dir = await place(t), shelf = [];
    const add = (id, title, text) => { shelf.push({ id, title, userId: 'u1', fileName: id + '.html', addedAt: 1 }); fs.writeFileSync(path.join(dir, id + '.html'), `<p>${text}</p>`); };
    for (let i = 1; i <= 3; i++) add('hp' + i, 'Harry Potter ' + i, 'Voldemort in volume ' + i);
    for (let i = 0; i < 40; i++) add('n' + i, ['Alpha', 'Beta', 'Gamma', 'Delta'][i % 4] + ' study ' + String.fromCharCode(97 + i % 26) + i, 'Voldemort as a theme');
    let reads = 0;
    const books = { get: id => shelf.find(b => b.id === id), forUser: uid => shelf.filter(b => b.userId === uid), toc: () => [] };
    const chatBooks = createChatBooks({ books, pdfText: {}, pdfPathFor: () => null, archivePathFor: b => { reads++; return path.join(dir, b.fileName); }, textLayers: null });
    const library = createLibraryShell({ chatBooks, dataDir: dir }), shell = library.forBook('u1', 'hp2');

    const found = await shell.run('grep -rh "in volume" books | sort; grep -rl theme books | wc -l');
    assert.match(found, /in volume 1\n.*in volume 2\n\s*40$/);
    assert.doesNotMatch(await shell.run('cat _catalog.md; grep -r "volume 3" .'), /volume 3|Potter 3/);
    const once = reads;
    await shell.run('ls');
    assert.equal(reads, once);

    // A deleted book leaves the folder at once, a new one is written without a question.
    const names = () => fs.readdirSync(path.join(userAiPaths(dir, 'u1').workspaceDir, 'books')).join();
    shelf.splice(0, 1);
    add('late', 'Late arrival', 'new text');
    await library.refresh('u1');
    assert.doesNotMatch(names(), /potter-1/);
    for (let i = 0; i < 100 && !/late-arrival[^,]*\.txt(,|$)/.test(names()); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.match(names(), /late-arrival[^,]*\.txt(,|$)/);
    assert.doesNotMatch(await shell.run('grep -rh "in volume" books'), /volume 1/);

    const { Type } = await loadPi();
    const context = { sources: [], bookSources: [], shell };
    const tool = createWikiTools(Type, () => context).find(({ name }) => name === 'bash');
    assert.match((await tool.execute('1', { command: 'grep -rlc theme books | wc -l' })).content[0].text, /40/);
    assert.ok(!createWikiTools(Type, () => ({ sources: [] })).some(({ name }) => name === 'bash'));
});

test('a scanned PDF that is given its text later is written anew', async t => {
    const dir = await place(t);
    const book = { id: 'scan', title: 'Scan', userId: 'u1', fileName: 'scan.pdf', addedAt: 1 }, editions = [];
    const books = { get: () => book, forUser: () => [book], toc: () => [], editions: () => editions };
    const pdfText = { eachPageText: async ({ bookId, onPage }) => onPage(1, 1, async () => bookId === 'layer' ? [{ str: 'Found words', transform: [1, 0, 0, 1, 0, 0], width: 60, height: 10 }] : []) };
    fs.writeFileSync(path.join(dir, 'x.pdf'), 'x');
    const chatBooks = createChatBooks({ books, pdfText, pdfPathFor: () => path.join(dir, 'x.pdf'), archivePathFor: () => null, textLayers: null });
    const shell = createLibraryShell({ chatBooks, dataDir: dir }).forBook('u1', 'scan');
    assert.match(await shell.run('cat books/*'), /metin katmanı oluşturulmamış/);
    editions.push({ id: 'layer', editionKind: 'text-layer', editionOf: 'scan', userId: 'u1', fileName: 'x.pdf', textLayer: { updatedAt: 5 } });
    assert.match(await shell.run('cat books/*'), /Found words/);
});
