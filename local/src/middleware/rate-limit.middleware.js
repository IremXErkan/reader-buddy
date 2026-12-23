'use strict';

const { t } = require('../utils/locale');
// Fair use of the expensive endpoints: a token bucket per account (`perMinute` requests a minute, bursts of `burst`)
// answers 429 with Retry-After when empty, and an optional concurrency limit queues up to `queueSize` overflow
// requests for up to `queueTimeoutMs` before answering 503.
// Settings: RATE_<NAME>_PER_MIN, RATE_<NAME>_BURST, <NAME>_CONCURRENCY, <NAME>_QUEUE_SIZE, <NAME>_QUEUE_TIMEOUT_MS.

function createRateLimit(name, {
    perMinute,
    burst,
    concurrency = 0,
    queueSize = 0,
    queueTimeoutMs = 15_000,
    now = Date.now
} = {}) {
    const key = name.toUpperCase().replace(/-/g, '_');
    perMinute = Number(process.env[`RATE_${key}_PER_MIN`]) || perMinute;
    burst = Number(process.env[`RATE_${key}_BURST`]) || burst;
    concurrency = Number(process.env[`${key}_CONCURRENCY`]) || concurrency;
    const envQueue = process.env[`${key}_QUEUE_SIZE`];
    if (envQueue !== undefined && envQueue !== '') queueSize = Math.max(0, Number(envQueue) || 0);
    const envTimeout = process.env[`${key}_QUEUE_TIMEOUT_MS`];
    if (envTimeout !== undefined && envTimeout !== '') queueTimeoutMs = Math.max(100, Number(envTimeout) || queueTimeoutMs);

    const buckets = new Map();   // account -> { tokens, at }
    const waiters = [];
    let running = 0;

    /** Seconds until the account may make a request (0: it may, and one is taken). */
    function take(account) {
        const time = now();
        let bucket = buckets.get(account);
        if (!bucket) {
            // Full buckets of idle accounts are forgotten now and then.
            if (buckets.size > 10000) {
                for (const [other, entry] of buckets) {
                    if (entry.tokens + (time - entry.at) * perMinute / 60000 >= burst) buckets.delete(other);
                }
            }
            buckets.set(account, bucket = { tokens: burst, at: time });
        }
        bucket.tokens = Math.min(burst, bucket.tokens + (time - bucket.at) * perMinute / 60000);
        bucket.at = time;
        if (bucket.tokens < 1) return Math.ceil((1 - bucket.tokens) * 60 / perMinute);
        bucket.tokens -= 1;
        return 0;
    }

    function sendBusy(res) {
        if (res.destroyed || res.headersSent) return;
        res.set('Retry-After', '2');
        res.status(503).json({ error: t('server.busy'), code: 'busy', retryAfter: 2 });
    }

    function admit(res, next) {
        running++;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            running = Math.max(0, running - 1);
            drain();
        };
        res.once('close', release);
        try {
            next();
        } catch (error) {
            release();
            throw error;
        }
    }

    function drain() {
        while (running < concurrency && waiters.length) {
            const waiter = waiters.shift();
            if (waiter.done) continue;
            waiter.done = true;
            clearTimeout(waiter.timer);
            if (waiter.res.destroyed || waiter.res.writableEnded) continue;
            admit(waiter.res, waiter.next);
        }
    }

    function middleware(req, res, next) {
        const wait = take(req.user?.uid || req.ip);
        if (wait) {
            res.set('Retry-After', String(wait));
            return res.status(429).json({ error: t('server.tooMany'), code: 'rate-limited', retryAfter: wait });
        }
        if (!concurrency) return next();
        if (running < concurrency) return admit(res, next);
        if (queueSize <= 0 || waiters.length >= queueSize) return sendBusy(res);

        const waiter = { res, next, done: false, timer: null };
        waiter.timer = setTimeout(() => {
            if (waiter.done) return;
            waiter.done = true;
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            sendBusy(res);
        }, queueTimeoutMs);
        waiter.timer.unref?.();
        res.once('close', () => {
            if (waiter.done) return;
            waiter.done = true;
            clearTimeout(waiter.timer);
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
        });
        waiters.push(waiter);
    }

    return {
        take,
        middleware,
        get running() { return running; },
        get queued() { return waiters.length; }
    };
}

module.exports = { createRateLimit };
