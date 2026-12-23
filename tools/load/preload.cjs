'use strict';
// Loaded only by the load test (`node -r tools/load/preload.cjs local/server.js`); the server itself has no test hook.
// 1. Google's Firebase token certificates are answered with the load test's own public key (LOAD_CERTS_FILE), so
//    the server verifies real RS256 tokens of thousands of test accounts exactly as it does in production.
// 2. Every second the server's event-loop delay, CPU and memory go to LOAD_METRICS_FILE as one JSON line.
const fs = require('fs');
const https = require('https');
const { EventEmitter } = require('events');
const { monitorEventLoopDelay } = require('perf_hooks');

const certsFile = process.env.LOAD_CERTS_FILE;
if (certsFile) {
    const body = fs.readFileSync(certsFile, 'utf8');
    const realGet = https.get;
    https.get = function get(url, ...rest) {
        if (String(url).includes('securetoken@system.gserviceaccount.com')) {
            const callback = rest.find(item => typeof item === 'function');
            const request = new EventEmitter();
            const response = new EventEmitter();
            Object.assign(response, { statusCode: 200, headers: { 'cache-control': 'public, max-age=86400' } });
            process.nextTick(() => {
                callback(response);
                response.emit('data', body);
                response.emit('end');
            });
            return request;
        }
        return realGet.call(this, url, ...rest);
    };
}

// -r also loads this file in every worker thread: only the main thread (the one serving requests) is measured.
const metricsFile = require('worker_threads').isMainThread && process.env.LOAD_METRICS_FILE;
if (metricsFile) {
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    let cpu = process.cpuUsage();
    let at = process.hrtime.bigint();
    const timer = setInterval(() => {
        const nowCpu = process.cpuUsage();
        const now = process.hrtime.bigint();
        const wall = Number(now - at) / 1000;
        const line = {
            t: Date.now(),
            // The histogram holds whole sampling intervals (10 ms when idle): the delay is what exceeds the interval.
            loopP50: Math.max(0, delay.percentile(50) / 1e6 - 10), loopP99: Math.max(0, delay.percentile(99) / 1e6 - 10),
            loopMax: Math.max(0, delay.max / 1e6 - 10),
            cpu: ((nowCpu.user - cpu.user) + (nowCpu.system - cpu.system)) / wall,
            rss: process.memoryUsage.rss(), heap: process.memoryUsage().heapUsed
        };
        cpu = nowCpu; at = now;
        delay.reset();
        fs.appendFile(metricsFile, JSON.stringify(line) + '\n', () => {});
    }, 1000);
    timer.unref();
}
