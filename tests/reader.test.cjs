'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const { makeEpub, makePdfGraphics, makeHtmlz, makeIllustratedEpub, makeImageGapEpub, makeSemanticEpub,
    makeScannedPdf } = require('./helpers/reader-fixtures.cjs');
const root = path.resolve(__dirname, '..');
const requireLocal = createRequire(path.join(root, 'local/package.json'));
const { createCanvas, loadImage } = requireLocal('@napi-rs/canvas');
const { openLibraryStore } = requireLocal('./library-store');
const TEST_WORKER_SECRET = 'isolated-reader-worker-secret-1234567890';
let browser;
let fixtureDirectory;
let epubFixture;
let pdfGraphicsFixture;
let htmlFixture;
let illustratedEpubFixture;
let imageGapEpubFixture;
let semanticEpubFixture;
let scannedPdfFixture;
let uploadFixtures;

let setup;
before(() => setup = (async () => {
    fixtureDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-generated-fixtures-'));
    epubFixture = await makeEpub(fixtureDirectory);
    pdfGraphicsFixture = await makePdfGraphics(fixtureDirectory);
    htmlFixture = await makeHtmlz(fixtureDirectory);
    illustratedEpubFixture = await makeIllustratedEpub(fixtureDirectory);
    imageGapEpubFixture = await makeImageGapEpub(fixtureDirectory);
    semanticEpubFixture = await makeSemanticEpub(fixtureDirectory);
    scannedPdfFixture = await makeScannedPdf(fixtureDirectory);
    uploadFixtures = await Promise.all([
        makeEpub(fixtureDirectory, 'First background journey'),
        makeEpub(fixtureDirectory, 'Second background journey')
    ]);
    const { default: puppeteer } = await import(pathToFileURL(requireLocal.resolve('puppeteer')).href);
    // Cold navigations must release old emulator RPCs, not freeze them in BFCache.
    browser = await puppeteer.launch({
        executablePath: process.env.READER_TEST_BROWSER_EXECUTABLE || undefined,
        headless: true,
        // Windows Edge can exit its launcher before Puppeteer sees the relaunched process.
        args: ['--disable-features=BackForwardCache',
            ...(process.platform === 'win32' ? ['--edge-skip-compat-layer-relaunch'] : [])]
    });
})());
after(async () => {
    // When a name filter selects no test, node:test starts this hook while before() is
    // still launching the browser; closing only after setup keeps the run from hanging.
    await setup?.catch(() => {});
    try { await browser?.close(); }
    finally { if (fixtureDirectory) await fs.rm(fixtureDirectory, { recursive: true, force: true }); }
});

async function availablePort() {
    const socket = net.createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    return port;
}

async function startReader(mode, t) {
    const data = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-regression-'));
    let child;
    t.after(async () => {
        try {
            if (child?.pid && child.exitCode === null && child.signalCode === null) {
                const exited = once(child, 'exit');
                child.kill('SIGTERM');
                const forceStop = setTimeout(() => child.kill('SIGKILL'), 5000);
                try { await exited; } finally { clearTimeout(forceStop); }
            }
        } finally {
            await fs.rm(data, { recursive: true, force: true });
        }
    });
    await fs.mkdir(path.join(data, 'uploads'));
    await fs.writeFile(path.join(data, 'empty.env'), '');
    const books = [];
    for (const [id, fixture] of [
        ['book_test_typography', 'typography-outline.pdf'],
        ['book_test_no_outline', 'without-outline.pdf']
    ]) {
        const fileName = `${id}_${fixture}`;
        await fs.copyFile(path.join(__dirname, 'fixtures', fixture), path.join(data, 'uploads', fileName));
        books.push({ id, title: fixture, fileName, userId: 'local_user',
            bookUrl: '/uploads/' + fileName, coverUrl: null,
            // A stale library record must not replace the source PDF's bookmarks.
            toc: [{ title: 'Stale library bookmark', link: '#unrelated' }] });
    }
    const epubName = 'book_test_epub_generated.epub';
    await fs.copyFile(epubFixture.file, path.join(data, 'uploads', epubName));
    books.push({ id: 'book_test_epub', title: epubFixture.title, fileName: epubName,
        userId: 'local_user', bookUrl: '/uploads/' + epubName, coverUrl: null,
        toc: [{title: 'First journey', link: '#chapter-OEBPS/first.xhtml'},
            {title: 'Later journey', link: '#chapter-OEBPS/later.xhtml'}] });
    const graphicsName = 'book_test_pdf_graphics_generated.pdf';
    await fs.copyFile(pdfGraphicsFixture.file, path.join(data, 'uploads', graphicsName));
    books.push({ id: 'book_test_pdf_graphics', title: pdfGraphicsFixture.title, fileName: graphicsName,
        userId: 'local_user', bookUrl: '/uploads/' + graphicsName, coverUrl: null, toc: [] });
    const htmlName = 'book_test_html_generated.htmlz';
    await fs.copyFile(htmlFixture.file, path.join(data, 'uploads', htmlName));
    books.push({ id: 'book_test_html', title: htmlFixture.title, fileName: htmlName,
        userId: 'local_user', bookUrl: '/uploads/' + htmlName, coverUrl: null, toc: [] });
    const portraitsName = 'book_test_portraits_generated.epub';
    await fs.copyFile(illustratedEpubFixture.file, path.join(data, 'uploads', portraitsName));
    books.push({ id: 'book_test_portraits', title: illustratedEpubFixture.title, fileName: portraitsName,
        userId: 'local_user', bookUrl: '/uploads/' + portraitsName, coverUrl: null, toc: [] });
    const gapsName = 'book_test_image_gaps_generated.epub';
    await fs.copyFile(imageGapEpubFixture.file, path.join(data, 'uploads', gapsName));
    books.push({ id: 'book_test_image_gaps', title: imageGapEpubFixture.title, fileName: gapsName,
        userId: 'local_user', bookUrl: '/uploads/' + gapsName, coverUrl: null, toc: [] });
    const semanticName = 'book_test_semantic_generated.epub';
    await fs.copyFile(semanticEpubFixture.file, path.join(data, 'uploads', semanticName));
    books.push({ id: 'book_test_semantic', title: semanticEpubFixture.title, fileName: semanticName,
        userId: 'local_user', bookUrl: '/uploads/' + semanticName, coverUrl: null, toc: [] });
    const scannedName = 'book_test_scan_generated.pdf';
    await fs.copyFile(scannedPdfFixture.file, path.join(data, 'uploads', scannedName));
    books.push({ id: 'book_test_scan', title: scannedPdfFixture.title, fileName: scannedName,
        userId: 'local_user', bookUrl: '/uploads/' + scannedName, coverUrl: null, toc: [] });
    const { db, books: store } = openLibraryStore(data);
    for (const book of books) store.add(book);
    db.close();
    const port = await availablePort();
    const base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [path.join(root, mode, 'server.js')], {
        cwd: root,
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), READER_MODE: mode,
            DATA_DIR: data, READER_ENV_FILE: path.join(data, 'empty.env'), DISABLE_AUTH: 'true',
            DISABLE_SPEECH: 'true',
            OCR_PYTHON: path.join(data, 'no-ocr-runtime'), TESSERACT_EXE: path.join(data, 'no-tesseract'),
            // A home worker may take text jobs on the VPS; in these tests the test itself plays that worker.
            ...(mode === 'vps' ? { WORKER_SECRET: TEST_WORKER_SECRET } : {}) },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let logs = '';
    let spawnError;
    child.on('error', error => { spawnError = error; });
    for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', chunk => { logs = (logs + chunk.toString()).slice(-32768); });
    }
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        if (spawnError) throw spawnError;
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('Reader exited:\n' + logs);
        let runtime = null;
        try {
            const response = await fetch(base + '/api/runtime-config', { signal: AbortSignal.timeout(1000) });
            if (response.ok) runtime = await response.json();
        } catch { /* Starting. */ }
        if (runtime) {
            assert.equal(runtime.mode, mode);
            assert.equal(runtime.authEnabled, false, 'Only the isolated loopback instance may disable auth');
            return base;
        }
        await delay(50);
    }
    throw new Error('Reader did not become ready:\n' + logs);
}

const { openPdf, openSidebar, visibleTypography, waitForPages, openPageJump, jumpTo, visiblePassage, speakWord,
    selectionStartsView, pagedWords, pagedWordShown, readerSpokenWord, rememberReaderSpeechDom,
    readerSpeechDomIntact, withReaderSpeech, setSpeechReadingMode, openReaderSpeech, speechState, closeReaderSpeech,
    turnSpeechPage, advanceReaderSpeech, visibleIllustration, observeNativeGraphics, readLibrary, waitForLibrary,
    PHONE, TABLET, readReaderSettings, writeReaderSettings, patchReaderSettings, storedBook, eventually, firstShownPassage } = require('./helpers/reader-page.cjs');

async function openDevice(contexts, base, profile) {
    const context = await browser.createBrowserContext();
    contexts.push(context);
    const page = await context.newPage();
    await page.setUserAgent(profile.userAgent);
    await page.setViewport(profile.viewport);
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelectorAll('.book-card').length > 0, { timeout: 30000 });
    return page;
}

