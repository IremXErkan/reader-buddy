'use strict';

const { t } = require('./locale');

// Shared HTTP error builder and book/account identifier checks for the Local/VPS server.
const SAFE_BOOK_ID = /^[A-Za-z0-9_-]{1,128}$/;

function httpError(statusCode, message) {
    return Object.assign(new Error(message), { statusCode });
}

function isSafeBookId(bookId) {
    return typeof bookId === 'string' && SAFE_BOOK_ID.test(bookId);
}

function validUid(uid) {
    if (typeof uid !== 'string' || !uid || uid.length > 128 || /[\\/\0]/.test(uid)) {
        throw httpError(400, t('server.badAccountId'));
    }
    return uid;
}

module.exports = { SAFE_BOOK_ID, httpError, isSafeBookId, validUid };
