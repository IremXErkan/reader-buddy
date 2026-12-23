'use strict';
// Removes outdated text-layer PDF editions (pipelineVersion < current PIPELINE_VERSION),
// their derived EPUBs, page/layout caches, stale plan files, and queued jobs across every
// account in a DATA_DIR, while keeping original uploaded PDFs, covers, reading positions,
// and bookmarks untouched.
const fs = require('node:fs');
const path = require('node:path');
const { openLibraryStore, backup } = require('./library-store');
const { isSafeBookId } = require('./src/utils/http-error');
const { writeAtomicSync } = require('./src/utils/atomic-file');
const { pathBytes } = require('./src/utils/disk-usage');
const { PIPELINE_VERSION } = require('./text-layer/pipeline.mjs');

function safeUploadPath(uploadsDir, fileName) {
    if (!fileName || typeof fileName !== 'string') return null;
    const base = path.basename(fileName);
    if (!base || base !== fileName || base === '.' || base === '..') return null;
    return path.join(uploadsDir, base);
}

async function purgeOldTextLayers(dataDir, { dryRun = false, minPipelineVersion = null } = {}) {
    const resolvedDir = path.resolve(dataDir);
    const dbPath = path.join(resolvedDir, 'reader.db');
    if (!fs.existsSync(dbPath)) {
        throw new Error(`reader.db bulunamadı: ${dbPath}`);
    }
    const pipelineVersion = minPipelineVersion ?? PIPELINE_VERSION;

    const uploadsDir = path.join(resolvedDir, 'uploads');
    const pdfCacheRoot = path.join(uploadsDir, 'pdf');
    const layoutCacheRoot = path.join(resolvedDir, 'layout-cache');
    const jobsPath = path.join(resolvedDir, 'text-layer-jobs.json');

    const { db, books } = openLibraryStore(resolvedDir);
    try {
        const outdatedTextLayers = [];
        const derivedEpubs = [];
        const sourceIds = new Set();
        const accounts = new Set();
        const keptTextLayers = [];

        for (const edition of books.withKind('text-layer')) {
            const ver = Number(edition.textLayer?.pipelineVersion);
            if (Number.isFinite(ver) && ver >= pipelineVersion) {
                keptTextLayers.push(edition);
                continue;
            }
            outdatedTextLayers.push(edition);
            accounts.add(edition.userId || '__ownerless__');
            if (edition.editionOf && isSafeBookId(edition.editionOf)) {
                sourceIds.add(edition.editionOf);
                for (const sibling of books.editions(edition.editionOf)) {
                    if (sibling.editionKind === 'epub' && !derivedEpubs.some(item => item.id === sibling.id)) {
                        derivedEpubs.push(sibling);
                    }
                }
            }
        }

        // Also locate orphaned or stale text-layer-plans.json files under uploads/pdf/<bookId>/.
        const stalePlanFiles = new Set();
        for (const sourceId of sourceIds) {
            const planFile = path.join(pdfCacheRoot, sourceId, 'text-layer-plans.json');
            if (fs.existsSync(planFile)) stalePlanFiles.add(planFile);
        }
        try {
            for (const entry of await fs.promises.readdir(pdfCacheRoot, { withFileTypes: true })) {
                if (!entry.isDirectory() || !isSafeBookId(entry.name)) continue;
                const planFile = path.join(pdfCacheRoot, entry.name, 'text-layer-plans.json');
                if (!fs.existsSync(planFile)) continue;
                try {
                    const parsed = JSON.parse(await fs.promises.readFile(planFile, 'utf8'));
                    const ver = Number(parsed?.pipelineVersion);
                    if (!Number.isFinite(ver) || ver < pipelineVersion) {
                        stalePlanFiles.add(planFile);
                        sourceIds.add(entry.name);
                    }
                } catch {
                    stalePlanFiles.add(planFile);
                    sourceIds.add(entry.name);
                }
            }
        } catch { /* uploads/pdf may not exist yet. */ }

        const editionsToDelete = [...outdatedTextLayers, ...derivedEpubs];
        const deletePaths = new Set();
        for (const edition of editionsToDelete) {
            const filePath = safeUploadPath(uploadsDir, edition.fileName);
            if (filePath && fs.existsSync(filePath)) deletePaths.add(filePath);
            if (isSafeBookId(edition.id)) {
                const pdfCache = path.join(pdfCacheRoot, edition.id);
                if (fs.existsSync(pdfCache)) deletePaths.add(pdfCache);
                const layoutCache = path.join(layoutCacheRoot, edition.id);
                if (fs.existsSync(layoutCache)) deletePaths.add(layoutCache);
            }
        }
        for (const planFile of stalePlanFiles) deletePaths.add(planFile);

        let freedBytes = 0;
        for (const target of deletePaths) freedBytes += await pathBytes(target);

        let jobsRemoved = 0;
        let nextJobsState = null;
        if (sourceIds.size > 0 && fs.existsSync(jobsPath)) {
            try {
                const stored = JSON.parse(await fs.promises.readFile(jobsPath, 'utf8'));
                if (Array.isArray(stored?.jobs)) {
                    const keptJobs = stored.jobs.filter(job => !sourceIds.has(job.bookId));
                    jobsRemoved += stored.jobs.length - keptJobs.length;
                    if (jobsRemoved > 0) nextJobsState = { ...stored, jobs: keptJobs };
                }
            } catch { /* Leave unreadable job file untouched. */ }
        }
        let dbJobIds = [];
        if (sourceIds.size > 0) {
            try {
                const rows = db.prepare('SELECT id, book_id FROM text_layer_jobs').all();
                dbJobIds = rows.filter(r => sourceIds.has(r.book_id)).map(r => r.id);
                jobsRemoved += dbJobIds.length;
            } catch { /* Older DB without text_layer_jobs table. */ }
        }

        if (!dryRun) {
            for (const edition of editionsToDelete) books.remove(edition);
            books.flush();
            for (const target of deletePaths) {
                await fs.promises.rm(target, { recursive: true, force: true });
            }
            if (nextJobsState) {
                writeAtomicSync(jobsPath, JSON.stringify(nextJobsState, null, 2));
            }
            if (dbJobIds.length) {
                const delJob = db.prepare('DELETE FROM text_layer_jobs WHERE id = ?');
                for (const id of dbJobIds) delJob.run(id);
            }
        }

        return {
            dataDir: resolvedDir,
            dryRun,
            pipelineVersion,
            accountsAffected: accounts.size,
            outdatedTextLayers: outdatedTextLayers.map(e => ({
                id: e.id,
                sourceId: e.editionOf,
                userId: e.userId || null,
                title: e.title,
                pipelineVersion: e.textLayer?.pipelineVersion ?? null
            })),
            derivedEpubs: derivedEpubs.map(e => ({ id: e.id, sourceId: e.editionOf, title: e.title })),
            keptTextLayers: keptTextLayers.length,
            stalePlanFiles: stalePlanFiles.size,
            jobsRemoved,
            freedBytes
        };
    } finally {
        books.flush();
        db.close();
    }
}

