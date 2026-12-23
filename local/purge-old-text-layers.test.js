'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openLibraryStore } = require('./library-store');
const { purgeOldTextLayers } = require('./purge-old-text-layers');

test('purgeOldTextLayers removes pre-current text-layer editions, derived EPUBs, caches, plans and jobs while preserving sources and current editions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-purge-test-'));
    try {
        const uploads = path.join(dir, 'uploads');
        const pdfCache = path.join(uploads, 'pdf');
        const layoutCache = path.join(dir, 'layout-cache');
        fs.mkdirSync(pdfCache, { recursive: true });
        fs.mkdirSync(layoutCache, { recursive: true });

        const { db, books } = openLibraryStore(dir);
        // Account A: source PDF + outdated Hat 18 text-layer + derived EPUB.
        books.add({
            id: 'book_old_src', userId: 'user_a', title: 'Old Scan', fileName: 'book_old_src.pdf',
            bookUrl: '/uploads/book_old_src.pdf', coverUrl: '/uploads/old_cover.jpg',
            progress: 42, bookmark: { excerpt: 'keep me' }
        });
        books.add({
            id: 'book_old_src_text_1111aaaa', userId: 'user_a', title: 'Old Scan (Metinli PDF)',
            fileName: 'book_old_src_text_1111aaaa_text.pdf', bookUrl: '/uploads/book_old_src_text_1111aaaa_text.pdf',
            editionOf: 'book_old_src', editionKind: 'text-layer',
            textLayer: { pipelineVersion: 18, pages: 5 }
        });
        books.add({
            id: 'book_old_src_epub_2222bbbb', userId: 'user_a', title: 'Old Scan (EPUB)',
            fileName: 'book_old_src_epub_2222bbbb.epub', bookUrl: '/uploads/book_old_src_epub_2222bbbb.epub',
            editionOf: 'book_old_src', editionKind: 'epub'
        });
        // Account B: source PDF + up-to-date Hat 25 text-layer + derived EPUB.
        books.add({
            id: 'book_new_src', userId: 'user_b', title: 'New Scan', fileName: 'book_new_src.pdf',
            bookUrl: '/uploads/book_new_src.pdf', coverUrl: null, progress: 10
        });
        books.add({
            id: 'book_new_src_text_3333cccc', userId: 'user_b', title: 'New Scan (Metinli PDF)',
            fileName: 'book_new_src_text_3333cccc_text.pdf', bookUrl: '/uploads/book_new_src_text_3333cccc_text.pdf',
            editionOf: 'book_new_src', editionKind: 'text-layer',
            textLayer: { pipelineVersion: 25, pages: 4 }
        });
        books.add({
            id: 'book_new_src_epub_4444dddd', userId: 'user_b', title: 'New Scan (EPUB)',
            fileName: 'book_new_src_epub_4444dddd.epub', bookUrl: '/uploads/book_new_src_epub_4444dddd.epub',
            editionOf: 'book_new_src', editionKind: 'epub'
        });
        books.flush();
        db.close();

        // Write files, caches, plan stores and queued jobs.
        fs.writeFileSync(path.join(uploads, 'book_old_src.pdf'), 'source-pdf-bytes');
        fs.writeFileSync(path.join(uploads, 'old_cover.jpg'), 'cover-bytes');
        fs.writeFileSync(path.join(uploads, 'book_old_src_text_1111aaaa_text.pdf'), 'old-text-pdf');
        fs.writeFileSync(path.join(uploads, 'book_old_src_epub_2222bbbb.epub'), 'old-epub');
        fs.writeFileSync(path.join(uploads, 'book_new_src.pdf'), 'new-source-pdf');
        fs.writeFileSync(path.join(uploads, 'book_new_src_text_3333cccc_text.pdf'), 'new-text-pdf');
        fs.writeFileSync(path.join(uploads, 'book_new_src_epub_4444dddd.epub'), 'new-epub');

        fs.mkdirSync(path.join(pdfCache, 'book_old_src'), { recursive: true });
        fs.writeFileSync(path.join(pdfCache, 'book_old_src', 'text-layer-plans.json'), JSON.stringify({ version: 1, pipelineVersion: 18, pages: {} }));
        fs.mkdirSync(path.join(pdfCache, 'book_old_src_text_1111aaaa'), { recursive: true });
        fs.writeFileSync(path.join(pdfCache, 'book_old_src_text_1111aaaa', 'page-1.json'), '{}');
        fs.mkdirSync(path.join(layoutCache, 'book_old_src_epub_2222bbbb'), { recursive: true });
        fs.writeFileSync(path.join(layoutCache, 'book_old_src_epub_2222bbbb', 'layout.zip'), 'zip');

        fs.mkdirSync(path.join(pdfCache, 'book_new_src'), { recursive: true });
        fs.writeFileSync(path.join(pdfCache, 'book_new_src', 'text-layer-plans.json'), JSON.stringify({ version: 1, pipelineVersion: 25, pages: {} }));
        fs.mkdirSync(path.join(pdfCache, 'book_new_src_text_3333cccc'), { recursive: true });
        fs.writeFileSync(path.join(pdfCache, 'book_new_src_text_3333cccc', 'page-1.json'), '{}');

        fs.writeFileSync(path.join(dir, 'text-layer-jobs.json'), JSON.stringify({
            version: 2,
            jobs: [
                { id: 'j1', bookId: 'book_old_src', status: 'completed' },
                { id: 'j2', bookId: 'book_new_src', status: 'completed' }
            ]
        }));

        // Dry run must report accurately without deleting anything.
        const preview = await purgeOldTextLayers(dir, { dryRun: true, minPipelineVersion: 25 });
        assert.equal(preview.accountsAffected, 1);
        assert.equal(preview.outdatedTextLayers.length, 1);
        assert.equal(preview.derivedEpubs.length, 1);
        assert.equal(preview.keptTextLayers, 1);
        assert.equal(preview.stalePlanFiles, 1);
        assert.equal(preview.jobsRemoved, 1);
        assert.ok(preview.freedBytes > 0);
        assert.equal(fs.existsSync(path.join(uploads, 'book_old_src_text_1111aaaa_text.pdf')), true);

        // Actual purge removes only outdated artifacts.
        const result = await purgeOldTextLayers(dir, { dryRun: false, minPipelineVersion: 25 });
        assert.equal(result.outdatedTextLayers.length, 1);
        assert.equal(result.derivedEpubs.length, 1);

        // Outdated artifacts are gone.
        assert.equal(fs.existsSync(path.join(uploads, 'book_old_src_text_1111aaaa_text.pdf')), false);
        assert.equal(fs.existsSync(path.join(uploads, 'book_old_src_epub_2222bbbb.epub')), false);
        assert.equal(fs.existsSync(path.join(pdfCache, 'book_old_src', 'text-layer-plans.json')), false);
        assert.equal(fs.existsSync(path.join(pdfCache, 'book_old_src_text_1111aaaa')), false);
        assert.equal(fs.existsSync(path.join(layoutCache, 'book_old_src_epub_2222bbbb')), false);

        // Source PDF, cover, reading progress, bookmark, and up-to-date Hat 25 edition remain intact.
        assert.equal(fs.existsSync(path.join(uploads, 'book_old_src.pdf')), true);
        assert.equal(fs.existsSync(path.join(uploads, 'old_cover.jpg')), true);
        assert.equal(fs.existsSync(path.join(uploads, 'book_new_src_text_3333cccc_text.pdf')), true);
        assert.equal(fs.existsSync(path.join(uploads, 'book_new_src_epub_4444dddd.epub')), true);
        assert.equal(fs.existsSync(path.join(pdfCache, 'book_new_src', 'text-layer-plans.json')), true);

        const afterJobs = JSON.parse(fs.readFileSync(path.join(dir, 'text-layer-jobs.json'), 'utf8'));
        assert.deepEqual(afterJobs.jobs.map(j => j.id), ['j2']);

        const reopened = openLibraryStore(dir);
        try {
            const oldSource = reopened.books.get('book_old_src');
            assert.equal(oldSource.progress, 42);
            assert.deepEqual(oldSource.bookmark, { excerpt: 'keep me' });
            assert.equal(reopened.books.get('book_old_src_text_1111aaaa'), null);
            assert.equal(reopened.books.get('book_old_src_epub_2222bbbb'), null);
            assert.ok(reopened.books.get('book_new_src_text_3333cccc'));
            assert.ok(reopened.books.get('book_new_src_epub_4444dddd'));
        } finally {
            reopened.db.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
