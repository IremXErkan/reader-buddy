import test from 'node:test';
import assert from 'node:assert/strict';
import { guessLanguage, speakable, speechBatches, stretch, voiceSpeed } from '../../reader-core/reader-tts.js';

test('a voice gets a block’s lines joined, a word broken across lines whole, and its words map back', () => {
    const text = 'This method is more flexible than direct communi-\ncation as it allows\ndifferent modes.';
    const { text: spoken, map } = speakable(text);
    assert.equal(spoken, 'This method is more flexible than direct communication as it allows different modes.');
    for (const word of ['communication', 'allows', 'different']) {
        const at = spoken.indexOf(word);
        assert.equal(text.slice(map[at]).startsWith(word.slice(0, 5)), true, word);
    }
});

test('a stretch ends after a sentence, never at a line break inside one, and grows with its target', () => {
    const paragraph = 'If the receiver is not waiting, signals described in Chap. 6 may be used to interrupt the receiver\n' +
        'which can then receive the message using a signal handler. Alternatively, message depositories called mailboxes\n' +
        'or ports are used in indirect communications. These data storage locations serve similar to post office boxes.';
    // "Chap. 6" is no sentence's end; the line break after "receiver" is none either.
    assert.equal(stretch(paragraph, 120), paragraph.slice(0, paragraph.indexOf('handler.') + 8));
    assert.equal(stretch(paragraph, 300).endsWith('indirect communications.'), true);
    assert.equal(stretch(paragraph, 2000), paragraph);
    // A heading's line ends a stretch before its paragraph (the voice pauses there).
    const headed = '9.2 Theory\nAn important decision on IPC using message passing is whether direct or indirect communication is used\nin the system design of the operating system kernel.';
    assert.equal(stretch(headed, 800), '9.2 Theory');
    // A stretch starting inside a line knows the line's whole length (its rest is not a short heading).
    const inside = 'If the receiver\nis not waiting, signals described in Chap. 6 may be used to interrupt the receiver now.';
    assert.notEqual(stretch(inside, 800, 70), 'If the receiver');
    // Short lines in a row (code) read on, to where prose starts.
    const code = 'int main() {\n  return 0;\n}\nThe program above returns zero to the shell that started it, as every program should.';
    assert.equal(stretch(code, 800), 'int main() {\n  return 0;\n}');
});

test('short blocks share audio while each word still points to the source block and character', () => {
    const heading = { text: 'Chapter 3. Introduction' };
    const paragraph = { text: '  A communi-\ncation channel.' };
    const pieces = [...speechBatches([{ entry: heading, offset: 11 }, { entry: paragraph, offset: 2 }], 'tr-TR-AhmetNeural')];
    assert.equal(pieces.length, 1);
    const [piece] = pieces;
    assert.equal(piece.text, 'Introduction. A communication channel.');
    const [first, second] = piece.spans;
    assert.equal(first.entry, heading);
    assert.equal(second.entry, paragraph);
    for (const word of ['cation', 'channel']) {
        const index = piece.text.indexOf(word) - second.start;
        assert.equal(second.offset + second.map[index], paragraph.text.indexOf(word));
    }
    assert.deepEqual(piece.end, { entry: paragraph, offset: paragraph.text.length });
});

test('long passages without punctuation continue in order with shorter multilingual batches', () => {
    const entry = { text: Array.from({ length: 800 }, (_, i) => 'word' + i).join(' ') };
    for (const [voice, max] of [['en-US-JennyNeural', 960], ['en-US-AndrewMultilingualNeural', 360]]) {
        const pieces = [...speechBatches([{ entry, offset: 0 }], voice)];
        assert.ok(pieces.length > 1);
        assert.ok(pieces.every(piece => piece.text.length <= max));
        assert.equal(pieces.map(piece => piece.text).join(' '), entry.text);
        for (const [index, piece] of pieces.entries()) {
            const { offset } = piece.spans[0];
            assert.equal(piece.text, entry.text.slice(offset, piece.end.offset));
            // Starting playback here must request exactly the text preloaded for this batch.
            assert.equal(speechBatches([{ entry, offset }], voice, index).next().value.text, piece.text);
        }
    }
});

test('the page’s language comes from its text, the declared one only when the text tells nothing', () => {
    assert.equal(guessLanguage('The process may be blocked waiting for this message, and the receiver is not there.'), 'en');
    assert.equal(guessLanguage('Bu kitap, sesli okuma denemesi için yazılmış kısa bir metindir ve çok güzel.'), 'tr');
    assert.equal(guessLanguage('私は学生です。日本語を勉強しています。毎日とても楽しいです。'), 'ja');
    assert.equal(guessLanguage('Это очень интересная книга, и я хочу её прочитать.'), 'ru');
    assert.equal(guessLanguage('abc', 'de-DE'), 'de');
});

test('a speed is what the voice really reaches: 2x at most for the TTS API and Edge’s voices, Google’s rates mapped', () => {
    assert.equal(voiceSpeed({ name: 'en-US-EmmaMultilingualNeural', api: true }).max, 2);
    const edge = voiceSpeed({ name: 'Microsoft Emma Online (Natural) - English (United States)', localService: false });
    assert.deepEqual([edge.max, edge.rate(1.5), edge.rate(3)], [2, 1.5, 2]);
    // Chrome's Google voices speak 4^(rate - 1) times as fast and nothing above rate 2.
    const google = voiceSpeed({ name: 'Google US English', localService: false });
    assert.equal(google.max, 4);
    for (const speed of [0.75, 1, 1.25, 1.5, 2, 3, 4]) assert.ok(Math.abs(4 ** (google.rate(speed) - 1) - speed) < 1e-9, String(speed));
    assert.equal(google.rate(8), 2);
    // A system voice was not measured: its rate is the speed.
    const system = voiceSpeed({ name: 'Microsoft David - English (United States)', localService: true });
    assert.deepEqual([system.max, system.rate(3)], [Infinity, 3]);
});
