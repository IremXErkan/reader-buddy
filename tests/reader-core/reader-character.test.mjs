import test from 'node:test';
import assert from 'node:assert/strict';
import { spokenText, speechPieces, createMouth } from '../../reader-core/reader-character.js';

test('an answer is said without citations, markup, code or addresses', () => {
    assert.equal(spokenText('## Selam!\n\n- **Ron** ile *satranç* oynadık [S1].\n- Ayrıntı [[S2|Bölüm 3]] ve [şu sayfa](https://a.b/c)\n```js\nkod();\n```\nBkz. https://x.y/z'),
        'Selam! Ron ile satranç oynadık. Ayrıntı ve şu sayfa. Bkz.');
    assert.equal(spokenText('---\n\n[S1]'), '');
});

test('speech is cut between sentences and starts with the first one alone', () => {
    const sentence = i => `Bu ${i}. cümle değil ama yeterince uzun bir söz.`.replace('. cümle', ' numaralı cümle');
    const text = Array.from({ length: 12 }, (_, i) => sentence(i)).join(' ');
    const pieces = speechPieces(text, 200);
    assert.equal(pieces[0], sentence(0));
    assert.equal(pieces.join(' '), text);
    assert.ok(pieces.every(piece => piece.length <= 200 && piece.endsWith('.')));
    const long = 'kelime '.repeat(400).trim();
    assert.ok(speechPieces(long, 300).every(piece => piece.length <= 300 && !/^elime|kelim$/.test(piece)));
    assert.deepEqual(speechPieces(''), []);
});

test('the mouth moves alike on slow and fast screens', () => {
    const openShare = hz => {
        const mouth = createMouth(), step = 1000 / hz;
        let open = 0, all = 0;
        for (let now = 0; now < 8000; now += step, all++) open += mouth.step(now, 0.1 + 0.08 * Math.sin(now / 45), true);
        return open / all;
    };
    const usual = openShare(60);
    assert.ok(usual > 0.25 && usual < 0.75, String(usual));
    for (const hz of [30, 120, 180, 240]) assert.ok(Math.abs(openShare(hz) - usual) < 0.12, hz + ' Hz: ' + openShare(hz) + ' / ' + usual);
});

test('the mouth moves with the voice and never stays open', () => {
    const mouth = createMouth();
    let opened = 0, longest = 0, since = null;
    for (let now = 0; now < 4000; now += 16) {
        const open = mouth.step(now, 0.12 + 0.05 * Math.sin(now / 60), true);
        if (open && since === null) { since = now; opened++; }
        if (!open && since !== null) { longest = Math.max(longest, now - since); since = null; }
    }
    assert.ok(opened > 8, `${opened} syllables`);
    assert.ok(longest <= 200, `${longest} ms`);
    for (let now = 4000; now < 5000; now += 16) mouth.step(now, 0, true);
    assert.equal(mouth.step(5000, 0, true), false);
    assert.equal(createMouth().step(100, 0.5, false), false);
});
