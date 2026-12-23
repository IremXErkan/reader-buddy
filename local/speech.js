'use strict';
// The reader's TTS API voices (Local/VPS): Microsoft Edge's online neural voices through the `msedge-tts` npm package
// (`npm --prefix local update msedge-tts` tracks upstream Microsoft changes). A stretch's audio is passed on as the
// service sends it (about 1-2x real time on new text), with each spoken word mapped to its character in the text so the
// reader highlights it. The service is Edge Read Aloud's, not a documented API: under load it sometimes drops a request
// before any audio, so a stream that fails before any audio is tried again.
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
const { httpError } = require('./src/utils/http-error');
const { directConnectionUrl, serviceRate, speechParts, wordMapper } = require('../reader-core/edge-speech.js');
const { t } = require('./src/utils/locale');

const MAX_TEXT = 2000;
const ATTEMPTS = 3;
const IDLE_MS = 30000;   // a stream with nothing new for this long has failed
const unescapeXml = text => text.replace(/&lt;|&gt;|&amp;/g, entity => ({ '&lt;': '<', '&gt;': '>', '&amp;': '&' })[entity]);

/** [{ charIndex, offset }] of `words` ({ text, offset }) in `text`. */
function wordIndices(text, words) {
    const map = wordMapper(text);
    return words.flatMap(word => {
        const at = map(word.text);
        return at === null ? [] : [{ charIndex: at, offset: Math.round(Number(word.offset) || 0) }];
    });
}

/** Splits concatenated JSON objects in a metadata chunk, ignoring anything malformed. */
function parseMetadataObjects(text) {
    const objects = [];
    for (const part of text.split(/(?<=\})\s*(?=\{)/u)) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        objects.push(JSON.parse(trimmed));
    }
    return objects;
}

