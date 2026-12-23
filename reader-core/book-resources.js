import { live, t } from '../frontend/src/i18n/index.js';
import { paginationCss } from './epub-pagination.js';

export const RESOURCE_BASE = 'https://epub.local/';
const XLINK = 'http://www.w3.org/1999/xlink';
const UNSAFE_BOOK_ELEMENTS = 'script,iframe,object,embed,base,link,form,style,audio,video,source,foreignObject,animate,set';

export function bookErrorMessage(error) {
    return error?.message || String(error);
}

function pathOf(url) {
    const resolved = new URL(url, RESOURCE_BASE);
    if (resolved.origin !== new URL(RESOURCE_BASE).origin) return null;
    return decodeURIComponent(resolved.pathname.slice(1));
}

function placeholder({ width = 800, height = 1200 } = {}) {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"></svg>`);
}

const absoluteFontSizes = {
    'xx-small': 0.5625, 'x-small': 0.625, small: 0.8125, medium: 1,
    large: 1.125, 'x-large': 1.5, 'xx-large': 2, 'xxx-large': 3
};

function normalizeFontSize(value) {
    const keyword = value.trim().toLowerCase();
    if (Object.hasOwn(absoluteFontSizes, keyword)) {
        return `calc(var(--font-size) * ${absoluteFontSizes[keyword]})`;
    }
    return value.replace(/([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(px|pt|rem)(?![\w-])/gi, (match, amount, unit) => {
        const scale = unit.toLowerCase() === 'pt' ? 1 / 12 : unit.toLowerCase() === 'rem' ? 1 : 1 / 16;
        const ratio = Number(amount) * scale;
        return Number.isFinite(ratio) ? `calc(var(--font-size) * ${Number(ratio.toFixed(6))})` : match;
    });
}

export function normalizeInlineStyle(style) {
    const size = style.getPropertyValue('font-size');
    if (size) style.setProperty('font-size', normalizeFontSize(size), style.getPropertyPriority('font-size'));
    if (style.getPropertyValue('text-align').trim().toLowerCase() === 'justify') {
        style.setProperty('text-align', 'start', style.getPropertyPriority('text-align'));
    }
}

// HTML void elements: the only ones a `<tag/>` closes in HTML.
const VOID_ELEMENTS = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;

/** A book's chapter as a document. An EPUB chapter is XHTML (XML): it is read as XML, where `<script …/>`, `<div/>`,
 * `<a id="page_1"/>` are empty elements. Read as HTML they stay open and swallow what follows (a Kobo EPUB's
 * `<script src="kobo.js"/>` in every head took the whole body with it). Text that is no well-formed XML (an HTML
 * chapter, an undeclared `&nbsp;`) is read as HTML with such self-closed elements closed first. */
export function parseBookHtml(text) {
    const source = String(text ?? '');
    if (/^\s*(?:<\?xml|<!DOCTYPE[^>]*>\s*<html[^>]*xmlns\s*=\s*["']http:\/\/www\.w3\.org\/1999\/xhtml)|<html[^>]*xmlns\s*=\s*["']http:\/\/www\.w3\.org\/1999\/xhtml/iu.test(source)) {
        const xml = new DOMParser().parseFromString(source, 'application/xhtml+xml');
        if (xml.body && !xml.getElementsByTagName('parsererror').length) return xml;
    }
    const closed = source.replace(/<([a-zA-Z][\w:.-]*)((?:\s+[^<>"'\/=\s]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?)*)\s*\/>/gu,
        (match, tag, attributes) => VOID_ELEMENTS.test(tag) ? match : `<${tag}${attributes}></${tag}>`);
    return new DOMParser().parseFromString(closed, 'text/html');
}

export async function sanitizeBookDocument(htmlOrDocument, { base = null, resolveStyleUrl = null, resolveImage = null } = {}) {
    const parsed = typeof htmlOrDocument === 'string' ? parseBookHtml(htmlOrDocument) : htmlOrDocument;
    parsed.querySelectorAll(UNSAFE_BOOK_ELEMENTS).forEach(el => el.remove());
    for (const element of parsed.body.querySelectorAll('*')) {
        for (const attr of [...element.attributes]) {
            if (/^on/i.test(attr.name)) element.removeAttribute(attr.name);
        }
        element.removeAttribute('srcset');
        element.removeAttribute('ping');
        if (element.hasAttribute('style')) {
            if (resolveStyleUrl) {
                normalizeInlineStyle(element.style);
                element.setAttribute('style', await resolveStyleUrl(element.style.cssText));
            } else if (/url\s*\(/i.test(element.getAttribute('style') || '')) {
                element.removeAttribute('style');
            } else {
                normalizeInlineStyle(element.style);
            }
        }
        if (['img', 'image'].includes(element.localName)) {
            if (resolveImage) {
                await resolveImage(element);
            } else {
                for (const name of ['src', 'href', 'xlink:href']) {
                    const raw = element.getAttribute(name);
                    if (raw && !raw.startsWith('#') && !raw.startsWith('data:image/')) element.removeAttribute(name);
                }
            }
            continue;
        }
        element.removeAttribute('src');
        for (const name of ['href', 'xlink:href']) {
            const raw = element.getAttribute(name);
            if (!raw) continue;
            if (base) {
                const url = new URL(raw, base);
                if (element.localName === 'a' && ['http:', 'https:', 'mailto:'].includes(url.protocol)) {
                    element.setAttribute(name, url.href);
                    element.setAttribute('rel', 'noopener noreferrer');
                } else if (!raw.startsWith('#')) {
                    element.removeAttribute(name);
                }
            } else if (!raw.startsWith('#')) {
                if (element.localName === 'a' && /^(https?|mailto):/i.test(raw)) {
                    element.setAttribute('rel', 'noopener noreferrer');
                } else {
                    element.removeAttribute(name);
                }
            }
        }
    }
    return parsed;
}

export function buildBookSection(targetDocument, body, { index = 0, id = '', loaded = false, css = '' } = {}) {
    const section = targetDocument.createElement('section');
    section.className = 'epub-chapter';
    if (id) section.id = id;
    section.dataset.index = String(index);
    if (loaded) section.dataset.loaded = 'true';
    if (css) {
        const style = targetDocument.createElement('style');
        style.textContent = css;
        section.appendChild(style);
    }
    while (body.firstChild) section.appendChild(targetDocument.adoptNode(body.firstChild));
    return section;
}

/** The rules of a book hold inside its chapters only: as they stand they would style the reader around it too, the answers of
 *  the chat for one. Fonts and animations belong to the document and stay outside. A scoped rule reaches the chapter itself,
 *  which stands for the book's `body`, only as `:scope`. */
function insideChapters(css) {
    if (!globalThis.CSSScopeRule) return css;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    const free = [], bound = [];
    const toScope = rules => {
        for (const rule of rules) {
            if (rule.selectorText) rule.selectorText = rule.selectorText.replace(/\.epub-chapter(?![\w-])/g, ':scope');
            if (rule.cssRules) toScope(rule.cssRules);
        }
    };
    toScope(sheet.cssRules);
    for (const rule of sheet.cssRules) (rule instanceof CSSFontFaceRule || rule instanceof CSSKeyframesRule ? free : bound).push(rule.cssText);
    return `${free.join('\n')}\n@scope (.epub-chapter) {\n${bound.join('\n')}\n}`;
}

// Chapters can load from the server while the layout index is still being built.
export function createBookResources({ signal, source }) {
    let index = { texts: Object.create(null), images: Object.create(null) };
    const layoutReady = source.layout.then(value => { signal.throwIfAborted(); index = value; });
    layoutReady.catch(() => {});
    async function assetUrl(path) {
        signal.throwIfAborted();
        return source.assetUrl(path);
    }
    async function text(url, requestSignal = signal) {
        requestSignal.throwIfAborted();
        const path = pathOf(url);
        if (path === null) throw new Error(t('bookErrors.outsideText'));
        let value = index.texts[path];
        if (value === undefined) {
            const matched = Object.keys(index.texts).find(name => name.toLowerCase() === path.toLowerCase());
            if (matched) value = index.texts[matched];
        }
        if (value === undefined) {
            value = await source.text(path, requestSignal);
            index.texts[path] = value;
        }
        requestSignal.throwIfAborted();
        return value;
    }
    async function dimensions(path) {
        await layoutReady;
        if (index.images[path]) return index.images[path];
        const matched = Object.keys(index.images).find(name => name.toLowerCase() === path.toLowerCase());
        if (matched) return index.images[matched];
        throw new Error(t('bookErrors.imageSize', { path: path }));
    }
    async function cssUrls(css, base, decorations = false) {
        // Measurement never downloads decorations. Server-backed readers can
        // let the browser fetch matching CSS images from authenticated URLs.
        const matches = [...css.matchAll(/url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi)];
        for (const match of matches) {
            const raw = match[2];
            if (raw.startsWith('data:') || raw.startsWith('#')) continue;
            const path = pathOf(new URL(raw, base).href);
            const url = path && (/\.(woff2?|ttf|otf)$/i.test(path) || decorations)
                ? await assetUrl(path) : placeholder({width: 1, height: 1});
            css = css.replaceAll(match[0], `url("${url}")`);
        }
        return css;
    }


    function normalizedCss(css) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        function serialize(rules) {
            const output = [];
            for (const rule of rules) {
                if (rule.type === CSSRule.PAGE_RULE) continue;
                if (rule.style) normalizeInlineStyle(rule.style);
                if (typeof rule.selectorText === 'string') {
                    rule.selectorText = rule.selectorText.replace(/(^|[^\w-])(body|html)(?=[^\w-]|$)/gi, '$1.epub-chapter');
                }
                if (rule.cssRules) serialize(rule.cssRules);
                output.push(rule.cssText);
            }
            return output.join('\n');
        }
        return serialize(sheet.cssRules);
    }


    async function cssText(css, base, seen = new Set(), decorations = false) {
        if (seen.has(base)) return '';
        seen = new Set([...seen, base]);
        // Resolve CSS imports ourselves, so the browser cannot fetch entire
        // external books or bypass the resource policy during measurement.
        const imports = [...css.matchAll(/@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?[^;]*;/gi)];
        for (const match of imports) {
            const url = new URL(match[1], base).href;
            const imported = pathOf(url) === null ? '' : await cssText(await text(url), url, seen, decorations);
            css = css.replace(match[0], imported);
        }
        css = css.replace(/@import[^;]*;/gi, '').replace(/@namespace[^;]+;/gi, '');
        return cssUrls(normalizedCss(css), base, decorations);
    }
    async function section(html, base, targetDocument, chapterIndex = 0, id = '') {
        const parsed = parseBookHtml(html);
        const decorations = targetDocument === globalThis.document;
        let css = '';
        for (const style of parsed.querySelectorAll('style')) {
            css += await cssText(style.textContent, base, new Set(), decorations);
            style.remove();
        }
        for (const link of parsed.querySelectorAll('link[rel="stylesheet"]')) {
            const href = link.getAttribute('href');
            if (href && pathOf(new URL(href, base).href) !== null) {
                const url = new URL(href, base).href;
                css += await cssText(await text(url), url, new Set(), decorations);
            }
        }
        await sanitizeBookDocument(parsed, {
            base,
            resolveStyleUrl: styleText => cssUrls(styleText, base, decorations),
            resolveImage: async element => {
                const raw = element.getAttribute('src') || element.getAttribute('href') || element.getAttribute('xlink:href');
                element.removeAttribute('src'); element.removeAttribute('href'); element.removeAttribute('xlink:href');
                const path = raw && !raw.startsWith('data:') ? pathOf(new URL(raw, base).href) : null;
                let resolved = raw?.startsWith('data:image/') ? raw : placeholder();
                if (path) {
                    resolved = placeholder(await dimensions(path));
                    element.dataset.readerAsset = path;
                }
                if (element.localName === 'img') {
                    element.src = resolved;
                    element.decoding = 'async';
                } else {
                    element.setAttribute('href', resolved);
                    element.setAttributeNS(XLINK, 'href', resolved);
                }
            }
        });
        for (const element of parsed.body.querySelectorAll('div,p,figure')) {
            // Keep inline illustrations and figures containing captions in their
            // source flow. Nested image-only wrappers share one outer spacing.
            if (!element.textContent.trim() && element.querySelectorAll('img').length === 1 &&
                !element.querySelector('svg,hr,table')) element.dataset.readerImageBlock = '';
        }
        for (const image of parsed.body.querySelectorAll('img')) {
            if (!image.closest('[data-reader-image-block]') && image.parentElement.matches('body,section,div,a') &&
                ![...image.parentElement.childNodes].some(node => node.nodeType === 3 && node.textContent.trim())) {
                image.dataset.readerImageBlock = '';
            }
        }
        signal.throwIfAborted();
        return buildBookSection(targetDocument, parsed.body, {
            index: chapterIndex, id, loaded: true, css: insideChapters(css) + '\n' + paginationCss
        });
    }
    return {
        text, section, assetUrl, layoutReady,
        get sourceVersion() { return index.sourceVersion; },
        async names() {
            await layoutReady;
            return Object.keys(index.texts);
        }
    };
}

export function hydrateVisibleAssets(resources, root, bounds, onError = console.warn) {
    for (const element of root.querySelectorAll('[data-reader-asset]')) {
        if (element.dataset.assetLoading || element.dataset.assetLoaded || element.dataset.assetFailed) continue;
        const rect = element.getBoundingClientRect();
        if (rect.bottom <= bounds.top || rect.top >= bounds.bottom || rect.right <= bounds.left || rect.left >= bounds.right) continue;
        element.dataset.assetLoading = 'true';
        resources.assetUrl(element.dataset.readerAsset).then(url => {
            if (!element.isConnected) return;
            if (element.localName === 'img') element.src = url;
            else {
                element.setAttribute('href', url);
                element.setAttributeNS('http://www.w3.org/1999/xlink', 'href', url);
            }
            element.dataset.assetLoaded = 'true';
        }).catch(error => {
            if (!element.isConnected || error.name === 'AbortError') return;
            element.dataset.assetFailed = 'true';
            live(element, 'aria-label', () => t('bookErrors.imageFailed'));
            onError(error);
        }).finally(() => { delete element.dataset.assetLoading; });
    }
}
