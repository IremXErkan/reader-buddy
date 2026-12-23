'use strict';
// Kitapta ara on the server (Local/VPS): the book stays on disk and only its hits go to the browser, so a large book is
// not downloaded to be searched. Folding, matching and excerpts are the reader's own (reader-core/reader-search.js).
const fs = require('node:fs/promises');
const path = require('node:path');
const { httpError } = require('./src/utils/http-error');
const { createEpubArchives } = require('./epub-archives');
const { foldQuery, foldText, searchable, sectionHits, pdfSearchText, SEARCH_LIMIT } = require('../reader-core/reader-search.js');
const { t } = require('./src/utils/locale');
// Books whose folded section texts stay in memory: the next query of the book reads nothing again.
const KEPT_BOOKS = 3;
const MAX_QUERY = 500;

const LATIN_1 = ('nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute ' +
    'micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave ' +
    'Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml ' +
    'Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ' +
    'ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml').split(' ');
const ENTITIES = new Map([
    ...LATIN_1.map((name, index) => [name, String.fromCharCode(160 + index)]),
    ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['ndash', '–'], ['mdash', '—'], ['hellip', '…'],
    ['lsquo', '‘'], ['rsquo', '’'], ['sbquo', '‚'], ['ldquo', '“'], ['rdquo', '”'], ['bdquo', '„'], ['bull', '•'], ['trade', '™'],
    ['thinsp', ' '], ['ensp', ' '], ['emsp', ' '], ['zwj', '‍'], ['zwnj', '‌'], ['lrm', '‎'],
    ['rlm', '‏'], ['euro', '€'], ['dagger', '†'], ['Dagger', '‡'], ['prime', '′'], ['Prime', '″'], ['oelig', 'œ'], ['OElig', 'Œ'],
    ['scaron', 'š'], ['Scaron', 'Š'], ['minus', '−'], ['larr', '←'], ['rarr', '→']
]);

function decode(entity, name) {
    if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return ENTITIES.get(name) ?? entity;
}

/** A chapter's text as the reader's text nodes have it: the body without the elements the reader removes. */
function htmlText(html) {
    let body = html;
    const open = /<body\b[^>]*>/i.exec(html);
    if (open) {
        body = html.slice(open.index + open[0].length);
        const close = body.search(/<\/body\s*>/i);
        if (close >= 0) body = body.slice(0, close);
    } else body = html.replace(/<head\b[\s\S]*?<\/head\s*>/i, '');
    return body
        .replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '')
        .replace(/<(script|style|iframe|object|embed|form|audio|video|template|title)\b[^>]*?\/>/gi, '')
        .replace(/<(script|style|iframe|object|embed|form|audio|video|template|title)\b[\s\S]*?<\/\1\s*>/gi, '')
        .replace(/<[^>]*>/g, '')
        .replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, decode);
}

function attributes(tag) {
    const values = {};
    for (const [, name, , double, single] of tag.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) values[name.toLowerCase()] = double ?? single;
    return values;
}

function entryPath(base, href) {
    const target = href.split('#')[0];
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* A literal % stays. */ }
    return path.posix.normalize(path.posix.join(path.posix.dirname(base), decoded)).replace(/^\/+/, '');
}

async function epubPackage(read) {
    const container = await read('META-INF/container.xml');
    const rootfile = container && /<rootfile\b[^>]*>/i.exec(container);
    const opfPath = rootfile && attributes(rootfile[0])['full-path'];
    const opf = opfPath && await read(opfPath);
    if (!opf) throw httpError(422, 'EPUB paket bilgisi eksik.');
    const manifest = new Map();
    let nav, ncx;
    for (const [tag] of opf.matchAll(/<(?:\w+:)?item\b[^>]*>/gi)) {
        const item = attributes(tag);
        if (!item.href) continue;
        const name = entryPath(opfPath, item.href);
        if (item.id) manifest.set(item.id, name);
        if (item.properties?.split(/\s+/).includes('nav')) nav = name;
        if (item['media-type'] === 'application/x-dtbncx+xml') ncx = name;
    }
    const spine = /<(?:\w+:)?spine\b[^>]*>([\s\S]*?)<\/(?:\w+:)?spine\s*>/i.exec(opf)?.[1] || '';
    const chapters = Array.from(spine.matchAll(/<(?:\w+:)?itemref\b[^>]*>/gi), ([tag]) => manifest.get(attributes(tag).idref));
    return { opf, chapters, nav, ncx };
}

