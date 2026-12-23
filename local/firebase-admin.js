'use strict';

// Firebase Authentication account management for /admin runs only when
// FIREBASE_SERVICE_ACCOUNT_FILE names a service-account key kept on the server, outside the repository
// (vps/README.md); the key and Google's access tokens never reach a browser or a log. firebase-admin is an
// optional dependency loaded on first use: without the key none of it runs.

const fs = require('fs');
const path = require('path');
const { httpError } = require('./src/utils/http-error');
const { t } = require('./src/utils/locale');

// projectId(): the Firebase project the reader signs in to; a key of another project is refused.
function createFirebaseAdmin({ file = process.env.FIREBASE_SERVICE_ACCOUNT_FILE, projectId = () => null } = {}) {
    file = String(file || '').trim();
    const resolvedFile = file && !path.isAbsolute(file) && !fs.existsSync(file)
        ? path.resolve(__dirname, '..', file)
        : file;
    let ready = null;

    async function load() {
        let key;
        try { key = JSON.parse(await fs.promises.readFile(resolvedFile, 'utf8')); }
        // JSON.parse quotes the text around a mistake: say nothing of what the file holds.
        catch (error) { throw httpError(503, error.code ? t('server.firebaseKeyUnread', { code: error.code }) : t('server.firebaseKeyJson')); }
        if (key?.type !== 'service_account' || !key.project_id || !key.client_email || !key.private_key) {
            throw httpError(503, t('server.firebaseNotKey'));
        }
        const expected = projectId();
        if (expected && expected !== key.project_id) {
            throw httpError(503, t('server.firebaseProject', { project: key.project_id, expected }));
        }
        let sdk;
        try {
            sdk = { ...require('firebase-admin/app'), ...require('firebase-admin/auth') };
        } catch (error) {
            if (error.code !== 'MODULE_NOT_FOUND') throw error;
            throw httpError(503, t('server.firebasePackage'));
        }
        const app = sdk.initializeApp({ credential: sdk.cert(key), projectId: key.project_id }, 'reader-admin');
        return { auth: sdk.getAuth(app) };
    }

    // Google's message only, never the error object: its request (and the access token in it) stays here.
    function failure(error) {
        if (Number.isInteger(error.statusCode)) return error;
        if (error.code === 'auth/user-not-found') return httpError(404, t('server.noFirebaseUser'));
        const text = String(error.message || error.code || t('server.unknownError')).slice(0, 300);
        const denied = /permission|insufficient|forbidden|denied/i.test(`${error.code} ${text}`);
        return httpError(502, t(denied ? 'server.firebaseDenied' : 'server.firebaseFailed', { error: text }));
    }

    async function use(work) {
        if (!file) throw httpError(503, t('server.firebaseOff'));
        try {
            // A key fixed on disk is read again on the next request.
            ready ||= load().catch(error => { ready = null; throw error; });
            return await work(await ready);
        } catch (error) { throw failure(error); }
    }

    const row = user => ({ uid: user.uid, email: user.email || null, disabled: Boolean(user.disabled),
        createdAt: Date.parse(user.metadata.creationTime) || null, lastSignInAt: Date.parse(user.metadata.lastSignInTime) || null,
        providers: user.providerData.map(provider => provider.providerId) });

    return {
        configured: Boolean(file),
        listUsers: pageToken => use(async ({ auth }) => {
            const page = await auth.listUsers(1000, pageToken || undefined);
            return { users: page.users.map(row), nextPageToken: page.pageToken || null };
        }),
        // Firebase finds an account only by its exact e-mail address or UID.
        findUser: text => use(async ({ auth }) => {
            try { return { users: [row(await (text.includes('@') ? auth.getUserByEmail(text) : auth.getUser(text)))], nextPageToken: null }; }
            catch (error) {
                if (['auth/user-not-found', 'auth/invalid-email', 'auth/invalid-uid'].includes(error.code)) return { users: [], nextPageToken: null };
                throw error;
            }
        }),
        setDisabled: (uid, disabled) => use(async ({ auth }) => row(await auth.updateUser(uid, { disabled }))),
        // A signed-in browser keeps its current ID token (at most an hour), then cannot renew it.
        revokeSessions: uid => use(({ auth }) => auth.revokeRefreshTokens(uid)),
        deleteUser: uid => use(({ auth }) => auth.deleteUser(uid))
    };
}

module.exports = createFirebaseAdmin;
