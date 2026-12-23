'use strict';

const { t } = require('../utils/locale');

function sendError(res, error) {
    if (error?.retryAfter && !res.headersSent) res.set('Retry-After', String(error.retryAfter));
    if (!res.headersSent) {
        res.status(Number.isInteger(error?.statusCode) ? error.statusCode : 500)
            .json({ error: error?.message || t('server.failed') });
    }
}

function notFoundHandler(req, res) {
    res.status(404).json({ error: t('server.noPath') });
}

function errorHandler(error, req, res, _next) {
    if (!Number.isInteger(error?.statusCode)) console.error('Unhandled API error:', error);
    sendError(res, error);
}

module.exports = { sendError, notFoundHandler, errorHandler };
