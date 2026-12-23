'use strict';
// The text of PDF pages as the reader shows it: each page's own text (a text-layer PDF's included), paragraphs,
// typography, figures and formulas, cached per page. Pages are never recognized here: a PDF without text gets its
// text by making a text-layer PDF (text-layer-editions.js).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { nativeBlocks, blocksText, validBlocks } = require('../reader-core/pdf-layout-core.mjs');
const { extractNativePdfPage } = require('../reader-core/pdf-graphics.mjs');
const { canvasModule, loadPdfjs, pdfDocumentOptions, PDFJS_VERSION } = require('./pdfjs-runtime.mjs');
const { httpError, isSafeBookId } = require('./src/utils/http-error');
const { writeAtomic } = require('./src/utils/atomic-file');

const MAX_RENDER_DIMENSION = 3200;
const BASE_RENDER_SCALE = 2.5;
const CACHE_VERSION = 15;
const CLASSIFIER_VERSION = 2;
// 3: glyph fills under extracted text are text, not figures (text-layer PDFs).
// 4: a page-sized scan under text is no figure; only its ink outside the text rows is (pdf-graphics.mjs scanFigures).
// 5: a frame or shaded box around text holds text, it is no figure (pdf-graphics.mjs textContainer).
// 6: a figure is one crop with its labels, panels and legend; a text layer's paragraphs, formulas and furniture
//    (pdf-layout-core.mjs readerStructure), indices and stray marks join their row, code keeps its rows.
// 18: a running head or folio drawn out of place reads where it stands (a footer first led the page and its
//     picture); a bold heading at the column's edge is no figure label.
// 19: a text layer's word is erased with the ground right behind it (a highlight was erased white).
// 23: a centred verse is one paragraph a stanza and keeps its rows; a lone centred row (an author's name) is centred.
// 44: JPXDecode images in figures can be rendered by the bundled OpenJPEG decoder.
// 45: join right-aligned contents folios to their titles before detecting source figures.
const NATIVE_LAYOUT_VERSION = 46;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
// An open PDF.js document is kept this long after its last page request, while the open documents' files stay
// within PDF_OPEN_DOCUMENTS_MB (per worker thread; the least recently used idle document closes first).
const DOCUMENT_IDLE_MS = 60 * 1000;
const DOCUMENT_BUDGET = (Number(process.env.PDF_OPEN_DOCUMENTS_MB) || 512) * 1024 * 1024;

// Width and height from a PNG header, without decoding the image.
async function pngSize(filename) {
    const handle = await fs.promises.open(filename, 'r');
    try {
        const header = Buffer.alloc(24);
        const { bytesRead } = await handle.read(header, 0, 24, 0);
        if (bytesRead < 24 || !header.subarray(0, 8).equals(PNG_SIGNATURE) || header.toString('ascii', 12, 16) !== 'IHDR') return null;
        return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
    } finally {
        await handle.close();
    }
}

