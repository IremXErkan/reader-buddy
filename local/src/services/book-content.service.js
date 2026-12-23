'use strict';

const path = require('node:path');
const { createEpubArchives } = require('../../epub-archives');
const { archivePreview } = require('../../book-search');
const { classifyLibraryUpload } = require('../../../reader-core/book-metadata.js');
const { pdfSearchText } = require('../../../reader-core/reader-search.js');
const { httpError, isSafeBookId } = require('../utils/http-error');
const { t } = require('../utils/locale');

const EPUB_ENTRY_MIME_TYPES = Object.freeze({
    '.xhtml': 'application/xhtml+xml',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.css': 'text/css',
    '.xml': 'application/xml',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.eot': 'application/vnd.ms-fontobject'
});

function normalizeEpubEntryPath(rawEntryPath) {
    if (typeof rawEntryPath !== 'string' || rawEntryPath.length === 0) return null;
    if (rawEntryPath.includes('\0') || rawEntryPath.includes('\\')) return null;
    const parts = rawEntryPath.split('/');
    if (parts.some(part => part.length === 0 || part === '.' || part === '..')) return null;
    return parts.join('/');
}

function getEpubEntryMimeType(entryName) {
    const extension = path.posix.extname(entryName).toLowerCase();
    return EPUB_ENTRY_MIME_TYPES[extension] || 'application/octet-stream';
}

function createBookContentService({ uploadsDir, pdfText, layoutQueue, isStopping = () => false }) {
    const metadataCache = new Map();
    const epubArchives = createEpubArchives({ maxArchives: Number(process.env.EPUB_OPEN_ARCHIVES) || 1024 });

    function pdfPathFor(book) {
        const filename = book.fileName;
        if (typeof filename !== 'string' || !filename.toLowerCase().endsWith('.pdf')) {
            throw httpError(415, t('server.notPdf'));
        }
        if (!isSafeBookId(book.id) || /[\\/]/.test(filename) ||
            !filename.startsWith(`${book.id}_`) || book.bookUrl !== `/uploads/${filename}`) {
            throw httpError(400, t('server.noSafePdf'));
        }
        return path.join(uploadsDir, filename);
    }

    async function describeBook(book) {
        const pdfPath = pdfPathFor(book);
        const source = await pdfText.getSource({ bookId: book.id, pdfPath });
        let descriptor = metadataCache.get(book.id);
        if (!descriptor || descriptor.sourceVersion !== source.sourceVersion) {
            descriptor = await pdfText.describePdf({ bookId: book.id, pdfPath });
            metadataCache.set(book.id, descriptor);
        }
        return descriptor;
    }

    function getBookArchivePath(book) {
        const fileName = typeof book.fileName === 'string' ? book.fileName : null;
        if (!fileName || fileName.includes('\0') || fileName.includes('/') || fileName.includes('\\')) {
            return null;
        }
        const archivePath = path.resolve(uploadsDir, fileName);
        const relativePath = path.relative(uploadsDir, archivePath);
        if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) return null;
        return archivePath;
    }

    async function classifyLibraryBook(book, headings, signal) {
        const { id: bookId, fileName, title } = book;
        const evidence = { fileName, title, headings };
        let type = classifyLibraryUpload(evidence);
        const epub = /\.epub$/i.test(fileName);
        if (type !== 'other' && !(epub && type === 'book')) return type;

        try {
            signal.throwIfAborted();
            if (/\.pdf$/i.test(fileName)) {
                const pdfPath = pdfPathFor(book);
                const info = await pdfText.pageTextItems({ bookId, pdfPath, page: 0, includeMetadata: true });
                signal.throwIfAborted();
                evidence.subject = [info.metadata?.title, info.metadata?.subject, info.metadata?.keywords].filter(Boolean).join(' ');
                if (!headings.length) evidence.headings = info.headings || [];
                type = classifyLibraryUpload(evidence);
                if (type !== 'other' || !info.pages) return type;
                const { items } = await pdfText.pageTextItems({ bookId, pdfPath, page: 1 });
                evidence.sample = pdfSearchText(items.slice(0, 100)).slice(0, 2400);
            } else if (epub) {
                const archivePath = getBookArchivePath(book);
                if (!archivePath) return type;
                const info = await archivePreview(archivePath, { signal });
                evidence.subject = [info.metadata?.title, info.metadata?.subject, info.metadata?.type, info.metadata?.keywords].filter(Boolean).join(' ');
            }
            signal.throwIfAborted();
            return classifyLibraryUpload(evidence);
        } catch (error) {
            signal.throwIfAborted();
            if ([429, 503].includes(error.statusCode)) throw error;
            // Missing or unreadable content can still be classified from its saved catalog entry.
            return type;
        }
    }

    /** What opening a new book needs, made in the background: an archive's layout, whether a PDF has text. */
    function prepareBook(book) {
        if (/\.pdf$/i.test(book.fileName || '')) {
            describeBook(book).catch(error => {
                if (!isStopping()) console.warn('PDF description failed:', error.message);
            });
            return;
        }
        const archivePath = getBookArchivePath(book);
        if (!archivePath || !/\.(?:epub|htmlz|zip)$/i.test(archivePath)) return;
        layoutQueue.ensure({ bookId: book.id, archivePath }).catch(error => {
            if (!isStopping()) console.warn('Layout bundle scheduling failed:', error.message);
        });
    }

    return {
        pdfPathFor,
        getBookArchivePath,
        prepareBook,
        describeBook,
        classifyLibraryBook,
        epubArchives,
        normalizeEpubEntryPath,
        getEpubEntryMimeType,
        forgetMetadata: bookId => metadataCache.delete(bookId)
    };
}

module.exports = { createBookContentService, normalizeEpubEntryPath, getEpubEntryMimeType };
