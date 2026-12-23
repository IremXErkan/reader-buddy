'use strict';

// The EPUB of a PDF: a reflowable book built from the PDF's text (a text-layer PDF's when there is
// one: text-less PDF -> text-layer PDF -> EPUB), so it opens, reads and downloads like any other
// book. Every PDF page is one section: its text, typography, figures and formulas, or, on a page
// without text, the source page image. Nothing is recognized here and no text is invented.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const katex = require('katex');
const { httpError } = require('./src/utils/http-error');

// Bump when the generated EPUB changes, so existing editions are rebuilt once.
const EDITION_VERSION = 16;
const HEADING_SCALE = 1.15;
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

// Scoped to the edition's own pages: a reader may apply book CSS to its whole document.
const STYLESHEET = `
.pdf-edition-page pre.source-pre { white-space: pre-wrap; overflow-wrap: anywhere; font-family: monospace; }
.pdf-edition-page h2.pdf-heading { font-size: 1em; }
.pdf-edition-page .equation { margin: 1em 0; text-align: center; }
.pdf-edition-page .equation-number { margin-left: 1em; }
.pdf-edition-page figure { margin: 1em 0; }
.pdf-edition-page .figure-row { display: flex; gap: 1em; align-items: flex-start; margin: 1em 0; }
.pdf-edition-page .figure-row.text-left { flex-direction: row-reverse; }
.pdf-edition-page .figure-row > figure { flex: none; margin: 0; }
.pdf-edition-page .figure-side { flex: 1; min-width: 0; white-space: pre-line; }
.pdf-edition-page .figure-side > p { margin-top: 0; }
.pdf-edition-page p.formula-text { white-space: pre-line; text-align: center; }
.pdf-edition-page .placed-page { position: relative; width: 100%; container-type: inline-size; overflow: hidden; line-height: 1; color: #000; background: #fff; }
.pdf-edition-page .placed-page > img.placed-backdrop { position: absolute; left: 0; top: 0; width: 100%; height: 100%; margin: 0; }
.pdf-edition-page .placed-page > span { position: absolute; white-space: pre; line-height: 1; }
.pdf-edition-page .placed-page > .equation { position: absolute; margin: 0; }
`.trimStart();

