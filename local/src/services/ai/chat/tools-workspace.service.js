'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { slugify, sha256 } = require('../../../utils/text');

// Raised when the text files are written another way.
const FORMAT = 2;
/** So long a question waits for texts that are still being written; the rest goes on behind it. */
const PATIENCE = 15_000;

/** Stays the same in every chat: a ref such as B0 depends on which book is open. */
function workspaceFileName(entry) {
    return `${slugify(entry.title, 60, 'book')}--${sha256(entry.id).slice(0, 8)}.txt`;
}

function wrapSectionText(text, maxLineLen = 136) {
    const clean = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!clean) return '';
    const out = [];
    for (const para of clean.split(/\n+/)) {
        const words = para.trim().split(/\s+/).filter(Boolean);
        if (!words.length) continue;
        let line = '';
        for (const w of words) {
            if (!line) {
                line = w;
            } else if (line.length + 1 + w.length <= maxLineLen) {
                line += ' ' + w;
                if (/[.!?…]["”’)]?$/.test(w) && line.length >= 64) {
                    out.push(line);
                    line = '';
                }
            } else {
                out.push(line);
                line = w;
            }
        }
        if (line) out.push(line);
    }
    return out.join('\n');
}

function parseSectionMarker(line) {
    const m = line.match(/^\[\[SEC:(\d+)\|PAGE:([^|]*)\|([^\]]*)\]\]$/);
    if (!m) return null;
    return {
        sectionIndex: Number(m[1]),
        page: m[2] ? Number(m[2]) : null,
        sectionTitle: m[3]
    };
}

async function safeWorkspacePath(rootDir, target = '.') {
    await fsp.mkdir(rootDir, { recursive: true, mode: 0o700 });
    const realRoot = await fsp.realpath(rootDir);
    const raw = String(target || '.').trim() || '.';
    if (path.isAbsolute(raw)) {
        const relAbs = path.relative(realRoot, path.resolve(raw));
        if (relAbs.startsWith('..') || path.isAbsolute(relAbs)) {
            throw new Error('Çalışma alanı dışındaki dosya yollarına erişilemez.');
        }
    }
    const candidate = path.resolve(realRoot, raw);
    const rel = path.relative(realRoot, candidate);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error('Çalışma alanı dışındaki dosya yollarına erişilemez.');
    }
    let probe = candidate;
    while (true) {
        try {
            const realProbe = await fsp.realpath(probe);
            const relReal = path.relative(realRoot, realProbe);
            if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
                throw new Error('Sembolik bağlantı çalışma alanı dışına çıkıyor.');
            }
            break;
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
            const parent = path.dirname(probe);
            if (parent === probe) break;
            probe = parent;
        }
    }
    return { realRoot, resolved: candidate, rel: rel.replace(/\\/g, '/') || '.' };
}

function textOf(entry, loaded) {
    const parts = [`# ${entry.title} (${loaded.pdf ? 'PDF' : 'EPUB'})`, ''];
    if (!loaded.hasText) parts.push(loaded.pdf ? '(Bu PDF için henüz metin katmanı oluşturulmamış.)' : '(Okunabilir metin bulunamadı.)');
    else for (const { index, page, title, text } of loaded.sections) {
        if (text) parts.push(`[[SEC:${index}|PAGE:${page ?? ''}|${title}]]`, wrapSectionText(text), '');
    }
    return parts.join('\n');
}

// One per folder, shared by the chats and wikis that are open at the same time: what is written there, and what is being written.
const folders = new Map();
async function folderAt(workspaceDir) {
    const root = path.resolve(workspaceDir), books = path.join(root, 'books');
    if (!folders.has(root)) folders.set(root, (async () => {
        await fsp.mkdir(books, { recursive: true, mode: 0o700 });
        // Before 2026-12-23 the texts lay in the folder itself, named after their place in one chat.
        for (const name of await fsp.readdir(root)) {
            if (/^B\d+_.*\.txt$|^_catalog\.md$|^\.manifest\.json$/.test(name)) await fsp.rm(path.join(root, name), { force: true }).catch(() => {});
        }
        const stamps = await fsp.readFile(path.join(root, '.books.json'), 'utf8').then(JSON.parse).catch(() => ({}));
        return { root, books, stamps, jobs: new Map(), failed: new Map(), last: Promise.resolve() };
    })().catch(error => { folders.delete(root); throw error; }));
    const folder = await folders.get(root);
    await fsp.mkdir(books, { recursive: true, mode: 0o700 });
    return folder;
}