function isNativeProse(text) {
    if (text.includes('�')) return false;
    const words = text.match(/[\p{L}]{2,}(?:['’-][\p{L}]+)*/gu) || [];
    const letters = words.reduce((count, word) => count + word.length, 0);
    const characters = (text.match(/[\p{L}\p{N}]/gu) || []).length;
    // Plot labels and isolated mathematical glyphs are not a readable text layer.
    return letters >= characters * 0.7 &&
        (letters >= 200 || words.length >= 8 && letters >= 40 ||
            words.length >= 2 && letters >= 8 && /[.!?。！？]\s*$/u.test(text));
}

function createPdfText(uploadsDirectory) {
    const uploadsRoot = path.resolve(uploadsDirectory);
    const pdfCacheRoot = path.join(uploadsRoot, 'pdf');

    let shuttingDown = false;
    const inFlightPages = new Map();
    const generations = new Map();
    const descriptors = new Map();
    const describing = new Map();

    function resolvePdfPath(pdfPath, bookId) {
        if (!isSafeBookId(bookId)) {
            throw httpError(400, 'Invalid book identifier.');
        }
        if (typeof pdfPath !== 'string' || !pdfPath.toLowerCase().endsWith('.pdf')) {
            throw httpError(415, 'This book is not a PDF.');
        }

        const resolvedPath = path.resolve(pdfPath);
        if (path.dirname(resolvedPath) !== uploadsRoot || path.basename(resolvedPath) !== path.basename(pdfPath)) {
            throw httpError(400, 'The PDF file path is outside the uploads directory.');
        }
        return resolvedPath;
    }

    async function getPdfStat(pdfPath) {
        let fileStat;
        try {
            fileStat = await fs.promises.lstat(pdfPath);
        } catch (error) {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
                throw httpError(404, 'The PDF file was not found.');
            }
            throw error;
        }
        if (!fileStat.isFile()) {
            throw httpError(400, 'The PDF path is not a regular file.');
        }

        return fileStat;
    }

    // Consecutive pages of a book reuse one parsed document instead of reading and
    // parsing the whole PDF for every page. Text extraction ('native') and whole-page
    // images ('render') keep their own PDF.js options, so each has its own document.
    const openDocuments = new Map();
    function documentKey(kind, bookId, version) {
        return `${kind}:${bookId}:${version}`;
    }
    function destroyDocument(entry) {
        entry.ready.then(() => entry.task.destroy(), () => entry.task?.destroy()).catch(() => {});
    }
    // A closed document takes no new pages; pages still using it finish first.
    function closeDocument(key, entry) {
        clearTimeout(entry.timer);
        if (openDocuments.get(key) === entry) openDocuments.delete(key);
        if (!entry.users) destroyDocument(entry);
    }
    function closeBookDocuments(bookId) {
        for (const [key, entry] of openDocuments) {
            if (key.split(':')[1] === bookId) closeDocument(key, entry);
        }
    }
    function useDocument(kind, bookId, pdfPath, fileStat, options) {
        const key = documentKey(kind, bookId, sourceVersion(fileStat));
        let entry = openDocuments.get(key);
        if (!entry) {
            // A changed file replaces the book's previous document.
            for (const [other, value] of openDocuments) {
                if (other.startsWith(`${kind}:${bookId}:`)) closeDocument(other, value);
            }
            entry = { users: 0, timer: null, task: null, bytes: fileStat.size, pageRefs: new Map() };
            let open = entry.bytes;
            for (const value of openDocuments.values()) open += value.bytes;
            for (const [other, value] of openDocuments) {
                if (open <= DOCUMENT_BUDGET) break;
                if (value.users) continue;
                open -= value.bytes;
                closeDocument(other, value);
            }
            entry.ready = (async () => {
                const pdfjs = await loadPdfjs();
                const fileBytes = await fs.promises.readFile(pdfPath);
                entry.task = pdfjs.getDocument(pdfDocumentOptions(fileBytes, options, { transfer: true }));
                return entry.task.promise;
            })();
            entry.ready.catch(() => closeDocument(key, entry));
            openDocuments.set(key, entry);
        } else {
            openDocuments.delete(key);
            openDocuments.set(key, entry);
        }
        entry.users++;
        clearTimeout(entry.timer);
        let released = false;
        return {
            document: entry.ready,
            // Ref-counted page access prevents concurrent readers from calling cleanup() on a shared PDFPageProxy mid-read.
            async withPage(pageNumber, work) {
                const pdfDocument = await entry.ready;
                const count = (entry.pageRefs.get(pageNumber) || 0) + 1;
                entry.pageRefs.set(pageNumber, count);
                let sourcePage;
                try {
                    sourcePage = await pdfDocument.getPage(pageNumber);
                    return await work(sourcePage, pdfDocument);
                } finally {
                    const remaining = (entry.pageRefs.get(pageNumber) || 1) - 1;
                    if (remaining <= 0) {
                        entry.pageRefs.delete(pageNumber);
                        sourcePage?.cleanup();
                    } else {
                        entry.pageRefs.set(pageNumber, remaining);
                    }
                }
            },
            release() {
                if (released) return;
                released = true;
                if (--entry.users) return;
                if (openDocuments.get(key) !== entry) {
                    destroyDocument(entry);
                    return;
                }
                entry.timer = setTimeout(() => closeDocument(key, entry), DOCUMENT_IDLE_MS);
                entry.timer.unref?.();
            }
        };
    }

    function sourceVersion(fileStat) {
        return crypto.createHash('sha256').update(`${fileStat.size}:${fileStat.mtimeMs}`).digest('hex');
    }

    async function getSource({ bookId, pdfPath }) {
        const resolvedPdfPath = resolvePdfPath(pdfPath, bookId);
        const fileStat = await getPdfStat(resolvedPdfPath);
        return { pdfPath: resolvedPdfPath, sourceVersion: sourceVersion(fileStat) };
    }

    /** { totalPages, sourceVersion, textLayer: 'native' | 'scanned' }: whether the PDF has readable text of its own. */
    async function describePdf({ bookId, pdfPath }) {
        const resolvedPdfPath = resolvePdfPath(pdfPath, bookId);
        const fileStat = await getPdfStat(resolvedPdfPath);
        const version = sourceVersion(fileStat);
        const key = `${bookId}:${version}`;
        const descriptorPath = path.join(pdfCacheRoot, bookId, 'descriptor.json');
        const previous = descriptors.get(bookId);
        if (previous?.sourceVersion === version) return { ...previous };
        if (describing.has(key)) return { ...await describing.get(key) };
        // One description of a file at a time, from before the first wait: two requests for a book just opened passed
        // each other while the stored answer was looked for, and both read the whole book.
        const work = (async () => {
            try {
                const cached = JSON.parse(await fs.promises.readFile(descriptorPath, 'utf8'));
                if (cached.classifierVersion === CLASSIFIER_VERSION && cached.sourceVersion === version &&
                    Number.isSafeInteger(cached.totalPages) && cached.totalPages > 0 && ['native', 'scanned'].includes(cached.textLayer)) {
                    const { classifierVersion, ...descriptor } = cached;
                    descriptors.set(bookId, descriptor);
                    return descriptor;
                }
            } catch (_) {}
            const pdfjs = await loadPdfjs();
            const shared = useDocument('describe', bookId, resolvedPdfPath, fileStat, {});
            try {
                const document = await shared.document;
                const result = { totalPages: document.numPages, sourceVersion: version, textLayer: 'scanned' };
                // Covers/front matter cannot decide the book: inspect until readable native text is found.
                for (let number = 1; number <= document.numPages; number++) {
                    const hasNativeText = await shared.withPage(number, async sourcePage => {
                        const content = await sourcePage.getTextContent();
                        const blocks = nativeBlocks(content, sourcePage.getViewport({ scale: 1 }));
                        let hasNativeText = blocks.some(block => isNativeProse(block.text));
                        if (!hasNativeText && blocks.some(block =>
                            !block.text.includes('�') && /[\p{L}]{3,}/u.test(block.text))) {
                            const { OPS } = pdfjs;
                            const operators = await sourcePage.getOperatorList();
                            const graphics = new Set([
                                OPS.constructPath, OPS.rawFillPath, OPS.shadingFill,
                                OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill,
                                OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke,
                                OPS.paintImageXObject, OPS.paintImageXObjectRepeat,
                                OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup,
                                OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup,
                                OPS.paintImageMaskXObjectRepeat, OPS.paintSolidColorImageMask
                            ]);
                            // Sparse digital titles are still native text; plot labels
                            // beside raster/vector graphics are not a readable page body.
                            hasNativeText = !operators.fnArray.some(operation => graphics.has(operation));
                        }
                        return hasNativeText;
                    });
                    if (hasNativeText) {
                        result.textLayer = 'native';
                        break;
                    }
                }
                if (sourceVersion(await getPdfStat(resolvedPdfPath)) !== version) throw httpError(409, 'The PDF source changed.');
                descriptors.set(bookId, result);
                await writeAtomic(descriptorPath, JSON.stringify({ classifierVersion: CLASSIFIER_VERSION, ...result }), { mkdir: true });
                return result;
            } finally {
                shared.release();
            }
        })();
        describing.set(key, work);
        try { return { ...await work }; } finally {
            if (describing.get(key) === work) describing.delete(key);
        }
    }

    async function readNativePage({ bookId, pdfPath, page, fileStat, isCurrent }) {
        const version = sourceVersion(fileStat);
        const cacheDirectory = path.join(pdfCacheRoot, bookId);
        const cached = await readCachedPage(cacheDirectory, bookId, page, fileStat);
        if (!isCurrent()) throw httpError(409, 'The PDF book was deleted.');
        if (cached) {
            if (sourceVersion(await getPdfStat(pdfPath)) !== version) throw httpError(409, 'The PDF source changed.');
            if (!isCurrent()) throw httpError(409, 'The PDF book was deleted.');
            return cached;
        }
        const pdfjs = await loadPdfjs();
        const shared = useDocument('native', bookId, pdfPath, fileStat, { fontExtraProperties: true });
        const stagingDirectory = path.join(cacheDirectory, `.work-native-${crypto.randomUUID()}`);
        let canvas;
        try {
            const document = await shared.document;
            if (page > document.numPages) throw httpError(400, 'Invalid PDF page number.');
            return await shared.withPage(page, async sourcePage => {
                const unit = sourcePage.getViewport({ scale: 1 });
                const viewport = sourcePage.getViewport({ scale: Math.min(BASE_RENDER_SCALE, MAX_RENDER_DIMENSION / Math.max(unit.width, unit.height)) });
                const extracted = await extractNativePdfPage(sourcePage, document, {
                    OPS: pdfjs.OPS, viewport, createCanvas: canvasModule.createCanvas,
                    imageUrl: async (crop, index) => {
                        if (!isCurrent()) throw httpError(409, 'The PDF book was deleted.');
                        await fs.promises.mkdir(stagingDirectory, { recursive: true });
                        const url = `${pageAssetPrefix(bookId, page)}-region-${index}.png`;
                        await fs.promises.writeFile(path.join(stagingDirectory, path.basename(url)), crop.toBuffer('image/png'));
                        return url;
                    }
                });
                canvas = extracted.canvas;
                const blocks = extracted.blocks;
                if (!validBlocks(blocks, blocksText(blocks))) throw httpError(422, 'The native PDF layout is invalid.');
                if (!isCurrent()) throw httpError(409, 'The PDF book was deleted.');
                if (sourceVersion(await getPdfStat(pdfPath)) !== version) throw httpError(409, 'The PDF source changed.');
                await fs.promises.mkdir(cacheDirectory, { recursive: true });
                return await writeCache(cacheDirectory, {
                    page, text: blocksText(blocks), blocks, source: 'native', confidence: null,
                    engine: 'pdfjs', device: 'cpu', modelRevision: PDFJS_VERSION,
                    elapsedMs: 0, qualityLimits: [], metrics: {}, pipelineVersion: CACHE_VERSION,
                    width: Math.max(1, Math.ceil(viewport.width)), height: Math.max(1, Math.ceil(viewport.height)),
                    ...(canvas ? { imageUrl: pageImageUrl(bookId, page), imageBuffer: canvas.toBuffer('image/png') } : {})
                }, fileStat, { stagingDirectory, pdfPath, isCurrent });
            });
        } finally {
            if (canvas) { canvas.width = 0; canvas.height = 0; }
            shared.release();
            await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
        }
    }

    function pageCacheStem(pageNumber) {
        return `page-${pageNumber}-v${CACHE_VERSION}-native`;
    }

    function pageAssetPrefix(bookId, pageNumber) {
        return `/uploads/pdf/${bookId}/${pageCacheStem(pageNumber)}`;
    }

    function pageImageUrl(bookId, pageNumber) {
        return pageAssetPrefix(bookId, pageNumber) + '.png';
    }

    async function readCachedPage(cacheDirectory, bookId, pageNumber, fileStat) {
        const jsonPath = path.join(cacheDirectory, pageCacheStem(pageNumber) + '.json');
        const imagePath = path.join(cacheDirectory, pageCacheStem(pageNumber) + '.png');
        let cached;
        try {
            cached = JSON.parse(await fs.promises.readFile(jsonPath, 'utf8'));
            const hasImage = cached.blocks?.some(block => block.type === 'image');
            if (hasImage) {
                const imageStat = await fs.promises.lstat(imagePath);
                if (!imageStat.isFile() || imageStat.size === 0) return null;
            }
            if (cached.page !== pageNumber || cached.version !== CACHE_VERSION ||
                cached.nativeLayoutVersion !== NATIVE_LAYOUT_VERSION || cached.sourceVersion !== sourceVersion(fileStat) ||
                cached.pdfSize !== fileStat.size || cached.pdfMtimeMs !== fileStat.mtimeMs ||
                typeof cached.text !== 'string' || !validBlocks(cached.blocks, cached.text) || cached.source !== 'native' ||
                !Number.isInteger(cached.width) || cached.width < 1 ||
                !Number.isInteger(cached.height) || cached.height < 1 ||
                (hasImage ? cached.imageUrl !== pageImageUrl(bookId, pageNumber) : cached.imageUrl !== undefined) ||
                typeof cached.engine !== 'string' || typeof cached.device !== 'string' || typeof cached.modelRevision !== 'string') {
                return null;
            }
            for (const block of cached.blocks) {
                if (block.bbox.x1 > cached.width || block.bbox.y1 > cached.height) return null;
                if (block.backdrop) {
                    // A placed page's text-free source page (a crop of its own size).
                    if (!block.backdrop.imageUrl.startsWith(pageAssetPrefix(bookId, pageNumber) + '-region-')) return null;
                    const backdrop = await pngSize(path.join(cacheDirectory, path.basename(block.backdrop.imageUrl)));
                    if (backdrop?.width !== block.backdrop.width || backdrop?.height !== block.backdrop.height) return null;
                }
                if (block.type !== 'image') continue;
                const expectedPrefix = pageAssetPrefix(bookId, pageNumber) + '-region-';
                if (!block.imageUrl.startsWith(expectedPrefix) ||
                    block.width !== block.bbox.x1 - block.bbox.x0 ||
                    block.height !== block.bbox.y1 - block.bbox.y0) return null;
                const cropPath = path.join(cacheDirectory, path.basename(block.imageUrl));
                const cropStat = await fs.promises.lstat(cropPath);
                if (!cropStat.isFile() || cropStat.size === 0) return null;
                const crop = await pngSize(cropPath);
                if (crop?.width !== block.width || crop?.height !== block.height) return null;
            }
            return {
                page: pageNumber,
                text: cached.text,
                blocks: cached.blocks,
                source: cached.source,
                confidence: cached.confidence,
                engine: cached.engine,
                device: cached.device,
                modelRevision: cached.modelRevision,
                elapsedMs: cached.elapsedMs,
                qualityLimits: cached.qualityLimits,
                metrics: cached.metrics,
                pipelineVersion: CACHE_VERSION,
                imageUrl: cached.imageUrl,
                width: cached.width,
                height: cached.height
            };
        } catch (_) {
            return null;
        }
    }

    async function writeCache(cacheDirectory, pageResult, fileStat, { stagingDirectory, pdfPath, isCurrent = () => true } = {}) {
        const imagePath = path.join(cacheDirectory, pageCacheStem(pageResult.page) + '.png');
        const jsonPath = path.join(cacheDirectory, pageCacheStem(pageResult.page) + '.json');
        const suffix = `${process.pid}-${crypto.randomUUID()}`;
        const temporaryImagePath = `${imagePath}.${suffix}.tmp`;
        const temporaryJsonPath = `${jsonPath}.${suffix}.tmp`;
        const cacheRecord = {
            version: CACHE_VERSION,
            page: pageResult.page,
            text: pageResult.text,
            blocks: pageResult.blocks,
            source: pageResult.source,
            nativeLayoutVersion: NATIVE_LAYOUT_VERSION,
            confidence: pageResult.confidence,
            engine: pageResult.engine,
            device: pageResult.device,
            modelRevision: pageResult.modelRevision,
            elapsedMs: pageResult.elapsedMs,
            qualityLimits: pageResult.qualityLimits,
            metrics: pageResult.metrics,
            imageUrl: pageResult.imageUrl,
            width: pageResult.width,
            height: pageResult.height,
            sourceVersion: sourceVersion(fileStat),
            pdfSize: fileStat.size,
            pdfMtimeMs: fileStat.mtimeMs
        };
        try {
            if (pageResult.imageBuffer) await fs.promises.writeFile(temporaryImagePath, pageResult.imageBuffer);
            await fs.promises.writeFile(temporaryJsonPath, JSON.stringify(cacheRecord), 'utf8');
            if (!isCurrent()) throw httpError(409, 'The PDF book was deleted.');
            if (pdfPath) {
                const latest = fs.lstatSync(pdfPath);
                if (!latest.isFile() || sourceVersion(latest) !== sourceVersion(fileStat)) throw httpError(409, 'The PDF source changed during extraction.');
            }
            // Publish without yielding: an obsolete generation cannot overwrite a newer page.
            if (stagingDirectory) {
                for (const block of pageResult.blocks) {
                    const url = block.type === 'image' ? block.imageUrl : block.backdrop?.imageUrl;
                    if (url) fs.renameSync(path.join(stagingDirectory, path.basename(url)), path.join(cacheDirectory, path.basename(url)));
                }
            }
            if (pageResult.imageBuffer) fs.renameSync(temporaryImagePath, imagePath);
            fs.renameSync(temporaryJsonPath, jsonPath);
        } finally {
            await Promise.all([
                fs.promises.rm(temporaryImagePath, { force: true }),
                fs.promises.rm(temporaryJsonPath, { force: true })
            ]);
        }
        const { imageBuffer, ...response } = pageResult;
        return response;
    }

    /** One page's text, typography, figures and formulas from the PDF itself. */
    async function getPdfPage({ bookId, pdfPath, page, expectedSourceVersion }) {
        if (shuttingDown) throw httpError(503, 'PDF processing is shutting down.');
        if (!Number.isSafeInteger(page) || page < 1) throw httpError(400, 'Invalid page number.');
        const generation = generations.get(bookId) || 0;
        const isCurrent = () => (generations.get(bookId) || 0) === generation;
        const resolvedPdfPath = resolvePdfPath(pdfPath, bookId);
        const fileStat = await getPdfStat(resolvedPdfPath);
        if (expectedSourceVersion && sourceVersion(fileStat) !== expectedSourceVersion) throw httpError(409, 'The PDF source changed.');
        const key = `${bookId}:${page}:${sourceVersion(fileStat)}:${generation}`;
        const existing = inFlightPages.get(key);
        if (existing) return existing.promise;
        const entry = { promise: readNativePage({ bookId, pdfPath: resolvedPdfPath, page, fileStat, isCurrent }) };
        inFlightPages.set(key, entry);
        const clear = () => {
            if (inFlightPages.get(key) === entry) inFlightPages.delete(key);
        };
        entry.promise.then(clear, clear);
        return entry.promise;
    }

    /** The page from the cache, or null when it must be made (the server reads the cache on its main thread). */
    async function cachedPdfPage({ bookId, pdfPath, page }) {
        if (!Number.isSafeInteger(page) || page < 1) throw httpError(400, 'Invalid page number.');
        const resolvedPdfPath = resolvePdfPath(pdfPath, bookId);
        const fileStat = await getPdfStat(resolvedPdfPath);
        return readCachedPage(path.join(pdfCacheRoot, bookId), bookId, page, fileStat);
    }

    /** A page's PDF.js text items (book search), from the document the page text uses. */
    async function pageTextItems({ bookId, pdfPath, page, includeMetadata = false }) {
        const resolvedPdfPath = resolvePdfPath(pdfPath, bookId);
        const shared = useDocument('native', bookId, resolvedPdfPath, await getPdfStat(resolvedPdfPath), { fontExtraProperties: true });
        try {
            const pdfDocument = await shared.document;
            if (page === 0) {
                if (!includeMetadata) return { pages: pdfDocument.numPages };
                const [{ info }, outline] = await Promise.all([
                    pdfDocument.getMetadata().catch(() => ({ info: {} })),
                    pdfDocument.getOutline().catch(() => null)
                ]);
                return {
                    pages: pdfDocument.numPages,
                    metadata: { title: info.Title, author: info.Author, subject: info.Subject, keywords: info.Keywords },
                    headings: (outline || []).slice(0, 6).map(item => item.title)
                };
            }
            return await shared.withPage(page, async sourcePage => ({
                pages: pdfDocument.numPages,
                items: (await sourcePage.getTextContent()).items
            }));
        } finally {
            shared.release();
        }
    }

    /** A whole source page as a JPEG: an EPUB shows it where a page has no text. */
    async function renderPageImage({ bookId, pdfPath, page, maxDimension = 1800, quality = 82 }) {
        const resolvedPdfPath = resolvePdfPath(pdfPath, bookId);
        const shared = useDocument('render', bookId, resolvedPdfPath, await getPdfStat(resolvedPdfPath), { useSystemFonts: true });
        let canvas;
        try {
            const pdfDocument = await shared.document;
            if (!Number.isInteger(page) || page < 1 || page > pdfDocument.numPages) {
                throw httpError(400, `Invalid page number. The PDF has ${pdfDocument.numPages} pages.`);
            }
            return await shared.withPage(page, async sourcePage => {
                const unit = sourcePage.getViewport({ scale: 1 });
                const viewport = sourcePage.getViewport({ scale: Math.min(BASE_RENDER_SCALE, maxDimension / Math.max(unit.width, unit.height)) });
                canvas = canvasModule.createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
                const context = canvas.getContext('2d');
                context.fillStyle = '#ffffff';
                context.fillRect(0, 0, canvas.width, canvas.height);
                await sourcePage.render({ canvasContext: context, viewport }).promise;
                return { image: await canvas.encode('jpeg', quality), width: canvas.width, height: canvas.height };
            });
        } catch (error) {
            if (Number.isInteger(error.statusCode)) throw error;
            throw httpError(422, `Unable to render the PDF page: ${error.message || String(error)}`);
        } finally {
            if (canvas) { canvas.width = 0; canvas.height = 0; }
            shared.release();
        }
    }

    /** Every page in order (book search): onPage(page, pageCount, read), where read() gives the page's PDF.js text
     *  items (a page already known need not be read). The document is the one the page text uses. Stops on abort. */
    async function eachPageText({ bookId, pdfPath, signal, onPage }) {
        const resolvedPdfPath = resolvePdfPath(pdfPath, bookId);
        const shared = useDocument('native', bookId, resolvedPdfPath, await getPdfStat(resolvedPdfPath), { fontExtraProperties: true });
        try {
            const pdfDocument = await shared.document;
            for (let page = 1; page <= pdfDocument.numPages && !signal?.aborted; page++) {
                await onPage(page, pdfDocument.numPages, () =>
                    shared.withPage(page, async sourcePage => (await sourcePage.getTextContent()).items));
            }
        } finally {
            shared.release();
        }
    }

    /** Forget a book's page cache (the book was deleted or its file was rewritten). */
    function deleteBookCache(bookId) {
        if (!isSafeBookId(bookId)) {
            return Promise.reject(httpError(400, 'Invalid book identifier.'));
        }
        generations.set(bookId, (generations.get(bookId) || 0) + 1);
        descriptors.delete(bookId);
        closeBookDocuments(bookId);
        const cacheDirectory = path.join(pdfCacheRoot, bookId);
        const pending = [...inFlightPages].filter(([key]) => key.startsWith(`${bookId}:`)).map(([, entry]) => entry.promise);
        return Promise.allSettled(pending).then(() => fs.promises.rm(cacheDirectory, { recursive: true, force: true }));
    }

    async function shutdown() {
        shuttingDown = true;
        await Promise.allSettled([...inFlightPages.values()].map(entry => entry.promise));
        for (const [key, entry] of openDocuments) closeDocument(key, entry);
    }

    return { getPdfPage, cachedPdfPage, pageTextItems, getSource, describePdf, renderPageImage, eachPageText, deleteBookCache, shutdown,
        cacheDirectory: bookId => path.join(pdfCacheRoot, bookId), pipelineVersion: CACHE_VERSION, nativeLayoutVersion: NATIVE_LAYOUT_VERSION };
}

module.exports = createPdfText;
