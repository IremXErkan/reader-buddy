import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createCloudSpeech } from '../../reader-core/reader-cloud-speech.js';

test('a failed prefetch frees its slot without endlessly requesting the same text', async () => {
    const requests = [];
    const speech = createCloudSpeech({
        async *stream(text, voice, rate, signal) {
            requests.push({ text, signal });
            if (text === 'offline') {
                await setImmediate();
                throw new Error('No audio');
            }
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        }
    });
    try {
        const next = ['first', 'offline', 'third', 'fourth'];
        speech.prepare(next, 'voice');
        assert.deepEqual(requests.map(r => r.text), next.slice(0, 3));
        await setImmediate();
        await setImmediate();
        speech.prepare(next, 'voice');
        assert.deepEqual(requests.map(r => r.text), next);
    } finally {
        speech.cancel();
    }
    assert.ok(requests.every(r => r.signal.aborted));
});

test('the next page stays buffered while its text is loading, and a changed voice cancels that audio', async () => {
    const requests = [];
    const speech = createCloudSpeech({
        async *stream(text, voice, rate, signal) {
            requests.push({ text, signal });
            yield { audio: new Uint8Array([1]) };
        }
    });
    speech.prepare(['end of page', 'after blank page'], 'voice');
    await setImmediate();
    speech.prepare(['end of page'], 'voice', 1, true);
    speech.prepare(['end of page', 'after blank page'], 'voice');
    assert.equal(requests.length, 2);
    assert.ok(requests.every(r => !r.signal.aborted));
    speech.prepare(['end of page'], 'another voice');
    assert.ok(requests.slice(0, 2).every(r => r.signal.aborted));
    assert.equal(requests.length, 3);
    speech.cancel();
});