function xml(value) {
    return String(value).toWellFormed()
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/gu, '')
        .replace(/[&<>"]/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character]);
}

const pageFile = page => `page-${String(page).padStart(4, '0')}.xhtml`;
const percent = value => `${Math.round(value * 10000) / 100}%`;

// --- EPUB container: the mimetype entry first and stored, images stored, text deflated ---
function zipArchive(entries) {
    const now = new Date();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const day = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const chunks = [];
    const directory = [];
    let offset = 0;
    for (const { name, data, store } of entries) {
        const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        const body = store ? raw : zlib.deflateRawSync(raw, { level: 9 });
        const nameBytes = Buffer.from(name, 'utf8');
        const crc = zlib.crc32(raw);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(store ? 0 : 8, 8);
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(day, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(raw.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(store ? 0 : 8, 10);
        central.writeUInt16LE(time, 12);
        central.writeUInt16LE(day, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(body.length, 20);
        central.writeUInt32LE(raw.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt32LE(offset, 42);
        chunks.push(local, nameBytes, body);
        directory.push(central, nameBytes);
        offset += local.length + nameBytes.length + body.length;
        if (offset >= 0xffffffff || entries.length >= 0xffff) throw new Error('The EPUB is too large for an EPUB archive.');
    }
    const centralDirectory = Buffer.concat(directory);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralDirectory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, centralDirectory, end]);
}

function mathml(latex, display) {
    try {
        return katex.renderToString(latex, { output: 'mathml', displayMode: display, throwOnError: true, trust: false });
    } catch {
        // The cache holds only checked LaTeX; anything else stays readable as its source.
        return `<code>${xml(latex)}</code>`;
    }
}

function runHtml(run) {
    if (run.type === 'math') {
        const html = mathml(run.latex, false);
        return run.fontScale && run.fontScale !== 1 ? `<span style="font-size: ${run.fontScale}em">${html}</span>` : html;
    }
    const style = [];
    if (run.fontScale && run.fontScale !== 1) style.push(`font-size: ${run.fontScale}em`);
    if (run.fontWeight !== undefined) style.push(`font-weight: ${run.fontWeight}`);
    if (run.fontStyle) style.push(`font-style: ${run.fontStyle}`);
    if (run.fontFamily) style.push(`font-family: ${run.fontFamily}`);
    const span = `<span${style.length ? ` style="${xml(style.join('; '))}"` : ''}>${xml(run.text)}</span>`;
    const html = run.script === 'sub' ? `<sub>${span}</sub>` : run.script === 'super' ? `<sup>${span}</sup>` : span;
    if (run.link?.page) return `<a href="${pageFile(run.link.page)}">${html}</a>`;
    if (run.link?.url) return `<a href="${xml(run.link.url)}">${html}</a>`;
    return html;
}

// Clearly larger short text (measured from the source) is a heading of the edition.
function headingText(block) {
    if (block.type !== 'text' || block.furniture || block.preserveWhitespace || block.kind === 'formula' || block.runs.some(run => run.type === 'math')) return null;
    const text = block.text.replace(/\s+/gu, ' ').trim();
    return text && text.length <= 160 && block.runs.every(run => run.fontScale >= HEADING_SCALE) ? text : null;
}

// The blank rows the source leaves above a block, in the reading system's rows where it knows the unit.
const spaceStyle = block => block.space ? [`padding-top: ${block.space * 1.5}em`, `padding-top: ${block.space}lh`] : [];

function textHtml(block, headingId) {
    const style = [...spaceStyle(block)];
    if (block.indented) style.push('text-indent: 1.8em');
    if (block.align === 'center') style.push('text-align: center', 'white-space: pre-line');
    else if (block.align === 'right') style.push('text-align: right', 'white-space: pre-line');
    const attributes = (block.furniture ? ' aria-hidden="true"' : '') + (style.length ? ` style="${style.join('; ')}"` : '');
    const content = block.runs.map(runHtml).join('') +
        (block.label ? `<span class="equation-number">${xml(block.label)}</span>` : '');
    if (block.kind === 'formula') return `<p class="formula-text"${attributes}>${content}</p>`;
    if (block.preserveWhitespace) return `<pre class="source-pre"${attributes}>${content}</pre>`;
    if (headingId) return `<h2 class="pdf-heading" id="${headingId}"${attributes}>${content}</h2>`;
    return `<p${attributes}>${content}</p>`;
}

function chapter(title, body, stylesheet = 'edition.css') {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="und" xml:lang="und">
<head><meta charset="UTF-8"/><title>${xml(title)}</title><link rel="stylesheet" type="text/css" href="${stylesheet}"/></head>
<body>
${body}
</body>
</html>
`;
}

/**
 * Build the EPUB. pages: [{ page, width, blocks }] for text pages (recognized or the PDF's
 * own, already styled) or [{ page, image: { data, width, height } }] for a source page image.
 * readAsset(url) returns the bytes of a cached source crop. Returns { epub, toc }.
 */
async function buildEdition({ id, title, pages, readAsset, cover = null }) {
    const files = [];
    const manifest = [];
    const toc = [];
    for (const entry of pages) {
        const file = pageFile(entry.page);
        const label = `Sayfa ${entry.page}`;
        const html = [];
        let hasMath = false;
        if (entry.image) {
            const name = `images/page-${String(entry.page).padStart(4, '0')}.jpg`;
            files.push({ name: `OEBPS/${name}`, data: entry.image.data, store: true });
            manifest.push(`<item id="image-page-${entry.page}" href="${name}" media-type="image/jpeg"/>`);
            html.push(`<figure class="page-image"><img src="${name}" width="${entry.image.width}" height="${entry.image.height}" ` +
                `alt="${xml(label)} (kaynak sayfa görüntüsü)"/></figure>`);
        } else {
            let figure = 0;
            // A placed page (reader text layer): the source page without its text behind, each word where it stands in
            // the source's size and colour; its display formulas go in it.
            let placed = null;
            const at = (box, sized = true) => `left: ${percent(box.x0 / placed.width)}; top: ${percent(box.y0 / placed.height)}` +
                (sized ? `; width: ${percent((box.x1 - box.x0) / placed.width)}` : '');
            // A picture's side text (`beside` blocks after it) in a column beside it.
            let sideLeft = 0;
            for (const block of entry.blocks) {
                if (block.kind === 'page') {
                    placed = { width: block.bbox.x1, height: block.bbox.y1, parts: [] };
                    if (block.backdrop) {
                        const name = `images/page-${String(entry.page).padStart(4, '0')}-${++figure}.png`;
                        files.push({ name: `OEBPS/${name}`, data: await readAsset(block.backdrop.imageUrl), store: true });
                        manifest.push(`<item id="image-page-${entry.page}-${figure}" href="${name}" media-type="image/png"/>`);
                        placed.parts.push(`<img class="placed-backdrop" src="${name}" alt=""/>`);
                    }
                    for (const word of block.words.filter(word => !word.furniture || !word.art)) {   // drawn-only artifacts stay in the picture
                        // (A word set at an angle starts at its corner and turns about it.)
                        const start = word.angle === undefined ? at(word.bbox, false) : `${at({ x0: word.corner.x, y0: word.corner.y }, false)}; transform: rotate(${word.angle}deg); transform-origin: 0 0`;
                        placed.parts.push(`${word.before ? xml(word.before) : ''}<span${word.furniture ? ' aria-hidden="true"' : ''} style="${start}; font-size: ${(word.size / placed.width * 100).toFixed(3)}cqw` +
                            `${word.art ? '; color: transparent' : word.color ? `; color: ${word.color}` : ''}` +
                            `${word.fontStyle ? `; font-style: ${word.fontStyle}` : ''}${word.fontWeight ? `; font-weight: ${word.fontWeight}` : ''}` +
                            `${word.vertical ? '; writing-mode: vertical-rl' : ''}">${word.vertical ? xml(word.text).replace(/(?<!\d)(\d{2,3})(?!\d)/gu, '<span style="text-combine-upright: all">$1</span>') : xml(word.text)}</span>`);
                    }
                    html.push(placed);
                    continue;
                }
                if (block.type === 'math' && block.placed && placed) {
                    hasMath = true;
                    placed.parts.push(`<div class="equation" style="${at(block.bbox)}">${mathml(block.latex, true)}</div>`);
                    continue;
                }
                if (block.type === 'image') {
                    const extension = path.extname(block.imageUrl).toLowerCase();
                    if (!IMAGE_TYPES[extension]) throw new Error('Unsupported cached source crop.');
                    const name = `images/page-${String(entry.page).padStart(4, '0')}-${++figure}${extension}`;
                    files.push({ name: `OEBPS/${name}`, data: await readAsset(block.imageUrl), store: true });
                    manifest.push(`<item id="image-page-${entry.page}-${figure}" href="${name}" media-type="${IMAGE_TYPES[extension]}"/>`);
                    // Its share of the text column (of the page when the column is unknown).
                    const frame = block.column ? block.column.x1 - block.column.x0 : entry.width;
                    const space = spaceStyle(block).join('; ');
                    const figureStyle = [frame > 0 ? `width: ${percent(Math.min(1, block.width / frame))}` : '', block.beside ? '' : space].filter(Boolean).join('; ');
                    const figureHtml = `<figure${figureStyle ? ` style="${figureStyle}"` : ''}><img src="${name}" width="${block.width}" height="${block.height}" alt="${xml(block.alt || '')}"/></figure>`;
                    if (block.beside) {
                        if (sideLeft > 0) { html.push('</div></div>'); sideLeft = 0; }
                        html.push(`<div class="figure-row text-${block.side}"${space ? ` style="${space}"` : ''}>${figureHtml}<div class="figure-side">`);
                        sideLeft = block.beside;
                    } else html.push(figureHtml);
                } else if (block.type === 'rule') {
                    const frame = block.column ? { x0: block.column.x0, width: block.column.x1 - block.column.x0 } : entry.width > 0 ? { x0: 0, width: entry.width } : null;
                    const style = [];
                    if (block.space) style.push(`margin-top: ${(block.space * 1.5).toFixed(2).replace(/\.?0+$/u, '')}em`, `margin-top: ${block.space}lh`);
                    if (frame && frame.width > 0) {
                        const share = Math.min(1, (block.bbox.x1 - block.bbox.x0) / frame.width);
                        style.push(`width: ${percent(share)}`, `margin-left: ${percent(Math.max(0, Math.min(1 - share, (block.bbox.x0 - frame.x0) / frame.width)))}`);
                    }
                    html.push(`<hr class="source-rule"${style.length ? ` style="${style.join('; ')}"` : ''} aria-hidden="true"/>`);
                } else if (block.type === 'math') {
                    hasMath = true;
                    const space = spaceStyle(block).join('; ');
                    html.push(`<div class="equation"${space ? ` style="${space}"` : ''}>${mathml(block.latex, true)}` +
                        `${block.label ? `<span class="equation-number">${xml(block.label)}</span>` : ''}</div>`);
                } else {
                    hasMath ||= block.runs.some(run => run.type === 'math');
                    const heading = headingText(block);
                    const headingId = heading ? `h-${entry.page}-${toc.filter(item => item.page === entry.page).length + 1}` : null;
                    if (heading) toc.push({ title: heading, page: entry.page, file, anchor: headingId });
                    html.push(textHtml(block, headingId));
                    if (sideLeft > 0 && --sideLeft === 0) html.push('</div></div>');
                }
            }
            if (sideLeft > 0) { html.push('</div></div>'); sideLeft = 0; }
        }
        const body = html.map(part => typeof part === 'string' ? part
            : `<div class="placed-page" style="aspect-ratio: ${part.width} / ${part.height}">${part.parts.join('')}</div>`);
        files.push({ name: `OEBPS/${file}`,
            data: chapter(label, `<section class="pdf-edition-page" id="source-page-${entry.page}" aria-label="${xml(label)}">\n${body.join('\n')}\n</section>`) });
        manifest.push(`<item id="page-${entry.page}" href="${file}" media-type="application/xhtml+xml"${hasMath ? ' properties="mathml"' : ''}/>`);
    }
    if (!toc.length && pages.length) toc.push({ title: `Sayfa ${pages[0].page}`, page: pages[0].page, file: pageFile(pages[0].page) });
    const navigation = `<nav epub:type="toc" id="toc"><h1>İçindekiler</h1><ol>\n${toc.map(item =>
        `<li><a href="${item.file}${item.anchor ? `#${item.anchor}` : ''}">${xml(item.title)}</a></li>`).join('\n')}\n</ol></nav>\n` +
        `<nav epub:type="page-list" id="page-list" hidden="hidden"><ol>\n${pages.map(entry =>
            `<li><a href="${pageFile(entry.page)}">${entry.page}</a></li>`).join('\n')}\n</ol></nav>`;
    let coverItem = '';
    if (cover) {
        files.push({ name: `OEBPS/images/cover${cover.extension}`, data: cover.data, store: true });
        coverItem = `<item id="cover-image" href="images/cover${cover.extension}" media-type="${IMAGE_TYPES[cover.extension]}" properties="cover-image"/>`;
    }
    const modified = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z');
    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="und">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="book-id">urn:reader-pdf-epub:${xml(id)}</dc:identifier>
