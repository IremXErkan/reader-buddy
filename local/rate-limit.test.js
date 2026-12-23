'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRateLimit } = require('./src/middleware/rate-limit.middleware');

test('a token bucket per account answers how long to wait; another account has its own', () => {
    let clock = 0;
    const limit = createRateLimit('test', { perMinute: 60, burst: 3, now: () => clock });
    assert.deepEqual([limit.take('a'), limit.take('a'), limit.take('a')], [0, 0, 0]);
    assert.equal(limit.take('a'), 1, 'The burst is used up: one token a second');
    assert.equal(limit.take('b'), 0);
    clock += 1000;
    assert.equal(limit.take('a'), 0);
});

test('the middleware answers 429 with Retry-After, and 503 beyond the requests that may run at once', () => {
    const limit = createRateLimit('test-two', { perMinute: 60, burst: 2, concurrency: 1 });
    const response = () => {
        const res = { headers: {}, listeners: [], set(name, value) { this.headers[name] = value; return this; },
            status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; },
            once(event, listener) { this.listeners.push(listener); } };
        return res;
    };
    const first = response();
    let passed = 0;
    limit.middleware({ user: { uid: 'a' } }, first, () => passed++);
    const second = response();
    limit.middleware({ user: { uid: 'a' } }, second, () => passed++);
    assert.equal(passed, 1);
    assert.deepEqual([second.code, second.headers['Retry-After']], [503, '2'], 'One request runs at a time');
    first.listeners.forEach(listener => listener());
    const third = response();
    limit.middleware({ user: { uid: 'a' } }, third, () => passed++);
    assert.deepEqual([third.code, third.body.code], [429, 'rate-limited']);
    assert.ok(Number(third.headers['Retry-After']) >= 1);
});

test('with queueSize configured, overflow waits for a free slot instead of failing with 503 immediately', async () => {
    const limit = createRateLimit('test-queue', { perMinute: 60, burst: 10, concurrency: 1, queueSize: 1, queueTimeoutMs: 200 });
    const makeRes = () => {
        const listeners = [];
        return {
            headers: {}, destroyed: false, writableEnded: false,
            set(name, value) { this.headers[name] = value; return this; },
            status(code) { this.code = code; return this; },
            json(body) { this.body = body; return this; },
            once(event, listener) { if (event === 'close') listeners.push(listener); },
            close() { this.writableEnded = true; for (const fn of [...listeners]) fn(); }
        };
    };
    const r1 = makeRes(), r2 = makeRes(), r3 = makeRes();
    const order = [];
    limit.middleware({ user: { uid: 'a' } }, r1, () => order.push('r1'));
    limit.middleware({ user: { uid: 'b' } }, r2, () => order.push('r2'));
    limit.middleware({ user: { uid: 'c' } }, r3, () => order.push('r3'));
    assert.deepEqual(order, ['r1']);
    assert.equal(limit.running, 1);
    assert.equal(limit.queued, 1);
    assert.equal(r3.code, 503, 'Request beyond queueSize gets 503');

    r1.close();
    assert.deepEqual(order, ['r1', 'r2'], 'Queued request is admitted as soon as r1 closes');
    assert.equal(limit.running, 1);
    assert.equal(limit.queued, 0);
    r2.close();
    assert.equal(limit.running, 0);

    // Timeout case
    const r4 = makeRes(), r5 = makeRes();
    limit.middleware({ user: { uid: 'a' } }, r4, () => order.push('r4'));
    limit.middleware({ user: { uid: 'b' } }, r5, () => order.push('r5'));
    await new Promise(resolve => setTimeout(resolve, 260));
    assert.equal(r5.code, 503, 'Queued request times out with 503');
    assert.equal(limit.queued, 0);
    r4.close();
    assert.equal(limit.running, 0);
});
