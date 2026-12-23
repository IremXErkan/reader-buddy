// The extension's read-aloud on any page: the reader's own speech player (reader-tts.js, copied into core/ by
// build.mjs) reads the page's article (article.js) with the reader's word highlight. The page's DOM is not changed: the
// word is a CSS highlight (highlight.css), and the controls and the dashed box around the block read live in a shadow
// root outside the page's body, removed when reading is closed.
import { createReaderTts } from './core/reader-tts.js';
import { firstVisibleWord, wordOnScreen } from './core/reader-link-history.js';
import { findArticle } from './article.js';

const SPEEDS = ['0.75', '1.0', '1.25', '1.5', '1.75', '2.0', '2.25', '2.5', '2.75', '3.0', '3.5', '4.0'];
const ICONS = {
    idle: 'M12 3a9 9 0 0 0-9 9v7a2 2 0 0 0 2 2h3v-8H5v-1a7 7 0 0 1 14 0v1h-3v8h3a2 2 0 0 0 2-2v-7a9 9 0 0 0-9-9z',
    playing: 'M7 5h4v14H7zm6 0h4v14h-4z',
    paused: 'M8 5v14l11-7z',
    prev: 'M6 5h2v14H6zm3.5 7L18 5v14z',
    next: 'M16 5h2v14h-2zm-1.5 7L6 19V5z',
    close: 'M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6L19 6.4 17.6 5 12 10.6z'
};
// The orange button's label in each state, as in the reader (reader-app.js SPEECH_BUTTON).
const LABELS = { idle: 'Sesli Oku', playing: 'Sesli okumayı duraklat', paused: 'Sesli okumayı sürdür' };
// What is read for a selection outside the article: the block or box it is in.
const SELECTION_ROOT = 'p,li,dd,dt,blockquote,pre,figcaption,td,th,h1,h2,h3,h4,h5,h6,div,section,article,main';

const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;
// The TTS API engine plays in the extension's own speech page (speech.js); this stands in for it here, with the parts
// of speechSynthesis the reader's speech uses. Chrome closes that page after 30 s without sound (a long pause), so it
// is opened again, and answered, before a port connects; a stretch whose page went away fails at its word (Play goes on).
function createCloudBridge() {
    let channel = null;
    let open = null;        // the connected port
    let nextId = 1;
    let paused = false;
    let current = null;     // the stretch playing: { id, utterance }
    const pending = new Map();

    function connect() {
        channel ||= chrome.runtime.sendMessage({ op: 'ensure-speech' }).then(answer => {
            if (answer?.error) throw new Error(answer.error);
            const port = chrome.runtime.connect({ name: 'reader-speech' });
            open = port;
            port.onMessage.addListener(message => {
                const { op, id } = message;
                if (op === 'voices') {
                    const handler = pending.get(id);
                    pending.delete(id);
                    if (message.error) handler?.reject(new Error(message.error));
                    else handler?.resolve(message.list);
                    return;
                }
                if (current?.id !== id) return;
                const { utterance } = current;
                if (op === 'start') utterance.onstart?.({});
                else if (op === 'boundary') utterance.onboundary?.({ name: 'word', charIndex: message.charIndex });
                else if (op === 'end' || op === 'error') {
                    current = null;
                    if (op === 'end') utterance.onend?.({});
                    else utterance.onerror?.({ error: message.error });
                }
            });
            port.onDisconnect.addListener(() => lost(port, new Error('TTS API bağlantısı koptu.')));
            return port;
        });
        return channel;
    }
    // The page (or its port) went away: what waited on it fails; the next request opens it again.
    function lost(port, error) {
        if (port && port !== open) return;   // a port already replaced
        channel = open = null;
        const utterance = current?.utterance;
        current = null;
        for (const handler of pending.values()) handler.reject(error);
        pending.clear();
        utterance?.onerror?.({ error: error.message });
    }
    const send = message => connect().then(port => port.postMessage(message)).catch(error => lost(null, error));

    return {
        cloudVoices: () => new Promise((resolve, reject) => {
            const id = nextId++;
            pending.set(id, { resolve, reject });
            send({ op: 'voices', id });
        }),
        cloud: {
            get paused() { return paused && Boolean(current); },
            speak(utterance) {
                paused = false;
                current = { id: nextId++, utterance };
                send({ op: 'speak', id: current.id, text: utterance.text, rate: utterance.rate, voice: utterance.voice?.name });
            },
            // Only an open page has anything to prepare, cancel, pause or resume.
            prepare(texts, voice, rate) { if (channel) send({ op: 'prepare', texts, voice, rate }); },
            cancel() {
                paused = false;
                current = null;
                if (channel) send({ op: 'cancel' });
            },
            pause() {
                paused = true;
                if (channel) send({ op: 'pause' });
            },
            resume() {
                paused = false;
                if (channel) send({ op: 'resume' });
            }
        }
    };
}

