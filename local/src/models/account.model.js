'use strict';

// Accounts that used this server (Firebase sign-ins, or the single local user) and whether
// an administrator closed them. They live in reader.db next to the books.
// Reader preferences live in browser cookies, never here. This store never holds credentials.

const path = require('node:path');
const { openDatabase } = require('../config/database');
const { validUid } = require('../utils/http-error');

function createAccounts(source, { now = Date.now, seenInterval = 10 * 60 * 1000 } = {}) {
    const db = typeof source === 'string' ? openDatabase(path.join(source, 'reader.db')) : source;
    const upsert = db.prepare('INSERT INTO accounts (uid, data) VALUES (?, ?) ON CONFLICT(uid) DO UPDATE SET data = excluded.data');
    const removeStmt = db.prepare('DELETE FROM accounts WHERE uid = ?');
    const state = { accounts: {} };

    for (const row of db.prepare('SELECT uid, data FROM accounts').all()) {
        const parsed = JSON.parse(row.data);
        if (parsed && typeof parsed === 'object' && 'settings' in parsed) {
            delete parsed.settings;
            upsert.run(row.uid, JSON.stringify(parsed));
        }
        state.accounts[row.uid] = parsed;
    }

    function save(uid) {
        const entry = state.accounts[uid];
        if (entry) upsert.run(uid, JSON.stringify(entry));
        else removeStmt.run(uid);
    }

    function account(uid) {
        return state.accounts[validUid(uid)] || null;
    }

    function touch(user) {
        const uid = validUid(user.uid);
        let entry = state.accounts[uid];
        let changed = false;
        if (!entry) {
            entry = state.accounts[uid] = { uid, email: null, createdAt: now(), lastSeenAt: 0, blocked: false };
            changed = true;
        }
        const email = typeof user.email === 'string' ? user.email.slice(0, 320) : null;
        if (email && entry.email !== email) { entry.email = email; changed = true; }
        if (now() - (entry.lastSeenAt || 0) >= seenInterval) { entry.lastSeenAt = now(); changed = true; }
        if (changed) save(uid);
        return entry;
    }

    function isBlocked(uid) {
        return Boolean(state.accounts[uid]?.blocked);
    }

    function setBlocked(uid, blocked) {
        const entry = state.accounts[validUid(uid)] ||= { uid, email: null, createdAt: now(), lastSeenAt: 0 };
        entry.blocked = Boolean(blocked);
        entry.blockedAt = blocked ? now() : null;
        if (!blocked) delete entry.deletedAt;
        save(uid);
        return { ...entry };
    }

    function remove(uid, { block = true } = {}) {
        const entry = account(uid);
        if (block) {
            state.accounts[uid] = {
                uid,
                email: entry?.email || null,
                createdAt: entry?.createdAt || now(),
                lastSeenAt: entry?.lastSeenAt || 0,
                blocked: true,
                blockedAt: now(),
                deletedAt: now()
            };
        } else {
            delete state.accounts[uid];
        }
        save(uid);
    }

    function list() {
        return Object.values(state.accounts).map(entry => ({
            uid: entry.uid,
            email: entry.email || null,
            createdAt: entry.createdAt || null,
            lastSeenAt: entry.lastSeenAt || null,
            blocked: Boolean(entry.blocked),
            blockedAt: entry.blockedAt || null,
            deletedAt: entry.deletedAt || null
        }));
    }

    return { touch, get: account, isBlocked, setBlocked, remove, list };
}

module.exports = createAccounts;
