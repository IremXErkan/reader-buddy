// The TTS API's audio straight from Microsoft's voice service (Local/VPS, Edge only). The service is Edge Read
// Aloud's: it accepts Edge's user agent (Edg/, EdgA/, EdgiOS/) and answers 403 to every other browser, whatever the
// origin (measured 2026-10-28). A reader in Edge takes the audio over its own connection, so the server's address
// carries no audio; the server only lends the address with edge-tts's current 5-minute token (GET
// /api/speech/connection), so a change in Microsoft's token follows edge-tts updates. The messages are edge-tts's
// (communicate.py): speech.config, then one ssml request per <= 4096-byte part, audio frames, word boundaries,
// turn.end. Events are the server stream's: { audio: Uint8Array } and { word: { charIndex, offset ms } }.

import { t } from '../frontend/src/i18n/index.js';

export const isEdge = (userAgent = globalThis.navigator?.userAgent || '') => /\bEdg(?:A|iOS)?\//.test(userAgent);

const PART_BYTES = 4096;
const IDLE_MS = 30000;
const ATTEMPTS = 3;
const encoder = new TextEncoder();
const hex = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
const escapeXml = text => text.replace(/[&<>]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]);
const unescapeXml = text => text.replace(/&lt;|&gt;|&amp;/g, entity => ({ '&lt;': '<', '&gt;': '>', '&amp;': '&' })[entity]);

// The service's own address without a Reader server (the browser extension, extension/speech.js): edge-tts 7.3.1's
// Sec-MS-GEC v2 (drm.py generate_sec_ms_gec_v2: a SHA-256 of the 5-minute Windows time and the client token with its
// changed constants, and its CS64 checksum), ported as it is. edge-speech.test.mjs ties it to that edge-tts version: a
// new edge-tts (document-ocr-requirements.txt) means porting its token again.
const WIN_EPOCH = 11644473600n;
const S_TO_NS = 1000000000n;
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const SEC_MS_GEC_VERSION = '2-143.0.3650.75';

const _SHA256_INITIAL = [0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19];
const _SHA256_STATE = [0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A, 0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2];
const _SHA256_SCHEDULE = [0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA, 0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6, 0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33, 0xD258B060, 0x72766564];
const _SHA256_ROUND_CONSTANTS = [
    0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
    0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
    0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
    0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
    0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
    0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
    0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
    0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2
];
const _SHA256_BLOCK_CONSTANTS = [..._SHA256_ROUND_CONSTANTS.slice(0, 14), 0xC9DC06A7, ..._SHA256_ROUND_CONSTANTS.slice(15)];
const _CS64_COEFFICIENTS = [
    [0xE82E91B1, 0xB32700D0], [0x44DE24C6, 0x88DFF51D], [0x3BEB65BC, 0x29514038], [0xC89C5933, 0xB328CBDF],
    [0x8D1EC211, 0xD405B4D5], [0x314EF5D5, 0x26E55F3C], [0xE92491B1, 0x607801C6], [0xF0A5B9D5, 0x82B2C1FB],
    [0x06064CF3, 0xFA51A3DA], [0xDA79FA60, 0x207CC464], [0xBED20560, 0x3C3C74F3], [0x89F9C9F8, 0xD2D14B61],
    [0x35FA38C6, 0xBB04A2C1], [0xCB49E3C6, 0xC5626167]
];
const _CS64_FACTOR = 0x82893933;
const _CS64_ADJUSTMENT0 = 0xF2F90B1A;
const _CS64_ADJUSTMENT1 = 0x0B1A0000;

const u32 = n => Number(BigInt(n) & 0xFFFFFFFFn);
const rol16 = v => u32((v << 16) | (v >>> 16));
const sigma0 = v => u32((v >>> 7) ^ (v << 25) ^ (v >>> 18) ^ (v << 14) ^ (v >>> 3));
const sigma1 = v => u32((v >>> 17) ^ (v << 15) ^ (v >>> 19) ^ (v << 13) ^ (v >>> 10));

function sha256Rounds(state, words, firstRound = 0) {
    let [a, b, c, d, e, f, g, h] = state;
    const constants = firstRound === 14 ? _SHA256_BLOCK_CONSTANTS : _SHA256_ROUND_CONSTANTS;
    for (let i = firstRound; i < 64; i++) {
        const s1 = u32((e >>> 6) ^ (e << 26) ^ (e >>> 11) ^ (e << 21) ^ (e >>> 25) ^ (e << 7));
        const ch = u32((e & f) ^ ((~e) & g));
        const t1 = u32(h + s1 + ch + constants[i] + words[i]);
        const s0 = u32((a >>> 2) ^ (a << 30) ^ (a >>> 13) ^ (a << 19) ^ (a >>> 22) ^ (a << 10));
        const maj = u32((a & b) ^ (a & c) ^ (b & c));
        const t2 = u32(s0 + maj);
        h = g; g = f; f = e; e = u32(d + t1); d = c; c = b; b = a; a = u32(t1 + t2);
    }
    return [a, b, c, d, e, f, g, h];
}

