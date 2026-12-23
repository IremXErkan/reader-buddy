import test from 'node:test';
import assert from 'node:assert/strict';
import { createFinishedMarks, createWikiWork } from '../../reader-core/wiki-work.js';

const shelf = () => [{ id: 'v1' }, { id: 'v2', finishedAt: 5 }, undefined, { id: 'v4' }];
const read = books => books.filter(book => book?.finishedAt).map(({ id }) => id);

test('what the reader calls read holds at once, and of several quick choices only the last is saved', async () => {
    const books = shelf(), calls = [];
    let answer;
    const mark = createFinishedMarks((...lists) => { calls.push(lists); return new Promise(done => { answer = done; }); });
    const first = mark(books, 1);
    assert.deepEqual(read(books), ['v1'], 'the screen does not wait for the server');
    await new Promise(setImmediate);
    const second = mark(books, 2), third = mark(books, 4);
    assert.deepEqual(read(books), ['v1', 'v2', 'v4']);
    answer();
    assert.equal(await first, false, 'another choice came in between');
    assert.equal(await second, false);
    await new Promise(setImmediate);
    answer();
    assert.equal(await third, true);
    assert.deepEqual(calls, [[['v1'], ['v2', 'v4']], [['v1', 'v2', 'v4'], []]]);
});

test('a choice that could not be saved gives way to what is saved', async () => {
    const books = shelf();
    let fails = false;
    const mark = createFinishedMarks(async () => { if (fails) throw new Error('bağlantı yok'); });
    await mark(books, 1);
    fails = true;
    const lost = [mark(books, 4), mark(books, 3)];
    assert.equal(await lost[0], false);
    await assert.rejects(lost[1], /bağlantı yok/);
    assert.deepEqual(read(books), ['v1']);
});

test('a correction is asked after until it is over, however long nothing else runs', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const remark = (running, titles) => ({ pages: null, pictures: [], remark: { running, bookId: 'v1', changed: titles.map(title => ({ title })) } });
    const answers = [{ pages: null, pictures: [], remark: null }, remark(true, ['Mara']), remark(false, ['Mara', 'Pell'])];
    const sent = [], seen = [];
    const work = createWikiWork({
        service: { work: async () => answers.shift(), remark: async (...told) => { sent.push(told); return remark(true, []); }, dropRemark: async () => ({ pages: null, pictures: [], remark: null }) },
        onChange: before => seen.push([before.remark?.changed.length ?? null, work.remark()?.running ?? null, work.remark()?.changed.length ?? null])
    });
    const later = async () => { t.mock.timers.tick(4000); await new Promise(setImmediate); };
    work.start();
    await new Promise(setImmediate);
    await later();
    assert.equal(answers.length, 2, 'nothing runs, so nothing is asked');
    await work.amend('v1', { text: 'Mara eksik' });
    assert.deepEqual(sent, [['v1', { text: 'Mara eksik' }]]);
    await later();
    await later();
    await later();
    assert.deepEqual(seen, [[null, null, null], [null, true, 0], [0, true, 1], [1, false, 2]]);
    await work.dropRemark();
    assert.equal(work.remark(), null);
    work.stop();
});
