import test from 'node:test';
import assert from 'node:assert/strict';
import { answerLines } from '../../reader-core/reader-calls.js';

/** The lines as they stand on the screen. */
const shown = text => answerLines(text).map(({ depth, item, key, text }) => ' '.repeat(depth * 2 - (item ? 2 : 0)) + (item ? '- ' : '') + [key, text].filter(part => part !== undefined).join(' ').trimEnd());

test('an answer in JSON reads as an outline, plain values of a list in one line', () => {
    assert.deepEqual(shown(JSON.stringify({
        map: { summary: 'Edda keeps\nthe lamp.', notes: [] },
        wiki: { groups: [{ title: 'People', articles: [{ title: 'Edda', visualTraits: ['tall', 'white hair'], paragraphs: [{ text: 'She said "no".', source: 'C1#2' }, { text: 'x', source: 'C2#1' }] }] }] }
    })), [
        'map',
        '  summary Edda keeps\nthe lamp.',
        '  notes',
        'wiki',
        '  groups',
        '  - title People',
        '    articles',
        '    - title Edda',
        '      visualTraits tall, white hair',
        '      paragraphs',
        '      - text She said "no".',
        '        source C1#2',
        '      - text x',
        '        source C2#1'
    ]);
    assert.deepEqual(shown('[1, "two", {"a": true}]'), ['- 1', '- two', '- a true']);
});

test('while it is being written every beginning of an answer already reads like the whole', () => {
    const whole = '```json\n{"wiki":{"groups":[{"title":"Ki\\u015filer \\\\ \\"x\\"","articles":[{"title":"Edda","n":[1,2]}]}]}}\n```\nThat is all.';
    const last = answerLines(whole);
    assert.equal(last[2].text, 'Kişiler \\ "x"');
    assert.deepEqual(last.at(-1), { depth: 0, text: 'That is all.' });
    for (let length = 9; length < whole.indexOf('\n```\n'); length++) {
        const lines = answerLines(whole.slice(0, length));
        lines.forEach((line, i) => {
            assert.deepEqual([line.depth, line.item, line.key], [last[i].depth, last[i].item, last[i].key], `${length}: ${whole.slice(0, length)}`);
            assert.ok(last[i].text.startsWith(line.text), `${length}: ${line.text}`);
        });
    }
});

test('any other answer stays as it stands, the tags of a page set apart', () => {
    assert.deepEqual(shown('@page 0\n@lead Edda keeps the lamp. [101]\n\nA line of her page.'), ['@page 0', '@lead Edda keeps the lamp. [101]', '', 'A line of her page.']);
    assert.deepEqual(answerLines('A page\n@look').map(({ key }) => key), [undefined, '@look']);
    assert.deepEqual(shown('{"formula":"\\(x\\)","title":"cut'), ['formula \\(x\\)', 'title cut']);
});
