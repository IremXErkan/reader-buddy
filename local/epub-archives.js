'use strict';

// Recently read EPUB/HTMLZ archives stay open with their entry directory (a bounded LRU: one file descriptor and
// ~100 bytes per entry each), so serving a chapter is a lookup and one read instead of opening the ZIP and walking
// its directory again. Opening reads the directory in one or two reads (yauzl alone reads it entry by entry: two
// small thread-pool reads per entry, which queued behind each other under load). A changed file (size, mtime,
// inode) is opened again; forget() closes a book's archive before its file is removed or replaced (Windows keeps
// an open file from being deleted). A closed archive finishes the reads already under way.

const fs = require('fs');
const util = require('util');
const { Readable } = require('stream');
const yauzl = require('yauzl');

// The ZIP's end (end-of-directory record, zip64 locator, central directory) is read once into memory; entry data and
// anything before that are read from the file.
function TailReader(fd, size, tail) {
    yauzl.RandomAccessReader.call(this);
    Object.assign(this, { fd, size, tail, tailStart: size - tail.length });
}
util.inherits(TailReader, yauzl.RandomAccessReader);
TailReader.prototype.read = function (buffer, offset, length, position, callback) {
    if (position >= this.tailStart && position + length <= this.size) {
        this.tail.copy(buffer, offset, position - this.tailStart, position - this.tailStart + length);
        // nextTick, not setImmediate: two reads per entry would each wait for a whole event-loop turn under load.
        return process.nextTick(callback);
    }
    fs.read(this.fd, buffer, offset, length, position, (error, bytes) =>
        callback(error || (bytes < length ? new Error('Unexpected end of the ZIP file.') : null)));
};
// Positional reads of the shared descriptor (fs.ReadStream closes its descriptor when destroyed, autoClose or not).
TailReader.prototype._readStreamForRange = function (start, end) {
    const fd = this.fd;
    let position = start;
    return new Readable({
        highWaterMark: 64 * 1024,
        read(size) {
            const length = Math.min(size, end - position);
            if (length <= 0) return this.push(null);
            const buffer = Buffer.allocUnsafe(length);
            fs.read(fd, buffer, 0, length, position, (error, bytes) => {
                if (error || !bytes) return this.destroy(error || new Error('Unexpected end of the ZIP file.'));
                position += bytes;
                this.push(buffer.subarray(0, bytes));
            });
        }
    });
};
TailReader.prototype.close = function (callback) {
    fs.close(this.fd, callback);
};

const openFile = util.promisify(fs.open);
const fileStat = util.promisify(fs.fstat);
const closeFile = util.promisify(fs.close);
const readFile = util.promisify(fs.read);
async function readAt(fd, position, length) {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await readFile(fd, buffer, 0, length, position);
    return buffer.subarray(0, bytesRead);
}

// A raw descriptor (a FileHandle whose object is dropped is closed by garbage collection).
async function openZip(path) {
    const fd = await openFile(path, 'r');
    try {
        const { size } = await fileStat(fd);
        // End record (22 bytes + comment up to 64 KiB) and the zip64 locator before it.
        let tail = await readAt(fd, Math.max(0, size - 65557), Math.min(size, 65557));
        const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
        if (end >= 0 && end + 22 <= tail.length) {
            const directory = tail.readUInt32LE(end + 16);
            const tailStart = size - tail.length;
            if (directory !== 0xffffffff && directory < tailStart) tail = Buffer.concat([await readAt(fd, directory, tailStart - directory), tail]);
        }
        const reader = new TailReader(fd, size, tail);
        return await new Promise((resolve, reject) => yauzl.fromRandomAccessReader(reader, size,
            { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (error, zip) => error ? reject(error) : resolve(zip)));
    } catch (error) {
        await closeFile(fd).catch(() => {});
        throw error;
    }
}

function createEpubArchives({ maxArchives = 1024, maxEntries = 1000000 } = {}) {
    const open = new Map();   // path -> { key, ready, entries }
    let entries = 0;

    function close(path, archive) {
        if (open.get(path) === archive) open.delete(path);
        entries -= archive.entries;
        archive.entries = 0;
        archive.ready.then(({ zip }) => zip.close(), () => {});
    }

    function get(path, stats) {
        const key = `${stats.size}:${stats.mtimeMs}:${stats.ino}`;
        let archive = open.get(path);
        if (archive && archive.key !== key) close(path, archive), archive = null;
        if (archive) {
            open.delete(path);
            open.set(path, archive);
            return archive.ready;
        }
        archive = { key, entries: 0 };
        archive.ready = openZip(path).then(zip => new Promise((resolve, reject) => {
            const byName = new Map();
            zip.once('error', error => { zip.close(); reject(error); });
            zip.on('entry', entry => { byName.set(entry.fileName, entry); zip.readEntry(); });
            zip.once('end', () => {
                if (open.get(path) === archive) { archive.entries = byName.size; entries += byName.size; }
                resolve({ zip, entries: byName, key });
                trim();
            });
            zip.readEntry();
        }));
        archive.ready.catch(() => close(path, archive));
        open.set(path, archive);
        trim();
        return archive.ready;
    }

    function trim() {
        for (const [path, archive] of open) {
            if (open.size <= maxArchives && entries <= maxEntries) break;
            if (open.size === 1) break;
            close(path, archive);
        }
    }

    return {
        /** { zip, entries: Map<name, entry>, key } of the archive at `path` as `stats` describe it. */
        get,
        forget(path) { const archive = open.get(path); if (archive) close(path, archive); },
        closeAll() { for (const [path, archive] of open) close(path, archive); },
        get size() { return open.size; }
    };
}

module.exports = { createEpubArchives };
