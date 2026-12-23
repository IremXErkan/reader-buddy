'use strict';

// The reader's public browser files (Local/VPS). Serves the Vite-built React + Tailwind SPA from
// frontend/dist/ together with shared /reader-core/* modules and /node_modules/* libraries under one
// content-addressed /v/<build>/ prefix with `immutable` caching and in-memory gzip/brotli compression.
// Unversioned paths keep working (revalidated by ETag), and an older build's path gets the current file
// without `immutable`.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const express = require('express');
const { promisify } = require('node:util');

const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);
const BROTLI = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } };

const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff'
};
const IMMUTABLE = 'public, max-age=31536000, immutable';
const LOCAL_ROOT_FILES = ['firebase-config.js'];
const I18N_FILES = ['index.js', 'tr.js', 'en.js'];
const NODE_MODULE_DIRECTORIES = ['katex/dist', 'pdfjs-dist/build', 'pdfjs-dist/cmaps', 'pdfjs-dist/standard_fonts', 'pdfjs-dist/wasm'];

function collectFilesRecursive(rootDir, urlPrefix) {
    const found = [];
    if (!fs.existsSync(rootDir)) return found;
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        const full = path.join(rootDir, entry.name);
        const rel = `${urlPrefix}/${entry.name}`;
        if (entry.isDirectory()) found.push(...collectFilesRecursive(full, rel));
        else if (entry.isFile()) found.push([rel, full]);
    }
    return found;
}

