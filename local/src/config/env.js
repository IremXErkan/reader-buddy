'use strict';

const path = require('node:path');

const listSetting = value => String(value || '').split(',').map(item => item.trim()).filter(Boolean);

function loadConfig({ localDir = path.resolve(__dirname, '..', '..'), env = process.env } = {}) {
    const mode = env.READER_MODE === 'vps' ? 'vps' : 'local';
    const dataDir = path.resolve(env.DATA_DIR || env.READER_DEFAULT_DATA_DIR || localDir);
    const uploadsDir = path.join(dataDir, 'uploads');
    const coversDir = path.join(uploadsDir, 'covers');
    const layoutCacheDir = path.join(dataDir, 'layout-cache');
    return {
        mode,
        port: Number(env.PORT) || 3000,
        host: env.HOST || (mode === 'vps' ? '127.0.0.1' : '0.0.0.0'),
        localDir,
        frontendDistDir: path.resolve(localDir, '..', 'frontend', 'dist'),
        sharedDir: path.join(localDir, '..', 'reader-core'),
        dataDir,
        uploadsDir,
        coversDir,
        layoutCacheDir,
        maxUploadMb: Math.max(1, Number(env.MAX_UPLOAD_MB) || 1024),
        workerSecret: (env.WORKER_SECRET || '').trim(),
        speechEnabled: env.DISABLE_SPEECH !== 'true',
        ocrLeaseSeconds: Number(env.OCR_LEASE_SECONDS || 300),
        maxPendingPages: Number(env.TEXT_LAYER_MAX_PENDING_PAGES) || 3000,
        extensionOrigins: listSetting(env.READER_EXTENSION_ORIGINS ?? 'chrome-extension://eihojopagnlgfggmnkkebbafdhmdehik'),
        adminUids: listSetting(env.ADMIN_UIDS),
        adminEmails: listSetting(env.ADMIN_EMAILS).map(email => email.toLowerCase()),
        aiEnabled: env.READER_AI !== 'off' && (mode === 'local' || Boolean(env.READER_AI_ORIGIN)),
        aiOrigin: env.READER_AI_ORIGIN || ''
    };
}

module.exports = { loadConfig, listSetting };