module.exports = { purgeOldTextLayers };

if (require.main === module) {
    const args = process.argv.slice(2);
    const flags = new Set(args.filter(arg => arg.startsWith('--')));
    const positional = args.filter(arg => !arg.startsWith('--'));
    const dataDir = positional[0];
    if (!dataDir || flags.has('--help') || flags.has('-h')) {
        console.error('Kullanım: node local/purge-old-text-layers.js <DATA_DIR> [--dry-run] [--no-backup]');
        process.exit(dataDir ? 0 : 2);
    }
    const dryRun = flags.has('--dry-run');
    const skipBackup = flags.has('--no-backup');
    (async () => {
        const resolved = path.resolve(dataDir);
        let backupPath = null;
        if (!dryRun && !skipBackup && fs.existsSync(path.join(resolved, 'reader.db'))) {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            backupPath = path.join(resolved, `reader.db.before-purge-${stamp}.bak`);
            backup(resolved, backupPath);
        }
        const report = await purgeOldTextLayers(resolved, { dryRun });
        const mb = (report.freedBytes / (1024 * 1024)).toFixed(2);
        console.log(dryRun ? '--- ÖN İZLEME (--dry-run, hiçbir şey silinmedi) ---' : '--- ESKİ OCR METİN BELGELERİ TEMİZLENDİ ---');
        if (backupPath) console.log(`Yedek: ${backupPath}`);
        console.log(`Veri klasörü          : ${report.dataDir}`);
        console.log(`Güncel hat sürümü     : Hat ${report.pipelineVersion}`);
        console.log(`Etkilenen hesap       : ${report.accountsAffected}`);
        console.log(`Silinen eski metin PDF: ${report.outdatedTextLayers.length} (güncel korunan: ${report.keptTextLayers})`);
        console.log(`Silinen türetilmiş EPUB: ${report.derivedEpubs.length}`);
        console.log(`Silinen eski plan     : ${report.stalePlanFiles}`);
        console.log(`Temizlenen kuyruk işi : ${report.jobsRemoved}`);
        console.log(`Açılacak/açılan alan  : ${mb} MB`);
        for (const item of report.outdatedTextLayers) {
            console.log(`  - [Hat ${item.pipelineVersion ?? '?'}] ${item.title} (${item.id})`);
        }
    })().catch(error => {
        console.error(error.message || error);
        process.exit(1);
    });
}
