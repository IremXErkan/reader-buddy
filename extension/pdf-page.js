// A PDF shows in the browser's own viewer, which no extension reaches: the page's document holds only the viewer's
// frame, so there is nothing to read. Reading a PDF draws it again in the page as it stands (PDF.js, copied into core/
// by build.mjs, as Firefox draws one), each page under its own text layer: the words read are the page's own,
// marked where they are drawn. Each layout block of the reader's native extraction (pdf-layout-core.mjs: a
// paragraph, a heading, a bullet) is read as one block. The file is fetched again from the page, with the site's
// sign-in.
const core = path => new URL(`./core/${path}`, import.meta.url).href;

const STYLE = `
html, body { margin: 0; background: #525659; }
.reader-pdf-text { display: flex; flex-direction: column; align-items: safe center; gap: 8px; padding: 56px 0 96px; }
.reader-pdf-page { position: relative; flex: none; background: #fff; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4); }
.reader-pdf-page canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
/* A block read: its words stay transparent over their drawing; the box around it takes this color. */
.reader-pdf-block { color: #FF5722; }
.textLayer span::highlight(reader-tts-word) { background-color: rgba(255, 152, 0, 0.35); text-decoration: none; }
/* The viewer's bar: the page shown, zoom, download, and the browser's own viewer (drawing, rotating, printing). */
.reader-pdf-bar { position: fixed; top: 0; left: 0; right: 0; z-index: 2; display: flex; align-items: center; justify-content: center;
    gap: 6px; height: 48px; padding: 0 12px; background: #323639; color: #f1f1f1; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
    font: 13px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color-scheme: dark; }
.reader-pdf-bar .title { position: absolute; left: 16px; max-width: 28vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reader-pdf-bar .right { position: absolute; right: 12px; display: flex; gap: 6px; }
.reader-pdf-bar button, .reader-pdf-bar a { display: grid; place-items: center; min-width: 32px; height: 32px; padding: 0 8px;
    border: 0; border-radius: 16px; background: transparent; color: inherit; font: inherit; text-decoration: none; cursor: pointer; }
.reader-pdf-bar button:hover, .reader-pdf-bar a:hover { background: rgba(255, 255, 255, 0.12); }
.reader-pdf-bar .zoom { min-width: 48px; text-align: center; }
.reader-pdf-bar :focus-visible { outline: 2px solid #FF9800; outline-offset: 1px; }
`;
const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

/** Draws a PDF page's PDF in place of the browser's viewer and returns the element holding its pages; null on any
 * other page, which is left as it is. */
