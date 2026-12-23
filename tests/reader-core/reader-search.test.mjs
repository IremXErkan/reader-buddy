import test from 'node:test';
import assert from 'node:assert/strict';
import { foldQuery, matchingOccurrence, pdfSearchText, searchText } from '../../reader-core/reader-search.js';

const found = (text, query) => searchText(text, foldQuery(query)).map(({ start, end }) => text.slice(start, end));

test('a search ignores case, accents, ligatures, curly quotes and line breaks, and maps back to the source', () => {
    assert.deepEqual(found('İSTANBUL’da ılık bir gün', 'istanbul'), ['İSTANBUL']);
    assert.deepEqual(found('Işık ve ışık', 'isik'), ['Işık', 'ışık']);
    assert.deepEqual(found('Şehir, çiçek, café', 'sehir cicek cafe'), []);
    assert.deepEqual(found('Şehir, çiçek, café', 'çiçek, cafe'), ['çiçek, café']);
    assert.deepEqual(found('the ﬁrst ﬂoor', 'first floor'), ['ﬁrst ﬂoor']);
    assert.deepEqual(found('don’t say “yes”', 'don\'t say "yes"'), ['don’t say “yes”']);
    // A line break or several spaces are one space; soft hyphens are no letters.
    assert.deepEqual(found('carries a\n   lantern through', 'a lantern'), ['a\n   lantern']);
    assert.deepEqual(found('trans­lation', 'translation'), ['trans­lation']);
    // Full-width Latin letters are letters.
    assert.deepEqual(found('俺はＰＣを使う', 'pc'), ['ＰＣ']);
});

test('Chinese and Japanese lines join without spaces, and their voicing marks stay', () => {
    assert.deepEqual(found('東京\n都庁', '東京都'), ['東京\n都']);
    assert.deepEqual(found('かがみ', 'が'), ['が']);
    assert.deepEqual(found('かがみ', 'かか'), []);
    // Characters outside the basic plane map back whole.
    assert.deepEqual(found('𠮷野家の𠮷', '𠮷'), ['𠮷', '𠮷']);
});

test('a PDF page joins a word hyphenated at a line end', () => {
    const items = [{ str: 'An impor-', hasEOL: true }, { str: 'tant decision', hasEOL: true }, { type: 'beginMarkedContent' }, { str: 'Re-', hasEOL: true }, { str: 'Use', hasEOL: false }];
    assert.equal(pdfSearchText(items), 'An important decision\nRe-\nUse');
});

test('the shown page’s match is the one with the same surroundings, else the same count', () => {
    const searched = searchText('Header IPC\nThe IPC call returns. Later IPC ends.', foldQuery('ipc'));
    // The page shows the header last: the second searched match is the shown first one.
    const shown = searchText('The IPC call returns. Later IPC ends. Header IPC', foldQuery('ipc'));
    assert.equal(matchingOccurrence(shown, { ...searched[1], occurrence: 1 }), 0);
    assert.equal(matchingOccurrence(shown, { ...searched[0], occurrence: 0 }), 2);
    assert.equal(matchingOccurrence([], searched[0]), -1);
});
