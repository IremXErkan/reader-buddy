'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');

const { loadConfig } = require('./config/env');
const { openDatabase } = require('./config/database');
const { createBookStore } = require('./models/book.model');
const { createLibraryShelves } = require('./models/library-shelf.model');
const { createBookNotes } = require('./models/book-note.model');
const createAccounts = require('./models/account.model');
const createTextLayerJobs = require('./models/text-layer-job.model');

const { createAuth } = require('./middleware/auth.middleware');
const { createRateLimit } = require('./middleware/rate-limit.middleware');
const { apiJsonCompression } = require('./middleware/compression.middleware');
const { createStaticAssets } = require('./middleware/static-assets');
const { sendError, notFoundHandler, errorHandler } = require('./middleware/error.middleware');

const { createDiskUsage } = require('./utils/disk-usage');
const { localeFromRequest, t } = require('./utils/locale');
const { isSafeBookId } = require('./utils/http-error');
const { createBookContentService } = require('./services/book-content.service');
const { createBookDeletionService } = require('./services/book-deletion.service');

const createPdfPool = require('../pdf-pool');
const { createPdfEpubs } = require('../pdf-epub');
const createLayoutQueue = require('../layout-queue');
const createTextLayerEditions = require('../text-layer-editions');
const createSpeech = require('../speech');
const { createBookSearch } = require('../book-search');
const { createAuthMiddleware, resolveProjectId, resolveFirebaseConfig } = require('../firebase-auth');

const { createBooksController } = require('./controllers/books.controller');
const { createContentController } = require('./controllers/content.controller');
const { createEditionsController } = require('./controllers/editions.controller');
const { createAccountController } = require('./controllers/account.controller');
const { createAdminController } = require('./controllers/admin.controller');
const { createSpeechSearchController } = require('./controllers/speech-search.controller');
const { createComputeController } = require('./controllers/compute.controller');

const { createBooksRouter } = require('./routes/books.routes');
const { createContentRouter } = require('./routes/content.routes');
const { createEditionsRouter } = require('./routes/editions.routes');
const { createAccountRouter } = require('./routes/account.routes');
const { createAdminRouter } = require('./routes/admin.routes');
const { createSpeechSearchRouter } = require('./routes/speech-search.routes');
const { createComputeRouter } = require('./routes/compute.routes');
const { createChatStore } = require('./models/chat.model');
const { createChatBooks } = require('./services/ai/books.service');
const { createChatAgent } = require('./services/ai/chat/chat-agent.service');
const { createCharacters } = require('./services/ai/characters/character.service');
const { createPortraits } = require('./services/ai/characters/portrait.service');
const { createCharacterModel } = require('./models/character.model');
const { createWikiModel } = require('./models/wiki.model');
const { createWikiPageModel } = require('./models/wiki-page.model');
const { createLibraryWiki } = require('./services/ai/wiki/library.service');
const { createWiki } = require('./services/ai/wiki/wiki.service');
const { createWikiPages } = require('./services/ai/wiki/wiki-pages.service');
const { createWikiRemarks } = require('./services/ai/wiki/wiki-remarks.service');
const { createLibraryShell } = require('./services/ai/terminal/library-shell.service');
const { createSeriesWikis } = require('./services/ai/wiki/series-wiki.service');
const { registerAiRoutes, accessPolicy: aiAccessPolicy } = require('./routes/ai.routes');

const SHARED_BROWSER_FILES = [
    'layout-bundle.js', 'book-resources.js', 'upload-queue.js',
    'pdf-outline.js', 'pdf-ranges.js', 'pdf-reader.js', 'pdf-viewer.js', 'pdf-layout-view.js', 'pdf-layout.css',
    'server-reader.js', 'pdf-layout-core.mjs', 'pdf-pagination.mjs', 'pdf-fonts.mjs', 'pdf-source-selection.mjs',
    'reader-link-history.js', 'reader-link-history.css', 'epub-pagination.js', 'reader-book-layout.js', 'epub-object-view.js',
    'page-turn.js', 'page-turn.css', 'reader-tts.js', 'reader-theme.css', 'reader-toc.js', 'reader-search.js',
    'reader-app.js', 'reader-chat.js', 'reader-character.js', 'reader-calls.js', 'reader-wiki.js', 'wiki-page.js', 'wiki-work.js', 'wiki-remark.js', 'wiki-concept-map.js', 'wiki-library.js', 'wiki-sources.js', 'wiki-links.js',
    'wiki-map.js', 'wiki-map-search.js', 'wiki-map-canvas.js', 'wiki-map-ties.js', 'wiki-filter.js', 'book-metadata.js', 'style.css', 'reader-position.js', 'reader-device.js',
    'reader-bookmark.js', 'reader-notes.js', 'reader-auth.js', 'pdf-math.js', 'reader-cloud-speech.js',
    'edge-speech.js', 'speech-client.js', 'text-layer-meta.mjs',
    'reader-book-edit.js', 'reader-library-cards.js', 'reader-text-menu.js', 'reader-confirm.js',
    'logo.svg', 'favicon.ico', 'apple-touch-icon.png'
];

