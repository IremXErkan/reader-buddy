'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const JSZip = require('../reader-core/libs/jszip.min.js');
const { createEpubArchives } = require('./epub-archives');

async function archive(t, name, files, options = {}) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-epub-archives-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const zip = new JSZip();
    for (const [file, body] of Object.entries(files)) zip.file(file, body, options);
    const filename = path.join(directory, name);
    await fs.writeFile(filename, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', comment: 'x'.repeat(300) }));
    return filename;
}
const read = (zip, entry) => new Promise((resolve, reject) => zip.openReadStream(entry, (error, stream) => {
    if (error) return reject(error);
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
}));

test('an archive opened from memory serves every entry byte for byte, also while another is evicted', async t => {
    const files = { 'OEBPS/a.xhtml': '<p>' + 'á'.repeat(5000) + '</p>', 'OEBPS/b.css': 'p{}', 'OEBPS/i.bin': crypto.randomBytes(300_000) };
    for (let i = 0; i < 300; i++) files[`OEBPS/n${i}.xhtml`] = `<p>${i}</p>`;
    const one = await archive(t, 'one.epub', files);
    const two = await archive(t, 'two.epub', { 'x.txt': 'two' }, { compression: 'STORE' });
    const archives = createEpubArchives({ maxArchives: 1 });
    const first = await archives.get(one, await fs.stat(one));
    assert.equal([...first.entries.keys()].filter(name => !name.endsWith('/')).length, Object.keys(files).length);
    const big = read(first.zip, first.entries.get('OEBPS/i.bin'));
    const second = await archives.get(two, await fs.stat(two));   // evicts the first archive while it is read
    assert.equal(archives.size, 1);
    assert.deepEqual(await big, files['OEBPS/i.bin'], 'A read under way finishes after its archive closed');
    assert.equal((await read(second.zip, second.entries.get('x.txt'))).toString(), 'two');
    const again = await archives.get(one, await fs.stat(one));
    for (const [name, body] of Object.entries(files)) assert.deepEqual(await read(again.zip, again.entries.get(name)), Buffer.from(body), name);
    assert.equal((await archives.get(one, await fs.stat(one))).zip, again.zip, 'An unchanged file stays open');
    await fs.writeFile(one, await fs.readFile(two));
    const changed = await archives.get(one, await fs.stat(one));
    assert.notEqual(changed.zip, again.zip, 'A changed file is opened again');
    archives.forget(one);
    archives.closeAll();
    assert.equal(archives.size, 0);
});

test('a file that is not a ZIP is refused and not kept', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-epub-archives-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const filename = path.join(directory, 'bad.epub');
    await fs.writeFile(filename, 'not a zip');
    const archives = createEpubArchives();
    await assert.rejects(archives.get(filename, await fs.stat(filename)));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(archives.size, 0);
});
