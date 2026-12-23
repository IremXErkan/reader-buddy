// The reader's TTS API voices (Edge's online voices, directly or via the Local/VPS server): an engine
// with the parts of speechSynthesis the reader's speech uses (speak, cancel, pause, resume, paused). An utterance is
// { text, rate, voice: { name }, onstart, onboundary, onend, onerror }.
//
// The service sends MP3 in bursts. Start streaming native voices with a short reserve. Multilingual synthesis can
// take longer than playback, so its shorter batches should finish downloading before we start them.
import { t } from '../frontend/src/i18n/index.js';

const START_BYTES = 1.2 * 48000 / 8; // seconds at the API's fixed 48 kbps

/** `stream(text, voiceName, rate, signal)`: an async iterable of { audio: Uint8Array } and { word: { charIndex, offset
 * (ms) } }, ending when the stretch has all arrived. */
const PARALLEL = 3;

export function createCloudSpeech({ stream, view = globalThis }) {
    const MediaSourceType = view.MediaSource;
    const streams = Boolean(MediaSourceType?.isTypeSupported?.('audio/mpeg'));
    let current = null;     // the stretch playing: { utterance, download, audio, url, timer, paused }
    let queue = [];         // the stretches to read after this one: [{ text, voice, rate }]
    const downloads = [];   // the playing stretch's and the queued ones'
    const key = item => `${item.voice}\n${item.rate}\n${item.text}`;

    // One stretch's audio and words as they arrive, kept for whoever plays it.
    function download(text, voice, rate) {
        const found = downloads.find(entry => entry.text === text && entry.voice === voice && entry.rate === rate && !entry.error);
        if (found) return found;
        const entry = { text, voice, rate, chunks: [], bytes: 0, words: [], done: false, error: null, listeners: new Set(),
            controller: new AbortController() };
        downloads.push(entry);
        const notify = () => { for (const listener of [...entry.listeners]) listener(); };
        entry.finished = (async () => {
            try {
                for await (const event of stream(text, voice, rate, entry.controller.signal)) {
                    if (entry.controller.signal.aborted) return;
                    if (event.audio) {
                        entry.chunks.push(event.audio);
                        entry.bytes += event.audio.byteLength;
                    }
                    else if (event.word) entry.words.push(event.word);
                    notify();
                }
                if (!entry.bytes) throw new Error(t('server.ttsAudio', { error: 'NoAudioReceived' }));
                entry.done = true;
            } catch (error) {
                entry.error = error;
            }
            if (!entry.controller.signal.aborted) {
                notify();
                startNext();
            }
        })();
        return entry;
    }

    // Stretches neither playing nor queued are dropped (a jump elsewhere), their requests stopped.
    function prune() {
        const wanted = new Set(queue.map(key));
        for (const entry of [...downloads]) {
            if (entry === current?.download || wanted.has(key(entry))) continue;
            entry.controller.abort();
            downloads.splice(downloads.indexOf(entry), 1);
        }
    }

    // The queued stretches not here yet start arriving in order, PARALLEL at most at once (the playing one's too).
    function startNext() {
        let arriving = downloads.filter(entry => !entry.done && !entry.error).length;
        for (const item of queue) {
            if (arriving >= PARALLEL) return;
            // Keep a failed prefetch until its turn. Otherwise every failure immediately requeues itself forever.
            if (downloads.some(entry => key(entry) === key(item))) continue;
            download(item.text, item.voice, item.rate);
            arriving++;
        }
    }

    function release(state) {
        view.clearInterval(state.timer);
        state.download?.listeners.delete(state.pump);
        if (state.audio) {
            state.audio.pause();
            state.audio.removeAttribute('src');
            state.audio.load();
        }
        if (state.url) URL.revokeObjectURL(state.url);
        if (current === state) current = null;
    }

    function speak(utterance) {
        if (current) release(current);
        const rate = utterance.rate || 1;
        const voice = utterance.voice.name;
        const entry = download(utterance.text, voice, rate);
        const state = { utterance, download: entry, paused: false };
        current = state;
        // What was queued before this one (a jump away) is not needed.
        const at = queue.findIndex(item => key(item) === key(entry));
        queue = at >= 0 ? queue.slice(at + 1) : [];
        prune();
        const failed = error => {
            if (current !== state) return;
            release(state);
            utterance.onerror?.({ error: error?.message || String(error) });
        };
        const element = new view.Audio();
        state.audio = element;
        let started = false, reached = 0;
        const reach = () => {
            const words = entry.words;
            while (reached < words.length && element.currentTime * 1000 >= words[reached].offset) {
                utterance.onboundary?.({ name: 'word', charIndex: words[reached++].charIndex });
            }
        };
        element.addEventListener('playing', () => {
            if (current !== state) return;
            if (started) { utterance.onbuffering?.(false); return; }
            started = true;
            utterance.onstart?.({});
        });
        element.addEventListener('waiting', () => {
            if (current === state && started && !state.paused) utterance.onbuffering?.(true);
        });
        element.addEventListener('ended', () => {
            if (current !== state) return;
            reach();
            const error = entry.error;
            release(state);
            // Audio that stopped arriving midway ends as a failure at the word reached (Play goes on from there).
            if (error) utterance.onerror?.({ error: error.message || String(error) });
            else utterance.onend?.({});
        });
        element.addEventListener('error', () => failed(element.error || new Error(t('tts.playFailed'))));
        state.timer = view.setInterval(() => { if (started && !state.paused) reach(); }, 40);
        const play = state.play = () => {
            if (!state.paused && current === state && state.url) element.play().catch(error => { if (error.name !== 'AbortError') failed(error); });
        };
        if (streams && !/Multilingual/iu.test(voice)) {
            const source = new MediaSourceType();
            state.url = URL.createObjectURL(source);
            element.src = state.url;
            source.addEventListener('sourceopen', () => {
                if (current !== state) return;
                const buffer = source.addSourceBuffer('audio/mpeg');
                let appended = 0;
                state.pump = () => {
                    if (current !== state || buffer.updating || source.readyState !== 'open') return;
                    if (!appended && !entry.done && !entry.error && entry.bytes < START_BYTES) return;
                    if (appended < entry.chunks.length) {
                        const pending = entry.chunks.slice(appended);
                        appended = entry.chunks.length;
                        const bytes = new Uint8Array(pending.reduce((sum, chunk) => sum + chunk.length, 0));
                        let at = 0;
                        for (const chunk of pending) { bytes.set(chunk, at); at += chunk.length; }
                        try { buffer.appendBuffer(bytes); } catch (error) { failed(error); }
                        return;
                    }
                    if (entry.error && !appended) failed(entry.error);
                    else if (entry.done || entry.error) source.endOfStream();
                };
                buffer.addEventListener('updateend', state.pump);
                buffer.addEventListener('error', () => failed(new Error(t('tts.decodeFailed'))));
                entry.listeners.add(state.pump);
                state.pump();
                play();
            }, { once: true });
        } else {
            entry.finished.then(() => {
                if (current !== state) return;
                if (!entry.chunks.length) { failed(entry.error || new Error(t('tts.noAudio'))); return; }
                state.url = URL.createObjectURL(new Blob(entry.chunks, { type: 'audio/mpeg' }));
                element.src = state.url;
                play();
            });
        }
    }

    return {
        speak,
        /** The stretches to read after this one, in order: they arrive PARALLEL at most at once, this one's included. */
        prepare(texts, voiceName, rate = 1, pendingPages = false) {
            const next = texts.map(text => ({ text, voice: voiceName, rate }));
            // The next page is still being measured. Keep its already-prefetched audio if this prefix agrees.
            if (pendingPages && next.every((item, k) => queue[k] && key(queue[k]) === key(item))) return;
            queue = next;
            prune();
            startNext();
        },
        cancel() {
            if (current) release(current);
            queue = [];
            prune();
        },
        pause() {
            if (!current) return;
            current.paused = true;
            current.audio?.pause();
        },
        resume() {
            if (!current) return;
            current.paused = false;
            current.play();
        },
        get paused() { return Boolean(current?.paused); }
    };
}