function createStaticAssets({
    localDir,
    frontendDistDir = path.resolve(localDir, '..', 'frontend', 'dist'),
    sharedDir,
    sharedFiles
}) {
    const entryFile = path.join(frontendDistDir, 'index.html');
    if (!fs.existsSync(entryFile)) {
        throw new Error(
            `React frontend build not found at ${entryFile}. Run "npm --prefix frontend run build" first.`
        );
    }

    const nodeModules = path.join(localDir, 'node_modules');
    const sources = new Map(); // public path -> file on disk
    sources.set('/index.html', entryFile);
    for (const [url, file] of collectFilesRecursive(path.join(frontendDistDir, 'assets'), '/assets')) {
        sources.set(url, file);
    }
    for (const name of LOCAL_ROOT_FILES) sources.set(`/${name}`, path.join(localDir, name));
    sources.set('/libs/jszip.min.js', path.join(sharedDir, 'libs', 'jszip.min.js'));
    for (const name of sharedFiles) sources.set(`/reader-core/${name}`, path.join(sharedDir, name));
    // The dictionary, at its place beside reader-core/: one copy for the React shell, reader-core and the server.
    for (const name of I18N_FILES) sources.set(`/frontend/src/i18n/${name}`, path.join(sharedDir, '..', 'frontend', 'src', 'i18n', name));

    const hash = crypto.createHash('sha256');
    const raw = new Map();
    for (const [url, file] of sources) {
        try { raw.set(url, fs.readFileSync(file)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        hash.update(url).update(raw.get(url) || '');
    }
    for (const name of ['pdfjs-dist', 'katex']) {
        try { hash.update(fs.readFileSync(path.join(nodeModules, name, 'package.json'))); } catch { /* Not installed. */ }
    }
    const build = hash.digest('hex').slice(0, 12);
    const prefix = `/v/${build}`;

    const rootNames = ['index.html', ...LOCAL_ROOT_FILES];
    const pattern = new RegExp(
        `(["'(])/(assets/|reader-core/|frontend/src/i18n/|node_modules/|libs/|(?:${rootNames.map(name => name.replace('.', '\\.')).join('|')})\\b)`,
        'g'
    );

    const assets = new Map(); // file on disk -> compressed, ETag'd body
    const asset = (file, body, gzipped, br) => ({
        type: TYPES[path.extname(file)] || 'application/octet-stream',
        body,
        etag: `"${crypto.createHash('sha1').update(body).digest('base64url')}"`,
        gzip: gzipped,
        br
    });

    for (const [url, body] of raw) {
        const file = sources.get(url);
        const shouldRewrite = url === '/index.html' || (url.startsWith('/assets/') && /\.(?:m?js|css)$/.test(url));
        const text = shouldRewrite
            ? Buffer.from(body.toString('utf8').replace(pattern, `$1${prefix}/$2`))
            : body;
        const binary = /\.(?:png|ico|woff2?)$/.test(file);
        assets.set(
            file,
            asset(file, text, binary ? text : zlib.gzipSync(text, { level: 9 }), binary ? text : zlib.brotliCompressSync(text, BROTLI))
        );
    }

    // Large text files of the libraries (pdf.mjs, the PDF.js worker, KaTeX) are compressed off the main thread.
    const compressing = new Set();
    function libraryAsset(file) {
        const entry = assets.get(file);
        if (entry || compressing.has(file) || !/\.(?:m?js|css)$/.test(file)) return entry || null;
        compressing.add(file);
        fs.promises.readFile(file)
            .then(async body => assets.set(file, asset(file, body, await gzip(body, { level: 9 }), await brotli(body, BROTLI))))
            .catch(() => { /* Not there: the static route answers. */ })
            .finally(() => compressing.delete(file));
        return null;
    }
    for (const name of ['pdfjs-dist/build/pdf.mjs', 'pdfjs-dist/build/pdf.worker.mjs', 'katex/dist/katex.min.js', 'katex/dist/katex.min.css']) {
        libraryAsset(path.join(nodeModules, name));
    }

    function send(req, res, entry) {
        res.set({
            'Content-Type': entry.type,
            ETag: entry.etag,
            Vary: 'Accept-Encoding',
            'Cache-Control': res.locals.immutableAsset ? IMMUTABLE : 'no-cache'
        });
        if (req.fresh) return res.status(304).end();
        const encoding = req.acceptsEncodings('br', 'gzip', 'identity');
        const body = encoding === 'br' ? entry.br : encoding === 'gzip' ? entry.gzip : entry.body;
        if (body !== entry.body) res.set('Content-Encoding', encoding);
        res.set('Content-Length', String(body.length));
        return req.method === 'HEAD' ? res.end() : res.end(body);
    }

    const router = express.Router();
    // /v/<build>/<public path>: the same file; immutable only for the current build.
    router.use((req, res, next) => {
        const match = /^\/v\/([0-9a-f]{12})(\/.*)$/.exec(req.path);
        if (!match || !(sources.has(match[2]) || /^\/(?:reader-core|node_modules|libs)\//.test(match[2]))) return next();
        res.locals.immutableAsset = match[1] === build;
        req.url = match[2] + req.url.slice(req.path.length);
        next();
    });

    const ALIASES = {
        '/index.html': ['/', '/admin'],
        '/reader-core/logo.svg': ['/favicon.svg'],
        '/reader-core/favicon.ico': ['/favicon.ico'],
        '/reader-core/apple-touch-icon.png': ['/apple-touch-icon.png']
    };

    for (const [url, file] of sources) {
        const routes = ALIASES[url] ? [...ALIASES[url], url] : [url];
        router.get(routes, (req, res, next) => {
            const entry = assets.get(file);
            return entry ? send(req, res, entry) : next();
        });
    }

    for (const directory of NODE_MODULE_DIRECTORIES) {
        const root = path.join(nodeModules, directory);
        router.get(`/node_modules/${directory}/*`, (req, res, next) => {
            const file = path.join(root, req.params[0]);
            if (!file.startsWith(root + path.sep)) return next();
            const entry = libraryAsset(file);
            return entry ? send(req, res, entry) : next();
        });
        router.use(`/node_modules/${directory}`, express.static(root, {
            dotfiles: 'deny',
            index: false,
            redirect: false,
            setHeaders: (res) => res.set('Cache-Control', res.locals.immutableAsset ? IMMUTABLE : 'no-cache')
        }));
    }

    return { router, build };
}

module.exports = { createStaticAssets };
