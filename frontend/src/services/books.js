// RESTful Book, Library, Progress, Search & Text-Layer service for Express MVC /api/books endpoints.

import { t } from '/frontend/src/i18n/index.js';
import { JSON_HEADERS, readJson, readNdjson, responseError } from './api.js';
import { uploadHttp } from '/reader-core/upload-queue.js';
import { openPdfByRanges } from '/reader-core/pdf-ranges.js';
import { classifyLibraryUpload, extractEpubMeta, pdfUploadMetadata, coverThumbnail } from '/reader-core/book-metadata.js';

export const PDF_RESOURCES = {
    cMapUrl: '/node_modules/pdfjs-dist/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/node_modules/pdfjs-dist/standard_fonts/',
    wasmUrl: '/node_modules/pdfjs-dist/wasm/'
};

export function createBooksService({ api, getUser }) {
    const bookUrl = (id, suffix = '') => '/api/books/' + encodeURIComponent(id) + suffix;

    async function listBooks() {
        let response;
        try {
            response = await api.authFetch('/api/books');
        } catch (error) {
            throw new Error(t('requests.unreachable'), { cause: error });
        }
        if (!response.ok) throw await responseError(response, t('requests.books'));
        return (await response.json()).reverse();
    }

    async function loadBook(id) {
        const response = await api.authFetch(bookUrl(id), { cache: 'no-store' });
        return response.status === 404 ? null : readJson(response, t('requests.book'));
    }

    async function classifyLibrary(signal) {
        return readJson(await api.authFetch('/api/books/classify', { method: 'POST', signal }), t('requests.classify'));
    }

    async function listShelves() {
        return readJson(await api.authFetch('/api/books/shelves'), t('requests.shelves'));
    }

    async function createShelf(name) {
        return readJson(await api.authFetch('/api/books/shelves', {
            method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ name })
        }), t('requests.shelfCreate'));
    }

    async function deleteShelf(id) {
        return readJson(await api.authFetch('/api/books/shelves/' + encodeURIComponent(id), { method: 'DELETE' }), t('requests.shelfDelete'));
    }

    async function loadOrder() {
        return readJson(await api.authFetch('/api/books/order'), t('requests.order'));
    }

    async function saveOrder(order) {
        return readJson(await api.authFetch('/api/books/order', {
            method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(order)
        }), t('requests.orderSave'));
    }

    async function removeBook(book) {
        const response = await api.authFetch(bookUrl(book.id), { method: 'DELETE' });
        if (!response.ok) throw await responseError(response, t('requests.bookDelete'));
    }

    async function updateBook(book, { title, cover, libraryType, libraryShelfId, libraryToRead }) {
        const form = new FormData();
        form.append('title', title);
        if (libraryType !== undefined) form.append('libraryType', libraryType);
        if (libraryShelfId !== undefined) form.append('libraryShelfId', libraryShelfId);
        if (libraryToRead !== undefined) form.append('libraryToRead', String(libraryToRead));
        if (cover) form.append('coverBlob', await coverThumbnail(cover, 'image/jpeg'), 'cover.jpg');
        else if (cover === null) form.append('removeCover', 'true');
        return readJson(await api.authFetch(bookUrl(book.id), { method: 'PATCH', body: form }), t('requests.bookUpdate'));
    }

    async function uploadBook(file, { report, signal, ownerKey, throwIfCancelled }) {
        report({ stage: 'preparing', detail: t('requests.uploadReading') });
        const fileName = file.name.toLowerCase();
        let title = file.name.replace(/\.[^/.]+$/, '');
        let coverBlob = null;
        let toc = [];
        let libraryType;
        if (fileName.endsWith('.epub')) {
            const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
            throwIfCancelled();
            const meta = await extractEpubMeta(zip);
            title = meta.title || title;
            toc = meta.toc;
            libraryType = classifyLibraryUpload({ fileName, title, subject: meta.subject });
            if (meta.coverBlob) {
                try { coverBlob = await coverThumbnail(meta.coverBlob, 'image/jpeg'); }
                catch (error) { console.warn('Kapak küçültülemedi:', error); }
            }
        } else if (fileName.endsWith('.pdf')) {
            const meta = await pdfUploadMetadata(file, { signal, throwIfCancelled, options: PDF_RESOURCES });
            title = meta.title || title;
            libraryType = meta.libraryType;
        }
        throwIfCancelled();
        report({ stage: 'preparing', name: title, detail: t('requests.uploadPreparing') });
        const user = getUser();
        if (user && user.uid !== ownerKey) throw new DOMException(t('requests.accountChanged'), 'AbortError');
        const token = user ? await user.getIdToken() : null;
        throwIfCancelled();
        const form = new FormData();
        form.append('fileName', fileName);
        form.append('originalFileName', file.name);
        form.append('title', title);
        form.append('toc', JSON.stringify(toc));
        if (libraryType) form.append('libraryType', libraryType);
        form.append('bookFile', file);
        if (coverBlob) form.append('coverBlob', coverBlob, 'cover.jpg');
        const book = await uploadHttp('/api/books', form, {
            token,
            signal,
            onProgress: progress => report({ ...progress, detail: t('requests.uploadSending') })
        });
        throwIfCancelled();
        return book;
    }

    async function saveProgress(id, data, _owner, sync) {
        const response = await api.authFetch(bookUrl(id, '/progress'), {
            method: 'PUT',
            headers: JSON_HEADERS,
            body: JSON.stringify({ ...data, sync }),
            keepalive: true
        });
        if (response.status === 409) {
            const body = await response.json().catch(() => ({}));
            throw Object.assign(new Error(body.error || t('requests.newerPosition')), {
                code: 'position-conflict',
                position: body.position
            });
        }
        return readJson(response, t('requests.positionSave'));
    }

    async function resetProgress(id) {
        return readJson(await api.authFetch(bookUrl(id, '/progress'), { method: 'DELETE' }), t('requests.positionReset'));
    }

    async function saveBookmark(id, bookmark) {
        return readJson(await api.authFetch(bookUrl(id, '/bookmark'), {
            method: 'PUT',
            headers: JSON_HEADERS,
            body: JSON.stringify({ bookmark }),
            keepalive: true
        }), t('requests.bookmarkSave'));
    }

    async function markFinished(finished, unfinished) {
        return readJson(await api.authFetch('/api/books/finished', {
            method: 'PUT',
            headers: JSON_HEADERS,
            body: JSON.stringify({ finished, unfinished })
        }), t('requests.finished'));
    }

    async function listLibraryNotes(signal) {
        return readJson(await api.authFetch('/api/books/notes', { signal }), t('requests.notes'));
    }

    async function listNotes(id) {
        return readJson(await api.authFetch(bookUrl(id, '/notes')), t('requests.notes'));
    }

    async function createNote(id, note) {
        return readJson(await api.authFetch(bookUrl(id, '/notes'), {
            method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(note)
        }), t('requests.noteSave'));
    }

    async function updateNote(id, noteId, text, signal) {
        return readJson(await api.authFetch(bookUrl(id, '/notes/' + encodeURIComponent(noteId)), {
            method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ text }), signal
        }), t('requests.noteUpdate'));
    }

    async function deleteNote(id, noteId, signal) {
        const response = await api.authFetch(bookUrl(id, '/notes/' + encodeURIComponent(noteId)), { method: 'DELETE', signal });
        if (!response.ok) throw await responseError(response, t('requests.noteDelete'));
    }

    async function* search(book, query, signal) {
        const response = await api.authFetch(bookUrl(book.id, '/search?q=' + encodeURIComponent(query)), {
            signal,
            cache: 'no-store'
        });
        if (!response.ok) throw await responseError(response, t('requests.search'));
        yield* readNdjson(response, t('requests.searchCut'));
    }

    async function fetchHtml(book, signal) {
        const response = await api.authFetch(book.bookUrl, { signal });
        if (!response.ok) throw new Error(t('requests.bookFile'));
        return response.text();
    }

    async function openPdf(book, { signal, onError }) {
        const document = await openPdfByRanges(window.pdfjsLib, book.bookUrl, {
            request: api.authFetch, signal, onError, options: PDF_RESOURCES
        });
        return { document };
    }

    const textLayer = {
        status: async book => readJson(await api.authFetch(bookUrl(book.id, '/text-layer'), { cache: 'no-store' }), t('pdfPanel.statusFailed')),
        request: async (book, { tier, place, pages = 'all', language, regenerate = false }) => readJson(
            await api.authFetch(bookUrl(book.id, '/text-layer'), {
                method: 'POST',
                headers: JSON_HEADERS,
                body: JSON.stringify({ tier, place, pages, language, regenerate })
            }),
            t('pdfPanel.startFailed')
        ),
        cancel: async (book, jobId = null) => readJson(
            await api.authFetch(bookUrl(book.id, '/text-layer/jobs' + (jobId ? '/' + encodeURIComponent(jobId) : '')), {
                method: 'DELETE'
            }),
            t('pdfPanel.cancelFailed')
        ),
        clear: async book => readJson(await api.authFetch(bookUrl(book.id, '/text-layer'), { method: 'DELETE' }), t('pdfPanel.clearFailed')),
        epub: async book => readJson(await api.authFetch(bookUrl(book.id, '/epub'), { method: 'POST' }), t('requests.epub')),
        async download(edition, fileName) {
            const response = await api.authFetch(edition.bookUrl, { cache: 'no-store' });
            if (!response.ok) throw await responseError(response, t('requests.file'));
            const url = URL.createObjectURL(await response.blob());
            const link = document.createElement('a');
            link.href = url;
            link.download = fileName.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_');
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
        }
    };

    return {
        listBooks,
        classifyLibrary,
        listShelves,
        createShelf,
        deleteShelf,
        loadOrder,
        saveOrder,
        loadBook,
        removeBook,
        updateBook,
        uploadBook,
        saveProgress,
        resetProgress,
        saveBookmark,
        markFinished,
        listLibraryNotes,
        listNotes,
        createNote,
        updateNote,
        deleteNote,
        search,
        fetchHtml,
        openPdf,
        textLayer
    };
}