const STYLE = `
:host { all: initial !important; }
.box { position: fixed; z-index: 2147483646; display: none; pointer-events: none; box-sizing: border-box;
    border: 1px dashed; border-radius: 2px; }
.bar { position: fixed; z-index: 2147483647; right: 16px; bottom: 16px; display: flex; align-items: center; gap: 4px;
    max-width: calc(100vw - 32px); box-sizing: border-box; padding: 6px 10px 6px 6px; border-radius: 32px;
    background: #1f1f1f; color: #f5f5f5; box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
    font: 13px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color-scheme: dark; }
button { display: grid; place-items: center; flex: none; width: 32px; height: 32px; padding: 0; border: 0;
    border-radius: 50%; background: transparent; color: inherit; cursor: pointer; }
button:hover { background: rgba(255, 255, 255, 0.12); }
button:disabled { opacity: 0.4; cursor: default; background: transparent; }
svg { width: 18px; height: 18px; fill: currentColor; }
.play { width: 44px; height: 44px; background: linear-gradient(135deg, #FF9800 0%, #FF5722 100%); color: #fff;
    box-shadow: 0 4px 15px rgba(255, 152, 0, 0.4); transition: transform 0.3s; }
.play:hover { background: linear-gradient(135deg, #FF9800 0%, #FF5722 100%); transform: scale(1.06); }
.play[data-state="playing"] { box-shadow: 0 0 0 4px rgba(255, 152, 0, 0.35), 0 4px 15px rgba(255, 152, 0, 0.4); }
.play svg { width: 22px; height: 22px; }
select { min-width: 0; height: 30px; padding: 0 4px; border: 1px solid #484848; border-radius: 8px;
    background: #2a2a2a; color: inherit; font: inherit; }
.speed { flex: none; width: 70px; }
.engine { flex: none; max-width: 170px; }
.voice { flex: 1 1 auto; max-width: 220px; }
:focus-visible { outline: 2px solid #FF9800; outline-offset: 2px; }
`;

/** The page's player: run(command) with 'toggle' (start, pause, resume), 'start' (from the selection) or 'stop'.
 * `storage`: where the speed and voices chosen are kept ({ getItem, setItem }; the extension's storage).
 * `cloud`, `cloudVoices`: the TTS API engine and its voices, by default the extension's speech page (a test's own). */
