'use strict';

function createAccountController({ assetCookie }) {
    function createAssetSession(req, res) {
        const until = Date.now() + assetCookie.lifetime;
        const payload = `${Buffer.from(req.user.uid).toString('base64url')}.${until}`;
        res.cookie(assetCookie.name, `${payload}.${assetCookie.sign(payload)}`, {
            httpOnly: true,
            sameSite: 'strict',
            path: '/',
            maxAge: assetCookie.lifetime,
            secure: req.secure
        });
        res.set('Cache-Control', 'no-store');
        res.json({ expiresAt: until });
    }

    function clearAssetSession(req, res) {
        res.clearCookie(assetCookie.name, { httpOnly: true, sameSite: 'strict', path: '/', secure: req.secure });
        res.json({ success: true });
    }

    return { createAssetSession, clearAssetSession };
}

module.exports = { createAccountController };
