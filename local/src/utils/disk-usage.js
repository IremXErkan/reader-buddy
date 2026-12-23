'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isSafeBookId } = require('./http-error');

const NO_USAGE = Object.freeze({ file: 0, cover: 0, pdfCache: 0, layoutCache: 0, total: 0 });

async function pathBytes(target) {
    let stat;
    try { stat = await fs.promises.lstat(target); }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
    if (stat.isFile()) return stat.size;
    if (!stat.isDirectory()) return 0;
    let total = 0;
    for (const entry of await fs.promises.readdir(target)) total += await pathBytes(path.join(target, entry));
    return total;
}

function coverPathOf(book, coversDir) {
    return typeof book.coverUrl === 'string' && /^\/uploads\/covers\/[A-Za-z0-9_-]+_cover(?:_\d+)?\.jpg$/.test(book.coverUrl)
        ? path.join(coversDir, path.basename(book.coverUrl))
        : null;
}

function addUsage(total, usage) {
    return Object.fromEntries(Object.keys(NO_USAGE).map(key => [key, total[key] + (usage?.[key] || 0)]));
}

function createDiskUsage({ uploadsDir, coversDir, layoutCacheDir, getBookArchivePath }) {
    async function bookUsage(book) {
        const safe = isSafeBookId(book.id);
        const archive = getBookArchivePath(book);
        const cover = coverPathOf(book, coversDir);
        const [file, coverBytes, pdfCache, layoutCache] = await Promise.all([
            archive ? pathBytes(archive) : 0,
            cover ? pathBytes(cover) : 0,
            safe ? pathBytes(path.join(uploadsDir, 'pdf', book.id)) : 0,
            safe ? pathBytes(path.join(layoutCacheDir, book.id)) : 0
        ]);
        return { file, cover: coverBytes, pdfCache, layoutCache, total: file + coverBytes + pdfCache + layoutCache };
    }

    return {
        pathBytes,
        coverPathOf: book => coverPathOf(book, coversDir),
        bookUsage,
        addUsage,
        NO_USAGE
    };
}

module.exports = { pathBytes, coverPathOf, addUsage, NO_USAGE, createDiskUsage };