function expandSchedule(words, firstWord = 16) {
    for (let i = firstWord; i < 64; i++) {
        words.push(u32(sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]));
    }
}

function sha256Init(data) {
    const words = new Array(14).fill(0);
    words.push((data[0] << 16) | (data[1] << 8) | data[2]);
    words.push((data[3] << 24) | (data[4] << 16) | (data[5] << 8) | data[6]);
    for (let i = 16; i < 30; i++) {
        let val = _SHA256_SCHEDULE[i - 16];
        if (i - 2 >= 14) val += (i === 16 ? (sigma1(words[i - 2]) ^ 0x000B92C0) : sigma1(words[i - 2]));
        if (i - 7 >= 14) val += words[i - 7];
        if (i - 15 >= 14) val += (i === 29 ? (sigma0(words[i - 15]) ^ 0x059C0B80) : sigma0(words[i - 15]));
        words.push(u32(val));
    }
    words.push(u32(sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + 0xC9DC06A7 - _SHA256_ROUND_CONSTANTS[14]));
    expandSchedule(words, 31);
    const working = sha256Rounds(_SHA256_STATE, words, 14);
    return _SHA256_INITIAL.map((x, idx) => u32(x + working[idx]));
}

function sha256Digest(data) {
    const length = 57 + data.length;
    const padLen = (55 - length) % 64;
    const totalPad = padLen >= 0 ? padLen : padLen + 64;
    const padded = new Uint8Array(data.length - 7 + 1 + totalPad + 8);
    padded.set(data.subarray(7), 0);
    padded[data.length - 7] = 0x80;
    const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
    view.setBigUint64(padded.length - 8, BigInt(length * 8), false);
    let state = sha256Init(data.subarray(0, 7));
    for (let offset = 0; offset < padded.length; offset += 64) {
        const words = [];
        for (let i = 0; i < 16; i++) words.push(view.getUint32(offset + i * 4, false));
        expandSchedule(words);
        const working = sha256Rounds(state, words);
        state = state.map((x, idx) => u32(x + working[idx]));
    }
    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    state.forEach((val, idx) => outView.setUint32(idx * 4, val, false));
    return out;
}

function cs64Digest(data, digest) {
    const dView = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
    let keyA = dView.getUint32(0, true) | 1;
    let keyB = dView.getUint32(4, true) | 1;
    const factors = [u32(Math.imul(keyA, _CS64_FACTOR)), u32(Math.imul(keyB, _CS64_FACTOR))];
    const terms = _CS64_COEFFICIENTS.map(([c], idx) => u32(Math.imul(c, factors[idx % 2])));
    const offsets = _CS64_COEFFICIENTS.map(([, o]) => o);

    const padLen = (4 - ((data.length + 1) % 4)) % 4;
    const full = new Uint8Array(1 + data.length + padLen);
    full.set(data, 1);
    const fullView = new DataView(full.buffer);
    const words = [];
    for (let i = 0; i < full.length; i += 4) words.push(fullView.getUint32(i, true));
    if (words.length % 2) words.push(0);

    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        let term = u32(Math.imul(w, i % 2 === 0 ? keyA : keyB));
        let offset = u32(Math.imul(rol16(w), i % 2 === 0 ? 0xEF0569FB : 0xC31713DB));
        if (i === 0) {
            term = u32(term + Math.imul(_CS64_ADJUSTMENT0, factors[0]));
            offset = u32(offset + _CS64_ADJUSTMENT1);
        }
        terms.push(term);
        offsets.push(offset);
    }

    let swapAcc = 0, swapLast = 0, state = 0, acc = 0;
    for (let i = 0; i < terms.length; i += 2) {
        const x = terms[i], y = terms[i + 1];
        let t = rol16(u32(offsets[i] + x));
        let q = u32(Math.imul(t, 0x76F50F34));
        swapAcc = u32(swapAcc + Math.imul(rol16(q), 0xC3EFEA97) + q);
        t = rol16(u32(offsets[i + 1] + y));
        q = u32(Math.imul(t, 0x1881CE3C));
        swapLast = u32(Math.imul(rol16(q), 0x35BD1EC9) + q);
        swapAcc = u32(swapAcc + swapLast);

        state = u32(Math.imul(state, keyA) + x);
        state = u32(Math.imul(rol16(state), 0xCF98B111));
        state = u32(Math.imul(rol16(state), 0x87085B9F));
        state = u32(Math.imul(rol16(state), 0x12CEB96D));
        state = u32(Math.imul(rol16(state), 0x257E1D83));
        acc = u32(acc + state);
        t = u32(Math.imul(state, keyB) + y);
        t = u32(Math.imul(rol16(t), 0xA27416F5));
        t = u32(Math.imul(rol16(t), 0xD38396FF));
        state = u32(Math.imul(rol16(u32(Math.imul(rol16(t), 0x7C932B89))), 0xBFA49F69));
        acc = u32(acc + state);
    }
    return [u32(swapLast ^ state), u32(swapAcc ^ acc)];
}