function createSpeech({
    enabled = true,
    createClient = () => new MsEdgeTTS({ connectionTimeoutMs: 15000, synthesisTimeoutMs: IDLE_MS }),
    fetchVoices = null,
    connect = null,
    retryMs = 600,
} = {}) {
    let voiceList = null;
    let connectionCache = null;
    const active = new Set();   // active attempt handles for stop()

    const requireEnabled = () => {
        if (!enabled) throw httpError(503, t('server.ttsOff'));
    };

    const loadVoices = fetchVoices || (async () => {
        const client = createClient();
        try {
            const list = await client.getVoices();
            return list.map(voice => ({
                name: voice.ShortName, locale: voice.Locale, gender: voice.Gender, label: voice.FriendlyName
            }));
        } finally {
            try { client.close?.(); } catch {}
        }
    });

    const loadConnectionUrl = connect || (async () => {
        if (typeof MsEdgeTTS.getSynthUrl === 'function') {
            return (await MsEdgeTTS.getSynthUrl()).replace(/&ConnectionId=[^&]+/u, '');
        }
        return directConnectionUrl();
    });

    /** Every voice ({ name, locale, gender, label }), cached once per process. */
    async function voices() {
        requireEnabled();
        voiceList ||= Promise.resolve().then(loadVoices).catch(error => {
            voiceList = null;
            if (error?.statusCode) throw error;
            if (error?.name === 'TimeoutError' || /timed out/iu.test(error?.message || '')) {
                throw httpError(504, t('server.ttsSilent'));
            }
            throw httpError(502, t('server.ttsVoices', { error: error?.message || t('server.unknownError') }));
        });
        return voiceList;
    }

    /** The service's address with a token for the current 5-minute window ({ url, expires }): Edge readers connect to
     *  it themselves, so their audio does not come through this server's address. */
    async function connection() {
        requireEnabled();
        if (connectionCache && connectionCache.expires - Date.now() > 30000) return connectionCache.ready;
        const windowEnd = (Math.floor(Date.now() / 300000) + 1) * 300000;
        const entry = { expires: windowEnd };
        entry.ready = Promise.resolve().then(loadConnectionUrl).then(url => ({ url, expires: windowEnd })).catch(error => {
            if (connectionCache === entry) connectionCache = null;
            if (error?.statusCode) throw error;
            if (error?.name === 'TimeoutError' || /timed out/iu.test(error?.message || '')) {
                throw httpError(504, t('server.ttsSilent'));
            }
            throw httpError(502, t('server.ttsAddress', { error: error?.message || t('server.unknownError') }));
        });
        connectionCache = entry;
        return entry.ready;
    }

    /** Throws the request's fault (400) before any audio. */
    async function check(text, voice, rate) {
        if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw httpError(400, t('server.ttsLength', { max: MAX_TEXT }));
        if (rate !== undefined && (!Number.isFinite(rate) || rate < 0.25 || rate > 8)) throw httpError(400, t('server.badRate'));
        if (typeof voice !== 'string' || !(await voices()).some(entry => entry.name === voice)) throw httpError(400, t('server.unknownVoice'));
    }

    /** One attempt: onEvent({ audio: base64 }) / onEvent({ word: { charIndex, offset } }) as they come. */
    async function attempt(text, voice, rate, onEvent, cancelled) {
        requireEnabled();
        const client = createClient();
        let currentStreams = null;
        const handle = {
            close() {
                try { currentStreams?.audioStream?.destroy(); } catch {}
                try { currentStreams?.metadataStream?.destroy(); } catch {}
                try { client.close(); } catch {}
            }
        };
        active.add(handle);
        cancelled.stop = () => handle.close();

        const map = wordMapper(text);
        const parts = speechParts(text);
        const targetRate = serviceRate(rate);
        let audio = false;
        let audioBytes = 0;
        let compensation = 0;

        try {
            await client.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, { wordBoundaryEnabled: true });
            for (const part of parts) {
                if (cancelled.is) throw httpError(499, t('server.requestCancelled'));
                const streams = client.toStream(part, { rate: targetRate });
                currentStreams = streams;
                const { audioStream, metadataStream } = streams;
                let partBytes = 0;

                await new Promise((resolve, reject) => {
                    let settled = false;
                    const done = error => {
                        if (settled) return;
                        settled = true;
                        if (error) reject(error);
                        else resolve();
                    };

                    metadataStream?.on('error', () => {});
                    metadataStream?.on('data', chunk => {
                        if (cancelled.is) return;
                        let objects;
                        try { objects = parseMetadataObjects(Buffer.from(chunk).toString('utf8')); } catch { return; }
                        for (const payload of objects) {
                            for (const item of payload.Metadata || []) {
                                if (item.Type !== 'WordBoundary') continue;
                                const at = map(unescapeXml(item.Data?.text?.Text || ''));
                                if (at !== null) {
                                    onEvent({ word: { charIndex: at, offset: Math.round((item.Data.Offset + compensation) / 10000) } });
                                }
                            }
                        }
                    });

                    audioStream.on('data', chunk => {
                        if (cancelled.is) return;
                        const buf = Buffer.from(chunk);
                        if (!buf.length) return;
                        audio = true;
                        partBytes += buf.length;
                        onEvent({ audio: buf.toString('base64') });
                    });
                    audioStream.once('error', done);
                    audioStream.once('end', () => done());
                    audioStream.once('close', () => done());
                });

                currentStreams = null;
                audioBytes += partBytes;
                compensation = Math.floor(audioBytes * 8 * 10_000_000 / 48_000);   // 48 kbps constant bit rate
            }
            if (!audioBytes) throw httpError(502, t('server.ttsAudio', { error: 'NoAudioReceived' }));
        } catch (error) {
            if (cancelled.is) throw Object.assign(httpError(499, t('server.requestCancelled')), { audio });
            if (error?.statusCode) throw Object.assign(error, { audio });
            if (error?.name === 'TimeoutError' || /timed out/iu.test(error?.message || '')) {
                throw Object.assign(httpError(504, t('server.ttsSilent')), { audio });
            }
            throw Object.assign(httpError(502, t('server.ttsAudio', { error: error?.message || t('server.unknownError') })), { audio });
        } finally {
            active.delete(handle);
            handle.close();
        }
    }

    /** The stretch's audio and word timings as they come; { done: Promise, cancel() }. A failure before any audio is
     *  tried again (the service drops some requests under load). */
    function stream(text, voice, rate, onEvent) {
        const cancelled = { stop: () => {}, is: false };
        const done = (async () => {
            for (let tries = 1; ; tries++) {
                try { return await attempt(text, voice, rate, onEvent, cancelled); } catch (error) {
                    if (cancelled.is || error.audio || error.statusCode === 503 || tries >= ATTEMPTS) throw error;
                    await new Promise(resolve => setTimeout(resolve, retryMs * tries));
                    if (cancelled.is) throw error;
                }
            }
        })();
        return { done, cancel() { cancelled.is = true; cancelled.stop(); } };
    }

    function stop() {
        for (const handle of [...active]) handle.close();
        active.clear();
    }

    return { voices, check, stream, connection, stop };
}

module.exports = createSpeech;
module.exports.wordIndices = wordIndices;
