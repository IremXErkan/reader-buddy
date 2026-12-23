'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTimeLeft } = require('./src/services/ai/wiki/time-left');

/** Reads books of these sizes in stretches of 60 000 characters, `side` at once, and tells what was foretold on the way. */
function simulate({ sizes, known = sizes, side, secondsPer, closing = 1 }) {
    let now = 0;
    const timeLeft = createTimeLeft({ clock: () => now });
    timeLeft.plan(sizes.map((_, i) => i), closing);
    known.forEach((size, i) => size && timeLeft.size(i, size));
    const queue = sizes.flatMap((size, i) => Array.from({ length: Math.ceil(size / 60000) }, (_, n) => ({ i, key: i + ':' + n, chars: Math.min(60000, size - n * 60000) })));
    const pending = sizes.map((_, i) => queue.filter(part => part.i === i).length);
    const open = [], told = [];
    let n = 0;
    while (queue.length || open.length) {
        while (queue.length && open.length < side) {
            const part = queue.shift();
            timeLeft.size(part.i, sizes[part.i], true);
            const ended = timeLeft.call(part.key, part.chars);
            open.push({ ...part, ended, at: now + part.chars / 60000 * secondsPer * 1000 * [1, .7, 1.3][n++ % 3] });
        }
        const next = open.splice(open.indexOf(open.reduce((a, b) => (b.at < a.at ? b : a))), 1)[0];
        const middle = (now + next.at) / 2;
        now = middle;
        told.push({ now, ...timeLeft.left() });
        now = next.at;
        next.ended();
        timeLeft.answered(next.i, next.key);
        if (!--pending[next.i]) timeLeft.finished(next.i);
    }
    const end = now + closing * secondsPer * 1000;
    return { timeLeft, told: told.map(({ now, ms }) => ({ share: now / end, ms, real: end - now })) };
}

for (const side of [1, 3]) test(`the time left is near the real one with ${side} calls at once and books of very different length`, () => {
    const { told, timeLeft } = simulate({ sizes: [90000, 1200000, 300000, 60000, 700000, 450000], side, secondsPer: 60 });
    assert.equal(told[0].ms, null, 'nothing is said before the first answer');
    for (const { share, ms, real } of told.filter(({ share }) => share > .15 && share < .9)) {
        assert.ok(Math.abs(ms - real) < real * .35, `at ${share.toFixed(2)}: ${Math.round(ms / 1000)} s foretold, ${Math.round(real / 1000)} s real`);
    }
    assert.equal(timeLeft.left(), null, 'nothing is said once all is read');
});

test('a book of unknown length counts as a usual one, known passages and the wait for OCR do not change the pace', async () => {
    let now = 0;
    const timeLeft = createTimeLeft({ clock: () => now });
    timeLeft.plan(['a', 'b', 'c'], 0);
    timeLeft.size('a', 200000, true);
    timeLeft.read('a', 100000);     // came from the store at once
    const ended = timeLeft.call('k', 100000);
    now = 60000;
    ended();
    timeLeft.answered('a', 'k');
    timeLeft.finished('a');
    timeLeft.size('b', 100000);
    assert.equal(timeLeft.left().ms, 120000);
    await timeLeft.ocr(async () => {
        now += 3600000;
        assert.deepEqual(timeLeft.left(), { ms: 120000, ocr: true });
    });
    assert.equal(timeLeft.left().ocr, false);
    timeLeft.restart();
    assert.equal(timeLeft.left().ms, null, 'another model is measured anew');
});
