// Browser layout measurements used by the reader, Wiki and chat.
import { t } from '../frontend/src/i18n/index.js';
import { RESOURCE_BASE, buildBookSection, sanitizeBookDocument } from './book-resources.js';
import { bookTextNodes, viewportColumn } from './reader-link-history.js';

export function createFontMetricIdentity(bookContent) {
    const cache = new Map();
    const context = document.createElement('canvas').getContext('2d');
    return {
        read() {
            const style = getComputedStyle(bookContent);
            const font = [
                style.fontFamily, style.fontSize, style.fontWeight, style.fontStyle,
                style.fontStretch, style.fontVariationSettings, style.fontFeatureSettings, style.letterSpacing
            ].join('|');
            if (!cache.has(font)) {
                const widths = ['normal 400', 'normal 700', 'italic 400'].map(face => {
                    context.font = face + ' ' + style.fontSize + ' ' + style.fontFamily;
                    return Math.round(context.measureText('MmWwiIlıİşğ Çöü 0123456789').width * 1000) / 1000;
                });
                cache.set(font, [font, ...widths]);
            }
            return cache.get(font);
        },
        clear() { cache.clear(); }
    };
}

export function computeLayoutKey(settings, bookResources, fontMetrics) {
    const source = bookResources?.sourceVersion;
    // 9: EPUB chapters are read as XHTML (parseBookHtml): page plans measured from the HTML parse are stale.
    return JSON.stringify([
        9, innerWidth, innerHeight, devicePixelRatio,
        settings.fontSize, settings.fontFamily, settings.lineHeight, settings.maxWidth,
        settings.sidePadding, settings.paragraphSpacing,
        ...(source === undefined ? [] : [source]), fontMetrics.read(), navigator.userAgent
    ]);
}

function waitImageLoaded(image) {
    return image.complete ? Promise.resolve() : new Promise(resolve => {
        image.addEventListener('load', resolve, { once: true });
        image.addEventListener('error', resolve, { once: true });
    });
}

export async function settleSectionContent(article, epubPagination, layoutKey) {
    const images = Array.from(article.querySelectorAll('img'), image => {
        image.loading = 'eager';
        return waitImageLoaded(image);
    });
    for (const image of article.querySelectorAll('svg image')) {
        const probe = new Image();
        probe.src = image.getAttribute('href') || image.getAttribute('xlink:href');
        images.push(waitImageLoaded(probe));
    }
    await Promise.all(images);
    // Request fonts used by this chapter before waiting for their metrics.
    article.getBoundingClientRect();
    // PDF pages have fixed boundaries. An unrelated web font (including a toolbar icon) must not keep
    // navigation and Play waiting for the entire document's font set.
    if (!article.matches('.pdf-page, .pdf-content')) await article.ownerDocument.fonts.ready;
    epubPagination.fit(article, layoutKey);
    return article.scrollWidth;
}

export async function loadEpubSpineFromResources(fetchText) {
    const parser = new DOMParser();
    const container = parser.parseFromString(await fetchText(RESOURCE_BASE + 'META-INF/container.xml'), 'application/xml');
    const root = container.querySelector('rootfile')?.getAttribute('full-path');
    if (!root) throw new Error(t('bookErrors.noPackage'));
    const opfUrl = new URL(root.split('/').map(encodeURIComponent).join('/'), RESOURCE_BASE).href;
    const opf = parser.parseFromString(await fetchText(opfUrl), 'application/xml');
    const manifest = new Map(Array.from(opf.querySelectorAll('manifest > item'),
        item => [item.getAttribute('id'), item.getAttribute('href')]));
    const packageLayout = opf.querySelector('metadata > meta[property="rendition:layout"]:not([refines])')?.textContent.trim() || 'reflowable';
    const progression = opf.querySelector('spine')?.getAttribute('page-progression-direction') || 'default';
    const spine = Array.from(opf.querySelectorAll('spine > itemref'), item => {
        const href = manifest.get(item.getAttribute('idref'));
        if (!href) throw new Error(t('bookErrors.noChapterEntry'));
        const url = new URL(href, opfUrl).href;
        const path = url.slice(RESOURCE_BASE.length).split('#')[0];
        const properties = (item.getAttribute('properties') || '').split(/\s+/);
        const layout = properties.includes('rendition:layout-pre-paginated') ? 'pre-paginated'
            : properties.includes('rendition:layout-reflowable') ? 'reflowable' : packageLayout;
        return { url, id: 'chapter-' + decodeURIComponent(path), layout, progression, pageCount: 0, startPage: 0 };
    });
    if (!spine.length) throw new Error(t('bookErrors.noChapters'));
    return spine;
}

