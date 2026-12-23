// The TTS API's direct path (local/edge-speech.js) against a local stand-in of the voice service: the same messages
// edge-tts exchanges, so nothing goes to Microsoft.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createEdgeSpeech, speechParts, serviceVoice, isEdge, generateSecMsGec, directConnectionUrl } from '../reader-core/edge-speech.js';

const require = createRequire(import.meta.url);
const { WebSocketServer, WebSocket } = require('ws');

/** A stand-in service: `behave(connection index)` returns 'drop' (closes without audio) or 'speak'. Each ssml part is
 *  answered with turn.start, one word boundary per word, `bytes` of audio in two frames and turn.end. */
async function service(t, { behave = () => 'speak', bytes = 4800 } = {}) {
    const server = new WebSocketServer({ port: 0 });
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const seen = { connections: 0, parts: [], voices: [] };
    server.on('connection', socket => {
        const mode = behave(seen.connections++);
        socket.on('message', (data, binary) => {
            const message = String(data);
            if (binary || !message.includes('Path:ssml')) return;
            if (mode === 'drop') return socket.terminate();
            const ssml = message.slice(message.indexOf('\r\n\r\n') + 4);
            seen.voices.push(/voice name='([^']+)'/.exec(ssml)[1]);
            const spoken = /<prosody[^>]*>([\s\S]*)<\/prosody>/.exec(ssml)[1];
            seen.parts.push(spoken);
            socket.send('X-RequestId:x\r\nPath:turn.start\r\n\r\n{}');
            spoken.split(/\s+/).filter(Boolean).forEach((word, index) => {
                socket.send('X-RequestId:x\r\nContent-Type:application/json\r\nPath:audio.metadata\r\n\r\n' + JSON.stringify({
                    Metadata: [{ Type: 'WordBoundary', Data: { Offset: index * 1_000_000, Duration: 500_000, text: { Text: word, Length: word.length } } }]
                }));
            });
            for (const size of [bytes / 2, bytes / 2]) {
                const header = Buffer.from('X-RequestId:x\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n');
                const frame = Buffer.alloc(2 + header.length + size, 7);
                frame.writeUInt16BE(header.length, 0);
                header.copy(frame, 2);
                socket.send(frame);
            }
            socket.send('X-RequestId:x\r\nPath:turn.end\r\n\r\n{}');
        });
    });
    return { url: `ws://127.0.0.1:${server.address().port}/edge/v1?TrustedClientToken=t`, seen };
}

async function collect(stream) {
    const events = [];
    for await (const event of stream) events.push(event);
    return events;
}

test('a long stretch goes in edge-tts’s parts; later parts’ word times follow the earlier parts’ audio', async t => {
    const { url, seen } = await service(t, { bytes: 4800 });
    const speak = createEdgeSpeech({ connection: async () => ({ url }), WebSocketClass: WebSocket });
    const text = 'kelime & söz '.repeat(400).trim();
    const parts = speechParts(text);
    assert.equal(parts.length, 2, 'More than 4096 bytes with spaces: two parts');
    const events = await collect(speak(text, 'tr-TR-EmelNeural', 1.5));
    assert.deepEqual(seen.parts, parts);
    assert.deepEqual(seen.voices, [serviceVoice('tr-TR-EmelNeural'), serviceVoice('tr-TR-EmelNeural')]);
    const audio = events.filter(event => event.audio);
    assert.equal(audio.reduce((sum, event) => sum + event.audio.length, 0), 9600);
    const words = events.filter(event => event.word).map(event => event.word);
    const firstPartWords = parts[0].split(/\s+/).length;
    assert.equal(words[0].offset, 0);
    // 4800 bytes of 48 kbps audio = 800 ms before the second part's first word.
    assert.equal(words[firstPartWords].offset, 800);
    assert.ok(words.every((word, i) => !i || word.charIndex > words[i - 1].charIndex), 'Words follow the text');
    assert.equal(text.slice(words.at(-1).charIndex, words.at(-1).charIndex + 3), 'söz');
    assert.ok(words.some(word => text[word.charIndex] === '&'), 'An escaped & is found as & in the text');
});

test('a stretch the service drops before audio is asked again, and given up after three tries', async t => {
    const flaky = await service(t, { behave: index => index < 2 ? 'drop' : 'speak' });
    const speak = createEdgeSpeech({ connection: async () => ({ url: flaky.url }), WebSocketClass: WebSocket, retryMs: 10 });
    assert.ok((await collect(speak('Merhaba dünya.', 'tr-TR-EmelNeural', 1))).some(event => event.audio));
    assert.equal(flaky.seen.connections, 3);

    const refusing = await service(t, { behave: () => 'drop' });
    const never = createEdgeSpeech({ connection: async () => ({ url: refusing.url }), WebSocketClass: WebSocket, retryMs: 10 });
    await assert.rejects(collect(never('Merhaba dünya.', 'tr-TR-EmelNeural', 1)));
    assert.equal(refusing.seen.connections, 3);
});

test('stopping a stretch closes its connection', async t => {
    const { url } = await service(t);
    const speak = createEdgeSpeech({ connection: async () => ({ url }), WebSocketClass: WebSocket });
    const controller = new AbortController();
    const events = [];
    await assert.rejects(async () => {
        for await (const event of speak('Bir iki üç dört beş.', 'tr-TR-EmelNeural', 1, controller.signal)) {
            events.push(event);
            controller.abort();
        }
    }, error => error.name === 'AbortError');
    assert.equal(events.length, 1);
});

test('only Edge reaches the service itself', () => {
    assert.equal(isEdge('Mozilla/5.0 (Windows NT 10.0) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0'), true);
    assert.equal(isEdge('Mozilla/5.0 (Linux; Android 14) Chrome/143.0.0.0 Mobile Safari/537.36 EdgA/143.0.0.0'), true);
    assert.equal(isEdge('Mozilla/5.0 (iPhone) Version/18.0 EdgiOS/143.0.0.0 Mobile/15E148 Safari/605.1.15'), true);
    assert.equal(isEdge('Mozilla/5.0 (X11; Linux x86_64) Chrome/143.0.0.0 Safari/537.36'), false);
    assert.equal(isEdge('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0'), false);
});

test('the direct connection Sec-MS-GEC v2 token matches edge-tts 7.3.1 test vectors', () => {
    // edge_tts.drm.generate_sec_ms_gec_v2(t) for the same times.
    assert.equal(generateSecMsGec(1761700000), '84E6B49484FD1EEE-3D64CA0CE3AB33BE4AAA10FDC810DFDFE8DE45BCDDBB761839E233C0DC788843');
    assert.equal(generateSecMsGec(1793000123.7), '2D53AE79BABA1836-B8B1E1EB63A0281B58B809609078BF1D6D5147978D4835960D423F7C73F4B098');
    assert.match(directConnectionUrl(), /^wss:\/\/speech\.platform\.bing\.com\/.+&Sec-MS-GEC=[0-9A-F]{16}-[0-9A-F]{64}&Sec-MS-GEC-Version=2-143\.0\.3650\.75$/u);
});
