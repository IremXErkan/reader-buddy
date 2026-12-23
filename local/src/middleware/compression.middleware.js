'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');

// Larger JSON answers (a library with its tables of contents, a PDF page's layout) go gzip-compressed; zlib works
// off the main thread. ETag hashing only runs on cacheable GET/HEAD responses, never on mutating POST/PUT/DELETE.
function apiJsonCompression(req, res, next) {
    res.json = body => {
        const text = JSON.stringify(body);
        res.set('Content-Type', 'application/json; charset=utf-8');
        res.vary('Accept-Encoding');
        if ((req.method === 'GET' || req.method === 'HEAD') && res.statusCode === 200) {
            const tag = `W/"${crypto.createHash('sha1').update(text).digest('base64url')}"`;
            res.set('ETag', tag);
            if (req.fresh) return res.status(304).end();
        }
        if (text.length < 1400 || !req.acceptsEncodings('gzip')) return res.send(text);
        zlib.gzip(text, { level: 6 }, (error, compressed) => {
            if (res.destroyed) return;
            if (error) return res.send(text);
            res.set({ 'Content-Encoding': 'gzip', 'Content-Length': String(compressed.length) });
            res.end(req.method === 'HEAD' ? undefined : compressed);
        });
        return res;
    };
    next();
}

module.exports = { apiJsonCompression };
