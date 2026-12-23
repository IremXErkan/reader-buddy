'use strict';

// The EPUB of a PDF: built from the PDF's page text (its text-layer PDF's when there is one) or the source page
// image, and the server routes that keep it beside its PDF.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { once } = require('events');
const yauzl = require('yauzl');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { buildEdition, createPdfEpubs } = require('./pdf-epub');
const { openLibraryStore } = require('./library-store');

const root = path.resolve(__dirname, '..');

// Entries in archive order with their compression method and bytes.
function readZip(buffer) {
    return new Promise((resolve, reject) => {
        yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
            if (error) return reject(error);
            const entries = [];
            zip.on('error', reject);
            zip.on('end', () => resolve(entries));
            zip.on('entry', entry => zip.openReadStream(entry, (streamError, stream) => {
                if (streamError) return reject(streamError);
                const chunks = [];
                stream.on('data', chunk => chunks.push(chunk));
                stream.on('end', () => {
                    entries.push({ name: entry.fileName, method: entry.compressionMethod, data: Buffer.concat(chunks) });
                    zip.readEntry();
                });
            }));
            zip.readEntry();
        });
    });
}
const entryText = (entries, name) => entries.find(entry => entry.name === name)?.data.toString('utf8');

const text = (value, extra = {}, run = {}) => ({ type: 'text', text: value, bbox: { x0: 10, y0: 10, x1: 300, y1: 40 },
    runs: [{ type: 'text', text: value, fontScale: 1, ...run }], ...extra });

test('the EPUB is valid: stored mimetype first, styled text, math, crops, page images and headings', async () => {
    const crop = createCanvas(4, 2).toBuffer('image/png');
    const pages = [
        { page: 1, width: 400, blocks: [
            text('Chapter 9 Interprocess Communication', {}, { fontScale: 1.6, fontWeight: 700 }),
            text('• A list item', { indented: true, space: 2 }),
            { type: 'text', text: 'Other (): all other users & <groups>.', bbox: { x0: 10, y0: 50, x1: 300, y1: 80 },
                runs: [{ type: 'text', text: 'Other (', fontScale: 1 }, { type: 'math', display: false, latex: '\\circ', fontScale: 1 },
                    { type: 'text', text: '): all other users & <groups>.', fontScale: 1 }] },
            { type: 'math', display: true, latex: 'Q_n = \\frac{1}{n}', bbox: { x0: 10, y0: 90, x1: 300, y1: 120 }, label: '(2.5)' },
            { type: 'image', kind: 'figure', imageUrl: '/uploads/pdf/book_x/page-1-v15-native-region-1.png', width: 200, height: 100,
                bbox: { x0: 0, y0: 130, x1: 200, y1: 230 }, alt: 'Source figure', beside: 1, side: 'right' },
            text('Herbert Draper,\nThe Lamia, 1909'),
            text('int main() {\n    return 0;\n}', { preserveWhitespace: true })
        ] },
        { page: 2, image: { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), width: 1273, height: 1800 } }
    ];
    const assets = [];
    const { epub, toc } = await buildEdition({ id: 'book_x_epub', title: 'Kitap & Notlar (EPUB)', pages,
        readAsset: async url => { assets.push(url); return crop; } });
    const entries = await readZip(epub);
    assert.deepEqual(entries.slice(0, 2).map(entry => [entry.name, entry.method]), [['mimetype', 0], ['META-INF/container.xml', 8]]);
    assert.equal(entryText(entries, 'mimetype'), 'application/epub+zip');
    assert.deepEqual(assets, ['/uploads/pdf/book_x/page-1-v15-native-region-1.png']);
    const opf = entryText(entries, 'OEBPS/content.opf');
    assert.match(opf, /<dc:title>Kitap &amp; Notlar \(EPUB\)<\/dc:title>/u);
    assert.match(opf, /<itemref idref="page-1"\/>\s*<itemref idref="page-2"\/>/u);
    assert.match(opf, /href="page-0001\.xhtml" media-type="application\/xhtml\+xml" properties="mathml"/u);
    const first = entryText(entries, 'OEBPS/page-0001.xhtml');
    assert.match(first, /<h2 class="pdf-heading" id="h-1-1"><span style="font-size: 1\.6em; font-weight: 700">Chapter 9 Interprocess Communication<\/span><\/h2>/u);
    // (Two blank rows above it in the source: in the reading system's rows, in ems where it lacks the unit.)
    assert.match(first, /<p style="padding-top: 3em; padding-top: 2lh; text-indent: 1\.8em"><span>• A list item<\/span><\/p>/u);
    assert.match(first, /<span>\): all other users &amp; &lt;groups&gt;\.<\/span>/u);
    assert.match(first, /<math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML"[^>]*>.*\\circ<\/annotation>/su);
    assert.match(first, /<div class="equation"><span class="katex"><math[^>]*display="block"[\s\S]*<span class="equation-number">\(2\.5\)<\/span><\/div>/u);
    // A picture's side text stands beside it, its rows as there.
    assert.match(first, /<div class="figure-row text-right"><figure style="width: 50%"><img src="images\/page-0001-1\.png" width="200" height="100" alt="Source figure"\/><\/figure><div class="figure-side">\s*<p><span>Herbert Draper,\nThe Lamia, 1909<\/span><\/p>\s*<\/div><\/div>/u);
    assert.match(first, /<pre class="source-pre"><span>int main\(\) \{\n {4}return 0;\n\}<\/span><\/pre>/u);
    assert.deepEqual(entries.find(entry => entry.name === 'OEBPS/images/page-0001-1.png').data, crop);
    const second = entryText(entries, 'OEBPS/page-0002.xhtml');
    assert.match(second, /<img src="images\/page-0002\.jpg" width="1273" height="1800" alt="Sayfa 2 \(kaynak sayfa görüntüsü\)"\/>/u);
    assert.equal(entries.find(entry => entry.name === 'OEBPS/images/page-0002.jpg').method, 0, 'Images are stored, not recompressed');
    assert.match(entryText(entries, 'OEBPS/nav.xhtml'), /<a href="page-0001\.xhtml#h-1-1">Chapter 9 Interprocess Communication<\/a>/u);
    assert.deepEqual(toc, [{ title: 'Chapter 9 Interprocess Communication', link: '#chapter-OEBPS/page-0001.xhtml' }]);
});