/** The reader's library as a folder of text files: every book is written once and again when it changes. */
async function createBookWorkspace({ workspaceDir, chatBooks, catalog }) {
    const folder = await folderAt(workspaceDir), { root, books, stamps, jobs, failed } = folder;
    /** Changes when the text of the book does, also when a scanned PDF is given its text later. */
    const stampOf = ({ book, pdf }) => {
        const layer = pdf && chatBooks.readablePdfBook?.(book);
        return [FORMAT, book.id, book.fileName || '', book.addedAt || 0, layer?.id || '', layer?.textLayer?.updatedAt || 0].join(':');
    };
    const saveStamps = () => fsp.writeFile(path.join(root, '.books.json'), JSON.stringify(stamps), { mode: 0o600 }).catch(() => {});
    const inspectable = catalog.items.filter(item => item.access.canInspectFull);
    const fileByRef = new Map(inspectable.map(entry => [entry.ref, workspaceFileName(entry)]));
    const entryByFile = new Map(inspectable.map(entry => [fileByRef.get(entry.ref), entry]));

    // What is no longer in the library goes; a book this chat may not open stays for the next one.
    const known = new Set(catalog.items.map(workspaceFileName));
    for (const name of await fsp.readdir(books)) {
        if (known.has(name) || jobs.has(name.replace(/\.new$/, ''))) continue;
        await fsp.rm(path.join(books, name), { force: true, recursive: true }).catch(() => {});
        delete stamps[name];
    }

    const written = entry => {
        const name = workspaceFileName(entry);
        return stamps[name] === stampOf(entry) && fs.existsSync(path.join(books, name));
    };
    /** Writes the text of a book if it is not there. Books are written one after the other. */
    function materializeEntry(entry) {
        const name = workspaceFileName(entry), file = path.join(books, name);
        if (written(entry)) return Promise.resolve(file);
        if (!jobs.has(name)) {
            const job = folder.last.catch(() => {}).then(async () => {
                const loaded = await chatBooks.loadSections(entry.book);
                await fsp.writeFile(file + '.new', textOf(entry, loaded), { mode: 0o600 });
                await fsp.rename(file + '.new', file);
                stamps[name] = stampOf(entry);
                await saveStamps();
                return file;
            }).finally(() => jobs.delete(name));
            job.catch(error => {
                console.warn('[workspace]', entry.id, error.message);
                failed.set(name, stampOf(entry));
            });
            folder.last = job;
            jobs.set(name, job);
        }
        return jobs.get(name);
    }
    // Not tried again until the book changes or the server starts anew.
    const unreadable = entry => failed.get(workspaceFileName(entry)) === stampOf(entry);
    /** Has the texts of these books written and waits a while for them. Says which are not there, and why. */
    async function prepare(entries, signal, patience = PATIENCE) {
        const open = entries.filter(entry => !written(entry) && !unreadable(entry));
        if (open.length) {
            let timer, stop;
            await Promise.race([
                Promise.allSettled(open.map(materializeEntry)),
                new Promise(resolve => { timer = setTimeout(resolve, patience); }),
                new Promise(resolve => { stop = resolve; signal?.addEventListener('abort', stop, { once: true }); })
            ]);
            clearTimeout(timer);
            signal?.removeEventListener('abort', stop);
            signal?.throwIfAborted();
        }
        return entries.filter(entry => !written(entry)).map(entry => `${entry.title} (${unreadable(entry) ? 'could not be read' : 'still being prepared'})`);
    }
    /** What the terminal needs to show these books and no others. */
    function view(entries, { boundaries = true } = {}) {
        const ready = entries.filter(written);
        const lines = entries.map(entry => {
            const { access } = entry;
            return `- books/${workspaceFileName(entry)}: ${entry.title}`
                + (access.seriesName ? ` | series: ${access.seriesName}${access.volume != null ? ', volume ' + access.volume : ''}` : '')
                + (entry.active ? ' | the open book' : '') + (boundaries && access.boundaryNote ? ` | ${access.boundaryNote}` : '')
                + (ready.includes(entry) ? '' : ' | not there yet');
        });
        return { books, visible: ready.map(workspaceFileName), catalog: `# Library (${entries.length} books)\n\n${lines.join('\n')}\n` };
    }

    return { books, inspectable, fileByRef, entryByFile, materializeEntry, prepare, view };
}

module.exports = {
    workspaceFileName,
    wrapSectionText,
    parseSectionMarker,
    safeWorkspacePath,
    createBookWorkspace
};
