'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const createAccounts = require('./src/models/account.model');
const { openDatabase } = require('./library-store');

function fixture(t, options = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-accounts-'));
    t.after(() => {
        openDatabase(path.join(directory, 'reader.db')).close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    let clock = 1_000_000;
    const settings = { now: () => clock, seenInterval: 60_000, ...options };
    return { directory, accounts: createAccounts(directory, settings),
        reopen: () => createAccounts(openDatabase(path.join(directory, 'reader.db')), settings),
        advance: milliseconds => { clock += milliseconds; } };
}

test('a signed-in account is remembered with its e-mail and its last visit is written at most once per interval', t => {
    const { accounts, reopen, advance, directory } = fixture(t);
    const stored = uid => JSON.parse(openDatabase(path.join(directory, 'reader.db'))
        .prepare('SELECT data FROM accounts WHERE uid = ?').get(uid).data);
    accounts.touch({ uid: 'firebase-uid-1', email: 'reader@example.test' });
    const first = stored('firebase-uid-1');
    assert.equal(first.email, 'reader@example.test');
    assert.equal(first.lastSeenAt, 1_000_000);
    advance(30_000);
    accounts.touch({ uid: 'firebase-uid-1', email: 'reader@example.test' });
    assert.equal(stored('firebase-uid-1').lastSeenAt, 1_000_000, 'A visit within the interval is not written');
    advance(31_000);
    accounts.touch({ uid: 'firebase-uid-1', email: 'reader@example.test' });
    assert.equal(reopen().get('firebase-uid-1').lastSeenAt, 1_061_000);
});

test('legacy per-device reader settings stored in accounts rows are stripped on open', t => {
    const { directory, reopen } = fixture(t);
    const db = openDatabase(path.join(directory, 'reader.db'));
    db.prepare('INSERT INTO accounts (uid, data) VALUES (?, ?)').run('uid-legacy', JSON.stringify({
        uid: 'uid-legacy', email: 'legacy@example.test', createdAt: 1, lastSeenAt: 2, blocked: false,
        settings: { devices: { 'phone-1': { kind: 'phone', settings: { fontSize: '17' } } }, defaults: {} }
    }));
    const accounts = reopen();
    assert.equal('settings' in accounts.get('uid-legacy'), false);
    const persisted = JSON.parse(db.prepare('SELECT data FROM accounts WHERE uid = ?').get('uid-legacy').data);
    assert.equal('settings' in persisted, false, 'Legacy settings must be removed from SQLite');
    assert.equal(persisted.email, 'legacy@example.test');
});

test('deleting an account keeps it closed until reopened', t => {
    const { accounts, reopen } = fixture(t);
    accounts.touch({ uid: 'uid-a', email: 'a@example.test' });
    accounts.remove('uid-a');
    const closed = reopen();
    assert.equal(closed.isBlocked('uid-a'), true);
    assert.equal(closed.list().find(account => account.uid === 'uid-a').email, 'a@example.test');
    closed.setBlocked('uid-a', false);
    const reopened = reopen().list().find(account => account.uid === 'uid-a');
    assert.equal(reopened.blocked, false);
    assert.equal(reopened.deletedAt, null, 'A reopened account starts again with an empty library');
    assert.throws(() => closed.touch({ uid: 'a/b' }), error => error.statusCode === 400);
});