export function createPlayer({ storage = null, cloud: cloudOverride = null, cloudVoices: cloudVoicesOverride = null } = {}) {
    const host = document.createElement('reader-speech');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${STYLE}</style><div class="box"></div>
<div class="bar" role="toolbar" aria-label="Sesli okuma">
<button type="button" class="play" data-state="idle"></button>
<button type="button" class="prev" title="Önceki paragraf" aria-label="Önceki paragraf">${icon('prev')}</button>
<button type="button" class="next" title="Sonraki paragraf" aria-label="Sonraki paragraf">${icon('next')}</button>
<select class="speed" title="Okuma Hızı" aria-label="Okuma Hızı">${SPEEDS.map(speed =>
    `<option value="${speed}"${speed === '1.0' ? ' selected' : ''}>${speed}x</option>`).join('')}</select>
<select class="engine" title="Ses Kaynağı" aria-label="Ses Kaynağı" hidden>
    <option value="api">TTS API (Edge sesleri)</option>
    <option value="browser">Tarayıcı sesi</option>
</select>
<select class="voice" title="Ses Seçimi" aria-label="Ses Seçimi"></select>
<button type="button" class="close" title="Sesli okumayı bitir" aria-label="Sesli okumayı bitir">${icon('close')}</button>
</div>`;
    const [box, play, previous, next, speed, engine, voice, close] =
        ['.box', '.play', '.prev', '.next', '.speed', '.engine', '.voice', '.close'].map(selector => shadow.querySelector(selector));

    let cloud = cloudOverride, cloudVoices = cloudVoicesOverride;
    if (!cloud && typeof chrome !== 'undefined' && typeof chrome.runtime?.connect === 'function') {
        const bridge = createCloudBridge();
        cloud = bridge.cloud;
        cloudVoices = bridge.cloudVoices;
    }

    let roots = [];
    let growing = false;   // the article read is found again as the page changes, and waited for at its end
    let changed = false;
    let startWord = null;
    let marked = null;
    const screen = () => ({ left: 0, top: 0, right: innerWidth, bottom: innerHeight });
    // Where the reader is: the first word on screen in the longest run of blocks on screen together. A block apart
    // from it (a chat's title bar, a header fixed on screen) stays in sight wherever the page is scrolled.
    function wordOnPage() {
        const bounds = screen();
        let best = [], run = [];
        for (const root of roots) {
            const rect = root.getBoundingClientRect();
            if (rect.bottom > bounds.top && rect.top < bounds.bottom) run.push(root);
            else run = [];
            if (run.length > best.length) best = [...run];
        }
        return firstVisibleWord(best, bounds);
    }

    // The reader's dashed box around the block read (reader-theme.css `.tts-highlight`), drawn over the page.
    function placeBox() {
        let rect = marked?.isConnected ? marked.getBoundingClientRect() : null;
        // A block with no box of its own (a PDF's text layer: words placed one by one) is what its words cover.
        if (rect && !rect.width) {
            const range = document.createRange();
            range.selectNodeContents(marked);
            rect = range.getBoundingClientRect();
        }
        if (!rect?.width) { box.style.display = 'none'; return; }
        Object.assign(box.style, { display: 'block', left: `${rect.left - 3}px`, top: `${rect.top - 3}px`,
            width: `${rect.width + 6}px`, height: `${rect.height + 6}px`, borderColor: getComputedStyle(marked).color });
    }
    let frame = 0;
    const follow = () => { if (marked && !frame) frame = requestAnimationFrame(() => { frame = 0; placeBox(); }); };
    document.addEventListener('scroll', follow, { capture: true, passive: true });
    addEventListener('resize', follow, { passive: true });

    const tts = createReaderTts({
        content: document.body, speedSelect: speed, voiceSelect: voice, engineSelect: engine,
        cloud, cloudVoices, storage,
        getRoots: () => {
            if (growing && changed) {
                changed = false;
                roots = findArticle(document).blocks;
            }
            return roots.length ? roots : [document.body];
        },
        // The page is one section: what is read is its roots.
        sectionOf: node => document.body.contains(node) ? document.body : null,
        // At the article's end, reading waits for what the page adds (an answer still being written, the next one).
        nextSection: (section, direction, live) => direction > 0 && growing ? textAdded(live) : null,
        getStartWord: () => {
            const word = startWord ?? wordOnPage();
            startWord = null;
            if (word || !roots.length) return word;
            // No word on screen (a site's dialog covers the page): the article's first word read.
            const first = document.createRange();
            first.setStart(roots[0], 0);
            return first;
        },
        getContext: () => ({ bookId: 'page', paged: false, busy: false }),
        // The word read stays on screen: a third down from the top, clear of a site's fixed bar.
        reveal: word => {
            const rect = word.getBoundingClientRect();
            if (!rect.width && !rect.height || wordOnScreen(word, screen())) return;
            // (Already there, it stays: taken for hidden at a third down, the page went to the middle and back to a
            // third word after word. Only a page that does not scroll at all has its word's box brought in instead.)
            const by = rect.top - innerHeight / 3;
            if (Math.abs(by) < 1) return;
            const y = scrollY;
            scrollBy({ top: by, behavior: 'instant' });
            if (scrollY === y) word.startContainer.parentElement.scrollIntoView({ block: 'center', behavior: 'instant' });
        },
        markBlock: block => { marked = block; placeBox(); },
        onPosition: placeBox,
        onState: ({ active, playing }) => {
            const state = !active ? 'idle' : playing ? 'playing' : 'paused';
            play.dataset.state = state;
            play.innerHTML = icon(state);
            play.title = LABELS[state];
            play.setAttribute('aria-label', LABELS[state]);
            previous.disabled = next.disabled = !active;
        }
    });

    const watcher = new MutationObserver(() => { changed = true; });
    // The page's text grown, as document.body once a few sentences came in or it stopped growing for a moment; null
    // when reading stopped or nothing came in for 15 s.
    function textAdded(live) {
        return new Promise(resolve => {
            const length = () => document.body.textContent.length;
            const from = length(), since = Date.now();
            let last = from;
            const timer = setInterval(() => {
                const now = length();
                const done = !live() ? null : now > from && (now - from >= 300 || now === last) ? document.body
                    : Date.now() - since > 15000 ? null : undefined;
                last = now;
                if (done === undefined) return;
                clearInterval(timer);
                resolve(done);
            }, 700);
        });
    }

    // Selects the first place a text is in the page, whatever its spacing (a selection's line breaks are not the
    // page's; a PDF's text layer sets its runs apart). shortcut: the first place only; a text the page repeats starts
    // at its first copy.
    function findText(text) {
        const wanted = text.replace(/\s+/gu, '').slice(0, 80);
        const places = [];
        let joined = '';
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let node; (node = walker.nextNode());) {
            for (let index = 0; index < node.data.length; index++) {
                if (/\s/u.test(node.data[index])) continue;
                places.push([node, index]);
                joined += node.data[index];
            }
        }
        const at = wanted ? joined.indexOf(wanted) : -1;
        if (at < 0) return;
        const range = document.createRange();
        range.setStart(...places[at]);
        const [end, offset] = places[at + wanted.length - 1];
        range.setEnd(end, offset + 1);
        document.getSelection().removeAllRanges();
        document.getSelection().addRange(range);
    }

    // The first word of a selection, as a collapsed range.
    function selectionWord() {
        const selection = document.getSelection();
        if (!selection?.rangeCount || selection.isCollapsed) return null;
        const range = selection.getRangeAt(0);
        const common = range.commonAncestorContainer;
        const walker = document.createTreeWalker(common.nodeType === 3 ? common.parentNode : common, NodeFilter.SHOW_TEXT);
        for (let node; (node = walker.nextNode());) {
            if (!range.intersectsNode(node)) continue;
            const from = node === range.startContainer ? range.startOffset : 0;
            const at = node.data.slice(from).search(/\S/u);
            if (at < 0 || node === range.endContainer && from + at >= range.endOffset) continue;
            const word = document.createRange();
            word.setStart(node, from + at);
            return word;
        }
        return null;
    }

    // Starts reading the article, at the selection when there is one (a selection outside the article reads the
    // box it is in), else at the first word on screen (the article's first when none is).
    async function begin() {
        // A PDF's text is all its article (rendered ahead of the player by content.js via pdf-page.js).
        const pdf = document.contentType === 'application/pdf' ? document.querySelector('.reader-pdf-text') : null;
        const word = selectionWord();
        const article = pdf ? { section: pdf, blocks: [pdf] } : findArticle(document);
        growing = !pdf && !(word && !article.blocks.some(block => block.contains(word.startContainer)));
        roots = growing || pdf ? article.blocks : [word.startContainer.parentElement.closest(SELECTION_ROOT) || document.body];
        changed = false;
        watcher.disconnect();
        if (growing) watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
        if (!host.isConnected) document.documentElement.append(host);
        startWord = word;
        if (word) document.getSelection().removeAllRanges();
        if (!word && roots.length && !wordOnPage()) roots[0].scrollIntoView({ block: 'center', behavior: 'instant' });
        // Chrome lists its voices a moment after a page first asks for them.
        if (!speechSynthesis.getVoices().length) {
            await new Promise(resolve => {
                speechSynthesis.addEventListener('voiceschanged', resolve, { once: true });
                setTimeout(resolve, 1500);
            });
        }
        tts.start();
    }

    play.addEventListener('click', () => tts.active ? tts.togglePlayPause() : begin());
    previous.addEventListener('click', () => tts.step(-1));
    next.addEventListener('click', () => tts.step(1));
    close.addEventListener('click', () => run('stop'));

    // `command`: 'toggle', 'start' or 'stop', or { command, text } with the text selected where the page cannot see
    // it (the PDF viewer the page's text took the place of): the first place that text is in the page is selected.
    function run(order) {
        const { command, text } = typeof order === 'string' ? { command: order } : order;
        if (text && document.getSelection()?.isCollapsed !== false) findText(text);
        if (command === 'stop') {
            watcher.disconnect();
            tts.stop();
            host.remove();
        // A selection made while reading reads from it; else the button pauses and resumes.
        } else if (command === 'toggle' && tts.active && !selectionWord()) tts.togglePlayPause();
        else return begin();
    }
    return run;
}
