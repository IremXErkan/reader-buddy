// The TTS API of a Reader server (Local/VPS) for whoever reads with it: the reader's page (script.js) and the browser
// extension (extension/speech.js). `request(path, init)` fetches from the server with the reader's sign-in.
import { t } from '../frontend/src/i18n/index.js';
import { createEdgeSpeech, isEdge } from './edge-speech.js';

export async function responseError(response, failure) {
    const body = await response.json().catch(() => null);
    return new Error(body?.error || failure);
}

export async function readJson(response, failure) {
    if (!response.ok) throw await responseError(response, failure);
    return response.json();
}

export async function* readNdjson(response, interrupted) {
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += value;
            for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                if (!line) continue;
                const event = JSON.parse(line);
                if (event.error) throw new Error(event.error);
                yield event;
                if (event.done) return;
            }
        }
        throw new Error(interrupted);
    } finally {
        reader.releaseLock();
    }
}

/** { voices(), stream(text, voice, rate, signal) } as reader-cloud-speech.js takes them. */
export function createSpeechClient(request) {
    // Edge readers take the audio themselves; the server lends the address with a 5-minute token.
    let connection = null;
    let directFailures = 0;
    const direct = createEdgeSpeech({ connection: async () => {
        if (!connection || connection.expires - Date.now() < 30000) {
            connection = await readJson(await request('/api/speech/connection'), t('tts.address'));
        }
        return connection;
    } });
    return {
        voices: async () => readJson(await request('/api/speech/voices'), t('tts.voices')),
        // A stretch's audio and word timings: in Edge straight from the voice service (the server's address carries
        // none of it), otherwise as the server passes them on (NDJSON lines). A direct stretch that fails before any
        // audio (after its own three tries) is read through the server; after three such stretches the page keeps
        // to the server.
        async *stream(text, voice, rate, signal) {
            if (directFailures < 3 && isEdge()) {
                let audio = false;
                try {
                    for await (const event of direct(text, voice, rate, signal)) {
                        audio ||= !!event.audio;
                        yield event;
                    }
                    directFailures = 0;
                    return;
                } catch (error) {
                    if (audio || signal?.aborted) throw error;
                    directFailures++;
                    console.warn('TTS API’ye doğrudan bağlanılamadı, ses sunucudan gelecek:', error.message);
                }
            }
            const response = await request('/api/speech', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, voice, rate }), signal
            });
            if (!response.ok) throw await responseError(response, t('server.noAudio'));
            for await (const event of readNdjson(response, t('tts.cut'))) {
                if (event.done) return;
                if (event.audio) yield { audio: Uint8Array.from(atob(event.audio), character => character.charCodeAt(0)) };
                else if (event.word) yield { word: event.word };
            }
        }
    };
}