export async function makeStandaloneHtmlSection(htmlSource, targetDocument) {
    const parsed = await sanitizeBookDocument(htmlSource);
    return buildBookSection(targetDocument, parsed.body, { index: 0 });
}

// A single text node can cross a column or the bottom of the screen. Split only
// those ranges. For a scrolling chat passage, limit the text to the visible area.
export function pageTexts(section, viewport, first, last) {
    const pages = new Map();
    const range = section.ownerDocument.createRange();
    const pageOf = viewport ? rect => first + viewportColumn(rect, viewport)
        : rect => rect.bottom <= 0 ? first - 1 : rect.top >= innerHeight ? first + 1 : first;
    function append(node, from, to) {
        range.setStart(node, from);
        range.setEnd(node, to);
        const rects = range.getClientRects();
        if (!rects.length) return;
        const page = pageOf(rects[0]), endPage = pageOf(rects[rects.length - 1]);
        if (page > last || endPage < first) return;
        if (to - from > 1 && page !== endPage) {
            const mid = Math.floor((from + to) / 2);
            append(node, from, mid);
            append(node, mid, to);
        } else {
            const prefix = pages.get(page) || '';
            pages.set(page, prefix + (from === 0 && prefix ? ' ' : '') + node.data.slice(from, to));
        }
    }
    for (const node of bookTextNodes(section)) {
        if (node.length && !node.parentElement.closest('nav, [role="doc-toc"], [hidden]')) append(node, 0, node.length);
    }
    return pages;
}

export async function measureOffscreenPages({
    bookContent, length, loadSection, isMissingChapter, epubPagination, layoutKey, onChapterMeasured, onPages, signal
}) {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position:fixed;left:-100000px;top:0;border:0;pointer-events:none;visibility:hidden;';
    frame.style.width = innerWidth + 'px';
    frame.style.height = innerHeight + 'px';
    const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
    frame.srcdoc = '<!doctype html><html lang="tr"><head></head><body><div id="reader-view" class="paged-mode"><main id="reader-container"><div id="book-viewport"><article id="book-content" lang="tr"></article></div></main></div></body></html>';
    document.body.appendChild(frame);
    signal.addEventListener('abort', () => frame.remove(), { once: true });
    try {
        await loaded;
        signal.throwIfAborted();
        const doc = frame.contentDocument;
        doc.documentElement.style.cssText = document.documentElement.style.cssText;
        const stylesLoaded = [];
        document.querySelectorAll('head link[rel="stylesheet"]').forEach(link => {
            const copy = doc.createElement('link');
            copy.rel = 'stylesheet';
            copy.href = link.href;
            stylesLoaded.push(new Promise(resolve => { copy.onload = copy.onerror = resolve; }));
            doc.head.appendChild(copy);
        });
        await Promise.all(stylesLoaded);
        signal.throwIfAborted();
        const article = doc.getElementById('book-content');
        const viewport = doc.getElementById('book-viewport');
        for (const name of ['data-font', 'data-line-height', 'data-theme-override']) {
            article.setAttribute(name, bookContent.getAttribute(name));
        }
        const counts = [];
        let nextStartPage = 1;
        for (let index = 0; index < length; index++) {
            signal.throwIfAborted();
            let section;
            try {
                section = await loadSection(index, doc, signal);
            } catch (error) {
                if (!isMissingChapter(index, error)) throw error;
                // Missing archive content is not a page. Keep the spine position
                // for TOC/restoration and disclose that the book is incomplete.
                counts.push(0);
                continue;
            }
            signal.throwIfAborted();
            section.dataset.readerStartPage = String(nextStartPage);
            article.replaceChildren(section);
            viewport.scrollLeft = 0;
            await settleSectionContent(article, epubPagination, layoutKey);
            signal.throwIfAborted();
            const pageCount = Math.max(1, Math.round(viewport.scrollWidth / viewport.clientWidth));
            counts.push(pageCount);
            if (onPages?.(section, viewport, nextStartPage, pageCount) === false) break;
            nextStartPage += pageCount;
            article.replaceChildren();
            onChapterMeasured?.(index, length);
            // Let navigation and painting run between chapters.
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        return counts;
    } finally {
        frame.remove();
    }
}
