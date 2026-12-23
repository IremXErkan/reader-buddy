'use strict';

const fs = require('node:fs');
const path = require('node:path');
const createFirebaseAdmin = require('../../firebase-admin');
const { resolveProjectId } = require('../../firebase-auth');
const { httpError, validUid } = require('../utils/http-error');
const { sendError } = require('../middleware/error.middleware');
const { t } = require('../utils/locale');

const OWNERLESS = '__ownerless__';

function createAdminController({
    mode,
    dataDir,
    books,
    accounts,
    libraryShelves,
    bookNotes,
    textLayerJobs,
    workerEnabled,
    isAdmin,
    deleteBookRecord,
    diskUsage,
    ai
}) {
    const firebaseAdmin = createFirebaseAdmin({ projectId: resolveProjectId });

    function bookRow(book, usage) {
        return {
            id: book.id,
            title: book.title,
            type: path.extname(book.fileName || '').slice(1).toLowerCase() || null,
            addedAt: book.addedAt || null,
            progress: Number(book.progress) || 0,
            positionUpdatedAt: book.positionUpdatedAt || null,
            positionDevice: book.positionDevice || null,
            usage
        };
    }

    function getMe(req, res) {
        res.json({ admin: isAdmin(req.user), uid: req.user.uid, email: req.user.email || null, mode });
    }

    async function getSummary(req, res) {
        try {
            // Lightweight SQL projection so admin summary does not hydrate every user's books into memory.
            const rowsRaw = books.summaryRows();
            const usages = await Promise.all(rowsRaw.map(async book => [book, await diskUsage.bookUsage(book)]));
            const byUser = new Map();
            let totalUsage = diskUsage.NO_USAGE;
            for (const [book, usage] of usages) {
                totalUsage = diskUsage.addUsage(totalUsage, usage);
                const key = book.userId || '';
                const entry = byUser.get(key) || { count: 0, usage: diskUsage.NO_USAGE };
                entry.count += 1;
                entry.usage = diskUsage.addUsage(entry.usage, usage);
                byUser.set(key, entry);
            }
            const known = new Map(accounts.list().map(account => [account.uid, account]));
            for (const book of rowsRaw) {
                if (book.userId && !known.has(book.userId)) {
                    known.set(book.userId, {
                        uid: book.userId, email: null, createdAt: null, lastSeenAt: null,
                        blocked: false, blockedAt: null, deletedAt: null
                    });
                }
            }
            const accountRows = [...known.values()].map(account => {
                const stats = byUser.get(account.uid) || { count: 0, usage: diskUsage.NO_USAGE };
                return { ...account, admin: isAdmin(account), books: stats.count, usage: stats.usage };
            }).sort((a, b) => b.usage.total - a.usage.total || String(a.email).localeCompare(String(b.email)));
            const ownerless = byUser.get('') || { count: 0, usage: diskUsage.NO_USAGE };

            let disk = null;
            try {
                const stats = await fs.promises.statfs(dataDir);
                disk = { total: stats.blocks * stats.bsize, free: stats.bavail * stats.bsize };
            } catch { /* Not every file system reports its size. */ }

            const queueTotals = place => textLayerJobs.overview(place).reduce((total, book) => {
                for (const key of Object.keys(total)) total[key] += book.counts[key];
                return total;
            }, { pending: 0, processing: 0, completed: 0, failed: 0 });

            res.set('Cache-Control', 'private, no-store');
            res.json({
                mode,
                generatedAt: Date.now(),
                you: req.user.uid,
                disk,
                firebase: firebaseAdmin.configured,
                usage: totalUsage,
                books: rowsRaw.length,
                accounts: accountRows,
                ownerless: { books: ownerless.count, usage: ownerless.usage },
                queue: mode === 'vps' ? { vps: queueTotals('vps'), compute: queueTotals('compute'), workerEnabled } : null
            });
        } catch (error) { sendError(res, error); }
    }

    async function getAccountBooks(req, res) {
        try {
            const uid = validUid(req.params.uid);
            const rows = await Promise.all(
                books.ownedBy(uid === OWNERLESS ? '' : uid).map(async book => bookRow(book, await diskUsage.bookUsage(book)))
            );
            res.set('Cache-Control', 'private, no-store');
            res.json({ uid, books: rows.sort((a, b) => b.usage.total - a.usage.total) });
        } catch (error) { sendError(res, error); }
    }

    async function deleteAccount(req, res) {
        try {
            const uid = validUid(req.params.uid);
            if (uid === req.user.uid) throw httpError(400, t('server.ownAdminDelete'));
            if (uid === OWNERLESS) throw httpError(400, t('server.ownerlessOneByOne'));
            const keepAccess = req.query.keepAccess === '1';
            if (!keepAccess) accounts.setBlocked(uid, true);
            let freedBytes = 0;
            const owned = books.ownedBy(uid);
            for (const book of owned) freedBytes += (await deleteBookRecord(book)).total;
            await ai?.forget(uid);
            libraryShelves.remove(uid);
            books.clearToRead(uid);
            bookNotes.remove(uid);
            accounts.remove(uid, { block: !keepAccess });
            const firebase = firebaseAdmin.configured && !keepAccess
                ? await firebaseAdmin.deleteUser(uid).then(() => ({ deleted: true }), error => ({ deleted: false, error: error.message }))
                : null;
            res.json({ success: true, deletedBooks: owned.length, freedBytes, blocked: !keepAccess, firebase });
        } catch (error) { sendError(res, error); }
    }

    async function listFirebaseUsers(req, res) {
        try {
            const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
            if (search.length > 320) throw httpError(400, 'Arama en fazla 320 karakter olabilir.');
            const pageToken = typeof req.query.pageToken === 'string' ? req.query.pageToken : undefined;
            res.set('Cache-Control', 'private, no-store');
            res.json(await (search ? firebaseAdmin.findUser(search) : firebaseAdmin.listUsers(pageToken)));
        } catch (error) { sendError(res, error); }
    }

    async function setFirebaseUserDisabled(req, res) {
        try {
            const uid = validUid(req.params.uid);
            if (typeof req.body?.disabled !== 'boolean') throw httpError(400, t('server.disabledFlag'));
            if (uid === req.user.uid && req.body.disabled) throw httpError(400, t('server.ownAdminDisable'));
            res.json(await firebaseAdmin.setDisabled(uid, req.body.disabled));
        } catch (error) { sendError(res, error); }
    }

    async function revokeFirebaseSessions(req, res) {
        try {
            await firebaseAdmin.revokeSessions(validUid(req.params.uid));
            res.json({ success: true });
        } catch (error) { sendError(res, error); }
    }

    function setAccountAccess(req, res) {
        try {
            const uid = validUid(req.params.uid);
            if (typeof req.body?.blocked !== 'boolean') throw httpError(400, t('server.blockedFlag'));
            if (uid === req.user.uid && req.body.blocked) throw httpError(400, t('server.ownAdminClose'));
            if (uid === OWNERLESS) throw httpError(400, t('server.badAccountId'));
            res.json(accounts.setBlocked(uid, req.body.blocked));
        } catch (error) { sendError(res, error); }
    }

    async function deleteAdminBook(req, res) {
        try {
            const book = books.get(req.params.id);
            if (!book) throw httpError(404, t('server.noBook'));
            const usage = await deleteBookRecord(book);
            res.json({ success: true, freedBytes: usage.total });
        } catch (error) { sendError(res, error); }
    }

    return {
        getMe,
        getSummary,
        getAccountBooks,
        deleteAccount,
        listFirebaseUsers,
        setFirebaseUserDisabled,
        revokeFirebaseSessions,
        setAccountAccess,
        deleteAdminBook
    };
}

module.exports = { createAdminController };