<dc:title>${xml(title)}</dc:title>
<dc:language>und</dc:language>
<meta property="dcterms:modified">${modified}</meta>
${cover ? '<meta name="cover" content="cover-image"/>' : ''}
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="style" href="edition.css" media-type="text/css"/>
${coverItem}
${manifest.join('\n')}
</manifest>
<spine>
${pages.map(entry => `<itemref idref="page-${entry.page}"/>`).join('\n')}
</spine>
</package>
`;
    const epub = zipArchive([
        { name: 'mimetype', data: 'application/epub+zip', store: true },
        { name: 'META-INF/container.xml', data: '<?xml version="1.0" encoding="UTF-8"?>\n' +
            '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
            '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>\n' },
        { name: 'OEBPS/content.opf', data: opf },
        { name: 'OEBPS/nav.xhtml', data: chapter('İçindekiler', navigation) },
        { name: 'OEBPS/edition.css', data: STYLESHEET },
        ...files
    ]);
    // The reader's table of contents addresses EPUB sections by their archive path.
    return { epub, toc: toc.map(item => ({ title: item.title, link: `#chapter-OEBPS/${item.file}` })) };
}

/** EPUBs of PDFs: what one would be built from now (its signature) and how to build it. */
function createPdfEpubs({ pdfText, uploadsDir }) {
    const uploadsRoot = path.resolve(uploadsDir);

    // Changes whenever the PDF read (the text-layer PDF or the source) changes, or the builders do.
    async function signature({ book, textBook, pdfPath }) {
        const source = await pdfText.getSource({ bookId: textBook.id, pdfPath });
        return crypto.createHash('sha256').update(JSON.stringify([EDITION_VERSION, pdfText.pipelineVersion, pdfText.nativeLayoutVersion,
            textBook.id, source.sourceVersion, book.title, book.coverUrl || null])).digest('hex');
    }

    function readCachedAsset(bookId) {
        return async url => {
            const prefix = `/uploads/pdf/${bookId}/`;
            const name = typeof url === 'string' && url.startsWith(prefix) ? url.slice(prefix.length) : '';
            if (!/^page-[1-9]\d*-v[1-9]\d*-native-region-[1-9]\d*\.png$/u.test(name)) throw new Error('Invalid cached source crop.');
            return fs.promises.readFile(path.join(uploadsRoot, 'pdf', bookId, name));
        };
    }

    async function coverOf(book) {
        if (typeof book.coverUrl !== 'string' || !/^\/uploads\/covers\/[A-Za-z0-9_.-]+$/u.test(book.coverUrl)) return null;
        const extension = path.extname(book.coverUrl).toLowerCase();
        if (!IMAGE_TYPES[extension]) return null;
        try {
            return { extension, data: await fs.promises.readFile(path.join(uploadsRoot, book.coverUrl.slice('/uploads/'.length))) };
        } catch { return null; }
    }

    const hasText = blocks => blocks.some(block => block.type === 'math' || block.type === 'text' && !block.furniture && /\S/u.test(block.text));

    /** book: the source PDF (title, cover); textBook: the PDF whose text is read (its text-layer PDF, or itself). */
    async function build({ book, textBook, pdfPath, id, title, isCurrent = () => true, onProgress = () => {} }) {
        const { totalPages, sourceVersion } = await pdfText.describePdf({ bookId: textBook.id, pdfPath });
        const pages = [];
        let textPages = 0;
        for (let page = 1; page <= totalPages; page += 1) {
            if (!isCurrent()) throw httpError(410, 'The book was deleted.');
            const result = await pdfText.getPdfPage({ bookId: textBook.id, pdfPath, page, expectedSourceVersion: sourceVersion });
            if (hasText(result.blocks)) {
                textPages += 1;
                pages.push({ page, width: result.width, blocks: result.blocks });
            } else {
                const image = await pdfText.renderPageImage({ bookId: textBook.id, pdfPath, page });
                pages.push({ page, image: { data: image.image, width: image.width, height: image.height } });
            }
            onProgress({ done: page, total: totalPages });
        }
        const { epub, toc } = await buildEdition({ id, title, pages, readAsset: readCachedAsset(textBook.id), cover: await coverOf(book) });
        return { epub, toc, textPages, totalPages };
    }

    return { signature, build };
}

module.exports = { buildEdition, createPdfEpubs };