function epubMetadata(opf) {
    const xml = opf.match(/<(?:\w+:)?metadata\b[^>]*>([\s\S]*?)<\/(?:\w+:)?metadata\s*>/i)?.[1] || '';
    const fields = {};
    for (const [, key, value] of xml.matchAll(/<(?:\w+:)?(title|creator|subject|type|publisher)\b[^>]*>([\s\S]*?)<\/(?:\w+:)?\1\s*>/gi)) {
        const name = key.toLowerCase() === 'creator' ? 'author' : key.toLowerCase();
        const text = htmlText(value).trim();
        if (text && (!fields[name] || name === 'subject')) {
            fields[name] = (fields[name] ? fields[name] + ', ' + text : text).slice(0, 160);
        }
    }
    return fields;
}

// Opens only the ZIP directory and bounded prefixes of the requested entries.
async function withArchive(filePath, signal, use) {
    const archives = createEpubArchives();
    try {
        signal?.throwIfAborted();
        const { zip, entries } = await archives.get(filePath, await fs.stat(filePath));
        return await use(async (name, limit = 256 * 1024) => {
            signal?.throwIfAborted();
            const entry = entries.get(name);
            if (!entry) return '';
            const stream = await new Promise((resolve, reject) =>
                zip.openReadStream(entry, (err, input) => err ? reject(err) : resolve(input)));
            const parts = [];
            let size = 0;
            for await (const part of stream) {
                signal?.throwIfAborted();
                parts.push(part.subarray(0, limit - size));
                size += part.length;
                if (size >= limit) break;
            }
            return Buffer.concat(parts).toString('utf8');
        }, entries);
    } finally {
        archives.closeAll();
    }
}

