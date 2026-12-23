'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const createSpeech = require('./speech');
const { wordIndices } = createSpeech;
const { speechParts } = require('../reader-core/edge-speech.js');

test('the TTS API words land on their characters in order; a word read differently is left out', () => {
    const text = 'Merhaba! Bu, Reader uygulamasının denemesidir. İkinci cümle: bu.';
    const words = ['Merhaba', 'Bu', 'Reader', 'uygulamasının', 'denemesidir', 'iki', 'İkinci', 'cümle', 'bu']
        .map((word, k) => ({ text: word, offset: 100 * k + 0.4 }));
    const placed = wordIndices(text, words);
    assert.deepEqual(placed.map(word => text.slice(word.charIndex).split(/[\s,.:!]/u)[0]),
        ['Merhaba', 'Bu', 'Reader', 'uygulamasının', 'denemesidir', 'İkinci', 'cümle', 'bu']);
    // "iki" is inside "İkinci" ahead, but a word is searched from the end of the one before: it does not jump back.
    assert.ok(placed.every((word, k) => !k || word.charIndex > placed[k - 1].charIndex));
    assert.deepEqual(placed.slice(0, 2).map(word => word.offset), [0, 100]);
    // Case may differ (a sentence-initial word read lower-case).
    assert.deepEqual(wordIndices('Hello World', [{ text: 'hello', offset: 5 }, { text: 'world', offset: 9 }]).map(word => word.charIndex), [0, 6]);
});

test('when disabled, voices, connection and stream reject with 503 while invalid input still rejects with 400', async () => {
    const speech = createSpeech({ enabled: false });
    await assert.rejects(() => speech.voices(), err => err.statusCode === 503);
    await assert.rejects(() => speech.connection(), err => err.statusCode === 503);
    await assert.rejects(() => speech.check('', 'tr-TR-EmelNeural', 1), err => err.statusCode === 400);
    await assert.rejects(() => speech.check('Merhaba', 'tr-TR-EmelNeural', 1), err => err.statusCode === 503);
    await assert.rejects(() => speech.stream('Merhaba', 'tr-TR-EmelNeural', 1, () => {}).done, err => err.statusCode === 503);
});

test('createSpeech streams multi-part MP3 audio and word offsets, retries pre-audio drops, and cancels cleanly', async () => {
    let streamCalls = 0;
    const seenParts = [];
    const seenRates = [];
    let closedCount = 0;
    const mockVoices = [{ ShortName: 'tr-TR-EmelNeural', Locale: 'tr-TR', Gender: 'Female', FriendlyName: 'Emel' }];

    const speech = createSpeech({
        retryMs: 5,
        connect: async () => 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?Sec-MS-GEC=test',
        createClient: () => {
            let attemptIndex = -1;
            let partCount = 0;
            return {
                async getVoices() { return mockVoices; },
                async setMetadata(voice, format, opts) {
                    attemptIndex = streamCalls++;
                    assert.equal(voice, 'tr-TR-EmelNeural');
                    assert.equal(format, 'audio-24khz-48kbitrate-mono-mp3');
                    assert.equal(opts.wordBoundaryEnabled, true);
                },
                toStream(part, options) {
                    seenParts.push(part);
                    seenRates.push(options.rate);
                    const audioStream = new Readable({ read() {} });
                    const metadataStream = new Readable({ read() {} });
                    const currentPart = partCount++;
                    queueMicrotask(() => {
                        if (attemptIndex === 0) {
                            audioStream.destroy(new Error('No audio data received'));
                            return;
                        }
                        const words = part.replace(/&amp;/g, '&').split(/\s+/).filter(Boolean);
                        // Send two metadata items (one concatenated in a single chunk) to verify parsing.
                        const items = words.map((word, idx) => JSON.stringify({
                            Metadata: [{ Type: 'WordBoundary', Data: { Offset: idx * 1_000_000, Duration: 500_000, text: { Text: word.replace(/&/g, '&amp;') } } }]
                        }));
                        metadataStream.push(Buffer.from(items.slice(0, 2).join('\n')));
                        for (const extra of items.slice(2)) metadataStream.push(Buffer.from(extra));
                        audioStream.push(Buffer.alloc(4800, currentPart + 1));
                        audioStream.push(null);
                    });
                    return { audioStream, metadataStream };
                },
                close() { closedCount++; }
            };
        }
    });

    await speech.check('Merhaba', 'tr-TR-EmelNeural', 1.5);
    await assert.rejects(() => speech.check('Merhaba', 'unknown-voice', 1), err => err.statusCode === 400);

    const conn = await speech.connection();
    assert.match(conn.url, /^wss:\/\/speech\.platform\.bing\.com\//);
    assert.ok(conn.expires > Date.now());

    const longText = 'kelime & söz '.repeat(400).trim();
    const expectedParts = speechParts(longText);
    assert.equal(expectedParts.length, 2);

    const events = [];
    await speech.stream(longText, 'tr-TR-EmelNeural', 1.5, ev => events.push(ev)).done;
    // First attempt failed before any audio, second succeeded on both parts (plus 1 voices client).
    assert.equal(streamCalls, 2);
    assert.equal(closedCount, 3);
    assert.deepEqual(seenParts, [expectedParts[0], ...expectedParts]);
    assert.deepEqual(seenRates, ['+50%', '+50%', '+50%']);

    const audioBytes = events.filter(e => e.audio).reduce((sum, e) => sum + Buffer.from(e.audio, 'base64').length, 0);
    assert.equal(audioBytes, 9600);
    const words = events.filter(e => e.word).map(e => e.word);
    const firstPartWords = expectedParts[0].replace(/&amp;/g, '&').split(/\s+/).length;
    assert.equal(words[0].offset, 0);
    assert.equal(words[firstPartWords].offset, 800);
    assert.ok(words.every((w, i) => !i || w.charIndex > words[i - 1].charIndex));
    assert.ok(words.some(w => longText[w.charIndex] === '&'));

    // Cancel aborts with 499.
    const hangingSpeech = createSpeech({
        createClient: () => ({
            async setMetadata() {},
            toStream() {
                return {
                    audioStream: new Readable({ read() {} }),
                    metadataStream: new Readable({ read() {} })
                };
            },
            close() {}
        })
    });
    const req = hangingSpeech.stream('Bekle', 'tr-TR-EmelNeural', 1, () => {});
    req.cancel();
    await assert.rejects(() => req.done, err => err.statusCode === 499);
});
