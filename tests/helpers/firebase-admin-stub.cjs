'use strict';

// Stands in for the firebase-admin package in a test server (node --require <this file> …): no Google service is
// reached. Its data is the JSON file FIREBASE_STUB_STATE:
//   { users: [{ uid, email, createdAt, lastSignInAt, providers, disabled, failDelete }], pageSize }
// initializeApp and every change are appended to FIREBASE_STUB_LOG (one JSON object per line) for the test to read.

const fs = require('fs');
const Module = require('module');

const state = JSON.parse(fs.readFileSync(process.env.FIREBASE_STUB_STATE, 'utf8'));
const log = entry => fs.appendFileSync(process.env.FIREBASE_STUB_LOG, JSON.stringify(entry) + '\n');
const failure = (code, message) => Object.assign(new Error(message), { code });
const utc = time => time ? new Date(time).toUTCString() : undefined;

function record(user) {
    return { uid: user.uid, email: user.email, disabled: Boolean(user.disabled),
        metadata: { creationTime: utc(user.createdAt), lastSignInTime: utc(user.lastSignInAt) },
        providerData: (user.providers || []).map(providerId => ({ providerId, uid: user.email })) };
}

function find(uid) {
    const user = state.users.find(item => item.uid === uid);
    if (!user) throw failure('auth/user-not-found', 'There is no user record corresponding to the provided identifier.');
    return user;
}

const auth = {
    async listUsers(maxResults, pageToken) {
        const start = Number(pageToken || 0);
        const end = start + Math.min(maxResults, state.pageSize || 1000);
        return { users: state.users.slice(start, end).map(record), pageToken: end < state.users.length ? String(end) : undefined };
    },
    async getUser(uid) { return record(find(uid)); },
    async getUserByEmail(email) {
        const user = state.users.find(item => item.email === email.toLowerCase());
        if (!user) throw failure('auth/user-not-found', 'There is no user record corresponding to the provided email.');
        return record(user);
    },
    async updateUser(uid, changes) {
        Object.assign(find(uid), changes);
        log({ call: 'updateUser', uid, changes });
        return record(find(uid));
    },
    async revokeRefreshTokens(uid) {
        find(uid);
        log({ call: 'revokeRefreshTokens', uid });
    },
    async deleteUser(uid) {
        if (find(uid).failDelete) throw failure('auth/insufficient-permission', 'The credential used to initialize the Admin SDK has insufficient permission.');
        state.users = state.users.filter(item => item.uid !== uid);
        log({ call: 'deleteUser', uid });
    }
};

module.exports = {
    cert: key => ({ clientEmail: key.client_email, projectId: key.project_id }),
    initializeApp(options, name) {
        log({ call: 'initializeApp', name, projectId: options.projectId, credential: options.credential });
        return { name };
    },

    getAuth: () => auth
};

// Both Firebase Admin entry points use this stub.
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    return /^firebase-admin(\/|$)/.test(request) ? __filename : resolveFilename.call(this, request, ...rest);
};