const hex2 = b => b.toString(16).padStart(2, '0').toUpperCase();
export function generateSecMsGec(timestamp = Date.now() / 1000) {
    let ticks = BigInt(Math.floor(timestamp));
    ticks += WIN_EPOCH;
    ticks -= ticks % 300n;
    ticks = ticks * (S_TO_NS / 100n);
    const strToHash = new TextEncoder().encode(`${ticks}${TRUSTED_CLIENT_TOKEN}`);
    const digest = sha256Digest(strToHash);
    const [c1, c2] = cs64Digest(strToHash, digest);
    const csBuf = new Uint8Array(8);
    new DataView(csBuf.buffer).setUint32(0, c1, true);
    new DataView(csBuf.buffer).setUint32(4, c2, true);
    return Array.from(csBuf, hex2).join('') + '-' + Array.from(digest, hex2).join('');
}

export function directConnectionUrl() {
    return `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${generateSecMsGec()}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
}

export async function fetchDirectVoices() {
    // As edge-tts asks for it (voices.py): with the same token as the connection.
    const res = await fetch('https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list' +
        `?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${generateSecMsGec()}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`);
    if (!res.ok) throw new Error(t('tts.microsoftVoices', { status: res.status }));
    const list = await res.json();
    return list.map(v => ({ name: v.ShortName, locale: v.Locale, gender: v.Gender, label: v.FriendlyName }));
}

/** edge-tts's voice name: en-US-EmmaMultilingualNeural -> Microsoft Server Speech Text to Speech Voice (en-US, EmmaMultilingualNeural). */
export function serviceVoice(voice) {
    const match = /^([a-z]{2,})-([A-Z]{2,})-(.+Neural)$/.exec(voice);
    if (!match) return voice;
    let [, language, region, name] = match;
    const dash = name.indexOf('-');
    if (dash >= 0) { region += '-' + name.slice(0, dash); name = name.slice(dash + 1); }
    return `Microsoft Server Speech Text to Speech Voice (${language}-${region}, ${name})`;
}

/** The reader's speed as the service's rate: 0.5x to 2x (asked faster, the service speaks at 2x). */
export function serviceRate(rate) {
    const percent = Math.round((Math.min(2, Math.max(0.5, Number(rate) || 1)) - 1) * 100);
    return `${percent >= 0 ? '+' : ''}${percent}%`;
}

const lastByte = (bytes, value, before) => bytes.subarray(0, before).lastIndexOf(value);
const asciiTrim = text => text.replace(/^[ \t\n\r\v\f]+|[ \t\n\r\v\f]+$/g, '');

/** The escaped text in parts as edge-tts cuts it (split_text_by_byte_length, 4096 bytes): at the last newline, else
 *  the last space within the limit, never inside an entity. Text with neither within the limit (Japanese, Chinese) is
 *  sent whole, as edge-tts does: the service takes it (5,700 bytes measured), and the same parts give the same audio
 *  and word times as the server path. */
export function speechParts(text) {
    let bytes = encoder.encode(escapeXml(text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')));
    const decoder = new TextDecoder();
    const parts = [];
    while (bytes.length > PART_BYTES) {
        let at = lastByte(bytes, 0x0a, PART_BYTES);
        if (at < 0) at = lastByte(bytes, 0x20, PART_BYTES);
        if (at < 0) at = bytes.length;
        while (at > 0 && lastByte(bytes, 0x26, at) >= 0) {
            const amp = lastByte(bytes, 0x26, at);
            if (bytes.subarray(amp, at).includes(0x3b)) break;
            at = amp;
        }
        const part = asciiTrim(decoder.decode(bytes.subarray(0, at)));
        if (part) parts.push(part);
        bytes = bytes.subarray(at > 0 ? at : 1);
    }
    const rest = asciiTrim(decoder.decode(bytes));
    if (rest) parts.push(rest);
    return parts;
}

/** Maps the spoken words, in order, to their characters in `text` (local/speech.js does the same on the server). */
export function wordMapper(text) {
    const lower = text.toLocaleLowerCase();
    let from = 0;
    return word => {
        const spoken = String(word || '').trim();
        if (!spoken) return null;
        let at = text.indexOf(spoken, from);
        if (at < 0) at = lower.indexOf(spoken.toLocaleLowerCase(), from);
        if (at < 0) return null;
        from = at + spoken.length;
        return at;
    };
}

/** connection(): { url } of the service with a current token. Returns stream(text, voice, rate, signal). As on the
 *  server (local/speech.js), a stretch the service drops before any audio (it does so now and then with new text) is
 *  asked for again, up to three times. */
export function createEdgeSpeech({ connection, WebSocketClass = globalThis.WebSocket, retryMs = 600 }) {
    async function* attempt(text, voice, rate, signal) {
        const { url } = await connection();
        signal?.throwIfAborted();
        const socket = new WebSocketClass(`${url}&ConnectionId=${hex()}`);
        socket.binaryType = 'arraybuffer';
        const parts = speechParts(text);
        const map = wordMapper(text);
        const queue = [];
        let wake = null, failure = null, finished = false, timer = null;
        let part = 0, partBytes = 0, audioBytes = 0, compensation = 0;
        const notify = () => { wake?.(); wake = null; };
        const close = () => { clearTimeout(timer); try { socket.close(); } catch { /* Already closed. */ } };
        const fail = error => { failure ||= error; close(); notify(); };
        const idle = () => { clearTimeout(timer); timer = setTimeout(() => fail(new Error(t('server.ttsSilent'))), IDLE_MS); };
        const aborted = () => fail(signal.reason || new DOMException(t('tts.stopped'), 'AbortError'));
        signal?.addEventListener('abort', aborted, { once: true });
        const now = () => new Date().toString();
        const sendPart = () => socket.send(`X-RequestId:${hex()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${now()}Z\r\nPath:ssml\r\n\r\n` +
            `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${serviceVoice(voice)}'>` +
            `<prosody pitch='+0Hz' rate='${serviceRate(rate)}' volume='+0%'>${parts[part]}</prosody></voice></speak>`);
        // A connection that never opens must also reach the retry / server path.
        idle();
        socket.onopen = () => {
            idle();
            socket.send(`X-Timestamp:${now()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
                '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"true"},' +
                '"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n');
            sendPart();
        };
        socket.onmessage = ({ data }) => {
            idle();
            if (typeof data === 'string') {
                const split = data.indexOf('\r\n\r\n');
                const head = data.slice(0, split);
                if (/^Path:audio\.metadata\r?$/m.test(head)) {
                    for (const item of JSON.parse(data.slice(split + 4)).Metadata || []) {
                        if (item.Type !== 'WordBoundary') continue;
                        const at = map(unescapeXml(item.Data?.text?.Text || ''));
                        // Offsets are 100-nanosecond ticks; later parts start after the audio of the earlier ones.
                        if (at !== null) queue.push({ word: { charIndex: at, offset: Math.round((item.Data.Offset + compensation) / 10000) } });
                    }
                    notify();
                } else if (/^Path:turn\.end\r?$/m.test(head)) {
                    audioBytes += partBytes;
                    partBytes = 0;
                    compensation = Math.floor(audioBytes * 8 * 10_000_000 / 48_000);   // 48 kbps constant bit rate
                    if (++part < parts.length) sendPart();
                    else if (!audioBytes) fail(new Error(t('server.ttsAudio', { error: 'NoAudioReceived' })));
                    else { finished = true; close(); notify(); }
                }
            } else {
                const bytes = new Uint8Array(data);
                const audio = bytes.subarray(((bytes[0] << 8) | bytes[1]) + 2);
                if (!audio.length) return;
                partBytes += audio.length;
                queue.push({ audio: audio.slice() });
                notify();
            }
        };
        socket.onerror = () => fail(new Error(t('tts.noDirect')));
        socket.onclose = () => { if (!finished) fail(new Error(t('tts.closed'))); };
        try {
            for (;;) {
                if (failure) throw failure;   // a stopped or broken stretch gives nothing more
                if (queue.length) { yield queue.shift(); continue; }
                if (finished) return;
                await new Promise(resolve => { wake = resolve; });
            }
        } finally {
            signal?.removeEventListener('abort', aborted);
            close();
        }
    }
    return async function* stream(text, voice, rate, signal) {
        for (let tries = 1; ; tries++) {
            let audio = false;
            try {
                for await (const event of attempt(text, voice, rate, signal)) {
                    audio ||= !!event.audio;
                    yield event;
                }
                return;
            } catch (error) {
                if (audio || signal?.aborted || tries >= ATTEMPTS) throw error;
                await new Promise(resolve => setTimeout(resolve, retryMs * tries));
                signal?.throwIfAborted();
            }
        }
    };
}