test('each page is the read PDF’s text, or its source page image when the page has no text', async () => {
    const calls = [];
    const pdfText = {
        pipelineVersion: 15, nativeLayoutVersion: 4,
        getSource: async ({ bookId }) => ({ sourceVersion: 'v-' + bookId }),
        describePdf: async () => ({ sourceVersion: 'v1', totalPages: 4 }),
        async getPdfPage({ bookId, page }) {
            calls.push(['text', bookId, page]);
            // Page 3 holds only a figure; page 4 nothing at all: both are shown as their source page image.
            return { width: 400, blocks: page === 1 ? [text('Page one from the text layer')] : page === 2 ? [{ type: 'math', latex: 'x^2', bbox: { x0: 1, y0: 1, x1: 9, y1: 9 } }]
                : page === 3 ? [{ type: 'image', kind: 'figure', imageUrl: '/uploads/pdf/book_m_text/page-3-v15-native-region-1.png', width: 4, height: 2,
                    bbox: { x0: 0, y0: 0, x1: 4, y1: 2 } }] : [] };
        },
        async renderPageImage({ bookId, page }) {
            calls.push(['image', bookId, page]);
            return { image: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), width: 10, height: 14 };
        }
    };
    const epubs = createPdfEpubs({ pdfText, uploadsDir: os.tmpdir() });
    const book = { id: 'book_m', title: 'Mixed' };
    const textBook = { id: 'book_m_text' };
    const built = await epubs.build({ book, textBook, pdfPath: 'unused.pdf', id: 'book_m_epub', title: 'Mixed (EPUB)' });
    assert.deepEqual(calls, [['text', 'book_m_text', 1], ['text', 'book_m_text', 2], ['text', 'book_m_text', 3], ['image', 'book_m_text', 3],
        ['text', 'book_m_text', 4], ['image', 'book_m_text', 4]]);
    assert.deepEqual([built.textPages, built.totalPages], [2, 4]);
    const entries = await readZip(built.epub);
    assert.match(entryText(entries, 'OEBPS/page-0001.xhtml'), /Page one from the text layer/u);
    assert.match(entryText(entries, 'OEBPS/page-0003.xhtml'), /<img src="images\/page-0003\.jpg"/u);
    // The signature follows the PDF that is read: a text-layer PDF replaces the source's own text.
    assert.notEqual(await epubs.signature({ book, textBook, pdfPath: 'unused.pdf' }), await epubs.signature({ book, textBook: book, pdfPath: 'unused.pdf' }));
});
// --- The server routes, on loopback in VPS mode with an isolated data directory ---
function vectorPdf() {
    // Like "Microsoft Print to PDF": the page is drawn only from filled paths, with no text.
    const pages = ['1 0 0 rg 72 600 300 120 re f', '0 0 1 rg 72 400 300 120 re f'];
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
        `<< /Type /Pages /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`];
    for (const [index, content] of pages.entries()) {
        objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + index * 2} 0 R >>`,
            `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    }
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((object, index) => {
        const offset = pdf.length;
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
        return offset;
    });
    const xref = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}` +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(pdf, 'latin1');
}

async function freePort() {
    const server = net.createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

async function startServer(t) {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-pdf-epub-'));
    await fs.mkdir(path.join(data, 'uploads'), { recursive: true });
    await fs.writeFile(path.join(data, 'empty.env'), '');
    const books = [];
    for (const [id, userId] of [['book_scan_pdf', 'local_user'], ['book_other_pdf', 'user_two']]) {
        const fileName = `${id}_scan.pdf`;
        await fs.writeFile(path.join(data, 'uploads', fileName), vectorPdf());
        books.push({ id, userId, title: id === 'book_scan_pdf' ? 'Taranmış Ders' : id, fileName, bookUrl: '/uploads/' + fileName,
            coverUrl: null, toc: [], addedAt: 1 });
    }
    const { db, books: store } = openLibraryStore(data);
    for (const book of books) store.add(book);
    db.close();
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(root, 'vps', 'server.js')], {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: data, READER_ENV_FILE: path.join(data, 'empty.env'),
            DISABLE_AUTH: 'true', OCR_PYTHON: path.join(data, 'no-ocr-runtime'), ADMIN_UIDS: '', ADMIN_EMAILS: '' }
    });
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-8000); });
    t.after(async () => {
        if (child.exitCode === null) {
            const exited = once(child, 'exit');
            child.kill('SIGTERM');
            await exited;
        }
        await fs.rm(data, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 150; attempt++) {
        if (child.exitCode !== null) throw new Error('Server exited:\n' + logs);
        try {
            const response = await fetch(base + '/api/runtime-config');
            if (response.ok) return { base, data, runtime: await response.json() };
        } catch { /* Starting. */ }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Server did not start:\n' + logs);
}

async function call(base, method, url) {
    const response = await fetch(base + url, { method });
    return { status: response.status, body: await response.json().catch(() => null) };
}

test('a PDF’s EPUB: built on request, reused while current, kept beside the PDF and removed with it', async t => {
    const { base, data } = await startServer(t);
    assert.equal((await call(base, 'POST', '/api/books/book_other_pdf/epub')).status, 404, 'Another account’s PDF stays private');
    const created = await call(base, 'POST', '/api/books/book_scan_pdf/epub');
    assert.equal(created.status, 200);
    const epub = created.body;
    assert.match(epub.id, /^book_scan_pdf_epub_[0-9a-f]{8}$/u);
    assert.deepEqual([epub.title, epub.editionOf, epub.editionKind, epub.fileName, epub.bookUrl, epub.editionPages],
        ['Taranmış Ders (EPUB)', 'book_scan_pdf', 'epub', `${epub.id}.epub`, `/uploads/${epub.id}.epub`, { text: 0, total: 2 }]);
    assert.equal((await call(base, 'POST', '/api/books/book_scan_pdf/epub')).body.id, epub.id, 'An unchanged PDF reuses the built EPUB');
    assert.deepEqual((await call(base, 'GET', '/api/books')).body.map(book => book.id).sort(), ['book_scan_pdf', epub.id].sort());
    assert.equal((await call(base, 'POST', `/api/books/${epub.id}/epub`)).status, 400, 'An EPUB has no EPUB');

    const download = await fetch(base + epub.bookUrl);
    assert.equal(download.status, 200);
    const entries = await readZip(Buffer.from(await download.arrayBuffer()));
    // Without a text layer the pages have no text: the EPUB shows their genuine source pixels, never invented text.
    assert.match(entryText(entries, 'OEBPS/page-0002.xhtml'), /<img src="images\/page-0002\.jpg"/u);
    const image = await loadImage(entries.find(entry => entry.name === 'OEBPS/images/page-0002.jpg').data);
    const canvas = createCanvas(image.width, image.height);
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const [r, g, b] = context.getImageData(Math.round(image.width * 222 / 612), Math.round(image.height * (792 - 460) / 792), 1, 1).data;
    assert.ok(b > 200 && r < 60 && g < 60, `The blue source rectangle is in the page image (${r},${g},${b})`);

    assert.equal((await call(base, 'DELETE', '/api/books/book_scan_pdf')).status, 200);
    assert.deepEqual((await call(base, 'GET', '/api/books')).body, []);
    await assert.rejects(fs.stat(path.join(data, 'uploads', epub.fileName)), { code: 'ENOENT' });
});

test('clearing a PDF’s text removes its EPUB; a new EPUB gets a new identity and still lays out', async t => {
    const { base, data } = await startServer(t);
    const first = (await call(base, 'POST', '/api/books/book_scan_pdf/epub')).body;
    assert.equal((await call(base, 'DELETE', '/api/books/book_scan_pdf/text-layer')).status, 200);
    assert.deepEqual((await call(base, 'GET', '/api/books')).body.map(book => book.id), ['book_scan_pdf']);
    await assert.rejects(fs.stat(path.join(data, 'uploads', first.fileName)), { code: 'ENOENT' });
    const second = (await call(base, 'POST', '/api/books/book_scan_pdf/epub')).body;
    assert.notEqual(second.id, first.id, 'A deleted EPUB’s identity is never reused');
    // The layout queue keeps a deleted book's identity revoked; the new EPUB must still lay out.
    let layout;
    for (let attempt = 0; attempt < 100; attempt++) {
        layout = await fetch(`${base}/api/books/${second.id}/layout`);
        if (layout.status !== 202) break;
        await layout.body?.cancel();
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(layout.status, 200);
});