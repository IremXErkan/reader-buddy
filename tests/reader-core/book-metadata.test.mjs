import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyLibraryUpload } from '../../reader-core/book-metadata.js';

test('upload classification recognizes document type evidence in Turkish and English', () => {
    assert.equal(classifyLibraryUpload({ fileName: 'MİMARLIK_Ders_Notları.pdf' }), 'notes');
    assert.equal(classifyLibraryUpload({ fileName: 'materials.pdf', subject: 'Lecture Notes' }), 'notes');
    assert.equal(classifyLibraryUpload({ fileName: 'essay.pdf', sample: 'Özet Bulgular ve yöntem. Anahtar Sözcükler: tarih, kent' }), 'article');
    assert.equal(classifyLibraryUpload({ fileName: 'essay.pdf', sample: 'Abstract. Some findings. https://doi.org/10.5555/test' }), 'article');
    assert.equal(classifyLibraryUpload({ fileName: 'novel.epub' }), 'book');
    assert.equal(classifyLibraryUpload({ fileName: 'manual.pdf', sample: 'Copyright. ISBN 978-0-123456-78-9' }), 'book');
    assert.equal(classifyLibraryUpload({ fileName: 'history.pdf', headings: ['Birinci Kısım', '1. Bölüm', '2. Bölüm'] }), 'book');
});

test('weak or incidental signals leave uploads in Other', () => {
    assert.equal(classifyLibraryUpload({ fileName: 'document.pdf', title: 'Research Methods', sample: 'Abstract concepts in mathematics.' }), 'other');
    assert.equal(classifyLibraryUpload({ fileName: 'notes.pdf', sample: 'meeting agenda' }), 'other');
});