function createApp(configOverrides = {}) {
    const config = { ...loadConfig(), ...configOverrides };
    fs.mkdirSync(config.uploadsDir, { recursive: true });
    fs.mkdirSync(config.coversDir, { recursive: true });

    const db = openDatabase(path.join(config.dataDir, 'reader.db'));
    const books = createBookStore(db);
    const accounts = createAccounts(db);

    let assetSecret = db.prepare('SELECT value FROM meta WHERE key = ?').get('asset-cookie-secret')?.value;
    if (!assetSecret) {
        assetSecret = crypto.randomBytes(32).toString('base64url');
        db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('asset-cookie-secret', assetSecret);
    }

    const auth = createAuth({
        mode: config.mode,
        accounts,
        firebaseAuth: createAuthMiddleware(),
        resolveProjectId,
        extensionOrigins: config.extensionOrigins,
        adminUids: config.adminUids,
        adminEmails: config.adminEmails,
        workerSecret: config.workerSecret,
        assetSecret
    });

    const limits = {
        speech: createRateLimit('speech', { perMinute: 60, burst: 20, concurrency: 8, queueSize: 24, queueTimeoutMs: 15_000 }),
        search: createRateLimit('search', { perMinute: 30, burst: 10, concurrency: 4, queueSize: 12, queueTimeoutMs: 10_000 }),
        upload: createRateLimit('upload', { perMinute: 30, burst: 30 }),
        libraryClassify: createRateLimit('library-classify', { perMinute: 60, burst: 40, concurrency: 3, queueSize: 6 }),
        textLayer: createRateLimit('text-layer', { perMinute: 20, burst: 10 }),
        epub: createRateLimit('epub', { perMinute: 12, burst: 6, concurrency: 2, queueSize: 6, queueTimeoutMs: 20_000 })
    };

    let shuttingDown = false;
    const pdfText = createPdfPool(config.uploadsDir);
    const pdfEpubs = createPdfEpubs({ pdfText, uploadsDir: config.uploadsDir });
    const layoutQueue = createLayoutQueue(config.layoutCacheDir, { uploadsDir: config.uploadsDir });
    const bookContent = createBookContentService({
        uploadsDir: config.uploadsDir,
        pdfText,
        layoutQueue,
        isStopping: () => shuttingDown
    });
    const diskUsage = createDiskUsage({
        uploadsDir: config.uploadsDir,
        coversDir: config.coversDir,
        layoutCacheDir: config.layoutCacheDir,
        getBookArchivePath: bookContent.getBookArchivePath
    });

    const recordUsage = db.prepare(`INSERT INTO text_layer_usage (user_id, month, tier, mode, pages) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (user_id, month, tier, mode) DO UPDATE SET pages = pages + excluded.pages`);
    const textLayerJobs = createTextLayerJobs(db, {
        leaseSeconds: config.ocrLeaseSeconds,
        maxPendingPages: config.maxPendingPages,
        legacyJsonPath: path.join(config.dataDir, 'text-layer-jobs.json'),
        onCompleted: (job, owner) => recordUsage.run(
            owner || books.get(job.bookId)?.userId || '',
            new Date().toISOString().slice(0, 7),
            job.tier,
            job.mode,
            job.pages.length
        )
    });
    for (const bookId of textLayerJobs.books()) {
        if (!books.get(bookId)) textLayerJobs.deleteBook(bookId);
    }

    const textLayers = createTextLayerEditions({
        books,
        uploadsDir: config.uploadsDir,
        pdfText,
        jobs: textLayerJobs,
        mode: config.mode,
        pdfPathFor: bookContent.pdfPathFor,
        workerSecret: config.workerSecret
    });
    const speech = createSpeech({ enabled: config.speechEnabled });
    const bookSearch = createBookSearch({
        pdfText,
        pdfPathFor: bookContent.pdfPathFor,
        archivePathFor: bookContent.getBookArchivePath
    });

    let ai = null, libraryShell = null;
    const refreshShell = uid => void libraryShell?.refresh(uid).catch(error => console.warn('[workspace]', error.message));
    const { deleteBookRecord } = createBookDeletionService({
        books,
        bookSearch,
        textLayers,
        layoutQueue,
        bookContent,
        pdfText,
        diskUsage,
        onBookDeleted: book => { refreshShell(book.userId); ai?.onBookDeleted?.(book.userId, book.id); }
    });

    const app = express();
    app.set('trust proxy', 'loopback');

    // Extension speech CORS (strictly for configured extension origins).
    app.use('/api/speech', (req, res, next) => {
        const origin = req.get('Origin');
        if (origin && config.extensionOrigins.includes(origin)) {
            res.set('Access-Control-Allow-Origin', origin);
            res.set('Vary', 'Origin');
            if (req.method === 'OPTIONS') {
                res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
                res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
                return res.sendStatus(204);
            }
        }
        next();
    });

    app.use('/api/compute', auth.requireWorker, express.json({ limit: '64mb' }));
    app.use(express.json({ limit: '1mb' }));
    app.use('/api', apiJsonCompression, localeFromRequest);

    // Public static frontend assets (serves built React frontend/dist/ via immutable versioned build folder).
    const staticAssets = createStaticAssets({
        localDir: config.localDir,
        frontendDistDir: config.frontendDistDir,
        sharedDir: config.sharedDir,
        sharedFiles: SHARED_BROWSER_FILES
    });
    app.use(staticAssets.router);

    // In-memory async build of the browser extension archive (never mutates extension/core/ at runtime).
    let extensionZip = null;
    app.get('/reader-extension.zip', async (req, res) => {
        try {
            extensionZip ||= import('../../extension/build.mjs').then(async ({ buildExtensionZipAsync }) => {
                const data = await buildExtensionZipAsync();
                return { data, etag: `"${crypto.createHash('sha256').update(data).digest('hex').slice(0, 32)}"` };
            });
            const { data, etag } = await extensionZip;
            res.set({
                'Content-Type': 'application/zip',
                'Content-Disposition': 'attachment; filename="reader-extension.zip"',
                'Cache-Control': 'no-cache',
                ETag: etag
            });
            if (req.headers['if-none-match'] === etag) return res.status(304).end();
            return res.send(data);
        } catch (error) {
            extensionZip = null;
            console.error('Extension zip:', error);
            return res.status(500).json({ error: t('server.noExtension') });
        }
    });

    const serveSpaEntry = (req, res, next) => {
        req.url = '/index.html';
        return staticAssets.router(req, res, next);
    };
    app.get(['/wiki', '/notes', '/calls'], serveSpaEntry);
    app.get('/book/:id', (req, res, next) => {
        if (!isSafeBookId(req.params.id) || !req.params.id.startsWith('book_') || req.params.id.length <= 5) {
            return res.status(404).json({ error: t('server.noBookPath') });
        }
        return serveSpaEntry(req, res, next);
    });

    if (config.mode === 'local') {
        app.use('/uploads', express.static(config.uploadsDir, { dotfiles: 'deny', index: false }));
    }

    const canUseAI = config.aiEnabled
        ? aiAccessPolicy({ mode: config.mode, origin: config.aiOrigin, accountsDisabled: auth.accountsDisabled })
        : null;

    app.get('/api/runtime-config', (req, res) => res.json({
        mode: config.mode,
        pipelineVersion: pdfText.pipelineVersion,
        ...(canUseAI?.(req) ? { personalAI: true } : {}),
        speech: config.speechEnabled,
        authEnabled: process.env.DISABLE_AUTH !== 'true' && (config.mode === 'vps' || Boolean(resolveProjectId()))
    }));

    app.get('/api/firebase-config', (req, res) => {
        if (process.env.DISABLE_AUTH === 'true') return res.json({ configured: false });
        return res.json(resolveFirebaseConfig() || { configured: false });
    });

    // Mount AI MVC services, controllers, and RESTful routes.
    if (config.aiEnabled) {
        const chatStore = createChatStore(db);
        const chatBooks = createChatBooks({
            books,
            pdfText,
            pdfPathFor: bookContent.pdfPathFor,
            archivePathFor: bookContent.getBookArchivePath,
            textLayers
        });
        libraryShell = createLibraryShell({ chatBooks, dataDir: config.dataDir });
        const portraits = createPortraits();
        const characters = createCharacters({
            books,
            wikiModel: createWikiModel(db),
            pageModel: createWikiPageModel(db),
            model: createCharacterModel(db),
            portraits
        });
        const chatAgent = createChatAgent({ chatStore, chatBooks, characters });
        const library = createLibraryWiki({
            db,
            books,
            pdfText,
            pdfPathFor: bookContent.pdfPathFor,
            archivePathFor: bookContent.getBookArchivePath,
            textLayers,
            textLayerJobs,
            dataDir: config.dataDir,
            libraryShell
        });
        const wiki = createWiki({
            db,
            books,
            pdfText,
            pdfPathFor: bookContent.pdfPathFor,
            chatBooks,
            libraryShell
        });
        const seriesWikis = createSeriesWikis({ db, books });
        const wikiPages = createWikiPages({ db, books, chatBooks, seriesWikis });
        ai = registerAiRoutes(app, {
            DATA_DIR: config.dataDir,
            requireAuth: auth.requireAuth,
            books,
            sendError,
            canUse: canUseAI,
            chatStore,
            chatBooks,
            chatAgent,
            characters,
            library,
            wiki,
            seriesWikis,
            wikiPages,
            wikiRemarks: createWikiRemarks({ db, books, chatBooks, library, wikiPages, libraryShell }),
            portraits,
            libraryShell
        });
    }

    // Mount core MVC controllers & RESTful routers.
    const libraryShelves = createLibraryShelves(db);
    const bookNotes = createBookNotes(db);
    const booksController = createBooksController({
        db, books, accounts, libraryShelves, bookNotes, uploadsDir: config.uploadsDir, coversDir: config.coversDir, bookContent, deleteBookRecord,
        onBookAdded: req => { if (canUseAI?.(req)) refreshShell(req.user.uid); }
    });
    const contentController = createContentController({ books, bookContent, pdfText, layoutQueue });
    const editionsController = createEditionsController({
        books, textLayers, pdfEpubs, bookContent, deleteBookRecord, uploadsDir: config.uploadsDir
    });
    const accountController = createAccountController({ assetCookie: auth.assetCookie });
    const adminController = createAdminController({
        mode: config.mode,
        dataDir: config.dataDir,
        books,
        accounts,
        libraryShelves,
        bookNotes,
        textLayerJobs,
        workerEnabled: config.workerSecret.length >= 32,
        isAdmin: auth.isAdmin,
        deleteBookRecord,
        diskUsage,
        ai
    });
    const speechSearchController = createSpeechSearchController({ books, speech, bookSearch });
    const computeController = createComputeController({
        books, textLayerJobs, textLayers, pdfPathFor: bookContent.pdfPathFor
    });

    app.use(createBooksRouter({ mode: config.mode, uploadsDir: config.uploadsDir, maxUploadMb: config.maxUploadMb, auth, limits, controller: booksController }));
    app.use(createContentRouter({ auth, controller: contentController }));
    app.use(createEditionsRouter({ auth, limits, controller: editionsController }));
    app.use(createAccountRouter({ auth, controller: accountController }));
    app.use(createAdminRouter({ auth, controller: adminController }));
    app.use(createSpeechSearchRouter({ auth, limits, controller: speechSearchController }));
    app.use(createComputeRouter({ controller: computeController }));

    app.get('/api/books/:id/*', (req, res) => res.status(404).json({ error: t('server.noApiPath') }));
    app.use(notFoundHandler);
    app.use(errorHandler);

    async function shutdown() {
        if (shuttingDown) return;
        shuttingDown = true;
        speech.stop();
        bookContent.epubArchives.closeAll();
        await Promise.all([
            Promise.resolve().then(() => ai?.stop()).catch(error => console.error('AI shutdown error:', error)),
            textLayers.stop().catch(error => console.error('Text-layer shutdown error:', error)),
            layoutQueue.shutdown().catch(error => console.error('Layout queue shutdown error:', error)),
            pdfText.shutdown().catch(error => console.error('PDF text shutdown error:', error))
        ]);
        try { books.flush(); } catch (error) { console.error('Books flush error:', error); }
        try { db.close(); } catch (error) { console.error('Database close error:', error); }
    }

    return {
        app,
        config,
        db,
        books,
        textLayerJobs,
        textLayers,
        wake: () => textLayers.wake(),
        shutdown
    };
}

module.exports = { createApp, SHARED_BROWSER_FILES };
