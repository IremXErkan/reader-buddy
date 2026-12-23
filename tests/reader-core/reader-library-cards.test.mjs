import assert from 'node:assert/strict';
import { test } from 'node:test';
import { libraryFileName, librarySearchText } from '../../reader-core/reader-library-cards.js';
import { cleanSettings } from '../../reader-core/reader-device.js';

test('library search compares user filenames and older stored filenames without their storage prefix', () => {
    const old = { id: 'book_123_abcd', fileName: 'book_123_abcd_Sistem_Notu-02.pdf' };
    const uploaded = { ...old, originalFileName: 'İşletim Sistemi – Hafta 2.PDF' };
    assert.equal(libraryFileName(old), 'Sistem_Notu-02.pdf');
    assert.equal(librarySearchText(libraryFileName(old)), 'sistem notu 02.pdf');
    assert.equal(libraryFileName(uploaded), 'İşletim Sistemi – Hafta 2.PDF');
    assert.equal(librarySearchText(libraryFileName(uploaded)), 'isletim sistemi hafta 2.pdf');
    assert.equal(librarySearchText('  KIYI   ÇİZGİSİ  '), 'kiyi cizgisi');
});

test('library view is a validated device setting', () => {
    assert.deepEqual(cleanSettings({ libraryView: 'list', librarySort: 'title' }), { librarySort: 'title', libraryView: 'list' });
    assert.equal(cleanSettings({ libraryView: 'series' }).libraryView, 'series');
    assert.equal(cleanSettings({ libraryView: 'unknown' }).libraryView, undefined);
});
