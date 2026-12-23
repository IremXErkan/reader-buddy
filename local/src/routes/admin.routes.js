'use strict';

const express = require('express');

function createAdminRouter({ auth, controller }) {
    const router = express.Router();
    router.get('/api/admin/me', auth.requireAuth, controller.getMe);
    router.get('/api/admin/summary', auth.requireAdmin, controller.getSummary);
    router.get('/api/admin/accounts/:uid/books', auth.requireAdmin, controller.getAccountBooks);
    router.delete('/api/admin/accounts/:uid', auth.requireAdmin, controller.deleteAccount);
    router.post('/api/admin/accounts/:uid/access', auth.requireAdmin, controller.setAccountAccess);
    router.get('/api/admin/firebase/users', auth.requireAdmin, controller.listFirebaseUsers);
    router.post('/api/admin/firebase/users/:uid/disabled', auth.requireAdmin, controller.setFirebaseUserDisabled);
    router.post('/api/admin/firebase/users/:uid/revoke', auth.requireAdmin, controller.revokeFirebaseSessions);
    router.delete('/api/admin/books/:id', auth.requireAdmin, controller.deleteAdminBook);
    return router;
}

module.exports = { createAdminRouter };
