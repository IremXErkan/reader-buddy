'use strict';

// Kitapta ara on the server: an EPUB's chapters and a PDF's pages are searched from disk and only the hits are sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { createBookSearch, htmlText, archivePreview } = require('./book-search');
const createPdfText = require('./pdf-text');
const { makeEpub } = require('../tests/helpers/reader-fixtures.cjs');

async function collect(search, book, query) {
    const events = [];
    await (await search.prepare(book, query))(event => events.push(event), new AbortController().signal);
    return { events, hits: events.flatMap(event => event.hits || []), done: events.at(-1).done };
}

test('a chapter’s text is the body the reader shows, without what it removes', () => {
    const html = '<?xml version="1.0"?><html><head><title>Title</title><style>p{}</style></head><body><p>Caf&eacute; &amp; ' +
        '<em>tea</em>&#8217;s</p><script>var hidden;</script><!-- note --><form><p>gone</p></form><p>&#x4E00;&nbsp;end</p></body></html>';
    assert.equal(htmlText(html), 'Café & tea’s一 end');
});

test('classification previews a compressed HTMLZ prefix without scanning the entire document', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-preview-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 5 }));
    const JSZip = require('../reader-core/libs/jszip.min.js');
    const zip = new JSZip();
    zip.file('index.html', '<body>Only the opening' + ' '.repeat(500000) + 'Never reach this</body>');
    const file = path.join(directory, 'book.htmlz');
    await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    assert.equal(await archivePreview(file, { sampleChars: 800 }), 'Only the opening');
    await assert.rejects(archivePreview(file, { signal: AbortSignal.abort(), sampleChars: 800 }), { name: 'AbortError' });
});

test('the server searches EPUB chapters and PDF pages in order and refuses a single letter', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-search-'));
    const pdfText = createPdfText(directory);
    t.after(async () => {
        await pdfText.shutdown();
        await fs.rm(directory, { recursive: true, force: true });
    });
    const epub = await makeEpub(directory);
    const epubName = 'book_search_epub_journey.epub';
    await fs.rename(epub.file, path.join(directory, epubName));
    const pdfName = 'book_search_pdf_typography.pdf';
    await fs.copyFile(path.join(__dirname, '..', 'tests', 'fixtures', 'typography-outline.pdf'), path.join(directory, pdfName));
    const search = createBookSearch({ pdfText, pdfPathFor: book => path.join(directory, book.fileName),
        archivePathFor: book => path.join(directory, book.fileName) });
    const epubBook = { id: 'book_search_epub', fileName: epubName };
    const pdfBook = { id: 'book_search_pdf', fileName: pdfName };

    const passage = await collect(search, epubBook, 'later  PASSAGE 37');
    assert.deepEqual(passage.hits.map(hit => [hit.section, hit.excerpt.match]), [[1, 'Later passage 37']]);
    assert.deepEqual(passage.done, { withText: 2, capped: false });
    // Every paragraph of both chapters, in chapter order, with the text around each match.
    const lantern = await collect(search, epubBook, 'lantern');
    assert.equal(lantern.hits.length, 110);
    assert.deepEqual([...new Set(lantern.hits.map(hit => hit.section))], [0, 1]);
    assert.match(lantern.hits[0].excerpt.before, /carries a $/);

    const page = await collect(search, pdfBook, 'typography document, page 3.');
    assert.deepEqual(page.hits.map(hit => hit.section), [2]);
    assert.equal(page.events.find(event => event.total).total, 4);
    await assert.rejects(search.prepare(pdfBook, 'a'), { statusCode: 400 });
});
