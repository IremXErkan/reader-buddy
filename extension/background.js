// The toolbar button, the shortcut and the selection's menu item read the page aloud (content.js, player.js). A page
// is reached only when the user asks this way (activeTab); the extension sees no other page.
import { serverToken } from './account.js';

chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({ id: 'read-selection', title: 'Seçili yerden sesli oku', contexts: ['selection'] });
    ensureSpeechDocument().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
    ensureSpeechDocument().catch(() => {});
});

async function ensureSpeechDocument() {
    if (!chrome.offscreen) return;
    try {
        if (typeof chrome.offscreen.hasDocument === 'function' && await chrome.offscreen.hasDocument()) return;
        await chrome.offscreen.createDocument({
            url: 'speech.html',
            reasons: ['AUDIO_PLAYBACK'],
            justification: 'Reader TTS API sesi'
        });
    } catch (error) {
        if (!/single offscreen document/iu.test(error.message)) throw error;
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.op === 'ensure-speech') {
        ensureSpeechDocument().then(() => sendResponse({ ok: true }), error => sendResponse({ error: error.message }));
        return true;
    }
    // The server's address and sign-in, lent to the speech page only (it has no storage); never to a site's page.
    if (message?.op === 'reader-server' && sender.url === chrome.runtime.getURL('speech.html')) {
        serverToken().then(sendResponse, error => sendResponse({ error: error.message }));
        return true;
    }
});

async function run(tab, command) {
    const target = { tabId: tab.id };
    try {
        await ensureSpeechDocument().catch(() => {});
        const [{ result: loaded }] = await chrome.scripting.executeScript({ target, func: () => typeof globalThis.readerSpeech === 'function' });
        if (!loaded) {
            await chrome.scripting.insertCSS({ target, files: ['highlight.css'] });
            await chrome.scripting.executeScript({ target, files: ['content.js'] });
        }
        // A failure in the page (a PDF that could not be fetched or drawn) is shown, not swallowed.
        const [{ result: failure }] = await chrome.scripting.executeScript({ target, args: [command],
            func: command => Promise.resolve(globalThis.readerSpeech(command)).then(() => '', error => String(error?.message || error)) });
        if (failure) throw new Error(failure);
        chrome.action.setBadgeText({ tabId: tab.id, text: '' });
        chrome.action.setTitle({ tabId: tab.id, title: 'Sesli oku' });
    } catch (error) {
        // The browser's own pages (chrome://, edge://, the extension stores) and its PDF viewer take no script.
        chrome.action.setBadgeText({ tabId: tab.id, text: '!' });
        chrome.action.setTitle({ tabId: tab.id, title: `Bu sayfa sesli okunamıyor: ${error.message}` });
        console.warn('Reader read-aloud:', error);
    }
}

chrome.action.onClicked.addListener(tab => run(tab, 'toggle'));
chrome.commands.onCommand.addListener((command, tab) => run(tab, 'toggle'));
// The text selected goes along: a PDF viewer's selection is out of the page's reach (pdf-page.js).
chrome.contextMenus.onClicked.addListener((info, tab) => run(tab, { command: 'start', text: info.selectionText }));
