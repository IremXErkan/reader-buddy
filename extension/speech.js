// The extension's own page for speech (an offscreen document, opened by background.js): the reader's TTS API engine
// (reader-cloud-speech.js) plays here, out of the site's reach (its content rules, its autoplay rule). The voices are
// the Reader server's when one is connected (through local/speech-client.js, as the reader's page), else
// Microsoft Edge's online voices straight from the service (local/edge-speech.js; rules.json gives the extension's own
// requests the identity the service asks for). A page reading (player.js) connects a port: one engine per page.
import { createCloudSpeech } from './core/reader-cloud-speech.js';
import { createEdgeSpeech, directConnectionUrl, fetchDirectVoices } from './core/edge-speech.js';
import { createSpeechClient } from './core/speech-client.js';

// An offscreen page has no extension storage: the service worker (background.js, account.js) lends it the connected
// server's address and a fresh sign-in token; without a server (or its sign-in) the service's voices are read.
async function connected() {
    const answer = await chrome.runtime.sendMessage({ op: 'reader-server' });
    if (answer?.error) console.warn('Reader sunucusu kullanılamıyor:', answer.error);
    return answer?.url ? answer : null;
}
async function request(path, init = {}) {
    const answer = await connected();
    if (!answer) throw new Error('Reader sunucusu bağlı değil.');
    const headers = new Headers(init.headers);
    if (answer.token) headers.set('Authorization', 'Bearer ' + answer.token);
    return fetch(answer.url + path, { ...init, headers });
}

const server = createSpeechClient(request);
const direct = createEdgeSpeech({ connection: async () => ({ url: directConnectionUrl() }) });
let directVoices = null;

async function voices() {
    if (await connected()) {
        try { return await server.voices(); }
        catch (error) { console.warn('Reader sunucusunun sesleri alınamadı, Microsoft’un servisi kullanılıyor:', error.message); }
    }
    directVoices ||= fetchDirectVoices().catch(error => { directVoices = null; throw error; });
    return directVoices;
}

// A stretch through the server when one is connected; one that fails there before any audio comes straight from the
// service (audio that stopped midway, or a stretch stopped, is not read again).
async function* stream(text, voice, rate, signal) {
    if (await connected()) {
        let audio = false;
        try {
            for await (const event of server.stream(text, voice, rate, signal)) {
                audio ||= Boolean(event.audio);
                yield event;
            }
            return;
        } catch (error) {
            if (audio || signal?.aborted) throw error;
            console.warn('Reader sunucusundan ses alınamadı, Microsoft’un servisi kullanılıyor:', error.message);
        }
    }
    yield* direct(text, voice, rate, signal);
}

chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'reader-speech') return;
    const engine = createCloudSpeech({ stream });
    const send = message => { try { port.postMessage(message); } catch { /* The page went away. */ } };
    port.onMessage.addListener(message => {
        const { op, id } = message;
        if (op === 'voices') {
            voices().then(list => send({ op, id, list }), error => send({ op, id, error: error.message }));
        } else if (op === 'speak') {
            engine.speak({ text: message.text, rate: message.rate, voice: { name: message.voice },
                onstart: () => send({ op: 'start', id }),
                onboundary: event => send({ op: 'boundary', id, charIndex: event.charIndex }),
                onend: () => send({ op: 'end', id }),
                onerror: event => send({ op: 'error', id, error: String(event.error) }) });
        } else if (op === 'prepare') engine.prepare(message.texts, message.voice, message.rate);
        else if (['cancel', 'pause', 'resume'].includes(op)) engine[op]();
    });
    port.onDisconnect.addListener(() => engine.cancel());
});

// A PDF file on the computer, for the tab showing it (pdf-page.js): a page may not read a file, an extension's page
// may when the extension has access to file URLs. Only the file the asking tab shows is read.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.op !== 'read-file') return;
    if (!sender.tab || !String(message.url).startsWith('file:') || message.url !== sender.url) {
        sendResponse({ error: 'Yalnız sekmenin gösterdiği dosya okunur.' });
        return;
    }
    const request = new XMLHttpRequest();
    request.open('GET', message.url);
    request.responseType = 'arraybuffer';
    request.onload = () => {
        const bytes = new Uint8Array(request.response || new ArrayBuffer(0));
        if (!bytes.length) { request.onerror(); return; }
        let text = '';
        for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
        sendResponse({ data: btoa(text) });
    };
    request.onerror = () => sendResponse({ error: 'PDF dosyası okunamadı: uzantılar sayfasında eklentinin "Dosya URL\'lerine erişime izin ver" ayarı açık olmalı.' });
    request.send();
    return true;
});
