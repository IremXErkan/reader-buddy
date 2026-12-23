import test from 'node:test';
import assert from 'node:assert/strict';
import { compareLocators, progressVerdict, cleanBookmark, cleanSync, storedPosition } from '../../reader-core/reader-position.js';

const at = (section, char, ratio = 0) => ({ readerPosition: { locator: { section, char, ratio } } });
const stored = { ...at(3, 900), positionRevision: 7 };
const sync = (base, intent = 'read') => ({ base, intent, device: { id: 'phone-device-0001', kind: 'phone', label: 'Telefon' } });

test('positions compare by section, then source character, then fraction of the section', () => {
    assert.ok(compareLocators({ section: 2, char: 9000 }, { section: 3, char: 0 }) < 0);
    assert.ok(compareLocators({ section: 3, char: 901 }, { section: 3, char: 900 }) > 0);
    assert.equal(compareLocators({ section: 3, char: null, ratio: 0.5 }, { section: 3, char: 10, ratio: 0.5 }), 0);
    assert.ok(compareLocators({ section: 3, ratio: 0.2 }, { section: 3, ratio: 0.6 }) < 0);
    assert.equal(compareLocators(null, { section: 1 }), null, 'An unknown place cannot be ordered');
    assert.equal(compareLocators({ section: -1 }, { section: 1 }), null);
});

test('a device that saw the newest revision may move anywhere, also back', () => {
    assert.equal(progressVerdict(stored, at(0, 0), sync(7)).accept, true);
});

test('a device behind the newest revision cannot move the position back by reading', () => {
    assert.deepEqual(progressVerdict(stored, at(3, 120), sync(5)), { accept: false, reason: 'behind' });
    assert.deepEqual(progressVerdict(stored, at(1, 5000), sync(null)), { accept: false, reason: 'behind' },
        'A view opened from an old link has no revision and stays behind');
});

test('a stale device may still move forward, and an explicit jump is always the reader’s choice', () => {
    assert.equal(progressVerdict(stored, at(3, 900), sync(5)).accept, true, 'The same place is not behind');
    assert.equal(progressVerdict(stored, at(4, 0), sync(5)).accept, true);
    assert.equal(progressVerdict(stored, at(0, 0), sync(5, 'navigate')).accept, true);
});

test('writes require sync information, and a stored position without a locator is replaced', () => {
    assert.deepEqual(progressVerdict(stored, at(0, 0), undefined), { accept: false, reason: 'missing-sync' });
    assert.deepEqual(progressVerdict(stored, at(0, 0), null), { accept: false, reason: 'missing-sync' });
    assert.equal(progressVerdict({ readerPosition: { chapterIndex: 3 } }, at(0, 0), sync(null)).accept, true,
        'A stored position without a locator cannot be ordered and is replaced');
    assert.equal(cleanSync({ base: -1, intent: 'jump', device: { id: 'x' } }).base, null);
    assert.equal(cleanSync({ base: 2, intent: 'jump' }).intent, 'read');
});

test('bookmarks keep one sentence and reject unusable places', () => {
    const bookmark = cleanBookmark({
        chapterIndex: 2, localPage: 4, globalPage: 19, scrollRatio: 0.4, layoutKey: 'k', readingMode: 'paged',
        anchor: { char: 1234, top: 0, paged: true }, length: 87, excerpt: 'She opened the door.', textSource: 'native',
        locator: { section: 2, char: 1234, ratio: 0.4 }, createdAt: 5, device: { id: 'phone-device-0001', kind: 'phone', label: 'Telefon' },
        extra: '<script>'
    });
    assert.equal(bookmark.anchor.char, 1234);
    assert.equal(bookmark.length, 87);
    assert.equal(bookmark.textSource, 'native');
    assert.equal(cleanBookmark({ ...bookmark, textSource: 'ocr' }).textSource, null);
    assert.equal('extra' in bookmark, false);
    assert.equal(cleanBookmark(null), null);
    assert.throws(() => cleanBookmark({ chapterIndex: 0, localPage: 0, anchor: { char: -1 }, locator: { section: 0 } }), TypeError);
    assert.throws(() => cleanBookmark('page 4'), TypeError);
    assert.deepEqual(Object.keys(storedPosition({ ...stored, bookmark })).sort(),
        ['bookmark', 'pageIndex', 'positionDevice', 'positionRevision', 'positionUpdatedAt', 'progress', 'readerPosition']);
});
