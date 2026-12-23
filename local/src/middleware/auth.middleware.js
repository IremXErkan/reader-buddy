'use strict';

const crypto = require('node:crypto');
const { t } = require('../utils/locale');

const ASSET_COOKIE = 'reader_assets';
const ASSET_SESSION_MS = 3 * 60 * 60 * 1000;

function sameOrigin(req) {
    const origin = req.get('Origin');
    if (!origin) return true;
    try { return new URL(origin).host === req.get('Host'); } catch { return false; }
}

function createAuth({
    mode,
    accounts,
    firebaseAuth,
    resolveProjectId,
    extensionOrigins = [],
    adminUids = [],
    adminEmails = [],
    workerSecret = '',
    assetSecret
}) {
    const accountsDisabled = () => process.env.DISABLE_AUTH === 'true' || !resolveProjectId();

    const authorizeFrom = origins => function requireAuth(req, res, next) {
        if (mode === 'vps' && process.env.DISABLE_AUTH === 'true' &&
            !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
            return res.status(403).json({ error: 'DISABLE_AUTH is only available on loopback for isolated smoke runs.' });
        }
        if (mode === 'vps' && process.env.DISABLE_AUTH !== 'true' && !resolveProjectId()) {
            return res.status(503).json({ error: 'Set FIREBASE_PROJECT_ID and Firebase client settings in vps/.env before using the VPS library.' });
        }
        if (accountsDisabled() && !['GET', 'HEAD'].includes(req.method) && !sameOrigin(req) && !origins.includes(req.get('Origin'))) {
            return res.status(403).json({ error: t('server.ownPageOnly') });
        }
        return firebaseAuth(req, res, () => {
            if (accounts.isBlocked(req.user.uid)) {
                return res.status(403).json({ error: t('server.accountClosed'), code: 'account-disabled' });
            }
            try { accounts.touch(req.user); }
            catch (error) { console.warn('Hesap kaydı güncellenemedi:', error.message); }
            next();
        });
    };

    const requireAuth = authorizeFrom([]);
    const requireSpeechAuth = authorizeFrom(extensionOrigins);

    function isAdmin(user) {
        return !!user && (adminUids.includes(user.uid) ||
            (typeof user.email === 'string' && adminEmails.includes(user.email.toLowerCase())));
    }

    function requireAdmin(req, res, next) {
        requireAuth(req, res, () => {
            if (isAdmin(req.user)) return next();
            return res.status(403).json({
                error: t('server.adminOnly'),
                code: 'admin-required',
                uid: req.user.uid,
                email: req.user.email || null
            });
        });
    }

    function assetSignature(payload) {
        return crypto.createHmac('sha256', assetSecret).update(payload).digest('base64url');
    }

    function assetCookieUser(req) {
        const value = (req.get('Cookie') || '').split(/;\s*/).find(part => part.startsWith(ASSET_COOKIE + '='))?.slice(ASSET_COOKIE.length + 1);
        const [uid64, until, signature] = (value || '').split('.');
        if (!signature || !/^\d+$/.test(until) || Number(until) < Date.now()) return null;
        const expected = Buffer.from(assetSignature(`${uid64}.${until}`));
        const actual = Buffer.from(signature);
        if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
        return { uid: Buffer.from(uid64, 'base64url').toString('utf8'), email: null };
    }

    function requireAssetAuth(req, res, next) {
        const user = !req.get('Authorization') && typeof req.query.token !== 'string' && !accountsDisabled()
            ? assetCookieUser(req)
            : null;
        if (!user) return requireAuth(req, res, next);
        if (accounts.isBlocked(user.uid)) {
            return res.status(403).json({ error: t('server.accountClosed'), code: 'account-disabled' });
        }
        req.user = user;
        next();
    }

    function requireWorker(req, res, next) {
        if (mode !== 'vps') return res.status(404).json({ error: 'Compute workers are only available on the VPS server.' });
        if (workerSecret.length < 32) {
            return res.status(503).json({ error: 'Set a random WORKER_SECRET of at least 32 characters in vps/.env, then restart the VPS server to enable computer mode.' });
        }
        const authorization = req.get('Authorization') || '';
        const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        const expected = Buffer.from(workerSecret);
        const actual = Buffer.from(supplied);
        if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
            return res.status(401).json({ error: 'Worker authorization required.' });
        }
        next();
    }

    return {
        accountsDisabled,
        sameOrigin,
        requireAuth,
        requireSpeechAuth,
        requireAdmin,
        isAdmin,
        requireAssetAuth,
        requireWorker,
        assetCookie: { name: ASSET_COOKIE, lifetime: ASSET_SESSION_MS, sign: assetSignature }
    };
}

module.exports = { createAuth, sameOrigin, ASSET_COOKIE, ASSET_SESSION_MS };