for (const mode of ['local', 'vps']) {
    test(`${mode}: real reader parity regressions`, { timeout: 420000 }, async t => {
        const base = await startReader(mode, t);
        const context = await browser.createBrowserContext();
        t.after(() => context.close());
        const page = await context.newPage();
        await page.setViewport({ width: 1400, height: 960 });
        await page.goto(base, { waitUntil: 'domcontentloaded' });
        await writeReaderSettings(page, {
            readingMode: 'paged', pdfLayout: 'text-only', fontFamily: 'original',
            fontSize: '28', lineHeight: '2.0', textColor: '#9ddeac'
        });

        await t.test('mixed faces preserve word-level emphasis and relative sizes', async () => {
            await openPdf(page, base);
            const runs = await page.evaluate(visibleTypography);
            assert.equal(runs.regular.style, 'normal');
            assert.equal(runs.italic.style, 'italic');
            assert.equal(runs.following.style, 'normal', 'Italic must not leak into the following words');
            assert.ok(runs.bold.weight >= 600 && runs.regular.weight < 600);
            assert.match(runs.mono.family, /monospace/i);
            assert.match(runs.sans.family, /sans-serif/i);
            assert.match(runs.sans.style, /italic|oblique/);
            assert.ok(Math.abs(runs.larger.size / runs.regular.size - 22 / 14) < 0.01);
            assert.ok(Math.abs(runs.smaller.size / runs.regular.size - 10 / 14) < 0.01);
        });

        await t.test('font, color and size overrides retain emphasis and size ratios after reopening', async () => {
            await openPdf(page, base);
            await openSidebar(page, 'settings');
            await page.select('#font-family-select', "'Inter', sans-serif");
            await page.$eval('#font-size-slider', element => {
                element.focus(); element.value = '32'; element.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await page.$eval('#text-color-picker', element => {
                element.value = '#e8c18a'; element.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await page.$eval('#side-padding-slider', element => {
                element.value = '70'; element.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await page.click('#settings-close');
            const verify = async () => {
                await page.waitForFunction(() => {
                    const span = Array.from(document.querySelectorAll('.pdf-text-block span'))
                        .find(element => element.textContent.includes('He whispered'));
                    return span && getComputedStyle(span).fontSize === '32px' &&
                        getComputedStyle(span).color === 'rgb(232, 193, 138)';
                }, { timeout: 10000 });
                const runs = await page.evaluate(visibleTypography);
                for (const run of Object.values(runs)) {
                    assert.match(run.family, /Inter/);
                    assert.equal(run.color, 'rgb(232, 193, 138)');
                }
                assert.equal(runs.italic.style, 'italic');
                assert.equal(runs.following.style, 'normal');
                assert.ok(runs.bold.weight >= 600 && runs.regular.weight < 600);
                assert.ok(Math.abs(runs.larger.size / runs.regular.size - 22 / 14) < 0.01);
                assert.ok(Math.abs(runs.smaller.size / runs.regular.size - 10 / 14) < 0.01);
                assert.equal(await page.$eval('#book-content', el => getComputedStyle(el).paddingLeft), '70px');
            };
            await verify();
            await page.reload({ waitUntil: 'domcontentloaded' });
            await openPdf(page, base);
            await verify();
        });

        await t.test('nested source bookmarks navigate both named and page-reference destinations', async () => {
            await openPdf(page, base, 'book_test_typography', 1);
            await openSidebar(page, 'toc');
            await waitForPages(page);
            const outline = await page.$$eval('#toc-list a', links => links.map(link => ({
                title: link.textContent, page: Number(link.dataset.pdfPage),
                parent: link.closest('ul').parentElement.querySelector(':scope > a')?.textContent ?? null
            })));
            assert.deepEqual(outline, [
                { title: 'First chapter', page: 2, parent: null },
                { title: 'Nested section', page: 3, parent: 'First chapter' },
                { title: 'Last chapter', page: 4, parent: null }
            ]);
            await page.click('#toc-list a[data-pdf-page="3"]');
            await page.waitForFunction(() => document.querySelector('.pdf-page-text')?.textContent.includes('page 3.'),
                { timeout: 10000 });
            await openSidebar(page, 'toc');
            await page.click('#toc-list a[data-pdf-page="4"]');
            await page.waitForFunction(() => document.querySelector('.pdf-page-text')?.textContent.includes('page 4.'),
                { timeout: 10000 });
            await page.waitForSelector('#link-return-toast:not([hidden]):not(:disabled)');
            assert.match(await page.$eval('#link-return-toast', button => button.textContent), /Son gidilen sayfaya dön · Sayfa 3/u);
            await page.click('#link-return-toast');
            await page.waitForFunction(() => !document.getElementById('link-return-toast').disabled &&
                document.getElementById('paged-page-text').textContent.startsWith('Sayfa 3 /'));
            assert.match(await page.$eval('#link-return-toast', button => button.textContent), /Son gidilen sayfaya dön · Sayfa 1/u);
            await page.click('#link-return-toast');
            await page.waitForFunction(() => document.getElementById('link-return-toast').hidden &&
                document.getElementById('paged-page-text').textContent.startsWith('Sayfa 1 /'));
        });

        await t.test('sparse PDF pages keep a dedication and an off-centre note at their own source positions', async () => {
            for (const [number, label, x, y] of [[3, 'For you', .5, .5], [4, 'Note', .74, .78]]) {
                await page.goto(`${base}/book/book_test_pdf_graphics?page=${number}`, { waitUntil: 'domcontentloaded' });
                const selector = `#pdf-text-${number} .pdf-text-block`;
                await page.waitForSelector(selector, { visible: true });
                const position = await page.$eval(selector, block => {
                    const column = block.closest('.pdf-page-text').getBoundingClientRect();
                    const range = document.createRange();
                    range.selectNodeContents(block);
                    const rect = range.getBoundingClientRect();
                    return { text: range.toString(), x: (rect.left + rect.width / 2 - column.left) / column.width,
                        y: (rect.top + rect.height / 2 - column.top) / column.height };
                });
                assert.equal(position.text, label);
                assert.ok(Math.abs(position.x - x) < .06 && Math.abs(position.y - y) < .04, JSON.stringify(position));
            }
        });

        await t.test('native PDF links are clickable in text and source while linked rows stay separate', async () => {
            await openPdf(page, base, 'book_test_typography', 1);
            await page.waitForFunction(() => document.querySelectorAll('#pdf-text-1 a.pdf-source-link').length === 3,
                { timeout: 10000 });
            const links = await page.$$eval('#pdf-text-1 a.pdf-source-link', anchors => anchors.map(anchor => ({
                text: anchor.textContent.trim(), page: Number(anchor.dataset.pdfPage) || null,
                href: anchor.href, target: anchor.target, rel: anchor.rel,
                paragraph: anchor.closest('.pdf-text-block')?.textContent.trim(),
                decoration: getComputedStyle(anchor).textDecorationLine
            })));
            assert.deepEqual(links.map(({ text, page: destination, paragraph }) => [text, destination, paragraph]), [
                ['First linked chapter', 2, 'First linked chapter'],
                ['Second linked chapter', 3, 'Second linked chapter'],
                ['Project website', null, 'Project website']
            ]);
            assert.ok(links.every(link => link.decoration.includes('underline')));
            assert.equal(links[2].href, 'https://example.org/');
            assert.equal(links[2].target, '_blank');
            assert.match(links[2].rel, /noopener/u);

            await page.click('#pdf-text-1 a[data-pdf-page="2"]');
            await page.waitForFunction(() => Number(new URLSearchParams(location.search).get('page')) === 2 &&
                document.querySelector('#pdf-text-2')?.textContent.includes('page 2.'), { timeout: 10000 });

            await openPdf(page, base, 'book_test_typography', 1);
            await openSidebar(page, 'settings');
            await page.select('#pdf-layout', 'text-right');
            await page.click('#settings-close');
            await page.waitForFunction(() => document.querySelectorAll('.pdf-link-layer a').length === 3,
                { timeout: 10000 });
            await page.locator('.pdf-link-layer a[data-pdf-page="3"]').click();
            await page.waitForFunction(() => Number(new URLSearchParams(location.search).get('page')) === 3 &&
                document.querySelector('#pdf-text-3')?.textContent.includes('page 3.'), { timeout: 10000 });
        });

        await t.test('link return expires after five seconds and restores PDF text and source positions', async () => {
            await openPdf(page, base, 'book_test_typography', 1);
            await openSidebar(page, 'settings');
            await page.select('#pdf-layout', 'text-right');
            await page.click('#settings-close');
            await page.waitForFunction(() => getComputedStyle(document.getElementById('settings-sidebar')).visibility === 'hidden');
            await page.$eval('#pdf-text-1 a[data-pdf-page="2"]', link => link.scrollIntoView({ block: 'center' }));
            const originalTop = await page.$eval('#book-viewport', element => element.scrollTop);
            await page.click('#pdf-text-1 a[data-pdf-page="2"]');
            await page.waitForSelector('#link-return-toast:not([hidden]):not(:disabled)');
            assert.match(await page.$eval('#link-return-toast', button => button.textContent), /Okuduğun yere dön · Sayfa 1/u);
            const bounds = await page.evaluate(() => {
                const toast = document.getElementById('link-return-toast').getBoundingClientRect();
                const settings = document.getElementById('settings-toggle').getBoundingClientRect();
                return { above: toast.bottom < settings.top, inside: toast.left >= 0 && toast.right <= innerWidth };
            });
            assert.deepEqual(bounds, { above: true, inside: true });
            if (mode === 'local' && process.env.READER_TEST_SCREENSHOT_DIR) {
                await fs.mkdir(process.env.READER_TEST_SCREENSHOT_DIR, { recursive: true });
                await page.screenshot({ path: path.join(process.env.READER_TEST_SCREENSHOT_DIR, 'link-return-toast.png') });
            }
            await page.click('#link-return-toast');
            await page.waitForFunction(() => document.querySelector('#pdf-text-1 a[data-pdf-page="2"]') &&
                document.getElementById('link-return-setting').hidden, { timeout: 10000 });
            assert.ok(Math.abs(await page.$eval('#book-viewport', element => element.scrollTop) - originalTop) <= 3,
                'Returning must restore the original text scroll position within the PDF page');

            await page.waitForSelector('.pdf-link-layer a[data-pdf-page="3"]');
            await page.locator('.pdf-link-layer a[data-pdf-page="3"]').click();
            await page.waitForSelector('#link-return-toast:not([hidden]):not(:disabled)');
            const shownAt = Date.now();
            await page.waitForFunction(() => document.getElementById('link-return-toast').hidden, { timeout: 7000 });
            assert.ok(Date.now() - shownAt >= 4500, 'The entire floating button remains visible for five seconds');
            assert.equal(await page.$eval('#link-return-setting', group => group.hidden), false);
            await openSidebar(page, 'settings');
            assert.match(await page.$eval('#link-return-settings', button => button.textContent), /Link öncesi konuma dön · Sayfa 1/u);
            if (mode === 'local' && process.env.READER_TEST_SCREENSHOT_DIR) {
                await page.screenshot({ path: path.join(process.env.READER_TEST_SCREENSHOT_DIR, 'link-return-settings.png') });
            }
            await page.click('#link-return-settings');
            await page.waitForFunction(() => document.querySelector('#pdf-text-1 a[data-pdf-page="2"]') &&
                document.getElementById('link-return-setting').hidden, { timeout: 10000 });
            const books = await waitForLibrary(page, base, books => books.find(book => book.id === 'book_test_typography')?.pageIndex === 1);
            assert.equal(books.find(book => book.id === 'book_test_typography').readerPosition.globalPage, 1);
        });

        await t.test('HTMLZ fragment links return to the original reading page', async () => {
            await page.goto(`${base}/book/book_test_html?page=1`, { waitUntil: 'domcontentloaded' });
            await waitForPages(page);
            await page.click('#html-start a');
            await page.waitForSelector('#link-return-toast:not([hidden]):not(:disabled)');
            assert.ok(await page.$eval('#paged-page-text', element => Number(element.textContent.match(/Sayfa (\d+)/u)[1])) > 1);
            await page.click('#link-return-toast');
            await page.waitForFunction(() => document.getElementById('link-return-setting').hidden &&
                document.getElementById('paged-page-text').textContent.startsWith('Sayfa 1 /'));
            const visible = await page.$eval('#html-start a', link => {
                const rect = link.getBoundingClientRect();
                const bounds = document.getElementById('book-viewport').getBoundingClientRect();
                return rect.right > bounds.left && rect.left < bounds.right;
            });
            assert.equal(visible, true);
        });

        await t.test('PDF without bookmarks never displays stale library contents', async () => {
            await openPdf(page, base, 'book_test_no_outline', 1);
            await openSidebar(page, 'toc');
            assert.equal(await page.$$eval('#toc-list a', links => links.length), 0);
        });

        await t.test('native PDF illustrations preserve source pixels, order and image-only pages without OCR', async () => {
            await page.setViewport({ width: 1400, height: 960 });
            await openPdf(page, base);
            await openSidebar(page, 'settings');
            await page.select('#pdf-layout', 'text-only');
            await page.$eval('#font-size-slider', element => {
                element.value = '20'; element.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await page.click('#settings-close');
            await page.goto(`${base}/book/book_test_pdf_graphics?page=1`, { waitUntil: 'domcontentloaded' });
            await waitForPages(page);
            assert.equal(await page.$('.pdf-original-viewport'), null);
            const originalFigures = await observeNativeGraphics(page, 1, true);
            await openSidebar(page, 'settings');
            await page.select('#pdf-layout', 'text-right');
            await page.click('#settings-close');
            await page.waitForFunction(() => {
                const colors = [[232, 32, 32], [32, 64, 232], [32, 200, 64]];
                const found = colors.map(() => false);
                for (const canvas of document.querySelectorAll('.pdf-original-surface canvas')) {
                    if (!canvas.width || !canvas.height) continue;
                    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
                    for (let offset = 0; offset < pixels.length; offset += 4) {
                        colors.forEach((rgb, index) => {
                            if (rgb.every((channel, channelIndex) =>
                                Math.abs(channel - pixels[offset + channelIndex]) <= 3) && pixels[offset + 3] === 255) found[index] = true;
                        });
                        if (found.every(Boolean)) return true;
                    }
                }
                return false;
            }, { timeout: 20000 });
            assert.deepEqual(await observeNativeGraphics(page, 1, true), originalFigures,
                'Opening source comparison must neither duplicate nor alter the extracted illustrations');
            assert.equal(Number(new URL(page.url()).searchParams.get('page')), 1);
            await openSidebar(page, 'settings');
            await page.select('#pdf-layout', 'text-only');
            await page.click('#settings-close');
            await page.waitForFunction(() => !document.querySelector('.pdf-original-viewport'));
            assert.deepEqual(await observeNativeGraphics(page, 1, true), originalFigures);
            await jumpTo(page, 2);
            const imageOnlyFigures = await observeNativeGraphics(page, 2);
            assert.equal(await page.$('.pdf-original-viewport'), null,
                'An image-only source page must work in native reading without the source viewer or OCR');
            await page.hover('#reader-nav-hit-area');
            await page.waitForFunction(() => getComputedStyle(document.getElementById('reader-nav')).visibility === 'visible');
            await page.click('#back-to-library');
            await page.waitForFunction(() => getComputedStyle(document.getElementById('reader-view')).display === 'none');
            await waitForLibrary(page, base, books =>
                Number(books.find(book => book.id === 'book_test_pdf_graphics')?.readerPosition?.globalPage) === 2);
            await page.goto(`${base}/book/book_test_pdf_graphics`, { waitUntil: 'domcontentloaded' });
            await waitForPages(page);
            assert.deepEqual(await observeNativeGraphics(page, 2), imageOnlyFigures,
                'Reopening must restore the nonblank image-only source page');
        });

        await t.test('layout bundle paginates source text without the archive or later illustration', async () => {
            await openPdf(page, base);
            await openSidebar(page, 'settings');
            await page.select('#font-family-select', 'original');
            await page.click('[data-theme="original"]');
            await page.$eval('#font-size-slider', element => {
                element.value = '24'; element.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await page.click('#settings-close');
            const book = (await readLibrary(base)).find(book => book.id === 'book_test_epub');
            const originalPath = new URL(book.bookUrl, base).pathname;
            const requests = [];
            const onRequest = request => requests.push({
                url: request.url()
            });
            page.on('request', onRequest);
            try {
                await page.goto(`${base}/book/book_test_epub?ch=0&local=0`, { waitUntil: 'domcontentloaded' });
                const total = await waitForPages(page);
                assert.ok(total >= 8, 'The fixture must span several columns in both chapters');
                await visibleIllustration(page, 'First', [232, 32, 32]);
                const decoration = await page.$('.css-illustration');
                const box = await decoration.boundingBox();
                const screenshot = await page.screenshot({ type: 'png', clip: {
                    x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2), width: 1, height: 1
                } });
                const canvas = createCanvas(1, 1);
                const context = canvas.getContext('2d');
                context.drawImage(await loadImage(screenshot), 0, 0);
                assert.deepEqual([...context.getImageData(0, 0, 1, 1).data], [232, 32, 32, 255],
                    'Server-backed reading must retain genuine CSS illustrations without fetching later-chapter decorations during measurement');
                const source = await page.evaluate(() => {
                    const style = selector => {
                        const element = document.querySelector(selector);
                        const css = getComputedStyle(element);
                        return { text: element.textContent, family: css.fontFamily, color: css.color,
                            size: parseFloat(css.fontSize), style: css.fontStyle, weight: Number(css.fontWeight) };
                    };
                    return { plain: style('.source-runs'), italic: style('.source-runs em'),
                        bold: style('.source-runs strong'), large: style('p.large'), small: style('p.small'),
                        paragraph: style('p[id="First-0"]') };
                });
                assert.match(source.paragraph.text, /First passage 00.*quiet traveller/);
                assert.match(source.plain.family, /Georgia/i);
                assert.equal(source.plain.color, 'rgb(89, 50, 25)');
                assert.equal(source.italic.style, 'italic');
                assert.ok(source.bold.weight >= 600 && source.plain.weight < 600);
                assert.ok(Math.abs(source.large.size / source.plain.size - 21 / 14) < 0.02);
                assert.ok(Math.abs(source.small.size / source.plain.size - 10 / 14) < 0.02);
                assert.ok(requests.some(request => new URL(request.url).pathname === '/api/books/book_test_epub/layout'),
                'Pagination must consume the served layout bundle');
                assert.equal(requests.some(request => new URL(request.url).pathname === originalPath), false,
                    'Server-backed pagination must never download the original EPUB');
                assert.equal(requests.some(request => decodeURIComponent(new URL(request.url).pathname)
                    .endsWith('/images/later.png')), false, 'Measuring the later chapter must not fetch its illustration');
                await jumpTo(page, Math.floor(total / 2) + 1);
                while (new URL(page.url()).searchParams.get('ch') === '0') {
                    await jumpTo(page, Number(new URL(page.url()).searchParams.get('page')) + 1);
                }
                const laterLocation = new URL(page.url()).searchParams;
                await jumpTo(page, Number(laterLocation.get('page')) - Number(laterLocation.get('local')));
                await visibleIllustration(page, 'Later', [32, 64, 232]);
                await jumpTo(page, total);
                const last = await page.evaluate(visiblePassage);
                assert.equal(last.chapter, 'Later');
                assert.ok(last.index >= 45, 'A later numbered page must show late source text, not the first column');
            } finally {
                page.off('request', onRequest);
            }
        });

        await t.test('portrait captions stay together without phantom or sparse image columns', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            try {
                await writeReaderSettings(page, {
                    readingMode: 'paged', fontFamily: 'Arial', fontSize: 19, lineHeight: 1.5,
                    maxWidth: 900, sidePadding: 80, paragraphSpacing: .9
                });
                for (const height of [1114, 640]) {
                    await page.setViewport({ width: 1664, height });
                    await page.goto(`${base}/book/book_test_portraits?page=1&ch=0&local=0`, { waitUntil: 'domcontentloaded' });
                    const total = await waitForPages(page);
                    const geometry = await page.evaluate(() => {
                        const viewport = document.getElementById('book-viewport');
                        const column = rect => Math.round((rect.left - viewport.getBoundingClientRect().left + viewport.scrollLeft - 80) / viewport.clientWidth);
                        const rects = id => [...document.getElementById(id).getClientRects()].filter(rect => rect.height > 1);
                        return {
                            imageColumns: ['portrait-one', 'portrait-two'].map(id => rects(id).map(column)),
                            captionColumns: ['caption-one', 'caption-two'].map(id => rects(id).map(column)),
                            creditColumns: ['credit-one', 'credit-two'].map(id => rects(id).map(column)),
                            afterColumn: column(document.getElementById('after-portraits').getBoundingClientRect()),
                            caption: document.getElementById('caption-one').textContent
                        };
                    });
                    assert.ok(geometry.imageColumns.every(columns => columns.length === 1), 'Each portrait occupies one real column without empty container fragments');
                    assert.deepEqual(geometry.captionColumns, geometry.imageColumns, 'An explanation stays with its own image, never with a cheaper neighboring image');
                    assert.deepEqual(geometry.creditColumns, geometry.captionColumns, 'Each credit stays with its own caption');
                    assert.ok(geometry.afterColumn >= geometry.captionColumns[1][0], 'Ordinary prose follows both complete figures');
                    assert.equal(geometry.caption, illustratedEpubFixture.caption);
                    for (const [number, alt] of [[geometry.imageColumns[0][0] + 1, 'First portrait'], [geometry.imageColumns[1][0] + 1, 'Second portrait']]) {
                        if (number !== 1) await jumpTo(page, number);
                        await page.waitForFunction(number => {
                            const viewport = document.getElementById('book-viewport');
                            return Math.abs(viewport.scrollLeft - (number - 1) * viewport.clientWidth) < 1;
                        }, {}, number);
                        await page.waitForFunction(alt => {
                            const image = document.querySelector(`img[alt="${alt}"]`);
                            return image?.dataset.assetLoaded === 'true' && image.complete && image.naturalWidth === 800;
                        }, {}, alt);
                        const bounds = await page.$eval(`img[alt="${alt}"]`, image => {
                            const object = image.closest('.reader-object-viewport');
                            if (object) object.scrollTop += image.getBoundingClientRect().bottom - object.getBoundingClientRect().bottom;
                            const rect = image.getBoundingClientRect();
                            return { top: rect.top, bottom: rect.bottom, height: innerHeight, scrollable: !!object };
                        });
                        assert.ok((bounds.scrollable || bounds.top >= 0) && bounds.bottom <= bounds.height, 'The complete portrait is available without clipping its bottom');
                        const image = await page.$(`img[alt="${alt}"]`);
                        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
                        const box = await image.boundingBox();
                        const pixels = await page.screenshot({ captureBeyondViewport: false });
                        if (number === 1 && height === 1114 && process.env.READER_TEST_SCREENSHOT_DIR) {
                            await fs.mkdir(process.env.READER_TEST_SCREENSHOT_DIR, { recursive: true });
                            await fs.writeFile(path.join(process.env.READER_TEST_SCREENSHOT_DIR, `${mode}-portrait-with-text.png`), pixels);
                        }
                        const canvas = createCanvas(1, 1);
                        const context = canvas.getContext('2d');
                        context.drawImage(await loadImage(pixels), Math.floor(box.x + box.width / 2),
                            Math.floor(box.y + box.height * .96), 1, 1, 0, 0, 1, 1);
                        assert.deepEqual([...context.getImageData(0, 0, 1, 1).data], [32, 200, 64, 255], `The ${alt} bottom is actually drawn, not cropped: ${JSON.stringify(box)}`);
                    }
                    await jumpTo(page, geometry.captionColumns[0][0] + 1);
                    assert.equal(await page.$eval('#caption-one', paragraph => paragraph.getClientRects().length), 1);
                    assert.equal(await page.evaluate(() => {
                        const caption = document.getElementById('caption-one');
                        const object = caption.closest('.reader-object-viewport');
                        if (object) object.scrollTop += caption.getBoundingClientRect().top - object.getBoundingClientRect().top;
                        const viewport = document.getElementById('book-viewport').getBoundingClientRect();
                        const range = document.createRange();
                        range.selectNodeContents(caption);
                        return [...range.getClientRects()].every(rect => rect.left >= viewport.left && rect.right <= viewport.right &&
                            rect.top >= viewport.top && rect.bottom <= viewport.bottom);
                    }), true, 'Every caption line is visible on the same reading page');
                    assert.deepEqual(await page.evaluate(() => [document.querySelector('.epub-chapter'), document.getElementById('personal-ai')].map(home => {
                        const link = document.createElement('a');
                        link.href = '#';
                        link.className = 'ai-inline-cite';
                        home.append(link);
                        const { textDecorationLine } = getComputedStyle(link);
                        link.remove();
                        return textDecorationLine;
                    })), ['underline', 'none'], "The book's own styles stay inside the book");
                    await jumpTo(page, total);
                    assert.match(await page.$eval('.epub-chapter', chapter => chapter.textContent), /final chapter remains reachable/);
                    await jumpTo(page, geometry.captionColumns[0][0] + 1);
                    await openSidebar(page, 'settings');
                    await page.click('#mode-scroll-btn');
                    await page.click('#settings-close');
                    await page.waitForFunction(() => getComputedStyle(document.getElementById('settings-sidebar')).visibility === 'hidden');
                    assert.equal(await page.$eval('#caption-one', paragraph => paragraph.textContent), illustratedEpubFixture.caption);
                    assert.equal(await page.$eval('#portrait-one img', image => getComputedStyle(image).display), 'inline', 'The publisher scroll layout is preserved');
                    await openSidebar(page, 'settings');
                    await page.click('#mode-paged-btn');
                    await page.click('#settings-close');
                    await waitForPages(page);
                }
            } finally {
                await writeReaderSettings(page, settings);
                await page.setViewport({ width: 1400, height: 960 });
            }
        });

        await t.test('ordinary image intervals fit, cache and reflow without shrinking long or already packed prose', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            const observerScript = await page.evaluateOnNewDocument(() => {
                window.imageGapProbes = 0;
                new MutationObserver(records => {
                    window.imageGapProbes += records.filter(record => record.oldValue === null).length;
                }).observe(document, { subtree: true, attributes: true, attributeOldValue: true,
                    attributeFilter: ['data-reader-layout-measuring'] });
            });
            const geometry = () => {
                const root = document.getElementById('book-content');
                const css = getComputedStyle(root);
                const stride = parseFloat(css.columnWidth) + parseFloat(css.columnGap);
                const origin = root.getBoundingClientRect().left + parseFloat(css.paddingLeft);
                const column = element => Math.floor((element.getBoundingClientRect().left - origin + .5) / stride);
                const first = document.getElementById('gap-first'), second = document.getElementById('gap-second');
                const prose = document.getElementById('gap-prose');
                return { columns: [first, prose, second].map(column), firstHeight: first.getBoundingClientRect().height,
                    secondHeight: second.getBoundingClientRect().height, prose: prose.textContent,
                    order: [...prose.parentElement.children].map(element => element.id),
                    fitted: second.getBoundingClientRect().height < innerHeight - 264 - 1,
                    proseBottom: prose.getBoundingClientRect().bottom, imageTop: second.getBoundingClientRect().top };
            };
            try {
                await writeReaderSettings(page, {
                    readingMode: 'paged', fontFamily: 'Arial', fontSize: 19, lineHeight: 1.5,
                    maxWidth: 900, sidePadding: 80, paragraphSpacing: .9
                });
                await page.setViewport({ width: 1664, height: 1114 });
                const url = `${base}/book/book_test_image_gaps?page=1&ch=0&local=0`;
                await page.goto(url, { waitUntil: 'domcontentloaded' });
                const total = await waitForPages(page);
                const cold = await page.evaluate(geometry);
                assert.deepEqual(cold.columns, [0, 1, 1], 'Ordinary prose shares the next image when that needs less resizing');
                assert.equal(cold.fitted, true);
                assert.equal(cold.firstHeight, 964);
                assert.ok(cold.secondHeight < 850 && cold.secondHeight >= 850 * .75);
                assert.equal(cold.prose, imageGapEpubFixture.prose);
                assert.deepEqual(cold.order, ['gap-first', 'gap-prose', 'gap-second'], 'Source order and parent CSS relationships are unchanged');
                assert.ok(cold.proseBottom <= cold.imageTop, 'The following image stays below the prose');
                assert.equal(await page.evaluate(() => window.imageGapProbes), 1, 'A cold chapter needs one batched flow probe');
                const cache = await page.evaluate(() => JSON.parse(localStorage.getItem('edgeReaderPages:book_test_image_gaps')));
                assert.equal(cache.counts[0], 2);
                await jumpTo(page, 2);
                assert.equal(await page.$eval('#gap-prose', element => {
                    const bounds = document.getElementById('book-viewport').getBoundingClientRect();
                    const range = document.createRange(); range.selectNodeContents(element);
                    return [...range.getClientRects()].every(rect => rect.left >= bounds.left && rect.right <= bounds.right &&
                        rect.top >= bounds.top && rect.bottom <= bounds.bottom);
                }), true, 'The full ordinary passage is visible on the fitted reading page');
                if (process.env.READER_TEST_SCREENSHOT_DIR) {
                    await fs.mkdir(process.env.READER_TEST_SCREENSHOT_DIR, { recursive: true });
                    await page.screenshot({ path: path.join(process.env.READER_TEST_SCREENSHOT_DIR, `${mode}-ordinary-image-interval.png`),
                        captureBeyondViewport: false });
                }
                assert.equal(await page.evaluate(() => window.imageGapProbes), 1, 'Page turning performs no extra flow measurement');
                await page.goto(url, { waitUntil: 'domcontentloaded' });
                assert.equal(await waitForPages(page), total);
                assert.deepEqual(await page.evaluate(geometry), cold, 'Cached counts and visible image placement agree');
                assert.equal(await page.evaluate(() => window.imageGapProbes), 0, 'Reopening uses the persistent plan without a flow probe');
                await jumpTo(page, cache.counts[0] + 1);
                assert.equal(await page.$eval('#long-prose', paragraph => paragraph.textContent), imageGapEpubFixture.longProse);
                assert.equal(await page.$eval('#long-second', image => Math.round(image.getBoundingClientRect().height)), 964,
                    'A large image beside long prose keeps its original available height');
                assert.equal(await page.evaluate(() => {
                    const root = document.getElementById('book-content'), css = getComputedStyle(root);
                    const origin = root.getBoundingClientRect().left + parseFloat(css.paddingLeft);
                    const stride = parseFloat(css.columnWidth) + parseFloat(css.columnGap);
                    const column = id => Math.floor((document.getElementById(id).getBoundingClientRect().left - origin + .5) / stride);
                    return [column('long-second'), column('already-next')].includes(column('already-prose'));
                }), true, 'Already packed prose remains with an adjacent image');
                await jumpTo(page, 1);
                await page.setViewport({ width: 1664, height: 640 });
                await page.waitForFunction(key => {
                    const cache = JSON.parse(localStorage.getItem('edgeReaderPages:book_test_image_gaps'));
                    return cache?.key !== key && !document.getElementById('page-jump-input').disabled;
                }, {}, cache.key);
                await waitForPages(page);
                const resized = await page.evaluate(geometry);
                assert.equal(resized.fitted, false, 'A passage exceeding the sparse-text budget is not squeezed beside an image');
                assert.equal(resized.prose, cold.prose);
                assert.notEqual(resized.columns[1], resized.columns[0]);
                assert.notEqual(resized.columns[1], resized.columns[2]);
                await openSidebar(page, 'settings');
                await page.click('#mode-scroll-btn');
                await page.click('#settings-close');
                await page.waitForFunction(() => getComputedStyle(document.getElementById('settings-sidebar')).visibility === 'hidden');
                assert.equal(await page.$eval('#gap-prose', paragraph => paragraph.textContent), cold.prose);
                assert.equal(await page.$eval('#gap-second', image => getComputedStyle(image).display), 'inline', 'Scroll mode retains the source flow');
            } finally {
                await page.removeScriptToEvaluateOnNewDocument(observerScript.identifier);
                await writeReaderSettings(page, settings);
                await page.setViewport({ width: 1400, height: 960 });
            }
        });

        await t.test('semantic pagination keeps tables whole and respects source breaks across font and padding changes', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            const observerScript = await page.evaluateOnNewDocument(() => {
                window.layoutProbes = 0;
                new MutationObserver(records => {
                    window.layoutProbes += records.filter(record => record.oldValue === null).length;
                }).observe(document, { subtree: true, attributes: true, attributeOldValue: true,
                    attributeFilter: ['data-reader-layout-measuring'] });
            });
            const geometry = () => {
                const root = document.getElementById('book-content'), css = getComputedStyle(root);
                const stride = parseFloat(css.columnWidth) + parseFloat(css.columnGap);
                const origin = root.getBoundingClientRect().left + parseFloat(css.paddingLeft);
                const column = rect => Math.floor((rect.left - origin + .5) / stride);
                const columns = element => [...element.getClientRects()].filter(rect => rect.height > 1).map(column);
                const table = document.getElementById('whole-table');
                const before = document.createRange(); before.selectNodeContents(document.getElementById('before-forced'));
                const prose = document.createRange(); prose.selectNodeContents(document.getElementById('heading-prose'));
                return { tableColumns: columns(table), cellColumns: [...table.querySelectorAll('th,td,caption')].flatMap(columns),
                    rowCount: table.rows.length, cellCount: table.querySelectorAll('th,td').length,
                    introColumn: column(document.getElementById('table-intro').getBoundingClientRect()),
                    beforeForced: Math.max(...[...before.getClientRects()].map(column)),
                    forcedColumn: column(document.getElementById('forced-before').getBoundingClientRect()),
                    headingColumn: column(document.getElementById('kept-heading').getBoundingClientRect()),
                    proseColumn: column(prose.getClientRects()[0]),
                    font: getComputedStyle(document.getElementById('heading-prose')).fontSize,
                    family: getComputedStyle(document.getElementById('heading-prose')).fontFamily,
                    padding: parseFloat(css.paddingLeft), text: table.textContent };
            };
            try {
                let previousKey;
                for (const config of [
                    { fontSize: 19, fontFamily: 'Arial', sidePadding: 80, width: 1400 },
                    { fontSize: 24, fontFamily: 'Georgia', sidePadding: 100, width: 1400 },
                    { fontSize: 15, fontFamily: 'Arial', sidePadding: 40, width: 760 }
                ]) {
                    await writeReaderSettings(page, {
                        readingMode: 'paged', lineHeight: 1.5, maxWidth: 900, paragraphSpacing: .9, ...config
                    });
                    await page.setViewport({ width: config.width, height: 960 });
                    const url = `${base}/book/book_test_semantic?page=1&ch=0&local=0`;
                    await page.goto(url, { waitUntil: 'domcontentloaded' });
                    const total = await waitForPages(page);
                    const cold = await page.evaluate(geometry);
                    assert.equal(cold.tableColumns.length, 1, 'A table fitting a full page must not fragment at the preceding prose');
                    assert.ok(cold.cellColumns.every(column => column === cold.tableColumns[0]), 'Header, caption and every cell share the table page');
                    assert.ok(cold.tableColumns[0] > cold.introColumn, 'The table moves intact beyond the insufficient remaining space');
                    assert.equal(cold.rowCount, 9);
                    assert.equal(cold.cellCount, 34);
                    assert.ok(cold.forcedColumn > cold.beforeForced, 'The publisher page-break-before starts a fresh reading column');
                    assert.equal(cold.headingColumn, cold.proseColumn, 'The heading stays with its opening prose');
                    assert.equal(cold.font, `${config.fontSize}px`, 'Pagination does not shrink the chosen body type');
                    assert.match(cold.family, new RegExp(config.fontFamily));
                    assert.equal(cold.padding, config.sidePadding);
                    const cache = await page.evaluate(() => JSON.parse(localStorage.getItem('edgeReaderPages:book_test_semantic')));
                    assert.notEqual(cache.key, previousKey, 'Font and padding changes invalidate the previous layout');
                    previousKey = cache.key;
                    const probes = await page.evaluate(() => window.layoutProbes);
                    assert.ok(probes > 0, 'New typography actually measures the chapter');
                    await jumpTo(page, cold.tableColumns[0] + 1);
                    assert.equal(await page.evaluate(() => window.layoutProbes), probes, 'Turning a page reuses its layout plan');
                    if (config.fontSize === 19 && process.env.READER_TEST_SCREENSHOT_DIR) {
                        await fs.mkdir(process.env.READER_TEST_SCREENSHOT_DIR, { recursive: true });
                        await page.screenshot({ path: path.join(process.env.READER_TEST_SCREENSHOT_DIR, `${mode}-whole-table.png`), captureBeyondViewport: false });
                    }
                    await page.goto(url, { waitUntil: 'domcontentloaded' });
                    assert.equal(await waitForPages(page), total);
                    assert.deepEqual(await page.evaluate(geometry), cold, 'The persistent plan and visible geometry match on reopening');
                    assert.equal(await page.evaluate(() => window.layoutProbes), 0, 'A warm reopen performs no layout probe');
                }
            } finally {
                await page.removeScriptToEvaluateOnNewDocument(observerScript.identifier);
                await writeReaderSettings(page, settings);
                await page.setViewport({ width: 1400, height: 960 });
            }
        });

        await t.test('oversized tables scroll and expand as one accessible source object', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            try {
                await writeReaderSettings(page, {
                    readingMode: 'paged', fontFamily: 'Arial', fontSize: 19, lineHeight: 1.5,
                    maxWidth: 900, sidePadding: 80, paragraphSpacing: .9
                });
                await page.setViewport({ width: 1400, height: 960 });
                await page.goto(`${base}/book/book_test_semantic?page=1&ch=0&local=0`, { waitUntil: 'domcontentloaded' });
                const total = await waitForPages(page);
                const start = await page.evaluate(() => JSON.parse(localStorage.getItem('edgeReaderPages:book_test_semantic')).counts[0] + 1);
                await jumpTo(page, start);
                await page.waitForSelector('.reader-object-viewport #large-table');
                const integrity = await page.$eval('#large-table', table => ({
                    rows: table.rows.length, copies: document.querySelectorAll('#large-table').length,
                    rowspan: table.querySelector('[rowspan]').rowSpan,
                    height: table.getBoundingClientRect().height,
                    viewportHeight: table.closest('.reader-object-viewport').clientHeight,
                    font: getComputedStyle(table.querySelector('td')).fontSize
                }));
                assert.equal(integrity.rows, 56);
                assert.equal(integrity.copies, 1);
                assert.equal(integrity.rowspan, 2, 'Merged row relationships are preserved');
                assert.ok(integrity.height > integrity.viewportHeight, 'A real oversized table remains readable in an inner viewport');
                assert.equal(integrity.font, '19px', 'The table is not shrunk to miniature lettering');
                await page.focus('.reader-object-viewport');
                await page.keyboard.press('End');
                await page.waitForFunction(() => {
                    const viewport = document.querySelector('.reader-object-viewport');
                    const row = document.getElementById('table-row-54').getBoundingClientRect();
                    const box = viewport.getBoundingClientRect();
                    // Keyboard scrolling is animated; compare only the settled end position.
                    return viewport.scrollTop >= viewport.scrollHeight - viewport.clientHeight - 1 &&
                        row.top >= box.top && row.bottom <= box.bottom + 1;
                });
                const location = page.url();
                const scroll = await page.$eval('.reader-object-viewport', async viewport => {
                    const frame = () => new Promise(requestAnimationFrame);
                    let previous;
                    do { previous = viewport.scrollTop; await frame(); await frame(); } while (viewport.scrollTop !== previous);
                    return previous;
                });
                await page.click('[data-reader-object-expand]');
                await page.waitForSelector('dialog.reader-object-dialog[open] #large-table');
                assert.equal(await page.$$eval('#large-table', tables => tables.length), 1, 'Expansion moves the source rather than duplicating reading text');
                assert.equal(await page.$eval('dialog.reader-object-dialog #large-table', table => table.rows.length), 56);
                await page.keyboard.press('Escape');
                await page.waitForFunction(() => !document.querySelector('dialog.reader-object-dialog[open]'));
                assert.equal(page.url(), location, 'Closing returns to the same reader position');
                assert.equal(await page.$eval('.reader-object-viewport', viewport => viewport.scrollTop), scroll);
                await jumpTo(page, total);
                assert.match(await page.$eval('.epub-chapter', chapter => chapter.textContent), /Reading continues after the entire large table/);
            } finally {
                await writeReaderSettings(page, settings);
                await page.setViewport({ width: 1400, height: 960 });
            }
        });

        await t.test('Edge speech marks keep table geometry and Edge colors; app speech uses theme colors', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            const geometry = () => [...document.querySelectorAll('#large-table th, #large-table td')].map(cell => {
                const rect = cell.getBoundingClientRect();
                return [rect.x, rect.y, rect.width, rect.height];
            });
            try {
                await writeReaderSettings(page, {
                    readingMode: 'paged', fontFamily: 'Arial', fontSize: 19, lineHeight: 1.5,
                    maxWidth: 900, sidePadding: 80, paragraphSpacing: .9
                });
                await page.goto(`${base}/book/book_test_semantic?ch=1&local=0`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                await page.waitForSelector('.reader-object-viewport #large-table');
                const before = await page.evaluate(geometry);
                // Edge 154 injects these rules and, reading a header cell, wraps the source
                // newlines between the cells of that row in line marks (children of <tr>).
                // Without the shared rule each wrapper becomes an anonymous empty cell.
                await page.evaluate(() => {
                    const sheet = document.createElement('style');
                    sheet.id = 'edge-read-aloud-sheet';
                    sheet.textContent = '.msreadout-word-highlight:not(.msreadout-inactive-highlight) { background: rgb(255, 255, 0) !important; color: black !important; }' +
                        '.msreadout-line-highlight:not(.msreadout-inactive-highlight) { background: rgb(178, 214, 243) !important; color: black !important; }';
                    document.head.append(sheet);
                    const table = document.getElementById('large-table');
                    window.speechTableCells = [...table.querySelectorAll('th,td')];
                    const header = table.querySelector('thead tr');
                    for (const cell of [...header.cells, null]) {
                        const newline = document.createElement('msreadoutspan');
                        newline.className = 'msreadout-line-highlight';
                        newline.textContent = '\n';
                        header.insertBefore(newline, cell);
                    }
                    const cell = header.cells[0];
                    const line = document.createElement('msreadoutspan');
                    line.className = 'msreadout-line-highlight';
                    const word = document.createElement('msreadoutspan');
                    word.className = 'msreadout-word-highlight';
                    const range = document.createRange(); range.selectNodeContents(cell);
                    range.surroundContents(line);
                    range.selectNodeContents(line); range.surroundContents(word);
                });
                assert.equal(await page.$$eval('#large-table thead tr > msreadoutspan', spans => spans.length), 4);
                assert.deepEqual(await page.evaluate(geometry), before,
                    'Edge speech wrappers must preserve every cell position, size and merged-row relationship');
                assert.equal(await page.evaluate(() => window.speechTableCells.every(cell => cell.isConnected)), true,
                    'Speech keeps the original table cells mounted');
                // Exercise real settings controls while the speech marks remain in place:
                // no theme may repaint Edge's own marks or add the app's speech style to them.
                for (const theme of ['dark', 'light', 'sepia', 'oled']) {
                    await openSidebar(page, 'settings');
                    await page.click(`.theme-btn[data-theme="${theme}"]`);
                    await page.click('#settings-close');
                    await page.waitForFunction(() => getComputedStyle(document.getElementById('settings-sidebar')).visibility === 'hidden');
                    const paint = await page.evaluate(() => {
                        const word = document.querySelector('#large-table .msreadout-word-highlight');
                        const line = word.closest('.msreadout-line-highlight');
                        const cell = getComputedStyle(word.closest('th'));
                        return { word: [getComputedStyle(word).backgroundColor, getComputedStyle(word).color],
                            line: [getComputedStyle(line).backgroundColor, getComputedStyle(line).color],
                            cell: [cell.backgroundColor, cell.outlineStyle] };
                    });
                    assert.deepEqual(paint.word, ['rgb(255, 255, 0)', 'rgb(0, 0, 0)'], `${theme}: Edge keeps its word paint`);
                    assert.deepEqual(paint.line, ['rgb(178, 214, 243)', 'rgb(0, 0, 0)'], `${theme}: Edge keeps its line paint`);
                    assert.deepEqual(paint.cell, ['rgba(0, 0, 0, 0)', 'none'], `${theme}: the app adds no mark to Edge's passage`);
                }
                assert.deepEqual(await page.evaluate(geometry), before, 'Theme changes keep the marked table intact');
                await page.evaluate(() => document.getElementById('edge-read-aloud-sheet').remove());
                await page.click('[data-reader-object-expand]');
                await page.waitForSelector('dialog.reader-object-dialog[open] #large-table');
                assert.equal(await page.$$eval('#large-table', tables => tables.length), 1);
                assert.equal(await page.$eval('#large-table [rowspan]', cell => cell.rowSpan), 2);
                await page.keyboard.press('Escape');
                await page.waitForFunction(() => !document.querySelector('dialog.reader-object-dialog[open]'));
                await page.evaluate(speakWord);
                assert.equal(await page.$eval('#large-table', table => table.querySelectorAll('tr').length), 56);
                await page.$eval('.reader-object-viewport', viewport => { viewport.scrollTop = viewport.scrollHeight; });
                assert.equal(await page.$eval('#table-row-54', row => {
                    const rect = row.getBoundingClientRect(), box = row.closest('.reader-object-viewport').getBoundingClientRect();
                    return rect.top >= box.top && rect.bottom <= box.bottom + 1;
                }), true, 'The last row remains reachable after speech and expansion');
            } finally {
                await writeReaderSettings(page, settings);
            }
            await withReaderSpeech(page, base, async () => {
                await setSpeechReadingMode(page, 'paged');
                await page.goto(`${base}/book/book_test_epub?ch=0&local=0`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                const before = await page.evaluate(pagedWords);
                await openReaderSpeech(page);
                assert.deepEqual((await page.evaluate(pagedWords)).first, before.first,
                    'The app paragraph outline must not reflow the page');
                for (const theme of ['dark', 'light', 'sepia', 'oled']) {
                    await openSidebar(page, 'settings');
                    await page.click(`.theme-btn[data-theme="${theme}"]`);
                    await page.click('#settings-close');
                    await page.waitForFunction(() => getComputedStyle(document.getElementById('settings-sidebar')).visibility === 'hidden');
                    const paint = await page.$eval('.tts-highlight', block => {
                        const css = getComputedStyle(block);
                        const word = getComputedStyle(block, '::highlight(reader-tts-word)');
                        const context = document.createElement('canvas').getContext('2d');
                        const rgb = color => {
                            context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--container-bg');
                            context.fillRect(0, 0, 1, 1);
                            context.fillStyle = color; context.fillRect(0, 0, 1, 1);
                            return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
                        };
                        const luminance = color => rgb(color).map(v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; })
                            .reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
                        const a = luminance(word.color), b = luminance(word.backgroundColor);
                        return { fill: css.backgroundColor, ink: css.color, outline: css.outlineColor, style: css.outlineStyle,
                            wordInk: word.color, wordFill: rgb(word.backgroundColor).join(), canvas: rgb('transparent').join(),
                            wordUnderline: word.textDecorationLine, contrast: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) };
                    });
                    assert.equal(paint.fill, 'rgba(0, 0, 0, 0)', `${theme}: the read passage keeps the canvas behind its text`);
                    assert.equal(paint.style, 'dashed', `${theme}: the read passage is framed`);
                    assert.equal(paint.outline, paint.ink, `${theme}: the frame uses the theme text color`);
                    assert.equal(paint.wordInk, paint.ink, `${theme}: the read word keeps the theme text color`);
                    assert.equal(paint.wordUnderline, 'underline', `${theme}: the read word is underlined`);
                    assert.notEqual(paint.wordFill, paint.canvas, `${theme}: the read word is tinted`);
                    assert.ok(paint.contrast >= 4.5, `${theme}: the read word remains readable (${paint.contrast.toFixed(2)})`);
                }
                assert.equal(await page.evaluate(() => window.readerSpeechDriver.speaking), true, 'Theme changes do not stop app speech');
                if (process.env.READER_TEST_SCREENSHOT_DIR) {
                    await fs.mkdir(process.env.READER_TEST_SCREENSHOT_DIR, { recursive: true });
                    await page.screenshot({ path: path.join(process.env.READER_TEST_SCREENSHOT_DIR, `${mode}-speech-theme.png`), captureBeyondViewport: false });
                }
            });
        });

        await t.test('current TOC destination follows pages, scroll mode, themes and reopening', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            const restoreSettings = () => writeReaderSettings(page, settings);
            const active = () => [...document.querySelectorAll('#toc-list a[aria-current="location"]')].map(link => link.textContent);
            const closePanel = async name => {
                await page.click(`#${name}-close`);
                await page.waitForFunction(id => getComputedStyle(document.getElementById(id)).visibility === 'hidden', {}, `${name}-sidebar`);
            };
            try {
                await page.goto(`${base}/book/book_test_epub?ch=1&local=0`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                assert.deepEqual(await page.evaluate(active), ['Later journey']);
                // Each reader theme marks the current section in its own text color.
                for (const theme of ['dark', 'light', 'sepia', 'oled']) {
                    await openSidebar(page, 'settings');
                    await page.click(`.theme-btn[data-theme="${theme}"]`);
                    await closePanel('settings');
                    await openSidebar(page, 'toc');
                    const colors = await page.$eval('#toc-list a.active', link => {
                        const css = getComputedStyle(link), other = getComputedStyle(link.closest('ul, ol').querySelector('a:not(.active)'));
                        return { color: css.color, ink: getComputedStyle(document.getElementById('book-content')).color,
                            background: css.backgroundColor, otherBackground: other.backgroundColor, bar: css.boxShadow };
                    });
                    assert.equal(colors.color, colors.ink, `${theme}: the current section uses the theme text color`);
                    assert.notEqual(colors.background, colors.otherBackground, `${theme}: the current section is tinted`);
                    assert.ok(colors.bar.startsWith(colors.ink), `${theme}: the current section has a theme-colored bar`);
                    if (process.env.READER_TEST_SCREENSHOT_DIR) {
                        await fs.mkdir(process.env.READER_TEST_SCREENSHOT_DIR, { recursive: true });
                        await page.screenshot({ path: path.join(process.env.READER_TEST_SCREENSHOT_DIR, `${mode}-current-toc-${theme}.png`), captureBeyondViewport: false });
                    }
                    if (theme !== 'oled') await closePanel('toc');
                }
                await page.click('#toc-list li:first-child > a');
                await page.waitForSelector('#First-0');
                assert.deepEqual(await page.evaluate(active), ['First journey']);
                const firstCount = await page.evaluate(() => JSON.parse(localStorage.getItem('edgeReaderPages:book_test_epub')).counts[0]);
                await jumpTo(page, firstCount + 1);
                assert.deepEqual(await page.evaluate(active), ['Later journey']);
                await page.goto(page.url(), { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                assert.deepEqual(await page.evaluate(active), ['Later journey']);
                await openSidebar(page, 'settings');
                await page.click('#mode-scroll-btn');
                await closePanel('settings');
                await page.waitForSelector('#First-0');
                await page.$eval('#First-0', p => p.scrollIntoView({ block: 'start' }));
                await page.waitForFunction(() => document.querySelector('#toc-list a.active')?.textContent === 'First journey');
                // PDF bookmarks are checked in the reading mode the other PDF cases use.
                await restoreSettings();
                await openPdf(page, base, 'book_test_typography', 3);
                // A PDF's contents list follows its first page.
                await page.waitForSelector('#toc-list a');
                assert.deepEqual(await page.evaluate(active), ['Nested section']);
                await jumpTo(page, 4);
                assert.deepEqual(await page.evaluate(active), ['Last chapter']);
                await jumpTo(page, 1);
                assert.deepEqual(await page.evaluate(active), [], 'No source bookmark is current before its first destination');
            } finally {
                await restoreSettings();
            }
        });

        await t.test('book search finds text in other chapters and PDF pages, steps through it and marks the match', async () => {
            const current = expected => page.waitForFunction(expected => {
                const highlight = CSS.highlights.get('reader-search-current');
                const range = highlight && [...highlight][0];
                if (!range || range.toString().toLowerCase() !== expected) return false;
                const rect = range.getBoundingClientRect();
                return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth;
            }, { timeout: 20000 }, expected);
            const count = () => page.$eval('#book-search-bar-count', element => element.textContent);
            const find = async query => {
                await page.keyboard.down('Control');
                await page.keyboard.press('f');
                await page.keyboard.up('Control');
                await page.waitForFunction(() => document.activeElement?.id === 'book-search-input');
                await page.keyboard.type(query);
            };
            await page.goto(`${base}/book/book_test_epub?ch=0&local=0`, { waitUntil: 'domcontentloaded' });
            await waitForPages(page);
            await openSidebar(page, 'toc');
            await page.type('#book-search-input', 'LATER  passage 37');
            await page.waitForFunction(() => document.getElementById('book-search-status').textContent === '1 sonuç · 1 bölüm');
            assert.equal(await page.$eval('#toc-list', list => list.hidden), true, 'The results replace the contents while searching');
            assert.equal(await page.$eval('.book-search-hit .book-search-place', place => place.textContent), 'Later journey');
            await page.click('.book-search-hit');
            await current('later passage 37');
            assert.equal(new URL(page.url()).searchParams.get('ch'), '1');
            assert.equal(await count(), '1 / 1');
            // Ctrl+F replaces the query; Enter finds the next match from here and F3 goes on, through the whole book.
            await find('lantern');
            await page.keyboard.press('Enter');
            await page.waitForFunction(() => /^\d+ \/ 110$/.test(document.getElementById('book-search-bar-count').textContent));
            await current('lantern');
            const [here] = (await count()).split(' / ').map(Number);
            assert.ok(here > 55, 'The next match from the reading place in the second chapter');
            await page.keyboard.press('F3');
            await page.waitForFunction(next => document.getElementById('book-search-bar-count').textContent.startsWith(next + ' /'), {}, here + 1);
            await current('lantern');
            assert.ok(await page.evaluate(() => CSS.highlights.get('reader-search')?.size > 0), 'The other matches on screen are marked');
            await page.keyboard.press('Escape');
            await page.waitForFunction(() => document.getElementById('book-search-bar').hidden &&
                !CSS.highlights.has('reader-search-current') && !CSS.highlights.has('reader-search'));
            await openPdf(page, base, 'book_test_typography', 1);
            await find('typography document, page 3.');
            await page.keyboard.press('Enter');
            await current('typography document, page 3.');
            assert.equal(new URL(page.url()).searchParams.get('page'), '3');
            await page.keyboard.press('Escape');
        });

        await t.test('top bar opens from the top edge or a middle click and closes the same way in both modes', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            const isOpen = () => page.$eval('#reader-nav', nav => nav.classList.contains('open'));
            const shown = visibility => page.waitForFunction(visibility =>
                getComputedStyle(document.getElementById('reader-nav')).visibility === visibility, {}, visibility);
            try {
                for (const readingMode of ['paged', 'scroll']) {
                    await setSpeechReadingMode(page, readingMode);
                    await page.goto(`${base}/book/book_test_epub?ch=1&local=0`, { waitUntil: 'domcontentloaded' });
                    await waitForPages(page);
                    // The middle of the page part on screen (the scroll-mode viewport is the whole chapter).
                    const middle = await page.$eval('#book-viewport', viewport => {
                        const rect = viewport.getBoundingClientRect();
                        const top = Math.max(0, rect.top), bottom = Math.min(innerHeight - 120, rect.bottom);
                        return { x: rect.left + rect.width / 2, y: (top + bottom) / 2 };
                    });
                    await page.mouse.click(middle.x, middle.y);
                    await shown('visible');
                    await page.mouse.click(middle.x, middle.y);
                    await shown('hidden');
                    assert.equal(await isOpen(), false, `${readingMode}: a second middle click closes the bar`);
                    // A bar closed by a click still opens from the top edge, and stays open on the way to it.
                    await page.hover('#reader-nav-hit-area');
                    await shown('visible');
                    await page.hover('#current-book-title');
                    await delay(600);
                    assert.equal(await isOpen(), true, `${readingMode}: moving from the edge onto the bar keeps it open`);
                    await page.mouse.move(middle.x, middle.y);
                    await shown('hidden');
                    await page.mouse.click(middle.x, middle.y);
                    await shown('visible');
                    await page.keyboard.press('Escape');
                    await shown('hidden');
                }
            } finally {
                await writeReaderSettings(page, settings);
            }
        });

        await t.test('on a narrow window the edge strip sits on the side where the top bar is drawn', async () => {
            await page.setViewport({ width: 600, height: 960 });
            try {
                await page.goto(`${base}/book/book_test_epub?ch=1&local=0`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                await page.hover('#reader-nav-hit-area');
                await page.waitForFunction(() => getComputedStyle(document.getElementById('reader-nav')).visibility === 'visible');
                const { strip, bar, height } = await page.evaluate(() => ({
                    strip: document.getElementById('reader-nav-hit-area').getBoundingClientRect().top,
                    bar: document.getElementById('reader-nav').getBoundingClientRect().top,
                    height: innerHeight,
                }));
                assert.equal(strip > height / 2, bar > height / 2, 'The bar opens from the edge the mouse reached');
            } finally {
                await page.setViewport({ width: 1400, height: 960 });
            }
        });

        await t.test('the orange button starts and pauses app speech and opens its settings above it', async () => {
            await withReaderSpeech(page, base, async () => {
                await setSpeechReadingMode(page, 'paged');
                await page.goto(`${base}/book/book_test_epub?ch=0&local=0`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                const panelVisibility = () => page.$eval('#tts-player', panel => getComputedStyle(panel).visibility);
                assert.equal(await speechState(page), 'idle');
                assert.equal(await panelVisibility(), 'hidden', 'Only the round buttons show while reading');
                await openReaderSpeech(page);
                // The mouse rests on the orange button: its settings open right above it.
                await page.waitForFunction(() => getComputedStyle(document.getElementById('tts-player')).visibility === 'visible');
                assert.deepEqual(await page.evaluate(() => {
                    const button = document.getElementById('tts-toggle').getBoundingClientRect();
                    const panel = document.getElementById('tts-player').getBoundingClientRect();
                    return { above: panel.bottom <= button.top, alignedRight: Math.abs(panel.right - button.right) <= 1 };
                }), { above: true, alignedRight: true });
                await page.click('#tts-toggle');
                assert.equal(await speechState(page), 'paused');
                await page.click('#tts-toggle');
                assert.equal(await speechState(page), 'playing');
                await page.mouse.move(40, 300);
                await page.waitForFunction(() => getComputedStyle(document.getElementById('tts-player')).visibility === 'hidden');
                await closeReaderSpeech(page);
                assert.equal(await speechState(page), 'idle');
            });
        });

        await t.test('EPUB link excursions return in order after reflow and preserve a scrolled passage', async narrow => {
            // A failure must not leave the narrow screen to the cases after it (four cases failed for one).
            narrow.after(() => page.setViewport({ width: 1400, height: 960 }));
            await page.goto(`${base}/book/book_test_epub?ch=0&local=0`, { waitUntil: 'domcontentloaded' });
            await waitForPages(page);
            const linkPage = await page.$eval('#First-20 .excursion-link', link => {
                const viewport = document.getElementById('book-viewport');
                return 1 + Math.floor((link.getBoundingClientRect().left - viewport.getBoundingClientRect().left + viewport.scrollLeft) / viewport.clientWidth);
            });
            await jumpTo(page, linkPage);
            const original = await page.evaluate(visiblePassage);
            await page.click('#First-20 .excursion-link');
            await page.waitForSelector('#Later-20 .excursion-link');
            await page.waitForSelector('#link-return-toast:not([hidden]):not(:disabled)');
            const appendix = await page.evaluate(visiblePassage);
            await page.click('#Later-20 .excursion-link');
            await page.waitForSelector('#First-40');
            await page.waitForSelector('#link-return-toast:not([hidden]):not(:disabled)');
            await page.click('#paged-next-btn');
            await page.waitForFunction(() => !document.getElementById('page-jump-input').disabled);
            await page.click('#link-return-toast');
            await page.waitForFunction(() => document.querySelector('#Later-20') && !document.getElementById('link-return-settings').disabled);
            assert.deepEqual(await page.evaluate(visiblePassage), appendix);
            assert.equal(await page.$eval('#link-return-toast', button => button.hidden), true);
            await page.setViewport({ width: 600, height: 960 });
            // A narrow screen's page has no side gutter: the page is as wide as the screen.
            await page.waitForFunction(() => document.getElementById('book-viewport').clientWidth <= 600);
            await waitForPages(page);
            await openSidebar(page, 'settings');
            await page.click('#link-return-settings');
            await page.waitForFunction(() => document.querySelector('#First-20') && document.getElementById('link-return-setting').hidden);
            assert.equal((await page.evaluate(visiblePassage)).chapter, original.chapter);
            assert.equal(await page.evaluate(({ chapter, index }) => {
                const viewport = document.getElementById('book-viewport').getBoundingClientRect();
                const range = document.createRange();
                range.selectNodeContents(document.getElementById(`${chapter}-${index}`));
                return Array.from(range.getClientRects()).some(rect => rect.right > viewport.left &&
                    rect.left < viewport.right && rect.bottom > viewport.top && rect.top < viewport.bottom);
            }, original), true, 'The original source passage remains visible in the newly sized column');

            await openSidebar(page, 'settings');
            await page.click('#mode-scroll-btn');
            await page.click('#settings-close');
            await page.waitForFunction(() => getComputedStyle(document.getElementById('settings-sidebar')).visibility === 'hidden');
            // Edge Read Aloud hit-tests the spoken word and scrolls a covered word back to the centre.
            assert.equal(await page.$eval('#First-20', paragraph => {
                window.scrollTo({ top: paragraph.getBoundingClientRect().top + window.scrollY - 20, behavior: 'instant' });
                const range = document.createRange();
                range.selectNodeContents(paragraph);
                const line = range.getClientRects()[0];
                return paragraph.contains(document.elementFromPoint(line.left + line.width / 2, line.top + line.height / 2));
            }), true, 'No transparent control covers text near the top edge in scroll mode');
            await page.$eval('#First-20', paragraph => window.scrollTo({
                top: paragraph.getBoundingClientRect().top + window.scrollY - 100, behavior: 'instant'
            }));
            await page.waitForFunction(() => document.querySelector('#First-20')?.getBoundingClientRect().top <= 101);
            const originalY = await page.$eval('#First-20', paragraph => paragraph.getBoundingClientRect().top);
            await page.click('#First-20 .excursion-link');
            await page.waitForSelector('#link-return-toast:not([hidden]):not(:disabled)');
            await page.click('#link-return-toast');
            await page.waitForFunction(() => document.querySelector('#First-20') && document.getElementById('link-return-setting').hidden);
            assert.ok(Math.abs(await page.$eval('#First-20', paragraph => paragraph.getBoundingClientRect().top) - originalY) <= 3,
                'Scroll mode returns to the same passage and screen offset');
            await page.click('#First-20 .excursion-link');
            await page.waitForSelector('#link-return-toast:not([hidden]):not(:disabled)');
            await openSidebar(page, 'settings');
            await page.click('#mode-paged-btn');
            await page.click('#settings-close');
            await page.waitForFunction(() => getComputedStyle(document.getElementById('settings-sidebar')).visibility === 'hidden' &&
                !document.getElementById('page-jump-input').disabled);
            await page.hover('#reader-nav-hit-area');
            await page.click('#back-to-library');
            await page.waitForFunction(() => document.getElementById('reader-view').style.display === 'none');
            assert.equal(await page.$eval('#link-return-toast', button => button.hidden), true);
            assert.equal(await page.$eval('#link-return-setting', group => group.hidden), true);
            await page.setViewport({ width: 1400, height: 960 });
            await openPdf(page, base);
            assert.equal(await page.$eval('#link-return-setting', group => group.hidden), true);
        });

        await t.test('EPUB resize, font changes and reopening preserve logical position and percentage', async narrow => {
            narrow.after(() => page.setViewport({ width: 1400, height: 960 }));
            await page.goto(`${base}/book/book_test_epub?ch=0&local=0`, { waitUntil: 'domcontentloaded' });
            const total = await waitForPages(page);
            await jumpTo(page, Math.floor(total / 4) + 1);
            const initial = await page.evaluate(visiblePassage);
            assert.equal(initial.chapter, 'First');
            assert.ok(initial.index > 10, 'The position fixture must be well beyond the beginning');
            // Edge Read Aloud keeps references to the mounted text and wraps the spoken
            // word in an msreadoutspan; mark the last word on this page the same way.
            await page.evaluate(() => {
                const viewport = document.getElementById('book-viewport').getBoundingClientRect();
                const walker = document.createTreeWalker(document.getElementById('book-content'), NodeFilter.SHOW_TEXT);
                const range = document.createRange();
                let last = null;
                for (let node; (node = walker.nextNode());) {
                    if (!node.parentElement.closest('p[id]')) continue;
                    for (const match of node.textContent.matchAll(/\S+/g)) {
                        range.setStart(node, match.index);
                        range.setEnd(node, match.index + match[0].length);
                        const rect = range.getBoundingClientRect();
                        if (rect.width > 0 && rect.left >= viewport.left && rect.right <= viewport.right) {
                            last = { node, start: match.index, end: match.index + match[0].length };
                        }
                    }
                }
                range.setStart(last.node, last.start);
                range.setEnd(last.node, last.end);
                const word = document.createElement('msreadoutspan');
                word.className = 'msreadout-word-highlight';
                range.surroundContents(word);
                window.readerTestSection = document.querySelector('#book-content > section');
            });
            await page.setViewport({ width: 600, height: 960 });
            await page.waitForFunction(total => {
                const input = document.getElementById('page-jump-input');
                return !input.disabled && Number(input.max) !== total;
            }, { timeout: 30000 }, total);
            await waitForPages(page);
            assert.equal(await page.evaluate(() => {
                const word = document.querySelector('.msreadout-word-highlight');
                const viewport = document.getElementById('book-viewport').getBoundingClientRect();
                const rect = word?.getBoundingClientRect();
                return document.querySelector('#book-content > section') === window.readerTestSection &&
                    rect?.left >= viewport.left && rect.right <= viewport.right;
            }), true, 'Resizing reflows the mounted text in place and keeps the spoken word on screen');
            await page.evaluate(() => {
                const word = document.querySelector('.msreadout-word-highlight');
                const parent = word.parentNode;
                word.replaceWith(...word.childNodes);
                parent.normalize();
            });
            const resized = await page.evaluate(visiblePassage);
            assert.equal(resized.chapter, initial.chapter);
            assert.ok(Math.abs(resized.index - initial.index) <= 8, 'Resizing must retain the source passage, not reset to the beginning');
            const resizedPages = await waitForPages(page);
            await openSidebar(page, 'settings');
            await page.select('#font-family-select', "'Inter', sans-serif");
            await page.click('[data-theme="light"]');
            await page.$eval('#font-size-slider', element => {
                element.value = '32'; element.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await page.$eval('#text-color-picker', element => {
                element.value = '#e8c18a'; element.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await page.click('#settings-close');
            await page.waitForFunction(previous => {
                const input = document.getElementById('page-jump-input');
                return !input.disabled && Number(input.max) !== previous;
            }, { timeout: 30000 }, resizedPages);
            const newTotal = await waitForPages(page);
            const changed = await page.evaluate(visiblePassage);
            assert.equal(changed.chapter, initial.chapter);
            assert.ok(Math.abs(changed.index - resized.index) <= 8, 'Changing font metrics must retain the source passage');
            const overrides = await page.$$eval('.source-runs, .source-runs em, .source-runs strong', elements =>
                elements.map(element => {
                    const css = getComputedStyle(element);
                    return { family: css.fontFamily, color: css.color, style: css.fontStyle, weight: Number(css.fontWeight) };
                }));
            assert.ok(overrides.every(run => /Inter/.test(run.family) && run.color === 'rgb(232, 193, 138)'));
            assert.equal(overrides[1].style, 'italic');
            assert.ok(overrides[2].weight >= 600);
            const savedPage = Number(new URL(page.url()).searchParams.get('page'));
            const expectedPercentage = 100 * savedPage / newTotal;
            await page.hover('#reader-nav-hit-area');
            await page.waitForFunction(() => getComputedStyle(document.getElementById('reader-nav')).visibility === 'visible');
            await page.click('#back-to-library');
            const books = await waitForLibrary(page, base, books => {
                const book = books.find(book => book.id === 'book_test_epub');
                return book?.readerPosition?.globalPage === savedPage &&
                    Math.abs(book.progress - expectedPercentage) < 0.01;
            });
            const book = books.find(book => book.id === 'book_test_epub');
            assert.ok(book.progress > 10 && book.progress < 50);
            await page.waitForFunction(({ title, percent }) => Array.from(document.querySelectorAll('.book-card'))
                .some(card => card.querySelector('.book-title')?.textContent === title &&
                    card.querySelector('.book-progress-text')?.textContent.includes(String(percent))),
            { timeout: 10000 }, { title: epubFixture.title, percent: Math.round(expectedPercentage) });
            await page.goto(`${base}/book/book_test_epub`, { waitUntil: 'domcontentloaded' });
            await waitForPages(page);
            const reopened = await page.evaluate(visiblePassage);
            assert.equal(reopened.chapter, changed.chapter);
            assert.ok(Math.abs(reopened.index - changed.index) <= 2);
            await openPageJump(page);
            assert.equal(await page.$eval('#page-jump-input', input => Number(input.value)), savedPage);
            await page.click('#page-jump-close');
            await page.setViewport({ width: 1400, height: 960 });
            await waitForPages(page);
        });

        await t.test('app speech starts at the shown EPUB word, survives bar-height reflow and follows exact saved columns', async () => {
            await withReaderSpeech(page, base, async () => {
                await setSpeechReadingMode(page, 'paged');
                await page.goto(`${base}/book/book_test_epub?ch=0&local=0`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                await openSidebar(page, 'toc');
                await page.click('#toc-list li:nth-child(2) > a');
                await page.waitForSelector('#Later-0');
                await page.waitForFunction(() => getComputedStyle(document.getElementById('toc-sidebar')).visibility === 'hidden');
                await turnSpeechPage(page);
                await turnSpeechPage(page);
                for (let turn = 0; turn < 8 && !(await page.evaluate(pagedWords)).first?.word; turn++)
                    await turnSpeechPage(page);
                const shown = await page.evaluate(pagedWords);
                assert.ok(shown.first.word > 0 && shown.first.id.startsWith('Later-'),
                    'This start must cut into a source paragraph after a TOC jump and page turns');
                await openReaderSpeech(page);
                const started = await page.evaluate(readerSpokenWord);
                assert.deepEqual({ id: started.id, word: started.word, text: started.text }, shown.first,
                    'Orange speech starts at the first shown word, not at the paragraph or chapter start');
                assert.equal(started.shown, true);
                await page.evaluate(rememberReaderSpeechDom);
                const size = page.viewport();
                for (const height of [size.height - 60, size.height]) {
                    await page.setViewport({ ...size, height });
                    await page.waitForFunction(height => innerHeight === height, {}, height);
                    await delay(400);
                    await waitForPages(page);
                    assert.equal(await page.evaluate(readerSpeechDomIntact), true,
                        'Resize must preserve the active utterance and every original source text node');
                    const resized = await page.evaluate(readerSpokenWord);
                    assert.equal(resized.id, started.id);
                    assert.equal(resized.word, started.word);
                    assert.equal(resized.shown, true);
                }
                const before = await page.evaluate(pagedWords);
                const pageNumber = Number(new URL(page.url()).searchParams.get('page'));
                assert.ok(before.next, 'The spoken chapter must have another column');
                await advanceReaderSpeech(page, before.next);
                await page.waitForFunction(pagedWordShown, {}, before.next);
                await page.waitForFunction(expected => {
                    const viewport = document.getElementById('book-viewport');
                    return viewport.scrollLeft % viewport.clientWidth === 0 &&
                        Number(/^Sayfa (\d+) \//u.exec(document.getElementById('paged-page-text').textContent)?.[1]) === expected &&
                        Number(new URL(location.href).searchParams.get('page')) === expected;
                }, {}, pageNumber + 1);
                const total = await waitForPages(page);
                await waitForLibrary(page, base, books => {
                    const book = books.find(book => book.id === 'book_test_epub');
                    return book?.readerPosition?.globalPage === pageNumber + 1 &&
                        Math.abs(book.progress - 100 * (pageNumber + 1) / total) < .01;
                });
                const cancelled = await page.evaluate(() => window.readerSpeechDriver.current);
                await closeReaderSpeech(page);
                const closed = await page.evaluate(pagedWords);
                await page.evaluate(index => {
                    const driver = window.readerSpeechDriver;
                    driver.emit('boundary', 0, index, true);
                    driver.emit('end', 0, index, true);
                    driver.emit('error', 0, index, true);
                }, cancelled);
                await delay(250);
                assert.equal(await page.evaluate(readerSpokenWord), null);
                assert.equal(await speechState(page), 'idle');
                assert.deepEqual((await page.evaluate(pagedWords)).first, closed.first,
                    'Close and cancelled callbacks must not return to the old spoken page');
                assert.equal(Number(new URL(page.url()).searchParams.get('page')), pageNumber + 1);
                await openReaderSpeech(page);
                const reopened = await page.evaluate(readerSpokenWord);
                assert.deepEqual({ id: reopened.id, word: reopened.word, text: reopened.text }, closed.first,
                    'Reopening starts from the retained view rather than the closed utterance');
            });
        });

        await t.test('app speech protects PDF source pages while scrolling away and resumes at the paused word', async () => {
            await withReaderSpeech(page, base, async () => {
                await setSpeechReadingMode(page, 'scroll');
                await openPdf(page, base, 'book_test_typography', 1);
                await page.waitForFunction(() => !document.getElementById('page-jump-input').disabled);
                await openReaderSpeech(page);
                const started = await page.evaluate(readerSpokenWord);
                assert.equal(started.section, 0);
                assert.equal(started.shown, true);
                await page.evaluate(rememberReaderSpeechDom);
                await page.click('#tts-toggle');
                assert.equal(await speechState(page), 'paused');
                await page.click('#tts-toggle');
                assert.deepEqual(await page.evaluate(readerSpokenWord), started,
                    'Play resumes the known onscreen word without restarting from the page heading');
                await page.waitForFunction(() => document.querySelector('#book-content > section[data-index="1"]')?.dataset.loaded === 'true');
                let previous = -1;
                for (let attempt = 0; attempt < 20; attempt++) {
                    const y = await page.evaluate(() => {
                        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
                        return Math.round(scrollY);
                    });
                    await delay(300);
                    if (y === previous) break;
                    previous = y;
                }
                await page.$eval('#book-content > section[data-index="3"] .pdf-page-text', text => window.scrollTo({
                    top: text.getBoundingClientRect().top + scrollY - 120, behavior: 'instant'
                }));
                await delay(400);
                const away = await page.evaluate(() => Math.round(scrollY));
                assert.ok(await page.evaluate(() => Number([...document.querySelectorAll('#book-content > section')]
                    .find(section => section.getBoundingClientRect().bottom > 100)?.dataset.index) >= 2),
                'The four-page source fixture must be two source pages past speech');
                assert.equal(await page.evaluate(readerSpeechDomIntact), true,
                    'The source page speech reads must retain its original DOM even outside the scroll window');
                assert.equal(await page.$eval('#book-content > section[data-index="1"]', section => section.dataset.loaded), 'true',
                    'The following source page remains available for natural speech continuation');
                await page.evaluate(() => {
                    const driver = window.readerSpeechDriver;
                    const text = driver.records[driver.current].utterance.text;
                    driver.emit('boundary', Array.from(text.matchAll(/\S+/g))[2]?.index || 0);
                });
                await delay(300);
                assert.ok(Math.abs(await page.evaluate(() => scrollY) - away) <= 3,
                    'Later word boundaries must not pull a reader who scrolled away back to speech');
                assert.equal((await page.evaluate(readerSpokenWord)).section, 0);
                const paused = await page.evaluate(readerSpokenWord);
                await page.click('#tts-toggle');
                await page.click('#tts-toggle');
                const resumed = await page.evaluate(readerSpokenWord);
                assert.deepEqual({ section: resumed.section, word: resumed.word, text: resumed.text },
                    { section: paused.section, word: paused.word, text: paused.text },
                    'Play continues the paused word, not the text the reader scrolled to');
                assert.equal(resumed.shown, true, 'Play brings the paused word back into view');
                assert.ok(Math.abs(await page.evaluate(() => scrollY) - away) > 3);
                await closeReaderSpeech(page);
                await setSpeechReadingMode(page, 'paged');
                await openPdf(page, base, 'book_test_typography', 1);
                await waitForPages(page);
                await openReaderSpeech(page);
                await advanceReaderSpeech(page, { section: 1 });
                await page.waitForFunction(() => document.querySelector('.pdf-page-text')?.textContent.includes('page 2.') &&
                    Number(new URL(location.href).searchParams.get('page')) === 2);
                assert.equal((await page.evaluate(readerSpokenWord)).shown, true,
                    'Natural end events load and reveal the next real PDF source page');
                await waitForLibrary(page, base, books => books.find(book => book.id === 'book_test_typography')
                    ?.readerPosition?.globalPage === 2);
            });
        });

        await t.test('app speech continues EPUB sections and mode switches, pauses on TOC jumps and starts paged HTML after book changes', async () => {
            await withReaderSpeech(page, base, async () => {
                await setSpeechReadingMode(page, 'paged');
                await page.goto(`${base}/book/book_test_epub?ch=0&local=0`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                const lastFirstPage = await page.evaluate(() => JSON.parse(localStorage.getItem('edgeReaderPages:book_test_epub')).counts[0]);
                await jumpTo(page, lastFirstPage);
                await openReaderSpeech(page);
                await advanceReaderSpeech(page, { section: 1 });
                await page.waitForSelector('#Later-0');
                await page.waitForFunction(expected => Number(new URL(location.href).searchParams.get('page')) === expected,
                    {}, lastFirstPage + 1);
                assert.equal((await page.evaluate(readerSpokenWord)).shown, true,
                    'Natural speech crosses an EPUB spine boundary instead of stopping at the mounted chapter');
                await page.evaluate(rememberReaderSpeechDom);
                const spoken = await page.evaluate(readerSpokenWord);
                for (const readingMode of ['scroll', 'paged']) {
                    await openSidebar(page, 'settings');
                    await page.click(`#mode-${readingMode}-btn`);
                    await page.click('#settings-close');
                    await page.waitForFunction(readingMode => getComputedStyle(document.getElementById('settings-sidebar')).visibility === 'hidden' &&
                        document.getElementById('reader-view').classList.contains('paged-mode') === (readingMode === 'paged') &&
                        !document.getElementById('page-jump-input').disabled, {}, readingMode);
                    await delay(300);
                    assert.equal(await page.evaluate(readerSpeechDomIntact), true,
                        'Mode changes must preserve the current utterance and source nodes');
                    const switched = await page.evaluate(readerSpokenWord);
                    assert.equal(switched.section, spoken.section);
                    assert.equal(switched.text, spoken.text);
                    assert.equal(switched.shown, true);
                }
                const cancelled = await page.evaluate(() => window.readerSpeechDriver.current);
                await openSidebar(page, 'toc');
                await page.click('#toc-list li:first-child > a');
                await page.waitForSelector('#First-0');
                await page.waitForFunction(() => getComputedStyle(document.getElementById('toc-sidebar')).visibility === 'hidden');
                assert.equal(await speechState(page), 'paused');
                assert.equal(await page.$eval('#tts-toggle', button => !!button.querySelector('.fa-play')), true,
                    'An explicit TOC jump keeps speech but pauses the old chapter');
                const jumped = await page.evaluate(pagedWords);
                await page.evaluate(index => window.readerSpeechDriver.emit('end', 0, index, true), cancelled);
                await delay(200);
                assert.deepEqual((await page.evaluate(pagedWords)).first, jumped.first);
                await page.click('#tts-toggle');
                await page.waitForFunction(() => window.readerSpeechDriver.speaking);
                const restarted = await page.evaluate(readerSpokenWord);
                assert.deepEqual({ id: restarted.id, word: restarted.word, text: restarted.text }, jumped.first,
                    'Play reads the jumped page, never the previous chapter or library UI');
                const oldBookUtterance = await page.evaluate(() => window.readerSpeechDriver.current);
                await page.hover('#reader-nav-hit-area');
                await page.waitForFunction(() => getComputedStyle(document.getElementById('reader-nav')).visibility === 'visible');
                await page.click('#back-to-library');
                await page.waitForFunction(() => getComputedStyle(document.getElementById('library-view')).display !== 'none');
                await page.waitForFunction(title => Array.from(document.querySelectorAll('.book-title'))
                    .some(element => element.textContent === title), { timeout: 10000 }, htmlFixture.title);
                const cards = await page.$$('.book-card');
                let htmlCard;
                for (const card of cards) {
                    if (await card.$eval('.book-title', title => title.textContent) === htmlFixture.title) {
                        htmlCard = card;
                        break;
                    }
                }
                assert.ok(htmlCard, 'The generated HTML book must be in the real library');
                await htmlCard.click();
                await waitForPages(page);
                await jumpTo(page, 2);
                await delay(250);
                const htmlView = await page.evaluate(pagedWords);
                await page.evaluate(index => {
                    const driver = window.readerSpeechDriver;
                    driver.emit('boundary', 0, index, true);
                    driver.emit('end', 0, index, true);
                    driver.emit('error', 0, index, true);
                }, oldBookUtterance);
                await delay(250);
                assert.deepEqual((await page.evaluate(pagedWords)).first, htmlView.first,
                    'Cancelled callbacks from another book cannot turn or reopen the HTML reader');
                assert.equal(await speechState(page), 'idle');
                await openReaderSpeech(page);
                const htmlSpoken = await page.evaluate(readerSpokenWord);
                assert.deepEqual({ id: htmlSpoken.id, word: htmlSpoken.word, text: htmlSpoken.text }, htmlView.first,
                    'Paged HTML speech starts at its visible text anchor, not at hidden book or UI text');
                assert.equal(htmlSpoken.shown, true);
            });
        });

        await t.test('Edge Read Aloud keeps its page and the next one mounted while the reader scrolls away', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            const loaded = index => page.$eval(`#book-content > section[data-index="${index}"]`, section => section.dataset.loaded)
                .catch(() => 'missing');
            try {
                await patchReaderSettings(page, { readingMode: 'scroll' });
                await openPdf(page, base, 'book_test_typography', 1);
                await page.waitForFunction(() => !document.getElementById('page-jump-input').disabled);
                const mounted = await page.$$eval('#book-content > section', sections =>
                    sections.filter(section => section.dataset.loaded === 'true').map(section => Number(section.dataset.index)));
                const last = Math.max(...mounted);
                assert.ok(last < 3, 'The scroll window must leave a later page unmounted for this check');
                // Edge reads the last mounted page: the page after it must be mounted for Edge to continue.
                await page.evaluate(speakWord, { selector: `#book-content > section[data-index="${last}"] .pdf-page-text`, word: 3 });
                await page.waitForFunction(index => document.querySelector(`#book-content > section[data-index="${index}"]`)
                    ?.dataset.loaded === 'true', { timeout: 10000 }, last + 1);

                await page.evaluate(speakWord, { selector: '#book-content > section[data-index="0"] .pdf-page-text', word: 3 });
                // Later pages mount while scrolling, so keep going until the end stays put.
                let previous = -1;
                for (let attempt = 0; attempt < 20; attempt++) {
                    const y = await page.evaluate(() => {
                        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
                        return Math.round(window.scrollY);
                    });
                    await delay(300);
                    if (y === previous) break;
                    previous = y;
                }
                assert.ok(await page.evaluate(() => Number([...document.querySelectorAll('#book-content > section')]
                    .find(section => section.getBoundingClientRect().bottom > 100)?.dataset.index) >= 2),
                'The reader must be two pages past the spoken one for this check');
                await delay(600);
                assert.equal(await loaded(0), 'true', 'The page Edge reads stays mounted after scrolling two pages away');
                assert.equal(await loaded(1), 'true', 'The page after the spoken one stays mounted');

                // When Edge moves on, the protection follows it and releases the earlier page.
                await page.evaluate(speakWord, { selector: '#book-content > section[data-index="2"] .pdf-page-text', word: 3 });
                await page.waitForFunction(() => document.querySelector('#book-content > section[data-index="0"]')
                    ?.dataset.loaded === 'false', { timeout: 10000 });
            } finally {
                await page.evaluate(speakWord, {});
                await writeReaderSettings(page, settings);
            }
        });

        await t.test('Edge Read Aloud default start moves to the first visible line, other starts stay put', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            const noSelection = async () => {
                await delay(800);
                return page.evaluate(() => getSelection().toString());
            };
            try {
                await patchReaderSettings(page, { readingMode: 'scroll' });
                await page.goto(`${base}/book/book_test_epub?ch=1&local=0`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                await page.waitForFunction(() => document.querySelector('#book-content > section[data-index="0"]')?.dataset.loaded === 'true');
                await page.$eval('#Later-30', paragraph => window.scrollTo({
                    top: paragraph.getBoundingClientRect().top + window.scrollY - 120, behavior: 'instant' }));
                await delay(700);
                const userY = await page.evaluate(() => Math.round(window.scrollY));
                // Ctrl+Shift+U: Edge marks the first word of the first mounted chapter and scrolls to it.
                await page.evaluate(speakWord, { selector: '#book-content > section[data-index="0"]', scroll: true });
                await page.waitForFunction(() => getSelection().toString().trim().length > 0, { timeout: 5000 });
                const redirected = await page.evaluate(selectionStartsView);
                assert.ok(Math.abs(await page.evaluate(() => window.scrollY) - userY) <= 3, 'The reader returns to the passage it showed');
                assert.equal(redirected.inView, true);
                assert.equal(redirected.first, true, 'Reading moves to the first word of the first fully visible line');
                assert.match(redirected.selected, /^\S+$/);

                await page.evaluate(() => getSelection().removeAllRanges());
                await page.evaluate(speakWord, {});
                await delay(100);
                // A right-click start on the visible passage is a new start but not Edge's default point.
                await page.evaluate(speakWord, { selector: '#Later-32', word: 2 });
                assert.equal(await noSelection(), '');
                // Edge's previous-paragraph button steps from the second block onto the first one.
                await page.evaluate(speakWord, { selector: '#book-content > section[data-index="0"] .source-runs', word: 1 });
                await page.evaluate(speakWord, { selector: '#book-content > section[data-index="0"]' });
                assert.equal(await noSelection(), '');
                assert.ok(Math.abs(await page.evaluate(() => window.scrollY) - userY) <= 3);

                // Play after Edge paused itself restarts at its default point without clearing the
                // paused word first; reading resumes at that paused word when it is on screen.
                await page.evaluate(speakWord, { selector: '#Later-31', word: 3 });
                const paused = await page.$eval('.msreadout-word-highlight', word => word.textContent);
                await page.evaluate(speakWord, { selector: '#book-content > section[data-index="0"]', scroll: true });
                await page.waitForFunction(() => getSelection().toString().trim().length > 0, { timeout: 5000 });
                assert.equal(await page.evaluate(() => getSelection().toString()), paused, 'Reading resumes at the paused word');
                assert.ok(Math.abs(await page.evaluate(() => window.scrollY) - userY) <= 3, 'The reader returns to the paused passage');
                await page.evaluate(() => getSelection().removeAllRanges());

                // Switching to paged mode keeps the chapter Edge reads mounted, so reading goes on.
                await page.evaluate(speakWord, { selector: '#Later-31', word: 3 });
                await page.evaluate(() => { window.readerTestSection = document.querySelector('#book-content > section[data-index="1"]'); });
                await openSidebar(page, 'settings');
                await page.click('#mode-paged-btn');
                await page.click('#settings-close');
                await page.waitForFunction(() => document.getElementById('reader-view').classList.contains('paged-mode') &&
                    !document.getElementById('page-jump-input').disabled, { timeout: 30000 });
                assert.equal(await page.evaluate(() => {
                    const viewport = document.getElementById('book-viewport').getBoundingClientRect();
                    const word = document.querySelector('.msreadout-word-highlight')?.getBoundingClientRect();
                    return document.querySelectorAll('#book-content > section').length === 1 &&
                        document.querySelector('#book-content > section') === window.readerTestSection &&
                        word?.left >= viewport.left && word.right <= viewport.right;
                }), true, 'The spoken chapter stays mounted and its page shows the spoken word');
            } finally {
                await page.evaluate(() => getSelection().removeAllRanges());
                await page.evaluate(speakWord, {});
                await writeReaderSettings(page, settings);
            }
        });

        await t.test('Edge Read Aloud page-chrome start moves into the page and its page turns snap to the grid', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            const shownPage = () => page.$eval('#paged-page-text', text => Number(/^Sayfa (\d+) \//.exec(text.textContent)?.[1]));
            try {
                await patchReaderSettings(page, { readingMode: 'paged' });
                await page.goto(`${base}/book/book_test_epub?ch=0&local=2`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                // Edge skips a block whose computed overflow is exactly "hidden" while it overflows
                // sideways; the paged book must not match that, nor scroll vertically.
                assert.notEqual(await page.$eval('#book-viewport', viewport => getComputedStyle(viewport).overflow), 'hidden');
                await page.mouse.move(700, 400);
                await page.mouse.wheel({ deltaY: 400 });
                await delay(200);
                assert.equal(await page.$eval('#book-viewport', viewport => viewport.scrollTop), 0);
                // Edge's fallback start reads the page's first <h1>: never the hidden library title.
                assert.equal(await page.evaluate(() => !!document.querySelector('h1')?.closest('#library-view')), false);
                const left = await page.$eval('#book-viewport', viewport => viewport.scrollLeft);
                // Edge skips the paged viewport and starts with the page indicator before the book.
                await page.evaluate(speakWord, { selector: '#paged-page-text' });
                await page.waitForFunction(() => getSelection().toString().trim().length > 0, { timeout: 5000 });
                const redirected = await page.evaluate(selectionStartsView);
                assert.equal(redirected.inView, true, 'Reading moves into the page on screen');
                assert.equal(redirected.first, true);
                assert.equal(await page.$eval('#book-viewport', viewport => viewport.scrollLeft), left);
                await page.evaluate(() => getSelection().removeAllRanges());
                await page.evaluate(speakWord, {});

                // Edge turns the page by aligning the next word with the viewport edge.
                const before = await shownPage();
                assert.ok(before > 1);
                await page.evaluate(() => {
                    const viewport = document.getElementById('book-viewport');
                    viewport.scrollLeft = (Math.round(viewport.scrollLeft / viewport.clientWidth) + 1) * viewport.clientWidth + 80;
                });
                await page.waitForFunction(() => {
                    const viewport = document.getElementById('book-viewport');
                    return viewport.scrollLeft % viewport.clientWidth === 0;
                }, { timeout: 5000 });
                assert.equal(await shownPage(), before + 1, 'The page number follows the page Edge turned to');
                await page.waitForFunction(expected => Number(new URL(location.href).searchParams.get('page')) === expected,
                    { timeout: 5000 }, before + 1);
            } finally {
                await page.evaluate(() => getSelection().removeAllRanges());
                await page.evaluate(speakWord, {});
                await writeReaderSettings(page, settings);
            }
        });

        await t.test('Edge Read Aloud reads the page the reader showed and closing its bar keeps the page it read', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            const size = page.viewport();
            const shownPage = () => page.$eval('#paged-page-text', text => Number(/^Sayfa (\d+) \//.exec(text.textContent)?.[1]));
            // Edge's bar opens above the page and shortens it; closing it gives the height back.
            const resize = async height => {
                await page.setViewport({ ...size, height });
                await page.waitForFunction(height => innerHeight === height, {}, height);
                await delay(400);
                await waitForPages(page);
            };
            try {
                await patchReaderSettings(page, { readingMode: 'paged' });
                await page.goto(`${base}/book/book_test_epub?ch=1&local=0`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                // A few pages past the chapter start, as after a jump from the table of contents.
                for (let turn = 0; turn < 2; turn++) {
                    const before = await shownPage();
                    await page.keyboard.press('ArrowRight');
                    await page.waitForFunction(before => Number(/^Sayfa (\d+) \//.exec(
                        document.getElementById('paged-page-text').textContent)?.[1]) === before + 1, { timeout: 5000 }, before);
                }
                // The reader remembers a page once it has settled, well before anyone reaches Ctrl+Shift+U.
                await delay(400);
                const shown = await page.evaluate(pagedWords);
                const number = await shownPage();
                await resize(size.height - 60);
                assert.notDeepEqual((await page.evaluate(pagedWords)).first, shown.first,
                    'The shorter page must begin before the reader\'s text for this check');
                await resize(size.height);
                assert.deepEqual((await page.evaluate(pagedWords)).first, shown.first, 'Opening and closing the bar keeps the page');
                assert.equal(await shownPage(), number);

                // Ctrl+Shift+U opens the bar, then Edge marks the chapter's first word and scrolls to it.
                await resize(size.height - 60);
                await page.evaluate(speakWord, { selector: '#book-content > section', scroll: true });
                await page.waitForFunction(() => getSelection().toString().trim().length > 0, { timeout: 5000 });
                const started = await page.evaluate(pagedWords);
                assert.deepEqual(started.selected, shown.first, 'Reading starts where the reader\'s page began');
                // Edge reads from the selection, then turns the page itself to read on.
                await page.evaluate(speakWord, { selector: '#' + shown.first.id, word: shown.first.word });
                await page.evaluate(() => getSelection().removeAllRanges());
                assert.ok(started.next, 'The chapter must continue on the next page for this check');
                await page.evaluate(speakWord, { selector: '#' + started.next.id, word: started.next.word });
                await page.evaluate(() => {
                    const viewport = document.getElementById('book-viewport');
                    viewport.scrollLeft = (Math.round(viewport.scrollLeft / viewport.clientWidth) + 1) * viewport.clientWidth + 80;
                });
                await page.waitForFunction(() => {
                    const viewport = document.getElementById('book-viewport');
                    return viewport.scrollLeft % viewport.clientWidth === 0;
                }, { timeout: 5000 });
                // Closing the bar removes Edge's marks, then gives the height back.
                await page.evaluate(speakWord, {});
                await resize(size.height);
                assert.equal(await page.evaluate(pagedWordShown, started.next), true, 'The page Edge read last stays on screen');
            } finally {
                await page.evaluate(() => getSelection().removeAllRanges());
                await page.evaluate(speakWord, {});
                await writeReaderSettings(page, settings);
                await page.setViewport(size);
            }
        });

        await t.test('paged pages turn by swipes, sideways wheels and hover buttons, never by a click', async () => {
            await page.goto(base, { waitUntil: 'domcontentloaded' });
            const settings = await readReaderSettings(page);
            const shownPage = () => page.$eval('#paged-page-text', text => Number(/^Sayfa (\d+) \//.exec(text.textContent)?.[1]));
            const showsPage = expected => page.waitForFunction(expected => Number(/^Sayfa (\d+) \//.exec(
                document.getElementById('paged-page-text').textContent)?.[1]) === expected &&
                !document.getElementById('page-jump-input').disabled, { timeout: 5000 }, expected);
            try {
                await patchReaderSettings(page, { readingMode: 'paged' });
                await page.goto(`${base}/book/book_test_epub?ch=1&local=1`, { waitUntil: 'domcontentloaded' });
                await waitForPages(page);
                const start = await shownPage();
                const box = await page.$eval('#book-viewport', viewport => {
                    const rect = viewport.getBoundingClientRect();
                    const style = getComputedStyle(document.getElementById('book-content'));
                    return { left: rect.left, right: rect.right, top: rect.top, width: rect.width, height: rect.height,
                        textLeft: rect.left + parseFloat(style.paddingLeft), textRight: rect.right - parseFloat(style.paddingRight) };
                });
                const y = box.top + box.height / 2;
                // Clicks where the page edges used to turn the page keep it.
                for (const x of [box.textRight - 10, box.textLeft + 10]) {
                    await page.mouse.click(x, y);
                    await delay(300);
                    assert.equal(await shownPage(), start, 'A click at the page edge keeps the page');
                }

                // The buttons stay hidden until the pointer reaches the strip beside the text.
                const nextButton = () => page.$eval('#paged-next-btn', button =>
                    ({ opacity: getComputedStyle(button).opacity, events: getComputedStyle(button).pointerEvents }));
                assert.deepEqual(await nextButton(), { opacity: '0', events: 'none' });
                const zones = await page.$$eval('.page-turn-zone', zones => zones.map(zone => {
                    const rect = zone.getBoundingClientRect();
                    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
                }));
                // Edge Read Aloud hit-tests every word: no strip may cover the text.
                assert.ok(zones[0].right <= box.textLeft && zones[1].left >= box.textRight, 'The strips end before the text');
                await page.mouse.move((zones[1].left + zones[1].right) / 2, (zones[1].top + zones[1].bottom) / 2);
                await page.waitForFunction(() => getComputedStyle(document.getElementById('paged-next-btn')).opacity === '1');
                await page.click('#paged-next-btn');
                await showsPage(start + 1);

                // A sideways touchpad swipe turns one page per gesture.
                await page.mouse.move(box.left + box.width / 2, y);
                for (let event = 0; event < 6; event++) await page.mouse.wheel({ deltaX: 40 });
                await showsPage(start + 2);
                await delay(400);
                assert.equal(await shownPage(), start + 2);

                // A quick mouse flick turns back without selecting text or opening the top bar.
                await page.mouse.move(box.left + box.width * 0.3, y);
                await page.mouse.down();
                await page.mouse.move(box.left + box.width * 0.7, y, { steps: 3 });
                await page.mouse.up();
                await showsPage(start + 1);
                assert.equal(await page.evaluate(() => getSelection().toString()), '');
                assert.equal(await page.$eval('#reader-nav', nav => nav.classList.contains('open')), false);

                // A slow drag over the text selects it and keeps the page.
                await page.mouse.move(box.left + box.width * 0.3, y);
                await page.mouse.down();
                for (let step = 1; step <= 5; step++) {
                    await page.mouse.move(box.left + box.width * (0.3 + step * 0.06), y);
                    await delay(100);
                }
                await page.mouse.up();
                await delay(300);
                assert.notEqual(await page.evaluate(() => getSelection().toString().trim()), '');
                assert.equal(await shownPage(), start + 1);
                await page.evaluate(() => getSelection().removeAllRanges());

                // A finger swiping left turns to the next page.
                await page.touchscreen.touchStart(box.left + box.width * 0.7, y);
                await page.touchscreen.touchMove(box.left + box.width * 0.45, y + 6);
                await page.touchscreen.touchMove(box.left + box.width * 0.25, y + 10);
                await page.touchscreen.touchEnd();
                await showsPage(start + 2);
            } finally {
                await page.evaluate(() => getSelection().removeAllRanges());
                await writeReaderSettings(page, settings);
            }
        });

        await t.test('every PDF layout renders real pages and split interactions retain reading position', async () => {
            await page.setViewport({ width: 1400, height: 960 });
            await openPdf(page, base);
            for (const layout of ['text-right', 'text-left', 'text-only']) {
                await openSidebar(page, 'settings');
                await page.select('#pdf-layout', layout);
                await page.click('#settings-close');
                await page.waitForFunction(layout => document.getElementById('book-content')?.dataset.pdfLayout === layout,
                    { timeout: 10000 }, layout);
                assert.equal(Number(new URL(page.url()).searchParams.get('page')), 2);
                if (layout === 'text-only') {
                    assert.equal(await page.$('.pdf-original-viewport'), null);
                    assert.match(await page.$eval('.pdf-page-text', element => element.textContent), /He whispered/);
                    continue;
                }
                const rendered = await page.waitForFunction(() => {
                    const text = document.querySelector('.pdf-page-text').getBoundingClientRect();
                    const image = document.querySelector('.pdf-page-image-column').getBoundingClientRect();
                    let light = false, dark = false;
                    for (const canvas of document.querySelectorAll('.pdf-original-surface canvas')) {
                        if (!canvas.width || !canvas.height) continue;
                        const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
                        for (let i = 0; i < pixels.length; i += 4) {
                            if (pixels[i] > 240 && pixels[i + 1] > 240 && pixels[i + 2] > 240) light = true;
                            if (pixels[i] < 100 && pixels[i + 1] < 100 && pixels[i + 2] < 100 && pixels[i + 3] > 0) dark = true;
                            if (light && dark) break;
                        }
                        if (light && dark) break;
                    }
                    return light && dark ? { textLeft: text.left, imageLeft: image.left, textWidth: text.width, imageWidth: image.width, light, dark } : null;
                }, {timeout: 20000});
                const geometry = await rendered.jsonValue();
                await rendered.dispose();
                assert.ok(geometry.light && geometry.dark, 'Original PDF view must contain rendered paper and source ink');
                assert.ok(geometry.textWidth > 100 && geometry.imageWidth > 100);
                assert.equal(geometry.textLeft > geometry.imageLeft, layout === 'text-right');
                const separator = await page.$('.pdf-splitter');
                const before = Number(await separator.evaluate(element => element.getAttribute('aria-valuenow')));
                await separator.focus();
                await page.keyboard.press('ArrowRight');
                await page.waitForFunction(before => Number(document.querySelector('.pdf-splitter').getAttribute('aria-valuenow')) > before,
                    {}, before);
                assert.equal(Number(new URL(page.url()).searchParams.get('page')), 2);
                const box = await separator.boundingBox();
                await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
                await page.mouse.down();
                await page.mouse.move(box.x - 60, box.y + box.height / 2, { steps: 4 });
                await page.mouse.up();
                await page.waitForFunction(before => Number(document.querySelector('.pdf-splitter').getAttribute('aria-valuenow')) < before,
                    {}, before);
                await page.click('[data-pdf-zoom="fit"]');
                const fitWidth = await page.$eval('.pdf-original-surface', element => element.getBoundingClientRect().width);
                await page.click('[data-pdf-zoom="in"]');
                await page.waitForFunction(width => document.querySelector('.pdf-original-surface').getBoundingClientRect().width > width + 10,
                    { timeout: 10000 }, fitWidth);
                await page.click('[data-pdf-zoom="fit"]');
                await page.waitForFunction(width => Math.abs(document.querySelector('.pdf-original-surface').getBoundingClientRect().width - width) < 2,
                    { timeout: 10000 }, fitWidth);
                await page.click('[data-pdf-zoom="fill"]');
                await page.waitForFunction(() => {
                    const source = document.querySelector('.pdf-original-viewport');
                    const paper = source.querySelector('.pdf-original-surface');
                    return Math.abs(paper.getBoundingClientRect().width - source.clientWidth) < 2;
                });
                await page.setViewport({ width: 1500, height: 960 });
                await page.waitForFunction(() => {
                    const source = document.querySelector('.pdf-original-viewport');
                    return Math.abs(source.querySelector('.pdf-original-surface').getBoundingClientRect().width - source.clientWidth) < 2;
                });
                await page.setViewport({ width: 1400, height: 960 });
                await page.click('[data-pdf-zoom="fit"]');
                assert.equal(Number(new URL(page.url()).searchParams.get('page')), 2);
            }
            await jumpTo(page, 3);
            await page.waitForFunction(() => document.querySelector('.pdf-page-text')?.textContent.includes('page 3.'));
        });

        await t.test('source PDF copy stays out of speech and text scrolling follows the source', async () => {
            // Both source and text must overflow despite the full-height paged surface.
            await page.setViewport({ width: 1400, height: 600 });
            await openPdf(page, base);
            await openSidebar(page, 'settings');
            await page.select('#pdf-layout', 'text-right');
            await page.$eval('#font-size-slider', element => {
                element.value = '48'; element.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await page.$eval('#paragraph-spacing-slider', element => {
                element.value = '3'; element.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await page.click('#settings-close');
            await page.waitForSelector('.pdf-original-surface[data-pdf-selectable="true"]', {timeout: 5000});
            await page.click('[data-pdf-zoom="fit"]');
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            const word = await page.$eval('.pdf-original-surface', element => {
                const rect = element.getBoundingClientRect();
                return {x: rect.left + 44 / 500 * rect.width, y: rect.top + 31 / 650 * rect.height};
            });
            await page.mouse.click(word.x, word.y, { count: 2 });
            await page.waitForFunction(() => window.getSelection().toString().trim() === 'Native', {timeout: 5000});
            const selectedWord = await page.evaluate(() => window.getSelection().toString());
            await context.overridePermissions(base, ['clipboard-read', 'clipboard-write']);
            await page.keyboard.down('Control');
            await page.keyboard.press('c');
            await page.keyboard.up('Control');
            assert.equal(await page.evaluate(() => navigator.clipboard.readText()), selectedWord);
            await page.keyboard.down('Control');
            await page.keyboard.press('a');
            await page.keyboard.up('Control');
            await page.keyboard.down('Control');
            await page.keyboard.press('c');
            await page.keyboard.up('Control');
            const copied = await page.evaluate(() => navigator.clipboard.readText());
            assert.match(copied, /Native typography document, page 2\./);
            assert.match(copied, /He whispered remember me, then fell silent\./);
            assert.match(copied, /A smaller footnote\./);
            assert.equal(await page.$eval('.pdf-original-viewport', element => element.textContent), '');
            const ax = await page.createCDPSession();
            try {
                const { nodes } = await ax.send('Accessibility.getFullAXTree');
                const spoken = nodes.filter(node => !node.ignored && node.role?.value === 'StaticText')
                    .map(node => node.name?.value || '').join('\n');
                assert.equal(spoken.split('A smaller footnote.').length - 1, 1,
                    'The source must not add a second copy of book prose to the speech tree');
                // The running head repeated on every page (same text and place, sequential page number) is furniture.
                assert.equal(spoken.includes('Native typography document, page 2.'), false);
            } finally { await ax.detach(); }
            await page.keyboard.down('Control');
            await page.keyboard.press('+');
            await page.keyboard.press('c');
            await page.keyboard.up('Control');
            assert.equal(await page.evaluate(() => navigator.clipboard.readText()), copied,
                'Zoom must preserve the selected source text');
            for (const readingMode of ['paged', 'scroll']) {
                for (const layout of ['text-right', 'text-left']) {
                    await openSidebar(page, 'settings');
                    await page.select('#pdf-layout', layout);
                    await page.click(readingMode === 'paged' ? '#mode-paged-btn' : '#mode-scroll-btn');
                    await page.click('#settings-close');
                    await page.waitForFunction(() => {
                        const panel = document.getElementById('settings-sidebar');
                        return panel.getAttribute('aria-hidden') === 'true' &&
                            getComputedStyle(panel).visibility === 'hidden';
                    }, {timeout: 5000});
                    const source = '#pdf-page-2 .pdf-original-viewport';
                    await page.click('#pdf-page-2 [data-pdf-zoom="fill"]');
                    await page.waitForFunction(selector => {
                        const original = document.querySelector(selector);
                        return original.scrollHeight - original.clientHeight > 100;
                    }, {}, source);
                    for (const fraction of [0, 0.5, 1]) {
                        await page.evaluate(({readingMode, fraction}) => {
                            const text = document.querySelector('#pdf-text-2').getBoundingClientRect();
                            if (readingMode === 'paged') {
                                const viewport = document.getElementById('book-viewport');
                                const top = viewport.getBoundingClientRect().top + viewport.clientTop;
                                const range = text.height - viewport.clientHeight;
                                if (range <= 100) throw new Error('Fixture text must overflow the reading viewport');
                                viewport.scrollTo({top: viewport.scrollTop + text.top - top + fraction * range, behavior: 'instant'});
                            } else {
                                const range = text.height - innerHeight;
                                if (range <= 100) throw new Error('Fixture text must overflow the window');
                                window.scrollTo({top: scrollY + text.top + fraction * range, behavior: 'instant'});
                            }
                        }, {readingMode, fraction});
                        await page.waitForFunction(({source, fraction}) => {
                            const original = document.querySelector(source);
                            const ratio = original.scrollTop / (original.scrollHeight - original.clientHeight);
                            return Math.abs(ratio - fraction) < 0.04;
                        }, {timeout: 5000}, {source, fraction});
                    }
                    const before = await page.evaluate(mode => mode === 'paged'
                        ? document.getElementById('book-viewport').scrollTop : scrollY, readingMode);
                    await page.$eval(source, element => {
                        element.dispatchEvent(new WheelEvent('wheel', {bubbles: true, deltaY: -100}));
                        element.scrollTop = 0;
                    });
                    await page.waitForFunction(selector => document.querySelector(selector).scrollTop === 0, {}, source);
                    assert.equal(await page.evaluate(mode => mode === 'paged'
                        ? document.getElementById('book-viewport').scrollTop : scrollY, readingMode), before,
                    'Panning the source must not move the readable text');
                }
            }
            await openSidebar(page, 'settings');
            await page.click('#mode-paged-btn');
            await page.select('#pdf-layout', 'text-only');
            await page.$eval('#font-size-slider', element => {
                element.value = '32'; element.dispatchEvent(new Event('input', {bubbles: true}));
            });
            await page.$eval('#paragraph-spacing-slider', element => {
                element.value = '1.5'; element.dispatchEvent(new Event('input', {bubbles: true}));
            });
            await page.click('#settings-close');
            await page.setViewport({width: 1400, height: 960});
        });

        await t.test('source PDF horizontal pan survives next and previous pages', async () => {
            await openPdf(page, base);
            await openSidebar(page, 'settings');
            await page.select('#pdf-layout', 'text-right');
            await page.click('#mode-paged-btn');
            await page.click('#settings-close');
            await page.click('[data-pdf-zoom="fit"]');
            // Zoom steps are 10% of the current size: about 2.6 times the fitted page.
            for (let step = 0; step < 10; step++) await page.click('[data-pdf-zoom="in"]');
            const source = () => page.$eval('.active-pdf-page .pdf-original-viewport', element => ({
                range: element.scrollWidth - element.clientWidth,
                fraction: element.scrollLeft / (element.scrollWidth - element.clientWidth)
            }));
            assert.ok((await source()).range > 100, 'The source must actually overflow horizontally');
            // Not 0.5: zooming centres the page there itself, and a scroll to where it already is is no pan.
            for (const fraction of [0.3, 1]) {
                await page.$eval('.active-pdf-page .pdf-original-viewport', (element, fraction) => {
                    element.scrollLeft = fraction * (element.scrollWidth - element.clientWidth);
                }, fraction);
                await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
                for (const number of [3, 2]) {
                    await jumpTo(page, number);
                    await page.waitForFunction(({number, fraction}) => {
                        const original = document.querySelector(`#pdf-page-${number} .pdf-original-viewport`);
                        if (!original || original.scrollWidth - original.clientWidth <= 100) return false;
                        return Math.abs(original.scrollLeft / (original.scrollWidth - original.clientWidth) - fraction) < 0.02;
                    }, {timeout: 5000}, {number, fraction});
                    assert.ok(Math.abs((await source()).fraction - fraction) < 0.02);
                }
            }
            await page.click('[data-pdf-zoom="fit"]');
            await openSidebar(page, 'settings');
            await page.select('#pdf-layout', 'text-only');
            await page.click('#settings-close');
        });

        await t.test('original-only PDF view renders readable text layer, reads aloud over canvas and maps bookmarks to flow text', async () => {
            await withReaderSpeech(page, base, async () => {
                await setSpeechReadingMode(page, 'paged');
                await openPdf(page, base, 'book_test_typography', 2);
                const setLayout = async layout => {
                    await openSidebar(page, 'settings');
                    await page.select('#pdf-layout', layout);
                    await page.waitForFunction(expected =>
                        document.getElementById('book-content')?.dataset.pdfLayout === expected,
                    { timeout: 10000 }, layout);
                    await page.evaluate(() => document.getElementById('settings-close').scrollIntoView({ block: 'nearest' }));
                    await page.click('#settings-close');
                    await page.waitForFunction(() =>
                        getComputedStyle(document.getElementById('settings-sidebar')).visibility === 'hidden',
                    { timeout: 10000 });
                };
                try {
                    await setLayout('original-only');
                    await page.waitForFunction(() => {
                        const text = document.querySelector('.pdf-page-text');
                        const host = document.querySelector('.pdf-source-text');
                        const layer = host?.querySelector('.textLayer');
                        const blocks = layer?.querySelectorAll('.reader-pdf-block');
                        return text && getComputedStyle(text).display === 'none' &&
                            text.getAttribute('aria-hidden') === 'true' &&
                            host && !host.getAttribute('aria-hidden') && !host.getAttribute('data-tts-ignore') &&
                            blocks && blocks.length > 0 &&
                            layer.textContent.includes('He whispered remember me');
                    }, { timeout: 20000 });

                    // Single accessibility copy: .pdf-page-text is hidden while the light-DOM PDF.js text layer is read.
                    const ax = await page.createCDPSession();
                    try {
                        const { nodes } = await ax.send('Accessibility.getFullAXTree');
                        const spoken = nodes.filter(node => !node.ignored && node.role?.value === 'StaticText')
                            .map(node => node.name?.value || '').join('\n');
                        assert.equal(spoken.split('A smaller footnote.').length - 1, 1,
                            'original-only mode must expose exactly one accessibility copy of the PDF page text');
                        assert.equal(spoken.includes('Native typography document, page 2.'), false,
                            'the running head stays visible and selectable but out of speech');
                    } finally { await ax.detach(); }

                    // App speech reads over the original PDF page, highlights words in .pdf-source-text .textLayer,
                    // frames the current block with .pdf-tts-block-box, and keeps text transparent over the canvas.
                    await openReaderSpeech(page);
                    const speechInfo = await page.evaluate(() => {
                        const range = Array.from(CSS.highlights.get('reader-tts-word') || [])[0];
                        const layer = document.querySelector('.pdf-source-text .textLayer');
                        const span = range?.startContainer?.parentElement?.closest('span');
                        const box = document.querySelector('.pdf-original-surface .pdf-tts-block-box');
                        const boxRect = box?.getBoundingClientRect();
                        const spanStyle = span ? getComputedStyle(span) : null;
                        const hlStyle = span ? getComputedStyle(span, '::highlight(reader-tts-word)') : null;
                        return {
                            inLayer: !!(range && layer && layer.contains(range.startContainer)),
                            wordText: range?.toString() || '',
                            hasBox: !!box,
                            boxVisible: !!box && getComputedStyle(box).display !== 'none' && boxRect.width > 0 && boxRect.height > 0,
                            boxAriaHidden: box?.getAttribute('aria-hidden'),
                            boxReaderUi: box?.hasAttribute('data-reader-ui'),
                            spanColor: spanStyle?.color,
                            hlColor: hlStyle?.color,
                            hlBg: hlStyle?.backgroundColor
                        };
                    });
                    assert.equal(speechInfo.inLayer, true, 'App speech must highlight words inside .pdf-source-text .textLayer');
                    assert.ok(speechInfo.wordText.trim().length > 0, 'Spoken word highlight must be non-empty');
                    assert.equal(speechInfo.hasBox, true, 'App speech must draw .pdf-tts-block-box inside .pdf-original-surface');
                    assert.equal(speechInfo.boxVisible, true, '.pdf-tts-block-box must have non-zero visible bounds');
                    assert.equal(speechInfo.boxAriaHidden, 'true');
                    assert.equal(speechInfo.boxReaderUi, true);
                    assert.equal(speechInfo.spanColor, 'rgba(0, 0, 0, 0)', 'PDF.js text layer letters must stay transparent over canvas');
                    assert.equal(speechInfo.hlColor, 'rgba(0, 0, 0, 0)', 'TTS highlight over canvas must keep text transparent');
                    assert.notEqual(speechInfo.hlBg, 'rgba(0, 0, 0, 0)', 'TTS highlight over canvas must paint a visible tint');

                    // Switching from original-only to text-only while speaking remaps speech to .pdf-page-text and removes the canvas box.
                    await setLayout('text-only');
                    await page.waitForFunction(() => {
                        const range = Array.from(CSS.highlights.get('reader-tts-word') || [])[0];
                        const text = document.querySelector('.pdf-page-text');
                        return !!(range && text && text.contains(range.startContainer)) &&
                            !document.querySelector('.pdf-tts-block-box');
                    }, { timeout: 10000 });
                    await closeReaderSpeech(page);
                    assert.equal(await speechState(page), 'idle');

                    // Return to original-only and place a bookmark directly on the original PDF's text layer.
                    await setLayout('original-only');
                    await page.waitForFunction(() =>
                        document.querySelector('.pdf-source-text .textLayer')?.textContent.includes('He whispered remember me'),
                    { timeout: 15000 });
                    await page.keyboard.press('b');
                    await page.waitForFunction(() => document.getElementById('bookmark-modal').open);
                    await page.click('#bookmark-place');
                    await page.waitForFunction(() => !document.getElementById('bookmark-picker').hidden);
                    const target = await page.evaluate(() => {
                        const layer = document.querySelector('.pdf-source-text .textLayer');
                        const span = Array.from(layer.querySelectorAll('span'))
                            .find(el => el.textContent.includes('whispered'));
                        if (!span) throw new Error('Missing "whispered" span in .pdf-source-text .textLayer');
                        span.scrollIntoView({ block: 'center' });
                        const range = document.createRange();
                        const node = span.firstChild;
                        const idx = node.textContent.indexOf('whispered');
                        range.setStart(node, idx);
                        range.setEnd(node, idx + 'whispered'.length);
                        const rect = range.getBoundingClientRect();
                        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                    });
                    await page.mouse.click(target.x, target.y);
                    await page.waitForFunction(() => {
                        const range = Array.from(CSS.highlights.get('reader-bookmark') || [])[0];
                        const layer = document.querySelector('.pdf-source-text .textLayer');
                        return !!(range && layer && layer.contains(range.startContainer) &&
                            range.toString().includes('whispered'));
                    }, { timeout: 10000 });

                    const bookmarked = await eventually(async () => {
                        const book = await storedBook(base, 'book_test_typography');
                        return book?.bookmark?.excerpt?.includes('whispered') && book;
                    }, 'Bookmark placed in original-only must persist with canonical excerpt');
                    assert.equal(bookmarked.bookmark.localPage, 1);

                    // Switching to text-only highlights the exact same sentence via canonical flow-text coordinates.
                    await setLayout('text-only');
                    await page.waitForFunction(() => {
                        const range = Array.from(CSS.highlights.get('reader-bookmark') || [])[0];
                        const text = document.querySelector('.pdf-page-text');
                        return !!(range && text && text.contains(range.startContainer) &&
                            range.toString().includes('He whispered') && range.toString().includes('remember me'));
                    }, { timeout: 10000 });

                    // Switching back to original-only restores the bookmark highlight on the PDF.js text layer.
                    await setLayout('original-only');
                    await page.waitForFunction(() => {
                        const range = Array.from(CSS.highlights.get('reader-bookmark') || [])[0];
                        const layer = document.querySelector('.pdf-source-text .textLayer');
                        return !!(range && layer && layer.contains(range.startContainer) &&
                            range.toString().includes('whispered'));
                    }, { timeout: 15000 });

                    // Continuous scroll mode stacks pages vertically under one outer scroll with one shared zoom bar.
                    await openSidebar(page, 'settings');
                    await page.click('#mode-scroll-btn');
                    await page.evaluate(() => document.getElementById('settings-close').scrollIntoView({ block: 'nearest' }));
                    await page.click('#settings-close');
                    await page.waitForFunction(() => {
                        if (document.getElementById('reader-view').classList.contains('paged-mode')) return false;
                        const pages = Array.from(document.querySelectorAll('.pdf-page[data-loaded="true"] .pdf-original-surface'));
                        return pages.length >= 2 && pages.every(el => el.getBoundingClientRect().height > 100);
                    }, { timeout: 15000 });
                    const continuous = await page.evaluate(() => {
                        const bars = document.querySelectorAll('.pdf-original-zoom-bar');
                        const bar = bars[0];
                        const footers = Array.from(document.querySelectorAll('.pdf-image-footer'));
                        const viewports = Array.from(document.querySelectorAll('.pdf-page[data-loaded="true"] .pdf-original-viewport'));
                        const surfaces = Array.from(document.querySelectorAll('.pdf-page[data-loaded="true"] .pdf-original-surface'));
                        const rects = surfaces.map(el => el.getBoundingClientRect());
                        return {
                            barCount: bars.length,
                            barVisible: !!bar && !bar.hidden && getComputedStyle(bar).display !== 'none',
                            pageBtnText: bar?.querySelector('.pdf-zoom-page')?.textContent || '',
                            allFootersHidden: footers.length > 0 && footers.every(el => getComputedStyle(el).display === 'none'),
                            noInnerVerticalScroll: viewports.every(el => el.scrollHeight <= el.clientHeight + 1),
                            stackedVertically: rects.length >= 2 && rects[1].top > rects[0].bottom,
                            widths: rects.map(r => Math.round(r.width))
                        };
                    });
                    assert.equal(continuous.barCount, 1, 'original-only must render exactly one shared zoom bar');
                    assert.equal(continuous.barVisible, true, 'The shared zoom bar must be visible in original-only');
                    assert.match(continuous.pageBtnText, /^\d+\s*\/\s*\d+$/, 'Shared zoom bar must show live page count in scroll mode');
                    assert.equal(continuous.allFootersHidden, true, 'Per-page zoom footers must stay hidden in original-only');
                    assert.equal(continuous.noInnerVerticalScroll, true, 'Pages in continuous scroll mode must have no per-page vertical scrollbar');
                    assert.equal(continuous.stackedVertically, true, 'Pages must stack continuously one below another');
                    assert.ok(Math.abs(continuous.widths[0] - continuous.widths[1]) <= 2, 'Mounted pages must share one zoom width');

                    await page.click('.pdf-original-zoom-bar [data-pdf-zoom="fit"]');
                    const fitWidths = await page.$$eval('.pdf-page[data-loaded="true"] .pdf-original-surface',
                        els => els.map(el => Math.round(el.getBoundingClientRect().width)));
                    await page.click('.pdf-original-zoom-bar [data-pdf-zoom="in"]');
                    await page.waitForFunction(prev => {
                        const els = Array.from(document.querySelectorAll('.pdf-page[data-loaded="true"] .pdf-original-surface'));
                        return els.length >= 2 && els.every((el, i) => el.getBoundingClientRect().width > (prev[i] || prev[0]) + 10);
                    }, { timeout: 10000 }, fitWidths);
                    const zoomedWidths = await page.$$eval('.pdf-page[data-loaded="true"] .pdf-original-surface',
                        els => els.map(el => Math.round(el.getBoundingClientRect().width)));
                    assert.ok(Math.abs(zoomedWidths[0] - zoomedWidths[1]) <= 2,
                        'Zooming from the single bar must resize all mounted pages together');

                    // Switching to text-right hides the shared zoom bar, restores closed Shadow DOM + aria-hidden on .pdf-source-text and exposes .pdf-page-text.
                    await setLayout('text-right');
                    await page.waitForFunction(() => {
                        const text = document.querySelector('.pdf-page-text');
                        const host = document.querySelector('.pdf-source-text');
                        const bar = document.querySelector('.pdf-original-zoom-bar');
                        return text && getComputedStyle(text).display !== 'none' &&
                            text.getAttribute('aria-hidden') === null &&
                            host && host.getAttribute('aria-hidden') === 'true' &&
                            host.getAttribute('data-tts-ignore') === 'true' &&
                            !host.querySelector('.textLayer') &&
                            document.querySelector('.pdf-original-viewport')?.textContent === '' &&
                            bar && bar.hidden === true;
                    }, { timeout: 15000 });
                } finally {
                    // Clean up the bookmark so later tests start without a leftover bookmark on book_test_typography.
                    await page.keyboard.press('b').catch(() => {});
                    const canRemove = await page.waitForFunction(() => {
                        const modal = document.getElementById('bookmark-modal');
                        return modal?.open;
                    }, { timeout: 2000 }).then(() => true).catch(() => false);
                    if (canRemove) {
                        const removeHidden = await page.$eval('#bookmark-remove', btn => btn.hidden).catch(() => true);
                        if (!removeHidden) {
                            const accept = dialog => dialog.accept().catch(() => {});
                            page.once('dialog', accept);
                            await page.click('#bookmark-remove').catch(() => {});
                            await page.waitForFunction(() => !document.getElementById('bookmark-modal').open, { timeout: 5000 }).catch(() => {});
                            page.off('dialog', accept);
                        } else {
                            await page.keyboard.press('Escape').catch(() => {});
                        }
                    }
                }
            });
        });

        await t.test('a text-less PDF gets the text of chosen pages through the queue, then reads and downloads as a text-layer PDF and EPUB', async () => {
            await page.setViewport({ width: 1400, height: 960 });
            const layoutOfDevice = async () => JSON.parse(await readReaderSettings(page)).pdfLayout;
            await patchReaderSettings(page, { pdfLayout: 'text-right' });
            await page.goto(`${base}/book/book_test_scan?page=1`, { waitUntil: 'domcontentloaded' });
            await waitForPages(page);
            // Nothing stands beside a page without text: the original opens alone and the device keeps its own layout.
            const shownLayout = () => page.$eval('#book-content', content => content.dataset.pdfLayout);
            assert.equal(await shownLayout(), 'original-only');
            assert.equal(await page.$eval('#pdf-layout', select => select.value), 'original-only');
            await openSidebar(page, 'settings');
            await page.select('#pdf-layout', 'text-left');
            await page.waitForFunction(() => document.querySelector('#pdf-page-1 .pdf-page-text')?.childElementCount > 0, { timeout: 20000 });
            assert.equal(await shownLayout(), 'text-left');
            await page.select('#pdf-layout', 'original-only');
            assert.equal(await layoutOfDevice(), 'text-right');
            try {
                await page.waitForFunction(() => document.getElementById('pdf-text-description').textContent.includes('okunabilir metin yok') &&
                    !document.getElementById('text-layer-panel').hidden, { timeout: 20000 });
                await page.waitForFunction(() => document.getElementById('pdf-text-current-status').textContent.includes('bu sayfada metin yok'));
                await page.$eval('#text-layer-panel', panel => { panel.open = true; });
                // Neither the OCR worker nor Tesseract runs in these tests: here only the home worker (VPS) can make text.
                await page.waitForFunction(() => document.querySelector('#text-layer-tier option[value="high"]').disabled ===
                    (document.getElementById('text-layer-place-label').hidden));
                if (mode === 'local') {
                    assert.equal(await page.$eval('#text-layer-submit', button => button.disabled), true);
                    assert.match(await page.$eval('#text-layer-status', status => status.textContent), /Tesseract veya OCR ortamı \(npm run ocr:setup\) kurulu değil/u);
                } else {
                    await page.select('#text-layer-tier', 'high');
                    await page.select('#text-layer-place', 'compute');
                    await page.select('#text-layer-scope', 'current');
                    await page.click('#text-layer-submit');
                    await page.waitForFunction(() => {
                        const label = document.querySelector('#text-layer-jobs li[data-status="pending"]')?.textContent;
                        return label?.includes('Sayfa 1 · En yüksek · bilgisayarım') && label.includes('bilgisayarınızdaki işçiyi bekliyor');
                    }, { timeout: 10000 });
                    // A waiting job can be canceled.
                    // The list is redrawn while the queue is followed: click the current button inside the page.
                    await page.evaluate(() => document.querySelector('#text-layer-jobs li[data-status="pending"] button').click());
                    await page.waitForFunction(() => !document.querySelector('#text-layer-jobs li') &&
                        document.getElementById('text-layer-status').textContent.includes('iptal edildi'));
                    // Queued again, the test plays the home worker: it claims the job and sends back the plan of page 1,
                    // one line of words over the drawn grey bar. The panel follows the job and offers the text-layer PDF.
                    await page.click('#text-layer-submit');
                    await page.waitForSelector('#text-layer-jobs li[data-status="pending"]');
                    const worker = { Authorization: `Bearer ${TEST_WORKER_SECRET}`, 'Content-Type': 'application/json' };
                    const lease = await (await fetch(`${base}/api/compute/text-layer/jobs`, { headers: worker })).json();
                    assert.deepEqual(lease.pages, [1]);
                    const words = ['Interprocess', 'communication', 'lecture'];
                    let x = 72;
                    const items = words.flatMap((word, k) => {
                        const start = x;
                        x += word.length * 7 + 6;
                        return [...(k ? [{ kind: 'space', text: ' ', x0: start - 6, x1: start, face: 'serif-regular', size: 18 }] : []),
                            { kind: 'text', text: word, x0: start, x1: start + word.length * 7, face: 'serif-regular', size: 18 }];
                    });
                    // Like real glyph ink, the bar (72-332 pt) lies within the words' extent.
                    x = items.at(-1).x1 = 332;
                    const plan = { pages: [{ page: 1, width: 612, height: 792, viewportTransform: [1, 0, 0, -1, 0, 792], kind: 'vector',
                        lines: [{ id: 'p1-l000', baseline: 148, bbox: { x0: 72, y0: 128, x1: x, y1: 152 }, items, text: words.join(' ') }] }] };
                    const completed = await fetch(`${base}/api/compute/text-layer/jobs/${lease.id}/complete`, { method: 'POST', headers: worker,
                        body: JSON.stringify({ leaseToken: lease.leaseToken, plan,
                            report: { pipelineVersion: lease.pipelineVersion, pageQuality: [{ page: 1, tier: 'high', words: 3, unverifiedWords: 0 }] } }) });
                    assert.equal(completed.status, 200);
                    await page.waitForFunction(() => !document.getElementById('text-layer-open').hidden &&
                        document.getElementById('text-layer-status').textContent.includes('Metin hazır'), { timeout: 15000 });
                    await page.click('#text-layer-open');
                    await page.waitForFunction(() => location.pathname.startsWith('/book/book_test_scan_text_'), { timeout: 20000 });
                    await waitForPages(page);
                    // The drawn bar under the words is their ink: the page reads them as text, not as a picture.
                    await page.waitForFunction(text => document.querySelector('#pdf-page-1 .pdf-page-text')?.textContent.includes(text),
                        { timeout: 20000 }, words.join(' '));
                    await page.waitForFunction(() => document.getElementById('pdf-text-current-status').textContent
                        .includes('Sayfa 1: metin En yüksek düzeyde üretildi; kelimeler doğrulandı.'));
                    assert.match(await page.$eval('#pdf-text-description', description => description.textContent), /1\/2 sayfanın metni üretildi/u);
                    // From now on the PDF itself opens with its text, in the device's layout, at the linked page.
                    assert.equal(await shownLayout(), 'text-right');
                    await page.goto(`${base}/book/book_test_scan?page=2`, { waitUntil: 'domcontentloaded' });
                    await page.waitForFunction(() => location.pathname.startsWith('/book/book_test_scan_text_') &&
                        document.querySelector('#pdf-page-2')?.dataset.loaded === 'true', { timeout: 20000 });
                    await waitForPages(page);
                    await openSidebar(page, 'settings');
                }
            } finally {
                await page.click('#settings-close');
            }

            // The card's Metin menu: the EPUB downloads and opens; a page without text keeps its source pixels.
            await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
            await page.waitForFunction(title => Array.from(document.querySelectorAll('.book-card')).some(card =>
                card.querySelector('.book-title')?.textContent === title && card.querySelector('.book-text-toggle')),
            { timeout: 20000 }, scannedPdfFixture.title);
            // Derived books are options on their PDF's card, never cards of their own.
            assert.equal(await page.$$eval('.book-card .book-title', titles => titles.filter(title => /\((?:EPUB|Metinli PDF)\)$/u.test(title.textContent)).length), 0);
            const choose = async label => {
                await page.evaluate(title => Array.from(document.querySelectorAll('.book-card'))
                    .find(card => card.querySelector('.book-title').textContent === title)
                    .querySelector('.book-text-toggle').click(), scannedPdfFixture.title);
                await page.waitForFunction(label => Array.from(document.querySelectorAll('.book-text-menu:not([hidden]) [role="menuitem"]'))
                    .some(item => item.textContent.trim() === label), { timeout: 10000 }, label);
                await page.evaluate(label => Array.from(document.querySelectorAll('.book-text-menu:not([hidden]) [role="menuitem"]'))
                    .find(item => item.textContent.trim() === label).click(), label);
            };
            // The file reaches the browser as a download; keep it in the page instead of on disk.
            await page.evaluate(() => {
                window.__downloads = [];
                const click = HTMLAnchorElement.prototype.click;
                HTMLAnchorElement.prototype.click = function () {
                    if (!this.download) return click.call(this);
                    const name = this.download;
                    window.__downloads.push(fetch(this.href).then(response => response.arrayBuffer()).then(buffer => ({
                        name, head: new TextDecoder().decode(new Uint8Array(buffer).slice(0, 58)) })));
                };
            });
            await choose('EPUB olarak indir');
            await page.waitForFunction(() => window.__downloads.length === 1, { timeout: 30000 });
            const [download] = await page.evaluate(() => Promise.all(window.__downloads));
            assert.equal(download.name, `${scannedPdfFixture.title}.epub`);
            assert.ok(download.head.startsWith('PK') && download.head.endsWith('mimetypeapplication/epub+zip'), 'A valid EPUB container');

            await choose('EPUB’u aç');
            await page.waitForFunction(() => location.pathname.startsWith('/book/book_test_scan_epub_'), { timeout: 30000 });
            const total = await waitForPages(page);
            assert.equal(await page.$eval('#current-book-title', title => title.textContent), `${scannedPdfFixture.title} (EPUB)`);
            if (mode === 'vps') {
                // Made from the text-layer PDF: page 1 is text, placed as its source lays it out.
                await page.waitForFunction(() => document.querySelector('#book-content .pdf-edition-page .placed-page')?.textContent
                    .includes('Interprocess communication lecture'), { timeout: 20000 });
            }
            // Page 2 has no text: the EPUB shows that source page's own pixels.
            await jumpTo(page, total);
            const pixel = await page.waitForFunction(() => {
                const image = document.querySelector('#book-content img[data-reader-asset="OEBPS/images/page-0002.jpg"]');
                // Until its bytes arrive the image shows a same-sized transparent placeholder (an SVG data URL).
                if (!image?.complete || !image.naturalWidth || image.src.startsWith('data:image/svg+xml')) return null;
                const bounds = image.getBoundingClientRect();
                if (bounds.width < 50 || bounds.bottom <= 0 || bounds.top >= innerHeight) return null;
                const canvas = document.createElement('canvas');
                canvas.width = image.naturalWidth;
                canvas.height = image.naturalHeight;
                const context = canvas.getContext('2d');
                context.drawImage(image, 0, 0);
                return Array.from(context.getImageData(Math.round(image.naturalWidth * 222 / 612),
                    Math.round(image.naturalHeight * 332 / 792), 1, 1).data);
            }, { timeout: 20000 }).then(handle => handle.jsonValue());
            assert.ok(pixel[2] > 200 && pixel[0] < 60 && pixel[1] < 60, `The blue source rectangle (${pixel})`);
        });

        await t.test('real background uploads accept a second file while reading without route or position resets', async () => {
            await page.setViewport({ width: 1400, height: 960 });
            await openPdf(page, base);
            await waitForPages(page);
            const cdp = await page.createCDPSession();
            t.after(() => cdp.detach().catch(() => {}));
            await cdp.send('Network.enable');
            await cdp.send('Network.emulateNetworkConditions', {
                offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 32768
            });
            await page.evaluate(() => {
                const observation = window.__readerUploadObservation = { failures: [], pages: new Set() };
                observation.timer = setInterval(() => {
                    const overlay = document.getElementById('loading-overlay');
                    if (getComputedStyle(overlay).display !== 'none') observation.failures.push('blocking overlay');
                    if (location.pathname !== '/book/book_test_typography') observation.failures.push('reader route reset');
                    const reader = document.getElementById('reader-view');
                    if (getComputedStyle(reader).display === 'none') observation.failures.push('reader hidden');
                    observation.pages.add(new URLSearchParams(location.search).get('page'));
                }, 25);
            });
            try {
                await page.hover('#reader-nav-hit-area');
                await page.waitForFunction(() => getComputedStyle(document.getElementById('reader-nav')).visibility === 'visible');
                const [firstChooser] = await Promise.all([page.waitForFileChooser(), page.click('#reader-upload-btn')]);
                await firstChooser.accept([uploadFixtures[0].file]);
                await page.waitForFunction(title => Array.from(document.querySelectorAll('.reader-upload-item'))
                    .some(item => item.dataset.status === 'running' && item.dataset.stage === 'sending' &&
                        item.title.includes(title) && Number(item.dataset.percent) > 0 && Number(item.dataset.percent) < 95),
                { timeout: 30000 }, uploadFixtures[0].title);
                await page.hover('#reader-nav-hit-area');
                await page.waitForFunction(() => getComputedStyle(document.getElementById('reader-nav')).visibility === 'visible');
                const [secondChooser] = await Promise.all([page.waitForFileChooser(), page.click('#reader-upload-btn')]);
                await secondChooser.accept([uploadFixtures[1].file]);
                await page.waitForFunction(title => Array.from(document.querySelectorAll('.reader-upload-item'))
                    .some(item => item.dataset.status === 'queued' && item.title.includes(title)),
                { timeout: 10000 }, path.basename(uploadFixtures[1].file));
                const tooltip = await page.$$eval('.reader-upload-badge', badges => badges.map(badge => badge.title));
                assert.ok(tooltip.some(title => title.includes(uploadFixtures[0].title)),
                    'The circular progress tooltip must name the actual metadata title, not a generic upload');
                await jumpTo(page, 3);
                await page.waitForFunction(() => document.querySelector('.pdf-page-text')?.textContent.includes('page 3.'));
                await openSidebar(page, 'settings');
                await page.$eval('#font-size-slider', element => {
                    element.value = '28'; element.dispatchEvent(new Event('input', { bubbles: true }));
                });
                await page.click('#settings-close');
                await page.waitForFunction(() => {
                    const span = Array.from(document.querySelectorAll('.pdf-text-block span'))
                        .find(element => element.textContent.includes('Native typography document'));
                    return span && getComputedStyle(span).fontSize === '28px';
                }, { timeout: 10000 });
                assert.equal(Number(new URL(page.url()).searchParams.get('page')), 3);
                await cdp.send('Network.emulateNetworkConditions', {
                    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1
                });
                const books = await waitForLibrary(page, base, books => uploadFixtures.every(fixture =>
                    books.some(book => book.title === fixture.title)));
                for (const fixture of uploadFixtures) {
                    const matches = books.filter(book => book.title === fixture.title);
                    assert.equal(matches.length, 1, 'An upload must commit exactly one real library entry');
                    const response = await fetch(matches[0].bookUrl.startsWith('http')
                        ? matches[0].bookUrl : base + matches[0].bookUrl);
                    assert.equal(response.status, 200);
                    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fixture.bytes,
                        'The persisted book must contain the original transferred bytes');
                }
                await page.waitForFunction(() => !document.querySelector('.reader-upload-item[data-status="running"], .reader-upload-item[data-status="queued"]'),
                    { timeout: 10000 });
                const observed = await page.evaluate(() => {
                    const state = window.__readerUploadObservation;
                    clearInterval(state.timer);
                    return { failures: state.failures, pages: Array.from(state.pages) };
                });
                assert.deepEqual(observed.failures, []);
                assert.ok(observed.pages.includes('2') && observed.pages.includes('3'));
                assert.ok(observed.pages.every(number => number === '2' || number === '3'),
                    'Background completion must not reset the logical reading position');
                assert.equal(Number(new URL(page.url()).searchParams.get('page')), 3);
                await page.hover('#reader-nav-hit-area');
                await page.waitForFunction(() => getComputedStyle(document.getElementById('reader-nav')).visibility === 'visible');
                await page.click('#back-to-library');
                await page.reload({ waitUntil: 'domcontentloaded' });
                await page.waitForFunction(titles => titles.every(title => Array.from(document.querySelectorAll('.book-title'))
                    .some(element => element.textContent === title)), { timeout: 30000 }, uploadFixtures.map(fixture => fixture.title));
            } finally {
                await page.evaluate(() => clearInterval(window.__readerUploadObservation?.timer)).catch(() => {});
                await cdp.send('Network.emulateNetworkConditions', {
                    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1
                });
            }
        });

        await t.test('a book’s “…” editor renames it, sets its cover from an image and removes the cover', async () => {
            await page.setViewport({ width: 1400, height: 960 });
            const coverFile = path.join(fixtureDirectory, 'cover.png');
            const canvas = createCanvas(120, 180);
            const context = canvas.getContext('2d');
            context.fillStyle = 'rgb(200, 30, 30)';
            context.fillRect(0, 0, 120, 180);
            await fs.writeFile(coverFile, canvas.toBuffer('image/png'));
            await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
            const openEditor = async title => {
                const card = (await page.waitForFunction(title => Array.from(document.querySelectorAll('.book-card'))
                    .find(card => card.querySelector('.book-title')?.textContent === title), { timeout: 30000 }, title)).asElement();
                await card.hover();
                await (await card.$('.edit-book-icon')).click();
                await page.waitForSelector('#book-edit-modal[open]');
            };
            await openEditor(uploadFixtures[1].title);
            assert.equal(await page.$eval('#book-edit-name', input => input.value), uploadFixtures[1].title);
            await page.$eval('#book-edit-name', input => { input.value = ''; });
            await page.type('#book-edit-name', 'Renamed background journey');
            const [chooser] = await Promise.all([page.waitForFileChooser(), page.click('label.book-edit-secondary')]);
            await chooser.accept([coverFile]);
            await page.waitForFunction(() => !document.getElementById('book-edit-cover').hidden);
            await page.click('#book-edit-form [type="submit"]');
            let books = await waitForLibrary(page, base, books => books.some(book => book.title === 'Renamed background journey' && book.coverUrl));
            assert.ok(!books.some(book => book.title === uploadFixtures[1].title), 'The book is renamed, not copied');
            // The card shows the new name and the new cover, drawn from the image the reader picked.
            await page.waitForFunction(() => {
                const card = Array.from(document.querySelectorAll('.book-card')).find(card => card.querySelector('.book-title')?.textContent === 'Renamed background journey');
                const cover = card?.querySelector('img.book-cover');
                return cover?.complete && cover.naturalWidth > 0;
            }, { timeout: 30000 });
            const red = await page.evaluate(() => {
                const card = Array.from(document.querySelectorAll('.book-card')).find(card => card.querySelector('.book-title')?.textContent === 'Renamed background journey');
                const cover = card.querySelector('img.book-cover');
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 1;
                canvas.getContext('2d').drawImage(cover, cover.naturalWidth / 2, cover.naturalHeight / 2, 1, 1, 0, 0, 1, 1);
                return Array.from(canvas.getContext('2d').getImageData(0, 0, 1, 1).data);
            });
            assert.ok(red[0] > 150 && red[1] < 80 && red[2] < 80, 'The cover is the picked image: ' + red);
            await openEditor('Renamed background journey');
            await page.click('#book-edit-cover-remove');
            assert.equal(await page.$eval('#book-edit-cover', image => image.hidden), true);
            await page.click('#book-edit-form [type="submit"]');
            books = await waitForLibrary(page, base, books => books.some(book => book.title === 'Renamed background journey' && !book.coverUrl));
            assert.equal(books.find(book => book.title === 'Renamed background journey').coverStoragePath, undefined);
        });

        await t.test('each browser keeps its reader settings in cookies; a phone starts at phone sizes', async () => {
            const contexts = [];
            try {
                await page.goto(base, { waitUntil: 'domcontentloaded' });
                await page.waitForFunction(() => document.getElementById('device-settings-status').textContent.includes('çerezlerinde'),
                    { timeout: 15000 });
                const phone = await openDevice(contexts, base, PHONE);
                await phone.goto(`${base}/book/book_test_epub`, { waitUntil: 'domcontentloaded' });
                await waitForPages(phone);
                const fontSize = device => device.$eval('#book-content', element => getComputedStyle(element).fontSize);
                assert.equal(await fontSize(phone), '17px', 'A phone starts at phone sizes, not the desktop’s');
                assert.equal(await phone.$eval('#device-settings-label', label => label.textContent), 'Telefon · Chrome · Android');
                await openSidebar(phone, 'settings');
                await phone.$eval('#font-size-slider', element => {
                    element.value = '19'; element.dispatchEvent(new Event('input', { bubbles: true }));
                });
                await phone.$eval('#text-color-picker', element => {
                    element.value = '#abcdef'; element.dispatchEvent(new Event('input', { bubbles: true }));
                });
                const acceptDialog = d => { void d.accept().catch(() => {}); };
                phone.on('dialog', acceptDialog);
                try {
                    await phone.click('#save-default-settings-btn');
                    await phone.waitForFunction(() => document.cookie.includes('reader_defaults='), { timeout: 5000 });
                } finally {
                    phone.off('dialog', acceptDialog);
                }
                await phone.click('#settings-close');

                // Preferences are persisted in this browser's cookies (reader_settings & reader_defaults) and survive reload.
                const cookieSettings = JSON.parse(await readReaderSettings(phone));
                assert.equal(cookieSettings.fontSize, '19');
                assert.equal(cookieSettings.textColor, '#abcdef');
                await phone.reload({ waitUntil: 'domcontentloaded' });
                await waitForPages(phone);
                assert.equal(await fontSize(phone), '19px');

                // Another fresh phone browser has its own cookie jar and starts at default phone sizes (no server sync).
                const secondPhone = await openDevice(contexts, base, PHONE);
                await secondPhone.goto(`${base}/book/book_test_epub`, { waitUntil: 'domcontentloaded' });
                await waitForPages(secondPhone);
                assert.equal(await fontSize(secondPhone), '17px');
                assert.equal((await fetch(base + '/api/account/settings')).status, 404);
            } finally {
                for (const context of contexts) await context.close();
            }
        });

        await t.test('a bookmark placed on one device opens at that sentence on another; a device left behind cannot move it back', async () => {
            const contexts = [];
            const sentence = 'The quiet traveller reads the river, remembers the turning road, and carries a lantern through the evening.';
            const bookmarkShown = device => device.waitForFunction(text => {
                const range = Array.from(CSS.highlights.get('reader-bookmark') || [])[0];
                const rect = range?.toString() === text ? range.getClientRects()[0] : null;
                return !!rect && rect.top >= 0 && rect.bottom <= innerHeight;
            }, { timeout: 20000 }, sentence);
            try {
                const phone = await openDevice(contexts, base, PHONE);
                await phone.goto(`${base}/book/book_test_epub`, { waitUntil: 'domcontentloaded' });
                await waitForPages(phone);
                await openSidebar(phone, 'toc');
                await phone.click('#toc-list li:nth-child(2) > a');
                await phone.waitForSelector('#Later-12');
                await phone.waitForFunction(() => getComputedStyle(document.getElementById('toc-sidebar')).visibility === 'hidden');
                await phone.$eval('#Later-12', paragraph => paragraph.scrollIntoView({ block: 'center' }));
                await delay(600);
                // B opens the bookmark dialog; the next tap chooses the sentence.
                await phone.keyboard.press('b');
                await phone.waitForFunction(() => document.getElementById('bookmark-modal').open);
                await phone.click('#bookmark-place');
                await phone.waitForFunction(() => !document.getElementById('bookmark-picker').hidden);
                const target = await phone.$eval('#Later-12', paragraph => {
                    const node = paragraph.firstChild;
                    const range = document.createRange();
                    range.setStart(node, node.textContent.indexOf('traveller'));
                    range.setEnd(node, node.textContent.indexOf('traveller') + 9);
                    const rect = range.getBoundingClientRect();
                    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                });
                await phone.mouse.click(target.x, target.y);
                await bookmarkShown(phone);
                const bookmarked = await eventually(async () => {
                    const book = await storedBook(base, 'book_test_epub');
                    return book.bookmark?.excerpt.startsWith('The quiet traveller') && book;
                }, 'The bookmark must reach the account');
                assert.equal(bookmarked.bookmark.chapterIndex, 1);
                assert.equal(bookmarked.readerPosition.anchor.char, bookmarked.bookmark.anchor.char,
                    'The account’s reading position is exactly the bookmarked sentence');

                // Another device opens the book at that very sentence.
                const tablet = await openDevice(contexts, base, TABLET);
                await tablet.goto(`${base}/book/book_test_epub`, { waitUntil: 'domcontentloaded' });
                await waitForPages(tablet);
                await bookmarkShown(tablet);
                assert.ok(await tablet.evaluate(text => {
                    const rect = Array.from(CSS.highlights.get('reader-bookmark'))[0].getClientRects()[0];
                    return rect.top <= 200;
                }, sentence), 'The bookmarked sentence starts the reading area');
                // The tablet then jumps to the end of the book: a newer position.
                const total = await tablet.$eval('#page-jump-input', input => Number(input.max));
                await tablet.keyboard.press('g');
                await tablet.waitForFunction(() => document.getElementById('page-jump-modal').open);
                await tablet.waitForFunction(() => !document.querySelector('#page-jump-modal .modal-card')
                    .getAnimations().some(animation => animation.playState === 'running'));
                await tablet.$eval('#page-jump-input', (input, value) => { input.value = String(value); }, total);
                await tablet.click('#page-jump-submit');
                const advanced = await eventually(async () => {
                    const book = await storedBook(base, 'book_test_epub');
                    return book.positionRevision > bookmarked.positionRevision && book.readerPosition.locator.char > 5000 && book;
                }, 'The tablet’s explicit jump must be saved');

                // The phone still shows the bookmark and has not seen that: reading back there
                // must not overwrite the newer position; the phone offers to follow it.
                await phone.evaluate(() => window.scrollBy(0, -600));
                await phone.waitForFunction(() => !document.getElementById('reader-sync-toast').hidden &&
                    document.querySelector('.reader-sync-text').textContent.includes('daha ileri bir konum'), { timeout: 20000 });
                const kept = await storedBook(base, 'book_test_epub');
                assert.equal(kept.positionRevision, advanced.positionRevision);
                assert.deepEqual(kept.readerPosition.locator, advanced.readerPosition.locator);
                await phone.click('.reader-sync-actions button');
                await phone.waitForFunction(() => document.getElementById('reader-sync-toast').hidden);
                await eventually(() => phone.evaluate(firstShownPassage, 'Later').then(index => index >= 40),
                    'Following the newer position shows the end of the book');

                // The phone goes back to its bookmark; the tablet follows when it is looked at again.
                await phone.keyboard.press('b');
                await phone.waitForFunction(() => document.getElementById('bookmark-modal').open && !document.getElementById('bookmark-current').hidden);
                assert.match(await phone.$eval('#bookmark-excerpt', quote => quote.textContent), /^“The quiet traveller/);
                await phone.click('#bookmark-go');
                await bookmarkShown(phone);
                await eventually(async () => (await storedBook(base, 'book_test_epub')).positionRevision > advanced.positionRevision,
                    'Going to the bookmark is an explicit move that is saved');
                await tablet.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
                await bookmarkShown(tablet);
                await tablet.waitForFunction(() => !document.getElementById('reader-sync-toast').hidden &&
                    Array.from(document.querySelectorAll('.reader-sync-actions button')).some(button => button.textContent === 'Geri al'));
            } finally {
                for (const context of contexts) await context.close();
            }
        });

        // The isolated VPS runs without AI, so it has no wiki to open.
        if (mode === 'local') await t.test('the library map is drawn as soon as it opens, before anything on it is pressed', async () => {
            const map = await context.newPage();
            try {
                const note = (title, page) => ({ title, text: title, quote: title, source: 'P' + page });
                const documents = ['One', 'Two'].map((title, i) => ({
                    id: 'book_map_' + i, title, pdf: true, kind: 'nonfiction', processed: 9, total: 9, links: [],
                    notes: [note('Shared idea', 1), note(title + ' alone', 2)]
                }));
                const graph = {
                    created: 1, documents, groups: [{ title: 'Course', books: [0, 1] }], themes: [], series: [],
                    links: [{ from: { book: 0, note: 0 }, to: { book: 1, note: 0 }, relation: 'extends', reason: 'Goes on' }]
                };
                await map.setRequestInterception(true);
                map.on('request', request => (/\/api\/ai\/library\/status$/.test(new URL(request.url()).pathname)
                    ? request.respond({ contentType: 'application/json', body: JSON.stringify({ graph, state: { status: 'ready', targets: [], progress: { completed: 2 } } }) })
                    : request.continue()));
                await map.setViewport({ width: 1400, height: 960 });
                await map.goto(`${base}/wiki?library`, { waitUntil: 'domcontentloaded' });
                await map.waitForFunction(() => !document.getElementById('wiki-map').hidden
                    && document.getElementById('wiki-tally').textContent.trim(), { timeout: 15000 });
            } finally {
                await map.close();
            }
        });

    });
}
