// Title, cover and table of contents read from a book while it is being uploaded.

export const LIBRARY_BOOK_TYPES = Object.freeze(['book', 'notes', 'article', 'other']);

export function canClassifyLibraryBook(book, owner) {
    return !!book && !!owner && !book.editionOf && book.libraryType === undefined &&
        (book.userId === owner || (!book.userId && owner === 'local_user'));
}

const NOTES_TITLE = /\b(?:ders\s*(?:not(?:u|lari)?|slayt(?:i|lari)?|sunumu)|(?:lecture|course|class)\s*notes?|lecture slides?|(?:ders|lecture|week|hafta) \d+|\d+\.? (?:inci )?hafta)\b/;
const ARTICLE_TITLE = /\b(?:makale(?:si)?|research article|journal article|review article|conference paper|research paper|preprint|arxiv)\b/;
const BOOK_TITLE = /\b(?:ders kitabi|textbook|e kitap|e book|ebook|handbook|monograph|monografi)\b/;
const ISBN = /\bisbn(?:[ -]1[03])?\s*[:–-]?\s*\d[\d x-]{8,}/;
const DOI = /\b(?:doi\s*:|10\.\d{4,9}\/\S)/;
const ABSTRACT = /\b(?:abstract|ozet)\b/;
const KEYWORDS = /\b(?:key\s*words|anahtar (?:kelimeler|sozcukler))\b/;

function catalogText(value, maxLength = 1000) {
    return String(value || '').slice(0, maxLength).toLowerCase().normalize('NFKD')
        .replace(/\p{M}/gu, '').replaceAll('ı', 'i');
}

/** Determine the shelf type from the evidence available during upload. */
export function classifyLibraryUpload({ fileName, title, subject, headings = [], sample }) {
    const name = catalogText(fileName).replace(/\.[^.]+$/, '');
    const metadata = [name, catalogText(title), catalogText(subject)].join(' ').replace(/[_–—-]+/g, ' ');
    const firstPage = catalogText(sample, 2400);
    if (NOTES_TITLE.test(metadata)) return 'notes';
    if (BOOK_TITLE.test(metadata) || ISBN.test(metadata) || ISBN.test(firstPage)) return 'book';
    if (ARTICLE_TITLE.test(metadata) || DOI.test(metadata)) return 'article';
    if (/\.epub$/i.test(fileName)) return 'book';
    if (NOTES_TITLE.test(firstPage.slice(0, 500))) return 'notes';
    if (ARTICLE_TITLE.test(firstPage.slice(0, 500)) || (ABSTRACT.test(firstPage) && (KEYWORDS.test(firstPage) || DOI.test(firstPage)))) {
        return 'article';
    }
    const chapters = headings.slice(0, 24).filter(heading =>
        /^\s*(?:(?:chapter|bolum)\s+(?:\d+|[ivxlcdm]+)|\d+\.?\s+bolum)\b/.test(catalogText(heading)));
    return chapters.length >= 2 ? 'book' : 'other';
}

function parseXml(text) {
    return new DOMParser().parseFromString(text, 'text/xml');
}

/** EPUB package metadata; a damaged package still uploads under its file name. */
export async function extractEpubMeta(zip) {
    const meta = { title: null, subject: '', coverBlob: null, toc: [] };
    try {
        const container = parseXml(await zip.file('META-INF/container.xml').async('string'));
        const rootfile = container.querySelector('rootfile').getAttribute('full-path');
        const basePath = rootfile.includes('/') ? rootfile.slice(0, rootfile.lastIndexOf('/') + 1) : '';
        const opf = parseXml(await zip.file(rootfile).async('string'));
        const title = opf.querySelector('title');
        if (title) meta.title = title.textContent;
        meta.subject = Array.from(opf.getElementsByTagNameNS('*', 'subject')).slice(0, 5)
            .map(subject => subject.textContent.slice(0, 200)).join(' ');

        const manifest = new Map(Array.from(opf.querySelectorAll('manifest > item'),
            item => [item.getAttribute('id'), item.getAttribute('href')]));
        const packageFile = id => manifest.has(id) ? zip.file(decodeURIComponent(basePath + manifest.get(id))) : null;

        const coverId = opf.querySelector('meta[name="cover"]')?.getAttribute('content') ||
            opf.querySelector('item[properties~="cover-image"]')?.getAttribute('id');
        const cover = coverId && packageFile(coverId);
        if (cover) meta.coverBlob = await cover.async('blob');

        const ncxId = opf.querySelector('item[media-type="application/x-dtbncx+xml"]')?.getAttribute('id');
        const ncx = ncxId && packageFile(ncxId);
        if (ncx) {
            for (const point of parseXml(await ncx.async('string')).querySelectorAll('navPoint')) {
                const text = point.querySelector('navLabel > text')?.textContent;
                const src = point.querySelector('content')?.getAttribute('src');
                if (text && src) meta.toc.push({ title: text, link: '#chapter-' + basePath + src.split('#')[0] });
            }
        }
    } catch (error) {
        console.warn('Meta çıkarma hatası', error);
    }
    return meta;
}

/** A library-card sized cover (at most 240×360), so the library never loads full images. */
export async function coverThumbnail(blob, type = 'image/webp') {
    const bitmap = await createImageBitmap(blob);
    try {
        const canvas = document.createElement('canvas');
        const ratio = Math.min(1, 240 / bitmap.width, 360 / bitmap.height);
        canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
        canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        return await new Promise(resolve => canvas.toBlob(resolve, type, 0.75));
    } finally { bitmap.close(); }
}

/** Read the PDF title and, if needed, inspect a bounded first-page sample while PDF.js is open. */
export async function pdfUploadMetadata(file, { signal, throwIfCancelled, options = {} }) {
    const task = pdfjsLib.getDocument({ ...options, data: await file.arrayBuffer() });
    const abort = () => { void task.destroy(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
        throwIfCancelled();
        const pdf = await task.promise;
        const { info } = await pdf.getMetadata();
        const title = info?.Title || null;
        const subject = [info?.Subject, info?.Keywords].filter(Boolean).join(' ');
        const evidence = { fileName: file.name, title, subject };
        let libraryType = classifyLibraryUpload(evidence);
        if (libraryType === 'other') {
            // Optional classification signals must not turn a readable PDF upload into a failure.
            const [outline, sample] = await Promise.all([
                pdf.getOutline().catch(() => null),
                pdf.getPage(1).then(page => page.getTextContent()).then(content => {
                    return content.items.slice(0, 100).map(item => item.str?.slice(0, 240)).join(' ').slice(0, 2400);
                }).catch(() => '')
            ]);
            throwIfCancelled();
            libraryType = classifyLibraryUpload({ ...evidence, headings: (outline || []).slice(0, 24).map(item => item.title), sample });
        }
        return { title, libraryType };
    } finally {
        signal.removeEventListener('abort', abort);
        await task.destroy();
    }
}
