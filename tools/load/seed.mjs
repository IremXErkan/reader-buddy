// Seeds an isolated DATA_DIR for the load test: USERS accounts × BOOKS books (reader.db), real
// EPUB/PDF files (hard links of one sample each) for the first ACTIVE accounts, and a warm PDF page cache for
// one of their PDFs (copied from a template rendered once), plus the RSA key the test signs tokens with.
//   node tools/load/seed.mjs <dir> --users 10000 --books 30 --active 5000 --epub <file> --pdf <file> --warm-pages 60
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const dir = path.resolve(args[0]);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i === -1 ? fallback : args[i + 1]; };
const USERS = Number(option('users', 10000));
const BOOKS = Number(option('books', 30));
const ACTIVE = Number(option('active', 5000));
const WARM_PAGES = Number(option('warm-pages', 60));
const EPUB = path.resolve(option('epub'));
const PDF = path.resolve(option('pdf'));
const COVERS = 6;

const data = path.join(dir, 'data');
const uploads = path.join(data, 'uploads');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(path.join(uploads, 'covers'), { recursive: true });
fs.mkdirSync(path.join(uploads, 'pdf'), { recursive: true });

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const kid = 'load-test-key';
fs.writeFileSync(path.join(dir, 'key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
fs.writeFileSync(path.join(dir, 'certs.json'), JSON.stringify({ [kid]: publicKey.export({ type: 'spki', format: 'pem' }) }));

// Samples live once in the uploads folder; every active book is a hard link (same size and mtime, so one page cache fits all).
const sampleEpub = path.join(uploads, '.sample.epub');
const samplePdf = path.join(uploads, '.sample.pdf');
fs.copyFileSync(EPUB, sampleEpub);
fs.copyFileSync(PDF, samplePdf);
const sampleCover = path.join(uploads, '.sample-cover.jpg');
fs.writeFileSync(sampleCover, crypto.randomBytes(24 * 1024));

const yauzl = require('../../local/node_modules/yauzl');
const chapters = await new Promise((resolve, reject) => yauzl.open(sampleEpub, { lazyEntries: true }, (error, zip) => {
    if (error) return reject(error);
    const names = [];
    zip.on('entry', entry => { if (/\.x?html$/.test(entry.fileName)) names.push(entry.fileName); zip.readEntry(); });
    zip.on('end', () => resolve(names));
    zip.readEntry();
}));

const toc = Array.from({ length: 12 }, (_, i) => ({ title: `Chapter ${i + 1}: A Reasonably Long Chapter Title`, link: `OEBPS/Text/chapter${String(i + 1).padStart(3, '0')}.xhtml` }));
const settings = { bgColor: '#181818', containerBg: '#333333', textColor: '#cca922', isOriginalTheme: false, fontFamily: 'original',
    fontSize: '19', lineHeight: '1.5', maxWidth: '900', sidePadding: '80', paragraphSpacing: '0.9', readingMode: 'paged',
    pdfLayout: 'text-right', pdfTextRatio: 0.54 };
const { openLibraryStore, transaction } = require('../../local/library-store.js');
const { db, books: store } = openLibraryStore(data);
const insertAccount = db.prepare('INSERT INTO accounts (uid, data) VALUES (?, ?)');
const active = [];
const now = Date.now();
let totalBooks = 0;
transaction(db, () => {
    for (let u = 0; u < USERS; u++) {
        const uid = `loaduser${String(u).padStart(6, '0')}`;
        insertAccount.run(uid, JSON.stringify({ uid, email: `${uid}@load.test`, createdAt: now - 1e9, lastSeenAt: now - 1e8, blocked: false,
            settings: { devices: { [`device-${uid}`]: { kind: 'desktop', label: 'Bilgisayar · Chrome · Linux', settings, updatedAt: now - 1e8 } }, defaults: {} } }));
        const mine = { uid, epub: null, warmPdf: null, coldPdf: null };
        for (let b = 0; b < BOOKS; b++) {
            const id = `book_${1700000000000 + u * 100 + b}_${crypto.randomBytes(4).toString('hex')}`;
            const kind = b === 0 ? 'epub' : b <= 2 ? 'pdf' : (b % 3 ? 'epub' : 'pdf');
            const fileName = `${id}_sample.${kind}`;
            store.add({ id, userId: uid, title: `Load Book ${u}/${b}`, fileName, bookUrl: `/uploads/${fileName}`,
                coverUrl: u < ACTIVE && b < COVERS ? `/uploads/covers/${id}_cover.jpg` : null, toc: kind === 'epub' ? toc : [],
                progress: 12.5, chapterIndex: 3, pageIndex: 40, addedAt: now - b * 1000,
                readerPosition: { chapterIndex: 3, localPage: 2, globalPage: 40, scrollRatio: 0, readingMode: 'paged',
                    layoutKey: '[5,1242,1248,1,"24","original","2.0","900","80","1.5","354d11df2a9b97f6f1414f9a85c0a9adac0f089c72b6bb541ed885b02421519a"]',
                    locator: { section: 3, char: 1200, ratio: 0.1 } },
                positionRevision: 4, positionUpdatedAt: now - 1e7, positionDevice: null });
            totalBooks++;
            if (u >= ACTIVE) continue;
            if (b < COVERS) fs.linkSync(sampleCover, path.join(uploads, 'covers', `${id}_cover.jpg`));
            if (b <= 2) {
                fs.linkSync(kind === 'epub' ? sampleEpub : samplePdf, path.join(uploads, fileName));
                if (b === 0) mine.epub = id; else if (b === 1) mine.warmPdf = id; else mine.coldPdf = id;
            }
        }
        if (u < ACTIVE) active.push(mine);
    }
});
db.close();

// A warm page cache: render the template's first pages once with the server's own code, copy it to every warm PDF.
const createPdfText = require('../../local/pdf-text.js');
const pdfText = createPdfText(uploads);
const template = 'book_template_warm';
const templatePdf = path.join(uploads, `${template}_sample.pdf`);
fs.linkSync(samplePdf, templatePdf);
const descriptor = await pdfText.describePdf({ bookId: template, pdfPath: templatePdf });
const pages = Math.min(WARM_PAGES, descriptor.totalPages);
for (let page = 1; page <= pages; page++) await pdfText.getPdfPage({ bookId: template, pdfPath: templatePdf, page });
await pdfText.shutdown();
const templateDir = path.join(uploads, 'pdf', template);
const files = fs.readdirSync(templateDir).filter(name => !name.startsWith('.'));
for (const reader of active) {
    const target = path.join(uploads, 'pdf', reader.warmPdf);
    fs.mkdirSync(target);
    for (const name of files) {
        const from = path.join(templateDir, name);
        if (name.endsWith('.json')) fs.writeFileSync(path.join(target, name), fs.readFileSync(from, 'utf8').replaceAll(template, reader.warmPdf));
        else fs.linkSync(from, path.join(target, name));
    }
}
fs.rmSync(templateDir, { recursive: true });
fs.rmSync(templatePdf);
fs.writeFileSync(path.join(dir, 'readers.json'), JSON.stringify({ kid, chapters, pdfPages: descriptor.totalPages, warmPages: pages, readers: active }));
console.log(`seeded ${USERS} users × ${BOOKS} books (${totalBooks}), ${active.length} active, ${chapters.length} chapters, ${pages} warm pages`);