export async function showPdf(document) {
    if (document.contentType !== 'application/pdf') return null;
    const shown = document.querySelector('.reader-pdf-text');
    if (shown) return shown;
    const [pdfjs, { nativeBlocks, readerStructure, inReadingOrder }, { nativeTextContent }, { styleText, groupSourceBlocks }] = await Promise.all([
        import(core('libs/pdf.mjs')), import(core('pdf-layout-core.mjs')), import(core('pdf-fonts.mjs')),
        import(core('pdf-source-selection.mjs'))]);
    pdfjs.GlobalWorkerOptions.workerSrc = core('libs/pdf.worker.mjs');
    const pdf = await pdfjs.getDocument({
        data: await pdfBytes(document.location.href), cMapUrl: core('libs/cmaps/'), cMapPacked: true,
        standardFontDataUrl: core('libs/standard_fonts/'), wasmUrl: core('libs/wasm/')
    }).promise;
    const info = (await pdf.getMetadata().catch(() => null))?.info || {};

    // The viewer is drawn over the whole document, outside its DOM: only a new document takes its place. (This
    // drops the page's event listeners: the player is made after it, content.js.)
    document.open();
    document.write('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body></body></html>');
    document.close();
    document.title = info.Title || decodeURIComponent(document.location.pathname.split('/').pop());
    const style = document.createElement('style');
    style.textContent = styleText + STYLE;
    document.head.append(style);
    const bar = document.createElement('div');
    bar.className = 'reader-pdf-bar';
    bar.dataset.readerUi = '';
    bar.innerHTML = `<span class="title"></span><span class="page"></span>
<button type="button" class="out" title="Uzaklaştır" aria-label="Uzaklaştır">−</button><span class="zoom"></span>
<button type="button" class="in" title="Yakınlaştır" aria-label="Yakınlaştır">+</button>
<button type="button" class="fit" title="Sayfa genişliğine sığdır">Sığdır</button>
<span class="right"><a class="save" title="İndir" download>İndir</a>
<button type="button" class="native" title="Chrome'un PDF görüntüleyicisine dön (çizim, döndürme, yazdırma)">Chrome görüntüleyicisi</button></span>`;
    const [title, pageLabel, zoomOut, zoomLabel, zoomIn, fitButton, save, native] =
        ['.title', '.page', '.out', '.zoom', '.in', '.fit', '.save', '.native'].map(selector => bar.querySelector(selector));
    title.textContent = document.title;
    save.href = document.location.href;
    // The browser's viewer comes back with the page (reading stops with it).
    native.addEventListener('click', () => document.location.reload());
    const text = document.createElement('main');
    text.className = 'reader-pdf-text';
    text.lang = info.Language || '';
    document.body.append(bar, text);

    // Pages are drawn near the screen and let go far from it; their text is all there from the start.
    const pages = [];
    const draw = page => {
        page.task?.cancel();
        const ratio = devicePixelRatio || 1;
        page.canvas.width = Math.round(page.viewport.width * ratio);
        page.canvas.height = Math.round(page.viewport.height * ratio);
        page.task = page.source.render({ canvas: page.canvas, viewport: page.viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
        page.task.promise.catch(() => {});
    };
    const observer = new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
            const page = pages.find(candidate => candidate.element === target);
            if (isIntersecting && !page.task) draw(page);
            else if (!isIntersecting && page.task) {
                page.task.cancel();
                page.task = null;
                page.canvas.width = page.canvas.height = 0;
            }
        }
    }, { rootMargin: '150% 0px' });

    // The page's size at a zoom; `fit`: the window's width (as the browser's viewer opens a PDF), at most 150 %.
    const fitZoom = () => Math.min(1.5, (document.documentElement.clientWidth - 32) / pages[0].unit.width);
    let zoom = 0;
    function place(page) {
        page.viewport = page.source.getViewport({ scale: zoom });
        page.element.style.width = `${page.viewport.width}px`;
        page.element.style.height = `${page.viewport.height}px`;
        page.layer.style.setProperty('--total-scale-factor', zoom);
    }
    // A new zoom keeps the place read at the same height of the screen.
    function setZoom(next) {
        next = Math.min(5, Math.max(0.25, next));
        if (next === zoom) return;
        const top = 52;   // under the bar
        const anchor = pages.find(page => page.element.getBoundingClientRect().bottom > top) || pages[0];
        const rect = anchor.element.getBoundingClientRect();
        const within = (top - rect.top) / rect.height;
        zoom = next;
        for (const page of pages) {
            place(page);
            page.textLayer.update({ viewport: page.viewport });
            if (page.task) draw(page);
        }
        const after = anchor.element.getBoundingClientRect();
        scrollBy({ top: after.top + within * after.height - top, behavior: 'instant' });
        zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
        dispatchEvent(new Event('resize'));   // the box around the block read follows (player.js)
    }
    zoomIn.addEventListener('click', () => setZoom(ZOOMS.find(step => step > zoom + 0.001) ?? 5));
    zoomOut.addEventListener('click', () => setZoom(ZOOMS.findLast(step => step < zoom - 0.001) ?? 0.25));
    fitButton.addEventListener('click', () => setZoom(fitZoom()));
    // Ctrl+wheel and Ctrl +/− zoom the PDF, as in the browser's viewer, not the page.
    addEventListener('wheel', event => {
        if (!event.ctrlKey) return;
        event.preventDefault();
        setZoom(zoom * (event.deltaY < 0 ? 1.1 : 1 / 1.1));
    }, { passive: false });
    addEventListener('keydown', event => {
        if (!(event.ctrlKey || event.metaKey)) return;
        if (event.key === '+' || event.key === '=') zoomIn.click();
        else if (event.key === '-') zoomOut.click();
        else if (event.key === '0') fitButton.click();
        else return;
        event.preventDefault();
    });
    const showPage = () => {
        const shown = pages.findIndex(page => page.element.getBoundingClientRect().bottom > innerHeight / 3);
        pageLabel.textContent = `${(shown < 0 ? pages.length : shown + 1)} / ${pdf.numPages}`;
    };
    addEventListener('scroll', showPage, { passive: true });

    for (let number = 1; number <= pdf.numPages; number++) {
        const source = await pdf.getPage(number);
        const page = { source, unit: source.getViewport({ scale: 1 }), task: null };
        pages.push(page);
        if (number === 1) {
            zoom = fitZoom();
            zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
        }
        page.element = document.createElement('section');
        page.element.className = 'reader-pdf-page';
        page.canvas = document.createElement('canvas');
        page.layer = document.createElement('div');
        page.layer.className = 'textLayer';
        page.layer.style.setProperty('--scale-round-x', '1px');
        page.layer.style.setProperty('--scale-round-y', '1px');
        place(page);
        page.element.append(page.canvas, page.layer);
        text.append(page.element);
        page.textLayer = new pdfjs.TextLayer({ textContentSource: await source.getTextContent(), container: page.layer, viewport: page.viewport });
        await page.textLayer.render();
        // A reader text-layer PDF reads in its own (layout model's) order, not the order its text was drawn.
        const content = inReadingOrder(await nativeTextContent(source), await readerStructure(source, pdf));
        groupSourceBlocks(page.layer, page.textLayer.textDivs, nativeBlocks(content, page.viewport), page.element.getBoundingClientRect());
        observer.observe(page.element);
    }
    showPage();
    return text;
}

// The PDF's bytes: fetched from the page (with the site's sign-in); a file on the computer, which a page may not
// read, from the extension's own page (speech.js), when the extension may read files ("Allow access to file URLs").
async function pdfBytes(url) {
    if (!url.startsWith('file:')) {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`PDF alınamadı: ${response.status}`);
        return response.arrayBuffer();
    }
    await chrome.runtime.sendMessage({ op: 'ensure-speech' });
    const answer = await chrome.runtime.sendMessage({ op: 'read-file', url });
    if (!answer?.data) throw new Error(answer?.error || 'PDF dosyası okunamadı.');
    const text = atob(answer.data);
    const bytes = new Uint8Array(text.length);
    for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
    return bytes;
}