const TOC_NAV = /<nav\b[^>]*(?:epub:type=["']toc["']|role=["']doc-toc["'])[^>]*>([\s\S]*?)<\/nav>/iu;

// For classification. In HTMLZ one HTML file may contain the entire book.
async function archivePreview(filePath, { signal, sampleChars = 0, maxUnits = 4 } = {}) {
    return withArchive(filePath, signal, async (read, entries) => {
        const { opf, chapters, nav, ncx } = /\.epub$/i.test(filePath)
            ? await epubPackage(read)
            : { chapters: [[...entries.keys()].find(name => /\.html?$/i.test(name))] };
        if (sampleChars) {
            let sample = '';
            for (const name of chapters.filter(n => n && n !== nav).slice(0, maxUnits)) {
                const html = await read(name, 64 * 1024);
                sample = (sample + ' ' + htmlText(html)).replace(/\s+/gu, ' ').trim();
                if (sample.length >= sampleChars) break;
            }
            return sample.slice(0, sampleChars);
        }
        const headings = [];
        if (nav || ncx) {
            const toc = await read(nav || ncx);
            const list = nav ? toc.match(TOC_NAV)?.[1] : toc;
            const labels = nav ? /<a\b[^>]*>([\s\S]*?)<\/a>/giu : /<text\b[^>]*>([\s\S]*?)<\/text>/giu;
            for (const [, value] of (list || '').matchAll(labels)) {
                const title = htmlText(value).trim();
                if (title) headings.push(title);
                if (headings.length === 6) break;
            }
        }
        return { metadata: epubMetadata(opf), headings };
    });
}

/** The chapters as an EPUB's own contents name them: [{ section, title }] in reading order, sections counted as in
 *  `archiveTexts`. What lies between two of them belongs to the earlier one. */
async function archiveChapters(filePath, { signal } = {}) {
    return withArchive(filePath, signal, async read => {
        const { chapters, nav, ncx } = await epubPackage(read);
        const named = new Map();
        const name = (file, href, value) => {
            const section = href ? chapters.indexOf(entryPath(file, href)) : -1;
            const title = htmlText(value).replace(/\s+/gu, ' ').trim();
            if (section >= 0 && title && !named.has(section)) named.set(section, title.slice(0, 160));
        };
        if (nav) {
            const list = (await read(nav, 1024 * 1024)).match(TOC_NAV)?.[1] || '';
            for (const [, tag, value] of list.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/giu)) name(nav, attributes(tag).href, value);
        }
        if (ncx && !named.size) {
            const point = /<(?:\w+:)?navLabel\b[^>]*>\s*<(?:\w+:)?text\b[^>]*>([\s\S]*?)<\/(?:\w+:)?text>\s*<\/(?:\w+:)?navLabel>\s*<(?:\w+:)?content\b([^>]*)>/giu;
            for (const [, value, tag] of (await read(ncx, 1024 * 1024)).matchAll(point)) name(ncx, attributes(tag).src, value);
        }
        return [...named].sort(([a], [b]) => a - b).map(([section, title]) => ({ section, title }));
    });
}

/** An EPUB's spine texts, or an HTML archive's first page, in the reader's section order. */
// A book is read and folded a chapter at a time with other requests served in between (a whole book at once held the
// server for 100+ ms on the VPS).
const turn = () => new Promise(resolve => setImmediate(resolve));

async function archiveTexts(filePath, epub, limit = Infinity) {
    const JSZip = require('../reader-core/libs/jszip.min.js');
    const zip = await JSZip.loadAsync(await fs.readFile(filePath));
    const read = async name => (await zip.file(name)?.async('string')) ?? null;
    if (!epub) {
        const main = Object.keys(zip.files).find(name => /\.html?$/i.test(name));
        return main && limit > 0 ? [htmlText(await read(main))] : [];
    }
    const { chapters } = await epubPackage(read);
    const texts = [];
    for (const name of chapters) {
        if (texts.length >= limit) break;
        // A chapter missing from the archive has nothing to find (its page count is 0 in the reader too).
        const html = name ? await read(name) : null;
        texts.push(html ? htmlText(html) : '');
        await turn();
    }
    return texts;
}

function createBookSearch({ pdfText, pdfPathFor, archivePathFor }) {
    const books = new Map();

    function kept(key) {
        let entry = books.get(key);
        if (entry) books.delete(key);
        else entry = { sections: [], archive: null };
        books.set(key, entry);
        while (books.size > KEPT_BOOKS) books.delete(books.keys().next().value);
        return entry;
    }

    /** Checks a request before its answer starts; run(emit, signal) then streams { total, scanned, hits } lines and
     *  { done: { withText, capped } }. */
    async function prepare(book, typed) {
        const query = foldQuery(String(typed ?? '').slice(0, MAX_QUERY));
        if (!searchable(query)) throw httpError(400, t('server.twoLetters'));
        const fileName = String(book.fileName || '').toLowerCase();
        const pdf = fileName.endsWith('.pdf');
        const filePath = pdf ? pdfPathFor(book) : archivePathFor(book);
        if (!filePath) throw httpError(400, t('server.badBookPath'));
        let stats;
        try { stats = await fs.stat(filePath); }
        catch { throw httpError(404, t('server.bookFileMissing')); }
        const entry = kept(`${book.id}:${stats.size}:${stats.mtimeMs}`);
        const fold = source => {
            const folded = foldText(source);
            return { source, folded: { text: folded.text, map: Int32Array.from(folded.map) } };
        };

        return async function run(emit, signal) {
            const state = { hits: 0, withText: 0, capped: false, scanned: 0 };
            let pending = [];
            const visit = (index, total, text) => {
                state.scanned = index + 1;
                if (text.folded.text) state.withText++;
                const found = state.capped ? [] : sectionHits(text, query, index, SEARCH_LIMIT - state.hits);
                state.hits += found.length;
                if (state.hits >= SEARCH_LIMIT) state.capped = true;
                pending.push(...found);
                if (pending.length || index % 8 === 7 || index === total - 1) {
                    emit({ total, scanned: state.scanned, hits: pending });
                    pending = [];
                }
            };
            if (pdf) {
                await pdfText.eachPageText({ bookId: book.id, pdfPath: filePath, signal, onPage: async (page, total, read) => {
                    if (state.capped) return;
                    entry.sections[page - 1] ||= fold(pdfSearchText(await read()));
                    if (!signal.aborted) visit(page - 1, total, entry.sections[page - 1]);
                } });
            } else {
                if (!entry.archive) {
                    const epub = fileName.endsWith('.epub');
                    const texts = /\.(epub|htmlz|zip)$/.test(fileName) ? await archiveTexts(filePath, epub) : [htmlText(await fs.readFile(filePath, 'utf8'))];
                    const sections = [];
                    for (const text of texts) { sections.push(fold(text)); await turn(); }
                    entry.sections = sections;
                    entry.archive = true;
                }
                for (let index = 0; index < entry.sections.length && !signal.aborted && !state.capped; index++) {
                    visit(index, entry.sections.length, entry.sections[index]);
                    await turn();
                }
            }
            if (!signal.aborted) emit({ done: { withText: state.withText, capped: state.capped } });
        };
    }

    /** A book was deleted or written again. */
    function forget(bookId) {
        for (const key of [...books.keys()]) if (key.startsWith(`${bookId}:`)) books.delete(key);
    }

    return { prepare, forget };
}

module.exports = { createBookSearch, htmlText, archiveTexts, archivePreview, archiveChapters };
