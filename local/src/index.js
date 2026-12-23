'use strict';

// File reads, zlib and crypto share libuv's thread pool (4 threads by default): with many readers, chapter, cover and
// cache reads queue behind each other. Set before anything uses the pool; UV_THREADPOOL_SIZE in the environment wins.
process.env.UV_THREADPOOL_SIZE ||= '16';

const os = require('node:os');
const path = require('node:path');
require('dotenv').config({ path: process.env.READER_ENV_FILE || path.join(__dirname, '..', '.env'), quiet: true });

const { createApp } = require('./app');

function getLocalIP() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) return iface.address;
        }
    }
    return '127.0.0.1';
}

const instance = createApp();
const { app, config, textLayerJobs, wake, shutdown } = instance;

const server = app.listen(config.port, config.host, () => {
    const localIp = getLocalIP();
    console.log('\n=================================================');
    console.log('📚 Ink Reader Sunucusu Çalışıyor!');
    console.log('=================================================');
    console.log(`👉 Bilgisayarınızdan erişmek için: http://localhost:${config.port}`);
    console.log(`👉 Telefonunuzdan erişmek için   : http://${localIp}:${config.port}`);
    console.log('=================================================\n');
});

const leaseRecovery = setInterval(() => textLayerJobs.recoverExpired(), 15_000);
leaseRecovery.unref();
wake();

let closing = false;
async function shutdownServer() {
    if (closing) return;
    closing = true;
    clearInterval(leaseRecovery);
    server.close();
    await shutdown();
}

process.once('SIGINT', () => { shutdownServer().catch(error => console.error(error)); });
process.once('SIGTERM', () => { shutdownServer().catch(error => console.error(error)); });

module.exports = { server, shutdownServer, ...instance };
